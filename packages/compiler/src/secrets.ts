import type { ModelDeclaration, Name, SecretDeclaration, SecretsStoreDeclaration, TypeRef } from '@dancrumb/cant-shared';
import { error, type Diagnostic } from './diagnostic.ts';
import type { LoadedProgram, ModuleSymbol } from './modules.ts';
import type { References } from './resolve.ts';

/** A store that names its own implementation, rather than another store, and the module that declares it. */
export interface ImplementedStore {
  module: string;
  declaration: SecretsStoreDeclaration;
}

/**
 * The store that a name means in the end, following stores that name other stores
 * (docs/adr/0049-secrets.md). It is `undefined` for a name that wasn't resolved, which has been
 * reported already, and for stores that name each other in a cycle.
 */
export function implementedStore(name: Name, references: References): ImplementedStore | undefined {
  const seen = new Set<SecretsStoreDeclaration>();
  for (let symbol: ModuleSymbol | undefined = references.get(name); symbol?.declaration?.type === 'secretsStore'; ) {
    const { declaration, module } = symbol;
    if (seen.has(declaration)) {
      return undefined;
    }
    seen.add(declaration);
    if (declaration.implementation.type === 'string') {
      return { module, declaration };
    }
    symbol = references.get(declaration.implementation);
  }
  return undefined;
}

/** Every secret with a name that a program's modules declare, which a test case gives one value (docs/adr/0052-running-tests.md#secrets). */
export function secretsNamed(name: string, program: Pick<LoadedProgram, 'modules'>): { module: string; declaration: SecretDeclaration }[] {
  return [...program.modules.values()].flatMap((module) =>
    (module.program?.children ?? []).flatMap((declaration) => (declaration.type === 'secret' && declaration.name.value === name ? [{ module: module.path, declaration }] : [])),
  );
}

/**
 * Check what a program's secrets and secrets stores mean, once names are resolved
 * (docs/adr/0049-secrets.md):
 *
 * - stores can't name each other in a cycle;
 * - a secret whose type is a model must be one that can be read from JSON.
 *
 * That a secret's type is `TEXT` or a model is checked by `resolveNames`, with every other type.
 */
export function checkSecrets(program: LoadedProgram, references: References): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const module of program.modules.values()) {
    for (const declaration of module.program?.children ?? []) {
      if (declaration.type === 'secretsStore' && declaration.implementation.type !== 'string') {
        if (cycles(declaration, references)) {
          diagnostics.push({
            ...error(
              'store-cycle',
              `${declaration.name.value} is implemented by itself, through the stores it names. One of them must name a file, or a store that a module exports.`,
              declaration.implementation.position,
            ),
            file: module.path,
          });
        }
      }
      if (declaration.type === 'secret' && declaration.valueType !== undefined) {
        const model = modelNamed(declaration.valueType, references);
        const path = model === undefined ? undefined : unreadable(model, references, new Set());
        if (path !== undefined) {
          diagnostics.push({
            ...error(
              'secret-not-json',
              `${model?.name.value ?? ''} can't be a secret's type, because its field ${path} has a type that can't be read from JSON.`,
              declaration.valueType.position,
            ),
            file: module.path,
          });
        }
      }
    }
  }
  return diagnostics;
}

/** Whether following the stores that a store names leads back to it. */
function cycles(store: SecretsStoreDeclaration, references: References): boolean {
  const seen = new Set<SecretsStoreDeclaration>();
  let current = store;
  while (current.implementation.type !== 'string' && !seen.has(current)) {
    seen.add(current);
    const next = references.get(current.implementation)?.declaration;
    if (next?.type !== 'secretsStore') {
      return false;
    }
    if (next === store) {
      return true;
    }
    current = next;
  }
  return false;
}

function modelNamed(type: TypeRef, references: References): ModelDeclaration | undefined {
  const declaration = type.type === 'identifier' || type.type === 'qualifiedIdentifier' ? references.get(type)?.declaration : undefined;
  return declaration?.type === 'model' ? declaration : undefined;
}

/** The path to a model's first field that JSON can't give, such as `owner.photo`, or `undefined` if there is none. */
function unreadable(model: ModelDeclaration, references: References, seen: Set<ModelDeclaration>): string | undefined {
  if (seen.has(model)) {
    return undefined;
  }
  seen.add(model);
  for (const field of model.fields) {
    const path = unreadablePart(field.valueType, references, seen);
    if (path !== undefined) {
      return `${field.name.value}${path}`;
    }
  }
  return undefined;
}

/**
 * The path to what JSON can't give inside a type, such as `.photo` for a model with a `FILE`
 * (docs/adr/0049-secrets.md#reading-json). It is empty when it is the type itself, and `undefined`
 * if the type can be read.
 */
export function unreadablePart(type: TypeRef, references: References, seen = new Set<ModelDeclaration>()): string | undefined {
  switch (type.type) {
    case 'baseType':
      return type.name === 'FILE' ? '' : undefined;
    case 'enum':
      return undefined;
    case 'arrayType':
    case 'setType':
      return unreadablePart(type.elementType, references, seen);
    case 'mapType':
    case 'readonlyType':
      return unreadablePart(type.valueType, references, seen);
    case 'identifier':
    case 'qualifiedIdentifier': {
      const declaration = references.get(type)?.declaration;
      if (declaration?.type === 'model') {
        const path = unreadable(declaration, references, seen);
        return path === undefined ? undefined : `.${path}`;
      }
      // An enum can be read, and a name that wasn't resolved has been reported already.
      return declaration?.type === 'entity' ? '' : undefined;
    }
    default:
      return '';
  }
}
