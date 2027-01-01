import type { BinaryOperator, Cardinality, HttpMethod } from './ast.ts';
import type { BaseValue, EnumValue, Value } from './values.ts';

/**
 * A compiled program: what the compiler gives the interpreter, with every name resolved and
 * every runtime decision that depends on a type made explicit (docs/adr/0039-compiled-programs.md).
 * It is plain data, so it can be written to and read from JSON.
 */
export interface CompiledProgram {
  format: typeof COMPILED_FORMAT;
  /** Identifies this build, so that its source map can be matched with it. */
  build: string;
  entry: ModuleId;
  types: Record<SymbolId, CompiledType>;
  actions: Record<SymbolId, CompiledAction>;
  constants: Record<SymbolId, CompiledConstant>;
  /** Every secret the program's modules declare, which are read when it starts (docs/adr/0049-secrets.md). */
  secrets: Record<SymbolId, CompiledSecret>;
  /** Every data store that an entity has an affinity with (docs/adr/0050-data-stores.md). */
  dataStores: Record<SymbolId, CompiledDataStore>;
  relations: CompiledRelation[];
  permissions: CompiledPermissions[];
  /** The entry module's triggers, the only ones that take effect. */
  triggers: CompiledTrigger[];
}

/** The version of the compiled program's structure, which the interpreter checks. */
export const COMPILED_FORMAT = 8;

/** The source of each module, kept apart from the compiled program (docs/adr/0039-compiled-programs.md). */
export interface SourceMap {
  format: typeof COMPILED_FORMAT;
  build: string;
  sources: Record<ModuleId, string>;
}

/** A module: its file's path relative to the program's root, such as `lib/payments.cant`, or `cant::IO`. */
export type ModuleId = string;

/** A declaration: its module, `#`, and its name, such as `lib/payments.cant#ChargeCard`. */
export type SymbolId = string;

/** Where something is in a module, with 1-based lines and columns. */
export interface SourcePosition {
  module: ModuleId;
  start: { line: number; column: number };
  end: { line: number; column: number };
}

// ----- Types -----


export type CompiledTypeRef =
  | { kind: 'base'; name: 'TEXT' | 'NUMBER' | 'BOOLEAN' | 'DATE_TIME' | 'DURATION' | 'FILE' }
  | { kind: 'unknown' }
  /** The element type of an empty collection whose type nothing decides. */
  | { kind: 'nothing' }
  | { kind: 'named'; symbol: SymbolId }
  | { kind: 'enum'; values: BaseValue[] }
  | { kind: 'array' | 'set'; element: CompiledTypeRef }
  | { kind: 'map'; value: CompiledTypeRef }
  | { kind: 'optional'; inner: CompiledTypeRef }
  /** `readonly T`. The compiler has checked that nothing changes it (docs/adr/0054-read-only-values.md). */
  | { kind: 'readonly'; inner: CompiledTypeRef }
  /** `SECRET(T)` (docs/adr/0049-secrets.md). */
  | { kind: 'secret'; inner: CompiledTypeRef }
  /** `PAGE(E)`, what `pageOf` gives (docs/adr/0051-storing-and-finding-entities.md). */
  | { kind: 'page'; entity: SymbolId }
  /** An anonymous model's type, from an object value. */
  | { kind: 'object'; fields: Record<string, CompiledTypeRef> }
  /** `ERROR`, any error, on the right of `instanceOf`. */
  | { kind: 'anyError' }
  /** The type of `@subject` before it is narrowed. */
  | { kind: 'subject' }
  /**
   * The type of `@stdin`, or of `@stdout` and `@stderr` (docs/adr/0040-standard-streams.md). With
   * `file`, a `FILE` can be given too, as to `cant::IO`'s `ReadStream` (docs/adr/0042-io.md).
   */
  | { kind: 'stream'; direction: 'input' | 'output'; file?: true }
  /** `Collection<T>`, in a standard library action's signature (docs/adr/0021-collections.md). */
  | { kind: 'collection'; element: CompiledTypeRef }
  /** A standard library action's type parameter (docs/adr/0043-standard-library-generics.md). */
  | { kind: 'typeParameter'; name: string };

export type CompiledType = CompiledEnum | CompiledModel | CompiledError | CompiledEntity;

export interface CompiledEnum {
  kind: 'enum';
  members: [name: string, value: BaseValue][];
}

export interface CompiledField {
  name: string;
  type: CompiledTypeRef;
  optional: boolean;
  default?: CompiledExpression;
}

export interface CompiledModel {
  kind: 'model';
  fields: CompiledField[];
  /** The order to work out defaults in, as indexes into `fields`. */
  defaultOrder: number[];
}

export interface CompiledError {
  kind: 'error';
  data?: { model: SymbolId } | { fields: CompiledField[]; defaultOrder: number[] };
}

export interface CompiledEntity {
  kind: 'entity';
  /** The entity's name, which its data store knows it by. */
  name: string;
  /** The data store that holds it. */
  affinity?: SymbolId;
  model: SymbolId;
  /** The fields a program sees, by their names, each naming the model's field it holds. */
  exposed: Record<string, string>;
  identity: ({ field: string } | { navigation: string })[];
  navigation: Record<string, CompiledNavigationField>;
  subject: boolean;
  group?: { kind: string; roles: string[] };
  membership?: { member: string; group: string; roles?: string };
}

export interface CompiledNavigationField {
  entity: SymbolId;
  cardinality: Cardinality;
  inverse: string;
  /** An index into `relations`. */
  relation: number;
  /** Whether this entity's stored contents hold the reference (docs/adr/0050-data-stores.md). */
  held: boolean;
}

export interface CompiledRelationEnd {
  entity: SymbolId;
  field: string;
  cardinality: Cardinality;
}

export interface CompiledRelation {
  left: CompiledRelationEnd;
  right: CompiledRelationEnd;
}

export interface CompiledPermissions {
  group: string;
  role?: string;
  permissions: string[];
}

// ----- Secrets -----

/** A secret, without its value, which only the interpreter reads (docs/adr/0049-secrets.md). */
export interface CompiledSecret {
  /** The name its store is asked for. */
  name: string;
  /** `TEXT`, or a model, which its store holds as JSON. */
  type: CompiledTypeRef;
  store:
    /** A native module's path, relative to the program's root, and the store it exports. */
    | { kind: 'native'; module: string; export: string }
    /** Provided by the interpreter, as `cant::Secrets#Environment` is. */
    | { kind: 'standard'; symbol: SymbolId };
  position: SourcePosition;
}

// ----- Data stores -----

/** A data store's implementation and parameters (docs/adr/0050-data-stores.md). */
export interface CompiledDataStore {
  /** The name it is declared with. */
  name: string;
  /** A native module's path, relative to the program's root, and the implementation it exports. */
  module: string;
  export: string;
  /** Constant expressions, which can also reveal a secret. A secret is only ever a reference. */
  parameters: Record<string, CompiledExpression>;
  position: SourcePosition;
}

// ----- Actions and triggers -----

export interface CompiledParameter {
  name: string;
  type: CompiledTypeRef;
  optional: boolean;
  default?: CompiledExpression;
}

export interface CompiledAction {
  parameters: CompiledParameter[];
  returns: CompiledTypeRef | { kind: 'void' };
  /** Whether the return type is marked `?`. */
  optional: boolean;
  /** Every error its callers might get, or `all` for `raises @all`. */
  raises: SymbolId[] | 'all';
  /** The order to work out defaults in, as indexes into `parameters`. */
  defaultOrder: number[];
  implementation:
    | { kind: 'body'; locals: number; body: CompiledStatement[] }
    /** A native module's path, relative to the program's root. */
    | { kind: 'native'; module: string }
    /** Provided by the interpreter, as the standard library is. */
    | { kind: 'standard' };
  position?: SourcePosition;
}

export interface CompiledAssertion {
  test: CompiledExpression;
  message: CompiledExpression;
}

/** How an `HttpRequest` trigger is reached, and how it replies (docs/adr/0053-http-requests.md). */
export interface CompiledHttp {
  method: HttpMethod;
  /** The path's segments, with their text percent-decoded. */
  segments: ({ text: string } | { parameter: string })[];
  /** Whether a path with segments ends with `/`. */
  trailingSlash: boolean;
  /**
   * What the request's body must hold, if the trigger uses it: the fields it is read for one by one,
   * which are the members of `@request.body`, and the models that all of it is read as.
   */
  request?: { fields: { name: string; type: CompiledTypeRef; optional: boolean }[]; models: SymbolId[] };
  /**
   * The arguments that are entities, by parameter name, with the path parameter that holds each one's
   * `@id`. They aren't in the trigger's `arguments`.
   */
  entities: Record<string, { entity: SymbolId; parameter: string }>;
  /** The status of a reply when the action succeeds. */
  statusCode: number;
  /** The reply's body, if it isn't what the action returned. A member that is empty is left out of it. */
  body?: CompiledExpression;
  /** The type of `body`, for describing the reply (docs/adr/0057-openapi-documents.md). */
  bodyType?: CompiledTypeRef;
  /** The reply's own headers, whose values are all text. */
  headers: [name: string, value: CompiledExpression][];
  /** The status for each error that a client is told about. */
  errors: Record<SymbolId, number>;
}

/**
 * A constant's value. Where it holds an object or a collection that belongs to another constant, it
 * says where that is, so that every use of a constant gives the same one, even once the program has
 * been written as JSON (docs/adr/0054-read-only-values.md#constants).
 */
export type CompiledConstant =
  | BaseValue
  | EnumValue
  | { kind: 'object'; model?: SymbolId; members: [name: string, value: CompiledConstant][] }
  | { kind: 'map'; members: [name: string, value: CompiledConstant][] }
  | { kind: 'array' | 'set'; elements: CompiledConstant[] }
  /** The value of `symbol`, or, with a `path`, of the member it leads to, through one object after another. */
  | { kind: 'constant'; symbol: SymbolId; path: string[] };

export interface CompiledTrigger {
  action: SymbolId;
  source: string;
  parameters: Record<string, Value>;
  /** A test case's subject: an entity, and its model's fields (docs/adr/0037-test-case-trigger-source.md). */
  subject?: { entity: SymbolId; fields: Value };
  /** The value a test case gives each secret it uses, which must never be a real one (docs/adr/0052-running-tests.md#secrets). */
  secrets?: Record<SymbolId, Value>;
  /** Its arguments, by parameter name. Their code has no locals. */
  arguments: Record<string, CompiledExpression>;
  auth?: CompiledExpression;
  assertions: CompiledAssertion[];
  /** An `HttpRequest` trigger's settings, which no other trigger has. */
  http?: CompiledHttp;
  position: SourcePosition;
}

// ----- Code -----

interface At {
  position: SourcePosition;
}

/** A condition in a query, as a data store is given it, but with expressions for its values. Fields have the model's names. */
export type CompiledCondition =
  | { op: 'and' | 'or'; of: CompiledCondition[] }
  | { op: 'not'; of: CompiledCondition }
  | { op: '=' | '!=' | '<' | '<=' | '>' | '>='; field: string; value: CompiledExpression }
  | { op: 'in'; field: string; values: CompiledExpression }
  | { op: 'empty'; field: string };

export interface CompiledOrder {
  field: string;
  direction: 'asc' | 'desc';
}

/** An argument left out of a call, so the parameter's default is used, or it is left empty. */
export interface OmittedArgument {
  type: 'omitted';
}

export type CompiledExpression = At &
  (
    | { type: 'value'; value: Value }
    | { type: 'constant'; symbol: SymbolId }
    /** A secret, whose value stays a `SECRET` until it is revealed. */
    | { type: 'secret'; symbol: SymbolId }
    | { type: 'local'; slot: number }
    /** Another field of the object whose default is being worked out. */
    | { type: 'field'; name: string }
    | { type: 'builtIn'; name: string }
    /** All of the request's body, read as an object of a model (docs/adr/0053-http-requests.md). */
    | { type: 'requestBody'; model: SymbolId }
    | { type: 'template'; parts: (string | CompiledExpression)[] }
    | { type: 'array' | 'set'; element: CompiledTypeRef; elements: CompiledExpression[] }
    | { type: 'map'; value: CompiledTypeRef; members: [string, CompiledExpression][] }
    | { type: 'object'; members: [string, CompiledExpression][] }
    /** Make an object value into an object of a model, filling in its defaults. */
    | { type: 'construct'; model: SymbolId; value: CompiledExpression }
    /**
     * Use a value that is, or holds, an object written without a model as a type that says more
     * about it: as an object of a model, which stays the same object, or as a map, which is a copy
     * (docs/adr/0027-object-shapes.md).
     */
    | { type: 'shape'; to: CompiledTypeRef; value: CompiledExpression }
    /** A new map holding the fields of an object of a named model that have values, given for a {UNKNOWN}. */
    | { type: 'copyToMap'; value: CompiledExpression }
    /** Check a value against an enum's values, raising InvalidEnumValue if it isn't one. */
    | { type: 'toEnum'; enum: CompiledTypeRef; value: CompiledExpression }
    /** Use the value of a result that may hold an error, panicking if it does. */
    /**
     * Use a result that may hold an error. If it does, the action ends with the error, or, when it
     * is `ignored`, the program panics (docs/adr/0023-error-handling.md). In a model field's
     * default, `unavailable` means that the error makes the default unavailable
     * (docs/adr/0027-object-shapes.md).
     */
    | { type: 'unwrap'; value: CompiledExpression; ignored: boolean; unavailable?: true }
    | { type: 'member'; object: CompiledExpression; name: string }
    | { type: 'index'; object: CompiledExpression; index: CompiledExpression }
    | { type: 'call'; action: SymbolId; arguments: (CompiledExpression | OmittedArgument)[] }
    /** A call to a standard library action, whose signature isn't written down yet, with its arguments as written. */
    | { type: 'callStandard'; action: SymbolId; arguments: { name?: string; value: CompiledExpression }[] }
    | { type: 'unary'; operator: '!' | '-' | 'isEmpty' | 'ignore' | 'reveal'; argument: CompiledExpression }
    | { type: 'binary'; operator: BinaryOperator; left: CompiledExpression; right: CompiledExpression }
    | { type: 'instanceOf'; value: CompiledExpression; target: CompiledTypeRef }
    | { type: 'can'; permission: string; group?: CompiledExpression }
    /** `@subject is <entity>`, `@subject is @anonymous` or `@subject is @defined`. */
    | { type: 'is'; target: { entity: SymbolId } | { builtIn: 'anonymous' | 'defined' } }
    | { type: 'hasRole'; role: string; group: CompiledExpression }
    /** The operations on stored entities (docs/adr/0051-storing-and-finding-entities.md). */
    | {
        type: 'pageOf';
        entity: SymbolId;
        where?: CompiledCondition;
        orderBy: CompiledOrder[];
        offset?: CompiledExpression;
        size: CompiledExpression;
      }
    | { type: 'single'; entity: SymbolId; where?: CompiledCondition; orderBy: CompiledOrder[] }
    /** Fields by the model's names, and navigation fields by theirs. `data` is a value of the model. */
    | { type: 'create'; entity: SymbolId; fields: [string, CompiledExpression][]; data?: CompiledExpression }
    | { type: 'update'; entity: SymbolId; target: CompiledExpression; changes: [string, CompiledExpression][] }
    | { type: 'deleteEntity'; entity: SymbolId; target: CompiledExpression }
  );

/** Where an assignment or `delete` puts its value: a member or an element. */
export type CompiledTarget =
  | Extract<CompiledExpression, { type: 'member' }>
  /** `fields` are those the index can name, when it isn't a collection's. */
  | (Extract<CompiledExpression, { type: 'index' }> & { fields?: Record<string, { type: CompiledTypeRef; required: boolean }> });

export type CompiledStatement = At &
  (
    /** `defers` holds the errors that end the action if the expression gives one; it ignores any others. */
    | { type: 'expression'; expression: CompiledExpression; defers?: SymbolId[] | 'all' }
    /** Give a local its value. */
    | { type: 'let'; slot: number; value: CompiledExpression }
    /** `ignored` when the statement is under `ignore`, so the errors it can raise are ignored. */
    | { type: 'assign'; target: CompiledTarget; value: CompiledExpression; ignored: boolean }
    | { type: 'delete'; target: CompiledTarget; ignored: boolean }
    | { type: 'return'; value?: CompiledExpression | { type: 'nothing' } }
    | { type: 'raise'; error: SymbolId; data?: CompiledExpression }
    | { type: 'pass'; value: CompiledExpression }
    | { type: 'assert'; test: CompiledExpression; message?: CompiledExpression }
    | { type: 'break' }
    | { type: 'continue' }
    | { type: 'for'; slot: number; iterable: CompiledExpression; body: CompiledStatement[] }
    | { type: 'while'; test: CompiledExpression; body: CompiledStatement[] }
    | { type: 'if'; test: CompiledExpression; then: CompiledStatement[]; else?: CompiledStatement[] }
  );
