import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { connect, createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compile } from '@dancrumb/cant-compiler';
import { run, type Panic } from '@dancrumb/cant-interpreter';
import type { Query } from '@dancrumb/cant-native';
import { opened, type MemoryStore } from './memoryStore.test.helper.ts';
import { openApi } from './openapi.ts';
import { DocumentChecker } from './openapi.test.helper.ts';

/** Programs that answer HTTP requests, compiled and run (docs/adr/0053-http-requests.md). */

const cli = join(dirname(fileURLToPath(import.meta.url)), 'cli.js');

let count = 0;

/** Write a program that can keep entities in `Main`, and give its entry module and its store's name. */
function written(lines: string[]): { entry: string; name: string } {
  const name = `http${String(count++)}`;
  const root = mkdtempSync(join(tmpdir(), 'cant-http-'));
  const helper = JSON.stringify(new URL('memoryStore.test.helper.js', import.meta.url).href);
  writeFileSync(join(root, 'store.js'), `export { Main } from ${helper};`);
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  const entry = join(root, 'main.cant');
  const header = ['import cant::Errors', 'dataStore Main from "./store.js"', '    parameters', `        name := "${name}"`];
  writeFileSync(entry, [...header, ...lines, ''].join('\n'));
  return { entry, name };
}

interface Server {
  url: string;
  /** Its store, which is only opened if the program has an entity. */
  store: MemoryStore | undefined;
  panics: Panic[];
  /** Ask it to stop, and wait for its exit code. */
  stop: () => Promise<number>;
}

/** Each server's OpenAPI document, by its URL, which every reply that `ask` gets is checked against. */
const documents = new Map<string, DocumentChecker>();

/** Compile a program, and use it while it answers requests. */
async function serving(lines: string[], use: (server: Server) => Promise<void>): Promise<void> {
  const { entry, name } = written(lines);
  const result = compile(entry);
  assert.ok('program' in result, 'diagnostics' in result ? result.diagnostics.map(({ message, position }) => `${String(position.start.line)}: ${message}`).join('\n') : '');
  const stopping = new AbortController();
  const panics: Panic[] = [];
  let finished: Promise<number> | undefined;
  const url = await new Promise<string>((resolve, reject) => {
    finished = run(result.program, {
      root: result.root,
      streams: { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() },
      serve: { port: 0, signal: stopping.signal, onListening: resolve },
      onFailedRequest: (panic) => panics.push(panic),
    });
    finished.catch(reject);
  });
  documents.set(url, new DocumentChecker(openApi(result.program)));
  const store = opened.get(name);
  const stop = async (): Promise<number> => {
    stopping.abort();
    return (await finished) ?? 0;
  };
  try {
    await use({ url, store, panics, stop });
  } finally {
    await stop();
  }
  assert.notEqual(store?.closed, false);
}

/** Send a request, with a JSON body if one is given, and give the reply's status and JSON. */
async function ask(url: string, method: string, path: string, body?: unknown): Promise<[number, unknown]> {
  const response = await fetch(`${url}${path}`, {
    method,
    ...(body !== undefined && { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json; charset=utf-8' } }),
  });
  const text = await response.text();
  const reply: unknown = text === '' ? undefined : JSON.parse(text);
  documents.get(url)?.check({ method, path, body, status: response.status, reply, headers: response.headers });
  return [response.status, reply];
}

const TODOS = [
  'enum Status',
  '    Open := "open"',
  '    Done := "done"',
  'model UserRecord',
  '    name: TEXT',
  'entity User',
  '    affinity Main',
  '    models',
  '        UserRecord',
  '    expose',
  '        @all',
  'model TodoRecord',
  '    title: TEXT',
  '    status?: Status := Status.Open',
  '    due?: DATE_TIME',
  '    note?: TEXT',
  '    secretNote?: TEXT := "hidden"',
  'entity Todo',
  '    affinity Main',
  '    identity title',
  '    models',
  '        TodoRecord',
  '    expose',
  '        @all',
  '        note as comment',
  '    hide',
  '        secretNote',
  'relation User[todos] 0..1 --- 0..* Todo[owner]',
  'action CreateTodo(title: TEXT, note?: TEXT): Todo raises Errors::Duplicate',
  '    body',
  '        if isEmpty note',
  '            return create Todo(title := title)',
  '        return create Todo(title := title, note := note)',
  'trigger CreateTodo on HttpRequest',
  '    endpoint POST /todos',
  '    statusCode 201',
  '    body {',
  '        id := @result.@id,',
  '        title := @result.title,',
  '        status := @result.status,',
  '        note := @result.comment,',
  '    }',
  '    responseHeaders {',
  '        "x-resource-type" := "todo",',
  '        "location" := "/todos/${@result.@id}",',
  '    }',
  '    arguments',
  '        title := @request.body.title',
  '        note := @request.body.note',
  '    errors',
  '        Errors::Duplicate := 409',
  'action GetTodo(todo: Todo): Todo',
  '    body',
  '        return todo',
  'trigger GetTodo on HttpRequest',
  '    endpoint GET /todos/{id}',
  '    arguments',
  '        todo := @request.path.id',
  'action DeleteTodo(todo: Todo): VOID raises Errors::NotFound, Errors::CardinalityViolation',
  '    body',
  '        delete todo',
  'trigger DeleteTodo on HttpRequest',
  '    endpoint DELETE /todos/{id}',
  '    arguments',
  '        todo := @request.path.id',
  'action ListTodos(status?: Status := Status.Open): PAGE(Todo)',
  '    body',
  '        return pageOf Todo where status == status orderBy title size 10',
  'trigger ListTodos on HttpRequest',
  '    endpoint GET /todos',
  '    arguments',
  '        status := @request.query.state',
];

test('creates, gets, lists and deletes entities', async () => {
  await serving(TODOS, async ({ url, store, panics }) => {
    const created = await fetch(`${url}/todos`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"title":"Milk","ignored":true}' });
    assert.equal(created.status, 201);
    assert.equal(created.headers.get('x-resource-type'), 'todo');
    assert.equal(created.headers.get('location'), '/todos/1');
    assert.equal(created.headers.get('content-type'), 'application/json');
    // The empty `note` is left out.
    assert.deepEqual(await created.json(), { id: '1', title: 'Milk', status: 'open' });

    assert.deepEqual(await ask(url, 'POST', '/todos', { title: 'Eggs', note: 'Six' }), [201, { id: '2', title: 'Eggs', status: 'open', note: 'Six' }]);
    assert.deepEqual(await ask(url, 'POST', '/todos', { title: 'Milk' }), [409, { error: 'Duplicate' }]);

    // An entity has its exposed names, without hidden or navigation fields.
    const eggs = { '@id': '2', title: 'Eggs', status: 'open', comment: 'Six' };
    assert.deepEqual(await ask(url, 'GET', '/todos/2'), [200, eggs]);
    assert.deepEqual(await ask(url, 'GET', '/todos/9'), [404, { error: 'NotFound' }]);

    const milk = { '@id': '1', title: 'Milk', status: 'open' };
    // Without a `state`, the parameter's default is used.
    assert.deepEqual(await ask(url, 'GET', '/todos'), [200, { items: [eggs, milk], total: 2, offset: 0, size: 10 }]);
    assert.deepEqual(await ask(url, 'GET', '/todos?state=done&state=open'), [200, { items: [], total: 0, offset: 0, size: 10 }]);
    assert.deepEqual(await ask(url, 'GET', '/todos?state=secret'), [400, { error: 'BadRequest', problems: ["its state isn't one of the allowed values"] }]);

    assert.deepEqual(await ask(url, 'DELETE', '/todos/1'), [204, undefined]);
    assert.equal(store?.of('Todo').size, 1);
    assert.equal(panics.length, 0);
  });
});

test('refuses a body that does not fit, and lists every problem', async () => {
  await serving(
    [
      'model Line',
      '    sku: TEXT',
      '    count: NUMBER',
      'model Order',
      '    lines: readonly [Line]',
      '    note?: TEXT',
      'action Place(order: readonly Order): NUMBER',
      '    body',
      '        for line in order.lines',
      '            if line.sku == "b"',
      '                return line.count',
      '        return 0',
      'trigger Place on HttpRequest',
      '    endpoint POST /orders',
      '    arguments',
      '        order := @request.body',
      'action Add(title: TEXT, count: NUMBER, note?: TEXT): TEXT',
      '    body',
      '        return "${title} ${count} ${note orElse "-"}"',
      'trigger Add on HttpRequest',
      '    endpoint POST /lines',
      '    arguments',
      '        title := @request.body["the title"]',
      '        count := @request.body.count',
      '        note := @request.body.note',
    ],
    async ({ url, panics }) => {
      const send = async (body: string | Uint8Array<ArrayBuffer>, type = 'application/json', path = '/lines', headers: Record<string, string> = {}): Promise<[number, unknown]> => {
        const response = await fetch(`${url}${path}`, { method: 'POST', body, headers: { 'Content-Type': type, ...headers } });
        return [response.status, await response.json()];
      };
      const bad = (...problems: string[]): [number, unknown] => [400, { error: 'BadRequest', problems }];

      assert.deepEqual(await send('{"the title":"Tea","count":2}'), [200, 'Tea 2 -']);
      assert.deepEqual(await send('{"the title":"Tea","count":2,"note":"x"}'), [200, 'Tea 2 x']);
      assert.deepEqual(await send('{"the title":"Tea","count":2,"note":null}'), [200, 'Tea 2 -']);
      assert.deepEqual(await send('{"the title":5,"note":false}'), bad('its field the title must be a string', 'its field count is missing', 'its field note must be a string'));
      assert.deepEqual(await send('{'), bad("its body isn't valid JSON"));
      assert.deepEqual(await send(''), bad("its body isn't valid JSON"));
      assert.deepEqual(await send('[]'), bad('its body must be a JSON object'));
      assert.deepEqual(await send(new Uint8Array([0x22, 0xff, 0x22])), bad("its body isn't text in UTF-8"));

      assert.deepEqual(await send('{"lines":[{"sku":"a","count":2},{"sku":"b","count":3}]}', undefined, '/orders'), [200, 3]);
      const [status, reply] = await send('{"lines":[{"sku":"a"},{"sku":1,"count":3}],"note":1}', undefined, '/orders');
      assert.equal(status, 400);
      assert.equal((reply as { problems: string[] }).problems.length, 3);

      assert.deepEqual(await send('{}', 'text/plain'), [415, { error: 'UnsupportedMediaType' }]);
      assert.deepEqual(await send('{}', undefined, '/lines', { 'Content-Encoding': 'gzip' }), [415, { error: 'UnsupportedMediaType' }]);
      const padding = (size: number): string => `{"the title":"Tea","count":2,"pad":"${'x'.repeat(size)}"}`;
      const rest = padding(0).length;
      assert.deepEqual(await send(padding(1024 * 1024 - rest)), [200, 'Tea 2 -']);
      assert.deepEqual(await send(padding(1024 * 1024 - rest + 1)), [413, { error: 'ContentTooLarge' }]);
      assert.equal(panics.length, 0);
    },
  );
});

test('writes each kind of value as JSON, and leaves out parameters that a request does not give', async () => {
  await serving(
    [
      'enum Size',
      '    Small := 1',
      'model Inner',
      '    label?: TEXT',
      'model Thing',
      '    at: DATE_TIME',
      '    lasts: DURATION',
      '    size: Size',
      '    tags: SET(TEXT)',
      '    counts: { NUMBER }',
      '    inner: Inner',
      '    nested: [Inner]',
      '    missing?: TEXT',
      'action Make(tags: SET(TEXT), counts: { NUMBER }, label?: TEXT, fallback?: TEXT := "none"): Thing',
      '    body',
      '        shown := label orElse fallback',
      '        return {',
      '            at := DATE_TIME("2026-01-31T10:00:00+01:00"),',
      '            lasts := DURATION("PT90M"),',
      '            size := Size.Small,',
      '            tags := tags,',
      '            counts := counts,',
      '            inner := {},',
      '            nested := [{ label := shown }],',
      '        }',
      'trigger Make on HttpRequest',
      '    endpoint POST /things',
      '    arguments',
      '        tags := @request.body.tags',
      '        counts := @request.body.counts',
      '        label := @request.query.label',
      '        fallback := @request.query.fallback',
    ],
    async ({ url, panics }) => {
      const thing = (label: string): unknown => ({
        at: '2026-01-31T09:00:00.000Z',
        lasts: 'PT1H30M',
        size: 1,
        tags: ['a', 'b'],
        counts: { x: 1, __proto__x: 2 },
        inner: {},
        nested: [{ label }],
      });
      const body = { tags: ['a', 'b', 'a'], counts: { x: 1, __proto__x: 2 } };
      assert.deepEqual(await ask(url, 'POST', '/things', body), [200, thing('none')]);
      assert.deepEqual(await ask(url, 'POST', '/things?fallback=some', body), [200, thing('some')]);
      assert.deepEqual(await ask(url, 'POST', '/things?label=a%20b+c&fallback=some', body), [200, thing('a b c')]);
      assert.equal(panics.length, 0);
    },
  );
});

test('leaves the empty slots of an array out of a reply', async () => {
  await serving(
    [
      'action Some(): [TEXT]',
      '    body',
      '        letters := ["a", "b", "c"]',
      '        delete letters[1]',
      '        letters[5] := "f"',
      '        return letters',
      'trigger Some on HttpRequest',
      '    endpoint GET /some',
      'action None(): [TEXT]',
      '    body',
      '        letters := ["a"]',
      '        delete letters[0]',
      '        return letters',
      'trigger None on HttpRequest',
      '    endpoint GET /none',
    ],
    async ({ url }) => {
      assert.deepEqual(await ask(url, 'GET', '/some'), [200, ['a', 'c', 'f']]);
      assert.deepEqual(await ask(url, 'GET', '/none'), [200, []]);
    },
  );
});

/** An endpoint whose reply is its action's name and parameters. */
const named = (name: string, path: string, parameters: string[] = [], method = 'GET'): string[] => [
  `action ${name}(${parameters.map((parameter) => `${parameter}: TEXT`).join(', ')}): TEXT`,
  '    body',
  `        return "${[name, ...parameters.map((parameter) => `\${${parameter}}`)].join(' ')}"`,
  `trigger ${name} on HttpRequest`,
  `    endpoint ${method} ${path}`,
  ...(parameters.length === 0 ? [] : ['    arguments', ...parameters.map((parameter) => `        ${parameter} := @request.path.${parameter}`)]),
];

test('chooses the most specific trigger for a path', async () => {
  const lines = [
    ...named('One', '/invoices/{id}', ['id']),
    ...named('Latest', '/invoices/latest'),
    ...named('Slash', '/invoices/'),
    ...named('Root', '/'),
    ...named('Left', '/a/{x}/{y}', ['x', 'y']),
    ...named('Middle', '/a/b/{y}', ['y']),
    ...named('Right', '/a/{x}/c', ['x']),
    ...named('Remove', '/invoices/{id}', ['id'], 'DELETE'),
  ];
  await serving(lines, async ({ url }) => {
    const get = (path: string): Promise<[number, unknown]> => ask(url, 'GET', path);
    assert.deepEqual(await get('/invoices/latest'), [200, 'Latest']);
    assert.deepEqual(await get('/invoices/7'), [200, 'One 7']);
    assert.deepEqual(await get('/invoices/a%2Fb%20c'), [200, 'One a/b c']);
    assert.deepEqual(await get('/invoices/'), [200, 'Slash']);
    assert.deepEqual(await get('/'), [200, 'Root']);
    assert.deepEqual(await get('/a/b/c'), [200, 'Middle c']);
    assert.deepEqual(await get('/a/x/c'), [200, 'Right x']);
    assert.deepEqual(await get('/a/x/y'), [200, 'Left x y']);
    assert.deepEqual(await get('/invoices'), [404, { error: 'NotFound' }]);
    assert.deepEqual(await get('/invoices/7/'), [404, { error: 'NotFound' }]);
    assert.deepEqual(await get('/a//c'), [404, { error: 'NotFound' }]);
    assert.deepEqual(await get('/invoices/%ff'), [400, { error: 'BadRequest', problems: ["its path isn't valid"] }]);

    const refused = await fetch(`${url}/invoices/7`, { method: 'PUT' });
    assert.equal(refused.status, 405);
    assert.equal(refused.headers.get('allow'), 'GET, HEAD, DELETE');
    assert.deepEqual(await refused.json(), { error: 'MethodNotAllowed' });

    const head = await fetch(`${url}/invoices/latest`, { method: 'HEAD' });
    assert.deepEqual([head.status, head.headers.get('content-length'), await head.text()], [200, '8', '']);
  });
});

test('replies with an error that its trigger lists, and hides any other', async () => {
  await serving(
    [
      'model Reason',
      '    domain: TEXT',
      'error NotAllowed',
      '    data Reason',
      'error Private',
      '    data Reason',
      'action Try(kind: TEXT): TEXT? raises NotAllowed, Private',
      '    body',
      '        if kind == "listed"',
      '            raise NotAllowed(domain := "example.com")',
      '        if kind == "private"',
      '            raise Private(domain := "secret.example")',
      '        if kind == "panic"',
      '            assert kind == ""',
      '        if kind == "empty"',
      '            return NOTHING',
      '        return kind',
      'trigger Try on HttpRequest',
      '    endpoint GET /try/{kind}',
      '    responseHeaders {',
      '        "x-kind" := @result,',
      '    }',
      '    arguments',
      '        kind := @request.path.kind',
      '    errors',
      '        NotAllowed := 422',
      'trigger Try on HttpRequest',
      '    endpoint GET /locked/{kind}',
      '    auth',
      '        @request.path.kind == "open"',
      '    arguments',
      '        kind := @request.path.kind',
    ],
    async ({ url, panics }) => {
      const get = (path: string): Promise<[number, unknown]> => ask(url, 'GET', path);
      assert.deepEqual(await get('/try/ok'), [200, 'ok']);
      assert.deepEqual(await get('/try/listed'), [422, { error: 'NotAllowed', data: { domain: 'example.com' } }]);
      assert.deepEqual(await get('/try/empty'), [404, { error: 'NotFound' }]);
      assert.equal(panics.length, 0);

      const internal = [500, { error: 'InternalError' }];
      assert.deepEqual(await get('/try/private'), internal);
      assert.match(panics[0]?.message ?? '', /Private/);
      assert.deepEqual(await get('/try/panic'), internal);
      assert.match(panics[1]?.message ?? '', /assertion failed/);
      assert.ok(panics[1]?.position !== undefined);
      // A header can't hold a line break.
      assert.deepEqual(await get('/try/a%0Ab'), internal);
      assert.match(panics[2]?.message ?? '', /x-kind/);

      assert.deepEqual(await get('/locked/open'), [200, 'open']);
      assert.deepEqual(await get('/locked/shut'), [401, { error: 'Unauthorized' }]);
      assert.deepEqual(await get('/try/ok'), [200, 'ok']);
      assert.equal(panics.length, 3);
    },
  );
});

test('gives overlapping requests their own built-in values, and waits for them when it stops', async () => {
  const lines = [
    'model ThingRecord',
    '    name: TEXT',
    'entity Thing',
    '    affinity Main',
    '    models',
    '        ThingRecord',
    '    expose',
    '        @all',
    'action Look(name: TEXT): NUMBER',
    '    body',
    '        found := pageOf Thing where name == name size 1',
    '        return found.total',
    'trigger Look on HttpRequest',
    '    endpoint GET /{name}',
    '    body {',
    '        found := @result,',
    '        path := @request.path.name,',
    '    }',
    '    arguments',
    '        name := @request.path.name',
  ];
  await serving(lines, async ({ url, store, stop }) => {
    assert.ok(store !== undefined);
    // Hold each query until the test lets it go.
    const held: { name: unknown; release: () => void }[] = [];
    let arrived: () => void = () => undefined;
    store.find = (async ({ where }: Query) => {
      await new Promise<void>((resolve) => {
        held.push({ name: where?.op === '=' ? where.value : undefined, release: resolve });
        arrived();
      });
      return { entities: [], total: 0 };
    }) as unknown as MemoryStore['find'];
    const begin = async (path: string): Promise<{ reply: Promise<[number, unknown]>; release: () => void }> => {
      const arrival = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      const reply = ask(url, 'GET', path);
      await arrival;
      const query = held.at(-1);
      assert.ok(query !== undefined);
      assert.equal(query.name, path.slice(1));
      return { reply, release: query.release };
    };

    const [a, b] = [await begin('/a'), await begin('/b')];
    b.release();
    assert.deepEqual(await b.reply, [200, { found: 0, path: 'b' }]);
    a.release();
    assert.deepEqual(await a.reply, [200, { found: 0, path: 'a' }]);

    const last = await begin('/c');
    const stopped = stop();
    await assert.rejects(fetch(`${url}/d`));
    assert.equal(store.closed, false);
    last.release();
    assert.deepEqual(await last.reply, [200, { found: 0, path: 'c' }]);
    assert.equal(await stopped, 0);
  });
});

test('stops when a client has gone away, or has an idle connection', async () => {
  await serving(named('Root', '/'), async ({ url, stop }) => {
    const { port } = new URL(url);
    const idle = connect(Number(port), '127.0.0.1');
    await once(idle, 'connect');
    const partial = httpRequest(`${url}/`, { method: 'GET' });
    partial.on('error', () => undefined);
    partial.end();
    partial.destroy();
    assert.equal(await stop(), 0);
    idle.destroy();
  });
});

test('does not listen if a Start trigger gives a code that is not 0', async () => {
  const { entry } = written([...named('Root', '/'), 'action Begin(): NUMBER', '    body', '        return 3', 'trigger Begin on Start']);
  const result = compile(entry);
  assert.ok('program' in result);
  let listened = false;
  const code = await run(result.program, { root: result.root, serve: { port: 0, onListening: () => (listened = true) } });
  assert.deepEqual([code, listened], [3, false]);
});

test('says when it cannot listen, and closes its stores', async () => {
  const other = createServer();
  other.listen(0, '127.0.0.1');
  await once(other, 'listening');
  const { port } = other.address() as AddressInfo;
  const { entry, name } = written([...TODOS, ...named('Root', '/')]);
  const result = compile(entry);
  assert.ok('program' in result);
  // Close the other server whatever happens, or the tests would never end.
  other.unref();
  await assert.rejects(run(result.program, { root: result.root, serve: { port } }), { message: `can't listen on 127.0.0.1:${String(port)}: something else is using that port` });
  assert.equal(opened.get(name)?.closed, true);
  other.close();
});

const children: ChildProcess[] = [];

// A test that fails must not leave its server running.
after(() => {
  for (const child of children) {
    child.kill('SIGKILL');
  }
});

/** Run `cant run` as its own process, until it is listening. */
async function command(lines: string[], args: string[], env: Record<string, string> = {}): Promise<{ url: string; signal: (name: NodeJS.Signals) => void; exit: Promise<number | null>; stderr: () => string }> {
  const child = spawn(process.execPath, [cli, 'run', written(lines).entry, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
  children.push(child);
  const exit = once(child, 'exit').then(([code]) => code as number | null);
  let stderr = '';
  const url = await new Promise<string>((resolve, reject) => {
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      const listening = /^Listening on (\S+)\n/m.exec(stderr);
      if (listening?.[1] !== undefined) {
        resolve(listening[1]);
      }
    });
    void exit.then((code) => {
      reject(new Error(`exited with ${String(code)}: ${stderr}`));
    });
  });
  return { url, signal: (name) => child.kill(name), exit, stderr: () => stderr };
}

test('cant run serves until it is told to stop', async () => {
  const lines = [
    ...named('Root', '/'),
    'action Fail(): TEXT',
    '    body',
    '        assert 1 == 2',
    '        return "never"',
    'trigger Fail on HttpRequest',
    '    endpoint GET /fail',
  ];
  const { url, signal, exit, stderr } = await command(lines, ['--port', '0']);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.deepEqual(await ask(url, 'GET', '/'), [200, 'Root']);
  assert.deepEqual(await ask(url, 'GET', '/fail'), [500, { error: 'InternalError' }]);
  signal('SIGTERM');
  assert.equal(await exit, 0);
  assert.match(stderr(), /main\.cant:\d+:9: panic: assertion failed/);
  assert.match(stderr(), /assert 1 == 2/);
});

test('cant run stops at once on a second signal', async () => {
  const lines = [
    'action Say(text: TEXT): TEXT',
    '    body',
    '        return text',
    'trigger Say on HttpRequest',
    '    endpoint POST /',
    '    arguments',
    '        text := @request.body.text',
  ];
  const { url, signal, exit } = await command(lines, ['--host', '127.0.0.1'], { PORT: '0' });
  const port = Number(new URL(url).port);
  // A request whose body never comes. The server asks for the body once the request has started.
  const client = connect(port, '127.0.0.1');
  client.on('error', () => undefined);
  client.write('POST / HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 10\r\nExpect: 100-continue\r\n\r\n');
  const [continued] = (await once(client, 'data')) as [Buffer];
  assert.match(continued.toString('utf8'), /^HTTP\/1\.1 100/);

  signal('SIGINT');
  // It has seen the signal once it accepts no more connections.
  let accepting = true;
  while (accepting) {
    const probe = connect(port, '127.0.0.1');
    accepting = await new Promise<boolean>((resolve) => {
      probe.once('connect', () => {
        resolve(true);
      });
      probe.once('error', () => {
        resolve(false);
      });
    });
    probe.destroy();
  }
  assert.equal(client.closed, false);
  signal('SIGINT');
  assert.equal(await exit, 130);
  client.destroy();
});

test('cant run refuses a port that is not one', async () => {
  await assert.rejects(command(named('Root', '/'), ['--port', '70000']), /whole number from 0 to 65535/);
  await assert.rejects(command(named('Root', '/'), [], { PORT: 'web' }), /PORT environment variable/);
});
