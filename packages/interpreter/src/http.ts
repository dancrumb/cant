import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CompiledHttp, CompiledTrigger } from '@dancrumb/cant-shared';
import { failureOf, requestSpans } from './tracing.ts';

/**
 * The server for a program's `HttpRequest` triggers (docs/adr/0053-http-requests.md): it listens,
 * chooses the trigger for each request, reads its body, and sends the reply. The interpreter
 * works out what the reply is.
 */

export interface ServeOptions {
  /** The port to listen on, which is 3000 unless given. With 0, the system chooses a free one. */
  port?: number;
  /** The address to listen on, which is 127.0.0.1 unless given, so other machines can't reach the program. */
  host?: string;
  /** Stops the server, once the requests it has started are answered. */
  signal?: AbortSignal;
  /** Told the server's address once it is listening, such as `http://127.0.0.1:3000`. */
  onListening?: (url: string) => void;
}

/** A trigger that answers requests. */
export interface Endpoint {
  trigger: CompiledTrigger;
  http: CompiledHttp;
}

/** What a request has, for its trigger. */
export interface Received {
  /** Its path parameters, percent-decoded. */
  path: ReadonlyMap<string, string>;
  /** Its query, with the first value of each name. */
  query: ReadonlyMap<string, string>;
  /** Its body, if the trigger uses it. */
  body?: string;
}

export interface Reply {
  status: number;
  headers: [name: string, value: string][];
  /** What to send as JSON, if there is anything. */
  body?: unknown;
}

/** A reply that says a request couldn't be answered as it asked. */
export class RequestProblem extends Error {
  readonly status: number;
  /** Everything wrong with the request, if the client can put it right. It never quotes a value. */
  readonly problems: string[] | undefined;
  readonly headers: [string, string][];
  /** What went wrong in the program, as a span's `error.type`, which the client isn't told. */
  readonly failure: string | undefined;

  constructor(status: number, name: string, problems?: string[], headers: [string, string][] = [], failure?: string) {
    super(name);
    this.status = status;
    this.problems = problems;
    this.headers = headers;
    this.failure = failure;
  }

  get reply(): Reply {
    return { status: this.status, headers: this.headers, body: { error: this.message, ...(this.problems !== undefined && { problems: this.problems }) } };
  }
}

/** The largest body that is read. */
const BODY_LIMIT = 1024 * 1024;
/** How much of a larger one is discarded, so that a client that is still sending it can read the reply. */
const DISCARD_LIMIT = 16 * BODY_LIMIT;

// ----- Choosing a trigger: docs/adr/0053-http-requests.md#matching-a-request -----

interface Path {
  segments: string[];
  trailingSlash: boolean;
}

/** A request's path, with its segments decoded, or `undefined` if it isn't valid. */
function pathOf(path: string): Path | undefined {
  if (!path.startsWith('/')) {
    return undefined;
  }
  const segments = path.slice(1).split('/');
  const trailingSlash = segments.length > 1 && segments.at(-1) === '';
  if (trailingSlash || path === '/') {
    segments.pop();
  }
  try {
    return { segments: segments.map((segment) => decodeURIComponent(segment)), trailingSlash };
  } catch {
    return undefined;
  }
}

/** The path parameters that a path gives an endpoint, or `undefined` if it isn't the endpoint's. */
function match({ http }: Endpoint, { segments, trailingSlash }: Path): Map<string, string> | undefined {
  if (http.segments.length !== segments.length || http.trailingSlash !== trailingSlash) {
    return undefined;
  }
  const parameters = new Map<string, string>();
  for (const [index, expected] of http.segments.entries()) {
    const segment = segments[index] ?? '';
    if ('parameter' in expected) {
      if (segment === '') {
        return undefined;
      }
      parameters.set(expected.parameter, segment);
    } else if (segment !== expected.text) {
      return undefined;
    }
  }
  return parameters;
}

/** Orders endpoints that match the same path: from the left, written text comes before a parameter. */
function bySpecificity(a: Endpoint, b: Endpoint): number {
  for (const [index, segment] of a.http.segments.entries()) {
    const other = b.http.segments[index];
    if (other !== undefined && 'text' in segment !== 'text' in other) {
      return 'text' in segment ? -1 : 1;
    }
  }
  return 0;
}

/** The endpoint for a request, with its path parameters. */
function choose(endpoints: readonly Endpoint[], method: string, path: Path): { endpoint: Endpoint; parameters: Map<string, string> } {
  const matching = endpoints.flatMap((endpoint) => {
    const parameters = match(endpoint, path);
    return parameters === undefined ? [] : [{ endpoint, parameters }];
  });
  const [first, ...others] = matching.filter(({ endpoint }) => endpoint.http.method === (method === 'HEAD' ? 'GET' : method));
  if (first !== undefined) {
    return others.reduce((best, other) => (bySpecificity(other.endpoint, best.endpoint) < 0 ? other : best), first);
  }
  if (matching.length === 0) {
    throw new RequestProblem(404, 'NotFound');
  }
  const allowed = new Set(matching.flatMap(({ endpoint: { http } }) => (http.method === 'GET' ? ['GET', 'HEAD'] : [http.method])));
  throw new RequestProblem(405, 'MethodNotAllowed', undefined, [['Allow', [...allowed].join(', ')]]);
}

// ----- Reading a request -----

/** A request's body, which must be JSON in UTF-8. */
async function readBody(request: IncomingMessage): Promise<string> {
  const type = request.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
  const encoding = request.headers['content-encoding']?.trim().toLowerCase() ?? 'identity';
  if (type !== 'application/json' || encoding !== 'identity') {
    throw new RequestProblem(415, 'UnsupportedMediaType');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  await new Promise<void>((resolve, reject) => {
    const tooLarge = (): void => {
      reject(new RequestProblem(413, 'ContentTooLarge', undefined, [['Connection', 'close']]));
    };
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= BODY_LIMIT) {
        chunks.push(chunk);
      } else {
        chunks.length = 0;
        if (size > DISCARD_LIMIT) {
          request.pause();
          tooLarge();
        }
      }
    });
    request.on('end', () => {
      if (size > BODY_LIMIT) {
        tooLarge();
      } else {
        resolve();
      }
    });
    // The client went away, so nobody reads this reply.
    const stopped = (): void => {
      reject(new RequestProblem(400, 'BadRequest'));
    };
    request.on('error', stopped);
    request.on('close', stopped);
  });
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new RequestProblem(400, 'BadRequest', ["its body isn't text in UTF-8"]);
  }
}

/** A request's trigger, and what its path and query give it. */
interface Located {
  endpoint: Endpoint;
  path: ReadonlyMap<string, string>;
  query: ReadonlyMap<string, string>;
}

/** Choose a request's trigger, or give why none can answer it. */
function locate(endpoints: readonly Endpoint[], request: IncomingMessage): Located | RequestProblem {
  try {
    return find(endpoints, request);
  } catch (caught) {
    if (caught instanceof RequestProblem) {
      return caught;
    }
    throw caught;
  }
}

function find(endpoints: readonly Endpoint[], request: IncomingMessage): Located {
  let target = request.url ?? '';
  // A request through a proxy can give a whole URL.
  if (/^https?:\/\//i.test(target)) {
    target = target.replace(/^https?:\/\/[^/?]*/i, '');
    target = target.startsWith('/') ? target : `/${target}`;
  }
  const mark = target.indexOf('?');
  const path = pathOf(mark === -1 ? target : target.slice(0, mark));
  if (path === undefined) {
    throw new RequestProblem(400, 'BadRequest', ["its path isn't valid"]);
  }
  const { endpoint, parameters } = choose(endpoints, request.method ?? 'GET', path);
  const query = new Map<string, string>();
  for (const [name, value] of new URLSearchParams(mark === -1 ? '' : target.slice(mark + 1))) {
    if (!query.has(name)) {
      query.set(name, value);
    }
  }
  return { endpoint, path: parameters, query };
}

// ----- Serving -----

function send(response: ServerResponse, { status, headers, body }: Reply): void {
  for (const [name, value] of headers) {
    response.setHeader(name, value);
  }
  const text = body === undefined ? undefined : JSON.stringify(body);
  if (text !== undefined) {
    response.setHeader('Content-Type', 'application/json');
  }
  if (status !== 204) {
    response.setHeader('Content-Length', Buffer.byteLength(text ?? ''));
  }
  // Node leaves the body out of a reply to HEAD.
  response.writeHead(status).end(text);
}

/**
 * Answer requests until the signal stops it, and then wait for those that have started. `respond`
 * gives the reply for each, or throws a `RequestProblem`.
 *
 * @throws {Error} when it can't listen.
 */
export async function serve(
  endpoints: readonly Endpoint[],
  { port = 3000, host = '127.0.0.1', signal, onListening }: ServeOptions,
  respond: (endpoint: Endpoint, received: Received) => Promise<Reply>,
): Promise<void> {
  const active = new Set<Promise<unknown>>();
  const inSpan = requestSpans();
  let stopping = false;

  /** Answer a request, and give what went wrong in the program, if anything did. */
  const answer = async (located: Located | RequestProblem, request: IncomingMessage, response: ServerResponse): Promise<string | undefined> => {
    let reply: Reply;
    let failure: string | undefined;
    try {
      if (stopping) {
        throw new RequestProblem(503, 'ServiceUnavailable');
      }
      if (located instanceof RequestProblem) {
        throw located;
      }
      const { endpoint, path, query } = located;
      reply = await respond(endpoint, { path, query, ...(endpoint.http.request !== undefined && { body: await readBody(request) }) });
    } catch (caught) {
      const problem = caught instanceof RequestProblem ? caught : new RequestProblem(500, 'InternalError');
      ({ reply, failure } = problem);
    }
    if (stopping) {
      response.setHeader('Connection', 'close');
    }
    if (!response.destroyed) {
      send(response, reply);
    }
    return failure;
  };

  const server = createServer((request, response) => {
    const closed = new Promise<void>((resolve) => {
      response.on('close', resolve);
    });
    // The action can still be running when a client goes away, so wait for both.
    const located = locate(endpoints, request);
    const work = inSpan(request, response, located instanceof RequestProblem ? undefined : located.endpoint, async () => {
      const [answered] = await Promise.allSettled([answer(located, request, response), closed]);
      return answered.status === 'fulfilled' ? answered.value : failureOf(answered.reason);
    });
    active.add(work);
    void work.then(() => active.delete(work));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      const reason = error.code === 'EADDRINUSE' ? 'something else is using that port' : error.message;
      reject(new Error(`can't listen on ${host}:${String(port)}: ${reason}`));
    });
    server.listen(port, host, resolve);
  });
  const address = server.address() as AddressInfo;
  onListening?.(`http://${address.family === 'IPv6' ? `[${address.address}]` : address.address}:${String(address.port)}`);

  await new Promise<void>((resolve) => {
    if (signal?.aborted === true) {
      resolve();
    }
    signal?.addEventListener('abort', () => {
      resolve();
    });
  });
  stopping = true;
  server.close();
  server.closeIdleConnections();
  while (active.size > 0) {
    await Promise.all(active);
  }
  // Any that are left have no request.
  server.closeAllConnections();
}
