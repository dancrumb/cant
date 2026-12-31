import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compile } from './compile.ts';
import type { Host } from './host.ts';
import { checkProgram } from './program.ts';

const host = (files: Record<string, string[]>): Host => ({ readFile: (path) => files[path]?.join('\n') });

/** Check `/app/main.cant`, given as its lines, and list its problems as `code line:column`. */
const problems = (...lines: string[]): string[] =>
  checkProgram('/app/main.cant', host({ '/app/main.cant': lines })).diagnostics.map(
    ({ code, position }) => `${code} ${String(position.start.line)}:${String(position.start.column)}`,
  );

const DECLARATIONS = [
  'import cant::Secrets',
  'model Login',
  '    user: TEXT',
  'secret KEY from Secrets::Environment',
  'secret LOGIN: Login from Secrets::Environment',
];

/** Problems in an action's body, whose lines start on line 1, after the declarations above. */
const inBody = (...lines: string[]): string[] =>
  problems(...DECLARATIONS, 'action Take(value: TEXT): VOID', '    body', '        return', 'action A(maybe?: SECRET): VOID', '    body', ...lines.map((line) => `        ${line}`)).map((problem) =>
    problem.replace(/ (\d+):/, (_, line: string) => ` ${String(Number(line) - DECLARATIONS.length - 5)}:`),
  );

test('accepts secrets passed as SECRETs, and revealed', () => {
  assert.deepEqual(
    problems(
      ...DECLARATIONS,
      'action Use(key: SECRET, same: SECRET(TEXT), login: SECRET(Login)): TEXT',
      '    body',
      '        user := (reveal login).user',
      '        return "${reveal key}${reveal same}${user}"',
      'action Give(key?: SECRET := KEY): SECRET',
      '    body',
      '        return key',
      'action Main(): VOID',
      '    body',
      '        text := Use(key := Give(), same := KEY, login := LOGIN)',
      'trigger Main on Start',
    ),
    [],
  );
});

test('gives what reveal gives its own type', () => {
  assert.deepEqual(inBody('n := reveal KEY + 1', 'm := (reveal LOGIN).missing', 'Take(KEY)', 'Take(reveal LOGIN)'), [
    'type-mismatch 1:14',
    'unknown-field 2:29',
    'type-mismatch 3:14',
    'type-mismatch 4:14',
  ]);
});

test('reports everything that would expose a SECRET', () => {
  assert.deepEqual(
    inBody(
      'a := "${KEY}"',
      'b := KEY == KEY',
      'c := KEY < "a"',
      'd := KEY in ["a"]',
      'e := KEY instanceOf TEXT',
      'f := LOGIN.user',
      'g := [KEY]',
      'h := { key := KEY }',
      'i := SET(KEY)',
    ),
    [1, 2, 3, 4, 5, 6, 7, 8, 9].map((line) => `exposed-secret ${String(line)}:${String({ 1: 17, 6: 20, 7: 15, 8: 23, 9: 18 }[line] ?? 14)}`),
  );
});

test('reports a SECRET that names a field', () => {
  assert.deepEqual(inBody('m := { a := "x" }', 'n := m[KEY]', 'o := m[reveal KEY]'), ['exposed-secret 2:16']);
});

test("doesn't let the standard library take a SECRET", () => {
  assert.deepEqual(
    problems(
      ...DECLARATIONS,
      'import cant::Console',
      'import cant::Collections',
      'action Main(names: SET(TEXT)): VOID',
      '    body',
      '        Collections::add(set := names, value := KEY)',
      '        Console::log(message := "x", data := KEY)',
    ).map((problem) => problem.split(' ')[0]),
    ['exposed-secret', 'type-mismatch'],
  );
});

test('reveals only a SECRET, and an optional one once it is checked', () => {
  assert.deepEqual(inBody('a := reveal "x"', 'b := reveal maybe', 'if !(isEmpty maybe)', '    c := reveal maybe'), ['not-secret 1:21', 'unchecked-optional 2:21']);
});

test('reports a SECRET type anywhere but a signature, and of anything but TEXT or a model', () => {
  assert.deepEqual(
    problems(
      'model Holder',
      '    key: SECRET',
      'action A(keys: [SECRET], number: SECRET(NUMBER)): VOID',
      '    body',
      '        return',
      'action B(key: SECRET): VOID',
      '    native "./b.js"',
      'const KEY: SECRET := "x"',
    ).filter((problem) => !problem.startsWith('type-mismatch')),
    ['misplaced-secret 2:10', 'misplaced-secret 3:17', 'secret-type 3:41', 'misplaced-secret 6:15', 'misplaced-secret 8:12'],
  );
});

test("checks a secret's type and store", () => {
  assert.deepEqual(
    problems(
      'enum Mode',
      '    Live',
      'model Photo',
      '    file: FILE',
      'model Album',
      '    photos: [Photo]',
      'model Tree',
      '    mode: Mode',
      '    child?: Tree',
      'secretsStore Local from "./local.js"',
      'secretsStore Remote from "https://example.com/store.js"',
      'secretsStore A from B',
      'secretsStore B from A',
      'secret ONE: NUMBER from Local',
      'secret TWO: Mode from Local',
      'secret THREE: Album from Local',
      'secret FOUR: Tree from Local',
      'secret FIVE from Missing',
      'secret SIX from Tree',
    ).sort(),
    [
      'remote-module 11:26',
      'secret-not-json 16:15',
      'secret-type 14:13',
      'secret-type 15:13',
      'store-cycle 12:21',
      'store-cycle 13:21',
      'unknown-name 18:18',
      'wrong-kind 19:17',
    ],
  );
});

test('reports names that clash, and secrets where a constant expression is needed', () => {
  assert.deepEqual(
    problems(
      'secretsStore Env from "./env.js"',
      'secretsStore Env from "./env.js"',
      'model Env',
      '    x: TEXT',
      'secret KEY from Env',
      'action KEY(): VOID',
      '    body',
      '        store := Env',
      'const COPY := KEY',
      'model Config',
      '    key: TEXT := reveal KEY',
    ).sort(),
    ['duplicate-declaration 2:14', 'duplicate-declaration 6:8', 'misplaced-secret 11:25', 'not-constant 9:15', 'type-as-value 8:18'],
  );
});

test('compiles secrets to their names, types and stores, through imports', () => {
  const result = compile(
    '/app/main.cant',
    host({
      '/app/main.cant': [
        'import cant::Secrets',
        'import "./lib/stores.cant" into stores',
        'model Login',
        '    user: TEXT',
        'secretsStore Env from Secrets::Environment',
        'secretsStore Vault from stores::Vault',
        'secret KEY from Env',
        'secret LOGIN: Login from Vault',
        'action Main(): VOID',
        '    body',
        '        user := (reveal LOGIN).user',
        'trigger Main on Start',
      ],
      '/app/lib/stores.cant': ['export secretsStore Vault from "./vault.js"'],
    }),
  );
  assert.ok('program' in result);
  const secrets = Object.entries(result.program.secrets).map(([symbol, { name, type, store }]) => ({ symbol, name, type, store }));
  assert.deepEqual(secrets, [
    { symbol: 'main.cant#KEY', name: 'KEY', type: { kind: 'base', name: 'TEXT' }, store: { kind: 'standard', symbol: 'cant::Secrets#Environment' } },
    {
      symbol: 'main.cant#LOGIN',
      name: 'LOGIN',
      type: { kind: 'named', symbol: 'main.cant#Login' },
      store: { kind: 'native', module: 'lib/vault.js', export: 'Vault' },
    },
  ]);
});

/** A test case's `secrets`, given on line 13, after the declarations above. */
const testing = (...secrets: string[]): string[] => [
  ...DECLARATIONS,
  'const SHARED := { KEY := "k", LOGIN := { user := "ada" } }',
  'action A(): VOID',
  '    body',
  '        return',
  'trigger A on TestCase',
  '    parameters',
  '        name := "a"',
  ...secrets.map((line) => `        ${line}`),
];

test('checks the secrets a test case gives, in place or in a constant', () => {
  assert.deepEqual(problems(...testing('secrets := SHARED')), []);
  assert.deepEqual(problems(...testing('secrets := { KEY := "k", LOGIN := SHARED.LOGIN }')), []);
  assert.deepEqual(problems(...testing('secrets := { KYE := "k" }')), ['unknown-secret 13:22']);
  assert.deepEqual(problems(...testing('secrets := { KEY := 1 }')), ['type-mismatch 13:29']);
  assert.deepEqual(problems(...testing('secrets := { LOGIN := { name := "ada" } }')), ['type-mismatch 13:31']);
  assert.deepEqual(problems(...testing('secrets := "k"')), ['type-mismatch 13:20']);
  // In a constant, the problem is with this use of it.
  assert.deepEqual(problems('const WRONG := { KYE := "k" }', ...testing('secrets := WRONG')), ['unknown-secret 14:20']);
  assert.deepEqual(problems(...testing('secrets := { KEY := KEY }')).includes('not-constant 13:29'), true);
});

test('gives every secret with a name the value for it, as its type', () => {
  const result = compile(
    '/app/main.cant',
    host({
      '/app/main.cant': ['import "./other.cant" into other', ...testing('secrets := SHARED')],
      '/app/other.cant': ['import cant::Secrets', 'secret KEY from Secrets::Environment'],
    }),
  );
  assert.ok('program' in result);
  const key = { kind: 'text', value: 'k' };
  assert.deepEqual(result.program.triggers[0]?.secrets, {
    'main.cant#KEY': key,
    'other.cant#KEY': key,
    'main.cant#LOGIN': { kind: 'object', model: 'main.cant#Login', members: [['user', { kind: 'text', value: 'ada' }]] },
  });
});
