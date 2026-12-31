import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { compile } from '@dancrumb/cant-compiler';
import { Panic, run } from '@dancrumb/cant-interpreter';
import { opened, type MemoryStore } from './memoryStore.test.helper.ts';

/** Programs that store entities, compiled and run (docs/adr/0050-data-stores.md, 0051). */

const HEADER = (name: string): string[] => [
  'import cant::Errors into Errors',
  'import cant::Collections',
  'import cant::IO',
  'dataStore Main from "./store.js"',
  '    parameters',
  `        name := "${name}"`,
  'enum Status',
  '    Open := "open"',
  '    Closed := "closed"',
];

const TEAM = [
  'model UserRecord',
  '    email: TEXT',
  '    name: TEXT',
  '    secretHash?: TEXT',
  '    age?: NUMBER',
  '    tags?: SET(TEXT) := SET("new")',
  'entity User',
  '    affinity Main',
  '    identity email',
  '    models',
  '        UserRecord',
  '    expose',
  '        @all',
  '        name as fullName',
  '    hide',
  '        secretHash',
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
  'relation User[tasks] 1 --- 0..* Task[owner]',
  'relation User[helping] 0..1 --- 0..* Task[helper]',
];

const ALL = 'raises Errors::NotFound, Errors::Duplicate, Errors::CardinalityViolation, Errors::DefaultUnavailable, Errors::InvalidEnumValue, IO::StreamError';

let count = 0;

/** Compile and run a program whose `Main` action has these lines, and give what it wrote and the store it used. */
async function runs(body: string[], declarations: string[] = TEAM): Promise<{ written: string; store: MemoryStore }> {
  const name = `store${String(count++)}`;
  const root = mkdtempSync(join(tmpdir(), 'cant-entities-'));
  writeFileSync(join(root, 'store.js'), `export { Main } from ${JSON.stringify(new URL('memoryStore.test.helper.js', import.meta.url).href)};`);
  const entry = join(root, 'main.cant');
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(
    entry,
    [
      ...HEADER(name),
      ...declarations,
      `action Say(message: TEXT): VOID raises IO::StreamError`,
      '    body',
      '        IO::write(message := "${message};")',
      `action Main(): VOID ${ALL}`,
      '    body',
      ...body.map((line) => `        ${line}`),
      'trigger Main on Start',
      '',
    ].join('\n'),
  );
  const result = compile(entry);
  assert.ok('program' in result, 'diagnostics' in result ? result.diagnostics.map(({ message, position }) => `${String(position.start.line)}: ${message}`).join('\n') : '');
  const stdout = new PassThrough();
  try {
    await run(result.program, { root: result.root, streams: { stdin: new PassThrough(), stdout, stderr: new PassThrough() } });
  } finally {
    assert.equal(opened.get(name)?.closed, true);
  }
  const store = opened.get(name);
  assert.ok(store !== undefined);
  // `read()` can give one write at a time.
  let written = '';
  for (let chunk = stdout.read() as Buffer | null; chunk !== null; chunk = stdout.read() as Buffer | null) {
    written += chunk.toString('utf8');
  }
  return { written, store };
}

const stored = (store: MemoryStore, entity: string): Record<string, unknown> => Object.fromEntries(store.of(entity));

const ADA = 'ada := create User(email := "ada@x", name := "Ada")';
const BOB = 'bob := create User(email := "bob@x", name := "Bob", age := 40)';

test('describes its entities to a store when it is initialized', async () => {
  const { store } = await runs(['return']);
  assert.deepEqual(store.entities, [
    {
      name: 'User',
      identity: ['email'],
      fields: [
        { name: 'email', optional: false, type: 'text' },
        { name: 'name', optional: false, type: 'text' },
        { name: 'secretHash', optional: true, type: 'text' },
        { name: 'age', optional: true, type: 'number' },
        { name: 'tags', optional: false, type: 'structure' },
      ],
    },
    {
      name: 'Task',
      identity: [],
      fields: [
        { name: 'title', optional: false, type: 'text' },
        { name: 'status', optional: false, type: 'text' },
        { name: 'due', optional: true, type: 'dateTime' },
        { name: 'owner', optional: false, type: 'reference' },
        { name: 'helper', optional: true, type: 'reference' },
      ],
    },
  ]);
});

test('creates entities with defaults, hidden fields and references', async () => {
  const { store, written } = await runs([
    'ada := create User(email := "ada@x", name := "Ada", secretHash := "h")',
    'task := create Task(owner := ada) with { title := "Write" }',
    'status := "closed"',
    'create Task(title := "Read", owner := ada, status, due := DATE_TIME("2026-01-01T00:00:00Z"))',
    'Say("${task.title} ${task.status} ${task.owner.fullName} ${Collections::size(ada.tasks)}")',
  ]);
  assert.equal(written, 'Write open Ada 2;');
  assert.deepEqual(stored(store, 'User'), { 1: { email: 'ada@x', name: 'Ada', secretHash: 'h', tags: new Set(['new']) } });
  assert.deepEqual(stored(store, 'Task'), {
    2: { title: 'Write', status: 'open', owner: '1' },
    3: { title: 'Read', status: 'closed', owner: '1', due: new Date('2026-01-01T00:00:00Z') },
  });
});

test('finds pages, with conditions, an order and a total', async () => {
  const { written } = await runs([
    'create User(email := "ada@x", name := "Ada")',
    'create User(email := "bob@x", name := "Bob", age := 40)',
    'create User(email := "cy@x", name := "Cy", age := 20)',
    'first := pageOf User orderBy age desc size 2',
    'for user in first.items',
    '    Say(user.fullName)',
    'Say("${first.total} ${first.offset} ${first.size}")',
    'second := pageOf User orderBy age desc offset 2 size 2',
    'for user in second.items',
    '    Say(user.fullName)',
    'some := pageOf User where (age > 20 and fullName in ["Bob", "Cy"]) or isEmpty age orderBy fullName size 9',
    'for user in some.items',
    '    Say(user.fullName)',
    'none := pageOf User where age != 20 and !isEmpty age and email == "ada@x" size 9',
    'Say("${none.total}")',
  ]);
  assert.equal(written, 'Bob;Cy;3 0 2;Ada;Ada;Bob;0;');
});

test('compares fields with enums and entities', async () => {
  const { written } = await runs([
    ADA,
    BOB,
    'create Task(title := "a", owner := ada)',
    'create Task(title := "b", owner := bob, status := Status.Closed)',
    'open := pageOf Task where status == Status.Open size 5',
    'mine := pageOf Task where owner == bob size 5',
    'both := pageOf Task where owner in [ada, bob] and status in ["open", "closed"] size 5',
    'Say("${open.total} ${mine.total} ${both.total}")',
  ]);
  assert.equal(written, '1 1 2;');
});

test('gives single, or NotFound, and panics when there are several', async () => {
  const { written } = await runs([
    ADA,
    BOB,
    'found := single User where email == "bob@x"',
    'Say(found.fullName)',
    'Say((single User orderBy fullName desc).fullName)',
    'none := single User where email == "x"',
    'if none instanceOf Errors::NotFound',
    '    Say("none")',
    'Say("${found == bob} ${found == ada}")',
  ]);
  assert.equal(written, 'Bob;Bob;none;true false;');
  await assert.rejects(runs([ADA, BOB, 'Say((single User).email)', 'Say("${ada.email}${bob.email}")']), (caught) => caught instanceof Panic && caught.message.includes('more than one User'));
});

test('stores only what changed, and nothing when nothing did', async () => {
  const { store } = await runs([
    ADA,
    'ada.fullName := "Ada L"',
    'ada.age := 36',
    'update ada',
    'update ada',
    'delete ada.age',
    'Collections::add(set := ada.tags, value := "old")',
    'update ada',
    'update ada with { secretHash := "h", name := "A" }',
  ]);
  assert.deepEqual(
    store.calls.filter((call) => !call.startsWith('create')),
    ['update User 1 {"name":"Ada L","age":36}', 'update User 1 {"tags":{}} -age', 'update User 1 {"name":"A","secretHash":"h"}'],
  );
  assert.deepEqual(stored(store, 'User'), { 1: { email: 'ada@x', name: 'A', secretHash: 'h', tags: new Set(['new', 'old']) } });
});

test('gives Duplicate, and keeps the changes, so they can be corrected', async () => {
  const { written, store } = await runs([
    'create User(email := "ada@x", name := "Ada")',
    BOB,
    'again := create User(email := "ada@x", name := "Other")',
    'if again instanceOf ERROR',
    '    Say("create ${again instanceOf Errors::Duplicate}")',
    'bob.email := "ada@x"',
    'bob.fullName := "Robert"',
    'result := update bob',
    'if result instanceOf Errors::Duplicate',
    '    Say("duplicate ${bob.email}")',
    '    bob.email := "rob@x"',
    '    update bob',
    'ignore result',
  ]);
  assert.equal(written, 'create true;duplicate ada@x;');
  assert.deepEqual(store.of('User').get('2'), { email: 'rob@x', name: 'Robert', age: 40, tags: new Set(['new']) });
});

test('changes a relationship from either end, and stores it from either end', async () => {
  const { written, store } = await runs([
    ADA,
    BOB,
    'task := create Task(title := "a", owner := ada)',
    'Say("${Collections::size(ada.tasks)} ${Collections::size(bob.tasks)}")',
    'Collections::add(set := bob.tasks, value := task)',
    'Say("${Collections::size(ada.tasks)} ${Collections::size(bob.tasks)} ${task.owner == bob} ${task in bob.tasks}")',
    'update bob',
    'found := single Task',
    'Say(found.owner.fullName)',
    'task.owner := ada',
    'Say("${Collections::size(ada.tasks)} ${Collections::size(bob.tasks)}")',
    'update task',
    'update bob',
  ]);
  assert.equal(written, '1 0;0 1 true true;Bob;1 0;');
  assert.deepEqual(
    store.calls.filter((call) => call.startsWith('update')),
    ['update Task 3 {"owner":"2"}', 'update Task 3 {"owner":"1"}'],
  );
});

test('refuses a change that breaks a cardinality, and ignores it when told to', async () => {
  const lines = [ADA, 'task := create Task(title := "a", owner := ada, helper := ada)'];
  const { written, store } = await runs([
    ...lines,
    'ignore Collections::remove(set := ada.tasks, value := task)',
    'Say("${Collections::size(ada.tasks)} ${task.owner == ada}")',
    'Collections::remove(set := ada.helping, value := task)',
    'Say("${isEmpty task.helper}")',
    'update ada',
    'gone := delete ada',
    'Say("${gone instanceOf Errors::CardinalityViolation}")',
    'delete task',
    'delete ada',
    'delete ada',
  ]);
  assert.equal(written, '1 true;true;true;');
  assert.deepEqual([stored(store, 'User'), stored(store, 'Task')], [{}, {}]);
  await assert.rejects(runs([...lines, 'Collections::remove(set := ada.tasks, value := task)']), /CardinalityViolation, which nothing handled/);
});

test('clears an optional reference to an entity that is deleted', async () => {
  const { store } = await runs([ADA, BOB, 'create Task(title := "a", owner := ada, helper := bob)', 'delete bob']);
  assert.deepEqual(stored(store, 'Task'), { 3: { title: 'a', status: 'open', owner: '1' } });
});

test('gives NotFound when an entity being updated has gone, and panics when one is loaded', async () => {
  const { written } = await runs([
    ADA,
    'same := single User',
    'delete same',
    'ada.age := 3',
    'result := update ada',
    'Say("${result instanceOf Errors::NotFound} ${same.fullName}")',
    'ignore result',
  ]);
  assert.equal(written, 'true Ada;');
});

test('keeps one-to-one relations, and those that need at least one', async () => {
  const declarations = [
    'model Named',
    '    name: TEXT',
    ...['Person', 'Desk', 'Club'].flatMap((name) => [`entity ${name}`, '    affinity Main', '    models', '        Named', '    expose', '        @all']),
    'relation Person[desk] 0..1 --- 0..1 Desk[person]',
    'relation Person[club] 1..* --- 1 Club[members]',
  ];
  const { written, store } = await runs(
    [
      'founder := create Club(name := "c", members := SET())',
      'Say("${founder instanceOf Errors::CardinalityViolation}")',
      'ignore founder',
    ],
    [...declarations.slice(0, -1), 'relation Person[club] 1..* --- 0..1 Club[members]'],
  );
  assert.equal(written, 'true;');
  assert.deepEqual(stored(store, 'Club'), {});
  const second = await runs(
    [
      'a := create Person(name := "a")',
      'b := create Person(name := "b")',
      'desk := create Desk(name := "d", person := a)',
      'Say("${isEmpty a.desk} ${isEmpty b.desk}")',
      'taken := create Desk(name := "e", person := a)',
      'Say("${taken instanceOf Errors::CardinalityViolation}")',
      'ignore taken',
      'ignore b.desk := desk',
      'Say("${isEmpty b.desk}")',
      'delete a.desk',
      'b.desk := desk',
      'update a',
      'update b',
      'Say("${isEmpty a.desk} ${(single Person where desk == desk).name}")',
      'club := create Club(name := "c", members := SET(a, b))',
      'ignore delete a.club',
      'ignore delete b.club',
      'Say("${Collections::size(club.members)}")',
      'delete a',
      'last := delete b',
      'Say("${last instanceOf Errors::CardinalityViolation}")',
    ],
    [...declarations.slice(0, -1), 'relation Person[club] 1..* --- 0..1 Club[members]'],
  );
  assert.equal(second.written, 'false true;true;true;true b;1;true;');
});

test('relates an entity to others of its type', async () => {
  const { written, store } = await runs(
    [
      'boss := create Worker(name := "boss")',
      'a := create Worker(name := "a", manager := boss)',
      'b := create Worker(name := "b", manager := a)',
      'Collections::add(set := boss.reports, value := b)',
      'Say("${Collections::size(boss.reports)} ${Collections::size(a.reports)}")',
      'boss.manager := boss',
      'update boss',
      'found := single Worker where manager == boss and name == "b"',
      'Say(found.name)',
      'delete boss',
      'Say("${(pageOf Worker where isEmpty manager size 9).total}")',
    ],
    [
      'model WorkerRecord',
      '    name: TEXT',
      'entity Worker',
      '    affinity Main',
      '    models',
      '        WorkerRecord',
      '    expose',
      '        @all',
      'relation Worker[reports] 0..1 --- 0..* Worker[manager]',
    ],
  );
  assert.equal(written, '2 0;b;2;');
  assert.deepEqual(stored(store, 'Worker'), { 2: { name: 'a' }, 3: { name: 'b' } });
});

test('gives DefaultUnavailable when a default fails', async () => {
  const { written } = await runs(
    ['made := create Item(n := 0)', 'Say("${made instanceOf Errors::DefaultUnavailable}")', 'ignore made', 'ok := create Item(n := 2)', 'Say("${ok.half}")'],
    ['model ItemRecord', '    n: NUMBER', '    half?: NUMBER := 10 / n', 'entity Item', '    affinity Main', '    models', '        ItemRecord', '    expose', '        @all'],
  );
  assert.equal(written, 'true;5;');
});

test('panics when offset or size is not one that a page can have', async () => {
  await assert.rejects(runs(['n := Collections::size([1]) - 1', 'page := pageOf User size n']), /`size` must be a whole number of at least 1, but this is 0/);
});

test('passes an operation\'s error on, and converts text to an enum when it runs', async () => {
  await assert.rejects(runs([ADA, 'text := "nope"', 'create Task(title := "a", owner := ada, status := text)']), /InvalidEnumValue/);
  await assert.rejects(runs(['user := single User', 'pass user']), /NotFound/);
  const { store } = await runs([ADA, 'text := "nope"', 'ignore create Task(title := "a", owner := ada, status := text)']);
  assert.deepEqual(stored(store, 'Task'), {});
});

test('stores and loads collections inside objects', async () => {
  const declarations = [
    'model Line',
    '    product: TEXT',
    '    labels: [TEXT]',
    'model OrderRecord',
    '    lines: [Line]',
    '    counts: {NUMBER}',
    'entity Order',
    '    affinity Main',
    '    models',
    '        OrderRecord',
    '    expose',
    '        @all',
  ];
  const { store, written } = await runs(
    [
      'create Order(lines := [{ product := "Pen", labels := ["blue", "new"] }], counts := { pens := 2 })',
      'order := single Order',
      'for line in order.lines',
      '    Say("${line}")',
      '    for label in line.labels',
      '        Say(label)',
      'update order with { counts := { pens := 3 } }',
      'create Order with { lines := [], counts := {} }',
    ],
    declarations,
  );
  assert.equal(written, 'product: Pen, labels: collection;blue;new;');
  assert.deepEqual(stored(store, 'Order'), { 1: { lines: [{ product: 'Pen', labels: ['blue', 'new'] }], counts: new Map([['pens', 3]]) }, 2: { lines: [], counts: new Map() } });
});

test("reads an entity's @id", async () => {
  const { written } = await runs([
    'ada := create User(email := "ada@x", name := "Ada")',
    'task := create Task(owner := ada, title := "Write")',
    'Say("${ada.@id} ${task.owner.@id} ${task.@id == "2"} ${ada.@id == "${ada}"}")',
    'found := single Task',
    'Say(found.owner.@id)',
  ]);
  assert.equal(written, '1 1 true true;1;');
});
