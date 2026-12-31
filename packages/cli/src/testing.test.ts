import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/** Programs whose test cases `cant test` runs (docs/adr/0052-running-tests.md, 0037). */

const cli = join(dirname(fileURLToPath(import.meta.url)), 'cli.js');

/** Write these files, by path, in a new directory. */
const project = (files: Record<string, string[]>): string => {
  const root = mkdtempSync(join(tmpdir(), 'cant-testing-'));
  for (const [path, lines] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), [...lines, ''].join('\n'));
  }
  return root;
};

const cant = (cwd: string, ...args: string[]): { status: number | null; stdout: string; stderr: string } => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
  return { status, stdout, stderr };
};

/** A test case, with the settings in its block. */
const testCase = (action: string, name: string, ...settings: string[]): string[] => [
  `trigger ${action} on TestCase`,
  '    parameters',
  `        name := "${name}"`,
  ...settings.map((setting) => `    ${setting}`),
];

/** Run the test cases of one program, and give the lines of the report for each, by name. */
const report = (...lines: string[]): { status: number | null; results: Record<string, string>; stderr: string } => {
  const { status, stdout, stderr } = cant(project({ 'main.cant': lines }), 'test', 'main.cant');
  const results: Record<string, string> = {};
  for (const part of stdout.split(/\n(?= {2}[✓✗] )/).slice(1)) {
    const [heading = '', ...rest] = part.split('\n');
    results[heading.slice(4)] = heading.startsWith('  ✓') ? 'passed' : rest.join('\n').split('\n\n')[0] ?? '';
  }
  return { status, results, stderr };
};

const passes = (...lines: string[]): void => {
  const { status, results, stderr } = report(...lines);
  assert.equal(stderr, '');
  assert.deepEqual([...new Set(Object.values(results))], ['passed'], JSON.stringify(results, undefined, 2));
  assert.equal(status, 0);
};

const CHARGE = [
  'import cant::IO',
  'error PaymentDeclined',
  '    data',
  '        reason: TEXT',
  '        retry?: BOOLEAN := false',
  'action ChargeCard(token: TEXT, amount: NUMBER): NUMBER raises PaymentDeclined',
  '    body',
  '        ignore IO::write("Charging ${token}\\n")',
  '        if token == "tok_expired"',
  '            raise PaymentDeclined(reason := "Card expired")',
  '        assert amount > 0, "the amount is positive"',
  '        return amount',
];

test('reports each failure with its message, source and output, and only the names of those that pass', () => {
  const root = project({
    'charge.test.cant': [
      ...CHARGE,
      ...testCase('ChargeCard', 'charges a card', 'arguments', '    token := "tok_ok"', '    amount := 5', 'assertions', '    @result == 5, "the amount is given back"'),
      ...testCase('ChargeCard', 'charges too much', 'arguments', '    token := "tok_ok"', '    amount := 5', 'assertions', '    @result == 6, "expected 6, but got ${@result}"'),
    ],
  });
  assert.deepEqual(cant(root, 'test'), {
    status: 1,
    stdout: [
      'charge.test.cant',
      '  ✓ charges a card',
      '  ✗ charges too much',
      '      charge.test.cant:28:9: assertion failed: expected 6, but got 5',
      '         |',
      '      28 |         @result == 6, "expected 6, but got ${@result}"',
      '         |         ^^^^^^^^^^^^',
      '      output:',
      '        Charging tok_ok',
      '',
      '1 passed, 1 failed',
      '',
    ].join('\n'),
    stderr: '',
  });
});

test('fails for an error unless an assertion uses @error, and for a panic, an assert and an auth rule', () => {
  const expired = ['arguments', '    token := "tok_expired"', '    amount := 5'];
  const { status, results } = report(
    ...CHARGE,
    'action Fail(): VOID',
    '    body',
    '        assert 1 == 2',
    ...testCase('ChargeCard', 'expected', ...expired, 'assertions', '    !isEmpty @error, "it fails"', '    @error instanceOf PaymentDeclined, "it is declined"', '    @error.data.reason == "Card expired" and !@error.data.retry, "the reason"'),
    ...testCase('ChargeCard', 'unexpected', ...expired),
    ...testCase('ChargeCard', 'uses the result', ...expired, 'assertions', '    @result == 5, "the amount"', '    isEmpty @error, "no error"'),
    ...testCase('ChargeCard', 'asserts', 'arguments', '    token := "tok"', '    amount := 0'),
    ...testCase('Fail', 'asserts without a message'),
    ...testCase('Fail', 'not allowed', 'auth', '    @subject is @defined'),
  );
  assert.equal(status, 1);
  const first = Object.fromEntries(Object.entries(results).map(([name, lines]) => [name, lines.split('\n')[0]?.replace(/^ *main\.cant:\d+:\d+: /, '')]));
  assert.deepEqual(first, {
    expected: 'passed',
    unexpected: 'error: ChargeCard ended with PaymentDeclined: reason: Card expired, retry: false',
    'uses the result': 'panic: This held PaymentDeclined, so it has no value to use.',
    asserts: 'panic: assertion failed: the amount is positive',
    'asserts without a message': 'panic: assertion failed',
    'not allowed': "error: The subject isn't allowed to run Fail, because this `auth` rule is false.",
  });
});

const ENTITIES = [
  'import cant::Errors into Errors',
  // Neither store exists, so a test case that used one would fail.
  'dataStore Main from "./missing.js"',
  'enum OrgRole',
  '    admin',
  '    member',
  'model UserRecord',
  '    email: TEXT',
  '    name: TEXT',
  '    nickname?: TEXT := "none"',
  'entity User',
  '    affinity Main',
  '    subject',
  '    identity email',
  '    models',
  '        UserRecord',
  '    expose',
  '        @all',
  'model OrgRecord',
  '    name: TEXT',
  'entity Org',
  '    affinity Main',
  '    group organization',
  '    role admin',
  '    role member',
  '    models',
  '        OrgRecord',
  '    expose',
  '        @all',
  'model MembershipRecord',
  '    roles: SET(OrgRole)',
  'entity Membership',
  '    affinity Main',
  '    membership user in org with roles',
  '    identity user, org',
  '    models',
  '        MembershipRecord',
  '    expose',
  '        @all',
  'relation User[memberships] 1 --- 0..* Membership[user]',
  'relation Org[memberships] 1 --- 0..* Membership[org]',
  'permissions organization',
  '    "invoices:read"',
  'permissions organization has admin',
  '    "invoices:write"',
];

const ADA = ['    subject := {', '        @entity := User,', '        email := "ada@example.com",', '        name := "Ada",', '    }'];
const RAISES = 'raises Errors::NotFound, Errors::Duplicate, Errors::CardinalityViolation, Errors::DefaultUnavailable';

test('gives each test case its own storage, holding only its subject, in place of the data stores', () => {
  passes(
    ...ENTITIES,
    `action Count(): NUMBER ${RAISES}`,
    '    body',
    '        create User(email := "grace@example.com", name := "Grace")',
    '        users := pageOf User orderBy email desc size 10',
    '        return users.total',
    `action Me(): TEXT ${RAISES}`,
    '    body',
    '        if @subject is User',
    '            found := single User where email == "ada@example.com"',
    '            assert found == @subject, "the subject is stored"',
    '            return "${@subject.name} ${found.nickname}"',
    '        return @subject.entityName',
    `action Again(): VOID ${RAISES}`,
    '    body',
    '        create User(email := "ada@example.com", name := "Another")',
    ...testCase('Count', 'one', 'assertions', '    @result == 1, "got ${@result}"'),
    ...testCase('Count', 'two', ...ADA, 'assertions', '    @result == 2, "got ${@result}"'),
    ...testCase('Me', 'the subject', ...ADA, 'auth', '    @subject is User and @subject.name == "Ada"', 'assertions', '    @result == "Ada none", "got ${@result}"', '    @subject.entityName == "User", "its entity"'),
    ...testCase('Me', 'anonymous', 'auth', '    @subject is @anonymous', 'assertions', '    @result == "@anonymous", "got ${@result}"'),
    ...testCase('Again', 'a duplicate', ...ADA, 'assertions', '    !isEmpty @error, "it fails"', '    @error instanceOf Errors::Duplicate, "it is a duplicate"'),
  );
});

test("finds a subject's roles and permissions from the memberships that an action creates", () => {
  passes(
    ...ENTITIES,
    'import cant::Collections',
    `action Join(): VOID ${RAISES}`,
    '    body',
    '        acme := create Org(name := "Acme")',
    '        other := create Org(name := "Other")',
    '        assert !(@subject can "invoices:read"), "nothing before joining"',
    '        if @subject is User',
    '            joined := create Membership(user := @subject, org := acme, roles := SET(OrgRole.member))',
    '            assert @subject is member within acme, "a member of acme"',
    '            assert !(@subject is member within other), "not a member of the other"',
    '            assert @subject can "invoices:read" within acme, "members can read"',
    '            assert !(@subject can "invoices:write"), "members can\'t write"',
    '            joined.roles := SET(OrgRole.admin)',
    '            update joined',
    '            assert @subject is admin within acme, "now an admin"',
    '            assert @subject can "invoices:write" within acme, "admins can write"',
    '            assert !(@subject can "invoices:write" within other), "only in acme"',
    ...testCase('Join', 'joins', ...ADA),
  );
});

test('gives test cases secrets, from an object or a shared constant, and never reads the real ones', () => {
  const { status, results } = report(
    'model Login',
    '    user: TEXT',
    '    port?: NUMBER := 5432',
    'secretsStore Vault from "./missing.js"',
    'secret API_KEY from Vault',
    'secret DB_LOGIN: Login from Vault',
    'const SECRETS := { API_KEY := "test-key", DB_LOGIN := { user := "ada" } }',
    'action Show(key?: SECRET := API_KEY): TEXT',
    '    body',
    '        plain := reveal DB_LOGIN',
    '        return "${reveal key} ${plain.user} ${plain.port}"',
    ...testCase('Show', 'shared', '    secrets := SECRETS', 'assertions', '    @result == "test-key ada 5432", "got ${@result}"'),
    ...testCase('Show', 'in place', '    secrets := { API_KEY := "other", DB_LOGIN := SECRETS.DB_LOGIN }', 'assertions', '    @result == "other ada 5432", "got ${@result}"'),
    ...testCase('Show', 'left out', '    secrets := { API_KEY := "other" }'),
  );
  assert.equal(status, 1);
  assert.deepEqual([results.shared, results['in place']], ['passed', 'passed']);
  assert.match(results['left out'] ?? '', /panic: This test case gives no value for the secret DB_LOGIN/);
});

test('sets @now, keeps @now the same for the whole run, and gives an empty @stdin', () => {
  passes(
    'import cant::IO',
    'action Now(): DATE_TIME',
    '    body',
    '        return @now',
    'action Steady(): BOOLEAN',
    '    body',
    '        start := @now',
    '        for n in [1, 2, 3, 4, 5, 6, 7, 8, 9]',
    '            ignore IO::write("${n}")',
    '        return start == @now',
    'action Input(): BOOLEAN raises IO::StreamError',
    '    body',
    '        line := IO::readline()',
    '        return isEmpty line',
    ...testCase('Now', 'now', '    now := DATE_TIME("2026-01-02T03:04:05Z")', 'assertions', '    @result == DATE_TIME("2026-01-02T03:04:05Z"), "got ${@result}"'),
    ...testCase('Steady', 'steady', 'assertions', '    @result, "@now changed"'),
    ...testCase('Input', 'no input', 'assertions', '    @result, "stdin is empty"'),
  );
});

test('gives the same random numbers for the same seed, and others without one', () => {
  const show = ['assertions', '    @result < 0, "${@result}"'];
  const { results } = report(
    'import cant::Math',
    'action Random(): NUMBER',
    '    body',
    '        return Math::random()',
    ...testCase('Random', 'first', '    seed := 42', ...show),
    ...testCase('Random', 'second', '    seed := 42', ...show),
    ...testCase('Random', 'other seed', '    seed := 43', ...show),
    ...testCase('Random', 'no seed', ...show),
  );
  const given = Object.fromEntries(Object.entries(results).map(([name, lines]) => [name, /assertion failed: (\S+)/.exec(lines)?.[1]]));
  assert.ok(given.first !== undefined);
  assert.equal(given.first, given.second);
  assert.equal(new Set(Object.values(given)).size, 3);
});

const PASSING = (name: string): string[] => ['action Nothing(): VOID', '    body', '        return', ...testCase('Nothing', name), 'trigger Nothing on HttpRequest', '    endpoint GET /nothing'];

test('finds *.test.cant files, chooses by name, and gives the exit code', () => {
  const root = project({
    'b.test.cant': PASSING('beta'),
    'a/a.test.cant': PASSING('alpha'),
    'other.cant': PASSING('other'),
    'node_modules/x/x.test.cant': PASSING('hidden'),
    '.cache/x.test.cant': PASSING('hidden'),
    'none/README.md': [],
  });
  assert.deepEqual(cant(root, 'test'), { status: 0, stdout: 'a/a.test.cant\n  ✓ alpha\nb.test.cant\n  ✓ beta\n\n2 passed, 0 failed\n', stderr: '' });
  assert.equal(cant(root, 'test', 'a', 'a/a.test.cant').stdout, 'a/a.test.cant\n  ✓ alpha\n\n1 passed, 0 failed\n');
  assert.equal(cant(root, 'test', 'other.cant').stdout, 'other.cant\n  ✓ other\n\n1 passed, 0 failed\n');
  assert.equal(cant(root, 'test', '--name', 'bet').stdout, 'b.test.cant\n  ✓ beta\n\n1 passed, 0 failed\n');
  assert.deepEqual(cant(root, 'test', '--name', 'Beta'), { status: 1, stdout: '', stderr: 'No test case has "Beta" in its name.\n' });
  assert.deepEqual(cant(root, 'test', 'none'), { status: 1, stdout: '', stderr: 'No test cases found.\n' });
  // The rest still run when a path can't be read.
  const missing = cant(root, 'test', 'b.test.cant', 'missing.test.cant');
  assert.deepEqual([missing.status, missing.stderr], [2, "missing.test.cant: error: can't read the file.\n"]);
  assert.match(missing.stdout, /1 passed, 0 failed/);
});

test("runs a compiled program's test cases, and other files' when one has problems", () => {
  const root = project({ 'good.test.cant': PASSING('good'), 'bad.test.cant': ['action Bad(): NUMBER', '    body', '        return "text"', ...testCase('Bad', 'bad')] });
  const { status, stdout, stderr } = cant(root, 'test');
  assert.equal(status, 1);
  assert.equal(stdout, 'good.test.cant\n  ✓ good\n\n1 passed, 0 failed, 1 file not run\n');
  assert.match(stderr, /bad\.test\.cant:3:16: error: .*\n[^]*1 problem found\./);

  assert.equal(cant(root, 'build', 'good.test.cant', '-o', 'good.json').status, 0);
  assert.deepEqual(cant(root, 'test', 'good.json'), { status: 0, stdout: 'good.json\n  ✓ good\n\n1 passed, 0 failed\n', stderr: '' });
  writeFileSync(join(root, 'old.json'), readFileSync(join(root, 'good.json'), 'utf8').replace(/"format":\d+/, '"format":1'));
  const old = cant(root, 'test', 'old.json');
  assert.equal(old.status, 1);
  assert.match(old.stderr, /old\.json: error: This compiled program is in format 1/);
});

test('raises an error with its data for a caller to check, and applies a Start trigger\'s auth rule', () => {
  const root = project({
    'main.cant': [
      ...CHARGE,
      'model Limits',
      '    most: NUMBER',
      'error TooMuch',
      '    data Limits',
      'action Check(limits: Limits): VOID raises TooMuch',
      '    body',
      '        raise TooMuch with limits',
      'action Main(): NUMBER',
      '    body',
      '        paid := ChargeCard(token := "tok_expired", amount := 1)',
      '        if paid instanceOf PaymentDeclined',
      '            checked := Check(limits := { most := 7 })',
      '            if checked instanceOf TooMuch',
      '                ignore IO::write("${paid.data.reason}, ${checked.data.most}")',
      '        return 3',
      'trigger Main on Start',
    ],
    'auth.cant': ['action Main(): VOID', '    body', '        return', 'trigger Main on Start', '    auth', '        @subject is @defined'],
  });
  assert.deepEqual(cant(root, 'run', 'main.cant'), { status: 3, stdout: 'Charging tok_expired\nCard expired, 7', stderr: '' });
  const refused = cant(root, 'run', 'auth.cant');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /auth\.cant:6:9: panic: The subject isn't allowed to run Main/);
});

test('objects hold collections, which are shared, and converted to text one layer deep', () => {
  passes(
    'import cant::Collections',
    'model Person',
    '    name: TEXT',
    'model Team',
    '    name: TEXT',
    '    members: [Person]',
    '    tags?: SET(TEXT) := SET("new")',
    '    scores: {NUMBER}',
    'action Make(): Team',
    '    body',
    '        return { name := "Core", members := [{ name := "Ada" }, { name := "Bob" }], scores := { ada := 1 } }',
    'action Describe(): TEXT',
    '    body',
    '        team := Make()',
    '        return "${team}"',
    'action Names(): TEXT',
    '    body',
    '        team := Make()',
    '        return "${Collections::length(team.members)} ${team.members} ${team.tags} ${team.scores}"',
    'action Shared(): BOOLEAN',
    '    body',
    '        team := Make()',
    '        tags := team.tags',
    '        Collections::add(set := tags, value := "old")',
    '        return "old" in team.tags',
    'action Anonymous(): TEXT',
    '    body',
    '        value := { list := [1, 2], inner := { list := [3] } }',
    '        return "${value} ${value.inner.list}"',
    ...testCase('Describe', 'text', 'assertions', '    @result == "name: Core, members: collection, tags: collection, scores: collection", "${@result}"'),
    ...testCase('Names', 'fields', 'assertions', '    @result == "2 name: Ada, name: Bob new ada: 1", "${@result}"'),
    ...testCase('Shared', 'shared', 'assertions', '    @result, "the same set"'),
    ...testCase('Anonymous', 'anonymous', 'assertions', '    @result == "list: collection, inner: model 3", "${@result}"'),
  );
});
