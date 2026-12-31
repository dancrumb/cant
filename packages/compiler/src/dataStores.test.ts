import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compile } from './compile.ts';
import type { Host } from './host.ts';
import { checkProgram } from './program.ts';

const host = (files: Record<string, string[]>): Host => ({ readFile: (path) => files[path]?.join('\n') });

/** Check a program, given as each module's lines, and list its problems as `code line:column`. */
const problemsIn = (files: Record<string, string[]>): string[] =>
  checkProgram('/app/main.cant', host(files)).diagnostics.map(
    ({ code, position }) => `${code} ${String(position.start.line)}:${String(position.start.column)}`,
  );

const problems = (...lines: string[]): string[] => problemsIn({ '/app/main.cant': lines, '/app/store.js': [''] });

const entity = (name: string, ...lines: string[]): string[] => [
  `model ${name}Record`,
  '    name: TEXT',
  `entity ${name}`,
  ...lines.map((line) => `    ${line}`),
  '    models',
  `        ${name}Record`,
  '    expose',
  '        @all',
];

test('accepts data stores, their parameters, and entities with an affinity', () => {
  assert.deepEqual(
    problems(
      'import cant::Secrets',
      'secret PASSWORD from Secrets::Environment',
      'const SIZE := 10',
      'dataStore Main from "./store.js"',
      '    parameters',
      '        password := reveal PASSWORD',
      '        url := "db://app:${reveal PASSWORD}@host"',
      '        poolSize := SIZE * 2',
      'dataStore Copy from Main',
      ...entity('User', 'affinity Main', 'identity name'),
      ...entity('Audit', 'affinity Copy'),
    ),
    [],
  );
});

test('checks the parameters of a data store', () => {
  assert.deepEqual(
    problems(
      'import cant::Secrets',
      'secret PASSWORD from Secrets::Environment',
      'action Host(): TEXT',
      '    body',
      '        return "a"',
      'dataStore Main from "./store.js"',
      '    parameters',
      '        password := PASSWORD',
      '        host := Host()',
      '        poolSize := 1 / 0',
      '        host := "b"',
    ),
    ['duplicate-parameter 11:9', 'exposed-secret 8:21', 'division-by-zero 10:25', 'not-constant 9:17'],
  );
});

test('reports names that are not data stores, and stores in a cycle', () => {
  assert.deepEqual(
    problems('import cant::Secrets', 'dataStore A from B', 'dataStore B from A', 'dataStore C from Secrets::Environment', ...entity('User', 'affinity UserRecord')).sort(),
    ['store-cycle 2:18', 'store-cycle 3:18', 'wrong-kind 4:18', 'wrong-kind 8:14'].sort(),
  );
});

test('reports a relation whose ends are not both stored, or that nothing can hold', () => {
  const store = 'dataStore Main from "./store.js"';
  assert.deepEqual(
    problems('relation User[tasks] 1 --- 0..* Task[owner]', store, ...entity('User', 'affinity Main'), ...entity('Task')),
    ['no-affinity 1:33'],
  );
  assert.deepEqual(problems('relation User[tasks] 0..* --- 0..* Task[owners]', store, ...entity('User', 'affinity Main'), ...entity('Task', 'affinity Main')), ['many-to-many 1:1']);
  assert.deepEqual(problems('relation User[tasks] 0..* --- 0..* Task[owners]', ...entity('User'), ...entity('Task')), []);
});

test('reports an identity that uses a reference the entity does not hold', () => {
  assert.deepEqual(
    problems('relation User[profile] 1 --- 1 Profile[user]', 'dataStore Main from "./store.js"', ...entity('User', 'affinity Main'), ...entity('Profile', 'affinity Main', 'identity user')),
    ['identity-not-held 15:14'],
  );
});

test('reports two entities with one name in one store', () => {
  assert.deepEqual(
    problemsIn({
      '/app/main.cant': ['import "./other.cant" into Other', ...entity('User', 'affinity Other::Main')],
      '/app/other.cant': ['export dataStore Main from "./store.js"', ...entity('User', 'affinity Main')],
      '/app/store.js': [''],
    }).length,
    1,
  );
});

test('needs subjects to be stored when a trigger can have one', () => {
  const lines = ['action A(): VOID', '    body', '        return', 'trigger A on HttpRequest', '    endpoint GET /a', '    auth', '        true'];
  const found = problems(...lines, ...entity('User', 'subject', 'identity name'));
  assert.ok(found.includes('no-affinity 4:14'), found.join());
  const stored = problems(...lines, 'dataStore Main from "./store.js"', ...entity('User', 'affinity Main', 'subject', 'identity name'));
  assert.ok(!stored.some((problem) => problem.startsWith('no-affinity')), stored.join());
});

test('compiles the stores that entities have an affinity with, with inherited parameters', () => {
  const result = compile(
    '/app/main.cant',
    host({
      '/app/cant.json': ['{}'],
      '/app/main.cant': [
        'import "./lib/store.cant" into Lib',
        'import cant::Secrets',
        'secret PASSWORD from Secrets::Environment',
        'dataStore Main from Lib::Store',
        '    parameters',
        '        password := reveal PASSWORD',
        '        size := 5',
        'dataStore Unused from "./unused.js"',
        ...entity('User', 'affinity Main'),
      ],
      '/app/lib/store.cant': ['const HOST := "local"', 'export dataStore Store from "./native/store.js"', '    parameters', '        host := HOST', '        size := 1'],
      '/app/lib/native/store.js': [''],
      '/app/unused.js': [''],
    }),
  );
  assert.ok('program' in result, JSON.stringify(result));
  assert.deepEqual(Object.keys(result.program.dataStores), ['main.cant#Main']);
  const store = result.program.dataStores['main.cant#Main'];
  assert.equal(store?.module, 'lib/native/store.js');
  assert.equal(store.export, 'Store');
  assert.deepEqual(
    Object.fromEntries(Object.entries(store.parameters).map(([name, value]) => [name, value.type])),
    { password: 'unary', size: 'value', host: 'constant' },
  );
  assert.equal(store.parameters.host?.position.module, 'lib/store.cant');
  const user = result.program.types['main.cant#User'];
  assert.equal(user?.kind === 'entity' ? user.affinity : undefined, 'main.cant#Main');
});
