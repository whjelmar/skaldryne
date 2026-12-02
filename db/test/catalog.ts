/**
 * Schema catalog facts, shared by the two schema checks of decision 0018. Each fact is one line
 * about schema public: a table's RLS flag, a column, a constraint, an index or a policy.
 * Expressions are canonicalised, because PostgreSQL deparses them (extra parentheses, casts,
 * IN rewritten as = ANY) while Drizzle keeps them as written.
 */
import type pg from "pg";

export const CATALOG_SQL = String.raw`
WITH rel AS (
  SELECT c.oid, c.relname, c.relrowsecurity
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
    AND c.relname NOT LIKE '\_\_drizzle%'
)
SELECT 'table ' || relname || ' rls=' || relrowsecurity AS fact FROM rel
UNION ALL
SELECT 'column ' || r.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
       || CASE WHEN a.attnotnull THEN ' not null' ELSE ' null' END
       || ' default ' || coalesce(pg_get_expr(d.adbin, d.adrelid), '-')
FROM rel r JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum > 0 AND NOT a.attisdropped
LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
UNION ALL
SELECT 'constraint ' || r.relname || ' ' || co.conname || ' ' || pg_get_constraintdef(co.oid)
FROM rel r JOIN pg_constraint co ON co.conrelid = r.oid AND co.conparentid = 0 AND co.contype <> 'n'
UNION ALL
SELECT 'index ' || r.relname || ' ' || pg_get_indexdef(i.indexrelid)
FROM rel r JOIN pg_index i ON i.indrelid = r.oid
WHERE NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid AND k.contype IN ('p', 'u'))
UNION ALL
SELECT 'policy ' || tablename || ' ' || policyname || ' ' || permissive || ' ' || cmd || ' roles=' || roles::text
       || ' using=' || coalesce(qual, '-') || ' check=' || coalesce(with_check, '-')
FROM pg_policies WHERE schemaname = 'public'
ORDER BY 1`;

/** Canonical form of an expression or definition, for comparing deparsed SQL with SQL as written. */
export function canon(text: string): string {
  let x = text.toLowerCase();
  x = x.replace(/::(text|character varying|double precision|real|integer|bigint|numeric)\b/g, "");
  x = x.replace(/\bpublic\./g, "");
  x = x.replace(/\s+/g, "");
  x = x.replace(/=any\(array\[([^\]]*)\]\)/g, "in($1)");
  return x.replace(/[()]/g, "");
}

/** Canonical catalog facts of the database the client is connected to. */
export async function catalogFacts(client: pg.Client | pg.Pool): Promise<string[]> {
  const { rows } = await client.query<{ fact: string }>(CATALOG_SQL);
  return rows.map((r) => canonFact(r.fact)).sort();
}

/** Canonicalises the expression parts of one fact line, keeping its kind and names readable. */
export function canonFact(fact: string): string {
  const [kind, table, name, ...rest] = fact.split(" ");
  if (kind === "table") return fact;
  if (kind === "column") return `column ${table} ${canon([name, ...rest].join(" "))}`;
  return `${kind} ${table} ${name} ${canon(rest.join(" "))}`;
}

/** Lines in one list and not the other, marked < (left only) and > (right only). */
export function diffFacts(left: string[], right: string[]): string[] {
  const l = new Set(left);
  const r = new Set(right);
  return [...left.filter((x) => !r.has(x)).map((x) => `< ${x}`), ...right.filter((x) => !l.has(x)).map((x) => `> ${x}`)];
}
