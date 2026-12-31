import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/** Programs that change objects, and share them (docs/adr/0027-object-shapes.md). */

const here = dirname(fileURLToPath(import.meta.url));

const DECLARATIONS = [
  'import cant::Collections',
  'import cant::Errors',
  'import cant::IO',
  'enum Status',
  '    Open := "open"',
  '    Done := "done"',
  'model Person',
  '    name: TEXT',
  '    nickname?: TEXT',
  'model Team',
  '    name: TEXT',
  '    level?: NUMBER := 1',
  '    lead?: Person',
  '    label?: TEXT := name',
  '    status?: Status := Status.Open',
  'model Squad',
  '    name: TEXT',
  '    level?: TEXT',
];

const run = (statements: string[], declarations: string[] = []): { status: number | null; stdout: string; stderr: string } => {
  const directory = mkdtempSync(join(tmpdir(), 'cant-objects-'));
  writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
  writeFileSync(join(directory, 'store.js'), `export { Main } from ${JSON.stringify(new URL('memoryStore.test.helper.js', import.meta.url).href)};`);
  const entry = join(directory, 'main.cant');
  const lines = [...DECLARATIONS, ...declarations, 'action Main(): VOID', '    body', ...statements.map((statement) => `        ${statement}`), 'trigger Main on Start', ''];
  writeFileSync(entry, lines.join('\n'));
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(here, 'cli.js'), 'run', entry], { encoding: 'utf8' });
  return { status, stdout, stderr };
};

const output = (statements: string[], declarations: string[] = []): string => {
  const { status, stdout, stderr } = run(statements, declarations);
  assert.deepEqual({ status, stderr }, { status: 0, stderr: '' });
  return stdout;
};

const MAKE = ['action Make(name: TEXT): Team', '    body', '        return { name := name }'];

test("changes an object's fields, in the model's order, and sets a cleared one back to its default", () => {
  assert.equal(
    output(
      [
        'team := Make("Core")',
        'team.name := "New"',
        'team["level"] := 5',
        'team.lead := { name := "Ada" }',
        'IO::write("${team};")',
        'delete team.level',
        'delete team["lead"]',
        'team.label := "x"',
        'delete team.label',
        'IO::write("${team}")',
      ],
      MAKE,
    ),
    // `label` has the default it was given when the object was made.
    'name: New, level: 5, lead: Person, label: Core, status: open;name: New, level: 1, label: Core, status: open',
  );
});

test('works out the default of a field that was given a value from the object as it was made', () => {
  assert.equal(
    output(
      ['team := MakeLabelled()', 'team.name := "New"', 'delete team.label', 'IO::write("${team.label}")'],
      ['action MakeLabelled(): Team', '    body', '        return { name := "Core", label := "mine" }'],
    ),
    'Core',
  );
});

test('changes the object an action was given, when it was written without a model', () => {
  assert.equal(
    output(
      [
        'ada := { name := "Ada" }',
        'Rename(person := ada)',
        'Rename(person := ada)',
        'IO::write("${ada.name} ${ada}; ")',
        'ada.name := "Eve"',
        'Rename(person := ada)',
      ],
      [
        'action Rename(person: Person): VOID',
        '    body',
        '        IO::write("${person.name} ${person.nickname orElse "none"}; ")',
        '        person.name := "${person.name}!"',
        '        person.nickname := "A"',
      ],
    ),
    'Ada none; Ada! A; Ada!! name: Ada!!; Eve A; ',
  );
});

test('keeps what each model adds to an object apart', () => {
  assert.equal(
    output(
      ['core := { name := "Core" }', 'AsTeam(core)', 'AsSquad(core)', 'AsTeam(core)', 'IO::write("${core}")'],
      [
        'action AsTeam(team: Team): VOID',
        '    body',
        '        IO::write("${team.level} ${team instanceOf Team}; ")',
        '        team.level := 2',
        'action AsSquad(squad: Squad): VOID',
        '    body',
        '        IO::write("${squad.level orElse "none"} ${squad instanceOf Squad}; ")',
        '        squad.level := "high"',
      ],
    ),
    '1 true; none true; 2 true; name: Core',
  );
});

test("clears a field for the model only, when the object was written with it", () => {
  assert.equal(
    output(
      ['ada := { name := "Ada", nickname := "A" }', 'Clear(ada)', 'Clear(ada)', 'IO::write("${ada.nickname}")'],
      ['action Clear(person: Person): VOID', '    body', '        IO::write("${person.nickname orElse "none"} ")', '        delete person.nickname'],
    ),
    'A none A',
  );
});

test('gives the objects in a named list, set or object their model, and shares them', () => {
  assert.equal(
    output(
      [
        'core := { name := "Core" }',
        'teams := [core]',
        'Change(teams := teams)',
        'IO::write("${core.name} ${Collections::length(teams)}; ")',
        'teams[0] := { name := "Third" }',
        'Change(teams := teams)',
        'Group(group := { main := core, others := SET(core) })',
        'IO::write("${core.name}")',
      ],
      [
        'model Group',
        '    main: Team',
        '    others: SET(Team)',
        'action Change(teams: [Team]): VOID',
        '    body',
        '        for team in teams',
        '            IO::write("${team instanceOf Team} ${team.name} ${team.level}; ")',
        '            team.name := "${team.name}+"',
        '        if Collections::length(teams) == 1',
        '            teams[1] := { name := "Second" }',
        'action Group(group: Group): VOID',
        '    body',
        '        for team in group.others',
        '            IO::write("${team == group.main} ${team in group.others} ${team.level}; ")',
        '            team.name := "Both"',
        '        Collections::remove(set := group.others, value := group.main)',
        '        IO::write("${Collections::size(group.others)} ")',
      ],
    ),
    'true Core 1; Core+ 2; true Third 1; true Second 1; true true 1; 0 Both',
  );
});

test('gives a named object as a map that is a copy', () => {
  assert.equal(
    output(
      ['prices := { apples := 1, pears := 2 }', 'Change(prices := prices)', 'IO::write("${prices.apples} ${prices}")'],
      ['action Change(prices: {NUMBER}): VOID', '    body', '        delete prices.apples', '        prices.pears := 9', '        IO::write("${prices}; ")'],
    ),
    'pears: 9; 1 apples: 1, pears: 2',
  );
});

test("changes a field that an expression names, or gives an error", () => {
  assert.equal(
    output(
      [
        'team := Make("Core")',
        'IO::write("${Set(team := team, field := "name", value := "New") instanceOf ERROR} ")',
        'IO::write("${Set(team := team, field := "nope", value := "New") instanceOf UnknownField} ")',
        'IO::write("${Clear(team := team, field := "name") instanceOf RequiredField} ")',
        'IO::write("${Clear(team := team, field := "nope") instanceOf ERROR} ")',
        'ignore Clear(team := team, field := "level")',
        'IO::write("${team.name} ${team.level}")',
      ],
      [
        ...MAKE,
        'action Set(team: Team, field: TEXT, value: UNKNOWN): VOID raises UnknownField',
        '    body',
        '        team[field] := value',
        'action Clear(team: Team, field: TEXT): VOID raises RequiredField',
        '    body',
        '        team.level := 3',
        '        delete team[field]',
      ],
    ),
    'false true true false New 1',
  );
});

test("stops when a field that an expression names can't hold the value", () => {
  const { status, stderr } = run(['team := Make("Core")', 'field := "name"', 'ignore team[field] := 5'], MAKE);
  assert.notEqual(status, 0);
  assert.match(stderr, /panic: The field name can't hold this value, because it isn't of the field's type\./);
});

test('never changes a constant, whatever it is given as', () => {
  assert.equal(
    output(
      ['Show(teams := TEAMS)', 'Show(teams := TEAMS)', 'mine := Collections::copy(TEAMS)', 'Change(teams := mine)', 'IO::write("${TEAMS} ${mine}")'],
      [
        'const TEAMS := [{ name := "Core" }]',
        'action Show(teams: readonly [Team]): VOID',
        '    body',
        '        IO::write("${teams}; ")',
        'action Change(teams: [Team]): VOID',
        '    body',
        '        for team in teams',
        '            team.name := "Mine"',
      ],
    ),
    'name: Core, level: 1, label: Core, status: open; name: Core, level: 1, label: Core, status: open; name: Core name: Mine',
  );
});

test("keeps objects the same ones through the standard library's actions on collections", () => {
  assert.equal(
    output(
      [
        'core := Make("Core")',
        'other := Make("Other")',
        'all := Collections::concat(src := [core], tgt := [other])',
        'for team in all',
        '    team.name := "${team.name}+"',
        'only := Collections::difference(base := SET(core, other), exclude := SET(other))',
        'IO::write("${core.name} ${other.name} ${core in only} ${Collections::size(only)} ${all[1] instanceOf Team}")',
      ],
      MAKE,
    ),
    'Core+ Other+ true 1 true',
  );
});

test("changes an entity's field that an expression names", () => {
  assert.equal(
    output(
      [
        'user := create User(name := "Ada")',
        'user["name"] := "Eve"',
        'ignore Set(user := user, field := "nickname", value := "E")',
        'IO::write("${Set(user := user, field := "nope", value := "E") instanceOf UnknownField} ")',
        'ignore update user',
        'found := ignore single User where nickname == "E"',
        'IO::write("${found.name}")',
      ],
      [
        'dataStore Main from "./store.js"',
        '    parameters',
        '        name := "objects"',
        'entity User',
        '    affinity Main',
        '    models',
        '        Person',
        '    expose',
        '        @all',
        'action Set(user: User, field: TEXT, value: TEXT): VOID raises UnknownField',
        '    body',
        '        user[field] := value',
      ],
    ),
    'true Eve',
  );
});

test('knows enum values by their values, and collections by what is in them', () => {
  assert.equal(
    output(
      ['Check(Status.Open)', 'Check("open")', 'Check("nope")', 'Check([Status.Open])', 'Check([])', 'Check(5)'],
      ['action Check(value: UNKNOWN): VOID', '    body', '        IO::write("${value instanceOf TEXT} ${value instanceOf Status} ${value instanceOf [TEXT]}; ")'],
    ),
    'true true false; true true false; true false false; false false true; false false true; false false false; ',
  );
});

test("gives an object the model of the field it is put in, whoever puts it there", () => {
  assert.equal(
    output(
      [
        'teams := [{ name := "Core", lead := { name := "Ada" } }]',
        'Add(teams := teams)',
        'for team in teams',
        '    team.lead := { name := "Eve" }',
        'Add(teams := teams)',
      ],
      [
        'model Led',
        '    name: TEXT',
        '    lead: Person',
        'action Add(teams: [Led]): VOID',
        '    body',
        '        for team in teams',
        '            IO::write("${team.lead instanceOf Person} ${team.lead.name}; ")',
        '        teams[1] := { name := "New", lead := { name := "Bob" } }',
      ],
    ),
    'true Ada; true Eve; true Eve; ',
  );
});
