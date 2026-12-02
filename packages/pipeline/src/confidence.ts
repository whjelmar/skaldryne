/**
 * Confidence from signals a reviewer can see (MODEL-10). No model's assessment of its own certainty
 * is an input: the extraction schema has no confidence field, and the verification verdict is a
 * separate call's judgement of the cited text.
 */

export type Verdict = "supported" | "partial" | "unsupported" | "unverified";

export interface Signals {
  /** The citation check's verdict on the cited passages (PIPE-02). */
  readonly verification: Verdict;
  readonly verificationReason?: string;
  /** Distinct passages cited for the claim. */
  readonly passages: number;
  /** Distinct speakers in the cited passages; 0 when the source has no speaker labels. */
  readonly speakers: number;
  /** Times the same claim was stated across windows of the run. */
  readonly mentions: number;
  /** Set when an entity name was matched only as a likely misspelling: a guess for the reviewer. */
  readonly nameMatch?: "misspelling";
}

const BASE: Record<Verdict, number> = { supported: 0.6, partial: 0.35, unverified: 0.2, unsupported: 0.05 };

/** A claim's confidence in [0, 1]. Corroboration raises it, but never above what verification allows. */
export function confidence(s: Signals): number {
  const corroboration =
    0.08 * Math.min(Math.max(s.passages - 1, 0), 3) +
    0.1 * Math.min(Math.max(s.speakers - 1, 0), 2) +
    0.04 * Math.min(Math.max(s.mentions - 1, 0), 2);
  const ceiling = s.verification === "supported" ? 0.98 : s.verification === "partial" ? 0.6 : BASE[s.verification];
  return Math.round(Math.min(BASE[s.verification] + corroboration, ceiling) * 1000) / 1000;
}

/** A claim is held for review, flagged with its reason, when its citations did not hold up (S0a-17). */
export function isHeld(s: Signals): boolean {
  return s.verification === "unsupported" || s.verification === "unverified";
}
