import {
  dateTimeMilliseconds,
  durationMilliseconds,
  isDateTimeText,
  isDurationText,
  type BaseValue,
  type CompiledProgram,
  type CompiledTypeRef,
  type SymbolId,
} from '@dancrumb/cant-shared';
import { operandOf, type RuntimeValue } from './runtime.ts';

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
export class JsonReader {
  /** Everything that is wrong with the JSON, in the order of the fields. */
  readonly problems: string[] = [];
  private readonly program: CompiledProgram;
  private readonly construct: (model: SymbolId, members: [string, RuntimeValue][]) => Promise<RuntimeValue>;

  constructor(program: CompiledProgram, construct: JsonReader['construct']) {
    this.program = program;
    this.construct = construct;
  }

  /**
   * The value, or `undefined` if anything in it is wrong, which is added to `problems`. `path`
   * holds the names of the fields that lead to the value.
   */
  async read(json: unknown, type: CompiledTypeRef, path: string[]): Promise<RuntimeValue | undefined> {
    switch (type.kind) {
      case 'readonly':
        return this.read(json, type.inner, path);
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
      case 'set': {
        if (!Array.isArray(json)) {
          this.fail(path, 'must be a JSON array.');
          return undefined;
        }
        const elements: RuntimeValue[] = [];
        // A set holds no two equal values (docs/adr/0021-collections.md#sets). Two objects never are.
        const seen = new Set<string>();
        let valid = true;
        for (const [index, given] of (json as unknown[]).entries()) {
          const value = await this.read(given, type.element, within(path, index));
          if (value === undefined) {
            valid = false;
          } else {
            const base = type.kind === 'set' ? operandOf(value) : undefined;
            const key = base === undefined ? undefined : `${base.kind}:${String(base.value)}`;
            if (key === undefined || !seen.has(key)) {
              elements.push(value);
            }
            if (key !== undefined) {
              seen.add(key);
            }
          }
        }
        return valid ? { kind: type.kind, elements } : undefined;
      }
      case 'map': {
        if (!isJsonObject(json)) {
          this.fail(path, 'must be a JSON object.');
          return undefined;
        }
        const members: [string, RuntimeValue][] = [];
        let valid = true;
        for (const [index, [name, given]] of Object.entries(json).entries()) {
          // A member's name is part of the value, so a message only gives its place.
          const value = await this.read(given, type.value, within(path, index));
          if (value === undefined) {
            valid = false;
          } else {
            members.push([name, value]);
          }
        }
        return valid ? { kind: 'map', members } : undefined;
      }
      case 'named': {
        const declared = this.program.types[type.symbol];
        if (declared?.kind === 'enum') {
          const value = this.member(json, declared.members.map(([, member]) => member), path);
          return value === undefined ? undefined : { kind: 'enum', enum: type.symbol, value };
        }
        if (declared?.kind === 'model') {
          if (!isJsonObject(json)) {
            this.fail(path, 'must be a JSON object.');
            return undefined;
          }
          const members: [string, RuntimeValue][] = [];
          let valid = true;
          for (const field of declared.fields) {
            // JSON.parse makes every member an own property, even one called `__proto__`.
            const given: unknown = Object.hasOwn(json, field.name) ? json[field.name] : undefined;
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
    // The compiler reports a secret or a request's body that needs any other type.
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

/** The path to one of a collection's elements or members, by its place in it. */
const within = (path: string[], index: number): string[] => [...path.slice(0, -1), `${path.at(-1) ?? ''}[${String(index)}]`];

export const isJsonObject = (json: unknown): json is Record<string, unknown> => typeof json === 'object' && json !== null && !Array.isArray(json);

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
