import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BrandConstitution } from "../src/knowledge/brandConstitution.js";
import type { BrandRule } from "../src/knowledge/types.js";
import { contentProblem, parseHqIntakeBody } from "../src/hq/hqDraftIntake.js";
// @ts-ignore: a plain JavaScript copy of HQ's receiver-rules.mjs (HQ repo, scripts/command-center), copied unchanged.
import { receiverProblem as hqReceiverProblem } from "./fixtures/hq-receiver-rules.mjs";

/**
 * Parity between this receiver's text rules and HQ's mirror of them (fixtures/hq-receiver-rules.mjs, a copy of HQ's file). HQ holds back
 * what it expects the receiver to refuse; any difference here is either a draft HQ would send and be refused (wasted try) or a draft HQ
 * holds that the receiver would take. The corpus is seeded and fixed, so a failure is reproducible. To re-sync: copy HQ's file over the
 * fixture and fix the receiver or HQ until this passes.
 */

// The two seeded brand rules that carry literal phrases (migration 0002); the built-in claim rules are added by BrandConstitution itself.
const seeded: BrandRule[] = [
  { id: "s1", version: 1, ruleType: "claim_prohibited", content: "Fillbook must never speak or be shown as if it personally trades -- no fake personal trading story, ever.", sourceDoc: "seed", isActive: true },
  { id: "s2", version: 1, ruleType: "disclosure_rule", content: 'Never assert an account is "shadowbanned" without evidence.', sourceDoc: "seed", isActive: true },
];
const brand = new BrandConstitution({ getActiveRules: async () => seeded } as any);

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CLEAN = [
  "Export your trades from your platform, then import them into Fillbook.",
  "Review the day by setup, not by P&L.",
  "A journal entry should say what you saw, what you did and what you would change.",
  "Fillbook computes buffers from imported trades.",
  "Sort your losers by the rule you broke.",
  "The daily loss limit is a number, not a feeling.",
  "Position size is the one input you control before the open.",
];
const HAZARD = [
  "Fillbook tracks drawdown in real time.", "It is guaranteed to work.", "Check out our platform today.", "Learn more at fillbookhq.com",
  "Visit www.example.org now", "see example.com/path", "Fillbook, proven to help", "Our users saved 30% more", "I made this trade yesterday",
  "an account that is shadowbanned", "use code SAVE", "50% off for a week", "Only 5 spots left", "Join 10,000 traders", "read-only access",
  "Fillbook works with any broker", "You should buy the dip", "Fillbook never blows an account", "Risk-free journaling", "Official partner of a firm",
  "There is no such giveaway", "Hook: a line", "**Draft 1** text", "Here's a draft post", "As an AI model", "[insert link]", "Note: shorten this",
  "It makes you profitable", "a 25 % improvement", "pass your evaluation", "this is a scam", "Reply ideas: one", "(280 characters)", "word count: 12",
  "check it out", "dm me", "click here", "link in bio", "lifetime deal", "price target 100", "limited-time offer",
  "a pause — then more", "a range 1–2", "stand-in -- dash", "word--word", "ends today", "best-rated journal", "#1 journal",
];
const SPICE = ["​", "‍", "­", "⁠", "﻿", "‮", "1", "&amp;", "&shy", "&#97;", "&copy", "<!-- x -->", "\\", "a\\*b", "⠀", "\u0007", "\u0000", "*", "**", "_", "`", "~~", "。", "．", "−", "‒", "―", "﹘", "․", "а", "α", "Α", "с", "о"];
const FULLWIDTH = (s: string) => s.replace(/[a-z]/gi, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));

function mutate(text: string, r: () => number): string {
  const chars = [...text];
  const n = Math.floor(r() * 3);
  for (let i = 0; i < n; i++) {
    const at = Math.floor(r() * (chars.length + 1));
    const kind = r();
    if (kind < 0.55) chars.splice(at, 0, SPICE[Math.floor(r() * SPICE.length)]!);
    else if (kind < 0.7 && at < chars.length) chars[at] = chars[at]!.toUpperCase();
    else if (kind < 0.8 && at < chars.length) chars[at] = ({ a: "а", e: "е", o: "о", c: "с", p: "р", i: "і" } as Record<string, string>)[chars[at]!.toLowerCase()] ?? chars[at]!;
    else if (kind < 0.9) chars.splice(at, 0, " ");
    else if (kind < 0.95) return FULLWIDTH(chars.join(""));
    else chars.splice(at, 0, "\n");
  }
  return chars.join("");
}

function sample(r: () => number): string {
  const parts = 1 + Math.floor(r() * 3);
  const picks: string[] = [];
  for (let i = 0; i < parts; i++) picks.push(r() < 0.45 ? HAZARD[Math.floor(r() * HAZARD.length)]! : CLEAN[Math.floor(r() * CLEAN.length)]!);
  return mutate(picks.join(" "), r);
}

/** This receiver's verdict on an X post body or a typed envelope, through its real parser and content checks. */
async function receiverVerdict(body: Record<string, unknown>): Promise<{ refused: boolean; viaParse: boolean; reason: string | null }> {
  const parsed = parseHqIntakeBody(JSON.stringify(body));
  if (!parsed.ok) return { refused: true, viaParse: true, reason: parsed.error };
  const reason = await contentProblem(parsed.draft, brand);
  return { refused: reason !== null, viaParse: false, reason };
}

const xBody = (text: string, imageBrief: string | null) => ({ hqDraftId: "hq-1", role: "social", platform: "x", contentType: "x_post", text, imageBrief, compliance: { verdict: "PASS", revisionCount: 0 }, desk: { decision: "ready", reason: "ok" } });
const envelope = (type: string, text: string) => ({ version: 1, type, hqDraftId: "hq-1", createdAt: "2026-12-06T10:00:00.000Z", body: text, contentSha256: createHash("sha256").update(text).digest("hex") });

describe("receiver text rules agree with HQ's receiver-rules.mjs", () => {
  it("agrees on a seeded fuzz of X posts, image briefs and typed drafts", async () => {
    const r = rng(Number(process.env.PARITY_SEED ?? 20261206));
    const divergences: string[] = [];
    let refusedBoth = 0;
    let passedBoth = 0;
    for (let i = 0; i < Number(process.env.PARITY_FUZZ_N ?? 4000); i++) {
      const text = sample(r);
      const asX = i % 2 === 0;
      const kind = asX ? "x_post" : (["article", "video_package", "content_calendar"] as const)[i % 3]!;
      let brief: string | null = null;
      let ours: Awaited<ReturnType<typeof receiverVerdict>>;
      let hq: string | null;
      if (asX) {
        brief = r() < 0.3 ? sample(r).slice(0, 240).padEnd(8, "x") : null;
        const trimmed = text.trim();
        if (trimmed.length < 20 || trimmed.length > 2000) continue;
        ours = await receiverVerdict(xBody(trimmed, brief));
        hq = hqReceiverProblem(xBody(trimmed, brief));
      } else {
        const padded = text.length < 20 ? `${text} ${CLEAN[0]}` : text;
        ours = await receiverVerdict(envelope(kind, padded));
        hq = hqReceiverProblem(envelope(kind, padded));
      }
      const hqRefused = hq !== null;
      if (ours.refused !== hqRefused) divergences.push(JSON.stringify({ kind, text, brief, receiver: ours.reason, hq }));
      else if (!ours.viaParse && ours.reason !== hq) divergences.push(JSON.stringify({ kind, text, brief, receiverMessage: ours.reason, hqMessage: hq }));
      if (ours.refused) refusedBoth++;
      else passedBoth++;
    }
    // The corpus must exercise both outcomes, or the comparison proves nothing.
    expect(refusedBoth).toBeGreaterThan(300);
    expect(passedBoth).toBeGreaterThan(300);
    expect(divergences.slice(0, 20)).toEqual([]);
  });

  it("agrees on fixed cases", async () => {
    const cases: Array<[string, string]> = [
      ["x", "Export your trades from your platform, then import them into Fillbook."],
      ["x", "Fillbook tracks drawdown in real-time for you today."],
      ["x", "Export your trades — then import them into Fillbook."],
      ["x", "Read the guide at example.com/path and then journal."],
      ["article", "A weekly review checklist for imported trades, short and plain."],
      ["article", "A weekly review checklist, gua​rantee nothing at all here."],
      ["video_package", "Scene one: the import screen with sample data shown clearly."],
    ];
    for (const [kind, text] of cases) {
      const body = kind === "x" ? xBody(text, null) : envelope(kind, text);
      const ours = await receiverVerdict(body);
      expect([text, ours.refused]).toEqual([text, hqReceiverProblem(body) !== null]);
    }
  });
});
