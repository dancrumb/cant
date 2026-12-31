import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/** Programs that read and change collections by index and by name (docs/adr/0021-collections.md). */

const here = dirname(fileURLToPath(import.meta.url));

const run = (lines: string[]): { status: number | null; stdout: string; stderr: string } => {
  const directory = mkdtempSync(join(tmpdir(), 'cant-indexing-'));
  writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
  writeFileSync(join(directory, 'store.js'), `export { Main } from ${JSON.stringify(new URL('memoryStore.test.helper.js', import.meta.url).href)};`);
  const entry = join(directory, 'main.cant');
  writeFileSync(entry, [...lines, ''].join('\n'));
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(here, 'cli.js'), 'run', entry], { encoding: 'utf8' });
  return { status, stdout, stderr };
};

/** Run a program whose `Main` has these statements, after some declarations, and give what it wrote. */
const output = (statements: string[], declarations: string[] = []): string => {
  const { status, stdout, stderr } = run(program(statements, declarations));
  assert.deepEqual({ status, stderr }, { status: 0, stderr: '' });
  return stdout;
};

const program = (statements: string[], declarations: string[] = []): string[] => [
  'import cant::Collections',
  'import cant::Errors',
  'import cant::IO',
  ...declarations,
  'action Main(): VOID',
  '    body',
  ...statements.map((statement) => `        ${statement}`),
  'trigger Main on Start',
];

test("reads an array's elements from either end, and nothing past them", () => {
  assert.equal(
    output([
      'xs := [10, 20, 30]',
      'for i in [0, 2, 3, -1, -3, -4, 1.7, -1.7, -0.5]',
      '    IO::write("${xs[i] orElse 0} ")',
      'grid := [[1, 2], [3, 4]]',
      'row := grid[1] orElse []',
      'IO::write("${row[0] orElse 0}")',
    ]),
    '10 30 0 30 10 0 20 30 10 3',
  );
});

test("reads the members of maps, objects and constants that an expression names", () => {
  assert.equal(
    output(
      [
        'Show(prices := { "2" := 5, paid := 7 })',
        'team := { name := "Core", lead := "Ada" }',
        'field := "lead"',
        'IO::write("${team["name"]} ${team[field] orElse "none"} ${team["${field}s"] orElse "none"};")',
        'IO::write("${REGIONS[-1] orElse "none"}")',
      ],
      [
        'enum Status',
        '    Paid := "paid"',
        'const REGIONS := ["eu", "us"]',
        'action Show(prices: {NUMBER}): VOID',
        '    body',
        '        IO::write("${prices[2] orElse 0} ${prices[Status.Paid] orElse 0} ${prices["none"] orElse 0};")',
      ],
    ),
    '5 7 0;Core Ada none;us',
  );
});

test('changes an array that its caller holds, and leaves empty slots', () => {
  assert.equal(
    output(
      [
        'xs := [1, 2, 3]',
        'Change(xs := xs)',
        'IO::write("${xs}; ${Collections::length(xs)} ${Collections::size(xs)} ${isEmpty xs[1]} ${isEmpty xs[4]};")',
        'for x in xs',
        '    IO::write("${x} ")',
        'copied := Collections::copy(xs)',
        'copied[1] := 5',
        'IO::write("${copied} ${xs}")',
      ],
      ['action Change(xs: [NUMBER]): VOID', '    body', '        xs[0] := 9', '        xs[5] := 6', '        delete xs[1]', '        delete xs[1]', '        delete xs[50]', '        delete xs[-50]'],
    ),
    '9, 3, 6; 6 3 true true;9 3 6 9, 5, 3, 6 9, 3, 6',
  );
});

test("adds, replaces and deletes a map's members", () => {
  assert.equal(
    output(
      ['Restock(stock := { apples := 1, pears := 2 })'],
      [
        'action Restock(stock: {NUMBER}): VOID',
        '    body',
        '        stock["plums"] := 7',
        '        stock.pears := (stock.pears orElse 0) + 1',
        '        delete stock.apples',
        '        delete stock["none"]',
        '        IO::write("${stock}; ${isEmpty stock.apples}")',
      ],
    ),
    'pears: 3, plums: 7; true',
  );
});

test("never changes an object through a map that is a copy of it", () => {
  assert.equal(
    output(
      ['Describe(Make())'],
      [
        'model Team',
        '    name: TEXT',
        'action Make(): Team',
        '    body',
        '        return { name := "Core" }',
        'action Change(data: {UNKNOWN}): VOID',
        '    body',
        '        data.name := 5',
        '        IO::write("${data.name instanceOf NUMBER} ")',
        'action Describe(team: Team): VOID',
        '    body',
        '        Change(data := team)',
        '        IO::write(team.name)',
      ],
    ),
    'true Core',
  );
});

test('raises IndexBeforeStart, unless it is ignored', () => {
  assert.equal(
    output(
      [
        'xs := [1, 2, 3]',
        'result := Set(xs := xs, index := -4)',
        'IO::write("${result instanceOf IndexBeforeStart} ${xs};")',
        'ignore xs[-4] := 0',
        'ignore xs[-3] := 0',
        'IO::write("${xs}")',
      ],
      ['action Set(xs: [NUMBER], index: NUMBER): VOID raises IndexBeforeStart', '    body', '        xs[index] := 9', '        IO::write("not reached")'],
    ),
    'true 1, 2, 3;0, 2, 3',
  );
});

test('stops at an index that no array can have', () => {
  const { status, stderr } = run(program(['xs := [1]', 'xs[5000000000] := 1']));
  assert.notEqual(status, 0);
  assert.match(stderr, /panic: An array can't have an element at index 5000000000\. Its last possible index is 4294967294\./);
});

test("reads an entity's fields by name, and changes a collection that it holds", () => {
  assert.equal(
    output(
      [
        'user := create User(name := "Ada", tags := ["a", "b"])',
        'user.tags[0] := "z"',
        'ignore update user',
        'found := ignore single User where name == "Ada"',
        'names := ["name", "nope", "@id"]',
        'for name in names',
        '    IO::write("${isEmpty found[name]} ")',
        'IO::write("${found["name"]} ${found.tags}")',
      ],
      [
        'dataStore Main from "./store.js"',
        '    parameters',
        '        name := "indexing"',
        'model UserRecord',
        '    name: TEXT',
        '    tags: [TEXT]',
        'entity User',
        '    affinity Main',
        '    models',
        '        UserRecord',
        '    expose',
        '        @all',
      ],
    ),
    'false true true Ada z, b',
  );
});
