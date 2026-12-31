import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Workspace } from './workspace.ts';
import { SEMANTIC_TOKENS_LEGEND } from './semanticTokens.ts';

const MAIN = 'file:///app/main.cant';

/** The names in a document, each as `text:type`, with `+modifier`s, from its semantic tokens. */
const names = (...lines: string[]): string[] => {
  const workspace = new Workspace({ readFile: () => undefined });
  workspace.set(MAIN, lines.join('\n'));
  const data = workspace.semanticTokens(MAIN);
  const described: string[] = [];
  let line = 0;
  let character = 0;
  for (let index = 0; index < data.length; index += 5) {
    const [deltaLine = 0, deltaStart = 0, length = 0, type = 0, modifiers = 0] = data.slice(index, index + 5);
    line += deltaLine;
    character = deltaLine === 0 ? character + deltaStart : deltaStart;
    const kind = SEMANTIC_TOKENS_LEGEND.tokenTypes[type] ?? '?';
    if (['keyword', 'operator', 'string', 'number'].includes(kind)) {
continue;
}
    const flags = SEMANTIC_TOKENS_LEGEND.tokenModifiers.filter((_, bit) => (modifiers & (1 << bit)) !== 0);
    const text = lines[line]?.slice(character, character + length) ?? '';
    described.push([`${text}:${kind}`, ...flags].join('+'));
  }
  return described;
};

test('colours names by what they are', () => {
  assert.deepEqual(
    names(
      'import IO',
      'enum Status',
      '    open',
      'model Invoice',
      '    status: Status',
      'const LIMIT := 3',
      '// Greets someone',
      'action Greet(person: TEXT, invoice: Invoice): VOID',
      '    body',
      '        message := "Hi ${person}"',
      '        IO::write(message := message, stream := @stdout)',
      '        if invoice.status == Status.open and LIMIT > 1',
      '            return',
      'trigger Greet on Start',
    ),
    [
      'IO:namespace',
      'Status:enum+declaration',
      'open:enumMember+declaration',
      'Invoice:type+declaration',
      'status:property+declaration',
      'Status:enum',
      'LIMIT:variable+declaration+readonly',
      '// Greets someone:comment',
      'Greet:function+declaration',
      'person:parameter+declaration',
      'invoice:parameter+declaration',
      'Invoice:type',
      'message:variable+declaration',
      'person:parameter',
      'IO:namespace',
      'write:function',
      'message:parameter',
      'message:variable',
      'stream:parameter',
      '@stdout:variable+readonly+defaultLibrary',
      'invoice:parameter',
      'status:property',
      'Status:enum',
      'open:enumMember',
      'LIMIT:variable+readonly',
      'Greet:function',
      'Start:type+defaultLibrary',
    ],
  );
});

test('still colours a document with a syntax error, with every name a variable', () => {
  assert.deepEqual(names('action Greet(', '// note'), ['Greet:variable', '// note:comment']);
});

test("colours an HttpRequest trigger's path parameters, and the errors it names", () => {
  assert.deepEqual(
    names(
      'error Taken',
      'action Add(id: TEXT): VOID raises Taken',
      '    native "./add.js"',
      'trigger Add on HttpRequest',
      '    endpoint POST /in/{id}',
      '    body { done := true }',
      '    arguments',
      '        id := @request.path.id',
      '    errors',
      '        Taken := 409',
    ).slice(4),
    [
      'Add:function',
      'HttpRequest:type+defaultLibrary',
      'id:parameter',
      'done:property',
      'id:parameter',
      '@request:variable+readonly+defaultLibrary',
      'path:property',
      'id:property',
      'Taken:type',
    ],
  );
});

test('colours data stores, and the fields that a query names', () => {
  assert.deepEqual(
    names(
      'dataStore Main from "./store.js"',
      'model UserRecord',
      '    email: TEXT',
      'entity User',
      '    affinity Main',
      '    models',
      '        UserRecord',
      '    expose',
      '        @all',
      'action All(email: TEXT): PAGE(User)',
      '    body',
      '        return pageOf User where email == email orderBy email size 5',
    ),
    [
      'Main:variable+declaration+readonly',
      'UserRecord:type+declaration',
      'email:property+declaration',
      'User:class+declaration',
      'Main:variable+readonly',
      'UserRecord:type',
      '@all:variable+readonly+defaultLibrary',
      'All:function+declaration',
      'email:parameter+declaration',
      'User:class',
      'User:class',
      'email:property',
      'email:parameter',
      'email:property',
    ],
  );
});
