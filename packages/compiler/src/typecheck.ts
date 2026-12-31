import type {
  ActionDeclaration,
  Argument,
  Cardinality,
  Condition,
  ConstDeclaration,
  CreateExpression,
  DataExpression,
  EntityDeclaration,
  ErrorDeclaration,
  Expression,
  Field,
  FieldComparison,
  Identifier,
  ModelDeclaration,
  Name,
  NamedValue,
  ObjectItem,
  ObjectValue,
  PageQuery,
  SingleQuery,
  Statement,
  TriggerDeclaration,
  UpdateExpression,
  Value,
} from "@dancrumb/cant-shared";
import { baseOf, toText } from "@dancrumb/cant-shared";
import type { Position } from "unist";
import type { Locals } from "./bodies.ts";
import { error, type Diagnostic } from "./diagnostic.ts";
import { ConstantValues } from "./evaluate.ts";
import { hasAffinity } from "./dataStores.ts";
import { exposedFields, isSingle, type NavigationField } from "./entities.ts";
import { HTTP_SOURCE, itemName, literalText, numberOf, requestPart } from "./http.ts";
import type { LoadedProgram, Module, ModuleSymbol } from "./modules.ts";
import type { References } from "./resolve.ts";
import { secretsNamed, unreadablePart } from "./secrets.ts";
import {
  BOOLEAN,
  constantKey,
  createAssignable,
  DATE_TIME,
  describe,
  DURATION,
  fieldType,
  holdsStream,
  isBase,
  isFresh,
  isSecret,
  NOTHING,
  NUMBER,
  optional,
  sameSymbol,
  substitute,
  TEXT,
  typeOf,
  typeOfSymbol,
  type TypeBindings,
  UNCHECKED,
  UNKNOWN,
  valueKey,
  asCopied,
  asFresh,
  asHeld,
  asReadonly,
  holderOf,
  holdsReadonly,
  isReadonly,
  VOID,
  type Assignable,
  type AssignOptions,
  type EntityType,
  type EnumValue,
  type ModelFields,
  type Type,
} from "./types.ts";

/** What the type checker needs from the earlier passes. */
export interface ResolvedProgram extends LoadedProgram {
  references: References;
  locals: Locals;
  navigation: Map<string, Map<string, NavigationField>>;
}

/** An expression's type, and its value as an enum value key when the compiler knows it. */
interface Typed {
  type: Type;
  literal?: EnumValue;
}

/**
 * What a name is known to be at a point in a body, after narrowing: keyed by the identifier that
 * declares a local, or by `@name` for a built-in value (docs/adr/0016-handling-optional-values.md).
 */
type Facts = ReadonlyMap<Identifier | string, Type>;

const NO_FACTS: Facts = new Map();

const extend = (facts: Facts, more: Facts): Facts =>
  more.size === 0 ? facts : new Map([...facts, ...more]);

const symbolKey = (symbol: ModuleSymbol): string =>
  `${symbol.module}::${symbol.name}`;

/** A built-in error, in `cant::Errors` (docs/adr/0023-error-handling.md). */
const builtInError = (name: string): ModuleSymbol => ({
  kind: "type",
  typeKind: "error",
  name,
  module: "cant::Errors",
});

/** A result that holds a value of `value`, or one of `errors`. With no errors, it is just the value. */
const result = (
  value: Type,
  errors: readonly ModuleSymbol[],
  anyError = false,
): Type =>
  errors.length === 0 && !anyError
    ? value
    : { kind: "result", value, errors, anyError };

const COPY_HINT = "`Collections::copy` gives a copy that can be changed.";
const NESTED_HINT =
  "Something `readonly` could be put in it, and then changed by whatever else holds it. Pass a copy, which `Collections::copy` gives.";

/** Why a value that something else holds can't be used as `expected` (docs/adr/0055-collections-of-wider-types.md). */
function heldHint(found: Type, expected: Type): string {
  if (holdsReadonly(expected) && !holdsReadonly(found)) {
    return NESTED_HINT;
  }
  const inner = (type: Type): Type | undefined =>
    type.kind === "array" || type.kind === "set"
      ? type.element
      : type.kind === "map"
        ? type.value
        : undefined;
  const plain = expected.kind === "optional" ? expected.inner : expected;
  const element = inner(found.kind === "optional" ? found.inner : found);
  const why =
    element === undefined || inner(plain) === undefined
      ? "Something that doesn't fit its type could be put in it."
      : `A value that isn't ${describe(element)} could be put in it.`;
  return `${why} Take it as ${describe(asReadonly(plain))}, or give a copy, made with \`Collections::copy\`.`;
}

/** The type of what is read out of a value: `readonly`, if the value is (docs/adr/0054-read-only-values.md#how-far-it-goes). */
const readFrom = (holder: Type, type: Type): Type =>
  isReadonly(holder) ? asReadonly(type) : type;

/** A result the program ignores, which it can use without checking, and panics if it holds an error. */
const asIgnored = (type: Type): Type =>
  type.kind === "result" ? { ...type, ignored: true } : type;

/** A result held in an identifier, which must be handled before the action ends. */
interface HeldResult {
  name: Identifier;
  errors: readonly ModuleSymbol[];
  anyError: boolean;
  /** Whether it was used, passed, ignored or checked with `instanceOf ERROR`. */
  handled: boolean;
  /** The errors `instanceOf` has checked it for. */
  checked: Set<string>;
}

/**
 * Check the types of every expression and statement in a program (docs/adr/0012-base-types.md
 * and the ADRs that build on it), and report what doesn't fit:
 *
 * - operators given operands they don't take (docs/adr/0019-operators.md, 0026);
 * - conditions that aren't `BOOLEAN`, and messages that aren't `TEXT`;
 * - values given where they don't fit: arguments, returns, assignments, defaults and constants,
 *   including enum compatibility (docs/adr/0013-enums.md) and object values matched against
 *   models (docs/adr/0027-object-shapes.md);
 * - fields and members a value doesn't have;
 * - optionals used before they are checked, and `isEmpty` and `orElse` on values that aren't
 *   optional, with narrowing by `isEmpty`, `instanceOf` and `@subject is`, through `!`, `and`,
 *   `or`, early returns and `assert` (docs/adr/0014-optionals.md, 0016, 0033, 0010);
 * - values that can't be interpolated into text (docs/adr/0011-converting-values-to-text.md);
 * - actions that can end without returning a value;
 * - error handling (docs/adr/0023-error-handling.md): `raises` clauses, results that are never
 *   handled, unchecked results used whose errors are neither listed nor ignored, errors raised or
 *   passed that the action doesn't declare, `raise` data, errors from `/` and `%` and from statements, and the types of
 *   `@result` and `@error`;
 * - operations on stored entities (docs/adr/0051-storing-and-finding-entities.md): the fields
 *   they name, the values given for them, and the errors they can give.
 */
/**
 * What the type checker found about expressions, which the compiler needs to make the runtime
 * behaviour that depends on types explicit (docs/adr/0039-compiled-programs.md).
 */
/** How a result is used unchecked. */
export interface Use {
  ignored: boolean;
  /** Whether an error means that a model field's default can't be worked out (docs/adr/0027-object-shapes.md). */
  unavailable?: true;
}

/** What an `HttpRequest` trigger's arguments need from the request (docs/adr/0053-http-requests.md). */
export interface RequestShape {
  /** The body's fields that are arguments on their own. */
  fields: Map<string, { type: Type; optional: boolean }>;
  /** The models that arguments need the whole body to fit. */
  models: Extract<Type, { kind: "model" }>[];
  /** The arguments that are entities, by parameter name, with the path parameter that holds each one's `@id`. */
  entities: Map<string, { entity: EntityType; parameter: string }>;
  /** The types of the arguments that are the whole body, or an entity. */
  arguments: Map<Expression, Type>;
}

export interface TypeRecord {
  /** Each expression's type, without using a result it may give. */
  types: Map<Expression, Type>;
  /** The type each expression's value must fit, where one is expected. */
  expected: Map<Expression, Type>;
  /**
   * The expressions whose result is used unchecked. If it holds an error, that ends the action
   * with the error, or panics if it is ignored.
   */
  unwrapped: Map<Expression, Use>;
  /** The errors that a call on its own line ends the action with, if it gives one. */
  deferred: Map<Expression, readonly ModuleSymbol[] | "all">;
  requests: Map<TriggerDeclaration, RequestShape>;
  /** The expressions that read the request's body as a model: all of it, or a field of that model. */
  requestModels: Map<Expression, ModuleSymbol>;
  /** The fields of named models, as the type checker reads them. */
  modelFields: ModelFields;
  /** The fields of an object or an entity, and which can't be cleared, or `undefined` for any other type. */
  fieldsOf: (type: Type) => ReadonlyMap<string, { type: Type; required: boolean }> | undefined;
}

export function checkTypes(program: ResolvedProgram): {
  diagnostics: Diagnostic[];
  record: TypeRecord;
} {
  const diagnostics: Diagnostic[] = [];
  const shared = new SharedTypes(program);
  const checkers = [...program.modules.values()].map(
    (module) =>
      new TypeChecker(module, program, shared, (diagnostic) => {
        diagnostics.push({ ...diagnostic, file: module.path });
      }),
  );
  // Defaults first, since whether a `create` can fail depends on whether its model's defaults can.
  for (const checker of checkers) {
    checker.runDefaults();
  }
  for (const checker of checkers) {
    checker.run();
  }
  return {
    diagnostics,
    record: {
      types: shared.types,
      expected: shared.expected,
      unwrapped: shared.unwrapped,
      deferred: shared.deferred,
      requests: shared.requests,
      requestModels: shared.requestModels,
      modelFields: shared.modelFields,
      fieldsOf: shared.fieldsOf,
    },
  };
}

/** What every module's checker shares: field types, and the types of constants. */
class SharedTypes {
  readonly assignable: Assignable;
  readonly constants = new Map<ConstDeclaration, Type>();
  readonly working = new Set<ConstDeclaration>();
  readonly types = new Map<Expression, Type>();
  readonly expected = new Map<Expression, Type>();
  readonly unwrapped = new Map<Expression, Use>();
  readonly deferred = new Map<
    Expression,
    readonly ModuleSymbol[] | "all"
  >();
  readonly requests = new Map<TriggerDeclaration, RequestShape>();
  readonly requestModels = new Map<Expression, ModuleSymbol>();
  /** The values of constant expressions, from the evaluator the interpreter shares. */
  readonly constantValues: ConstantValues;
  private readonly program: ResolvedProgram;
  private readonly models = new Map<
    ModelDeclaration,
    ReadonlyMap<string, { type: Type; required: boolean }>
  >();
  private readonly entities = new Map<
    EntityDeclaration,
    ReadonlyMap<string, Type>
  >();
  private readonly dataModels = new Map<ErrorDeclaration, ModelDeclaration>();

  constructor(program: ResolvedProgram) {
    this.program = program;
    this.assignable = createAssignable(this.modelFields);
    this.constantValues = new ConstantValues(program.references);
  }

  readonly modelFields: ModelFields = (model) => {
    let fields = this.models.get(model);
    if (fields === undefined) {
      fields = new Map(
        model.fields.map((field) => [
          field.name.value,
          {
            type: fieldType(field, this.program.references),
            required: !field.optional,
          },
        ]),
      );
      this.models.set(model, fields);
    }
    return fields;
  };

  /**
   * The fields of an object or an entity. One is `required` if it can't be cleared: it isn't
   * optional, and has no default to be set back to (docs/adr/0027-object-shapes.md#fixed-fields).
   */
  readonly fieldsOf = (
    type: Type,
  ): ReadonlyMap<string, { type: Type; required: boolean }> | undefined => {
    switch (type.kind) {
      case "model":
        return this.modelFields(type.declaration);
      case "anonymous":
        return new Map(
          [...type.fields].map(([name, field]) => [
            name,
            { type: field, required: field.kind !== "optional" },
          ]),
        );
      case "entity":
        return new Map(
          [...this.entityFields(type.symbol, type.declaration)].map(
            ([name, field]) => [
              name,
              {
                type: field,
                required:
                  field.kind !== "optional" &&
                  !this.entityFieldHasDefault(type.declaration, name),
              },
            ],
          ),
        );
      default:
        return undefined;
    }
  };

  /** The model an entity is made of (docs/adr/0022-entities.md). */
  modelOf(entity: EntityDeclaration): ModelDeclaration | undefined {
    const name = entity.lines.find((line) => line.type === "modelsBlock")
      ?.models[0];
    const model =
      name === undefined
        ? undefined
        : this.program.references.get(name)?.declaration;
    return model?.type === "model" ? model : undefined;
  }

  /**
   * An error's `data` model, as a model declaration: its named model, or one made from its
   * anonymous fields, so both are matched the same way (docs/adr/0023-error-handling.md).
   */
  dataModelOf(declaration: ErrorDeclaration): ModelDeclaration | undefined {
    const data = declaration.data;
    if (data === undefined) {
      return undefined;
    }
    if (!Array.isArray(data)) {
      const model = this.program.references.get(data)?.declaration;
      return model?.type === "model" ? model : undefined;
    }
    let model = this.dataModels.get(declaration);
    if (model === undefined) {
      model = {
        type: "model",
        name: declaration.name,
        fields: data,
        position: declaration.position,
      };
      this.dataModels.set(declaration, model);
    }
    return model;
  }

  /**
   * The fields an entity exposes, by the names it exposes them under, and its navigation fields
   * (docs/adr/0022-entities.md, 0035). Hidden fields aren't part of its type.
   */
  entityFields(
    symbol: ModuleSymbol,
    entity: EntityDeclaration,
  ): ReadonlyMap<string, Type> {
    let fields = this.entities.get(entity);
    if (fields !== undefined) {
      return fields;
    }
    const model = this.modelOf(entity);
    const modelFields =
      model === undefined
        ? new Map<string, { type: Type; required: boolean }>()
        : this.modelFields(model);
    const exposed = new Map<string, Type>();
    for (const [name, field] of exposedFields(entity, [
      ...modelFields.keys(),
    ])) {
      const type = modelFields.get(field)?.type;
      if (type !== undefined) {
        exposed.set(name, type);
      }
    }
    for (const [name, navigation] of this.navigationOf(symbol)) {
      const far = typeOfSymbol(navigation.far);
      exposed.set(
        name,
        navigation.farCardinality === "1"
          ? far
          : navigation.farCardinality === "0..1"
            ? optional(far)
            : { kind: "set", element: far },
      );
    }
    fields = exposed;
    this.entities.set(entity, fields);
    return fields;
  }

  navigationOf(symbol: ModuleSymbol): ReadonlyMap<string, NavigationField> {
    return (
      this.program.navigation.get(symbolKey(symbol)) ??
      new Map<string, NavigationField>()
    );
  }

  /**
   * Whether working out the defaults of the fields that aren't given can fail, because one uses
   * a result that may hold an error without ignoring it (docs/adr/0027-object-shapes.md).
   */
  defaultsCanFail(
    model: ModelDeclaration,
    given: ReadonlySet<string>,
    seen: ReadonlySet<ModelDeclaration> = new Set(),
  ): boolean {
    const inside = new Set([...seen, model]);
    const fails = (node: unknown): boolean => {
      if (typeof node !== "object" || node === null) {
        return false;
      }
      if (this.unwrapped.get(node as Expression)?.unavailable === true) {
        return true;
      }
      // An object given for a model is made with that model's own defaults.
      const type = this.expected.get(node as Expression);
      const { items } = node as { items?: ObjectItem[] };
      if (
        items !== undefined &&
        type?.kind === "model" &&
        !seen.has(type.declaration) &&
        this.defaultsCanFail(
          type.declaration,
          new Set(
            items.flatMap(({ name }) =>
              name.type === "builtIn"
                ? []
                : [name.type === "string" ? textOf(name) : name.value],
            ),
          ),
          inside,
        )
      ) {
        return true;
      }
      return Object.entries(node).some(
        ([key, value]) =>
          key !== "position" &&
          (Array.isArray(value) ? value.some(fails) : fails(value)),
      );
    };
    return model.fields.some(
      (field) => !given.has(field.name.value) && fails(field.defaultValue),
    );
  }

  /** Whether an entity's field, as exposed, has a default in its model, so `delete` resets it. */
  entityFieldHasDefault(entity: EntityDeclaration, name: string): boolean {
    const model = this.modelOf(entity);
    if (model === undefined) {
      return false;
    }
    const expose = entity.lines
      .filter((line) => line.type === "exposeBlock")
      .flatMap((line) => line.items);
    const renamed = expose.find(
      (item) => item.type === "exposedField" && item.as?.value === name,
    );
    const fieldName =
      renamed?.type === "exposedField" ? renamed.field.value : name;
    return model.fields.some(
      (field) =>
        field.name.value === fieldName && field.defaultValue !== undefined,
    );
  }
}

class TypeChecker {
  private readonly module: Module;
  private readonly references: References;
  private readonly locals: Locals;
  private readonly shared: SharedTypes;
  private readonly report: (diagnostic: Diagnostic) => void;
  private readonly program: ResolvedProgram;
  /** What `runDefaults` found in each model and error, until `run` reports it. */
  private readonly defaultProblems = new Map<object, Diagnostic[]>();
  private collecting: Diagnostic[] | undefined;
  /** The declared type of each local: parameters, assigned identifiers, loop variables and fields. */
  private readonly bindings = new Map<Identifier, Type>();
  /** The `NUMBER` value of each local the compiler knows, for constant divisors (docs/adr/0023-error-handling.md). */
  private readonly localValues = new Map<Identifier, Value>();
  /** The results held in identifiers, which must be handled. */
  private readonly held = new Map<Identifier, HeldResult>();
  /**
   * Whether an unchecked result can be used freely: in a test case's assertions, and in a model
   * field's default, which have no `raises` clause (docs/adr/0023-error-handling.md).
   */
  private lenient = false;
  /** Whether a model field's default is being checked. */
  private inDefault = false;
  /** The action being checked, for its return type and `raises` clause. */
  private action: ActionDeclaration | undefined;
  /** The trigger being checked, for `@result` and `@error`. */
  private trigger: TriggerDeclaration | undefined;
  /** Whether a reply is being checked, which is only made from a value the action returned (docs/adr/0053-http-requests.md). */
  private replying = false;

  constructor(
    module: Module,
    program: ResolvedProgram,
    shared: SharedTypes,
    report: (diagnostic: Diagnostic) => void,
  ) {
    this.module = module;
    this.program = program;
    this.references = program.references;
    this.locals = program.locals;
    this.shared = shared;
    this.report = (diagnostic) => {
      if (this.collecting === undefined) {
        report(diagnostic);
      } else {
        this.collecting.push(diagnostic);
      }
    };
  }

  private assignable(from: Type, to: Type, options?: AssignOptions): boolean {
    return this.shared.assignable(from, to, options);
  }

  /** Check the defaults of the fields of models, and of errors' data. `run` reports their problems, in order. */
  runDefaults(): void {
    for (const declaration of this.module.program?.children ?? []) {
      const fields =
        declaration.type === "model"
          ? declaration.fields
          : declaration.type === "errorDeclaration"
            ? declaration.data
            : undefined;
      if (Array.isArray(fields)) {
        const found: Diagnostic[] = [];
        this.defaultProblems.set(declaration, found);
        this.collecting = found;
        this.checkFields(fields);
        this.collecting = undefined;
      }
    }
  }

  run(): void {
    for (const declaration of this.module.program?.children ?? []) {
      switch (declaration.type) {
        case "action":
          this.checkAction(declaration);
          break;
        case "const":
          this.constantType(declaration);
          break;
        case "model":
        case "errorDeclaration":
          this.defaultProblems.get(declaration)?.forEach(this.report);
          break;
        case "dataStore":
          for (const parameter of declaration.parameters ?? []) {
            this.checkStoreParameter(parameter);
          }
          break;
        case "trigger":
          this.checkTrigger(declaration);
          break;
        default:
          break;
      }
    }
  }

  // ----- Declarations -----

  private checkAction(action: ActionDeclaration): void {
    this.action = action;
    this.held.clear();
    this.checkRaises(action);
    for (const parameter of action.parameters) {
      const type = typeOf(parameter.valueType, this.references);
      // A parameter with a default always has a value inside the action (docs/adr/0014-optionals.md).
      this.bindings.set(
        parameter.name,
        parameter.optional && parameter.defaultValue === undefined
          ? optional(type)
          : type,
      );
    }
    for (const parameter of action.parameters) {
      if (parameter.defaultValue === undefined) {
        continue;
      }
      this.expectValue(
        parameter.defaultValue,
        typeOf(parameter.valueType, this.references),
        NO_FACTS,
        "The default",
        true,
      );
    }
    const { terminates } = this.block(action.children, NO_FACTS);
    if (
      action.native === undefined &&
      action.returnType.type !== "voidType" &&
      !terminates
    ) {
      this.report(
        error(
          "missing-return",
          `${action.name.value} returns ${describe(this.returnType(action))}, but its body can end without returning one.`,
          action.name.position,
        ),
      );
    }
    this.reportUnhandled();
    this.action = undefined;
  }

  /** A data store's parameter can reveal a secret, but not pass one on as it is (docs/adr/0050-data-stores.md). */
  private checkStoreParameter({ name, value }: NamedValue): void {
    const { type } = this.value(value, NO_FACTS);
    if (type.kind === "optional") {
      this.uncheckedOptional(type, value.position);
    } else if (isSecret(type)) {
      this.report(
        error(
          "exposed-secret",
          `A data store is given a secret's value, so ${name.value} must \`reveal\` it.`,
          value.position,
        ),
      );
    }
  }

  /** An error can be listed once, and a native action can't list `@all` (docs/adr/0023-error-handling.md, 0036). */
  private checkRaises(action: ActionDeclaration): void {
    const seen = new Map<string, Name>();
    let all = false;
    for (const name of action.raises) {
      if (name.type === "builtIn") {
        if (all) {
          this.report(
            error("duplicate-error", "`@all` is listed twice.", name.position),
          );
        }
        all = true;
        if (action.native !== undefined) {
          this.report(
            error(
              "native-all",
              "A native action must name each error it raises, so it can't list `@all`.",
              name.position,
            ),
          );
        }
        continue;
      }
      const symbol = this.references.get(name);
      if (symbol === undefined) {
        continue;
      }
      const earlier = seen.get(symbolKey(symbol));
      if (earlier !== undefined) {
        this.report(
          error(
            "duplicate-error",
            `${symbol.name} is already listed, on line ${String(earlier.position.start.line)}. An error can be listed once.`,
            name.position,
          ),
        );
      }
      seen.set(symbolKey(symbol), name);
    }
  }

  private returnType(action: ActionDeclaration): Type {
    if (action.returnType.type === "voidType") {
      return VOID;
    }
    const type = typeOf(action.returnType, this.references);
    return action.optional ? optional(type) : type;
  }

  /** What calling an action gives: its value, or one of the errors in its `raises` clause. */
  private actionResult(
    action: ActionDeclaration,
    extra: readonly ModuleSymbol[] = [],
    bindings?: TypeBindings,
  ): Type {
    const errors: ModuleSymbol[] = [...extra];
    let anyError = false;
    for (const name of action.raises) {
      if (name.type === "builtIn") {
        anyError = true;
        continue;
      }
      const symbol = this.references.get(name);
      if (
        symbol !== undefined &&
        !errors.some((other) => sameSymbol(other, symbol))
      ) {
        errors.push(symbol);
      }
    }
    const returned = this.returnType(action);
    return result(
      bindings === undefined
        ? returned
        : asHeld(substitute(returned, bindings)),
      errors,
      anyError,
    );
  }

  private checkFields(fields: Field[]): void {
    for (const field of fields) {
      this.bindings.set(field.name, fieldType(field, this.references));
    }
    this.lenient = true;
    this.inDefault = true;
    for (const field of fields) {
      if (field.defaultValue === undefined) {
        continue;
      }
      this.expectValue(
        field.defaultValue,
        typeOf(field.valueType, this.references),
        NO_FACTS,
        "The default",
        false,
      );
    }
    this.lenient = false;
    this.inDefault = false;
  }

  /** A constant's type: the one it declares, or its value's (docs/adr/0034-top-level-constants.md). */
  private constantType(constant: ConstDeclaration): Type {
    const known = this.shared.constants.get(constant);
    if (known !== undefined) {
      return known;
    }
    if (this.shared.working.has(constant)) {
      this.report(
        error(
          "constant-cycle",
          `${constant.name.value}'s value depends on itself.`,
          constant.name.position,
        ),
      );
      return UNCHECKED;
    }
    this.shared.working.add(constant);
    // A constant can be reached from the body that uses it, whose `raises` clause doesn't cover it.
    const { action, ignoring, lenient, inDefault } = this;
    this.action = undefined;
    this.ignoring = false;
    this.lenient = false;
    this.inDefault = false;
    let type: Type;
    if (constant.valueType === undefined) {
      type = this.value(constant.value, NO_FACTS).type;
      if (type.kind === "optional") {
        this.report(
          error(
            "not-constant",
            `${constant.name.value}'s value must be a constant expression. Reading from a collection is not, since what it asks for might not be there.`,
            constant.value.position,
          ),
        );
        type = UNCHECKED;
      }
    } else {
      type = typeOf(constant.valueType, this.references);
      this.expectConstant(
        constant.value,
        asReadonly(type),
        `${constant.name.value}'s value`,
      );
    }
    // Every use gives the same value, so nothing can change it (docs/adr/0054-read-only-values.md#constants).
    type = asReadonly(type);
    this.action = action;
    this.ignoring = ignoring;
    this.lenient = lenient;
    this.inDefault = inDefault;
    this.shared.working.delete(constant);
    this.shared.constants.set(constant, type);
    return type;
  }

  private checkTrigger(trigger: TriggerDeclaration): void {
    this.trigger = trigger;
    const action = this.references.get(trigger.action)?.declaration;
    const facts = NO_FACTS;

    if (trigger.source.value === "TestCase") {
      this.checkTestCaseParameters(trigger.parameters ?? []);
    } else {
      for (const parameter of trigger.parameters ?? []) {
        this.value(parameter.value, facts);
      }
    }

    // A `Start` trigger's action gives the program's exit code (docs/adr/0048-exit-codes.md).
    if (trigger.source.value === "Start" && action?.type === "action") {
      const returned = this.returnType(action);
      if (returned.kind !== "void" && !this.assignable(returned, NUMBER)) {
        this.report(
          error(
            "start-return-type",
            `A \`Start\` trigger's action must return NUMBER, as the program's exit code, or VOID, but ${action.name.value} returns ${describe(returned)}.`,
            trigger.action.position,
          ),
        );
      }
    }

    if (trigger.source.value === HTTP_SOURCE) {
      this.shared.requests.set(
        trigger,
        this.requestShape(
          trigger,
          action?.type === "action" ? action : undefined,
        ),
      );
    }

    if (trigger.auth !== undefined) {
      this.condition(trigger.auth, facts, "An `auth` rule");
    }

    for (const argument of trigger.arguments ?? []) {
      const parameter =
        action?.type === "action"
          ? action.parameters.find(
              (candidate) => candidate.name.value === argument.name.value,
            )
          : undefined;
      if (parameter === undefined) {
        this.value(argument.value, facts);
        continue;
      }
      this.argument(
        argument.value,
        parameter.valueType,
        parameter.optional,
        facts,
        argument.name.value,
      );
    }

    for (const status of [
      trigger.statusCode,
      ...(trigger.errors ?? []).map((item) => item.status),
    ]) {
      if (status !== undefined) {
        this.expectValue(status, NUMBER, facts, "A status", false);
      }
    }
    if (trigger.source.value === HTTP_SOURCE) {
      this.checkReply(trigger, action?.type === "action" ? action : undefined);
    }

    this.lenient = true;
    let asserted = facts;
    for (const assertion of trigger.assertions ?? []) {
      this.condition(assertion.test, asserted, "An assertion");
      this.expectText(assertion.message, asserted, "An assertion's message");
      // Each assertion is only reached when those before it held (docs/adr/0037-test-case-trigger-source.md).
      asserted = extend(asserted, this.narrow(assertion.test, true, asserted));
    }
    this.lenient = false;
    this.trigger = undefined;
  }

  /**
   * Work out what an `HttpRequest` trigger's arguments need from the request, before anything that
   * uses it is checked (docs/adr/0053-http-requests.md#the-requests-body).
   */
  private requestShape(
    trigger: TriggerDeclaration,
    action: ActionDeclaration | undefined,
  ): RequestShape {
    const shape: RequestShape = {
      fields: new Map(),
      models: [],
      entities: new Map(),
      arguments: new Map(),
    };
    // The type each of the body's fields must have, from every argument so far.
    const settled = new Map<string, Type>();
    /** Whether a field can have a type. One that already has another is reported. */
    const settle = (name: string, found: Type, position: Position): boolean => {
      const type = asCopied(found);
      const earlier = settled.get(name);
      if (
        earlier !== undefined &&
        !(this.assignable(type, earlier) && this.assignable(earlier, type))
      ) {
        this.report(
          error(
            "request-field-conflict",
            `This needs the body's ${name} to be ${describe(type)}, but an earlier argument needs it to be ${describe(earlier)}.`,
            position,
          ),
        );
        return false;
      }
      settled.set(name, earlier ?? type);
      return true;
    };

    for (const { name: argument, value } of trigger.arguments ?? []) {
      const part = requestPart(value);
      if (part === undefined) {
        continue;
      }
      const parameter = action?.parameters.find(
        (candidate) => candidate.name.value === argument.value,
      );
      // A value read from a request is a new one, whether or not the parameter is `readonly`.
      const type =
        parameter === undefined
          ? UNCHECKED
          : asCopied(typeOf(parameter.valueType, this.references));

      if (part.part === "path" && part.name !== undefined) {
        if (type.kind === "entity") {
          shape.entities.set(argument.value, {
            entity: type,
            parameter: part.name,
          });
          shape.arguments.set(value, type);
          if (!hasAffinity(type.declaration)) {
            this.report(
              error(
                "no-affinity",
                `${type.symbol.name} isn't stored anywhere, so it can't be found from the path. Give it an \`affinity\` with a data store.`,
                value.position,
              ),
            );
          }
        }
        continue;
      }
      if (part.part !== "body") {
        continue;
      }

      const whole = part.name === undefined;
      const unreadable =
        parameter === undefined
          ? undefined
          : unreadablePart(parameter.valueType, this.references);
      const problem =
        unreadable !== undefined
          ? unreadable === ""
            ? `${argument.value} is ${describe(type)}, which can't be read from JSON, so the request's body can't give it.`
            : `${argument.value} is ${describe(type)}, whose field ${unreadable.replace(/^\./, "")} has a type that can't be read from JSON, so the request's body can't give it.`
          : whole && type.kind !== "model" && type.kind !== "unchecked"
            ? `Only a parameter whose type is a model can be given the whole body, but ${argument.value} is ${describe(type)}. Give it one of the body's fields, as in \`@request.body.${argument.value}\`.`
            : undefined;
      if (problem !== undefined) {
        this.report(error("request-body-type", problem, value.position));
      }
      const usable = problem === undefined ? type : UNCHECKED;

      if (part.name !== undefined) {
        const optionally = parameter?.optional === true;
        if (settle(part.name, usable, value.position)) {
          const earlier = shape.fields.get(part.name);
          // The body can only leave a field out if every argument can.
          shape.fields.set(part.name, {
            type: earlier?.type ?? usable,
            optional: optionally && earlier?.optional !== false,
          });
        } else {
          shape.arguments.set(value, UNCHECKED);
        }
        continue;
      }
      shape.arguments.set(value, usable);
      if (usable.kind === "model") {
        for (const [name, field] of this.shared.modelFields(
          usable.declaration,
        )) {
          settle(
            name,
            field.type.kind === "optional" ? field.type.inner : field.type,
            value.position,
          );
        }
        if (
          !shape.models.some((model) => sameSymbol(model.symbol, usable.symbol))
        ) {
          shape.models.push(usable);
        }
        this.shared.requestModels.set(value, usable.symbol);
      }
    }
    return shape;
  }

  /**
   * The type of a part of `@request`, or `undefined` for an expression that isn't one
   * (docs/adr/0024-built-in-values.md, docs/adr/0053-http-requests.md).
   */
  private requestType(expression: Expression): Type | undefined {
    const found = requestPart(expression);
    if (found === undefined) {
      return undefined;
    }
    // Outside an `HttpRequest` trigger, @request has already been reported as misplaced.
    const shape =
      this.trigger === undefined
        ? undefined
        : this.shared.requests.get(this.trigger);
    if (this.trigger === undefined || shape === undefined) {
      return UNCHECKED;
    }
    const problem = (
      code: string,
      message: string,
      position = found.position,
    ): Type => {
      this.report(error(code, message, position));
      return UNCHECKED;
    };
    const { part, name } = found;
    switch (part) {
      case "path": {
        const { endpoint } = this.trigger;
        // A trigger with no endpoint has already been reported.
        if (endpoint === undefined) {
          return UNCHECKED;
        }
        const names = endpoint.segments.flatMap((segment) =>
          segment.type === "pathParameter" ? [segment.name.value] : [],
        );
        if (name === undefined) {
          return {
            kind: "anonymous",
            fields: new Map(names.map((parameter) => [parameter, TEXT])),
          };
        }
        return names.includes(name)
          ? (shape.arguments.get(expression) ?? TEXT)
          : problem(
              "unknown-field",
              `This trigger's path has no parameter called ${name}. Write one as \`{${name}}\` in its \`endpoint\`.`,
            );
      }
      case "query": {
        const query: Type = { kind: "map", value: TEXT };
        return name === undefined ? query : optional(TEXT);
      }
      case "body": {
        if (this.trigger.endpoint?.method === "GET") {
          return problem(
            "request-body-get",
            "A GET request has no body. Use the path or the query, or another method.",
            found.partPosition,
          );
        }
        const argument = shape.arguments.get(expression);
        if (argument !== undefined) {
          return argument;
        }
        if (name === undefined) {
          return problem(
            "request-body-type",
            "All of `@request.body` can only be used as a whole argument, whose parameter says what it holds. Anywhere else, use one of its fields.",
          );
        }
        const field = shape.fields.get(name);
        if (field !== undefined) {
          return field.optional ? optional(field.type) : field.type;
        }
        for (const model of shape.models) {
          const read = this.shared.modelFields(model.declaration).get(name);
          if (read !== undefined) {
            this.shared.requestModels.set(expression, model.symbol);
            return read.type;
          }
        }
        // The whole body may have been given to something that has been reported already.
        return [...shape.arguments.values()].some(
          (type) => type.kind === "unchecked",
        )
          ? UNCHECKED
          : problem(
              "request-body-type",
              `Nothing says what type the body's ${name} has. Give it to one of the action's parameters, as a whole argument.`,
            );
      }
      case "files":
        return problem(
          "unsupported-files",
          "`@request.files` can't be used yet.",
          found.partPosition,
        );
      default:
        return problem(
          "unknown-field",
          `@request has no ${part}. It has a path, a query and a body.`,
          found.partPosition,
        );
    }
  }

  /** What an `HttpRequest` trigger sends (docs/adr/0053-http-requests.md#the-reply). */
  private checkReply(
    trigger: TriggerDeclaration,
    action: ActionDeclaration | undefined,
  ): void {
    this.replying = true;
    if (trigger.body !== undefined) {
      this.replyObject(trigger.body);
    }
    for (const item of trigger.responseHeaders?.items ?? []) {
      this.interpolated(item.value, NO_FACTS);
    }
    this.replying = false;

    const sendsNothing =
      trigger.statusCode !== undefined &&
      numberOf(this.shared.constantValues.value(trigger.statusCode)) === 204;
    if (action !== undefined && trigger.body === undefined && !sendsNothing) {
      const returned = this.returnType(action);
      if (returned.kind !== "void") {
        this.sendable(
          returned,
          `What ${action.name.value} returns`,
          trigger.action.position,
        );
      }
    }
    for (const { error: name } of trigger.errors ?? []) {
      const symbol = this.references.get(name);
      const data =
        symbol?.declaration?.type === "errorDeclaration"
          ? this.shared.dataModelOf(symbol.declaration)
          : undefined;
      for (const [field, { type }] of data === undefined
        ? []
        : this.shared.modelFields(data)) {
        const what = `${symbol?.name ?? "This error"}'s ${field}`;
        if (!this.sendable(type, what, name.position)) {
          break;
        }
      }
    }
  }

  /**
   * An object in a reply's `body`. Unlike any other object, a member can be an unchecked optional,
   * since one that is empty is left out of the reply.
   */
  private replyObject(object: ObjectValue): void {
    const fields = new Map<string, Type>();
    for (const item of object.items) {
      const name = itemName(item);
      if (name === undefined) {
        continue;
      }
      if (item.value.type === "object") {
        this.replyObject(item.value);
        fields.set(name, this.shared.types.get(item.value) ?? UNCHECKED);
        continue;
      }
      const { type } = this.value(item.value, NO_FACTS);
      this.sendable(type, "This", item.value.position);
      fields.set(name, type);
    }
    this.shared.types.set(object, { kind: "anonymous", fields });
  }

  /** Whether a value can be sent in a reply. One that can't, or that holds one that can't, is reported. */
  private sendable(type: Type, what: string, position: Position): boolean {
    const found = this.unsendable(type, new Set());
    if (found === undefined) {
      return true;
    }
    this.report(
      error(
        found.kind === "secret" ? "exposed-secret" : "unsendable-value",
        found === type
          ? `${what} is ${describe(found)}, which can't be sent in a reply.`
          : `${what} is ${describe(type)}, which can hold ${describe(found)}, and that can't be sent in a reply.`,
        position,
      ),
    );
    return false;
  }

  /** The part of a type that can't be written as JSON for a reply. */
  private unsendable(type: Type, seen: Set<object>): Type | undefined {
    const any = (types: Iterable<Type>): Type | undefined => {
      for (const inner of types) {
        const found = this.unsendable(inner, seen);
        if (found !== undefined) {
          return found;
        }
      }
      return undefined;
    };
    switch (type.kind) {
      case "base":
        return type.name === "FILE" ? type : undefined;
      case "secret":
      case "stream":
      case "subject":
      case "void":
      case "error":
        return type;
      case "array":
      case "set":
      case "collection":
        return any([type.element]);
      case "map":
      case "result":
        return any([type.value]);
      case "optional":
        return any([type.inner]);
      case "page":
        return any([type.entity]);
      case "anonymous":
        return any(type.fields.values());
      case "model": {
        // A model can hold itself.
        if (seen.has(type.declaration)) {
          return undefined;
        }
        seen.add(type.declaration);
        return any(
          [...this.shared.modelFields(type.declaration).values()].map(
            (field) => field.type,
          ),
        );
      }
      case "entity": {
        // Navigation fields aren't sent.
        if (seen.has(type.declaration)) {
          return undefined;
        }
        seen.add(type.declaration);
        const navigation = this.shared.navigationOf(type.symbol);
        return any(
          [...this.shared.entityFields(type.symbol, type.declaration)]
            .filter(([name]) => !navigation.has(name))
            .map(([, field]) => field),
        );
      }
      default:
        return undefined;
    }
  }

  /** `name: TEXT`, `now: DATE_TIME`, `seed: NUMBER` and a `subject` object matched against its entity's model (docs/adr/0037-test-case-trigger-source.md, 0026, 0047). */
  private checkTestCaseParameters(parameters: NamedValue[]): void {
    for (const parameter of parameters) {
      switch (parameter.name.value) {
        case "name":
          this.expectText(parameter.value, NO_FACTS, "A test case's name");
          break;
        case "now":
          this.expectValue(
            parameter.value,
            DATE_TIME,
            NO_FACTS,
            "A test case's now",
            false,
          );
          break;
        case "seed":
          this.expectValue(
            parameter.value,
            NUMBER,
            NO_FACTS,
            "A test case's seed",
            false,
          );
          break;
        case "subject":
          this.checkTestSubject(parameter.value);
          break;
        case "secrets":
          this.checkTestSecrets(parameter.value);
          break;
        default:
          this.value(parameter.value, NO_FACTS);
      }
    }
  }

  /** The secrets a test case gives values to, by name: an object, or a constant that holds one (docs/adr/0052-running-tests.md#secrets). */
  private checkTestSecrets(value: Expression): void {
    const { type } = this.value(value, NO_FACTS);
    const given: [string, Type][] | undefined =
      type.kind === "anonymous"
        ? [...type.fields]
        : type.kind === "model"
          ? [...this.shared.modelFields(type.declaration)].map(
              ([name, field]) => [name, field.type],
            )
          : undefined;
    if (given === undefined) {
      if (type.kind !== "unchecked") {
        this.report(
          error(
            "type-mismatch",
            `A test case's secrets must be an object value, with a value for each secret, but this is ${describe(type)}.`,
            value.position,
          ),
        );
      }
      return;
    }
    for (const [name, found] of given) {
      // Written in place, a problem is with one member. In a constant, it is with this use of it.
      const item =
        value.type === "object"
          ? value.items.find(
              (candidate) =>
                candidate.name.type !== "builtIn" &&
                (candidate.name.type === "string"
                  ? textOf(candidate.name)
                  : candidate.name.value) === name,
            )
          : undefined;
      const secrets = secretsNamed(name, this.program);
      if (secrets.length === 0) {
        this.report(
          error(
            "unknown-secret",
            `This program has no secret called ${name}.`,
            (item?.name ?? value).position,
          ),
        );
      }
      for (const { declaration } of secrets) {
        const declared =
          declaration.valueType === undefined
            ? TEXT
            : typeOf(declaration.valueType, this.references);
        const expected = declared.kind === "secret" ? declared.inner : declared;
        if (item !== undefined) {
          this.expectConstant(
            item.value,
            asReadonly(expected),
            `The value for the secret ${name}`,
          );
        } else if (!this.assignable(asReadonly(found), asReadonly(expected))) {
          this.mismatch(
            found,
            expected,
            value.position,
            `The value for the secret ${name}`,
          );
        }
      }
    }
  }

  private checkTestSubject(value: Expression): void {
    if (value.type !== "object") {
      this.report(
        error(
          "type-mismatch",
          "A test case's subject must be an object value naming its @entity and its fields.",
          value.position,
        ),
      );
      return;
    }
    const entityItem = value.items.find(
      (item) => item.name.type === "builtIn" && item.name.name === "entity",
    );
    const entityName = entityItem?.value;
    const symbol =
      entityName?.type === "identifier" ||
      entityName?.type === "qualifiedIdentifier"
        ? this.references.get(entityName)
        : undefined;
    const entity = symbol?.declaration;
    const model =
      entity?.type === "entity" ? this.shared.modelOf(entity) : undefined;
    if (entity?.type !== "entity" || model === undefined) {
      for (const item of value.items) {
        if (item.name.type !== "builtIn") {
          this.value(item.value, NO_FACTS);
        }
      }
      return;
    }
    const modelType: Type = {
      kind: "model",
      symbol: {
        kind: "type",
        typeKind: "model",
        name: model.name.value,
        module: symbol?.module ?? "",
      },
      declaration: model,
    };
    // The entity is given a copy, so it doesn't matter what is `readonly`.
    const expected = asReadonly(modelType);
    if (this.constantFields(value, expected) !== undefined) {
      this.expectConstant(value, expected, "A test case's subject");
    } else {
      this.report(
        error(
          "type-mismatch",
          `This subject's fields don't match ${entity.name.value}'s model, ${model.name.value}: it must give every required field, each with a value of its type, and nothing else.`,
          value.position,
        ),
      );
    }
  }

  // ----- Statements -----

  /** Check a block's statements, and say whether it always ends by leaving it: by returning, raising, passing, breaking or continuing. */
  private block(
    statements: Statement[],
    facts: Facts,
  ): { facts: Facts; terminates: boolean } {
    let current = facts;
    for (const statement of statements) {
      const outcome = this.statement(statement, current, false);
      current = outcome.facts;
      if (outcome.terminates) {
        return { facts: current, terminates: true };
      }
    }
    return { facts: current, terminates: false };
  }

  private statement(
    statement: Statement,
    facts: Facts,
    ignored: boolean,
  ): { facts: Facts; terminates: boolean } {
    const go = { facts, terminates: false };
    switch (statement.type) {
      case "expressionStatement":
        return {
          facts: this.unusedResult(statement.expression, facts),
          terminates: false,
        };
      case "assignment":
        this.assignment(statement.target, statement.value, facts, ignored);
        return go;
      case "delete":
        this.delete(statement.target, facts, ignored);
        return go;
      case "ignoredStatement":
        return this.statement(statement.statement, facts, true);
      case "return":
        this.return(statement, facts);
        return { facts, terminates: true };
      case "raise":
        this.raise(statement, facts);
        return { facts, terminates: true };
      case "pass":
        this.pass(statement.argument, facts);
        return { facts, terminates: true };
      case "assert":
        this.condition(statement.test, facts, "An `assert`");
        if (statement.message !== undefined) {
          this.expectText(statement.message, facts, "An `assert`'s message");
        }
        return {
          facts: extend(facts, this.narrow(statement.test, true, facts)),
          terminates: false,
        };
      case "break":
      case "continue":
        return { facts, terminates: true };
      case "for": {
        const iterable = this.value(statement.iterable, facts).type;
        this.bindings.set(
          statement.variable,
          this.elementType(iterable, statement.iterable.position),
        );
        this.block(statement.children, facts);
        return go;
      }
      case "while": {
        this.condition(statement.test, facts, "A `while` condition");
        this.block(
          statement.children,
          extend(facts, this.narrow(statement.test, true, facts)),
        );
        // `while true` only ends by returning, raising or passing, unless its body breaks out.
        const forever =
          statement.test.type === "boolean" &&
          statement.test.value &&
          !breaks(statement.children);
        return { facts, terminates: forever };
      }
      case "if": {
        this.condition(statement.test, facts, "An `if` condition");
        const whenTrue = extend(
          facts,
          this.narrow(statement.test, true, facts),
        );
        const whenFalse = extend(
          facts,
          this.narrow(statement.test, false, facts),
        );
        const [consequent, alternate] = statement.children;
        const then = this.block(consequent.children, whenTrue);
        const otherwise =
          alternate === undefined
            ? { facts: whenFalse, terminates: false }
            : alternate.type === "if"
              ? this.statement(alternate, whenFalse, false)
              : this.block(alternate.children, whenFalse);
        if (then.terminates && otherwise.terminates) {
          return { facts, terminates: true };
        }
        // After an `if` whose branch always leaves, the code only runs when the other branch's
        // condition held, so it keeps that narrowing (docs/adr/0016-handling-optional-values.md).
        // An `else if` adds what it narrows in the same way.
        if (then.terminates) {
          return {
            facts: alternate?.type === "if" ? otherwise.facts : whenFalse,
            terminates: false,
          };
        }
        if (otherwise.terminates && alternate !== undefined) {
          return { facts: whenTrue, terminates: false };
        }
        return go;
      }
    }
  }

  /** The type of each element a `for` loop gives (docs/adr/0021-collections.md). */
  private elementType(iterable: Type, position: Position): Type {
    switch (iterable.kind) {
      case "array":
      case "set":
        return iterable.element.kind === "nothing"
          ? UNCHECKED
          : iterable.element;
      case "unchecked":
        return UNCHECKED;
      case "map":
        this.report(
          error(
            "loop-over-map",
            "A `for` loop can't loop over a map. Loop over its names, with `Collections::keys`.",
            position,
          ),
        );
        return UNCHECKED;
      case "optional":
        this.uncheckedOptional(iterable, position);
        return UNCHECKED;
      default:
        this.report(
          error(
            "type-mismatch",
            `A \`for\` loop needs an array or a set, but this is ${describe(iterable)}.`,
            position,
          ),
        );
        return UNCHECKED;
    }
  }

  /**
   * An expression on its own line, whose result isn't used. It ends the action with an error the
   * action lists, and ignores any other (docs/adr/0023-error-handling.md). `ignore user` marks
   * `user` as ignored from here on, which is what this gives.
   */
  private unusedResult(expression: Expression, facts: Facts): Facts {
    const { type } = this.expression(expression, facts);
    if (type.kind !== "result") {
      return facts;
    }
    if (expression.type === "unary" && expression.operator === "ignore") {
      const key = this.key(expression.argument);
      return key === undefined ? facts : extend(facts, new Map([[key, type]]));
    }
    if (expression.type !== "identifier") {
      const listed = this.listedErrors();
      if (
        expression.type === "create" ||
        expression.type === "update" ||
        expression.type === "deleteEntity"
      ) {
        this.requireHandled(expression, type.errors);
      }
      const defers =
        listed === "all" || type.anyError
          ? listed
          : type.errors.filter((symbol) => includes(listed, symbol));
      if (defers.length > 0) {
        this.shared.deferred.set(expression, defers);
      }
    }
    return facts;
  }

  private assignment(
    target: Expression,
    value: Expression,
    facts: Facts,
    ignored: boolean,
  ): void {
    if (target.type === "identifier") {
      // Giving a result to an identifier doesn't use it, so it holds the result unchecked.
      const typed = this.expression(value, facts);
      if (typed.type.kind === "void") {
        this.report(
          error(
            "void-value",
            "This call returns VOID, so there is no value to give the name.",
            value.position,
          ),
        );
      }
      if (this.locals.get(target)?.declaration !== target) {
        return;
      }
      this.bindings.set(target, typed.type);
      const known = this.constant(value);
      // One written in place can be changed, so what is in it isn't known for long.
      if (
        known !== undefined &&
        (baseOf(known) !== undefined || isReadonly(typed.type))
      ) {
        this.localValues.set(target, known);
      }
      if (typed.type.kind === "result") {
        this.held.set(target, {
          name: target,
          errors: typed.type.errors,
          anyError: typed.type.anyError,
          // `owner := ignore FindUser(email)` keeps the result, already marked as ignored.
          handled: typed.type.ignored === true,
          checked: new Set(),
        });
      }
      return;
    }
    // A member or element: the value must fit what it holds, and can't be an unchecked optional.
    const slot = this.value(target, facts).type;
    this.rejectReadOnly(target);
    const expected = slot.kind === "optional" ? slot.inner : slot;
    this.expectValue(value, expected, facts, "The value", false);
    this.statementErrors(target, ignored, "assign");
  }

  /** `delete` clears an optional field, or removes a member or element (docs/adr/0021-collections.md, 0027). */
  private delete(target: Expression, facts: Facts, ignored: boolean): void {
    if (target.type !== "member" && target.type !== "index") {
      this.value(target, facts);
      return;
    }
    if (target.type === "member") {
      const object = this.value(target.object, facts).type;
      if (this.rejectReadOnly(target)) {
        return;
      }
      // This reports a field that there isn't.
      this.memberOf(object, target.property, target.object.position);
    } else {
      this.value(target, facts);
      if (this.rejectReadOnly(target)) {
        return;
      }
    }
    const object = this.usedType(target.object);
    const named = this.namedField(target);
    const field =
      object === undefined || named === undefined
        ? undefined
        : this.shared.fieldsOf(object)?.get(named.name);
    if (
      named !== undefined &&
      field?.required === true &&
      field.type.kind !== "unchecked"
    ) {
      this.report(
        error(
          "delete-required",
          `${named.name} is a required field, so it can't be deleted. \`delete\` only clears optional fields.`,
          named.position,
        ),
      );
    }
    this.statementErrors(target, ignored, "delete");
  }

  /**
   * The member that an assignment or `delete` names, if the compiler can tell: `.name`, or a
   * literal name in an object or an entity, which works exactly like it
   * (docs/adr/0027-object-shapes.md). The target has been checked.
   */
  private namedField(
    target: Expression,
  ): { name: string; position: Position } | undefined {
    if (target.type === "member") {
      return {
        name: target.property.value,
        position: target.property.position,
      };
    }
    if (target.type !== "index") {
      return undefined;
    }
    const name = literalText(target.index);
    const object = this.usedType(target.object);
    return name === undefined ||
      object === undefined ||
      this.shared.fieldsOf(object) === undefined
      ? undefined
      : { name, position: target.index.position };
  }

  /**
   * Report a change to something that a program can only read: a page's field, since a page is only
   * made by `pageOf` (docs/adr/0051-storing-and-finding-entities.md), an entity's `@id`, which its
   * data store gives it (docs/adr/0024-built-in-values.md), or anything in a `readonly` value
   * (docs/adr/0054-read-only-values.md).
   */
  private rejectReadOnly(target: Expression): boolean {
    const holder =
      target.type === "member" || target.type === "index"
        ? this.usedType(target.object)
        : undefined;
    // A page says more below about why it can't be changed.
    if (
      holder !== undefined &&
      isReadonly(holder) &&
      holder.kind !== "page" &&
      holder.kind !== "unknown"
    ) {
      this.report(
        error(
          "read-only-value",
          `This can't be changed, because it is in a ${describe(holder)}. ${COPY_HINT}`,
          target.position,
        ),
      );
      return true;
    }
    if (target.type === "member" && target.property.value === "@id") {
      this.report(
        error(
          "read-only-id",
          "An entity's @id can't be changed. Its data store chooses it.",
          target.property.position,
        ),
      );
      return true;
    }
    if (
      target.type !== "member" ||
      this.usedType(target.object)?.kind !== "page"
    ) {
      return false;
    }
    this.report(
      error(
        "page-field",
        "A page's fields can't be changed. Pages are only made by `pageOf`.",
        target.property.position,
      ),
    );
    return true;
  }

  /** The type of an expression that has been checked, once any result it gives is used. */
  private usedType(expression: Expression): Type | undefined {
    const type = this.shared.types.get(expression);
    return type?.kind === "result" ? type.value : type;
  }

  /**
   * The errors an assignment or `delete` can raise from the action, which it must list in
   * `raises` unless the statement is ignored (docs/adr/0023-error-handling.md, 0021, 0027, 0035).
   */
  private statementErrors(
    target: Expression,
    ignored: boolean,
    kind: "assign" | "delete",
  ): void {
    if (target.type === "index") {
      const object = this.usedType(target.object) ?? UNCHECKED;
      if (object.kind === "array" && kind === "assign") {
        const index = this.constantNumber(target.index);
        if (index === undefined || index < 0) {
          this.requireRaised(
            "IndexBeforeStart",
            target.index.position,
            ignored,
            "assigning to an index that may be before the start of the array",
          );
        }
      }
      const fields = this.shared.fieldsOf(object);
      if (fields !== undefined && literalText(target.index) === undefined) {
        if (kind === "assign") {
          this.requireRaised(
            "UnknownField",
            target.index.position,
            ignored,
            "assigning to a field named by an expression",
          );
        } else if ([...fields.values()].some(({ required }) => required)) {
          this.requireRaised(
            "RequiredField",
            target.index.position,
            ignored,
            "deleting a field named by an expression",
          );
        }
        // The index can name a navigation field, which changes a relationship.
        if (
          object.kind === "entity" &&
          [...this.shared.navigationOf(object.symbol)].some(
            ([, field]) =>
              kind === "assign" || needsOne(field.nearCardinality),
          )
        ) {
          this.requireRaised(
            "CardinalityViolation",
            target.index.position,
            ignored,
            "changing a relationship",
          );
        }
      }
    }
    const named = this.namedField(target);
    if (
      named !== undefined &&
      (target.type === "member" || target.type === "index")
    ) {
      const object = this.usedType(target.object);
      const navigation =
        object?.kind === "entity"
          ? this.shared.navigationOf(object.symbol).get(named.name)
          : undefined;
      // Clearing a relationship only breaks one if the far end needs to have this entity.
      if (
        navigation !== undefined &&
        (kind === "assign" || needsOne(navigation.nearCardinality))
      ) {
        this.requireRaised(
          "CardinalityViolation",
          named.position,
          ignored,
          "changing a relationship",
        );
      }
    }
  }

  /** Report a statement that can raise a built-in error the action doesn't declare. */
  private requireRaised(
    name: string,
    position: Position,
    ignored: boolean,
    what: string,
  ): void {
    if (ignored || this.action === undefined) {
      return;
    }
    if (includes(this.listedErrors(), builtInError(name))) {
      return;
    }
    this.report(
      error(
        "undeclared-error",
        `${what[0]?.toUpperCase() ?? ""}${what.slice(1)} can raise ${name}. List it in \`raises\`, with \`cant::Errors\` imported, or put \`ignore\` before the statement.`,
        position,
      ),
    );
  }

  private return(
    statement: Extract<Statement, { type: "return" }>,
    facts: Facts,
  ): void {
    const action = this.action;
    if (action === undefined) {
      return;
    }
    const expected = this.returnType(action);
    const argument = statement.argument;
    if (expected.kind === "void") {
      if (argument !== undefined) {
        this.report(
          error(
            "return-value",
            `${action.name.value} returns VOID, so \`return\` can't give a value.`,
            argument.position,
          ),
        );
      }
      return;
    }
    if (argument === undefined) {
      this.report(
        error(
          "return-value",
          `${action.name.value} returns ${describe(expected)}, so \`return\` needs a value.`,
          statement.position,
        ),
      );
      return;
    }
    if (argument.type === "nothing") {
      if (expected.kind !== "optional") {
        this.report(
          error(
            "return-value",
            "NOTHING can only be returned from an action whose return type is marked `?`.",
            argument.position,
          ),
        );
      }
      return;
    }
    const typed = this.expectValue(
      argument,
      expected,
      facts,
      "The returned value",
      true,
    );
    // Converting a value that isn't known now to an enum is checked when the program runs, and
    // raises InvalidEnumValue from the action (docs/adr/0013-enums.md).
    const target = expected.kind === "optional" ? expected.inner : expected;
    if (
      target.kind === "enum" &&
      typed.type.kind === "base" &&
      typed.literal === undefined
    ) {
      this.requireRaised(
        "InvalidEnumValue",
        argument.position,
        false,
        `returning a ${typed.type.name} as ${describe(target)}`,
      );
    }
  }

  /** `raise E(…)` or `raise E with value` (docs/adr/0023-error-handling.md). */
  private raise(
    statement: Extract<Statement, { type: "raise" }>,
    facts: Facts,
  ): void {
    const symbol = this.references.get(statement.error);
    const action = this.action;
    if (symbol === undefined || action === undefined) {
      return;
    }
    if (!includes(this.listedErrors(), symbol)) {
      this.report(
        error(
          "undeclared-error",
          `${action.name.value} doesn't list ${symbol.name} in its \`raises\` clause, so it can't raise it.`,
          statement.error.position,
        ),
      );
    }

    const declaration =
      symbol.declaration?.type === "errorDeclaration"
        ? symbol.declaration
        : undefined;
    const data =
      declaration === undefined
        ? undefined
        : this.shared.dataModelOf(declaration);
    if (data === undefined) {
      if (
        (statement.arguments ?? []).length > 0 ||
        statement.data !== undefined
      ) {
        this.report(
          error(
            "no-data",
            `${symbol.name} has no \`data\`, so it is raised without any.`,
            statement.error.position,
          ),
        );
      }
      for (const argument of statement.arguments ?? []) {
        this.value(argument.value, facts);
      }
      if (statement.data !== undefined) {
        this.value(statement.data, facts);
      }
      return;
    }

    const dataType: Type = {
      kind: "model",
      symbol: {
        kind: "type",
        typeKind: "model",
        name: data.name.value,
        module: symbol.module,
      },
      declaration: data,
    };
    if (statement.data !== undefined) {
      this.expectValue(
        statement.data,
        dataType,
        facts,
        `${symbol.name}'s data`,
        false,
      );
      return;
    }
    // The `data` model's fields take the place of parameters (docs/adr/0020-action-parameters.md).
    const fields = this.shared.modelFields(data);
    const given = new Set<string>();
    for (const argument of statement.arguments ?? []) {
      const name =
        argument.name?.value ??
        (argument.value.type === "identifier"
          ? argument.value.value
          : undefined);
      const field = name === undefined ? undefined : fields.get(name);
      if (name === undefined || field === undefined) {
        this.report(
          error(
            "unknown-parameter",
            name === undefined
              ? `Name the field of ${symbol.name}'s data this is for, as in field := value.`
              : `${symbol.name}'s data has no field called ${name}.`,
            argument.position,
          ),
        );
        this.value(argument.value, facts);
        continue;
      }
      given.add(name);
      this.expectValue(
        argument.value,
        field.type.kind === "optional" ? field.type.inner : field.type,
        facts,
        `The value for ${name}`,
        true,
      );
    }
    const missing = [...fields]
      .filter(([name, field]) => field.required && !given.has(name))
      .map(([name]) => name);
    if (missing.length > 0) {
      this.report(
        error(
          "missing-argument",
          `${symbol.name}'s data needs ${missing.join(", ")}.`,
          statement.error.position,
        ),
      );
    }
  }

  /** `pass` an error, or an unchecked result, along (docs/adr/0023-error-handling.md). */
  private pass(argument: Expression, facts: Facts): void {
    const action = this.action;
    const typed = this.expression(argument, facts);
    this.markHandled(argument);
    if (action === undefined || typed.type.kind === "unchecked") {
      return;
    }
    const type = typed.type;
    let errors: readonly ModuleSymbol[];
    let anyError: boolean;
    if (type.kind === "result") {
      errors = type.errors;
      anyError = type.anyError;
      const expected = this.returnType(action);
      if (
        expected.kind !== "void" &&
        type.value.kind !== "void" &&
        !this.assignable(type.value, expected, { enumConversion: true })
      ) {
        this.report(
          error(
            "type-mismatch",
            `\`pass\` returns this result's value when it has one, so it must be ${describe(expected)}, but it is ${describe(type.value)}.`,
            argument.position,
          ),
        );
      }
    } else if (type.kind === "error") {
      errors = type.symbol !== undefined ? [type.symbol] : (type.among ?? []);
      anyError = type.symbol === undefined && type.among === undefined;
    } else {
      this.report(
        error(
          "pass-non-error",
          `\`pass\` takes an error, or a result that may hold one, but this is ${describe(type)}.`,
          argument.position,
        ),
      );
      return;
    }

    const listed = this.listedErrors();
    if (listed === "all") {
      return;
    }
    if (anyError) {
      this.report(
        error(
          "undeclared-error",
          `This may hold any error, so ${action.name.value} can only pass it with \`raises @all\`.`,
          argument.position,
        ),
      );
      return;
    }
    const undeclared = errors.filter((symbol) => !includes(listed, symbol));
    if (undeclared.length > 0) {
      this.report(
        error(
          "undeclared-error",
          `${action.name.value} can't pass ${undeclared.map((symbol) => symbol.name).join(" or ")}: list ${undeclared.length === 1 ? "it" : "them"} in its \`raises\` clause.`,
          argument.position,
        ),
      );
    }
  }

  /** Report the results held in identifiers that were never handled (docs/adr/0023-error-handling.md). */
  private reportUnhandled(): void {
    for (const held of this.held.values()) {
      if (held.handled) {
        continue;
      }
      const unchecked = held.errors.filter(
        (symbol) => !held.checked.has(symbolKey(symbol)),
      );
      if (unchecked.length === 0 && !held.anyError && held.checked.size > 0) {
        continue;
      }
      const what = held.anyError
        ? "any error"
        : unchecked.map((symbol) => symbol.name).join(" or ");
      this.report(
        error(
          "unhandled-result",
          `${held.name.value} may hold ${what}, which is never handled. Check it with \`instanceOf\`, \`pass\` it, \`ignore\` it, or list it in \`raises\` and use it.`,
          held.name.position,
        ),
      );
    }
  }

  /** Mark a result held in an identifier as handled. */
  private markHandled(expression: Expression): void {
    if (expression.type !== "identifier") {
      return;
    }
    const declaration = this.locals.get(expression)?.declaration;
    const held =
      declaration === undefined ? undefined : this.held.get(declaration);
    if (held !== undefined) {
      held.handled = true;
    }
  }

  // ----- Checks on values -----

  /** Check that an expression's value fits `expected`, and report it if not. */
  private expectValue(
    expression: Expression,
    expected: Type,
    facts: Facts,
    what: string,
    enumConversion: boolean,
  ): Typed {
    const typed = this.value(expression, facts);
    this.shared.expected.set(expression, expected);
    const options: AssignOptions = {
      enumConversion,
      ...(typed.literal !== undefined && { literal: typed.literal }),
    };
    if (!this.assignable(typed.type, expected, options)) {
      this.mismatch(typed.type, expected, expression.position, what);
    }
    return typed;
  }

  /**
   * Check that a constant expression's value fits `expected`. The compiler converts its base values
   * to the enums that are expected, wherever they are in it, so each must be a member
   * (docs/adr/0054-read-only-values.md#constants).
   */
  private expectConstant(
    expression: Expression,
    expected: Type,
    what: string,
  ): void {
    if (
      (expression.type === "array" || expression.type === "set") &&
      expected.kind === expression.type
    ) {
      for (const element of expression.elements) {
        this.expectConstant(
          element,
          expected.element,
          `Each element of this ${expected.kind}`,
        );
      }
      this.shared.types.set(expression, expected);
      this.shared.expected.set(expression, expected);
      return;
    }
    if (expression.type === "object") {
      const fields = this.constantFields(expression, expected);
      if (fields !== undefined) {
        const found = new Map<string, Type>();
        for (const item of expression.items) {
          const name = itemName(item);
          const field = name === undefined ? undefined : fields(name);
          if (name !== undefined && field !== undefined) {
            this.expectConstant(item.value, field, `The value for ${name}`);
            found.set(name, field);
          }
        }
        this.shared.types.set(expression, {
          kind: "anonymous",
          fields: found,
        });
        this.shared.expected.set(expression, expected);
        return;
      }
    }

    const typed = this.value(expression, NO_FACTS);
    this.shared.expected.set(expression, expected);
    const known = this.constant(expression);
    const base = known === undefined ? undefined : baseOf(known);
    if (
      !this.assignable(typed.type, expected, {
        enumConversion: true,
        ...(base !== undefined && { literal: valueKey(base) }),
      })
    ) {
      if (
        base !== undefined &&
        expected.kind === "enum" &&
        typed.type.kind === "base" &&
        typed.type.name === expected.valueType
      ) {
        this.report(
          error(
            "type-mismatch",
            `${what} must be ${describe(expected)}, but ${toText(base)} isn't one of its values.`,
            expression.position,
          ),
        );
        return;
      }
      this.mismatch(typed.type, expected, expression.position, what);
    }
  }

  /**
   * The type expected of each member of an object value given for a map or a model, or `undefined`
   * if it isn't given for one, or doesn't have the model's fields.
   */
  private constantFields(
    { items }: ObjectValue,
    expected: Type,
  ): ((name: string) => Type | undefined) | undefined {
    if (expected.kind === "map") {
      return () => expected.value;
    }
    if (expected.kind !== "model") {
      return undefined;
    }
    const fields = this.shared.modelFields(expected.declaration);
    const given = new Set(
      items.flatMap((item) => {
        const name = item.name.type === "builtIn" ? undefined : itemName(item);
        return name === undefined ? [] : [name];
      }),
    );
    if (
      [...given].some((name) => !fields.has(name)) ||
      [...fields].some(([name, { required }]) => required && !given.has(name))
    ) {
      return undefined;
    }
    return (name) => {
      const type = fields.get(name)?.type;
      return type === undefined
        ? undefined
        : readFrom(expected, type.kind === "optional" ? type.inner : type);
    };
  }

  private mismatch(
    found: Type,
    expected: Type,
    position: Position,
    what: string,
  ): void {
    if (
      found.kind === "optional" &&
      expected.kind !== "optional" &&
      this.assignable(found.inner, expected)
    ) {
      this.uncheckedOptional(found, position);
      return;
    }
    this.report(
      error(
        "type-mismatch",
        `${what} must be ${describe(expected)}, but this is ${describe(found)}.${
          this.assignable(asFresh(found), expected)
            ? ` ${heldHint(found, expected)}`
            : holdsReadonly(found) &&
                this.assignable(asCopied(found), expected)
              ? ` ${COPY_HINT}`
              : ""
        }`,
        position,
      ),
    );
  }

  private uncheckedOptional(found: Type, position: Position): void {
    this.report(
      error(
        "unchecked-optional",
        `This is ${describe(found)}, which might be NOTHING. Check it with \`isEmpty\` first, or give a fallback with \`orElse\`.`,
        position,
      ),
    );
  }

  private condition(expression: Expression, facts: Facts, what: string): void {
    this.expectValue(expression, BOOLEAN, facts, what, false);
  }

  private expectText(expression: Expression, facts: Facts, what: string): void {
    this.expectValue(expression, TEXT, facts, what, false);
  }

  /** Check an argument, and say whether converting it to an enum needs a check when the program runs. */
  private argument(
    value: Expression,
    parameterType: Parameter["valueType"],
    parameterOptional: boolean,
    facts: Facts,
    name: string,
  ): boolean {
    const expected = typeOf(parameterType, this.references);
    const typed = this.value(value, facts);
    // An optional can be passed to an optional parameter of its type (docs/adr/0014-optionals.md).
    const target = parameterOptional ? optional(expected) : expected;
    this.shared.expected.set(value, target);
    const options: AssignOptions = {
      enumConversion: true,
      ...(typed.literal !== undefined && { literal: typed.literal }),
    };
    if (!this.assignable(typed.type, target, options)) {
      this.mismatch(
        typed.type,
        expected,
        value.position,
        `The argument for ${name}`,
      );
      return false;
    }
    const given =
      typed.type.kind === "optional" ? typed.type.inner : typed.type;
    return (
      expected.kind === "enum" &&
      given.kind === "base" &&
      typed.literal === undefined
    );
  }

  // ----- Expressions -----

  /**
   * An expression's type when its value is used. Using a result that may hold an error gives its
   * value. If it holds an error, that ends the action, which must list the error, or panics if the
   * program ignored it (docs/adr/0023-error-handling.md).
   */
  private value(expression: Expression, facts: Facts): Typed {
    const typed = this.expression(expression, facts);
    if (typed.type.kind !== "result") {
      return typed;
    }
    const ignored = this.ignoring || typed.type.ignored === true;
    this.shared.unwrapped.set(expression, {
      ignored: ignored || this.lenient,
      ...(this.inDefault && !ignored && { unavailable: true }),
    });
    if (this.ignoring) {
      this.ignoredUses += 1;
    }
    this.markHandled(expression);
    if (typed.type.value.kind === "void") {
      this.report(
        error(
          "void-value",
          "This result never holds a value, so it can't be used as one. Check it with `instanceOf`, `pass` it or `ignore` it.",
          expression.position,
        ),
      );
      return { type: UNCHECKED };
    }
    if (!ignored && !this.lenient) {
      this.requireListed(typed.type, expression.position);
    }
    return { type: typed.type.value };
  }

  /** The errors in the action's `raises` clause, or `all` for `raises @all`. There are none outside an action. */
  private listedErrors(): readonly ModuleSymbol[] | "all" {
    const raises = this.action?.raises ?? [];
    const listed: ModuleSymbol[] = [];
    for (const name of raises) {
      if (name.type === "builtIn") {
        return "all";
      }
      const symbol = this.references.get(name);
      if (symbol !== undefined) {
        listed.push(symbol);
      }
    }
    return listed;
  }

  /** Report an unchecked result that is used, but may hold an error the action doesn't list. */
  private requireListed(
    type: Extract<Type, { kind: "result" }>,
    position: Position,
  ): void {
    const listed = this.listedErrors();
    if (listed === "all") {
      return;
    }
    const unlisted = type.errors.filter((symbol) => !includes(listed, symbol));
    if (unlisted.length === 0 && !type.anyError) {
      return;
    }
    const names = type.anyError
      ? "any error"
      : unlisted.map((symbol) => symbol.name).join(" or ");
    const list = type.anyError
      ? "`@all`"
      : unlisted.map((symbol) => symbol.name).join(" and ");
    this.report(
      error(
        "unchecked-result",
        this.action === undefined
          ? `This may hold ${names}, which can't be left to a caller here. Put \`ignore\` before it if it can't happen.`
          : `This may hold ${names}, which ${this.action.name.value} doesn't handle. Check it with \`instanceOf\` first, list ${list} in \`raises\` to leave it to the caller, or \`ignore\` it.`,
        position,
      ),
    );
  }

  /** An expression's type, without using a result it may give. */
  private expression(expression: Expression, facts: Facts): Typed {
    const typed = this.typeExpression(expression, facts);
    this.shared.types.set(expression, typed.type);
    return typed;
  }

  private typeExpression(expression: Expression, facts: Facts): Typed {
    switch (expression.type) {
      case "identifier":
      case "qualifiedIdentifier":
        return { type: this.nameType(expression, facts) };
      case "builtIn":
        return {
          type:
            facts.get(`@${expression.name}`) ?? this.builtInType(expression),
        };
      case "string": {
        for (const part of expression.parts) {
          if (part.type === "interpolation") {
            this.interpolated(part.expression, facts);
          }
        }
        const constant = expression.parts.every((part) => part.type === "text");
        return constant
          ? { type: TEXT, literal: constantKey(expression).key }
          : { type: TEXT };
      }
      case "number":
      case "boolean":
      case "dateTime":
      case "duration": {
        const { key, type } = constantKey(expression);
        return { type: { kind: "base", name: type }, literal: key };
      }
      case "array":
      case "set":
        return {
          type: {
            kind: expression.type,
            element: this.elements(expression.elements, facts),
            fresh: true,
          },
        };
      case "object": {
        const fields = new Map<string, Type>();
        for (const item of expression.items) {
          if (item.name.type === "builtIn") {
            continue;
          }
          const type = this.value(item.value, facts).type;
          if (type.kind === "optional") {
            this.uncheckedOptional(type, item.value.position);
          } else {
            this.heldSecret(type, item.value.position);
          }
          fields.set(
            item.name.type === "string" ? textOf(item.name) : item.name.value,
            type,
          );
        }
        return { type: { kind: "anonymous", fields, fresh: true } };
      }
      case "member":
        return {
          type: this.requestType(expression) ?? this.member(expression, facts),
        };
      case "index":
        return {
          type: this.requestType(expression) ?? this.index(expression, facts),
        };
      case "call":
        return { type: this.call(expression, facts) };
      case "unary":
        return { type: this.unary(expression, facts) };
      case "binary":
        return { type: this.binary(expression, facts) };
      case "instanceOf": {
        // Checking a result doesn't use it (docs/adr/0023-error-handling.md).
        const checked = this.expression(expression.value, facts).type;
        if (checked.kind !== "result" && isSecret(checked)) {
          this.report(
            error(
              "exposed-secret",
              "`instanceOf` can't test a SECRET, whose type is already known.",
              expression.value.position,
            ),
          );
        }
        this.recordCheck(expression);
        return { type: BOOLEAN };
      }
      case "canPredicate":
        if (expression.group !== undefined) {
          this.group(expression.group, facts);
        }
        return { type: BOOLEAN };
      case "rolePredicate":
        this.group(expression.group, facts);
        return { type: BOOLEAN };
      case "isPredicate":
        return { type: BOOLEAN };
      case "pageOf":
      case "single":
      case "create":
      case "update":
      case "deleteEntity":
        return { type: this.dataOperation(expression, facts) };
    }
  }

  // ----- Stored entities: docs/adr/0051-storing-and-finding-entities.md -----

  /** The type of an operation on stored entities: its value, or one of the errors it can give. */
  private dataOperation(expression: DataExpression, facts: Facts): Type {
    switch (expression.type) {
      case "pageOf":
      case "single":
        return this.query(expression, facts);
      case "create":
        return this.create(expression, facts);
      case "update":
        return this.update(expression, facts);
      case "deleteEntity": {
        const entity = this.stored(
          this.value(expression.target, facts).type,
          expression.target.position,
          "delete",
        );
        if (entity === undefined) {
          return UNCHECKED;
        }
        // An entity at the far end could be required to have this one.
        const required = [
          ...this.shared.navigationOf(entity.symbol).values(),
        ].some(({ nearCardinality }) => needsOne(nearCardinality));
        return result(
          VOID,
          required ? [builtInError("CardinalityViolation")] : [],
        );
      }
    }
  }

  /** Check that a value is an entity that is stored somewhere (docs/adr/0050-data-stores.md). */
  private stored(
    type: Type,
    position: Position,
    keyword: string,
  ): EntityType | undefined {
    if (type.kind === "unchecked") {
      return undefined;
    }
    if (type.kind === "optional") {
      this.uncheckedOptional(type, position);
      return undefined;
    }
    if (type.kind !== "entity") {
      this.report(
        error(
          "not-entity",
          type.kind === "subject"
            ? `\`${keyword}\` needs an entity. Narrow @subject to one with \`@subject is\` first.`
            : `\`${keyword}\` needs an entity, but this is ${describe(type)}.`,
          position,
        ),
      );
      return undefined;
    }
    if (!hasAffinity(type.declaration)) {
      this.report(
        error(
          "no-affinity",
          `${type.symbol.name} isn't stored anywhere, so \`${keyword}\` can't be used with it. Give it an \`affinity\` with a data store.`,
          position,
        ),
      );
    }
    return type;
  }

  private query(expression: PageQuery | SingleQuery, facts: Facts): Type {
    const entity = this.stored(
      typeOfSymbol(this.references.get(expression.entity)),
      expression.entity.position,
      expression.type,
    );
    if (expression.where !== undefined) {
      this.where(expression.where, entity, facts);
    }
    for (const { field } of expression.orderBy ?? []) {
      const type =
        entity === undefined ? undefined : this.queriedField(entity, field);
      if (type !== undefined && !sortable(type)) {
        this.report(
          error(
            "type-mismatch",
            `${field.value} is ${describe(type)}, which can't be ordered. NUMBER, DATE_TIME, DURATION and TEXT can, and enums of TEXT or NUMBER.`,
            field.position,
          ),
        );
      }
    }
    if (expression.type === "single") {
      return entity === undefined
        ? UNCHECKED
        : result(entity, [builtInError("NotFound")]);
    }
    if (expression.offset !== undefined) {
      this.wholeNumber(expression.offset, 0, facts, "offset");
    }
    this.wholeNumber(expression.size, 1, facts, "size");
    return entity === undefined ? UNCHECKED : { kind: "page", entity };
  }

  /** `offset` and `size` are whole numbers of at least `least`, which is checked now if they are constant. */
  private wholeNumber(
    expression: Expression,
    least: number,
    facts: Facts,
    clause: string,
  ): void {
    this.expectValue(expression, NUMBER, facts, `\`${clause}\``, false);
    const value = this.constantNumber(expression);
    if (value !== undefined && (!Number.isInteger(value) || value < least)) {
      this.report(
        error(
          "invalid-page",
          `\`${clause}\` must be a whole number of at least ${String(least)}, but this is ${String(value)}.`,
          expression.position,
        ),
      );
    }
  }

  /**
   * The type of a field in a `where` or `orderBy` clause, without `?`, by the name its entity
   * exposes it under. A navigation field can be used only if the entity holds the reference.
   */
  private queriedField(entity: EntityType, field: Identifier): Type | undefined {
    const type = this.shared
      .entityFields(entity.symbol, entity.declaration)
      .get(field.value);
    if (type === undefined) {
      this.report(
        error(
          "unknown-field",
          `${entity.symbol.name}, as exposed, has no field called ${field.value}.`,
          field.position,
        ),
      );
      return undefined;
    }
    const navigation = this.shared
      .navigationOf(entity.symbol)
      .get(field.value);
    if (navigation !== undefined && !navigation.held) {
      this.report(
        error(
          "reference-not-held",
          `${entity.symbol.name}'s stored contents don't have ${field.value}, since the link is held by ${navigation.far.name}. Find the ${navigation.far.name} instead.`,
          field.position,
        ),
      );
      return undefined;
    }
    return type.kind === "optional" ? type.inner : type;
  }

  /** Check a `where` clause: a field on the left of each comparison, and an ordinary expression on its right. */
  private where(
    condition: Condition,
    entity: EntityType | undefined,
    facts: Facts,
  ): void {
    switch (condition.type) {
      case "conditionGroup":
        for (const inner of condition.conditions) {
          this.where(inner, entity, facts);
        }
        return;
      case "negatedCondition":
        this.where(condition.condition, entity, facts);
        return;
      case "fieldEmpty": {
        const name = condition.field.value;
        if (
          entity === undefined ||
          this.queriedField(entity, condition.field) === undefined
        ) {
          return;
        }
        const type = this.shared
          .entityFields(entity.symbol, entity.declaration)
          .get(name);
        if (type?.kind !== "optional" && type?.kind !== "unchecked") {
          this.report(
            error(
              "not-optional",
              `\`isEmpty\` only applies to an optional field, but ${name} always has a value.`,
              condition.field.position,
            ),
          );
        }
        return;
      }
      case "fieldComparison": {
        const field =
          entity === undefined
            ? undefined
            : this.queriedField(entity, condition.field);
        const value = this.value(condition.value, facts).type;
        if (value.kind === "optional") {
          this.uncheckedOptional(value, condition.value.position);
          return;
        }
        if (isSecret(value)) {
          this.report(
            error(
              "exposed-secret",
              "A SECRET can't be compared with a field. `reveal` it first.",
              condition.value.position,
            ),
          );
          return;
        }
        if (
          field !== undefined &&
          field.kind !== "unchecked" &&
          value.kind !== "unchecked"
        ) {
          this.fieldComparison(condition, field, value);
        }
      }
    }
  }

  private fieldComparison(
    condition: FieldComparison,
    field: Type,
    value: Type,
  ): void {
    const { operator } = condition;
    const name = condition.field.value;
    const mismatch = (message: string, position: Position): void => {
      this.report(error("type-mismatch", message, position));
    };
    if (field.kind !== "base" && field.kind !== "enum" && field.kind !== "entity") {
      mismatch(
        `${name} is ${describe(field)}, which a data store can't compare. It can only be tested with \`isEmpty\`, if it is optional.`,
        condition.field.position,
      );
      return;
    }
    if (operator === "in") {
      if (value.kind !== "array" && value.kind !== "set") {
        mismatch(
          `\`in\` needs an array or a set of values for ${name}, but this is ${describe(value)}.`,
          condition.value.position,
        );
        return;
      }
      if (
        value.element.kind !== "nothing" &&
        !this.matchesField(field, value.element)
      ) {
        mismatch(
          `${name} is ${describe(field)}, so it can't be in ${describe(value)}.`,
          condition.value.position,
        );
      }
      return;
    }
    if (operator !== "==" && operator !== "!=" && !sortable(field)) {
      mismatch(
        `${name} is ${describe(field)}, which can't be ordered. NUMBER, DATE_TIME, DURATION and TEXT can, and enums of TEXT or NUMBER.`,
        condition.field.position,
      );
      return;
    }
    if (!this.matchesField(field, value)) {
      mismatch(
        value.kind === "subject"
          ? `${name} is ${describe(field)}, but this is @subject. Narrow it with \`@subject is\` first.`
          : `${name} is ${describe(field)}, so it can't be compared with ${describe(value)}.`,
        condition.value.position,
      );
    }
  }

  /** Whether a value can be compared with a field. A store can't compare an UNKNOWN, so it has to be narrowed. */
  private matchesField(field: Type, value: Type): boolean {
    return value.kind !== "unknown" && this.comparable(field, value);
  }

  /** The type of each field of an entity's model, by the model's names, and of each navigation field. */
  private givenFields(entity: EntityType): ReadonlyMap<string, Type> {
    const model = this.shared.modelOf(entity.declaration);
    const fields = new Map<string, Type>();
    if (model !== undefined) {
      for (const [name, { type }] of this.shared.modelFields(model)) {
        fields.set(name, type.kind === "optional" ? type.inner : type);
      }
    }
    const exposed = this.shared.entityFields(entity.symbol, entity.declaration);
    for (const name of this.shared.navigationOf(entity.symbol).keys()) {
      const type = exposed.get(name) ?? UNCHECKED;
      fields.set(name, type.kind === "optional" ? type.inner : type);
    }
    return fields;
  }

  /** Check a value given for one of an entity's fields, which can be converted to an enum. */
  private givenField(
    value: Expression,
    type: Type,
    name: string,
    facts: Facts,
  ): void {
    // An entity is given a copy, so the value can be `readonly` (docs/adr/0054-read-only-values.md#copies).
    const typed = this.expectValue(
      value,
      asReadonly(type),
      facts,
      `The value for ${name}`,
      true,
    );
    if (
      type.kind === "enum" &&
      typed.type.kind === "base" &&
      typed.literal === undefined
    ) {
      if (this.ignoring) {
        this.ignoredUses += 1;
      }
      this.requireRaised(
        "InvalidEnumValue",
        value.position,
        this.ignoring,
        `giving a ${typed.type.name} as ${describe(type)}`,
      );
    }
  }

  private create(expression: CreateExpression, facts: Facts): Type {
    const entity = this.stored(
      typeOfSymbol(this.references.get(expression.entity)),
      expression.entity.position,
      "create",
    );
    const args = expression.arguments ?? [];
    if (entity === undefined) {
      for (const argument of args) {
        this.value(argument.value, facts);
      }
      if (expression.data !== undefined) {
        this.value(expression.data, facts);
      }
      return UNCHECKED;
    }
    const owner = entity.symbol.name;
    const fields = this.givenFields(entity);
    const navigation = this.shared.navigationOf(entity.symbol);
    const given = new Set<string>();
    for (const argument of args) {
      const name =
        argument.name?.value ??
        (argument.value.type === "identifier"
          ? argument.value.value
          : undefined);
      const type = name === undefined ? undefined : fields.get(name);
      if (name === undefined || type === undefined) {
        this.report(
          error(
            "unknown-field",
            name === undefined
              ? `Name the field of ${owner} this is for, as in field := value.`
              : `${owner} has no field called ${name}. \`create\` uses the names of its model's fields, and of its navigation fields.`,
            argument.position,
          ),
        );
        this.value(argument.value, facts);
        continue;
      }
      if (expression.data !== undefined && !navigation.has(name)) {
        this.report(
          error(
            "field-with-data",
            `${name} is one of the fields that \`with\` gives, so only navigation fields can be given before it.`,
            argument.position,
          ),
        );
      }
      if (given.has(name)) {
        this.report(
          error(
            "duplicate-argument",
            `${name} is given more than once.`,
            argument.position,
          ),
        );
      }
      given.add(name);
      this.givenField(argument.value, type, name, facts);
    }

    const model = this.modelType(entity);
    if (expression.data !== undefined) {
      if (model === undefined) {
        this.value(expression.data, facts);
      } else {
        this.expectValue(
          expression.data,
          asReadonly(model),
          facts,
          `${owner}'s fields`,
          false,
        );
      }
    }

    const missing = [
      ...(model === undefined || expression.data !== undefined
        ? []
        : [...this.shared.modelFields(model.declaration)].filter(
            ([, field]) => field.required,
          )
      ).map(([name]) => name),
      ...[...navigation]
        .filter(([, { farCardinality }]) => needsOne(farCardinality))
        .map(([name]) => name),
    ].filter((name) => !given.has(name));
    if (missing.length > 0) {
      this.report(
        error(
          "missing-argument",
          `A new ${owner} needs ${missing.join(", ")}.`,
          expression.entity.position,
        ),
      );
    }

    const errors: ModuleSymbol[] = [];
    if (hasIdentity(entity)) {
      errors.push(builtInError("Duplicate"));
    }
    const breaksRelation = [...navigation].some(
      ([name, { farCardinality, nearCardinality }]) =>
        given.has(name) &&
        // The far end may already have as many as it can, or be taken from one that needs it.
        (isSingle(nearCardinality) ||
          (!isSingle(farCardinality) && needsOne(farCardinality))),
    );
    if (breaksRelation) {
      errors.push(builtInError("CardinalityViolation"));
    }
    if (
      model !== undefined &&
      expression.data === undefined &&
      this.shared.defaultsCanFail(model.declaration, given)
    ) {
      errors.push(builtInError("DefaultUnavailable"));
    }
    return result(entity, errors);
  }

  private modelType(
    entity: EntityType,
  ): Extract<Type, { kind: "model" }> | undefined {
    const name = entity.declaration.lines.find(
      (line) => line.type === "modelsBlock",
    )?.models[0];
    const type =
      name === undefined
        ? undefined
        : typeOfSymbol(this.references.get(name));
    return type?.kind === "model" ? type : undefined;
  }

  private update(expression: UpdateExpression, facts: Facts): Type {
    const entity = this.stored(
      this.value(expression.target, facts).type,
      expression.target.position,
      "update",
    );
    const fields =
      entity === undefined ? undefined : this.givenFields(entity);
    const given = new Set<string>();
    for (const item of expression.changes?.items ?? []) {
      if (item.name.type === "builtIn") {
        continue;
      }
      const name =
        item.name.type === "string" ? textOf(item.name) : item.name.value;
      const type = fields?.get(name);
      if (type === undefined) {
        this.value(item.value, facts);
        if (entity !== undefined) {
          this.report(
            error(
              "unknown-field",
              `${entity.symbol.name} has no field called ${name}. \`with\` uses the names of its model's fields, and of its navigation fields.`,
              item.name.position,
            ),
          );
        }
        continue;
      }
      if (given.has(name)) {
        this.report(
          error(
            "duplicate-argument",
            `${name} is given more than once.`,
            item.name.position,
          ),
        );
      }
      given.add(name);
      this.givenField(item.value, type, name, facts);
    }
    if (entity === undefined) {
      return UNCHECKED;
    }
    const errors = [builtInError("NotFound")];
    if (hasIdentity(entity)) {
      errors.push(builtInError("Duplicate"));
    }
    const breaksRelation = [
      ...this.shared.navigationOf(entity.symbol).values(),
    ].some(({ farCardinality, nearCardinality }) =>
      isSingle(farCardinality)
        ? nearCardinality !== "0..*"
        : needsOne(farCardinality) || nearCardinality === "1",
    );
    if (breaksRelation) {
      errors.push(builtInError("CardinalityViolation"));
    }
    return result(VOID, errors);
  }

  /**
   * `create`, `update` or `delete` on its own line must have every error it can give listed, or
   * be ignored, since otherwise data would be lost without a word.
   */
  private requireHandled(
    expression: DataExpression,
    errors: readonly ModuleSymbol[],
  ): void {
    const listed = this.listedErrors();
    const unlisted = errors
      .filter((symbol) => !includes(listed, symbol))
      .map((symbol) => symbol.name);
    if (unlisted.length === 0) {
      return;
    }
    const keyword =
      expression.type === "deleteEntity" ? "delete" : expression.type;
    this.report(
      error(
        "unhandled-error",
        `This \`${keyword}\` can give ${unlisted.join(" or ")}, which would be lost. List ${unlisted.join(" and ")} in \`raises\`, with \`cant::Errors\` imported, give the result a name and check it, or put \`ignore\` before it.`,
        expression.position,
      ),
    );
  }

  private nameType(
    name: Extract<Expression, { type: "identifier" | "qualifiedIdentifier" }>,
    facts: Facts,
  ): Type {
    if (name.type === "identifier") {
      const local = this.locals.get(name);
      if (local !== undefined) {
        // What a name holds can be reached through it, so it isn't only this use's.
        return asHeld(
          facts.get(local.declaration) ??
            this.bindings.get(local.declaration) ??
            UNCHECKED,
        );
      }
    }
    const symbol = this.references.get(name);
    if (symbol?.declaration?.type === "const") {
      return this.constantType(symbol.declaration);
    }
    if (symbol?.declaration?.type === "secret") {
      const { valueType } = symbol.declaration;
      return {
        kind: "secret",
        inner:
          valueType === undefined ? TEXT : typeOf(valueType, this.references),
      };
    }
    return UNCHECKED;
  }

  /** The types of the built-in values (docs/adr/0024-built-in-values.md, 0026, 0037). */
  private builtInType(
    builtIn: Extract<Expression, { type: "builtIn" }>,
    quiet = false,
  ): Type {
    switch (builtIn.name) {
      case "now":
        return DATE_TIME;
      case "subject":
        return { kind: "subject" };
      case "stdin":
        return { kind: "stream", direction: "input" };
      case "stdout":
      case "stderr":
        return { kind: "stream", direction: "output" };
      case "result": {
        const action = this.triggerAction();
        if (action === undefined) {
          return UNCHECKED;
        }
        if (!this.replying) {
          return this.actionResult(action);
        }
        // An error, and an empty optional, each have a reply of their own, so here there is always a value.
        const returned = this.returnType(action);
        if (returned.kind === "void") {
          if (!quiet) {
            this.report(
              error(
                "void-value",
                `${action.name.value} returns VOID, so @result never holds a value.`,
                builtIn.position,
              ),
            );
          }
          return UNCHECKED;
        }
        return returned.kind === "optional" ? returned.inner : returned;
      }
      case "error": {
        // Outside a test case, @error has already been reported as misplaced.
        const action =
          this.trigger?.source.value === "TestCase"
            ? this.triggerAction()
            : undefined;
        if (action === undefined) {
          return UNCHECKED;
        }
        const actionResult = this.actionResult(action);
        if (actionResult.kind !== "result") {
          if (!quiet) {
            this.report(
              error(
                "no-errors",
                `${action.name.value} can't give an error, so @error would never hold one.`,
                builtIn.position,
              ),
            );
          }
          return UNCHECKED;
        }
        return optional(
          actionResult.anyError
            ? { kind: "error" }
            : { kind: "error", among: actionResult.errors },
        );
      }
      case "request":
        // Outside an `HttpRequest` trigger, it has already been reported as misplaced.
        if (this.trigger?.source.value === HTTP_SOURCE && !quiet) {
          this.report(
            error(
              "whole-request",
              "@request can't be used on its own. Use a part of it, such as `@request.path.id`.",
              builtIn.position,
            ),
          );
        }
        return UNCHECKED;
      default:
        // `@message` is typed by its source, which isn't defined yet.
        return UNCHECKED;
    }
  }

  private triggerAction(): ActionDeclaration | undefined {
    const declaration =
      this.trigger === undefined
        ? undefined
        : this.references.get(this.trigger.action)?.declaration;
    return declaration?.type === "action" ? declaration : undefined;
  }

  /** A value interpolated into text must be one that converts to text (docs/adr/0011-converting-values-to-text.md). */
  private interpolated(expression: Expression, facts: Facts): void {
    const type = this.value(expression, facts).type;
    if (type.kind === "optional") {
      this.uncheckedOptional(type, expression.position);
    } else if (type.kind === "secret") {
      this.report(
        error(
          "exposed-secret",
          "A SECRET can't be converted to text. If its value really is meant to be written here, `reveal` it.",
          expression.position,
        ),
      );
    } else if (
      type.kind === "void" ||
      type.kind === "unknown" ||
      type.kind === "nothing" ||
      type.kind === "stream" ||
      type.kind === "page" ||
      (type.kind === "error" &&
        type.symbol === undefined &&
        type.among !== undefined)
    ) {
      this.report(
        error(
          "not-text",
          type.kind === "unknown"
            ? "An UNKNOWN can't be interpolated. Narrow it with `instanceOf` first."
            : type.kind === "stream"
              ? "A stream can't be converted to text."
              : type.kind === "page"
                ? "A page can't be converted to text."
              : type.kind === "error"
                ? "An error can only be converted to text once it has been narrowed to a specific error, or to ERROR."
                : `${describe(type)} has no value, so it can't be interpolated.`,
          expression.position,
        ),
      );
    }
  }

  /** The element type of an array or set value, all of whose elements must have one type (docs/adr/0021-collections.md). */
  private elements(elements: Expression[], facts: Facts): Type {
    let element: Type = NOTHING;
    let fresh = true;
    for (const expression of elements) {
      const type = this.value(expression, facts).type;
      if (type.kind === "optional") {
        this.uncheckedOptional(type, expression.position);
        continue;
      }
      if (this.heldSecret(type, expression.position)) {
        continue;
      }
      fresh &&= isFresh(type);
      if (element.kind === "nothing") {
        element = type;
      } else if (!this.assignable(type, element)) {
        if (this.assignable(element, type)) {
          element = type;
        } else if (
          this.assignable(asReadonly(type), asReadonly(element)) ||
          this.assignable(asReadonly(element), asReadonly(type))
        ) {
          // Neither can be used as the other unless nothing can be put in it.
          element = asReadonly(
            this.assignable(asReadonly(type), asReadonly(element))
              ? element
              : type,
          );
        } else {
          this.report(
            error(
              "type-mismatch",
              `A collection's elements must all have one type, but this is ${describe(type)} and an earlier one is ${describe(element)}.`,
              expression.position,
            ),
          );
        }
      }
    }
    // The type covers every element, so it is only fresh if they all are.
    return fresh ? element : asHeld(element);
  }

  /** Report a `SECRET` put in an object or a collection, which can't hold one (docs/adr/0049-secrets.md). */
  private heldSecret(type: Type, position: Position): boolean {
    if (type.kind !== "secret") {
      return false;
    }
    this.report(
      error(
        "exposed-secret",
        "A SECRET can't be held in an object or a collection. Pass it on its own, or `reveal` it.",
        position,
      ),
    );
    return true;
  }

  private member(
    expression: Extract<Expression, { type: "member" }>,
    facts: Facts,
  ): Type {
    // `Status.Open`: the enum is resolved, and the member checked, by the name resolver.
    const enumSymbol =
      expression.object.type === "identifier" ||
      expression.object.type === "qualifiedIdentifier"
        ? this.references.get(expression.object)
        : undefined;
    if (
      enumSymbol?.typeKind === "enum" &&
      (expression.object.type !== "identifier" ||
        this.locals.get(expression.object) === undefined)
    ) {
      return typeOfSymbol(enumSymbol);
    }
    const object = this.value(expression.object, facts).type;
    return this.memberOf(
      object,
      expression.property,
      expression.object.position,
    );
  }

  /** The type of `object.name`. */
  private memberOf(
    object: Type,
    property: Identifier,
    position: Position,
  ): Type {
    const name = property.value;
    const missing = (owner: string): Type => {
      this.report(
        error(
          "unknown-field",
          `${owner} has no field called ${name}.`,
          property.position,
        ),
      );
      return UNCHECKED;
    };
    // `@id` is the only built-in value that is read as a member, and only of an entity (docs/adr/0024-built-in-values.md).
    if (name.startsWith("@")) {
      if (name !== "@id") {
        this.report(
          error(
            "misplaced-built-in",
            `${name} can't be read as a member. Only an entity's @id can.`,
            property.position,
          ),
        );
        return UNCHECKED;
      }
      if (object.kind === "entity") {
        return TEXT;
      }
      // The rest are reported below, as they are for any other member.
      if (
        !["unchecked", "optional", "unknown", "secret", "subject"].includes(
          object.kind,
        )
      ) {
        this.report(
          error(
            "misplaced-built-in",
            `${capitalise(describe(object))} has no @id. Only an entity has one.`,
            property.position,
          ),
        );
        return UNCHECKED;
      }
    }
    switch (object.kind) {
      case "unchecked":
        return UNCHECKED;
      case "model": {
        const field = this.shared.modelFields(object.declaration).get(name);
        return field === undefined
          ? missing(object.symbol.name)
          : readFrom(object, field.type);
      }
      case "anonymous":
        return object.fields.get(name) ?? missing("This object");
      case "entity": {
        const field = this.shared
          .entityFields(object.symbol, object.declaration)
          .get(name);
        return field ?? missing(`${object.symbol.name}, as exposed,`);
      }
      case "page":
        // docs/adr/0051-storing-and-finding-entities.md#pageof
        return name === "items"
          ? readFrom(object, { kind: "array", element: object.entity })
          : name === "total" || name === "offset" || name === "size"
            ? NUMBER
            : missing("A page");
      case "map":
        // A map's type doesn't say which members it has (docs/adr/0021-collections.md).
        return optional(object.value);
      case "subject":
        if (name === "entityName") {
          return TEXT;
        }
        if (name === "identityFields") {
          return { kind: "array", element: TEXT };
        }
        this.report(
          error(
            "unknown-field",
            `@subject has no field called ${name} until it is narrowed with \`@subject is <entity>\`.`,
            property.position,
          ),
        );
        return UNCHECKED;
      case "error":
        return this.errorMember(object, property);
      case "optional":
        this.uncheckedOptional(object, position);
        return UNCHECKED;
      case "unknown":
        this.report(
          error(
            "unknown-value",
            "An UNKNOWN's fields can't be read. Narrow it with `instanceOf` first.",
            position,
          ),
        );
        return UNCHECKED;
      case "secret":
        this.report(
          error(
            "exposed-secret",
            `A SECRET's fields can't be read until it is revealed, as in (reveal login).${name}.`,
            property.position,
          ),
        );
        return UNCHECKED;
      default:
        this.report(
          error(
            "no-fields",
            `${capitalise(describe(object))} has no fields.`,
            property.position,
          ),
        );
        return UNCHECKED;
    }
  }

  /** An error's only field is `data`, once it is narrowed to an error that has one (docs/adr/0023-error-handling.md). */
  private errorMember(
    object: Extract<Type, { kind: "error" }>,
    property: Identifier,
  ): Type {
    if (property.value !== "data") {
      this.report(
        error(
          "unknown-field",
          `An error's only field is data. Use \`instanceOf\` to find out which error it is.`,
          property.position,
        ),
      );
      return UNCHECKED;
    }
    if (object.symbol === undefined) {
      this.report(
        error(
          "unknown-field",
          "Only a specific error has data. Narrow it with `instanceOf` to the error first.",
          property.position,
        ),
      );
      return UNCHECKED;
    }
    const data =
      object.declaration === undefined
        ? undefined
        : this.shared.dataModelOf(object.declaration);
    if (data === undefined) {
      this.report(
        error(
          "unknown-field",
          `${object.symbol.name} has no data.`,
          property.position,
        ),
      );
      return UNCHECKED;
    }
    return {
      kind: "model",
      symbol: {
        kind: "type",
        typeKind: "model",
        name: data.name.value,
        module: object.symbol.module,
      },
      declaration: data,
    };
  }

  private index(
    expression: Extract<Expression, { type: "index" }>,
    facts: Facts,
  ): Type {
    const object = this.value(expression.object, facts).type;
    const index = this.value(expression.index, facts);
    switch (object.kind) {
      case "unchecked":
        return UNCHECKED;
      case "array":
        if (!this.assignable(index.type, NUMBER)) {
          this.mismatch(
            index.type,
            NUMBER,
            expression.index.position,
            "An index",
          );
        }
        return object.element.kind === "nothing"
          ? UNCHECKED
          : optional(object.element);
      case "map":
        this.interpolated(expression.index, facts);
        return object.value.kind === "nothing"
          ? UNCHECKED
          : optional(object.value);
      case "model":
      case "anonymous":
      case "entity": {
        const fields =
          object.kind === "model"
            ? new Map(
                [...this.shared.modelFields(object.declaration)].map(
                  ([name, field]) => [name, field.type],
                ),
              )
            : object.kind === "entity"
              ? this.shared.entityFields(object.symbol, object.declaration)
              : object.fields;
        // A literal name works exactly like `.name` (docs/adr/0027-object-shapes.md).
        if (
          expression.index.type === "string" &&
          expression.index.parts.every((part) => part.type === "text")
        ) {
          const name = textOf(expression.index);
          const field = fields.get(name);
          if (field === undefined) {
            this.report(
              error(
                "unknown-field",
                `${describe(object)} has no field called ${name}.`,
                expression.index.position,
              ),
            );
            return UNCHECKED;
          }
          return readFrom(object, field);
        }
        // The index is a field's name, so it's text, as a map's key is (docs/adr/0049-secrets.md).
        if (isSecret(index.type)) {
          this.interpolated(expression.index, facts);
        }
        const types = [...fields.values()].map((type) =>
          type.kind === "optional" ? type.inner : type,
        );
        const first = types[0];
        const found =
          first !== undefined &&
          types.every(
            (type) =>
              this.assignable(type, first) && this.assignable(first, type),
          )
            ? first
            : types.some(holdsReadonly)
              ? asReadonly(UNKNOWN)
              : UNKNOWN;
        return optional(readFrom(object, found));
      }
      case "set":
        this.report(
          error(
            "set-index",
            "A set's elements have no indexes, so they can't be reached with [ ].",
            expression.position,
          ),
        );
        return UNCHECKED;
      case "optional":
        this.uncheckedOptional(object, expression.object.position);
        return UNCHECKED;
      default:
        this.report(
          error(
            "no-index",
            `${describe(object)} can't be indexed.`,
            expression.object.position,
          ),
        );
        return UNCHECKED;
    }
  }

  private call(
    expression: Extract<Expression, { type: "call" }>,
    facts: Facts,
  ): Type {
    const callee = expression.callee;
    const symbol =
      callee.type === "identifier" || callee.type === "qualifiedIdentifier"
        ? this.references.get(callee)
        : undefined;
    const action = symbol?.declaration;
    if (action?.type !== "action") {
      // A standard library action, whose signature isn't written down yet, or a call the
      // name resolver has already reported.
      for (const argument of expression.arguments) {
        this.value(argument.value, facts);
      }
      if (
        symbol?.module === "cant::Collections" &&
        (symbol.name === "add" || symbol.name === "remove")
      ) {
        this.navigationChange(expression);
      }
      return UNCHECKED;
    }
    if (action.typeParameters !== undefined) {
      return this.genericCall(action, expression, facts, symbol);
    }
    let converted = false;
    for (const [argument, parameter] of this.matchArguments(
      action,
      expression.arguments,
    )) {
      if (parameter === undefined) {
        this.value(argument.value, facts);
      } else if (
        this.argument(
          argument.value,
          parameter.valueType,
          parameter.optional,
          facts,
          parameter.name.value,
        )
      ) {
        converted = true;
      }
    }
    // An argument converted to an enum when the program runs can fail, as part of the call's
    // result (docs/adr/0013-enums.md).
    return this.actionResult(
      action,
      converted ? [builtInError("InvalidEnumValue")] : [],
    );
  }

  /**
   * A call to a standard library action with type parameters (docs/adr/0043-standard-library-generics.md).
   * The types its parameters stand for are worked out from the arguments, in the order the
   * parameters are declared, and then each argument is checked against its parameter's type with
   * them, so `concat`'s two collections must be of the same type, and the call's result has it too.
   */
  private genericCall(
    action: ActionDeclaration,
    expression: Extract<Expression, { type: "call" }>,
    facts: Facts,
    symbol: ModuleSymbol | undefined,
  ): Type {
    const order = new Map(
      action.parameters.map((parameter, index) => [parameter, index]),
    );
    const given: { argument: Argument; parameter: Parameter; typed: Typed }[] =
      [];
    for (const [argument, parameter] of this.matchArguments(
      action,
      expression.arguments,
    )) {
      const typed = this.value(argument.value, facts);
      // A type parameter could stand for a SECRET, which would let it be held in a collection.
      if (isSecret(typed.type)) {
        this.report(
          error(
            "exposed-secret",
            `${action.name.value} can't be given a SECRET.`,
            argument.value.position,
          ),
        );
        continue;
      }
      if (parameter !== undefined) {
        given.push({ argument, parameter, typed });
      }
    }
    given.sort(
      (a, b) => (order.get(a.parameter) ?? 0) - (order.get(b.parameter) ?? 0),
    );

    const bindings: TypeBindings = new Map();
    const settled = new Set<string>();
    for (const { parameter, typed } of given) {
      this.bindTypes(
        typeOf(parameter.valueType, this.references),
        typed.type,
        bindings,
        settled,
      );
    }

    for (const { argument, parameter, typed } of given) {
      const declared = substitute(
        typeOf(parameter.valueType, this.references),
        bindings,
        "bound",
      );
      const target = parameter.optional ? optional(declared) : declared;
      this.shared.expected.set(argument.value, target);
      const options: AssignOptions = {
        enumConversion: true,
        ...(typed.literal !== undefined && { literal: typed.literal }),
      };
      if (!this.assignable(typed.type, target, options)) {
        this.mismatch(
          typed.type,
          declared,
          argument.value.position,
          `The argument for ${parameter.name.value}`,
        );
      }
    }

    if (symbol?.module === "cant::Collections" && symbol.name === "copy") {
      const value = given[0];
      if (value !== undefined) {
        this.checkCopied(value.typed.type, value.argument.value.position);
      }
      // Everything inside is copied too, so nothing in the result is `readonly`.
      for (const [name, type] of bindings) {
        bindings.set(name, asCopied(type));
      }
      return asFresh(this.actionResult(action, [], bindings));
    }

    // Changing a relationship is a statement that can raise CardinalityViolation, which `ignore`
    // before it ignores (docs/adr/0035-entity-relationships.md), so its type isn't checked.
    if (
      symbol?.module === "cant::Collections" &&
      (symbol.name === "add" || symbol.name === "remove") &&
      this.navigationChange(expression)
    ) {
      return UNCHECKED;
    }
    return this.actionResult(action, [], bindings);
  }

  /** `cant::Collections`'s `copy` takes a collection or an object (docs/adr/0054-read-only-values.md#copies). */
  private checkCopied(type: Type, position: Position): void {
    if (type.kind === "optional") {
      this.uncheckedOptional(type, position);
    } else if (
      ![
        "array",
        "map",
        "set",
        "model",
        "anonymous",
        "unknown",
        "unchecked",
      ].includes(type.kind)
    ) {
      this.report(
        error(
          "type-mismatch",
          `Only a collection or an object can be copied, but this is ${describe(type)}.`,
          position,
        ),
      );
    }
  }

  /**
   * Work out what the type parameters in a parameter's type stand for, from the type of the
   * argument given for it. A type parameter keeps the first type it is given, unless a later
   * argument's type is wider, such as `[NUMBER]` after the `[NOTHING]` of an empty array. Types
   * that don't match are left for the check that follows.
   *
   * A type parameter for what is in a collection that the action can change, such as `add`'s, is
   * `settled` by that collection, so that nothing else can be put in it.
   */
  private bindTypes(
    declared: Type,
    given: Type,
    bindings: TypeBindings,
    settled: Set<string>,
  ): void {
    const held = (inner: Type, found: Type): void => {
      this.bindTypes(inner, found, bindings, settled);
      if (
        inner.kind === "variable" &&
        !isReadonly(declared) &&
        bindings.has(inner.name)
      ) {
        settled.add(inner.name);
      }
    };
    switch (declared.kind) {
      case "variable": {
        // An empty collection's NOTHING, or a value this pass doesn't check, says nothing about it.
        if (
          given.kind === "nothing" ||
          given.kind === "unchecked" ||
          given.kind === "optional"
        ) {
          return;
        }
        // `C` can also be the type of a new collection that the action gives, so for `readonly C`,
        // only what is inside is still `readonly` (docs/adr/0054-read-only-values.md#the-standard-library).
        const type = isReadonly(declared) ? holderOf(given) : given;
        if (
          declared.bound !== undefined &&
          !this.assignable(type, declared.bound)
        ) {
          return;
        }
        const bound = bindings.get(declared.name);
        if (
          bound === undefined ||
          (!settled.has(declared.name) &&
            !this.assignable(type, bound) &&
            this.assignable(bound, type))
        ) {
          bindings.set(declared.name, type);
        }
        return;
      }
      case "array":
      case "set":
        if (given.kind === declared.kind) {
          held(declared.element, given.element);
        }
        return;
      case "map":
        if (given.kind === "map") {
          held(declared.value, given.value);
        } else if (given.kind === "anonymous") {
          // An object value can be a map (docs/adr/0021-collections.md).
          for (const field of given.fields.values()) {
            this.bindTypes(declared.value, field, bindings, settled);
          }
        }
        return;
      case "collection": {
        const element =
          given.kind === "array" || given.kind === "set"
            ? given.element
            : given.kind === "map"
              ? given.value
              : undefined;
        if (element !== undefined) {
          held(declared.element, element);
        }
        return;
      }
      case "optional":
        this.bindTypes(
          declared.inner,
          given.kind === "optional" ? given.inner : given,
          bindings,
          settled,
        );
        return;
      default:
        return;
    }
  }

  /**
   * `add` or `remove` on a to-many navigation field changes a relationship, so it is treated as
   * a statement that can raise CardinalityViolation (docs/adr/0035-entity-relationships.md).
   */
  private navigationChange(
    expression: Extract<Expression, { type: "call" }>,
  ): boolean {
    const set =
      expression.arguments.find((argument) => argument.name?.value === "set") ??
      expression.arguments[0];
    const target = set?.value;
    if (target?.type !== "member") {
      return false;
    }
    const object = this.usedType(target.object);
    if (
      object?.kind !== "entity" ||
      !this.shared.navigationOf(object.symbol).has(target.property.value)
    ) {
      return false;
    }
    this.requireRaised(
      "CardinalityViolation",
      expression.position,
      this.ignoring,
      "changing a relationship",
    );
    // On its own line, it ends the action with the error, as an assignment does.
    if (!this.ignoring) {
      this.shared.deferred.set(expression, [
        builtInError("CardinalityViolation"),
      ]);
    }
    return true;
  }

  /** Whether the expression being checked is under `ignore`. */
  private ignoring = false;
  /** How many results have been used inside the operand of an `ignore`, which covers them. */
  private ignoredUses = 0;

  /** Pair each argument with the parameter it is for, with the short forms of docs/adr/0020-action-parameters.md. */
  private matchArguments(
    action: ActionDeclaration,
    args: Argument[],
  ): [Argument, Parameter | undefined][] {
    const byName = new Map(
      action.parameters.map((parameter) => [parameter.name.value, parameter]),
    );
    const required = action.parameters.filter(
      (parameter) => !parameter.optional,
    );
    return args.map((argument) => {
      if (argument.name !== undefined) {
        return [argument, byName.get(argument.name.value)];
      }
      if (
        argument.value.type === "identifier" &&
        byName.has(argument.value.value)
      ) {
        return [argument, byName.get(argument.value.value)];
      }
      if (args.length === 1 && required.length === 1) {
        return [argument, required[0]];
      }
      return [argument, undefined];
    });
  }

  private unary(
    expression: Extract<Expression, { type: "unary" }>,
    facts: Facts,
  ): Type {
    if (expression.operator === "ignore") {
      // `ignore` covers its operand's result, and every result used inside the operand.
      const { ignoring, ignoredUses } = this;
      this.ignoring = true;
      const operand = this.expression(expression.argument, facts).type;
      this.ignoring = ignoring;
      this.markHandled(expression.argument);
      if (
        operand.kind !== "result" &&
        operand.kind !== "unchecked" &&
        this.ignoredUses === ignoredUses
      ) {
        this.report(
          error(
            "nothing-to-ignore",
            `\`ignore\` is for a value that may hold an error, but this is ${describe(operand)}.`,
            expression.argument.position,
          ),
        );
      }
      return asIgnored(operand);
    }
    const operand = this.value(expression.argument, facts).type;
    switch (expression.operator) {
      case "!":
        if (!this.assignable(operand, BOOLEAN)) {
          this.mismatch(
            operand,
            BOOLEAN,
            expression.argument.position,
            "`!`'s operand",
          );
        }
        return BOOLEAN;
      case "-":
        if (isBase(operand, "DURATION")) {
          return DURATION;
        }
        if (!this.assignable(operand, NUMBER)) {
          this.mismatch(
            operand,
            NUMBER,
            expression.argument.position,
            "`-`'s operand",
          );
        }
        return NUMBER;
      case "reveal":
        if (operand.kind === "secret") {
          return operand.inner;
        }
        if (operand.kind === "optional") {
          this.uncheckedOptional(operand, expression.argument.position);
        } else if (operand.kind !== "unchecked") {
          this.report(
            error(
              "not-secret",
              `\`reveal\` only applies to a SECRET, but this is ${describe(operand)}.`,
              expression.argument.position,
            ),
          );
        }
        return UNCHECKED;
      case "isEmpty":
        if (operand.kind !== "optional" && operand.kind !== "unchecked") {
          this.report(
            error(
              "not-optional",
              `\`isEmpty\` only applies to an optional, but this is ${describe(operand)}, which always has a value.`,
              expression.argument.position,
            ),
          );
        }
        return BOOLEAN;
    }
  }

  private binary(
    expression: Extract<Expression, { type: "binary" }>,
    facts: Facts,
  ): Type {
    const { operator } = expression;

    if (operator === "and" || operator === "or") {
      this.condition(expression.left, facts, `\`${operator}\`'s left operand`);
      // The right operand only runs when the left one didn't decide, so it gets that narrowing.
      const rightFacts = extend(
        facts,
        this.narrow(expression.left, operator === "and", facts),
      );
      this.condition(
        expression.right,
        rightFacts,
        `\`${operator}\`'s right operand`,
      );
      return BOOLEAN;
    }

    // `orElse` doesn't use an optional's value unless it has one, but it does use a result.
    const left = this.value(expression.left, facts).type;
    const right = this.value(expression.right, facts).type;
    if (left.kind === "unchecked" || right.kind === "unchecked") {
      return operator === "orElse"
        ? right.kind === "optional"
          ? right
          : UNCHECKED
        : isComparison(operator)
          ? BOOLEAN
          : UNCHECKED;
    }

    if (operator === "orElse") {
      return this.orElse(expression, left, right);
    }

    // Operators other than `orElse` use an optional's value, so it must be checked first.
    for (const [type, side] of [
      [left, expression.left],
      [right, expression.right],
    ] as const) {
      if (type.kind === "optional") {
        this.uncheckedOptional(type, side.position);
        return isComparison(operator) ? BOOLEAN : UNCHECKED;
      }
    }

    // Comparing a secret would give away something about its value (docs/adr/0049-secrets.md).
    if (
      isComparison(operator) &&
      (left.kind === "secret" || right.kind === "secret")
    ) {
      this.report(
        error(
          "exposed-secret",
          `A SECRET can't be compared with \`${operator}\`. \`reveal\` it first.`,
          expression.position,
        ),
      );
      return BOOLEAN;
    }

    if (operator === "==" || operator === "!=") {
      if (!this.comparable(left, right)) {
        this.report(
          error(
            "type-mismatch",
            `${capitalise(describe(left))} and ${describe(right)} can't be compared: they have different types.`,
            expression.position,
          ),
        );
      }
      return BOOLEAN;
    }
    if (
      operator === "<" ||
      operator === "<=" ||
      operator === ">" ||
      operator === ">="
    ) {
      const ordered = orderedType(left);
      if (ordered === undefined || orderedType(right) !== ordered) {
        this.report(
          error(
            "type-mismatch",
            ordered === undefined
              ? `Values of ${describe(left)} can't be ordered. NUMBER, DATE_TIME, DURATION and TEXT can, and enums of them.`
              : `${capitalise(describe(left))} and ${describe(right)} can't be ordered against each other.`,
            expression.position,
          ),
        );
      }
      return BOOLEAN;
    }
    if (operator === "in") {
      return this.inOperator(expression, left, right);
    }
    return this.arithmetic(expression, left, right);
  }

  private orElse(
    expression: Extract<Expression, { type: "binary" }>,
    left: Type,
    right: Type,
  ): Type {
    if (left.kind !== "optional") {
      this.report(
        error(
          "not-optional",
          `\`orElse\` needs an optional on its left, but this is ${describe(left)}, which always has a value.`,
          expression.left.position,
        ),
      );
      return right;
    }
    let value = left.inner;
    let fallback = right.kind === "optional" ? right.inner : right;
    const related = (a: Type, b: Type): boolean =>
      this.assignable(a, b) || this.assignable(b, a);
    const fits = related(fallback, value);
    // Whichever it gives, the result can't be changed if one of them can't be, or if what could
    // be put in it wouldn't fit them both (docs/adr/0055-collections-of-wider-types.md).
    if (!fits && related(asReadonly(fallback), asReadonly(value))) {
      value = asReadonly(value);
      fallback = asReadonly(fallback);
    } else if (!fits) {
      this.report(
        error(
          "type-mismatch",
          `The fallback must be ${describe(left.inner)} or ${describe(left)}, but this is ${describe(right)}.`,
          expression.right.position,
        ),
      );
    }
    // The result has the fallback's type (docs/adr/0016-handling-optional-values.md).
    const chosen = this.assignable(value, fallback) ? fallback : value;
    const given = isFresh(value) && isFresh(fallback) ? chosen : asHeld(chosen);
    return right.kind === "optional" ? optional(given) : given;
  }

  /** `==` and `!=` need operands of one type, except enums, compared by value, and UNKNOWN (docs/adr/0019-operators.md). */
  private comparable(left: Type, right: Type): boolean {
    // A stream isn't a value of UNKNOWN (docs/adr/0040-standard-streams.md).
    if (left.kind === "unknown" || right.kind === "unknown") {
      return !holdsStream(left) && !holdsStream(right);
    }
    if (left.kind === "enum" && right.kind === "enum") {
      return left.valueType === right.valueType;
    }
    if (left.kind === "enum") {
      return right.kind === "base" && right.name === left.valueType;
    }
    if (right.kind === "enum") {
      return left.kind === "base" && left.name === right.valueType;
    }
    if (left.kind === "error" || right.kind === "error") {
      return false;
    }
    // Comparing changes nothing.
    const [a, b] = [asReadonly(left), asReadonly(right)];
    return this.assignable(a, b) || this.assignable(b, a);
  }

  private inOperator(
    expression: Extract<Expression, { type: "binary" }>,
    value: Type,
    collection: Type,
  ): Type {
    switch (collection.kind) {
      case "array":
      case "set":
        if (
          collection.element.kind !== "nothing" &&
          !this.comparable(value, collection.element)
        ) {
          this.report(
            error(
              "type-mismatch",
              `${describe(value)} can't be in ${describe(collection)}: its elements are ${describe(collection.element)}.`,
              expression.left.position,
            ),
          );
        }
        return BOOLEAN;
      case "map":
        // `in` checks a map's member names, which can be any value that converts to text.
        this.interpolated(expression.left, NO_FACTS);
        return BOOLEAN;
      default:
        this.report(
          error(
            "type-mismatch",
            `\`in\` needs an array, a map or a set on its right, but this is ${describe(collection)}.`,
            expression.right.position,
          ),
        );
        return BOOLEAN;
    }
  }

  /** The arithmetic operators, on numbers, and on dates and durations (docs/adr/0019-operators.md, 0026). */
  private arithmetic(
    expression: Extract<Expression, { type: "binary" }>,
    left: Type,
    right: Type,
  ): Type {
    const { operator } = expression;
    const is = (
      type: Type,
      name: "NUMBER" | "DATE_TIME" | "DURATION",
    ): boolean =>
      isBase(type, name) || (type.kind === "enum" && type.valueType === name);
    let type: Type | undefined;
    if (is(left, "NUMBER") && is(right, "NUMBER")) {
      type = NUMBER;
    } else if (
      operator === "+" &&
      ((is(left, "DATE_TIME") && is(right, "DURATION")) ||
        (is(left, "DURATION") && is(right, "DATE_TIME")))
    ) {
      type = DATE_TIME;
    } else if (
      operator === "-" &&
      is(left, "DATE_TIME") &&
      is(right, "DURATION")
    ) {
      type = DATE_TIME;
    } else if (
      operator === "-" &&
      is(left, "DATE_TIME") &&
      is(right, "DATE_TIME")
    ) {
      type = DURATION;
    } else if (
      (operator === "+" || operator === "-") &&
      is(left, "DURATION") &&
      is(right, "DURATION")
    ) {
      type = DURATION;
    } else if (
      operator === "*" &&
      ((is(left, "DURATION") && is(right, "NUMBER")) ||
        (is(left, "NUMBER") && is(right, "DURATION")))
    ) {
      type = DURATION;
    } else if (
      operator === "/" &&
      is(left, "DURATION") &&
      is(right, "NUMBER")
    ) {
      type = DURATION;
    } else if (
      operator === "/" &&
      is(left, "DURATION") &&
      is(right, "DURATION")
    ) {
      type = NUMBER;
    }

    if (type === undefined) {
      const hint =
        operator === "+" && (isBase(left, "TEXT") || isBase(right, "TEXT"))
          ? ' `+` doesn\'t join text: interpolate instead, as in "${a}${b}".'
          : "";
      this.report(
        error(
          "type-mismatch",
          `\`${operator}\` can't be used on ${describe(left)} and ${describe(right)}.${hint}`,
          expression.position,
        ),
      );
      return UNCHECKED;
    }
    return operator === "/" || operator === "%"
      ? this.division(expression, type)
      : type;
  }

  /**
   * `/` and `%` raise DivisionByZero, and `%` FractionalModulo, unless the compiler can tell they
   * can't, from constant operands (docs/adr/0019-operators.md, 0023).
   */
  private division(
    expression: Extract<Expression, { type: "binary" }>,
    type: Type,
  ): Type {
    const divisor = this.constant(expression.right);
    if (
      (divisor?.kind === "number" || divisor?.kind === "duration") &&
      divisor.value === 0
    ) {
      this.report(
        error(
          "division-by-zero",
          "This divides by zero.",
          expression.right.position,
        ),
      );
      return type;
    }
    const errors: ModuleSymbol[] =
      divisor === undefined ? [builtInError("DivisionByZero")] : [];
    if (expression.operator === "%") {
      const dividend = this.constant(expression.left);
      const fractional = [dividend, divisor].some(
        (value) => value?.kind === "number" && !Number.isInteger(value.value),
      );
      if (fractional) {
        this.report(
          error(
            "fractional-modulo",
            "`%` only works on whole numbers.",
            expression.position,
          ),
        );
      } else if (dividend === undefined || divisor === undefined) {
        errors.push(builtInError("FractionalModulo"));
      }
    }
    return result(type, errors);
  }

  /** The value of a constant expression, if it has one (docs/adr/0023-error-handling.md). */
  private constant(expression: Expression): Value | undefined {
    return this.shared.constantValues.value(
      expression,
      this.locals,
      this.localValues,
    );
  }

  /** The value of a `NUMBER` constant expression, if it has one. */
  private constantNumber(expression: Expression): number | undefined {
    const value = this.constant(expression);
    return value?.kind === "number" ? value.value : undefined;
  }

  /** The group in `within` must be a group entity (docs/adr/0010-security.md). */
  private group(expression: Expression, facts: Facts): void {
    const type = this.value(expression, facts).type;
    if (type.kind === "unchecked") {
      return;
    }
    if (type.kind === "optional") {
      this.uncheckedOptional(type, expression.position);
      return;
    }
    if (
      type.kind !== "entity" ||
      !type.declaration.lines.some((line) => line.type === "groupLine")
    ) {
      this.report(
        error(
          "not-a-group",
          `\`within\` needs a group entity, but this is ${describe(type)}.`,
          expression.position,
        ),
      );
    }
  }

  // ----- Narrowing: docs/adr/0016-handling-optional-values.md, 0023, 0033, 0010 -----

  /** The type a name has now, without checking the expression again. */
  private peek(expression: Expression, facts: Facts): Type {
    const key = this.key(expression);
    if (key === undefined) {
      return UNCHECKED;
    }
    if (typeof key === "string") {
      return facts.get(key) ?? UNCHECKED;
    }
    const type = facts.get(key) ?? this.bindings.get(key) ?? UNCHECKED;
    return type.kind === "result" ? type.value : type;
  }

  /** The type a key has now: a local's binding, or a built-in's. */
  private typeOfKey(key: Identifier | string, facts: Facts): Type {
    const known = facts.get(key);
    if (known !== undefined) {
      return known;
    }
    if (typeof key !== "string") {
      return this.bindings.get(key) ?? UNCHECKED;
    }
    return UNCHECKED;
  }

  /** Record which errors an `instanceOf` checks a held result for. */
  private recordCheck(
    expression: Extract<Expression, { type: "instanceOf" }>,
  ): void {
    if (expression.value.type !== "identifier") {
      return;
    }
    const declaration = this.locals.get(expression.value)?.declaration;
    const held =
      declaration === undefined ? undefined : this.held.get(declaration);
    if (held === undefined) {
      return;
    }
    if (expression.target.type === "errorType") {
      held.handled = true;
      return;
    }
    const symbol =
      expression.target.type === "identifier" ||
      expression.target.type === "qualifiedIdentifier"
        ? this.references.get(expression.target)
        : undefined;
    if (symbol?.typeKind === "error") {
      held.checked.add(symbolKey(symbol));
    }
  }

  /** What a condition being `truth` says about the names in it. */
  private narrow(condition: Expression, truth: boolean, facts: Facts): Facts {
    switch (condition.type) {
      case "unary": {
        if (condition.operator === "!") {
          return this.narrow(condition.argument, !truth, facts);
        }
        if (condition.operator !== "isEmpty") {
          return NO_FACTS;
        }
        const key = this.key(condition.argument);
        if (key === undefined || truth) {
          return NO_FACTS;
        }
        const found =
          key === "@error"
            ? this.typeOfKeyOrBuiltIn(key, condition.argument, facts)
            : this.typeOfKey(key, facts);
        // `isEmpty` uses a result, so the code after it only runs when the result holds a value.
        const type = found.kind === "result" ? found.value : found;
        return type.kind === "optional"
          ? new Map([[key, type.inner]])
          : NO_FACTS;
      }
      case "binary": {
        if (condition.operator === "and" && truth) {
          const left = this.narrow(condition.left, true, facts);
          return extend(
            left,
            this.narrow(condition.right, true, extend(facts, left)),
          );
        }
        if (condition.operator === "or" && !truth) {
          const left = this.narrow(condition.left, false, facts);
          return extend(
            left,
            this.narrow(condition.right, false, extend(facts, left)),
          );
        }
        return NO_FACTS;
      }
      case "instanceOf":
        return this.narrowInstanceOf(condition, truth, facts);
      case "isPredicate": {
        if (!truth || condition.subjectType.type !== "identifier") {
          return NO_FACTS;
        }
        const symbol = this.references.get(condition.subjectType);
        return symbol === undefined
          ? NO_FACTS
          : new Map([["@subject", typeOfSymbol(symbol)]]);
      }
      default:
        return NO_FACTS;
    }
  }

  private typeOfKeyOrBuiltIn(
    key: string,
    expression: Expression,
    facts: Facts,
  ): Type {
    const known = facts.get(key);
    if (known !== undefined) {
      return known;
    }
    return expression.type === "builtIn"
      ? this.builtInType(expression, true)
      : UNCHECKED;
  }

  /**
   * `instanceOf` narrows a value to the type it tests when it is `true`. On a result, or an
   * error, it also narrows when it is `false`: the error it tests is ruled out, and once every
   * error is, a result is narrowed to its value (docs/adr/0023-error-handling.md, 0033).
   */
  private narrowInstanceOf(
    condition: Extract<Expression, { type: "instanceOf" }>,
    truth: boolean,
    facts: Facts,
  ): Facts {
    const key = this.key(condition.value);
    if (key === undefined) {
      return NO_FACTS;
    }
    const current =
      typeof key === "string" && condition.value.type === "builtIn"
        ? this.typeOfKeyOrBuiltIn(key, condition.value, facts)
        : this.typeOfKey(key, facts);

    const target: Type =
      condition.target.type === "errorType"
        ? { kind: "error" }
        : typeOf(condition.target, this.references);

    if (target.kind === "error") {
      const errors =
        current.kind === "result"
          ? current.errors
          : current.kind === "error" && current.symbol === undefined
            ? (current.among ?? [])
            : current.kind === "error"
              ? [current.symbol].filter((symbol) => symbol !== undefined)
              : [];
      const anyError =
        current.kind === "result"
          ? current.anyError
          : current.kind === "error" &&
            current.symbol === undefined &&
            current.among === undefined;
      if (current.kind !== "result" && current.kind !== "error") {
        return NO_FACTS;
      }
      if (truth) {
        if (target.symbol === undefined) {
          return new Map<Identifier | string, Type>([
            [
              key,
              anyError ? { kind: "error" } : { kind: "error", among: errors },
            ],
          ]);
        }
        return new Map([[key, target]]);
      }
      // `false`: the tested error is ruled out, or every error, for `ERROR`.
      if (current.kind !== "result") {
        return NO_FACTS;
      }
      if (target.symbol === undefined) {
        return new Map([[key, current.value]]);
      }
      const symbol = target.symbol;
      const left = errors.filter((other) => !sameSymbol(other, symbol));
      const rest = result(current.value, left, anyError);
      return new Map([
        [key, current.ignored === true ? asIgnored(rest) : rest],
      ]);
    }

    if (!truth) {
      return NO_FACTS;
    }
    // A `readonly` value stays so (docs/adr/0054-read-only-values.md#unknown).
    // Something else could hold a collection as another type, so nothing can be put in it, unless
    // it already had this one (docs/adr/0055-collections-of-wider-types.md#instanceof).
    const known = current.kind === "result" ? current.value : current;
    const narrowed =
      holdsReadonly(current) ||
      (isCollection(target) &&
        !(this.assignable(target, known) && this.assignable(known, optional(target))))
        ? asReadonly(target)
        : target;
    return new Map([
      [key, condition.optional ? optional(narrowed) : narrowed],
    ]);
  }

  /** The key narrowing records a name under: its declaration, for a local, or `@name`. */
  private key(expression: Expression): Identifier | string | undefined {
    if (expression.type === "builtIn") {
      return `@${expression.name}`;
    }
    if (expression.type === "identifier") {
      return this.locals.get(expression)?.declaration;
    }
    return undefined;
  }
}

/** Whether an action that lists `listed` lists `symbol`. */
const includes = (
  listed: readonly ModuleSymbol[] | "all",
  symbol: ModuleSymbol,
): boolean =>
  listed === "all" || listed.some((other) => sameSymbol(other, symbol));

type Parameter = ActionDeclaration["parameters"][number];

const capitalise = (text: string): string =>
  text.charAt(0).toUpperCase() + text.slice(1);

const isComparison = (operator: string): boolean =>
  ["==", "!=", "<", "<=", ">", ">=", "in"].includes(operator);

/** The type a value is ordered as, if it can be ordered (docs/adr/0019-operators.md). */
function orderedType(type: Type): string | undefined {
  const name =
    type.kind === "base"
      ? type.name
      : type.kind === "enum"
        ? type.valueType
        : undefined;
  return name === "NUMBER" ||
    name === "DATE_TIME" ||
    name === "DURATION" ||
    name === "TEXT"
    ? name
    : undefined;
}

/** Whether a type is a collection's, optional or not. */
const isCollection = (type: Type): boolean =>
  type.kind === "optional"
    ? isCollection(type.inner)
    : type.kind === "array" || type.kind === "set" || type.kind === "map";

/** Whether a data store can order values of a type, in a condition or `orderBy` (docs/adr/0050-data-stores.md). */
const sortable = (type: Type): boolean =>
  orderedType(type) !== undefined &&
  (type.kind !== "enum" ||
    type.valueType === "TEXT" ||
    type.valueType === "NUMBER");

/** Whether an entity must have at least one at the end of a relation with this cardinality. */
const needsOne = (cardinality: Cardinality): boolean =>
  cardinality === "1" || cardinality === "1..*";

const hasIdentity = (entity: EntityType): boolean =>
  entity.declaration.lines.some((line) => line.type === "identityLine");

const textOf = (literal: {
  parts: { type: string; value?: unknown }[];
}): string =>
  literal.parts
    .map((part) =>
      part.type === "text" && typeof part.value === "string" ? part.value : "",
    )
    .join("");

/** Whether a loop body can `break` out of its own loop. */
function breaks(statements: Statement[]): boolean {
  return statements.some((statement) => {
    if (statement.type === "break") {
      return true;
    }
    if (statement.type === "if") {
      return statement.children.some((branch) =>
        branch.type === "if" ? breaks([branch]) : breaks(branch.children),
      );
    }
    return false;
  });
}
