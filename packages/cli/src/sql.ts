import {
  identityOf,
  storedFields,
  type CompiledEntity,
  type CompiledModel,
  type CompiledProgram,
  type StoredField,
  type StoredFieldType,
  type SymbolId,
} from '@dancrumb/cant-shared';

/**
 * Generates the SQL that creates the tables for the entities in one data store
 * (docs/adr/0058-sql-schemas.md). It is only the text: it reaches no files and no database.
 */

interface Dialect {
  /** The statements that come before every table. */
  before: string[];
  id: string;
  /** The end of a `CREATE TABLE`, after its columns. */
  end: string;
  /** Each type's column. A reference in the same store has the type of an `@id`, and one to another store is text. */
  types: Record<Exclude<StoredFieldType, 'reference'>, string> & { id: string };
  /** What follows a boolean column's name and type. */
  booleanCheck: (column: string) => string;
  /** Whether a foreign key is added after the tables, rather than in its column. */
  foreignKeysLast: boolean;
  /** What is wrong with the names of a store's tables, and of each one's columns and indexes. */
  nameProblems: (tables: readonly Table[]) => string[];
}

interface Table {
  name: string;
  fields: StoredField[];
  identity: string[];
}

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const indexName = ({ name }: Table, field: string): string => `${name}.${field}`;
const IDENTITY = '@identity';

/** The names of a table's indexes: one for its identity, and one for each reference. */
const indexNames = (table: Table): string[] => [
  ...(table.identity.length > 0 ? [indexName(table, IDENTITY)] : []),
  ...table.fields.filter(({ type }) => type === 'reference').map(({ name }) => indexName(table, name)),
];

/** Each pair of names that differ only in case. */
function caseClashes(names: readonly string[]): [string, string][] {
  const seen = new Map<string, string>();
  return names.flatMap((name): [string, string][] => {
    const earlier = seen.get(name.toLowerCase());
    seen.set(name.toLowerCase(), earlier ?? name);
    return earlier === undefined ? [] : [[earlier, name]];
  });
}

const LONGEST_POSTGRES_NAME = 63;
const POSTGRES_SYSTEM_COLUMNS = new Set(['ctid', 'xmin', 'xmax', 'cmin', 'cmax', 'tableoid']);

const DIALECTS: Record<string, Dialect> = {
  sqlite: {
    before: ["-- This only affects a new database. Cant's order for text needs it.\nPRAGMA encoding = 'UTF-16be';"],
    id: 'INTEGER PRIMARY KEY AUTOINCREMENT',
    end: ') STRICT;',
    types: { id: 'INTEGER', text: 'TEXT', number: 'REAL', boolean: 'INTEGER', dateTime: 'INTEGER', duration: 'INTEGER', file: 'TEXT', structure: 'TEXT' },
    booleanCheck: (column) => ` CHECK (${column} IN (0, 1))`,
    foreignKeysLast: false,
    nameProblems: (tables) => [
      ...caseClashes(tables.map(({ name }) => name)).map(([one, other]) => `SQLite can't have tables for both ${one} and ${other}, since their names differ only in case.`),
      ...tables
        .filter(({ name }) => name.toLowerCase().startsWith('sqlite_'))
        .map(({ name }) => `SQLite can't have a table called ${name}, since it keeps names that start with sqlite_ for itself.`),
      ...tables.flatMap(({ name, fields }) =>
        caseClashes(fields.map((field) => field.name)).map(
          ([one, other]) => `SQLite can't have columns for both ${name}.${one} and ${name}.${other}, since their names differ only in case.`,
        ),
      ),
    ],
  },
  postgres: {
    before: [],
    id: 'bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY',
    end: ');',
    types: {
      id: 'bigint',
      text: 'text COLLATE "C"',
      number: 'double precision',
      boolean: 'boolean',
      dateTime: 'timestamptz(3)',
      duration: 'bigint',
      file: 'text COLLATE "C"',
      structure: 'jsonb',
    },
    booleanCheck: () => '',
    foreignKeysLast: true,
    nameProblems: (tables) =>
      tables.flatMap((table) => {
        const { name, fields } = table;
        // Cant's names are ASCII, so their length is in bytes too.
        const tooLong = (what: string, long: string): string =>
          `PostgreSQL can't have ${what} called ${long}, since its names have at most ${String(LONGEST_POSTGRES_NAME)} characters.`;
        const isLong = (candidate: string): boolean => candidate.length > LONGEST_POSTGRES_NAME;
        if (isLong(name)) {
          return [tooLong('a table', name)];
        }
        return [
          ...fields.filter((field) => isLong(field.name)).map((field) => tooLong('a column', field.name)),
          ...fields
            .filter((field) => POSTGRES_SYSTEM_COLUMNS.has(field.name))
            .map((field) => `PostgreSQL can't have a column for ${name}.${field.name}, since every table already has one of its own called ${field.name}.`),
          ...indexNames(table)
            .filter((index) => isLong(index) && !fields.some((field) => isLong(field.name) && index === indexName(table, field.name)))
            .map((index) => tooLong('an index', index)),
        ];
      }),
  },
};

/** The dialects that a schema can be generated for, as a store's `dialect` names them. */
export const SQL_DIALECTS: readonly string[] = Object.keys(DIALECTS);

/**
 * The schema for the entities in a data store, in a dialect that is one of `SQL_DIALECTS`. It
 * throws an `AggregateError`, with an error for each problem, if the entities don't fit it.
 */
export function sqlSchema(program: CompiledProgram, store: SymbolId, dialectName: string): string {
  const dialect = DIALECTS[dialectName];
  if (dialect === undefined) {
    throw new Error(`There is no dialect of SQL called ${dialectName}.`);
  }
  const tables = Object.values(program.types).flatMap((type): Table[] =>
    type.kind === 'entity' && type.affinity === store
      ? [{ name: type.name, fields: storedFields(program, type, modelOf(program, type)), identity: identityOf(type) }]
      : [],
  );
  const problems = [
    ...dialect.nameProblems(tables),
    ...tables.flatMap(({ name, fields, identity }) =>
      fields
        .filter((field) => field.type === 'structure' && identity.includes(field.name))
        .map((field) => `A database can't tell whether two values of ${name}.${field.name} are equal, since it holds a collection, a model or an UNKNOWN, so it can't be part of an identity.`),
    ),
  ];
  if (problems.length > 0) {
    throw new AggregateError(problems.map((problem) => new Error(problem)));
  }

  /** The table that a reference is to, if it is in the same store. */
  const tableFor = ({ reference }: StoredField): string | undefined => {
    const target = reference === undefined ? undefined : program.types[reference.entity];
    return target?.kind === 'entity' && target.affinity === store ? target.name : undefined;
  };
  const indexes: string[] = [];
  const foreignKeys: string[] = [];
  const statements = tables.map((table) => {
    const columns = [`  "@id" ${dialect.id}`];
    const comments = new Map<number, string>();
    if (table.identity.length > 0) {
      indexes.push(`CREATE UNIQUE INDEX ${quote(indexName(table, IDENTITY))} ON ${quote(table.name)} (${table.identity.map(quote).join(', ')});`);
    }
    for (const field of table.fields) {
      const column = quote(field.name);
      const notNull = field.optional ? '' : ' NOT NULL';
      if (field.type !== 'reference') {
        columns.push(`  ${column} ${dialect.types[field.type]}${notNull}${field.type === 'boolean' ? dialect.booleanCheck(column) : ''}`);
        continue;
      }
      const index = quote(indexName(table, field.name));
      indexes.push(`CREATE ${field.reference?.exclusive === true ? 'UNIQUE ' : ''}INDEX ${index} ON ${quote(table.name)} (${column});`);
      const target = tableFor(field);
      if (target === undefined) {
        comments.set(columns.length, `  -- ${column} is the @id of ${elsewhere(program, field)}, so it has no foreign key.`);
        columns.push(`  ${column} ${dialect.types.text}${notNull}`);
        continue;
      }
      const references = `REFERENCES ${quote(target)} ("@id")`;
      columns.push(`  ${column} ${dialect.types.id}${notNull}${dialect.foreignKeysLast ? '' : ` ${references}`}`);
      if (dialect.foreignKeysLast) {
        foreignKeys.push(`ALTER TABLE ${quote(table.name)} ADD CONSTRAINT ${index} FOREIGN KEY (${column}) ${references};`);
      }
    }
    const lines = columns.flatMap((column, position) => {
      const comment = comments.get(position);
      return [...(comment === undefined ? [] : [comment]), `${column}${position < columns.length - 1 ? ',' : ''}`];
    });
    return [`CREATE TABLE ${quote(table.name)} (`, ...lines, dialect.end].join('\n');
  });
  return `${[...dialect.before, ...statements, indexes.join('\n'), foreignKeys.join('\n')].filter((part) => part !== '').join('\n\n')}\n`;
}

function modelOf(program: CompiledProgram, entity: CompiledEntity): CompiledModel {
  const model = program.types[entity.model];
  if (model?.kind !== 'model') {
    throw new Error(`The compiled program has no model for ${entity.name}.`);
  }
  return model;
}

/** An entity in another store, such as `Customer in Billing`. */
function elsewhere(program: CompiledProgram, { reference }: StoredField): string {
  const target = reference === undefined ? undefined : program.types[reference.entity];
  if (target?.kind !== 'entity') {
    return 'an entity in another store';
  }
  const store = target.affinity === undefined ? undefined : program.dataStores[target.affinity];
  return `a ${target.name} in ${store?.name ?? 'another store'}`;
}
