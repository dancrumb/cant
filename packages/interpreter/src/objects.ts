import type { CompiledExpression, CompiledModel, CompiledProgram, CompiledTypeRef, SourcePosition, SymbolId } from '@dancrumb/cant-shared';
import { equal, held, nameOf, NOTHING, Panic, type RuntimeObject, type RuntimeValue } from './runtime.ts';
import { familyOf, join, origins, type Collection, type Shared } from './sharing.ts';

/**
 * Making and changing objects and collections (docs/adr/0021-collections.md#changing-collections,
 * docs/adr/0027-object-shapes.md).
 *
 * An object written without a model can be given as one, and stays the same object. So the
 * interpreter holds it once as it was written, and once as each model it is given as, and makes
 * each change to all of them (see sharing.ts). What a model adds, its defaults and the optional
 * fields that were left out, is only in the object as that model.
 */

type Fields = Pick<CompiledModel, 'fields' | 'defaultOrder'>;
type Members = [string, RuntimeValue][];

export class Objects {
  private readonly program: CompiledProgram;
  /** A default's value, which can use the fields that already have values. */
  private readonly evaluate: (value: CompiledExpression, fields: ReadonlyMap<string, RuntimeValue>) => Promise<RuntimeValue>;

  constructor(program: CompiledProgram, evaluate: Objects['evaluate']) {
    this.program = program;
    this.evaluate = evaluate;
  }

  // ----- Making -----

  /** An object of a model, with these members, and its defaults. */
  make(symbol: SymbolId, given: Members, position: SourcePosition): Promise<RuntimeObject> {
    return this.fill(this.model(symbol, position), given, `An object of ${nameOf(symbol)}`, position, symbol);
  }

  /**
   * An object with these fields: the members it is given, then each default of a field it isn't
   * given, in the order the compiler worked out, so that a default can use the fields before it.
   * Its members are in the order of the fields, and a field that is optional and empty isn't one.
   */
  async fill(fields: Fields, given: Members, what: string, position: SourcePosition, model?: SymbolId): Promise<RuntimeObject> {
    const made = new Map<string, RuntimeValue>(given);
    const defaults = new Map<string, RuntimeValue>();
    for (const index of fields.defaultOrder) {
      const field = fields.fields[index];
      if (field?.default !== undefined && !made.has(field.name)) {
        const value = await this.evaluate(field.default, made);
        defaults.set(field.name, value);
        if (value.kind !== 'nothing') {
          made.set(field.name, held(value, field.default.position));
        }
      }
    }
    const members: Members = [];
    for (const field of fields.fields) {
      const value = made.get(field.name);
      if (value !== undefined) {
        members.push([field.name, value]);
      } else if (!field.optional) {
        throw new Panic(`${what} has no value for its field ${field.name}.`, position);
      }
    }
    const object: RuntimeObject = { kind: 'object', ...(model !== undefined && { model }), members };
    origins.set(object, { fields, made, defaults });
    return object;
  }

  /**
   * A value as a type that says more about it than its own: an object as a model, or as a map,
   * which is a copy, and what a collection holds as its elements' type.
   */
  async shape(value: RuntimeValue, type: CompiledTypeRef, position: SourcePosition): Promise<RuntimeValue> {
    switch (type.kind) {
      case 'optional':
      case 'readonly':
        return this.shape(value, type.inner, position);
      case 'named': {
        if (value.kind !== 'object' || value.model === type.symbol || this.program.types[type.symbol]?.kind !== 'model') {
          return value;
        }
        const { fields } = this.model(type.symbol, position);
        return this.view(value, type, async () => {
          const members: Members = [];
          // As it was written, without what another model added.
          for (const [name, member] of original(value).members) {
            const field = fields.find((candidate) => candidate.name === name);
            members.push([name, field === undefined ? member : await this.shape(member, field.type, position)]);
          }
          return this.make(type.symbol, members, position);
        });
      }
      case 'map':
        if (value.kind === 'object') {
          return { kind: 'map', members: await this.shapeMembers(value.members, type.value, position) };
        }
        return value.kind === 'map' ? this.shapeCollection(value, type, type.value, position) : value;
      case 'array':
      case 'set':
        return value.kind === type.kind ? this.shapeCollection(value, type, type.element, position) : value;
      default:
        return value;
    }
  }

  private async shapeCollection(value: Collection, type: CompiledTypeRef, inner: CompiledTypeRef, position: SourcePosition): Promise<RuntimeValue> {
    // One it has been given as before has every change since.
    const known = familyOf(value).views.get(JSON.stringify(type));
    if (known !== undefined) {
      return known;
    }
    if (value.kind === 'map') {
      const members = await this.shapeMembers(value.members, inner, position);
      return members.every(([, member], index) => member === value.members[index]?.[1])
        ? value
        : this.view(value, type, () => Promise.resolve({ kind: 'map', members }));
    }
    const elements: (RuntimeValue | undefined)[] = [];
    for (const element of value.elements) {
      elements.push(element === undefined ? undefined : await this.shape(element, inner, position));
    }
    if (elements.every((element, index) => element === value.elements[index])) {
      return value;
    }
    return this.view(value, type, () =>
      Promise.resolve(value.kind === 'array' ? { kind: 'array', elements } : { kind: 'set', elements: elements.filter((element) => element !== undefined) }),
    );
  }

  private async shapeMembers(members: Members, type: CompiledTypeRef, position: SourcePosition): Promise<Members> {
    const shaped: Members = [];
    for (const [name, member] of members) {
      shaped.push([name, await this.shape(member, type, position)]);
    }
    return shaped;
  }

  /** The one value that stands for `value` as a type, made the first time it is needed. */
  private view(value: Shared, type: CompiledTypeRef, make: () => Promise<Shared>): Promise<RuntimeValue> {
    const family = familyOf(value);
    const key = JSON.stringify(type);
    const known = family.views.get(key);
    if (known !== undefined) {
      return known;
    }
    const made = make().then(
      (view) => {
        join(family, view, type);
        return view;
      },
      (caught: unknown) => {
        // Another use tries again, and fails in its own right.
        family.views.delete(key);
        throw caught;
      },
    );
    family.views.set(key, made);
    return made;
  }

  // ----- Changing -----

  /** Give an object's field a value. */
  async assign(object: RuntimeObject, name: string, value: RuntimeValue, position: SourcePosition): Promise<void> {
    const { members } = familyOf(object);
    // A field that the object was written with is every member's. Any other belongs to one model.
    const shared = original(object).members.some(([member]) => member === name);
    for (const { value: member } of shared ? members : [{ value: object }]) {
      if (member.kind === 'object') {
        const fields = this.fieldsOf(member)?.fields;
        const field = fields?.find((candidate) => candidate.name === name);
        if (member !== object && fields !== undefined && field === undefined) {
          continue;
        }
        this.put(member, name, member === object || field === undefined ? value : await this.shape(value, field.type, position));
      }
    }
  }

  /**
   * Clear an object's optional field, or set it back to its default. A field that the object was
   * written with is only cleared in the object as this model, since without one it always has it.
   */
  async clear(object: RuntimeObject, name: string): Promise<void> {
    const field = this.fieldsOf(object)?.fields.find((candidate) => candidate.name === name);
    let value: RuntimeValue = NOTHING;
    if (field?.default !== undefined) {
      const origin = origins.get(object);
      const known = origin?.defaults.get(name);
      value = known ?? (await this.evaluate(field.default, origin?.made ?? new Map(object.members)));
      origin?.defaults.set(name, value);
    }
    if (value.kind === 'nothing') {
      object.members = object.members.filter(([member]) => member !== name);
    } else {
      this.put(object, name, held(value, field?.default?.position));
    }
  }

  private put(object: RuntimeObject, name: string, value: RuntimeValue): void {
    const at = object.members.findIndex(([member]) => member === name);
    if (at !== -1) {
      object.members[at] = [name, value];
      return;
    }
    // Members are in the order of the model's fields.
    const names = this.fieldsOf(object)?.fields.map((field) => field.name) ?? [];
    object.members = [...object.members, [name, value] as [string, RuntimeValue]].sort(([a], [b]) => names.indexOf(a) - names.indexOf(b));
  }

  /** Put a value in an array's slot or a map's member. */
  async set(collection: Extract<Collection, { kind: 'array' | 'map' }>, key: number | string, value: RuntimeValue, position: SourcePosition): Promise<void> {
    await this.each(collection, value, position, (member, shaped) => {
      if (member.kind === 'array' && typeof key === 'number') {
        // Past the end, this leaves the slots between with no element.
        member.elements[key] = shaped;
      } else if (member.kind === 'map' && typeof key === 'string') {
        const at = member.members.findIndex(([name]) => name === key);
        // A new pair, since a copy of the map can share the old one.
        member.members[at === -1 ? member.members.length : at] = [key, shaped];
      }
    });
  }

  /** Empty an array's slot, which keeps later elements where they are, or remove a map's member. */
  delete(collection: Extract<Collection, { kind: 'array' | 'map' }>, key: number | string): void {
    for (const { value: member } of familyOf(collection).members) {
      if (member.kind === 'array' && typeof key === 'number' && key >= 0 && key < member.elements.length) {
        member.elements[key] = undefined;
      } else if (member.kind === 'map') {
        member.members = member.members.filter(([name]) => name !== key);
      }
    }
  }

  /** Add a value to a set, or remove it. */
  async addOrRemove(change: 'add' | 'remove', set: Extract<Collection, { kind: 'set' }>, value: RuntimeValue, position: SourcePosition): Promise<void> {
    await this.each(set, value, position, (member, shaped) => {
      if (member.kind !== 'set') {
        return;
      }
      const index = member.elements.findIndex((element) => equal(element, value));
      if (change === 'add' && index === -1) {
        member.elements.push(shaped);
      } else if (change === 'remove' && index !== -1) {
        member.elements.splice(index, 1);
      }
    });
  }

  /** Do something with a collection as each type it has been given as, and a value as that type's elements are. */
  private async each(collection: Collection, value: RuntimeValue, position: SourcePosition, change: (member: Shared, shaped: RuntimeValue) => void): Promise<void> {
    for (const { value: member, type } of familyOf(collection).members) {
      const inner = type?.kind === 'map' ? type.value : type?.kind === 'array' || type?.kind === 'set' ? type.element : undefined;
      change(member, inner === undefined || member === collection ? value : await this.shape(value, inner, position));
    }
  }

  private fieldsOf(object: RuntimeObject): Fields | undefined {
    const model = object.model === undefined ? undefined : this.program.types[object.model];
    return model?.kind === 'model' ? model : origins.get(object)?.fields;
  }

  private model(symbol: SymbolId, position: SourcePosition): CompiledModel {
    const model = this.program.types[symbol];
    if (model?.kind !== 'model') {
      throw new Panic(`The compiled program has no model ${symbol}.`, position);
    }
    return model;
  }
}

/** An object as it was first made or written. */
function original(object: RuntimeObject): RuntimeObject {
  const first = familyOf(object).members[0]?.value;
  return first?.kind === 'object' ? first : object;
}
