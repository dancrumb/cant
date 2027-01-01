import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compile } from '@dancrumb/cant-compiler';
import { openApi } from './openapi.ts';
import { DocumentChecker, type Document } from './openapi.test.helper.ts';

/** OpenAPI documents (docs/adr/0057-openapi-documents.md). http.test.ts checks its servers' replies against theirs too. */

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, 'cli.js');
const todo = join(here, '..', '..', '..', 'examples', 'todo');

const cant = (...args: string[]): { status: number | null; stdout: string; stderr: string } => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  return { status, stdout, stderr };
};

/** Write a program's modules, and give their directory. The first is its entry module. */
function written(modules: Record<string, string[]>): string {
  const root = mkdtempSync(join(tmpdir(), 'cant-openapi-'));
  for (const [name, lines] of Object.entries(modules)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), [...lines, ''].join('\n'));
  }
  return root;
}

/** The document for a program, whose first module is its entry. */
function described(modules: Record<string, string[]> | string[]): Document {
  const all = Array.isArray(modules) ? { 'main.cant': modules } : modules;
  const result = compile(join(written(all), Object.keys(all)[0] ?? ''));
  assert.ok('program' in result, 'diagnostics' in result ? result.diagnostics.map(({ message, position }) => `${String(position.start.line)}: ${message}`).join('\n') : '');
  return new DocumentChecker(openApi(result.program)).document;
}

const operation = (document: Document, method: string, path: string): Document['paths'][string][string] => {
  const found = document.paths[path]?.[method];
  assert.ok(found !== undefined, `${method} ${path} is in ${Object.keys(document.paths).join(', ')}`);
  return found;
};

const ok = ['    body', '        return "ok"'];

test('describes the todo example, and its replies fit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cant-openapi-'));
  cpSync(todo, root, { recursive: true, filter: (path) => !path.endsWith('.db') });
  const { status, stdout, stderr } = cant('generate', 'openapi', join(root, 'todo.cant'));
  assert.deepEqual([status, stderr], [0, '']);
  const checker = new DocumentChecker(stdout);
  const { document } = checker;
  assert.equal(document.openapi, '3.1.0');
  assert.deepEqual(document.info, { title: 'todo', version: '0.0.0' });
  assert.deepEqual(
    Object.entries(document.paths).flatMap(([path, operations]) =>
      Object.entries(operations).map(([method, { operationId, responses }]) => `${operationId} ${method} ${path} ${Object.keys(responses).join(' ')}`),
    ),
    [
      'CreateTodo post /todos 201 400 413 415 500 503',
      'ListTodos get /todos 200 400 500 503',
      'GetTodo get /todos/{id} 200 400 404 500 503',
      'UpdateTodo patch /todos/{id} 200 400 404 413 415 500 503',
      'DeleteTodo delete /todos/{id} 204 400 404 500 503',
    ],
  );
  assert.deepEqual(document.components.schemas.Todo, {
    type: 'object',
    properties: { '@id': { type: 'string' }, title: { type: 'string' }, notes: { type: 'string' }, status: { $ref: '#/components/schemas/Status' } },
    required: ['@id', 'title', 'status'],
  });

  const child = spawn(process.execPath, [cli, 'run', 'todo.cant', '--port', '0'], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] });
  const exit = once(child, 'exit');
  try {
    const url = await new Promise<string>((resolve, reject) => {
      let text = '';
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        text += chunk;
        const found = /Listening on (\S+)\n/.exec(text)?.[1];
        if (found !== undefined) {
          resolve(found);
        }
      });
      child.on('exit', () => {
        reject(new Error(text));
      });
    });
    const ask = async (method: string, path: string, body?: unknown, type = 'application/json'): Promise<number> => {
      const response = await fetch(`${url}${path}`, { method, ...(body !== undefined && { body: JSON.stringify(body), headers: { 'Content-Type': type } }) });
      const text = await response.text();
      checker.check({ method, path, body, status: response.status, reply: text === '' ? undefined : JSON.parse(text), headers: response.headers });
      return response.status;
    };
    assert.equal(await ask('POST', '/todos', { title: 'Buy milk', notes: 'Oat' }), 201);
    assert.equal(await ask('POST', '/todos', { title: 'Write docs' }), 201);
    assert.equal(await ask('POST', '/todos', { title: ' ' }), 400);
    assert.equal(await ask('POST', '/todos', { notes: 5 }), 400);
    assert.equal(await ask('POST', '/todos', { title: 'x' }, 'text/plain'), 415);
    assert.equal(await ask('POST', '/todos', { title: 'x'.repeat(1024 * 1024) }), 413);
    assert.equal(await ask('GET', '/todos'), 200);
    assert.equal(await ask('GET', '/todos?status=done'), 200);
    assert.equal(await ask('GET', '/todos?status=never'), 400);
    assert.equal(await ask('GET', '/todos/1'), 200);
    assert.equal(await ask('GET', '/todos/99'), 404);
    assert.equal(await ask('GET', '/todos/%FF'), 400);
    assert.equal(await ask('PATCH', '/todos/1', { status: 'done' }), 200);
    assert.equal(await ask('PATCH', '/todos/1', { status: 'never' }), 400);
    assert.equal(await ask('DELETE', '/todos/1'), 204);
  } finally {
    child.kill('SIGTERM');
    await exit;
  }
});

test('has a schema for each type, and one for each direction when they differ', () => {
  const { paths, components } = described([
    'enum Size',
    '    Small := 1',
    'model Inner',
    '    label?: TEXT := "none"',
    'model Plain',
    '    name: TEXT',
    '    more?: Plain',
    'model Thing',
    '    at: DATE_TIME',
    '    lasts: DURATION',
    '    size: Size',
    '    colour: enum("red", "blue")',
    '    tags: SET(TEXT)',
    '    counts: { NUMBER }',
    '    inner: [Inner]',
    '    plain: Plain',
    '    missing?: BOOLEAN',
    'action Echo(thing: Thing): Thing',
    '    body',
    '        return thing',
    'trigger Echo on HttpRequest',
    '    endpoint POST /things',
    '    arguments',
    '        thing := @request.body',
    'action Any(): { UNKNOWN }',
    '    body',
    '        return { a := 1 }',
    'trigger Any on HttpRequest',
    '    endpoint GET /any',
  ]);
  const any = operation({ paths, components } as Document, 'get', '/any').responses['200'];
  assert.deepEqual(any?.content?.['application/json']?.schema, { type: 'object', additionalProperties: {} });
  const { schemas } = components;
  const ref = (name: string): unknown => ({ $ref: `#/components/schemas/${name}` });
  assert.deepEqual(
    Object.keys(schemas).filter((name) => !name.endsWith('Error') && !/^(BadRequest|ContentTooLarge|ServiceUnavailable|UnsupportedMediaType)$/.test(name)),
    ['Inner', 'InnerInput', 'Plain', 'Size', 'Thing', 'ThingInput'],
  );
  assert.deepEqual(schemas.Inner, { type: 'object', properties: { label: { type: 'string' } }, required: ['label'] });
  assert.deepEqual(schemas.InnerInput, { type: 'object', properties: { label: { type: 'string', default: 'none' } } });
  assert.deepEqual(schemas.Plain, { type: 'object', properties: { name: { type: 'string' }, more: ref('Plain') }, required: ['name'] });
  assert.deepEqual(schemas.Size, { type: 'number', enum: [1] });
  const properties = schemas.Thing?.properties as Record<string, unknown>;
  assert.deepEqual(properties.size, ref('Size'));
  assert.deepEqual(properties.colour, { type: 'string', enum: ['red', 'blue'] });
  assert.deepEqual(properties.tags, { type: 'array', items: { type: 'string' } });
  assert.deepEqual(properties.counts, { type: 'object', additionalProperties: { type: 'number' } });
  assert.deepEqual(properties.inner, { type: 'array', items: ref('Inner') });
  assert.deepEqual((schemas.ThingInput?.properties as Record<string, unknown>).inner, { type: 'array', items: ref('InnerInput') });
  assert.deepEqual(schemas.Thing?.required, ['at', 'lasts', 'size', 'colour', 'tags', 'counts', 'inner', 'plain']);
});

test('reads dates and durations in requests as the interpreter does', () => {
  const source = ['model When', '    at: DATE_TIME', '    lasts: DURATION', 'action Set(when: When): VOID', '    body', '        return', 'trigger Set on HttpRequest', '    endpoint POST /', '    arguments', '        when := @request.body'];
  const result = compile(join(written({ 'main.cant': source }), 'main.cant'));
  assert.ok('program' in result);
  const checker = new DocumentChecker(openApi(result.program));
  const fits = (at: string, lasts: string): boolean => checker.problems(checker.document.components.schemas.When ?? false, { at, lasts }) === '';
  assert.ok(fits('2026-01-01T10:00:00Z', 'PT1H'));
  assert.ok(fits('2026-01-01T10:00:00.123+01:00', 'P1DT1.5S'));
  assert.ok(!fits('2026-01-01T10:00:00.1234Z', 'PT1H'));
  for (const lasts of ['P1W', '-PT1H', 'P', 'PT', 'P1DT']) {
    assert.ok(!fits('2026-01-01T10:00:00Z', lasts), lasts);
  }
  assert.deepEqual(operation(checker.document, 'post', '/').responses['204'], { description: 'No Content' });
});

test('gives a default only where it is the one constant that a value can have', () => {
  const document = described([
    'const limit := 4',
    'action Search(text?: TEXT := "all", size?: NUMBER := -limit, wide?: TEXT := text, other?: TEXT := "b", none?: TEXT): TEXT',
    ...ok,
    'trigger Search on HttpRequest',
    '    endpoint POST /search',
    '    arguments',
    '        text := @request.query.text',
    '        size := @request.body.size',
    '        wide := @request.query.wide',
    '        none := @request.query.none',
    'trigger Search on HttpRequest',
    '    endpoint GET /search',
    '    arguments',
    '        text := @request.query.q',
    '        other := @request.query.q',
  ]);
  const text = { type: 'string' };
  const query = (name: string, schema: unknown): unknown => ({ name, in: 'query', schema });
  const post = operation(document, 'post', '/search');
  assert.deepEqual(post.parameters, [query('text', { ...text, default: 'all' }), query('wide', text), query('none', text)]);
  assert.deepEqual(post.requestBody?.content['application/json']?.schema, { type: 'object', properties: { size: { type: 'number', default: -4 } } });
  assert.deepEqual(operation(document, 'get', '/search').parameters, [query('q', text)]);
});

test('describes enums in the path and query, with a default beside a reference', () => {
  const document = described([
    'enum Kind',
    '    Book := "book"',
    '    Film := "film"',
    'action Find(kind: Kind, other?: Kind := Kind.Film, third: Kind): TEXT',
    ...ok,
    'trigger Find on HttpRequest',
    '    endpoint GET /{kind}',
    '    arguments',
    '        kind := @request.path.kind',
    '        other := @request.query.other',
    '        third := @request.query.third orElse "book"',
  ]);
  const kind = { $ref: '#/components/schemas/Kind' };
  assert.deepEqual(operation(document, 'get', '/{kind}').parameters, [
    { name: 'kind', in: 'path', required: true, schema: kind },
    { name: 'other', in: 'query', schema: { ...kind, default: 'film' } },
    { name: 'third', in: 'query', schema: kind },
  ]);
});

test('describes all of the query', () => {
  const document = described([
    'action Count(all: { TEXT }): TEXT',
    ...ok,
    'trigger Count on HttpRequest',
    '    endpoint GET /count',
    '    arguments',
    '        all := @request.query',
  ]);
  const [parameter] = operation(document, 'get', '/count').parameters ?? [];
  assert.deepEqual(parameter?.schema, { type: 'object', additionalProperties: { type: 'string' } });
});

test('joins paths that differ only in names, and keeps operation ids unique', () => {
  const document = described([
    'action Use(id: TEXT): TEXT',
    ...ok,
    'action Both(a: TEXT, b: TEXT): TEXT',
    ...ok,
    'trigger Use on HttpRequest',
    '    endpoint GET /things/{id}',
    '    arguments',
    '        id := @request.path.id',
    'trigger Use on HttpRequest',
    '    endpoint DELETE /things/{thing}',
    '    arguments',
    '        id := @request.path.thing',
    'trigger Both on HttpRequest',
    '    endpoint GET /a%20b/{x}/{y}/',
    '    arguments',
    '        a := @request.path.x',
    '        b := @request.path.y',
  ]);
  assert.deepEqual(Object.keys(document.paths), ['/things/{id}', '/a%20b/{x}/{y}/']);
  const remove = operation(document, 'delete', '/things/{id}');
  assert.equal(remove.operationId, 'Use_DELETE_things_thing');
  assert.deepEqual(remove.parameters?.map(({ name }) => name), ['id']);
  assert.equal(operation(document, 'get', '/things/{id}').operationId, 'Use');
});

test('describes each kind of reply', () => {
  const document = described([
    'import cant::Errors',
    'error Refused',
    '    data',
    '        why: TEXT',
    '        code?: NUMBER',
    'error Gone',
    'action Get(name: TEXT): TEXT? raises Refused, Gone, Errors::NotFound',
    '    body',
    '        return NOTHING',
    'trigger Get on HttpRequest',
    '    endpoint GET /{name}',
    '    statusCode 203',
    '    auth',
    '        @subject is @defined',
    '    body {',
    '        name := @result,',
    '        asked := @request.query.asked,',
    '        inner := { at := @now },',
    '    }',
    '    responseHeaders {',
    '        "x-name" := @result,',
    '    }',
    '    arguments',
    '        name := @request.path.name',
    '    errors',
    '        Refused := 422',
    '        Gone := 404',
    '        Errors::NotFound := 404',
  ]);
  const { responses, parameters } = operation(document, 'get', '/{name}');
  const ref = (name: string): unknown => ({ $ref: `#/components/schemas/${name}` });
  assert.deepEqual(Object.keys(responses), ['203', '400', '401', '404', '422', '500', '503']);
  const sent = responses['203']?.content?.['application/json']?.schema as Record<string, unknown> | undefined;
  assert.deepEqual(responses['203']?.headers, { 'x-name': { required: true, schema: { type: 'string' } } });
  assert.deepEqual(sent?.required, ['name', 'inner']);
  assert.deepEqual(responses['404'], { description: 'Not Found', content: { 'application/json': { schema: { anyOf: [ref('NotFound'), ref('Gone')] } } } });
  assert.deepEqual(responses['422'], { description: 'Unprocessable Content', content: { 'application/json': { schema: ref('Refused') } } });
  assert.deepEqual(document.components.schemas.Refused, {
    type: 'object',
    properties: {
      error: { const: 'Refused' },
      data: { type: 'object', properties: { why: { type: 'string' }, code: { type: 'number' } }, required: ['why'] },
    },
    required: ['error', 'data'],
  });
  assert.deepEqual(parameters?.map(({ name }) => name), ['name', 'asked']);
});

test('gives names that clash their modules', () => {
  const address = (field: string): string[] => ['export model Address', `    ${field}: TEXT`];
  const document = described({
    'main.cant': [
      'import "./lib/crm.cant" into crm',
      ...address('street'),
      'model BadRequest',
      '    text: TEXT',
      'action Send(from: Address, to: crm::Address, bad: BadRequest): TEXT',
      ...ok,
      'trigger Send on HttpRequest',
      '    endpoint POST /',
      '    arguments',
      '        from := @request.body.from',
      '        to := @request.body.to',
      '        bad := @request.body.bad',
    ],
    'lib/crm.cant': address('city'),
  });
  const names = Object.keys(document.components.schemas);
  for (const name of ['main.Address', 'lib.crm.Address', 'main.BadRequest', 'BadRequest']) {
    assert.ok(names.includes(name), `${name} is in ${names.join(', ')}`);
  }
  assert.ok(!names.includes('Address'));
});

test('cant generate openapi writes the same document from either input, to either output', () => {
  const root = written({ 'api.cant': ['action Hi(): TEXT', ...ok, 'trigger Hi on HttpRequest', '    endpoint GET /hi'] });
  const entry = join(root, 'api.cant');
  const compiled = join(root, 'api.compiled.json');
  assert.equal(cant('build', entry, '-o', compiled).status, 0);
  const first = cant('generate', 'openapi', entry);
  assert.equal(first.stderr, '');
  assert.equal(cant('generate', 'openapi', compiled).stdout, first.stdout);

  const output = join(root, 'out', 'openapi.json');
  const { status, stdout, stderr } = cant('generate', 'openapi', entry, '-o', output, '--title', 'My API', '--api-version', '1.2.0');
  assert.deepEqual([status, stdout], [0, '']);
  assert.match(stderr, /^Wrote .*openapi\.json\.\n$/);
  assert.deepEqual((JSON.parse(readFileSync(output, 'utf8')) as Document).info, { title: 'My API', version: '1.2.0' });
});

test('cant generate openapi says why it cannot, and leaves the output alone', () => {
  const root = written({
    'wrong.cant': ['action Hi(): TEXT', '    body', '        return 5', 'trigger Hi on HttpRequest', '    endpoint GET /hi'],
    'none.cant': ['action Hi(): VOID', '    body', '        return', 'trigger Hi on Start'],
    'old.json': ['{"format":1,"triggers":[]}'],
    'broken.json': ['{'],
  });
  const output = join(root, 'openapi.json');
  writeFileSync(output, 'kept');
  const fails = (file: string, status: number, message: RegExp): void => {
    const result = cant('generate', 'openapi', join(root, file), '-o', output);
    assert.equal(result.status, status, file);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
    assert.equal(readFileSync(output, 'utf8'), 'kept');
  };
  fails('wrong.cant', 1, /1 problem found/);
  fails('none.cant', 1, /no HttpRequest triggers/);
  fails('old.json', 1, /Build it again/);
  fails('broken.json', 1, /error: /);
  fails('missing.cant', 2, /./);
  fails('missing.json', 2, /can't read the file/);
  assert.ok(!existsSync(join(root, 'none.compiled.json')));
});
