import type { Position } from 'unist';
import type { BinaryExpression, BinaryOperator, Expression, Identifier, Name, UnaryExpression } from './ast.ts';
import {
  boolean,
  compare,
  DATE_TIME_LIMIT,
  dateTimeMilliseconds,
  durationMilliseconds,
  equal,
  number,
  text,
  baseOf,
  toText,
  type BaseValue,
  type Value,
} from './values.ts';

/**
 * What the names in an expression mean. The compiler and the interpreter each provide one, from
 * their own view of the program: the compiler from its symbol tables, the interpreter from a
 * compiled program (docs/adr/0039-compiled-programs.md).
 */
export interface EvaluationScope {
  /** The value a name has, or `undefined` if it isn't known before the program runs. */
  value(name: Name): Value | undefined;
  /** The value of `member` of the enum `object` names, or `undefined` if `object` doesn't name an enum. */
  enumMember(object: Name, member: Identifier): Value | undefined;
}

/** A built-in error that an expression raises (docs/adr/0019-operators.md, 0023). */
export type RaisedError = 'DivisionByZero' | 'FractionalModulo';

/** What evaluating an expression gives. */
export type Evaluation =
  | { kind: 'value'; value: Value }
  /** It raises a built-in error, at `position`. */
  | { kind: 'error'; error: RaisedError; position: Position }
  /** It panics, at `position` (docs/adr/0023-error-handling.md). */
  | { kind: 'panic'; message: string; position: Position }
  /** `expression` isn't a constant expression, so its value isn't known (docs/adr/0023-error-handling.md). */
  | { kind: 'notConstant'; expression: Expression };

/** A value the caller can't work with, such as an operand of the wrong type, ends evaluation. */
class Stop extends Error {
  readonly result: Exclude<Evaluation, { kind: 'value' }>;
  constructor(result: Exclude<Evaluation, { kind: 'value' }>) {
    super(result.kind);
    this.result = result;
  }
}

/**
 * Evaluate a constant expression (docs/adr/0023-error-handling.md, 0034): literals, strings,
 * enum members, constants, objects, collections (docs/adr/0054-read-only-values.md), and the operators on them (docs/adr/0019-operators.md,
 * 0026). Anything else, such as a call, or reading from a collection, is not a constant expression.
 *
 * The compiler has already checked the expression's types, so an operand of the wrong type ends
 * evaluation as not constant rather than being reported again.
 */
export function evaluate(expression: Expression, scope: EvaluationScope): Evaluation {
  try {
    return { kind: 'value', value: new Evaluator(scope).value(expression) };
  } catch (stop) {
    if (stop instanceof Stop) {
return stop.result;
}
    throw stop;
  }
}

class Evaluator {
  private readonly scope: EvaluationScope;

  constructor(scope: EvaluationScope) {
    this.scope = scope;
  }

  value(expression: Expression): Value {
    switch (expression.type) {
      case 'number':
        return number(expression.value);
      case 'boolean':
        return boolean(expression.value);
      case 'dateTime':
        return { kind: 'dateTime', value: dateTimeMilliseconds(expression.value) };
      case 'duration':
        return { kind: 'duration', value: durationMilliseconds(expression.value) };
      case 'string':
        return text(
          expression.parts.map((part) => (part.type === 'text' ? part.value : toText(this.value(part.expression)))).join(''),
        );
      case 'identifier':
      case 'qualifiedIdentifier':
        return this.scope.value(expression) ?? notConstant(expression);
      case 'object': {
        const members: [string, Value][] = [];
        for (const item of expression.items) {
          // A built-in name, such as `@entity` in a test case's subject, names a type, not a
          // value (docs/adr/0037-test-case-trigger-source.md), so it isn't a member.
          if (item.name.type === 'builtIn') {
continue;
}
          const name = item.name.type === 'identifier' ? item.name.value : this.text(item.name);
          members.push([name, this.value(item.value)]);
        }
        return { kind: 'object', members };
      }
      case 'array':
        return { kind: 'array', elements: expression.elements.map((element) => this.value(element)) };
      case 'set': {
        // A set holds no two equal values (docs/adr/0021-collections.md#sets).
        const elements: Value[] = [];
        for (const element of expression.elements) {
          const value = this.value(element);
          if (!elements.some((held) => equal(held, value))) {
            elements.push(value);
          }
        }
        return { kind: 'set', elements };
      }
      case 'member': {
        const object = expression.object;
        if (object.type === 'identifier' || object.type === 'qualifiedIdentifier') {
          const member = this.scope.enumMember(object, expression.property);
          if (member !== undefined) {
return member;
}
        }
        return this.member(this.value(object), expression.property.value, expression);
      }
      case 'index': {
        const object = this.value(expression.object);
        const index = this.value(expression.index);
        return index.kind === 'text' ? this.member(object, index.value, expression) : notConstant(expression);
      }
      case 'unary':
        return this.unary(expression);
      case 'binary':
        return this.binary(expression);
      default:
        return notConstant(expression);
    }
  }

  private text(expression: Expression): string {
    const value = this.value(expression);
    return value.kind === 'text' ? value.value : notConstant(expression);
  }

  private member(object: Value, name: string, expression: Expression): Value {
    if (object.kind !== 'object') {
return notConstant(expression);
}
    return object.members.find(([member]) => member === name)?.[1] ?? notConstant(expression);
  }

  private unary(expression: UnaryExpression): Value {
    const argument = this.base(expression.argument);
    switch (expression.operator) {
      case '!':
        return argument.kind === 'boolean' ? boolean(!argument.value) : notConstant(expression);
      case '-':
        if (argument.kind === 'number') {
return number(-argument.value);
}
        if (argument.kind === 'duration') {
return { kind: 'duration', value: 0 - argument.value };
}
        return notConstant(expression);
      default:
        // `isEmpty`, `ignore` and `reveal` need optionals, results and secrets, which constants never are.
        return notConstant(expression);
    }
  }

  private binary(expression: BinaryExpression): Value {
    const { operator } = expression;
    if (operator === 'and' || operator === 'or') {
      // Short-circuiting: the right-hand side is only evaluated when it decides the result.
      const left = this.boolean(expression.left);
      if (operator === 'and' ? !left : left) {
return boolean(left);
}
      return boolean(this.boolean(expression.right));
    }
    if (operator === 'orElse') {
return notConstant(expression);
}

    const leftValue = this.value(expression.left);
    const rightValue = this.value(expression.right);
    if (operator === '==') {
return boolean(equal(leftValue, rightValue));
}
    if (operator === '!=') {
return boolean(!equal(leftValue, rightValue));
}
    if (operator === 'in') {
      switch (rightValue.kind) {
        case 'array':
        case 'set':
          return boolean(rightValue.elements.some((element) => equal(element, leftValue)));
        // An object value can be given for a map, which the compiler hasn't converted yet.
        case 'map':
        case 'object':
          return boolean(rightValue.members.some(([name]) => name === toText(leftValue)));
        default:
          return notConstant(expression);
      }
    }
    if (operator === '<' || operator === '<=' || operator === '>' || operator === '>=') {
      const order = compare(leftValue, rightValue);
      if (order === undefined) {
return notConstant(expression);
}
      return boolean(operator === '<' ? order < 0 : operator === '<=' ? order <= 0 : operator === '>' ? order > 0 : order >= 0);
    }

    // Arithmetic acts on enum members' values (docs/adr/0019-operators.md).
    const left = baseOf(leftValue) ?? notConstant(expression.left);
    const right = baseOf(rightValue) ?? notConstant(expression.right);
    return this.arithmetic(expression, left, right);
  }

  /** The arithmetic operators, on numbers, and on dates and durations (docs/adr/0019-operators.md, 0026). */
  private arithmetic(expression: BinaryExpression, left: BaseValue, right: BaseValue): Value {
    const result = arithmetic(expression.operator, left, right);
    switch (result.kind) {
      case 'value':
        return result.value;
      case 'error':
        return raise(result.error, expression);
      case 'panic':
        return panic(result.message, expression);
      case 'invalid':
        return notConstant(expression);
    }
  }

  private base(expression: Expression): BaseValue {
    return baseOf(this.value(expression)) ?? notConstant(expression);
  }

  private boolean(expression: Expression): boolean {
    const value = this.base(expression);
    return value.kind === 'boolean' ? value.value : notConstant(expression);
  }
}

/** What an arithmetic operator gives: a value, a built-in error, a panic, or nothing, for operands it doesn't take. */
export type ArithmeticResult =
  | { kind: 'value'; value: Value }
  | { kind: 'error'; error: RaisedError }
  | { kind: 'panic'; message: string }
  | { kind: 'invalid' };

/**
 * An arithmetic operator applied to two base values (docs/adr/0019-operators.md, 0026): on
 * numbers, and on dates and durations. The compiler uses it for constant expressions, and the
 * interpreter at runtime, so both give the same results.
 */
export function arithmetic(operator: BinaryOperator, left: BaseValue, right: BaseValue): ArithmeticResult {
  const value = (held: Value): ArithmeticResult => ({ kind: 'value', value: held });
  const error = (raised: RaisedError): ArithmeticResult => ({ kind: 'error', error: raised });
  const invalid: ArithmeticResult = { kind: 'invalid' };
  // Cant has no `Infinity` or `NaN` (docs/adr/0019-operators.md), so a result that would be one panics.
  const finite = (result: number): ArithmeticResult =>
    Number.isFinite(result)
      ? value(number(result + 0))
      : { kind: 'panic', message: 'The result is not a number Cant can hold: it is too large, or not a real number.' };

  if (left.kind === 'number' && right.kind === 'number') {
    switch (operator) {
      case '+':
        return finite(left.value + right.value);
      case '-':
        return finite(left.value - right.value);
      case '*':
        return finite(left.value * right.value);
      case '**':
        return finite(left.value ** right.value);
      case '/':
        return right.value === 0 ? error('DivisionByZero') : finite(left.value / right.value);
      case '%':
        if (right.value === 0) {
          return error('DivisionByZero');
        }
        if (!Number.isInteger(left.value) || !Number.isInteger(right.value)) {
          return error('FractionalModulo');
        }
        // A mathematical modulo: the result has the sign of the right operand.
        return value(number((((left.value % right.value) + right.value) % right.value) + 0));
      default:
        return invalid;
    }
  }

  const duration = (milliseconds: number): ArithmeticResult => value({ kind: 'duration', value: Math.trunc(milliseconds) + 0 });
  const dateTime = (milliseconds: number): ArithmeticResult =>
    Math.abs(milliseconds) > DATE_TIME_LIMIT
      ? { kind: 'panic', message: 'The result is outside the range of instants a DATE_TIME can hold.' }
      : value({ kind: 'dateTime', value: milliseconds });

  const a = left.value as number;
  const b = right.value as number;
  switch (`${left.kind} ${operator} ${right.kind}`) {
    case 'dateTime + duration':
    case 'duration + dateTime':
      return dateTime(a + b);
    case 'dateTime - duration':
      return dateTime(a - b);
    case 'dateTime - dateTime':
    case 'duration - duration':
      return duration(a - b);
    case 'duration + duration':
      return duration(a + b);
    case 'duration * number':
    case 'number * duration':
      return duration(a * b);
    case 'duration / number':
      return b === 0 ? error('DivisionByZero') : duration(a / b);
    case 'duration / duration':
      return b === 0 ? error('DivisionByZero') : value(number(a / b));
    default:
      return invalid;
  }
}

const notConstant = (expression: Expression): never => {
  throw new Stop({ kind: 'notConstant', expression });
};

const raise = (error: 'DivisionByZero' | 'FractionalModulo', expression: Expression): never => {
  throw new Stop({ kind: 'error', error, position: expression.position });
};

const panic = (message: string, expression: Expression): never => {
  throw new Stop({ kind: 'panic', message, position: expression.position });
};
