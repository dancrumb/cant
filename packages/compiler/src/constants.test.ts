import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Host } from './host.ts';
import { checkProgram } from './program.ts';

/** A host whose files live in memory, each given as its lines. */
const memory = (files: Record<string, string[]>): Host => ({
  readFile: (path) => files[path]?.join('\n'),
});

/** Check `/app/main.cant`, given as its lines, and list its problems as `code line:column`. */
const problems = (...lines: string[]): string[] =>
  checkProgram('/app/main.cant', memory({ '/app/main.cant': lines })).diagnostics.map(
    ({ code, position }) => `${code} ${String(position.start.line)}:${String(position.start.column)}`,
  );

test('requires constant expressions for constants and source parameters', () => {
  assert.deepEqual(
    problems(
      'enum Status',
      '    Open',
      'const base := "/api"',
      'const path := "${base}/v1"',
      'const status := Status.Open',
      'const retries := { attempts := 3, delay := DURATION("PT1S") }',
      'const attempts := retries.attempts * 2',
      'const list := [1, Make()]',
      'const called := Make()',
      'action Make(): NUMBER',
      '    native "./make.js"',
      'action Run(): VOID',
      '    native "./run.js"',
      'trigger Run on Start',
      '    parameters',
      '        path := "${base}/run"',
      '        method := Make()',
      'trigger Run on HttpRequest',
      '    endpoint GET /run',
      '    statusCode Make()',
    ),
    ['not-constant 8:19', 'not-constant 9:17', 'not-constant 17:19', 'not-constant 20:16'],
  );
});

test("requires a test case's subject fields to be constant, but not its @entity", () => {
  assert.deepEqual(
    problems(
      'model UserRecord',
      '    email: TEXT',
      'entity User',
      '    subject',
      '    identity email',
      '    models',
      '        UserRecord',
      'action Email(): TEXT',
      '    native "./email.js"',
      'action Run(): VOID',
      '    native "./run.js"',
      'trigger Run on TestCase',
      '    parameters',
      '        name := "runs"',
      '        subject := { @entity := User, email := Email() }',
    ),
    ['not-constant 15:48'],
  );
});

test('reports models that hold entities, when they make up an entity', () => {
  assert.deepEqual(
    problems(
      'model UserRecord',
      '    name: TEXT',
      'entity User',
      '    models',
      '        UserRecord',
      'model Line',
      '    owner: User',
      'model TaskRecord',
      '    lines: [Line]',
      'entity Task',
      '    models',
      '        TaskRecord',
      'model Request',
      '    user: User',
      'action Handle(request: Request): VOID',
      '    native "./handle.js"',
    ),
    ['model-holds-entity 12:9'],
  );
});

test('reports defaults that depend on each other in a cycle', () => {
  assert.deepEqual(
    problems(
      'action Range(start?: NUMBER := end, end?: NUMBER := start, step?: NUMBER := 1): VOID',
      '    native "./range.js"',
      'model Name',
      '    first: TEXT',
      '    display?: TEXT := first',
      '    a?: TEXT := b',
      '    b?: TEXT := c',
      '    c?: TEXT := a',
    ),
    ['default-cycle 1:14', 'default-cycle 6:5'],
  );
});

test('reports test cases with the same name across the program, including names from constants', () => {
  const program = checkProgram(
    '/app/main.cant',
    memory({
      '/app/main.cant': [
        'import "./more.cant"',
        'const suite := "invoices"',
        'action Run(): VOID',
        '    native "./run.js"',
        'trigger Run on TestCase',
        '    parameters',
        '        name := "${suite}: totals"',
        'trigger Run on TestCase',
        '    parameters',
        '        name := "invoices: totals"',
        'trigger Run on TestCase',
        '    parameters',
        '        name := "invoices: refunds"',
      ],
      '/app/more.cant': [
        'action Other(): VOID',
        '    native "./other.js"',
        'trigger Other on TestCase',
        '    parameters',
        '        name := "invoices: refunds"',
      ],
    }),
  );
  assert.deepEqual(
    program.diagnostics.map(({ file, code, position }) => `${file ?? ''} ${code} ${String(position.start.line)}`),
    ['/app/main.cant duplicate-test-case 10', '/app/more.cant duplicate-test-case 5'],
  );
});

test('treats equal dates and durations written differently as the same enum value', () => {
  assert.deepEqual(
    problems(
      'enum Grace',
      '    Short := DURATION("PT60M")',
      '    Hour := DURATION("PT1H")',
      'enum When',
      '    Utc := DATE_TIME("2026-01-01T00:00Z")',
      '    Paris := DATE_TIME("2026-01-01T01:00+01:00")',
    ),
    ['duplicate-enum-value 3:13', 'duplicate-enum-value 6:14'],
  );
});

test('reports constants whose values would fail when the program starts', () => {
  assert.deepEqual(
    problems(
      'const far := DATE_TIME("9999-12-31T00:00Z") + DURATION("P99999999D")',
      'const huge := 10 ** 400',
      'const fine := DATE_TIME("2026-11-21T00:00Z") + DURATION("P1D")',
      'action Run(): VOID',
      '    native "./run.js"',
      'trigger Run on Schedule',
      '    parameters',
      '        every := DURATION("PT1H") * 10 ** 400',
    ),
    ['constant-panics 1:14', 'constant-panics 2:15', 'constant-panics 8:37'],
  );
});

test('compares test case names built from any constant value', () => {
  assert.deepEqual(
    problems(
      'enum Plan',
      '    pro := "Pro"',
      'const rate := 1.5',
      'action Run(): VOID',
      '    native "./run.js"',
      'trigger Run on TestCase',
      '    parameters',
      '        name := "${Plan.pro} at ${rate}"',
      'trigger Run on TestCase',
      '    parameters',
      '        name := "Pro at 1.5"',
    ),
    ['duplicate-test-case 11:17'],
  );
});

test('finds zero divisors through constants, locals and durations', () => {
  assert.deepEqual(
    problems(
      'const none := 2 - 2',
      'action A(n: NUMBER, d: DURATION): VOID',
      '    body',
      '        zero := none * 3',
      '        a := n / none',
      '        b := n / zero',
      '        c := d / DURATION("PT0S")',
    ),
    ['division-by-zero 5:18', 'division-by-zero 6:18', 'division-by-zero 7:18'],
  );
});

const ENUMS = ['enum Status', '    open', '    closed', 'model Team', '    name: TEXT', '    status: Status', '    tags?: SET(TEXT)'];

test('lets constants hold collections, and converts what is in them to the enums they declare', () => {
  assert.deepEqual(
    problems(
      ...ENUMS,
      'const regions := ["eu", "us"]',
      'const limits: {NUMBER} := { eu := 100, us := 250 }',
      'const statuses: SET(Status) := SET("open", "closed", Status.open)',
      'const byRegion: {[Status]} := { eu := ["open"], us := [] }',
      'const teams: [Team] := [{ name := "Core", status := "open", tags := SET("a") }]',
      'const everything := { regions := regions, limits := limits }',
      'const known := "eu" in regions',
      'const written := "in ${regions}"',
    ),
    [],
  );
  assert.deepEqual(
    problems(
      ...ENUMS,
      'const shut := "shut"',
      'const statuses: SET(Status) := SET("open", "shut")',
      'const byRegion: {[Status]} := { eu := [shut] }',
      'const teams: [Team] := [{ name := "Core", status := "shut" }]',
      'const status: Status := shut',
      'const named: [Team] := [{ name := "Core" }]',
    ),
    ['type-mismatch 9:44', 'type-mismatch 10:40', 'type-mismatch 11:53', 'type-mismatch 12:25', 'type-mismatch 13:25'],
  );
});

test("reports a constant expression that reads from a collection, which may not hold what it asks for", () => {
  assert.deepEqual(
    problems(
      'const regions := ["eu"]',
      'const limits: {NUMBER} := { eu := 100 }',
      'const first := regions[0]',
      'const eu := limits.eu',
      'const us := limits.us orElse 5',
      'const none := isEmpty limits.us',
    ),
    ['not-constant 3:16', 'not-constant 4:13', 'not-constant 5:13', 'not-constant 6:15'],
  );
});

test('makes every constant that holds an object or a collection readonly, whatever type it declares', () => {
  assert.deepEqual(
    problems(
      'import cant::Collections',
      'model Policy',
      '    attempts: NUMBER',
      'const regions: [TEXT] := ["eu"]',
      'const policy: Policy := { attempts := 3 }',
      'const holder := { regions := regions }',
      'action Change(regions: [TEXT]): VOID',
      '    body',
      '        return',
      'action Read(regions: readonly [TEXT], policy: readonly Policy): VOID',
      '    body',
      '        return',
      'action Run(n: NUMBER): VOID',
      '    body',
      '        regions[0] := "us"',
      '        policy.attempts := 4',
      '        holder.regions[0] := "us"',
      '        Change(regions)',
      '        Change(regions := Collections::copy(regions))',
      '        Read(regions, policy)',
      '        whole := n / policy.attempts',
      '        mine := { count := 2 }',
      '        half := n / mine.count',
    ),
    ['read-only-value 15:9', 'read-only-value 16:9', 'read-only-value 17:9', 'type-mismatch 18:16', 'unhandled-result 23:9'],
  );
});

test('lets source parameters hold collections, which must fit what they are for', () => {
  const testCase = (...parameters: string[]): string[] => [
    ...ENUMS,
    'entity Group',
    '    subject',
    '    identity name',
    '    models',
    '        Team',
    'secretsStore Vault from "./vault.js"',
    'secret TEAM: Team from Vault',
    'const tags := SET("a")',
    'const shared := { TEAM := { name := "Core", status := Status.open, tags := tags } }',
    'action Run(): VOID',
    '    body',
    '        return',
    'trigger Run on TestCase',
    '    parameters',
    '        name := "runs"',
    ...parameters.map((parameter) => `        ${parameter}`),
  ];
  const team = (status: string): string => `{ name := "Core", status := "${status}", tags := tags }`;
  assert.deepEqual(problems(...testCase(`secrets := { TEAM := ${team('open')} }`, `subject := { @entity := Group, ${team('open').slice(2)}`)), []);
  assert.deepEqual(problems(...testCase('secrets := shared')), []);
  assert.deepEqual(
    problems(...testCase(`secrets := { TEAM := ${team('shut')} }`, `subject := { @entity := Group, ${team('shut').slice(2)}`)).map((problem) => problem.split(' ')[0]),
    ['type-mismatch', 'type-mismatch'],
  );
});
