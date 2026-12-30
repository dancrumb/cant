import type { SecretsStore } from '@dancrumb/cant-native';
import type { Random } from '../random.ts';
import type { Streams } from '../run.ts';
import * as Collections from './Collections.ts';
import * as Console from './Console.ts';
import * as Conversion from './Conversion.ts';
import * as IO from './IO.ts';
import * as Math from './Math.ts';
import * as Secrets from './Secrets.ts';
import * as Text from './Text.ts';
import * as Time from './Time.ts';

/**
 * A native action's implementation (docs/adr/0036-native-modules.md#calling-a-native-action): it
 * takes its arguments, by parameter name, and its context, and returns the action's value, or a
 * `Promise` of it. It raises one of the action's errors by throwing a `CantError`. A standard
 * library action's context also holds the streams the interpreter gives the program, which
 * `cant::Console` writes to, and the random number generator of the run, which `cant::Math` draws
 * from (docs/adr/0047-math.md).
 */
export type StandardAction = (args: Record<string, unknown>, context: StandardContext) => unknown;

export interface StandardContext {
  signal: AbortSignal;
  streams: Streams;
  random: Random;
}

/**
 * The implementation of every standard library action, by the symbol a compiled program names it
 * with, such as `cant::IO#write` (docs/adr/0039-compiled-programs.md). `cant::Errors` has no
 * actions: the interpreter raises its errors itself.
 */
export const STANDARD_ACTIONS: ReadonlyMap<string, StandardAction> = new Map(
  Object.entries({ Collections, Console, Conversion, IO, Math, Text, Time }).flatMap(([module, actions]) =>
    Object.entries(actions).map(([name, action]): [string, StandardAction] => [`cant::${module}#${name}`, action]),
  ),
);

/** The implementation of every standard library secrets store, by its symbol, such as `cant::Secrets#Environment` (docs/adr/0049-secrets.md). */
export const STANDARD_STORES: ReadonlyMap<string, SecretsStore> = new Map(
  Object.entries(Secrets).map(([name, store]): [string, SecretsStore] => [`cant::Secrets#${name}`, store]),
);
