import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ActionDeclaration } from './ast.ts';
import { parse, ParseError } from './parse.ts';

/** Copy a tree without its `position` fields, so tests can compare just its shape. */
const withoutPositions = (value: unknown): unknown => {
  if (Array.isArray(value)) {
return value.map(withoutPositions);
}
  if (value === null || typeof value !== 'object') {
return value;
}
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== 'position')
      .map(([key, child]) => [key, withoutPositions(child)]),
  );
};

const identifier = (value: string) => ({ type: 'identifier', value });
const qualified = (namespace: string, name: string) => ({
  type: 'qualifiedIdentifier',
  namespace: identifier(namespace),
  name: identifier(name),
});
const builtIn = (name: string) => ({ type: 'builtIn', name });
const moduleName = (name: string) => ({
  type: 'moduleName',
  name: identifier(name),
});
const string = (value: string) => ({
  type: 'string',
  parts: value === '' ? [] : [{ type: 'text', value }],
});
const number = (value: number) => ({ type: 'number', value });
const boolean = (value: boolean) => ({ type: 'boolean', value });
const baseType = (name: string) => ({ type: 'baseType', name });
const argument = (value: unknown, name?: string) => ({
  type: 'argument',
  ...(name !== undefined && { name: identifier(name) }),
  value,
});
const call = (callee: unknown, ...args: unknown[]) => ({ type: 'call', callee, arguments: args });
const binary = (operator: string, left: unknown, right: unknown) => ({
  type: 'binary',
  operator,
  left,
  right,
});
const unary = (operator: string, value: unknown) => ({ type: 'unary', operator, argument: value });
const member = (object: unknown, property: string) => ({
  type: 'member',
  object,
  property: identifier(property),
});
const index = (object: unknown, value: unknown) => ({ type: 'index', object, index: value });
const statement = (expression: unknown) => ({
  type: 'expressionStatement',
  expression,
});

/** Parse a program and return its declarations without positions. */
const parseProgram = (...lines: string[]): unknown =>
  withoutPositions(parse(lines.join('\n')).children);

/** Parse a single action and return it. */
const parseAction = (source: string): ActionDeclaration => {
  const [action] = parse(source).children;
  assert.equal(action?.type, 'action');
  return action;
};

/** Parse statements as the body of an action, and return them without positions. */
const parseBody = (...lines: string[]): unknown =>
  withoutPositions(
    parseAction(['action A():VOID', '  body', ...lines.map((line) => `    ${line}`)].join('\n'))
      .children,
  );

/** Parse an expression, as the value of a `return`, and return it without positions. */
const parseExpression = (source: string): unknown => {
  const [returned] = parseAction(`action A(): TEXT\n  body\n    return ${source}`).children;
  assert.equal(returned?.type, 'return');
  return withoutPositions(returned.argument);
};

test('parses the hello world example', () => {
  const source = [
    'import IO',
    '',
    'action SayHello():VOID',
    '    body',
    '        IO::stdout.write("Hello World!")',
    '',
    'trigger SayHello on Start',
  ].join('\n');

  assert.deepEqual(withoutPositions(parse(source)), {
    type: 'program',
    children: [
      { type: 'import', module: moduleName('IO') },
      {
        type: 'action',
        name: identifier('SayHello'),
        parameters: [],
        returnType: { type: 'voidType' },
        optional: false,
        raises: [],
        children: [
          statement(
            call(member(qualified('IO', 'stdout'), 'write'), argument(string('Hello World!'))),
          ),
        ],
      },
      {
        type: 'trigger',
        action: identifier('SayHello'),
        source: identifier('Start'),
      },
    ],
  });
});

test('parses an empty program', () => {
  assert.deepEqual(withoutPositions(parse('  \n ')), {
    type: 'program',
    children: [],
  });
});

test('allows blank lines and trailing whitespace anywhere', () => {
  const program = parse('\n\nimport IO  \n\n  \naction A():VOID\n\n  body  \n\n    f()\n\n');
  assert.deepEqual(
    program.children.map((declaration) => declaration.type),
    ['import', 'action'],
  );
});

test('requires top-level declarations to start in the first column', () => {
  assert.throws(() => parse('  import IO'), ParseError);
  assert.throws(() => parse('import IO\n  import Other'), ParseError);
});

// ----- Comments: docs/adr/0007-actions.md -----

test('skips comments on their own lines and at the ends of lines', () => {
  const source = [
    '// A program',
    'import IO // the IO module',
    '',
    'action A(): VOID // an action',
    '    // before the body',
    '    body',
    '        // a comment',
    '        f() // a call',
    '            // deeper',
    '// at the end',
  ].join('\n');

  assert.deepEqual(parseProgram(source), [
    { type: 'import', module: moduleName('IO') },
    {
      type: 'action',
      name: identifier('A'),
      parameters: [],
      returnType: { type: 'voidType' },
      optional: false,
      raises: [],
      children: [statement(call(identifier('f')))],
    },
  ]);
});

test('allows a block that holds only comments', () => {
  assert.deepEqual(
    parseProgram('action A(): VOID', '    body', '        // ...', '', 'trigger A on Start'),
    [
      {
        type: 'action',
        name: identifier('A'),
        parameters: [],
        returnType: { type: 'voidType' },
        optional: false,
        raises: [],
        children: [],
      },
      { type: 'trigger', action: identifier('A'), source: identifier('Start') },
    ],
  );
  assert.deepEqual(parseBody('if a', '  // nothing yet'), [
    { type: 'if', test: identifier('a'), children: [{ type: 'block', children: [] }] },
  ]);
});

test('does not treat // in a string as a comment', () => {
  assert.deepEqual(parseBody('f("a // b")'), [statement(call(identifier('f'), argument(string('a // b'))))]);
});

// ----- Actions: docs/adr/0007-actions.md -----

test('parses action signatures', () => {
  const action = parseAction(
    [
      'action Greet(name: TEXT, greeting?: TEXT := "Hello, ", tone: enum("warm", "dry")): accounts::Greeting?',
      '  body',
      '    return greeting',
    ].join('\n'),
  );

  assert.deepEqual(withoutPositions({ ...action, children: [] }), {
    type: 'action',
    name: identifier('Greet'),
    parameters: [
      {
        type: 'parameter',
        name: identifier('name'),
        optional: false,
        valueType: baseType('TEXT'),
      },
      {
        type: 'parameter',
        name: identifier('greeting'),
        optional: true,
        valueType: baseType('TEXT'),
        defaultValue: string('Hello, '),
      },
      {
        type: 'parameter',
        name: identifier('tone'),
        optional: false,
        valueType: { type: 'enum', values: [string('warm'), string('dry')] },
      },
    ],
    returnType: qualified('accounts', 'Greeting'),
    optional: true,
    raises: [],
    children: [],
  });
});

test('parses defaults that are any expression', () => {
  const [, end] = parseAction(
    'action Span(start: NUMBER, end?: NUMBER := start + 1): VOID\n  body\n    f()',
  ).parameters;
  assert.deepEqual(withoutPositions(end?.defaultValue), binary('+', identifier('start'), number(1)));
});

test('rejects VOID? as a return type', () => {
  assert.throws(() => parse('action A(): VOID?\n  body\n    f()'), ParseError);
});

test('parses a raises clause', () => {
  const raises = (signature: string) => withoutPositions(parseAction(`action ${signature}\n  body\n    f()`).raises);

  assert.deepEqual(raises('A(): User'), []);
  assert.deepEqual(raises('A(): User raises UserNotFound, billing::Declined'), [identifier('UserNotFound'), qualified('billing', 'Declined')]);
  assert.deepEqual(raises('A(): User raises @all, Locked'), [builtIn('all'), identifier('Locked')]);
  assert.throws(() => parse('action A(): VOID raises X raises Y\n  body\n    f()'), ParseError);
  assert.throws(() => parse('action A(): VOID passes X\n  body\n    f()'), ParseError);
  assert.throws(() => parse('action A(): VOID raises @now\n  body\n    f()'), ParseError);
});

test('requires an action to have an indented body', () => {
  assert.throws(() => parse('action A():VOID'), ParseError);
  assert.throws(() => parse('action A():VOID\nbody\n  f()'), ParseError);
  assert.throws(() => parse('action A():VOID\n  body'), ParseError);
  assert.throws(() => parse('action A():VOID\n  body\n  f()'), ParseError);
});

test('rejects statements that are not indented consistently', () => {
  assert.throws(() => parse('action A():VOID\n  body\n    f()\n      g()'), ParseError);
  assert.throws(() => parse('action A():VOID\n  body\n    f()\n   g()'), ParseError);
});

test('rejects blocks delimited by braces', () => {
  assert.throws(() => parse('action A():VOID { f() }'), ParseError);
  assert.throws(() => parse('action A():VOID {\n  f()\n}'), ParseError);
  assert.throws(() => parse('action A():VOID\n  body {\n    f()\n  }'), ParseError);
  assert.throws(() => parse('action A():VOID\n  body\n    if a {\n      f()\n    }'), ParseError);
});

// ----- Types: docs/adr/0012-base-types.md, docs/adr/0021-collections.md -----

test('parses every kind of type', () => {
  const types = (...valueTypes: string[]) =>
    withoutPositions(
      parseAction(
        `action A(${valueTypes.map((valueType, i) => `p${String(i)}: ${valueType}`).join(', ')}): VOID\n  body\n    f()`,
      ).parameters.map((parameter) => parameter.valueType),
    );

  assert.deepEqual(
    types(
      'TEXT',
      'NUMBER',
      'BOOLEAN',
      'DATE_TIME',
      'FILE',
      'UNKNOWN',
      '[TEXT]',
      '{NUMBER}',
      'SET(TEXT)',
      '[{SET(User)}]',
      'enum(1, 2)',
      'enum(true)',
    ),
    [
      baseType('TEXT'),
      baseType('NUMBER'),
      baseType('BOOLEAN'),
      baseType('DATE_TIME'),
      baseType('FILE'),
      { type: 'unknownType' },
      { type: 'arrayType', elementType: baseType('TEXT') },
      { type: 'mapType', valueType: baseType('NUMBER') },
      { type: 'setType', elementType: baseType('TEXT') },
      {
        type: 'arrayType',
        elementType: {
          type: 'mapType',
          valueType: { type: 'setType', elementType: identifier('User') },
        },
      },
      { type: 'enum', values: [number(1), number(2)] },
      { type: 'enum', values: [boolean(true)] },
    ],
  );
});

test('only allows VOID as a return type', () => {
  assert.throws(() => parse('action A(x: VOID): VOID\n  body\n    f()'), ParseError);
  assert.throws(() => parse('action A(): [VOID]\n  body\n    f()'), ParseError);
});

test('rejects interpolation in an inline enum', () => {
  assert.throws(() => parse('action A(x: enum("${a}")): VOID\n  body\n    f()'), ParseError);
});

// ----- Statements: docs/adr/0007-actions.md -----

test('parses calls with named and unnamed arguments, and chained calls', () => {
  assert.deepEqual(parseBody('f("a", name := b)(c)'), [
    statement(
      call(
        call(identifier('f'), argument(string('a')), argument(identifier('b'), 'name')),
        argument(identifier('c')),
      ),
    ),
  ]);
});

test('parses return, with and without a value, break and continue', () => {
  assert.deepEqual(parseBody('return x', 'return', 'return NOTHING', 'break', 'continue'), [
    { type: 'return', argument: identifier('x') },
    { type: 'return' },
    { type: 'return', argument: { type: 'nothing' } },
    { type: 'break' },
    { type: 'continue' },
  ]);
});

test('only allows NOTHING in a return', () => {
  assert.throws(() => parseBody('x := NOTHING'), ParseError);
  assert.throws(() => parseBody('f(NOTHING)'), ParseError);
  assert.throws(() => parseBody('if x == NOTHING', '  f()'), ParseError);
});

test('parses assignments to identifiers, members and indexes', () => {
  assert.deepEqual(parseBody('x := 1', 'user.name := "Ada"', 'scores[0] := 10'), [
    { type: 'assignment', target: identifier('x'), value: number(1) },
    { type: 'assignment', target: member(identifier('user'), 'name'), value: string('Ada') },
    { type: 'assignment', target: index(identifier('scores'), number(0)), value: number(10) },
  ]);
  assert.throws(() => parseBody('f() := 1'), ParseError);
});

test('parses delete, and ignore before an assignment or delete', () => {
  assert.deepEqual(parseBody('delete a[1]', 'ignore delete user.nickname', 'ignore c[k] := v'), [
    { type: 'delete', target: index(identifier('a'), number(1)) },
    {
      type: 'ignoredStatement',
      statement: { type: 'delete', target: member(identifier('user'), 'nickname') },
    },
    {
      type: 'ignoredStatement',
      statement: {
        type: 'assignment',
        target: index(identifier('c'), identifier('k')),
        value: identifier('v'),
      },
    },
  ]);
  // `delete user` removes a stored entity, so it is an expression (docs/adr/0051-storing-and-finding-entities.md).
  assert.throws(() => parseBody('delete user()'), ParseError);
});

test('parses raise, pass and assert', () => {
  assert.deepEqual(
    parseBody(
      'raise UserNotFound',
      'raise billing::Declined(reason := "Expired", retryable)',
      'raise AccountLocked with lookup',
      'pass result',
      'assert count > 0',
      'assert ok, "not ok"',
    ),
    [
      { type: 'raise', error: identifier('UserNotFound') },
      {
        type: 'raise',
        error: qualified('billing', 'Declined'),
        arguments: [
          argument(string('Expired'), 'reason'),
          argument(identifier('retryable')),
        ],
      },
      { type: 'raise', error: identifier('AccountLocked'), data: identifier('lookup') },
      { type: 'pass', argument: identifier('result') },
      { type: 'assert', test: binary('>', identifier('count'), number(0)) },
      { type: 'assert', test: identifier('ok'), message: string('not ok') },
    ],
  );
});

test('parses ignore as a prefix operator in an expression', () => {
  assert.deepEqual(parseBody('ignore SendReceipt(invoice)', 'owner := ignore Find(email)'), [
    statement(unary('ignore', call(identifier('SendReceipt'), argument(identifier('invoice'))))),
    {
      type: 'assignment',
      target: identifier('owner'),
      value: unary('ignore', call(identifier('Find'), argument(identifier('email')))),
    },
  ]);
});

test('parses for and while loops with nested blocks', () => {
  assert.deepEqual(parseBody('for item in items', '  while ready', '    f(item)', '  g()', 'h()'), [
    {
      type: 'for',
      variable: identifier('item'),
      iterable: identifier('items'),
      children: [
        {
          type: 'while',
          test: identifier('ready'),
          children: [statement(call(identifier('f'), argument(identifier('item'))))],
        },
        statement(call(identifier('g'))),
      ],
    },
    statement(call(identifier('h'))),
  ]);
});

test('parses if, else if and else', () => {
  const callStatement = (name: string) => statement(call(identifier(name)));
  const block = (...children: unknown[]) => ({ type: 'block', children });

  assert.deepEqual(parseBody('if a', '  f()', 'else if b', '  g()', 'else', '  h()'), [
    {
      type: 'if',
      test: identifier('a'),
      children: [
        block(callStatement('f')),
        {
          type: 'if',
          test: identifier('b'),
          children: [block(callStatement('g')), block(callStatement('h'))],
        },
      ],
    },
  ]);
  assert.deepEqual(parseBody('if a', '  f()', 'g()'), [
    { type: 'if', test: identifier('a'), children: [block(callStatement('f'))] },
    callStatement('g'),
  ]);
});

test('spans a block from its first statement to its last', () => {
  const [ifStatement] = parseAction(
    'action A():VOID\n  body\n    if a\n      f()\n      g()',
  ).children;
  assert.equal(ifStatement?.type, 'if');
  assert.deepEqual(ifStatement.children[0].position, {
    start: { line: 4, column: 7, offset: 38 },
    end: { line: 5, column: 10, offset: 51 },
  });
});

test('gives every node a unist position', () => {
  const program = parse('import IO\ntrigger Go on Start');
  const [, trigger] = program.children;

  assert.deepEqual(program.position, {
    start: { line: 1, column: 1, offset: 0 },
    end: { line: 2, column: 20, offset: 29 },
  });
  assert.equal(trigger?.type, 'trigger');
  assert.deepEqual(trigger.position, {
    start: { line: 2, column: 1, offset: 10 },
    end: { line: 2, column: 20, offset: 29 },
  });
  assert.deepEqual(trigger.source.position, {
    start: { line: 2, column: 15, offset: 24 },
    end: { line: 2, column: 20, offset: 29 },
  });
});

test('spans a member expression from its object to its property', () => {
  const [statement] = parseAction('action A():VOID\n  body\n    user.email').children;
  assert.equal(statement?.type, 'expressionStatement');
  assert.deepEqual(statement.expression.position, {
    start: { line: 3, column: 5, offset: 27 },
    end: { line: 3, column: 15, offset: 37 },
  });
});

// ----- Expressions: docs/adr/0019-operators.md -----

test('parses number and boolean literals as in JavaScript', () => {
  assert.deepEqual(
    ['42', '3.14', '.5', '5.', '1e3', '2.5E-4', '1_000_000', '0xFF', '0o17', '0b1010', 'true', 'false'].map(
      parseExpression,
    ),
    [
      number(42),
      number(3.14),
      number(0.5),
      number(5),
      number(1000),
      number(0.00025),
      number(1_000_000),
      number(255),
      number(15),
      number(10),
      boolean(true),
      boolean(false),
    ],
  );
  assert.deepEqual(parseExpression('-1'), unary('-', number(1)));
  for (const invalid of ['017', '1__0', '1_', '0x', '1e']) {
    assert.throws(() => parseExpression(invalid), ParseError, invalid);
  }
});

test('applies the order of precedence', () => {
  const a = identifier('a');
  const b = identifier('b');
  const c = identifier('c');

  assert.deepEqual(parseExpression('a + b * c'), binary('+', a, binary('*', b, c)));
  assert.deepEqual(parseExpression('a - b - c'), binary('-', binary('-', a, b), c));
  assert.deepEqual(parseExpression('a ** b ** c'), binary('**', a, binary('**', b, c)));
  assert.deepEqual(parseExpression('-a ** b'), binary('**', unary('-', a), b));
  assert.deepEqual(parseExpression('a or b and c'), binary('or', a, binary('and', b, c)));
  assert.deepEqual(parseExpression('!a == b'), binary('==', unary('!', a), b));
  assert.deepEqual(parseExpression('a orElse 0 + 1'), binary('+', binary('orElse', a, number(0)), number(1)));
  assert.deepEqual(parseExpression('isEmpty a orElse b'), unary('isEmpty', binary('orElse', a, b)));
  assert.deepEqual(parseExpression('a orElse -b'), binary('orElse', a, unary('-', b)));
  assert.deepEqual(parseExpression('(a + b) * c'), binary('*', binary('+', a, b), c));
  assert.deepEqual(
    parseExpression('a % b / c <= a'),
    binary('<=', binary('/', binary('%', a, b), c), a),
  );
  assert.deepEqual(parseExpression('a in b and c != a'), binary('and', binary('in', a, b), binary('!=', c, a)));
});

test('makes comparisons non-associative', () => {
  assert.throws(() => parseExpression('a == b == c'), ParseError);
  assert.throws(() => parseExpression('a < b < c'), ParseError);
});

test('parses instanceOf with a type, an optional type, or ERROR', () => {
  assert.deepEqual(parseExpression('value instanceOf TEXT'), {
    type: 'instanceOf',
    value: identifier('value'),
    target: baseType('TEXT'),
    optional: false,
  });
  assert.deepEqual(parseExpression('value instanceOf [User]?'), {
    type: 'instanceOf',
    value: identifier('value'),
    target: { type: 'arrayType', elementType: identifier('User') },
    optional: true,
  });
  assert.deepEqual(parseExpression('!(result instanceOf ERROR)'), unary('!', {
    type: 'instanceOf',
    value: identifier('result'),
    target: { type: 'errorType' },
    optional: false,
  }));
});

test('parses members, indexes and calls on any value', () => {
  assert.deepEqual(
    parseExpression('grid[1][2].body'),
    member(index(index(identifier('grid'), number(1)), number(2)), 'body'),
  );
  assert.deepEqual(
    parseExpression('billing::InvoiceStatus.paid'),
    member(qualified('billing', 'InvoiceStatus'), 'paid'),
  );
});

test('parses built-in values', () => {
  assert.deepEqual(parseExpression('@message.user'), member(builtIn('message'), 'user'));
  assert.deepEqual(parseExpression('user.@id'), member(identifier('user'), '@id'));
  assert.throws(() => parseExpression('user.@ id'));
});

test('parses security predicates', () => {
  const subject = builtIn('subject');
  assert.deepEqual(parseExpression('@subject can "invoices:read"'), {
    type: 'canPredicate',
    subject,
    permission: string('invoices:read'),
  });
  assert.deepEqual(parseExpression('@subject can "invoices:read" within org'), {
    type: 'canPredicate',
    subject,
    permission: string('invoices:read'),
    group: identifier('org'),
  });
  assert.deepEqual(parseExpression('@subject is @defined and @subject is User'), binary(
    'and',
    { type: 'isPredicate', subject, subjectType: builtIn('defined') },
    { type: 'isPredicate', subject, subjectType: identifier('User') },
  ));
  assert.deepEqual(parseExpression('@subject is admin within billing'), {
    type: 'rolePredicate',
    subject,
    role: identifier('admin'),
    group: identifier('billing'),
  });
  assert.deepEqual(
    parseExpression('@subject can "invoices:read" within @message.organization and ok'),
    binary(
      'and',
      {
        type: 'canPredicate',
        subject,
        permission: string('invoices:read'),
        group: member(builtIn('message'), 'organization'),
      },
      identifier('ok'),
    ),
  );
  assert.deepEqual(parseExpression('@subject is admin within FindOrg(slug)'), {
    type: 'rolePredicate',
    subject,
    role: identifier('admin'),
    group: call(identifier('FindOrg'), argument(identifier('slug'))),
  });
  assert.throws(() => parseExpression('@subject can permission'), ParseError);
});

// ----- Collections: docs/adr/0021-collections.md -----

test('parses array, object and set values', () => {
  assert.deepEqual(parseExpression('[1, 2, 3,]'), {
    type: 'array',
    elements: [number(1), number(2), number(3)],
  });
  assert.deepEqual(parseExpression('[]'), { type: 'array', elements: [] });
  assert.deepEqual(parseExpression('{ name := "Ada", body := b, "Content-Type" := t }'), {
    type: 'object',
    items: [
      { type: 'objectItem', name: identifier('name'), value: string('Ada') },
      { type: 'objectItem', name: identifier('body'), value: identifier('b') },
      { type: 'objectItem', name: string('Content-Type'), value: identifier('t') },
    ],
  });
  assert.deepEqual(parseExpression('{}'), { type: 'object', items: [] });
  assert.deepEqual(parseExpression('SET("a", "b")'), {
    type: 'set',
    elements: [string('a'), string('b')],
  });
  assert.deepEqual(parseExpression('SET()'), { type: 'set', elements: [] });
});

test('lets collection values span lines, with comments', () => {
  assert.deepEqual(
    parseBody(
      'headers := {',
      '        "Content-Type" := "text/plain", // the type',
      '  "Cache-Control" := "no-store",',
      '}',
      'f()',
    ),
    [
      {
        type: 'assignment',
        target: identifier('headers'),
        value: {
          type: 'object',
          items: [
            { type: 'objectItem', name: string('Content-Type'), value: string('text/plain') },
            { type: 'objectItem', name: string('Cache-Control'), value: string('no-store') },
          ],
        },
      },
      statement(call(identifier('f'))),
    ],
  );
});

// ----- Triggers: docs/adr/0009-triggers.md, docs/adr/0025-trigger-sources.md -----

test('parses triggers with auth, arguments and parameters blocks', () => {
  assert.deepEqual(
    parseProgram(
      'trigger billing::GetInvoice on HttpRequest',
      '    parameters',
      '        method := "GET"',
      '        path := "${apiBase}/invoices/{id}"',
      '    // who can do this',
      '    auth',
      '        @subject is @defined and @subject can "invoices:read"',
      '    arguments',
      '        invoiceId := @request.path.id',
    ),
    [
      {
        type: 'trigger',
        action: qualified('billing', 'GetInvoice'),
        source: identifier('HttpRequest'),
        parameters: [
          { type: 'namedValue', name: identifier('method'), value: string('GET') },
          {
            type: 'namedValue',
            name: identifier('path'),
            value: {
              type: 'string',
              parts: [
                { type: 'interpolation', expression: identifier('apiBase') },
                { type: 'text', value: '/invoices/{id}' },
              ],
            },
          },
        ],
        auth: binary(
          'and',
          { type: 'isPredicate', subject: builtIn('subject'), subjectType: builtIn('defined') },
          {
            type: 'canPredicate',
            subject: builtIn('subject'),
            permission: string('invoices:read'),
          },
        ),
        arguments: [
          {
            type: 'namedValue',
            name: identifier('invoiceId'),
            value: member(member(builtIn('request'), 'path'), 'id'),
          },
        ],
      },
    ],
  );
});

// ----- HTTP requests: docs/adr/0053-http-requests.md -----

test("parses an HttpRequest trigger's settings, in any order", () => {
  assert.deepEqual(
    parseProgram(
      'trigger CreateTodo on HttpRequest',
      '    errors',
      '        // the store has one already',
      '        Errors::Duplicate := 409',
      '        EmailNotAllowed := STATUS',
      '    responseHeaders { "x-resource-type" := "todo" }',
      '    endpoint POST /todos/{list}/new%20item/ // the path',
      '    statusCode 201',
      '    body {',
      '        id := @result.@id,',
      '    }',
      '    arguments',
      '        endpoint := 1',
    ),
    [
      {
        type: 'trigger',
        action: identifier('CreateTodo'),
        source: identifier('HttpRequest'),
        errors: [
          { type: 'errorStatus', error: qualified('Errors', 'Duplicate'), status: number(409) },
          { type: 'errorStatus', error: identifier('EmailNotAllowed'), status: identifier('STATUS') },
        ],
        responseHeaders: { type: 'object', items: [{ type: 'objectItem', name: string('x-resource-type'), value: string('todo') }] },
        endpoint: {
          type: 'endpoint',
          method: 'POST',
          segments: [
            { type: 'pathText', value: 'todos' },
            { type: 'pathParameter', name: identifier('list') },
            { type: 'pathText', value: 'new%20item' },
          ],
          trailingSlash: true,
        },
        statusCode: number(201),
        body: { type: 'object', items: [{ type: 'objectItem', name: identifier('id'), value: member(builtIn('result'), '@id') }] },
        arguments: [{ type: 'namedValue', name: identifier('endpoint'), value: number(1) }],
      },
    ],
  );
  const [root] = parseProgram('trigger A on HttpRequest', '    endpoint GET /') as { endpoint: unknown }[];
  assert.deepEqual(root?.endpoint, { type: 'endpoint', method: 'GET', segments: [] });
});

test('rejects endpoints and replies that are not well formed', () => {
  for (const setting of [
    'endpoint /todos',
    'endpoint get /todos',
    'endpoint GET todos',
    'endpoint GET "/todos"',
    'endpoint GET /a b',
    'endpoint GET /{id}.json',
    'endpoint GET /{}',
    'endpoint GET /a//b',
    'endpoint GET /%2',
    'endpoint GET /%FF',
    'statusCode',
    'body @result',
    'body { a := 1 b := 2 }',
    'errors',
    'endpoint GET /a\n    endpoint GET /b',
  ]) {
    assert.throws(() => parse(`trigger A on HttpRequest\n    ${setting}`), ParseError, setting);
  }
});

test('rejects a trigger with two blocks of the same kind', () => {
  assert.throws(
    () => parse('trigger A on B\n  arguments\n    a := 1\n  arguments\n    b := 2'),
    ParseError,
  );
});

// ----- Declarations -----

test('parses permissions declarations', () => {
  assert.deepEqual(
    parseProgram('permissions organization', '    "invoices:read"', 'permissions organization has admin', '    "a"', '    "b"'),
    [
      {
        type: 'permissions',
        group: identifier('organization'),
        permissions: [string('invoices:read')],
      },
      {
        type: 'permissions',
        group: identifier('organization'),
        role: identifier('admin'),
        permissions: [string('a'), string('b')],
      },
    ],
  );
});

test('parses relations', () => {
  assert.deepEqual(
    parseProgram(
      'relation User[tasks] 1 --- 0..* Task[owner]',
      'relation accounts::User[reports] 0..1 --- 1..* accounts::User[manager]',
    ),
    [
      {
        type: 'relation',
        left: { entity: identifier('User'), field: identifier('tasks'), cardinality: '1' },
        right: { entity: identifier('Task'), field: identifier('owner'), cardinality: '0..*' },
      },
      {
        type: 'relation',
        left: { entity: qualified('accounts', 'User'), field: identifier('reports'), cardinality: '0..1' },
        right: { entity: qualified('accounts', 'User'), field: identifier('manager'), cardinality: '1..*' },
      },
    ],
  );
  assert.throws(() => parse('relation User[tasks] 2 --- 0..* Task[owner]'), ParseError);
  assert.throws(() => parse('relation User[tasks] 1 -- 0..* Task[owner]'), ParseError);
  assert.throws(() => parse('relation User 1 --- 0..* Task[owner]'), ParseError);
  assert.throws(() => parse('export relation User[tasks] 1 --- 0..* Task[owner]'), ParseError);
});

test('parses native actions', () => {
  assert.deepEqual(
    parseProgram(
      'export action ChargeCard(token: TEXT, amount: NUMBER): Receipt raises PaymentDeclined',
      '    // implemented in TypeScript',
      '    native "./payments.js"',
    ),
    [
      {
        type: 'action',
        exported: true,
        name: identifier('ChargeCard'),
        parameters: [
          { type: 'parameter', name: identifier('token'), optional: false, valueType: baseType('TEXT') },
          { type: 'parameter', name: identifier('amount'), optional: false, valueType: baseType('NUMBER') },
        ],
        returnType: identifier('Receipt'),
        optional: false,
        raises: [identifier('PaymentDeclined')],
        native: string('./payments.js'),
        children: [],
      },
    ],
  );
  assert.throws(() => parse('action A(): VOID\n    native "./a-${b}.js"'), ParseError);
  assert.throws(() => parse('action A(): VOID\n    native'), ParseError);
  assert.throws(
    () => parse('action A(): VOID\n    native "./a.js"\n    body\n        return'),
    ParseError,
  );
});

test('parses a TestCase trigger with assertions', () => {
  assert.deepEqual(
    parseProgram(
      'trigger ChargeCard on TestCase',
      '    parameters',
      '        name := "declines an expired card"',
      '        subject := { @entity := User, email := "ada@example.com" }',
      '    assertions',
      '        !isEmpty @error, "the charge fails"',
      '        @error instanceOf PaymentDeclined, "the card is declined: ${@result}"',
    ),
    [
      {
        type: 'trigger',
        action: identifier('ChargeCard'),
        source: identifier('TestCase'),
        parameters: [
          { type: 'namedValue', name: identifier('name'), value: string('declines an expired card') },
          {
            type: 'namedValue',
            name: identifier('subject'),
            value: {
              type: 'object',
              items: [
                { type: 'objectItem', name: builtIn('entity'), value: identifier('User') },
                { type: 'objectItem', name: identifier('email'), value: string('ada@example.com') },
              ],
            },
          },
        ],
        assertions: [
          {
            type: 'assertion',
            test: unary('!', unary('isEmpty', builtIn('error'))),
            message: string('the charge fails'),
          },
          {
            type: 'assertion',
            test: {
              type: 'instanceOf',
              value: builtIn('error'),
              target: identifier('PaymentDeclined'),
              optional: false,
            },
            message: {
              type: 'string',
              parts: [
                { type: 'text', value: 'the card is declined: ' },
                { type: 'interpolation', expression: builtIn('result') },
              ],
            },
          },
        ],
      },
    ],
  );
  // Every assertion has a message, and a trigger has at most one `assertions` block.
  assert.throws(() => parse('trigger A on TestCase\n    assertions\n        true'), ParseError);
  assert.throws(
    () => parse('trigger A on TestCase\n    assertions\n        true, "a"\n    assertions\n        true, "b"'),
    ParseError,
  );
});

test('parses DATE_TIME and DURATION literals', () => {
  assert.deepEqual(
    parseBody(
      'due := DATE_TIME("2026-11-21T09:30:00Z") + DURATION("P30D")',
      'late := DATE_TIME("2024-02-29T23:59:59.250+01:00") - -DURATION("PT1H30M")',
    ),
    [
      {
        type: 'assignment',
        target: identifier('due'),
        value: binary(
          '+',
          { type: 'dateTime', value: '2026-11-21T09:30:00Z' },
          { type: 'duration', value: 'P30D' },
        ),
      },
      {
        type: 'assignment',
        target: identifier('late'),
        value: binary(
          '-',
          { type: 'dateTime', value: '2024-02-29T23:59:59.250+01:00' },
          unary('-', { type: 'duration', value: 'PT1H30M' }),
        ),
      },
    ],
  );
  for (const valid of ['2026-11-21T09:30Z', '0000-01-01T00:00:00.000Z', '2026-06-30T00:00:00-05:30']) {
    assert.doesNotThrow(() => parseBody(`t := DATE_TIME("${valid}")`), valid);
  }
  for (const invalid of [
    '2026-11-21', // no time
    '2026-11-21T09:30:00', // no offset
    '2026-02-30T00:00Z', // no such day
    '2025-02-29T00:00Z', // not a leap year
    '2026-13-01T00:00Z',
    '2026-11-21T24:00Z',
    '2026-11-21T09:30:00.1234Z', // more than milliseconds
    '2026-11-21T09:30:00+0100',
  ]) {
    assert.throws(() => parseBody(`t := DATE_TIME("${invalid}")`), ParseError, invalid);
  }
  for (const valid of ['P1D', 'PT90M', 'PT0.5S', 'P1DT12H', 'PT1H30M15.250S', 'PT0S']) {
    assert.doesNotThrow(() => parseBody(`d := DURATION("${valid}")`), valid);
  }
  for (const invalid of ['P', 'PT', 'P1Y', 'P1M', 'P2W', 'PT1.5H', 'PT1M1H', '-PT1H', 'PT1.0001S', '1D']) {
    assert.throws(() => parseBody(`d := DURATION("${invalid}")`), ParseError, invalid);
  }
  // The string can't interpolate.
  assert.throws(() => parseBody('t := DATE_TIME("${when}")'), ParseError);
});

test('parses DURATION as a type, and date and time values in enums', () => {
  assert.deepEqual(
    parseProgram(
      'enum Deadline',
      '    EndOfYear := DATE_TIME("2026-12-31T23:59:59.999Z")',
      '    Grace := DURATION("P7D")',
      'const timeout: DURATION := DURATION("PT30S")',
    ),
    [
      {
        type: 'enumDeclaration',
        name: identifier('Deadline'),
        members: [
          {
            type: 'enumMember',
            name: identifier('EndOfYear'),
            value: { type: 'dateTime', value: '2026-12-31T23:59:59.999Z' },
          },
          { type: 'enumMember', name: identifier('Grace'), value: { type: 'duration', value: 'P7D' } },
        ],
      },
      {
        type: 'const',
        name: identifier('timeout'),
        valueType: baseType('DURATION'),
        value: { type: 'duration', value: 'PT30S' },
      },
    ],
  );
  assert.deepEqual(
    withoutPositions(parseAction('action Wait(d: enum(DURATION("P1D"), DURATION("P2D"))): VOID\n    body\n        return').parameters),
    [
      {
        type: 'parameter',
        name: identifier('d'),
        optional: false,
        valueType: {
          type: 'enum',
          values: [
            { type: 'duration', value: 'P1D' },
            { type: 'duration', value: 'P2D' },
          ],
        },
      },
    ],
  );
});

test('parses enum declarations', () => {
  assert.deepEqual(
    parseProgram('enum Status', '    Idle', '    InProgress := "In Progress"', '    Done := 3'),
    [
      {
        type: 'enumDeclaration',
        name: identifier('Status'),
        members: [
          { type: 'enumMember', name: identifier('Idle') },
          { type: 'enumMember', name: identifier('InProgress'), value: string('In Progress') },
          { type: 'enumMember', name: identifier('Done'), value: number(3) },
        ],
      },
    ],
  );
  assert.throws(() => parse('enum Empty'), ParseError);
});

test('parses model declarations', () => {
  assert.deepEqual(
    parseProgram('model Customer', '    name: TEXT', '    country?: TEXT := "GB"'),
    [
      {
        type: 'model',
        name: identifier('Customer'),
        fields: [
          { type: 'field', name: identifier('name'), optional: false, valueType: baseType('TEXT') },
          {
            type: 'field',
            name: identifier('country'),
            optional: true,
            valueType: baseType('TEXT'),
            defaultValue: string('GB'),
          },
        ],
      },
    ],
  );
});

test('parses membership lines', () => {
  assert.deepEqual(
    parseProgram(
      'entity Membership',
      '    membership user in organization with roles',
      '    identity user, organization',
      'entity Seat',
      '    membership holder in team',
    ),
    [
      {
        type: 'entity',
        name: identifier('Membership'),
        lines: [
          {
            type: 'membershipLine',
            member: identifier('user'),
            group: identifier('organization'),
            roles: identifier('roles'),
          },
          { type: 'identityLine', fields: [identifier('user'), identifier('organization')] },
        ],
      },
      {
        type: 'entity',
        name: identifier('Seat'),
        lines: [{ type: 'membershipLine', member: identifier('holder'), group: identifier('team') }],
      },
    ],
  );
  assert.throws(() => parse('entity M\n    membership user organization'), ParseError);
  assert.throws(() => parse('entity M\n    membership user in organization with'), ParseError);
});

test('parses entity declarations', () => {
  assert.deepEqual(
    parseProgram(
      'entity Customer',
      '    subject',
      '    identity email, name',
      '    group organization',
      '    role admin',
      '    models',
      '        crm::CustomerRecord',
      '    expose',
      '        @all',
      '        email as contactEmail',
      '    hide',
      '        passwordHash',
    ),
    [
      {
        type: 'entity',
        name: identifier('Customer'),
        lines: [
          { type: 'subjectLine' },
          { type: 'identityLine', fields: [identifier('email'), identifier('name')] },
          { type: 'groupLine', name: identifier('organization') },
          { type: 'roleLine', name: identifier('admin') },
          { type: 'modelsBlock', models: [qualified('crm', 'CustomerRecord')] },
          {
            type: 'exposeBlock',
            items: [
              builtIn('all'),
              { type: 'exposedField', field: identifier('email'), as: identifier('contactEmail') },
            ],
          },
          { type: 'hideBlock', items: [identifier('passwordHash')] },
        ],
      },
    ],
  );
});

test('parses error declarations, with named and anonymous data', () => {
  assert.deepEqual(
    parseProgram(
      'error UserNotFound',
      'error AccountLocked',
      '    data AccountLookup',
      'error PaymentDeclined',
      '    data',
      '        reason: TEXT',
    ),
    [
      { type: 'errorDeclaration', name: identifier('UserNotFound') },
      { type: 'errorDeclaration', name: identifier('AccountLocked'), data: identifier('AccountLookup') },
      {
        type: 'errorDeclaration',
        name: identifier('PaymentDeclined'),
        data: [{ type: 'field', name: identifier('reason'), optional: false, valueType: baseType('TEXT') }],
      },
    ],
  );
});

test('parses constant declarations', () => {
  assert.deepEqual(
    parseProgram('const apiBase := "/api/v1"', 'const retries: NUMBER := 3'),
    [
      { type: 'const', name: identifier('apiBase'), value: string('/api/v1') },
      { type: 'const', name: identifier('retries'), valueType: baseType('NUMBER'), value: number(3) },
    ],
  );
});

test('marks exported declarations', () => {
  const declarations = parse(
    [
      'export const a := 1',
      'export error E',
      'export enum S',
      '    A',
      'export model M',
      '    x: TEXT',
      'export entity N',
      '    models',
      '        M',
      'export action F(): VOID',
      '    body',
      '        f()',
      'const b := 2',
    ].join('\n'),
  ).children;

  assert.deepEqual(
    declarations.map((declaration) => [declaration.type, 'exported' in declaration]),
    [
      ['const', true],
      ['errorDeclaration', true],
      ['enumDeclaration', true],
      ['model', true],
      ['entity', true],
      ['action', true],
      ['const', false],
    ],
  );
  assert.deepEqual(declarations[0]?.position.start, { line: 1, column: 1, offset: 0 });
});

test('parses re-exports of imported symbols', () => {
  assert.deepEqual(
    withoutPositions(
      parse(
        'import "./users.cant" into accounts\nexport accounts::FindUser\nexport Greet as SayHello',
      ).children.slice(1),
    ),
    [
      { type: 'reExport', name: qualified('accounts', 'FindUser') },
      { type: 'reExport', name: identifier('Greet'), alias: identifier('SayHello') },
    ],
  );
  assert.throws(() => parse('export FindUser extra'), ParseError);
});

test('does not let triggers, permissions or imports be exported', () => {
  assert.throws(() => parse('export trigger A on Start'), ParseError);
  assert.throws(() => parse('export permissions org\n  "a"'), ParseError);
  assert.throws(() => parse('export import IO'), ParseError);
});

// ----- Keywords -----

test('accepts identifiers that start with a keyword', () => {
  assert.deepEqual(withoutPositions(parse('import onStart').children), [
    { type: 'import', module: moduleName('onStart') },
  ]);
});

test('rejects a keyword used as an identifier, reporting where', () => {
  assert.throws(
    () => parse('import IO\ntrigger on on Start'),
    (error: unknown) => {
      assert.ok(error instanceof ParseError);
      assert.deepEqual(error.location.start, {
        line: 2,
        column: 9,
        offset: 18,
      });
      return true;
    },
  );
});

test('reserves keywords from every ADR', () => {
  for (const keyword of ['TEXT', 'DURATION', 'SET', 'ERROR', 'raise', 'pass', 'model', 'const', 'relation', 'export', 'delete', 'true', 'orElse', 'isEmpty']) {
    assert.throws(() => parseBody(`${keyword} := 1`), ParseError, keyword);
  }
});

test('lets contextual keywords be identifiers elsewhere', () => {
  const names = ['into', 'as', 'raises', 'passes', 'with', 'data', 'auth', 'arguments', 'parameters', 'assertions', 'has', 'can', 'is', 'within', 'subject', 'identity', 'group', 'role', 'membership', 'models', 'expose', 'hide', 'native', 'error'];
  assert.deepEqual(
    parseBody(...names.map((name) => `${name} := 1`)),
    names.map((name) => ({ type: 'assignment', target: identifier(name), value: number(1) })),
  );
});

test('lets `error` name an action, alongside error declarations', () => {
  const program = parse(
    ['export error Oops', 'export action error (message: TEXT): VOID', '    native "./Console.js"', 'action A(): VOID', '    body', '        error("boom")', '        Console::error("boom")'].join('\n'),
  ).children;
  assert.deepEqual(program.map((child) => child.type), ['errorDeclaration', 'action', 'action']);
  const [, exported, caller] = program;
  assert.ok(exported?.type === 'action');
  assert.deepEqual(withoutPositions(exported.name), identifier('error'));
  assert.ok(caller?.type === 'action');
  assert.deepEqual(withoutPositions(caller.children), [
    statement(call(identifier('error'), argument(string('boom')))),
    statement(call({ type: 'qualifiedIdentifier', namespace: identifier('Console'), name: identifier('error') }, argument(string('boom')))),
  ]);
});

// ----- Imports and namespaces -----

test('parses symbolic imports with and without a scope', () => {
  assert.deepEqual(withoutPositions(parse('import IO\nimport acme::Http').children), [
    { type: 'import', module: moduleName('IO') },
    {
      type: 'import',
      module: {
        type: 'moduleName',
        scope: identifier('acme'),
        name: identifier('Http'),
      },
    },
  ]);
});

test('parses URL imports with into and as', () => {
  assert.deepEqual(
    withoutPositions(parse('import "./config.json" into config as "json"').children),
    [
      {
        type: 'import',
        module: string('./config.json'),
        namespace: identifier('config'),
        moduleType: string('json'),
      },
    ],
  );
  assert.deepEqual(withoutPositions(parse('import IO as "cant"').children), [
    { type: 'import', module: moduleName('IO'), moduleType: string('cant') },
  ]);
});

test('rejects interpolation in strings that must be constant', () => {
  assert.throws(() => parse('import "./${name}.cant"'), ParseError);
  assert.throws(() => parse('import IO as "${kind}"'), ParseError);
});

test('lets into and as be identifiers outside imports', () => {
  assert.deepEqual(withoutPositions(parse('import into into as').children), [
    { type: 'import', module: moduleName('into'), namespace: identifier('as') },
  ]);
});

test('parses namespace declarations', () => {
  assert.deepEqual(withoutPositions(parse('namespace Greetings\nnamespace __main__').children), [
    { type: 'namespace', name: identifier('Greetings') },
    { type: 'namespace', name: identifier('__main__') },
  ]);
  assert.throws(() => parse('namespace namespace'), ParseError);
});

test('parses namespace-qualified references in expressions', () => {
  assert.deepEqual(parseBody('io::write("hi")'), [
    statement(call(qualified('io', 'write'), argument(string('hi')))),
  ]);
});

// ----- Strings -----

/** Parse a string literal as the argument of a call, and return it without positions. */
const parseString = (literal: string): unknown => {
  const [statement] = parseAction(`action A():VOID\n  body\n    f(${literal})`).children;
  assert.equal(statement?.type, 'expressionStatement');
  assert.equal(statement.expression.type, 'call');
  return withoutPositions(statement.expression.arguments[0]?.value);
};

test('parses an empty string', () => {
  assert.deepEqual(parseString('""'), string(''));
});

test('decodes escape sequences', () => {
  assert.deepEqual(
    parseString(String.raw`"a\"b\\c\$d\ne\tf\u{1F600}"`),
    string('a"b\\c$d\ne\tf\u{1F600}'),
  );
  assert.deepEqual(parseString(String.raw`"\${not interpolated}"`), string('${not interpolated}'));
});

test('treats a $ that does not start an interpolation as text', () => {
  assert.deepEqual(parseString('"costs $5 or $"'), string('costs $5 or $'));
});

test('rejects unknown escapes and out-of-range code points', () => {
  assert.throws(() => parseString(String.raw`"\q"`), ParseError);
  assert.throws(() => parseString(String.raw`"\u{110000}"`), ParseError);
});

test('parses interpolations, including strings and objects inside them', () => {
  assert.deepEqual(parseString('"Hello, ${name}! ${greet("you")} ${{ a := 1 }}"'), {
    type: 'string',
    parts: [
      { type: 'text', value: 'Hello, ' },
      { type: 'interpolation', expression: identifier('name') },
      { type: 'text', value: '! ' },
      {
        type: 'interpolation',
        expression: call(identifier('greet'), argument(string('you'))),
      },
      { type: 'text', value: ' ' },
      {
        type: 'interpolation',
        expression: {
          type: 'object',
          items: [{ type: 'objectItem', name: identifier('a'), value: number(1) }],
        },
      },
    ],
  });
});

test('rejects unterminated strings and interpolations', () => {
  assert.throws(() => parseString('"oops'), ParseError);
  assert.throws(() => parseString('"a ${b"'), ParseError);
  assert.throws(() => parse('action A():VOID\n  body\n    f("one\ntwo")'), ParseError);
});

test('parses type parameters and generic types, which only the standard library may use', () => {
  const [concat, length] = parse(
    ['action concat<C: Collection>(src: C, tgt: C): C', '    native "./c.js"', 'action length<T>(coll: Collection<T>): NUMBER', '    native "./c.js"'].join('\n'),
  ).children as ActionDeclaration[];
  assert.deepEqual(withoutPositions(concat?.typeParameters), [
    { type: 'typeParameter', name: identifier('C'), bound: identifier('Collection') },
  ]);
  assert.deepEqual(withoutPositions(length?.parameters[0]?.valueType), {
    type: 'genericType',
    name: identifier('Collection'),
    arguments: [identifier('T')],
  });
  // `<` after a name in an expression is still a comparison.
  assert.doesNotThrow(() => parse(['action A(): VOID', '    body', '        x := a < b', '        y := v instanceOf Foo'].join('\n')));
});

test('parses secrets, secrets stores and SECRET types', () => {
  const [env, vault, key, login] = withoutPositions(
    parse(
      [
        'secretsStore Env from Secrets::Environment',
        'export secretsStore Vault from "./vault.js"',
        'secret STRIPE_KEY from Env',
        'export secret DB_LOGIN: DbLogin from stores::Vault',
      ].join('\n'),
    ).children,
  ) as unknown[];
  assert.deepEqual(env, { type: 'secretsStore', name: identifier('Env'), implementation: qualified('Secrets', 'Environment') });
  assert.deepEqual(vault, {
    type: 'secretsStore',
    name: identifier('Vault'),
    implementation: { type: 'string', parts: [{ type: 'text', value: './vault.js' }] },
    exported: true,
  });
  assert.deepEqual(key, { type: 'secret', name: identifier('STRIPE_KEY'), store: identifier('Env') });
  assert.deepEqual(login, {
    type: 'secret',
    name: identifier('DB_LOGIN'),
    valueType: identifier('DbLogin'),
    store: qualified('stores', 'Vault'),
    exported: true,
  });

  const action = parse('action A(a: SECRET, b?: SECRET(DbLogin)): SECRET?\n    body\n        return a').children[0] as ActionDeclaration;
  assert.deepEqual(withoutPositions(action.parameters.map((parameter) => parameter.valueType)), [
    { type: 'secretType' },
    { type: 'secretType', valueType: identifier('DbLogin') },
  ]);
  assert.throws(() => parse('secret KEY'), ParseError);
  assert.throws(() => parse('secretsStore Env from "${path}"'), ParseError);
});

test('reserves reveal and SECRET, but not secret, secretsStore or from', () => {
  parse('action A(from: TEXT): VOID\n    body\n        secret := from\n        secretsStore := secret');
  assert.throws(() => parse('const reveal := 1'), ParseError);
  assert.throws(() => parse('const SECRET := 1'), ParseError);
});

const inBody = (...statements: string[]): string =>
  ['action A(): VOID', '    body', ...statements.map((statement) => `        ${statement}`)].join('\n');

/** The value of the only statement in an action, which gives it to `x`. */
const valueOf = (...value: string[]): unknown => {
  const [first = '', ...rest] = value;
  const action = parse(inBody(`x := ${first}`, ...rest)).children[0] as ActionDeclaration;
  const [statement] = action.children;
  assert.ok(statement?.type === 'assignment');
  return withoutPositions(statement.value);
};

test('parses data stores, their parameters and an entity\'s affinity', () => {
  const [main, reports, user] = withoutPositions(
    parse(
      [
        'dataStore Main from "./postgres.js"',
        '    parameters',
        '        host := "db"',
        '        // The password is a secret.',
        '        password := reveal DB_PASSWORD',
        'export dataStore Reports from Postgres::Store',
        'entity User',
        '    affinity db::Main',
      ].join('\n'),
    ).children,
  ) as unknown[];
  assert.deepEqual(main, {
    type: 'dataStore',
    name: identifier('Main'),
    implementation: string('./postgres.js'),
    parameters: [
      { type: 'namedValue', name: identifier('host'), value: string('db') },
      {
        type: 'namedValue',
        name: identifier('password'),
        value: { type: 'unary', operator: 'reveal', argument: identifier('DB_PASSWORD') },
      },
    ],
  });
  assert.deepEqual(reports, {
    type: 'dataStore',
    name: identifier('Reports'),
    implementation: qualified('Postgres', 'Store'),
    exported: true,
  });
  assert.deepEqual(user, {
    type: 'entity',
    name: identifier('User'),
    lines: [{ type: 'affinityLine', store: qualified('db', 'Main') }],
  });
  assert.throws(() => parse('dataStore Main'), ParseError);
  assert.throws(() => parse('dataStore Main from "./x.js"\n    host := "db"'), ParseError);
});

test('parses queries, on one line or with a clause on each', () => {
  const expected = {
    type: 'pageOf',
    entity: identifier('Task'),
    where: {
      type: 'conditionGroup',
      operator: 'and',
      conditions: [
        { type: 'fieldComparison', field: identifier('owner'), operator: '==', value: identifier('owner') },
        { type: 'fieldComparison', field: identifier('done'), operator: '==', value: boolean(false) },
      ],
    },
    orderBy: [
      { type: 'orderField', field: identifier('due'), direction: 'desc' },
      { type: 'orderField', field: identifier('title') },
    ],
    offset: identifier('offset'),
    size: number(20),
  };
  assert.deepEqual(
    valueOf('pageOf Task where owner == owner and done == false orderBy due desc, title offset offset size 20'),
    expected,
  );
  assert.deepEqual(
    valueOf(
      'pageOf Task',
      '    where owner == owner and done == false',
      '    // The most urgent first.',
      '    orderBy due desc, title',
      '    offset offset',
      '    size 20',
    ),
    expected,
  );
  assert.deepEqual(valueOf('single db::User'), { type: 'single', entity: qualified('db', 'User') });
  parse(inBody('return pageOf Task', '    size 1'));
  parse(inBody('pass single Task', '    where a == b'));
  assert.throws(() => parse(inBody('x := pageOf Task where a == b')), ParseError);
  assert.throws(() => parse(inBody('x := pageOf Task', '    where a == b')), /needs a `size`/);
  assert.throws(() => parse(inBody('x := pageOf Task', '    size 1', '    offset 2')), /`offset` goes before `size`/);
  assert.throws(() => parse(inBody('x := pageOf Task', '    size 1', '    size 2')), /only have one `size`/);
  assert.throws(() => parse(inBody('x := single Task', '    size 1')), /can't have `size`/);
});

test('parses conditions, whose left side is always a field', () => {
  const { where } = valueOf('single T where !(a in b or isEmpty c) and !isEmpty d') as { where: unknown };
  assert.deepEqual(where, {
    type: 'conditionGroup',
    operator: 'and',
    conditions: [
      {
        type: 'negatedCondition',
        condition: {
          type: 'conditionGroup',
          operator: 'or',
          conditions: [
            { type: 'fieldComparison', field: identifier('a'), operator: 'in', value: identifier('b') },
            { type: 'fieldEmpty', field: identifier('c') },
          ],
        },
      },
      { type: 'negatedCondition', condition: { type: 'fieldEmpty', field: identifier('d') } },
    ],
  });
  for (const condition of ['18 < age', 'owner.name == name', 'active', 'a + 1 == 2', '@subject == owner']) {
    assert.throws(() => parse(inBody(`x := single T where ${condition}`)), ParseError, condition);
  }
});

test('parses create, update and delete', () => {
  assert.deepEqual(valueOf('create User(email, name := n) with record'), {
    type: 'create',
    entity: identifier('User'),
    arguments: [argument(identifier('email')), argument(identifier('n'), 'name')],
    data: identifier('record'),
  });
  assert.deepEqual(valueOf('create User()'), { type: 'create', entity: identifier('User'), arguments: [] });
  assert.deepEqual(valueOf('update @subject with { name := n }'), {
    type: 'update',
    target: builtIn('subject'),
    changes: { type: 'object', items: [{ type: 'objectItem', name: identifier('name'), value: identifier('n') }] },
  });
  assert.deepEqual(valueOf('ignore delete user'), {
    type: 'unary',
    operator: 'ignore',
    argument: { type: 'deleteEntity', target: identifier('user') },
  });
  // They bind more loosely than any operator.
  assert.throws(() => parse(inBody('x := (update user) == 1 and update user')), ParseError);
  assert.deepEqual(valueOf('(single User).name'), {
    type: 'member',
    object: { type: 'single', entity: identifier('User') },
    property: identifier('name'),
  });
});

test('reads a comma after an order as the next argument when a named one follows', () => {
  const call = valueOf('Show(single User orderBy age, name := name)') as { arguments: unknown[] };
  assert.equal(call.arguments.length, 2);
});

test('parses PAGE types, and reserves only PAGE', () => {
  const action = parse('action A(): PAGE(db::User)\n    body\n        return a').children[0] as ActionDeclaration;
  assert.deepEqual(withoutPositions(action.returnType), { type: 'pageType', entity: qualified('db', 'User') });
  assert.throws(() => parse('const PAGE := 1'), ParseError);
  parse(
    inBody(
      'single := pageOf + create(update) - update (size)',
      'where := offset.size',
      'orderBy := asc[desc]',
      'affinity := dataStore',
      'update := parameters',
    ),
  );
});

test('parses readonly types, and types called readonly', () => {
  const types = (parameters: string): unknown[] => {
    const [action] = parse(`action A(${parameters}): VOID\n    body\n        return\n`).children;
    assert.ok(action?.type === 'action');
    return action.parameters.map(({ valueType }) => withoutPositions(valueType));
  };
  const text = { type: 'baseType', name: 'TEXT' };
  assert.deepEqual(types('a: readonly [TEXT], b: {readonly Team}, c: readonly, d?: readonly := 1, readonly: TEXT'), [
    { type: 'readonlyType', valueType: { type: 'arrayType', elementType: text } },
    { type: 'mapType', valueType: { type: 'readonlyType', valueType: { type: 'identifier', value: 'Team' } } },
    { type: 'identifier', value: 'readonly' },
    { type: 'identifier', value: 'readonly' },
    text,
  ]);
});
