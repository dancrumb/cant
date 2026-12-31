import { CantDuration, type Changes, type Condition, type Contents, type DataStore, type EntityFacets, type EntityShape, type FieldValue, type FoundEntity, type NativeContext, type Query } from '@dancrumb/cant-native';
import type { CompiledProgram, SymbolId } from '@dancrumb/cant-shared';
import { OpenStore, shapeOf } from './dataStores.ts';

/**
 * Where a test case's entities are kept (docs/adr/0037-test-case-trigger-source.md#running-tests):
 * in memory, in place of the program's data stores, which a test run never initializes. Each test
 * case has its own.
 */

/**
 * An empty store for each data store that the program's entities have an affinity with. An entity
 * with none has one to itself, since it can still be a test case's subject.
 */
export function testStores(program: CompiledProgram, context: NativeContext): Map<SymbolId, OpenStore> {
  const shapes = new Map<SymbolId, EntityShape[]>();
  for (const [symbol, type] of Object.entries(program.types)) {
    if (type.kind === 'entity') {
      const store = type.affinity ?? symbol;
      shapes.set(store, [...(shapes.get(store) ?? []), shapeOf(program, symbol, type)]);
    }
  }
  return new Map([...shapes].map(([symbol, entities]) => [symbol, new OpenStore(program.dataStores[symbol]?.name ?? 'for tests', new TestStore(entities), context)]));
}

type Comparable = string | number | boolean;

/** What a value is compared by. */
const keyOf = (value: unknown): Comparable =>
  value instanceof Date ? value.getTime() : CantDuration.is(value) ? value.milliseconds : (value as Comparable);

/**
 * A data store that keeps entities in memory (docs/adr/0050-data-stores.md). Contents are given to
 * it, and taken from it, as new values each time, so it doesn't copy what is inside them.
 */
class TestStore implements DataStore {
  private readonly identities: ReadonlyMap<string, readonly string[]>;
  private readonly records = new Map<string, Map<string, Contents>>();
  private next = 1;

  constructor(entities: EntityShape[]) {
    this.identities = new Map(entities.map(({ name, identity }) => [name, identity]));
  }

  getOne({ entity, id = '' }: EntityFacets): { id: string; contents: Contents } | undefined {
    const contents = this.of(entity).get(id);
    return contents === undefined ? undefined : { id, contents };
  }

  find({ entity, where, orderBy = [], offset = 0, size, total }: Query): { entities: FoundEntity[]; total?: number } {
    const found = [...this.of(entity)].filter(([, contents]) => where === undefined || matches(contents, where));
    found.sort(([, a], [, b]) => {
      for (const { field, direction } of orderBy) {
        const order = compare(a[field], b[field], direction);
        if (order !== 0) {
          return order;
        }
      }
      return 0;
    });
    return {
      entities: found.slice(offset, size === undefined ? undefined : offset + size).map(([id, contents]) => ({ id, contents })),
      ...(total === true && { total: found.length }),
    };
  }

  create(entity: string, contents: Contents): { id: string } | 'duplicate' {
    if (this.duplicates(entity, contents)) {
      return 'duplicate';
    }
    const id = String(this.next++);
    this.of(entity).set(id, contents);
    return { id };
  }

  update({ entity, id = '' }: EntityFacets, { set, clear }: Changes): 'updated' | 'missing' | 'duplicate' {
    const contents = this.of(entity).get(id);
    if (contents === undefined) {
      return 'missing';
    }
    const changed = Object.fromEntries(Object.entries({ ...contents, ...set }).filter(([name]) => !clear.includes(name)));
    if (this.duplicates(entity, changed, id)) {
      return 'duplicate';
    }
    this.of(entity).set(id, changed);
    return 'updated';
  }

  delete({ entity, id = '' }: EntityFacets): 'deleted' | 'missing' {
    return this.of(entity).delete(id) ? 'deleted' : 'missing';
  }

  private of(entity: string): Map<string, Contents> {
    const records = this.records.get(entity) ?? new Map<string, Contents>();
    this.records.set(entity, records);
    return records;
  }

  private duplicates(entity: string, contents: Contents, except?: string): boolean {
    const identity = this.identities.get(entity) ?? [];
    return identity.length > 0 && [...this.of(entity)].some(([id, other]) => id !== except && identity.every((name) => keyOf(other[name]) === keyOf(contents[name])));
  }
}

/** How two values are ordered. One that is missing comes last, whichever the direction. */
function compare(left: unknown, right: unknown, direction: 'asc' | 'desc'): number {
  if (left === undefined || right === undefined) {
    return left === right ? 0 : left === undefined ? 1 : -1;
  }
  const [a, b] = [keyOf(left), keyOf(right)];
  const order = a < b ? -1 : a > b ? 1 : 0;
  return direction === 'asc' ? order : 0 - order;
}

function matches(contents: Contents, condition: Condition): boolean {
  switch (condition.op) {
    case 'and':
      return condition.of.every((inner) => matches(contents, inner));
    case 'or':
      return condition.of.some((inner) => matches(contents, inner));
    case 'not':
      return !matches(contents, condition.of);
    case 'empty':
      return contents[condition.field] === undefined;
    case 'in':
      return condition.values.some((value) => compares(contents[condition.field], '=', value));
    default:
      return compares(contents[condition.field], condition.op, condition.value);
  }
}

/** A comparison with a field that has no value is false, even with `!=`. */
function compares(held: unknown, op: '=' | '!=' | '<' | '<=' | '>' | '>=', value: FieldValue): boolean {
  if (held === undefined) {
    return false;
  }
  const [a, b] = [keyOf(held), keyOf(value)];
  switch (op) {
    case '=':
      return a === b;
    case '!=':
      return a !== b;
    case '<':
      return a < b;
    case '<=':
      return a <= b;
    case '>':
      return a > b;
    case '>=':
      return a >= b;
  }
}
