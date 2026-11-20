/**
 * The engagement validator: a deterministic, rule-based check of a translation delivery (no model, so it's
 * reproducible and can't be talked round by the deliverable's text). It always posts a responseHash, so a failing
 * score counts on chain and the buyer can be refunded at once.
 */
import { z } from "zod";
import { deliverableUri } from "@quartermaster/sdk";
import type { Hex } from "viem";

export const TranslationDeliverable = z.object({
  engagementId: z.string(),
  providerAgentId: z.string(),
  source: z.string(),
  to: z.string(),
  translation: z.string(),
  expenses: z.array(z.string()),
  note: z.string(),
});
export type TranslationDeliverable = z.infer<typeof TranslationDeliverable>;

const squash = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

export interface ValidationReport {
  score: number;
  checks: { name: string; ok: boolean }[];
  uri: string;
  hash: Hex;
  tag: string;
}

export function validateTranslation(jobSpec: string, raw: unknown): ValidationReport {
  const p = TranslationDeliverable.safeParse(raw);
  const d = p.success ? p.data : undefined;
  const checks = [
    { name: "well-formed deliverable", ok: !!d },
    { name: "translates the text named in the job", ok: !!d && d.source.trim().length > 0 && squash(jobSpec).includes(squash(d.source)) },
    { name: "target language is a language code", ok: !!d && /^[a-z]{2}(-[A-Za-z]{2})?$/.test(d.to) },
    { name: "non-empty translation that differs from the source", ok: !!d && d.translation.trim().length > 0 && squash(d.translation) !== squash(d.source) },
    { name: "plausible length", ok: !!d && d.translation.length <= d.source.length * 3 + 40 && d.translation.length >= d.source.length * 0.4 },
  ];
  const passed = checks.filter((c) => c.ok).length;
  const score = passed === checks.length ? 95 : Math.max(1, Math.round((passed / checks.length) * 60));
  const { uri, hash } = deliverableUri({ validator: "qm-rule-validator-v1", score, checks });
  return { score, checks, uri, hash, tag: "qm-translation-v1" };
}
