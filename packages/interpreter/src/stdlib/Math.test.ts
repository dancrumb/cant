import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { CantError } from '@dancrumb/cant-native';
import { Random } from '../random.ts';
import { STANDARD_ACTIONS } from './index.ts';

const call = (name: string, args: Record<string, unknown>, random = new Random(0)): unknown => {
  const action = STANDARD_ACTIONS.get(`cant::Math#${name}`);
  assert.ok(action, `cant::Math#${name} is implemented`);
  return action(args, { signal: new AbortController().signal, random, streams: { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() } });
};
const raises = (error: string) => (caught: unknown): boolean => CantError.is(caught) && caught.error === error;
const round = (number: number, places = 0): unknown => call('round', { number, places });

test('rounds down, up and towards zero, never giving -0', () => {
  assert.equal(call('floor', { number: -2.5 }), -3);
  assert.equal(call('ceil', { number: -2.5 }), -2);
  assert.equal(call('trunc', { number: -2.5 }), -2);
  assert.ok(Object.is(call('ceil', { number: -0.5 }), 0));
  assert.ok(Object.is(call('trunc', { number: -0.5 }), 0));
  assert.equal(call('isWhole', { number: 3 }), true);
  assert.equal(call('isWhole', { number: 3.5 }), false);
});

test('rounds a tie away from zero, as the number is written', () => {
  assert.equal(round(2.5), 3);
  assert.equal(round(-2.5), -3);
  assert.equal(round(2.4), 2);
  assert.ok(Object.is(round(-0.4), 0));
  // 1.005 is held as 1.00499999999999989…, but written as 1.005.
  assert.equal(round(1.005, 2), 1.01);
  assert.equal(round(-1.005, 2), -1.01);
  assert.equal(round(0.125, 2), 0.13);
  assert.equal(round(3.14159, 3), 3.142);
  assert.equal(round(1.5, 5), 1.5);
  assert.equal(round(1250, -2), 1300);
  assert.equal(round(1249, -2), 1200);
  assert.equal(round(49, -2), 0);
  assert.equal(round(2.7, 0.9), 3);
  assert.equal(round(1.15, 1.9), 1.2);
});

test('rounds very large and very small numbers', () => {
  assert.equal(round(1.5e-7, 7), 2e-7);
  assert.equal(round(5e-324), 0);
  assert.equal(round(1e21), 1e21);
  assert.equal(round(1.25e22, -21), 1.3e22);
  assert.equal(round(123, -1e9), 0);
  assert.equal(round(Number.MAX_VALUE, 400), Number.MAX_VALUE);
  assert.throws(() => round(Number.MAX_VALUE, -308), /too large/);
});

test('gives the sign and size of a number, and of collections of them', () => {
  assert.equal(call('abs', { number: -3 }), 3);
  assert.equal(call('sign', { number: -3 }), -1);
  assert.equal(call('sign', { number: 0 }), 0);
  assert.equal(call('sign', { number: 0.1 }), 1);
  // eslint-disable-next-line no-sparse-arrays -- an array with an empty slot, which is skipped.
  const sparse = [4, , -2, 7];
  assert.equal(call('min', { numbers: sparse }), -2);
  assert.equal(call('max', { numbers: new Set([1, 9, 3]) }), 9);
  assert.equal(call('sum', { numbers: new Map([['a', 1], ['b', 2.5]]) }), 3.5);
  assert.equal(call('sum', { numbers: sparse }), 9);
  assert.equal(call('min', { numbers: [] }), undefined);
  assert.equal(call('max', { numbers: new Map() }), undefined);
  assert.equal(call('sum', { numbers: [] }), 0);
  assert.throws(() => call('sum', { numbers: [Number.MAX_VALUE, Number.MAX_VALUE] }), /too large/);
});

test('takes roots and logarithms, raising NotARealNumber where there is no real one', () => {
  assert.equal(call('sqrt', { number: 16 }), 4);
  assert.equal(call('sqrt', { number: 0 }), 0);
  assert.throws(() => call('sqrt', { number: -1 }), raises('NotARealNumber'));
  assert.equal(call('exp', { number: 0 }), 1);
  assert.throws(() => call('exp', { number: 1000 }), /too large/);
  assert.equal(call('log', { number: Math.E, base: Math.E }), 1);
  assert.equal(call('log', { number: 1000, base: 10 }), 3);
  assert.equal(call('log', { number: 1024, base: 2 }), 10);
  assert.equal(call('log', { number: 81, base: 3 }), 4);
  assert.equal(call('log', { number: 1 / 125, base: 5 }), -3);
  assert.equal(call('log', { number: 100, base: 3 }), Math.log(100) / Math.log(3));
  assert.ok(Object.is(call('log', { number: 1, base: 7 }), 0));
  for (const [number, base] of [[0, 10], [-1, 10], [8, 1], [8, 0], [8, -2]]) {
    assert.throws(() => call('log', { number, base }), raises('NotARealNumber'), `log(${String(number)}, ${String(base)})`);
  }
});

test('works out angles in radians', () => {
  assert.equal(call('sin', { angle: Math.PI / 2 }), 1);
  assert.equal(call('cos', { angle: 0 }), 1);
  assert.equal(call('tan', { angle: Math.PI / 4 }), 0.9999999999999999);
  assert.equal(call('asin', { number: 1 }), Math.PI / 2);
  assert.equal(call('acos', { number: -1 }), Math.PI);
  assert.equal(call('atan', { number: 1 }), Math.PI / 4);
  assert.throws(() => call('asin', { number: 1.5 }), raises('NotARealNumber'));
  assert.throws(() => call('acos', { number: -1.5 }), raises('NotARealNumber'));
  assert.equal(call('atan2', { y: 1, x: 1 }), Math.PI / 4);
  assert.equal(call('atan2', { y: -1, x: -1 }), (-3 * Math.PI) / 4);
  assert.equal(call('atan2', { y: 0, x: 0 }), 0);
});

test('makes random numbers in range, the same ones from the same seed', () => {
  const draw = (random: Random): unknown[] =>
    Array.from({ length: 20 }, (_, index) =>
      index % 2 === 0 ? call('random', {}, random) : call('randomWhole', { low: 1, high: 6 }, random),
    );
  const first = draw(new Random(42));
  assert.deepEqual(draw(new Random(42)), first);
  assert.notDeepEqual(draw(new Random(43)), first);
  assert.notDeepEqual(draw(new Random()), first);

  const random = new Random(7);
  const seen = new Set<unknown>();
  for (let index = 0; index < 1000; index++) {
    const fraction = call('random', {}, random) as number;
    assert.ok(fraction >= 0 && fraction < 1);
    seen.add(call('randomWhole', { low: 0.5, high: 3 }, random));
  }
  assert.deepEqual([...seen].sort(), [1, 2, 3]);
  assert.equal(call('randomWhole', { low: 5, high: 5 }), 5);
  assert.ok(Object.is(call('randomWhole', { low: -0.5, high: 0.5 }), 0));
  const huge = call('randomWhole', { low: -(2 ** 53), high: 2 ** 53 }) as number;
  assert.ok(Number.isInteger(huge) && Math.abs(huge) <= 2 ** 53);
});

test('raises InvalidRange when there is no whole number to pick, or a bound is too large', () => {
  for (const [low, high] of [[2, 1], [1.2, 1.8], [0, 2 ** 53 + 2], [-(2 ** 54), 0]]) {
    assert.throws(() => call('randomWhole', { low, high }), raises('InvalidRange'), `${String(low)} to ${String(high)}`);
  }
});

test('picks each whole number in a range about as often as the others', () => {
  const random = new Random(2026);
  const counts = new Map<bigint, number>();
  for (let index = 0; index < 60_000; index++) {
    const drawn = random.below(6n);
    counts.set(drawn, (counts.get(drawn) ?? 0) + 1);
  }
  assert.deepEqual([...counts.keys()].sort(), [0n, 1n, 2n, 3n, 4n, 5n]);
  for (const count of counts.values()) {
    assert.ok(count > 9_500 && count < 10_500, String(count));
  }
});
