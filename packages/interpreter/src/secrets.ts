import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { NativeContext, SecretsStore } from '@dancrumb/cant-native';
import type { CompiledProgram, CompiledSecret, SourcePosition, SymbolId } from '@dancrumb/cant-shared';
import { JsonReader } from './json.ts';
import type { RuntimeValue } from './runtime.ts';
import { STANDARD_STORES } from './stdlib/index.ts';

/**
 * Reads a program's secrets when it starts (docs/adr/0049-secrets.md). Nothing here puts a
 * secret's value, or any part of it, in a message.
 */

export interface SecretsOptions {
  /** The program's root, which stores' modules are loaded from. */
  root: string;
  context: NativeContext;
  /** Make an object of a model from the members it is given, filling in its defaults. */
  construct: (model: SymbolId, members: [string, RuntimeValue][], position: SourcePosition) => Promise<RuntimeValue>;
}

export interface SecretsResult {
  values: Map<SymbolId, RuntimeValue>;
  /** Everything wrong with the secrets that couldn't be read, in the order they are declared. A secret has one for each field that is wrong. */
  problems: { secret: CompiledSecret; message: string }[];
}

/** What is wrong with a secret, which stops the program from starting. */
class SecretProblem extends Error {
  readonly messages: string[];

  constructor(...messages: string[]) {
    super(messages.join('\n'));
    this.messages = messages;
  }
}

/** Read every secret a program declares, from all their stores at once. */
export async function readSecrets(program: CompiledProgram, options: SecretsOptions): Promise<SecretsResult> {
  const values = new Map<SymbolId, RuntimeValue>();
  const problems: SecretsResult['problems'] = [];
  const outcomes = await Promise.all(
    Object.entries(program.secrets).map(async ([symbol, secret]) => {
      try {
        return { symbol, secret, value: await readSecret(program, secret, options) };
      } catch (caught) {
        if (caught instanceof SecretProblem) {
          return { symbol, secret, messages: caught.messages };
        }
        throw caught;
      }
    }),
  );
  for (const outcome of outcomes) {
    if ('messages' in outcome) {
      problems.push(...outcome.messages.map((message) => ({ secret: outcome.secret, message })));
    } else {
      values.set(outcome.symbol, outcome.value);
    }
  }
  return { values, problems };
}

const messageOf = (caught: unknown): string => (caught instanceof Error ? caught.message : String(caught));

async function readSecret(program: CompiledProgram, secret: CompiledSecret, options: SecretsOptions): Promise<RuntimeValue> {
  const { store, storeName } = await loadStore(secret, options.root);
  let text: unknown;
  try {
    text = await store.get(secret.name, options.context);
  } catch (caught) {
    throw new SecretProblem(`the store ${storeName} failed: ${messageOf(caught)}`);
  }
  if (text === undefined) {
    throw new SecretProblem(`the store ${storeName} has no secret with this name.`);
  }
  if (typeof text !== 'string') {
    throw new SecretProblem(`the store ${storeName} gave something that isn't a string.`);
  }
  if (secret.type.kind !== 'named') {
    return { kind: 'text', value: text };
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // The parser's own message quotes the text, so it is left out.
    throw new SecretProblem("its value isn't valid JSON.");
  }
  const reader = new JsonReader(program, (model, members) => options.construct(model, members, secret.position));
  const value = await reader.read(json, secret.type, []);
  if (value === undefined) {
    throw new SecretProblem(...reader.problems);
  }
  return value;
}

async function loadStore({ store }: CompiledSecret, root: string): Promise<{ store: SecretsStore; storeName: string }> {
  if (store.kind === 'standard') {
    const standard = STANDARD_STORES.get(store.symbol);
    if (standard === undefined) {
      throw new SecretProblem(`the interpreter has no implementation of ${store.symbol}.`);
    }
    return { store: standard, storeName: store.symbol.slice(store.symbol.indexOf('#') + 1) };
  }
  let module: Record<string, unknown>;
  try {
    module = (await import(pathToFileURL(resolve(root, store.module)).href)) as Record<string, unknown>;
  } catch (caught) {
    throw new SecretProblem(`the store ${store.export} can't be loaded from ${store.module}: ${messageOf(caught)}`);
  }
  const exported = module[store.export];
  if (!isStore(exported)) {
    throw new SecretProblem(`${store.module} doesn't export a store called ${store.export}, an object with a \`get\` method.`);
  }
  return { store: exported, storeName: store.export };
}

const isStore = (value: unknown): value is SecretsStore =>
  typeof value === 'object' && value !== null && typeof (value as { get?: unknown }).get === 'function';
