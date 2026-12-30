import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, 'cli.js');
const examples = join(here, '..', '..', '..', 'examples');

const cant = (...args: string[]): { status: number | null; stdout: string; stderr: string } => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  return { status, stdout, stderr };
};

test('runs the hello world example', () => {
  assert.deepEqual(cant('run', join(examples, 'hello-world.cant')), { status: 0, stdout: 'Hello World', stderr: '' });
});

test('runs a compiled program from cant build', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cant-cli-'));
  const compiled = join(directory, 'hello.json');
  assert.equal(cant('build', join(examples, 'hello-world.cant'), '-o', compiled).status, 0);
  assert.deepEqual(cant('run', compiled), { status: 0, stdout: 'Hello World', stderr: '' });
});

test('reports a panic with its source, and exits with 1', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cant-cli-'));
  const entry = join(directory, 'assert.cant');
  writeFileSync(entry, ['action Count(): VOID', '    body', '        assert 1 == 1', 'trigger Count on Start', ''].join('\n'));
  const { status, stderr } = cant('run', entry);
  assert.equal(status, 1);
  assert.equal(stderr, ["assert.cant:3:9: panic: The interpreter can't run assert statements yet.", '  |', '3 |         assert 1 == 1', '  |         ^^^^^^^^^^^^^', ''].join('\n'));
});

test('exits with the number a Start trigger returns', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cant-cli-'));
  const entry = join(directory, 'exit.cant');
  const exits = (value: string): number | null => {
    writeFileSync(entry, ['action Main(): NUMBER', '    body', `        return ${value}`, 'trigger Main on Start', ''].join('\n'));
    return cant('run', entry).status;
  };
  assert.equal(exits('0'), 0);
  assert.equal(exits('3'), 3);
  assert.equal(exits('-1'), 255);
});

test('gives an error an action defers to its caller, or to the trigger', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cant-cli-'));
  const entry = join(directory, 'defer.cant');
  const lines = [
    'import IO',
    'import Math',
    'action Double(low: NUMBER): NUMBER raises InvalidRange',
    '    body',
    '        picked := Math::randomWhole(low := low, high := 1)',
    '        return picked * 2',
    'action Main(): VOID',
    '    body',
    '        IO::write("${ignore Double(1)} ")',
    '        doubled := Double(5)',
    '        if doubled instanceOf InvalidRange',
    '            IO::write("caught")',
    'trigger Main on Start',
  ];
  writeFileSync(entry, lines.join('\n'));
  assert.deepEqual(cant('run', entry), { status: 0, stdout: '2 caught', stderr: '' });

  writeFileSync(entry, ['import Math', 'action Main(): NUMBER raises InvalidRange', '    body', '        return Math::randomWhole(low := 5, high := 1)', 'trigger Main on Start'].join('\n'));
  const { status, stderr } = cant('run', entry);
  assert.equal(status, 1);
  assert.match(stderr, /panic: Main gave InvalidRange, which nothing handled/);
});

test("prints the package's version", () => {
  const { version } = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')) as { version: string };
  assert.deepEqual(cant('version'), { status: 0, stdout: `cant ${version}\n`, stderr: '' });
});
