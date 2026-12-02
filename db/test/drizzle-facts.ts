/** Catalog facts as the Drizzle schema declares them, in the format of catalog.ts. */
import { getTableName, is, SQL } from "drizzle-orm";
import { getTableConfig, PgDialect, PgTable, type PgColumn } from "drizzle-orm/pg-core";
import { canonFact } from "./catalog.ts";

const dialect = new PgDialect();
const render = (x: SQL): string => dialect.sqlToQuery(x).sql;
const list = (cols: readonly { name: string }[]): string => cols.map((c) => c.name).join(", ");

function defaultOf(col: PgColumn): string {
  if (!col.hasDefault || col.default === undefined) return "-";
  const d: unknown = col.default;
  if (is(d, SQL)) return render(d);
  if (typeof d === "string") return `'${d.replaceAll("'", "''")}'`;
  if (typeof d === "number" || typeof d === "boolean") return String(d);
  throw new Error(`column ${col.name}: cannot render default ${JSON.stringify(d)}`);
}

export function drizzleFacts(schema: Record<string, unknown>): string[] {
  const facts: string[] = [];
  for (const value of Object.values(schema)) {
    if (!is(value, PgTable)) continue;
    const t = getTableConfig(value);
    const table = t.name;
    facts.push(`table ${table} rls=${t.policies.length > 0 || t.enableRLS}`);

    for (const col of t.columns) {
      const nullability = col.notNull || col.primary ? "not null" : "null";
      facts.push(`column ${table}.${col.name} ${col.getSQLType()} ${nullability} default ${defaultOf(col)}`);
      if (col.primary) facts.push(`constraint ${table} ${table}_pkey PRIMARY KEY (${col.name})`);
    }
    for (const pk of t.primaryKeys) {
      facts.push(`constraint ${table} ${pk.getName()} PRIMARY KEY (${list(pk.columns)})`);
    }
    for (const u of t.uniqueConstraints) {
      facts.push(`constraint ${table} ${u.getName()} UNIQUE (${list(u.columns)})`);
    }
    for (const fk of t.foreignKeys) {
      const ref = fk.reference();
      // pg_get_constraintdef prints referential actions only when they are not the default.
      const onUpdate = fk.onUpdate && fk.onUpdate !== "no action" ? ` ON UPDATE ${fk.onUpdate.toUpperCase()}` : "";
      const onDelete = fk.onDelete && fk.onDelete !== "no action" ? ` ON DELETE ${fk.onDelete.toUpperCase()}` : "";
      facts.push(
        `constraint ${table} ${fk.getName()} FOREIGN KEY (${list(ref.columns)}) ` +
          `REFERENCES ${getTableName(ref.foreignTable)}(${list(ref.foreignColumns)})${onUpdate}${onDelete}`,
      );
    }
    for (const ch of t.checks) {
      facts.push(`constraint ${table} ${ch.name} CHECK (${render(ch.value)})`);
    }
    for (const idx of t.indexes) {
      const c = idx.config;
      const cols = c.columns.map((x) => (is(x, SQL) ? render(x) : (x as PgColumn).name)).join(", ");
      const where = c.where ? ` WHERE (${render(c.where)})` : "";
      facts.push(
        `index ${table} CREATE ${c.unique ? "UNIQUE " : ""}INDEX ${c.name} ON ${table} USING ${c.method ?? "btree"} (${cols})${where}`,
      );
    }
    for (const p of t.policies) {
      const roles = [p.to ?? "public"].flat().map(String).join(",");
      const using = p.using ? render(p.using) : "-";
      const check = p.withCheck ? render(p.withCheck) : "-";
      facts.push(
        `policy ${table} ${p.name} ${(p.as ?? "permissive").toUpperCase()} ${(p.for ?? "all").toUpperCase()} ` +
          `roles={${roles}} using=${using} check=${check}`,
      );
    }
  }
  return facts.map(canonFact).sort();
}
