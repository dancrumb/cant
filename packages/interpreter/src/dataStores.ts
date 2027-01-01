import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Changes, Contents, DataStore, DataStoreImplementation, EntityShape, FieldType, FoundEntity, NativeContext, Query, StoredEntity } from '@dancrumb/cant-native';
import type { CompiledDataStore, CompiledEntity, CompiledModel, CompiledProgram, CompiledTypeRef, SourcePosition, SymbolId } from '@dancrumb/cant-shared';
import { baseOf, EntityValue, nameOf, Panic, type RuntimeValue } from './runtime.ts';
import { inStoreSpan } from './tracing.ts';

/**
 * A program's data stores (docs/adr/0050-data-stores.md): initializing them when the program
 * starts, checking what they give, and representing entities' contents as they hold them. Nothing
 * here puts a parameter's value in a message, since it may be secret.
 */

export interface DataStoresOptions {
  /** The program's root, which stores' modules are loaded from. */
  root: string;
  context: NativeContext;
  /** A store's parameters, as native code is given them. */
  parameters: (store: CompiledDataStore) => Promise<Record<string, unknown>>;
}

export interface DataStoresResult {
  stores: Map<SymbolId, OpenStore>;
  /** Everything wrong with the stores that couldn't be initialized, in the order the program holds them. */
  problems: { store: CompiledDataStore; message: string }[];
}

const messageOf = (caught: unknown): string => (caught instanceof Error ? caught.message : String(caught));

const METHODS = ['getOne', 'find', 'create', 'update', 'delete'] as const;

/** Initialize every data store of a program, at once. */
export async function openDataStores(program: CompiledProgram, options: DataStoresOptions): Promise<DataStoresResult> {
  const stores: DataStoresResult['stores'] = new Map();
  const problems: DataStoresResult['problems'] = [];
  const opened = await Promise.all(
    Object.entries(program.dataStores).map(async ([symbol, store]) => ({ symbol, store, result: await openDataStore(program, symbol, store, options) })),
  );
  for (const { symbol, store, result } of opened) {
    if (typeof result === 'string') {
      problems.push({ store, message: result });
    } else {
      stores.set(symbol, result);
    }
  }
  return { stores, problems };
}

/** A data store, once it is initialized, or what is wrong with it. */
async function openDataStore(program: CompiledProgram, symbol: SymbolId, store: CompiledDataStore, options: DataStoresOptions): Promise<OpenStore | string> {
  let module: Record<string, unknown>;
  try {
    module = (await import(pathToFileURL(resolve(options.root, store.module)).href)) as Record<string, unknown>;
  } catch (caught) {
    return `${store.module} can't be loaded: ${messageOf(caught)}`;
  }
  const implementation = module[store.export];
  if (typeof implementation !== 'function') {
    return `${store.module} doesn't export a function called ${store.export}.`;
  }
  const entities = Object.entries(program.types).flatMap(([id, type]) => (type.kind === 'entity' && type.affinity === symbol ? [shapeOf(program, id, type)] : []));
  const parameters = await options.parameters(store);
  let opened: unknown;
  try {
    opened = await (implementation as DataStoreImplementation)(parameters, { ...options.context, entities });
  } catch (caught) {
    return `${store.export} failed: ${messageOf(caught)}`;
  }
  const missing = METHODS.filter((method) => typeof (opened as Partial<DataStore> | null | undefined)?.[method] !== 'function');
  if (missing.length > 0) {
    return `what ${store.export} gave has no ${missing.map((method) => `\`${method}\``).join(', ')} method.`;
  }
  return new OpenStore(store.name, opened as DataStore, options.context, { traced: true });
}

/** Close every store, and wait for them. Every one is closed, even if another fails, and then the first failure panics. */
export async function closeDataStores(stores: Iterable<OpenStore>): Promise<void> {
  const outcomes = await Promise.allSettled([...stores].map((store) => store.close()));
  const failed = outcomes.find((outcome) => outcome.status === 'rejected');
  if (failed !== undefined) {
    throw failed.reason;
  }
}

/** An initialized data store. What it gives is checked, and anything it throws panics. */
export class OpenStore {
  readonly name: string;
  private readonly store: DataStore;
  private readonly context: NativeContext;
  private readonly traced: boolean;

  /** With `traced`, each call has a span (docs/adr/0056-opentelemetry-traces.md). A test case's never do. */
  constructor(name: string, store: DataStore, context: NativeContext, { traced = false }: { traced?: boolean } = {}) {
    this.name = name;
    this.store = store;
    this.context = context;
    this.traced = traced;
  }

  getOne(entity: string, id: string, position: SourcePosition): Promise<StoredEntity | undefined> {
    return this.span('getOne', entity, async () => {
      const found: unknown = await this.ask(`load a ${entity}`, position, () => this.store.getOne({ entity, id }, this.context));
      if (found === undefined) {
        return undefined;
      }
      const { id: given, contents } = this.found(found, entity, position);
      if (given !== id || contents === undefined) {
        throw this.wrong(given === id ? `a ${entity} without its contents` : `a different ${entity} from the one it was asked for`, position);
      }
      return { id, contents };
    });
  }

  find(query: Query, position: SourcePosition): Promise<{ entities: FoundEntity[]; total: number }> {
    return this.span('find', query.entity, async () => {
      const { entity } = query;
      const result: unknown = await this.ask(`find ${entity} entities`, position, () => this.store.find(query, this.context));
      const { entities, total } = (typeof result === 'object' && result !== null ? result : {}) as { entities?: unknown; total?: unknown };
      if (!Array.isArray(entities)) {
        throw this.wrong('a result with no array of `entities`', position);
      }
      if (query.size !== undefined && entities.length > query.size) {
        throw this.wrong(`more ${entity} entities than it was asked for`, position);
      }
      if (query.total === true && (typeof total !== 'number' || !Number.isInteger(total) || total < entities.length)) {
        throw this.wrong("a `total` that isn't how many entities match", position);
      }
      return { entities: entities.map((found: unknown) => this.found(found, entity, position)), total: typeof total === 'number' ? total : entities.length };
    });
  }

  /** Store a new entity, and give its `id`, or `undefined` if another has the same identity. */
  create(entity: string, contents: Contents, position: SourcePosition): Promise<string | undefined> {
    return this.span('create', entity, async () => {
      const result: unknown = await this.ask(`create a ${entity}`, position, () => this.store.create(entity, contents, this.context));
      if (result === 'duplicate') {
        return undefined;
      }
      return this.found(result, entity, position).id;
    });
  }

  update(entity: string, id: string, changes: Changes, position: SourcePosition): Promise<'updated' | 'missing' | 'duplicate'> {
    return this.span('update', entity, async () => {
      const result: unknown = await this.ask(`update a ${entity}`, position, () => this.store.update({ entity, id }, changes, this.context));
      if (result !== 'updated' && result !== 'missing' && result !== 'duplicate') {
        throw this.wrong('something other than "updated", "missing" or "duplicate"', position);
      }
      return result;
    });
  }

  delete(entity: string, id: string, position: SourcePosition): Promise<void> {
    return this.span('delete', entity, async () => {
      const result: unknown = await this.ask(`delete a ${entity}`, position, () => this.store.delete({ entity, id }, this.context));
      if (result !== 'deleted' && result !== 'missing') {
        throw this.wrong('something other than "deleted" or "missing"', position);
      }
    });
  }

  async close(): Promise<void> {
    try {
      await this.store.close?.();
    } catch (caught) {
      throw new Panic(`The data store ${this.name} couldn't close: ${messageOf(caught)}`);
    }
  }

  /** What to throw when the store gives something it shouldn't (docs/adr/0050-data-stores.md#checking-what-a-store-returns). */
  wrong(what: string, position: SourcePosition): Panic {
    return new Panic(`The data store ${this.name} gave ${what}.`, position);
  }

  /** Make a call, and check what it gives, in a span if the store is traced. */
  private span<T>(operation: string, entity: string, call: () => Promise<T>): Promise<T> {
    return this.traced ? inStoreSpan({ store: this.name, operation, entity }, call) : call();
  }

  private async ask(task: string, position: SourcePosition, call: () => unknown): Promise<unknown> {
    try {
      return await call();
    } catch (caught) {
      throw new Panic(`The data store ${this.name} couldn't ${task}: ${messageOf(caught)}`, position, { cause: caught });
    }
  }

  /** Something with an `id`, and contents if they are given. */
  private found(value: unknown, entity: string, position: SourcePosition): FoundEntity {
    const { id, contents } = (typeof value === 'object' && value !== null ? value : {}) as { id?: unknown; contents?: unknown };
    if (typeof id !== 'string' || id === '') {
      throw this.wrong(`a ${entity} whose \`id\` isn't a string, or is empty`, position);
    }
    if (contents !== undefined && !isPlain(contents)) {
      throw this.wrong(`a ${entity} whose \`contents\` isn't an object`, position);
    }
    return { id, ...(contents !== undefined && { contents }) };
  }
}

const isPlain = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

// ----- Entities, as stores hold them -----

/** The entity a symbol is, and its model. */
export function entityOf(program: CompiledProgram, symbol: SymbolId): { entity: CompiledEntity; model: CompiledModel } {
  const entity = program.types[symbol];
  const model = entity?.kind === 'entity' ? program.types[entity.model] : undefined;
  if (entity?.kind !== 'entity' || model?.kind !== 'model') {
    throw new Panic(`The compiled program has no entity ${symbol}.`);
  }
  return { entity, model };
}

/** Whether a field can have no value. One with a default always has one. */
const canBeEmpty = (field: CompiledModel['fields'][number]): boolean => field.optional && field.default === undefined;

export function shapeOf(program: CompiledProgram, symbol: SymbolId, entity: CompiledEntity): EntityShape {
  const { model } = entityOf(program, symbol);
  return {
    name: entity.name,
    identity: entity.identity.map((field) => 'field' in field ? field.field : field.navigation),
    fields: [
      ...model.fields.map((field) => ({ name: field.name, optional: canBeEmpty(field), type: fieldTypeOf(program, field.type) })),
      ...Object.entries(entity.navigation).flatMap(([name, field]) =>
        field.held ? [{ name, optional: field.cardinality === '0..1', type: 'reference' as const }] : [],
      ),
    ],
  };
}

const FIELD_TYPES = { TEXT: 'text', NUMBER: 'number', BOOLEAN: 'boolean', DATE_TIME: 'dateTime', DURATION: 'duration', FILE: 'file' } as const;

function fieldTypeOf(program: CompiledProgram, type: CompiledTypeRef): FieldType {
  if (type.kind === 'base') {
    return FIELD_TYPES[type.name];
  }
  const declared = type.kind === 'named' ? program.types[type.symbol] : undefined;
  // An enum has the type of its values.
  const value = type.kind === 'enum' ? type.values[0] : declared?.kind === 'enum' ? declared.members[0]?.[1] : undefined;
  return value?.kind ?? 'structure';
}

/** The contents a store gave for an entity, as the program's values: each field of its model, and each reference it holds. */
export function readContents(
  program: CompiledProgram,
  symbol: SymbolId,
  contents: Contents,
  infer: (value: unknown) => RuntimeValue,
  wrong: (what: string) => Panic,
): Map<string, RuntimeValue> {
  const { entity, model } = entityOf(program, symbol);
  const values = new Map<string, RuntimeValue>();
  const reader = new Reader(program, infer, (path, problem) => wrong(`a ${entity.name} whose ${path} ${problem}`));
  const known = new Set<string>();
  for (const field of model.fields) {
    known.add(field.name);
    const value = Object.hasOwn(contents, field.name) ? contents[field.name] : undefined;
    if (value !== undefined) {
      values.set(field.name, reader.read(value, field.type, field.name));
    } else if (!canBeEmpty(field)) {
      throw wrong(`a ${entity.name} without its ${field.name}`);
    }
  }
  for (const [name, field] of Object.entries(entity.navigation)) {
    if (!field.held) {
      continue;
    }
    known.add(name);
    const id = Object.hasOwn(contents, name) ? contents[name] : undefined;
    if (id === undefined && field.cardinality === '1') {
      throw wrong(`a ${entity.name} without its ${name}`);
    }
    if (id !== undefined) {
      if (typeof id !== 'string' || id === '') {
        throw wrong(`a ${entity.name} whose ${name} isn't the \`id\` of a ${nameOf(field.entity)}`);
      }
      values.set(name, new EntityValue(field.entity, id));
    }
  }
  const extra = Object.keys(contents).find((name) => contents[name] !== undefined && !known.has(name));
  if (extra !== undefined) {
    throw wrong(`a ${entity.name} with a field called ${extra}, which it doesn't have`);
  }
  return values;
}

/** Reads values as the types that an entity's model gives them. */
class Reader {
  private readonly program: CompiledProgram;
  private readonly infer: (value: unknown) => RuntimeValue;
  private readonly wrong: (path: string, problem: string) => Panic;

  constructor(program: CompiledProgram, infer: Reader['infer'], wrong: Reader['wrong']) {
    this.program = program;
    this.infer = infer;
    this.wrong = wrong;
  }

  read(value: unknown, type: CompiledTypeRef, path: string): RuntimeValue {
    switch (type.kind) {
      case 'readonly':
        return this.read(value, type.inner, path);
      case 'base': {
        if (type.name === 'FILE') {
          throw new Panic(`The interpreter can't hold a FILE yet, such as ${path}.`);
        }
        const base = baseOf(value);
        if (base?.kind !== FIELD_TYPES[type.name] || (typeof base.value === 'number' && !Number.isFinite(base.value))) {
          throw this.wrong(path, `isn't a ${type.name}`);
        }
        return base;
      }
      case 'enum':
        return this.member(value, type.values, path);
      case 'array': {
        if (!Array.isArray(value)) {
          throw this.wrong(path, "isn't an array");
        }
        const elements: (RuntimeValue | undefined)[] = [];
        for (let index = 0; index < value.length; index++) {
          elements.push(index in value ? this.read(value[index], type.element, `${path}[${String(index)}]`) : undefined);
        }
        return { kind: 'array', elements };
      }
      case 'set':
        if (!(value instanceof Set)) {
          throw this.wrong(path, "isn't a Set");
        }
        return { kind: 'set', elements: [...value].map((element) => this.read(element, type.element, path)) };
      case 'map':
        if (!(value instanceof Map)) {
          throw this.wrong(path, "isn't a Map");
        }
        return {
          kind: 'map',
          members: [...(value as Map<unknown, unknown>)].map(([name, member]): [string, RuntimeValue] => [String(name), this.read(member, type.value, `${path}.${String(name)}`)]),
        };
      case 'named': {
        const declared = this.program.types[type.symbol];
        if (declared?.kind === 'enum') {
          return { kind: 'enum', enum: type.symbol, value: this.member(value, declared.members.map(([, member]) => member), path) };
        }
        if (declared?.kind === 'model') {
          return this.object(value, type.symbol, declared, path);
        }
        break;
      }
      case 'unknown':
        return this.infer(value);
      default:
        break;
    }
    throw new Panic(`The interpreter can't load ${path} yet, which is a ${type.kind}.`);
  }

  private member(value: unknown, values: Extract<CompiledTypeRef, { kind: 'enum' }>['values'], path: string): (typeof values)[number] {
    const base = baseOf(value);
    const found = values.find((member) => member.kind === base?.kind && member.value === base.value);
    if (found === undefined) {
      throw this.wrong(path, "isn't one of its enum's values");
    }
    return found;
  }

  private object(value: unknown, symbol: SymbolId, model: CompiledModel, path: string): RuntimeValue {
    if (!isPlain(value)) {
      throw this.wrong(path, "isn't an object");
    }
    const members: [string, RuntimeValue][] = [];
    for (const field of model.fields) {
      const given = Object.hasOwn(value, field.name) ? value[field.name] : undefined;
      if (given === undefined) {
        if (!canBeEmpty(field)) {
          throw this.wrong(`${path}.${field.name}`, 'has no value');
        }
        continue;
      }
      members.push([field.name, this.read(given, field.type, `${path}.${field.name}`)]);
    }
    return { kind: 'object', model: symbol, members };
  }
}
