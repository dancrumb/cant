import { createHash } from 'node:crypto';
import { dirname, relative, resolve, sep } from 'node:path';
import {
  baseOf,
  COMPILED_FORMAT,
  parse,
  type ActionDeclaration,
  type BaseValue,
  type CompiledAction,
  type CompiledCondition,
  type CompiledConstant,
  type CompiledEntity,
  type CompiledExpression,
  type CompiledField,
  type CompiledHttp,
  type CompiledProgram,
  type CompiledRelation,
  type CompiledSecret,
  type CompiledStatement,
  type CompiledTarget,
  type CompiledTrigger,
  type CompiledTypeRef,
  type Condition,
  type ConstDeclaration,
  type Endpoint,
  type EntityDeclaration,
  type Expression,
  type Field,
  type Identifier,
  type Name,
  type ObjectInstance,
  type Parameter,
  type RelationDeclaration,
  type SecretDeclaration,
  type SourceMap,
  type SourcePosition,
  type Statement,
  type TriggerDeclaration,
  type TypeRef,
  type Value,
} from '@dancrumb/cant-shared';
import type { Position } from 'unist';
import type { LocalBinding } from './bodies.ts';
import { affinityOf, implementedDataStore } from './dataStores.ts';
import type { Diagnostic } from './diagnostic.ts';
import { exposedFields } from './entities.ts';
import { ConstantValues } from './evaluate.ts';
import { fileSystemHost, type Host } from './host.ts';
import { itemName, literalText, numberOf, requestPart } from './http.ts';
import { symbolOf, type Module, type ModuleSymbol } from './modules.ts';
import { checkProgram, type CheckedProgram } from './program.ts';
import { implementedStore, secretsNamed } from './secrets.ts';
import { STANDARD_SOURCES, standardPath } from './stdlib.ts';
import { needsShape, typeOf, type Type } from './types.ts';

export type CompileResult = { program: CompiledProgram; sourceMap: SourceMap; root: string } | { diagnostics: Diagnostic[] };

/**
 * Compile a program, starting from its entry module: check it, and if it has no compile-time
 * errors, give the compiled program the interpreter runs, and its source map
 * (docs/adr/0039-compiled-programs.md). Otherwise, give the diagnostics that stopped it.
 */
export function compile(entry: string, host: Host = fileSystemHost): CompileResult {
  const checked = checkProgram(entry, host);
  if (checked.diagnostics.length > 0) {
return { diagnostics: checked.diagnostics };
}
  return new Compiler(checked).compile();
}

/** The program's root: the directory that holds its `cant.json`, or the entry module's directory. */
export const rootOf = (program: CheckedProgram): string => dirname(program.manifest?.path ?? program.entry);

const keyOf = (symbol: ModuleSymbol): string => `${symbol.module}::${symbol.name}`;

/** The locals of one action or trigger, each given a slot. */
class Frame {
  readonly slots = new Map<Identifier, number>();

  slot(declaration: Identifier): number {
    let slot = this.slots.get(declaration);
    if (slot === undefined) {
      slot = this.slots.size;
      this.slots.set(declaration, slot);
    }
    return slot;
  }
}

class Compiler {
  private readonly checked: CheckedProgram;
  private readonly root: string;
  private readonly values: ConstantValues;
  private readonly relationIndexes = new Map<RelationDeclaration, number>();
  /** The module whose code is being compiled. */
  private module!: Module;

  /** The constant that each object and collection in a constant belongs to, and the names of the members that lead to it. */
  private readonly owners = new Map<Value, { constant: ConstDeclaration; path: string[] }>();

  constructor(checked: CheckedProgram) {
    this.checked = checked;
    this.root = rootOf(checked);
    this.values = new ConstantValues(
      checked.references,
      (symbol) => this.symbolId(symbol),
      (constant, value) => this.constantValue(constant, value),
    );
  }

  // ----- Names -----

  private moduleId(path: string): string {
    if (path.startsWith('cant::')) {
return path;
}
    return relative(this.root, path).split(sep).join('/');
  }

  private symbolId(symbol: ModuleSymbol): string {
    return `${this.moduleId(symbol.module)}#${symbol.name}`;
  }

  private position(position: Position): SourcePosition {
    return {
      module: this.moduleId(this.module.path),
      start: { line: position.start.line, column: position.start.column },
      end: { line: position.end.line, column: position.end.column },
    };
  }

  // ----- The program -----

  compile(): { program: CompiledProgram; sourceMap: SourceMap; root: string } {
    const program: CompiledProgram = {
      format: COMPILED_FORMAT,
      build: '',
      entry: this.moduleId(this.checked.entry),
      types: {},
      actions: {},
      constants: {},
      secrets: {},
      dataStores: {},
      relations: [],
      permissions: [],
      triggers: [],
    };

    // Relations first, so entities can name the relation that adds each navigation field.
    for (const module of this.checked.modules.values()) {
      this.module = module;
      for (const declaration of module.program?.children ?? []) {
        if (declaration.type !== 'relation') {
continue;
}
        this.relationIndexes.set(declaration, program.relations.length);
        program.relations.push(this.relation(declaration));
      }
    }

    for (const module of this.checked.modules.values()) {
      this.module = module;
      for (const declaration of module.program?.children ?? []) {
        switch (declaration.type) {
          case 'enumDeclaration':
            program.types[this.idOfDeclaration(declaration.name)] = {
              kind: 'enum',
              members: declaration.members.map((member) => [member.name.value, member.value === undefined ? { kind: 'text', value: member.name.value } : this.base(member.value)]),
            };
            break;
          case 'model':
            program.types[this.idOfDeclaration(declaration.name)] = { kind: 'model', ...this.fields(declaration.fields) };
            break;
          case 'errorDeclaration':
            program.types[this.idOfDeclaration(declaration.name)] = {
              kind: 'error',
              ...(declaration.data !== undefined && {
                data: Array.isArray(declaration.data) ? this.fields(declaration.data) : { model: this.reference(declaration.data) },
              }),
            };
            break;
          case 'entity':
            program.types[this.idOfDeclaration(declaration.name)] = this.entity(declaration);
            this.affinity(declaration, program);
            break;
          case 'action':
            program.actions[this.idOfDeclaration(declaration.name)] = this.action(declaration);
            break;
          case 'const': {
            const result = this.values.of(declaration);
            if (result.kind === 'value') {
              program.constants[this.idOfDeclaration(declaration.name)] = this.compiledConstant(result.value, declaration);
            }
            break;
          }
          case 'secret':
            program.secrets[this.idOfDeclaration(declaration.name)] = this.secret(declaration);
            break;
          case 'permissions':
            program.permissions.push({
              group: declaration.group.value,
              ...(declaration.role !== undefined && { role: declaration.role.value }),
              permissions: declaration.permissions.map((permission) => this.text(permission)),
            });
            break;
          case 'trigger':
            // Only the entry module's triggers take effect (docs/adr/0006-imports.md).
            if (module.path === this.checked.entry) {
program.triggers.push(this.trigger(declaration));
}
            break;
          default:
            break;
        }
      }
    }

    this.standardLibrary(program);

    program.build = createHash('sha256').update(JSON.stringify(program)).digest('hex').slice(0, 16);
    const sources: Record<string, string> = {};
    for (const module of this.checked.modules.values()) {
sources[this.moduleId(module.path)] = module.source;
}
    return { program, sourceMap: { format: COMPILED_FORMAT, build: program.build, sources }, root: this.root };
  }

  /**
   * The built-in errors of `cant::Errors`, which the interpreter raises whether or not a program
   * imports it (docs/adr/0023-error-handling.md). A program that imports it has them already, from
   * its declarations; for any other, they come from its source. None of them has data.
   */
  private standardLibrary(program: CompiledProgram): void {
    if (this.checked.modules.has(standardPath('Errors'))) {
return;
}
    for (const declaration of parse(STANDARD_SOURCES.get('Errors') ?? '').children) {
      if (declaration.type === 'errorDeclaration') {
program.types[`${standardPath('Errors')}#${declaration.name.value}`] = { kind: 'error' };
}
    }
  }

  private idOfDeclaration(name: Identifier): string {
    return `${this.moduleId(this.module.path)}#${name.value}`;
  }

  /** The symbol ID a name in a declaration refers to. */
  private reference(name: Expression | TypeRef): string {
    const symbol = name.type === 'identifier' || name.type === 'qualifiedIdentifier' ? this.checked.references.get(name) : undefined;
    if (symbol === undefined) {
throw new Error(`The compiler couldn't resolve a name at ${this.where(name.position)}.`);
}
    return this.symbolId(symbol);
  }

  private where(position: Position): string {
    return `${this.module.path}:${String(position.start.line)}:${String(position.start.column)}`;
  }

  // ----- Types -----

  /** The compiler's type for a type written in the program. */
  private checkedType(ref: TypeRef): Type {
    return typeOf(ref, this.checked.references);
  }

  private typeRef(ref: TypeRef): CompiledTypeRef {
    switch (ref.type) {
      case 'baseType':
        return { kind: 'base', name: ref.name };
      case 'unknownType':
        return { kind: 'unknown' };
      case 'enum':
        return { kind: 'enum', values: ref.values.map((value) => this.base(value)) };
      case 'arrayType':
        return { kind: 'array', element: this.typeRef(ref.elementType) };
      case 'setType':
        return { kind: 'set', element: this.typeRef(ref.elementType) };
      case 'mapType':
        return { kind: 'map', value: this.typeRef(ref.valueType) };
      case 'readonlyType':
        return { kind: 'readonly', inner: this.typeRef(ref.valueType) };
      case 'secretType':
      case 'genericType':
      case 'pageType':
        return this.fromType(this.checkedType(ref));
      case 'identifier':
      case 'qualifiedIdentifier': {
        // An internal type of the standard library has no declaration to name (docs/adr/0042-io.md).
        if (this.checked.references.get(ref)?.typeKind === 'internal') {
return this.fromType(this.checkedType(ref));
}
        return { kind: 'named', symbol: this.reference(ref) };
      }
    }
  }

  /** A type the type checker worked out, as a compiled program writes it. */
  private fromType(type: Type): CompiledTypeRef {
    switch (type.kind) {
      case 'base':
        return { kind: 'base', name: type.name };
      case 'unknown':
      case 'unchecked':
        return { kind: 'unknown' };
      case 'void':
      case 'nothing':
        return { kind: 'nothing' };
      case 'enum':
        if (type.symbol !== undefined) {
return { kind: 'named', symbol: this.symbolId(type.symbol) };
}
        return { kind: 'enum', values: [...type.values].map(baseFromKey) };
      case 'array':
      case 'set':
        return { kind: type.kind, element: this.fromType(type.element) };
      case 'map':
        return { kind: 'map', value: this.fromType(type.value) };
      case 'model':
      case 'entity':
        return { kind: 'named', symbol: this.symbolId(type.symbol) };
      case 'anonymous':
        return { kind: 'object', fields: Object.fromEntries([...type.fields].map(([name, field]) => [name, this.fromType(field)])) };
      case 'error':
        return type.symbol === undefined ? { kind: 'anyError' } : { kind: 'named', symbol: this.symbolId(type.symbol) };
      case 'result':
        return this.fromType(type.value);
      case 'optional':
        return { kind: 'optional', inner: this.fromType(type.inner) };
      case 'secret':
        return { kind: 'secret', inner: this.fromType(type.inner) };
      case 'page':
        return { kind: 'page', entity: this.symbolId(type.entity.symbol) };
      case 'subject':
        return { kind: 'subject' };
      case 'stream':
        return { kind: 'stream', direction: type.direction, ...(type.file && { file: true }) };
      case 'collection':
        return { kind: 'collection', element: this.fromType(type.element) };
      case 'variable':
        return { kind: 'typeParameter', name: type.name };
    }
  }

  /** A literal's value, as an enum member's value or an inline enum's. */
  private base(value: Expression): BaseValue {
    const result = this.values.value(value);
    const base = result === undefined || result.kind === 'enum' ? undefined : baseOf(result);
    if (base === undefined) {
      throw new Error(`The compiler couldn't work out a value at ${this.where(value.position)}.`);
    }
    return base;
  }

  private text(value: Expression): string {
    const result = this.values.value(value);
    return result?.kind === 'text' ? result.value : '';
  }

  // ----- Declarations -----

  private fields(fields: Field[]): { fields: CompiledField[]; defaultOrder: number[] } {
    const frame = new Frame();
    return {
      fields: fields.map((field) => ({
        name: field.name.value,
        type: this.typeRef(field.valueType),
        optional: field.optional,
        ...(field.defaultValue !== undefined && { default: this.expression(field.defaultValue, frame) }),
      })),
      defaultOrder: this.defaultOrder(fields, 'field'),
    };
  }

  /**
   * The order to work out defaults in, so that each default is worked out after the ones it
   * uses. Defaults that depend on each other in a cycle have already been reported.
   */
  private defaultOrder(items: (Field | Parameter)[], kind: LocalBinding['kind']): number[] {
    const indexes = new Map(items.map((item, index) => [item.name, index]));
    const order: number[] = [];
    const done = new Set<number>();
    const visit = (index: number): void => {
      if (done.has(index)) {
return;
}
      done.add(index);
      const item = items[index];
      if (item?.defaultValue === undefined) {
return;
}
      walk(item.defaultValue, (node) => {
        if (node.type !== 'identifier') {
return;
}
        const binding = this.checked.locals.get(node as Identifier);
        const used = binding?.kind === kind ? indexes.get(binding.declaration) : undefined;
        if (used !== undefined) {
visit(used);
}
      });
      order.push(index);
    };
    items.forEach((item, index) => {
      if (item.defaultValue !== undefined) {
visit(index);
}
    });
    return order;
  }

  private action(action: ActionDeclaration): CompiledAction {
    const frame = new Frame();
    for (const parameter of action.parameters) {
frame.slot(parameter.name);
}
    const parameters = action.parameters.map((parameter) => ({
      name: parameter.name.value,
      type: this.typeRef(parameter.valueType),
      optional: parameter.optional,
      ...(parameter.defaultValue !== undefined && { default: this.expression(parameter.defaultValue, frame) }),
    }));
    const raises = action.raises.some((name) => name.type === 'builtIn')
      ? ('all' as const)
      : action.raises.flatMap((name) => (name.type === 'builtIn' ? [] : [this.reference(name)]));

    let implementation: CompiledAction['implementation'];
    if (action.native === undefined) {
      const body = this.block(action.children, frame);
      implementation = { kind: 'body', locals: frame.slots.size, body };
    } else if (this.module.standard) {
      // The interpreter provides the standard library's implementations itself.
      implementation = { kind: 'standard' };
    } else {
      // The native module, relative to the program's root (docs/adr/0036-native-modules.md).
      const path = resolve(dirname(this.module.path), this.text(action.native));
      implementation = { kind: 'native', module: this.moduleId(path) };
    }

    return {
      parameters,
      returns: action.returnType.type === 'voidType' ? { kind: 'void' } : this.typeRef(action.returnType),
      optional: action.optional,
      raises,
      defaultOrder: this.defaultOrder(action.parameters, 'parameter'),
      implementation,
      position: this.position(action.position),
    };
  }

  /** What the interpreter needs to read a secret when the program starts (docs/adr/0049-secrets.md). */
  private secret(secret: SecretDeclaration): CompiledSecret {
    const store = implementedStore(secret.store, this.checked.references);
    if (store?.declaration.implementation.type !== 'string') {
      throw new Error(`The compiler couldn't resolve a secrets store at ${this.where(secret.store.position)}.`);
    }
    const name = store.declaration.name.value;
    return {
      name: secret.name.value,
      type: secret.valueType === undefined ? { kind: 'base', name: 'TEXT' } : this.typeRef(secret.valueType),
      store:
        this.checked.modules.get(store.module)?.standard === true
          ? { kind: 'standard', symbol: `${this.moduleId(store.module)}#${name}` }
          : { kind: 'native', module: this.moduleId(resolve(dirname(store.module), this.text(store.declaration.implementation))), export: name },
      position: this.position(secret.position),
    };
  }

  private entity(entity: EntityDeclaration): CompiledEntity {
    const symbol = symbolOf(this.module.path, entity);
    const modelName = entity.lines.find((line) => line.type === 'modelsBlock')?.models[0];
    const modelSymbol = modelName === undefined ? undefined : this.checked.references.get(modelName);
    const model = modelSymbol?.declaration?.type === 'model' ? modelSymbol.declaration : undefined;
    const modelFields = model?.fields.map((field) => field.name.value) ?? [];

    const exposed = exposedFields(entity, modelFields);
    const affinity = affinityOf(entity, this.checked.references);

    const navigation: CompiledEntity['navigation'] = {};
    for (const [name, field] of this.checked.navigation.get(keyOf(symbol)) ?? []) {
      const { relation } = field;
      const leftIsThis = relation.left.field.value === name && this.checked.references.get(relation.left.entity)?.name === entity.name.value;
      navigation[name] = {
        entity: this.symbolId(field.far),
        cardinality: field.farCardinality,
        inverse: (leftIsThis ? relation.right.field : relation.left.field).value,
        relation: this.relationIndexes.get(relation) ?? -1,
        held: field.held,
      };
    }

    const identityLine = entity.lines.find((line) => line.type === 'identityLine');
    const group = entity.lines.find((line) => line.type === 'groupLine');
    const membership = entity.lines.find((line) => line.type === 'membershipLine');
    return {
      kind: 'entity',
      name: entity.name.value,
      ...(affinity !== undefined && { affinity: this.symbolId(affinity) }),
      model: modelSymbol === undefined ? '' : this.symbolId(modelSymbol),
      exposed: Object.fromEntries(exposed),
      identity: (identityLine?.fields ?? []).map((field) => (field.value in navigation ? { navigation: field.value } : { field: field.value })),
      navigation,
      subject: entity.lines.some((line) => line.type === 'subjectLine'),
      ...(group !== undefined && {
        group: { kind: group.name.value, roles: entity.lines.flatMap((line) => (line.type === 'roleLine' ? [line.name.value] : [])) },
      }),
      ...(membership !== undefined && {
        membership: { member: membership.member.value, group: membership.group.value, ...(membership.roles !== undefined && { roles: membership.roles.value }) },
      }),
    };
  }

  /** Add the data store an entity has an affinity with, which is initialized when the program starts (docs/adr/0050-data-stores.md). */
  private affinity(entity: EntityDeclaration, program: CompiledProgram): void {
    const symbol = affinityOf(entity, this.checked.references);
    if (symbol === undefined || program.dataStores[this.symbolId(symbol)] !== undefined) {
      return;
    }
    const store = implementedDataStore(symbol, this.checked.references);
    if (symbol.declaration?.type !== 'dataStore' || store?.declaration.implementation.type !== 'string') {
      throw new Error(`The compiler couldn't resolve a data store at ${this.where(entity.position)}.`);
    }
    const { module } = this;
    const inModule = <T>(path: string, compile: () => T): T => {
      this.module = this.checked.modules.get(path) ?? module;
      const compiled = compile();
      this.module = module;
      return compiled;
    };
    const { declaration } = symbol;
    program.dataStores[this.symbolId(symbol)] = {
      name: declaration.name.value,
      module: this.moduleId(resolve(dirname(store.module), this.text(store.declaration.implementation))),
      export: store.declaration.name.value,
      parameters: Object.fromEntries(
        [...store.parameters].map(([name, given]) => [name, inModule(given.module, () => this.expression(given.parameter.value, new Frame()))]),
      ),
      position: inModule(symbol.module, () => this.position(declaration.position)),
    };
  }

  private relation(relation: RelationDeclaration): CompiledRelation {
    const end = (side: RelationDeclaration['left']): CompiledRelation['left'] => ({
      entity: this.reference(side.entity),
      field: side.field.value,
      cardinality: side.cardinality,
    });
    return { left: end(relation.left), right: end(relation.right) };
  }

  private trigger(trigger: TriggerDeclaration): CompiledTrigger {
    const frame = new Frame();
    const parameters: Record<string, Value> = {};
    let subject: CompiledTrigger['subject'];
    let secrets: CompiledTrigger['secrets'];
    for (const parameter of trigger.parameters ?? []) {
      if (trigger.source.value === 'TestCase' && parameter.name.value === 'subject' && parameter.value.type === 'object') {
        subject = this.testSubject(parameter.value);
        continue;
      }
      const value = this.values.value(parameter.value);
      if (trigger.source.value === 'TestCase' && parameter.name.value === 'secrets') {
        secrets = this.testSecrets(value);
        continue;
      }
      if (value !== undefined) {
parameters[parameter.name.value] = value;
}
    }
    const args: Record<string, CompiledExpression> = {};
    const entities = this.checked.types.requests.get(trigger)?.entities;
    for (const argument of trigger.arguments ?? []) {
      // An entity named in the path is loaded before the action runs (docs/adr/0053-http-requests.md).
      if (entities?.has(argument.name.value) !== true) {
        args[argument.name.value] = this.expression(argument.value, frame);
      }
    }
    return {
      action: this.reference(trigger.action),
      source: trigger.source.value,
      parameters,
      ...(subject !== undefined && { subject }),
      ...(secrets !== undefined && { secrets }),
      arguments: args,
      ...(trigger.auth !== undefined && { auth: this.expression(trigger.auth, frame) }),
      assertions: (trigger.assertions ?? []).map((assertion) => ({
        test: this.expression(assertion.test, frame),
        message: this.expression(assertion.message, frame),
      })),
      ...(trigger.endpoint !== undefined && { http: this.http(trigger, trigger.endpoint, frame) }),
      position: this.position(trigger.position),
    };
  }

  /** An `HttpRequest` trigger's settings (docs/adr/0053-http-requests.md). */
  private http(trigger: TriggerDeclaration, endpoint: Endpoint, frame: Frame): CompiledHttp {
    const status = (value: Expression): number => numberOf(this.values.value(value)) ?? 500;
    const action = this.checked.references.get(trigger.action)?.declaration;
    const sendsNothing = action?.type === 'action' && action.returnType.type === 'voidType' && trigger.body === undefined;
    const shape = this.checked.types.requests.get(trigger);
    const usesBody = shape !== undefined && (shape.fields.size > 0 || shape.models.length > 0);
    return {
      method: endpoint.method,
      segments: endpoint.segments.map((segment) =>
        segment.type === 'pathText' ? { text: decodeURIComponent(segment.value) } : { parameter: segment.name.value },
      ),
      trailingSlash: endpoint.trailingSlash === true,
      ...(usesBody && {
        request: {
          fields: [...shape.fields].map(([name, field]) => ({ name, type: this.fromType(field.type), optional: field.optional })),
          models: shape.models.map((model) => this.symbolId(model.symbol)),
        },
      }),
      entities: Object.fromEntries(
        [...(shape?.entities ?? [])].map(([name, { entity, parameter }]) => [name, { entity: this.symbolId(entity.symbol), parameter }]),
      ),
      statusCode: trigger.statusCode === undefined ? (sendsNothing ? 204 : 200) : status(trigger.statusCode),
      ...(trigger.body !== undefined && {
        body: this.expression(trigger.body, frame),
        bodyType: this.fromType(this.checked.types.types.get(trigger.body) ?? { kind: 'unknown' }),
      }),
      // As in a template, each value is converted to text.
      headers: (trigger.responseHeaders?.items ?? []).map((item) => [
        itemName(item) ?? '',
        { type: 'template', parts: [this.expression(item.value, frame)], position: this.position(item.value.position) },
      ]),
      errors: Object.fromEntries((trigger.errors ?? []).map((item) => [this.reference(item.error), status(item.status)])),
    };
  }

  /** The values a test case gives to secrets, by name: every secret in the program with that name has it (docs/adr/0052-running-tests.md#secrets). */
  private testSecrets(value: Value | undefined): Record<string, Value> {
    const secrets: Record<string, Value> = {};
    for (const [name, member] of value?.kind === 'object' ? value.members : []) {
      for (const { module, declaration } of secretsNamed(name, this.checked)) {
        const type = declaration.valueType === undefined ? undefined : this.checkedType(declaration.valueType);
        secrets[this.symbolId({ kind: 'secret', name, module, declaration })] = type === undefined ? member : this.convertValue(member, type.kind === 'secret' ? type.inner : type);
      }
    }
    return secrets;
  }

  /** A test case's subject: the entity its `@entity` names, and its fields as an object of the entity's model. */
  private testSubject(value: Extract<Expression, { type: 'object' }>): CompiledTrigger['subject'] {
    const entityName = value.items.find((item) => item.name.type === 'builtIn' && item.name.name === 'entity')?.value;
    const entity = entityName === undefined ? undefined : this.checked.references.get(entityName as Identifier);
    const declaration = entity?.declaration;
    if (entity === undefined || declaration?.type !== 'entity') {
return undefined;
}
    const modelName = declaration.lines.find((line) => line.type === 'modelsBlock')?.models[0];
    const model = modelName === undefined ? undefined : this.checked.references.get(modelName);
    const fields = this.values.value(value);
    if (fields === undefined || model?.declaration?.type !== 'model') {
return undefined;
}
    return { entity: this.symbolId(entity), fields: this.convertValue(fields, { kind: 'model', symbol: model, declaration: model.declaration }) };
  }

  /**
   * A constant value, given where `type` is expected: a base value given for an enum becomes the
   * enum's member, an object given for a map becomes a map, and one given for a model becomes an
   * object of the model, with its defaults filled in where the compiler can work them out. A value
   * that is already what is expected is given back itself, since it may be another constant's
   * (docs/adr/0054-read-only-values.md#constants).
   */
  private convertValue(value: Value, type: Type): Value {
    switch (type.kind) {
      case 'optional':
        return this.convertValue(value, type.inner);
      case 'enum':
        return type.symbol === undefined || value.kind === 'enum' || baseOf(value) === undefined
          ? value
          : { kind: 'enum', enum: this.symbolId(type.symbol), value: value as BaseValue };
      case 'array':
      case 'set': {
        if (value.kind !== type.kind) {
          return value;
        }
        const elements = value.elements.map((element) => this.convertValue(element, type.element));
        return elements.every((element, index) => element === value.elements[index]) ? value : { kind: type.kind, elements };
      }
      case 'map': {
        if (value.kind !== 'map' && value.kind !== 'object') {
          return value;
        }
        const members = value.members.map(([name, member]): [string, Value] => [name, this.convertValue(member, type.value)]);
        return value.kind === 'map' && members.every(([, member], index) => member === value.members[index]?.[1]) ? value : { kind: 'map', members };
      }
      case 'model':
        return value.kind === 'object' && value.model !== this.symbolId(type.symbol) ? this.modelValue(value, type) : value;
      default:
        return value;
    }
  }

  private modelValue(value: ObjectInstance, { symbol, declaration }: Extract<Type, { kind: 'model' }>): ObjectInstance {
    const given = new Map(value.members);
    const known = new Map<Identifier, Value>();
    for (const field of declaration.fields) {
      const member = given.get(field.name.value);
      if (member !== undefined) {
        known.set(field.name, this.convertValue(member, this.checkedType(field.valueType)));
      }
    }
    for (const index of this.defaultOrder(declaration.fields, 'field')) {
      const field = declaration.fields[index];
      if (field?.defaultValue === undefined || given.has(field.name.value)) {
        continue;
      }
      const defaulted = this.values.value(field.defaultValue, this.checked.locals, known);
      if (defaulted !== undefined) {
        known.set(field.name, this.convertValue(defaulted, this.checkedType(field.valueType)));
      }
    }
    const members: [string, Value][] = [];
    for (const field of declaration.fields) {
      const member = known.get(field.name);
      if (member !== undefined) {
        members.push([field.name.value, member]);
      }
    }
    return { kind: 'object', model: this.symbolId(symbol), members };
  }

  /** A constant's value, with the type it declares. The first constant to hold an object or a collection owns it. */
  private constantValue(constant: ConstDeclaration, value: Value): Value {
    const converted = constant.valueType === undefined ? value : this.convertValue(value, this.checkedType(constant.valueType));
    const own = (held: Value, path: string[]): void => {
      if (baseOf(held) !== undefined || this.owners.has(held)) {
        return;
      }
      this.owners.set(held, { constant, path });
      // A constant expression can only read an object's members, so nothing else inside can be shared.
      if (held.kind === 'object') {
        for (const [name, member] of held.members) {
          own(member, [...path, name]);
        }
      }
    };
    own(converted, []);
    return converted;
  }

  /** A constant's value, as the program holds it, with what belongs to another constant left to that one. */
  private compiledConstant(value: Value, constant: ConstDeclaration): CompiledConstant {
    const owner = this.owners.get(value);
    if (owner !== undefined && owner.constant !== constant) {
      return { kind: 'constant', symbol: this.idOfConstant(owner.constant), path: owner.path };
    }
    const members = (held: [string, Value][]): [string, CompiledConstant][] =>
      held.map(([name, member]) => [name, this.compiledConstant(member, constant)]);
    switch (value.kind) {
      case 'array':
      case 'set':
        return { kind: value.kind, elements: value.elements.map((element) => this.compiledConstant(element, constant)) };
      case 'map':
      case 'object':
        return { ...value, members: members(value.members) };
      default:
        return value;
    }
  }

  private idOfConstant(constant: ConstDeclaration): string {
    for (const module of this.checked.modules.values()) {
      if (module.program?.children.includes(constant) === true) {
        return `${this.moduleId(module.path)}#${constant.name.value}`;
      }
    }
    throw new Error(`The compiler couldn't find the constant ${constant.name.value}.`);
  }

  // ----- Code -----

  private block(statements: Statement[], frame: Frame): CompiledStatement[] {
    return statements.map((statement) => this.statement(statement, frame, false));
  }

  private statement(statement: Statement, frame: Frame, ignored: boolean): CompiledStatement {
    const position = this.position(statement.position);
    switch (statement.type) {
      case 'expressionStatement': {
        const defers = this.checked.types.deferred.get(statement.expression);
        return {
          type: 'expression',
          expression: this.expression(statement.expression, frame),
          ...(defers !== undefined && { defers: defers === 'all' ? defers : defers.map((symbol) => this.symbolId(symbol)) }),
          position,
        };
      }
      case 'assignment':
        if (statement.target.type === 'identifier') {
          return { type: 'let', slot: frame.slot(statement.target), value: this.expression(statement.value, frame), position };
        }
        return { type: 'assign', target: this.target(statement.target, frame), value: this.expression(statement.value, frame), ignored, position };
      case 'delete':
        return { type: 'delete', target: this.target(statement.target, frame), ignored, position };
      case 'ignoredStatement':
        return this.statement(statement.statement, frame, true);
      case 'return': {
        const argument = statement.argument;
        if (argument === undefined) {
return { type: 'return', position };
}
        if (argument.type === 'nothing') {
return { type: 'return', value: { type: 'nothing' }, position };
}
        return { type: 'return', value: this.expression(argument, frame), position };
      }
      case 'raise': {
        const error = this.reference(statement.error);
        if (statement.data !== undefined) {
return { type: 'raise', error, data: this.expression(statement.data, frame), position };
}
        if (statement.arguments === undefined) {
return { type: 'raise', error, position };
}
        // The data's fields, which the interpreter makes into the error's data, filling in defaults.
        const members: [string, CompiledExpression][] = statement.arguments.map((argument) => [
          argument.name?.value ?? (argument.value.type === 'identifier' ? argument.value.value : ''),
          this.expression(argument.value, frame),
        ]);
        return { type: 'raise', error, data: { type: 'object', members, position }, position };
      }
      case 'pass':
        return { type: 'pass', value: this.expression(statement.argument, frame), position };
      case 'assert':
        return {
          type: 'assert',
          test: this.expression(statement.test, frame),
          ...(statement.message !== undefined && { message: this.expression(statement.message, frame) }),
          position,
        };
      case 'break':
        return { type: 'break', position };
      case 'continue':
        return { type: 'continue', position };
      case 'for':
        return {
          type: 'for',
          slot: frame.slot(statement.variable),
          iterable: this.expression(statement.iterable, frame),
          body: this.block(statement.children, frame),
          position,
        };
      case 'while':
        return { type: 'while', test: this.expression(statement.test, frame), body: this.block(statement.children, frame), position };
      case 'if': {
        const [consequent, alternate] = statement.children;
        return {
          type: 'if',
          test: this.expression(statement.test, frame),
          then: this.block(consequent.children, frame),
          ...(alternate !== undefined && {
            else: alternate.type === 'if' ? [this.statement(alternate, frame, false)] : this.block(alternate.children, frame),
          }),
          position,
        };
      }
    }
  }

  private target(target: Extract<Expression, { type: 'member' | 'index' }>, frame: Frame): CompiledTarget {
    const position = this.position(target.position);
    const object = this.expression(target.object, frame);
    if (target.type === 'member') {
      return { type: 'member', object, name: target.property.value, position };
    }
    const held = this.checked.types.types.get(target.object);
    const fields = held === undefined ? undefined : this.checked.types.fieldsOf(held.kind === 'result' ? held.value : held);
    // A literal name works exactly like `.name` (docs/adr/0027-object-shapes.md).
    const name = literalText(target.index);
    if (fields !== undefined && name !== undefined) {
      return { type: 'member', object, name, position };
    }
    return {
      type: 'index',
      object,
      index: this.expression(target.index, frame),
      ...(fields !== undefined && {
        fields: Object.fromEntries([...fields].map(([field, { type, required }]) => [field, { type: this.fromType(type), required }])),
      }),
      position,
    };
  }

  /**
   * An expression, given where `expected` is expected: what the type checker recorded for it, if
   * nothing else is given. Values given for a model, a map, an enum or a collection are shaped
   * by it, and a result used unchecked is unwrapped (docs/adr/0039-compiled-programs.md).
   */
  private expression(expression: Expression, frame: Frame, expected = this.checked.types.expected.get(expression)): CompiledExpression {
    const position = this.position(expression.position);
    const target = expected?.kind === 'optional' ? expected.inner : expected;

    // Object and collection values take their shape from where they are given.
    if (target !== undefined && expression.type === 'object' && (target.kind === 'model' || target.kind === 'map')) {
      const fields = target.kind === 'model' ? this.checked.types.modelFields(target.declaration) : undefined;
      const members = this.members(expression, frame, (name) => {
        if (target.kind === 'map') {
return target.value;
}
        const field = fields?.get(name)?.type;
        return field?.kind === 'optional' ? field.inner : field;
      });
      return target.kind === 'model'
        ? { type: 'construct', model: this.symbolId(target.symbol), value: { type: 'object', members, position }, position }
        : { type: 'map', value: this.fromType(target.value), members, position };
    }
    if (target !== undefined && (expression.type === 'array' || expression.type === 'set') && target.kind === expression.type) {
      return {
        type: expression.type,
        element: this.fromType(target.element),
        elements: expression.elements.map((element) => this.expression(element, frame, target.element)),
        position,
      };
    }

    let node = this.plain(expression, frame);
    const use = this.checked.types.unwrapped.get(expression);
    if (use !== undefined) {
      node = { type: 'unwrap', value: node, ignored: use.ignored, ...(use.unavailable && { unavailable: true }), position };
    }
    if (target === undefined) {
return node;
}

    let from = this.checked.types.types.get(expression);
    if (from?.kind === 'result') {
from = from.value;
}
    if (from?.kind === 'optional') {
from = from.inner;
}
    if (from === undefined) {
return node;
}

    if (target.kind === 'map' && from.kind === 'model') {
      return { type: 'copyToMap', value: node, position };
    }
    // A value of an enum's value type, given for the enum (docs/adr/0013-enums.md).
    if (target.kind === 'enum' && from.kind === 'base') {
      const enumType = this.fromType(target);
      const base = node.type === 'value' && node.value.kind !== 'enum' ? baseOf(node.value) : undefined;
      if (base !== undefined) {
        return enumType.kind === 'named' ? { type: 'value', value: { kind: 'enum', enum: enumType.symbol, value: base }, position } : node;
      }
      return { type: 'toEnum', enum: enumType, value: node, position };
    }
    if (needsShape(from, target)) {
      return { type: 'shape', to: this.fromType(target), value: node, position };
    }
    return node;
  }

  /** An object value's members, each given where its field's type is expected. */
  private members(expression: Extract<Expression, { type: 'object' }>, frame: Frame, expected: (name: string) => Type | undefined): [string, CompiledExpression][] {
    const members: [string, CompiledExpression][] = [];
    for (const item of expression.items) {
      if (item.name.type === 'builtIn') {
continue;
}
      const name = item.name.type === 'identifier' ? item.name.value : this.text(item.name);
      members.push([name, this.expression(item.value, frame, expected(name))]);
    }
    return members;
  }

  /** An expression as it is written, before anything its type decides. */
  private plain(expression: Expression, frame: Frame): CompiledExpression {
    const position = this.position(expression.position);
    const part = requestPart(expression);
    const requestModel = this.checked.types.requestModels.get(expression);
    if (requestModel !== undefined) {
      const body: CompiledExpression = { type: 'requestBody', model: this.symbolId(requestModel), position };
      return part?.name === undefined ? body : { type: 'member', object: body, name: part.name, position };
    }
    // `@request.body["due date"]` reads a field whose name isn't an identifier.
    if (part !== undefined && expression.type === 'index') {
      return { type: 'member', object: this.expression(expression.object, frame), name: part.name ?? part.part, position };
    }
    switch (expression.type) {
      case 'number':
      case 'boolean':
      case 'dateTime':
      case 'duration':
        return { type: 'value', value: this.base(expression), position };
      case 'string':
        if (expression.parts.every((part) => part.type === 'text')) {
return { type: 'value', value: { kind: 'text', value: this.text(expression) }, position };
}
        return {
          type: 'template',
          parts: expression.parts.map((part) => (part.type === 'text' ? part.value : this.expression(part.expression, frame))),
          position,
        };
      case 'identifier':
      case 'qualifiedIdentifier': {
        const local = expression.type === 'identifier' ? this.checked.locals.get(expression) : undefined;
        if (local !== undefined) {
          return local.kind === 'field'
            ? { type: 'field', name: local.declaration.value, position }
            : { type: 'local', slot: frame.slot(local.declaration), position };
        }
        return { type: this.checked.references.get(expression)?.kind === 'secret' ? 'secret' : 'constant', symbol: this.reference(expression), position };
      }
      case 'builtIn':
        return { type: 'builtIn', name: expression.name, position };
      case 'array':
      case 'set': {
        const type = this.checked.types.types.get(expression);
        const element = type?.kind === 'array' || type?.kind === 'set' ? this.fromType(type.element) : { kind: 'nothing' as const };
        return { type: expression.type, element, elements: expression.elements.map((element) => this.expression(element, frame)), position };
      }
      case 'object':
        return { type: 'object', members: this.members(expression, frame, () => undefined), position };
      case 'member': {
        const object = expression.object;
        const enumSymbol = object.type === 'identifier' || object.type === 'qualifiedIdentifier' ? this.checked.references.get(object) : undefined;
        if (enumSymbol?.typeKind === 'enum' && (object.type !== 'identifier' || this.checked.locals.get(object) === undefined)) {
          const value = this.values.value(expression);
          if (value !== undefined) {
return { type: 'value', value, position };
}
        }
        return { type: 'member', object: this.expression(object, frame), name: expression.property.value, position };
      }
      case 'index':
        return { type: 'index', object: this.expression(expression.object, frame), index: this.expression(expression.index, frame), position };
      case 'call':
        return this.call(expression, frame);
      case 'unary':
        return { type: 'unary', operator: expression.operator, argument: this.expression(expression.argument, frame), position };
      case 'binary':
        return { type: 'binary', operator: expression.operator, left: this.expression(expression.left, frame), right: this.expression(expression.right, frame), position };
      case 'instanceOf': {
        const type: CompiledTypeRef = expression.target.type === 'errorType' ? { kind: 'anyError' } : this.typeRef(expression.target);
        return { type: 'instanceOf', value: this.expression(expression.value, frame), target: expression.optional ? { kind: 'optional', inner: type } : type, position };
      }
      case 'canPredicate':
        return {
          type: 'can',
          permission: this.text(expression.permission),
          ...(expression.group !== undefined && { group: this.expression(expression.group, frame) }),
          position,
        };
      case 'isPredicate': {
        const subjectType = expression.subjectType;
        const target =
          subjectType.type === 'builtIn' ? { builtIn: subjectType.name === 'anonymous' ? ('anonymous' as const) : ('defined' as const) } : { entity: this.reference(subjectType) };
        return { type: 'is', target, position };
      }
      case 'rolePredicate':
        return { type: 'hasRole', role: expression.role.value, group: this.expression(expression.group, frame), position };
      case 'pageOf':
      case 'single': {
        const { fieldName, id } = this.storedEntity(expression.entity);
        const query = {
          entity: id,
          ...(expression.where !== undefined && { where: this.condition(expression.where, fieldName, frame) }),
          orderBy: (expression.orderBy ?? []).map(({ field, direction }) => ({ field: fieldName(field.value), direction: direction ?? ('asc' as const) })),
        };
        return expression.type === 'single'
          ? { type: 'single', ...query, position }
          : {
              type: 'pageOf',
              ...query,
              ...(expression.offset !== undefined && { offset: this.expression(expression.offset, frame) }),
              size: this.expression(expression.size, frame),
              position,
            };
      }
      case 'create':
        return {
          type: 'create',
          entity: this.reference(expression.entity),
          fields: (expression.arguments ?? []).map((argument) => [
            argument.name?.value ?? (argument.value.type === 'identifier' ? argument.value.value : ''),
            this.expression(argument.value, frame),
          ]),
          ...(expression.data !== undefined && { data: this.expression(expression.data, frame) }),
          position,
        };
      case 'update':
        return {
          type: 'update',
          entity: this.entityOf(expression.target),
          target: this.expression(expression.target, frame),
          changes: expression.changes === undefined ? [] : this.members(expression.changes, frame, () => undefined),
          position,
        };
      case 'deleteEntity':
        return { type: 'deleteEntity', entity: this.entityOf(expression.target), target: this.expression(expression.target, frame), position };
    }
  }

  /** The symbol ID of the entity that an expression's value is one of. */
  private entityOf(expression: Expression): string {
    let type = this.checked.types.types.get(expression);
    if (type?.kind === 'result') {
      type = type.value;
    }
    if (type?.kind !== 'entity') {
      throw new Error(`The compiler couldn't work out an entity's type at ${this.where(expression.position)}.`);
    }
    return this.symbolId(type.symbol);
  }

  /** An entity named in a query, and how to find its model's name for a field, or its navigation field's own. */
  private storedEntity(name: Name): { id: string; fieldName: (exposed: string) => string } {
    const entity = this.checked.references.get(name)?.declaration;
    const modelName = entity?.type === 'entity' ? entity.lines.find((line) => line.type === 'modelsBlock')?.models[0] : undefined;
    const model = modelName === undefined ? undefined : this.checked.references.get(modelName)?.declaration;
    const exposed =
      entity?.type === 'entity' ? exposedFields(entity, model?.type === 'model' ? model.fields.map((field) => field.name.value) : []) : new Map<string, string>();
    return { id: this.reference(name), fieldName: (field) => exposed.get(field) ?? field };
  }

  /** A `where` clause, as the conditions a data store is given (docs/adr/0050-data-stores.md#finding-entities). */
  private condition(condition: Condition, fieldName: (exposed: string) => string, frame: Frame): CompiledCondition {
    switch (condition.type) {
      case 'conditionGroup':
        return { op: condition.operator, of: condition.conditions.map((inner) => this.condition(inner, fieldName, frame)) };
      case 'negatedCondition':
        return { op: 'not', of: this.condition(condition.condition, fieldName, frame) };
      case 'fieldEmpty':
        return { op: 'empty', field: fieldName(condition.field.value) };
      case 'fieldComparison': {
        const field = fieldName(condition.field.value);
        const value = this.expression(condition.value, frame);
        return condition.operator === 'in' ? { op: 'in', field, values: value } : { op: condition.operator === '==' ? '=' : condition.operator, field, value };
      }
    }
  }

  private call(expression: Extract<Expression, { type: 'call' }>, frame: Frame): CompiledExpression {
    const position = this.position(expression.position);
    const callee = expression.callee;
    const symbol = callee.type === 'identifier' || callee.type === 'qualifiedIdentifier' ? this.checked.references.get(callee) : undefined;
    if (symbol === undefined) {
throw new Error(`The compiler couldn't resolve a call at ${this.where(expression.position)}.`);
}
    const action = symbol.declaration;
    if (action?.type !== 'action') {
      return {
        type: 'callStandard',
        action: this.symbolId(symbol),
        arguments: expression.arguments.map((argument) => ({
          ...(argument.name !== undefined && { name: argument.name.value }),
          value: this.expression(argument.value, frame),
        })),
        position,
      };
    }
    // Each parameter's argument, in order, matched as the type checker matched them (docs/adr/0020-action-parameters.md).
    const required = action.parameters.filter((parameter) => !parameter.optional);
    const byParameter = new Map<string, Expression>();
    for (const argument of expression.arguments) {
      const name =
        argument.name?.value ??
        (argument.value.type === 'identifier' && action.parameters.some((parameter) => parameter.name.value === (argument.value as Identifier).value)
          ? argument.value.value
          : expression.arguments.length === 1 && required.length === 1
            ? required[0]?.name.value
            : undefined);
      if (name !== undefined) {
byParameter.set(name, argument.value);
}
    }
    return {
      type: 'call',
      action: this.symbolId(symbol),
      arguments: action.parameters.map((parameter) => {
        const argument = byParameter.get(parameter.name.value);
        return argument === undefined ? { type: 'omitted' as const } : this.expression(argument, frame);
      }),
      position,
    };
  }
}

/** An inline enum's value, from the key the type checker gives it, such as `TEXT:paid`. */
function baseFromKey(key: string): BaseValue {
  const at = key.indexOf(':');
  const kind = key.slice(0, at);
  const value = key.slice(at + 1);
  switch (kind) {
    case 'NUMBER':
      return { kind: 'number', value: Number(value) };
    case 'BOOLEAN':
      return { kind: 'boolean', value: value === 'true' };
    case 'DATE_TIME':
      return { kind: 'dateTime', value: Number(value) };
    case 'DURATION':
      return { kind: 'duration', value: Number(value) };
    default:
      return { kind: 'text', value };
  }
}

/** Call `visit` on every node in an expression. */
function walk(node: unknown, visit: (node: { type: string }) => void): void {
  if (typeof node !== 'object' || node === null) {
return;
}
  if (Array.isArray(node)) {
    for (const child of node) {
walk(child, visit);
}
    return;
  }
  const typed = node as { type?: unknown };
  if (typeof typed.type === 'string') {
visit(node as { type: string });
}
  for (const [key, value] of Object.entries(node)) {
if (key !== 'position') {
walk(value, visit);
}
}
}

