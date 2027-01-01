import { CantDuration, type Contents } from '@dancrumb/cant-native';
import type { BaseValue, EnumValue, SourcePosition, SymbolId } from '@dancrumb/cant-shared';
import { origins, sameShared } from './sharing.ts';

/** The values a program has while it runs, and the ways it can stop. */

/**
 * A panic (docs/adr/0023-error-handling.md): something the program can't handle, which stops it,
 * at `position` when the interpreter knows where.
 */
export class Panic extends Error {
  readonly position: SourcePosition | undefined;

  constructor(message: string, position?: SourcePosition, options?: ErrorOptions) {
    super(message, options);
    this.name = 'Panic';
    this.position = position;
  }
}

/** An error that an action gave its trigger, and that nothing handled (docs/adr/0025-trigger-sources.md#errors-that-reach-a-trigger). */
export class UnhandledError extends Panic {
  /** The error's symbol ID. */
  readonly error: string;

  constructor(error: string, message: string, position: SourcePosition) {
    super(message, position);
    this.error = error;
  }
}

/**
 * An unchecked result that held an error when it was used, which ends the action, and gives the
 * error to its caller (docs/adr/0023-error-handling.md). It never leaves `call`.
 */
export class Deferral extends Error {
  readonly result: RuntimeValue;

  constructor(result: RuntimeValue) {
    super('An error was deferred outside an action.');
    this.name = 'Deferral';
    this.result = result;
  }
}

/** A model field's default that couldn't be worked out, which `create` gives as `DefaultUnavailable` (docs/adr/0027-object-shapes.md). */
export class UnavailableDefault extends Panic {}

/** A value that isn't one of an enum's (docs/adr/0013-enums.md): a call it is an argument of, or `ignore`, can give the error as its result. */
export class FailedConversion extends Deferral {}

/**
 * An entity (docs/adr/0051-storing-and-finding-entities.md): what the program last saw of a
 * stored entity, and the changes it has made since. Finding an entity twice gives two of these.
 */
export class EntityValue {
  readonly kind = 'entity';
  readonly entity: SymbolId;
  id: string;
  /**
   * The model's fields that have a value, and the references it holds, by name. It is `undefined`
   * until it is loaded, when a field is first used (docs/adr/0029-accessing-facets.md).
   */
  contents: Map<string, RuntimeValue> | undefined;
  /** The contents as they were last loaded or stored, which `update` compares them with. */
  stored: Contents = {};
  /** The entities that hold a reference to this one, by the navigation field that reaches them, once loaded. */
  readonly related = new Map<string, EntityValue[]>();
  /** Those whose reference to or from this entity has changed, which `update` stores with it. */
  readonly changed = new Map<string, Set<EntityValue>>();
  /** The entities its references are to, when they are already known. */
  readonly links = new Map<string, EntityValue>();

  constructor(entity: SymbolId, id: string) {
    this.entity = entity;
    this.id = id;
  }
}

/** Whether two entities are the same one: they have the same type and `@id`. */
export const sameEntity = (a: EntityValue, b: EntityValue): boolean => a === b || (a.entity === b.entity && a.id === b.id);

/**
 * An object (docs/adr/0027-object-shapes.md): of a named model, or of an anonymous one when
 * `model` is missing. Unlike a constant's, its members can be collections and entities.
 */
export interface RuntimeObject {
  kind: 'object';
  /** The model's symbol ID. */
  model?: SymbolId;
  members: [name: string, value: RuntimeValue][];
}

/** A value while the program runs: a Cant value, a standard stream, or what a call gives. */
export type RuntimeValue =
  | BaseValue
  | EnumValue
  | RuntimeObject
  | { kind: 'stream'; name: 'stdin' | 'stdout' | 'stderr' }
  /** An array (docs/adr/0021-collections.md#arrays): its elements, in order, with `undefined` for an empty slot. */
  | { kind: 'array'; elements: (RuntimeValue | undefined)[] }
  /** A set (docs/adr/0021-collections.md#sets): its elements, in their stable order. */
  | { kind: 'set'; elements: RuntimeValue[] }
  /** A map (docs/adr/0021-collections.md#maps): its members, by name, in their stable order. */
  | { kind: 'map'; members: [name: string, value: RuntimeValue][] }
  /**
   * A `SECRET`, whose value only `reveal` gives (docs/adr/0049-secrets.md). It has no value when a
   * test case didn't give it one (docs/adr/0052-running-tests.md#secrets).
   */
  | { kind: 'secret'; name: string; value?: RuntimeValue }
  /** `@subject`, when there is no subject. Any other subject is an entity (docs/adr/0010-security.md). */
  | { kind: 'anonymous' }
  /** An entity (docs/adr/0051-storing-and-finding-entities.md). */
  | EntityValue
  /** A page of entities, which `pageOf` gives (docs/adr/0051-storing-and-finding-entities.md#pageof). */
  | { kind: 'page'; entity: SymbolId; fields: ReadonlyMap<string, RuntimeValue> }
  /** `NOTHING`, or a parameter or result with no value. */
  | { kind: 'nothing' }
  /** A result that holds an error, rather than a value (docs/adr/0023-error-handling.md). */
  | { kind: 'raised'; error: string; data?: RuntimeValue };

export const NOTHING: RuntimeValue = { kind: 'nothing' };

/** One of the built-in errors of `cant::Errors`, as a result. */
export const builtInError = (name: string): RuntimeValue => ({ kind: 'raised', error: `cant::Errors#${name}` });

/** The name of an error, from its symbol ID, such as `StreamError` from `cant::IO#StreamError`. */
export const nameOf = (symbol: string): string => symbol.slice(symbol.indexOf('#') + 1);

/** The module a symbol is declared in, from its ID. */
export const moduleOf = (symbol: string): string => symbol.slice(0, symbol.indexOf('#'));

/** A base value, or an enum member's value, which arithmetic acts on. */
export function operandOf(value: RuntimeValue): BaseValue | undefined {
  const base = value.kind === 'enum' ? value.value : value;
  switch (base.kind) {
    case 'text':
    case 'number':
    case 'boolean':
    case 'dateTime':
    case 'duration':
      return base;
    default:
      return undefined;
  }
}

/**
 * Whether two values are equal, as `==` compares them (docs/adr/0019-operators.md): by value,
 * except objects and collections, which are equal only when they are the same one, and entities,
 * which are equal when they have the same type and `@id` (docs/adr/0017-faceted-types.md).
 */
export function equal(left: RuntimeValue, right: RuntimeValue): boolean {
  if (left.kind === 'enum' || right.kind === 'enum') {
    return equal(left.kind === 'enum' ? left.value : left, right.kind === 'enum' ? right.value : right);
  }
  if (left.kind === 'entity' && right.kind === 'entity') {
    return sameEntity(left, right);
  }
  if ('value' in left && 'value' in right) {
    return left.kind === right.kind && left.value === right.value;
  }
  return sameShared(left, right);
}

/**
 * A copy of a value and everything inside it, which can be changed without changing the original
 * (docs/adr/0054-read-only-values.md#copies). Entities, and values that nothing can change, are
 * shared. What the value holds in two places, the copy does too.
 */
export function copyOf(value: RuntimeValue, copied = new Map<RuntimeValue, RuntimeValue>()): RuntimeValue {
  const known = copied.get(value);
  if (known !== undefined) {
    return known;
  }
  // Each copy is recorded before it is filled, since a value can hold itself.
  const start = <C extends RuntimeValue>(copy: C): C => {
    copied.set(value, copy);
    return copy;
  };
  switch (value.kind) {
    case 'array': {
      const copy = start({ kind: 'array', elements: [] as (RuntimeValue | undefined)[] });
      for (const element of value.elements) {
        copy.elements.push(element === undefined ? undefined : copyOf(element, copied));
      }
      return copy;
    }
    case 'set': {
      const copy = start({ kind: 'set', elements: [] as RuntimeValue[] });
      for (const element of value.elements) {
        copy.elements.push(copyOf(element, copied));
      }
      return copy;
    }
    case 'map':
    case 'object': {
      const members: [string, RuntimeValue][] = [];
      const copy = start({ ...value, members });
      for (const [name, member] of value.members) {
        members.push([name, copyOf(member, copied)]);
      }
      const origin = value.kind === 'object' ? origins.get(value) : undefined;
      if (origin !== undefined && copy.kind === 'object') {
        const again = (values: ReadonlyMap<string, RuntimeValue>): Map<string, RuntimeValue> =>
          new Map([...values].map(([name, held]) => [name, copyOf(held, copied)]));
        origins.set(copy, { fields: origin.fields, made: again(origin.made), defaults: again(origin.defaults) });
      }
      return copy;
    }
    default:
      return value;
  }
}

/** A value that an object is given as a member, which can be any that a field's type can be. */
export function held(value: RuntimeValue, position: SourcePosition | undefined): RuntimeValue {
  switch (value.kind) {
    case 'stream':
    case 'nothing':
    case 'secret':
      throw new Panic(`An object can't hold a ${value.kind}.`, position);
    case 'raised':
      throw new Panic("An object can't hold an error.", position);
    case 'anonymous':
      throw new Panic("An object can't hold @subject.", position);
    default:
      return value;
  }
}

/** A JavaScript value's base value, if it is one (docs/adr/0036-native-modules.md#inferring-types). */
export function baseOf(value: unknown): BaseValue | undefined {
  if (typeof value === 'string') {
    return { kind: 'text', value };
  }
  if (typeof value === 'number') {
    return { kind: 'number', value };
  }
  if (typeof value === 'boolean') {
    return { kind: 'boolean', value };
  }
  if (value instanceof Date) {
    return { kind: 'dateTime', value: value.getTime() };
  }
  if (CantDuration.is(value)) {
    return { kind: 'duration', value: value.milliseconds };
  }
  return undefined;
}
