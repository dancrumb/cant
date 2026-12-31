import { validateHeaderValue } from 'node:http';
import { Readable, Writable } from 'node:stream';
import { CantDuration, CantError, type Condition, type Query } from '@dancrumb/cant-native';
import {
  arithmetic,
  COMPILED_FORMAT,
  toText,
  type CompiledAction,
  type CompiledCondition,
  type CompiledConstant,
  type CompiledExpression,
  type CompiledHttp,
  type CompiledModel,
  type CompiledProgram,
  type CompiledStatement,
  type CompiledTrigger,
  type CompiledTypeRef,
  type SourceMap,
  type SourcePosition,
} from '@dancrumb/cant-shared';
import { closeDataStores, entityOf, openDataStores, type OpenStore } from './dataStores.ts';
import { Entities, fieldValue } from './entities.ts';
import { RequestProblem, serve, type Received, type Reply, type ServeOptions } from './http.ts';
import { isJsonObject, JsonReader } from './json.ts';
import { Random } from './random.ts';
import {
  baseOf,
  builtInError,
  Deferral,
  EntityValue,
  copyOf,
  equal,
  FailedConversion,
  moduleOf,
  nameOf,
  NOTHING,
  operandOf,
  Panic,
  UnavailableDefault,
  type RuntimeValue,
} from './runtime.ts';
import { readSecrets } from './secrets.ts';
import { STANDARD_ACTIONS } from './stdlib/index.ts';
import { testStores } from './testStore.ts';

export { Panic } from './runtime.ts';

/**
 * The interpreter (docs/adr/0039-compiled-programs.md): it runs a compiled program by walking its
 * code. For now it runs a program's `Start` triggers (docs/adr/0025-trigger-sources.md), its
 * `HttpRequest` triggers (docs/adr/0053-http-requests.md) and its test cases
 * (docs/adr/0052-running-tests.md), and covers enough of the language for them to call actions, with arguments, defaults, locals,
 * strings with interpolations, top-level constants, collections, objects and their fields, `if`,
 * `for`, `while`, `break`, `continue`, `instanceOf`, secrets, stored entities and their fields, the operators
 * and the standard library. Anything else panics, saying the interpreter can't run it yet.
 */

/** The process's standard streams, which `@stdin`, `@stdout` and `@stderr` stand for (docs/adr/0040-standard-streams.md). */
export interface Streams {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
}

export interface RunOptions {
  /** The program's root, which native modules, such as secrets stores, are loaded from. */
  root: string;
  /** The program's source map, for reporting where something happened. */
  sourceMap?: SourceMap;
  /** The streams to give the program, which are the process's own unless given. */
  streams?: Streams;
  /**
   * The seed for the program's random numbers, so they are the same every run, as a test case's
   * `seed` makes them (docs/adr/0047-math.md). Without one, they are different each run.
   */
  seed?: number;
  /** Where to listen for requests, if the program has an `HttpRequest` trigger, and when to stop. */
  serve?: ServeOptions;
  /** Told about each request that ended with a panic, or an error its trigger doesn't list. It is written to `stderr` unless this is given. */
  onFailedRequest?: (panic: Panic) => void;
}

/**
 * How a statement ends the statements around it, rather than letting the next one run: a `return`
 * ends the action, with its value, and `break` and `continue` act on the innermost loop
 * (docs/adr/0007-actions.md).
 */
type Exit = { kind: 'return'; value: RuntimeValue } | { kind: 'break' } | { kind: 'continue' };

/**
 * Run a compiled program: start its `Start` triggers, one after another, in the order they are
 * written, and wait for their actions to finish. Then, if it has any `HttpRequest` triggers, and
 * the exit code is 0, answer requests until it is told to stop (docs/adr/0053-http-requests.md#running-a-server). A program with a trigger source the interpreter
 * can't run yet, a secret that can't be read, or a data store
 * that can't be initialized, doesn't start. A `TestCase` only runs when a program's tests are run.
 *
 * It gives the program's exit code, from 0 to 255: the first that isn't 0 among those its triggers'
 * actions return, or 0 (docs/adr/0048-exit-codes.md).
 *
 * @throws {Panic} when the program panics, which stops it.
 */
export async function run(program: CompiledProgram, options: RunOptions): Promise<number> {
  checkFormat(program);
  const triggers = program.triggers.filter((trigger) => trigger.source !== 'TestCase');
  const unsupported = triggers.find((trigger) => trigger.source !== 'Start' && trigger.source !== 'HttpRequest');
  if (unsupported !== undefined) {
    throw new Panic(`The interpreter can't run ${unsupported.source} triggers yet, only Start and HttpRequest triggers.`, unsupported.position);
  }
  const streams = options.streams ?? { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr };
  const interpreter = new Interpreter(program, streams, new Random(options.seed));
  await interpreter.readSecrets(options.root);
  const stores = await interpreter.openDataStores(options.root);
  let exitCode = 0;
  try {
    for (const trigger of triggers.filter(({ source }) => source === 'Start')) {
      const code = exitCodeOf(await interpreter.trigger(trigger), trigger);
      if (exitCode === 0) {
        exitCode = code;
      }
    }
    const endpoints = triggers.flatMap((trigger) => (trigger.http === undefined ? [] : [{ trigger, http: trigger.http }]));
    if (exitCode === 0 && endpoints.length > 0) {
      const report = options.onFailedRequest ?? ((panic: Panic): void => void streams.stderr.write(`panic: ${panic.message}\n`));
      await serve(endpoints, options.serve ?? {}, async ({ trigger, http }, received) => {
        try {
          return await interpreter.forRequest().respond(trigger, http, received);
        } catch (caught) {
          if (caught instanceof RequestProblem) {
            throw caught;
          }
          // One request that fails doesn't stop the others.
          report(caught instanceof Panic ? caught : new Panic(caught instanceof Error ? caught.message : String(caught), trigger.position));
          throw new RequestProblem(500, 'InternalError');
        }
      });
    }
  } catch (caught) {
    // What stopped the program is what to report, even if a store can't be closed either.
    await closeDataStores(stores).catch(() => undefined);
    throw caught;
  }
  await closeDataStores(stores);
  return exitCode;
}

/** A compiled program is read from JSON, so its format is only known when it is checked here. */
function checkFormat(program: CompiledProgram): void {
  const format: unknown = program.format;
  if (format !== COMPILED_FORMAT) {
    throw new Error(
      `This compiled program is in format ${String(format)}, but this interpreter runs format ${String(COMPILED_FORMAT)}. Build it again with the same version of Cant.`,
    );
  }
}

export interface TestOptions {
  /** Run only the test cases whose name contains this. */
  name?: string;
}

/** Why a test case failed (docs/adr/0052-running-tests.md#the-report), and where. */
export interface TestFailure {
  reason: 'assertion' | 'panic' | 'error' | 'auth';
  message: string;
  position: SourcePosition;
}

export interface TestResult {
  name: string;
  /** Why it failed, if it did. */
  failure?: TestFailure;
  /** What it wrote to `@stdout` and `@stderr`, in order. */
  output: string;
}

/**
 * Run a compiled program's test cases, one at a time, in the order they are written, and give each
 * one's result as it finishes (docs/adr/0052-running-tests.md). Each has its own streams, random
 * numbers, secrets and storage. The program's own secrets and data stores are never read or
 * opened, and its other triggers don't run.
 */
export async function* runTests(program: CompiledProgram, options: TestOptions = {}): AsyncGenerator<TestResult> {
  checkFormat(program);
  for (const trigger of program.triggers) {
    const name = trigger.parameters.name?.kind === 'text' ? trigger.parameters.name.value : nameOf(trigger.action);
    if (trigger.source !== 'TestCase' || (options.name !== undefined && !name.includes(options.name))) {
      continue;
    }
    const written: Buffer[] = [];
    const capture = (): Writable =>
      new Writable({
        write(chunk: Buffer, _encoding, done) {
          written.push(chunk);
          done();
        },
      });
    const seed = trigger.parameters.seed?.kind === 'number' ? trigger.parameters.seed.value : undefined;
    const interpreter = new Interpreter(program, { stdin: Readable.from([]), stdout: capture(), stderr: capture() }, new Random(seed));
    const failure = await interpreter.test(trigger);
    yield { name, ...(failure !== undefined && { failure }), output: Buffer.concat(written).toString('utf8') };
  }
}

/** Whether a test case's assertions use `@error`, so they decide whether an error is a failure (docs/adr/0037-test-case-trigger-source.md#passing-and-failing). */
function usesError(code: unknown): boolean {
  if (typeof code !== 'object' || code === null) {
    return false;
  }
  const { type, name } = code as { type?: unknown; name?: unknown };
  return (type === 'builtIn' && name === 'error') || Object.values(code).some(usesError);
}

/** Whether an expression reads the request. */
function usesRequest(code: unknown): boolean {
  if (typeof code !== 'object' || code === null) {
    return false;
  }
  const { type, name } = code as { type?: unknown; name?: unknown };
  return (type === 'builtIn' && name === 'request') || Object.values(code).some(usesRequest);
}

/**
 * The exit code a `Start` trigger's action gives (docs/adr/0048-exit-codes.md): the
 * NUMBER it returns, or 0 if it returns VOID, the only other type the compiler allows. A negative one counts back from 256, as
 * operating systems take it, so -1 is 255.
 */
function exitCodeOf(result: RuntimeValue, trigger: CompiledTrigger): number {
  const value = operandOf(result);
  if (value?.kind !== 'number') {
    return 0;
  }
  if (!Number.isInteger(value.value) || value.value < -128 || value.value > 255) {
    throw new Panic(`${nameOf(trigger.action)} returned ${toText(value)}, but an exit code is a whole number from -128 to 255.`, trigger.position);
  }
  return value.value < 0 ? value.value + 256 : value.value;
}

class Interpreter {
  private readonly program: CompiledProgram;
  private readonly streams: Streams;
  private readonly random: Random;
  private readonly signal = new AbortController().signal;
  /** The instant the current trigger fired, which `@now` holds for its whole run (docs/adr/0024-built-in-values.md). */
  private now = Date.now();
  /** `@subject`, which only a test case can set so far. */
  private subject: EntityValue | { kind: 'anonymous' } = { kind: 'anonymous' };
  /** `@result`, once a test case's action has finished. */
  private result: RuntimeValue | undefined;
  /** The value of each secret, once they have been read. */
  private secrets: ReadonlyMap<string, RuntimeValue> = new Map();
  /** The constants used so far. A request's interpreter has the program's. */
  private constants = new Map<string, Promise<RuntimeValue>>();
  /** The operations on stored entities, once the data stores that hold them are open. */
  private entities: Entities;
  private stores: ReadonlyMap<string, OpenStore> = new Map();
  /** `@request`, and its body as each model that the trigger reads all of it as. */
  private request: { value: RuntimeValue; bodies: ReadonlyMap<string, RuntimeValue> } | undefined;

  constructor(program: CompiledProgram, streams: Streams, random: Random) {
    this.program = program;
    this.streams = streams;
    this.random = random;
    this.entities = this.entitiesIn(new Map());
  }

  /** An interpreter for one request, with its own `@request`, `@now` and `@result`, since requests can overlap. */
  forRequest(): Interpreter {
    const interpreter = new Interpreter(this.program, this.streams, this.random);
    interpreter.secrets = this.secrets;
    interpreter.constants = this.constants;
    interpreter.stores = this.stores;
    interpreter.entities = interpreter.entitiesIn(this.stores);
    return interpreter;
  }

  private entitiesIn(stores: ReadonlyMap<string, OpenStore>): Entities {
    return new Entities({
      program: this.program,
      stores,
      toNative: (value, position) => this.toNative(value, position),
      infer: (value, position) => this.fromNative(value, position),
      defaultOf: async (field, fields) => (field.default === undefined ? NOTHING : this.evaluate(field.default, [], fields)),
    });
  }

  /**
   * Initialize the program's data stores, once its secrets have been read (docs/adr/0050-data-stores.md),
   * and give them. If any can't be, the program doesn't start, and every problem is reported at once.
   */
  async openDataStores(root: string): Promise<OpenStore[]> {
    const { stores, problems } = await openDataStores(this.program, {
      root,
      context: { signal: this.signal },
      parameters: async (store) => {
        const parameters: [string, unknown][] = [];
        for (const [name, value] of Object.entries(store.parameters)) {
          parameters.push([name, this.toNative(await this.evaluate(value, []), value.position)]);
        }
        return Object.fromEntries(parameters);
      },
    });
    const opened = [...stores.values()];
    if (problems.length > 0) {
      await closeDataStores(opened).catch(() => undefined);
      const lines = problems.map(({ store, message }) => {
        const { module, start } = store.position;
        return `  ${store.name} (${module}:${String(start.line)}:${String(start.column)}): ${message}`;
      });
      throw new Panic(`The program can't start, because ${problems.length === 1 ? 'a data store' : `${String(problems.length)} data stores`} can't be initialized:\n${lines.join('\n')}`);
    }
    this.stores = stores;
    this.entities = this.entitiesIn(stores);
    return opened;
  }

  /**
   * Read every secret the program declares, before any trigger runs (docs/adr/0049-secrets.md).
   * If any can't be read, the program doesn't start, and every problem is reported at once.
   */
  async readSecrets(root: string): Promise<void> {
    const { values, problems } = await readSecrets(this.program, {
      root,
      context: { signal: this.signal },
      construct: (model, members, position) => this.construct(model, members, position),
    });
    if (problems.length > 0) {
      const lines = problems.map(({ secret, message }) => {
        const { module, start } = secret.position;
        return `  ${secret.name} (${module}:${String(start.line)}:${String(start.column)}): ${message}`;
      });
      // A secret has a problem for each of its fields that is wrong.
      const count = new Set(problems.map(({ secret }) => secret)).size;
      throw new Panic(`The program can't start, because ${count === 1 ? 'a secret' : `${String(count)} secrets`} can't be read:\n${lines.join('\n')}`);
    }
    this.secrets = values;
  }

  /** Run a trigger's action, with its arguments, and give its result. An error the action gives stops the program. */
  async trigger(trigger: CompiledTrigger): Promise<RuntimeValue> {
    this.now = Date.now();
    if (!(await this.authorized(trigger))) {
      throw new Panic(notAuthorized(trigger), trigger.auth?.position);
    }
    const result = await this.runAction(trigger);
    if (result.kind === 'raised') {
      throw new Panic(`${nameOf(trigger.action)} gave ${nameOf(result.error)}, which nothing handled.`, trigger.position);
    }
    return result;
  }

  /** Run a test case, in storage of its own, and give why it failed, if it did (docs/adr/0037-test-case-trigger-source.md#passing-and-failing). */
  async test(trigger: CompiledTrigger): Promise<TestFailure | undefined> {
    const { now } = trigger.parameters;
    this.now = now?.kind === 'dateTime' ? now.value : Date.now();
    this.entities = this.entitiesIn(testStores(this.program, { signal: this.signal }));
    try {
      const secrets = new Map<string, RuntimeValue>();
      for (const [symbol, value] of Object.entries(trigger.secrets ?? {})) {
        secrets.set(symbol, await this.completed(value, trigger.position));
      }
      this.secrets = secrets;
      if (trigger.subject !== undefined) {
        const { entity, fields } = trigger.subject;
        const subject = await this.entities.create(entity, [], await this.completed(fields, trigger.position), trigger.position);
        if (subject.kind !== 'entity') {
          throw new Panic(`This test case's subject couldn't be stored: ${this.text(subject, trigger.position)}.`, trigger.position);
        }
        this.subject = subject;
      }
      if (trigger.auth !== undefined && !(await this.authorized(trigger))) {
        return { reason: 'auth', message: notAuthorized(trigger), position: trigger.auth.position };
      }

      const result = await this.runAction(trigger);
      this.result = result;
      if (result.kind === 'raised' && !usesError(trigger.assertions)) {
        return { reason: 'error', message: `${nameOf(trigger.action)} ended with ${this.text(result, trigger.position)}`, position: trigger.position };
      }
      for (const { test, message } of trigger.assertions) {
        if (!this.truth(await this.alone(test, 'assertion'), test.position)) {
          return { reason: 'assertion', message: this.text(await this.alone(message, 'message'), message.position), position: test.position };
        }
      }
      return undefined;
    } catch (caught) {
      // Whatever stops one test case, the others still run.
      const position = caught instanceof Panic ? caught.position : undefined;
      return { reason: 'panic', message: caught instanceof Error ? caught.message : String(caught), position: position ?? trigger.position };
    }
  }

  /**
   * Answer a request (docs/adr/0053-http-requests.md#handling-a-request).
   *
   * @throws {RequestProblem} when the request is refused.
   * @throws {Panic} when it fails in a way that a client isn't told about.
   */
  async respond(trigger: CompiledTrigger, http: CompiledHttp, received: Received): Promise<Reply> {
    this.now = Date.now();
    await this.readRequest(http, received, trigger.position);
    if (!(await this.authorized(trigger))) {
      throw new RequestProblem(401, 'Unauthorized');
    }

    const action = this.action(trigger.action, trigger.position);
    const entities = new Map<string, EntityValue>();
    for (const [parameter, { entity, parameter: name }] of Object.entries(http.entities)) {
      const found = await this.entities.withId(entity, received.path.get(name) ?? '', trigger.position);
      if (found === undefined) {
        throw new RequestProblem(404, 'NotFound');
      }
      entities.set(parameter, found);
    }
    const args: (RuntimeValue | undefined)[] = [];
    for (const { name } of action.parameters) {
      const argument = trigger.arguments[name];
      args.push(argument === undefined ? entities.get(name) : await this.requestArgument(name, argument));
    }

    const result = await this.call(trigger.action, args, trigger.position);
    if (result.kind === 'raised') {
      const status = Object.hasOwn(http.errors, result.error) ? http.errors[result.error] : undefined;
      if (status === undefined) {
        throw new Panic(`${nameOf(trigger.action)} ended with ${this.text(result, trigger.position)}`, trigger.position);
      }
      const data = result.data === undefined ? undefined : await this.toJson(result.data, trigger.position);
      return { status, headers: [], body: { error: nameOf(result.error), ...(data !== undefined && { data }) } };
    }
    if (result.kind === 'nothing' && action.returns.kind !== 'void') {
      throw new RequestProblem(404, 'NotFound');
    }

    this.result = result;
    const headers: Reply['headers'] = [];
    for (const [name, value] of http.headers) {
      const text = this.text(await this.alone(value, 'header'), value.position);
      try {
        validateHeaderValue(name, text);
      } catch {
        throw new Panic(`The header ${name} can't hold this text, such as a line break.`, value.position);
      }
      headers.push([name, text]);
    }
    const body =
      http.body !== undefined
        ? await this.replyBody(http.body)
        : http.statusCode === 204 || action.returns.kind === 'void'
          ? undefined
          : await this.toJson(result, trigger.position);
    return { status: http.statusCode, headers, ...(body !== undefined && { body }) };
  }

  /** Read a request as its trigger needs it, which gives `@request` (docs/adr/0053-http-requests.md#the-requests-body). */
  private async readRequest(http: CompiledHttp, received: Received, position: SourcePosition): Promise<void> {
    const texts = (values: ReadonlyMap<string, string>): [string, RuntimeValue][] => [...values].map(([name, value]) => [name, { kind: 'text', value }]);
    const members: [string, RuntimeValue][] = [
      ['path', { kind: 'object', members: texts(received.path) }],
      ['query', { kind: 'map', members: texts(received.query) }],
    ];
    const bodies = new Map<string, RuntimeValue>();
    if (http.request !== undefined) {
      const problems = new Set<string>();
      let json: unknown;
      try {
        json = JSON.parse(received.body ?? '');
      } catch {
        throw new RequestProblem(400, 'BadRequest', ["its body isn't valid JSON"]);
      }
      if (!isJsonObject(json)) {
        throw new RequestProblem(400, 'BadRequest', ['its body must be a JSON object']);
      }
      const reader = new JsonReader(this.program, (model, given) => this.construct(model, given, position));
      const fields: [string, RuntimeValue][] = [];
      for (const { name, type, optional } of http.request.fields) {
        const given: unknown = Object.hasOwn(json, name) ? json[name] : undefined;
        if (given !== undefined && given !== null) {
          const value = await reader.read(given, type, [name]);
          if (value !== undefined) {
            fields.push([name, value]);
          }
        } else if (!optional) {
          reader.problems.push(`its field ${name} is missing.`);
        }
      }
      for (const model of http.request.models) {
        const value = await reader.read(json, { kind: 'named', symbol: model }, []);
        if (value !== undefined) {
          bodies.set(model, value);
        }
      }
      // A field that is read twice has each of its problems only once.
      for (const problem of reader.problems) {
        problems.add(problem.replace(/\.$/, ''));
      }
      if (problems.size > 0) {
        throw new RequestProblem(400, 'BadRequest', [...problems]);
      }
      members.push(['body', { kind: 'object', members: fields }]);
    }
    this.request = { value: { kind: 'object', members }, bodies };
  }

  /** An argument of an `HttpRequest` trigger. A value from the request that isn't one of its enum's is the client's mistake. */
  private async requestArgument(name: string, argument: CompiledExpression): Promise<RuntimeValue> {
    if (argument.type === 'toEnum' && usesRequest(argument.value)) {
      const value = await this.alone(argument.value, 'argument');
      try {
        return this.toEnum(value, argument.enum, argument.position);
      } catch (caught) {
        if (caught instanceof FailedConversion) {
          // A client knows the name in the path or the query, which can differ from the parameter's.
          const sent = argument.value.type === 'member' ? argument.value.name : name;
          throw new RequestProblem(400, 'BadRequest', [`its ${sent} isn't one of the allowed values`]);
        }
        throw caught;
      }
    }
    return this.alone(argument, 'argument');
  }

  /** An object in a reply's `body`, as JSON, without the members that are empty. */
  private async replyBody(expression: CompiledExpression): Promise<unknown> {
    if (expression.type !== 'object') {
      return this.toJson(await this.alone(expression, 'value'), expression.position);
    }
    const members: [string, unknown][] = [];
    for (const [name, member] of expression.members) {
      members.push([name, await this.replyBody(member)]);
    }
    return Object.fromEntries(members.filter(([, value]) => value !== undefined));
  }

  /**
   * A value as a reply's JSON (docs/adr/0053-http-requests.md#the-reply), or `undefined` for
   * `NOTHING`. `around` holds the values that this one is inside.
   */
  private async toJson(value: RuntimeValue, position: SourcePosition, around: readonly RuntimeValue[] = []): Promise<unknown> {
    if (around.includes(value)) {
      throw new Panic("This value holds itself, so it can't be sent as JSON.", position);
    }
    const inside = [...around, value];
    const object = async (members: Iterable<[string, RuntimeValue]>): Promise<unknown> => {
      const written: [string, unknown][] = [];
      for (const [name, member] of members) {
        written.push([name, await this.toJson(member, position, inside)]);
      }
      return Object.fromEntries(written.filter(([, member]) => member !== undefined));
    };
    switch (value.kind) {
      case 'text':
      case 'number':
      case 'boolean':
        return value.value;
      case 'dateTime':
      case 'duration':
        return toText(value);
      case 'enum':
        return this.toJson(value.value, position, inside);
      case 'object':
      case 'map':
        return object(value.members);
      case 'page':
        return object(value.fields);
      case 'array':
      case 'set': {
        const elements: unknown[] = [];
        for (const element of value.elements) {
          // JSON has no empty slots, so one is `null`.
          elements.push(element === undefined ? null : await this.toJson(element, position, inside));
        }
        return elements;
      }
      case 'entity': {
        const members: [string, RuntimeValue][] = [['@id', { kind: 'text', value: value.id }]];
        for (const name of Object.keys(entityOf(this.program, value.entity).entity.exposed)) {
          members.push([name, await this.entities.member(value, name, position)]);
        }
        return object(members);
      }
      case 'nothing':
        return undefined;
      default:
        throw new Panic(`This ${value.kind} can't be sent as JSON.`, position);
    }
  }

  /** Whether a trigger's `auth` rule lets its subject run its action (docs/adr/0010-security.md#authorization). */
  private async authorized({ auth }: CompiledTrigger): Promise<boolean> {
    return auth === undefined || this.truth(await this.alone(auth, 'rule'), auth.position);
  }

  private async runAction(trigger: CompiledTrigger): Promise<RuntimeValue> {
    const action = this.action(trigger.action, trigger.position);
    const args: (RuntimeValue | undefined)[] = [];
    for (const parameter of action.parameters) {
      const argument = trigger.arguments[parameter.name];
      args.push(argument === undefined ? undefined : await this.alone(argument, 'argument'));
    }
    return this.call(trigger.action, args, trigger.position);
  }

  /** An expression in a trigger, which has no action to leave an error to. */
  private async alone(expression: CompiledExpression, what: string): Promise<RuntimeValue> {
    try {
      return await this.evaluate(expression, []);
    } catch (caught) {
      if (caught instanceof Deferral && caught.result.kind === 'raised') {
        throw new Panic(`This ${what} gave ${nameOf(caught.result.error)}, which nothing handled.`, expression.position);
      }
      throw caught;
    }
  }

  /** A top-level constant's value, which every use of it shares (docs/adr/0054-read-only-values.md#constants). */
  private constant(symbol: string, position: SourcePosition): Promise<RuntimeValue> {
    const known = this.constants.get(symbol);
    if (known !== undefined) {
      return known;
    }
    const value = this.program.constants[symbol];
    if (value === undefined) {
      throw new Panic(`${nameOf(symbol)} has no value in this compiled program.`, position);
    }
    const completed = this.completed(value, position);
    this.constants.set(symbol, completed);
    return completed;
  }

  /** A constant's value, or a value in a test case, that the compiler converted to a model, with the defaults that only a running program can work out. */
  private async completed(value: CompiledConstant, position: SourcePosition): Promise<RuntimeValue> {
    if (value.kind === 'constant') {
      let held = await this.constant(value.symbol, position);
      for (const name of value.path) {
        held = await this.member(held, name, position);
      }
      return held;
    }
    if ('elements' in value) {
      const elements: RuntimeValue[] = [];
      for (const element of value.elements) {
        elements.push(await this.completed(element, position));
      }
      return { kind: value.kind, elements };
    }
    if (!('members' in value)) {
      return value;
    }
    const members: [string, RuntimeValue][] = [];
    for (const [name, member] of value.members) {
      members.push([name, await this.completed(member, position)]);
    }
    if (value.kind === 'map') {
      return { kind: 'map', members };
    }
    return value.model === undefined ? { kind: 'object', members } : this.construct(value.model, members, position);
  }

  private action(symbol: string, position: SourcePosition): CompiledAction {
    const action = this.program.actions[symbol];
    if (action === undefined) {
      throw new Panic(`The compiled program has no action ${symbol}.`, position);
    }
    return action;
  }

  /** Call an action, with a value, or `undefined` for one left out, for each of its parameters, in order. */
  private async call(symbol: string, args: (RuntimeValue | undefined)[], position: SourcePosition): Promise<RuntimeValue> {
    try {
      return await this.perform(symbol, args, position);
    } catch (caught) {
      if (caught instanceof Deferral) {
        return caught.result;
      }
      throw caught;
    }
  }

  /** Work out an action's defaults and run it, which a `Deferral` can end. */
  private async perform(symbol: string, args: (RuntimeValue | undefined)[], position: SourcePosition): Promise<RuntimeValue> {
    const action = this.action(symbol, position);
    // Parameters hold the first slots, in order, so a default can refer to the others (docs/adr/0020-action-parameters.md).
    // An empty optional is the same as a parameter left out, which has its default, or no value.
    const frame = action.parameters.map((parameter, index): RuntimeValue | undefined => {
      const value = args[index];
      if (!parameter.optional || (value !== undefined && value.kind !== 'nothing')) {
        return value;
      }
      return parameter.default === undefined ? NOTHING : undefined;
    });
    for (const index of action.defaultOrder) {
      const parameter = action.parameters[index];
      if (frame[index] === undefined && parameter?.default !== undefined) {
        frame[index] = await this.evaluate(parameter.default, frame);
      }
    }

    const { implementation } = action;
    switch (implementation.kind) {
      case 'body': {
        frame.length = Math.max(frame.length, implementation.locals);
        // The compiler reports a `break` or `continue` outside a loop, so only a `return` gets here.
        const exit = await this.block(implementation.body, frame);
        return exit?.kind === 'return' ? exit.value : NOTHING;
      }
      case 'standard':
        return this.callStandard(symbol, action, frame, position);
      case 'native':
        throw new Panic(`The interpreter can't call native actions yet, such as ${nameOf(symbol)}.`, position);
    }
  }

  /** Call a standard library action, which the interpreter implements (docs/adr/0036-native-modules.md). */
  private async callStandard(symbol: string, action: CompiledAction, values: (RuntimeValue | undefined)[], position: SourcePosition): Promise<RuntimeValue> {
    const implementation = STANDARD_ACTIONS.get(symbol);
    if (implementation === undefined) {
      throw new Panic(`The interpreter has no implementation of ${symbol}.`, position);
    }
    // Native code has no models or enums, so the program's own values are copied here.
    if (symbol === 'cant::Collections#copy') {
      return copyOf(values[0] ?? NOTHING);
    }
    const args: Record<string, unknown> = {};
    action.parameters.forEach((parameter, index) => {
      const value = values[index];
      if (value !== undefined && value.kind !== 'nothing') {
        args[parameter.name] = this.toNative(value, position);
      }
    });
    let result: unknown;
    try {
      result = await implementation(args, { signal: this.signal, streams: this.streams, random: this.random });
    } catch (caught) {
      // A declared error is the call's result; anything else is a bug in the native code.
      if (CantError.is(caught)) {
        const data = caught.data === undefined ? undefined : this.fromNative(caught.data, position);
        return { kind: 'raised', error: `${moduleOf(symbol)}#${caught.error}`, ...(data !== undefined && { data }) };
      }
      throw new Panic(`${nameOf(symbol)} failed: ${caught instanceof Error ? caught.message : String(caught)}`, position);
    }
    return action.returns.kind === 'void' ? NOTHING : this.fromNative(result, position, action.returns);
  }

  /** Run statements in order, until one of them exits, and give that exit, if there is one. */
  private async block(statements: CompiledStatement[], frame: (RuntimeValue | undefined)[]): Promise<Exit | undefined> {
    for (const statement of statements) {
      const exit = await this.statement(statement, frame);
      if (exit !== undefined) {
        return exit;
      }
    }
    return undefined;
  }

  /** Run a statement, and give how it exits the statements around it, if it does. */
  private async statement(statement: CompiledStatement, frame: (RuntimeValue | undefined)[]): Promise<Exit | undefined> {
    switch (statement.type) {
      case 'expression': {
        // An error the action lists ends it. Any other is ignored (docs/adr/0023-error-handling.md).
        const value = await this.evaluate(statement.expression, frame);
        const { defers } = statement;
        if (value.kind === 'raised' && defers !== undefined && (defers === 'all' || defers.includes(value.error))) {
          throw new Deferral(value);
        }
        return undefined;
      }
      case 'let':
        frame[statement.slot] = await this.evaluate(statement.value, frame);
        return undefined;
      case 'return':
        return {
          kind: 'return',
          value: statement.value === undefined || statement.value.type === 'nothing' ? NOTHING : await this.evaluate(statement.value, frame),
        };
      case 'raise':
        // Raising an error ends the action, as returning does, with a result that holds it (docs/adr/0023-error-handling.md#raising-an-error).
        return { kind: 'return', value: await this.raise(statement, frame) };
      case 'assert':
        if (!this.truth(await this.evaluate(statement.test, frame), statement.test.position)) {
          const message = statement.message === undefined ? '' : `: ${this.text(await this.evaluate(statement.message, frame), statement.message.position)}`;
          throw new Panic(`assertion failed${message}`, statement.position);
        }
        return undefined;
      case 'pass': {
        const value = await this.evaluate(statement.value, frame);
        if (value.kind === 'raised') {
          throw new Deferral(value);
        }
        return { kind: 'return', value };
      }
      case 'assign':
      case 'delete': {
        const { target } = statement;
        const object = await this.evaluate(target.object, frame);
        if (object.kind === 'array' || object.kind === 'map') {
          // The value is worked out before anything changes, since doing so can change the collection.
          const key = target.type === 'member' ? target.name : await this.evaluate(target.index, frame);
          const value = statement.type === 'assign' ? await this.evaluate(statement.value, frame) : undefined;
          const result = this.change(object, key, value, target.position);
          if (result.kind === 'raised' && !statement.ignored) {
            throw new Deferral(result);
          }
          return undefined;
        }
        if (object.kind !== 'entity' || target.type !== 'member') {
          const what = object.kind === 'entity' ? "an entity's fields by index" : object.kind === 'object' ? "an object's fields" : `what is in a ${object.kind}`;
          throw new Panic(`The interpreter can't ${statement.type === 'assign' ? 'change' : 'clear'} ${what} yet.`, statement.position);
        }
        const result =
          statement.type === 'assign'
            ? await this.entities.assign(object, target.name, await this.evaluate(statement.value, frame), statement.position)
            : await this.entities.clear(object, target.name, statement.position);
        if (result.kind === 'raised' && !statement.ignored) {
          throw new Deferral(result);
        }
        return undefined;
      }
      case 'break':
      case 'continue':
        return { kind: statement.type };
      case 'if': {
        const branch = this.truth(await this.evaluate(statement.test, frame), statement.test.position) ? statement.then : statement.else;
        return branch === undefined ? undefined : this.block(branch, frame);
      }
      case 'for': {
        const iterable = await this.evaluate(statement.iterable, frame);
        if (iterable.kind !== 'array' && iterable.kind !== 'set') {
          throw new Panic(`A for loop needs an array or a set, not a ${iterable.kind}.`, statement.iterable.position);
        }
        for (const element of iterable.elements) {
          // An empty slot has no element, so it has no pass (docs/adr/0021-collections.md#looping).
          if (element === undefined) {
            continue;
          }
          frame[statement.slot] = element;
          const exit = await this.block(statement.body, frame);
          if (exit?.kind === 'break') {
            break;
          }
          if (exit?.kind === 'return') {
            return exit;
          }
        }
        return undefined;
      }
      case 'while':
        while (this.truth(await this.evaluate(statement.test, frame), statement.test.position)) {
          const exit = await this.block(statement.body, frame);
          if (exit?.kind === 'break') {
            break;
          }
          // A `return` ends the loop and the action around it. A `continue` only ended this pass.
          if (exit?.kind === 'return') {
            return exit;
          }
        }
        return undefined;
    }
  }

  /** The error that a `raise` gives, with its data, whose defaults are filled in as an object's are. */
  private async raise(statement: Extract<CompiledStatement, { type: 'raise' }>, frame: (RuntimeValue | undefined)[]): Promise<RuntimeValue> {
    const { error, position } = statement;
    const type = this.program.types[error];
    if (type?.kind !== 'error') {
      throw new Panic(`The compiled program has no error ${error}.`, position);
    }
    if (type.data === undefined) {
      return { kind: 'raised', error };
    }
    const given = statement.data === undefined ? undefined : await this.evaluate(statement.data, frame);
    if (given !== undefined && given.kind !== 'object') {
      throw new Panic(`An error's data can't be a ${given.kind}.`, position);
    }
    const members = given?.members ?? [];
    const data =
      'model' in type.data
        ? await this.construct(type.data.model, members, position)
        : { kind: 'object' as const, members: await this.fill(type.data, members, `the data of ${nameOf(error)}`, position) };
    return { kind: 'raised', error, data };
  }

  /**
   * Evaluate an expression. `fields` holds the fields of the object whose defaults are being worked
   * out, which a default can refer to (docs/adr/0027-object-shapes.md).
   */
  private async evaluate(expression: CompiledExpression, frame: (RuntimeValue | undefined)[], fields?: ReadonlyMap<string, RuntimeValue>): Promise<RuntimeValue> {
    switch (expression.type) {
      case 'value':
        return expression.value;
      case 'constant': {
        // The compiler works out every top-level constant (docs/adr/0034-top-level-constants.md).
        return this.constant(expression.symbol, expression.position);
      }
      case 'secret': {
        const value = this.secrets.get(expression.symbol);
        return { kind: 'secret', name: nameOf(expression.symbol), ...(value !== undefined && { value }) };
      }
      case 'local': {
        const value = frame[expression.slot];
        if (value === undefined) {
          throw new Panic('This local has no value yet.', expression.position);
        }
        return value;
      }
      case 'builtIn':
        return this.builtIn(expression.name, expression.position);
      case 'requestBody': {
        const body = this.request?.bodies.get(expression.model);
        if (body === undefined) {
          throw new Panic('There is no request here.', expression.position);
        }
        return body;
      }
      case 'template': {
        let written = '';
        for (const part of expression.parts) {
          written += typeof part === 'string' ? part : this.text(await this.evaluate(part, frame, fields), part.position);
        }
        return { kind: 'text', value: written };
      }
      case 'unwrap': {
        const value = await this.evaluate(expression.value, frame, fields);
        if (value.kind === 'raised') {
          if (!expression.ignored) {
            throw new Deferral(value);
          }
          const message = `This held ${nameOf(value.error)}, so it has no value to use.`;
          throw expression.unavailable === true ? new UnavailableDefault(message, expression.position) : new Panic(message, expression.position);
        }
        return value;
      }
      case 'toEnum':
        return this.toEnum(await this.evaluate(expression.value, frame, fields), expression.enum, expression.position);
      case 'call': {
        if (expression.action === 'cant::Collections#add' || expression.action === 'cant::Collections#remove') {
          return this.addOrRemove(expression, frame, fields);
        }
        const args: (RuntimeValue | undefined)[] = [];
        for (const argument of expression.arguments) {
          if (argument.type === 'omitted') {
            args.push(undefined);
            continue;
          }
          try {
            args.push(await this.evaluate(argument, frame, fields));
          } catch (caught) {
            // Converting an argument to an enum is part of the call's result (docs/adr/0013-enums.md).
            if (argument.type === 'toEnum' && caught instanceof FailedConversion) {
              return caught.result;
            }
            throw caught;
          }
        }
        return this.call(expression.action, args, expression.position);
      }
      case 'pageOf': {
        const query = await this.query(expression, frame, fields);
        const offset = expression.offset === undefined ? 0 : await this.number(expression.offset, frame, fields);
        return this.entities.pageOf(expression.entity, query, { offset, size: await this.number(expression.size, frame, fields) }, expression.position);
      }
      case 'single':
        return this.entities.single(expression.entity, await this.query(expression, frame, fields), expression.position);
      case 'create': {
        // Copies, so that an entity never holds part of a value that something else can change, or
        // that nothing should (docs/adr/0054-read-only-values.md#copies).
        const given = copiesOf(await this.members(expression.fields, frame, fields));
        const data = expression.data === undefined ? undefined : copyOf(await this.evaluate(expression.data, frame, fields));
        return this.entities.create(expression.entity, given, data, expression.position);
      }
      case 'update': {
        const target = this.entity(await this.evaluate(expression.target, frame, fields), expression.position);
        return this.entities.update(target, copiesOf(await this.members(expression.changes, frame, fields)), expression.position);
      }
      case 'deleteEntity':
        return this.entities.delete(this.entity(await this.evaluate(expression.target, frame, fields), expression.position), expression.position);
      case 'copyToMap': {
        // A copy, so a change made through the map never reaches the object (docs/adr/0027-object-shapes.md).
        const value = await this.evaluate(expression.value, frame, fields);
        if (value.kind !== 'object') {
          throw new Panic(`Only an object can be copied to a map, not a ${value.kind}.`, expression.position);
        }
        return { kind: 'map', members: [...value.members] };
      }
      case 'array':
      case 'set': {
        const elements: RuntimeValue[] = [];
        for (const element of expression.elements) {
          const value = await this.evaluate(element, frame, fields);
          // A set holds no two equal values (docs/adr/0021-collections.md#sets).
          if (expression.type === 'array' || !elements.some((held) => equal(held, value))) {
            elements.push(value);
          }
        }
        return { kind: expression.type, elements };
      }
      case 'map':
        return { kind: 'map', members: await this.members(expression.members, frame, fields) };
      case 'field': {
        const value = fields?.get(expression.name);
        if (value === undefined) {
          throw new Panic(`The field ${expression.name} has no value yet.`, expression.position);
        }
        return value;
      }
      case 'object': {
        const members: [string, RuntimeValue][] = [];
        for (const [name, member] of expression.members) {
          members.push([name, held(await this.evaluate(member, frame, fields), member.position)]);
        }
        return { kind: 'object', members };
      }
      case 'binary':
        return this.binary(expression, frame, fields);
      case 'is': {
        const { target } = expression;
        const { subject } = this;
        const holds = 'entity' in target ? subject.kind === 'entity' && subject.entity === target.entity : (subject.kind === 'anonymous') === (target.builtIn === 'anonymous');
        return { kind: 'boolean', value: holds };
      }
      case 'hasRole': {
        const group = this.entity(await this.evaluate(expression.group, frame, fields), expression.group.position);
        const { role } = expression;
        return { kind: 'boolean', value: (await this.memberships(group, expression.position)).some(({ roles }) => roles.includes(role)) };
      }
      case 'can': {
        const group = expression.group === undefined ? undefined : this.entity(await this.evaluate(expression.group, frame, fields), expression.group.position);
        const { permission } = expression;
        const granted = this.program.permissions.filter(({ permissions }) => permissions.includes(permission));
        const memberships = await this.memberships(group, expression.position);
        return {
          kind: 'boolean',
          value: memberships.some((membership) => granted.some((grant) => grant.group === membership.group && (grant.role === undefined || membership.roles.includes(grant.role)))),
        };
      }
      case 'member':
        return this.member(await this.evaluate(expression.object, frame, fields), expression.name, expression.position);
      case 'index': {
        const object = await this.evaluate(expression.object, frame, fields);
        return this.element(object, await this.evaluate(expression.index, frame, fields), expression.position);
      }
      case 'unary':
        if (expression.operator === 'ignore') {
          // The result keeps its error, which panics if the program uses it (docs/adr/0023-error-handling.md).
          try {
            return await this.evaluate(expression.argument, frame, fields);
          } catch (caught) {
            // Its operand holds the error, as it would if it were a call's.
            if (caught instanceof FailedConversion) {
              return caught.result;
            }
            throw caught;
          }
        }
        return this.unary(expression.operator, await this.evaluate(expression.argument, frame, fields), expression.position);
      case 'instanceOf':
        return { kind: 'boolean', value: this.isInstance(await this.evaluate(expression.value, frame, fields), expression.target, expression.position) };
      case 'construct': {
        const given = await this.evaluate(expression.value, frame, fields);
        if (given.kind !== 'object') {
          throw new Panic(`Only an object can be made into an object of a model, not a ${given.kind}.`, expression.position);
        }
        return this.construct(expression.model, given.members, expression.position);
      }
      default:
        throw new Panic(`The interpreter can't evaluate ${expression.type} expressions yet.`, expression.position);
    }
  }

  /** The subject's memberships of a group, or of every group. An anonymous subject has none (docs/adr/0010-security.md#predicates). */
  private async memberships(group: EntityValue | undefined, position: SourcePosition): Promise<{ group: string; roles: string[] }[]> {
    return this.subject.kind === 'anonymous' ? [] : this.entities.memberships(this.subject, group, position);
  }

  /** Named expressions' values, in order. */
  private async members(
    expressions: [string, CompiledExpression][],
    frame: (RuntimeValue | undefined)[],
    fields?: ReadonlyMap<string, RuntimeValue>,
  ): Promise<[string, RuntimeValue][]> {
    const members: [string, RuntimeValue][] = [];
    for (const [name, member] of expressions) {
      members.push([name, await this.evaluate(member, frame, fields)]);
    }
    return members;
  }

  /** A base value as an enum's value, which raises InvalidEnumValue if it isn't one (docs/adr/0013-enums.md). */
  private toEnum(value: RuntimeValue, type: CompiledTypeRef, position: SourcePosition): RuntimeValue {
    if (value.kind === 'nothing') {
      return value;
    }
    const base = operandOf(value);
    const declared = type.kind === 'named' ? this.program.types[type.symbol] : undefined;
    const members = type.kind === 'enum' ? type.values : declared?.kind === 'enum' ? declared.members.map(([, member]) => member) : undefined;
    if (base === undefined || members === undefined) {
      throw new Panic(`A ${value.kind} can't be converted to an enum.`, position);
    }
    if (!members.some((member) => equal(member, base))) {
      throw new FailedConversion(builtInError('InvalidEnumValue'));
    }
    return type.kind === 'named' ? { kind: 'enum', enum: type.symbol, value: base } : base;
  }

  private async number(expression: CompiledExpression, frame: (RuntimeValue | undefined)[], fields?: ReadonlyMap<string, RuntimeValue>): Promise<number> {
    const value = operandOf(await this.evaluate(expression, frame, fields));
    if (value?.kind !== 'number') {
      throw new Panic('This needs a NUMBER.', expression.position);
    }
    return value.value;
  }

  private entity(value: RuntimeValue, position: SourcePosition): EntityValue {
    if (value.kind !== 'entity') {
      throw new Panic(`This needs an entity, not a ${value.kind}.`, position);
    }
    return value;
  }

  /** What a query asks its data store, with the values it compares fields with worked out once (docs/adr/0051-storing-and-finding-entities.md#conditions). */
  private async query(
    { where, orderBy }: Extract<CompiledExpression, { type: 'pageOf' | 'single' }>,
    frame: (RuntimeValue | undefined)[],
    fields?: ReadonlyMap<string, RuntimeValue>,
  ): Promise<Pick<Query, 'where' | 'orderBy'>> {
    return {
      ...(where !== undefined && { where: await this.condition(where, frame, fields) }),
      ...(orderBy.length > 0 && { orderBy }),
    };
  }

  private async condition(condition: CompiledCondition, frame: (RuntimeValue | undefined)[], fields?: ReadonlyMap<string, RuntimeValue>): Promise<Condition> {
    switch (condition.op) {
      case 'and':
      case 'or': {
        const of: Condition[] = [];
        for (const inner of condition.of) {
          of.push(await this.condition(inner, frame, fields));
        }
        return { op: condition.op, of };
      }
      case 'not':
        return { op: 'not', of: await this.condition(condition.of, frame, fields) };
      case 'empty':
        return { op: 'empty', field: condition.field };
      case 'in': {
        const { position } = condition.values;
        const values = await this.evaluate(condition.values, frame, fields);
        if (values.kind !== 'array' && values.kind !== 'set') {
          throw new Panic(`in needs an array or a set, not a ${values.kind}.`, position);
        }
        return {
          op: 'in',
          field: condition.field,
          values: values.elements.flatMap((value) => (value === undefined ? [] : [fieldValue(value, (given) => this.toNative(given, position))])),
        };
      }
      default: {
        const { position } = condition.value;
        const value = await this.evaluate(condition.value, frame, fields);
        return { op: condition.op, field: condition.field, value: fieldValue(value, (given) => this.toNative(given, position)) };
      }
    }
  }

  /**
   * `add` or `remove`, from cant::Collections. On an entity's navigation field, it changes a
   * relationship (docs/adr/0035-entity-relationships.md), and gives `CardinalityViolation` if it
   * can't. Any other set is changed in place, rather than as the copy that native code is given.
   */
  private async addOrRemove(
    expression: Extract<CompiledExpression, { type: 'call' }>,
    frame: (RuntimeValue | undefined)[],
    fields?: ReadonlyMap<string, RuntimeValue>,
  ): Promise<RuntimeValue> {
    const { position } = expression;
    const change = expression.action === 'cant::Collections#add' ? 'add' : 'remove';
    const [target, given] = expression.arguments;
    if (target === undefined || given === undefined || target.type === 'omitted' || given.type === 'omitted') {
      throw new Panic(`${change} needs a set and a value.`, position);
    }
    let set: RuntimeValue;
    if (target.type === 'member') {
      const object = await this.evaluate(target.object, frame, fields);
      if (object.kind === 'entity' && this.entities.isToMany(object, target.name)) {
        return this.entities.addOrRemove(change, object, target.name, await this.evaluate(given, frame, fields), position);
      }
      set = await this.member(object, target.name, target.position);
    } else {
      set = await this.evaluate(target, frame, fields);
    }
    const value = await this.evaluate(given, frame, fields);
    if (set.kind !== 'set') {
      throw new Panic(`${change} needs a set, not a ${set.kind}.`, position);
    }
    const index = set.elements.findIndex((element) => equal(element, value));
    if (change === 'add' && index === -1) {
      set.elements.push(value);
    } else if (change === 'remove' && index !== -1) {
      set.elements.splice(index, 1);
    }
    return NOTHING;
  }

  /** A binary operator's value (docs/adr/0019-operators.md). */
  private async binary(
    expression: Extract<CompiledExpression, { type: 'binary' }>,
    frame: (RuntimeValue | undefined)[],
    fields?: ReadonlyMap<string, RuntimeValue>,
  ): Promise<RuntimeValue> {
    const { operator, position } = expression;
    const boolean = (value: boolean): RuntimeValue => ({ kind: 'boolean', value });
    const left = await this.evaluate(expression.left, frame, fields);
    // `and` and `or` only evaluate their right when it decides the result, and `orElse` only when its left is empty.
    if (operator === 'and' || operator === 'or') {
      const decided = this.truth(left, expression.left.position);
      return decided === (operator === 'or') ? boolean(decided) : boolean(this.truth(await this.evaluate(expression.right, frame, fields), expression.right.position));
    }
    if (operator === 'orElse') {
      return left.kind === 'nothing' ? this.evaluate(expression.right, frame, fields) : left;
    }
    const right = await this.evaluate(expression.right, frame, fields);
    switch (operator) {
      case '==':
        return boolean(equal(left, right));
      case '!=':
        return boolean(!equal(left, right));
      case 'in':
        return boolean(this.contains(right, left, position));
      case '<':
      case '<=':
      case '>':
      case '>=': {
        const order = compare(left, right);
        if (order === undefined) {
          throw new Panic(`A ${left.kind} and a ${right.kind} can't be compared with ${operator}.`, position);
        }
        return boolean(operator === '<' ? order < 0 : operator === '<=' ? order <= 0 : operator === '>' ? order > 0 : order >= 0);
      }
      default: {
        // Arithmetic acts on enum members' values.
        const a = operandOf(left);
        const b = operandOf(right);
        const result = a === undefined || b === undefined ? ({ kind: 'invalid' } as const) : arithmetic(operator, a, b);
        switch (result.kind) {
          case 'value':
            return result.value;
          case 'error':
            // A built-in error, from cant::Errors (docs/adr/0023-error-handling.md).
            return { kind: 'raised', error: `cant::Errors#${result.error}` };
          case 'panic':
            throw new Panic(result.message, position);
          case 'invalid':
            throw new Panic(`${operator} can't be applied to a ${left.kind} and a ${right.kind}.`, position);
        }
      }
    }
  }

  /** A `BOOLEAN`'s value, for `and`, `or`, `if` and `while`. */
  private truth(value: RuntimeValue, position: SourcePosition): boolean {
    if (value.kind !== 'boolean') {
      throw new Panic(`This needs a BOOLEAN, not a ${value.kind}.`, position);
    }
    return value.value;
  }

  /** Whether `value` is in `collection`, as `in` checks (docs/adr/0021-collections.md): an element, or a map's member's name. */
  private contains(collection: RuntimeValue, value: RuntimeValue, position: SourcePosition): boolean {
    switch (collection.kind) {
      case 'array':
      case 'set':
        return collection.elements.some((element) => element !== undefined && equal(element, value));
      case 'map': {
        const name = this.text(value, position);
        return collection.members.some(([member]) => member === name);
      }
      default:
        throw new Panic(`in needs a collection, not a ${collection.kind}.`, position);
    }
  }

  /**
   * A member of a value (docs/adr/0027-object-shapes.md, 0023): an object's field, a map's member,
   * an error's `data`, or a field of an entity or a page. One with no value is `NOTHING`.
   */
  private async member(value: RuntimeValue, name: string, position: SourcePosition): Promise<RuntimeValue> {
    switch (value.kind) {
      case 'anonymous':
        if (name === 'entityName') {
          return { kind: 'text', value: '@anonymous' };
        }
        if (name === 'identityFields') {
          return { kind: 'array', elements: [] };
        }
        break;
      case 'entity':
        // It always has one, so reading it loads nothing (docs/adr/0029-accessing-facets.md).
        if (name === '@id') {
          return { kind: 'text', value: value.id };
        }
        // `@subject`'s own fields, before it is narrowed (docs/adr/0010-security.md#the-type-of-subject).
        if (value === this.subject && (name === 'entityName' || name === 'identityFields')) {
          const { entity } = entityOf(this.program, value.entity);
          if (!Object.hasOwn(entity.exposed, name)) {
            return name === 'entityName'
              ? { kind: 'text', value: entity.name }
              : { kind: 'array', elements: entity.identity.map((field) => ({ kind: 'text', value: 'field' in field ? field.field : field.navigation })) };
          }
        }
        return this.entities.member(value, name, position);
      case 'page':
        return value.fields.get(name) ?? NOTHING;
      case 'object':
      case 'map':
        return value.members.find(([member]) => member === name)?.[1] ?? NOTHING;
      case 'raised':
        if (name === 'data') {
          return value.data ?? NOTHING;
        }
        break;
      default:
        break;
    }
    throw new Panic(`A ${value.kind} has no member ${name}.`, position);
  }

  /**
   * What `value[index]` reaches (docs/adr/0021-collections.md, 0027): an array's element, or the
   * member of a map, an object or an entity that the index names. It is `NOTHING` if there isn't one.
   */
  private async element(value: RuntimeValue, index: RuntimeValue, position: SourcePosition): Promise<RuntimeValue> {
    switch (value.kind) {
      case 'array':
        return value.elements[slotOf(value.elements, index, position)] ?? NOTHING;
      case 'map':
      case 'object':
        return this.member(value, this.text(index, position), position);
      case 'entity': {
        const name = this.text(index, position);
        return this.entities.hasField(value, name) ? this.member(value, name, position) : NOTHING;
      }
      default:
        throw new Panic(`A ${value.kind} can't be indexed.`, position);
    }
  }

  /**
   * Give an array's element or a map's member a value, or, with no value, delete it
   * (docs/adr/0021-collections.md#changing-collections). It gives an error if it can't.
   */
  private change(collection: Extract<RuntimeValue, { kind: 'array' | 'map' }>, key: RuntimeValue | string, value: RuntimeValue | undefined, position: SourcePosition): RuntimeValue {
    if (collection.kind === 'map') {
      const { members } = collection;
      const name = typeof key === 'string' ? key : this.text(key, position);
      const at = members.findIndex(([member]) => member === name);
      if (value === undefined) {
        if (at !== -1) {
          members.splice(at, 1);
        }
      } else if (at === -1) {
        members.push([name, value]);
      } else {
        // A new pair, since a copy of the map can share the old one.
        members[at] = [name, value];
      }
      return NOTHING;
    }
    if (typeof key === 'string') {
      throw new Panic(`An array has no member ${key}.`, position);
    }
    const { elements } = collection;
    const slot = slotOf(elements, key, position);
    if (value === undefined) {
      // The slot stays, with no element, so later elements keep their indexes.
      if (slot >= 0 && slot < elements.length) {
        elements[slot] = undefined;
      }
      return NOTHING;
    }
    if (slot < 0) {
      return builtInError('IndexBeforeStart');
    }
    if (slot >= MOST_SLOTS) {
      throw new Panic(`An array can't have an element at index ${String(slot)}. Its last possible index is ${String(MOST_SLOTS - 1)}.`, position);
    }
    // Past the end, this leaves the slots between with no element.
    elements[slot] = value;
    return NOTHING;
  }

  /** A prefix operator's value (docs/adr/0019-operators.md). */
  private unary(operator: '!' | '-' | 'isEmpty' | 'reveal', value: RuntimeValue, position: SourcePosition): RuntimeValue {
    switch (operator) {
      case '!':
        if (value.kind === 'boolean') {
          return { kind: 'boolean', value: !value.value };
        }
        break;
      case '-':
        if (value.kind === 'number' || value.kind === 'duration') {
          // `0 - x`, so that `-0` is `0`.
          return { kind: value.kind, value: 0 - value.value };
        }
        break;
      case 'isEmpty':
        return { kind: 'boolean', value: value.kind === 'nothing' };
      case 'reveal':
        if (value.kind === 'secret') {
          // A new object each time, so changing one never changes the secret (docs/adr/0049-secrets.md).
          if (value.value === undefined) {
            throw new Panic(`This test case gives no value for the secret ${value.name}. Give it one in its \`secrets\` parameter.`, position);
          }
          return structuredClone(value.value);
        }
        break;
    }
    throw new Panic(`${operator} can't be applied to a ${value.kind}.`, position);
  }

  /** Whether a value is of a type, as `instanceOf` checks (docs/adr/0033-unknown-type.md). */
  private isInstance(value: RuntimeValue, type: CompiledTypeRef, position: SourcePosition): boolean {
    switch (type.kind) {
      case 'base':
        return value.kind === BASE_KINDS[type.name];
      case 'unknown':
        return value.kind !== 'nothing' && value.kind !== 'raised';
      case 'anyError':
        return value.kind === 'raised';
      case 'readonly':
        return this.isInstance(value, type.inner, position);
      case 'optional':
        return value.kind === 'nothing' || this.isInstance(value, type.inner, position);
      case 'nothing':
        return false;
      case 'enum': {
        const base = value.kind === 'enum' ? value.value : value;
        return type.values.some((member) => equal(member, base));
      }
      case 'array':
      case 'set':
        return value.kind === type.kind && value.elements.every((element) => element === undefined || this.isInstance(element, type.element, position));
      case 'map':
        return value.kind === 'map' && value.members.every(([, member]) => this.isInstance(member, type.value, position));
      case 'page':
        return value.kind === 'page' && value.entity === type.entity;
      case 'object':
        return (
          value.kind === 'object' &&
          Object.entries(type.fields).every(([name, field]) => {
            const member = value.members.find(([held]) => held === name);
            return member === undefined ? field.kind === 'optional' : this.isInstance(member[1], field, position);
          })
        );
      case 'named': {
        const declared = this.program.types[type.symbol];
        switch (declared?.kind) {
          case 'error':
            return value.kind === 'raised' && value.error === type.symbol;
          case 'model':
            return value.kind === 'object' && value.model === type.symbol;
          case 'enum':
            return value.kind === 'enum' && value.enum === type.symbol;
          case 'entity':
            return value.kind === 'entity' && value.entity === type.symbol;
          default:
            break;
        }
        break;
      }
      default:
        break;
    }
    throw new Panic(`The interpreter can't check instanceOf ${type.kind === 'named' ? nameOf(type.symbol) : type.kind} yet.`, position);
  }

  /**
   * An object of a model (docs/adr/0027-object-shapes.md): the members it is given, then each
   * default of a field it isn't given, in the order the compiler worked out, so that a default can
   * use the fields before it. Its members are in the order of the model's fields, and a field that
   * is optional and empty isn't one of them.
   */
  private async construct(symbol: string, given: [string, RuntimeValue][], position: SourcePosition): Promise<RuntimeValue> {
    const model = this.program.types[symbol];
    if (model?.kind !== 'model') {
      throw new Panic(`The compiled program has no model ${symbol}.`, position);
    }
    return { kind: 'object', model: symbol, members: await this.fill(model, given, `an object of ${nameOf(symbol)}`, position) };
  }

  /** The members of an object with these fields, and its defaults. */
  private async fill(
    { fields, defaultOrder }: Pick<CompiledModel, 'fields' | 'defaultOrder'>,
    given: [string, RuntimeValue][],
    what: string,
    position: SourcePosition,
  ): Promise<[string, RuntimeValue][]> {
    const known = new Map<string, RuntimeValue>(given);
    for (const index of defaultOrder) {
      const field = fields[index];
      if (field?.default !== undefined && !known.has(field.name)) {
        const value = await this.evaluate(field.default, [], known);
        if (value.kind !== 'nothing') {
          known.set(field.name, held(value, field.default.position));
        }
      }
    }
    const members: [string, RuntimeValue][] = [];
    for (const field of fields) {
      const value = known.get(field.name);
      if (value !== undefined) {
        members.push([field.name, value]);
      } else if (!field.optional) {
        throw new Panic(`${what.charAt(0).toUpperCase()}${what.slice(1)} has no value for its field ${field.name}.`, position);
      }
    }
    return members;
  }

  /** A built-in value (docs/adr/0024-built-in-values.md). */
  private builtIn(name: string, position: SourcePosition): RuntimeValue {
    switch (name) {
      case 'stdin':
      case 'stdout':
      case 'stderr':
        return { kind: 'stream', name };
      case 'now':
        return { kind: 'dateTime', value: this.now };
      case 'subject':
        return this.subject;
      case 'request':
        if (this.request === undefined) {
          throw new Panic('There is no request here.', position);
        }
        return this.request.value;
      case 'result':
      case 'error':
        // Before the action has finished, it has no result.
        if (this.result === undefined) {
          throw new Panic(`@${name} has no value until the action has finished.`, position);
        }
        return name === 'result' || this.result.kind === 'raised' ? this.result : NOTHING;
      default:
        throw new Panic(`The interpreter can't give @${name} yet.`, position);
    }
  }

  /** A value converted to text, as an interpolation does (docs/adr/0011-converting-values-to-text.md). */
  private text(value: RuntimeValue, position: SourcePosition): string {
    if (value.kind === 'stream' || value.kind === 'nothing' || value.kind === 'secret' || value.kind === 'page' || value.kind === 'anonymous') {
      throw new Panic(`This ${value.kind} can't be converted to text.`, position);
    }
    // An error, once it is narrowed, is its name, then its data as a model is (docs/adr/0011-converting-values-to-text.md#errors).
    if (value.kind === 'raised') {
      return value.data === undefined ? nameOf(value.error) : `${nameOf(value.error)}: ${this.text(value.data, position)}`;
    }
    // An array or a set is its elements, joined with ", ", skipping empty slots (docs/adr/0021-collections.md#converting-collections-to-text).
    if (value.kind === 'array' || value.kind === 'set') {
      return value.elements.flatMap((element) => (element === undefined ? [] : [this.text(element, position)])).join(', ');
    }
    // A map is its members, each as `name: value`, joined with ", " (docs/adr/0021-collections.md#converting-collections-to-text).
    if (value.kind === 'map') {
      return value.members.map(([name, member]) => `${name}: ${this.text(member, position)}`).join(', ');
    }
    // An object is its fields, one layer deep (docs/adr/0011-converting-values-to-text.md#models).
    if (value.kind === 'object') {
      return value.members.map(([name, member]) => `${name}: ${this.fieldText(member, position)}`).join(', ');
    }
    // An entity is its `@id` (docs/adr/0011-converting-values-to-text.md).
    return value.kind === 'entity' ? value.id : toText(value);
  }

  /** An object's field as text: an object inside it is its model's name, and a collection is `collection`. */
  private fieldText(value: RuntimeValue, position: SourcePosition): string {
    switch (value.kind) {
      case 'object':
        return value.model === undefined ? 'model' : nameOf(value.model);
      case 'array':
      case 'set':
      case 'map':
        return 'collection';
      default:
        return this.text(value, position);
    }
  }

  /** A value as native code is given it (docs/adr/0036-native-modules.md#representing-values). */
  private toNative(value: RuntimeValue, position: SourcePosition): unknown {
    switch (value.kind) {
      case 'text':
      case 'number':
      case 'boolean':
        return value.value;
      case 'dateTime':
        return new Date(value.value);
      case 'duration':
        return new CantDuration(value.value);
      case 'enum':
        return this.toNative(value.value, position);
      case 'object':
        return Object.fromEntries(value.members.map(([name, member]) => [name, this.toNative(member, position)]));
      case 'array': {
        // An empty slot is a hole (docs/adr/0036-native-modules.md#representing-values).
        const elements: unknown[] = new Array(value.elements.length);
        value.elements.forEach((element, index) => {
          if (element !== undefined) {
            elements[index] = this.toNative(element, position);
          }
        });
        return elements;
      }
      case 'set':
        return new Set(value.elements.map((element) => this.toNative(element, position)));
      case 'map':
        return new Map(value.members.map(([name, member]) => [name, this.toNative(member, position)]));
      case 'stream':
        return this.streams[value.name];
      case 'nothing':
        return undefined;
      case 'entity':
        // Only the standard library is given entities so far, which it holds as they are.
        return value;
      case 'page':
        throw new Panic("A page can't be given to native code.", position);
      case 'secret':
        throw new Panic("A SECRET can't be given to native code.", position);
      case 'anonymous':
        throw new Panic("@subject can't be given to native code.", position);
      case 'raised':
        throw new Panic('A result that holds an error can\'t be given to native code.', position);
    }
  }

  /**
   * A value native code gave, as a Cant value: of the type the action declares, or the type its
   * JavaScript value gives (docs/adr/0036-native-modules.md#inferring-types).
   */
  private fromNative(value: unknown, position: SourcePosition, declared?: CompiledTypeRef): RuntimeValue {
    const type = declared?.kind === 'readonly' ? declared.inner : declared;
    if (value === undefined) {
      return NOTHING;
    }
    const base = baseOf(value) ?? (value instanceof EntityValue ? value : undefined);
    if (base !== undefined) {
      return base;
    }
    // A collection's elements are of its element type, or inferred where it has none (docs/adr/0036-native-modules.md#inferring-types).
    if (Array.isArray(value)) {
      const element = type?.kind === 'array' ? type.element : undefined;
      const elements: (RuntimeValue | undefined)[] = [];
      for (let index = 0; index < value.length; index++) {
        elements.push(index in value ? this.fromNative(value[index], position, element) : undefined);
      }
      return { kind: 'array', elements };
    }
    if (value instanceof Set) {
      const element = type?.kind === 'set' ? type.element : undefined;
      return { kind: 'set', elements: [...value].map((member) => this.fromNative(member, position, element)) };
    }
    if (value instanceof Map) {
      const member = type?.kind === 'map' ? type.value : undefined;
      return {
        kind: 'map',
        members: [...(value as Map<unknown, unknown>)].map(([name, held]): [string, RuntimeValue] => [String(name), this.fromNative(held, position, member)]),
      };
    }
    if (typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
      return {
        kind: 'object',
        members: Object.entries(value).map(([name, member]) => [name, held(this.fromNative(member, position), position)]),
      };
    }
    throw new Panic(
      `The interpreter can't take ${type === undefined ? 'this value' : `a ${type.kind} value`} from native code yet, such as a collection.`,
      position,
    );
  }
}

const copiesOf = (members: [string, RuntimeValue][]): [string, RuntimeValue][] => members.map(([name, value]) => [name, copyOf(value)]);

/** The most slots an array can have, which is the most a JavaScript array can. */
const MOST_SLOTS = 2 ** 32 - 1;

/**
 * The slot of an array that an index is for (docs/adr/0021-collections.md#arrays): truncated
 * towards zero, and counted from the end when it is negative. It can be outside the array.
 */
function slotOf(elements: readonly unknown[], index: RuntimeValue, position: SourcePosition): number {
  const number = operandOf(index);
  if (number?.kind !== 'number') {
    throw new Panic(`An array's index must be a NUMBER, not a ${index.kind}.`, position);
  }
  const whole = Math.trunc(number.value);
  return whole < 0 ? elements.length + whole : whole;
}

/** A value that an object is given as a member, which can be any that a field's type can be. */
function held(value: RuntimeValue, position: SourcePosition): RuntimeValue {
  switch (value.kind) {
    case 'stream':
    case 'nothing':
    case 'secret':
      throw new Panic(`An object can't hold a ${value.kind}.`, position);
    case 'raised':
      throw new Panic("An object can't hold an error.", position);
    case 'anonymous':
      throw new Panic("An object can't hold @subject.", position);
    default:
      return value;
  }
}

const notAuthorized = (trigger: CompiledTrigger): string => `The subject isn't allowed to run ${nameOf(trigger.action)}, because this \`auth\` rule is false.`;

/** The kind of value each base type's values have. `FILE` has none yet. */
const BASE_KINDS: Record<Extract<CompiledTypeRef, { kind: 'base' }>['name'], RuntimeValue['kind'] | undefined> = {
  TEXT: 'text',
  NUMBER: 'number',
  BOOLEAN: 'boolean',
  DATE_TIME: 'dateTime',
  DURATION: 'duration',
  FILE: undefined,
};

/**
 * How two values are ordered, for `<`, `<=`, `>` and `>=` (docs/adr/0019-operators.md): numbers,
 * text by UTF-16 code unit, instants and durations, and enum values by their members' values. It
 * is `undefined` for values that can't be ordered.
 */
function compare(left: RuntimeValue, right: RuntimeValue): number | undefined {
  const a = operandOf(left);
  const b = operandOf(right);
  if (a === undefined || a.kind !== b?.kind || a.kind === 'boolean') {
    return undefined;
  }
  return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
}
