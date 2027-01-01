import { CantDuration, type Changes, type Condition, type Contents, type DataStore, type DataStoreContext, type DataStoreImplementation, type EntityFacets, type EntityShape, type FieldValue, type Query } from '@dancrumb/cant-native';

/** A data store that keeps entities in memory, for tests. Test programs load it as their `./store.js`. */

/** Every store opened, by its `name` parameter, so a test can see what it holds and what it was asked. */
export const opened = new Map<string, MemoryStore>();

type Comparable = string | number | boolean;

/** What a value is compared by. */
const keyOf = (value: unknown): Comparable =>
  value instanceof Date ? value.getTime() : CantDuration.is(value) ? value.milliseconds : (value as Comparable);

const copy = (contents: Contents): Contents => ({ ...contents });

export class MemoryStore implements DataStore {
  readonly entities: EntityShape[];
  readonly records = new Map<string, Map<string, Contents>>();
  /** Each call, such as `update User 1 {"name":"Ada"}`. */
  readonly calls: string[] = [];
  closed = false;
  private next = 1;

  constructor(entities: EntityShape[]) {
    this.entities = entities;
  }

  of(entity: string): Map<string, Contents> {
    const records = this.records.get(entity) ?? new Map<string, Contents>();
    this.records.set(entity, records);
    return records;
  }

  getOne({ entity, id }: EntityFacets): { id: string; contents: Contents } | undefined {
    this.calls.push(`getOne ${entity} ${String(id)}`);
    const contents = this.of(entity).get(id ?? '');
    return contents === undefined || id === undefined ? undefined : { id, contents: copy(contents) };
  }

  find({ entity, where, orderBy = [], offset = 0, size, total }: Query): { entities: { id: string; contents: Contents }[]; total?: number } {
    this.calls.push(`find ${entity}`);
    const found = [...this.of(entity)].filter(([, contents]) => where === undefined || matches(contents, where));
    found.sort(([, a], [, b]) => {
      for (const { field, direction } of orderBy) {
        const [left, right] = [a[field], b[field]];
        if (left === undefined || right === undefined) {
          if (left !== right) {
            return left === undefined ? 1 : -1;
          }
          continue;
        }
        const order = keyOf(left) < keyOf(right) ? -1 : keyOf(left) > keyOf(right) ? 1 : 0;
        if (order !== 0) {
          return direction === 'asc' ? order : -order;
        }
      }
      return 0;
    });
    return {
      entities: found.slice(offset, size === undefined ? undefined : offset + size).map(([id, contents]) => ({ id, contents: copy(contents) })),
      ...(total === true && { total: found.length }),
    };
  }

  create(entity: string, contents: Contents): { id: string } | 'duplicate' {
    this.calls.push(`create ${entity} ${JSON.stringify(contents)}`);
    if (this.duplicates(entity, contents)) {
      return 'duplicate';
    }
    const id = String(this.next++);
    this.of(entity).set(id, copy(contents));
    return { id };
  }

  update({ entity, id = '' }: EntityFacets, { set, clear }: Changes): 'updated' | 'missing' | 'duplicate' {
    this.calls.push(`update ${entity} ${id} ${JSON.stringify(set)}${clear.length === 0 ? '' : ` -${clear.join()}`}`);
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
    this.calls.push(`delete ${entity} ${id}`);
    return this.of(entity).delete(id) ? 'deleted' : 'missing';
  }

  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }

  private duplicates(entity: string, contents: Contents, except?: string): boolean {
    const identity = this.entities.find(({ name }) => name === entity)?.identity ?? [];
    return identity.length > 0 && [...this.of(entity)].some(([id, other]) => id !== except && identity.every((name) => keyOf(other[name]) === keyOf(contents[name])));
  }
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

const open = ({ name }: Record<string, unknown>, { entities }: DataStoreContext): DataStore => {
  const store = new MemoryStore(entities);
  opened.set(String(name), store);
  return store;
};

export const Main: DataStoreImplementation = Object.assign(open, { dialect: 'none' });
