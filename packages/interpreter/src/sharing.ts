import type { CompiledModel, CompiledTypeRef } from '@dancrumb/cant-shared';
import type { RuntimeObject, RuntimeValue } from './runtime.ts';

/**
 * What the interpreter knows about objects and collections besides what they hold: which of them
 * are one value to the program, and where an object's defaults came from.
 */

/** A collection: a value whose elements or members a program can add and remove. */
export type Collection = Extract<RuntimeValue, { kind: 'array' | 'set' | 'map' }>;

/** A value that the program shares rather than copies when it passes it. */
export type Shared = RuntimeObject | Collection;

/**
 * An object that was written without a model, and the same object as each model it has been given
 * as (docs/adr/0027-object-shapes.md#anonymous-models), or a collection of such objects. They are
 * one value to the program, so a change to one is made to the others.
 */
export interface Family {
  /** The value as it was written, then as each type it has been given as. */
  members: { value: Shared; type?: CompiledTypeRef }[];
  /** The value as each type, by the type written as JSON. */
  views: Map<string, Promise<RuntimeValue>>;
}

const families = new WeakMap<Shared, Family>();

export function familyOf(value: Shared): Family {
  let family = families.get(value);
  if (family === undefined) {
    family = { members: [{ value }], views: new Map() };
    families.set(value, family);
  }
  return family;
}

/** Make `view` another member of a family. */
export function join(family: Family, view: Shared, type: CompiledTypeRef): void {
  family.members.push({ value: view, type });
  families.set(view, family);
}

export const isShared = (value: RuntimeValue): value is Shared =>
  value.kind === 'object' || value.kind === 'array' || value.kind === 'set' || value.kind === 'map';

/** Whether two values are the same object or collection to the program. */
export function sameShared(left: RuntimeValue, right: RuntimeValue): boolean {
  if (left === right) {
    return true;
  }
  if (!isShared(left) || !isShared(right)) {
    return false;
  }
  const family = families.get(left);
  return family !== undefined && family === families.get(right);
}

/** The fields an object was made with, and their defaults (docs/adr/0027-object-shapes.md#models). */
export interface Origin {
  fields: Pick<CompiledModel, 'fields' | 'defaultOrder'>;
  /** Every field's value when the object was made, which a default can use. */
  made: ReadonlyMap<string, RuntimeValue>;
  /** The defaults that have been worked out, which clearing a field gives back. */
  defaults: Map<string, RuntimeValue>;
}

export const origins = new WeakMap<RuntimeObject, Origin>();
