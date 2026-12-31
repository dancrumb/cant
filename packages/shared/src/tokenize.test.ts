import assert from 'node:assert/strict';
import { test } from 'node:test';
import { comments, tokenize } from './tokenize.ts';

const describeTokens = (source: string): string[] =>
  tokenize(source).map(
    (token) =>
      `${token.kind}:${source.slice(token.position.start.offset, token.position.end.offset)}`,
  );

test('tokenizes keywords, identifiers and punctuation', () => {
  assert.deepEqual(describeTokens('trigger SayHello on Start'), [
    'keyword:trigger',
    'identifier:SayHello',
    'keyword:on',
    'identifier:Start',
  ]);
  assert.deepEqual(describeTokens('action Say():VOID {}'), [
    'keyword:action',
    'identifier:Say',
    'punctuation:(',
    'punctuation:)',
    'punctuation::',
    'keyword:VOID',
    'punctuation:{',
    'punctuation:}',
  ]);
});

test('does not treat keywords inside strings or identifiers as keywords', () => {
  assert.deepEqual(describeTokens('write("on import"); onStart'), [
    'identifier:write',
    'punctuation:(',
    'string:"on import"',
    'punctuation:)',
    'punctuation:;',
    'identifier:onStart',
  ]);
});

test('ends an unterminated string at the end of the line', () => {
  assert.deepEqual(describeTokens('"open\nimport IO'), [
    'string:"open',
    'keyword:import',
    'identifier:IO',
  ]);
});

test('reports positions in the source', () => {
  assert.deepEqual(tokenize('  import IO\nx'), [
    {
      kind: 'keyword',
      position: {
        start: { line: 1, column: 3, offset: 2 },
        end: { line: 1, column: 9, offset: 8 },
      },
    },
    {
      kind: 'identifier',
      position: {
        start: { line: 1, column: 10, offset: 9 },
        end: { line: 1, column: 12, offset: 11 },
      },
    },
    {
      kind: 'identifier',
      position: {
        start: { line: 2, column: 1, offset: 12 },
        end: { line: 2, column: 2, offset: 13 },
      },
    },
  ]);
});

test('tokenizes symbol operators, preferring the longest match', () => {
  assert.deepEqual(describeTokens(':= < > <= >= + == != * / % - ! . **'), [
    'operator::=',
    'operator:<',
    'operator:>',
    'operator:<=',
    'operator:>=',
    'operator:+',
    'operator:==',
    'operator:!=',
    'operator:*',
    'operator:/',
    'operator:%',
    'operator:-',
    'operator:!',
    'operator:.',
    'operator:**',
  ]);
  assert.deepEqual(describeTokens('x:=a.b<=c'), [
    'identifier:x',
    'operator::=',
    'identifier:a',
    'operator:.',
    'identifier:b',
    'operator:<=',
    'identifier:c',
  ]);
});

test('skips comments, without reading // as two division operators', () => {
  assert.deepEqual(describeTokens('a / b // half of a\nc'), [
    'identifier:a',
    'operator:/',
    'identifier:b',
    'identifier:c',
  ]);
  assert.deepEqual(describeTokens('"a // b" // c'), ['string:"a // b"']);
});

test('tokenizes and and or as operators only when they are whole words', () => {
  assert.deepEqual(describeTokens('a and b or !c; android order'), [
    'identifier:a',
    'operator:and',
    'identifier:b',
    'operator:or',
    'operator:!',
    'identifier:c',
    'punctuation:;',
    'identifier:android',
    'identifier:order',
  ]);
});

test('tokenizes the namespace keyword and the :: scope operator', () => {
  assert.deepEqual(describeTokens('namespace __main__\nnameSpace::symbolName'), [
    'keyword:namespace',
    'identifier:__main__',
    'identifier:nameSpace',
    'operator:::',
    'identifier:symbolName',
  ]);
  assert.deepEqual(describeTokens('a:::=b'), [
    'identifier:a',
    'operator:::',
    'operator::=',
    'identifier:b',
  ]);
});

test('leaves a lone colon or equals sign as punctuation', () => {
  assert.deepEqual(describeTokens('a: b = c'), [
    'identifier:a',
    'punctuation::',
    'identifier:b',
    'punctuation:=',
    'identifier:c',
  ]);
});

test('tokenizes the keywords reserved by the ADRs', () => {
  const keywords = [
    'import', 'namespace', 'export', 'action', 'body', 'return', 'break', 'continue', 'for', 'in',
    'while', 'if', 'else', 'trigger', 'on', 'entity', 'permissions', 'TEXT', 'NUMBER', 'BOOLEAN',
    'DATE_TIME', 'FILE', 'VOID', 'NOTHING', 'true', 'false', 'enum', 'SET', 'delete',
    'ERROR', 'raise', 'pass', 'assert', 'model', 'UNKNOWN', 'const', 'relation', 'DURATION',
  ];
  assert.deepEqual(
    describeTokens(keywords.join(' ')),
    keywords.map((keyword) => `keyword:${keyword}`),
  );
});

test('treats `error` as a keyword only where it starts a declaration', () => {
  const source = [
    'error E',
    'export error F',
    'export action error (message: TEXT): VOID',
    '    body',
    '        error("x")',
  ].join('\n');
  assert.deepEqual(describeTokens(source).filter((token) => token.endsWith(':error')), [
    'keyword:error',
    'keyword:error',
    'identifier:error',
    'identifier:error',
  ]);
});

test('tokenizes word operators', () => {
  assert.deepEqual(describeTokens('a orElse b; isEmpty c; d instanceOf T; ignore e; orElsewhere'), [
    'identifier:a',
    'operator:orElse',
    'identifier:b',
    'punctuation:;',
    'operator:isEmpty',
    'identifier:c',
    'punctuation:;',
    'identifier:d',
    'operator:instanceOf',
    'identifier:T',
    'punctuation:;',
    'operator:ignore',
    'identifier:e',
    'punctuation:;',
    'identifier:orElsewhere',
  ]);
});

test('tokenizes number literals', () => {
  assert.deepEqual(describeTokens('42 3.14 .5 5. 1e3 2.5E-4 1_000 0xFF 0o17 0b1010 -1 a[0]'), [
    'number:42',
    'number:3.14',
    'number:.5',
    'number:5.',
    'number:1e3',
    'number:2.5E-4',
    'number:1_000',
    'number:0xFF',
    'number:0o17',
    'number:0b1010',
    'operator:-',
    'number:1',
    'identifier:a',
    'punctuation:[',
    'number:0',
    'punctuation:]',
  ]);
});

test('tokenizes relations, with their cardinalities and ---', () => {
  assert.deepEqual(describeTokens('relation User[tasks] 1 --- 0..* Task[owner] 0..1 1..*'), [
    'keyword:relation',
    'identifier:User',
    'punctuation:[',
    'identifier:tasks',
    'punctuation:]',
    'number:1',
    'operator:---',
    'number:0..*',
    'identifier:Task',
    'punctuation:[',
    'identifier:owner',
    'punctuation:]',
    'number:0..1',
    'number:1..*',
  ]);
});

test('tokenizes built-in values', () => {
  assert.deepEqual(describeTokens('@subject is @anonymous; @message.user'), [
    'builtin:@subject',
    'keyword:is',
    'builtin:@anonymous',
    'punctuation:;',
    'builtin:@message',
    'operator:.',
    'identifier:user',
  ]);
});

test('tokenizes contextual keywords only where they are special', () => {
  const source = [
    'action A(raises: TEXT): VOID raises X, @all',
    '    body',
    '        raise X with data',
    '        with := auth',
    'trigger A on Start',
    '    auth',
    '        @subject can "a" within org or @subject is admin within org',
    '    arguments',
    '        parameters := 1',
    '    parameters',
    '        auth := 2',
    'permissions org has admin',
    '    "a"',
    'entity User',
    '    subject',
    '    identity email',
    '    group org',
    '    role admin',
    '    models',
    '        models',
    '    expose',
    '        email as contactEmail',
    '    hide',
    '        passwordHash',
    'error E',
    '    data',
    '        data: TEXT',
    'error F',
    '    data FData',
    'action N(): VOID',
    '    native "./n.js"',
    'trigger N on TestCase',
    '    assertions',
    '        native, "assertions"',
    'entity Membership',
    '    membership user in organization with roles',
  ].join('\n');

  const keywords = describeTokens(source).filter((token) => token.startsWith('keyword:'));
  assert.deepEqual(keywords, [
    'keyword:action',
    'keyword:TEXT',
    'keyword:VOID',
    'keyword:raises',
    'keyword:body',
    'keyword:raise',
    'keyword:with',
    'keyword:trigger',
    'keyword:on',
    'keyword:auth',
    'keyword:can',
    'keyword:within',
    'keyword:is',
    'keyword:within',
    'keyword:arguments',
    'keyword:parameters',
    'keyword:permissions',
    'keyword:has',
    'keyword:entity',
    'keyword:subject',
    'keyword:identity',
    'keyword:group',
    'keyword:role',
    'keyword:models',
    'keyword:expose',
    'keyword:as',
    'keyword:hide',
    'keyword:error',
    'keyword:data',
    'keyword:TEXT',
    'keyword:error',
    'keyword:data',
    'keyword:action',
    'keyword:VOID',
    'keyword:native',
    'keyword:trigger',
    'keyword:on',
    'keyword:assertions',
    'keyword:entity',
    'keyword:membership',
    'keyword:in',
    'keyword:with',
  ]);
});

test("treats an HttpRequest trigger's settings as keywords only in its block, and never a path's words", () => {
  const source = [
    'trigger A on HttpRequest',
    '    endpoint GET /body/in/{id}',
    '    statusCode 201',
    '    body {',
    '        errors := 1',
    '    }',
    '    responseHeaders { endpoint := "a" }',
    '    errors',
    '        errors := 409',
    '    arguments',
    '        statusCode := GET',
  ].join('\n');
  const tokens = describeTokens(source);
  assert.deepEqual(
    tokens.filter((token) => token.startsWith('keyword:')),
    ['trigger', 'on', 'endpoint', 'GET', 'statusCode', 'body', 'responseHeaders', 'errors', 'arguments'].map((word) => `keyword:${word}`),
  );
  assert.deepEqual(tokens.slice(6, 14), ['string:/', 'string:body', 'string:/', 'string:in', 'string:/', 'punctuation:{', 'identifier:id', 'punctuation:}']);
});

test('tokenizes DATE_TIME and DURATION literals', () => {
  assert.deepEqual(describeTokens('DATE_TIME("2026-11-21T09:30:00Z") + DURATION("PT1H")'), [
    'keyword:DATE_TIME',
    'punctuation:(',
    'string:"2026-11-21T09:30:00Z"',
    'punctuation:)',
    'operator:+',
    'keyword:DURATION',
    'punctuation:(',
    'string:"PT1H"',
    'punctuation:)',
  ]);
});

test('tokenizes into and as as keywords only on an import line', () => {
  assert.deepEqual(describeTokens('import "./a.json" into a as "json"\ninto as'), [
    'keyword:import',
    'string:"./a.json"',
    'keyword:into',
    'identifier:a',
    'keyword:as',
    'string:"json"',
    'identifier:into',
    'identifier:as',
  ]);
  assert.deepEqual(describeTokens('export a::F as G'), [
    'keyword:export',
    'identifier:a',
    'operator:::',
    'identifier:F',
    'keyword:as',
    'identifier:G',
  ]);
});

test('keeps escapes and lone dollar signs inside strings', () => {
  assert.deepEqual(describeTokens(String.raw`"a\"b\${c} $5" x`), [
    String.raw`string:"a\"b\${c} $5"`,
    'identifier:x',
  ]);
});

test('splits template strings around their interpolations', () => {
  assert.deepEqual(describeTokens('"Hello, ${name}! ${greet("you")}" x'), [
    'string:"Hello, ',
    'punctuation:${',
    'identifier:name',
    'punctuation:}',
    'string:! ',
    'punctuation:${',
    'identifier:greet',
    'punctuation:(',
    'string:"you"',
    'punctuation:)',
    'punctuation:}',
    'string:"',
    'identifier:x',
  ]);
  assert.deepEqual(describeTokens('"${a}${b}"'), [
    'string:"',
    'punctuation:${',
    'identifier:a',
    'punctuation:}',
    'punctuation:${',
    'identifier:b',
    'punctuation:}',
    'string:"',
  ]);
});

test('ends an interpolation at its own closing brace, not one inside it', () => {
  assert.deepEqual(describeTokens('"a ${f({ b: { c: "${d}" } })} e" x'), [
    'string:"a ',
    'punctuation:${',
    'identifier:f',
    'punctuation:(',
    'punctuation:{',
    'identifier:b',
    'punctuation::',
    'punctuation:{',
    'identifier:c',
    'punctuation::',
    'string:"',
    'punctuation:${',
    'identifier:d',
    'punctuation:}',
    'string:"',
    'punctuation:}',
    'punctuation:}',
    'punctuation:)',
    'punctuation:}',
    'string: e"',
    'identifier:x',
  ]);
  assert.deepEqual(describeTokens('"${ { a: 1 }"\nx'), [
    'string:"',
    'punctuation:${',
    'punctuation:{',
    'identifier:a',
    'punctuation::',
    'number:1',
    'punctuation:}',
    'string:"',
    'identifier:x',
  ]);
});

test('ends unfinished template strings and interpolations at the end of the line', () => {
  assert.deepEqual(describeTokens('"a ${b} c\nimport x\n"d ${e\nf'), [
    'string:"a ',
    'punctuation:${',
    'identifier:b',
    'punctuation:}',
    'string: c',
    'keyword:import',
    'identifier:x',
    'string:"d ',
    'punctuation:${',
    'identifier:e',
    'identifier:f',
  ]);
  assert.deepEqual(describeTokens('"a ${b}\nc'), [
    'string:"a ',
    'punctuation:${',
    'identifier:b',
    'punctuation:}',
    'identifier:c',
  ]);
});

test('finds comments, but not `//` inside a string', () => {
  const source = 'x := "a // b" // one\n  // two\n';
  assert.deepEqual(
    comments(source).map(({ text, position }) => [text, position.start.line, position.start.column]),
    [
      ['// one', 1, 15],
      ['// two', 2, 3],
    ],
  );
});

test('leaves comments out of the tokens', () => {
  assert.deepEqual(
    tokenize('a // b').map(({ position }) => position.start.offset),
    [0],
  );
});

test('marks secret, secretsStore and from as keywords only in their declarations', () => {
  assert.deepEqual(describeTokens('export secret KEY: Login from Env'), [
    'keyword:export',
    'keyword:secret',
    'identifier:KEY',
    'punctuation::',
    'identifier:Login',
    'keyword:from',
    'identifier:Env',
  ]);
  assert.deepEqual(describeTokens('secretsStore from from "./x.js"'), ['keyword:secretsStore', 'identifier:from', 'keyword:from', 'string:"./x.js"']);
  assert.deepEqual(describeTokens('    secret := reveal from'), ['identifier:secret', 'operator::=', 'operator:reveal', 'identifier:from']);
});

/** The words of an action's body that are keywords. */
const keywordsIn = (...body: string[]): string[] =>
  describeTokens(['action A(): VOID', '    body', ...body.map((line) => `        ${line}`)].join('\n'))
    .slice(7)
    .filter((token) => token.startsWith('keyword:'))
    .map((token) => token.slice('keyword:'.length));

test('marks the words that store and find entities as keywords only where they are used', () => {
  assert.deepEqual(
    keywordsIn('x := pageOf db::Task where offset == offset and done == true orderBy size desc, asc offset offset size size'),
    ['pageOf', 'where', 'true', 'orderBy', 'desc', 'offset', 'size'],
  );
  assert.deepEqual(
    keywordsIn('return pageOf Task', '    where size == size', '    orderBy size desc', '    size size', 'size := where'),
    ['return', 'pageOf', 'where', 'orderBy', 'desc', 'size'],
  );
  assert.deepEqual(keywordsIn('create User(with) with with', 'update @subject with { size := size }'), ['create', 'with', 'update', 'with']);
  assert.deepEqual(keywordsIn('single := create(update)', 'raise create with single', 'x.update := pageOf + size'), ['raise', 'with']);
});

test('marks dataStore, affinity and parameters as keywords only in their declarations', () => {
  assert.deepEqual(
    describeTokens('export dataStore Main from "./x.js"\n    parameters\n        parameters := affinity\nentity A\n    affinity Main'),
    [
      'keyword:export',
      'keyword:dataStore',
      'identifier:Main',
      'keyword:from',
      'string:"./x.js"',
      'keyword:parameters',
      'identifier:parameters',
      'operator::=',
      'identifier:affinity',
      'keyword:entity',
      'identifier:A',
      'keyword:affinity',
      'identifier:Main',
    ],
  );
});

test('marks readonly as a keyword only before a type', () => {
  const kinds = (source: string): string[] => describeTokens(source).filter((token) => token.endsWith(':readonly'));
  assert.deepEqual(kinds('action A(a: readonly [TEXT], b: {readonly Team}): readonly SET(readonly UNKNOWN)'), Array(4).fill('keyword:readonly'));
  assert.deepEqual(kinds('action A(readonly: TEXT, b: readonly): VOID\n    body\n        x := [readonly[0], readonly]'), Array(4).fill('identifier:readonly'));
});
