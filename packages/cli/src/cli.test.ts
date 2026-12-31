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

const cantWith = (env: Record<string, string>, ...args: string[]): { status: number | null; stdout: string; stderr: string } => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  return { status, stdout, stderr };
};

const cant = (...args: string[]): { status: number | null; stdout: string; stderr: string } => cantWith({}, ...args);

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
  writeFileSync(entry, ['action Count(): VOID', '    body', '        assert 1 == 2', 'trigger Count on Start', ''].join('\n'));
  const { status, stderr } = cant('run', entry);
  assert.equal(status, 1);
  assert.equal(stderr, ['assert.cant:3:9: panic: assertion failed', '  |', '3 |         assert 1 == 2', '  |         ^^^^^^^^^^^^^', ''].join('\n'));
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

test('runs a program with secrets, from its source and once it is built', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cant-cli-'));
  const entry = join(directory, 'secrets.cant');
  const compiled = join(directory, 'secrets.compiled.json');
  writeFileSync(join(directory, 'vault.mjs'), 'export const Vault = { get: async (name) => `${name}-from-vault` };\n');
  writeFileSync(
    entry,
    [
      'import IO',
      'import cant::Secrets',
      'model Login',
      '    user: TEXT',
      '    port: NUMBER',
      '    host?: TEXT := "localhost"',
      'secretsStore Env from Secrets::Environment',
      'secretsStore Vault from "./vault.mjs"',
      'secret CANT_LOGIN: Login from Env',
      'secret API_KEY from Vault',
      'action Show(login: SECRET(Login), key?: SECRET := API_KEY): VOID',
      '    body',
      '        plain := reveal login',
      '        ignore IO::write("${plain.user}@${plain.host}:${plain.port} ${reveal key}")',
      'action Main(): VOID',
      '    body',
      '        Show(CANT_LOGIN)',
      'trigger Main on Start',
      '',
    ].join('\n'),
  );
  const env = { CANT_LOGIN: '{"user":"ada","port":5432}' };
  const expected = { status: 0, stdout: 'ada@localhost:5432 API_KEY-from-vault', stderr: '' };
  assert.deepEqual(cantWith(env, 'run', entry), expected);

  // Building needs no secrets, and what it writes holds none.
  assert.equal(cantWith(env, 'build', entry).status, 0);
  assert.doesNotMatch(readFileSync(compiled, 'utf8'), /5432|from-vault/);
  assert.deepEqual(cantWith(env, 'run', compiled), expected);

  const { status, stdout, stderr } = cantWith({ CANT_LOGIN: '{"user":"hunter2"}' }, 'run', entry);
  assert.deepEqual({ status, stdout }, { status: 1, stdout: '' });
  assert.equal(stderr, "panic: The program can't start, because a secret can't be read:\n  CANT_LOGIN (secrets.cant:9:1): its field port is missing.\n");
});

test('treats an empty optional as a parameter that was left out', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cant-cli-'));
  const entry = join(directory, 'optional.cant');
  writeFileSync(
    entry,
    [
      'import cant::IO',
      'action Say(first?: TEXT, second?: TEXT := "default"): VOID',
      '    body',
      '        IO::write("${first orElse "none"} ${second};")',
      'action Nothing(): TEXT?',
      '    body',
      '        return NOTHING',
      'action Main(): VOID',
      '    body',
      '        Say()',
      '        Say(first := Nothing(), second := Nothing())',
      '        Say(first := "a", second := "b")',
      'trigger Main on Start',
      '',
    ].join('\n'),
  );
  assert.deepEqual(cant('run', entry), { status: 0, stdout: 'none default;none default;a b;', stderr: '' });
});
