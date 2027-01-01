import assert from 'node:assert/strict';
import { Ajv2020, type AnySchema } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';

/**
 * Checks what a server really does against its OpenAPI document (docs/adr/0057-openapi-documents.md):
 * that every reply fits, and that a request that fits is never refused as a `BadRequest`.
 */

interface Parameter {
  name: string;
  in: 'path' | 'query';
  required?: boolean;
  schema: Record<string, unknown>;
}
type Content = Record<string, { schema: AnySchema }>;
interface Response {
  $ref?: string;
  description: string;
  headers?: Record<string, unknown>;
  content?: Content;
}
export interface Operation {
  operationId: string;
  parameters?: Parameter[];
  requestBody?: { content: Content };
  responses: Record<string, Response>;
}
export interface Document {
  openapi: string;
  info: { title: string; version: string };
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, Record<string, unknown>>; responses: Record<string, Response> };
}

export interface Exchange {
  method: string;
  /** The request's path, with any query. */
  path: string;
  body?: unknown;
  status: number;
  reply: unknown;
  headers: Headers;
}

const ID = 'cant:/document';

export class DocumentChecker {
  readonly document: Document;
  private readonly ajv = new Ajv2020({ strict: false, allErrors: true });

  constructor(text: string) {
    this.document = JSON.parse(text) as Document;
    addFormatsModule.default(this.ajv);
    this.ajv.addSchema({ $id: ID, ...this.document });
    for (const [, name] of text.matchAll(/"\$ref": "#\/components\/([^"]*)"/g)) {
      const [kind = '', key = ''] = (name ?? '').split('/');
      assert.ok(key in this.document.components[kind as 'schemas' | 'responses'], `there is a component called ${name ?? ''}`);
    }
  }

  /** What is wrong with a value, or nothing if it fits. */
  problems(schema: AnySchema, value: unknown): string {
    // References are to the document, not to the schema they are in.
    const whole = JSON.parse(JSON.stringify(schema).replaceAll('"$ref":"#', `"$ref":"${ID}#`)) as AnySchema;
    const fits = this.ajv.compile(whole);
    return fits(value) ? '' : this.ajv.errorsText(fits.errors);
  }

  /** The operation for a request, with its path parameters, if the document has one. */
  private find(method: string, path: string): { operation: Operation; given: Map<string, string> } | undefined {
    const segments = path.split('/');
    const found = Object.entries(this.document.paths)
      .flatMap(([template, operations]) => {
        const operation = operations[method.toLowerCase()];
        const expected = template.split('/');
        const given = new Map<string, string>();
        const matches = expected.length === segments.length && expected.every((part, index) => {
          const segment = segments[index] ?? '';
          const name = /^\{(.*)\}$/.exec(part)?.[1];
          if (name === undefined) {
            return part === segment;
          }
          given.set(name, segment);
          return segment !== '';
        });
        return matches && operation !== undefined ? [{ operation, given, order: expected.map((part) => (part.startsWith('{') ? '1' : '0')).join('') }] : [];
      })
      .sort((a, b) => (a.order < b.order ? -1 : 1));
    return found[0];
  }

  check({ method, path: target, body, status, reply, headers }: Exchange): void {
    const [path = '', query = ''] = target.split('?');
    const found = this.find(method, path);
    if (found === undefined) {
      assert.ok([400, 404, 405].includes(status), `${method} ${target} is in the document`);
      return;
    }
    const { operation, given } = found;
    const where = `${method} ${target} gave ${String(status)} ${JSON.stringify(reply)}`;
    const listed = operation.responses[String(status)];
    assert.ok(listed !== undefined, `${where}, whose status isn't in the document`);
    const response = listed.$ref === undefined ? listed : this.document.components.responses[listed.$ref.split('/').at(-1) ?? ''];
    const schema = response?.content?.['application/json']?.schema;
    if (schema === undefined) {
      assert.equal(reply, undefined, `${where}, but the document says it sends nothing`);
    } else {
      assert.equal(this.problems(schema, reply), '', where);
    }
    for (const name of Object.keys(response?.headers ?? {})) {
      assert.ok(headers.has(name), `${where}, without its header ${name}`);
    }

    if ((reply as { error?: unknown } | undefined)?.error === 'BadRequest') {
      const search = new URLSearchParams(query);
      const wrong = (operation.parameters ?? []).some((parameter) => {
        let value: string | null;
        try {
          value = parameter.in === 'path' ? decodeURIComponent(given.get(parameter.name) ?? '') : search.get(parameter.name);
        } catch {
          return true;
        }
        return value !== null && this.problems(parameter.schema, value) !== '';
      });
      const sent = operation.requestBody?.content['application/json']?.schema;
      assert.ok(wrong || (sent !== undefined && this.problems(sent, body) !== ''), `${where}, but the request fits the document`);
    }
  }
}
