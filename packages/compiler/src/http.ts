import type { Endpoint, Expression, ObjectItem, TriggerDeclaration, Value } from '@dancrumb/cant-shared';
import type { Position } from 'unist';
import { error, type Diagnostic } from './diagnostic.ts';
import { ConstantValues } from './evaluate.ts';
import type { LoadedProgram } from './modules.ts';
import type { References } from './resolve.ts';

/** The trigger source for HTTP requests (docs/adr/0053-http-requests.md). */
export const HTTP_SOURCE = 'HttpRequest';

/** The characters a header's name can have: a `token`, from RFC 9110. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** The headers that the interpreter sets itself. */
const OWN_HEADERS = new Set(['content-type', 'content-length', 'transfer-encoding', 'connection']);

/** A constant's value as a number, or `undefined` if it isn't one. */
export function numberOf(value: Value | undefined): number | undefined {
  const base = value?.kind === 'enum' ? value.value : value;
  return base?.kind === 'number' ? base.value : undefined;
}

/** What `object.name` or `object["name"]` reads, which mean the same (docs/adr/0027-object-shapes.md). */
function access(expression: Expression): { object: Expression; name: string; position: Position } | undefined {
  if (expression.type === 'member') {
    return { object: expression.object, name: expression.property.value, position: expression.property.position };
  }
  const name = expression.type === 'index' ? literalText(expression.index) : undefined;
  if (expression.type === 'index' && name !== undefined) {
    return { object: expression.object, name, position: expression.index.position };
  }
  return undefined;
}

/** The text of a string with nothing to work out in it, such as `"name"`. */
export const literalText = (expression: Expression): string | undefined =>
  expression.type === 'string' && expression.parts.every((part) => part.type === 'text') ? expression.parts.map((part) => part.value).join('') : undefined;

/** A part of the request, such as `@request.path`, or something in one, such as `@request.path.id`. */
export interface RequestPart {
  part: string;
  name?: string;
  /** Where the last name is, and where the part's is. */
  position: Position;
  partPosition: Position;
}

/** The part of the request that an expression reads, if that is all it does. */
export function requestPart(expression: Expression): RequestPart | undefined {
  const outer = access(expression);
  if (outer === undefined) {
    return undefined;
  }
  if (outer.object.type === 'builtIn' && outer.object.name === 'request') {
    return { part: outer.name, position: outer.position, partPosition: outer.position };
  }
  const inner = access(outer.object);
  return inner?.object.type === 'builtIn' && inner.object.name === 'request'
    ? { part: inner.name, name: outer.name, position: outer.position, partPosition: inner.position }
    : undefined;
}

/** An object item's name, which is a string or an identifier. A built-in name has already been reported. */
export const itemName = ({ name }: ObjectItem): string | undefined =>
  name.type === 'builtIn' ? undefined : name.type === 'string' ? name.parts.map((part) => (part.type === 'text' ? part.value : '')).join('') : name.value;

/** An endpoint's method and path, which are the same for two that answer the same requests: a parameter's name makes no difference. */
const routeOf = (endpoint: Endpoint): string =>
  JSON.stringify([
    endpoint.method,
    endpoint.trailingSlash === true,
    ...endpoint.segments.map((segment) => (segment.type === 'pathText' ? decodeURIComponent(segment.value) : null)),
  ]);

/** The settings that only an `HttpRequest` trigger can have, with where each one is. */
const ownSettings = (trigger: TriggerDeclaration): [name: string, position: Position][] => [
  ...(trigger.endpoint === undefined ? [] : [['endpoint', trigger.endpoint.position] as [string, Position]]),
  ...(trigger.statusCode === undefined ? [] : [['statusCode', trigger.statusCode.position] as [string, Position]]),
  ...(trigger.body === undefined ? [] : [['body', trigger.body.position] as [string, Position]]),
  ...(trigger.responseHeaders === undefined ? [] : [['responseHeaders', trigger.responseHeaders.position] as [string, Position]]),
  ...(trigger.errors?.[0] === undefined ? [] : [['errors', trigger.errors[0].position] as [string, Position]]),
];

/**
 * Check the settings of `HttpRequest` triggers (docs/adr/0053-http-requests.md), apart from their types:
 *
 * - no other source has these settings, and this one has no parameters;
 * - each trigger has an `endpoint`, whose path doesn't name a parameter twice;
 * - no two of the program's triggers answer the same requests;
 * - statuses are whole numbers in the right range, and nothing is sent with a 204;
 * - headers have valid names, are given once, and aren't ones that the interpreter sets;
 * - `errors` names each error once, and only those that the action can give.
 *
 * That statuses are constant expressions is checked by `checkConstants`.
 */
export function checkHttpTriggers(program: LoadedProgram, references: References): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const values = new ConstantValues(references);
  const routes = new Map<string, TriggerDeclaration>();

  for (const module of program.modules.values()) {
    const report = (code: string, message: string, position: Position): void => {
      diagnostics.push({ ...error(code, message, position), file: module.path });
    };
    for (const trigger of module.program?.children ?? []) {
      if (trigger.type !== 'trigger') {
        continue;
      }
      if (trigger.source.value !== HTTP_SOURCE) {
        for (const [name, position] of ownSettings(trigger)) {
          report('misplaced-setting', `Only an ${HTTP_SOURCE} trigger can have \`${name}\`, but this trigger is on ${trigger.source.value}.`, position);
        }
        continue;
      }
      for (const parameter of trigger.parameters ?? []) {
        report(
          'unknown-parameter',
          `The ${HTTP_SOURCE} source has no parameters. Its settings are \`endpoint\`, \`statusCode\`, \`body\`, \`responseHeaders\` and \`errors\`.`,
          parameter.name.position,
        );
      }
      checkEndpoint(trigger, report);
      // Only the entry module's triggers take effect (docs/adr/0006-imports.md).
      if (trigger.endpoint !== undefined && module.path === program.entry) {
        const route = routeOf(trigger.endpoint);
        const earlier = routes.get(route);
        if (earlier !== undefined) {
          report(
            'duplicate-endpoint',
            `The trigger on line ${String(earlier.position.start.line)} already answers these requests. Two paths that differ only in their parameters' names are the same.`,
            trigger.endpoint.position,
          );
        }
        routes.set(route, earlier ?? trigger);
      }
      checkReply(trigger, report);
      checkErrors(trigger, report);
    }
  }
  return diagnostics;

  type Report = (code: string, message: string, position: Position) => void;

  function checkEndpoint(trigger: TriggerDeclaration, report: Report): void {
    if (trigger.endpoint === undefined) {
      report('missing-endpoint', `An ${HTTP_SOURCE} trigger needs an \`endpoint\`, such as \`endpoint GET /todos\`.`, trigger.source.position);
      return;
    }
    const names = new Set<string>();
    for (const segment of trigger.endpoint.segments) {
      if (segment.type !== 'pathParameter') {
        continue;
      }
      if (names.has(segment.name.value)) {
        report('duplicate-path-parameter', `This path already has a parameter called ${segment.name.value}.`, segment.name.position);
      }
      names.add(segment.name.value);
    }
  }

  /** The value of a status, if it is a valid one. One that isn't a constant number is reported elsewhere. */
  function checkStatus(status: Expression, what: string, from: number, to: number, report: Report): number | undefined {
    const value = numberOf(values.value(status));
    if (value === undefined) {
      return undefined;
    }
    if (!Number.isInteger(value) || value < from || value > to) {
      report('invalid-status', `${what} must be a whole number from ${String(from)} to ${String(to)}, but this is ${String(value)}.`, status.position);
      return undefined;
    }
    return value;
  }

  function checkReply(trigger: TriggerDeclaration, report: Report): void {
    if (trigger.statusCode !== undefined) {
      const status = checkStatus(trigger.statusCode, 'The `statusCode`', 200, 299, report);
      if (status === 204 && trigger.body !== undefined) {
        report('body-not-sent', 'Nothing is sent with the status 204, so this trigger can\'t have a `body`.', trigger.statusCode.position);
      }
    }
    const names = new Set<string>();
    for (const item of trigger.responseHeaders?.items ?? []) {
      const name = itemName(item);
      if (name === undefined) {
        continue;
      }
      const lower = name.toLowerCase();
      if (!HEADER_NAME.test(name)) {
        report('invalid-header', `"${name}" isn't a valid header name.`, item.name.position);
      } else if (OWN_HEADERS.has(lower)) {
        report('invalid-header', `A trigger can't set ${name}, which is set for every reply.`, item.name.position);
      } else if (names.has(lower)) {
        report('duplicate-header', `This reply already has a header called ${name}. A header's name ignores case.`, item.name.position);
      }
      names.add(lower);
    }
  }

  function checkErrors(trigger: TriggerDeclaration, report: Report): void {
    const action = references.get(trigger.action)?.declaration;
    const raises = action?.type === 'action' ? action.raises : undefined;
    const given = new Set<string>();
    const canRaise = new Set<string>();
    let any = raises === undefined;
    for (const name of raises ?? []) {
      const symbol = name.type === 'builtIn' ? undefined : references.get(name);
      if (symbol === undefined) {
        // `@all`, or a name that couldn't be found, which has been reported already.
        any = true;
      } else {
        canRaise.add(`${symbol.module}::${symbol.name}`);
      }
    }
    for (const { error: name, status } of trigger.errors ?? []) {
      checkStatus(status, "An error's status", 400, 599, report);
      const symbol = references.get(name);
      if (symbol === undefined) {
        continue;
      }
      const key = `${symbol.module}::${symbol.name}`;
      if (given.has(key)) {
        report('duplicate-error', `${symbol.name} already has a status.`, name.position);
      } else if (!any && !canRaise.has(key)) {
        report('error-not-raised', `${action?.type === 'action' ? action.name.value : 'The action'} can't give ${symbol.name}, so it can't have a status.`, name.position);
      }
      given.add(key);
    }
  }
}
