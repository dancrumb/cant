import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compile } from '@dancrumb/cant-compiler';
import { sqlSchema } from './sql.ts';

/** SQL schemas (docs/adr/0058-sql-schemas.md). */

const here = dirname(fileURLToPath(import.meta.url));
const todo = join(here, '..', '..', '..', 'examples', 'todo');

const cant = (...args: string[]): { status: number | null; stdout: string; stderr: string } => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(here, 'cli.js'), ...args], { encoding: 'utf8' });
  return { status, stdout, stderr };
};

/** Write a program's files, and give their directory. */
function written(files: Record<string, string[]>): string {
  const root = mkdtempSync(join(tmpdir(), 'cant-sql-'));
  for (const [name, lines] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), [...lines, ''].join('\n'));
  }
  return root;
}

const entity = (name: string, fields: string[], ...lines: string[]): string[] => [
  `model ${name}Record`,
  ...fields.map((field) => `    ${field}`),
  `entity ${name}`,
  ...(lines.some((line) => line.startsWith('affinity')) ? [] : ['    affinity Main']),
  ...lines.map((line) => `    ${line}`),
  '    models',
  `        ${name}Record`,
  '    expose',
  '        @all',
];

const MAIN = 'dataStore Main from "./store.mjs"';

function schema(dialect: string, ...lines: string[]): string {
  const result = compile(join(written({ 'main.cant': [MAIN, ...lines] }), 'main.cant'));
  assert.ok('program' in result, 'diagnostics' in result ? result.diagnostics.map(({ message }) => message).join('\n') : '');
  return sqlSchema(result.program, 'main.cant#Main', dialect);
}

/** What is wrong with a schema. */
function problems(dialect: string, ...lines: string[]): string[] {
  try {
    schema(dialect, ...lines);
  } catch (caught) {
    assert.ok(caught instanceof AggregateError, String(caught));
    return (caught.errors as Error[]).map(({ message }) => message);
  }
  return [];
}

/** The example in the ADR. */
const TASKS = [
  ...entity('User', ['email: TEXT', 'nickname?: TEXT', 'joined: DATE_TIME'], 'identity email'),
  'enum Priority',
  '    Low := 1',
  '    Medium := 2',
  '    High := 3',
  ...entity('Task', ['title: TEXT', 'priority?: Priority := Priority.Medium', 'done?: BOOLEAN := false', 'estimate?: DURATION', 'tags: SET(TEXT)']),
  'relation User[tasks] 1 --- 0..* Task[owner]',
];

test('creates tables for PostgreSQL', () => {
  assert.equal(
    schema('postgres', ...TASKS),
    `CREATE TABLE "User" (
  "@id" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "email" text COLLATE "C" NOT NULL,
  "nickname" text COLLATE "C",
  "joined" timestamptz(3) NOT NULL
);

CREATE TABLE "Task" (
  "@id" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "title" text COLLATE "C" NOT NULL,
  "priority" double precision NOT NULL,
  "done" boolean NOT NULL,
  "estimate" bigint,
  "tags" jsonb NOT NULL,
  "owner" bigint NOT NULL
);

CREATE UNIQUE INDEX "User.@identity" ON "User" ("email");
CREATE INDEX "Task.owner" ON "Task" ("owner");

ALTER TABLE "Task" ADD CONSTRAINT "Task.owner" FOREIGN KEY ("owner") REFERENCES "User" ("@id");
`,
  );
});

test('creates tables for SQLite, which it accepts', () => {
  const sql = schema('sqlite', ...TASKS);
  assert.equal(
    sql,
    `-- This only affects a new database. Cant's order for text needs it.
PRAGMA encoding = 'UTF-16be';

CREATE TABLE "User" (
  "@id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "email" TEXT NOT NULL,
  "nickname" TEXT,
  "joined" INTEGER NOT NULL
) STRICT;

CREATE TABLE "Task" (
  "@id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "title" TEXT NOT NULL,
  "priority" REAL NOT NULL,
  "done" INTEGER NOT NULL CHECK ("done" IN (0, 1)),
  "estimate" INTEGER,
  "tags" TEXT NOT NULL,
  "owner" INTEGER NOT NULL REFERENCES "User" ("@id")
) STRICT;

CREATE UNIQUE INDEX "User.@identity" ON "User" ("email");
CREATE INDEX "Task.owner" ON "Task" ("owner");
`,
  );
  const db = new DatabaseSync(':memory:');
  db.exec(sql);
  assert.equal(db.prepare('PRAGMA encoding').get()?.encoding, 'UTF-16be');
  assert.throws(() => {
    db.exec(`INSERT INTO "Task" ("title", "priority", "done", "tags", "owner") VALUES ('a', 1, 0, '[]', 9)`);
  }, /FOREIGN KEY/);
  db.close();
});

test('makes references optional, unique or plain text, as their relations say', () => {
  const lines = [
    'dataStore Billing from "./billing.mjs"',
    ...entity('User', ['name: TEXT']),
    ...entity('Profile', ['bio: TEXT']),
    ...entity('Customer', ['name: TEXT'], 'affinity Billing'),
    'relation Profile[user] 1 --- 1 User[profile]',
    'relation User[reports] 0..1 --- 0..* User[manager]',
    'relation Customer[users] 0..1 --- 0..* User[customer]',
  ];
  const sql = schema('sqlite', ...lines);
  // The end that is written first holds a one-to-one relation.
  assert.match(sql, /"user" INTEGER NOT NULL REFERENCES "User" \("@id"\)/);
  assert.match(sql, /CREATE UNIQUE INDEX "Profile\.user"/);
  assert.match(sql, /"manager" INTEGER REFERENCES "User" \("@id"\),\n/);
  assert.match(sql, /CREATE INDEX "User\.manager"/);
  assert.match(sql, /\n {2}-- "customer" is the @id of a Customer in Billing, so it has no foreign key\.\n {2}"customer" TEXT\n\)/);
  assert.doesNotMatch(sql, /CREATE TABLE "Customer"|"profile"|"reports"/);
  new DatabaseSync(':memory:').exec(sql);
  assert.match(schema('postgres', ...lines), /"customer" text COLLATE "C"\n\)/);
});

test('reports names that a dialect does not allow', () => {
  const clashing = [...entity('Thing', ['name: TEXT', 'Name: TEXT']), ...entity('THING', ['ctid: TEXT']), ...entity('sqlite_x', ['a: TEXT'])];
  assert.deepEqual(problems('sqlite', ...clashing), [
    "SQLite can't have tables for both Thing and THING, since their names differ only in case.",
    "SQLite can't have a table called sqlite_x, since it keeps names that start with sqlite_ for itself.",
    "SQLite can't have columns for both Thing.name and Thing.Name, since their names differ only in case.",
  ]);
  assert.deepEqual(problems('postgres', ...clashing), ["PostgreSQL can't have a column for THING.ctid, since every table already has one of its own called ctid."]);

  const most = 'A'.repeat(63);
  const more = 'B'.repeat(64);
  assert.deepEqual(problems('postgres', ...entity(most, ['a: TEXT'])), []);
  assert.deepEqual(problems('postgres', ...entity(most, ['a: TEXT'], 'identity a'), ...entity(more, [`${more}: TEXT`]), ...entity('T', [`${more}: TEXT`])), [
    `PostgreSQL can't have an index called ${most}.@identity, since its names have at most 63 characters.`,
    `PostgreSQL can't have a table called ${more}, since its names have at most 63 characters.`,
    `PostgreSQL can't have a column called ${more}, since its names have at most 63 characters.`,
  ]);
  assert.deepEqual(problems('sqlite', ...entity(more, ['a: TEXT'])), []);
});

test('reports an identity that holds a structure', () => {
  for (const dialect of ['sqlite', 'postgres']) {
    assert.match(problems(dialect, ...entity('Thing', ['tags: [TEXT]'], 'identity tags')).join('\n'), /^A database can't tell whether two values of Thing\.tags are equal/);
  }
});

const store = (name: string, dialect: string): string[] => [`export const ${name} = () => { throw new Error('opened'); };`, `${name}.dialect = '${dialect}';`];

test('cant generate sql uses the only store that uses SQL, without opening it', () => {
  const root = written({
    'main.cant': [
      MAIN,
      'dataStore Log from "./log.mjs"',
      ...entity('User', ['name: TEXT']),
      ...entity('Entry', ['text: TEXT'], 'affinity Log'),
    ],
    'store.mjs': store('Main', 'postgres'),
    'log.mjs': store('Log', 'none'),
  });
  const entry = join(root, 'main.cant');
  const { status, stdout, stderr } = cant('generate', 'sql', entry);
  assert.deepEqual([status, stderr], [0, '']);
  assert.match(stdout, /^CREATE TABLE "User"/);
  assert.doesNotMatch(stdout, /Entry/);

  // A compiled program's stores are beside it, or in the directory that `--root` names.
  const compiled = join(root, 'out', 'main.json');
  assert.equal(cant('build', entry, '-o', compiled).status, 0);
  assert.match(cant('generate', 'sql', compiled).stderr, /store\.mjs can't be loaded/);
  const output = join(root, 'schema.sql');
  const wrote = cant('generate', 'sql', compiled, '--root', root, '-o', output);
  assert.deepEqual([wrote.status, wrote.stdout], [0, '']);
  assert.equal(readFileSync(output, 'utf8'), stdout);

  const log = cant('generate', 'sql', entry, '--store', 'Log', '-o', output);
  assert.equal(log.status, 1);
  assert.match(log.stderr, /the data store Log doesn't use SQL/);
  assert.equal(readFileSync(output, 'utf8'), stdout);
});

test('cant generate sql says why it cannot choose a store', () => {
  const root = written({
    'main.cant': [
      'import "./lib/other.cant" into other',
      MAIN,
      'dataStore Cache from "./cache.mjs"',
      ...entity('User', ['name: TEXT']),
      ...entity('Entry', ['text: TEXT'], 'affinity Cache'),
    ],
    'lib/other.cant': ['dataStore Main from "./other.mjs"', ...entity('Thing', ['name: TEXT'])],
    'store.mjs': store('Main', 'sqlite'),
    'cache.mjs': store('Cache', 'mysql'),
    'lib/other.mjs': store('Main', 'postgres'),
    'none.cant': ['model M', '    a: TEXT'],
    'plain.cant': ['dataStore Plain from "./plain.mjs"', 'dataStore Missing from "./missing.mjs"', ...entity('A', ['a: TEXT'], 'affinity Plain'), ...entity('B', ['b: TEXT'], 'affinity Missing')],
    'plain.mjs': ['export const Plain = () => ({});'],
  });
  const fails = (message: RegExp, file: string, ...args: string[]): void => {
    const { status, stdout, stderr } = cant('generate', 'sql', join(root, file), ...args);
    assert.deepEqual([status, stdout], [1, '']);
    assert.match(stderr, message);
  };
  fails(/several data stores that use SQL\. Choose one with --store: .*main\.cant#Main.*\./, 'main.cant');
  fails(/several data stores are called Main\. Choose one with --store: .*lib\/other\.cant#Main/, 'main.cant', '--store', 'Main');
  fails(/no entity is stored in a data store called Nope\. Those that hold entities are: .*Cache/, 'main.cant', '--store', 'Nope');
  fails(/Cache uses the dialect mysql, but a schema can only be generated for sqlite or postgres\./, 'main.cant', '--store', 'Cache');
  fails(/this program stores no entities/, 'none.cant');
  // Every problem is reported.
  fails(/Plain doesn't say which dialect[^]*Missing can't be used: missing\.mjs can't be loaded/, 'plain.cant');
  assert.match(cant('generate', 'sql', join(root, 'main.cant'), '--store', 'lib/other.cant#Main').stdout, /^CREATE TABLE "Thing"/);
  assert.equal(cant('generate', 'sql', join(root, 'absent.cant')).status, 2);
});

test("the todo example's store uses generated tables", () => {
  const root = written({
    'main.cant': [
      'import cant::Errors into Errors',
      'import cant::IO',
      MAIN,
      '    parameters',
      `        file := "${join(tmpdir(), 'unused')}"`,
      ...entity('User', ['email: TEXT', 'admin: BOOLEAN'], 'identity email'),
      ...entity('Task', ['title: TEXT', 'size?: NUMBER']),
      'relation User[tasks] 1 --- 0..* Task[owner]',
      'relation User[favourite] 0..1 --- 0..1 Task[fan]',
      'action Main(): VOID raises @all',
      '    body',
      '        ada := create User(email := "ada", admin := true)',
      '        again := create User(email := "ada", admin := false)',
      '        if again instanceOf Errors::Duplicate',
      '            IO::write("duplicate\\n")',
      '        create Task(title := "b", owner := ada)',
      '        create Task(title := "a", size := 1.5, owner := ada)',
      '        page := pageOf Task where owner == ada orderBy title size 10',
      '        for task in page.items',
      '            IO::write("${task.title} ${task.owner.email} ${task.owner.admin}\\n")',
      'trigger Main on Start',
    ],
  });
  const entry = join(root, 'main.cant');
  const file = join(root, 'data.db');
  writeFileSync(entry, readFileSync(entry, 'utf8').replace(join(tmpdir(), 'unused'), file));
  copyFileSync(join(todo, 'sqlite.mjs'), join(root, 'store.mjs'));
  const { status, stdout } = cant('generate', 'sql', entry);
  assert.equal(status, 0);
  const db = new DatabaseSync(file);
  db.exec(stdout);
  db.close();
  const ran = cant('run', entry);
  assert.deepEqual([ran.stderr, ran.stdout], ['', 'duplicate\na ada true\nb ada true\n']);
  assert.match(cant('generate', 'sql', join(todo, 'todo.cant')).stdout, /CREATE TABLE "Todo"/);
});
