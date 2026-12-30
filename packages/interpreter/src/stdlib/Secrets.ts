import type { SecretsStore } from '@dancrumb/cant-native';

/** cant::Secrets (docs/adr/0049-secrets.md), declared by packages/compiler/stdlib/Secrets.cant. */

/** The program's environment variables. One that is set but empty counts as missing. */
export const Environment: SecretsStore = {
  get: (name) => {
    const value = process.env[name];
    return value === '' ? undefined : value;
  },
};
