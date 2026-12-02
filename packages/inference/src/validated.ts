/**
 * Structured output validation, shared by every LanguageModel (decision 0008): output that fails is
 * retried once with the errors attached, then fails the stage with the output kept.
 */
import type { OutputSchema, ValidationResult } from "./capabilities.ts";
import type { SentMessage } from "./cost.ts";

export interface Attempt {
  /** The raw text the model produced. */
  readonly text: string;
  /** Why the output may be incomplete, added to the issues if it fails validation. */
  readonly note?: string;
}

export type ValidatedOutcome<T> =
  | { readonly ok: true; readonly value: T; readonly attempts: number; readonly messages: readonly SentMessage[] }
  | {
      readonly ok: false;
      readonly output: string;
      readonly issues: readonly string[];
      readonly attempts: number;
      readonly messages: readonly SentMessage[];
    };

/**
 * Runs `complete` with the conversation so far, validating each reply. `messages` grows with the
 * failed reply and a correction request, so the second attempt sees what was wrong.
 */
export async function generateValidated<T>(
  schema: OutputSchema<T>,
  initial: readonly SentMessage[],
  complete: (messages: readonly SentMessage[]) => Promise<Attempt>,
): Promise<ValidatedOutcome<T>> {
  let messages = initial;
  let last: { output: string; issues: readonly string[] } = { output: "", issues: [] };
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const { text, note } = await complete(messages);
    const result = parseAndValidate(schema, text);
    if (result.ok) return { ok: true, value: result.value, attempts: attempt, messages };
    const issues = note === undefined ? result.issues : [...result.issues, note];
    last = { output: text, issues };
    if (attempt === 1) {
      messages = [
        ...messages,
        { role: "assistant", content: text },
        { role: "user", content: correctionRequest(schema.name, issues) },
      ];
    }
  }
  return { ok: false, ...last, attempts: 2, messages };
}

const MAX_ISSUES = 20;

function correctionRequest(schemaName: string, issues: readonly string[]): string {
  const listed = issues.slice(0, MAX_ISSUES).map((issue) => `- ${issue}`);
  if (issues.length > MAX_ISSUES) listed.push(`- and ${issues.length - MAX_ISSUES} more`);
  return [
    `Your output does not match the required schema "${schemaName}":`,
    ...listed,
    "Reply again with the complete corrected output only, as JSON that matches the schema.",
  ].join("\n");
}

/** Parses model text as JSON, tolerating a Markdown code fence around it, then validates it. */
export function parseAndValidate<T>(schema: OutputSchema<T>, text: string): ValidationResult<T> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(unfence(text));
  } catch {
    return { ok: false, issues: ["the output is not valid JSON"] };
  }
  return schema.validate(parsed);
}

function unfence(text: string): string {
  const match = /^\s*```(?:json)?\s*\n([\s\S]*?)\n?```\s*$/.exec(text);
  return match?.[1] ?? text;
}
