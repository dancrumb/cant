import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { NativeContext, SecretsStore } from '@dancrumb/cant-native';
import {
  dateTimeMilliseconds,
  durationMilliseconds,
  isDateTimeText,
  isDurationText,
  type BaseValue,
  type CompiledProgram,
  type CompiledSecret,
  type CompiledTypeRef,
  type SourcePosition,
  type SymbolId,
  type Value,
} from '@dancrumb/cant-shared';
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
  construct: (model: SymbolId, members: [string, Value][], position: SourcePosition) => Promise<Value>;
}

export interface SecretsResult {
  values: Map<SymbolId, Value>;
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
  const values = new Map<SymbolId, Value>();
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

async function readSecret(program: CompiledProgram, secret: CompiledSecret, options: SecretsOptions): Promise<Value> {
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

/** What a type is read from, for messages. */
const EXPECTED: Record<BaseValue['kind'], string> = {
  text: 'a string',
  number: 'a number',
  boolean: 'true or false',
  dateTime: 'an ISO 8601 date and time, ending in Z or an offset',
  duration: 'an ISO 8601 duration, in days, hours, minutes and seconds',
};

const KINDS = { TEXT: 'text', NUMBER: 'number', BOOLEAN: 'boolean', DATE_TIME: 'dateTime', DURATION: 'duration' } as const;

/** Reads JSON as a value of a type (docs/adr/0049-secrets.md#reading-json). */
class JsonReader {
  /** Everything that is wrong with the JSON, in the order of the fields. */
  readonly problems: string[] = [];
  private readonly program: CompiledProgram;
  private readonly construct: (model: SymbolId, members: [string, Value][]) => Promise<Value>;

  constructor(program: CompiledProgram, construct: JsonReader['construct']) {
    this.program = program;
    this.construct = construct;
  }

  /**
   * The value, or `undefined` if anything in it is wrong, which is added to `problems`. `path`
   * holds the names of the fields that lead to the value.
   */
  async read(json: unknown, type: CompiledTypeRef, path: string[]): Promise<Value | undefined> {
    switch (type.kind) {
      case 'base': {
        if (type.name === 'FILE') {
          break;
        }
        const kind = KINDS[type.name];
        const value = baseFrom(json, kind);
        if (value === undefined) {
          this.fail(path, `must be ${EXPECTED[kind]}.`);
        }
        return value;
      }
      case 'enum':
        return this.member(json, type.values, path);
      case 'array':
      case 'set':
      case 'map':
        this.fail(path, `is ${type.kind === 'array' ? 'an array' : `a ${type.kind}`}, which the interpreter can't hold in an object yet.`);
        return undefined;
      case 'named': {
        const declared = this.program.types[type.symbol];
        if (declared?.kind === 'enum') {
          const value = this.member(json, declared.members.map(([, member]) => member), path);
          return value === undefined ? undefined : { kind: 'enum', enum: type.symbol, value };
        }
        if (declared?.kind === 'model') {
          if (typeof json !== 'object' || json === null || Array.isArray(json)) {
            this.fail(path, 'must be a JSON object.');
            return undefined;
          }
          const members: [string, Value][] = [];
          let valid = true;
          for (const field of declared.fields) {
            // JSON.parse makes every member an own property, even one called `__proto__`.
            const given: unknown = Object.hasOwn(json, field.name) ? (json as Record<string, unknown>)[field.name] : undefined;
            if (given !== undefined && given !== null) {
              const value = await this.read(given, field.type, [...path, field.name]);
              if (value === undefined) {
                valid = false;
              } else {
                members.push([field.name, value]);
              }
            } else if (!field.optional && field.default === undefined) {
              this.fail([...path, field.name], 'is missing.');
              valid = false;
            }
          }
          return valid ? this.construct(type.symbol, members) : undefined;
        }
        break;
      }
      default:
        break;
    }
    // The compiler reports a secret whose model has any other type.
    this.fail(path, "has a type that can't be read from JSON.");
    return undefined;
  }

  private member(json: unknown, values: BaseValue[], path: string[]): BaseValue | undefined {
    const found = values.find((value) => baseFrom(json, value.kind)?.value === value.value);
    if (found === undefined) {
      this.fail(path, "isn't one of its enum's values.");
    }
    return found;
  }

  private fail(path: string[], problem: string): void {
    this.problems.push(path.length === 0 ? `its value ${problem}` : `its field ${path.join('.')} ${problem}`);
  }
}

/** A JSON value as a base value of one kind, or `undefined` if it isn't one. */
function baseFrom(json: unknown, kind: BaseValue['kind']): BaseValue | undefined {
  switch (kind) {
    case 'text':
      return typeof json === 'string' ? { kind, value: json } : undefined;
    case 'number':
      // A number too large for a NUMBER is read as an infinity.
      return typeof json === 'number' && Number.isFinite(json) ? { kind, value: json } : undefined;
    case 'boolean':
      return typeof json === 'boolean' ? { kind, value: json } : undefined;
    case 'dateTime':
      return typeof json === 'string' && isDateTimeText(json) ? { kind, value: dateTimeMilliseconds(json) } : undefined;
    case 'duration':
      return typeof json === 'string' && isDurationText(json) ? { kind, value: durationMilliseconds(json) } : undefined;
  }
}
