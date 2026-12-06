// GENERATED from the Growth OS receiver's own text rules (fillbook-growth-os-master, backend/src, commit 5956ad8 (PR 368 head; 0ca73a0 plus the dash, Greek, backslash and entity changes)): hq/hqDraftIntake.ts,
// hq/hqHandoff.ts, content/draftingNotes.ts, content/xReplyGuardrails.ts, knowledge/brandConstitution.ts. Copied with types stripped, so a
// draft the receiver would refuse (422 or 409, which spends a try) is held in HQ before it is sent. PLAIN CODE: no model, no network.
// It only holds back. WHAT IT CANNOT MIRROR: brand rules added to the receiver's database after this copy, its near-duplicate check against
// what it already holds, and its own weekly caps. A change of the receiver's rules needs this file copied again.
const DRAFTING_NOTE_PATTERNS = [
  [/\b(?:character|char|word|letter)s?\s+count\b/i, "a character or word count note"],
  [/\(\s*\d+\s*(?:characters|chars|words)\b/i, "a length note in brackets"],
  [/\[\s*(?:insert|add|link|url|placeholder|todo|tbd|image)[^\]]*\]/i, "a placeholder in square brackets"],
  [/^\s*(?:note|notes|draft note|editor'?s note|writer'?s note)\s*:/im, "a note line"],
  [/\bhere(?:'s| is) (?:a|the|your|an?) (?:draft|post|tweet|version|reply)\b/i, "an introduction to the draft"],
  [/\bas an ai\b|\blanguage model\b/i, "AI self-reference"],
  [/\b(?:url|link) counted as\b/i, "a link-length note"],
];
function findDraftingNote(text ) {
  for (const [pattern, reason] of DRAFTING_NOTE_PATTERNS) if (pattern.test(text)) return reason;
  return null;
}
const BANNED_GENERIC_PHRASES = [
  "check out our platform",
  "check out our product",
  "learn more",
  "dm me",
  "dm us",
  "sign up today",
  "click here",
  "link in bio",
  // Pushy-sales phrasing (owner direction 2026-09-19: draw people in without
  // being aggressive). Already banned in the prompts; enforced here too.
  "check it out",
  "check us out",
  "give it a try",
  "try it out",
  "free trial",
  "sign up now",
  "use code",
  // Engagement-bait closers (owner-flagged 2026-09-10, from a real Inbound
  // draft reading as a reply-farming tactic rather than a genuine
  // response): content-free lines whose only job is soliciting another
  // reply, not adding anything to what the person actually said.
  "let's keep the conversation going",
  "keep the conversation going",
  "let's continue the conversation",
  "would love to hear more",
  "let me know your thoughts",
  "what are your thoughts",
];
function containsBannedGenericPhrase(reply ) {
  const lower = reply.toLowerCase();
  const matched = BANNED_GENERIC_PHRASES.find((phrase) => lower.includes(phrase));
  return matched ? { reason: `uses the banned generic phrase "${matched}"` } : null;
}
const LINK_PATTERN = /https?:\/\/\S+|\b[a-z0-9-]+\.(com|io|co|app|net)\b/i;
function containsLink(reply ) {
  return LINK_PATTERN.test(reply);
}
const FALSE_GIVEAWAY_CLAIM_PATTERNS = [
 {
    pattern: /\b(?:does(?:n't| not)|do(?:n't| not)|never|won't|will not|isn't|is not|aren't|are not)\b[^.!?]{0,40}\b(?:run|runs|running|host|hosts|hosting|hold|holds|offer|offers|have|has|do|does|giv\w+)\b[^.!?]{0,30}\bgiveaways?\b/i,
    reason: "falsely says Fillbook does not run giveaways (the Elite giveaway was real; it has now ended)",
  },
 {
    pattern: /\b(?:there(?:'s| is) no|no such|not (?:a|an) (?:real|official|legit\w*)|fake|bogus|phony|fraudulent) (?:\w+ )?giveaways?\b|\bgiveaway\b[^.!?]{0,20}\b(?:is|was|looks|seems)\b[^.!?]{0,15}\b(?:fake|a scam|scam\w*|bogus|phony|not real|not legit\w*)/i,
    reason: "calls the real Fillbook giveaway fake or a scam",
  },
 {
    pattern: /\b(?:does(?:n't| not)|do(?:n't| not)|never|won't|will not)\b[^.!?]{0,30}\b(?:ask|asks|require|requires|tell|tells)\b[^.!?]{0,30}\b(?:follow\w*|enter (?:a |the |any |our )?(?:giveaway|contest|draw|link|email|at)|sign ?up (?:for|to) (?:a |the |any |our )?giveaway)/i,
    reason: "falsely says Fillbook never asks anyone to follow or enter (the ended giveaway did ask entrants to follow @FillbookHQ and enter)",
  },
 {
    pattern: /\b(?:does(?:n't| not)|do(?:n't| not)|never|won't|will not)\b[^.!?]{0,30}\buse\b[^.!?]{0,30}\b(?:shorten\w*|short ?links?|shorteners?|bit\.ly|tinyurl)/i,
    reason: "falsely says Fillbook does not use short links (our own /go/ links on fillbookhq.com are real)",
  },
];
function containsFalseGiveawayClaim(reply ) {
  const match = FALSE_GIVEAWAY_CLAIM_PATTERNS.find(({ pattern }) => pattern.test(reply));
  return match ? { reason: match.reason } : null;
}
const IMPERSONATION_FRAMING_PATTERN = /\bimpersonat\w*|\b(?:fake|spoof\w*|clone|knock-?off|copycat|phishing)\s+(?:account|profile|page)\b|\b(?:is|are|looks?|seems?)\s+(?:a\s+)?(?:scam|fake)\b|\bnot (?:us|affiliated|official|from us|ours)\b|\bdoes(?:n't| not) (?:come from|belong to) us\b/i;
function containsOwnPostImpersonationClaim(reply ) {
  return IMPERSONATION_FRAMING_PATTERN.test(reply) ? { reason: "calls a post from Fillbook's own account an impersonation, scam or not official" } : null;
}
const UNVERIFIED_CLAIM_PATTERNS = [
 { pattern: /\bour (customers|users|members|traders)\b[^.!?]{0,60}\b(saved|improved|increased|reduced|grew|made|earned)\b/i, reason: "claims a customer/user result not grounded in verified knowledge" },
 { pattern: /\b\d{1,3}\s*%\s*(more|less|better|faster|improvement|increase|reduction)\b/i, reason: "cites an unverified performance statistic" },
 { pattern: /\bi(?:'ve| have)\b[^.!?]{0,40}\b(made|earned|traded|profited)\b/i, reason: "speaks in first person about personally trading, which Fillbook (a product) must never do" },
 { pattern: /\bguarantee(d|s)?\b/i, reason: "makes a guarantee, which is never verifiable" },
 { pattern: /\bproven to\b/i, reason: "claims something is \"proven\" without grounding" },
 { pattern: /\b(?:make|makes|making|turn|turns)\s+you\s+(?:a\s+)?(?:profitable|funded|consistent)\b|\bwill become profitable\b|\bbecome profitable\b/i, reason: "promises or implies the trader will become profitable" },
];
const SUPPORT_CLAIM_RULES = [
 {
    pattern: /\breal[- ]?time\b|\blive sync\b|\b(?:instantly|as they happen)\b[^.!?]{0,40}\b(?:sync\w*|import\w*|updat\w*|pull\w*|appears?|shows?|trades?|fills?)\b|\b(?:sync\w*|import\w*|updat\w*|pull\w*|trades?|fills?)\b[^.!?]{0,40}\b(?:instantly|as they happen)\b/i,
    allow: /\blive on (?:google play|the app store|app store|play store)\b/i,
    reason: "claims real-time, live or instant syncing, which Fillbook does not do (it syncs on a schedule or on Sync now)",
  },
 {
    pattern: /\b(?:get|gets|getting|become|becomes|stay|stays|keep|keeps)\s+(?:you\s+)?funded\b|\bfunded\s+(?:faster|sooner)\b|\b(?:pass|passes|passing)\s+(?:your|the|an?)\s+(?:eval(?:uation)?|challenge)\b|\b(?:helps?|lets?)\s+you\s+(?:pass|get paid|get\s+(?:your\s+)?payouts?|keep\s+(?:your\s+)?payouts?)\b|\bpayouts?\s+(?:faster|sooner)\b|\bnever\s+(?:fail|lose|blow|breach)\w*\b/i,
    reason: "promises a funded, evaluation or payout outcome, or that a trader never fails or loses",
  },
 {
    pattern: /\brisk[- ]?free\b|\bno[- ]risk\b|\bzero[- ]risk\b/i,
    reason: "calls something risk-free",
  },
 {
    pattern: /\bofficial(?:ly)?\s+(?:partner|integration|supports?|integrates?)\b|\bpartner(?:ed|ing|s)?\s+with\b|\bendorsed\s+by\b|\bapproved\s+by\b|\bcertified\b|\bsponsored\s+by\b/i,
    reason: "implies a partnership, endorsement, approval or certification Fillbook does not have",
  },
];
const CLAIM_CLAUSE_BREAK = /[,;:.!?\n]|\b(?:but|though|although|however|yet|while|and)\b/gi;
function negatedBefore(text , i ) {
  const pre = text.slice(0, i);
  let cut = 0;
  for (const b of pre.matchAll(CLAIM_CLAUSE_BREAK)) cut = b.index  + b[0].length;
  return /\b(?:not|isn'?t|aren'?t|doesn'?t|don'?t|never|no|without)\b[^,;:.!?]{0,25}$/i.test(pre.slice(cut));
}
function containsUnsupportedProductClaim(text ) {
  const t = text.replace(/[\u2018\u2019]/g, "'");
  for (const rule of SUPPORT_CLAIM_RULES) {
    const allows = rule.allow ? [...t.matchAll(new RegExp(rule.allow.source, "gi"))] : [];
    for (const m of t.matchAll(new RegExp(rule.pattern.source, "gi"))) {
      const start = m.index ;
      const end = start + m[0].length;
      if (allows.some((a) => a.index  < end && a.index  + a[0].length > start)) continue;
      if (negatedBefore(t, start)) continue;
      return { reason: rule.reason };
    }
  }
  return null;
}
function containsUnverifiedClaim(reply ) {
  const match = UNVERIFIED_CLAIM_PATTERNS.find(({ pattern }) => pattern.test(reply));
  if (match) return { reason: match.reason };
  return containsUnsupportedProductClaim(reply);
}
const DASH_PATTERN = /[–—]|\s--\s|\w--\w/;
function dashProblem(text ) {
  return DASH_PATTERN.test(text) ? { reason: 'uses an em or en dash (or a "--" stand-in for one)' } : null;
}
const MARKDOWN_LABEL = /\*\*|^\s*(?:draft|option|version|variant)\s*(?:#?\d+|[a-c])\s*(?:[:.)\]-]|\(|$)/im;
function xPostTextProblem(text ) {
  if (MARKDOWN_LABEL.test(text)) return "remove markdown labels such as **Draft 1 (X)** and keep a single post";
  if (containsLink(text)) return "it contains a link";
  const violation = containsUnverifiedClaim(text) ?? containsFalseGiveawayClaim(text) ?? dashProblem(text);
  if (violation) return violation.reason;
  const note = findDraftingNote(text);
  if (note) return `it contains ${note}`;
  return null;
}
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const DASH_LIKE = /[\p{Pd}\u2212\u2043\u02D7]/gu;
function plainText(text , gap = "") {
  return text.normalize("NFKC").replace(INVISIBLE, gap).normalize("NFKC").replace(DASH_LIKE, "-").replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');
}
const EMPHASIS = /[*_~`]/g;
const plain = plainText
const HQ_LINK = /https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|io|co|net|org|app|dev|ai|me|gg|ly|xyz)\b|\b[a-z0-9-]+\.[a-z]{2,24}\/\S/i;
const UNSTORABLE = /[\u0000\p{Surrogate}]/u;
const CONTROL_OR_BLANK = /[^\P{Cc}\t\n\r]|\u2800/u;
const CONTROL_REASON = "a control character or a blank braille pattern";
const SUGGESTION_LABEL = /^[\s*#_>-]*(?:hook|reply angles?|reply ideas?|image brief|notes for the owner)\b[\s*_]*:/im;
const EXTRA_CLAIM_RULES = [
  [/\bread[- ]only\b/i, 'says "read-only"'],
  [/\b\d{1,3}\s?%\s*off\b|\bdiscount(s|ed)?\b|\bcoupon\b|\bpromo(tion)? code\b|\bfree for life\b|\blifetime (deal|access)\b/i, "mentions a discount or lifetime offer"],
  [/\b\d[\d,]*\+?\s+(active\s+)?(traders|users|customers|members)\b|#1\b|\bbest[- ]rated\b|\baward[- ]winning\b/i, "states a user count, ranking or award without evidence"],
  [/\blimited[- ]time\b|\bonly \d+ (spots?|left)\b|\bact now\b|\bends (today|tonight|soon)\b|\blast chance\b/i, "uses urgency or scarcity"],
  [/\byou should (buy|sell|take|enter|short|long)\b|\bprice target\b|\bwill (go|move) (up|down)\b/i, "gives trading advice or a prediction"],
];
function readings(text ) {
  const joined = plain(text);
  const unmarked = joined.replace(EMPHASIS, "");
  // A backslash can hide a letter from a phrase ("gua\\ranteed"), so each reading is also taken without them.
  const bare = (t) => t.replace(/\\/g, "");
  return { unmarked, all: [...new Set([joined, unmarked, plain(text, " "), bare(joined), bare(unmarked)])] };
}
/**
 * Greek letters used in formulas (NFKC has already turned the micro sign into mu): all but the ones that are Latin letters in another
 * font (Alpha, Beta, Epsilon, Eta, Iota, Kappa, Mu, Nu, Omicron, Rho, Tau, Upsilon, Chi and lowercase epsilon, iota, kappa, omicron,
 * upsilon, chi). Only let through inside a short word (a symbol, a unit), never a long one.
 */
const FORMULA_GREEK = /[\u0393\u0394\u0398\u039B\u039E\u03A0\u03A3\u03A6\u03A8\u03A9\u03B1\u03B2\u03B3\u03B4\u03B6\u03B7\u03B8\u03BB\u03BC\u03BD\u03BE\u03C0\u03C1\u03C2\u03C3\u03C4\u03C6\u03C8\u03C9]/gu;
const FORMULA_WORD_MAX = 5;
function mixesScripts(text ) {
  return (text.match(/[\p{L}\p{M}]+/gu) ?? []).some((w) => /\p{Script=Latin}/u.test(w) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(w.length <= FORMULA_WORD_MAX ? w.replace(FORMULA_GREEK, "") : w));
}
const HIDDEN_IN_WORD = /[\p{Script=Latin}\p{Nd}]\p{M}*[\p{Cf}\p{Default_Ignorable_Code_Point}]+[\p{Script=Latin}\p{Nd}]/u;
const HTML_COMMENT = /<!--/;
/** Numeric and named entities, and the ones a browser also reads without the semicolon (the Latin-1 set, amp, lt, gt, quot). */
const HTML_ENTITY = /&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]{1,31};|(?:nbsp|iexcl|cent|pound|curren|yen|brvbar|sect|uml|copy|ordf|laquo|not|shy|reg|macr|deg|plusmn|sup[123]|acute|micro|para|middot|cedil|ordm|raquo|frac1[24]|frac34|iquest|amp|lt|gt|quot))/i;
/** A backslash that escapes punctuation other than an underscore, between two parts of a word. Paths and "\\d" are fine. */
const BACKSLASH_IN_WORD = /[\p{L}\p{N}]\p{M}*\\+(?!_)[\p{P}\p{S}]+[\p{L}\p{N}]/u;
function disguiseProblem(text ) {
  const normal = text.normalize("NFKC");
  if ([text, normal, normal.replace(EMPHASIS, "")].some((t) => HIDDEN_IN_WORD.test(t))) return "it has an invisible character inside a word or number";
  const { unmarked, all } = readings(text);
  if (all.some((t) => HTML_COMMENT.test(t))) return "it contains an HTML comment";
  if (all.some((t) => HTML_ENTITY.test(t))) return "it contains an HTML entity";
  if (all.some((t) => BACKSLASH_IN_WORD.test(t))) return "it has a backslash inside a word";
  return null;
}
function xShapeProblem(text ) {
  // Every long dash the hyphen mapping would hide: figure, horizontal bar, two- and three-em, and the presentation forms.
  if ([text, text.normalize("NFKC")].some((t) => /[\u2012-\u2015\u2E3A\u2E3B\uFE31\uFE32\uFE58]/.test(t))) return "text must not contain a link or a dash";
  for (const reading of [text, ...readings(text).all]) {
    // Ideographic full stops read as dots in a web address.
    if (/[–—]/.test(reading) || [reading, reading.replace(/[。｡]/g, ".")].some((t) => HQ_LINK.test(t) || containsLink(t))) return "text must not contain a link or a dash";
    if (SUGGESTION_LABEL.test(reading)) return "text carries a hook, reply idea or note section; only the post itself is accepted";
    const problem = xPostTextProblem(reading) ?? findDraftingNote(reading) ?? dashProblem(reading)?.reason;
    if (problem) return `text refused: ${problem}`;
  }
  return null;
}
function normalizeForMatch(text ) {
  return ` ${text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
}
function containsPhrase(normalizedText , phrase ) {
  const normalizedPhrase = phrase.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const suffix = /(?:guarantee|blow)$/.test(normalizedPhrase) ? "\\w*" : "";
  return new RegExp(`(?:^|\\s)${normalizedPhrase.replace(/ /g, "\\s+")}${suffix}(?:\\s|$)`).test(normalizedText);
}

// The brand rules seeded in the receiver (its migrations 0002 and 0045) that carry literal phrases. The second list applies only to text
// that mentions Fillbook.
const ALWAYS_PHRASES = ['I made this trade', 'my trade today', 'when I traded', 'shadowbanned']
const PRODUCT_PHRASES = ['real time', 'realtime', 'live drawdown', 'live tracking', 'live alerts', 'tracks every rule', 'before a breach', 'before you breach', 'any broker', 'never blow', 'guarantee']
function vocabularyProblem(text) {
  const normalized = normalizeForMatch(text)
  const hit = [...ALWAYS_PHRASES, ...(/fillbook/i.test(text) ? PRODUCT_PHRASES : [])].find(p => containsPhrase(normalized, p))
  return hit ? 'banned wording "' + hit + '"' : null
}
function wordingProblem(text) {
  const disguise = disguiseProblem(text)
  if (disguise) return disguise
  const { unmarked, all } = readings(text)
  if (mixesScripts(unmarked)) return 'it mixes Latin with Cyrillic or Greek letters inside a word'
  for (const t of all) {
    const shared = containsUnverifiedClaim(t) ?? containsFalseGiveawayClaim(t) ?? containsOwnPostImpersonationClaim(t) ?? containsBannedGenericPhrase(t)
    const reason = shared?.reason ?? EXTRA_CLAIM_RULES.find(([re]) => re.test(t))?.[1]
    if (reason) return 'it ' + reason
    const word = vocabularyProblem(t); if (word) return word
  }
  return null
}
const strings = v => typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [k, ...strings(x)]) : []
export const unstorable = body => strings(body).some(s => UNSTORABLE.test(s))
// body: exactly the object HQ is about to send (an X post body or a typed envelope), without the proof. null, or why the receiver would refuse.
export function receiverProblem(body) {
  if (unstorable(body)) return 'the body contains a NUL character or an unpaired surrogate'
  if (strings(body).some(s => CONTROL_OR_BLANK.test(s))) return 'the body contains ' + CONTROL_REASON
  const typed = 'type' in body, text = String(typed ? body.body : body.text)
  const fields = [['text', text]]
  if (!typed) {
    if (text.length < 20 || text.length > 2000 || text !== text.trim()) return 'text must be 20-2000 characters with no surrounding space'
    if (body.imageBrief !== null && (typeof body.imageBrief !== 'string' || body.imageBrief.length < 8 || body.imageBrief.length > 240)) return 'imageBrief must be null or 8-240 characters'
    if (body.imageBrief) fields.push(['imageBrief', body.imageBrief])
    const shape = xShapeProblem(text); if (shape) return shape
  } else {
    for (const reading of [text, ...readings(text).all]) { const note = findDraftingNote(reading); if (note) return 'text refused: it contains ' + note }
  }
  for (const [name, value] of fields) { const why = wordingProblem(value); if (why) return name + ' refused: ' + why }
  return null
}
