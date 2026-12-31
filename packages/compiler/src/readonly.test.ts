import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkProgram } from './program.ts';

/** Values that can't be changed (docs/adr/0054-read-only-values.md). */

const HEADER = [
  'import cant::Collections',
  'import cant::Console',
  'import cant::Math',
  'dataStore Main from "./store.js"',
  'model Team',
  '    name: TEXT',
  '    members: [TEXT]',
  '    fixed?: readonly [TEXT] := []',
  'model UserRecord',
  '    name: TEXT',
  '    tags: SET(TEXT)',
  'entity User',
  '    affinity Main',
  '    models',
  '        UserRecord',
  '    expose',
  '        @all',
  'action Changes(names: [TEXT]): VOID',
  '    body',
  '        return',
  'action Reads(names: readonly [TEXT]): VOID',
  '    body',
  '        return',
  'action Any(value: UNKNOWN): VOID',
  '    body',
  '        return',
  'action AnyRead(value: readonly UNKNOWN): VOID',
  '    body',
  '        return',
  'action Rows(rows: [readonly [TEXT]]): VOID',
  '    body',
  '        return',
  'action ReadRows(rows: readonly [readonly [TEXT]]): VOID',
  '    body',
  '        return',
  'action Deep(deep: [[readonly [TEXT]]]): VOID',
  '    body',
  '        return',
  'action Mapped(map: {readonly [TEXT]}): VOID',
  '    body',
  '        return',
  'action Unknowns(values: [readonly UNKNOWN]): VOID',
  '    body',
  '        return',
];

/** Check an action with these parameters and body, and list its problems as `code line: message`, counting lines from the body's first. */
const messages = (parameters: string, body: string[], returns = 'VOID'): string[] => {
  const lines = [...HEADER, `action Test(${parameters}): ${returns} raises @all`, '    body', ...body.map((line) => `        ${line}`), ''];
  return checkProgram('/app/main.cant', { readFile: (path) => (path === '/app/main.cant' ? lines.join('\n') : undefined) }).diagnostics.map(
    ({ code, message, position }) => `${code} ${String(position.start.line - HEADER.length - 2)}: ${message}`,
  );
};

const codes = (parameters: string, body: string[], returns?: string): string[] => messages(parameters, body, returns).map((message) => message.slice(0, message.indexOf(':')));

test('reports a change to a readonly value, and to anything read out of it', () => {
  assert.deepEqual(messages('names: readonly [TEXT]', ['names[0] := "x"']), [
    'read-only-value 1: This can\'t be changed, because it is in a readonly [TEXT]. `Collections::copy` gives a copy that can be changed.',
  ]);
  assert.deepEqual(
    codes('teams: readonly [Team], byName: readonly {Team}, team: readonly Team', [
      'delete teams[0]',
      'delete byName.core',
      'byName["core"] := team',
      'team.name := "x"',
      'team.members[0] := "x"',
      'delete team.fixed',
      'for each in teams',
      '    each.name := "x"',
      '    each.members[0] := "x"',
      'mine := teams',
      'delete mine[0]',
      'first := teams[0]',
      'if isEmpty first',
      '    return',
      'first.name := "x"',
    ]),
    [1, 2, 3, 4, 5, 6, 8, 9, 11, 15].map((line) => `read-only-value ${String(line)}`),
  );
});

test('lets a readonly value be read in every way', () => {
  assert.deepEqual(
    codes('names: readonly [TEXT], other: [TEXT], limits: readonly {NUMBER}, tags: readonly SET(TEXT)', [
      'for name in names',
      '    Reads(names := [name])',
      'a := "x" in names and "eu" in limits and "x" in tags',
      'b := names == other and other == names',
      'c := names[0] orElse "none"',
      'd := limits.eu orElse 0',
      'e := "${names} ${limits} ${tags}"',
      'Reads(names)',
      'Reads(names := other)',
    ]),
    [],
  );
});

test("doesn't let a readonly value be used where one that can be changed is expected", () => {
  assert.deepEqual(messages('names: readonly [TEXT]', ['Changes(names)']), [
    'type-mismatch 1: The argument for names must be [TEXT], but this is readonly [TEXT]. `Collections::copy` gives a copy that can be changed.',
  ]);
  assert.deepEqual(codes('names: readonly [TEXT]', ['return names'], '[TEXT]'), ['type-mismatch 1']);
  assert.deepEqual(codes('names: readonly [TEXT]', ['return names'], 'readonly [TEXT]'), []);
  // Inside another value too.
  assert.deepEqual(codes('names: readonly [TEXT], team: Team', ['team.members := names', 'team.fixed := names', 'made := [names]', 'return made'], '[[TEXT]]'), [
    'type-mismatch 1',
    'type-mismatch 4',
  ]);
  assert.deepEqual(codes('names: readonly [TEXT]', ['return { name := "x", members := names }'], 'Team'), ['type-mismatch 1']);
  assert.deepEqual(codes('names: readonly [TEXT]', ['return { name := "x", members := names }'], 'readonly Team'), []);
  // A field that is `readonly` is so in any Team.
  assert.deepEqual(codes('team: Team', ['team.fixed[0] := "x"', 'Changes(names := team.fixed)']), ['read-only-value 1', 'type-mismatch 2']);
});

test('keeps readonly when values are joined', () => {
  assert.deepEqual(codes('names: readonly [TEXT], other?: [TEXT]', ['mine := other orElse names', 'mine[0] := "x"']), ['read-only-value 2']);
  assert.deepEqual(codes('names: [TEXT], other?: readonly [TEXT]', ['mine := other orElse names', 'mine[0] := "x"']), ['read-only-value 2']);
  assert.deepEqual(codes('names?: readonly [TEXT], other?: [TEXT]', ['mine := other orElse names', 'if isEmpty mine', '    return', 'mine[0] := "x"']), ['read-only-value 4']);
  for (const order of ['[names, other]', '[other, names]']) {
    assert.deepEqual(codes('names: readonly [TEXT], other: [TEXT]', [`for each in ${order}`, '    each[0] := "x"']), ['read-only-value 2']);
  }
});

test('stops at entities', () => {
  assert.deepEqual(codes('users: readonly [User]', ['for user in users', '    user.name := "x"', '    Collections::add(set := user.tags, value := "x")', '    ignore update user']), []);
});

test("keeps readonly through UNKNOWN, and doesn't let instanceOf test it", () => {
  assert.deepEqual(codes('names: readonly [TEXT], teams: [readonly Team], names2: [TEXT]', ['Any(names)', 'Any(teams)', 'AnyRead(names)', 'AnyRead(names2)', 'Any(names2)']), [
    'type-mismatch 1',
    'type-mismatch 2',
  ]);
  assert.deepEqual(codes('value: readonly UNKNOWN', ['if value instanceOf [TEXT]', '    value[0] := "x"', '    Changes(names := value)', '    Reads(names := value)']), [
    'read-only-value 2',
    'type-mismatch 3',
  ]);
  assert.deepEqual(codes('value: UNKNOWN', ['a := value instanceOf readonly [TEXT]', 'b := value instanceOf [readonly [TEXT]]', 'c := value instanceOf [TEXT]']), [
    'instance-of-readonly 1',
    'instance-of-readonly 2',
  ]);
  // An object of a named model can be a map, if what is inside it can't be changed through it.
  assert.deepEqual(codes('team: readonly Team', ['Console::info(message := "x", data := team)']), []);
});

test('gives new collections of the same elements from the standard library', () => {
  assert.deepEqual(
    codes('teams: readonly {Team}, names: readonly [TEXT], tags: readonly SET(TEXT)', [
      'found := Collections::values(teams)',
      'delete found[0]',
      'for team in found',
      '    team.name := "x"',
      'joined := Collections::concat(src := names, tgt := ["x"])',
      'joined[0] := "y"',
      'both := Collections::intersect(first := tags, second := SET("x"))',
      'Collections::add(set := both, value := "x")',
      'count := Collections::length(names) + Collections::size(tags)',
      'most := Math::max([1, 2])',
      'text := Collections::join(coll := names, delim := ",")',
    ]),
    ['read-only-value 4'],
  );
  assert.deepEqual(codes('tags: readonly SET(TEXT)', ['Collections::add(set := tags, value := "x")', 'Collections::remove(set := tags, value := "x")']), ['type-mismatch 1', 'type-mismatch 2']);
  // A set that can be changed can't be given something that can't be.
  assert.deepEqual(codes('sets: SET([TEXT]), names: readonly [TEXT]', ['Collections::add(set := sets, value := names)']), ['type-mismatch 1']);
  assert.deepEqual(codes('sets: SET(NUMBER), value: UNKNOWN', ['Collections::add(set := sets, value)']), ['type-mismatch 1']);
});

test('gives a copy in which nothing is readonly', () => {
  assert.deepEqual(
    codes('teams: readonly [Team], team: readonly Team, value: readonly UNKNOWN', [
      'mine := Collections::copy(teams)',
      'delete mine[0]',
      'for each in mine',
      '    each.members[0] := "x"',
      'other := Collections::copy(team)',
      'other.name := "x"',
      'Any(Collections::copy(value))',
    ]),
    [],
  );
  assert.deepEqual(codes('user: User, maybe?: [TEXT]', ['a := Collections::copy(1)', 'b := Collections::copy(user)', 'c := Collections::copy(maybe)']), [
    'type-mismatch 1',
    'type-mismatch 2',
    'unchecked-optional 3',
  ]);
});

test('lets create and update take readonly values', () => {
  assert.deepEqual(
    codes('tags: readonly SET(TEXT), data: readonly UserRecord, user: User', [
      'create User(name := "x", tags)',
      'create User with data',
      'ignore update user with { tags := tags }',
      'user.tags := tags',
    ]),
    ['type-mismatch 4'],
  );
});

test('only applies to types with something inside to change', () => {
  assert.deepEqual(codes('a: readonly TEXT, b: readonly User, c: readonly readonly [TEXT], d: readonly PAGE(User)', ['return']), [
    'misplaced-readonly -1',
    'misplaced-readonly -1',
    'misplaced-readonly -1',
    'misplaced-readonly -1',
  ]);
  assert.deepEqual(codes('a: readonly [readonly TEXT]', ['return']), ['misplaced-readonly -1']);
  assert.deepEqual(codes('a: readonly {TEXT}, b: SET(readonly [TEXT]), c?: readonly Team, d: readonly UNKNOWN', ['return']), []);
});

test('reports a collection that something readonly could be put in, though something else holds it', () => {
  const values = 'names: [TEXT], fixed: readonly [TEXT], rows: [[TEXT]], byName: {[TEXT]}, teams: [Team]';
  assert.deepEqual(messages(values, ['held := rows', 'Rows(rows)']), [
    'type-mismatch 2: The argument for rows must be [readonly [TEXT]], but this is [[TEXT]]. Something `readonly` could be put in it, and then changed by whatever else holds it. Pass a copy, which `Collections::copy` gives.',
  ]);
  // A name given one, whatever it is inside, and one read out of another.
  assert.deepEqual(codes(values, ['mine := [names]', 'Rows(rows := mine)']), ['type-mismatch 2']);
  assert.deepEqual(codes(values, ['Deep(deep := [rows])']), ['type-mismatch 1']);
  assert.deepEqual(codes(values, ['Mapped(map := byName)']), ['type-mismatch 1']);
  assert.deepEqual(codes(values, ['for row in [[names]]', '    Rows(rows := row)']), ['type-mismatch 2']);
  assert.deepEqual(codes(values, ['Rows(rows := Collections::values(map := byName))']), ['type-mismatch 1']);
  assert.deepEqual(codes(values, ['Unknowns(values := rows)']), ['type-mismatch 1']);
  assert.deepEqual(codes(values, ['return rows'], '[readonly [TEXT]]'), ['type-mismatch 1']);
  // The first element is written in place, but the second isn't.
  assert.deepEqual(codes(values, ['Deep(deep := [[names], rows])']), ['type-mismatch 1']);
});

test("rejects a named object for a model whose fields are readonly, when its own aren't", () => {
  const source = (parameter: string, argument: string): string[] => [
    'import cant::Collections',
    'model Team',
    '    tags: readonly [TEXT]',
    `action Use(team: ${parameter}): VOID`,
    '    body',
    '        Use(team)',
    'action Main(names: [TEXT], fixed: readonly [TEXT]): VOID',
    '    body',
    '        mine := { tags := names }',
    '        held := { tags := fixed }',
    `        Use(team := ${argument})`,
  ];
  const found = (parameter: string, argument: string): string[] =>
    checkProgram('/app/main.cant', { readFile: (path) => (path === '/app/main.cant' ? [...source(parameter, argument), ''].join('\n') : undefined) }).diagnostics.map(({ code }) => code);
  assert.deepEqual(found('Team', 'mine'), ['type-mismatch']);
  assert.deepEqual(found('readonly Team', 'mine'), []);
  assert.deepEqual(found('Team', 'held'), []);
  assert.deepEqual(found('Team', '{ tags := names }'), []);
  assert.deepEqual(found('Team', 'Collections::copy(mine)'), []);
});

test('lets a collection written in place, a copy, or a readonly one hold what is readonly', () => {
  assert.deepEqual(
    codes('names: [TEXT], fixed: readonly [TEXT], rows: [[TEXT]], byName: {[TEXT]}', [
      'Rows(rows := [names])',
      'Rows(rows := [names, fixed])',
      'Rows(rows := [])',
      'Deep(deep := [[names], [fixed]])',
      'Mapped(map := { a := names })',
      'Rows(rows := Collections::copy(rows))',
      'Unknowns(values := [names, fixed])',
      'ReadRows(rows)',
      'both := [rows, [fixed]]',
      'both2 := [rows] == [[fixed]]',
      'mine := [fixed]',
      'Rows(rows := mine)',
    ]),
    [],
  );
});
