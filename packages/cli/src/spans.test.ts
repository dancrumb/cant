import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { beforeEach, test } from 'node:test';
import { compile } from '@dancrumb/cant-compiler';
import { run, runTests } from '@dancrumb/cant-interpreter';
import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { startNodeSdk } from '@opentelemetry/sdk-node';
import { InMemorySpanExporter, SimpleSpanProcessor, type ReadableSpan } from '@opentelemetry/sdk-trace';

/** The spans that the interpreter makes (docs/adr/0056-opentelemetry-traces.md). */

const exporter = new InMemorySpanExporter();
startNodeSdk({ logLevel: 'none', spanProcessors: [new SimpleSpanProcessor({ exporter })], metricReaders: [], logRecordProcessors: [], resourceDetectors: [] });
beforeEach(() => {
  exporter.reset();
});

/** A store that keeps one kind of entity, and fails when a title asks it to. */
const STORE = `
import { trace } from ${JSON.stringify(import.meta.resolve('@opentelemetry/api'))};
export const active = [];
globalThis.activeInStore = active;
export const Main = () => {
  const held = new Map();
  return {
    async getOne({ id }) { await null; active.push(trace.getActiveSpan()?.spanContext().spanId); const contents = held.get(id); return contents && { id, contents }; },
    find() { return { entities: [...held].map(([id, contents]) => ({ id, contents })), total: held.size }; },
    create(entity, contents) {
      if (contents.title === 'throw') throw new TypeError('SENSITIVE store message');
      if (contents.title === 'wrong') return { id: 5 };
      if (contents.title === 'duplicate') return 'duplicate';
      const id = 'SENSITIVE-id-' + (held.size + 1);
      held.set(id, contents);
      return { id };
    },
    update({ id }, { set }) { Object.assign(held.get(id), set); return 'updated'; },
    delete({ id }) { return held.delete(id) ? 'deleted' : 'missing'; },
  };
};
`;

const TODOS = [
  'import cant::Errors',
  'dataStore Main from "./store.mjs"',
  'model TodoRecord',
  '    title: TEXT',
  'entity Todo',
  '    affinity Main',
  '    identity title',
  '    models',
  '        TodoRecord',
  '    expose',
  '        @all',
  'error Refused',
  'action Create(title: TEXT): Todo raises Errors::Duplicate, Refused',
  '    body',
  '        assert title != "panic", "SENSITIVE ${title}"',
  '        if title == "refuse"',
  '            raise Refused()',
  '        return create Todo(title := title)',
  'trigger Create on HttpRequest',
  '    endpoint POST /todos',
  '    statusCode 201',
  '    arguments',
  '        title := @request.body.title',
  '    errors',
  '        Errors::Duplicate := 409',
  'action List(search?: TEXT): PAGE(Todo)',
  '    body',
  '        return pageOf Todo size 10',
  'trigger List on HttpRequest',
  '    endpoint GET /todos',
  '    arguments',
  '        search := @request.query.search',
  'action Rename(todo: Todo, title: TEXT): Todo raises Errors::NotFound, Errors::Duplicate',
  '    body',
  '        todo.title := title',
  '        update todo',
  '        return todo',
  'trigger Rename on HttpRequest',
  '    endpoint PATCH /todos/{id}',
  '    arguments',
  '        todo := @request.path.id',
  '        title := @request.body.title',
];

const compiled = (lines: string[]): Extract<ReturnType<typeof compile>, { program: unknown }> => {
  const root = mkdtempSync(join(tmpdir(), 'cant-spans-'));
  writeFileSync(join(root, 'store.mjs'), STORE);
  const entry = join(root, 'main.cant');
  writeFileSync(entry, [...lines, ''].join('\n'));
  const result = compile(entry);
  assert.ok('program' in result, JSON.stringify(result));
  return result;
};

const streams = (): { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough } => ({ stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });

const serving = async (use: (url: string) => Promise<void>): Promise<void> => {
  const { program, root } = compiled(TODOS);
  const stopping = new AbortController();
  let finished: Promise<number> | undefined;
  const url = await new Promise<string>((resolve, reject) => {
    finished = run(program, { root, streams: streams(), serve: { port: 0, signal: stopping.signal, onListening: resolve }, onFailedRequest: () => undefined });
    finished.catch(reject);
  });
  try {
    await use(url);
  } finally {
    stopping.abort();
    await finished;
  }
};

const send = async (url: string, method: string, path: string, title?: string, headers: Record<string, string> = {}): Promise<{ status: number; text: string }> => {
  const response = await fetch(url + path, {
    method,
    headers: { ...(title !== undefined && { 'Content-Type': 'application/json' }), ...headers },
    ...(title !== undefined && { body: JSON.stringify({ title }) }),
  });
  return { status: response.status, text: await response.text() };
};

const spans = (): ReadableSpan[] => exporter.getFinishedSpans();
const failures = (): unknown[] => spans().map(({ name, status, attributes }) => [name, status.code === SpanStatusCode.ERROR, attributes['error.type']]);

test('a request has a span, with one for each call to a store', async () => {
  await serving(async (url) => {
    const { text } = await send(url, 'POST', '/todos', 'first');
    exporter.reset();
    const { '@id': id } = JSON.parse(text) as { '@id': string };
    const trace = '0af7651916cd43dd8448eb211c80319c';
    assert.equal((await send(url, 'PATCH', `/todos/${id}`, 'second', { traceparent: `00-${trace}-b7ad6b7169203331-01` })).status, 200);
  });
  const [load, update, request, ...others] = spans();
  assert.ok(load !== undefined && update !== undefined && request !== undefined);
  assert.deepEqual(others, []);
  assert.deepEqual([load.name, update.name, request.name], ['getOne Todo', 'update Todo', 'PATCH /todos/{id}']);
  assert.equal(request.kind, SpanKind.SERVER);
  assert.equal(request.parentSpanContext?.spanId, 'b7ad6b7169203331');
  assert.deepEqual(request.attributes, {
    'http.request.method': 'PATCH',
    'url.scheme': 'http',
    'http.route': '/todos/{id}',
    'url.path': '/todos/{id}',
    'cant.trigger.source': 'HttpRequest',
    'code.function.name': 'main.cant#Rename',
    'http.response.status_code': 200,
  });
  assert.equal(request.status.code, SpanStatusCode.UNSET);
  for (const call of [load, update]) {
    assert.equal(call.kind, SpanKind.CLIENT);
    assert.equal(call.parentSpanContext?.spanId, request.spanContext().spanId);
    assert.equal(call.spanContext().traceId, '0af7651916cd43dd8448eb211c80319c');
  }
  assert.deepEqual(update.attributes, {
    'db.system.name': 'cant.data_store',
    'db.operation.name': 'update',
    'db.collection.name': 'Todo',
    'cant.data_store.name': 'Main',
  });
  // The store's own code sees its call's span, even once it has waited for something.
  const { activeInStore } = globalThis as unknown as { activeInStore: string[] };
  assert.equal(activeInStore.at(-1), load.spanContext().spanId);
});

test('requests without a trace context each start a trace, even in a program that is run in a span', async () => {
  await trace.getTracer('test').startActiveSpan('around', async (around) => {
    await serving(async (url) => {
      await send(url, 'GET', '/todos');
      await send(url, 'GET', '/todos', undefined, { traceparent: 'nonsense' });
    });
    around.end();
  });
  const requests = spans().filter(({ kind }) => kind === SpanKind.SERVER);
  assert.deepEqual(requests.map(({ parentSpanContext }) => parentSpanContext), [undefined, undefined]);
  assert.equal(new Set(spans().map((span) => span.spanContext().traceId)).size, 3);
});

test("a caller that isn't keeping its trace has no spans", async () => {
  await serving(async (url) => {
    await send(url, 'GET', '/todos', undefined, { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00' });
  });
  assert.deepEqual(spans(), []);
});

test('a failure is an error, but a refusal is not', async () => {
  await serving(async (url) => {
    for (const title of ['panic', 'refuse', 'throw', 'wrong']) {
      assert.equal((await send(url, 'POST', '/todos', title)).status, 500);
    }
    assert.equal((await send(url, 'POST', '/todos', 'duplicate')).status, 409);
    assert.equal((await send(url, 'GET', '/SENSITIVE')).status, 404);
    assert.equal((await send(url, 'PUT', '/todos')).status, 405);
  });
  assert.deepEqual(failures(), [
    ['POST /todos', true, 'Panic'],
    ['POST /todos', true, 'main.cant#Refused'],
    ['create Todo', true, 'TypeError'],
    ['POST /todos', true, 'Panic'],
    ['create Todo', true, 'InvalidResult'],
    ['POST /todos', true, 'Panic'],
    ['create Todo', false, undefined],
    ['POST /todos', false, undefined],
    ['GET', false, undefined],
    ['PUT', false, undefined],
  ]);
  assert.ok(spans().every(({ status, events }) => status.message === undefined && events.length === 0));
});

test('a client that goes away is a failure, and has no status code', async () => {
  await serving(async (url) => {
    const socket = connect(Number(new URL(url).port), '127.0.0.1');
    await once(socket, 'connect');
    socket.write('POST /todos HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{');
    await new Promise((resolve) => setTimeout(resolve, 100));
    socket.destroy();
    await once(socket, 'close');
  });
  assert.deepEqual(failures(), [['POST /todos', true, 'disconnected']]);
  assert.equal(spans()[0]?.attributes['http.response.status_code'], undefined);
});

test("a method that isn't a standard one isn't recorded", async () => {
  await serving(async (url) => {
    await send(url, 'PROPFIND', '/todos');
  });
  const [request] = spans();
  assert.equal(request?.name, 'HTTP');
  assert.equal(request.attributes['http.request.method'], '_OTHER');
});

test('nothing that a request or a store holds is recorded', async () => {
  await serving(async (url) => {
    const headers = { 'User-Agent': 'SENSITIVE', Authorization: 'SENSITIVE', Cookie: 'a=SENSITIVE' };
    await send(url, 'POST', '/todos?a=SENSITIVE', 'SENSITIVE', headers);
    await send(url, 'GET', '/todos?search=SENSITIVE', undefined, headers);
    await send(url, 'PATCH', '/todos/SENSITIVE-id-1', 'SENSITIVE too', headers);
    await send(url, 'GET', '/SENSITIVE/x', undefined, headers);
    await send(url, 'POST', '/todos', 'panic', headers);
    await send(url, 'POST', '/todos', 'throw', headers);
  });
  assert.equal(spans().length, 11);
  const recorded = spans().map(({ name, attributes, status, events, links }) => ({ name, attributes, status, events, links }));
  assert.doesNotMatch(JSON.stringify(recorded), /SENSITIVE|127\.0\.0\.1/);
});

test('a Start trigger has a span, which fails with its exit code or panic', async () => {
  const start = (value: string): string[] => ['action Main(): NUMBER', '    body', `        return ${value}`, 'trigger Main on Start'];
  const { program, root } = compiled(start('0'));
  await run(program, { root, streams: streams() });
  const [span] = spans();
  assert.equal(span?.kind, SpanKind.INTERNAL);
  assert.deepEqual(span.attributes, { 'cant.trigger.source': 'Start', 'code.function.name': 'main.cant#Main' });
  const other = compiled(start('3'));
  await run(other.program, { root: other.root, streams: streams() });
  const broken = compiled(start('1.5'));
  await assert.rejects(run(broken.program, { root: broken.root, streams: streams() }));
  assert.deepEqual(failures(), [
    ['Start Main', false, undefined],
    ['Start Main', true, '3'],
    ['Start Main', true, 'Panic'],
  ]);
});

test('test cases have no spans, even when an SDK is registered', async () => {
  const { program } = compiled([...TODOS, 'trigger Create on TestCase', '    parameters', '        name := "creates"', '    arguments', '        title := "a"', '    assertions', '        true, "ran"']);
  let ran = 0;
  for await (const { failure } of runTests(program)) {
    assert.equal(failure, undefined);
    ran += 1;
  }
  assert.equal(ran, 1);
  assert.deepEqual(spans(), []);
});
