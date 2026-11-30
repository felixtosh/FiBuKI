/**
 * The one matcher (#613): which File/Transaction pairs are possible, what
 * each pair is scored with, and its Confidence, for every surface and in both
 * directions.
 *
 * Every surface that proposes, ranks or auto-connects a pair calls this
 * module: the upload trigger and "refresh matches", both connect windows, the
 * find-receipt workflow, the chat agent's local search and batch scorer, the
 * MCP score tool, Partner matching, and both re-score paths. It owns
 *
 * - **eligibility**, one rule in one place (`ineligibleReasonOf`,
 *   `hiddenReasonOf`): a deleted or purged File, a Copy, a non-invoice and a
 *   File addressed to someone else are never possible; a rejected pair
 *   (Rejection on either side) and an over-quota Transaction are held back
 *   from suggestions and auto-connect. A User's search lifts the hidden rule
 *   and shows those pairs marked, so a manual pick stays possible; what that
 *   pick does is the File Connection writer's business (#612).
 * - **the side of the bank** (#882, `refundOriginal.ts`): outside a User's
 *   search, a purchase File is matched only with money going out and its
 *   Invoice Correction only with money coming in. A purchase File reaches a
 *   money-in line only as that refund's original (ADR-0010 D9), ranked by
 *   the refund rule (`refundOriginalsFor`, `refundLinesFor`) and connected
 *   only by `selectRefundConnect`.
 * - **the date window**: within MATCH_WINDOW_DAYS of the File's date,
 *   reaching forward to a week past its Due Date or Debit Date (#614); an
 *   undated File around that date, or without one against the
 *   UNDATED_RECENT_TRANSACTIONS most recent Transactions; around each due
 *   date a File prints for its instalments (#716); the hinted or nominated
 *   Transaction always. A User's search lifts it.
 * - **input assembly**: the Partner's aliases, bands and learned weights, what
 *   the Files already on a Transaction explain (the Remainder, #239) and the
 *   ECB rate for a foreign-currency pair (#555). The pure scoring core in
 *   `transactionScoring.ts` is reached only from here.
 *
 * No other code calls the scoring core, filters candidates or computes a
 * date window; `__tests__/scoringInputs-guard.test.ts` fails if one does.
 */

import { Timestamp } from "firebase-admin/firestore";
import { liveCopyIds } from "../files/copyOps";
import { ecbCrossRate, type EcbRateTable } from "../fx/ecbRates";
import { isSameCurrency } from "../fx/fxPlausibility";
import { toDateSafe } from "../utils/toDateSafe";
import { automationScope } from "../fiscalYears/settings";
import {
  FILE_ALREADY_CONNECTED_MESSAGE,
  connectFiles,
  writeConnectionScores,
  type ConnectionScore,
  type ConnectOutcome,
} from "../fileConnections/writer";
import { deriveDocumentationState } from "../documents/documentationState";
import { REMAINDER_CLOSE_TOLERANCE, deriveCoverage, filePaymentTotal, isRemainderClosed } from "./coverage";
import { readDismissedTransactionIds } from "./dismissedTransactions";
import {
  documentedAmountsOf,
  loadConnectedFiles,
  loadOutstandingAmounts,
  type ConnectedFile,
} from "./documentedAmounts";
import { fileSearchMatches } from "./fileSearch";
import { isCombinedMatchRejected, isFileRejected } from "./rejectedFiles";
import { readBankOriginalAmount } from "../fx/bankOriginalAmount";
import {
  COMBINED_DAYS_AFTER,
  COMBINED_DAYS_BEFORE,
  COMBINED_POOL_CAP,
  combinedMatchIdOf,
  exactSets,
  type CombinedUnit,
} from "./combinedMatch";
import { platformOfBankLine, platformsOfDocument } from "./platforms";
import { hasUndocumentedRival, isSameDayEvidence } from "./remainderAutoConnect";
import { loadScoringEcbRates } from "./scoringEcbRates";
import {
  MATCH_WINDOW_ANCHOR_GRACE_DAYS,
  MATCH_WINDOW_DAYS,
  MATCH_WINDOW_MAX_ANCHOR_DAYS,
} from "./matchWindow";
import { matchesTransactionSearch } from "./transactionSearch";
import { REFUND_WINDOW_DAYS, isCorrectionFile, isOtherSide, paymentSideOf, refundFitOf } from "./refundOriginal";
import {
  SCORING_CONFIG,
  buildScoringOptions,
  isOutstandingMatch,
  isRemainderMatch,
  loadPartnerScoringContext,
  scoreTransaction,
  toFileMatchingData,
  toTransactionData,
  instalmentDueDateOf,
  type PartnerScoringContext,
  type TransactionMatchScore,
  type TransactionMatchSource,
} from "./transactionScoring";

type Db = FirebaseFirestore.Firestore;
type Data = FirebaseFirestore.DocumentData;
/** A Transaction as the callers hold it: a snapshot, or anything shaped like one. */
type TxDoc = { id: string; data(): Data | undefined };

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export { MATCH_WINDOW_DAYS };
const WINDOW_MS = MATCH_WINDOW_DAYS * MS_PER_DAY;

/** An undated File is scored against this many of the User's most recent Transactions. */
export const UNDATED_RECENT_TRANSACTIONS = 200;

/** Cap on the Transactions one window query reads. */
const MAX_WINDOW_TRANSACTIONS = 1000;

/**
 * Cap on the Transactions a User's search reads. Known limit (#183): an
 * amount older than these cannot be found.
 */
const MAX_SEARCH_TRANSACTIONS = 1000;

/** Firestore's limit on the values of an `in` filter. */
const IN_LIMIT = 30;

// ============================================================================
// Eligibility
// ============================================================================

/** Why a File is never matched, in any mode. */
export type IneligibleReason = "deleted" | "copy" | "not-invoice" | "foreign-recipient";

/** Why a pair is held back from suggestions and auto-connect. A User's search shows it, marked. */
export type HiddenReason = "rejected" | "over-quota";

/**
 * A File, stored or not. `id` is null for a File that is not stored yet (the
 * connect dialog's preview), which can be no Copy and carry no Rejection.
 */
export interface MatcherFile {
  id: string | null;
  data: Data;
}

/**
 * Is this File never possible? `isCopy` is whether it is a live Copy
 * (`liveCopyIds`), which needs its original's record to answer.
 */
export function ineligibleReasonOf(data: Data, isCopy: boolean): IneligibleReason | null {
  if (data.deletedAt || data.purgedAt) return "deleted";
  if (isCopy) return "copy";
  if (data.isNotInvoice === true) return "not-invoice";
  // #229: a valid invoice addressed to somebody else is not this User's;
  // confirming the recipient clears the mark and reopens matching.
  if (data.foreignRecipient === true) return "foreign-recipient";
  return null;
}

/**
 * Is this pair held back? A Rejection on either side (both stored shapes,
 * undone ones excluded, fork #102), or an over-quota Transaction.
 */
export function hiddenReasonOf(
  fileId: string | null,
  fileData: Data,
  transactionId: string,
  txData: Data
): HiddenReason | null {
  if (readDismissedTransactionIds(fileData).has(transactionId)) return "rejected";
  if (fileId && isFileRejected(txData, fileId)) return "rejected";
  if (txData.quotaExceeded) return "over-quota";
  return null;
}

/** Each File's ineligibility, in order. One read of the originals for every marked Copy. */
async function ineligibleReasons(db: Db, files: MatcherFile[]): Promise<Array<IneligibleReason | null>> {
  const stored = files.filter((f): f is { id: string; data: Data } => f.id !== null);
  const copies = await liveCopyIds(db, stored);
  return files.map((f) => ineligibleReasonOf(f.data, f.id !== null && copies.has(f.id)));
}

/** The Files that can ever be matched, in order. */
export async function matchableFiles<F extends MatcherFile>(db: Db, files: F[]): Promise<F[]> {
  const reasons = await ineligibleReasons(db, files);
  return files.filter((_, i) => reasons[i] === null);
}

// ============================================================================
// Date window
// ============================================================================

interface WindowContext {
  /** The User's UNDATED_RECENT_TRANSACTIONS most recent Transactions, for a File with no window. */
  recentIds: Set<string>;
  /** Transactions a search nominated for this File (#589). */
  nominatedIds?: Set<string>;
}

/** A File's date window: the Transaction dates it may be matched with, in ms, both ends included. */
export interface DateWindow {
  start: number;
  end: number;
}

const HALF_DAY_MS = MS_PER_DAY / 2;

/**
 * The calendar day a stored date names, as a day number. Rounded, not
 * floored: a date is stored as UTC midnight of the Vienna day, and a legacy
 * row is read as local midnight, which on a host east of UTC is the evening
 * before. Both round to the day they name.
 */
function dayNumber(date: Date): number {
  return Math.round(date.getTime() / MS_PER_DAY);
}

/** Every instant that rounds to day `n`. */
function dayRange(n: number): DateWindow {
  return { start: n * MS_PER_DAY - HALF_DAY_MS, end: n * MS_PER_DAY + HALF_DAY_MS - 1 };
}

function fileDateOf(fileData: Data): Date | null {
  return toDateSafe(fileData.extractedDate);
}

/**
 * What the window reaches to (#614): the later of the File's Due Date and
 * Debit Date, the stored dates as the scorer reads them (#641). A printed
 * payment term is a period, not a date, and is never stored as one.
 *
 * With a File date, each of the two dates is checked on its own: one more
 * than 90 days after the File date is a misread (a wrong year would open a
 * window over a year wide) and is dropped, and the anchor is the later of
 * the rest. The scorer still reads a dropped date as it always did.
 */
function windowAnchorOf(fileData: Data, fileDate: Date | null): Date | null {
  const { extractedDueDate, extractedDebitDate } = toFileMatchingData(fileData);
  const dates = [toDateSafe(extractedDueDate), toDateSafe(extractedDebitDate)].filter(
    (d): d is Date =>
      d !== null &&
      (fileDate === null || dayNumber(d) - dayNumber(fileDate) <= MATCH_WINDOW_MAX_ANCHOR_DAYS)
  );
  if (dates.length === 0) return null;
  return dates.reduce((a, b) => (b.getTime() > a.getTime() ? b : a));
}

/**
 * A File's date window, or null when it has neither a date nor an anchor
 * (it is then scored against the most recent Transactions).
 *
 * - Dated: `[date − 30, max(date + 30, anchor + 7)]` in days. The back edge
 *   never moves; a Due Date or Debit Date more than 90 days after the date is
 *   a misread and is left out of the anchor (the scorer still reads it as it
 *   always did).
 * - Undated, with an anchor: the anchor ± 30 days.
 *
 * The window decides which pairs are possible, never how strongly they score.
 */
export function dateWindowOf(fileData: Data): DateWindow | null {
  const fileDate = fileDateOf(fileData);
  const anchor = windowAnchorOf(fileData, fileDate);
  if (fileDate) {
    const window = { start: fileDate.getTime() - WINDOW_MS, end: fileDate.getTime() + WINDOW_MS };
    const reach = anchor ? dayNumber(anchor) - dayNumber(fileDate) : 0;
    // Only an anchor whose week ends past day +30 stretches it: one ending on
    // day +30 or earlier leaves the ±30 edge exactly as it was, so the
    // rematch does not select the File for a half-day sliver.
    if (anchor && reach + MATCH_WINDOW_ANCHOR_GRACE_DAYS > MATCH_WINDOW_DAYS) {
      window.end = Math.max(window.end, dayRange(dayNumber(anchor) + MATCH_WINDOW_ANCHOR_GRACE_DAYS).end);
    }
    return window;
  }
  if (anchor) {
    return {
      start: dayRange(dayNumber(anchor) - MATCH_WINDOW_DAYS).start,
      end: dayRange(dayNumber(anchor) + MATCH_WINDOW_DAYS).end,
    };
  }
  return null;
}

/**
 * The windows a File's printed instalments add to its date window (#716):
 * each printed due date ± MATCH_WINDOW_DAYS, so a later instalment paid
 * months after the invoice is still a candidate, and is scored against that
 * due date. Only the due dates the scorer reads (`instalmentDueDateOf`: on a
 * dated File, none more than a month before it or a year after it, which is
 * a misread). A File printing no
 * instalments, or none with a due date, adds none: its window is exactly
 * `dateWindowOf`'s.
 */
export function instalmentWindowsOf(fileData: Data): DateWindow[] {
  const instalments = toFileMatchingData(fileData).extractedInstalments ?? [];
  const fileDate = fileDateOf(fileData);
  const windows: DateWindow[] = [];
  for (const row of instalments) {
    const due = instalmentDueDateOf(row, fileDate);
    if (!due) continue;
    windows.push({
      start: dayRange(dayNumber(due) - MATCH_WINDOW_DAYS).start,
      end: dayRange(dayNumber(due) + MATCH_WINDOW_DAYS).end,
    });
  }
  return merged(windows);
}

/** Every window a File may be matched in: its date window and what its printed instalments add (#716). */
interface FileWindows {
  /** `dateWindowOf`; null sends the File to the most recent Transactions. */
  main: DateWindow | null;
  /** `instalmentWindowsOf`. */
  instalments: DateWindow[];
}

function fileWindowsOf(fileData: Data): FileWindows {
  return { main: dateWindowOf(fileData), instalments: instalmentWindowsOf(fileData) };
}

/** Every window of these Files that reads Transactions by date, for `readRanges`. */
function datedWindows(windows: FileWindows[]): DateWindow[] {
  return windows.flatMap((w) => (w.main ? [w.main, ...w.instalments] : w.instalments));
}

/**
 * Does the File's window reach past its date + 30 days, a Due Date or Debit
 * Date stretching it (#614)? The one-time rematch after release selects
 * these Files.
 */
export function stretchesWindow(fileData: Data): boolean {
  const fileDate = fileDateOf(fileData);
  const window = dateWindowOf(fileData);
  return fileDate !== null && window !== null && window.end > fileDate.getTime() + WINDOW_MS;
}

/**
 * Did #614 change which Transactions this File can reach? A dated File whose
 * window a Due Date or Debit Date stretches, or an undated File with one,
 * whose window moved from the most recent Transactions to that date ± 30
 * days. The one-time rematch after release selects these Files.
 */
export function anchorChangesWindow(fileData: Data): boolean {
  if (fileDateOf(fileData)) return stretchesWindow(fileData);
  return dateWindowOf(fileData) !== null;
}

/**
 * The dates matching reads off a File, as calendar days: its date, Due Date
 * and Debit Date, read as the scorer reads them (the stored dates). Two
 * versions of a File with different keys are matched differently, so a hand
 * edit that changes the key re-scores the File's suggestions (#614).
 */
export function matchDatesKey(fileData: Data): string {
  const { extractedDueDate, extractedDebitDate } = toFileMatchingData(fileData);
  return [fileDateOf(fileData), toDateSafe(extractedDueDate), toDateSafe(extractedDebitDate)]
    .map((d) => (d ? d.toISOString().slice(0, 10) : "-"))
    .join("|");
}

/**
 * Is this Transaction within one of the File's windows? `windows` is
 * `fileWindowsOf(fileData)`, worked out once per File by the caller.
 */
function inWindow(
  fileData: Data,
  windows: FileWindows,
  transactionId: string,
  txData: Data,
  ctx: WindowContext
): boolean {
  // A search already found it relevant, and an invoice paid on a 45-day term
  // is still this File's (#589).
  if (fileData.precisionSearchHint?.transactionId === transactionId) return true;
  if (ctx.nominatedIds?.has(transactionId)) return true;
  const txDate = toDateSafe(txData.date);
  const within = (w: DateWindow) => txDate !== null && txDate.getTime() >= w.start && txDate.getTime() <= w.end;
  // #716: around a printed instalment's due date.
  if (windows.instalments.some(within)) return true;
  if (!windows.main) return ctx.recentIds.has(transactionId);
  return within(windows.main);
}

/** The span ±30 days around these dates reaches. */
function baseSpan(dates: Date[]): DateWindow | null {
  if (dates.length === 0) return null;
  const times = dates.map((d) => d.getTime());
  return { start: Math.min(...times) - WINDOW_MS, end: Math.max(...times) + WINDOW_MS };
}

/** The parts of `outer` outside `inner`, at most two. */
function outside(outer: DateWindow, inner: DateWindow | null): DateWindow[] {
  if (!inner) return [outer];
  const parts: DateWindow[] = [];
  if (outer.start < inner.start) parts.push({ start: outer.start, end: Math.min(outer.end, inner.start) });
  if (outer.end > inner.end) parts.push({ start: Math.max(outer.start, inner.end), end: outer.end });
  return parts;
}

/** These spans with every overlapping pair joined, earliest first. */
function merged(spans: DateWindow[]): DateWindow[] {
  const out: DateWindow[] = [];
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    const last = out[out.length - 1];
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else out.push({ ...span });
  }
  return out;
}

/**
 * The date ranges to read a pool from: `base`, the span ±30 days reaches
 * exactly as before #614, then what the windows add beyond it, joined where
 * they overlap. Each range is read under its own cap, so a stretch never
 * crowds a Transaction of the ±30-day span out of the pool.
 */
function readRanges(base: DateWindow | null, windows: DateWindow[]): DateWindow[] {
  return [...(base ? [base] : []), ...merged(windows.flatMap((w) => outside(w, base)))];
}

const toTimestamps = (span: DateWindow) => ({
  start: Timestamp.fromMillis(span.start),
  end: Timestamp.fromMillis(span.end),
});

/**
 * The File-date ranges to read for a caller that pools Files by date around
 * these Transaction dates (Partner matching): the Files dated within ±30 days
 * of them, as before #614, and the earlier ones a Due Date or Debit Date can
 * stretch to them, each read under its own cap. Which pairs among them are
 * possible is still `pairsAmong`'s answer.
 */
export function fileDateRangesFor(transactionDates: Date[]): Array<{ start: Timestamp; end: Timestamp }> {
  const base = baseSpan(transactionDates);
  if (!base) return [];
  const longestStretch = (MATCH_WINDOW_MAX_ANCHOR_DAYS + MATCH_WINDOW_ANCHOR_GRACE_DAYS + 1) * MS_PER_DAY;
  const reach = { start: base.start + WINDOW_MS - longestStretch, end: base.end };
  return readRanges(base, [reach]).map(toTimestamps);
}

async function recentTransactionIds(db: Db, userId: string): Promise<Set<string>> {
  const snapshot = await db
    .collection("transactions")
    .where("userId", "==", userId)
    .orderBy("date", "desc")
    .limit(UNDATED_RECENT_TRANSACTIONS)
    .get();
  return new Set(snapshot.docs.map((d) => d.id));
}

/**
 * Every Transaction in the window of any of these Files: the span ±30 days
 * around their dates as one query, what a Due Date or Debit Date stretches
 * beyond it (#614) as others, the most recent ones for a File with no window,
 * and each hinted or nominated Transaction wherever it is dated.
 */
async function windowPool(
  db: Db,
  userId: string,
  files: MatcherFile[],
  nominatedIds: Set<string>
): Promise<{ pool: TxDoc[]; ctx: WindowContext }> {
  const byId = new Map<string, TxDoc>();
  const base = baseSpan(files.map((f) => fileDateOf(f.data)).filter((d): d is Date => d !== null));
  const windows = files.map((f) => fileWindowsOf(f.data));

  for (const range of readRanges(base, datedWindows(windows))) {
    const span = toTimestamps(range);
    const snapshot = await db
      .collection("transactions")
      .where("userId", "==", userId)
      .where("date", ">=", span.start)
      .where("date", "<=", span.end)
      .orderBy("date", "desc")
      .limit(MAX_WINDOW_TRANSACTIONS)
      .get();
    if (snapshot.size >= MAX_WINDOW_TRANSACTIONS) {
      console.warn(
        `[Matcher] Window for ${files.length} File(s) hit its cap of ${MAX_WINDOW_TRANSACTIONS}; ` +
          "Transactions at its far edge are not scored"
      );
    }
    for (const doc of snapshot.docs) if (!byId.has(doc.id)) byId.set(doc.id, doc);
  }

  let recentIds = new Set<string>();
  if (windows.some((w) => w.main === null)) {
    const snapshot = await db
      .collection("transactions")
      .where("userId", "==", userId)
      .orderBy("date", "desc")
      .limit(UNDATED_RECENT_TRANSACTIONS)
      .get();
    recentIds = new Set(snapshot.docs.map((d) => d.id));
    for (const doc of snapshot.docs) byId.set(doc.id, doc);
  }

  const extraIds = new Set(nominatedIds);
  for (const f of files) {
    const hinted = f.data.precisionSearchHint?.transactionId;
    if (typeof hinted === "string" && hinted) extraIds.add(hinted);
  }
  const missing = [...extraIds].filter((id) => !byId.has(id));
  if (missing.length > 0) {
    const snaps = await db.getAll(...missing.map((id) => db.collection("transactions").doc(id)));
    for (const snap of snaps) {
      if (snap.exists && snap.data()?.userId === userId) byId.set(snap.id, snap);
    }
  }

  return { pool: [...byId.values()], ctx: { recentIds, nominatedIds } };
}

// ============================================================================
// Input assembly and scoring
// ============================================================================

/** One scored pair. `fileId` is null for a File that is not stored yet. */
export interface Match extends TransactionMatchScore {
  fileId: string | null;
  /** Set only in a User's search: the pair is held back from suggestions and auto-connect. */
  hidden?: HiddenReason;
}

/**
 * The Platforms a File was sold through, by id: the one that wrote, issued or
 * sent it (#876), and the ones its Partner learned from the User's
 * connections (#880). `partner` is the File's Partner's scoring context,
 * which carries learned Platforms only for a Partner the User owns (#411).
 * The one derivation: a purchase line scores with it, a refund line (#888)
 * finds its originals with it.
 */
function platformsOfFile(fileData: Data, partner: PartnerScoringContext): string[] {
  return [...new Set([...platformsOfDocument(fileData), ...(partner.platforms ?? [])])];
}

/** One Partner scoring context per Partner per run, as the trigger reads it per File. */
function partnerCache(db: Db, userId: string) {
  const cache = new Map<string, Promise<PartnerScoringContext>>();
  return (partnerId: string | null | undefined) => {
    const key = partnerId ?? "";
    if (!cache.has(key)) cache.set(key, loadPartnerScoringContext(db, partnerId, userId));
    return cache.get(key)!;
  };
}

/** The Files on each Transaction other than `fileId`: what it is scored against (#239). */
function withoutFile(
  connected: Map<string, ConnectedFile[]>,
  fileId: string | null
): Map<string, ConnectedFile[]> {
  if (!fileId) return connected;
  const out = new Map<string, ConnectedFile[]>();
  for (const [txId, files] of connected) {
    const rest = files.filter((f) => f.fileId !== fileId);
    if (rest.length > 0) out.set(txId, rest);
  }
  return out;
}

/**
 * The Documentation State a File is judged against (#104, #644): the
 * Transaction's Files other than the scored one, derived as
 * `deriveForTransaction` derives the stored state. The stored state counts
 * every File on the Transaction, so for a pair that is already connected it
 * holds the scored File itself, and the pair would read as a duplicate of
 * itself. A Transaction with no stored state keeps none: the scorer skips the
 * rule, as it does for every caller that does not know the state.
 *
 * The scored File's Receipt Link partner is left out too (#713, ADR-0012):
 * a Receipt and the invoice it pays document the payment once, so neither is
 * a second document beside the other. A pair either File declined counts as
 * unlinked. Any other File on the Transaction still counts, so a second
 * invoice, or a Receipt not linked to the invoice on the line, keeps the pair
 * suppressed (decided on #644).
 */
function documentationStateFor(
  fileId: string | null,
  fileData: Data,
  transactionId: string,
  txData: Data,
  others: ConnectedFile[]
): Data["documentationState"] {
  const stored = txData.documentationState;
  if (!stored || !fileId) return stored;
  const onTransaction =
    (Array.isArray(txData.fileIds) && txData.fileIds.includes(fileId)) ||
    (Array.isArray(fileData.transactionIds) && fileData.transactionIds.includes(transactionId));
  if (!onTransaction) return stored;
  const declinedByMe: string[] = Array.isArray(fileData.receiptPairDeclinedFileIds)
    ? fileData.receiptPairDeclinedFileIds
    : [];
  const myInvoiceId: string | null = fileData.receiptLink?.fileId ?? null;
  const pairedWithMe = (f: ConnectedFile) =>
    (f.fileId === myInvoiceId || f.receiptOfFileId === fileId) &&
    !declinedByMe.includes(f.fileId) &&
    !(f.declinedPairFileIds ?? []).includes(fileId);
  return deriveDocumentationState({
    fileTypes: others.filter((f) => !pairedWithMe(f)).map((f) => f.documentType ?? null),
    hasNoReceiptCategory: !!txData.noReceiptCategoryId,
  });
}

/**
 * The ECB cross rate for a File's currency into a Transaction's, on the
 * Transaction's date (#555). Null for a same-currency pair, an undated
 * Transaction, or a date the table does not reach within its lookback: the
 * static anchor stands in, exactly as the VAT return falls back.
 */
function publishedRateFor(
  ecbRates: EcbRateTable,
  fileCurrency: string | null | undefined,
  txCurrency: string | null | undefined,
  txDate: unknown
): number | null {
  if (ecbRates.days.length === 0 || isSameCurrency(fileCurrency, txCurrency)) return null;
  const date = toDateSafe(txDate);
  if (!date) return null;
  // The stored day is UTC midnight of the Vienna calendar day.
  return ecbCrossRate(ecbRates, fileCurrency, txCurrency, date.toISOString().slice(0, 10))?.rate ?? null;
}

/**
 * Score one File against Transactions: the single place their scoring inputs
 * are assembled (#308, #327). The billing-cycle band is selected per
 * Transaction, since which recurrence a charge belongs to depends on that
 * Transaction's amount, not the File's. `connected` holds the Files on each
 * Transaction other than this one: the Documentation State it is judged
 * against comes from them (#644).
 */
function scoreAgainst(
  file: { id: string | null; data: Data },
  transactions: TxDoc[],
  partner: PartnerScoringContext,
  connected: Map<string, ConnectedFile[]>,
  documentedAmounts: Map<string, number>,
  ecbRates: EcbRateTable,
  outstanding?: number | null
): TransactionMatchScore[] {
  const fileData = file.data;
  // #615: what the File still has Outstanding, and the Transactions already
  // paying it, which are never judged as a further payment.
  const fileMatchingData = {
    ...toFileMatchingData(fileData),
    outstanding,
    transactionIds: Array.isArray(fileData.transactionIds) ? (fileData.transactionIds as string[]) : [],
    platforms: platformsOfFile(fileData, partner),
  };
  return transactions.map((doc) => {
    const stored = doc.data() ?? {};
    const documentationState = documentationStateFor(file.id, fileData, doc.id, stored, connected.get(doc.id) ?? []);
    const txData = documentationState === stored.documentationState ? stored : { ...stored, documentationState };
    const options = buildScoringOptions(partner.effectiveCycles, partner.weights, txData.amount);
    const fxReferenceRate = publishedRateFor(
      ecbRates,
      fileMatchingData.extractedCurrency,
      txData.currency,
      txData.date
    );
    return scoreTransaction(
      fileMatchingData,
      toTransactionData(doc.id, txData, documentedAmounts.get(doc.id)),
      partner.aliases,
      fxReferenceRate == null ? options : { ...options, fxReferenceRate }
    );
  });
}

const byConfidence = (a: { confidence: number }, b: { confidence: number }) => b.confidence - a.confidence;

// ============================================================================
// Transactions for a File
// ============================================================================

export interface TransactionsForFileOptions {
  /** A User's typed search: lifts the date window and the hidden rule. */
  search?: string;
  /** Transactions to leave out besides the ones the File is already on. */
  excludeTransactionIds?: string[];
  /** Transactions a search nominated for this File (#589): joined to the window. */
  nominatedTransactionIds?: string[];
}

export interface TransactionsForFileResult {
  ineligible: IneligibleReason | null;
  /** Every candidate scored, best first. */
  matches: Match[];
  totalCandidates: number;
  /** Transactions in the File's date window at all, before exclusions and the hidden rule. */
  windowSize: number;
  /** The Files already on each candidate, this one excluded: what the Remainder rule reads. */
  connectedFiles: Map<string, ConnectedFile[]>;
  /** What those Files explain, per candidate (#239). */
  documentedAmounts: Map<string, number>;
  /**
   * The File's Outstanding amount as it was scored (#615): absent when
   * nothing is paid, null when no figure (another currency). What the
   * instalment picks are held to the File's total with (#716).
   */
  outstanding?: number | null;
  /**
   * For an Invoice Correction (#882): its original, and the Transactions
   * holding that original only as a refund's original (D9). The correction
   * was scored on them as if the original were not there, and connecting it
   * takes that connection apart.
   */
  refundOriginalGivesWay?: RefundOriginalGivesWay;
}

export interface RefundOriginalGivesWay {
  fileId: string;
  transactionIds: Set<string>;
}

const NO_TRANSACTIONS = (ineligible: IneligibleReason | null): TransactionsForFileResult => ({
  ineligible,
  matches: [],
  totalCandidates: 0,
  windowSize: 0,
  connectedFiles: new Map(),
  documentedAmounts: new Map(),
});

/**
 * The Transactions a File may be matched with, scored, best first. Without a
 * search: the date window, hidden pairs left out, as the trigger stores and
 * auto-connects. With one: every Transaction the text or amount finds,
 * hidden pairs marked.
 */
export async function transactionsForFile(
  db: Db,
  userId: string,
  file: MatcherFile,
  options: TransactionsForFileOptions = {}
): Promise<TransactionsForFileResult> {
  const [ineligible] = await ineligibleReasons(db, [file]);
  if (ineligible) return NO_TRANSACTIONS(ineligible);

  const search = options.search?.trim() ?? "";
  if (!search) {
    const [result] = await windowMatches(db, userId, [file], [null], options);
    return result;
  }

  const snapshot = await db
    .collection("transactions")
    .where("userId", "==", userId)
    .orderBy("date", "desc")
    .limit(MAX_SEARCH_TRANSACTIONS)
    .get();
  const excluded = excludedTransactionIds(file, options);
  const candidates = snapshot.docs.filter(
    (doc) => !excluded.has(doc.id) && matchesTransactionSearch(doc.data(), search)
  );
  return scoreFileAgainstPool(db, userId, file, candidates, true);
}

function excludedTransactionIds(file: MatcherFile, options: TransactionsForFileOptions): Set<string> {
  return new Set<string>([
    ...(Array.isArray(file.data.transactionIds) ? file.data.transactionIds : []),
    ...(options.excludeTransactionIds ?? []),
  ]);
}

/**
 * `transactionsForFile` without a search, for many Files at once: one window
 * query, one Partner read per Partner, one rate read. In order.
 */
export async function transactionsForFiles(
  db: Db,
  userId: string,
  files: MatcherFile[],
  options: Omit<TransactionsForFileOptions, "search"> = {}
): Promise<TransactionsForFileResult[]> {
  return windowMatches(db, userId, files, await ineligibleReasons(db, files), options);
}

async function windowMatches(
  db: Db,
  userId: string,
  files: MatcherFile[],
  reasons: Array<IneligibleReason | null>,
  options: Omit<TransactionsForFileOptions, "search">
): Promise<TransactionsForFileResult[]> {
  const matchable = files.filter((_, i) => reasons[i] === null);
  if (matchable.length === 0) return reasons.map((r) => NO_TRANSACTIONS(r));

  const { pool, ctx } = await windowPool(
    db,
    userId,
    matchable,
    new Set(options.nominatedTransactionIds ?? [])
  );
  const [connected, ecbRates, outstanding] = await Promise.all([
    loadConnectedFiles(pool.map((t) => t.id)),
    loadScoringEcbRates(db, matchable.map((f) => f.data.extractedCurrency), pool),
    loadOutstandingAmounts(matchable),
  ]);
  const partnerFor = partnerCache(db, userId);

  return Promise.all(
    files.map(async (file, i) => {
      if (reasons[i]) return NO_TRANSACTIONS(reasons[i]);
      const excluded = excludedTransactionIds(file, options);
      const windows = fileWindowsOf(file.data);
      const inFileWindow = pool.filter((doc) => inWindow(file.data, windows, doc.id, doc.data() ?? {}, ctx));
      const candidates = inFileWindow.filter(
        (doc) =>
          !excluded.has(doc.id) &&
          hiddenReasonOf(file.id, file.data, doc.id, doc.data() ?? {}) === null &&
          !isOtherSide(file.data, doc.data()?.amount)
      );
      // An Invoice Correction is judged against its refund line as if the
      // original the refund rule put there (D9) were not on it: the note
      // documents that refund, and the original gives way (#882).
      let connectedFiles = withoutFile(connected, file.id);
      const givesWay = await refundOriginalOnLines(db, userId, file, connectedFiles);
      if (givesWay) connectedFiles = withoutFileOn(connectedFiles, givesWay.fileId, givesWay.transactionIds);
      const documentedAmounts = documentedAmountsOf(connectedFiles);
      const partner = await partnerFor(file.data.partnerId);
      const fileOutstanding = file.id ? outstanding.get(file.id) : undefined;
      const matches = scoreAgainst(
        file,
        candidates,
        partner,
        connectedFiles,
        documentedAmounts,
        ecbRates,
        fileOutstanding
      )
        .map((m): Match => ({ ...m, fileId: file.id }));
      // D9 (#882): a paid purchase File's refund lines, ranked by the refund
      // rule, never by the scorer.
      if (file.id && paymentSideOf(file.data) === "out") {
        for (const refund of await refundLinesFor(db, userId, { id: file.id, data: file.data })) {
          if (!excluded.has(refund.match.transactionId)) matches.push(refund.match);
        }
      }
      matches.sort(byConfidence);
      return {
        ineligible: null,
        matches,
        totalCandidates: candidates.length,
        windowSize: inFileWindow.length,
        connectedFiles,
        documentedAmounts,
        ...(fileOutstanding !== undefined ? { outstanding: fileOutstanding } : {}),
        ...(givesWay ? { refundOriginalGivesWay: givesWay } : {}),
      };
    })
  );
}

/**
 * For an Invoice Correction: the Transactions that hold its linked original
 * as a refund's original (`refund_original`, D9) and no other File. Null
 * when there are none, or the File is no correction.
 */
async function refundOriginalOnLines(
  db: Db,
  userId: string,
  file: MatcherFile,
  connected: Map<string, ConnectedFile[]>
): Promise<RefundOriginalGivesWay | null> {
  const originalId = file.data.correctionLink?.fileId;
  if (typeof originalId !== "string" || !isCorrectionFile(file.data)) return null;
  const wanted = new Set(
    [...connected].filter(([, files]) => files.every((f) => f.fileId === originalId)).map(([txId]) => txId)
  );
  if (wanted.size === 0) return null;
  const records = await db
    .collection("fileConnections")
    .where("fileId", "==", originalId)
    .where("userId", "==", userId)
    .get();
  const lines = new Set<string>();
  for (const record of records.docs) {
    const { transactionId, autoConnectReason } = record.data();
    if (wanted.has(transactionId) && autoConnectReason === "refund_original") lines.add(transactionId);
  }
  return lines.size > 0 ? { fileId: originalId, transactionIds: lines } : null;
}

/** The Files on each Transaction, with `fileId` left off the named ones. */
function withoutFileOn(
  connected: Map<string, ConnectedFile[]>,
  fileId: string,
  transactionIds: Set<string>
): Map<string, ConnectedFile[]> {
  const out = new Map<string, ConnectedFile[]>();
  for (const [txId, files] of connected) {
    const rest = transactionIds.has(txId) ? files.filter((f) => f.fileId !== fileId) : files;
    if (rest.length > 0) out.set(txId, rest);
  }
  return out;
}

/** Score one File against chosen Transactions, marking held-back pairs when `markHidden`. */
async function scoreFileAgainstPool(
  db: Db,
  userId: string,
  file: MatcherFile,
  candidates: TxDoc[],
  markHidden: boolean
): Promise<TransactionsForFileResult> {
  const [connected, ecbRates, partner, outstanding] = await Promise.all([
    loadConnectedFiles(candidates.map((t) => t.id), file.id ?? undefined),
    loadScoringEcbRates(db, [file.data.extractedCurrency], candidates),
    loadPartnerScoringContext(db, file.data.partnerId, userId),
    loadOutstandingAmounts([file]),
  ]);
  const documentedAmounts = documentedAmountsOf(connected);
  const hiddenById = new Map(
    candidates.map((doc) => [doc.id, hiddenReasonOf(file.id, file.data, doc.id, doc.data() ?? {})])
  );
  const fileOutstanding = file.id ? outstanding.get(file.id) : undefined;
  const matches = scoreAgainst(
    file,
    candidates,
    partner,
    connected,
    documentedAmounts,
    ecbRates,
    fileOutstanding
  )
    .map((m): Match => {
      const hidden = markHidden ? hiddenById.get(m.transactionId) : null;
      return hidden ? { ...m, fileId: file.id, hidden } : { ...m, fileId: file.id };
    })
    .sort(byConfidence);
  return {
    ineligible: null,
    matches,
    totalCandidates: candidates.length,
    windowSize: candidates.length,
    connectedFiles: connected,
    documentedAmounts,
    ...(fileOutstanding !== undefined ? { outstanding: fileOutstanding } : {}),
  };
}

/**
 * The fields of a File that is not stored yet, read the way a stored one is
 * (#613): every field the scoring core reads, dates sent as ISO strings
 * turned back into Timestamps. Whatever else the caller sends is dropped.
 */
export function unsavedFileData(info: Record<string, unknown>): Data {
  const data: Data = {};
  for (const field of Object.keys(toFileMatchingData({}))) {
    if (!(field in info)) continue;
    const value = info[field];
    data[field] = typeof value === "string" && /Date$/.test(field) ? isoTimestamp(value) : value;
  }
  return data;
}

function isoTimestamp(value: string): Timestamp | null {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : Timestamp.fromDate(date);
}

// ============================================================================
// Files for a Transaction
// ============================================================================

export interface FilesForTransactionResult {
  /** Every candidate scored, best first. */
  matches: Array<Match & { fileId: string }>;
  totalCandidates: number;
  /**
   * Files left out because a Rejection on either side names this pair, in or
   * out of the window; none in a search. The Connect File window lists every
   * File and hides these, so it never reads a Rejection itself.
   */
  rejectedFileIds: string[];
}

/**
 * The Files a Transaction may be matched with, scored, best first: the
 * mirror of `transactionsForFile`, so a pair scores and is eligible the same
 * from either end. The caller has checked that `txDoc` is the User's.
 */
export async function filesForTransaction(
  db: Db,
  userId: string,
  txDoc: TxDoc,
  options: { search?: string } = {}
): Promise<FilesForTransactionResult> {
  const transactionId = txDoc.id;
  const txData = txDoc.data() ?? {};
  const search = options.search?.trim() ?? "";

  // Every File of the User's, narrowed here rather than in the query: an
  // undated File has no extractedDate at all on some records and a null one
  // on others, and no single query reaches both.
  const snapshot = await db.collection("files").where("userId", "==", userId).get();
  const files = await matchableFiles(
    db,
    snapshot.docs
      .map((doc) => ({ id: doc.id as string, data: doc.data() }))
      // Already on this Transaction: the window shows it as connected.
      .filter((f) => !(Array.isArray(f.data.transactionIds) && f.data.transactionIds.includes(transactionId)))
  );

  let candidates: Array<{ id: string; data: Data; hidden: HiddenReason | null }>;
  const rejectedFileIds: string[] = [];
  if (search) {
    candidates = files
      .filter((f) => fileSearchMatches(f.data, search).length > 0)
      .map((f) => ({ ...f, hidden: hiddenReasonOf(f.id, f.data, transactionId, txData) }));
  } else {
    // Each File's own window, stretched or not (#614): a Transaction finds a
    // File exactly when that File's window holds the Transaction's date.
    const windows = files.map((f) => fileWindowsOf(f.data));
    const ctx: WindowContext = {
      recentIds: windows.some((w) => w.main === null) ? await recentTransactionIds(db, userId) : new Set(),
    };
    candidates = files
      .filter((f, i) => {
        const hidden = hiddenReasonOf(f.id, f.data, transactionId, txData);
        if (hidden === "rejected") rejectedFileIds.push(f.id);
        return (
          hidden === null &&
          !isOtherSide(f.data, txData.amount) &&
          inWindow(f.data, windows[i], transactionId, txData, ctx)
        );
      })
      .map((f) => ({ ...f, hidden: null }));
  }
  // D9 (#882): a money-in line's refund originals, ranked by the refund rule,
  // never by the scorer. A purchase File reaches a money-in line no other way.
  const refunds = search ? [] : (await refundOriginalsFor(db, userId, txDoc)).map((r) => r.match);
  if (candidates.length === 0) {
    return { matches: refunds, totalCandidates: refunds.length, rejectedFileIds };
  }

  // No candidate is on this Transaction, so what its Files explain is the
  // figure the trigger reads with the candidate excluded.
  const [connected, ecbRates, outstanding] = await Promise.all([
    loadConnectedFiles([transactionId]),
    loadScoringEcbRates(db, candidates.map((f) => f.data.extractedCurrency), [txDoc]),
    loadOutstandingAmounts(candidates),
  ]);
  const documentedAmounts = documentedAmountsOf(connected);
  const partnerFor = partnerCache(db, userId);

  const matches = await Promise.all(
    candidates.map(async (f) => {
      const partner = await partnerFor(f.data.partnerId);
      const [score] = scoreAgainst(
        f,
        [txDoc],
        partner,
        connected,
        documentedAmounts,
        ecbRates,
        outstanding.get(f.id)
      );
      return f.hidden ? { ...score, fileId: f.id, hidden: f.hidden } : { ...score, fileId: f.id };
    })
  );
  return {
    matches: [...matches, ...refunds].sort(byConfidence),
    totalCandidates: candidates.length + refunds.length,
    rejectedFileIds,
  };
}

// ============================================================================
// Many Files against many Transactions (Partner matching)
// ============================================================================

/**
 * Every eligible pair among these Files and Transactions, within the date
 * window and not held back, scored, best first. The caller chooses the pools
 * (Partner matching: a Partner's open Transactions, its Files and the
 * unassigned ones); which pairs among them are possible is decided here.
 */
export async function pairsAmong(
  db: Db,
  userId: string,
  files: Array<{ id: string; data: Data }>,
  transactions: TxDoc[]
): Promise<Array<Match & { fileId: string }>> {
  const matchable = await matchableFiles(db, files);
  if (matchable.length === 0 || transactions.length === 0) return [];

  const windows = new Map(matchable.map((f) => [f, fileWindowsOf(f.data)]));
  const ctx: WindowContext = {
    recentIds: [...windows.values()].some((w) => w.main === null)
      ? await recentTransactionIds(db, userId)
      : new Set(),
  };
  const [connected, ecbRates, outstanding] = await Promise.all([
    loadConnectedFiles(transactions.map((t) => t.id)),
    loadScoringEcbRates(db, matchable.map((f) => f.data.extractedCurrency), transactions),
    loadOutstandingAmounts(matchable),
  ]);
  const partnerFor = partnerCache(db, userId);

  const perFile = await Promise.all(
    matchable.map(async (file) => {
      const excluded = new Set<string>(Array.isArray(file.data.transactionIds) ? file.data.transactionIds : []);
      const candidates = transactions.filter((doc) => {
        if (excluded.has(doc.id)) return false;
        const txData = doc.data() ?? {};
        return (
          hiddenReasonOf(file.id, file.data, doc.id, txData) === null &&
          !isOtherSide(file.data, txData.amount) &&
          inWindow(file.data, windows.get(file)!, doc.id, txData, ctx)
        );
      });
      const others = withoutFile(connected, file.id);
      const documentedAmounts = documentedAmountsOf(others);
      const partner = await partnerFor(file.data.partnerId);
      return scoreAgainst(
        file,
        candidates,
        partner,
        others,
        documentedAmounts,
        ecbRates,
        outstanding.get(file.id)
      ).map((m) => ({
        ...m,
        fileId: file.id,
      }));
    })
  );
  return perFile.flat().sort(byConfidence);
}

// ============================================================================
// One named pair
// ============================================================================

export interface PairScore {
  match: Match;
  /** Set when the File is never possible: the score is reported, never acted on. */
  ineligible: IneligibleReason | null;
  /** Set when the pair is held back from suggestions and auto-connect. */
  hidden: HiddenReason | null;
}

/**
 * Score one pair by id, whatever its date (the agent's batch scorer and the
 * MCP score tool name the pair), and say whether it is possible at all. The
 * caller has checked both are the User's.
 */
export async function scorePair(
  db: Db,
  userId: string,
  file: { id: string; data: Data },
  txDoc: TxDoc
): Promise<PairScore> {
  const [ineligible] = await ineligibleReasons(db, [file]);
  const result = await scoreFileAgainstPool(db, userId, file, [txDoc], false);
  return {
    match: result.matches[0],
    ineligible,
    hidden: hiddenReasonOf(file.id, file.data, txDoc.id, txDoc.data() ?? {}),
  };
}

// ============================================================================
// Stored suggestions and auto-connect
// ============================================================================

/** The suggestion shape a File stores in `transactionSuggestions`. */
export interface StoredSuggestion {
  transactionId: string;
  confidence: number;
  matchSources: TransactionMatchSource[];
  preview: TransactionMatchScore["preview"];
  /** The Platform of a Platform hit (#876), so the reasons read "Platform: Amazon". */
  platform?: string;
}

/** What a File stores: the best pairs at or above the suggestion threshold, held-back ones never. */
export function storedSuggestionsOf(matches: Match[]): StoredSuggestion[] {
  return suggestedMatches(matches).map((m) => ({
      transactionId: m.transactionId,
      confidence: m.confidence,
      matchSources: m.matchSources,
      preview: m.preview,
      // Conditional, not `undefined`: this is written to Firestore.
      ...(m.breakdown.platform ? { platform: m.breakdown.platform } : {}),
    }));
}

function suggestedMatches(matches: Match[]): Match[] {
  return matches
    .filter((m) => !m.hidden && m.confidence >= SCORING_CONFIG.SUGGESTION_THRESHOLD)
    .sort(byConfidence)
    .slice(0, SCORING_CONFIG.MAX_SUGGESTIONS);
}

export interface AutoConnectPick {
  match: Match;
  /**
   * Set only for an auto-connect outside the full-amount case: a same-day
   * Remainder (#242), a covered Transaction holding the other File of this
   * File's Receipt Link (#571), or one payment of several of this File on
   * printed evidence (#615, ADR-0013).
   */
  autoConnectReason?: "remainder_same_day" | "paired" | "instalment";
  /**
   * Set for an Invoice Correction on its refund line where the refund rule
   * put its original (#882): connecting it takes that connection apart.
   */
  replacesRefundOriginal?: true;
}

/** Why a match at the auto-connect threshold stays a suggestion; logged by the trigger. */
export interface AutoConnectRefusal {
  transactionId: string;
  confidence: number;
  reason: string;
  /** Set for the tie rule (#667), which other auto-connecting surfaces read. */
  tie?: true;
  /**
   * Set for an Outstanding Match without printed evidence (#615, ADR-0013),
   * which other auto-connecting surfaces read too.
   */
  instalment?: true;
  /**
   * Set when the File or the Transaction is dated outside the open stretch
   * (#803, ADR-0018), which other auto-connecting surfaces read too.
   */
  outsideOpen?: true;
  /**
   * Set when the File already holds a File Connection to another Transaction
   * (#841), which the trigger reads before it queues a worker.
   */
  connected?: true;
}

/**
 * Which of a File's matches it connects itself (the upload trigger's rules):
 * at AUTO_MATCH_THRESHOLD, not on a Transaction already documented, a
 * Remainder Match only as the same-day case (#242, ADR-0008), and nothing at
 * all when the File's Partner prefers no receipt at least as strongly. A
 * documented Transaction still takes this File when the other File of its
 * Receipt Link is on it (#571): the pair counts once. A tie connects nothing
 * (#667): two or more of what is left with the same amount in the same
 * currency all stay suggestions, unless one is that paired Transaction,
 * which then keeps the File alone. An Outstanding Match (#615, ADR-0013)
 * connects only on printed evidence: a printed instalment's amount, or the
 * exact close of the Outstanding amount, with the Partner agreeing and no
 * undocumented Transaction wanting the File as much. Equal instalment picks
 * compete per printed due date (#716): of those dated against the same one,
 * the nearest wins; those against different ones each connect, unless
 * together they pay more than the File's total. A File that already holds a
 * File Connection takes only those instalments and a paired Transaction
 * (#841).
 */
export async function selectAutoConnects(
  db: Db,
  userId: string,
  file: MatcherFile,
  result: TransactionsForFileResult
): Promise<{ picks: AutoConnectPick[]; refusals: AutoConnectRefusal[] }> {
  let potential = suggestedMatches(result.matches).filter(
    (m) => m.confidence >= SCORING_CONFIG.AUTO_MATCH_THRESHOLD
  );
  const refusals: AutoConnectRefusal[] = [];

  if (potential.length > 0 && file.data.partnerId) {
    try {
      const partnerDoc = await db.collection("partners").doc(file.data.partnerId).get();
      const pref = partnerDoc.exists ? partnerDoc.data()!.resolutionPreference : null;
      if (pref?.type === "no_receipt" && pref.confidence > 0 && pref.confidence >= potential[0].confidence) {
        for (const m of potential) {
          refusals.push({
            transactionId: m.transactionId,
            confidence: m.confidence,
            reason: `the Partner prefers no receipt (${pref.confidence}%)`,
          });
        }
        potential = [];
      }
    } catch (err) {
      console.warn("[Matcher] Failed to check partner resolution preference:", err);
    }
  }

  const fileMatchingData = toFileMatchingData(file.data);
  // What the bank was charged for this File, the figure a Remainder is closed
  // with (#172's Trinkgeld included, as the scorer counts it).
  const candidatePayment = filePaymentTotal(
    fileMatchingData.extractedAmount,
    fileMatchingData.extractedTipAmount
  );
  const holdsFiles = (transactionId: string) => result.connectedFiles.has(transactionId);
  const pairPartners =
    potential.length > 0 && file.id ? await receiptPairPartnerIds(db, userId, file.id, file.data) : new Set<string>();
  const picks: AutoConnectPick[] = [];

  for (const match of potential) {
    const coverage = deriveCoverage(
      match.preview.amount,
      result.documentedAmounts.get(match.transactionId) ?? 0
    );
    const holdsPartner = (result.connectedFiles.get(match.transactionId) ?? []).some((f) =>
      pairPartners.has(f.fileId)
    );
    if (coverage.isCovered && holdsPartner) {
      picks.push({ match, autoConnectReason: "paired" });
      continue;
    }
    if (coverage.isCovered) {
      // Prevents over-matching, e.g. six monthly invoices onto one line.
      refusals.push({
        transactionId: match.transactionId,
        confidence: match.confidence,
        reason:
          `already covered by its Files: ${(coverage.documentedAmount / 100).toFixed(2)} / ` +
          `${(coverage.transactionAmount / 100).toFixed(2)}`,
      });
      continue;
    }
    if (isOutstandingMatch(match)) {
      const refusal = instalmentRefusal(match, result.matches, holdsFiles);
      if (refusal) {
        refusals.push({
          transactionId: match.transactionId,
          confidence: match.confidence,
          reason: refusal,
          instalment: true,
        });
      } else {
        picks.push({ match, autoConnectReason: "instalment" });
      }
      continue;
    }
    if (!isRemainderMatch(match)) {
      picks.push(
        result.refundOriginalGivesWay?.transactionIds.has(match.transactionId)
          ? { match, replacesRefundOriginal: true }
          : { match }
      );
      continue;
    }
    // #239 left every Remainder Match a suggestion: it claims a split the
    // User has not confirmed. #242 opens one case: the documents are from the
    // same day, the File closes what is open, and no Transaction holding
    // nothing wants this File at least as much. See ADR-0008.
    const connected = result.connectedFiles.get(match.transactionId) ?? [];
    const sameDay = isSameDayEvidence(
      file.data.extractedDate,
      connected.map((f) => f.extractedDate)
    );
    // A Remainder Match is one JUDGED against the Remainder, found wanting
    // too; a Confidence built from date, Partner and invoice number alone
    // must not connect a File that explains none of what is open.
    const closes =
      candidatePayment != null && isRemainderClosed(coverage.remainder - Math.abs(candidatePayment));
    const rival = sameDay && closes && hasUndocumentedRival(match, result.matches, holdsFiles);
    if (sameDay && closes && !rival) {
      picks.push({ match, autoConnectReason: "remainder_same_day" });
      continue;
    }
    refusals.push({
      transactionId: match.transactionId,
      confidence: match.confidence,
      reason: !sameDay
        ? "scored against its Remainder, not same-day evidence"
        : !closes
          ? "scored against its Remainder, does not close it"
          : "scored against its Remainder, an undocumented Transaction scores at least as well",
    });
  }

  const tied = tiedPicks(picks);
  for (const { match } of tied) {
    refusals.push({
      transactionId: match.transactionId,
      confidence: match.confidence,
      reason:
        `a tie: another Transaction of ${(Math.abs(match.preview.amount) / 100).toFixed(2)} ` +
        `${currencyOf(match)} reaches the threshold too`,
      tie: true,
    });
  }
  const kept = picks.filter((p) => !tied.includes(p));
  const overTotal = instalmentsOverTotal(kept, candidatePayment, result.outstanding);
  for (const { match } of overTotal) {
    refusals.push({
      transactionId: match.transactionId,
      confidence: match.confidence,
      reason: "instalments that together pay more than the File's total",
      instalment: true,
    });
  }
  // #841: a File that already holds a File Connection takes no further
  // Transaction from its own side either, as #669 holds it on the surfaces
  // that start from a Transaction: one receipt does not become two payments.
  // A further instalment on printed evidence (#615) and the charge its
  // Receipt Link's other File is on (#571) still connect. Judged after the
  // tie, so the evidence the tie rule reads is the same as before.
  const alreadyConnected = Array.isArray(file.data.transactionIds) && file.data.transactionIds.length > 0;
  const unheld: AutoConnectPick[] = [];
  for (const pick of kept.filter((p) => !overTotal.includes(p))) {
    if (!alreadyConnected || pick.autoConnectReason === "instalment" || pick.autoConnectReason === "paired") {
      unheld.push(pick);
      continue;
    }
    refusals.push({
      transactionId: pick.match.transactionId,
      confidence: pick.match.confidence,
      reason: "the File is already connected to another Transaction",
      connected: true,
    });
  }
  // #803: no auto-connect for a File or a Transaction dated outside the open
  // stretch. Judged last, so a closed Transaction still counts in the rules
  // above (a tie with one stays a tie): it is the same evidence, it only
  // cannot take the File.
  const scope = automationScope(db, userId);
  const fileOpen = await scope.actsOnFile(file.data);
  const open: AutoConnectPick[] = [];
  for (const pick of unheld) {
    if (fileOpen && (await scope.acts(pick.match.preview.date))) {
      open.push(pick);
      continue;
    }
    refusals.push({
      transactionId: pick.match.transactionId,
      confidence: pick.match.confidence,
      reason: `${fileOpen ? "the Transaction" : "the File"} is dated outside the open stretch (Fiscal Years)`,
      outsideOpen: true,
    });
  }
  return { picks: open, refusals };
}

function currencyOf(match: Match): string {
  return (match.preview.currency || "EUR").toUpperCase();
}

const sameAmount = (a: Match, b: Match) =>
  currencyOf(a) === currencyOf(b) && Math.abs(a.preview.amount) === Math.abs(b.preview.amount);

/**
 * Why an Outstanding Match (#615) stays a suggestion, or null when it may
 * connect itself (ADR-0013 rule 4): the amount equals the printed instalment
 * it was judged against (an unpaid one once a payment is connected, #716) or
 * closes the Outstanding amount, the Partner agrees, and no Transaction
 * holding no Files scores at or above it (ADR-0008's guard). A Transaction of
 * the same amount is no rival: two equal instalments are the tie rule's to
 * decide, by their printed due dates. A part payment only the bank line's
 * reference names never connects itself: the reference names the document,
 * not the amount.
 */
function instalmentRefusal(
  match: Match,
  scored: Match[],
  holdsFiles: (transactionId: string) => boolean
): string | null {
  const { breakdown } = match;
  if (breakdown.instalmentCandidate) {
    return "an instalment the bank reference names, not one the File prints";
  }
  const paid = Math.abs(match.preview.amount);
  const printed = breakdown.scoredAgainstInstalment === paid;
  const closes =
    breakdown.scoredAgainstOutstanding != null && isRemainderClosed(breakdown.scoredAgainstOutstanding - paid);
  if (!printed && !closes) {
    return breakdown.scoredAgainstOutstanding != null
      ? "scored against its Outstanding amount, does not close it and is no printed instalment"
      : "scored against a printed instalment, does not equal it";
  }
  if (!match.matchSources.includes("partner")) {
    return "an instalment, but the Partner does not agree";
  }
  const rivals = scored.filter((other) => !sameAmount(other, match));
  if (hasUndocumentedRival(match, rivals, holdsFiles)) {
    return "an instalment, but an undocumented Transaction scores at least as well";
  }
  return null;
}

/**
 * The picks that tie (#667): two or more with the same amount in the same
 * currency. Where one of them is a paired pick (#571), the Receipt Link
 * decides: the paired pick stays and only the others are tied.
 *
 * Where all of them are instalment picks (#615), the tie rule applies per
 * printed instalment (#716): each pick competes only with the picks dated
 * against the same printed due date (`scoredAgainstDueDate`, the due date
 * nearest its booking). Of those, the one booked nearest that due date stays;
 * an exact tie ties them all. Picks dated against different due dates are no
 * rivals and each stays (`instalmentsOverTotal` still holds them to the
 * File's total). A pick of the group without a printed due date ties the
 * whole group, as before #716: nothing says which instalment it is.
 */
function tiedPicks(picks: AutoConnectPick[]): AutoConnectPick[] {
  const byAmount = new Map<string, AutoConnectPick[]>();
  for (const pick of picks) {
    const key = `${currencyOf(pick.match)}|${pick.match.preview.amount}`;
    byAmount.set(key, [...(byAmount.get(key) ?? []), pick]);
  }
  return [...byAmount.values()]
    .filter((group) => group.length > 1)
    .flatMap((group) => {
      if (!group.every((p) => p.autoConnectReason === "instalment")) {
        return group.filter((p) => p.autoConnectReason !== "paired");
      }
      if (group.some((p) => !p.match.breakdown.scoredAgainstDueDate)) return group;
      const byDueDate = new Map<string, AutoConnectPick[]>();
      for (const pick of group) {
        const due = pick.match.breakdown.scoredAgainstDueDate!;
        byDueDate.set(due, [...(byDueDate.get(due) ?? []), pick]);
      }
      return [...byDueDate.entries()]
        .filter(([, competing]) => competing.length > 1)
        .flatMap(([due, competing]) => {
          const nearest = nearestToDueDate(competing, due);
          return nearest ? competing.filter((p) => p !== nearest) : competing;
        });
    });
}

/**
 * Of instalment picks dated against the same printed due date, the one whose
 * bank day is nearest it, or null when none is nearest alone. `due` is the
 * stored day as `YYYY-MM-DD`; days are counted zone-free.
 */
function nearestToDueDate(competing: AutoConnectPick[], due: string): AutoConnectPick | null {
  const dueDay = dayNumber(new Date(`${due}T00:00:00Z`));
  const distanceOf = (pick: AutoConnectPick): number => {
    const booked = toDateSafe(pick.match.preview.date);
    return booked ? Math.abs(dayNumber(booked) - dueDay) : Infinity;
  };
  const ranked = competing
    .map((pick) => ({ pick, distance: distanceOf(pick) }))
    .sort((a, b) => a.distance - b.distance);
  if (!Number.isFinite(ranked[0].distance) || ranked[0].distance === ranked[1].distance) return null;
  return ranked[0].pick;
}

/**
 * The instalment picks to hold back because together with what is already
 * paid they pay more than the File's total (#716), within
 * REMAINDER_CLOSE_TOLERANCE: all of them, since nothing says which one is
 * too many. One instalment pick, or none, is never held here: its amount was
 * already judged against what is Outstanding or a printed row.
 */
function instalmentsOverTotal(
  picks: AutoConnectPick[],
  filePayment: number | null,
  outstanding: number | null | undefined
): AutoConnectPick[] {
  const instalments = picks.filter((p) => p.autoConnectReason === "instalment");
  if (instalments.length < 2 || filePayment == null) return [];
  const total = Math.abs(filePayment);
  // Absent: nothing paid yet. Null (no figure in the File's currency) makes no
  // instalment picks, so reading it as nothing paid changes nothing.
  const paid = outstanding == null ? 0 : total - outstanding;
  const paying = instalments.reduce((sum, p) => sum + Math.abs(p.match.preview.amount), 0);
  return paid + paying > total + REMAINDER_CLOSE_TOLERANCE ? instalments : [];
}

/** How the upload trigger's rules judge one File's matches, for a surface that connects it from elsewhere. */
export interface AutoConnectJudgement {
  /**
   * Transactions it may not connect itself to: a tie (#667), an instalment
   * refusal (#615, #716), or a File or Transaction outside the open stretch (#803).
   */
  held: Set<string>;
  /**
   * The File already holds a File Connection (#669): it takes no further
   * Transaction from a surface that starts from one, whether its window
   * scored that Transaction or not, except one of `instalments`. Read it
   * through `isHeldBack`.
   */
  connected: boolean;
  /**
   * Transactions it connects as instalments (#615). A File may take several
   * in one run, one per printed due date (#716).
   */
  instalments: Set<string>;
}

/**
 * For a surface that auto-connects a File from elsewhere (Partner matching,
 * find-receipt): each File's matches judged by `selectAutoConnects`, exactly
 * as the upload trigger judges them, so every surface refuses and takes the
 * same pairs. On top of that, a File that already holds a File Connection is
 * held back from every other Transaction (#669): a surface that starts from
 * a Transaction never puts one File on a second charge, unless it is a
 * further instalment on printed evidence (#615). A surface asks
 * `isHeldBack` of the judgement. Keyed by File id.
 */
export async function autoConnectJudgements(
  db: Db,
  userId: string,
  files: MatcherFile[]
): Promise<Map<string, AutoConnectJudgement>> {
  const judgements = new Map<string, AutoConnectJudgement>();
  const results = await transactionsForFiles(db, userId, files);
  for (let i = 0; i < files.length; i++) {
    const id = files[i].id;
    if (!id) continue;
    const { picks, refusals } = await selectAutoConnects(db, userId, files[i], results[i]);
    judgements.set(id, {
      held: new Set(refusals.filter((r) => r.tie || r.instalment || r.outsideOpen).map((r) => r.transactionId)),
      // #669: read from the File, not from its matches. The tie rule cannot
      // see this case (the charge the File is on is no candidate of it any
      // more), and the File's window may not hold the Transaction asked about.
      connected: Array.isArray(files[i].data.transactionIds) && files[i].data.transactionIds.length > 0,
      instalments: new Set(
        picks.filter((p) => p.autoConnectReason === "instalment").map((p) => p.match.transactionId)
      ),
    });
  }
  return judgements;
}

/**
 * Whether a surface that auto-connects a File from elsewhere (Partner
 * matching, find-receipt) must leave this pair a suggestion: the judgement
 * holds the Transaction, or the File already holds a File Connection and
 * this is no further instalment of it on printed evidence (#669). Asked of
 * the File itself, so it also answers for a Transaction the File's own
 * window never scored.
 */
export function isHeldBack(judgement: AutoConnectJudgement | undefined, transactionId: string): boolean {
  if (!judgement) return false;
  if (judgement.held.has(transactionId)) return true;
  return judgement.connected && !judgement.instalments.has(transactionId);
}

/** The other Files of a File's Receipt Links (#571), from either side. */
async function receiptPairPartnerIds(
  db: Db,
  userId: string,
  fileId: string,
  fileData: Data
): Promise<Set<string>> {
  const ids = new Set<string>();
  if (typeof fileData.receiptLink?.fileId === "string") ids.add(fileData.receiptLink.fileId);
  const receipts = await db
    .collection("files")
    .where("userId", "==", userId)
    .where("receiptLink.fileId", "==", fileId)
    .get();
  for (const doc of receipts.docs) ids.add(doc.id);
  return ids;
}

/**
 * Connect the picks through the File Connection writer (#612): automated
 * origin, so a rejected or over-quota pair is refused there too and only the
 * email domain is learned. A File another run connected since it was read is
 * refused there as well, in the same Firestore transaction as the write
 * (#841). Returns the picks that connected, and those refused for that
 * reason (`heldConnected`), which a caller holds like a refusal of its own.
 */
export async function autoConnect(
  db: Db,
  userId: string,
  fileId: string,
  picks: AutoConnectPick[]
): Promise<{ connected: AutoConnectPick[]; heldConnected: AutoConnectPick[] }> {
  if (picks.length === 0) return { connected: [], heldConnected: [] };
  const pairOf = ({ match, autoConnectReason }: AutoConnectPick) => ({
    fileId,
    transactionId: match.transactionId,
    matchSources: match.matchSources,
    matchConfidence: match.confidence,
    scoreBreakdown: match.breakdown,
    ...(autoConnectReason ? { autoConnectReason } : {}),
  });
  // An Invoice Correction takes its refund line from its original (#882):
  // the writer takes the original's automated connection apart, and refuses
  // if a person made it.
  const replacing = picks.filter((p) => p.replacesRefundOriginal);
  const plain = picks.filter((p) => !p.replacesRefundOriginal);
  const outcomeOf = new Map<AutoConnectPick, ConnectOutcome>();
  if (plain.length > 0) {
    const outcomes = await connectFiles(db, userId, plain.map(pairOf), { origin: "auto", onlyUnconnectedFile: true });
    plain.forEach((p, i) => outcomeOf.set(p, outcomes[i]));
  }
  if (replacing.length > 0) {
    const outcomes = await connectFiles(db, userId, replacing.map(pairOf), {
      origin: "auto",
      onlyUnconnectedFile: true,
      replaceAutomated: true,
    });
    replacing.forEach((p, i) => outcomeOf.set(p, outcomes[i]));
  }
  const outcomes = picks.map((p) => outcomeOf.get(p)!);
  return {
    connected: picks.filter((_, i) => outcomes[i].status === "connected"),
    heldConnected: picks.filter((_, i) => {
      const o = outcomes[i];
      return o.status === "refused" && o.message === FILE_ALREADY_CONNECTED_MESSAGE;
    }),
  };
}

// ============================================================================
// Combined Match: several Files that add up to one Transaction (#872)
// ============================================================================

/** One File of a Combined Match, with what it pays in cents. */
export interface CombinedMatchFile {
  fileId: string;
  amount: number;
}

/**
 * A Match between a set of two or more Files and one Transaction (#875). A
 * proposal like a Match: accepting it creates one File Connection per File.
 */
export interface CombinedMatch {
  /** The Transaction and the sorted File ids: what a Rejection of it names. */
  id: string;
  transactionId: string;
  /** Sorted. A Receipt and the invoice it pays are both listed, counted once. */
  fileIds: string[];
  /** One entry per counted document (a Receipt Link pair is one entry, its invoice's id). */
  files: CombinedMatchFile[];
  /** What the documents add up to, in cents, in `currency`: the Transaction's amount. */
  sum: number;
  currency: string;
  confidence: number;
  matchSources: TransactionMatchSource[];
  breakdown: TransactionMatchScore["breakdown"];
  preview: TransactionMatchScore["preview"];
  /**
   * The set is an invoice and its Invoice Correction settled in one charge
   * (#895): the invoice's id. Its `files` carry the correction's amount as
   * negative. Only ever a suggestion; it never connects by itself.
   */
  settlesOriginalFileId?: string;
}

/** The direction of money a File is paid in: an incoming invoice by money out, an outgoing one by money in. */
function combinedSideOf(fileData: Data): "out" | "in" | null {
  if (fileData.invoiceDirection === "incoming") return paymentSideOf(fileData);
  if (fileData.invoiceDirection !== "outgoing") return null;
  // The User's own sale is paid by money in, its correction by money out.
  const side = paymentSideOf({ ...fileData, invoiceDirection: "incoming" });
  return side === "in" ? "out" : side === "out" ? "in" : null;
}

/** Whether a stored suggestion is an exact single-File Match at the suggestion threshold. */
function isExactSuggestion(s: unknown): boolean {
  const suggestion = s as { confidence?: unknown; matchSources?: unknown } | null;
  if (typeof suggestion?.confidence !== "number" || suggestion.confidence < SCORING_CONFIG.SUGGESTION_THRESHOLD) {
    return false;
  }
  const sources = Array.isArray(suggestion.matchSources) ? suggestion.matchSources : [];
  return sources.some((m) => m === "amount_exact" || (m as { type?: unknown } | null)?.type === "amount_exact");
}

/** The Transactions a File's stored suggestions match exactly, at the suggestion threshold. */
function exactlySuggestedTransactionIds(fileData: Data): string[] {
  const stored = Array.isArray(fileData.transactionSuggestions) ? fileData.transactionSuggestions : [];
  return stored
    .filter(isExactSuggestion)
    .map((s: { transactionId?: unknown }) => s.transactionId)
    .filter((id: unknown): id is string => typeof id === "string");
}

/**
 * The File a set is scored as (#872): what the set adds up to, dated by its
 * latest File. A Partner counts only when every File has the same one; the
 * evidence only one File carries (its IBAN, its text, its invoice number) is
 * left out, so one File cannot vouch for the others.
 */
function combinedFileData(files: Array<{ data: Data }>, sum: number, currency: string): Data {
  const latest = files.reduce((a, b) =>
    (toDateSafe(b.data.extractedDate)?.getTime() ?? 0) > (toDateSafe(a.data.extractedDate)?.getTime() ?? 0) ? b : a
  );
  const partnerIds = new Set(files.map((f) => f.data.partnerId ?? null));
  const partnerId = partnerIds.size === 1 ? [...partnerIds][0] : null;
  return {
    extractedAmount: sum,
    extractedTipAmount: null,
    extractedCurrency: currency,
    extractedDate: latest.data.extractedDate,
    extractedDueDate: null,
    extractedDebitDate: null,
    extractedPartner: partnerId ? latest.data.extractedPartner ?? null : null,
    extractedIban: null,
    extractedText: null,
    extractedInvoiceNumber: null,
    partnerId,
    documentType: "invoice",
    invoiceDirection: latest.data.invoiceDirection ?? null,
  };
}

/** A File as the Combined Match search reads it. */
type CombinedFile = { id: string; data: Data };

/**
 * What a Combined Match search reads besides the Transaction: the User's
 * Files. The replay passes its own view (the Transaction's Files set aside,
 * as a fresh arrival); every other caller lets the matcher read them.
 */
export interface CombinedMatchView {
  files?: CombinedFile[];
}

/**
 * The User's Files as stored, for a caller that judges several Transactions
 * in a row (`selectCombinedConnect`) and reads them once. Read again after a
 * write.
 */
export async function loadCombinedMatchView(db: Db, userId: string): Promise<CombinedMatchView> {
  const snapshot = await db.collection("files").where("userId", "==", userId).get();
  return { files: snapshot.docs.map((doc) => ({ id: doc.id as string, data: doc.data() })) };
}

/** The User's live, matchable Files: what every Combined Match search of one run is built from. */
async function combinedFilesOf(db: Db, userId: string, view?: CombinedMatchView): Promise<CombinedFile[]> {
  const raw =
    view?.files ??
    (await db.collection("files").where("userId", "==", userId).get()).docs.map((doc) => ({
      id: doc.id as string,
      data: doc.data(),
    }));
  return matchableFiles(db, raw.filter((f) => f.data.userId === userId));
}

/** Whether a Transaction takes no Combined Match at all, before any File is read. */
async function takesNoCombinedMatch(db: Db, userId: string, txData: Data): Promise<boolean> {
  if (typeof txData.amount !== "number" || txData.amount === 0 || !toDateSafe(txData.date)) return true;
  if (Array.isArray(txData.fileIds) && txData.fileIds.length > 0) return true;
  if (txData.quotaExceeded) return true;
  return !(await automationScope(db, userId).acts(txData.date));
}

/**
 * Every Combined Match for one Transaction among `all` (the User's matchable
 * Files), scored, whatever its Confidence, and the Files it was built from by
 * id. Rejected sets are left out. See `combinedMatchesForTransaction` for the
 * rules; the caller has run `takesNoCombinedMatch`.
 */
async function scoredCombinedMatches(
  db: Db,
  userId: string,
  txDoc: TxDoc,
  all: CombinedFile[]
): Promise<{ matches: CombinedMatch[]; filesById: Map<string, CombinedFile> }> {
  const none = { matches: [], filesById: new Map<string, CombinedFile>() };
  const transactionId = txDoc.id;
  const txData = txDoc.data() ?? {};
  const amount: number = txData.amount;
  const txDate = toDateSafe(txData.date)!;

  const txCurrency = String(txData.currency || "EUR").toUpperCase();
  const bankOriginal = readBankOriginalAmount(txData._original?.rawRow);
  const targetIn = (currency: string): number | null => {
    if (isSameCurrency(currency, txCurrency)) return Math.abs(amount);
    if (bankOriginal && isSameCurrency(bankOriginal.currency, currency)) return bankOriginal.amount;
    return null;
  };

  const txDay = dayNumber(txDate);
  const files = all.filter((f) => {
    if (Array.isArray(f.data.transactionIds) && f.data.transactionIds.length > 0) return false;
    if (hiddenReasonOf(f.id, f.data, transactionId, txData) !== null) return false;
    const side = combinedSideOf(f.data);
    if ((side === "out" && amount > 0) || (side === "in" && amount < 0)) return false;
    const date = fileDateOf(f.data);
    if (!date) return false;
    const offset = dayNumber(date) - txDay;
    if (offset < -COMBINED_DAYS_BEFORE || offset > COMBINED_DAYS_AFTER) return false;
    const payment = filePaymentTotal(f.data.extractedAmount, f.data.extractedTipAmount);
    return payment != null && payment !== 0;
  });
  const settlements = settlementSetsOf(all, transactionId, txData, txDay, targetIn);
  if (files.length < 2 && settlements.length === 0) return none;
  const liveIds = new Set(all.map((f) => f.id));

  // One currency per set: the Files are grouped by theirs, each group against
  // the figure the bank states in it.
  const byCurrency = new Map<string, typeof files>();
  for (const f of files) {
    const currency = String(f.data.extractedCurrency || "EUR").toUpperCase();
    byCurrency.set(currency, [...(byCurrency.get(currency) ?? []), f]);
  }

  // A Transaction one File already matches exactly keeps that Match.
  const exactAlone = (target: number, group: typeof files) =>
    group.some((f) => Math.abs(filePaymentTotal(f.data.extractedAmount, f.data.extractedTipAmount)!) === target);
  const storedExact = all.some(
    (f) =>
      !(Array.isArray(f.data.transactionIds) && f.data.transactionIds.length > 0) &&
      exactlySuggestedTransactionIds(f.data).includes(transactionId)
  );
  if (storedExact) return none;

  const filesById = new Map(files.map((f) => [f.id, f]));
  const sets: CombinedSet[] = [];
  for (const [currency, group] of byCurrency) {
    const target = targetIn(currency);
    if (target == null) continue;
    if (exactAlone(target, group)) return none;
    // A File an exact single-File Match wants elsewhere is not one of a set.
    const pool = group.filter((f) => !exactlySuggestedTransactionIds(f.data).some((id) => id !== transactionId));
    const units = combinedUnitsOf(pool, liveIds);
    if (units.some((u) => u.amount === target)) return none;
    const nearest = units
      .map((u) => ({ u, distance: Math.abs(dayNumber(fileDateOf(filesById.get(u.fileIds[0])!.data)!) - txDay) }))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, COMBINED_POOL_CAP)
      .map(({ u }) => u);
    for (const set of exactSets(nearest, target)) {
      sets.push({ fileIds: set.flatMap((u) => u.fileIds).sort(), units: set, currency, target });
    }
  }
  for (const s of settlements) {
    sets.push(s.set);
    for (const f of s.members) filesById.set(f.id, f);
  }
  const open = sets.filter((s) => !isCombinedMatchRejected(txData, s.fileIds));
  if (open.length === 0) return none;

  const partnerFor = partnerCache(db, userId);
  const ecbRates = await loadScoringEcbRates(db, [...new Set(open.map((s) => s.currency))], [txDoc]);
  const payee = platformOfBankLine(txData);
  // #881: each File scored on its own against the Transaction, for one
  // question only: does its Partner, or its Platform, match the payee?
  const agreesCache = new Map<string, Promise<"partner" | "platform" | null>>();
  const agreementOf = (f: CombinedFile) => {
    if (!agreesCache.has(f.id)) {
      agreesCache.set(
        f.id,
        partnerFor(f.data.partnerId ?? null).then((partner) => {
          const [own] = scoreAgainst(f, [txDoc], partner, new Map(), new Map(), ecbRates);
          if (own.matchSources.includes("partner")) return "partner";
          return own.matchSources.includes("platform") ? "platform" : null;
        })
      );
    }
    return agreesCache.get(f.id)!;
  };

  const matches = await Promise.all(
    open.map(async (s): Promise<CombinedMatch> => {
      const members = s.fileIds.map((id) => filesById.get(id)!);
      const asOneFile = combinedFileData(members, s.target, s.currency);
      // A Partner Score counts when every document's Partner, or its
      // Platform (#876), matches the payee: a Receipt and the invoice it pays
      // agree when either does.
      const agreements = await Promise.all(
        s.units.map(async (u) => {
          const own = await Promise.all(u.fileIds.map((id) => agreementOf(filesById.get(id)!)));
          return own.includes("partner") ? "partner" : own.includes("platform") ? "platform" : null;
        })
      );
      const everyAgrees = agreements.every((a) => a !== null);
      // No Platform payee: every File's own Partner matched it. The set is
      // scored with the latest one's.
      const latest =
        everyAgrees && !asOneFile.partnerId && !payee
          ? members
              .filter((m) => m.data.partnerId)
              .reduce<CombinedFile | null>(
                (a, b) =>
                  !a ||
                  (toDateSafe(b.data.extractedDate)?.getTime() ?? 0) > (toDateSafe(a.data.extractedDate)?.getTime() ?? 0)
                    ? b
                    : a,
                null
              )
          : null;
      const data = latest
        ? { ...asOneFile, partnerId: latest.data.partnerId, extractedPartner: latest.data.extractedPartner ?? null }
        : asOneFile;
      const base = await partnerFor(data.partnerId);
      const partner =
        everyAgrees && payee ? { ...base, platforms: [...new Set([...(base.platforms ?? []), payee.id])] } : base;
      const [score] = scoreAgainst({ id: null, data }, [txDoc], partner, new Map(), new Map(), ecbRates);
      return {
        id: combinedMatchIdOf(transactionId, s.fileIds),
        transactionId,
        fileIds: s.fileIds,
        files: s.units.map((u) => ({ fileId: u.fileIds[0], amount: u.amount })),
        sum: s.target,
        currency: s.currency,
        confidence: score.confidence,
        matchSources: score.matchSources,
        breakdown: score.breakdown,
        preview: score.preview,
        ...(s.settlesOriginalFileId ? { settlesOriginalFileId: s.settlesOriginalFileId } : {}),
      };
    })
  );
  return { matches: matches.sort(byConfidence), filesById };
}

/** One set a Combined Match is built from. */
interface CombinedSet {
  fileIds: string[];
  units: CombinedUnit[];
  currency: string;
  target: number;
  /** An invoice and its Invoice Correction settled in one charge (#895): the invoice. */
  settlesOriginalFileId?: string;
}

/**
 * The invoice and Invoice Correction pairs a Transaction could settle (#895):
 * a supplier credits part of an invoice it never charged and charges the
 * difference once. A pair is an unconnected original and an unconnected
 * correction linked to it (its stored correction link, whoever set it), of
 * the same Partner and currency, the original on the Transaction's side,
 * whose totals differ by the Transaction's amount to the cent. It is dated
 * by the correction, the later document the charge follows, within the
 * Combined Match window; the original may be older. A File rejected for the
 * Transaction is in no pair.
 */
function settlementSetsOf(
  all: CombinedFile[],
  transactionId: string,
  txData: Data,
  txDay: number,
  targetIn: (currency: string) => number | null
): Array<{ set: CombinedSet; members: CombinedFile[] }> {
  const amount: number = txData.amount;
  const byId = new Map(all.map((f) => [f.id, f]));
  const liveIds = new Set(byId.keys());
  const free = (f: CombinedFile) =>
    !(Array.isArray(f.data.transactionIds) && f.data.transactionIds.length > 0) &&
    hiddenReasonOf(f.id, f.data, transactionId, txData) === null;
  const out: Array<{ set: CombinedSet; members: CombinedFile[] }> = [];
  for (const correction of all) {
    const originalId = correction.data.correctionLink?.fileId;
    const original = typeof originalId === "string" ? byId.get(originalId) : undefined;
    if (!original || original.id === correction.id || !free(correction) || !free(original)) continue;
    if (!original.data.partnerId || original.data.partnerId !== correction.data.partnerId) continue;
    const side = combinedSideOf(original.data);
    if ((side === "out" && amount > 0) || (side === "in" && amount < 0)) continue;
    const date = fileDateOf(correction.data);
    if (!date) continue;
    const offset = dayNumber(date) - txDay;
    if (offset < -COMBINED_DAYS_BEFORE || offset > COMBINED_DAYS_AFTER) continue;
    const currency = String(original.data.extractedCurrency || "EUR").toUpperCase();
    if (String(correction.data.extractedCurrency || "EUR").toUpperCase() !== currency) continue;
    const target = targetIn(currency);
    const originalTotal = filePaymentTotal(original.data.extractedAmount, original.data.extractedTipAmount);
    const correctionTotal = filePaymentTotal(correction.data.extractedAmount, correction.data.extractedTipAmount);
    if (target == null || originalTotal == null || correctionTotal == null || originalTotal <= 0) continue;
    if (originalTotal - Math.abs(correctionTotal) !== target) continue;
    // Units as every Combined Match builds them; the correction's counts against the original.
    const [originalUnit] = combinedUnitsOf([original], liveIds);
    const [correctionUnit] = combinedUnitsOf([correction], liveIds);
    if (!originalUnit || !correctionUnit) continue;
    const units = [originalUnit, { ...correctionUnit, amount: -correctionUnit.amount }];
    out.push({
      set: {
        fileIds: units.flatMap((u) => u.fileIds).sort(),
        units,
        currency,
        target,
        settlesOriginalFileId: original.id,
      },
      members: [original, correction],
    });
  }
  return out;
}

/**
 * The Combined Matches for one Transaction (#875): sets of 2 to 4 Files whose
 * payment totals add up to its amount to the cent, best first, at or above
 * the suggestion threshold. None when the Transaction already holds a File
 * (the Remainder path, ADR-0008, is unchanged), is over quota or outside the
 * open stretch (ADR-0018), or when one File alone matches it exactly.
 *
 * A candidate File is unconnected, matchable (never a Copy or a deleted
 * File), on the Transaction's side, in its currency, dated from 30 days
 * before to 7 days after it, not rejected for it, and not an exact
 * single-File Match of another Transaction. A Receipt and the invoice it pays
 * count once (ADR-0012). A set in a foreign currency is judged against the
 * bank-stated original amount, and is not formed without one. A rejected set
 * (#879) is never proposed again; its Files still are, alone or in another set.
 *
 * A set is scored as one File: the sum, dated by its latest File. A Partner
 * Score counts when every File's Partner, or its Platform (#876), matches the
 * payee (#881).
 * The caller has checked that `txDoc` is the User's.
 */
export async function combinedMatchesForTransaction(
  db: Db,
  userId: string,
  txDoc: TxDoc,
  view?: CombinedMatchView
): Promise<CombinedMatch[]> {
  if (await takesNoCombinedMatch(db, userId, txDoc.data() ?? {})) return [];
  const all = await combinedFilesOf(db, userId, view);
  const { matches } = await scoredCombinedMatches(db, userId, txDoc, all);
  return matches
    .filter((m) => m.confidence >= SCORING_CONFIG.SUGGESTION_THRESHOLD)
    .slice(0, SCORING_CONFIG.MAX_SUGGESTIONS);
}

/** Days before the Transaction a File of a set that connects by itself may be dated (#881). */
export const COMBINED_AUTO_DAYS_BEFORE = 7;

/** Days after the Transaction a File of a set that connects by itself may be dated (#881). */
export const COMBINED_AUTO_DAYS_AFTER = 3;

/** How a Transaction's Combined Matches were judged for connecting by itself (#881). */
export interface CombinedConnectJudgement {
  /** The set that connects by itself, or null. */
  pick: CombinedMatch | null;
  /** Why the best set stays a suggestion, when there is one and it does. */
  refusal: string | null;
  /** The Transaction's Combined Matches at the suggestion threshold, best first. */
  matches: CombinedMatch[];
}

/**
 * Whether a Combined Match connects by itself (#881, ADR-0020). All of these
 * must hold, as eagerly as for a single File:
 *   1. the sum is cent-exact (every set is: the search finds no other);
 *   2. every File is dated from 7 days before to 3 days after the Transaction;
 *   3. it is the only set for the Transaction that adds up, whatever the
 *      other one scores (a rejected set no longer counts);
 *   4. no File in it is wanted as much by another Transaction holding
 *      nothing: a stored single-File suggestion, or a Combined Match of that
 *      Transaction, at or above this set's Confidence;
 *   5. its Confidence clears AUTO_MATCH_THRESHOLD.
 * Also, as for every auto-connect: the Transaction holds nothing (no File,
 * no No-receipt Category), and every File is dated in the open stretch
 * (ADR-0018). Otherwise the set stays a suggestion. ADR-0008's same-day rule
 * for the Remainder path is a different path and is unchanged.
 */
export async function selectCombinedConnect(
  db: Db,
  userId: string,
  txDoc: TxDoc,
  view?: CombinedMatchView
): Promise<CombinedConnectJudgement> {
  const txData = txDoc.data() ?? {};
  if (await takesNoCombinedMatch(db, userId, txData)) return { pick: null, refusal: null, matches: [] };
  const all = await combinedFilesOf(db, userId, view);
  const { matches: every, filesById } = await scoredCombinedMatches(db, userId, txDoc, all);
  const matches = every
    .filter((m) => m.confidence >= SCORING_CONFIG.SUGGESTION_THRESHOLD)
    .slice(0, SCORING_CONFIG.MAX_SUGGESTIONS);
  const refuse = (refusal: string): CombinedConnectJudgement => ({ pick: null, refusal, matches });
  if (matches.length === 0) return { pick: null, refusal: null, matches };
  const [best] = matches;

  if (txData.noReceiptCategoryId) return refuse("the Transaction has a No-receipt Category");
  // An invoice settled with its Correction is a suggestion only (#895).
  if (best.settlesOriginalFileId) return refuse("an invoice and its Correction settled in one charge is a suggestion only");
  if (every.length > 1) return refuse(`${every.length} sets add up to the Transaction`);
  if (best.confidence < SCORING_CONFIG.AUTO_MATCH_THRESHOLD) {
    return refuse(`its Confidence ${best.confidence}% is below the auto threshold`);
  }
  const txDay = dayNumber(toDateSafe(txData.date)!);
  const members = best.fileIds.map((id) => filesById.get(id)!);
  const outside = members.some((f) => {
    const offset = dayNumber(fileDateOf(f.data)!) - txDay;
    return offset < -COMBINED_AUTO_DAYS_BEFORE || offset > COMBINED_AUTO_DAYS_AFTER;
  });
  if (outside) return refuse("a File is dated more than 7 days before or 3 days after the Transaction");

  const scope = automationScope(db, userId);
  for (const f of members) {
    if (!(await scope.actsOnFile(f.data))) return refuse("a File is dated outside the open stretch (Fiscal Years)");
  }
  if (await hasCombinedRival(db, userId, txDoc, best, members, all)) {
    return refuse("another Transaction holding nothing wants one of its Files at least as much");
  }
  return { pick: best, refusal: null, matches };
}

/**
 * Whether another Transaction holding nothing wants a File of `set` at least
 * as much as `set` does (#881 rule 4): one of the File's stored single-File
 * suggestions, or a Combined Match of that Transaction holding the File.
 * Only Transactions whose own set window reaches one of the Files are read.
 */
async function hasCombinedRival(
  db: Db,
  userId: string,
  txDoc: TxDoc,
  set: CombinedMatch,
  members: CombinedFile[],
  all: CombinedFile[]
): Promise<boolean> {
  const memberIds = new Set(members.map((f) => f.id));
  const wanting = new Set<string>();
  for (const f of members) {
    const stored = Array.isArray(f.data.transactionSuggestions) ? f.data.transactionSuggestions : [];
    for (const s of stored) {
      if (s?.transactionId && s.transactionId !== txDoc.id && (s.confidence ?? 0) >= set.confidence) {
        wanting.add(s.transactionId);
      }
    }
  }
  for (const id of wanting) {
    const snap = await db.collection("transactions").doc(id).get();
    if (snap.exists && snap.data()?.userId === userId && holdsNothing(snap.data()!)) return true;
  }

  // A File is a set candidate of a Transaction dated from 7 days before it
  // to 30 days after it (COMBINED_DAYS_AFTER, COMBINED_DAYS_BEFORE).
  const days = members.map((f) => dayNumber(fileDateOf(f.data)!));
  const sign = Math.sign(txDoc.data()?.amount ?? 0);
  const smallest = Math.min(...set.files.map((f) => f.amount));
  const snapshot = await db
    .collection("transactions")
    .where("userId", "==", userId)
    .where("date", ">=", Timestamp.fromMillis(dayRange(Math.min(...days) - COMBINED_DAYS_AFTER).start))
    .where("date", "<=", Timestamp.fromMillis(dayRange(Math.max(...days) + COMBINED_DAYS_BEFORE).end))
    .get();
  for (const doc of snapshot.docs) {
    if (doc.id === txDoc.id) continue;
    const data = doc.data();
    if (Math.sign(data.amount ?? 0) !== sign || Math.abs(data.amount) <= smallest || !holdsNothing(data)) continue;
    if (await takesNoCombinedMatch(db, userId, data)) continue;
    const { matches } = await scoredCombinedMatches(db, userId, doc, all);
    if (matches.some((m) => m.confidence >= set.confidence && m.fileIds.some((id) => memberIds.has(id)))) return true;
  }
  return false;
}

/**
 * The Transactions a File may connect to by itself as one of a Combined Match
 * (#881): holding nothing, on the File's side, dated from 3 days before to 7
 * days after it, and more than the File pays. Best read once the File's own
 * matching is done and it is still unconnected.
 */
export async function combinedLinesFor(db: Db, userId: string, file: CombinedFile): Promise<TxDoc[]> {
  if (Array.isArray(file.data.transactionIds) && file.data.transactionIds.length > 0) return [];
  const date = fileDateOf(file.data);
  const payment = filePaymentTotal(file.data.extractedAmount, file.data.extractedTipAmount);
  if (!date || payment == null || payment === 0) return [];
  const [matchable] = await matchableFiles(db, [file]);
  if (!matchable) return [];
  const day = dayNumber(date);
  const side = combinedSideOf(file.data);
  const snapshot = await db
    .collection("transactions")
    .where("userId", "==", userId)
    .where("date", ">=", Timestamp.fromMillis(dayRange(day - COMBINED_AUTO_DAYS_AFTER).start))
    .where("date", "<=", Timestamp.fromMillis(dayRange(day + COMBINED_AUTO_DAYS_BEFORE).end))
    .get();
  return snapshot.docs.filter((doc) => {
    const data = doc.data();
    if (typeof data.amount !== "number" || !holdsNothing(data) || data.quotaExceeded) return false;
    if ((side === "out" && data.amount > 0) || (side === "in" && data.amount < 0)) return false;
    return Math.abs(data.amount) > Math.abs(payment);
  });
}

/**
 * The documents a pool of Files counts as (ADR-0012): a Receipt and the
 * invoice it pays, both in the pool, are one, paying the larger of the two
 * (the invoice alone in two currencies); every other File is its own. The
 * invoice's id comes first.
 */
function combinedUnitsOf(pool: Array<{ id: string; data: Data }>, liveIds: Set<string>): CombinedUnit[] {
  const ids = new Set(pool.map((f) => f.id));
  const paymentOf = (data: Data) => Math.abs(filePaymentTotal(data.extractedAmount, data.extractedTipAmount) ?? 0);
  const receiptsOf = new Map<string, Array<{ id: string; data: Data }>>();
  for (const f of pool) {
    const invoiceId = f.data.receiptLink?.fileId;
    if (typeof invoiceId === "string" && invoiceId !== f.id && ids.has(invoiceId)) {
      receiptsOf.set(invoiceId, [...(receiptsOf.get(invoiceId) ?? []), f]);
    }
  }
  const asReceipt = new Set([...receiptsOf.values()].flat().map((f) => f.id));
  const units: CombinedUnit[] = [];
  for (const f of pool) {
    if (asReceipt.has(f.id)) continue;
    // A Receipt whose invoice is live but not in the pool (outside the window,
    // wanted elsewhere) is that invoice's to count, never a document of its own.
    const invoiceId = f.data.receiptLink?.fileId;
    if (typeof invoiceId === "string" && invoiceId !== f.id && liveIds.has(invoiceId) && !ids.has(invoiceId)) continue;
    const receipts = receiptsOf.get(f.id) ?? [];
    const sameCurrency = receipts.filter((r) => isSameCurrency(r.data.extractedCurrency, f.data.extractedCurrency));
    const amount = Math.max(paymentOf(f.data), ...sameCurrency.map((r) => paymentOf(r.data)));
    const members = [f.id, ...receipts.map((r) => r.id)];
    units.push({ fileIds: members, amount });
  }
  return units;
}

// ============================================================================
// Re-scoring connected pairs
// ============================================================================

/**
 * Re-score the File Connections on a Partner's Transactions after its
 * billing cycle is learned or changes (yazzbert/FiBuKI-selfhost#168), so the
 * right charge for a same-amount recurring document ranks highest. Scored
 * with the Partner's own context and against the full amount, at the ECB
 * rate (#555). Which Files are connected is never touched. A File
 * Connection on a Transaction outside the open stretch keeps its stored
 * score (#803, ADR-0018): it is locked once its Transaction is Closed.
 */
export async function rescoreConnections(
  db: Db,
  userId: string,
  partnerId: string,
  allTxDocs: TxDoc[]
): Promise<{ rescored: number }> {
  const txDocs = await automationScope(db, userId).openTransactions(allTxDocs);
  if (txDocs.length === 0) return { rescored: 0 };

  const txById = new Map(txDocs.map((doc) => [doc.id, doc]));
  const txIds = [...txById.keys()];

  const connections: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  for (let i = 0; i < txIds.length; i += IN_LIMIT) {
    const snapshot = await db
      .collection("fileConnections")
      .where("transactionId", "in", txIds.slice(i, i + IN_LIMIT))
      .where("userId", "==", userId)
      .get();
    connections.push(...snapshot.docs);
  }
  if (connections.length === 0) return { rescored: 0 };

  const scores = await scoreConnectionRecords(db, userId, partnerId, txDocs, connections);

  // Written by the File Connection writer (#612), the records' one writer.
  const rescored = await writeConnectionScores(db, scores);
  console.log(`[Matcher] Re-scored ${rescored} connection(s) for partner ${partnerId}`);
  return { rescored };
}

/**
 * The score of each stored File Connection on these Transactions of one
 * Partner, as the billing-cycle re-score stores it: the Partner's own
 * context, the full amount, the ECB rate (#555), and the Files beside the
 * scored one (#644). A record whose Transaction or File is not given or not
 * found is left out. Writes nothing.
 */
export async function scoreConnectionRecords(
  db: Db,
  userId: string,
  partnerId: string | null,
  txDocs: TxDoc[],
  connections: Array<{ id: string; data(): Data }>
): Promise<ConnectionScore[]> {
  const txById = new Map(txDocs.map((doc) => [doc.id, doc]));
  const fileIds = [...new Set(connections.map((c) => c.data().fileId as string))];
  const filesById = new Map<string, Data>();
  for (let i = 0; i < fileIds.length; i += IN_LIMIT) {
    const snapshot = await db
      .collection("files")
      .where("__name__", "in", fileIds.slice(i, i + IN_LIMIT))
      .get();
    for (const doc of snapshot.docs) if (doc.data().userId === userId) filesById.set(doc.id, doc.data());
  }

  const [partner, ecbRates, connected] = await Promise.all([
    loadPartnerScoringContext(db, partnerId, userId),
    loadScoringEcbRates(db, [...filesById.values()].map((f) => f.extractedCurrency), txDocs),
    loadConnectedFiles([...txById.keys()]),
  ]);

  const scores: ConnectionScore[] = [];
  for (const connectionDoc of connections) {
    const { transactionId, fileId } = connectionDoc.data();
    const txDoc = txById.get(transactionId);
    const fileData = filesById.get(fileId);
    if (!txDoc || !fileData) continue;
    // Against the full amount, but judged by the Files beside this one, never by itself (#644).
    const others = withoutFile(connected, fileId);
    const [result] = scoreAgainst({ id: fileId, data: fileData }, [txDoc], partner, others, new Map(), ecbRates);
    scores.push({
      connectionId: connectionDoc.id,
      matchConfidence: result.confidence,
      scoreBreakdown: result.breakdown,
      matchSources: result.matchSources,
    });
  }
  return scores;
}

// ============================================================================
// A refund's original (ADR-0010 D9, #882)
// ============================================================================

/**
 * A refund's original is never scored by the core: the bank line is the
 * money coming back, not a payment of the File. Its Confidence stays below
 * AUTO_MATCH_THRESHOLD, so no surface connects one on its score alone; only
 * `selectRefundConnect` does, on the D9 rule.
 */
const REFUND_CONFIDENCE = {
  full: SCORING_CONFIG.AUTO_MATCH_THRESHOLD - 1,
  partial: SCORING_CONFIG.SUGGESTION_THRESHOLD + 20,
} as const;

export interface RefundOriginal {
  match: Match & { fileId: string };
  fit: "full" | "partial";
}

/**
 * Why a File may be a refund line's original: its Partner is the line's, or
 * (#888) it was sold through the Platform that is the line's payee, the
 * signal a purchase line reads since #876. The Partner wins when both hold.
 */
type RefundSource = { source: "partner" } | { source: "platform"; platform: string };

/** Why a File may be a refund line's original, or null: see `RefundSource`. */
async function refundSourceOf(
  fileData: Data,
  txData: Data,
  partnerOf: (partnerId: string | null | undefined) => Promise<PartnerScoringContext>
): Promise<RefundSource | null> {
  if (txData.partnerId && fileData.partnerId === txData.partnerId) return { source: "partner" };
  const payee = platformOfBankLine(txData);
  if (!payee) return null;
  return platformsOfFile(fileData, await partnerOf(fileData.partnerId)).includes(payee.id)
    ? { source: "platform", platform: payee.name }
    : null;
}

function refundMatch(
  fileId: string,
  txDoc: TxDoc,
  fit: "full" | "partial",
  refundSource: RefundSource
): Match & { fileId: string } {
  const txData = txDoc.data() ?? {};
  return {
    transactionId: txDoc.id,
    fileId,
    confidence: REFUND_CONFIDENCE[fit],
    matchSources: [refundSource.source, fit === "full" ? "amount_exact" : "amount_close"],
    breakdown: {
      amount: 0,
      date: 0,
      partner: 0,
      iban: 0,
      reference: 0,
      hint: 0,
      hardFacts: 0,
      refundOriginal: fit,
      ...(refundSource.source === "platform" ? { platform: refundSource.platform } : {}),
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
 * The purchase Files of these that may be a refund's original at all: paid
 * by a money-out line, and with no Invoice Correction linked to them (a
 * refund with a credit note is that note's, case 2 of #882).
 */
async function refundableFiles<F extends { id: string; data: Data }>(db: Db, userId: string, files: F[]): Promise<F[]> {
  const purchases = files.filter(
    (f) => paymentSideOf(f.data) === "out" && Array.isArray(f.data.transactionIds) && f.data.transactionIds.length > 0
  );
  if (purchases.length === 0) return [];
  const payerIds = [...new Set(purchases.flatMap((f) => f.data.transactionIds as string[]))];
  const moneyOut = new Set<string>();
  const moneyIn = new Set<string>();
  for (let i = 0; i < payerIds.length; i += IN_LIMIT) {
    const snapshot = await db
      .collection("transactions")
      .where("__name__", "in", payerIds.slice(i, i + IN_LIMIT))
      .get();
    for (const doc of snapshot.docs) {
      const data = doc.data();
      if (data.userId !== userId || typeof data.amount !== "number") continue;
      if (data.amount < 0) moneyOut.add(doc.id);
      if (data.amount > 0) moneyIn.add(doc.id);
    }
  }
  const out: F[] = [];
  for (const f of purchases) {
    const on = f.data.transactionIds as string[];
    if (!on.some((id) => moneyOut.has(id))) continue;
    // Already on a refund line: one purchase is not given back twice, or its
    // Vorsteuer would be reversed twice.
    if (on.some((id) => moneyIn.has(id))) continue;
    const corrections = await db
      .collection("files")
      .where("userId", "==", userId)
      .where("correctionLink.fileId", "==", f.id)
      .limit(1)
      .get();
    if (corrections.empty) out.push(f);
  }
  return out;
}

/**
 * The purchase Files a money-in line may give money back for (D9), ranked:
 * the paid purchase Files of the line's Partner, or (#888) sold through the
 * Platform that is the line's payee, dated on or before the line, at most
 * REFUND_WINDOW_DAYS before it, whose total, or one of whose line items or
 * a whole multiple of one, the line gives back. A pair either side rejected
 * and a File already on the line are left out. The caller has checked that
 * `txDoc` is the User's.
 */
export async function refundOriginalsFor(db: Db, userId: string, txDoc: TxDoc): Promise<RefundOriginal[]> {
  const txData = txDoc.data() ?? {};
  if (typeof txData.amount !== "number" || txData.amount <= 0) return [];
  // A Platform payee's originals are any seller's Files, so every File of
  // the User's is read, as `filesForTransaction` does; otherwise only the
  // line's Partner's.
  const payee = platformOfBankLine(txData);
  if (!txData.partnerId && !payee) return [];
  const query = db.collection("files").where("userId", "==", userId);
  const snapshot = await (payee ? query : query.where("partnerId", "==", txData.partnerId)).get();
  const fits = new Map<string, "full" | "partial">();
  const possible = snapshot.docs
    .map((doc) => ({ id: doc.id as string, data: doc.data() }))
    .filter((f) => {
      if (Array.isArray(f.data.transactionIds) && f.data.transactionIds.includes(txDoc.id)) return false;
      if (hiddenReasonOf(f.id, f.data, txDoc.id, txData) !== null) return false;
      const fit = refundFitOf(f.data, txData);
      if (fit) fits.set(f.id, fit);
      return fit !== null;
    });
  // Each Partner's context (its learned Platforms) is read once, all at once.
  const partnerOf = partnerCache(db, userId);
  const refundSources = new Map<string, RefundSource>();
  await Promise.all(
    possible.map(async (f) => {
      const refundSource = await refundSourceOf(f.data, txData, partnerOf);
      if (refundSource) refundSources.set(f.id, refundSource);
    })
  );
  const files = await refundableFiles(
    db,
    userId,
    await matchableFiles(
      db,
      possible.filter((f) => refundSources.has(f.id))
    )
  );
  return files
    .map((f) => ({ match: refundMatch(f.id, txDoc, fits.get(f.id)!, refundSources.get(f.id)!), fit: fits.get(f.id)! }))
    .sort((a, b) => byConfidence(a.match, b.match));
}

/**
 * The money-in lines of a purchase File's Partner, or (#888) of a Platform
 * it was sold through, it may be the original of (D9), the mirror of
 * `refundOriginalsFor`: the File's refund window, the same fit, the same
 * exclusions. Empty for a File that is no paid purchase.
 */
export async function refundLinesFor(
  db: Db,
  userId: string,
  file: { id: string; data: Data }
): Promise<RefundOriginal[]> {
  if (paymentSideOf(file.data) !== "out") return [];
  const partnerOf = partnerCache(db, userId);
  if (!file.data.partnerId && platformsOfFile(file.data, await partnerOf(null)).length === 0) return [];
  const fileDate = toDateSafe(file.data.extractedDate);
  if (!fileDate) return [];
  const [matchable] = await matchableFiles(db, [file]);
  if (!matchable || (await refundableFiles(db, userId, [file])).length === 0) return [];

  const first = dayNumber(fileDate);
  const snapshot = await db
    .collection("transactions")
    .where("userId", "==", userId)
    .where("date", ">=", Timestamp.fromMillis(dayRange(first).start))
    .where("date", "<=", Timestamp.fromMillis(dayRange(first + REFUND_WINDOW_DAYS).end))
    .get();
  const on = new Set<string>(Array.isArray(file.data.transactionIds) ? file.data.transactionIds : []);
  const out: RefundOriginal[] = [];
  for (const doc of snapshot.docs) {
    const txData = doc.data();
    if (on.has(doc.id)) continue;
    if (hiddenReasonOf(file.id, file.data, doc.id, txData) !== null) continue;
    const fit = refundFitOf(file.data, txData);
    if (!fit) continue;
    const refundSource = await refundSourceOf(file.data, txData, partnerOf);
    if (refundSource) out.push({ match: refundMatch(file.id, doc, fit, refundSource), fit });
  }
  return out.sort((a, b) => byConfidence(a.match, b.match));
}

/** Whether a line holds nothing yet: no File, no No-receipt Category. */
function holdsNothing(txData: Data): boolean {
  return !(Array.isArray(txData.fileIds) && txData.fileIds.length > 0) && !txData.noReceiptCategoryId;
}

/**
 * Whether a money-in line connects its original by itself (D9): it holds
 * nothing yet, exactly one File is its candidate and gives back that File's
 * full total, that File has no other such line holding nothing, and both are
 * dated in the open stretch (ADR-0018). Anything else stays a suggestion.
 */
export async function selectRefundConnect(
  db: Db,
  userId: string,
  txDoc: TxDoc
): Promise<{ pick: RefundOriginal | null; candidates: RefundOriginal[] }> {
  const txData = txDoc.data() ?? {};
  const candidates = await refundOriginalsFor(db, userId, txDoc);
  if (candidates.length !== 1 || candidates[0].fit !== "full" || !holdsNothing(txData)) {
    return { pick: null, candidates };
  }
  const [only] = candidates;
  const fileSnap = await db.collection("files").doc(only.match.fileId).get();
  const file = { id: fileSnap.id, data: fileSnap.data() ?? {} };
  const rivals = (await refundLinesFor(db, userId, file)).filter(
    (r) => r.fit === "full" && r.match.transactionId !== txDoc.id
  );
  for (const rival of rivals) {
    const rivalSnap = await db.collection("transactions").doc(rival.match.transactionId).get();
    if (holdsNothing(rivalSnap.data() ?? {})) return { pick: null, candidates };
  }
  const scope = automationScope(db, userId);
  if (!(await scope.actsOnFile(file.data)) || !(await scope.acts(txData.date))) return { pick: null, candidates };
  return { pick: only, candidates };
}
