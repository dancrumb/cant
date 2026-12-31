import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkProgram } from './program.ts';

/** Check `/app/main.cant`, given as its lines, and list its problems as `code line:column`. */
const problems = (...lines: string[]): string[] =>
  checkProgram('/app/main.cant', { readFile: (path) => (path === '/app/main.cant' ? lines.join('\n') : undefined) }).diagnostics.map(
    ({ code, position }) => `${code} ${String(position.start.line)}:${String(position.start.column)}`,
  );

/** Errors and actions the tests share, on lines 1 to 15. */
const DECLARATIONS = [
  'import cant::Errors into Errors',
  'model User',
  '    name: TEXT',
  'error UserNotFound',
  'error AccountLocked',
  '    data',
  '        attempts: NUMBER',
  'error PaymentDeclined',
  '    data',
  '        reason: TEXT',
  '        retryable?: BOOLEAN := false',
  'action FindUser(email: TEXT): User raises UserNotFound, AccountLocked',
  '    native "./find.js"',
  'action Save(user: User): VOID raises PaymentDeclined',
  '    native "./save.js"',
];

test('accepts results that are checked, passed, ignored or deferred', () => {
  assert.deepEqual(
    problems(
      ...DECLARATIONS,
      'action Welcome(email: TEXT): TEXT',
      '    body',
      '        result := FindUser(email)',
      '        if result instanceOf UserNotFound',
      '            return "No such user"',
      '        if result instanceOf AccountLocked',
      '            return "Locked after ${result.data.attempts} attempts"',
      '        return "Welcome, ${result.name}"',
      'action Passes(email: TEXT): User raises UserNotFound, AccountLocked',
      '    body',
      '        pass FindUser(email)',
      'action Uses(email: TEXT): TEXT raises UserNotFound, AccountLocked',
      '    body',
      '        name := FindUser(email).name',
      '        Save(user := { name := name })',
      '        ignore Save(user := { name := name })',
      '        kept := ignore FindUser(email)',
      '        return name',
      'action Any(email: TEXT): TEXT',
      '    body',
      '        result := FindUser(email)',
      '        if result instanceOf ERROR',
      '            return "failed"',
      '        return result.name',
    ),
    [],
  );
});

test('reports results that are never handled, or only partly', () => {
  assert.deepEqual(
    problems(
      ...DECLARATIONS,
      'action A(email: TEXT): TEXT',
      '    body',
      '        user := FindUser(email)',
      '        other := FindUser(email)',
      '        if other instanceOf UserNotFound',
      '            return "No such user"',
      '        return "Done"',
    ),
    ['unhandled-result 18:9', 'unhandled-result 19:9'],
  );
});

test('lets an unchecked result be used only when its errors are listed or ignored', () => {
  assert.deepEqual(
    problems(
      ...DECLARATIONS,
      'action A(email: TEXT): User raises UserNotFound, AccountLocked',
      '    body',
      '        result := FindUser(email)',
      '        return result',
      'action B(email: TEXT): TEXT raises @all',
      '    body',
      '        return FindUser(email).name',
      // Only one of the errors is listed.
      'action C(email: TEXT): TEXT raises UserNotFound',
      '    body',
      '        name := FindUser(email).name',
      '        return name',
      // Checking for the other leaves only the one that is.
      'action D(email: TEXT): TEXT raises UserNotFound',
      '    body',
      '        user := FindUser(email)',
      '        if user instanceOf AccountLocked',
      '            return "locked"',
      '        return user.name',
      'action E(email: TEXT): TEXT',
      '    body',
      '        user := FindUser(email)',
      '        return "${user.name}"',
      // `raises @all` is only covered by `raises @all`.
      'action F(email: TEXT): TEXT raises UserNotFound, AccountLocked',
      '    body',
      '        return B(email)',
    ),
    ['unchecked-result 25:17', 'unchecked-result 36:19', 'unchecked-result 39:16'],
  );
});

test('lets an ignored result be used', () => {
  assert.deepEqual(
    problems(
      ...DECLARATIONS,
      'action A(email: TEXT): User',
      '    body',
      '        user := ignore FindUser(email)',
      '        return user',
      // `ignore` covers what is used inside its operand.
      'action B(email: TEXT): TEXT',
      '    body',
      '        return ignore FindUser(email).name',
      // On its own line, it covers the rest of its block, but not what is before or outside it.
      'action C(email: TEXT, flag: BOOLEAN): TEXT',
      '    body',
      '        user := FindUser(email)',
      '        if flag',
      '            ignore user',
      '            return user.name',
      '        return user.name',
      // It binds more tightly than a binary operator.
      'action D(a: NUMBER, b: NUMBER): NUMBER',
      '    body',
      '        return ignore (a / b)',
      'action E(a: NUMBER, b: NUMBER): NUMBER',
      '    body',
      '        return ignore a / b',
      // Checking an ignored result leaves the rest ignored.
      'action F(email: TEXT): TEXT',
      '    body',
      '        user := ignore FindUser(email)',
      '        if user instanceOf UserNotFound',
      '            return "none"',
      '        return user.name',
    ),
    ['unchecked-result 29:16', 'nothing-to-ignore 35:23', 'unchecked-result 35:16'],
  );
});

test('narrows through each else if whose branches leave', () => {
  assert.deepEqual(
    problems(
      ...DECLARATIONS,
      'action A(email: TEXT): TEXT',
      '    body',
      '        user := FindUser(email)',
      '        if user instanceOf UserNotFound',
      '            return "none"',
      '        else if user instanceOf AccountLocked',
      '            return "locked"',
      '        return user.name',
      // The second branch doesn't leave, so the error it checks for is still possible.
      'action B(email: TEXT): TEXT',
      '    body',
      '        user := FindUser(email)',
      '        if user instanceOf UserNotFound',
      '            return "none"',
      '        else if user instanceOf AccountLocked',
      '            other := 1',
      '        return user.name',
    ),
    ['unchecked-result 31:16'],
  );
});

test('narrows an optional result that isEmpty has used', () => {
  assert.deepEqual(
    problems(
      'import IO',
      'action A(): TEXT raises IO::StreamError',
      '    body',
      '        line := IO::readline()',
      '        if isEmpty line',
      '            return "nothing"',
      '        return line',
    ),
    [],
  );
});

test("can't defer an error outside an action", () => {
  assert.deepEqual(
    problems(
      ...DECLARATIONS,
      'action Greet(name: TEXT): VOID raises @all',
      '    body',
      '        return',
      'trigger Greet on Start',
      '    arguments',
      '        name := FindUser("ada").name',
      'trigger Greet on Start',
      '    arguments',
      '        name := ignore FindUser("ada").name',
    ),
    ['unchecked-result 21:17'],
  );
});

test('checks raise: that the error is declared, and its data', () => {
  assert.deepEqual(
    problems(
      ...DECLARATIONS,
      'action Charge(): VOID raises PaymentDeclined, UserNotFound',
      '    body',
      '        if true',
      '            raise PaymentDeclined(reason := "Card expired")',
      '        if true',
      '            raise PaymentDeclined(reason := "x", retryable := "no")',
      '        if true',
      '            raise PaymentDeclined',
      '        if true',
      '            raise PaymentDeclined with { reason := "x" }',
      '        if true',
      '            raise UserNotFound(name := 1)',
      '        if true',
      '            raise AccountLocked(attempts := 3)',
      '        raise PaymentDeclined(code := 1)',
    ),
    [
      'type-mismatch 21:63',
      'missing-argument 23:19',
      'no-data 27:19',
      'undeclared-error 29:19',
      'unknown-parameter 30:31',
      'missing-argument 30:15',
    ],
  );
});

test('checks pass: only declared errors, and only errors or results', () => {
  assert.deepEqual(
    problems(
      ...DECLARATIONS,
      'action A(email: TEXT): User raises UserNotFound',
      '    body',
      '        pass FindUser(email)',
      'action B(email: TEXT): User raises @all',
      '    body',
      '        pass FindUser(email)',
      'action C(email: TEXT): User raises UserNotFound',
      '    body',
      '        pass email',
      'action D(email: TEXT): TEXT raises UserNotFound, AccountLocked',
      '    body',
      '        pass FindUser(email)',
      'action E(email: TEXT): User raises UserNotFound',
      '    body',
      '        result := FindUser(email)',
      '        if result instanceOf UserNotFound',
      '            pass result',
      '        if result instanceOf AccountLocked',
      '            pass result',
      '        return result',
    ),
    ['undeclared-error 18:14', 'pass-non-error 24:14', 'type-mismatch 27:14', 'undeclared-error 34:18'],
  );
});

test('checks raises clauses', () => {
  assert.deepEqual(
    problems(
      ...DECLARATIONS,
      'action A(): VOID raises UserNotFound, UserNotFound',
      '    body',
      '        return',
      'action B(): VOID raises @all, @all',
      '    body',
      '        return',
      'action C(): VOID raises @all',
      '    native "./c.js"',
    ),
    ['duplicate-error 16:39', 'duplicate-error 19:31', 'native-all 22:25'],
  );
});

test('checks division and modulo, with constant divisors', () => {
  assert.deepEqual(
    problems(
      'import cant::Errors into Errors',
      'const hour := 60 * 60',
      'action Average(total: NUMBER, count: NUMBER): NUMBER raises Errors::DivisionByZero',
      '    body',
      '        average := total / count',
      '        if average instanceOf Errors::DivisionByZero',
      '            raise Errors::DivisionByZero',
      '        return average',
      'action Hours(seconds: NUMBER): NUMBER',
      '    body',
      '        return seconds / hour',
      'action Unchecked(total: NUMBER, count: NUMBER): NUMBER',
      '    body',
      '        return total / count',
      'action Zero(n: NUMBER): NUMBER',
      '    body',
      '        return n / (2 - 2)',
      'action Modulo(n: NUMBER): NUMBER',
      '    body',
      '        a := 7.5 % 2',
      '        b := n % 3',
      '        return 7 % 3',
    ),
    ['unchecked-result 14:16', 'division-by-zero 17:21', 'fractional-modulo 20:14', 'unhandled-result 21:9'],
  );
});

test('treats a literal name in an object as the field it names, and checks collections inside values', () => {
  assert.deepEqual(
    problems(
      'import cant::Errors',
      'model Team',
      '    name: TEXT',
      '    level?: NUMBER := 1',
      '    scores: [NUMBER]',
      'action A(team: Team, i: NUMBER, field: TEXT): VOID',
      '    body',
      '        delete team["level"]',
      '        delete team["name"]',
      '        delete team["nope"]',
      '        team.scores[i] := 1',
      '        ada := { name := "Ada" }',
      '        ada[field] := "x"',
      '        delete ada[field]',
    ),
    ['delete-required 9:21', 'unknown-field 10:21', 'undeclared-error 11:21', 'undeclared-error 13:13', 'undeclared-error 14:20'],
  );
});

test('requires raises for errors from statements, unless they are ignored', () => {
  assert.deepEqual(
    problems(
      'import cant::Errors into Errors',
      'import Collections into Collections',
      'model Customer',
      '    name: TEXT',
      '    nickname?: TEXT',
      'enum Status',
      '    open',
      'model UserRecord',
      '    name: TEXT',
      'entity User',
      '    models',
      '        UserRecord',
      'model TaskRecord',
      '    title: TEXT',
      'entity Task',
      '    models',
      '        TaskRecord',
      'relation User[tasks] 1 --- 0..* Task[owner]',
      'action A(scores: [NUMBER], i: NUMBER, c: Customer, field: TEXT, task: Task, user: User, code: TEXT): Status',
      '    body',
      '        scores[0] := 1',
      '        scores[i] := 1',
      '        ignore scores[i] := 1',
      '        c[field] := "x"',
      '        delete c[field]',
      '        task.owner := user',
      '        Collections::remove(set := user.tasks, value := task)',
      '        ignore Collections::remove(set := user.tasks, value := task)',
      '        return code',
    ),
    [
      'undeclared-error 22:16',
      'undeclared-error 24:11',
      'undeclared-error 25:18',
      'undeclared-error 26:14',
      'undeclared-error 27:9',
      'undeclared-error 29:16',
    ],
  );
});

test("types @result and @error in a test case's assertions", () => {
  assert.deepEqual(
    problems(
      ...DECLARATIONS,
      'trigger FindUser on TestCase',
      '    parameters',
      '        name := "finds Ada"',
      '    arguments',
      '        email := "ada@example.com"',
      '    assertions',
      '        isEmpty @error, "it finds her"',
      '        @result.name == "Ada", "it is Ada: ${@result.name}"',
      'trigger FindUser on TestCase',
      '    parameters',
      '        name := "reports a lock"',
      '    arguments',
      '        email := "locked@example.com"',
      '    assertions',
      '        !isEmpty @error, "it fails"',
      '        @error instanceOf AccountLocked, "the account is locked"',
      '        @error.data.attempts > 3, "after several attempts"',
      '        @error.data.missing, "nothing"',
    ),
    ['unknown-field 33:21'],
  );
});
