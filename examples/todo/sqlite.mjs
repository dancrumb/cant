// A data store that keeps entities in an SQLite file, using the SQLite that comes with Node.js.
// Each entity has a table, with a column for each field. The "@id" column holds its identifier.
import { DatabaseSync } from "node:sqlite";

const COLUMN_TYPES = { text: "TEXT", number: "REAL", boolean: "INTEGER", reference: "TEXT" };
const COMPARISONS = new Set(["=", "!=", "<", "<=", ">", ">="]);
const UNIQUE_CONSTRAINT_FAILED = 2067;

const quote = (name) => `"${name.replaceAll('"', '""')}"`;
const toSql = (value) => (typeof value === "boolean" ? Number(value) : value);

// Whether a change was refused because another entity has the same identity, and not by another unique column.
const sameIdentity = (error, entity, identity) =>
  error.errcode === UNIQUE_CONSTRAINT_FAILED && error.message === `UNIQUE constraint failed: ${identity.map((field) => `${entity}.${field}`).join(", ")}`;

export const Main = ({ file }, { entities }) => {
  if (typeof file !== "string") throw new Error("The parameter file must be the path of a database file.");
  const shapes = new Map(entities.map((shape) => [shape.name, shape]));
  for (const { name, fields } of entities) {
    for (const field of fields) {
      if (!(field.type in COLUMN_TYPES)) throw new Error(`This store can't keep ${name}.${field.name}, which is a ${field.type}.`);
    }
  }

  const db = new DatabaseSync(file);
  // Cant orders text by UTF-16 code unit, and SQLite by the bytes it stores. With this encoding, those agree.
  // It only affects a new file.
  db.exec("PRAGMA encoding = 'UTF-16be'");
  if (db.prepare("PRAGMA encoding").get().encoding !== "UTF-16be") {
    db.close();
    throw new Error("The database file must use the encoding UTF-16be. Use a file that this store created.");
  }
  for (const { name, fields, identity } of entities) {
    const columns = fields.map((field) => `${quote(field.name)} ${COLUMN_TYPES[field.type]}${field.optional ? "" : " NOT NULL"}`);
    // AUTOINCREMENT means that a deleted entity's identifier is never used again.
    const definitions = ['"@id" INTEGER PRIMARY KEY AUTOINCREMENT', ...columns];
    db.exec(`CREATE TABLE IF NOT EXISTS ${quote(name)} (${definitions.join(", ")}) STRICT`);
    if (identity.length > 0) {
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${quote(`${name}.@identity`)} ON ${quote(name)} (${identity.map(quote).join(", ")})`);
    }
  }

  // Each of these gives some SQL, and the values for its placeholders.
  const matching = (condition) => {
    if (condition === undefined) return ["TRUE", []];
    const { op, of, field, value, values } = condition;
    if (op === "and" || op === "or") {
      const parts = of.map(matching);
      return [`(${parts.map(([sql]) => sql).join(` ${op} `)})`, parts.flatMap(([, held]) => held)];
    }
    if (op === "not") {
      const [sql, held] = matching(of);
      return [`(NOT ${sql})`, held];
    }
    if (op === "empty") return [`(${quote(field)} IS NULL)`, []];
    // In SQL, comparing with NULL gives NULL. In Cant, comparing a field that has no value is false.
    if (op === "in") return [`ifnull(${quote(field)} IN (${values.map(() => "?").join(", ")}), FALSE)`, values.map(toSql)];
    if (COMPARISONS.has(op)) return [`ifnull(${quote(field)} ${op} ?, FALSE)`, [toSql(value)]];
    throw new Error(`This store can't answer the condition ${op}.`);
  };
  const target = ({ entity, id, contents }) => {
    if (id !== undefined) return /^[1-9]\d{0,14}$/.test(id) ? ['"@id" = ?', [Number(id)]] : ["FALSE", []];
    const { identity } = shapes.get(entity);
    return [identity.map((field) => `${quote(field)} IS ?`).join(" AND "), identity.map((field) => toSql(contents[field]) ?? null)];
  };
  const toEntity = (entity, row) => {
    const contents = {};
    for (const { name, type } of shapes.get(entity).fields) {
      if (row[name] === null) continue;
      // An identifier is always a string in Cant, but tables from `cant generate sql` hold some as numbers.
      contents[name] = type === "boolean" ? row[name] === 1 : type === "reference" ? String(row[name]) : row[name];
    }
    return { id: String(row["@id"]), contents };
  };
  const unlessDuplicate = (entity, change) => {
    try {
      return change();
    } catch (error) {
      if (sameIdentity(error, entity, shapes.get(entity).identity)) return "duplicate";
      throw error;
    }
  };

  return {
    getOne(facets) {
      const [where, values] = target(facets);
      const row = db.prepare(`SELECT * FROM ${quote(facets.entity)} WHERE ${where}`).get(...values);
      return row && toEntity(facets.entity, row);
    },
    find({ entity, where, orderBy = [], offset = 0, size = -1, total }) {
      const [sql, values] = matching(where);
      const from = `FROM ${quote(entity)} WHERE ${sql}`;
      const order = [...orderBy.map(({ field, direction }) => `${quote(field)} ${direction === "desc" ? "DESC" : "ASC"} NULLS LAST`), '"@id"'];
      const rows = db.prepare(`SELECT * ${from} ORDER BY ${order.join(", ")} LIMIT ? OFFSET ?`).all(...values, size, offset);
      const found = { entities: rows.map((row) => toEntity(entity, row)) };
      if (total) found.total = db.prepare(`SELECT count(*) AS total ${from}`).get(...values).total;
      return found;
    },
    create(entity, contents) {
      const { fields } = shapes.get(entity);
      const names = fields.map(({ name }) => quote(name)).join(", ");
      const insert = db.prepare(`INSERT INTO ${quote(entity)} (${names}) VALUES (${fields.map(() => "?").join(", ")})`);
      return unlessDuplicate(entity, () => {
        const { lastInsertRowid } = insert.run(...fields.map(({ name }) => toSql(contents[name]) ?? null));
        return { id: String(lastInsertRowid) };
      });
    },
    update(facets, { set, clear }) {
      const [where, values] = target(facets);
      const changes = [...Object.entries(set), ...clear.map((name) => [name, null])];
      // With nothing to change, this still finds out whether the entity is there.
      const assignments = changes.length > 0 ? changes.map(([name]) => `${quote(name)} = ?`).join(", ") : '"@id" = "@id"';
      const change = db.prepare(`UPDATE ${quote(facets.entity)} SET ${assignments} WHERE ${where}`);
      return unlessDuplicate(facets.entity, () => (change.run(...changes.map(([, value]) => toSql(value)), ...values).changes > 0 ? "updated" : "missing"));
    },
    delete(facets) {
      const [where, values] = target(facets);
      return db.prepare(`DELETE FROM ${quote(facets.entity)} WHERE ${where}`).run(...values).changes > 0 ? "deleted" : "missing";
    },
    close() {
      db.close();
    },
  };
};

// Which SQL this store uses, so that `cant generate sql` can write its tables.
Main.dialect = "sqlite";
