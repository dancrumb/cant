import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CompiledProgram } from '@dancrumb/cant-shared';
import { compile } from './compile.ts';
import type { Host } from './host.ts';
import { checkProgram } from './program.ts';

const host = (lines: string[]): Host => ({ readFile: (path) => (path === '/app/main.cant' ? lines.join('\n') : path === '/app/store.js' ? '' : undefined) });

const DECLARATIONS = [
  'import cant::Errors into Errors',
  'import cant::Collections',
  'dataStore Main from "./store.js"',
  'enum Status',
  '    Open := "open"',
  '    Closed := "closed"',
  'model UserRecord',
  '    email: TEXT',
  '    name: TEXT',
  '    passwordHash: TEXT',
  '    age?: NUMBER',
  '    tags?: [TEXT]',
  'entity User',
  '    affinity Main',
  '    identity email',
  '    models',
  '        UserRecord',
  '    expose',
  '        @all',
  '        name as fullName',
  '    hide',
  '        passwordHash',
  'model TaskRecord',
  '    title: TEXT',
  '    status?: Status := Status.Open',
  '    due?: DATE_TIME',
  'entity Task',
  '    affinity Main',
  '    models',
  '        TaskRecord',
  '    expose',
  '        @all',
  'model NoteRecord',
  '    text: TEXT',
  '    half?: NUMBER := Half(2)',
  'entity Note',
  '    models',
  '        NoteRecord',
  '    expose',
  '        @all',
  'entity Memo',
  '    affinity Main',
  '    models',
  '        NoteRecord',
  '    expose',
  '        @all',
  'relation User[tasks] 1 --- 0..* Task[owner]',
  'action Half(n: NUMBER): NUMBER raises Errors::NotFound',
  '    body',
  '        return n / 2',
];

const HEADER = ['action A(user: User, task: Task, memo: Memo, email: TEXT, n: NUMBER, status: TEXT, maybe?: User): VOID', '    body'];

const wrap = (raises: string, body: string[]): string[] => [
  ...DECLARATIONS,
  raises === '' ? (HEADER[0] ?? '') : `${HEADER[0] ?? ''} raises ${raises}`,
  '    body',
  ...body.map((line) => `        ${line}`),
];

/** Problems in an action's body, whose lines start on line 1 and column 1. */
const inBody = (raises: string, ...body: string[]): string[] =>
  checkProgram('/app/main.cant', host(wrap(raises, body))).diagnostics.map(
    ({ code, position }) => `${code} ${String(position.start.line - DECLARATIONS.length - 2)}:${String(position.start.column - 8)}`,
  );

const compiled = (raises: string, ...body: string[]): CompiledProgram => {
  const result = compile('/app/main.cant', host(wrap(raises, body)));
  assert.ok('program' in result, JSON.stringify(result, undefined, 1));
  return result.program;
};

const ALL = 'Errors::NotFound, Errors::Duplicate, Errors::CardinalityViolation, Errors::DefaultUnavailable, Errors::InvalidEnumValue';

test('accepts each operation, with its errors listed', () => {
  assert.deepEqual(
    inBody(
      ALL,
      'page := pageOf User where fullName == email and (age > 18 or isEmpty age) orderBy fullName desc, age offset 0 size n',
      'for found in page.items',
      '    more := page.offset + page.size < page.total',
      'one := single User where email == email',
      'ignore one',
      'mine := pageOf Task where owner == user and status in ["open"] and !(due < @now) size 20',
      'made := create User(email, name := "Ada", passwordHash := "x")',
      'task2 := create Task(owner := made) with { title := "T" }',
      'create Task(owner := made, title := "T", status)',
      'user.fullName := "B"',
      'update user',
      'update user with { passwordHash := "y" }',
      'delete task',
    ),
    [],
  );
});

test('checks the fields and types in a condition', () => {
  assert.deepEqual(
    inBody(
      ALL,
      'a := pageOf User where name == "a" size 1',
      'b := pageOf User where passwordHash == "a" size 1',
      'c := pageOf User where age == "a" size 1',
      'd := pageOf User where tags == ["a"] size 1',
      'e := pageOf User where !isEmpty tags and isEmpty email size 1',
      'f := pageOf User where tasks == task size 1',
      'g := pageOf Task where owner < user size 1',
      'h := pageOf Task where owner == task size 1',
      'i := pageOf User where age in 5 size 1',
      'j := pageOf User where age in ["a"] size 1',
      'k := pageOf Task where owner == maybe size 1',
      'l := pageOf User orderBy tags size 1',
      'm := pageOf Task where owner == @subject size 1',
    ),
    [
      'unknown-field 1:24',
      'unknown-field 2:24',
      'type-mismatch 3:31',
      'type-mismatch 4:24',
      'not-optional 5:50',
      'reference-not-held 6:24',
      'type-mismatch 7:24',
      'type-mismatch 8:33',
      'type-mismatch 9:31',
      'type-mismatch 10:31',
      'unchecked-optional 11:33',
      'type-mismatch 12:26',
      'type-mismatch 13:33',
    ],
  );
});

test('checks offset and size, and that a page is only read', () => {
  assert.deepEqual(
    inBody(
      ALL,
      'a := pageOf User offset 0 - 1 size 0',
      'b := pageOf User size 1.5',
      'c := pageOf User size "a"',
      'b.total := 3',
      'x := b.missing',
      'y := "${b}"',
    ),
    ['invalid-page 1:25', 'invalid-page 1:36', 'invalid-page 2:23', 'type-mismatch 3:23', 'page-field 4:3', 'unknown-field 5:8', 'not-text 6:9'],
  );
});

test("reads an entity's @id as TEXT, and nothing else's", () => {
  assert.deepEqual(
    inBody(
      ALL,
      'id := "x"',
      'same := user.@id == task.owner.@id and user.@id == id',
      'found := pageOf User where fullName == user.@id size 1',
      'if @subject is User',
      '    mine := @subject.@id',
      'a := user.@id + 1',
      'b := maybe.@id',
      'c := email.@id',
      'd := found.@id',
      'e := { name := "a" }.@id',
      'f := @subject.@id',
      'g := user.@entity',
      'h := @id',
      'user.@id := "x"',
      'delete user.@id',
    ),
    [
      // A bare `@id` is reported with the names, before types are checked.
      'misplaced-built-in 13:6',
      'type-mismatch 6:6',
      'unchecked-optional 7:6',
      'misplaced-built-in 8:12',
      'misplaced-built-in 9:12',
      'misplaced-built-in 10:22',
      'unknown-field 11:15',
      'misplaced-built-in 12:11',
      'read-only-id 14:6',
      'read-only-id 15:13',
    ],
  );
});

test('checks what create is given', () => {
  assert.deepEqual(
    inBody(
      ALL,
      'a := create User(email)',
      'b := create Task(title := "a")',
      'c := create Task(title := "a", owner := user, wrong := 1)',
      'd := create Task(title := 1, owner := user, title := "b")',
      'e := create Task(title := "a", owner := user) with { title := "b" }',
      'f := create Task(title := "a", owner := user, status := "nope")',
      'g := create Task(owner := user) with { titel := "b" }',
      'ignore a',
    ),
    [
      'missing-argument 1:13',
      'missing-argument 2:13',
      'unknown-field 3:47',
      'type-mismatch 4:27',
      'duplicate-argument 4:45',
      'field-with-data 5:18',
      'type-mismatch 6:57',
      'type-mismatch 7:38',
    ],
  );
});

test('needs an entity that is stored', () => {
  assert.deepEqual(
    inBody(ALL, 'a := create Note(text := "a")', 'update email', 'delete n', 'update maybe', 'b := pageOf UserRecord size 1', 'ignore a'),
    ['wrong-kind 5:13', 'no-affinity 1:13', 'not-entity 2:8', 'not-entity 3:8', 'unchecked-optional 4:8'],
  );
});

test('needs every error handled when an operation is on its own line', () => {
  assert.deepEqual(
    inBody(
      '',
      'create User(email, name := "a", passwordHash := "b")',
      'update user',
      'ignore update user',
      'update task',
      'delete user',
      'delete task',
      'result := update user',
      'if result instanceOf ERROR',
      '    return',
      'create Memo(text := "a")',
      'create Memo(text := "a", half := 1)',
    ),
    ['unhandled-error 1:1', 'unhandled-error 2:1', 'unhandled-error 4:1', 'unhandled-error 5:1', 'unhandled-error 10:1'],
  );
});

test('gives each operation only the errors it can have', () => {
  const errors = (body: string): string[] => {
    const statement = compiled(ALL, body).actions['main.cant#A']?.implementation;
    const [first] = statement?.kind === 'body' ? statement.body : [];
    return first?.type === 'expression' && Array.isArray(first.defers) ? first.defers.map((id) => id.replace('cant::Errors#', '')) : [];
  };
  assert.deepEqual(errors('update user'), ['NotFound', 'Duplicate', 'CardinalityViolation']);
  assert.deepEqual(errors('update task'), ['NotFound']);
  assert.deepEqual(errors('update memo'), ['NotFound']);
  assert.deepEqual(errors('delete user'), ['CardinalityViolation']);
  assert.deepEqual(errors('delete task'), []);
  assert.deepEqual(errors('create Memo(text := "a")'), ['DefaultUnavailable']);
  assert.deepEqual(errors('create Memo(text := "a", half := 1)'), []);
  assert.deepEqual(errors('create Task(title := "a", owner := user)'), []);
  assert.deepEqual(errors('create User(email, name := "a", passwordHash := "b", tasks := SET(task))'), ['Duplicate', 'CardinalityViolation']);
});

test('treats a missing entity as a result that must be handled', () => {
  assert.deepEqual(inBody('', 'a := single User', 'b := (single User).email', 'c := single User', 'pass c'), [
    'unchecked-result 2:7',
    'undeclared-error 4:6',
    'unhandled-result 1:1',
  ]);
});

test('requires InvalidEnumValue for a value that is only converted when the program runs', () => {
  const lines = ['a := create Task(title := "a", owner := user, status)'];
  assert.deepEqual(inBody('', ...lines), ['undeclared-error 1:47']);
  assert.deepEqual(inBody('Errors::InvalidEnumValue', ...lines), []);
});

test('only allows operations in an action', () => {
  const lines = [...DECLARATIONS, 'action A(users: PAGE(User) := pageOf User size 1): VOID', '    body', '        return', 'const X := pageOf User size 1'];
  assert.deepEqual(
    checkProgram('/app/main.cant', host(lines)).diagnostics.map(({ code, position }) => `${code} ${String(position.start.line - DECLARATIONS.length)}`),
    ['misplaced-operation 1', 'not-constant 4'],
  );
});

test('compiles queries to conditions with the names of the model', () => {
  const program = compiled(ALL, 'a := pageOf User where fullName != "a" or !(age in [1] and isEmpty tags) orderBy fullName desc, age size 5');
  const action = program.actions['main.cant#A']?.implementation;
  const [statement] = action?.kind === 'body' ? action.body : [];
  assert.ok(statement?.type === 'let' && statement.value.type === 'pageOf');
  const { where, orderBy, entity } = JSON.parse(
    JSON.stringify(statement.value, (key, value: unknown) => (key === 'position' || key === 'value' || key === 'values' ? undefined : value)),
  ) as Record<string, unknown>;
  assert.equal(entity, 'main.cant#User');
  assert.deepEqual(where, {
    op: 'or',
    of: [
      { op: '!=', field: 'name' },
      { op: 'not', of: { op: 'and', of: [{ op: 'in', field: 'age' }, { op: 'empty', field: 'tags' }] } },
    ],
  });
  assert.deepEqual(orderBy, [
    { field: 'name', direction: 'desc' },
    { field: 'age', direction: 'asc' },
  ]);
});

test('compiles a relationship changed on its own line to defer CardinalityViolation', () => {
  const program = compiled('Errors::CardinalityViolation', 'Collections::add(set := user.tasks, value := task)', 'ignore Collections::add(set := user.tasks, value := task)');
  const action = program.actions['main.cant#A']?.implementation;
  const [first, second] = action?.kind === 'body' ? action.body : [];
  assert.deepEqual(first?.type === 'expression' ? first.defers : undefined, ['cant::Errors#CardinalityViolation']);
  assert.equal(second?.type === 'expression' ? second.defers : 'none', undefined);
});
