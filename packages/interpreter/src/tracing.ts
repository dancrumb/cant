import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { context, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type Attributes, type Span, type Tracer } from '@opentelemetry/api';
import type { CompiledHttp, CompiledTrigger } from '@dancrumb/cant-shared';
import { nameOf, Panic, UnhandledError } from './runtime.ts';

/**
 * The spans of a running program (docs/adr/0056-opentelemetry-traces.md). They are made with
 * OpenTelemetry's API, which does nothing unless an SDK is registered with it. Apart from a
 * request's method and status, everything in them comes from the program's source: nothing here
 * may record a value that a client sends, a store holds or the program works out, which includes
 * the message of anything thrown.
 */

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };

/**
 * It is looked up each time, since one made before an SDK is registered never records anything if
 * the SDK uses another copy of the API, such as its CommonJS build.
 */
const tracer = (): Tracer => trace.getTracer('@dancrumb/cant-interpreter', version);

/**
 * Whether an SDK is registered where the interpreter can see it. One registered with an older
 * copy of OpenTelemetry's API than the interpreter's can't be seen, and records nothing.
 */
export function isTraced(): boolean {
  // Until an SDK is registered, the API gives a stand-in, which has no tracer to hand over to.
  const provider = trace.getTracerProvider() as { getDelegateTracer?: (name: string) => Tracer | undefined };
  return provider.getDelegateTracer === undefined || provider.getDelegateTracer('@dancrumb/cant-interpreter') !== undefined;
}

/** A span's `error.type` for what stopped a trigger. */
export const failureOf = (caught: unknown): string => (caught instanceof UnhandledError ? caught.error : 'Panic');

function fail(span: Span, type: string): void {
  // The status has no description, since what was thrown can hold any value in its message.
  span.setStatus({ code: SpanStatusCode.ERROR });
  span.setAttribute('error.type', type);
}

const triggerAttributes = ({ source, action }: CompiledTrigger): Attributes => ({ 'cant.trigger.source': source, 'code.function.name': action });

/** Run a `Start` trigger, which gives its exit code, in a span. */
export function inStartSpan(trigger: CompiledTrigger, start: () => Promise<number>): Promise<number> {
  return tracer().startActiveSpan(`${trigger.source} ${nameOf(trigger.action)}`, { attributes: triggerAttributes(trigger) }, async (span) => {
    try {
      const code = await start();
      if (code !== 0) {
        fail(span, String(code));
      }
      return code;
    } catch (caught) {
      fail(span, failureOf(caught));
      throw caught;
    } finally {
      span.end();
    }
  });
}

/** The methods that OpenTelemetry's conventions know. Any other is `_OTHER`, so that clients can't make up names. */
const METHODS = new Set(['CONNECT', 'DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT', 'QUERY', 'TRACE']);

/** A trigger's path, as it is written, such as `/todos/{id}`. */
const routeOf = ({ segments, trailingSlash }: CompiledHttp): string =>
  `/${segments.map((segment) => ('parameter' in segment ? `{${segment.parameter}}` : segment.text)).join('/')}${trailingSlash ? '/' : ''}`;

/**
 * Answers a request in a span. `endpoint` is the trigger it matched, if any, and `answer` settles
 * once the reply is sent, or the client has gone, and gives what went wrong in the program.
 */
type InRequestSpan = (
  request: IncomingMessage,
  response: ServerResponse,
  endpoint: { trigger: CompiledTrigger; http: CompiledHttp } | undefined,
  answer: () => Promise<string | undefined>,
) => Promise<void>;

/** Makes the spans of a server's requests. */
export function requestSpans(): InRequestSpan {
  // Node gives a request the context that its server was started in, which isn't the request's own.
  const around = trace.getActiveSpan();

  return (request, response, endpoint, answer) => {
    const method = METHODS.has(request.method ?? '') ? String(request.method) : '_OTHER';
    const route = endpoint === undefined ? undefined : routeOf(endpoint.http);
    const active = trace.getActiveSpan();
    // Something else, such as OpenTelemetry's own instrumentation, can already have made a span for this request.
    const parent = active !== undefined && active !== around ? context.active() : propagation.extract(ROOT_CONTEXT, request.headers);
    const options = {
      kind: SpanKind.SERVER,
      attributes: {
        'http.request.method': method,
        'url.scheme': 'http',
        ...(route !== undefined && { 'http.route': route, 'url.path': route }),
        ...(endpoint !== undefined && triggerAttributes(endpoint.trigger)),
      },
    };
    const name = [method === '_OTHER' ? 'HTTP' : method, ...(route === undefined ? [] : [route])].join(' ');
    return tracer().startActiveSpan(name, options, parent, async (span) => {
      try {
        const failure = await answer();
        if (response.headersSent) {
          span.setAttribute('http.response.status_code', response.statusCode);
        }
        if (failure !== undefined) {
          fail(span, failure);
        } else if (!response.writableFinished) {
          fail(span, 'disconnected');
        } else if (response.statusCode >= 500) {
          fail(span, String(response.statusCode));
        }
      } finally {
        span.end();
      }
    });
  };
}

/** The name of what a store threw, such as `TypeError`. */
const thrownName = (thrown: unknown): string => (thrown instanceof Error && typeof thrown.name === 'string' && thrown.name !== '' ? thrown.name : 'Error');

/** Make a call to a data store in a span, which native code can see as the active one. */
export function inStoreSpan<T>({ store, operation, entity }: { store: string; operation: string; entity: string }, call: () => Promise<T>): Promise<T> {
  const options = {
    kind: SpanKind.CLIENT,
    attributes: {
      // This should name the database, but nothing says what is behind a store.
      'db.system.name': 'cant.data_store',
      'db.operation.name': operation,
      'db.collection.name': entity,
      'cant.data_store.name': store,
    },
  };
  return tracer().startActiveSpan(`${operation} ${entity}`, options, async (span) => {
    try {
      return await call();
    } catch (caught) {
      // A panic has a cause when the store threw, and none when what it gave was wrong.
      fail(span, caught instanceof Panic && 'cause' in caught ? thrownName(caught.cause) : 'InvalidResult');
      throw caught;
    } finally {
      span.end();
    }
  });
}
