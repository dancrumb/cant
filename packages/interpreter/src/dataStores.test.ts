import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  COMPILED_FORMAT,
  type CompiledDataStore,
  type CompiledExpression,
  type CompiledField,
  type CompiledProgram,
  type CompiledStatement,
  type CompiledTypeRef,
  type SourcePosition,
} from '@dancrumb/cant-shared';
import { Panic, run } from './run.ts';

const at = (line: number): SourcePosition => ({ module: 'main.cant', start: { line, column: 1 }, end: { line, column: 2 } });
const position = at(1);
const base = (name: 'TEXT' | 'NUMBER' | 'BOOLEAN' | 'DATE_TIME' | 'DURATION'): CompiledTypeRef => ({ kind: 'base', name });
const field = (name: string, type: CompiledTypeRef, optional = false): CompiledField => ({ name, type, optional });
const named = (name: string): CompiledTypeRef => ({ kind: 'named', symbol: `main.cant#${name}` });

const root = mkdtempSync(join(tmpdir(), 'cant-stores-'));
/** What the stores in `store.mjs` did, in order. */
const events: string[] = [];
(globalThis as { storeEvents?: string[] }).storeEvents = events;
writeFileSync(
  join(root, 'store.mjs'),
  `const good = { name: 'Ada', mode: 'live', tags: ['a'], owner: '9' };
  const store = (result) => ({
    getOne: ({ id }) => ({ id, contents: good }),
    find: () => result,
    create: () => ({ id: '1' }),
    update: () => 'updated',
    delete: () => 'deleted',
    close() { events.push('close'); },
  });
  const events = globalThis.storeEvents;
  export const Good = ({ result, ...parameters }) => { events.push('open ' + JSON.stringify(parameters)); return store({ entities: [{ id: '1', contents: good }] }); };
  export const Lazy = () => store({ entities: [{ id: '1' }] });
  export const Throws = async () => { throw new Error('no route to host'); };
  export const Partial = () => ({ getOne() {}, find() {}, create() {} });
  export const Nothing = () => undefined;
  export const NotAFunction = {};
  const gives = (contents) => () => store({ entities: [{ id: '1', contents: { ...good, ...contents } }] });
  export const NoName = gives({ name: undefined });
  export const WrongType = gives({ name: 7 });
  export const WrongEnum = gives({ mode: 'hunter2' });
  export const WrongElement = gives({ tags: ['a', 7] });
  export const Infinite = gives({ size: Infinity });
  export const Extra = gives({ hunter2: 1 });
  export const NoOwner = gives({ owner: undefined });
  export const EmptyOwner = gives({ owner: '' });
  export const NoEntities = () => store(undefined);
  export const EmptyId = () => store({ entities: [{ id: '', contents: good }] });
  export const TooMany = () => store({ entities: ['1', '2', '3'].map((id) => ({ id, contents: good })) });
  export const FailsToFind = () => ({ ...store(), find() { throw new Error('lost connection'); } });
  export const FailsToClose = () => ({ ...store({ entities: [{ id: '1', contents: good }] }), close() { throw new Error('stuck'); } });
  for (const implementation of [Good, Lazy, Throws, Partial, Nothing, NoName, WrongType, WrongEnum, WrongElement, Infinite, Extra, NoOwner, EmptyOwner, NoEntities, EmptyId, TooMany, FailsToFind, FailsToClose]) {
    implementation.dialect = 'none';
  }
  export const NoDialect = () => { events.push('opened without a dialect'); };`,
);

/** A program with an entity in each store given, whose action finds a `Thing` in the first and reads its name. */
const program = (stores: Record<string, Partial<CompiledDataStore>>, body?: CompiledStatement[]): CompiledProgram => {
  const names = Object.keys(stores);
  const single: CompiledExpression = { type: 'single', entity: 'main.cant#Thing', orderBy: [], position };
  return {
    format: COMPILED_FORMAT,
    build: 'test',
    entry: 'main.cant',
    types: {
      'main.cant#Mode': { kind: 'enum', members: [['Live', { kind: 'text', value: 'live' }]] },
      'main.cant#Record': {
        kind: 'model',
        fields: [field('name', base('TEXT')), field('mode', named('Mode')), field('tags', { kind: 'array', element: base('TEXT') }), field('size', base('NUMBER'), true)],
        defaultOrder: [],
      },
      'main.cant#Thing': {
        kind: 'entity',
        name: 'Thing',
        ...(names[0] !== undefined && { affinity: `main.cant#${names[0]}` }),
        model: 'main.cant#Record',
        exposed: { name: 'name', mode: 'mode', tags: 'tags', size: 'size' },
        identity: [],
        navigation: { owner: { entity: 'main.cant#Thing', cardinality: '1', inverse: 'things', relation: 0, held: true } },
        subject: false,
      },
    },
    actions: {
      'main.cant#Main': {
        parameters: [],
        returns: { kind: 'void' },
        optional: false,
        raises: [],
        defaultOrder: [],
        implementation: {
          kind: 'body',
          locals: 0,
          body: body ?? [
            { type: 'expression', expression: { type: 'member', object: { type: 'unwrap', value: single, ignored: true, position }, name: 'name', position }, position },
          ],
        },
        position,
      },
    },
    constants: {},
    secrets: {},
    dataStores: Object.fromEntries(
      Object.entries(stores).map(([name, store]) => [`main.cant#${name}`, { name, module: 'store.mjs', export: name, parameters: {}, position, ...store }]),
    ),
    relations: [],
    permissions: [],
    triggers: [{ action: 'main.cant#Main', source: 'Start', parameters: {}, arguments: {}, assertions: [], position }],
  };
};

const panicOf = async (compiled: CompiledProgram): Promise<string> => {
  try {
    await run(compiled, { root });
  } catch (caught) {
    assert.ok(caught instanceof Panic, String(caught));
    return caught.message;
  }
  return 'no panic';
};

test('initializes a store with its parameters, and closes it when the program ends', async () => {
  events.length = 0;
  await run(program({ Good: { parameters: { size: { type: 'value', value: { kind: 'number', value: 5 }, position } } } }), { root });
  assert.deepEqual(events, ['open {"size":5}', 'close']);
  events.length = 0;
  assert.equal(await panicOf(program({ Good: {} }, [{ type: 'assert', test: { type: 'value', value: { kind: 'boolean', value: false }, position }, position }])), 'assertion failed');
  assert.deepEqual(events, ['open {}', 'close']);
});

test('loads contents that find left out', async () => {
  assert.equal(await panicOf(program({ Lazy: {} })), 'no panic');
});

test('reports everything that stops the stores from being initialized at once, and closes the others', async () => {
  events.length = 0;
  const message = await panicOf(program({ Throws: {}, Partial: { position: at(2) }, Nothing: {}, NotAFunction: {}, Missing: { module: 'missing.mjs' }, NoDialect: {}, Good: {} }));
  const lines = message.split('\n');
  assert.equal(lines[0], "The program can't start, because 6 data stores can't be initialized:");
  assert.deepEqual(lines.slice(1, 5), [
    '  Throws (main.cant:1:1): Throws failed: no route to host',
    '  Partial (main.cant:2:1): what Partial gave has no `update`, `delete` method.',
    '  Nothing (main.cant:1:1): what Nothing gave has no `getOne`, `find`, `create`, `update`, `delete` method.',
    "  NotAFunction (main.cant:1:1): store.mjs doesn't export a function called NotAFunction.",
  ]);
  assert.match(lines[5] ?? '', /^ {2}Missing \(main\.cant:1:1\): missing\.mjs can't be loaded: /);
  assert.match(message, /^ {2}NoDialect \(main\.cant:1:1\): NoDialect doesn't say which dialect of SQL it uses\. In store\.mjs, add `NoDialect\.dialect = "sqlite"`/m);
  assert.deepEqual(events, ['open {}', 'close']);
});

test('panics when what a store gives does not fit its entity, without quoting it', async () => {
  const expected = {
    NoName: 'a Thing without its name',
    WrongType: "a Thing whose name isn't a TEXT",
    WrongEnum: "a Thing whose mode isn't one of its enum's values",
    WrongElement: "a Thing whose tags[1] isn't a TEXT",
    Infinite: "a Thing whose size isn't a NUMBER",
    Extra: "a Thing with a field called hunter2, which it doesn't have",
    NoOwner: 'a Thing without its owner',
    EmptyOwner: "a Thing whose owner isn't the `id` of a Thing",
    NoEntities: 'a result with no array of `entities`',
    EmptyId: "a Thing whose `id` isn't a string, or is empty",
    TooMany: 'more Thing entities than it was asked for',
  };
  for (const [name, what] of Object.entries(expected)) {
    assert.equal(await panicOf(program({ [name]: {} })), `The data store ${name} gave ${what}.`);
  }
});

test('panics when a store throws', async () => {
  assert.equal(await panicOf(program({ FailsToFind: {} })), "The data store FailsToFind couldn't find Thing entities: lost connection");
  assert.equal(await panicOf(program({ FailsToClose: {} })), "The data store FailsToClose couldn't close: stuck");
});
