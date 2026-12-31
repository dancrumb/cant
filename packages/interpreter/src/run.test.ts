import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { COMPILED_FORMAT, type CompiledAction, type CompiledExpression, type CompiledProgram, type CompiledStatement, type CompiledTrigger, type SourcePosition } from '@dancrumb/cant-shared';
import { Panic, run } from './run.ts';
import { STANDARD_ACTIONS, type StandardAction } from './stdlib/index.ts';

const at = (line: number): SourcePosition => ({ module: 'main.cant', start: { line, column: 1 }, end: { line, column: 2 } });
const text = (value: string, line = 1): CompiledExpression => ({ type: 'value', value: { kind: 'text', value }, position: at(line) });

/** `cant::IO#write`, as a compiled program records it (packages/compiler/stdlib/IO.cant). */
const WRITE: CompiledAction = {
  parameters: [
    { name: 'message', type: { kind: 'base', name: 'TEXT' }, optional: false },
    { name: 'stream', type: { kind: 'stream', direction: 'output' }, optional: true, default: { type: 'builtIn', name: 'stdout', position: at(1) } },
  ],
  returns: { kind: 'void' },
  optional: false,
  raises: ['cant::IO#StreamError'],
  defaultOrder: [1],
  implementation: { kind: 'standard' },
  position: at(1),
};

const program = (actions: Record<string, CompiledAction>, triggers: Partial<CompiledTrigger>[]): CompiledProgram => ({
  format: COMPILED_FORMAT,
  build: 'test',
  entry: 'main.cant',
  types: {},
  actions: { 'cant::IO#write': WRITE, ...actions },
  constants: {},
  secrets: {},
  dataStores: {},
  relations: [],
  permissions: [],
  triggers: triggers.map((trigger) => ({ action: 'main.cant#Main', source: 'Start', parameters: {}, arguments: {}, assertions: [], position: at(1), ...trigger })),
});

const body = (parameters: CompiledAction['parameters'], locals: number, statements: CompiledAction['implementation'] & { kind: 'body' } extends { body: infer B } ? B : never): CompiledAction => ({
  parameters,
  returns: { kind: 'void' },
  optional: false,
  raises: [],
  defaultOrder: parameters.flatMap((parameter, index) => (parameter.default === undefined ? [] : [index])),
  implementation: { kind: 'body', locals, body: statements },
  position: at(1),
});

const write = (message: CompiledExpression, stream?: string): CompiledExpression => ({
  type: 'call',
  action: 'cant::IO#write',
  arguments: [message, stream === undefined ? { type: 'omitted' } : { type: 'builtIn', name: stream, position: at(1) }],
  position: at(1),
});

/** Everything written to a stream so far. `read()` can give one write at a time, so this reads until there is no more. */
const read = (stream: PassThrough): string => {
  const chunks: Buffer[] = [];
  for (let chunk = stream.read() as Buffer | null; chunk !== null; chunk = stream.read() as Buffer | null) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
};

/** Run a program, with `stdin` as its standard input, and give what it wrote to standard output and standard error. */
const output = async (compiled: CompiledProgram, stdin: Readable = new PassThrough()): Promise<{ stdout: string; stderr: string }> => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  await run(compiled, { root: '/app', streams: { stdin, stdout, stderr } });
  return { stdout: read(stdout), stderr: read(stderr) };
};

test('runs hello world: a Start trigger whose action writes to @stdout', async () => {
  const hello = program({ 'main.cant#Main': body([], 0, [{ type: 'expression', expression: write(text('Hello World'), 'stdout'), position: at(5) }]) }, [{}]);
  assert.deepEqual(await output(hello), { stdout: 'Hello World', stderr: '' });
});

test('gives arguments, defaults and locals, interpolates, and leaves write to default to @stdout', async () => {
  const greet = body(
    [
      { name: 'name', type: { kind: 'base', name: 'TEXT' }, optional: false },
      { name: 'greeting', type: { kind: 'base', name: 'TEXT' }, optional: true, default: text('Hello') },
    ],
    3,
    [
      {
        type: 'let',
        slot: 2,
        value: { type: 'template', parts: [{ type: 'local', slot: 1, position: at(1) }, ', ', { type: 'local', slot: 0, position: at(1) }, '!'], position: at(1) },
        position: at(1),
      },
      { type: 'expression', expression: write({ type: 'local', slot: 2, position: at(1) }), position: at(1) },
      { type: 'expression', expression: write(text('oops'), 'stderr'), position: at(1) },
    ],
  );
  assert.deepEqual(await output(program({ 'main.cant#Main': greet }, [{ arguments: { name: text('Ada') } }])), { stdout: 'Hello, Ada!', stderr: 'oops' });
});

test('gives a map literal to native code, and lets cant::Console write to the program\'s @stderr', async () => {
  const info: CompiledAction = {
    parameters: [
      { name: 'message', type: { kind: 'base', name: 'TEXT' }, optional: false },
      { name: 'data', type: { kind: 'map', value: { kind: 'unknown' } }, optional: true },
    ],
    returns: { kind: 'void' },
    optional: false,
    raises: [],
    defaultOrder: [],
    implementation: { kind: 'standard' },
    position: at(1),
  };
  const data: CompiledExpression = {
    type: 'map',
    value: { kind: 'unknown' },
    members: [
      ['user', text('ada')],
      ['tries', { type: 'value', value: { kind: 'number', value: 2 }, position: at(1) }],
    ],
    position: at(1),
  };
  const main = body([], 0, [
    { type: 'expression', expression: { type: 'call', action: 'cant::Console#info', arguments: [text('Signed in'), data], position: at(1) }, position: at(1) },
    { type: 'expression', expression: write({ type: 'template', parts: ['Saw ', data], position: at(1) }), position: at(1) },
  ]);
  assert.deepEqual(await output(program({ 'cant::Console#info': info, 'main.cant#Main': main }, [{}])), {
    stdout: 'Saw user: ada, tries: 2',
    stderr: 'INFO  Signed in  user: ada, tries: 2\n',
  });
});

test('copies an object of a named model into a map', async () => {
  const show = body([{ name: 'customer', type: { kind: 'named', symbol: 'main.cant#Customer' }, optional: false }], 1, [
    {
      type: 'expression',
      expression: write({ type: 'template', parts: [{ type: 'copyToMap', value: { type: 'local', slot: 0, position: at(1) }, position: at(1) }], position: at(1) }),
      position: at(1),
    },
  ]);
  const customer: CompiledExpression = {
    type: 'value',
    value: { kind: 'object', model: 'main.cant#Customer', members: [['name', { kind: 'text', value: 'Ada' }], ['age', { kind: 'number', value: 36 }]] },
    position: at(1),
  };
  assert.deepEqual(await output(program({ 'main.cant#Main': show }, [{ arguments: { customer } }])), { stdout: 'name: Ada, age: 36', stderr: '' });
});

test('constructs an object of a model: given fields, then defaults that use other fields, in the model\'s order', async () => {
  const program_ = (given: [string, CompiledExpression][]): CompiledProgram => {
    const compiled = program(
      {
        'main.cant#Main': body([{ name: 'disk', type: { kind: 'named', symbol: 'main.cant#Disk' }, optional: false }], 1, [
          { type: 'expression', expression: write({ type: 'template', parts: [{ type: 'local', slot: 0, position: at(1) }], position: at(1) }), position: at(1) },
        ]),
      },
      [{ arguments: { disk: { type: 'construct', model: 'main.cant#Disk', value: { type: 'object', members: given, position: at(9) }, position: at(9) } } }],
    );
    compiled.types['main.cant#Disk'] = {
      kind: 'model',
      fields: [
        { name: 'path', type: { kind: 'base', name: 'TEXT' }, optional: false },
        { name: 'free', type: { kind: 'base', name: 'NUMBER' }, optional: false },
        { name: 'label', type: { kind: 'base', name: 'TEXT' }, optional: true, default: { type: 'template', parts: ['Disk at ', { type: 'field', name: 'path', position: at(1) }], position: at(1) } },
        { name: 'owner', type: { kind: 'base', name: 'TEXT' }, optional: true },
      ],
      defaultOrder: [2],
    };
    return compiled;
  };
  const number = (value: number): CompiledExpression => ({ type: 'value', value: { kind: 'number', value }, position: at(1) });

  assert.deepEqual(await output(program_([['free', number(3)], ['path', text('/tmp')]])), { stdout: 'path: /tmp, free: 3, label: Disk at /tmp', stderr: '' });
  assert.deepEqual(await output(program_([['path', text('/tmp')], ['free', number(3)], ['label', text('Scratch')], ['owner', text('ada')]])), {
    stdout: 'path: /tmp, free: 3, label: Scratch, owner: ada',
    stderr: '',
  });
  await assert.rejects(output(program_([['path', text('/tmp')]])), (caught: unknown) => {
    assert.ok(caught instanceof Panic);
    assert.equal(caught.message, 'An object of Disk has no value for its field free.');
    assert.equal(caught.position?.start.line, 9);
    return true;
  });
});

/** `cant::IO#read`, as a compiled program records it (packages/compiler/stdlib/IO.cant). */
const READ: CompiledAction = {
  parameters: [{ name: 'stream', type: { kind: 'stream', direction: 'input', file: true }, optional: true, default: { type: 'builtIn', name: 'stdin', position: at(1) } }],
  returns: { kind: 'array', element: { kind: 'base', name: 'NUMBER' } },
  optional: false,
  raises: ['cant::IO#StreamError'],
  defaultOrder: [0],
  implementation: { kind: 'standard' },
  position: at(1),
};

/** `bytes := IO::read()`, then `if bytes instanceOf IO::StreamError`, writing the error, or else the bytes. */
const readOrOops = (): CompiledProgram => {
  const bytes: CompiledExpression = { type: 'local', slot: 0, position: at(1) };
  const compiled = program(
    {
      'cant::IO#read': READ,
      'main.cant#Main': body([], 1, [
        { type: 'let', slot: 0, value: { type: 'call', action: 'cant::IO#read', arguments: [{ type: 'omitted' }], position: at(1) }, position: at(1) },
        {
          type: 'if',
          test: { type: 'instanceOf', value: bytes, target: { kind: 'named', symbol: 'cant::IO#StreamError' }, position: at(1) },
          then: [
            { type: 'expression', expression: write({ type: 'template', parts: ['OOPS: ', bytes], position: at(1) }), position: at(1) },
            { type: 'return', value: { type: 'unary', operator: '-', argument: { type: 'value', value: { kind: 'number', value: 1 }, position: at(1) }, position: at(1) }, position: at(1) },
          ],
          else: [{ type: 'expression', expression: write({ type: 'template', parts: ['Read ', bytes], position: at(1) }), position: at(1) }],
          position: at(1),
        },
      ]),
    },
    [{}],
  );
  compiled.types['cant::IO#StreamError'] = { kind: 'error', data: { fields: [{ name: 'reason', type: { kind: 'base', name: 'TEXT' }, optional: false }], defaultOrder: [] } };
  return compiled;
};

test('takes an array from native code, and checks a result with instanceOf in an if', async () => {
  assert.deepEqual(await output(readOrOops(), Readable.from([Buffer.from('hi')])), { stdout: 'Read 104, 105', stderr: '' });
  const broken = new Readable({
    read() {
      this.destroy(new Error('broken'));
    },
  });
  assert.deepEqual(await output(readOrOops(), broken), { stdout: 'OOPS: StreamError: reason: broken', stderr: '' });
});

test('makes arrays and sets, applies prefix operators, and checks base types with instanceOf', async () => {
  const value = (held: Extract<CompiledExpression, { type: 'value' }>['value']): CompiledExpression => ({ type: 'value', value: held, position: at(1) });
  const one = value({ kind: 'number', value: 1 });
  const show = (expression: CompiledExpression): CompiledStatement => ({ type: 'expression', expression: write({ type: 'template', parts: [expression, ';'], position: at(1) }), position: at(1) });
  const compiled = program(
    {
      'main.cant#Main': body([], 0, [
        show({ type: 'array', element: { kind: 'base', name: 'NUMBER' }, elements: [one, value({ kind: 'number', value: 2 }), one], position: at(1) }),
        show({ type: 'set', element: { kind: 'base', name: 'NUMBER' }, elements: [one, value({ kind: 'number', value: 2 }), one], position: at(1) }),
        show({ type: 'unary', operator: '-', argument: one, position: at(1) }),
        show({ type: 'unary', operator: '!', argument: value({ kind: 'boolean', value: true }), position: at(1) }),
        show({ type: 'instanceOf', value: one, target: { kind: 'base', name: 'NUMBER' }, position: at(1) }),
        show({ type: 'instanceOf', value: one, target: { kind: 'base', name: 'TEXT' }, position: at(1) }),
        show({ type: 'instanceOf', value: one, target: { kind: 'anyError' }, position: at(1) }),
      ]),
    },
    [{}],
  );
  assert.deepEqual(await output(compiled), { stdout: '1, 2, 1;1, 2;-1;false;true;false;false;', stderr: '' });
});

test('applies binary operators, short-circuiting and, or and orElse', async () => {
  const value = (held: Extract<CompiledExpression, { type: 'value' }>['value']): CompiledExpression => ({ type: 'value', value: held, position: at(1) });
  const n = (held: number): CompiledExpression => value({ kind: 'number', value: held });
  const yes = value({ kind: 'boolean', value: true });
  const no = value({ kind: 'boolean', value: false });
  // A local with no value, which panics if it is evaluated.
  const unset: CompiledExpression = { type: 'local', slot: 0, position: at(1) };
  const binary = (operator: Extract<CompiledExpression, { type: 'binary' }>['operator'], left: CompiledExpression, right: CompiledExpression): CompiledExpression => ({
    type: 'binary',
    operator,
    left,
    right,
    position: at(1),
  });
  const show = (expression: CompiledExpression): CompiledStatement => ({ type: 'expression', expression: write({ type: 'template', parts: [expression, ';'], position: at(1) }), position: at(1) });
  const empty: CompiledExpression = { type: 'unwrap', value: { type: 'call', action: 'main.cant#Nothing', arguments: [], position: at(1) }, ignored: false, position: at(1) };
  const compiled = program(
    {
      'main.cant#Nothing': { ...body([], 0, [{ type: 'return', value: { type: 'nothing' }, position: at(1) }]), returns: { kind: 'base', name: 'TEXT' }, optional: true },
      'main.cant#Main': body([], 1, [
        show(binary('+', n(2), binary('*', n(3), n(4)))),
        show(binary('%', n(-7), n(3))),
        show(binary('==', value({ kind: 'text', value: 'a' }), value({ kind: 'text', value: 'a' }))),
        show(binary('!=', n(1), n(1))),
        show(binary('<', value({ kind: 'text', value: 'a' }), value({ kind: 'text', value: 'b' }))),
        show(binary('>=', n(1), n(2))),
        show(binary('or', yes, unset)),
        show(binary('and', no, unset)),
        show(binary('and', yes, no)),
        show(binary('orElse', empty, value({ kind: 'text', value: 'fallback' }))),
        show(binary('orElse', value({ kind: 'text', value: 'held' }), unset)),
        show(binary('in', n(2), { type: 'array', element: { kind: 'base', name: 'NUMBER' }, elements: [n(1), n(2)], position: at(1) })),
        show(binary('in', value({ kind: 'text', value: 'b' }), { type: 'map', value: { kind: 'base', name: 'NUMBER' }, members: [['a', n(1)]], position: at(1) })),
        show({ type: 'instanceOf', value: binary('/', n(1), n(0)), target: { kind: 'named', symbol: 'cant::Errors#DivisionByZero' }, position: at(1) }),
      ]),
    },
    [{}],
  );
  compiled.types['cant::Errors#DivisionByZero'] = { kind: 'error' };
  assert.deepEqual(await output(compiled), { stdout: '14;2;true;false;true;false;true;false;false;fallback;held;true;false;true;', stderr: '' });
});

/** `cant::IO#readline`, as a compiled program records it, and a call to it, for loops that end when the input does. */
const READLINE: CompiledAction = {
  ...WRITE,
  parameters: [{ name: 'stream', type: { kind: 'stream', direction: 'input' }, optional: true, default: { type: 'builtIn', name: 'stdin', position: at(1) } }],
  returns: { kind: 'base', name: 'TEXT' },
  optional: true,
  defaultOrder: [0],
};
const readline: CompiledExpression = { type: 'call', action: 'cant::IO#readline', arguments: [{ type: 'omitted' }], position: at(1) };
const say = (message: CompiledExpression): CompiledStatement => ({ type: 'expression', expression: write(message), position: at(1) });
const isLine = (word: string): CompiledExpression => ({ type: 'binary', operator: '==', left: { type: 'local', slot: 0, position: at(1) }, right: text(word), position: at(1) });
const always: CompiledExpression = { type: 'value', value: { kind: 'boolean', value: true }, position: at(1) };

test('runs a while loop until its condition is false, which it checks before each pass', async () => {
  const main = body([], 0, [
    {
      type: 'while',
      test: { type: 'binary', operator: '==', left: readline, right: text('again'), position: at(1) },
      body: [say(text('pass '))],
      position: at(1),
    },
    say(text('done')),
  ]);
  const compiled = program({ 'main.cant#Main': main, 'cant::IO#readline': READLINE }, [{}]);
  assert.deepEqual(await output(compiled, Readable.from([Buffer.from('again\nagain\nstop\nagain\n')])), { stdout: 'pass pass done', stderr: '' });
  assert.deepEqual(await output(compiled, Readable.from([Buffer.from('stop\n')])), { stdout: 'done', stderr: '' });
});

test('break, continue and return in nested while loops', async () => {
  // The inner loop reads lines: `skip` continues it, `next` breaks out of it, and `quit` returns from the action.
  const when = (word: string, then: CompiledStatement[]): CompiledStatement => ({ type: 'if', test: isLine(word), then, position: at(1) });
  const main = body([], 1, [
    {
      type: 'while',
      test: always,
      body: [
        say(text('[')),
        {
          type: 'while',
          test: always,
          body: [
            { type: 'let', slot: 0, value: readline, position: at(1) },
            when('skip', [{ type: 'continue', position: at(1) }]),
            when('next', [{ type: 'break', position: at(1) }]),
            when('quit', [{ type: 'return', position: at(1) }]),
            say({ type: 'local', slot: 0, position: at(1) }),
          ],
          position: at(1),
        },
        say(text(']')),
      ],
      position: at(1),
    },
    say(text('unreachable')),
  ]);
  const compiled = program({ 'main.cant#Main': main, 'cant::IO#readline': READLINE }, [{}]);
  assert.deepEqual(await output(compiled, Readable.from([Buffer.from('a\nskip\nb\nnext\nc\nquit\nd\n')])), { stdout: '[ab][c', stderr: '' });
});

test('runs a for loop over an array or a set, with break, continue and return', async () => {
  const item: CompiledExpression = { type: 'local', slot: 0, position: at(1) };
  const list = (type: 'array' | 'set', ...words: string[]): CompiledExpression => ({ type, element: { kind: 'base', name: 'TEXT' }, elements: words.map((word) => text(word)), position: at(1) });
  const when = (word: string, then: CompiledStatement[]): CompiledStatement => ({ type: 'if', test: isLine(word), then, position: at(1) });
  const each = (iterable: CompiledExpression, ...statements: CompiledStatement[]): CompiledStatement => ({ type: 'for', slot: 0, iterable, body: statements, position: at(1) });
  const main = body([], 2, [
    each(list('array', 'a', 'b', 'a'), say(item)),
    say(text(';')),
    each(list('set', 'a', 'b', 'a'), say(item)),
    say(text(';')),
    each(list('array'), say(text('never'))),
    each(list('array', 'a', 'skip', 'b', 'stop', 'c'), when('skip', [{ type: 'continue', position: at(1) }]), when('stop', [{ type: 'break', position: at(1) }]), say(item)),
    say(text(';')),
    // The inner loop's break only ends the inner loop, and its return ends the action.
    each(
      list('array', 'x', 'y', 'z'),
      {
        type: 'for',
        slot: 1,
        iterable: list('array', '1', '2'),
        body: [say(item), say({ type: 'local', slot: 1, position: at(1) }), when('x', [{ type: 'break', position: at(1) }]), when('y', [{ type: 'return', position: at(1) }])],
        position: at(1),
      },
      say(text('|')),
    ),
    say(text('unreachable')),
  ]);
  assert.deepEqual(await output(program({ 'main.cant#Main': main }, [{}])), { stdout: 'aba;ab;ab;x1|y1', stderr: '' });
});

test('skips the empty slots of an array in a for loop', async (t) => {
  // A hole in an array from native code is an empty slot, which an array literal can't have.
  const actions = STANDARD_ACTIONS as Map<string, StandardAction>;
  actions.set('cant::Test#sparse', () => {
    const sparse: number[] = [];
    sparse[1] = 1;
    sparse[3] = 3;
    return sparse;
  });
  t.after(() => actions.delete('cant::Test#sparse'));
  const main = body([], 1, [
    {
      type: 'for',
      slot: 0,
      iterable: { type: 'call', action: 'cant::Test#sparse', arguments: [], position: at(1) },
      body: [say({ type: 'template', parts: [{ type: 'local', slot: 0, position: at(1) }, ';'], position: at(1) })],
      position: at(1),
    },
  ]);
  const sparse: CompiledAction = { ...READ, parameters: [], raises: [], defaultOrder: [] };
  assert.deepEqual(await output(program({ 'main.cant#Main': main, 'cant::Test#sparse': sparse }, [{}])), { stdout: '1;3;', stderr: '' });
});

test('ends the action with an error it defers, and panics for one it ignores', async () => {
  const number = (value: number): CompiledExpression => ({ type: 'value', value: { kind: 'number', value }, position: at(1) });
  const divide: CompiledExpression = { type: 'binary', operator: '/', left: number(1), right: number(0), position: at(3) };
  const zero = 'cant::Errors#DivisionByZero';
  const attempt: CompiledExpression = { type: 'call', action: 'main.cant#Try', arguments: [], position: at(1) };
  const caught: CompiledStatement = {
    type: 'if',
    test: { type: 'instanceOf', value: attempt, target: { kind: 'named', symbol: zero }, position: at(1) },
    then: [say(text('caught'))],
    else: [say(text('fine'))],
    position: at(1),
  };
  const attempts = async (...statements: CompiledStatement[]): Promise<string> => {
    const compiled = program({ 'main.cant#Try': { ...body([], 1, statements), raises: [zero] }, 'main.cant#Main': body([], 0, [caught]) }, [{}]);
    compiled.types[zero] = { kind: 'error' };
    return (await output(compiled)).stdout;
  };
  const show = (ignored: boolean): CompiledStatement => say({ type: 'template', parts: [{ type: 'unwrap', value: divide, ignored, position: at(3) }], position: at(1) });
  const loop = (inner: CompiledStatement): CompiledStatement => ({ type: 'while', test: always, body: [inner], position: at(1) });

  // It ends the action where it is used, from inside a loop too, and its caller gets the error.
  assert.equal(await attempts(say(text('before ')), loop(show(false)), say(text('after '))), 'before caught');
  // Holding it isn't using it.
  assert.equal(await attempts({ type: 'let', slot: 0, value: divide, position: at(1) }, say(text('after '))), 'after fine');
  // On its own line, only the errors it defers end the action.
  const alone = (defers?: string[] | 'all'): CompiledStatement => ({ type: 'expression', expression: divide, ...(defers !== undefined && { defers }), position: at(1) });
  assert.equal(await attempts(alone([zero]), say(text('after '))), 'caught');
  assert.equal(await attempts(alone('all'), say(text('after '))), 'caught');
  assert.equal(await attempts(alone(['main.cant#Other']), say(text('after '))), 'after fine');
  assert.equal(await attempts(alone(), say(text('after '))), 'after fine');

  await assert.rejects(attempts(show(true)), (thrown: unknown) => {
    assert.ok(thrown instanceof Panic);
    assert.equal(thrown.message, 'This held DivisionByZero, so it has no value to use.');
    assert.equal(thrown.position?.start.line, 3);
    return true;
  });
  // An ignored result keeps its error, so it can still be checked.
  const kept = { type: 'unary', operator: 'ignore', argument: divide, position: at(1) } as const;
  assert.equal(await attempts({ type: 'return', value: kept, position: at(1) }), 'caught');
});

test("reads an object's fields, and an error's data", async () => {
  const bytes: CompiledExpression = { type: 'local', slot: 0, position: at(1) };
  const compiled = readOrOops();
  const main = compiled.actions['main.cant#Main'];
  assert.ok(main?.implementation.kind === 'body');
  const check = main.implementation.body[1];
  assert.ok(check?.type === 'if');
  // `IO::write("OOPS: ${bytes.data.reason}")`
  check.then[0] = {
    type: 'expression',
    expression: write({
      type: 'template',
      parts: ['OOPS: ', { type: 'member', object: { type: 'member', object: bytes, name: 'data', position: at(1) }, name: 'reason', position: at(1) }],
      position: at(1),
    }),
    position: at(1),
  };
  const broken = new Readable({
    read() {
      this.destroy(new Error('broken'));
    },
  });
  assert.deepEqual(await output(compiled, broken), { stdout: 'OOPS: broken', stderr: '' });
});

test('skips test cases, and runs Start triggers in order', async () => {
  const say = (word: string): CompiledAction => body([], 0, [{ type: 'expression', expression: write(text(word)), position: at(1) }]);
  const compiled = program({ 'main.cant#One': say('one '), 'main.cant#Two': say('two') }, [
    { action: 'main.cant#One' },
    { action: 'main.cant#Two', source: 'TestCase' },
    { action: 'main.cant#Two' },
  ]);
  assert.deepEqual(await output(compiled), { stdout: 'one two', stderr: '' });
});

test("panics, at the statement's position, for what it can't run yet", async () => {
  const converts = body([], 0, [{ type: 'expression', expression: { type: 'callStandard', action: 'cant::IO#none', arguments: [], position: at(7) }, position: at(7) }]);
  await assert.rejects(output(program({ 'main.cant#Main': converts }, [{}])), (caught: unknown) => {
    assert.ok(caught instanceof Panic);
    assert.equal(caught.message, "The interpreter can't evaluate callStandard expressions yet.");
    assert.equal(caught.position?.start.line, 7);
    return true;
  });
  await assert.rejects(output(program({ 'main.cant#Main': body([], 0, []) }, [{ source: 'Schedule' }])), Panic);
});

test("gives the exit code its Start triggers' actions return", async () => {
  const returns = (value: Extract<CompiledExpression, { type: 'value' }>['value']): CompiledAction => ({
    ...body([], 0, [{ type: 'return', value: { type: 'value', value, position: at(1) }, position: at(1) }]),
    returns: { kind: 'base', name: 'NUMBER' },
  });
  const number = (value: number): CompiledAction => returns({ kind: 'number', value });
  const exit = (...actions: CompiledAction[]): Promise<number> =>
    run(
      program(
        Object.fromEntries(actions.map((action, index) => [`main.cant#A${String(index)}`, action])),
        actions.map((_, index) => ({ action: `main.cant#A${String(index)}`, position: at(8) })),
      ),
      { root: '/app' },
    );

  assert.equal(await exit(), 0);
  assert.equal(await exit(number(0)), 0);
  assert.equal(await exit(number(255)), 255);
  assert.equal(await exit(number(-1)), 255);
  assert.equal(await exit(number(-128)), 128);
  assert.equal(await exit(returns({ kind: 'enum', enum: 'main.cant#Code', value: { kind: 'number', value: 4 } })), 4);
  // An action that returns VOID gives 0.
  assert.equal(await exit(body([], 0, [])), 0);
  // The first that isn't 0, though the later triggers still run.
  assert.equal(await exit(number(0), number(2), number(3), number(0)), 2);
  for (const bad of [1.5, 256, -129]) {
    await assert.rejects(exit(number(2), number(bad)), (caught: unknown) => {
      assert.ok(caught instanceof Panic);
      assert.equal(caught.message, `A1 returned ${String(bad)}, but an exit code is a whole number from -128 to 255.`);
      assert.equal(caught.position?.start.line, 8);
      return true;
    });
  }
});

test('refuses a compiled program in another format', async () => {
  const other = { ...program({}, []), format: 0 } as unknown as CompiledProgram;
  await assert.rejects(output(other), /format 0/);
});

test('reads top-level constants, and makes the same random numbers from the same seed', async () => {
  const random: CompiledAction = { ...WRITE, parameters: [], returns: { kind: 'base', name: 'NUMBER' }, raises: [], defaultOrder: [] };
  const draw: CompiledExpression = { type: 'call', action: 'cant::Math#random', arguments: [], position: at(2) };
  const main = body([], 0, [
    {
      type: 'expression',
      expression: write({ type: 'template', parts: [{ type: 'constant', symbol: 'cant::Math#PI', position: at(1) }, ' ', draw, ' ', draw], position: at(1) }),
      position: at(1),
    },
  ]);
  const compiled: CompiledProgram = {
    ...program({ 'main.cant#Main': main, 'cant::Math#random': random }, [{}]),
    constants: { 'cant::Math#PI': { kind: 'number', value: Math.PI } },
  };
  const seeded = async (seed: number): Promise<string> => {
    const stdout = new PassThrough();
    await run(compiled, { root: '/app', seed, streams: { stdin: new PassThrough(), stdout, stderr: new PassThrough() } });
    return read(stdout);
  };
  const first = await seeded(42);
  assert.match(first, /^3\.141592653589793 0\.\d+ 0\.\d+$/);
  assert.equal(await seeded(42), first);
  assert.notEqual(await seeded(43), first);

  const missing: CompiledProgram = { ...compiled, constants: {} };
  await assert.rejects(output(missing), (caught: unknown) => caught instanceof Panic && caught.message.includes('PI has no value'));
});
