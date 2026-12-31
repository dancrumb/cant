import { isDeepStrictEqual } from 'node:util';
import type { Contents, FieldValue, Query } from '@dancrumb/cant-native';
import type { CompiledEntity, CompiledModel, CompiledNavigationField, CompiledProgram, SourcePosition, SymbolId } from '@dancrumb/cant-shared';
import { entityOf, readContents, type OpenStore } from './dataStores.ts';
import { builtInError, EntityValue, nameOf, NOTHING, operandOf, Panic, sameEntity, UnavailableDefault, type RuntimeValue } from './runtime.ts';

/**
 * Storing, finding and relating entities (docs/adr/0051-storing-and-finding-entities.md,
 * docs/adr/0035-entity-relationships.md, docs/adr/0029-accessing-facets.md).
 *
 * A relation is held as a reference on one of its ends, the *holder*, which reaches one entity, its
 * *owner* (docs/adr/0050-data-stores.md#relations). So every change to a relationship, from either
 * end, is a change to the references of some holders. `allows` decides whether a group of them
 * keeps both cardinalities: when the program changes its values, against what those values say,
 * and when it stores them, against what is stored by then.
 */

/** What entities need from the interpreter. */
export interface EntitiesOptions {
  program: CompiledProgram;
  /** The store of each entity, by its affinity, or, in a test case, by its own symbol if it has none. */
  stores: ReadonlyMap<SymbolId, OpenStore>;
  /** A value as native code is given it. */
  toNative: (value: RuntimeValue, position: SourcePosition) => unknown;
  /** A value from native code, of whatever type it has. */
  infer: (value: unknown, position: SourcePosition) => RuntimeValue;
  /** A field's default, which can use the fields that already have values. */
  defaultOf: (field: CompiledModel['fields'][number], fields: ReadonlyMap<string, RuntimeValue>) => Promise<RuntimeValue>;
}

/** A navigation field of an entity. */
interface Navigation extends CompiledNavigationField {
  name: string;
}

/** A change to a holder's reference. `from` is the value of its old owner that the change was made through, if it was. */
interface Step {
  holder: EntityValue;
  to: EntityValue | undefined;
  from?: EntityValue;
  /**
   * Whether the holder must not have another owner already: when a one-to-one relation is changed
   * from its owner's end, the holder would then have two. Changed from the holder's end, its old
   * owner is replaced.
   */
  free?: true;
}

/** One relation, from the end that holds its reference. */
interface Relation {
  holder: SymbolId;
  /** The holder's navigation field, which is its reference, and the owner's, which reaches its holders. */
  reference: string;
  holders: string;
  /** How many holders each owner has, and owners each holder has. */
  holderCardinality: CompiledNavigationField['cardinality'];
  ownerCardinality: CompiledNavigationField['cardinality'];
}

/** Where `allows` finds how things were before the changes. */
interface View {
  /** A holder's owner. */
  owner: (holder: EntityValue) => Promise<EntityValue | undefined>;
  /** Whether an owner has any holder that isn't among those that change. */
  others: (owner: EntityValue, changing: readonly EntityValue[]) => Promise<boolean>;
}

const isSingle = (cardinality: CompiledNavigationField['cardinality']): boolean => cardinality === '1' || cardinality === '0..1';
const needsOne = (cardinality: CompiledNavigationField['cardinality']): boolean => cardinality === '1' || cardinality === '1..*';

const includes = (entities: readonly EntityValue[], entity: EntityValue): boolean => entities.some((other) => sameEntity(other, entity));

const VIOLATION = builtInError('CardinalityViolation');

export class Entities {
  private readonly options: EntitiesOptions;

  constructor(options: EntitiesOptions) {
    this.options = options;
  }

  // ----- Finding -----

  async pageOf(
    symbol: SymbolId,
    query: Pick<Query, 'where' | 'orderBy'>,
    { offset, size }: { offset: number; size: number },
    position: SourcePosition,
  ): Promise<RuntimeValue> {
    for (const [name, value, least] of [
      ['offset', offset, 0],
      ['size', size, 1],
    ] as const) {
      if (!Number.isInteger(value) || value < least) {
        throw new Panic(`\`${name}\` must be a whole number of at least ${String(least)}, but this is ${String(value)}.`, position);
      }
    }
    const { entities, total } = await this.find(symbol, { ...query, offset, size, total: true }, position);
    const number = (value: number): RuntimeValue => ({ kind: 'number', value });
    return {
      kind: 'page',
      entity: symbol,
      fields: new Map<string, RuntimeValue>([
        ['items', { kind: 'array', elements: entities }],
        ['total', number(total)],
        ['offset', number(offset)],
        ['size', number(size)],
      ]),
    };
  }

  async single(symbol: SymbolId, query: Pick<Query, 'where' | 'orderBy'>, position: SourcePosition): Promise<RuntimeValue> {
    // Without an order, a second match means that the program or its data is wrong.
    const ordered = query.orderBy !== undefined;
    const { entities } = await this.find(symbol, { ...query, size: ordered ? 1 : 2 }, position);
    if (entities.length > 1) {
      throw new Panic(`\`single\` found more than one ${nameOf(symbol)}. Narrow its condition, or give it an \`orderBy\` to take the first.`, position);
    }
    return entities[0] ?? builtInError('NotFound');
  }

  /** The entity with an `@id`, or `undefined` if there isn't one. */
  async withId(symbol: SymbolId, id: string, position: SourcePosition): Promise<EntityValue | undefined> {
    const entity = new EntityValue(symbol, id);
    return (await this.tryLoad(entity, position)) === undefined ? undefined : entity;
  }

  private async find(symbol: SymbolId, query: Omit<Query, 'entity'>, position: SourcePosition): Promise<{ entities: EntityValue[]; total: number }> {
    const { entity } = this.type(symbol);
    const { entities, total } = await this.store(symbol).find({ entity: entity.name, ...query }, position);
    return {
      entities: entities.map(({ id, contents }) => {
        const found = new EntityValue(symbol, id);
        if (contents !== undefined) {
          this.fill(found, contents, position);
        }
        return found;
      }),
      total,
    };
  }

  // ----- Memberships -----

  /**
   * The roles a subject has in each membership of a group, or of any group if none is given
   * (docs/adr/0032-authentication.md#memberships), from what is stored now. There is one for each
   * membership, which can have no roles.
   */
  async memberships(subject: EntityValue, group: EntityValue | undefined, position: SourcePosition): Promise<{ group: string; roles: string[] }[]> {
    const memberships: { group: string; roles: string[] }[] = [];
    for (const [symbol, type] of Object.entries(this.options.program.types)) {
      if (type.kind !== 'entity' || type.membership === undefined || !this.options.stores.has(type.affinity ?? symbol)) {
        continue;
      }
      const { membership } = type;
      const groups = this.navigation(symbol, membership.group)?.entity;
      if (this.navigation(symbol, membership.member)?.entity !== subject.entity || groups === undefined || (group !== undefined && groups !== group.entity)) {
        continue;
      }
      const isMember = { op: '=' as const, field: membership.member, value: subject.id };
      const where = group === undefined ? isMember : { op: 'and' as const, of: [isMember, { op: '=' as const, field: membership.group, value: group.id }] };
      const { entities } = await this.find(symbol, { where }, position);
      for (const entity of entities) {
        const held = membership.roles === undefined ? undefined : (await this.load(entity, position)).get(membership.roles);
        const values = held === undefined ? [] : held.kind === 'set' ? held.elements : [held];
        memberships.push({
          group: this.type(groups).entity.group?.kind ?? '',
          roles: values.flatMap((value) => {
            const role = operandOf(value);
            return role?.kind === 'text' ? [role.value] : [];
          }),
        });
      }
    }
    return memberships;
  }

  // ----- Reading -----

  /** A field of an entity, by the name it exposes, or a navigation field, which loads what it needs. */
  async member(entity: EntityValue, name: string, position: SourcePosition): Promise<RuntimeValue> {
    const navigation = this.navigation(entity.entity, name);
    if (navigation === undefined || navigation.held) {
      const contents = await this.load(entity, position);
      return contents.get(navigation === undefined ? this.modelField(entity.entity, name, position) : name) ?? NOTHING;
    }
    const related = await this.related(entity, navigation, position);
    if (!isSingle(navigation.cardinality)) {
      // A copy, since only `add`, `remove` and an assignment change a relationship.
      return { kind: 'set', elements: [...related] };
    }
    const [only] = related;
    if (only === undefined && navigation.cardinality === '1') {
      throw new Panic(`This ${nameOf(entity.entity)} has no ${name}, which it must have.`, position);
    }
    return only ?? NOTHING;
  }

  /** Whether a program can reach a field of an entity by this name. */
  hasField(entity: EntityValue, name: string): boolean {
    return this.navigation(entity.entity, name) !== undefined || Object.hasOwn(this.type(entity.entity).entity.exposed, name);
  }

  /** Whether a member of an entity is a navigation field that reaches many entities, which `add` and `remove` change. */
  isToMany(entity: EntityValue, name: string): boolean {
    const navigation = this.navigation(entity.entity, name);
    return navigation !== undefined && !isSingle(navigation.cardinality);
  }

  /** An entity's contents, loaded if they aren't yet, and then kept. */
  private async load(entity: EntityValue, position: SourcePosition): Promise<Map<string, RuntimeValue>> {
    const contents = await this.tryLoad(entity, position);
    if (contents === undefined) {
      throw new Panic(`This ${nameOf(entity.entity)} is no longer stored, so its fields can't be loaded.`, position);
    }
    return contents;
  }

  /** An entity's contents, or `undefined` if they aren't loaded and it is no longer stored. */
  private async tryLoad(entity: EntityValue, position: SourcePosition): Promise<Map<string, RuntimeValue> | undefined> {
    if (entity.contents !== undefined) {
      return entity.contents;
    }
    const found = await this.store(entity.entity).getOne(this.type(entity.entity).entity.name, entity.id, position);
    return found === undefined ? undefined : this.fill(entity, found.contents, position);
  }

  /** Give an entity the contents its store gave. */
  private fill(entity: EntityValue, stored: Contents, position: SourcePosition): Map<string, RuntimeValue> {
    const contents = readContents(
      this.options.program,
      entity.entity,
      stored,
      (value) => this.options.infer(value, position),
      (what) => this.store(entity.entity).wrong(what, position),
    );
    for (const [name, link] of entity.links) {
      const reference = contents.get(name);
      if (reference?.kind === 'entity' && sameEntity(reference, link)) {
        contents.set(name, link);
      }
    }
    entity.contents = contents;
    entity.stored = this.write(entity, contents, position);
    return contents;
  }

  /** The holders that reach an entity through a navigation field, as this value sees them: what is stored, with its own changes. */
  private async related(entity: EntityValue, navigation: Navigation, position: SourcePosition): Promise<EntityValue[]> {
    const known = entity.related.get(navigation.name);
    if (known !== undefined) {
      return known;
    }
    const reference = navigation.inverse;
    const { entities } = await this.find(navigation.entity, { where: { op: '=', field: reference, value: entity.id } }, position);
    for (const holder of entities) {
      holder.links.set(reference, entity);
      if (holder.contents?.has(reference) === true) {
        holder.contents.set(reference, entity);
      }
    }
    const changed = [...(entity.changed.get(navigation.name) ?? [])];
    const related = entities.filter((holder) => !includes(changed, holder));
    for (const holder of changed) {
      const owner = holder.contents?.get(reference);
      if (owner?.kind === 'entity' && sameEntity(owner, entity)) {
        related.push(holder);
      }
    }
    entity.related.set(navigation.name, related);
    return related;
  }

  // ----- Changing -----

  /**
   * Give an entity's field a value, by the name it exposes, or change a relationship. It gives a
   * `CardinalityViolation`, and changes nothing, if a relation would be broken. It is only stored
   * by `update`.
   */
  async assign(entity: EntityValue, name: string, value: RuntimeValue, position: SourcePosition): Promise<RuntimeValue> {
    const navigation = this.navigation(entity.entity, name);
    if (navigation === undefined) {
      (await this.load(entity, position)).set(this.modelField(entity.entity, name, position), value);
      return NOTHING;
    }
    return this.relate(entity, navigation, value, position);
  }

  /** Clear an entity's optional field, set one back to its default, or clear a relationship. */
  async clear(entity: EntityValue, name: string, position: SourcePosition): Promise<RuntimeValue> {
    const navigation = this.navigation(entity.entity, name);
    if (navigation !== undefined) {
      return this.relate(entity, navigation, NOTHING, position);
    }
    const contents = await this.load(entity, position);
    const modelName = this.modelField(entity.entity, name, position);
    const field = this.type(entity.entity).model.fields.find((candidate) => candidate.name === modelName);
    const value = field?.default === undefined ? NOTHING : await this.options.defaultOf(field, contents);
    if (value.kind === 'nothing') {
      contents.delete(modelName);
    } else {
      contents.set(modelName, value);
    }
    return NOTHING;
  }

  /** Add an entity to a to-many navigation field, or remove it (docs/adr/0035-entity-relationships.md#changing-a-relationship). */
  async addOrRemove(change: 'add' | 'remove', entity: EntityValue, name: string, value: RuntimeValue, position: SourcePosition): Promise<RuntimeValue> {
    const navigation = this.navigation(entity.entity, name);
    if (navigation === undefined || value.kind !== 'entity') {
      throw new Panic(`Only an entity can be in ${name}, not a ${value.kind}.`, position);
    }
    const related = await this.related(entity, navigation, position);
    if (includes(related, value) === (change === 'add')) {
      return NOTHING;
    }
    await this.load(value, position);
    return this.change(navigation, entity.entity, [change === 'add' ? { holder: value, to: entity } : { holder: value, to: undefined, from: entity }], position);
  }

  /** Make a navigation field reach `value`: an entity, a set of them, or `NOTHING`. */
  private async relate(entity: EntityValue, navigation: Navigation, value: RuntimeValue, position: SourcePosition): Promise<RuntimeValue> {
    const wanted = this.entitiesIn(value, position);
    if (navigation.held) {
      await this.load(entity, position);
      return this.change(navigation, entity.entity, [{ holder: entity, to: wanted[0] }], position);
    }
    const related = await this.related(entity, navigation, position);
    const steps: Step[] = [
      ...related.filter((holder) => !includes(wanted, holder)).map((holder) => ({ holder, to: undefined, from: entity })),
      ...wanted.filter((holder) => !includes(related, holder)).map((holder) => ({ holder, to: entity, ...(isSingle(navigation.cardinality) && { free: true as const }) })),
    ];
    for (const { holder } of steps) {
      await this.load(holder, position);
    }
    return this.change(navigation, entity.entity, steps, position);
  }

  private entitiesIn(value: RuntimeValue, position: SourcePosition): EntityValue[] {
    const elements = value.kind === 'nothing' ? [] : value.kind === 'set' ? value.elements : [value];
    return elements.map((element) => {
      if (element.kind !== 'entity') {
        throw new Panic(`A navigation field can only reach entities, not a ${element.kind}.`, position);
      }
      return element;
    });
  }

  /** Change the references of loaded holders, if the values the program holds say that it can. */
  private async change(navigation: Navigation, symbol: SymbolId, steps: Step[], position: SourcePosition): Promise<RuntimeValue> {
    const relation = this.relation(navigation, symbol);
    const owners = this.navigation(this.ownerOf(relation), relation.holders);
    const view: View = {
      owner: (holder) => Promise.resolve(referenceOf(holder, relation)),
      others: async (owner, changing) => owners !== undefined && (await this.related(owner, owners, position)).some((holder) => !includes(changing, holder)),
    };
    if (!(await allows(relation, steps, view))) {
      return VIOLATION;
    }
    for (const step of steps) {
      this.apply(relation, step);
    }
    return NOTHING;
  }

  /** Change both ends of a relationship between the values the program holds. */
  private apply({ reference, holders }: Relation, { holder, to, from }: Step): void {
    for (const owner of [holder.contents?.get(reference), from]) {
      if (owner?.kind === 'entity' && (to === undefined || owner !== to)) {
        const related = owner.related.get(holders);
        if (related !== undefined) {
          owner.related.set(
            holders,
            related.filter((other) => !sameEntity(other, holder)),
          );
        }
        noteChange(owner, holders, holder);
      }
    }
    if (to === undefined) {
      holder.contents?.delete(reference);
      return;
    }
    holder.contents?.set(reference, to);
    const related = to.related.get(holders);
    if (related !== undefined) {
      to.related.set(holders, [...related.filter((other) => !sameEntity(other, holder)), holder]);
    }
    noteChange(to, holders, holder);
  }

  // ----- Storing -----

  /** Store a new entity, from the fields it is given, by the model's names, and navigation fields by theirs. */
  async create(symbol: SymbolId, given: [string, RuntimeValue][], data: RuntimeValue | undefined, position: SourcePosition): Promise<RuntimeValue> {
    const { entity: type, model } = this.type(symbol);
    const contents = new Map<string, RuntimeValue>();
    if (data !== undefined) {
      if (data.kind !== 'object') {
        throw new Panic(`An entity's fields can't be given by a ${data.kind}.`, position);
      }
      for (const [name, value] of data.members) {
        contents.set(name, value);
      }
    }
    const links: [Navigation, EntityValue[]][] = [];
    for (const [name, value] of given) {
      const navigation = this.navigation(symbol, name);
      if (navigation !== undefined) {
        links.push([navigation, this.entitiesIn(value, position)]);
      } else if (value.kind !== 'nothing') {
        contents.set(name, value);
      }
    }
    try {
      for (const index of model.defaultOrder) {
        const field = model.fields[index];
        if (field !== undefined && !contents.has(field.name)) {
          const value = await this.options.defaultOf(field, contents);
          if (value.kind !== 'nothing') {
            contents.set(field.name, value);
          }
        }
      }
    } catch (caught) {
      if (caught instanceof UnavailableDefault) {
        return builtInError('DefaultUnavailable');
      }
      throw caught;
    }

    // Until it is stored it has no `@id`, so no other entity is equal to it.
    const created = new EntityValue(symbol, '');
    created.contents = contents;
    const changes: [Relation, Step[]][] = [];
    for (const [navigation, entities] of links) {
      const steps: Step[] = navigation.held
        ? entities.map((to) => ({ holder: created, to }))
        : entities.map((holder) => ({ holder, to: created, ...(isSingle(navigation.cardinality) && { free: true }) }));
      for (const { holder } of steps) {
        await this.load(holder, position);
      }
      // A new entity needs as many as its relation says that it has.
      if (needsOne(navigation.cardinality) && steps.length === 0) {
        return VIOLATION;
      }
      changes.push([this.relation(navigation, symbol), steps]);
    }
    if (!(await this.storeAllows(changes, position))) {
      return VIOLATION;
    }
    for (const [relation, steps] of changes) {
      for (const { holder, to } of steps) {
        if (holder === created && to !== undefined) {
          contents.set(relation.reference, to);
        }
      }
    }

    const id = await this.store(symbol).create(type.name, this.write(created, contents, position), position);
    if (id === undefined) {
      return this.duplicate(symbol, position);
    }
    created.id = id;
    created.stored = this.write(created, contents, position);
    for (const [relation, steps] of changes) {
      for (const step of steps) {
        this.apply(relation, step);
        if (step.holder !== created && (await this.storeReference(step.holder, relation, position)) !== 'updated') {
          throw this.partly(step.holder, position);
        }
      }
    }
    return created;
  }

  /** Store what has changed in an entity, and in its relationships, after giving the fields in `changes` their values. */
  async update(entity: EntityValue, changes: [string, RuntimeValue][], position: SourcePosition): Promise<RuntimeValue> {
    if (changes.length > 0 && (await this.tryLoad(entity, position)) === undefined) {
      return builtInError('NotFound');
    }
    // Relationships first, since they are the changes that can't always be made.
    for (const [name, value] of changes) {
      const navigation = this.navigation(entity.entity, name);
      const result = navigation === undefined ? NOTHING : await this.relate(entity, navigation, value, position);
      if (result.kind === 'raised') {
        return result;
      }
    }
    for (const [name, value] of changes) {
      if (this.navigation(entity.entity, name) === undefined) {
        entity.contents?.set(name, value);
      }
    }

    const { entity: type } = this.type(entity.entity);
    const own = this.difference(entity, position);
    const relations: [Relation, Step[]][] = [];
    for (const navigation of this.navigations(entity.entity)) {
      const relation = this.relation(navigation, entity.entity);
      const changed = navigation.held
        ? own.names.has(navigation.name)
          ? [entity]
          : []
        : [...(entity.changed.get(navigation.name) ?? [])].filter((holder) => holder !== entity && this.difference(holder, position).names.has(relation.reference));
      if (changed.length === 0) {
        continue;
      }
      const steps = changed.map((holder) => ({ holder, to: referenceOf(holder, relation) }));
      // Both ends of a relation of an entity to itself are checked together.
      const same = relations.find(([other]) => other.holder === relation.holder && other.reference === relation.reference);
      if (same === undefined) {
        relations.push([relation, steps]);
      } else {
        same[1].push(...steps);
      }
    }
    if (own.names.size === 0 && relations.length === 0) {
      return NOTHING;
    }
    if (!(await this.storeAllows(relations, position))) {
      return VIOLATION;
    }

    const store = this.store(entity.entity);
    if (own.names.size > 0) {
      const outcome = await store.update(type.name, entity.id, { set: own.set, clear: own.clear }, position);
      if (outcome !== 'updated') {
        return outcome === 'missing' ? builtInError('NotFound') : this.duplicate(entity.entity, position);
      }
      entity.stored = this.write(entity, entity.contents ?? new Map<string, RuntimeValue>(), position);
    } else if ((await store.getOne(type.name, entity.id, position)) === undefined) {
      return builtInError('NotFound');
    }
    let stored = own.names.size > 0;
    for (const [relation, steps] of relations) {
      for (const { holder } of steps) {
        if (holder === entity) {
          continue;
        }
        const outcome = await this.storeReference(holder, relation, position);
        if (outcome !== 'updated') {
          // Each record is stored completely or not at all, but the group isn't.
          if (stored) {
            throw this.partly(holder, position);
          }
          return outcome === 'missing' ? builtInError('NotFound') : this.duplicate(entity.entity, position);
        }
        stored = true;
      }
    }
    entity.changed.clear();
    return NOTHING;
  }

  /** Remove an entity from its store, and from its relationships. It does nothing if it is already gone. */
  async delete(entity: EntityValue, position: SourcePosition): Promise<RuntimeValue> {
    const { entity: type } = this.type(entity.entity);
    const store = this.store(entity.entity);
    const isStored = async (): Promise<boolean> => (await store.getOne(type.name, entity.id, position)) !== undefined;
    const view = this.storedView(position);
    const cleared: [Relation, EntityValue[]][] = [];
    for (const navigation of this.navigations(entity.entity)) {
      const relation = this.relation(navigation, entity.entity);
      if (navigation.held) {
        // Its owner loses it, and may need to have one.
        const { owner, others } = view(relation);
        const current = needsOne(relation.holderCardinality) ? await owner(entity) : undefined;
        if (current !== undefined && !sameEntity(current, entity) && !(await others(current, [entity]))) {
          return VIOLATION;
        }
        continue;
      }
      const { entities } = await this.find(navigation.entity, { where: { op: '=', field: relation.reference, value: entity.id } }, position);
      const holders = entities.filter((holder) => !sameEntity(holder, entity));
      if (holders.length > 0 && relation.ownerCardinality === '1') {
        return (await isStored()) ? VIOLATION : NOTHING;
      }
      cleared.push([relation, holders]);
    }

    for (const [relation, holders] of cleared) {
      for (const holder of holders) {
        const outcome = await this.store(holder.entity).update(this.type(holder.entity).entity.name, holder.id, { set: {}, clear: [relation.reference] }, position);
        if (outcome === 'duplicate') {
          throw this.partly(holder, position);
        }
      }
      // The values the program already holds say the same.
      for (const holder of entity.related.get(relation.holders) ?? []) {
        holder.contents?.delete(relation.reference);
        holder.stored = without(holder.stored, relation.reference);
      }
    }
    await store.delete(type.name, entity.id, position);
    for (const navigation of this.navigations(entity.entity)) {
      const owner = navigation.held ? entity.contents?.get(navigation.name) : undefined;
      if (owner?.kind === 'entity') {
        const related = owner.related.get(navigation.inverse);
        if (related !== undefined) {
          owner.related.set(
            navigation.inverse,
            related.filter((other) => !sameEntity(other, entity)),
          );
        }
        owner.changed.get(navigation.inverse)?.delete(entity);
      }
    }
    return NOTHING;
  }

  /** Whether the changes to some relations keep their cardinalities, given what is stored now. */
  private async storeAllows(relations: [Relation, Step[]][], position: SourcePosition): Promise<boolean> {
    const view = this.storedView(position);
    for (const [relation, steps] of relations) {
      if (!(await allows(relation, steps, view(relation)))) {
        return false;
      }
    }
    return true;
  }

  private storedView(position: SourcePosition): (relation: Relation) => View {
    return (relation) => ({
      owner: async (holder) => {
        if (holder.id === '') {
          return undefined;
        }
        const found = await this.store(holder.entity).getOne(this.type(holder.entity).entity.name, holder.id, position);
        const id = found?.contents[relation.reference];
        return typeof id === 'string' ? new EntityValue(this.ownerOf(relation), id) : undefined;
      },
      others: async (owner, changing) => {
        if (owner.id === '') {
          return false;
        }
        // One more than those that are changing is enough to find one that isn't.
        const query = { where: { op: '=' as const, field: relation.reference, value: owner.id }, size: changing.length + 1 };
        const { entities } = await this.find(relation.holder, query, position);
        return entities.some((holder) => !includes(changing, holder));
      },
    });
  }

  /** Store a holder's reference, and nothing else that has changed in it. */
  private async storeReference(holder: EntityValue, { reference }: Relation, position: SourcePosition): Promise<'updated' | 'missing' | 'duplicate'> {
    const owner = holder.contents?.get(reference);
    const id = owner?.kind === 'entity' ? owner.id : undefined;
    const changes = id === undefined ? { set: {}, clear: [reference] } : { set: { [reference]: id }, clear: [] };
    const outcome = await this.store(holder.entity).update(this.type(holder.entity).entity.name, holder.id, changes, position);
    if (outcome === 'updated') {
      const rest = without(holder.stored, reference);
      holder.stored = id === undefined ? rest : { ...rest, [reference]: id };
    }
    return outcome;
  }

  /** What has changed in an entity since it was last loaded or stored: the fields to set and to clear, and all their names. */
  private difference(entity: EntityValue, position: SourcePosition): { set: Contents; clear: string[]; names: ReadonlySet<string> } {
    if (entity.contents === undefined) {
      return { set: {}, clear: [], names: new Set() };
    }
    const now = this.write(entity, entity.contents, position);
    const set = Object.fromEntries(
      Object.entries(now).filter(([name, value]) => !Object.hasOwn(entity.stored, name) || !isDeepStrictEqual(value, entity.stored[name])),
    );
    const clear = Object.keys(entity.stored).filter((name) => !Object.hasOwn(now, name));
    return { set, clear, names: new Set([...Object.keys(set), ...clear]) };
  }

  /** An entity's contents as its store is given them, which are new each time. */
  private write(entity: EntityValue, contents: ReadonlyMap<string, RuntimeValue>, position: SourcePosition): Contents {
    return Object.fromEntries(
      [...contents].map(([name, value]): [string, unknown] => {
        if (value.kind === 'entity' && this.navigation(entity.entity, name) !== undefined) {
          return [name, value.id];
        }
        if (holdsEntity(value)) {
          throw new Panic(`${name} can't hold an entity, since stored entities are only linked by relations.`, position);
        }
        return [name, this.options.toNative(value, position)];
      }),
    );
  }

  private duplicate(symbol: SymbolId, position: SourcePosition): RuntimeValue {
    if (this.type(symbol).entity.identity.length === 0) {
      throw this.store(symbol).wrong(`"duplicate" for a ${nameOf(symbol)}, which has no \`identity\``, position);
    }
    return builtInError('Duplicate');
  }

  private partly(holder: EntityValue, position: SourcePosition): Panic {
    return new Panic(`A related ${nameOf(holder.entity)} couldn't be stored, but other records already were.`, position);
  }

  // ----- Declarations -----

  private type(symbol: SymbolId): { entity: CompiledEntity; model: CompiledModel } {
    return entityOf(this.options.program, symbol);
  }

  private store(symbol: SymbolId): OpenStore {
    const { entity } = this.type(symbol);
    const store = this.options.stores.get(entity.affinity ?? symbol);
    if (store === undefined) {
      throw new Panic(`${entity.name} has no data store.`);
    }
    return store;
  }

  /** The model's name for a field an entity exposes. */
  private modelField(symbol: SymbolId, exposed: string, position: SourcePosition): string {
    const { entity } = this.type(symbol);
    const name = Object.hasOwn(entity.exposed, exposed) ? entity.exposed[exposed] : undefined;
    if (name === undefined) {
      throw new Panic(`${entity.name} has no field called ${exposed}.`, position);
    }
    return name;
  }

  private navigation(symbol: SymbolId, name: string): Navigation | undefined {
    const { navigation } = this.type(symbol).entity;
    const field = Object.hasOwn(navigation, name) ? navigation[name] : undefined;
    return field === undefined ? undefined : { ...field, name };
  }

  private navigations(symbol: SymbolId): Navigation[] {
    return Object.entries(this.type(symbol).entity.navigation).map(([name, field]) => ({ ...field, name }));
  }

  /** The relation a navigation field of an entity is an end of. */
  private relation(navigation: Navigation, symbol: SymbolId): Relation {
    const near = this.navigation(navigation.entity, navigation.inverse);
    if (near === undefined) {
      throw new Panic(`The compiled program has no ${navigation.inverse} in ${nameOf(navigation.entity)}.`);
    }
    return navigation.held
      ? { holder: symbol, reference: navigation.name, holders: navigation.inverse, holderCardinality: near.cardinality, ownerCardinality: navigation.cardinality }
      : { holder: navigation.entity, reference: navigation.inverse, holders: navigation.name, holderCardinality: navigation.cardinality, ownerCardinality: near.cardinality };
  }

  private ownerOf(relation: Relation): SymbolId {
    return this.navigation(relation.holder, relation.reference)?.entity ?? '';
  }
}

/** The owner a loaded holder's reference is to. */
function referenceOf(holder: EntityValue, { reference }: Relation): EntityValue | undefined {
  const owner = holder.contents?.get(reference);
  return owner?.kind === 'entity' ? owner : undefined;
}

const without = (contents: Contents, name: string): Contents => Object.fromEntries(Object.entries(contents).filter(([field]) => field !== name));

function noteChange(owner: EntityValue, holders: string, holder: EntityValue): void {
  const changed = owner.changed.get(holders) ?? new Set();
  changed.add(holder);
  owner.changed.set(holders, changed);
}

/** Whether changing some holders' references together keeps both of a relation's cardinalities (docs/adr/0035-entity-relationships.md#enforcing-cardinality). */
async function allows({ holderCardinality, ownerCardinality }: Relation, steps: readonly Step[], view: View): Promise<boolean> {
  if (ownerCardinality === '1' && steps.some(({ to }) => to === undefined)) {
    return false;
  }
  for (const { holder, to, free } of steps) {
    const owner = free === true ? await view.owner(holder) : undefined;
    if (owner !== undefined && to !== undefined && !sameEntity(owner, to)) {
      return false;
    }
  }
  const holders = steps.map(({ holder }) => holder);
  const gaining = (owner: EntityValue): number => steps.filter(({ to }) => to !== undefined && sameEntity(to, owner)).length;
  if (isSingle(holderCardinality)) {
    for (const { to } of steps) {
      if (to !== undefined && (gaining(to) > 1 || (await view.others(to, holders)))) {
        return false;
      }
    }
  }
  if (needsOne(holderCardinality)) {
    for (const { holder } of steps) {
      const owner = await view.owner(holder);
      if (owner !== undefined && gaining(owner) === 0 && !(await view.others(owner, holders))) {
        return false;
      }
    }
  }
  return true;
}

/** Whether a value is an entity, or a collection, an object or a page that holds one. */
function holdsEntity(value: RuntimeValue): boolean {
  switch (value.kind) {
    case 'entity':
    case 'page':
      return true;
    case 'array':
    case 'set':
      return value.elements.some((element) => element !== undefined && holdsEntity(element));
    case 'map':
    case 'object':
      return value.members.some(([, member]) => holdsEntity(member));
    default:
      return false;
  }
}

/** A value that a field is compared with, as a data store is given it: an entity by its `id`, and an enum's by its member's value. */
export function fieldValue(value: RuntimeValue, toNative: (value: RuntimeValue) => unknown): FieldValue {
  return value.kind === 'entity' ? value.id : (toNative(value) as FieldValue);
}
