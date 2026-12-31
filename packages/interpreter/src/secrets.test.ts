import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { COMPILED_FORMAT, type CompiledField, type CompiledProgram, type CompiledSecret, type CompiledTypeRef, type SourcePosition, type Value } from '@dancrumb/cant-shared';
import { Panic, run } from './run.ts';
import { readSecrets, type SecretsResult } from './secrets.ts';

const position: SourcePosition = { module: 'main.cant', start: { line: 1, column: 1 }, end: { line: 1, column: 2 } };
const base = (name: 'TEXT' | 'NUMBER' | 'BOOLEAN' | 'DATE_TIME' | 'DURATION'): CompiledTypeRef => ({ kind: 'base', name });
const field = (name: string, type: CompiledTypeRef, optional = false): CompiledField => ({ name, type, optional });
const named = (name: string): CompiledTypeRef => ({ kind: 'named', symbol: `main.cant#${name}` });

const root = mkdtempSync(join(tmpdir(), 'cant-secrets-'));
writeFileSync(
  join(root, 'store.mjs'),
  `const values = ${JSON.stringify({
    GOOD: '{"host":"db","port":5432,"tls":true,"since":"2026-01-01T00:00:00Z","timeout":"PT5S","mode":"live","owner":{"name":"Ada"},"note":null,"extra":1}',
    CLUSTER: '{"hosts":["a","a"],"ports":[1,2,1],"limits":{"cpu":4},"owners":[{"name":"Ada"}]}',
    BAD_CLUSTER: '{"hosts":["a",7],"ports":{},"limits":{"hunter2":"x"},"owners":[{}]}',
    BROKEN: 'hunter2 {',
    WRONG: '{"host":"hunter2","port":"hunter2"}',
    MISSING_FIELD: '{"port":1}',
    NESTED: '{"host":"db","port":1,"owner":{"name":7}}',
    ENUM: '{"host":"db","port":1,"mode":"hunter2"}',
    LIST: '["hunter2"]',
    MANY: '{"port":"hunter2","tls":"hunter2","mode":"hunter2","owner":{"name":7}}',
  })};
  export const Store = { async get(name, { signal }) { return signal.aborted ? undefined : values[name]; } };
  export const Failing = { get() { throw new Error('no route to host'); } };
  export const Numeric = { get() { return 7; } };
  export const NotAStore = {};`,
);

const program = (secrets: Record<string, Partial<CompiledSecret>>): CompiledProgram => ({
  format: COMPILED_FORMAT,
  build: 'test',
  entry: 'main.cant',
  types: {
    'main.cant#Mode': { kind: 'enum', members: [['Live', { kind: 'text', value: 'live' }]] },
    'main.cant#Owner': { kind: 'model', fields: [field('name', base('TEXT'))], defaultOrder: [] },
    'main.cant#Db': {
      kind: 'model',
      fields: [
        field('host', base('TEXT')),
        field('port', base('NUMBER')),
        field('tls', base('BOOLEAN'), true),
        field('since', base('DATE_TIME'), true),
        field('timeout', base('DURATION'), true),
        field('mode', named('Mode'), true),
        field('owner', named('Owner'), true),
        field('note', base('TEXT'), true),
      ],
      defaultOrder: [],
    },
    'main.cant#Cluster': {
      kind: 'model',
      fields: [
        field('hosts', { kind: 'array', element: base('TEXT') }),
        field('ports', { kind: 'set', element: base('NUMBER') }),
        field('limits', { kind: 'map', value: base('NUMBER') }),
        field('owners', { kind: 'array', element: named('Owner') }),
      ],
      defaultOrder: [],
    },
  },
  actions: {},
  constants: {},
  secrets: Object.fromEntries(
    Object.entries(secrets).map(([name, secret]) => [
      `main.cant#${name}`,
      { name, type: base('TEXT'), store: { kind: 'native', module: 'store.mjs', export: 'Store' }, position, ...secret },
    ]),
  ),
  dataStores: {},
  relations: [],
  permissions: [],
  triggers: [],
});

const read = (secrets: Record<string, Partial<CompiledSecret>>): Promise<SecretsResult> =>
  readSecrets(program(secrets), {
    root,
    context: { signal: new AbortController().signal },
    construct: (model, members) => Promise.resolve({ kind: 'object', model, members }),
  });

const problem = async (name: string, secret: Partial<CompiledSecret> = {}): Promise<string | undefined> => (await read({ [name]: secret })).problems[0]?.message;
const from = (name: string, module = 'store.mjs'): Partial<CompiledSecret> => ({ store: { kind: 'native', module, export: name } });

const VARIABLES = { CANT_TEST_SECRET: 'swordfish', CANT_TEST_EMPTY: '' };
Object.assign(process.env, VARIABLES);
after(() => {
  for (const name of Object.keys(VARIABLES)) {
    Reflect.deleteProperty(process.env, name);
  }
});

test('reads environment variables, with an empty one missing', async () => {
  const environment: Partial<CompiledSecret> = { store: { kind: 'standard', symbol: 'cant::Secrets#Environment' } };
  const { values, problems } = await read({ CANT_TEST_SECRET: environment, CANT_TEST_EMPTY: environment, CANT_TEST_UNSET: environment });
  assert.deepEqual([...values], [['main.cant#CANT_TEST_SECRET', { kind: 'text', value: 'swordfish' }]]);
  assert.deepEqual(
    problems.map(({ secret, message }) => `${secret.name} ${message}`),
    ['CANT_TEST_EMPTY', 'CANT_TEST_UNSET'].map((name) => `${name} the store Environment has no secret with this name.`),
  );
});

test('reads a model from JSON, with every type of field, and ignores other members', async () => {
  const { values, problems } = await read({ GOOD: { type: named('Db') } });
  assert.deepEqual(problems, []);
  const expected: Value = {
    kind: 'object',
    model: 'main.cant#Db',
    members: [
      ['host', { kind: 'text', value: 'db' }],
      ['port', { kind: 'number', value: 5432 }],
      ['tls', { kind: 'boolean', value: true }],
      ['since', { kind: 'dateTime', value: Date.UTC(2026, 0, 1) }],
      ['timeout', { kind: 'duration', value: 5000 }],
      ['mode', { kind: 'enum', enum: 'main.cant#Mode', value: { kind: 'text', value: 'live' } }],
      ['owner', { kind: 'object', model: 'main.cant#Owner', members: [['name', { kind: 'text', value: 'Ada' }]] }],
    ],
  };
  assert.deepEqual(values.get('main.cant#GOOD'), expected);
});

test('reads collections in a model from JSON, and says which of their elements are wrong', async () => {
  const { values, problems } = await read({ CLUSTER: { type: named('Cluster') } });
  assert.deepEqual(problems, []);
  assert.deepEqual(values.get('main.cant#CLUSTER'), {
    kind: 'object',
    model: 'main.cant#Cluster',
    members: [
      ['hosts', { kind: 'array', elements: [{ kind: 'text', value: 'a' }, { kind: 'text', value: 'a' }] }],
      ['ports', { kind: 'set', elements: [{ kind: 'number', value: 1 }, { kind: 'number', value: 2 }] }],
      ['limits', { kind: 'map', members: [['cpu', { kind: 'number', value: 4 }]] }],
      ['owners', { kind: 'array', elements: [{ kind: 'object', model: 'main.cant#Owner', members: [['name', { kind: 'text', value: 'Ada' }]] }] }],
    ],
  });
  // A map's member is given by its place, since its name is part of the secret.
  assert.deepEqual(
    (await read({ BAD_CLUSTER: { type: named('Cluster') } })).problems.map(({ message }) => message),
    [
      'its field hosts[1] must be a string.',
      'its field ports must be a JSON array.',
      'its field limits[0] must be a number.',
      'its field owners[0].name is missing.',
    ],
  );
});

test("says what is wrong with a secret's JSON, without its value", async () => {
  const type = named('Db');
  const messages = {
    BROKEN: "its value isn't valid JSON.",
    WRONG: 'its field port must be a number.',
    MISSING_FIELD: 'its field host is missing.',
    NESTED: 'its field owner.name must be a string.',
    ENUM: "its field mode isn't one of its enum's values.",
    LIST: 'its value must be a JSON object.',
  };
  for (const [name, message] of Object.entries(messages)) {
    assert.equal(await problem(name, { type }), message);
    assert.doesNotMatch(message, /hunter2/);
  }
});

test("doesn't start a program whose secret isn't valid JSON for its model, and reports every field that is wrong", async () => {
  await assert.rejects(run(program({ MANY: { type: named('Db') }, BROKEN: { type: named('Db') } }), { root }), (caught) => {
    assert.ok(caught instanceof Panic);
    assert.equal(
      caught.message,
      [
        "The program can't start, because 2 secrets can't be read:",
        '  MANY (main.cant:1:1): its field host is missing.',
        '  MANY (main.cant:1:1): its field port must be a number.',
        '  MANY (main.cant:1:1): its field tls must be true or false.',
        "  MANY (main.cant:1:1): its field mode isn't one of its enum's values.",
        '  MANY (main.cant:1:1): its field owner.name must be a string.',
        "  BROKEN (main.cant:1:1): its value isn't valid JSON.",
      ].join('\n'),
    );
    return true;
  });
});

test('says what is wrong with a store', async () => {
  assert.equal(await problem('KEY'), 'the store Store has no secret with this name.');
  assert.equal(await problem('KEY', from('Failing')), 'the store Failing failed: no route to host');
  assert.equal(await problem('KEY', from('Numeric')), "the store Numeric gave something that isn't a string.");
  assert.equal(await problem('KEY', from('NotAStore')), "store.mjs doesn't export a store called NotAStore, an object with a `get` method.");
  assert.match((await problem('KEY', from('Store', 'nowhere.mjs'))) ?? '', /^the store Store can't be loaded from nowhere\.mjs: /);
});

test("doesn't start a program with secrets it can't read, and reports them all", async () => {
  await assert.rejects(run(program({ KEY: {}, OTHER: from('Failing') }), { root }), (caught) => {
    assert.ok(caught instanceof Panic);
    assert.equal(
      caught.message,
      [
        "The program can't start, because 2 secrets can't be read:",
        '  KEY (main.cant:1:1): the store Store has no secret with this name.',
        '  OTHER (main.cant:1:1): the store Failing failed: no route to host',
      ].join('\n'),
    );
    return true;
  });
});
