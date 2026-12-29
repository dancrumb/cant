import { CantError, type NativeAction } from '@dancrumb/cant-native';
import type { StandardAction } from './index.ts';

/**
 * cant::Math (docs/adr/0047-math.md), declared by packages/compiler/stdlib/Math.cant. Cant has no
 * `NaN`, `Infinity` or `-0`, so a result that isn't a real number raises `NotARealNumber`, one too
 * large for a NUMBER panics, as an arithmetic operator's does, and `+ 0` turns `-0` into `0`.
 */

/** `result`, unless it is too large for a NUMBER, which panics. */
function held(result: number): number {
  if (!Number.isFinite(result)) {
    throw new Error('The result is too large for a NUMBER to hold.');
  }
  return result + 0;
}

const notARealNumber = (): never => {
  throw new CantError('NotARealNumber');
};

/** The numbers in a collection: an array's elements, skipping its empty slots, a set's, or a map's values. */
const numbersOf = (numbers: unknown): number[] =>
  (numbers instanceof Map ? [...(numbers as Map<string, number>).values()] : [...(numbers as Iterable<number | undefined>)]).filter(
    (number): number is number => number !== undefined,
  );

const one =
  (operation: (number: number) => number): NativeAction =>
  ({ number }) =>
    operation(number as number) + 0;

// ----- Rounding -----

export const floor = one(Math.floor);

export const ceil = one(Math.ceil);

export const trunc = one(Math.trunc);

export const isWhole: NativeAction = ({ number }) => Number.isInteger(number);

/**
 * `number` rounded to `places` digits after the point, with a tie away from zero. It rounds the
 * decimal that Cant writes for the number (docs/adr/0011-converting-values-to-text.md), which
 * JavaScript's `String` gives, so 1.005 rounds to 1.01, though the NUMBER is a little below 1.005.
 */
export const round: NativeAction = ({ number, places }) => {
  const value = number as number;
  const wanted = Math.trunc(places as number);
  // The fewest digits that read back as the number, with an exponent for very large or small ones.
  const [, whole = '', fraction = '', exponent = '0'] = /^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(Math.abs(value))) ?? [];
  const digits = whole + fraction;
  // The number is `digits` times 10 to the power `scale`.
  const scale = Number(exponent) - fraction.length;
  if (scale >= -wanted) {
    return value;
  }
  // Drop the last `dropped` digits, rounding up when they are half of one of the kept or more. A
  // number with fewer digits than that is less than half of one, so it rounds to 0.
  const dropped = -wanted - scale;
  if (dropped > digits.length) {
    return 0;
  }
  const unit = 10n ** BigInt(dropped);
  let kept = BigInt(digits) / unit;
  if ((BigInt(digits) % unit) * 2n >= unit) {
    kept += 1n;
  }
  // JavaScript reads a decimal as the NUMBER nearest to it.
  const rounded = held(Number(`${kept.toString()}e${String(-wanted)}`));
  return (value < 0 ? -rounded : rounded) + 0;
};

// ----- Sign and size -----

export const abs = one(Math.abs);

export const sign = one(Math.sign);

/** The smallest of the numbers, or `undefined`, for NOTHING, when there are none. */
export const min: NativeAction = ({ numbers }) => {
  const all = numbersOf(numbers);
  return all.length === 0 ? undefined : Math.min(...all) + 0;
};

/** The largest of the numbers, or `undefined`, for NOTHING, when there are none. */
export const max: NativeAction = ({ numbers }) => {
  const all = numbersOf(numbers);
  return all.length === 0 ? undefined : Math.max(...all) + 0;
};

/** The numbers added together in order, as `+` adds them, so a sum too large for a NUMBER panics. */
export const sum: NativeAction = ({ numbers }) => held(numbersOf(numbers).reduce((total, number) => total + number, 0));

// ----- Powers and logarithms -----

export const sqrt: NativeAction = ({ number }) => ((number as number) < 0 ? notARealNumber() : Math.sqrt(number as number) + 0);

export const exp: NativeAction = ({ number }) => held(Math.exp(number as number));

/**
 * The logarithm of `number` in `base`. Base 2 and 10 have their own functions, and in other bases
 * it is one logarithm over another, which can be a little off, as 4.000000000000001 is for 81 in
 * base 3. So when `base` to the power of the nearest whole number is `number`, that is the result.
 */
export const log: NativeAction = ({ number, base }) => {
  const value = number as number;
  const radix = base as number;
  if (value <= 0 || radix <= 0 || radix === 1) {
    return notARealNumber();
  }
  switch (radix) {
    case 2:
      return Math.log2(value) + 0;
    case 10:
      return Math.log10(value) + 0;
    case Math.E:
      return Math.log(value) + 0;
    default: {
      const quotient = Math.log(value) / Math.log(radix);
      const whole = Math.round(quotient);
      return (radix ** whole === value ? whole : quotient) + 0;
    }
  }
};

// ----- Trigonometry -----

const angle =
  (operation: (angle: number) => number): NativeAction =>
  ({ angle: value }) =>
    operation(value as number) + 0;

export const sin = angle(Math.sin);

export const cos = angle(Math.cos);

export const tan = angle(Math.tan);

/** An inverse that only has a real value from -1 to 1. */
const fromUnit =
  (operation: (number: number) => number): NativeAction =>
  ({ number }) =>
    Math.abs(number as number) > 1 ? notARealNumber() : operation(number as number) + 0;

export const asin = fromUnit(Math.asin);

export const acos = fromUnit(Math.acos);

export const atan = one(Math.atan);

export const atan2: NativeAction = ({ y, x }) => Math.atan2(y as number, x as number) + 0;

// ----- Random numbers -----

/** The largest whole number a NUMBER holds exactly, with every whole number below it. */
const EXACT = 2 ** 53;

export const random: StandardAction = (_args, context) => context.random.fraction();

/** A whole number from `low` to `high`: one of those from `ceil(low)` to `floor(high)`, each equally likely. */
export const randomWhole: StandardAction = ({ low, high }, context) => {
  const from = Math.ceil(low as number);
  const to = Math.floor(high as number);
  if (Math.abs(low as number) > EXACT || Math.abs(high as number) > EXACT || from > to) {
    throw new CantError('InvalidRange');
  }
  return Number(BigInt(from) + context.random.below(BigInt(to) - BigInt(from) + 1n)) + 0;
};
