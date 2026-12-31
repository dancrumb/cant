import type { DataStoreDeclaration, EntityDeclaration, NamedValue, RelationDeclaration } from '@dancrumb/cant-shared';
import { error, type Diagnostic } from './diagnostic.ts';
import type { NavigationField } from './entities.ts';
import type { LoadedProgram, Module, ModuleSymbol } from './modules.ts';
import type { References } from './resolve.ts';

/** A parameter of a data store, and the path of the module that gives it. */
export interface StoreParameter {
  module: string;
  parameter: NamedValue;
}

/** What a data store is initialized with, once the stores it is declared `from` are followed. */
export interface ImplementedDataStore {
  /** The module and the declaration that name the implementation's file. */
  module: string;
  declaration: DataStoreDeclaration;
  /** Its own parameters, and those it gets from the stores it is declared `from`, by name. */
  parameters: Map<string, StoreParameter>;
}

/** Trigger sources whose requests can have a subject (docs/adr/0032-authentication.md#sources-without-subjects). */
const SUBJECT_SOURCES = new Set(['HttpRequest']);

/**
 * Follow a data store to the one that names a file (docs/adr/0050-data-stores.md). It is
 * `undefined` for stores that are declared `from` each other in a cycle, and for names that
 * weren't resolved, which are reported elsewhere.
 */
export function implementedDataStore(store: ModuleSymbol, references: References): ImplementedDataStore | undefined {
  const seen = new Set<DataStoreDeclaration>();
  const parameters = new Map<string, StoreParameter>();
  for (let symbol: ModuleSymbol | undefined = store; symbol?.declaration?.type === 'dataStore'; ) {
    const { declaration, module } = symbol;
    if (seen.has(declaration)) {
      return undefined;
    }
    seen.add(declaration);
    for (const parameter of declaration.parameters ?? []) {
      // A store's own parameters come before those of the store it is declared `from`.
      if (!parameters.has(parameter.name.value)) {
        parameters.set(parameter.name.value, { module, parameter });
      }
    }
    if (declaration.implementation.type === 'string') {
      return { module, declaration, parameters };
    }
    symbol = references.get(declaration.implementation);
  }
  return undefined;
}

/** The data store an entity has an affinity with, if it has one that was resolved. */
export function affinityOf(entity: EntityDeclaration, references: References): ModuleSymbol | undefined {
  const line = entity.lines.find((candidate) => candidate.type === 'affinityLine');
  return line === undefined ? undefined : references.get(line.store);
}

/** Whether an entity has an `affinity` line, even one whose store wasn't found, which has been reported already. */
export const hasAffinity = (entity: EntityDeclaration): boolean => entity.lines.some((line) => line.type === 'affinityLine');

/**
 * Check a program's data stores, and the entities they hold (docs/adr/0050-data-stores.md):
 *
 * - stores can't be declared `from` each other in a cycle;
 * - no two entities with the same name can be in the same store;
 * - entities that are related are both stored, or neither is, and many-to-many relations can't be stored;
 * - an entity's identity can only name a navigation field whose reference the entity holds;
 * - a trigger that can have a subject needs its subject and membership entities to be stored.
 *
 * That an entity is stored where it is created or found is checked by `checkTypes`.
 */
export function checkDataStores(program: LoadedProgram, references: References, navigation: ReadonlyMap<string, ReadonlyMap<string, NavigationField>>): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  // The first entity with each name in each store.
  const stored = new Map<string, { module: string; declaration: EntityDeclaration }>();

  for (const module of program.modules.values()) {
    const report = (diagnostic: Diagnostic): void => {
      diagnostics.push({ ...diagnostic, file: module.path });
    };
    for (const declaration of module.program?.children ?? []) {
      switch (declaration.type) {
        case 'dataStore':
          if (declaration.implementation.type !== 'string' && cycles(declaration, references)) {
            report(
              error(
                'store-cycle',
                `${declaration.name.value} is implemented by itself, through the stores it is declared \`from\`. One of them must name a file, or a store that a module exports.`,
                declaration.implementation.position,
              ),
            );
          }
          break;
        case 'entity':
          checkStoredEntity(module, declaration, report);
          break;
        case 'relation':
          checkRelation(declaration, references, report);
          break;
        default:
          break;
      }
    }
  }
  checkTriggers(program, diagnostics);
  return diagnostics;

  function checkStoredEntity(module: Module, declaration: EntityDeclaration, report: (diagnostic: Diagnostic) => void): void {
    const line = declaration.lines.find((candidate) => candidate.type === 'affinityLine');
    const store = affinityOf(declaration, references);
    if (line === undefined) {
      return;
    }
    if (store !== undefined) {
      const key = `${store.module}::${store.name}::${declaration.name.value}`;
      const earlier = stored.get(key);
      if (earlier !== undefined && earlier.declaration !== declaration) {
        report(
          error(
            'duplicate-stored-entity',
            `${store.name} already holds an entity called ${declaration.name.value}, from ${earlier.module === module.path ? 'this file' : earlier.module} on line ${String(earlier.declaration.position.start.line)}. A data store knows an entity by its name, so it can't hold two with the same one.`,
            line.position,
          ),
        );
      }
      stored.set(key, earlier ?? { module: module.path, declaration });
    }
    const identity = declaration.lines.find((candidate) => candidate.type === 'identityLine');
    for (const name of identity?.fields ?? []) {
      const field = navigation.get(`${module.path}::${declaration.name.value}`)?.get(name.value);
      if (field?.farCardinality === '1' && !field.held) {
        report(
          error(
            'identity-not-held',
            `${declaration.name.value}'s stored contents don't have ${name.value}, since a one-to-one relation is held by the end that is written first, so its \`identity\` can't use it. Write ${declaration.name.value}'s end of the relation first.`,
            name.position,
          ),
        );
      }
    }
  }

  function checkTriggers(loaded: LoadedProgram, found: Diagnostic[]): void {
    // Only the entry module's triggers take effect (docs/adr/0006-imports.md).
    const entry = loaded.modules.get(loaded.entry);
    for (const trigger of entry?.program?.children ?? []) {
      if (trigger.type !== 'trigger' || !SUBJECT_SOURCES.has(trigger.source.value)) {
        continue;
      }
      for (const module of loaded.modules.values()) {
        for (const entity of module.program?.children ?? []) {
          if (entity.type !== 'entity' || hasAffinity(entity)) {
            continue;
          }
          const role = entity.lines.some((line) => line.type === 'subjectLine')
            ? 'a subject'
            : entity.lines.some((line) => line.type === 'membershipLine')
              ? 'a membership'
              : undefined;
          if (role !== undefined) {
            found.push({
              ...error(
                'no-affinity',
                `${trigger.source.value} triggers can have a subject, but ${entity.name.value}, which is ${role} entity, isn't stored anywhere that it could be found. Give it an \`affinity\` with a data store.`,
                trigger.source.position,
              ),
              file: loaded.entry,
            });
          }
        }
      }
    }
  }
}

/** Whether following the stores that a store is declared `from` leads back to it. */
function cycles(store: DataStoreDeclaration, references: References): boolean {
  const seen = new Set<DataStoreDeclaration>();
  let current = store;
  while (current.implementation.type !== 'string' && !seen.has(current)) {
    seen.add(current);
    const next = references.get(current.implementation)?.declaration;
    if (next?.type !== 'dataStore') {
      return false;
    }
    if (next === store) {
      return true;
    }
    current = next;
  }
  return false;
}

const isToMany = (cardinality: string): boolean => cardinality === '0..*' || cardinality === '1..*';

function checkRelation(relation: RelationDeclaration, references: References, report: (diagnostic: Diagnostic) => void): void {
  const left = references.get(relation.left.entity)?.declaration;
  const right = references.get(relation.right.entity)?.declaration;
  if (left?.type !== 'entity' || right?.type !== 'entity') {
    return;
  }
  if (hasAffinity(left) !== hasAffinity(right)) {
    const [stored, other, end] = hasAffinity(left) ? [left, right, relation.right] : [right, left, relation.left];
    report(
      error(
        'no-affinity',
        `${other.name.value} is related to ${stored.name.value}, which is stored, so the link between them is too. Give ${other.name.value} an \`affinity\` with a data store.`,
        end.entity.position,
      ),
    );
  } else if (hasAffinity(left) && isToMany(relation.left.cardinality) && isToMany(relation.right.cardinality)) {
    report(
      error(
        'many-to-many',
        `A relation between stored entities can't have several at both ends, since neither can hold the link. Declare an entity for the link instead, with a relation to each of ${left.name.value} and ${right.name.value}.`,
        relation.position,
      ),
    );
  }
}
