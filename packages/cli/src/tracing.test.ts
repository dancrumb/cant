import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { suite, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { serviceName, startTracing, wantsTraces } from './tracing.ts';

/** How `cant run` starts and stops OpenTelemetry (docs/adr/0056-opentelemetry-traces.md). */

const cli = join(dirname(fileURLToPath(import.meta.url)), 'cli.js');

/** The environment without anything that the tests' own environment says about traces. */
const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('OTEL_')));

const program = (...lines: string[]): string => {
  const entry = join(mkdtempSync(join(tmpdir(), 'cant-tracing-')), 'greet.cant');
  writeFileSync(entry, [...lines, ''].join('\n'));
  return entry;
};

const GREET = ['import IO', 'action Main(): NUMBER raises IO::StreamError', '    body', '        IO::write("hello")', '        return 3', 'trigger Main on Start'];

const cant = async (env: Record<string, string>, ...args: string[]): Promise<{ status: number | null; stdout: string; stderr: string; took: number }> => {
  const started = performance.now();
  const child = spawn(process.execPath, [cli, ...args], { env: { ...clean, ...env } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const [status] = (await once(child, 'close')) as [number | null];
  return { status, stdout, stderr, took: performance.now() - started };
};

interface Exported {
  resourceSpans: { resource: { attributes: { key: string; value: { stringValue?: string } }[] }; scopeSpans: { spans: { name: string }[] }[] }[];
}

/** Use a collector, which answers each export with a status, or never does. */
const collecting = async (status: number | undefined, use: (env: Record<string, string>, received: { url: string; body: Exported }[]) => Promise<void>): Promise<void> => {
  const received: { url: string; body: Exported }[] = [];
  const server = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk: Buffer) => (text += chunk.toString()));
    request.on('end', () => {
      received.push({ url: request.url ?? '', body: JSON.parse(text) as Exported });
      if (status !== undefined) {
        response.writeHead(status, { 'Content-Type': 'application/json' }).end('{}');
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    await use({ OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${String(port)}`, OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json' }, received);
  } finally {
    server.closeAllConnections();
    server.close();
  }
};

test('the standard variables turn traces on and off', () => {
  assert.equal(wantsTraces({}), false);
  assert.equal(wantsTraces({ OTEL_TRACES_EXPORTER: '', OTEL_EXPORTER_OTLP_ENDPOINT: ' ' }), false);
  assert.equal(wantsTraces({ OTEL_SERVICE_NAME: 'x', OTEL_METRICS_EXPORTER: 'otlp' }), false);
  for (const name of ['OTEL_TRACES_EXPORTER', 'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', 'OTEL_CONFIG_FILE']) {
    assert.equal(wantsTraces({ [name]: 'x' }), true, name);
    assert.equal(wantsTraces({ [name]: 'x', OTEL_SDK_DISABLED: 'True' }), false, name);
  }
  assert.equal(wantsTraces({ OTEL_TRACES_EXPORTER: 'None', OTEL_EXPORTER_OTLP_ENDPOINT: 'x' }), false);
});

test('a service is named after its program, unless it is given a name', () => {
  assert.equal(serviceName('/a/todo.cant', {}), 'todo');
  assert.equal(serviceName('/a/todo.compiled.json', {}), 'todo');
  assert.equal(serviceName('/a/app.json', {}), 'app');
  assert.equal(serviceName('/a/todo.cant', { OTEL_SERVICE_NAME: 'x' }), undefined);
  assert.equal(serviceName('/a/todo.cant', { OTEL_RESOURCE_ATTRIBUTES: 'a=b, service.name=x' }), undefined);
  assert.equal(serviceName('/a/todo.cant', { OTEL_RESOURCE_ATTRIBUTES: 'service.namespace=x' }), 'todo');
});

test("without the SDK, it warns and carries on", (t) => {
  const error = t.mock.method(console, 'error', () => undefined);
  process.env.OTEL_TRACES_EXPORTER = 'otlp';
  try {
    assert.equal(startTracing('/a/todo.cant', tmpdir(), [join(tmpdir(), 'package.json')]), undefined);
  } finally {
    delete process.env.OTEL_TRACES_EXPORTER;
  }
  assert.match(String(error.mock.calls[0]?.arguments[0]), /^warning: .*@opentelemetry\/sdk-node isn't installed/);
});

void suite('cant run', { concurrency: true }, () => {
  test('sends its traces before it exits', async () => {
    await collecting(200, async (env, received) => {
      const { status, stdout, stderr } = await cant(env, 'run', program(...GREET));
      assert.deepEqual({ status, stderr }, { status: 3, stderr: '' });
      assert.match(stdout, /^hello$/);
      assert.deepEqual(received.map(({ url }) => url), ['/v1/traces']);
      const [resource] = received[0]?.body.resourceSpans ?? [];
      assert.deepEqual(resource?.scopeSpans.flatMap(({ spans }) => spans.map(({ name }) => name)), ['Start Main']);
      const attributes = new Map(resource.resource.attributes.map(({ key, value }) => [key, value.stringValue]));
      assert.equal(attributes.get('service.name'), 'greet');
      assert.deepEqual([...attributes.keys()].filter((key) => !/^(?:service|telemetry)\./.test(key)), []);
    });
  });

  test('records nothing unless it is asked to', async () => {
    await collecting(200, async (env, received) => {
      assert.equal((await cant({ ...env, OTEL_TRACES_EXPORTER: 'none' }, 'run', program(...GREET))).status, 3);
      assert.deepEqual(received, []);
    });
  });

  test('takes a name and attributes from the environment', async () => {
    await collecting(200, async (env, received) => {
      await cant({ ...env, OTEL_SERVICE_NAME: 'named', OTEL_RESOURCE_ATTRIBUTES: 'team=core' }, 'run', program(...GREET));
      const attributes = new Map(received[0]?.body.resourceSpans[0]?.resource.attributes.map(({ key, value }) => [key, value.stringValue]));
      assert.deepEqual([attributes.get('service.name'), attributes.get('team')], ['named', 'core']);
    });
  });

  for (const [what, status] of [['never answers', undefined], ['is unavailable', 503]] as const) {
    test(`exits in time, with the same code and output, when a collector ${what}`, async () => {
      await collecting(status, async (env) => {
        const ran = await cant({ ...env, OTEL_EXPORTER_OTLP_HEADERS: 'authorization=hunter2' }, 'run', program(...GREET));
        assert.equal(ran.status, 3);
        assert.match(ran.stdout, /^hello$/);
        assert.match(ran.stderr, /warning: some traces couldn't be sent\./);
        assert.doesNotMatch(ran.stderr, /hunter2/);
        assert.ok(ran.took < 8000, `took ${String(ran.took)} ms`);
      });
    });
  }

  test('loses nothing it wrote when it gives up on a collector', async () => {
    await collecting(undefined, async (env) => {
      const lines = GREET.map((line) => line.replace('hello', 'x'.repeat(500_000)));
      assert.equal((await cant(env, 'run', program(...lines))).stdout.length, 500_000);
    });
  });

  test('a server sends its traces when it is told to stop', { skip: process.platform === 'win32' }, async () => {
    await collecting(200, async (env, received) => {
      const file = program('action Hi(): TEXT', '    body', '        return "hi"', 'trigger Hi on HttpRequest', '    endpoint GET /hi');
      const child = spawn(process.execPath, [cli, 'run', file, '--port', '0'], { env: { ...clean, ...env } });
      const [listening] = (await once(child.stderr, 'data')) as [Buffer];
      assert.equal((await fetch(`${/http:\S+/.exec(listening.toString())?.[0] ?? ''}/hi`)).status, 200);
      child.kill('SIGTERM');
      assert.deepEqual(await once(child, 'close'), [0, null]);
      assert.deepEqual(received.flatMap(({ body }) => body.resourceSpans.flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans.map(({ name }) => name)))), ['GET /hi']);
    });
  });

  test('a mistake in the configuration is only a warning', async () => {
    const { status, stdout, stderr } = await cant({ OTEL_TRACES_EXPORTER: 'nonsense' }, 'run', program(...GREET));
    assert.equal(status, 3);
    assert.match(stdout, /^hello$/);
    assert.match(stderr, /nonsense[^]*warning: no traces are recorded/);
  });

  test('cant test records nothing', async () => {
    await collecting(200, async (env, received) => {
      const file = program('action One(): NUMBER', '    body', '        return 1', 'trigger One on TestCase', '    parameters', '        name := "one"', '    assertions', '        @result == 1, "it is 1"');
      assert.equal((await cant(env, 'test', file)).status, 0);
      assert.deepEqual(received, []);
    });
  });
});
