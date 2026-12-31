import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/** Programs that use values they can't change (docs/adr/0054-read-only-values.md). */

const here = dirname(fileURLToPath(import.meta.url));

/** Run a program, and give what it wrote. */
const output = (lines: string[]): string => {
  const directory = mkdtempSync(join(tmpdir(), 'cant-readonly-'));
  writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
  writeFileSync(join(directory, 'store.js'), `export { Main } from ${JSON.stringify(new URL('memoryStore.test.helper.js', import.meta.url).href)};`);
  const entry = join(directory, 'main.cant');
  writeFileSync(entry, [...lines, ''].join('\n'));
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(here, 'cli.js'), 'run', entry], { encoding: 'utf8' });
  assert.deepEqual({ status, stderr }, { status: 0, stderr: '' });
  return stdout;
};

test('copies everything inside a value, and keeps its models and enums', () => {
  assert.equal(
    output([
      'import cant::Collections',
      'import cant::IO',
      'enum Colour',
      '    Red := "red"',
      'model Team',
      '    name: TEXT',
      '    tags: SET(TEXT)',
      '    colour?: Colour := Colour.Red',
      'action Show(teams: readonly [Team], anything: readonly UNKNOWN): VOID',
      '    body',
      '        mine := Collections::copy(teams)',
      '        for team in mine',
      '            Collections::add(set := team.tags, value := "new")',
      '            IO::write("${team.name} ${team.tags} ${team.colour};")',
      '        for team in teams',
      '            IO::write("${team.name} ${team.tags};")',
      '        copied := Collections::copy(anything)',
      '        IO::write("${copied instanceOf Team} ${copied == anything}")',
      'action Main(): VOID',
      '    body',
      '        team := Make()',
      '        Show(teams := [team], anything := team)',
      'action Make(): Team',
      '    body',
      '        return { name := "Core", tags := SET("a") }',
      'trigger Main on Start',
    ]),
    'Core a, new red;Core a;true false',
  );
});

test('gives a new entity a copy of what it is given', () => {
  assert.equal(
    output([
      'import cant::Collections',
      'import cant::IO',
      'dataStore Main from "./store.js"',
      '    parameters',
      '        name := "readonly"',
      'model UserRecord',
      '    tags: SET(TEXT)',
      'entity User',
      '    affinity Main',
      '    models',
      '        UserRecord',
      '    expose',
      '        @all',
      'action Add(tags: readonly SET(TEXT)): VOID',
      '    body',
      '        user := create User(tags := tags)',
      '        Collections::add(set := user.tags, value := "one")',
      '        ignore update user with { tags := tags }',
      '        Collections::add(set := user.tags, value := "two")',
      '        IO::write("${tags}; ${user.tags}")',
      'action Main(): VOID',
      '    body',
      '        Add(SET("a"))',
      'trigger Main on Start',
    ]),
    'a; a, two',
  );
});
