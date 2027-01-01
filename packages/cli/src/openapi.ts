import { STATUS_CODES } from 'node:http';
import {
  arithmetic,
  baseOf,
  toText,
  type BaseValue,
  type CompiledAction,
  type CompiledConstant,
  type CompiledExpression,
  type CompiledField,
  type CompiledHttp,
  type CompiledProgram,
  type CompiledTrigger,
  type CompiledTypeRef,
  type SymbolId,
  type Value,
} from '@dancrumb/cant-shared';

/**
 * Describes a program's `HttpRequest` triggers as an OpenAPI 3.1 document
 * (docs/adr/0057-openapi-documents.md). It has to say what the interpreter does, so a change to
 * how requests are read or replies are written is a change here too.
 */

/** JSON, whose objects are written in the order that their members were added. */
type Json = string | number | boolean | null | Json[] | JsonObject;
interface JsonObject {
  [name: string]: Json;
}

export interface OpenApiInfo {
  /** The API's name, which is the entry module's file name unless given. */
  title?: string;
  /** The API's version, which is 0.0.0 unless given. */
  version?: string;
}

/** Whether a schema is for what a client sends, or for what it is sent. */
type Direction = 'request' | 'reply';

/** What a component describes, which decides its name. */
type Subject =
  | { kind: 'type'; symbol: SymbolId; direction: Direction }
  | { kind: 'page'; entity: SymbolId }
  /** One of the interpreter's own error replies. */
  | { kind: 'problem'; name: Problem };

interface Component {
  subject: Subject;
  schema: JsonObject;
  /** The reference that stands for it, whose `$ref` is filled in once it has a name. */
  reference: JsonObject;
  /** Copies of the reference that say more, such as a default. */
  copies: JsonObject[];
}

/** The error replies that the interpreter makes itself, with their statuses (docs/adr/0053-http-requests.md#errors). */
const PROBLEMS = {
  BadRequest: 400,
  Unauthorized: 401,
  NotFound: 404,
  ContentTooLarge: 413,
  UnsupportedMediaType: 415,
  InternalError: 500,
  ServiceUnavailable: 503,
} as const;
type Problem = keyof typeof PROBLEMS;

/** At most three decimal places of a second are read, and exactly three are written. */
const DATE_TIME_PATTERN = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,3})?(Z|[+-]\\d{2}:\\d{2})$';
const DURATION_PATTERN = 'P(?=\\d|T\\d)(\\d+D)?(T(?=\\d)(\\d+H)?(\\d+M)?(\\d+(\\.\\d{1,3})?S)?)?$';

/** The names of statuses that Node.js gives older ones for. */
const REASONS: Record<number, string> = { 413: 'Content Too Large', 422: 'Unprocessable Content' };
const reasonOf = (status: number): string => REASONS[status] ?? STATUS_CODES[status] ?? `Status ${String(status)}`;

const nameOf = (symbol: SymbolId): string => symbol.slice(symbol.lastIndexOf('#') + 1);
const moduleOf = (symbol: SymbolId): string => symbol.slice(0, symbol.lastIndexOf('#'));

/** A name with its module's, using only the characters that a component's name can have. */
const qualifiedName = (symbol: SymbolId): string =>
  `${moduleOf(symbol).replace(/\.cant$/, '').replace(/::|\//g, '.').replace(/[^A-Za-z0-9._-]/g, '_')}.${nameOf(symbol)}`;

const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** An object with its members in alphabetical order, whatever the system's language. */
const sorted = (members: [string, Json][]): JsonObject => Object.fromEntries(members.sort(([a], [b]) => byName(a, b)));

const json = (schema: JsonObject): JsonObject => ({ 'application/json': { schema } });

/** Schemas that a value must fit all of, or may fit any of, without repeating any. */
function joined(how: 'allOf' | 'anyOf', schemas: JsonObject[]): JsonObject {
  const distinct = schemas.filter((schema, index) => schemas.indexOf(schema) === index);
  const [only] = distinct;
  return distinct.length === 1 && only !== undefined ? only : { [how]: distinct };
}

// ----- What a trigger reads from its request -----

/** What `object.name` reads, or `object["name"]`. */
function access(expression: CompiledExpression): { object: CompiledExpression; name: string } | undefined {
  if (expression.type === 'member') {
    return expression;
  }
  return expression.type === 'index' && expression.index.type === 'value' && expression.index.value.kind === 'text'
    ? { object: expression.object, name: expression.index.value.value }
    : undefined;
}

/** Whether an expression is all of a part of the request, such as `@request.query`. */
function isPart(expression: CompiledExpression, part: string): boolean {
  const found = access(expression);
  return found?.name === part && found.object.type === 'builtIn' && found.object.name === 'request';
}

/** The name that an expression reads from a part of the request, such as `status` in `@request.query.status`. */
function nameIn(expression: CompiledExpression, part: string): string | undefined {
  const found = access(expression);
  return found !== undefined && isPart(found.object, part) ? found.name : undefined;
}

/** Calls `visit` with each expression in some code, until it says not to look inside one. */
function walk(code: unknown, visit: (expression: CompiledExpression) => boolean): void {
  if (Array.isArray(code)) {
    for (const item of code) {
      walk(item, visit);
    }
  } else if (typeof code === 'object' && code !== null) {
    if ('type' in code && 'position' in code && !visit(code as CompiledExpression)) {
      return;
    }
    for (const member of Object.values(code)) {
      walk(member, visit);
    }
  }
}

/** All of a trigger's code. */
const codeOf = ({ arguments: args, auth, http }: CompiledTrigger): unknown => [Object.values(args), auth, http?.body, http?.headers];

/** What a trigger reads from a part of the request: how many times it reads each name, and whether it uses the part whole. */
function readsOf(trigger: CompiledTrigger, part: string): { names: Map<string, number>; whole: boolean } {
  const names = new Map<string, number>();
  let whole = false;
  walk(codeOf(trigger), (expression) => {
    const name = nameIn(expression, part);
    if (name !== undefined) {
      names.set(name, (names.get(name) ?? 0) + 1);
      return false;
    }
    whole ||= isPart(expression, part);
    return true;
  });
  return { names, whole };
}

/** Whether an expression uses anything from the request. */
function usesRequest(expression: CompiledExpression): boolean {
  let found = false;
  walk(expression, (inner) => {
    found ||= inner.type === 'builtIn' && inner.name === 'request';
    return !found;
  });
  return found;
}

// ----- Values -----

/** A base value as JSON, as the interpreter writes it. */
const baseToJson = (value: BaseValue): Json => (value.kind === 'dateTime' || value.kind === 'duration' ? toText(value) : value.value);

// ----- The document -----

class Generator {
  private readonly program: CompiledProgram;
  private readonly components = new Map<string, Component>();
  /** Whether each model is different in a request and in a reply. */
  private readonly differing = new Map<SymbolId, boolean>();
  private readonly problems = new Set<Problem>();

  constructor(program: CompiledProgram) {
    this.program = program;
  }

  document({ title, version }: OpenApiInfo): JsonObject {
    const triggers = this.program.triggers.flatMap((trigger) => (trigger.http === undefined ? [] : [{ trigger, http: trigger.http }]));
    const operationIds = operationIdsOf(triggers);
    const paths = new Map<string, { names: string[]; path: string; operations: JsonObject }>();
    for (const [index, { trigger, http }] of triggers.entries()) {
      // Paths that only differ in their parameters' names are one path, which has the first's.
      const key = JSON.stringify([http.segments.map((segment) => ('text' in segment ? segment.text : null)), http.trailingSlash]);
      const names = http.segments.flatMap((segment) => ('parameter' in segment ? [segment.parameter] : []));
      const item = paths.get(key) ?? { names, path: pathOf(http), operations: {} };
      paths.set(key, item);
      item.operations[http.method.toLowerCase()] = this.operation(trigger, http, operationIds[index] ?? '', item.names);
    }
    const { entry } = this.program;
    // Names depend on every component, so they come last.
    const responses = sorted([...this.problems].map((name) => [name, this.problemResponse(name)]));
    return {
      openapi: '3.1.0',
      info: { title: title ?? entry.slice(entry.lastIndexOf('/') + 1).replace(/\.cant$/, ''), version: version ?? '0.0.0' },
      paths: Object.fromEntries([...paths.values()].map(({ path, operations }) => [path, operations])),
      components: { schemas: this.named(), responses },
    };
  }

  private action(symbol: SymbolId): CompiledAction {
    const action = this.program.actions[symbol];
    if (action === undefined) {
      throw new Error(`${nameOf(symbol)} isn't in this compiled program.`);
    }
    return action;
  }

  // ----- Operations -----

  private operation(trigger: CompiledTrigger, http: CompiledHttp, operationId: string, pathNames: string[]): JsonObject {
    const action = this.action(trigger.action);
    const parameters = [...this.pathParameters(trigger, http, pathNames), ...this.queryParameters(trigger, action)];
    return {
      operationId,
      ...(parameters.length > 0 && { parameters }),
      ...(http.request !== undefined && { requestBody: { required: true, content: json(this.requestBody(trigger, http.request, action)) } }),
      responses: this.responses(trigger, http, action),
    };
  }

  private pathParameters(trigger: CompiledTrigger, http: CompiledHttp, pathNames: string[]): JsonObject[] {
    const own = http.segments.flatMap((segment) => ('parameter' in segment ? [segment.parameter] : []));
    return own.map((name, index) => {
      const entities = Object.values(http.entities).filter(({ parameter }) => parameter === name);
      const enums = this.enumsGiven(trigger, 'path', name);
      return {
        name: pathNames[index] ?? name,
        in: 'path',
        required: true,
        ...(entities.length > 0 && { description: `${[...new Set(entities.map(({ entity }) => nameOf(entity)))].join("'s and ")}'s @id.` }),
        schema: enums.length > 0 ? joined('allOf', enums) : { type: 'string', minLength: 1 },
      };
    });
  }

  private queryParameters(trigger: CompiledTrigger, action: CompiledAction): JsonObject[] {
    const { names, whole } = readsOf(trigger, 'query');
    const parameters = [...names].map(([name, count]): JsonObject => {
      const enums = this.enumsGiven(trigger, 'query', name);
      const schema = enums.length > 0 ? joined('allOf', enums) : { type: 'string' };
      return { name, in: 'query', schema: this.withDefault(schema, trigger, action, 'query', name, count) };
    });
    if (whole) {
      let name = 'query';
      while (names.has(name)) {
        name += '_';
      }
      parameters.push({
        name,
        in: 'query',
        description: 'Any other names, each with a value.',
        style: 'form',
        explode: true,
        schema: { type: 'object', additionalProperties: { type: 'string' } },
      });
    }
    return parameters;
  }

  /** The enums that a path or query value is given to, with or without a fallback. */
  private enumsGiven(trigger: CompiledTrigger, part: 'path' | 'query', name: string): JsonObject[] {
    const given = Object.values(trigger.arguments).flatMap((argument) => {
      if (argument.type !== 'toEnum') {
        return [];
      }
      const { value } = argument;
      const read = value.type === 'binary' && value.operator === 'orElse' ? value.left : value;
      return nameIn(read, part) === name ? [argument.enum] : [];
    });
    const distinct = new Map(given.map((type) => [JSON.stringify(type), type]));
    return [...distinct.values()].map((type) => this.schema(type, 'request'));
  }

  private requestBody(trigger: CompiledTrigger, request: NonNullable<CompiledHttp['request']>, action: CompiledAction): JsonObject {
    const schemas = request.models.map((model) => this.schema({ kind: 'named', symbol: model }, 'request'));
    if (request.fields.length > 0) {
      const { names } = readsOf(trigger, 'body');
      const properties = request.fields.map(({ name, type, optional }): [string, Json] => {
        const schema = this.schema(type, 'request');
        return [name, optional ? this.withDefault(schema, trigger, action, 'body', name, names.get(name) ?? 0) : schema];
      });
      const required = request.fields.filter(({ optional }) => !optional).map(({ name }) => name);
      schemas.push({ type: 'object', properties: Object.fromEntries(properties), ...(required.length > 0 && { required }) });
    }
    return joined('allOf', schemas);
  }

  /**
   * A schema with the default that a value gets when a client leaves it out, if the value is only
   * ever given straight to parameters that have the same constant one.
   */
  private withDefault(schema: JsonObject, trigger: CompiledTrigger, action: CompiledAction, part: 'query' | 'body', name: string, count: number): JsonObject {
    const defaults = action.parameters.flatMap((parameter) => {
      const argument = trigger.arguments[parameter.name];
      const read = argument?.type === 'toEnum' ? argument.value : argument;
      return read !== undefined && nameIn(read, part) === name ? [this.constant(parameter.default)] : [];
    });
    const [first] = defaults;
    const same = defaults.every((value) => JSON.stringify(value) === JSON.stringify(first));
    return this.defaulting(schema, same && defaults.length === count ? first : undefined);
  }

  // ----- Replies -----

  private responses(trigger: CompiledTrigger, http: CompiledHttp, action: CompiledAction): JsonObject {
    const replies = new Map<number, { schema: JsonObject; problem?: Problem }[]>();
    const add = (status: number, schema: JsonObject, problem?: Problem): void => {
      const others = replies.get(status) ?? [];
      // The interpreter's NotFound and `cant::Errors`'s are the same, so they have one schema.
      if (!others.some((other) => other.schema === schema)) {
        others.push({ schema, ...(problem !== undefined && { problem }) });
      }
      replies.set(status, others);
    };
    const problem = (name: Problem): void => {
      add(PROBLEMS[name], this.component({ kind: 'problem', name }), name);
    };

    const args = Object.values(trigger.arguments);
    const readsBody = http.request !== undefined;
    if (http.segments.some((segment) => 'parameter' in segment) || readsBody || args.some((argument) => argument.type === 'toEnum' && usesRequest(argument.value))) {
      problem('BadRequest');
    }
    if (trigger.auth !== undefined) {
      problem('Unauthorized');
    }
    if (Object.keys(http.entities).length > 0 || action.optional) {
      problem('NotFound');
    }
    if (readsBody) {
      problem('ContentTooLarge');
      problem('UnsupportedMediaType');
    }
    problem('InternalError');
    problem('ServiceUnavailable');
    for (const [error, status] of Object.entries(http.errors)) {
      add(status, this.component(this.errorSubject(error)));
    }

    const responses: JsonObject = { [String(http.statusCode)]: this.success(http, action) };
    for (const [status, given] of replies) {
      const [only] = given;
      if (given.length === 1 && only?.problem !== undefined) {
        this.problems.add(only.problem);
        responses[String(status)] = { $ref: `#/components/responses/${only.problem}` };
      } else {
        responses[String(status)] = { description: reasonOf(status), content: json(joined('anyOf', given.map(({ schema }) => schema))) };
      }
    }
    return responses;
  }

  /** The reply when the action succeeds. */
  private success(http: CompiledHttp, action: CompiledAction): JsonObject {
    const type = http.bodyType ?? (action.returns.kind === 'void' ? undefined : action.returns);
    const headers = http.headers.map(([name]): [string, Json] => [name, { required: true, schema: { type: 'string' } }]);
    return {
      description: reasonOf(http.statusCode),
      ...(headers.length > 0 && { headers: Object.fromEntries(headers) }),
      ...(type !== undefined && http.statusCode !== 204 && { content: json(this.schema(type, 'reply')) }),
    };
  }

  private problemResponse(name: Problem): JsonObject {
    return { description: reasonOf(PROBLEMS[name]), content: json(this.component({ kind: 'problem', name })) };
  }

  /** What describes an error's reply: the interpreter's own, if the error's would be the same. */
  private errorSubject(symbol: SymbolId): Subject {
    const declared = this.program.types[symbol];
    return symbol === 'cant::Errors#NotFound' && declared?.kind === 'error' && declared.data === undefined
      ? { kind: 'problem', name: 'NotFound' }
      : { kind: 'type', symbol, direction: 'reply' };
  }

  // ----- Schemas -----

  private schema(type: CompiledTypeRef, direction: Direction): JsonObject {
    switch (type.kind) {
      case 'base':
        switch (type.name) {
          case 'TEXT':
            return { type: 'string' };
          case 'NUMBER':
            return { type: 'number' };
          case 'BOOLEAN':
            return { type: 'boolean' };
          case 'DATE_TIME':
            return { type: 'string', format: 'date-time', pattern: DATE_TIME_PATTERN };
          case 'DURATION':
            // Only a reply's can be negative.
            return { type: 'string', pattern: `^${direction === 'reply' ? '-?' : ''}${DURATION_PATTERN}` };
          case 'FILE':
            throw undescribed('a FILE');
        }
        break;
      case 'enum':
        return enumSchema(type.values);
      case 'named':
        return this.component({ kind: 'type', symbol: type.symbol, direction });
      case 'array':
      case 'set':
        return { type: 'array', items: this.schema(type.element, direction) };
      case 'map':
        return { type: 'object', additionalProperties: this.schema(type.value, direction) };
      case 'page':
        return this.component({ kind: 'page', entity: type.entity });
      case 'object':
        return objectSchema(
          Object.entries(type.fields).map(([name, field]) => ({
            name,
            schema: this.schema(field, direction),
            required: field.kind !== 'optional',
          })),
        );
      case 'optional':
      case 'readonly':
        return this.schema(type.inner, direction);
      case 'collection':
        return { anyOf: [{ type: 'array', items: this.schema(type.element, direction) }, { type: 'object', additionalProperties: this.schema(type.element, direction) }] };
      case 'unknown':
      case 'nothing':
      case 'typeParameter':
        return {};
      case 'secret':
      case 'anyError':
      case 'subject':
      case 'stream':
        throw undescribed(`a ${type.kind}`);
    }
  }

  /** A model's or an error's fields. */
  private fields(fields: CompiledField[], direction: Direction): JsonObject {
    return objectSchema(
      fields.map((field) => {
        const schema = this.schema(field.type, direction);
        return {
          name: field.name,
          schema: this.defaulting(schema, direction === 'request' ? this.constant(field.default) : undefined),
          // A field with a default always has a value, once the object is made.
          required: !field.optional || (direction === 'reply' && field.default !== undefined),
        };
      }),
    );
  }

  /** A reference to a component, which is described the first time it is needed. */
  private component(wanted: Subject): JsonObject {
    // One schema does for both directions, unless they differ.
    const subject: Subject = wanted.kind === 'type' && !this.differs(wanted.symbol) ? { ...wanted, direction: 'reply' } : wanted;
    const key = JSON.stringify(subject);
    const known = this.components.get(key);
    if (known !== undefined) {
      return known.reference;
    }
    const component: Component = { subject, schema: {}, reference: { $ref: '' }, copies: [] };
    // It is known before it is described, since a model can hold itself.
    this.components.set(key, component);
    component.schema = this.describe(subject);
    return component.reference;
  }

  /** A schema with a default, if there is one. */
  private defaulting(schema: JsonObject, value: Json | undefined): JsonObject {
    if (value === undefined) {
      return schema;
    }
    const copy = { ...schema, default: value };
    for (const { reference, copies } of this.components.values()) {
      if (reference === schema) {
        copies.push(copy);
      }
    }
    return copy;
  }

  private describe(subject: Subject): JsonObject {
    switch (subject.kind) {
      case 'problem':
        return objectSchema([
          { name: 'error', schema: { const: subject.name }, required: true },
          ...(subject.name === 'BadRequest' ? [{ name: 'problems', schema: { type: 'array', items: { type: 'string' } }, required: true }] : []),
        ]);
      case 'page': {
        const whole = (minimum: number): JsonObject => ({ type: 'integer', minimum });
        return objectSchema([
          { name: 'items', schema: { type: 'array', items: this.schema({ kind: 'named', symbol: subject.entity }, 'reply') }, required: true },
          { name: 'total', schema: whole(0), required: true },
          { name: 'offset', schema: whole(0), required: true },
          { name: 'size', schema: whole(1), required: true },
        ]);
      }
      case 'type':
        break;
    }

    const { symbol, direction } = subject;
    const declared = this.program.types[symbol];
    switch (declared?.kind) {
      case 'enum':
        return enumSchema(declared.members.map(([, value]) => value));
      case 'model':
        return this.fields(declared.fields, direction);
      case 'entity': {
        const model = this.program.types[declared.model];
        const fields = model?.kind === 'model' ? model.fields : [];
        return objectSchema([
          { name: '@id', schema: { type: 'string' }, required: true },
          ...Object.entries(declared.exposed).flatMap(([name, of]) => {
            const field = fields.find((candidate) => candidate.name === of);
            return field === undefined
              ? []
              : [{ name, schema: this.schema(field.type, 'reply'), required: !field.optional || field.default !== undefined }];
          }),
        ]);
      }
      case 'error': {
        const { data } = declared;
        return objectSchema([
          { name: 'error', schema: { const: nameOf(symbol) }, required: true },
          ...(data === undefined
            ? []
            : [
                {
                  name: 'data',
                  schema: 'model' in data ? this.schema({ kind: 'named', symbol: data.model }, 'reply') : this.fields(data.fields, 'reply'),
                  required: true,
                },
              ]),
        ]);
      }
      case undefined:
        throw new Error(`${nameOf(symbol)} isn't in this compiled program.`);
    }
  }

  /** Whether a model is different in a request and in a reply: it, or a model it holds, has a default or a `DURATION`. */
  private differs(symbol: SymbolId): boolean {
    const known = this.differing.get(symbol);
    if (known !== undefined) {
      return known;
    }
    const seen = new Set<SymbolId>();
    const inType = (type: CompiledTypeRef): boolean => {
      switch (type.kind) {
        case 'base':
          return type.name === 'DURATION';
        case 'array':
        case 'set':
          return inType(type.element);
        case 'map':
          return inType(type.value);
        case 'optional':
        case 'readonly':
          return inType(type.inner);
        case 'named':
          return inModel(type.symbol);
        default:
          return false;
      }
    };
    const inModel = (model: SymbolId): boolean => {
      const declared = this.program.types[model];
      if (declared?.kind !== 'model' || seen.has(model)) {
        return false;
      }
      seen.add(model);
      return declared.fields.some((field) => field.default !== undefined || inType(field.type));
    };
    const found = inModel(symbol);
    this.differing.set(symbol, found);
    return found;
  }

  // ----- Components' names -----

  /** Give each component its name, and fill in the references to it. */
  private named(): JsonObject {
    const all = [...this.components.values()];
    const replied = new Set(all.flatMap(({ subject }) => (subject.kind === 'type' && subject.direction === 'reply' ? [subject.symbol] : [])));
    const qualified = new Set<SymbolId>();
    const baseName = (symbol: SymbolId): string => (qualified.has(symbol) ? qualifiedName(symbol) : nameOf(symbol));
    const nameFor = (subject: Subject): string => {
      switch (subject.kind) {
        case 'problem':
          return subject.name;
        case 'page':
          return `${baseName(subject.entity)}Page`;
        case 'type':
          // Only a model that is in both requests and replies has two schemas.
          return `${baseName(subject.symbol)}${subject.direction === 'request' && replied.has(subject.symbol) ? 'Input' : ''}`;
      }
    };
    /** Whether a name was written for exactly this, rather than made from another, or given by Cant. */
    const isDeclared = (subject: Subject): boolean =>
      subject.kind === 'type' && !subject.symbol.startsWith('cant::') && !(subject.direction === 'request' && replied.has(subject.symbol));

    // Names that clash get their modules, which can only make new clashes with names that don't have theirs.
    for (;;) {
      const sharing = new Map<string, Subject[]>(Object.keys(PROBLEMS).map((name) => [name, [{ kind: 'problem', name: name as Problem }]]));
      for (const { subject } of all) {
        if (subject.kind !== 'problem') {
          const name = nameFor(subject);
          sharing.set(name, [...(sharing.get(name) ?? []), subject]);
        }
      }
      const before = qualified.size;
      for (const subjects of sharing.values()) {
        if (subjects.length > 1) {
          const declared = subjects.filter(isDeclared);
          for (const subject of declared.length > 0 ? declared : subjects) {
            if (subject.kind !== 'problem') {
              qualified.add(subject.kind === 'page' ? subject.entity : subject.symbol);
            }
          }
        }
      }
      if (qualified.size === before) {
        break;
      }
    }

    const schemas = new Map<string, Json>();
    for (const { subject, schema, reference, copies } of all) {
      const name = nameFor(subject);
      let unique = name;
      for (let count = 2; schemas.has(unique); count += 1) {
        unique = `${name}_${String(count)}`;
      }
      schemas.set(unique, schema);
      for (const each of [reference, ...copies]) {
        each.$ref = `#/components/schemas/${unique}`;
      }
    }
    return sorted([...schemas]);
  }

  // ----- Constants -----

  /** A default's value as JSON, if it is a constant. */
  private constant(expression: CompiledExpression | undefined): Json | undefined {
    if (expression === undefined) {
      return undefined;
    }
    switch (expression.type) {
      case 'value':
        return this.constantToJson(expression.value);
      case 'constant':
        return this.constantToJson(this.program.constants[expression.symbol]);
      case 'array':
      case 'set':
        return allOrNothing(expression.elements.map((element) => this.constant(element)));
      default: {
        const value = this.baseConstant(expression);
        return value === undefined ? undefined : baseToJson(value);
      }
    }
  }

  /** The value of an expression that works out a base value from constants, such as `-5`. */
  private baseConstant(expression: CompiledExpression): BaseValue | undefined {
    switch (expression.type) {
      case 'value':
      case 'constant': {
        const value = expression.type === 'value' ? expression.value : this.program.constants[expression.symbol];
        return value === undefined || value.kind === 'constant' ? undefined : baseOf(value as Value);
      }
      case 'toEnum':
        return this.baseConstant(expression.value);
      case 'unary': {
        const value = this.baseConstant(expression.argument);
        return expression.operator === '-' && (value?.kind === 'number' || value?.kind === 'duration') ? { ...value, value: -value.value } : undefined;
      }
      case 'binary': {
        const left = this.baseConstant(expression.left);
        const right = this.baseConstant(expression.right);
        const result = left === undefined || right === undefined ? undefined : arithmetic(expression.operator, left, right);
        return result?.kind === 'value' ? baseOf(result.value) : undefined;
      }
      default:
        return undefined;
    }
  }

  private constantToJson(value: CompiledConstant | undefined): Json | undefined {
    if (value === undefined) {
      return undefined;
    }
    switch (value.kind) {
      case 'constant':
        return undefined;
      case 'enum':
        return baseToJson(value.value);
      case 'array':
      case 'set':
        return allOrNothing(value.elements.map((element) => this.constantToJson(element)));
      case 'object':
      case 'map': {
        const members = value.members.map(([name, member]): [string, Json | undefined] => [name, this.constantToJson(member)]);
        const known = members.filter((member): member is [string, Json] => member[1] !== undefined);
        return known.length === members.length ? Object.fromEntries(known) : undefined;
      }
      default:
        return baseToJson(value);
    }
  }
}

const allOrNothing = (values: (Json | undefined)[]): Json[] | undefined => {
  const known = values.filter((value) => value !== undefined);
  return known.length === values.length ? known : undefined;
};

// ----- Parts of schemas -----

function objectSchema(members: { name: string; schema: JsonObject; required: boolean }[]): JsonObject {
  const required = members.filter((member) => member.required).map(({ name }) => name);
  return { type: 'object', properties: Object.fromEntries(members.map(({ name, schema }) => [name, schema])), ...(required.length > 0 && { required }) };
}

/** An enum's values, which all have the same base type (docs/adr/0013-enums.md). */
function enumSchema(values: BaseValue[]): JsonObject {
  const kind = values[0]?.kind;
  return { type: kind === 'number' || kind === 'boolean' ? kind : 'string', enum: [...new Set(values.map(baseToJson))] };
}

/** The compiler refuses these in a request or a reply, so this only happens if it has changed and this hasn't. */
const undescribed = (what: string): Error => new Error(`An endpoint uses ${what}, which an OpenAPI document can't describe yet.`);

// ----- Paths and operations -----

/** An endpoint's path, as OpenAPI writes it. */
const pathOf = ({ segments, trailingSlash }: CompiledHttp): string =>
  `/${segments.map((segment) => ('text' in segment ? encodeURIComponent(segment.text) : `{${segment.parameter}}`)).join('/')}${trailingSlash ? '/' : ''}`;

/** Each trigger's `operationId`: its action's name, or, if an earlier trigger has that, with its method and path too. */
function operationIdsOf(triggers: { trigger: CompiledTrigger; http: CompiledHttp }[]): string[] {
  const reserved = new Set(triggers.map(({ trigger }) => nameOf(trigger.action)));
  const used = new Set<string>();
  return triggers.map(({ trigger, http }) => {
    const name = nameOf(trigger.action);
    let id = name;
    if (used.has(name)) {
      const parts = http.segments.map((segment) => ('text' in segment ? segment.text : segment.parameter).replace(/[^A-Za-z0-9_]/g, '_'));
      const longer = [name, http.method, ...parts].join('_');
      id = longer;
      for (let count = 2; used.has(id) || reserved.has(id); count += 1) {
        id = `${longer}_${String(count)}`;
      }
    }
    used.add(id);
    return id;
  });
}

/** An OpenAPI document that describes a program's `HttpRequest` triggers, as JSON text that is always the same for the same program. */
export const openApi = (program: CompiledProgram, info: OpenApiInfo = {}): string => `${JSON.stringify(new Generator(program).document(info), null, 2)}
`;
