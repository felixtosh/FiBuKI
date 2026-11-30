/**
 * Shared Transaction Scoring Module
 *
 * The pure scoring core and the readers of its inputs. Every surface reaches
 * it through the matcher (`matcher.ts`, #613), which decides which pairs are
 * possible and assembles what each is scored with.
 */

import { Timestamp } from "firebase-admin/firestore";
import { assessImpliedFx, isSameCurrency, type FxAssessmentOptions } from "../fx/fxPlausibility";
import {
  readBankOriginalAmount,
  type BankOriginalAmount,
} from "../fx/bankOriginalAmount";
import { selectEffectiveCycleForAmount, ResolvedEffectiveCycle } from "./billingCycle";
import {
  COVERAGE_RATIO,
  REMAINDER_CLOSE_TOLERANCE,
  deriveCoverage,
  filePaymentTotal,
  isRemainderClosed,
} from "./coverage";
import type { DocumentType, DocumentationState } from "../documents/types";
import {
  SETTLEMENT_LAG_MIN_FREQUENCY_DAYS,
  daysAfter,
  isDueDateHit,
  learnedCycleSettlementLag,
} from "./dueDate";
import {
  DEBIT_DATE_SETTLEMENT_DAYS,
  isDebitDateHit,
} from "./debitDate";
import type { TransactionType } from "../imports/transactionType";
import { stripGenericBankingTerms } from "./genericBankingTerms";
import { platformOfBankLine, platformsOfDocument } from "./platforms";
import { learnedPlatformsOf } from "./learnedPlatforms";
import { toDateSafe } from "../utils/toDateSafe";
import { dayOf } from "../utils/storedDay";
import { MATCH_WINDOW_DAYS, MATCH_WINDOW_MAX_INSTALMENT_DAYS } from "./matchWindow";

// The payment total is Coverage's figure too, so it lives with Coverage (#239).
// Re-exported here because this is where every caller already imports it from.
export { filePaymentTotal } from "./coverage";

// === Configuration ===

export const SCORING_CONFIG = {
  /** Minimum confidence for auto-matching (creates connection) */
  AUTO_MATCH_THRESHOLD: 85,
  /**
   * Bonus when the two hard financial facts agree on their own: a cent-exact
   * amount (same currency) AND the same day. 40 + 25 + 20 = 85, so this pair
   * clears AUTO_MATCH_THRESHOLD without needing partner corroboration (#78).
   */
  HARD_FACTS_BONUS_SAME_DAY: 20,
  /**
   * Bonus for a cent-exact amount within 3 days. 40 + 22 + 15 = 77: a strong
   * suggestion, but auto-connect still needs one more signal (any partner
   * text match >= 12 pushes it over 85).
   */
  HARD_FACTS_BONUS_CLOSE: 15,
  /**
   * A Platform hit (#876, ADR-0019): the File was sold or arranged through
   * the Platform that is the Transaction's payee. A Partner-level Score, the
   * smallest that lifts the cent-exact, within-3-days 77 over
   * AUTO_MATCH_THRESHOLD. Counts only where no Partner Score applies, and
   * never boosts the date as a Partner Score does: 38 (1% off) + 25 + 15 =
   * 78, so only a cent-exact amount connects by itself.
   */
  PLATFORM_MATCH: 15,
  /**
   * Days after a Debit Date its collection may still be booked (#136). Inside
   * that lag a Debit Date hit counts as a same-day endpoint, and since #618 a
   * Due Date hit does too (SETTLEMENT_LAG_DAYS, the same three days).
   */
  DEBIT_DATE_SETTLEMENT_DAYS,
  /** Shortest learned cycle whose expected day gets the settlement lag (#618). */
  SETTLEMENT_LAG_MIN_FREQUENCY_DAYS,
  /**
   * On top of the same-day bonus when a Debit Date hit lands on a direct
   * debit with a cent-exact amount (#136): the Partner said when it would
   * collect, and the bank line says it collected. 40 + 25 + 20 + 10 = 95.
   */
  DEBIT_DATE_DIRECT_DEBIT_BONUS: 10,
  /** Minimum confidence to show as suggestion */
  SUGGESTION_THRESHOLD: 50,
  /**
   * A qualified invoice-number hit (#137). An invoice number is a globally
   * unique token, so a hit is proof rather than a hint: 50 is a suggestion on
   * its own (SUGGESTION_THRESHOLD), and 40 + 50 = 90 carries a cent-exact
   * amount past AUTO_MATCH_THRESHOLD with no other signal. Deliberately the
   * floor that satisfies both and no more — the weight auto-connects, so what
   * counts as "qualified" (MIN_INVOICE_NUMBER_LENGTH plus a delimited match)
   * is what keeps it safe.
   */
  INVOICE_NUMBER_MATCH: 50,
  /**
   * Characters an extracted invoice number needs before it can earn
   * INVOICE_NUMBER_MATCH (#137). Some issuers number invoices in four digits,
   * and a four-digit token turning up somewhere in a bank string is
   * coincidence. Below this it keeps the pre-#137 score of 5.
   */
  MIN_INVOICE_NUMBER_LENGTH: 6,
  /**
   * Widest payment window `[issueDate, dueDate]` scored as a window when no
   * billing cycle is learned (#236). A wider one scores only its two
   * endpoints: a wide window flattens the date as a discriminator, and
   * without a learned `frequencyDays` nothing else stops a neighbouring
   * period's same-amount charge from landing inside it. Austrian payment
   * terms are almost always 14 or 30 days, so this rarely binds.
   */
  DUE_DATE_WINDOW_CAP_DAYS: 30,
  /** Max suggestions to store per file */
  MAX_SUGGESTIONS: 5,
  /** Max results to return from callable */
  MAX_RESULTS: 20,
  /**
   * Coverage: how much of a Transaction its connected Files must explain
   * before it counts as documented and stops taking auto-connections (#239).
   * A ratio, because it has to hold for a 12 EUR line and a 12 000 EUR line
   * alike.
   */
  COVERAGE_RATIO,
  /**
   * Cents. Does a candidate File close a Transaction's Remainder? Absolute,
   * because rounding and Trinkgeld are absolute (#239). The detail panels
   * read this same number.
   */
  REMAINDER_CLOSE_TOLERANCE,
};

// === Types ===

export type TransactionMatchSource =
  | "amount_exact"
  | "amount_close"
  | "date_exact"
  | "date_close"
  | "partner"
  | "iban"
  | "reference"
  | "precision_hint"
  /** The Transaction was booked on the File's Debit Date or within its settlement lag (#136). */
  | "debit_date"
  /**
   * The amount was judged against the Transaction's Remainder, not its full
   * amount (#239). Never alone: it accompanies whatever the amount ladder
   * said, so a 214,20 File on a 500,00 line reads as an exact hit against a
   * 214,20 Remainder rather than as a scorer bug.
   */
  | "amount_remainder"
  /**
   * The File was sold or arranged through the Platform that is the
   * Transaction's payee (#876): Amazon for a marketplace seller's receipt.
   * The Platform's name is `breakdown.platform`.
   */
  | "platform";

export interface ScoreBreakdown {
  amount: number;
  date: number;
  partner: number;
  iban: number;
  reference: number;
  hint: number;
  /** Combination bonus for exact amount + exact/close date (see HARD_FACTS_BONUS_*) */
  hardFacts: number;
  /**
   * Present only when `amount` above was scored against the Transaction's
   * Remainder (#239); the figure it was scored against, in cents. Absent
   * means the full amount, which is what every pre-#239 breakdown means.
   * This is what makes a stored Match identifiable as a Remainder Match.
   */
  scoredAgainstRemainder?: number;
  /**
   * Present only when `amount` was scored against the File's Outstanding
   * amount (#615, ADR-0013): a payment is connected and this Transaction was
   * judged as a further one. The figure, in cents.
   */
  scoredAgainstOutstanding?: number;
  /**
   * Present only when `amount` was scored against the nearest instalment the
   * File prints (#615): nothing being paid yet, or the nearest unpaid one
   * when it fits better than the Outstanding amount (#716). That instalment,
   * in cents.
   */
  scoredAgainstInstalment?: number;
  /**
   * Present only when the bank line cites the File's invoice number and pays
   * part of it, with no printed instalment or Outstanding amount to judge it
   * by (#615): the amount is no mismatch, the Confidence stays below
   * AUTO_MATCH_THRESHOLD, and it never connects itself.
   */
  instalmentCandidate?: true;
  /**
   * Present only when `date` was scored against a printed instalment's due
   * date rather than the File's own dates (#716): the Transaction was judged
   * against that instalment, or closed the Outstanding amount of a File that
   * prints instalments. The stored day, as `YYYY-MM-DD`.
   */
  scoredAgainstDueDate?: string;
  /**
   * Present only on a refund's original (#882, ADR-0010 D9): a purchase File
   * proposed for a money-in line of its Partner, not scored by this core.
   * "full" gives back the File's total, "partial" one of its line items.
   */
  refundOriginal?: "full" | "partial";
  /**
   * Present only when `partner` is a Platform hit (#876): the Platform's name,
   * so the reasons read "Platform: Amazon".
   */
  platform?: string;
}

export interface TransactionPreview {
  date: Timestamp;
  amount: number;
  currency: string;
  name: string;
  partner: string | null;
}

/** What the target's existing documentation did to this pair (#104). */
export type DocumentationOutcome = "clear" | "upgrade" | "capped" | "suppressed";

export type DocumentationReason =
  /** The target holds nothing, or only a no-receipt category. */
  | "target-undocumented"
  /** The one case suppression must never hide: it closes the VAT gap. */
  | "invoice-upgrades-receipt-only"
  /** The target already holds a document of this class. */
  | "duplicate-document-class"
  /** A payment confirmation against a line that already has its Rechnung. */
  | "receipt-against-invoice"
  /** This candidate's own type is not established. */
  | "candidate-unclassified"
  /** The target's attached documents are not classified. */
  | "target-documents-unclassified";

export interface DocumentationAssessment {
  outcome: DocumentationOutcome;
  reason: DocumentationReason;
  /** The score before the rule touched it, so a suppression is inspectable. */
  confidenceBefore: number;
}

export interface TransactionMatchScore {
  transactionId: string;
  confidence: number;
  matchSources: TransactionMatchSource[];
  breakdown: ScoreBreakdown;
  preview: TransactionPreview;
  /**
   * Present only when the caller supplied the target's documentation state.
   * Absent means the rule did not run, not that the pair is clear (#104).
   */
  documentation?: DocumentationAssessment;
}

export interface FileMatchingData {
  extractedAmount?: number | null;
  /**
   * Freiwilliges Trinkgeld printed on the document (#172). Not part of the
   * VAT base, but part of what the card was charged — see filePaymentTotal.
   */
  extractedTipAmount?: number | null;
  extractedCurrency?: string | null;
  extractedDate?: Timestamp | null;
  /**
   * The Due Date the document states (#236). With `extractedDate` it spans
   * the payment window the Transaction date is scored against. Absent or
   * null collapses the window to the issue date, which scores exactly as
   * before the field existed.
   */
  extractedDueDate?: Timestamp | null;
  /** The Debit Date (Einzugsdatum) the File states, typed (#136). */
  extractedDebitDate?: Timestamp | null;
  extractedPartner?: string | null;
  extractedIban?: string | null;
  extractedText?: string | null;
  /**
   * The document's own invoice number (#137). The needle for the reference
   * source: a globally unique token, so finding it in the bank's text
   * identifies the pair rather than merely hinting at it.
   */
  extractedInvoiceNumber?: string | null;
  partnerId?: string | null;
  precisionSearchHint?: {
    transactionId: string;
    matchConfidence?: number;
    /** The search strategy that wrote the hint; absent on old hints. */
    searchStrategy?: string;
  } | null;
  /**
   * This document's §11 classification (#104). Absent on a file extracted
   * before the classifier existed, which is treated as "not established"
   * rather than as any particular type.
   */
  documentType?: DocumentType | null;
  /**
   * The instalments the File prints (#615), as stored. Before any payment
   * the nearest one is what a Transaction's amount is judged against, and a
   * payment of exactly one may connect itself (ADR-0013).
   */
  extractedInstalments?: FileInstalment[] | null;
  /**
   * The File's Outstanding amount in cents (#615), set by the matcher once a
   * payment is connected. Above zero, a further Transaction is scored against
   * it, never against the full total. Zero (paid in full) or null (no figure,
   * a payment in another currency): the full total, as before. Absent:
   * nothing is paid yet.
   */
  outstanding?: number | null;
  /**
   * The Transactions the File is already on, set by the matcher (#615). None
   * of them is judged as a further payment.
   */
  transactionIds?: string[];
  /**
   * The Platforms the File was sold or arranged through (#876), by id: the
   * one that wrote, issued or sent it, or that its text says the sale went
   * through (`platformsOfDocument`; never one its text merely mentions, #889),
   * and, set by the matcher,
   * the ones its Partner learned from the User's connections (#880).
   */
  platforms?: string[];
}

/** One instalment a File prints, as the scorer reads it (#615). */
export interface FileInstalment {
  /** Cents, as a magnitude. */
  amount: number;
  /** The stored day it is due (UTC midnight), or null. */
  dueDate: Timestamp | null;
  label: string | null;
}

export interface TransactionData {
  id: string;
  amount: number;
  date: Timestamp;
  currency?: string;
  /**
   * The preserved import row. Read only for the bank-stated original amount
   * (#112) — see readBankOriginalAmount. Optional because the precision-search
   * and remap paths build a TransactionData without it.
   */
  _original?: { rawRow?: Record<string, string> | null } | null;
  name?: string;
  /** The user's own booking text. Part of the reference haystack (#137). */
  description?: string | null;
  partner?: string;
  partnerName?: string;
  partnerId?: string;
  partnerIban?: string;
  reference?: string;
  /**
   * How this transaction is already documented (#104). When omitted the
   * suppression rule does not run at all, so every existing caller keeps its
   * exact scores.
   */
  documentationState?: DocumentationState | null;
  /** The canonical kind of the bank line, derived at Import (#136). */
  transactionType?: TransactionType | null;
  /**
   * What the Files already connected to this transaction explain, in cents
   * (#239) — `documentedAmountOf` over their payment totals. Absent means
   * the caller does not know, which is scored exactly as "nothing connected",
   * so every pre-#239 caller keeps its scores.
   */
  documentedAmount?: number | null;
}

// === Utility Functions ===

/**
 * The precision-search strategies that look at the user's stored Files rather
 * than at mail (#589). They nominate a Transaction to the matcher and never
 * score, so a hint carrying one of these names is worth nothing.
 */
export const LOCAL_FILE_STRATEGIES: readonly string[] = ["partner_files", "amount_files"];

export function isLocalFileStrategy(strategy: string | null | undefined): boolean {
  return strategy != null && LOCAL_FILE_STRATEGIES.includes(strategy);
}

export function normalizeIban(iban: string): string {
  return iban.replace(/\s+/g, "").toUpperCase();
}

/**
 * Normalize a name for comparison (lowercase, remove common suffixes, trim)
 */
export function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/\s*(gmbh|ag|kg|ohg|ug|\be\.?k\.?|inc\.?|ltd\.?|llc|co\.?)\s*/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Check if two names match (fuzzy comparison)
 * Scoring rationale:
 * - Exact match = 25 pts (same as partner ID match - high trust)
 * - Contains match = 18 pts (e.g., "Amazon" vs "Amazon EU S.a.r.l.")
 * - Word overlap = 12-15 pts (partial confidence)
 */
export function namesMatch(
  name1: string,
  name2: string
): { match: boolean; score: number } {
  const n1 = normalizeName(name1);
  const n2 = normalizeName(name2);

  // Exact match after normalization - treat as strong as partner ID match
  if (n1 === n2) {
    return { match: true, score: 25 };
  }

  // One contains the other (for partial matches like "Amazon" vs "Amazon EU S.a.r.l.")
  if (n1.includes(n2) || n2.includes(n1)) {
    return { match: true, score: 18 };
  }

  // Check for significant word overlap (at least 2 words match)
  const words1 = n1.split(" ").filter((w) => w.length > 2);
  const words2 = n2.split(" ").filter((w) => w.length > 2);
  const matchingWords = words1.filter((w) =>
    words2.some((w2) => w === w2 || w.includes(w2) || w2.includes(w))
  );

  if (matchingWords.length >= 2) {
    return { match: true, score: 15 };
  }
  if (matchingWords.length >= 1 && (words1.length <= 2 || words2.length <= 2)) {
    return { match: true, score: 12 };
  }

  return { match: false, score: 0 };
}

// === Scoring Functions ===

/**
 * The cent-exact-then-tolerance ladder for two amounts already known to be in
 * the same currency. Tolerance is relative to the FILE amount, which is why it
 * is asymmetric — see the characterization tests.
 *
 * Extracted (#112) so the bank-original path and the same-currency path score
 * identically instead of growing a second, drifting copy.
 */
function scoreSameCurrencyLadder(
  absFile: number,
  absOther: number
): { score: number; source: TransactionMatchSource | null } {
  if (absFile === absOther) return { score: 40, source: "amount_exact" };

  const difference = Math.abs(absFile - absOther);
  const tolerance = absFile;

  if (difference <= tolerance * 0.01) return { score: 38, source: "amount_close" };
  if (difference <= tolerance * 0.05) return { score: 30, source: "amount_close" };
  if (difference <= tolerance * 0.1) return { score: 20, source: "amount_close" };
  return { score: 0, source: null };
}

/**
 * The amount ladder for a candidate File against a Transaction's Remainder
 * (#239).
 *
 * Same relative ladder as a full-amount comparison, plus one absolute rung:
 * a gap inside REMAINDER_CLOSE_TOLERANCE closes the Remainder. The absolute
 * rung is what makes the small end work — a 5,00 File against a 5,80
 * Remainder is 16% off and scores nothing relatively, while being exactly the
 * rounding-or-Trinkgeld gap the tolerance exists to forgive. It is scored as
 * `amount_close` (30) rather than as an exact hit, because it is not one.
 *
 * Currency is the caller's problem: a Remainder has no bank-stated original
 * amount behind it, so `scoreTransaction` only takes this path when document
 * and bank line already agree on currency.
 */
export function calculateRemainderAmountScore(
  filePayment: number,
  remainder: number
): { score: number; source: TransactionMatchSource | null } {
  const absFile = Math.abs(filePayment);
  const absRemainder = Math.abs(remainder);
  if (absFile === 0 || absRemainder === 0) return { score: 0, source: null };

  const ladder = scoreSameCurrencyLadder(absFile, absRemainder);
  if (ladder.source) return ladder;

  if (isRemainderClosed(absRemainder - absFile)) {
    return { score: 30, source: "amount_close" };
  }
  return { score: 0, source: null };
}

export function calculateAmountScore(
  fileAmount: number,
  txAmount: number,
  fileCurrency?: string | null,
  txCurrency?: string | null,
  txOriginal?: BankOriginalAmount | null,
  fxOptions?: FxAssessmentOptions
): { score: number; source: TransactionMatchSource | null; currencyMismatch: boolean } {
  const absFile = Math.abs(fileAmount);
  const absTx = Math.abs(txAmount);

  if (absFile === 0 || absTx === 0) {
    return { score: 0, source: null, currencyMismatch: false };
  }

  // Ground truth beats plausibility (#112). When the document is in one
  // currency and the bank line in another, the bank usually still states what
  // it charged BEFORE settling — "Original Amount 24, Original Currency USD"
  // against a EUR 20.77 row. That figure is in the document's own currency, so
  // the two can be compared directly: no rate, no tolerance, no FX band.
  //
  // Scored on the same-currency ladder and reported with currencyMismatch
  // false, because in the currency that matters this is NOT a mismatched pair
  // — it is a cent-exact one, and it should earn the hard-facts bonus (#78)
  // exactly as the equivalent domestic payment does. Only the settlement
  // differs, and the settlement is not what identifies a payment.
  if (txOriginal && !isSameCurrency(fileCurrency, txCurrency)) {
    if (isSameCurrency(fileCurrency, txOriginal.currency)) {
      const ladder = scoreSameCurrencyLadder(absFile, Math.abs(txOriginal.amount));
      if (ladder.source !== null) {
        return { ...ladder, currencyMismatch: false };
      }
      // The bank stated an original in the document's currency and the two
      // still disagree by more than 10%. That is a real disagreement about
      // real numbers, not an FX artefact, so fall through to nothing rather
      // than letting the rate-plausibility path award points for it.
      return { score: 0, source: null, currencyMismatch: false };
    }
  }

  // Currency mismatch (fork #87): the raw numbers are in different units, so
  // comparing them is meaningless — USD 24.00 vs EUR 20.86 is the SAME
  // payment and used to score 0 (13% apart, outside the 10% band), while
  // USD 10.00 vs EUR 10.00 is a different payment and used to score 20.
  // Score the plausibility of the implied exchange rate instead. It is
  // deliberately capped below a same-currency exact match (40) and never
  // sets source amount_exact, so it cannot earn the hard-facts bonus:
  // a foreign-currency file still needs partner or date corroboration.
  const fx = assessImpliedFx(fileAmount, fileCurrency, txAmount, txCurrency, fxOptions);
  if (fx.mismatch && fx.referenceRate !== null) {
    if (fx.band === "tight") return { score: 30, source: "amount_close", currencyMismatch: true };
    if (fx.band === "loose") return { score: 20, source: "amount_close", currencyMismatch: true };
    return { score: 0, source: null, currencyMismatch: true };
  }
  // A mismatched pair with no anchor (unknown/garbled code — often a
  // mis-tagged EUR document) keeps the pre-#87 behaviour: numeric ladder,
  // halved. It still never reports amount_exact as a hard fact.

  // Same currency: cent-exact, then tolerance ladder relative to the FILE amount
  let { score, source } = scoreSameCurrencyLadder(absFile, absTx);

  if (fx.mismatch && score > 0) {
    score = Math.round(score * 0.5);
  }

  return { score, source, currencyMismatch: fx.mismatch };
}

export interface BillingCycleHint {
  invoiceToTransactionDelay?: number;
  delayVariance?: number;
  /** Days between charges of this recurrence — enables the period-penalty below. */
  frequencyDays?: number;
}

export interface DateScoreResult {
  score: number;
  source: TransactionMatchSource | null;
  /**
   * The same ladder scored on the nearer ENDPOINT of the payment window
   * alone, never its interior (#236). What the hard-facts bonus reads:
   * "cent-exact and literally the same day" is a strong coincidence,
   * "cent-exact and somewhere in a 15-day window" is not. Equal to `score`
   * whenever there is no window, and on the learned-delay path.
   */
  endpointScore: number;
  /**
   * Set when the learned cycle's period penalty zeroed the date: the booking
   * sits on a neighbouring period's expected day, so it is that period's
   * charge. Neither a Due Date nor a Debit Date hit overrides it (#618).
   */
  neighbouringPeriod?: true;
}

const MS_PER_DAY = 1000 * 60 * 60 * 24;

/** The standard proximity ladder, on a day distance. */
function scoreDayDistance(daysDiff: number): { score: number; source: TransactionMatchSource | null } {
  if (daysDiff === 0) return { score: 25, source: "date_exact" };
  if (daysDiff <= 3) return { score: 22, source: "date_close" };
  if (daysDiff <= 7) return { score: 15, source: "date_close" };
  if (daysDiff <= 14) return { score: 8, source: "date_close" };
  if (daysDiff <= 30) return { score: 3, source: "date_close" };
  return { score: 0, source: null };
}

/**
 * Score the Transaction date against the payment window `[fileDate, dueDate]`
 * (#236), or against `fileDate` alone when there is no Due Date.
 *
 * Distance is zero anywhere inside the window and counts days from the
 * nearer edge outside it, fed into the unchanged ladder. Because the issue
 * date is always one edge, that distance is never greater than the distance
 * to the issue date alone, so a Due Date can only raise a score: no existing
 * Match regresses. A Due Date is not a replacement anchor. It is a deadline,
 * and a User who pays on receipt is anchored by the issue date, which is why
 * this is an interval and not a precedence rule.
 *
 * The learned `invoiceToTransactionDelay` is observed behaviour, so it (and
 * its frequencyDays period penalty) is consulted before the window. A Due Date
 * hit (#618), a booking on the Due Date or within the settlement lag after it,
 * outranks the learned delay: a date the Partner printed beats a gap the
 * learner inferred, as a Debit Date hit does in `scoreTransaction`. It does
 * not outrank the period penalty: a booking on a neighbouring period's
 * expected day is that period's charge, and the result says so
 * (`neighbouringPeriod`) so the Debit Date yields to it too.
 */
export function calculateDateScore(
  fileDate: Date,
  txDate: Date,
  billingCycle?: BillingCycleHint,
  dueDate?: Date | null
): DateScoreResult {
  const daysDiff = Math.abs(
    Math.floor(
      (fileDate.getTime() - txDate.getTime()) / MS_PER_DAY
    )
  );

  // A Due Date on or before the issue date opens no window (see below), so it
  // gets no settlement lag either.
  const windowEnd = dueDate && dueDate.getTime() > fileDate.getTime() ? dueDate : null;
  const dueDateHit = windowEnd !== null && isDueDateHit(windowEnd, txDate);

  // If billing cycle has a learned invoice-to-transaction delay, check against it
  // This handles cases like "Telekom invoice Dec 1 → bank debit Dec 15" where
  // daysDiff=14 normally scores 8, but the learned delay makes it a strong match
  if (billingCycle?.invoiceToTransactionDelay != null) {
    const expectedDelay = billingCycle.invoiceToTransactionDelay;
    const variance = billingCycle.delayVariance ?? 3;
    const actualDelay = Math.floor(
      (txDate.getTime() - fileDate.getTime()) / (1000 * 60 * 60 * 24)
    );
    const late = actualDelay - expectedDelay;
    const delayDiff = Math.abs(late);
    // #618: the expected day may fall on a weekend too, so on a monthly or
    // longer cycle a booking up to the settlement lag after it is on time,
    // on top of the variance. Forward only.
    const lag = learnedCycleSettlementLag(billingCycle.frequencyDays);

    // Checked before the near/close bands below, not after: for a short
    // frequency (e.g. weekly, 7d) with a loose delayVariance (e.g. 5d),
    // variance*2 (10) can exceed frequencyDays (7), so a same-amount
    // candidate exactly one period away would otherwise land in the "close"
    // band by raw delay proximity alone. This is the INCW9PTA bug: a
    // same-amount receipt from a neighbouring period must lose here, not
    // fall through to a proximity check that can't tell periods apart.
    //
    // Tolerance is `variance` itself (the same delay noise that governs the
    // near/close bands below), clamped to at most half a period. Without the
    // clamp, a loose variance relative to a short frequency would make this
    // check true for almost any delayDiff past the period midpoint — not
    // just delays that actually land near a period boundary — swallowing
    // same-period-but-late matches into a false rejection.
    //
    // `offset` is the booking's signed distance from the neighbouring
    // period's expected day; that charge gets the same forward lag as this
    // one (#618), so the penalty reaches `lag` days further after it.
    //
    // It also outranks a stated-date hit (#618, decided on the PR): a net-30
    // invoice paid on issue has its Due Date right where next month's charge
    // lands, and that charge must not tie the real one.
    if (billingCycle.frequencyDays) {
      const periodsAway = Math.round(delayDiff / billingCycle.frequencyDays);
      if (periodsAway >= 1) {
        const periodVariance = Math.min(variance, Math.floor(billingCycle.frequencyDays / 2));
        const offset = late - Math.sign(late) * periodsAway * billingCycle.frequencyDays;
        if (offset >= -periodVariance && offset <= periodVariance + lag) {
          return { score: 0, source: null, endpointScore: 0, neighbouringPeriod: true };
        }
      }
    }

    // Anywhere else a Due Date hit beats the learned delay: a date the
    // Partner printed beats a gap the learner inferred.
    if (dueDateHit) return { score: 25, source: "date_exact", endpointScore: 25 };

    if (late >= -variance && late <= variance + lag) {
      return { score: 25, source: "date_exact", endpointScore: 25 };
    }
    if (delayDiff <= variance * 2) return { score: 22, source: "date_close", endpointScore: 22 };
  }

  if (dueDateHit) return { score: 25, source: "date_exact", endpointScore: 25 };

  // Standard date proximity scoring, over the payment window when there is one.
  // A Due Date on or before the issue date is no window: equal collapses to
  // the point anyway, and an inverted one is a misread that would otherwise
  // manufacture confident matches.
  if (!windowEnd) {
    const point = scoreDayDistance(daysDiff);
    return { ...point, endpointScore: point.score };
  }

  const dueDiff = Math.abs(Math.floor((windowEnd.getTime() - txDate.getTime()) / MS_PER_DAY));
  const endpointDiff = Math.min(daysDiff, dueDiff);

  // The bound: without a learned cycle there is no period penalty guarding a
  // wide window, so past the cap only the endpoints count.
  const cycleLearned =
    billingCycle?.invoiceToTransactionDelay != null && Boolean(billingCycle.frequencyDays);
  const windowDays = (windowEnd.getTime() - fileDate.getTime()) / MS_PER_DAY;
  const scoreInterior = cycleLearned || windowDays <= SCORING_CONFIG.DUE_DATE_WINDOW_CAP_DAYS;
  const inside =
    txDate.getTime() >= fileDate.getTime() && txDate.getTime() <= windowEnd.getTime();

  const endpoint = scoreDayDistance(endpointDiff);
  const result = scoreInterior && inside ? scoreDayDistance(0) : endpoint;
  return { ...result, endpointScore: endpoint.score };
}

/** A token this short is a coincidence wherever it lands. Pre-#137 floor. */
export const MIN_REFERENCE_LENGTH = 3;

/** Pre-#137 weight: a containment hit that nothing has qualified as proof. */
const WEAK_REFERENCE_SCORE = 5;

const ALPHANUMERIC = /[\p{L}\p{N}]/u;

/** The fields a Transaction states about itself in words, for #137's search. */
export type TransactionSearchFields = Pick<
  TransactionData,
  "name" | "description" | "partner" | "reference" | "_original"
>;

/**
 * Everything the Transaction says about itself, lowercased into one haystack
 * (#137). Not `reference` alone: on the observed Magenta line the bank's
 * Payment Reference column landed in `name`, so the invoice number was on the
 * record the whole time, in a field the scorer never read. The preserved raw
 * row is in for the same reason — a column the import did not map to a field
 * is still the bank's own text.
 */
export function transactionSearchText(txData: TransactionSearchFields): string {
  const parts: (string | null | undefined)[] = [
    txData.name,
    txData.description,
    txData.partner,
    txData.reference,
  ];
  const rawRow = txData._original?.rawRow;
  if (rawRow) parts.push(...Object.values(rawRow));
  return parts
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join(" ")
    .toLowerCase();
}

/**
 * Is `needle` in `haystack` bounded by a non-alphanumeric character or a
 * string edge? `2145` sits inside `SG5RF2145` without being delimited by it,
 * and a weight that auto-connects must not fire on an accident like that.
 */
function containsDelimited(haystack: string, needle: string): boolean {
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    const before = at > 0 ? haystack[at - 1] : "";
    const after = haystack[at + needle.length] ?? "";
    if (!ALPHANUMERIC.test(before) && !ALPHANUMERIC.test(after)) return true;
  }
  return false;
}

/**
 * The invoice-number Match Source (#137).
 *
 * Searches from the Transaction towards the File: does the Transaction's text
 * contain the File's `extractedInvoiceNumber`? The pre-#137 test asked the
 * opposite — does the document's text contain the whole bank string — which a
 * line like "Magenta Mobil Rechnung 4711000123 vom 05.01.2026 - Details unter
 * mein.magenta.at" can never satisfy, because no invoice prints the bank's
 * marketing.
 *
 * A qualified hit scores INVOICE_NUMBER_MATCH. Qualified means BOTH bars:
 * at least MIN_INVOICE_NUMBER_LENGTH characters, AND a delimited match. Below
 * either bar the hit keeps the pre-#137 WEAK_REFERENCE_SCORE rather than
 * scoring zero — it is still weak evidence, just not proof.
 *
 * The conditional date bonus is untouched by #137; #135 owns date scoring.
 */
export function calculateReferenceScore(
  fileData: Pick<FileMatchingData, "extractedText" | "extractedInvoiceNumber">,
  txData: TransactionSearchFields,
  currentDateScore: number
): {
  score: number;
  dateBonus: number;
  source: TransactionMatchSource | null;
} {
  const dateBonus = currentDateScore < 15 ? 10 : 0;

  const invoiceNumber = (fileData.extractedInvoiceNumber ?? "").trim().toLowerCase();
  if (invoiceNumber.length >= MIN_REFERENCE_LENGTH) {
    const txText = transactionSearchText(txData);
    if (txText.includes(invoiceNumber)) {
      const qualified =
        invoiceNumber.length >= SCORING_CONFIG.MIN_INVOICE_NUMBER_LENGTH &&
        containsDelimited(txText, invoiceNumber);
      return {
        score: qualified ? SCORING_CONFIG.INVOICE_NUMBER_MATCH : WEAK_REFERENCE_SCORE,
        dateBonus,
        source: "reference",
      };
    }
  }

  // The pre-#137 direction, kept at its old weight. It cannot fire on the
  // Magenta line, but a File extracted before the invoice-number field existed
  // — or one the extractor found no number on — has nothing else, and #137 is
  // meant to be monotone upward: no pair that scores today may stop scoring.
  const reference = (txData.reference ?? "").trim().toLowerCase();
  const extractedText = (fileData.extractedText ?? "").toLowerCase();
  if (reference.length >= MIN_REFERENCE_LENGTH && extractedText.includes(reference)) {
    return { score: WEAK_REFERENCE_SCORE, dateBonus, source: "reference" };
  }

  return { score: 0, dateBonus: 0, source: null };
}

/**
 * Calculate partner score with multiple matching strategies:
 * 1. Partner ID match (strongest signal)
 * 2. Partner text match (file's extractedPartner vs transaction's name/partner)
 * 3. Partner alias match (check if transaction name matches any alias of file's assigned partner)
 */
export function calculatePartnerScore(
  fileData: FileMatchingData,
  txData: TransactionData,
  partnerAliases?: string[]
): { score: number; source: TransactionMatchSource | null } {
  // 1. Direct partner ID match (strongest - both have partnerId assigned)
  if (
    fileData.partnerId &&
    txData.partnerId &&
    fileData.partnerId === txData.partnerId
  ) {
    return { score: 25, source: "partner" };
  }

  // Get transaction's text name (could be in 'name', 'partner', or 'partnerName' field)
  const txName = txData.name || txData.partner || txData.partnerName || "";
  if (!txName) {
    return { score: 0, source: null };
  }

  // 2 & 3. Check the file's extracted partner text and every partner alias
  // against the transaction name, taking the best-scoring match rather than
  // the first (#138) — the alias list is not ordered by relevance, and the
  // user Partner's own name sitting first must not shadow a stronger brand
  // alias further down the list.
  const candidates = [
    ...(fileData.extractedPartner ? [fileData.extractedPartner] : []),
    ...(partnerAliases || []),
  ];

  let best: { score: number; source: TransactionMatchSource | null } = { score: 0, source: null };
  for (const candidate of candidates) {
    // #235/#271: banking boilerplate is stripped from the BANK-LINE side only,
    // per candidate — a word the candidate name itself carries stays in the
    // line, so a Partner legitimately named by one still matches. A line that
    // is nothing but boilerplate scores 0: an empty string must never reach
    // the substring comparison, where it would match everything.
    const cleanedTxName = stripGenericBankingTerms(txName, candidate);
    if (!cleanedTxName) continue;
    const result = namesMatch(candidate, cleanedTxName);
    if (result.match && result.score > best.score) {
      best = { score: result.score, source: "partner" };
    }
  }

  return best;
}

/**
 * What the target's existing documentation says about this candidate (#104).
 *
 * Suppression happens HERE, at scoring, rather than in the candidate query.
 * Filtering out documented transactions up front is simpler and would kill
 * all 25 false proposals seen on 2026-08-17 — but it also kills the
 * invoice-after-receipt upgrade, which is the one case that must survive.
 * Keeping the decision in the scorer also makes a suppressed pair an
 * inspectable judgement rather than a row that silently never existed.
 *
 * This rule is deliberately independent of the dismissal list. Dismissal
 * means "this pair is wrong"; suppression means "this document is redundant
 * here". Two different facts, and these pairs are right.
 */
export function assessDocumentation(
  documentType: DocumentType | null | undefined,
  documentationState: DocumentationState
): { outcome: DocumentationOutcome; reason: DocumentationReason } {
  // Nothing to be redundant with. A no-receipt category is how a line with no
  // document is resolved, so attaching a real one there is always an upgrade.
  if (documentationState === "undocumented" || documentationState === "no-receipt-category") {
    return { outcome: "clear", reason: "target-undocumented" };
  }

  // The target holds documents we could not classify. Suppressing would risk
  // hiding the invoice that closes the gap; proposing at full score would
  // auto-connect on missing information. Neither — send it to a human.
  if (documentationState === "unknown") {
    return { outcome: "capped", reason: "target-documents-unclassified" };
  }

  // The candidate's own type is not established, against a documented target.
  if (documentType !== "invoice" && documentType !== "receipt") {
    return { outcome: "capped", reason: "candidate-unclassified" };
  }

  if (documentationState === "receipt-only") {
    return documentType === "invoice"
      ? { outcome: "upgrade", reason: "invoice-upgrades-receipt-only" }
      : { outcome: "suppressed", reason: "duplicate-document-class" };
  }

  // documentationState === "invoice"
  return documentType === "receipt"
    ? { outcome: "suppressed", reason: "receipt-against-invoice" }
    : { outcome: "suppressed", reason: "duplicate-document-class" };
}

/** Apply the assessment to a score. Never raises one. */
function applyDocumentationOutcome(
  confidence: number,
  outcome: DocumentationOutcome
): number {
  if (outcome === "suppressed") return 0;
  if (outcome === "capped") {
    return Math.min(confidence, SCORING_CONFIG.AUTO_MATCH_THRESHOLD - 1);
  }
  return confidence;
}

export interface ScoringOptions {
  /** Per-partner weight multipliers for scoring factors */
  weights?: {
    amountWeight: number;
    dateWeight: number;
    partnerWeight: number;
  };
  /** Billing cycle data for improved date scoring */
  billingCycle?: BillingCycleHint;
  /**
   * The published ECB rate for this pair's currencies on the Transaction's
   * date (#555), as units of the Transaction's currency per unit of the
   * File's. Anchors the exchange-rate check in place of the static table;
   * absent or null keeps the static anchor.
   */
  fxReferenceRate?: number | null;
}

/**
 * Resolve the billing-cycle band + weights for one candidate transaction into
 * a `ScoringOptions`. Shared by every caller that scores a partner's
 * transactions against its `billingCycle.effective` bands (live matching,
 * bulk re-scoring) so band selection and hint assembly can't drift between
 * them.
 */
export function buildScoringOptions(
  effective: ResolvedEffectiveCycle[],
  weights: ScoringOptions["weights"] | undefined,
  amount: number
): ScoringOptions | undefined {
  const band = selectEffectiveCycleForAmount(effective, amount);
  if (!band && !weights) return undefined;

  const options: ScoringOptions = {};
  if (band) {
    options.billingCycle = {
      invoiceToTransactionDelay: band.invoiceToTransactionDelay,
      delayVariance: band.delayVariance,
      frequencyDays: band.frequencyDays,
    };
  }
  if (weights) options.weights = weights;
  return options;
}

/**
 * Is this a Remainder Match — one whose amount was judged against what the
 * Transaction still has open rather than against its full amount (#239)?
 * Read off the stored breakdown, so a Match read back out of Firestore
 * answers the same as one just scored.
 */
export function isRemainderMatch(match: TransactionMatchScore): boolean {
  return match.breakdown.scoredAgainstRemainder != null;
}

/**
 * Is this an Outstanding Match (#615, ADR-0013): a Transaction judged as one
 * of several payments of the File, against its Outstanding amount, against a
 * printed instalment, or as an instalment the bank line's reference names?
 * Read off the breakdown, like `isRemainderMatch`.
 */
export function isOutstandingMatch(match: TransactionMatchScore): boolean {
  const { breakdown } = match;
  return (
    breakdown.scoredAgainstOutstanding != null ||
    breakdown.scoredAgainstInstalment != null ||
    breakdown.instalmentCandidate === true
  );
}

/**
 * What a reference-only instalment candidate's amount scores (#615): the
 * lowest rung of the amount ladder. The bank line names the document, so the
 * part payment is no mismatch; it says nothing about whether the amount is
 * right, so it earns no more than "within 10 %" would.
 */
const INSTALMENT_CANDIDATE_AMOUNT_SCORE = 20;

/** How a Transaction's amount is judged when it may be one of several payments of a File. */
type FurtherPayment =
  | {
      kind: "outstanding";
      against: number;
      /** The printed instalments still unpaid (`unpaidInstalmentsOf`), or null when unknown. */
      unpaid: FileInstalment[] | null;
    }
  | {
      kind: "instalment";
      against: number;
      /** The printed rows of that amount it may be (unpaid ones once a payment is connected). */
      rows: FileInstalment[];
    }
  | { kind: "candidate" };

/** The printed row whose amount is nearest `amount`, the first of equals, or null for none. */
function nearestInstalment(rows: FileInstalment[], amount: number): FileInstalment | null {
  let nearest: FileInstalment | null = null;
  for (const row of rows) {
    if (!nearest || Math.abs(row.amount - amount) < Math.abs(nearest.amount - amount)) nearest = row;
  }
  return nearest;
}

/** A schedule longer than this is not searched for which rows are paid (2^n subsets). */
const MAX_SCHEDULE_ROWS = 16;

/**
 * Which printed instalments are still unpaid (#716), from what the connected
 * payments pay toward the File (its total minus the Outstanding amount): the
 * paid rows are the EARLIEST rows, in printed order, whose amounts add up to
 * what is paid, within REMAINDER_CLOSE_TOLERANCE; every other row is unpaid.
 * Paid in schedule order that is the head of the schedule; one paid out of
 * order (a 300 rate before the 600 deposit) is found as well, and of equal
 * rows the earliest count as paid.
 *
 * Nothing paid: every row. Null when no rows add up to what is paid (the
 * payments did not follow the schedule), or the schedule is too long to
 * search: no printed row is then known to be unpaid.
 */
export function unpaidInstalmentsOf(instalments: FileInstalment[], paid: number): FileInstalment[] | null {
  if (paid <= 0) return instalments;
  if (instalments.length > MAX_SCHEDULE_ROWS) return null;
  const chosen: number[] = [];
  // Depth first, taking each row before leaving it out: the first set found
  // is the one made of the earliest rows.
  const search = (i: number, sum: number): boolean => {
    if (chosen.length > 0 && isRemainderClosed(paid - sum)) return true;
    if (i >= instalments.length || sum > paid + REMAINDER_CLOSE_TOLERANCE) return false;
    chosen.push(i);
    if (search(i + 1, sum + instalments[i].amount)) return true;
    chosen.pop();
    return search(i + 1, sum);
  };
  if (!search(0, 0)) return null;
  const paidRows = new Set(chosen);
  return instalments.filter((_, i) => !paidRows.has(i));
}

/**
 * Is this Transaction judged as one of several payments of the File (#615,
 * ADR-0013), and against what? Only in the File's own currency, and never for
 * a Transaction the File is already on.
 *
 *  - A payment is connected and part is Outstanding: against the Outstanding
 *    amount or, on a File that prints instalments, the nearest unpaid printed
 *    instalment (`unpaidInstalmentsOf`), whichever scores better (#716): a
 *    middle instalment is no mismatch against what is left. Equal scores keep
 *    the Outstanding amount (the last instalment closes it). Paid in full, or
 *    with no figure in its currency: the full total.
 *  - Nothing paid yet and the File prints instalments: against the nearest
 *    one, when it scores better than the full total does (a File paid in one
 *    go keeps its full-total Match).
 *  - Neither, and the bank line cites the File's invoice number for less than
 *    its total: a candidate, its amount no mismatch, when the full total
 *    scores nothing better.
 *
 * Null: the full total, as before #615.
 */
function furtherPaymentOf(
  fileData: FileMatchingData,
  txData: TransactionData,
  filePayment: number,
  fullScore: number
): FurtherPayment | null {
  if (!isSameCurrency(fileData.extractedCurrency, txData.currency)) return null;
  if (fileData.transactionIds?.includes(txData.id)) return null;
  const absTx = Math.abs(txData.amount);
  if (absTx === 0) return null;
  const instalments = fileData.extractedInstalments ?? [];

  if (fileData.outstanding !== undefined) {
    // A payment is connected: what is left decides. Paid in full, or in
    // another currency, it is the full total, as before.
    const outstanding = fileData.outstanding;
    if (outstanding == null || outstanding <= 0) return null;
    const unpaid =
      instalments.length > 0 ? unpaidInstalmentsOf(instalments, Math.abs(filePayment) - outstanding) : null;
    const nearest = nearestInstalment(unpaid ?? [], absTx);
    if (
      nearest &&
      calculateRemainderAmountScore(nearest.amount, absTx).score >
        calculateRemainderAmountScore(outstanding, absTx).score
    ) {
      return { kind: "instalment", against: nearest.amount, rows: unpaid!.filter((r) => r.amount === nearest.amount) };
    }
    return { kind: "outstanding", against: outstanding, unpaid };
  }

  const nearest = nearestInstalment(instalments, absTx);
  if (nearest) {
    const score = calculateRemainderAmountScore(nearest.amount, absTx).score;
    if (score > 0 && score > fullScore) {
      return { kind: "instalment", against: nearest.amount, rows: instalments.filter((r) => r.amount === nearest.amount) };
    }
  }

  if (
    absTx < Math.abs(filePayment) &&
    fullScore < INSTALMENT_CANDIDATE_AMOUNT_SCORE &&
    calculateReferenceScore(fileData, txData, 0).score === SCORING_CONFIG.INVOICE_NUMBER_MATCH
  ) {
    return { kind: "candidate" };
  }
  return null;
}

/**
 * A printed instalment's due date as matching reads it (#716), or null. On a
 * dated File, a due date more than MATCH_WINDOW_DAYS before the File's date
 * or more than MATCH_WINDOW_MAX_INSTALMENT_DAYS after it is a misread (a wrong
 * year) and is not read: it would otherwise open a window, and lend a date
 * score, a year away from the File. Days are counted zone-free, as stored.
 */
export function instalmentDueDateOf(row: FileInstalment, fileDate: Date | null): Date | null {
  const due = toDateSafe(row.dueDate);
  if (!due) return null;
  if (!fileDate) return due;
  const after = daysAfter(fileDate, due);
  return after >= -MATCH_WINDOW_DAYS && after <= MATCH_WINDOW_MAX_INSTALMENT_DAYS ? due : null;
}

/**
 * The printed due date a Transaction's date is scored against instead of the
 * File's own dates (#716), or null for the File's own dates, as before.
 *
 *  - Judged against a printed instalment: the due date of a row of that
 *    amount (an unpaid one once a payment is connected), the one nearest the
 *    booking of several.
 *  - Judged against the Outstanding amount of a File that prints
 *    instalments, and closing it (within REMAINDER_CLOSE_TOLERANCE, the rule
 *    ADR-0013's auto-connect reads): the due date of an unpaid row, the one
 *    nearest the booking of several.
 *
 * Only a due date `instalmentDueDateOf` reads counts; with none, the File's
 * own dates. A File printing no instalments never gets here.
 */
function instalmentDueDateFor(
  fileData: FileMatchingData,
  further: FurtherPayment | null,
  txData: TransactionData
): Date | null {
  if (!further || further.kind === "candidate") return null;
  let rows: FileInstalment[] | null;
  if (further.kind === "instalment") {
    rows = further.rows;
  } else {
    if (!isRemainderClosed(further.against - Math.abs(txData.amount))) return null;
    rows = further.unpaid;
  }
  if (!rows || rows.length === 0) return null;

  const fileDate = toDateSafe(fileData.extractedDate);
  const booked = txData.date.toDate();
  const dues = rows
    .map((row) => instalmentDueDateOf(row, fileDate))
    .filter((d): d is Date => d !== null);
  if (dues.length === 0) return null;
  const distance = (due: Date) => Math.abs(daysAfter(due, booked));
  return dues.reduce((best, due) => (distance(due) < distance(best) ? due : best));
}

/**
 * Score a booking against a printed instalment's due date (#716): the
 * standard proximity ladder on the day distance, and a booking on the due
 * date or within the settlement lag after it is on time, as a Due Date hit
 * is (#618).
 */
function calculateInstalmentDateScore(
  dueDate: Date,
  txDate: Date
): { score: number; source: TransactionMatchSource | null } {
  if (isDueDateHit(dueDate, txDate)) return { score: 25, source: "date_exact" };
  return scoreDayDistance(Math.abs(daysAfter(dueDate, txDate)));
}

/**
 * Map a transaction Firestore doc's data into the shape `scoreTransaction`
 * expects. `documentedAmount` is what the Files already connected to this
 * transaction explain (#239); leave it out and the pair is scored against the
 * full amount, as it was before Coverage reached the scorer.
 */
export function toTransactionData(
  id: string,
  data: FirebaseFirestore.DocumentData,
  documentedAmount?: number
): TransactionData {
  return {
    id,
    amount: data.amount,
    date: data.date,
    currency: data.currency,
    // Carries the bank-stated original amount for #112.
    _original: data._original,
    name: data.name,
    // #137: part of the text the invoice number is searched for in.
    description: data.description,
    partner: data.partner,
    partnerName: data.partnerName,
    partnerId: data.partnerId,
    partnerIban: data.partnerIban,
    reference: data.reference,
    // #104: what the target already holds decides whether this file is a
    // duplicate to suppress or the invoice that upgrades the line.
    documentationState: data.documentationState,
    transactionType: data.transactionType ?? null,
    documentedAmount,
  };
}

/** Map a file Firestore doc's data into the shape `scoreTransaction` expects. */
export function toFileMatchingData(data: FirebaseFirestore.DocumentData): FileMatchingData {
  return {
    extractedAmount: data.extractedAmount,
    extractedTipAmount: data.extractedTipAmount,
    extractedCurrency: data.extractedCurrency,
    extractedDate: data.extractedDate,
    // #236, #136: the stored dates only. The File facts module derives them
    // from the rows and the issue date and stores them (#641); the scorer
    // never reads the rows itself, so a record without them states none.
    extractedDueDate: data.extractedDueDate ?? null,
    extractedDebitDate: data.extractedDebitDate ?? null,
    extractedPartner: data.extractedPartner,
    extractedIban: data.extractedIban,
    extractedText: data.extractedText,
    // #137: the needle for the reference source.
    extractedInvoiceNumber: data.extractedInvoiceNumber,
    partnerId: data.partnerId,
    precisionSearchHint: data.precisionSearchHint,
    documentType: data.documentType,
    // #615: what the File prints it is paid in.
    extractedInstalments: instalmentsOf(data.extractedInstalments),
    // #876: the Platforms the document names.
    platforms: platformsOfDocument(data),
  };
}

/**
 * The stored instalments as the scorer reads them (#615). A File that is not
 * stored yet sends them as JSON, its due dates as strings, so each row is read
 * defensively: no positive amount, no row.
 */
function instalmentsOf(value: unknown): FileInstalment[] | null {
  if (!Array.isArray(value)) return null;
  const rows: FileInstalment[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    if (typeof row.amount !== "number" || !Number.isFinite(row.amount) || row.amount === 0) continue;
    const due = toDateSafe(row.dueDate);
    rows.push({
      amount: Math.abs(Math.round(row.amount)),
      dueDate: due ? Timestamp.fromDate(due) : null,
      label: typeof row.label === "string" ? row.label : null,
    });
  }
  return rows.length > 0 ? rows : null;
}

/**
 * The payment date a File states, as the scorer reads it (#618): the Debit
 * Date when there is one, else the Due Date. What the billing-cycle learner
 * measures the payment term to, so it learns what the Partner prints rather
 * than when the bank happened to book it. Takes the File record as stored and
 * reads it through `toFileMatchingData`, the stored dates only, as when scored.
 *
 * Each date only where the scorer would use it: a Due Date that opens a
 * window (after the issue date), a Debit Date not before the issue date.
 */
export function statedPaymentDate(data: FirebaseFirestore.DocumentData): Date | null {
  const file = toFileMatchingData(data);
  const issue = toDateSafe(file.extractedDate);
  if (!issue) return null;
  const debit = toDateSafe(file.extractedDebitDate);
  if (debit && daysAfter(issue, debit) >= 0) return debit;
  const due = toDateSafe(file.extractedDueDate);
  if (due && daysAfter(issue, due) > 0) return due;
  return null;
}

/**
 * Partner name + aliases, as `calculatePartnerScore` wants them (#138).
 *
 * The brand knowledge that decides a pair like "Magenta Mobil" vs. "T-Mobile
 * Austria GmbH" lives on the linked Global Partner, not the user's own
 * Partner record, so it has to be read from there too. Fetch it once per
 * matching run (both callers already await one partner fetch here) rather
 * than per candidate transaction.
 *
 * A VIES-derived Global Partner and a curated preset can describe the same
 * company under two different `globalPartners` docs — Global Partners are
 * not merged (ADR-0005/#262 restricts merge to user Partners; a Global
 * Partner is shared across tenants, so no single user's action may rewrite
 * it). Where the linked doc isn't itself a preset but shares a VAT id with
 * one, that preset's aliases are folded in too, so the brand knowledge it
 * already carries reaches a Partner linked to the VIES duplicate.
 */
export async function derivePartnerAliases(
  db: FirebaseFirestore.Firestore,
  partnerData: FirebaseFirestore.DocumentData
): Promise<string[]> {
  const aliases = [partnerData.name, ...(partnerData.aliases || [])].filter(Boolean);

  const globalPartnerId = partnerData.globalPartnerId;
  if (!globalPartnerId) return aliases;

  const globalPartnerSnap = await db.collection("globalPartners").doc(globalPartnerId).get();
  if (!globalPartnerSnap.exists) return aliases;
  const globalPartnerData = globalPartnerSnap.data()!;
  aliases.push(
    ...[globalPartnerData.name, ...(globalPartnerData.aliases || [])].filter(Boolean)
  );

  if (globalPartnerData.source !== "preset" && globalPartnerData.vatId) {
    const normalizedVatId = String(globalPartnerData.vatId).replace(/\s+/g, "").toUpperCase();
    const presetSnapshot = await db
      .collection("globalPartners")
      .where("source", "==", "preset")
      .where("vatId", "==", normalizedVatId)
      .limit(1)
      .get();
    const presetData = presetSnapshot.docs[0]?.data();
    if (presetData) {
      aliases.push(...[presetData.name, ...(presetData.aliases || [])].filter(Boolean));
    }
  }

  return aliases;
}

/** A partner's learned per-factor weight multipliers, if any. */
export function deriveScoringWeights(
  partnerData: FirebaseFirestore.DocumentData
): ScoringOptions["weights"] | undefined {
  const sw = partnerData.scoringWeights;
  if (!sw) return undefined;
  return {
    amountWeight: sw.amountWeight,
    dateWeight: sw.dateWeight,
    partnerWeight: sw.partnerWeight,
  };
}

/**
 * What the file's assigned Partner contributes to scoring: its aliases (#138),
 * its billing-cycle bands and its learned weights.
 */
export interface PartnerScoringContext {
  aliases: string[];
  effectiveCycles: ResolvedEffectiveCycle[];
  weights?: ScoringOptions["weights"];
  /** The Platforms the Partner learned from the User's connections (#880), by id. */
  platforms?: string[];
}

export const NO_PARTNER_SCORING_CONTEXT: PartnerScoringContext = {
  aliases: [],
  effectiveCycles: [],
  platforms: [],
};

/**
 * Read a Partner's scoring context. A missing or unreadable Partner scores as
 * no Partner at all, which is what the trigger has always done.
 *
 * `userId` is who the scoring is for. A Partner another User owns scores as no
 * Partner too (#411): the connect dialog takes `partnerId` from the caller, so
 * without this check that Partner's aliases, bands and weights, and the Global
 * Partner it links to, would reach another tenant through the scores.
 */
export async function loadPartnerScoringContext(
  db: FirebaseFirestore.Firestore,
  partnerId: string | null | undefined,
  userId: string
): Promise<PartnerScoringContext> {
  if (!partnerId) return NO_PARTNER_SCORING_CONTEXT;
  try {
    const partnerDoc = await db.collection("partners").doc(partnerId).get();
    if (!partnerDoc.exists) return NO_PARTNER_SCORING_CONTEXT;
    const partnerData = partnerDoc.data()!;
    if (partnerData.userId !== userId) {
      console.warn(`[Scoring] Partner ${partnerId} is not the caller's, scoring without it`);
      return NO_PARTNER_SCORING_CONTEXT;
    }
    return {
      aliases: await derivePartnerAliases(db, partnerData),
      effectiveCycles: partnerData.billingCycle?.effective ?? [],
      weights: deriveScoringWeights(partnerData),
      // #880: the Platforms the User paid this Partner through. A failed
      // read loses only these, never the aliases, bands and weights above.
      platforms: await learnedPlatformsOf(db, userId, partnerId).catch((error) => {
        console.warn(`[Scoring] Failed to read learned Platforms of ${partnerId}:`, error);
        return [] as string[];
      }),
    };
  } catch (error) {
    console.warn(`[Scoring] Failed to fetch partner ${partnerId}:`, error);
    return NO_PARTNER_SCORING_CONTEXT;
  }
}

/**
 * Score a transaction against file data: the pure scoring core. Reached only
 * through the matcher (`matcher.ts`, #613), which assembles its inputs.
 */
export function scoreTransaction(
  fileData: FileMatchingData,
  txData: TransactionData,
  partnerAliases?: string[],
  options?: ScoringOptions
): TransactionMatchScore {
  let amountScore = 0;
  let dateScore = 0;
  let partnerScore = 0;
  let ibanScore = 0;
  let referenceScore = 0;
  let hintScore = 0;
  let hardFactsScore = 0;
  const matchSources: TransactionMatchSource[] = [];

  // 1. Amount scoring (0-40; a currency-mismatched pair scores FX plausibility, max 30)
  // amountExact is only true for a cent-exact match in a shared currency
  // (score 40). A currency-mismatched pair reaches that only through the bank's
  // own stated original amount (#112), which is a real same-currency
  // comparison; an FX-plausibility score never reports amount_exact.
  let amountExact = false;
  // #172: the bank was charged Summe + Trinkgeld, so that is the figure the
  // bank line is scored against — not the VAT-bearing total on its own.
  const filePayment = filePaymentTotal(fileData.extractedAmount, fileData.extractedTipAmount);

  // #239: a Transaction that already holds Files is only unexplained up to its
  // Remainder, so that is what a further candidate is judged against. The
  // split part-invoice and the fee-plus-invoice pair used to read as amount
  // mismatches against the full bank line and never cleared the threshold.
  //
  // Only when the two agree on currency: a Remainder is a derived figure with
  // no bank-stated original behind it (#112), so the FX paths below have
  // nothing to anchor on. A foreign-currency document keeps scoring against
  // the full amount.
  const coverage = deriveCoverage(txData.amount, txData.documentedAmount ?? 0);
  const againstRemainder =
    coverage.againstRemainder && isSameCurrency(fileData.extractedCurrency, txData.currency);

  // Did this candidate actually explain what was left over? Used again by the
  // documentation rule below, which was written for a candidate documenting
  // the SAME payment.
  let closesRemainder = false;
  let further: FurtherPayment | null = null;
  if (filePayment != null && againstRemainder) {
    const result = calculateRemainderAmountScore(filePayment, coverage.remainder);
    amountScore = result.score;
    amountExact = result.source === "amount_exact";
    closesRemainder = result.source !== null;
    if (result.source) matchSources.push(result.source);
    // Said whether or not it scored: a pair judged against the Remainder and
    // found wanting is as much a Remainder Match as one that hit.
    matchSources.push("amount_remainder");
  } else if (filePayment != null) {
    const result = calculateAmountScore(
      filePayment,
      txData.amount,
      fileData.extractedCurrency,
      txData.currency,
      readBankOriginalAmount(txData._original?.rawRow),
      { referenceRate: options?.fxReferenceRate }
    );
    // #615, ADR-0013: one File paid by several Transactions. A further
    // payment is judged against what is Outstanding, a first one against the
    // instalment the File prints, with the Remainder's amount scorer; a part
    // payment the bank line's reference names is no mismatch.
    further = furtherPaymentOf(fileData, txData, filePayment, result.score);
    if (further && further.kind !== "candidate") {
      const judged = calculateRemainderAmountScore(further.against, txData.amount);
      amountScore = judged.score;
      amountExact = judged.source === "amount_exact";
      if (judged.source) matchSources.push(judged.source);
    } else if (further) {
      amountScore = INSTALMENT_CANDIDATE_AMOUNT_SCORE;
    } else {
      amountScore = result.score;
      amountExact = result.source === "amount_exact" && !result.currencyMismatch;
      if (result.source) matchSources.push(result.source);
    }
  }

  // 2. Date scoring (0-25, boosted when partner matches), over the payment
  // window when the File states a Due Date (#236). A Transaction judged
  // against a printed instalment, or closing the Outstanding amount of a File
  // that prints instalments, is dated against that instalment's due date
  // instead (#716): a third instalment is paid months after the invoice, on
  // the day the schedule names. It is a point, so it is its own endpoint.
  let endpointDateScore = 0;
  let neighbouringPeriod = false;
  const instalmentDueDate = instalmentDueDateFor(fileData, further, txData);
  if (instalmentDueDate) {
    const result = calculateInstalmentDateScore(instalmentDueDate, txData.date.toDate());
    dateScore = result.score;
    endpointDateScore = result.score;
    if (result.source) matchSources.push(result.source);
  } else if (fileData.extractedDate) {
    const result = calculateDateScore(
      fileData.extractedDate.toDate(),
      txData.date.toDate(),
      options?.billingCycle,
      toDateSafe(fileData.extractedDueDate)
    );
    dateScore = result.score;
    endpointDateScore = result.endpointScore;
    neighbouringPeriod = result.neighbouringPeriod === true;
    if (result.source) matchSources.push(result.source);
  }

  // 2a. Debit Date (#136). What the Partner said it would do, so a hit is a
  // same-day endpoint across the settlement lag, and it overrides the learned
  // delay: a stated collection date beats an inferred one. Except where the
  // learned cycle puts the booking on a neighbouring period's expected day:
  // that is the next (or previous) charge, whatever this File states (#618).
  const debitDate = toDateSafe(fileData.extractedDebitDate);
  const debitHit =
    !neighbouringPeriod &&
    debitDate !== null &&
    isDebitDateHit(debitDate, txData.date.toDate());
  if (debitHit) {
    dateScore = Math.max(dateScore, 25);
    endpointDateScore = 25;
    matchSources.push("debit_date");
  }

  // 2b. Hard-facts combination bonus (#78)
  // Exact amount + exact date used to cap at 65 (< AUTO_MATCH_THRESHOLD 85), so
  // auto-connect was gated on partner identity rather than on the two facts that
  // actually identify a payment. Uses the RAW date score, before the partner
  // boost in 3b, so the bonus does not depend on partner signals.
  //
  // #236, the endpoint rule: the bonus is decided on the nearer endpoint of
  // the payment window, never its interior. A Transaction on the Due Date
  // keeps the same-day bonus; one somewhere inside the window scores
  // date_exact but earns no bonus for it. Without a Due Date the endpoint IS
  // the issue date, so this is the raw date score exactly as before.
  if (amountExact) {
    if (endpointDateScore >= 25) {
      hardFactsScore = SCORING_CONFIG.HARD_FACTS_BONUS_SAME_DAY;
    } else if (endpointDateScore >= 22) {
      hardFactsScore = SCORING_CONFIG.HARD_FACTS_BONUS_CLOSE;
    }
    if (debitHit && txData.transactionType === "direct_debit") {
      hardFactsScore += SCORING_CONFIG.DEBIT_DATE_DIRECT_DEBIT_BONUS;
    }
  }

  // 3. Partner scoring (0-25 for ID match, 0-15 for text match)
  const partnerResult = calculatePartnerScore(fileData, txData, partnerAliases);
  partnerScore = partnerResult.score;
  if (partnerResult.source) matchSources.push(partnerResult.source);

  // 3b. Date boost for partner matches (recurring transaction disambiguation)
  // When partner matches, date becomes critical for distinguishing monthly invoices.
  // Boost date score by 50% (max +12.5 pts) to prioritize correct month matching.
  // Also apply a date penalty when date is poor but partner matches - this prevents
  // a wrong-month transaction from scoring high just because partner/amount match.
  if (partnerScore >= 15 && (fileData.extractedDate || instalmentDueDate)) {
    if (dateScore >= 15) {
      // Good date match + partner match: boost date by 50%
      dateScore = Math.min(37, Math.round(dateScore * 1.5));
    } else if (dateScore <= 3) {
      // Poor date match + partner match: likely wrong month, apply penalty
      // Reduce partner score to discourage matching wrong-month transactions
      partnerScore = Math.round(partnerScore * 0.6);
    }
  }

  // 3c. Platform (#876, ADR-0019): the File's Platform is the Transaction's
  // payee. It stands in for the Partner Score a payee name that can never
  // match the seller would have earned, so it counts only where none applies,
  // and after 3b: it never boosts the date.
  let platformName: string | null = null;
  if (partnerScore === 0 && fileData.platforms && fileData.platforms.length > 0) {
    const payee = platformOfBankLine(txData);
    if (payee && fileData.platforms.includes(payee.id)) {
      platformName = payee.name;
      matchSources.push("platform");
    }
  }
  const platformScore = platformName ? SCORING_CONFIG.PLATFORM_MATCH : 0;

  // 4. IBAN scoring (0-10)
  if (fileData.extractedIban && txData.partnerIban) {
    const fileIban = normalizeIban(fileData.extractedIban);
    const txIban = normalizeIban(txData.partnerIban);
    if (fileIban === txIban) {
      ibanScore = 10;
      matchSources.push("iban");
    }
  }

  // 5. Reference scoring: a qualified invoice number is worth
  // INVOICE_NUMBER_MATCH (#137), anything weaker the pre-#137 5, both with the
  // conditional date bonus.
  if (fileData.extractedInvoiceNumber || (fileData.extractedText && txData.reference)) {
    const result = calculateReferenceScore(fileData, txData, dateScore);
    referenceScore = result.score;
    if (result.dateBonus) {
      dateScore = Math.min(25, dateScore + result.dateBonus);
    }
    if (result.source) matchSources.push(result.source);
  }

  // 6. Precision search hint scoring (0-40). Only an email strategy's hint
  // scores: the email is evidence this scorer does not have. The local-file
  // strategies nominate instead of hinting since #589, and a hint one of them
  // wrote before that only restated this scorer's own signals.
  if (
    fileData.precisionSearchHint &&
    fileData.precisionSearchHint.transactionId === txData.id &&
    !isLocalFileStrategy(fileData.precisionSearchHint.searchStrategy)
  ) {
    const searchConfidence = fileData.precisionSearchHint.matchConfidence;
    if (searchConfidence && searchConfidence >= 50) {
      hintScore = 40;
    } else if (searchConfidence && searchConfidence >= 25) {
      hintScore = 30;
    } else {
      hintScore = 25;
    }
    matchSources.push("precision_hint");
  }

  // Apply per-partner weight adjustments if provided
  const w = options?.weights;
  const weightedAmount = w ? amountScore * w.amountWeight : amountScore;
  const weightedDate = w ? dateScore * w.dateWeight : dateScore;
  const weightedPartner = w ? partnerScore * w.partnerWeight : partnerScore;

  const rawConfidence =
    weightedAmount +
    weightedDate +
    weightedPartner +
    // Unweighted: a seller's learned Partner weight says how its own name
    // fared on bank lines, which is no measure of its Platform.
    platformScore +
    ibanScore +
    referenceScore +
    hintScore +
    hardFactsScore;
  // Cap at 100 (multiple strong signals shouldn't exceed 100%)
  const scoredConfidence = Math.min(100, Math.round(rawConfidence));

  // 7. Documentation-aware suppression (#104). Runs only when the caller
  // supplied the target's state, so a caller that does not know it keeps the
  // pre-#104 score exactly.
  let confidence = scoredConfidence;
  let documentation: DocumentationAssessment | undefined;
  if (txData.documentationState) {
    const assessment = assessDocumentation(fileData.documentType, txData.documentationState);
    // #239 relaxes #104's rule here. That is a change to a DIFFERENT ticket's
    // behaviour, so it was put to the maintainer in review rather than taken as
    // read, and accepted on 2026-09-10: without it the pair this ticket exists
    // to surface stays suppressed, so #239 cannot work while #104 stands as
    // written.
    //
    // Redundancy asks "does the target already hold a document of this
    // class?", which presumes this candidate would document the same payment.
    // One that closes the Remainder documents a DIFFERENT part of the line —
    // the second half of a split invoice is not a duplicate of the first — so
    // suppressing it would keep the pair this ticket exists to surface off the
    // list entirely. It is still not established enough to connect itself,
    // which is exactly what "capped" says; and a Remainder Match is
    // suggestion-only regardless. Only a candidate that actually closed the
    // Remainder earns this: one merely scored against a Remainder and found
    // wanting is redundant in the plain #104 sense.
    const outcome =
      closesRemainder && assessment.outcome === "suppressed" ? "capped" : assessment.outcome;
    confidence = applyDocumentationOutcome(scoredConfidence, outcome);
    documentation = { ...assessment, outcome, confidenceBefore: scoredConfidence };
  }
  // #615: the reference names the document, not the amount, so a part
  // payment it names is a suggestion at most.
  if (further?.kind === "candidate") {
    confidence = Math.min(confidence, SCORING_CONFIG.AUTO_MATCH_THRESHOLD - 1);
  }

  return {
    transactionId: txData.id,
    confidence,
    matchSources,
    ...(documentation ? { documentation } : {}),
    breakdown: {
      amount: amountScore,
      date: dateScore,
      partner: partnerScore + platformScore,
      iban: ibanScore,
      reference: referenceScore,
      hint: hintScore,
      hardFacts: hardFactsScore,
      ...(platformName ? { platform: platformName } : {}),
      // Conditional, not `undefined`: this breakdown is written to Firestore.
      ...(filePayment != null && againstRemainder
        ? { scoredAgainstRemainder: coverage.remainder }
        : {}),
      ...(further?.kind === "outstanding" ? { scoredAgainstOutstanding: further.against } : {}),
      ...(further?.kind === "instalment" ? { scoredAgainstInstalment: further.against } : {}),
      ...(further?.kind === "candidate" ? { instalmentCandidate: true as const } : {}),
      ...(instalmentDueDate ? { scoredAgainstDueDate: dayOf(instalmentDueDate) } : {}),
    },
    preview: {
      date: txData.date,
      amount: txData.amount,
      currency: txData.currency || "EUR",
      name: txData.name || "",
      partner: txData.partner || null,
    },
  };
}

/**
 * Format score breakdown for logging
 */
export function formatScoreBreakdown(breakdown: ScoreBreakdown): string {
  const parts: string[] = [];
  if (breakdown.amount > 0) parts.push(`amt:${breakdown.amount}`);
  if (breakdown.date > 0) parts.push(`date:${breakdown.date}`);
  if (breakdown.partner > 0) parts.push(`partner:${breakdown.partner}`);
  if (breakdown.iban > 0) parts.push(`iban:${breakdown.iban}`);
  if (breakdown.reference > 0) parts.push(`ref:${breakdown.reference}`);
  if (breakdown.hint > 0) parts.push(`hint:${breakdown.hint}`);
  if (breakdown.hardFacts > 0) parts.push(`facts:${breakdown.hardFacts}`);
  if (breakdown.scoredAgainstRemainder != null) {
    parts.push(`vs-remainder:${(breakdown.scoredAgainstRemainder / 100).toFixed(2)}`);
  }
  if (breakdown.scoredAgainstOutstanding != null) {
    parts.push(`vs-outstanding:${(breakdown.scoredAgainstOutstanding / 100).toFixed(2)}`);
  }
  if (breakdown.scoredAgainstInstalment != null) {
    parts.push(`vs-instalment:${(breakdown.scoredAgainstInstalment / 100).toFixed(2)}`);
  }
  if (breakdown.instalmentCandidate) parts.push("instalment-candidate");
  if (breakdown.scoredAgainstDueDate) parts.push(`vs-due:${breakdown.scoredAgainstDueDate}`);
  return parts.join(" + ");
}
