import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkProgram } from './program.ts';

/** Collections used as ones of wider types (docs/adr/0055-collections-of-wider-types.md). */

const taker = (name: string, type: string): string[] => [`action ${name}(value: ${type}): VOID`, '    body', '        return'];

const HEADER = [
  'import cant::Collections',
  'enum Status',
  '    Open := "open"',
  '    Done := "done"',
  'enum Same',
  '    A := "open"',
  '    B := "done"',
  'enum More',
  '    Open := "open"',
  '    Done := "done"',
  '    Shut := "shut"',
  'model Person',
  '    name: TEXT',
  'model Team',
  '    name: TEXT',
  '    level?: NUMBER := 1',
  '    lead?: TEXT',
  '    chief?: Person',
  'model Box',
  '    value: UNKNOWN',
  '    extra?: TEXT',
  'model Group',
  '    teams: [Team]',
  ...taker('Any', 'UNKNOWN'),
  ...taker('Unknowns', '[UNKNOWN]'),
  'action MaybeUnknowns(value?: [UNKNOWN]): VOID',
  '    body',
  '        return',
  ...taker('ReadUnknowns', 'readonly [UNKNOWN]'),
  ...taker('UnknownSet', 'SET(UNKNOWN)'),
  ...taker('UnknownMap', '{UNKNOWN}'),
  ...taker('Deep', '[[UNKNOWN]]'),
  ...taker('Texts', '[TEXT]'),
  ...taker('ReadTexts', 'readonly [TEXT]'),
  ...taker('Sames', '[Same]'),
  ...taker('Mores', '[More]'),
  ...taker('Boxed', 'Box'),
  ...taker('ReadBox', 'readonly Box'),
  ...taker('Teams', '[Team]'),
  ...taker('ReadTeams', 'readonly [Team]'),
  ...taker('Grouped', 'Group'),
];

const PARAMETERS = 'words: [TEXT], rows: [[TEXT]], tags: SET(TEXT), byName: {TEXT}, states: [Status], anything: UNKNOWN, unknowns: [UNKNOWN], maybe?: [TEXT]';

/** The problems of an action with this body, as `code line: message`, counting lines from the body's first. */
const messages = (body: string[], returns = 'VOID'): string[] => {
  const lines = [...HEADER, `action Test(${PARAMETERS}): ${returns}`, '    body', ...body.map((line) => `        ${line}`), ''];
  return checkProgram('/app/main.cant', { readFile: (path) => (path === '/app/main.cant' ? lines.join('\n') : undefined) }).diagnostics.map(
    ({ code, message, position }) => `${code} ${String(position.start.line - HEADER.length - 2)}: ${message}`,
  );
};

/** Each of these lines on its own, with whether the compiler takes it. */
const taken = (lines: string[], before: string[] = []): Record<string, boolean> =>
  Object.fromEntries(
    lines.map((line) => {
      const found = messages([...before, line]);
      assert.ok(found.every((message) => message.startsWith(`type-mismatch ${String(before.length + 1)}:`)), found.join('\n'));
      return [line, found.length === 0];
    }),
  );

const all = (lines: string[], is: boolean): Record<string, boolean> => Object.fromEntries(lines.map((line) => [line, is]));

test('rejects a collection that something else holds where a wider one is expected', () => {
  const lines = [
    'Unknowns(words)',
    'MaybeUnknowns(value := words)',
    'MaybeUnknowns(value := maybe)',
    'UnknownSet(tags)',
    'UnknownMap(byName)',
    'Deep(rows)',
    'Deep([words])',
    'Unknowns(rows)',
    'Texts(states)',
    'Mores(states)',
  ];
  assert.deepEqual(taken(lines), all(lines, false));
  assert.deepEqual(messages(['return words'], '[UNKNOWN]').length, 1);
  assert.deepEqual(messages(['mine := ["a"]', 'Unknowns(mine)']).length, 1);
});

test('takes one that is readonly there, written in place, a copy, empty, or of the same type', () => {
  const lines = [
    'ReadUnknowns(words)',
    'ReadUnknowns(rows)',
    'ReadTexts(states)',
    'Unknowns(["a"])',
    'Texts([Status.Open])',
    'Deep([["a"], []])',
    'Unknowns(Collections::copy(words))',
    'Deep(Collections::copy(rows))',
    'UnknownMap({ a := "x" })',
    'Unknowns([])',
    'Unknowns(unknowns)',
    'Sames(states)',
    'Any(words)',
  ];
  assert.deepEqual(taken(lines), all(lines, true));
  assert.deepEqual(messages(['none := []', 'nested := [[]]', 'Unknowns(none)', 'Deep(nested)']), []);
});

test('checks each field that a named object was written with', () => {
  const before = [
    'box := { value := "a" }',
    'full := { value := anything, extra := "x" }',
    'teams := [{ name := "Core" }]',
    'levels := [{ name := "Core", level := 2 }]',
    'led := [{ name := "Core", lead := "Ada" }]',
    'group := { teams := teams }',
  ];
  const good = ['ReadBox(box)', 'Boxed({ value := "a" })', 'Boxed(full)', 'Teams(teams)', 'Teams(levels)', 'ReadTeams(led)', 'Teams([{ name := "Core", lead := "Ada" }])', 'Grouped({ teams := teams })', 'UnknownMap(box)'];
  const bad = ['Boxed(box)', 'Teams(led)', 'Grouped(group)'];
  assert.deepEqual(taken([...good, ...bad], before), { ...all(good, true), ...all(bad, false) });
});

test('narrows to a readonly collection, unless it already had that type', () => {
  assert.deepEqual(
    messages([
      'if anything instanceOf [TEXT]',
      '    anything[0] := "x"',
      '    ReadTexts(anything)',
      '    Texts(Collections::copy(anything))',
      'if anything instanceOf Team',
      '    anything.name := "x"',
      'if !isEmpty maybe and maybe instanceOf [TEXT]',
      '    maybe[0] := "x"',
      'if unknowns instanceOf [TEXT]',
      '    unknowns[0] := "x"',
    ]).map((message) => message.slice(0, message.indexOf(':'))),
    ['read-only-value 2', 'read-only-value 10'],
  );
});

test('gives a readonly value where a collection could be one of two types', () => {
  assert.deepEqual(
    messages(['both := maybe orElse unknowns', 'ReadUnknowns(both)', 'both[0] := 5', 'mixed := [words, unknowns]', 'same := words == unknowns', 'for row in mixed', '    row[0] := 5']).map((message) =>
      message.slice(0, message.indexOf(':')),
    ),
    ['read-only-value 3', 'read-only-value 7'],
  );
});

test('says why, and what to do', () => {
  assert.deepEqual(messages(['Unknowns(words)']), [
    "type-mismatch 1: The argument for value must be [UNKNOWN], but this is [TEXT]. A value that isn't TEXT could be put in it. Take it as readonly [UNKNOWN], or give a copy, made with `Collections::copy`.",
  ]);
  assert.deepEqual(messages(['box := { value := "a" }', 'Boxed(box)']), [
    "type-mismatch 2: The argument for value must be Box, but this is { value: TEXT }. Something that doesn't fit its type could be put in it. Take it as readonly Box, or give a copy, made with `Collections::copy`.",
  ]);
});
