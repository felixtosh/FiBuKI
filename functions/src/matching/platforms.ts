/**
 * Platforms (#873, #876, ADR-0019): businesses that collect a payment on
 * behalf of the Partner that did the work. A marketplace (Amazon,
 * AliExpress), a ride-hailing service (Uber, Bolt), a travel agency
 * (eDreams/Opodo).
 *
 * A Platform is never a File's Partner (ADR-0003) and may be a Transaction's
 * payee (ADR-0011). The matcher only learns that the two belong together: a
 * File sold or arranged through a Platform matches a Transaction whose payee
 * is that Platform, as the Match Source "platform".
 *
 * The built-in list is the one place a Platform is declared. Adding one is
 * one entry: the bank-line patterns that identify it as a payee, the words
 * that name it as the business that wrote, issued or sent a document, and the
 * phrases a document prints when the sale went through it.
 *
 * Pure, with no database import: the scorer reads it, and so may the browser.
 */

export interface Platform {
  /** Stable id, stored nowhere but compared everywhere. */
  id: string;
  /** What a Match's reasons print: "Platform: Amazon". */
  name: string;
  /**
   * Patterns over the bank line's name or partner text: a hit makes the
   * Platform the payee. Regular expressions, not globs, because the bank
   * prints a literal `*` (`UBR* PENDING.UBER.COM`, `AMZN Mktp DE*2K4`).
   */
  bankLine: readonly RegExp[];
  /** A bank line matching any of these is not the Platform, whatever else matches. */
  bankLineExclude?: readonly RegExp[];
  /**
   * Words that name the Platform, matched as whole words in the Invoicing
   * Agent's or the issuer's name and in the sender's domain. Never in the
   * document's text (#889): a seller's invoice that names Amazon in a
   * product ("Hülle für Amazon Echo") was not sold through it.
   */
  documentTerms: readonly string[];
  /**
   * Phrases in a document's text that say the sale went through the
   * Platform ("Bestellt über Amazon", Amazon's marketplace footer). A
   * Platform with no such phrase has none: the text alone never names it.
   */
  soldThroughPhrases?: readonly RegExp[];
  /**
   * Words that name the Platform in an Invoicing Agent's or issuer's name
   * only, too short to look for in a sender's domain.
   */
  agentNames?: readonly string[];
}

export const PLATFORMS: readonly Platform[] = [
  {
    id: "amazon",
    name: "Amazon",
    bankLine: [/\bamzn\s*mktp\b/i, /^amazon\b/i, /\bamazon\.(de|at|com|co\.uk|fr|it|es)\b/i, /^iba\s+de\b/i],
    // Amazon Web Services bills its own services under its own name.
    bankLineExclude: [/amazon\s+web\s+services/i, /\baws\b/i],
    documentTerms: ["amazon", "amazon.de", "amazon.at", "amazon.com"],
    soldThroughPhrases: [
      // The footer Amazon prints on a marketplace seller's invoice it hosts.
      /(?:https?:\/\/)?(?:www\.)?\bamazon\.(?:de|at|com|co\.uk|fr|it|es|nl|pl|se|com\.be)\/contact-us/i,
      /\bbestellt\s+über\s+amazon\b/i,
      /\bverkauft\s+von\s+[^\n]{1,80}?\s+über\s+amazon\b/i,
      /\bsold\s+by\s+[^\n]{1,80}?\s+(?:via|through)\s+amazon\b/i,
      /\bamazon\s+marketplace\b/i,
    ],
  },
  {
    id: "uber",
    name: "Uber",
    bankLine: [/^ubr\s*\*/i, /\buber\s*\*\s*(trip|eats)\b/i, /\buber\.(com)\b/i],
    documentTerms: ["uber.com"],
    agentNames: ["uber"],
  },
  {
    id: "bolt",
    name: "Bolt",
    bankLine: [/\bbolt\.eu\b/i, /^bolt\s*\*/i, /^bolt\s+(ride|taxi|operations)\b/i],
    documentTerms: ["bolt.eu"],
    agentNames: ["bolt"],
  },
  {
    // One agency group: an eDreams booking is charged as Opodo.
    id: "edreams-odigeo",
    name: "eDreams/Opodo",
    bankLine: [/\bopodo\b/i, /\bedreams\b/i, /\bodigeo\b/i],
    documentTerms: ["edreams", "opodo", "odigeo"],
  },
  {
    id: "aliexpress",
    name: "AliExpress",
    bankLine: [/\baliexpress\b/i],
    documentTerms: ["aliexpress", "aliexpress.com"],
    soldThroughPhrases: [
      // The notice AliExpress prints on a store's order receipt.
      /\bsold\s+by\s+a\s+third[-\s]party\s+seller,?\s+not\s+aliexpress\b/i,
    ],
  },
];

const BY_ID = new Map(PLATFORMS.map((p) => [p.id, p]));

export function platformById(id: string): Platform | null {
  return BY_ID.get(id) ?? null;
}

/** The bank line text a payee is read from, as a Transaction stores it. */
export interface BankLineFields {
  name?: string | null;
  partner?: string | null;
  partnerName?: string | null;
}

/** The Platform a Transaction's payee is, by the built-in bank-line patterns, or null. */
export function platformOfBankLine(tx: BankLineFields): Platform | null {
  const texts = [tx.name, tx.partner, tx.partnerName]
    .filter((t): t is string => typeof t === "string" && t.trim() !== "")
    .map((t) => t.trim());
  if (texts.length === 0) return null;
  for (const platform of PLATFORMS) {
    const excluded = (text: string) => (platform.bankLineExclude ?? []).some((p) => p.test(text));
    if (texts.some((text) => !excluded(text) && platform.bankLine.some((p) => p.test(text)))) {
      return platform;
    }
  }
  return null;
}

/** Unicode-aware: `ü` is a letter, so ASCII word boundaries would lie. */
const ALPHANUMERIC = /[\p{L}\p{N}]/u;

/** Is `term` in `text` as a whole word? Both lowercased by the caller. */
function containsWord(text: string, term: string): boolean {
  for (let at = text.indexOf(term); at !== -1; at = text.indexOf(term, at + 1)) {
    const before = at > 0 ? text[at - 1] : "";
    const after = text[at + term.length] ?? "";
    if (!ALPHANUMERIC.test(before) && !ALPHANUMERIC.test(after)) return true;
  }
  return false;
}

function entityName(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const name = (value as { name?: unknown }).name;
  return typeof name === "string" ? name.toLowerCase() : "";
}

/** The sold-through phrases of one Platform that `text` prints, as printed. */
function phrasesIn(platform: Platform, text: string): string[] {
  const out: string[] = [];
  for (const phrase of platform.soldThroughPhrases ?? []) {
    const hit = text.match(phrase);
    if (hit) out.push(hit[0]);
  }
  return out;
}

/**
 * Every sold-through phrase a document's text prints, of any Platform, as
 * printed. The replay keeps these and drops the rest of the text, so its copy
 * of a File has the same Platforms as the File.
 */
export function soldThroughPhrasesIn(text: string): string[] {
  return PLATFORMS.flatMap((platform) => phrasesIn(platform, text));
}

/**
 * The Platforms a File was sold through, as stored: the Platform that wrote
 * it (its Invoicing Agent: Amazon, Uber, Bolt write the seller's or driver
 * company's receipt), issued it (Amazon selling its own stock), sent it, or
 * that its text says the sale went through (a sold-through phrase). Never a
 * Platform the text merely mentions (#889). Ids, in list order.
 */
export function platformsOfDocument(data: Record<string, unknown>): string[] {
  const names = [entityName(data.extractedInvoicingAgent), entityName(data.extractedIssuer)].filter(Boolean);
  const sender = typeof data.gmailSenderDomain === "string" ? data.gmailSenderDomain.toLowerCase() : "";
  const text = typeof data.extractedText === "string" ? data.extractedText : "";
  const out: string[] = [];
  for (const platform of PLATFORMS) {
    const inNames = [...platform.documentTerms, ...(platform.agentNames ?? [])].some((term) =>
      names.some((name) => containsWord(name, term))
    );
    const bySender = platform.documentTerms.some((term) => containsWord(sender, term));
    const byPhrase = text !== "" && phrasesIn(platform, text).length > 0;
    if (inNames || bySender || byPhrase) out.push(platform.id);
  }
  return out;
}
