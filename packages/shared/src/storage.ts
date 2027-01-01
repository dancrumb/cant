import type { CompiledEntity, CompiledField, CompiledModel, CompiledProgram, CompiledTypeRef, SymbolId } from './compiled.ts';

/**
 * What data stores hold for a program's entities (docs/adr/0050-data-stores.md). The interpreter
 * tells each store from this, and `cant generate sql` makes tables from it
 * (docs/adr/0058-sql-schemas.md), so the two can't disagree.
 */

/** What a stored field holds. An enum has the type of its values, and a `structure` is a collection, a model or an UNKNOWN. */
export type StoredFieldType = 'text' | 'number' | 'boolean' | 'dateTime' | 'duration' | 'file' | 'reference' | 'structure';

export interface StoredField {
  name: string;
  /** Whether it can have no value. */
  optional: boolean;
  type: StoredFieldType;
  /** For a reference, the entity it is to, and whether at most one entity can refer to each of those. */
  reference?: { entity: SymbolId; exclusive: boolean };
}

/** Whether a field can have no value. One with a default always has one. */
export const canBeEmpty = (field: CompiledField): boolean => field.optional && field.default === undefined;

const FIELD_TYPES = { TEXT: 'text', NUMBER: 'number', BOOLEAN: 'boolean', DATE_TIME: 'dateTime', DURATION: 'duration', FILE: 'file' } as const;

function typeOf(program: CompiledProgram, type: CompiledTypeRef): StoredFieldType {
  if (type.kind === 'base') {
    return FIELD_TYPES[type.name];
  }
  const declared = type.kind === 'named' ? program.types[type.symbol] : undefined;
  const value = type.kind === 'enum' ? type.values[0] : declared?.kind === 'enum' ? declared.members[0]?.[1] : undefined;
  return value?.kind ?? 'structure';
}

/** The names of the fields that identify an entity, as its store knows them. */
export const identityOf = (entity: CompiledEntity): string[] => entity.identity.map((field) => ('field' in field ? field.field : field.navigation));

/** The fields that an entity's store holds: those of its model, and then the references it holds. */
export function storedFields(program: CompiledProgram, entity: CompiledEntity, model: CompiledModel): StoredField[] {
  return [
    ...model.fields.map((field) => ({ name: field.name, optional: canBeEmpty(field), type: typeOf(program, field.type) })),
    ...Object.entries(entity.navigation).flatMap(([name, { held, cardinality, entity: target, inverse }]): StoredField[] => {
      if (!held) {
        return [];
      }
      const far = program.types[target];
      const near = far?.kind === 'entity' ? far.navigation[inverse]?.cardinality : undefined;
      return [{ name, optional: cardinality === '0..1', type: 'reference', reference: { entity: target, exclusive: near === '1' || near === '0..1' } }];
    }),
  ];
}
