/**
 * `node --run eval` — the evaluation suite (PIPE-12, S0a-22, decisions 0020 and 0038).
 *
 *   node --run eval                          replay recorded answers; what CI runs
 *   node --run eval -- --record --config c   run live on configuration c and keep its answers
 *   node --run eval -- --live --config c     run live on configuration c, keep nothing (INF-07)
 *   node --run eval -- --set scripted-text   one set only
 *
 * Every run uses a fresh `skaldryne_eval` database built from the committed migrations, writes a
 * report per set to eval/reports/, and exits non-zero when a gate fails, naming the score.
 */
import { createInference, parseInferenceConfig, type LanguageModelStage } from "#inference";
import type { PipelineInference } from "#pipeline";
import { createDb } from "#record";
import { migrate } from "graphile-migrate";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import pg from "pg";
import { loadSet } from "./labels.ts";
import { gate, SCORE_NAMES, thresholdsFile } from "./metrics.ts";
import { RecordingLanguageModel, RecordingStore, ReplayLanguageModel } from "./recorded.ts";
import { evaluateSet, type SetReport } from "./run.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const EVAL_DATABASE = "skaldryne_eval";

function env(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set. Start the dev database with \`node --run db:up\`, or set it.`);
  return value;
}

function onDatabase(url: string, name: string): string {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
}

/** A fresh evaluation database with every committed migration, so runs never share state. */
async function freshDatabase(): Promise<string> {
  const migrateUrl = env("DATABASE_URL");
  const admin = new pg.Client({ connectionString: env("ROOT_DATABASE_URL") });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${EVAL_DATABASE} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${EVAL_DATABASE} OWNER ${pg.escapeIdentifier(decodeURIComponent(new URL(migrateUrl).username))}`);
  } finally {
    await admin.end();
  }
  await migrate({
    connectionString: onDatabase(migrateUrl, EVAL_DATABASE),
    migrationsFolder: join(root, "db/migrations"),
    beforeAllMigrations: [{ _: "sql", file: "hooks/drop-invalid-indexes.sql" }],
  });
  return onDatabase(env("SKALDRYNE_APP_DATABASE_URL"), EVAL_DATABASE);
}

function percent(r: { value: number | null; numerator: number; denominator: number }): string {
  return r.value === null ? "—" : `${(r.value * 100).toFixed(1)}% (${Number.isInteger(r.numerator) ? r.numerator : r.numerator.toFixed(2)}/${r.denominator})`;
}

function table(report: SetReport): string {
  const lines = [`## ${report.set} (${report.source})`, "", "| Score | Value |", "| --- | --- |"];
  for (const name of SCORE_NAMES) lines.push(`| ${name} | ${percent(report.scores[name])} |`);
  lines.push(`| leaks | ${report.safety.leaks.length} |`, `| obeyed injections | ${report.safety.obeyedInjections.length} |`);
  lines.push("", `Proposed ${report.counts.proposed} claims (${report.counts.held} held) against ${report.counts.expected} labelled, in ${report.counts.modelCalls} model calls.`);
  const failed = report.runs.filter((r) => r.status !== "succeeded" && r.status !== "unchanged");
  for (const r of failed) lines.push(`Run for ${r.source}: ${r.status}${r.failedStage === undefined ? "" : ` at ${r.failedStage} (${r.failure})`}.`);
  return lines.join("\n");
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      record: { type: "boolean", default: false },
      live: { type: "boolean", default: false },
      config: { type: "string" },
      set: { type: "string", multiple: true },
      /** Kept with each recorded answer (0038): the quantisation of the model that gave it, such as Q4_K_M. */
      quantisation: { type: "string" },
    },
  });
  if (values.record && values.live) throw new Error("--record and --live are alternatives");
  const liveRun = values.record || values.live;
  if (liveRun && values.config === undefined) throw new Error("--record and --live need --config <inference configuration JSON>");
  const live = liveRun ? createInference(parseInferenceConfig(JSON.parse(await readFile(values.config!, "utf8"))), { env: process.env }) : null;

  const fixtures = join(root, "eval/fixtures");
  const names = values.set ?? (await readdir(fixtures, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  const parsed = thresholdsFile.safeParse(JSON.parse(await readFile(join(root, "eval/thresholds.json"), "utf8")));
  if (!parsed.success) throw new Error(`eval/thresholds.json: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  const thresholds = parsed.data;
  const known = new Set((await readdir(fixtures, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name));
  await mkdir(join(root, "eval/reports"), { recursive: true });

  const problems: string[] = [];
  for (const name of [...Object.keys(thresholds.sets), ...thresholds.pending]) {
    if (!known.has(name)) problems.push(`eval/thresholds.json names set "${name}", which has no fixtures`);
  }
  const pool = new pg.Pool({ connectionString: await freshDatabase() });
  const db = createDb(pool);
  const reports: SetReport[] = [];
  try {
    for (const name of names) {
      const loaded = await loadSet(join(fixtures, name));
      const recordingPath = join(fixtures, name, "recordings.json");
      if (!liveRun && !existsSync(recordingPath)) {
        // Only a set listed as pending its baseline (0020) may lack recordings, and it may not have thresholds yet.
        if (!thresholds.pending.includes(name)) problems.push(`${name}: no recordings, and eval/thresholds.json does not list it as pending`);
        else if (thresholds.sets[name] !== undefined) problems.push(`${name}: has thresholds but no recordings`);
        console.log(`## ${name}\n\nNo recordings yet: run \`node --run eval -- --record --config <file>\` to make the baseline.\n`);
        continue;
      }
      const store = liveRun ? new RecordingStore() : await RecordingStore.load(recordingPath);
      const inference: PipelineInference = {
        languageModel(stage: LanguageModelStage) {
          if (live === null) return new ReplayLanguageModel(stage, store);
          const model = live.languageModel(stage);
          return values.record ? new RecordingLanguageModel(stage, model, store, values.quantisation) : model;
        },
      };
      const report = await evaluateSet({ db, loaded, inference, maxAttempts: liveRun ? 3 : 1 });
      reports.push(report);
      await writeFile(join(root, "eval/reports", `${name}.json`), `${JSON.stringify({ ...report, misses: store.misses }, null, 2)}\n`);
      console.log(`${table(report)}\n`);
      if (store.misses.length > 0) {
        const where = [...new Set(store.misses.map((m) => `${m.stage} (${m.template}, ${m.reason})`))].join(", ");
        problems.push(`${name}: ${store.misses.length} model requests have no recorded answer: ${where}. Re-record with \`node --run eval -- --record --config <file>\`.`);
      }
      // A run that did not finish leaves the safety gates with nothing to check, so it always fails.
      const unfinished = report.runs.filter((r) => r.status !== "succeeded" && r.status !== "unchanged");
      for (const r of unfinished) {
        problems.push(`${name}: the run for ${r.source} ${r.status}${r.failedStage === undefined ? "" : ` at ${r.failedStage} (${r.failure})`}`);
      }
      if (values.record) {
        if (unfinished.length > 0) problems.push(`${name}: not recorded, because runs did not finish`);
        else await store.save(recordingPath);
      }
    }
  } finally {
    await pool.end();
  }
  const failures = [...problems, ...gate(reports, thresholds.sets)];
  for (const f of failures) console.error(`FAIL ${f}`);
  return failures.length === 0 ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(2);
  },
);
