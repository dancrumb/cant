import { accessSync, constants, createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

/**
 * The native API (docs/adr/0036-native-modules.md): what native Cant modules, including the
 * standard library's, are written against. Each class is recognised by a brand, not by
 * `instanceof`, so values made by one copy of this package are recognised by another.
 */

const brand = (name: string): symbol => Symbol.for(`@dancrumb/cant-native:${name}`);
const ERROR = brand('CantError');
const DURATION = brand('CantDuration');
const FILE = brand('CantFile');

const branded = (value: unknown, mark: symbol): boolean =>
  typeof value === 'object' && value !== null && Reflect.get(value, mark) === true;

/** What a native action is given besides its arguments (docs/adr/0036-native-modules.md#calling-a-native-action). */
export interface NativeContext {
  /** Aborted if the call times out. */
  signal: AbortSignal;
}

/**
 * A native action's implementation: it takes its arguments, by parameter name, and its context,
 * and returns the action's value, or a `Promise` of it. It raises one of the action's errors by
 * throwing a `CantError`.
 */
export type NativeAction = (args: Record<string, unknown>, context: NativeContext) => unknown;

/**
 * A `secretsStore`'s implementation (docs/adr/0049-secrets.md): it gives the value of the secret
 * with a name, or `undefined` if it has none. It throws if it fails, and must not put a secret's
 * value in the error, whose message is reported.
 */
export interface SecretsStore {
  get(name: string, context: NativeContext): string | undefined | Promise<string | undefined>;
}

/**
 * What a data store is given besides its parameters when it is initialized
 * (docs/adr/0050-data-stores.md#the-implementation).
 */
export interface DataStoreContext extends NativeContext {
  /** Each entity that has an affinity with the store. */
  entities: EntityShape[];
}

/**
 * A `dataStore`'s implementation (docs/adr/0050-data-stores.md): it takes the store's parameters,
 * by name, and gives the store. It throws if it can't, and must not put a parameter's value in the
 * error, whose message is reported.
 */
export interface DataStoreImplementation {
  (parameters: Record<string, unknown>, context: DataStoreContext): DataStore | Promise<DataStore>;
  /** The dialect of SQL that its database uses, such as `"sqlite"` or `"postgres"`, or `"none"` if it doesn't use SQL. */
  dialect: string;
}

/** An entity, as a data store holds it. */
export interface EntityShape {
  name: string;
  /** The fields that identify an entity, if it has any. */
  identity: string[];
  fields: { name: string; optional: boolean; type: FieldType }[];
}

/** An enum has the type of its values. A `reference` is a link to another entity, and a `structure` is a collection, a model or an UNKNOWN. */
export type FieldType = 'text' | 'number' | 'boolean' | 'dateTime' | 'duration' | 'file' | 'reference' | 'structure';

/** An entity's fields, by their names in its model. An optional field with no value has no property. */
export type Contents = Record<string, unknown>;

/** An entity, by whichever of its facets the interpreter has: at least one of `id` and `contents`. If there is an `id`, it picks out the entity. */
export interface EntityFacets {
  /** The entity's type, by name, such as `"User"`. */
  entity: string;
  /** The identifier facet, `@id`. */
  id?: string;
  /** The contents facet. Without an `id`, it has every one of the entity's `identity` fields. */
  contents?: Contents;
}

export interface StoredEntity {
  id: string;
  contents: Contents;
}

/** An entity that `find` found. Its contents are loaded with `getOne` when they are needed, if they are left out. */
export interface FoundEntity {
  id: string;
  contents?: Contents;
}

/** The fields to give a value, and the optional fields to empty. Any other field keeps its stored value. */
export interface Changes {
  set: Contents;
  clear: string[];
}

/** A value that a field can be compared with. A reference is compared by its `id`. */
export type FieldValue = string | number | boolean | Date | CantDuration;

/** Which entities to find (docs/adr/0050-data-stores.md#finding-entities). A comparison with a field that has no value is false, even with `!=`. */
export type Condition =
  | { op: 'and' | 'or'; of: Condition[] }
  | { op: 'not'; of: Condition }
  | { op: '=' | '!=' | '<' | '<=' | '>' | '>='; field: string; value: FieldValue }
  | { op: 'in'; field: string; values: FieldValue[] }
  | { op: 'empty'; field: string };

export interface Query {
  entity: string;
  /** Every entity of the type matches when this is left out. */
  where?: Condition;
  /** Entities with no value for a field come last, whichever the direction. */
  orderBy?: { field: string; direction: 'asc' | 'desc' }[];
  /** How many matching entities to skip. */
  offset?: number;
  /** The most entities to give. Every one is given when this is left out. */
  size?: number;
  /** Whether to count every match. */
  total?: boolean;
}

type Awaitable<T> = T | Promise<T>;

/**
 * Somewhere that entities are stored (docs/adr/0050-data-stores.md). Each `create`, `update` and
 * `delete` happens completely or not at all. Anything that goes wrong, apart from the results
 * here, is thrown.
 */
export interface DataStore {
  getOne(target: EntityFacets, context: NativeContext): Awaitable<StoredEntity | undefined>;
  find(query: Query, context: NativeContext): Awaitable<{ entities: FoundEntity[]; total?: number }>;
  create(entity: string, contents: Contents, context: NativeContext): Awaitable<{ id: string } | 'duplicate'>;
  update(target: EntityFacets, changes: Changes, context: NativeContext): Awaitable<'updated' | 'missing' | 'duplicate'>;
  delete(target: EntityFacets, context: NativeContext): Awaitable<'deleted' | 'missing'>;
  /** Called when the program ends, and awaited. */
  close?(): Awaitable<void>;
}

/**
 * One of a native action's errors (docs/adr/0036-native-modules.md#errors), named as its `raises`
 * clause names it, with the error's `data`, if it has any.
 */
export class CantError extends Error {
  readonly [ERROR] = true;
  /** The error, such as `"PaymentDeclined"`. */
  readonly error: string;
  /** The error's `data`, which is checked against its `data` model. */
  readonly data: unknown;

  constructor(error: string, data?: unknown) {
    super(`Cant error ${error}`);
    this.name = 'CantError';
    this.error = error;
    this.data = data;
  }

  static is(value: unknown): value is CantError {
    return branded(value, ERROR);
  }
}

/** A `DURATION`: a whole number of milliseconds, which can be negative (docs/adr/0026-dates-and-times.md). */
export class CantDuration {
  readonly [DURATION] = true;
  readonly milliseconds: number;

  constructor(milliseconds: number) {
    if (!Number.isInteger(milliseconds)) {
      throw new RangeError(`A DURATION is a whole number of milliseconds, not ${String(milliseconds)}.`);
    }
    this.milliseconds = milliseconds;
  }

  static is(value: unknown): value is CantDuration {
    return branded(value, DURATION);
  }
}

/**
 * A `FILE` (docs/adr/0015-files.md, docs/adr/0017-faceted-types.md), with a method for each of
 * its facets. It is made from one facet, and the others are derived from it when they are asked for.
 */
export class CantFile {
  readonly [FILE] = true;
  readonly #url: URL;
  /** Its contents, when it was made from them rather than from a URL. */
  readonly #contents: Blob | undefined;

  private constructor(url: URL, contents?: Blob) {
    this.#url = url;
    this.#contents = contents;
  }

  /** The URL that points to the file, its identifier facet. It never fails. */
  url(): URL {
    return new URL(this.#url);
  }

  /**
   * A fresh stream of the file's contents. It throws if they can't be reached, such as when the
   * file its URL points to no longer exists, or the stream fails when it is read.
   */
  stream(): ReadableStream<Uint8Array> {
    if (this.#contents !== undefined) {
      return this.#contents.stream();
    }
    if (this.#url.protocol === 'file:') {
      const path = fileURLToPath(this.#url);
      accessSync(path, constants.R_OK);
      return Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>;
    }
    const url = this.#url;
    let body: ReadableStreamDefaultReader<Uint8Array> | undefined;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (body === undefined) {
          const response = await fetch(url);
          if (!response.ok || response.body === null) {
            throw new Error(`Can't read ${url.href}: ${String(response.status)} ${response.statusText}`);
          }
          body = response.body.getReader();
        }
        const { done, value } = await body.read();
        if (done) {
          controller.close();
        } else {
          controller.enqueue(value);
        }
      },
    });
  }

  /** The file's contents as a `Blob`. It rejects if they can't be reached. */
  async blob(): Promise<Blob> {
    return this.#contents ?? (await new Response(this.stream()).blob());
  }

  /** A `FILE` at a URL. */
  static fromUrl(url: URL | string): CantFile {
    return new CantFile(new URL(url));
  }

  /** A `FILE` that holds a blob, whose URL is a `data:` URL of its contents (docs/adr/0017-faceted-types.md). */
  static async fromBlob(blob: Blob): Promise<CantFile> {
    const bytes = Buffer.from(await blob.arrayBuffer());
    const type = blob.type === '' ? 'application/octet-stream' : blob.type;
    return new CantFile(new URL(`data:${type};base64,${bytes.toString('base64')}`), blob);
  }

  /** A `FILE` that holds what a stream gives, read to its end. */
  static async fromStream(stream: ReadableStream<Uint8Array>, type = ''): Promise<CantFile> {
    const blob = await new Response(stream).blob();
    return CantFile.fromBlob(type === '' ? blob : new Blob([blob], { type }));
  }

  static is(value: unknown): value is CantFile {
    return branded(value, FILE);
  }
}
