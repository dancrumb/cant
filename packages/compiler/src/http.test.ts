import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CompiledHttp } from '@dancrumb/cant-shared';
import { compile } from './compile.ts';
import type { Host } from './host.ts';
import { checkProgram } from './program.ts';

const host = (files: Record<string, string[]>): Host => ({ readFile: (path) => files[path]?.join('\n') });

const TODOS = [
  'import cant::Errors',
  'enum Status',
  '    Open',
  'model TodoRecord',
  '    title: TEXT',
  '    status: Status',
  '    due?: DATE_TIME',
  'error NotAllowed',
  '    data',
  '        reason: TEXT',
  'error Broken',
  'dataStore Main from "./store.js"',
  'entity Todo',
  '    affinity Main',
  '    identity title',
  '    models',
  '        TodoRecord',
  '    expose',
  '        @all',
  'action CreateTodo(title: TEXT): Todo raises Errors::Duplicate, NotAllowed',
  '    native "./todos.js"',
  'action FindTodo(title: TEXT): Todo?',
  '    native "./todos.js"',
  'action Clear(): VOID',
  '    native "./todos.js"',
  'action Risky(): NUMBER raises @all',
  '    body',
  '        return 1',
];

/** Check triggers in a program with the declarations above, giving each problem's code, and its line and column within them. */
const problems = (...lines: string[]): string[] =>
  checkProgram('/app/main.cant', host({ '/app/main.cant': [...TODOS, ...lines], '/app/store.js': [''], '/app/todos.js': [''] })).diagnostics.map(
    ({ code, position }) => `${code} ${String(position.start.line - TODOS.length)}:${String(position.start.column)}`,
  );

const CREATE = ['trigger CreateTodo on HttpRequest', '    endpoint POST /todos', '    arguments', '        title := "a"'];
const FIND = ['trigger FindTodo on HttpRequest', '    endpoint GET /todo', '    arguments', '        title := "a"'];
const CLEAR = ['trigger Clear on HttpRequest', '    endpoint DELETE /todos'];

/** A copy of a compiled program's data, without positions. */
const withoutPositions = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (key, member: unknown) => (key === 'position' ? undefined : member)));

test('compiles the settings of HttpRequest triggers', () => {
  const result = compile(
    '/app/main.cant',
    host({
      '/app/cant.json': ['{}'],
      '/app/main.cant': [
        ...TODOS,
        'const CREATED := 200 + 1',
        ...CREATE,
        '    statusCode CREATED',
        '    body {',
        '        id := @result.@id,',
        '        due := @result.due,',
        '        inner := { due := @result.due },',
        '    }',
        '    responseHeaders { "X-Status" := @result.status, location := "/todos/${@result.@id}" }',
        '    errors',
        '        Errors::Duplicate := 409',
        '        NotAllowed := 422',
        ...CLEAR,
        'trigger FindTodo on HttpRequest',
        '    endpoint GET /to%20do/{title}/',
        '    arguments',
        '        title := @request.path.title',
        'trigger Clear on HttpRequest',
        '    endpoint POST /clear',
        '    body { done := true }',
      ],
      '/app/store.js': [''],
      '/app/todos.js': [''],
    }),
  );
  assert.ok('program' in result, JSON.stringify(result));
  const [create, clear, find, done] = result.program.triggers.map((trigger) => withoutPositions(trigger.http) as CompiledHttp);
  const field = (name: string): unknown => ({ type: 'member', object: { type: 'builtIn', name: 'result' }, name });
  assert.deepEqual([create?.method, create?.segments, create?.trailingSlash, create?.statusCode], ['POST', [{ text: 'todos' }], false, 201]);
  assert.deepEqual(create?.errors, { 'cant::Errors#Duplicate': 409, 'main.cant#NotAllowed': 422 });
  assert.deepEqual(create.body, {
    type: 'object',
    members: [
      ['id', field('@id')],
      ['due', field('due')],
      ['inner', { type: 'object', members: [['due', field('due')]] }],
    ],
  });
  assert.deepEqual(
    create.headers.map(([name, value]) => [name, value.type]),
    [
      ['X-Status', 'template'],
      ['location', 'template'],
    ],
  );
  assert.deepEqual(clear, { method: 'DELETE', segments: [{ text: 'todos' }], trailingSlash: false, entities: {}, statusCode: 204, headers: [], errors: {} });
  assert.deepEqual([find?.segments, find?.trailingSlash, find?.statusCode], [[{ text: 'to do' }, { parameter: 'title' }], true, 200]);
  assert.equal(done?.statusCode, 200);
});

test('needs an endpoint, and has no parameters', () => {
  assert.deepEqual(problems('trigger Clear on HttpRequest'), ['missing-endpoint 1:18']);
  assert.deepEqual(problems(...CLEAR, '    parameters', '        path := "/a"'), ['unknown-parameter 4:9']);
});

test('keeps its settings to HttpRequest triggers', () => {
  assert.deepEqual(
    problems('trigger Clear on Start', '    endpoint GET /a', '    statusCode 200', '    body {}', '    responseHeaders {}', '    errors', '        Broken := 500'),
    ['misplaced-setting 2:5', 'misplaced-setting 3:16', 'misplaced-setting 4:10', 'misplaced-setting 5:21', 'misplaced-setting 7:9'],
  );
});

test('checks paths, and reports two triggers for the same requests', () => {
  const endpoint = (path: string): string[] => ['trigger Clear on HttpRequest', `    endpoint ${path}`];
  assert.deepEqual(problems(...endpoint('GET /a/{id}/b/{id}')), ['duplicate-path-parameter 2:29']);
  assert.deepEqual(problems(...endpoint('GET /a/{id}'), ...endpoint('GET /a/{other}')), ['duplicate-endpoint 4:5']);
  assert.deepEqual(problems(...endpoint('GET /a'), ...endpoint('GET /%61')), ['duplicate-endpoint 4:5']);
  assert.deepEqual(problems(...endpoint('GET /a/{id}'), ...endpoint('PUT /a/{id}'), ...endpoint('GET /a/{id}/'), ...endpoint('GET /a/b')), []);
});

test("only an entry module's endpoints can clash", () => {
  const lines = ['export action A(): VOID', '    body', '        return', 'trigger A on HttpRequest', '    endpoint GET /a'];
  const { diagnostics } = checkProgram('/app/main.cant', host({ '/app/main.cant': ['import "./other.cant" into Other', ...lines], '/app/other.cant': lines }));
  assert.deepEqual(diagnostics, []);
});

test('checks the status of a reply', () => {
  const status = (value: string): string[] => problems(...CLEAR, `    statusCode ${value}`);
  assert.deepEqual(status('202'), []);
  assert.deepEqual(status('301'), ['invalid-status 3:16']);
  assert.deepEqual(status('200.5'), ['invalid-status 3:16']);
  assert.deepEqual(status('"200"'), ['type-mismatch 3:16']);
  assert.deepEqual(status('@result'), ['misplaced-built-in 3:16', 'type-mismatch 3:16']);
  assert.deepEqual(problems(...CLEAR, '    statusCode 204', '    body {}'), ['body-not-sent 3:16']);
});

test('checks the names and values of headers', () => {
  assert.deepEqual(
    problems(
      ...FIND,
      '    responseHeaders {',
      '        "X-A" := 1,',
      '        "x-a" := 2,',
      '        "bad name" := 3,',
      '        "content-type" := "text/html",',
      '        due := @result.due,',
      '    }',
    ),
    ['duplicate-header 7:9', 'invalid-header 8:9', 'invalid-header 9:9', 'unchecked-optional 10:16'],
  );
});

test('gives @result only to a reply, always with a value', () => {
  // FindTodo returns an optional, but one that is empty is a 404.
  assert.deepEqual(problems(...FIND, '    body { title := @result.title, due := @result.due, who := @subject.entityName, at := @now }'), []);
  assert.deepEqual(problems(...CREATE, '    body { title := @result.nope }'), ['unknown-field 5:29']);
  assert.deepEqual(problems(...CLEAR, '    body { value := @result }'), ['void-value 3:21']);
  assert.deepEqual(problems(...CLEAR, '    auth', '        @result == 1'), ['misplaced-built-in 4:9', 'type-mismatch 4:9']);
  assert.deepEqual(problems(...CLEAR, '    body { out := @stdout, error := @error }'), ['misplaced-built-in 3:19', 'misplaced-built-in 3:37', 'unsendable-value 3:19']);
});

test('reports a reply that would hold something that can’t be sent', () => {
  const lines = [
    'import cant::Secrets',
    'secret KEY from Secrets::Environment',
    'model Upload',
    '    file: FILE',
    '    next?: Upload',
    'action GetUpload(): [Upload]',
    '    native "./todos.js"',
    'action Fail(): TEXT raises BadUpload',
    '    native "./todos.js"',
    'error BadUpload',
    '    data Upload',
  ];
  const from = lines.length;
  const found = (...trigger: string[]): string[] => problems(...lines, ...trigger).map((problem) => problem.replace(/(\d+):/, (_, line: string) => `${String(Number(line) - from)}:`));
  assert.deepEqual(found('trigger GetUpload on HttpRequest', '    endpoint GET /a'), ['unsendable-value 1:9']);
  assert.deepEqual(found('const NONE := 204', 'trigger GetUpload on HttpRequest', '    endpoint GET /a', '    statusCode NONE'), []);
  assert.deepEqual(found('trigger GetUpload on HttpRequest', '    endpoint GET /a', '    body { count := 1 }'), []);
  assert.deepEqual(found('trigger GetUpload on HttpRequest', '    endpoint GET /a', '    body { all := { them := @result }, key := KEY, me := @subject }'), [
    'unsendable-value 3:29',
    'exposed-secret 3:47',
    'unsendable-value 3:58',
  ]);
  assert.deepEqual(found('trigger Fail on HttpRequest', '    endpoint GET /a', '    responseHeaders { "x-key" := KEY }'), ['exposed-secret 3:34']);
  // An error's data is only sent if the error is listed.
  assert.deepEqual(found('trigger Fail on HttpRequest', '    endpoint GET /a'), []);
  assert.deepEqual(found('trigger Fail on HttpRequest', '    endpoint GET /a', '    errors', '        BadUpload := 400'), ['unsendable-value 4:9']);
});

test('checks the errors that have a status', () => {
  assert.deepEqual(
    problems(
      ...CREATE,
      '    errors',
      '        Errors::Duplicate := 409',
      '        NotAllowed := 200',
      '        NotAllowed := 422',
      '        Broken := 400',
      '        Missing := 404',
      '        Errors::NotFound := CREATED',
    ),
    ['unknown-name 10:9', 'unknown-name 11:29', 'invalid-status 7:23', 'duplicate-error 8:9', 'error-not-raised 9:9', 'error-not-raised 11:9'],
  );
  assert.deepEqual(problems('trigger Risky on HttpRequest', '    endpoint GET /a', '    errors', '        Broken := 400', '        Errors::NotFound := 404'), []);
});

/** Declarations for triggers that read the request, after those above. */
const REQUESTS = [
  'model NewTodo',
  '    title: TEXT',
  '    status?: Status := Status.Open',
  '    due?: DATE_TIME',
  'model Titled',
  '    title: TEXT',
  '    count: NUMBER',
  'model Counted',
  '    title: NUMBER',
  'model Photo',
  '    image: FILE',
  'entity Loose',
  '    identity title',
  '    models',
  '        TodoRecord',
  'action Make(todo: NewTodo, notify?: BOOLEAN): VOID',
  '    native "./todos.js"',
  'action Two(a: TEXT, b?: TEXT, c?: NUMBER): VOID',
  '    native "./todos.js"',
  'action Models(a: NewTodo, b?: Titled, c?: Counted): VOID',
  '    native "./todos.js"',
  'action Change(todo: Todo, title?: TEXT, tags?: [Status]): Todo',
  '    native "./todos.js"',
  'action Odd(photo?: Photo, any?: UNKNOWN, todo?: Todo, key?: SECRET, map?: {TEXT}, loose?: Loose, status?: Status): VOID',
  '    body',
  '        return',
];

/** As `problems`, for an `HttpRequest` trigger with the declarations in `REQUESTS`. Lines count from the trigger's. */
const requestProblems = (action: string, endpoint: string, ...lines: string[]): string[] =>
  problems(...REQUESTS, `trigger ${action} on HttpRequest`, `    endpoint ${endpoint}`, ...lines.map((line) => `    ${line}`)).map((problem) =>
    problem.replace(/(-?\d+):/, (_, line: string) => `${String(Number(line) - REQUESTS.length)}:`),
  );

const compiledRequest = (...lines: string[]) => {
  const result = compile(
    '/app/main.cant',
    host({ '/app/cant.json': ['{}'], '/app/main.cant': [...TODOS, ...REQUESTS, ...lines], '/app/store.js': [''], '/app/todos.js': [''] }),
  );
  assert.ok('program' in result, JSON.stringify(result));
  return withoutPositions(result.program.triggers[0]) as { arguments: unknown; auth: unknown; http: CompiledHttp };
};

const BODY = { type: 'member', object: { type: 'builtIn', name: 'request' }, name: 'body' };

test("works out the body's fields from the arguments", () => {
  const trigger = compiledRequest(
    'trigger Two on HttpRequest',
    '    endpoint POST /two',
    '    auth',
    '        @request.body.title == "a" and !(isEmpty @request.body.count)',
    '    arguments',
    '        b := @request.body.title',
    '        a := @request.body["title"]',
    '        c := @request.body.count',
  );
  // `b` could do without a title, but `a` can't.
  assert.deepEqual(trigger.http.request, {
    fields: [
      { name: 'title', type: { kind: 'base', name: 'TEXT' }, optional: false },
      { name: 'count', type: { kind: 'base', name: 'NUMBER' }, optional: true },
    ],
    models: [],
  });
  assert.deepEqual((trigger.arguments as Record<string, unknown>).b, { type: 'member', object: BODY, name: 'title' });
});

test('reads the whole body as a model, and fields beside it', () => {
  const trigger = compiledRequest(
    'trigger Make on HttpRequest',
    '    endpoint POST /make',
    '    auth',
    '        @request.body.status == Status.Open',
    '    arguments',
    '        todo := @request.body',
    '        notify := @request.body.notify',
  );
  assert.deepEqual(trigger.http.request, { fields: [{ name: 'notify', type: { kind: 'base', name: 'BOOLEAN' }, optional: true }], models: ['main.cant#NewTodo'] });
  const model = { type: 'requestBody', model: 'main.cant#NewTodo' };
  assert.deepEqual(trigger.arguments, { todo: model, notify: { type: 'member', object: BODY, name: 'notify' } });
  // A field that only the model has is read from it, with its default.
  assert.deepEqual((trigger.auth as { left: unknown }).left, { type: 'member', object: model, name: 'status' });
});

test('loads an entity from the path', () => {
  const trigger = compiledRequest(
    'trigger Change on HttpRequest',
    '    endpoint PUT /todos/{id}',
    '    auth',
    '        @request.path.id != "x"',
    '    arguments',
    '        todo := @request.path.id',
    '        title := @request.query.title',
    '        tags := @request.body.tags',
  );
  assert.deepEqual(trigger.http.entities, { todo: { entity: 'main.cant#Todo', parameter: 'id' } });
  assert.deepEqual(Object.keys(trigger.arguments as object), ['title', 'tags']);
  assert.deepEqual(trigger.http.request, { fields: [{ name: 'tags', type: { kind: 'array', element: { kind: 'named', symbol: 'main.cant#Status' } }, optional: true }], models: [] });
  // Only a trigger that uses the body has a shape for it.
  assert.equal(compiledRequest(...FIND).http.request, undefined);
});

test("reports arguments that need different types for one of the body's fields", () => {
  assert.deepEqual(requestProblems('Two', 'POST /a', 'arguments', '    a := @request.body.x', '    c := @request.body.x'), ['request-field-conflict 5:14']);
  assert.deepEqual(requestProblems('Models', 'POST /a', 'arguments', '    a := @request.body', '    b := @request.body'), []);
  assert.deepEqual(requestProblems('Models', 'POST /a', 'arguments', '    a := @request.body', '    c := @request.body'), ['request-field-conflict 5:14']);
});

test("reports arguments that the body can't give", () => {
  assert.deepEqual(
    requestProblems(
      'Odd',
      'POST /a',
      'arguments',
      '    photo := @request.body.photo',
      '    any := @request.body.any',
      '    todo := @request.body.todo',
      '    key := @request.body.key',
      '    map := @request.body',
    ),
    ['request-body-type 4:18', 'request-body-type 5:16', 'request-body-type 6:17', 'request-body-type 7:16', 'request-body-type 8:16'],
  );
  assert.deepEqual(requestProblems('Odd', 'POST /a', 'arguments', '    map := @request.body.map', '    status := @request.body.status'), []);
});

test("uses the body elsewhere only for fields whose type an argument has settled", () => {
  assert.deepEqual(requestProblems('Two', 'POST /a', 'auth', '    @request.body.x == "a"', 'arguments', '    a := "${@request.body.y}"'), [
    'request-body-type 4:23',
    'request-body-type 6:31',
  ]);
  assert.deepEqual(requestProblems('Two', 'POST /a', 'arguments', '    a := @request.body.a', 'body { given := @request.body, a := @request.body.a }'), ['request-body-type 5:30']);
  // What an argument settles has that type everywhere.
  assert.deepEqual(requestProblems('Two', 'POST /a', 'auth', '    @request.body.a', 'arguments', '    a := @request.body.a'), ['type-mismatch 4:9']);
});

test('checks the parts of a request', () => {
  assert.deepEqual(requestProblems('Two', 'GET /a', 'arguments', '    a := @request.body.a'), ['request-body-get 4:23']);
  assert.deepEqual(requestProblems('Two', 'GET /a/{id}', 'arguments', '    a := @request.path.name'), ['unknown-field 4:28']);
  assert.deepEqual(requestProblems('Two', 'GET /a', 'arguments', '    a := @request.query.a'), ['unchecked-optional 4:14']);
  assert.deepEqual(requestProblems('Two', 'GET /a', 'arguments', '    a := @request.query.a orElse "none"', '    b := @request.query.b'), []);
  assert.deepEqual(requestProblems('Two', 'GET /a', 'arguments', '    a := @request.headers.a', '    b := @request.files.b'), ['unknown-field 4:23', 'unsupported-files 5:23']);
  assert.deepEqual(requestProblems('Two', 'GET /a', 'arguments', '    a := @request'), ['whole-request 4:14']);
});

test('gives entities only from a whole path parameter, and only stored ones', () => {
  assert.deepEqual(requestProblems('Odd', 'GET /{id}', 'arguments', '    todo := @request.path.id', '    status := @request.path.id'), []);
  assert.deepEqual(requestProblems('Odd', 'GET /{id}', 'arguments', '    todo := @request.path.nope'), ['unknown-field 4:31']);
  assert.deepEqual(requestProblems('Odd', 'GET /{id}', 'arguments', '    todo := "${@request.path.id}"'), ['type-mismatch 4:17']);
  assert.deepEqual(requestProblems('Odd', 'GET /{id}', 'arguments', '    todo := @request.query.id'), ['type-mismatch 4:17']);
  assert.ok(requestProblems('Odd', 'GET /{id}', 'arguments', '    loose := @request.path.id').includes('no-affinity 4:18'));
});

test('has no @request outside an HttpRequest trigger', () => {
  assert.deepEqual(problems('trigger FindTodo on Start', '    arguments', '        title := @request.path.title').filter((problem) => problem.startsWith('misplaced')), [
    'misplaced-built-in 3:18',
  ]);
});
