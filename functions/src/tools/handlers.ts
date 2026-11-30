/**
 * Server-Side Tool Registry
 *
 * Single source of truth for all MCP/API tool handlers.
 * Used by:
 * - HTTP API (mcpApi) - external AI tools
 * - MCP SSE (mcpSse) - Anthropic Claude
 * - The chat assistant, through the runTool callable (#616): a chat tool
 *   with a twin here is a thin wrapper, so this file is the one
 *   implementation of what it reads and writes.
 */

import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";
import { documentationStateChanged } from "../documents/documentationState";
import { deriveForTransaction } from "../documents/syncDocumentationState";
import {
  isAcceptanceLive,
  type AcceptanceSubject,
  type ReceiptOnlyAcceptance,
} from "../documents/receiptOnlyAcceptance";
import { claimedVatWarning } from "../transactions/acceptReceiptOnly";
import {
  PartialPaymentRulingError,
  rulePartialPayment,
} from "../transactions/partialPaymentRulingOps";
import { buildDownloadUrl } from "../utils/buildDownloadUrl";
import { isOwnObject, storageFileName } from "../utils/storage-ownership";
import { dayStartUtc, dayEndExclusiveUtc } from "../uva/dateWindow";
import { SALE_SUPPLY_KINDS, type SaleSupplyKind } from "../uva/types";
import {
  buildUnmarkNotInvoiceUpdates,
  markFileNotInvoice,
  queueExtractionAfterUnmark,
  unmarkRefusal,
} from "../files/notInvoiceOps";
import {
  liveCopyIds,
  markFileAsCopy,
  makeFileTheOriginal,
} from "../files/copyOps";
import { unmarkFileAsCopyAndRematch } from "../files/copyCallables";
import { performDisconnectFile } from "../files/disconnectFileFromTransaction";
import { getCorrection, linkCorrection, unlinkCorrection } from "../corrections/correctionOps";
import { getReceiptLink, linkReceipt, unlinkReceipt } from "../receiptPairs/receiptPairOps";
import {
  buildClearVatNotClaimableUpdates,
  buildMarkVatNotClaimableUpdates,
  NonClaimableVatError,
} from "../files/nonClaimableVatOps";
import {
  buildClearRecipientConfirmationUpdates,
  buildConfirmRecipientIsUserUpdates,
} from "../files/recipientConfirmationOps";
import { runTransactionMatching } from "../matching/matchFileTransactions";
import {
  DESCRIPTIVE_FIELDS,
  type ExtractedDetails,
  type FileExtractionCorrection,
} from "../fileFacts/handCorrection";
import { classifyFileRecord, documentTypeFields } from "../documents/adapter";
import { applyFactChange } from "../fileFacts/applyFactChange";
import { uploadedFileFacts } from "../fileFacts/factChange";
import { factChangeActivity } from "../fileFacts/applyFactChange";
import {
  CORRECTABLE_FIELDS,
  correctedFieldsOf,
  hasHandCorrections,
} from "../fileFacts/provenance";
import {
  buildDismissSuggestionUpdates,
  buildUndismissSuggestionUpdates,
  checkDismissalReason,
  type DismissibleFileState,
} from "../files/dismissSuggestionOps";
import {
  RetryExtractionError,
  retryExtractionForFile,
} from "../extraction/retryExtractionOps";
import { getStorage } from "firebase-admin/storage";
import { createHash, randomUUID } from "crypto";
import { createFileRecord, findFileByContentHash } from "../files/createFileRecord";
import { computeDedupeHash, createTransactions, splitDuplicates } from "../imports/dedupe";
import { readExternalRowId } from "../imports/externalRowId";
import { fetchPublicUrl, UnsafeUrlError } from "../utils/safeFetch";
import { syncOnboarding, toStatus, updateOnboarding } from "../onboarding/onboardingState";
import {
  createIdentityEntity as createIdentityEntityInModule,
  updateIdentityEntity as updateIdentityEntityInModule,
} from "../identity/identity";
import { isOnboardingOrigin, isOnboardingStep } from "../onboarding/onboardingRules";
import { generatedInvoiceRefusal } from "../files/generatedInvoiceGuard";
import { connectFiles } from "../fileConnections/writer";
import { toDateSafe } from "../utils/toDateSafe";
import {
  assignNoReceiptCategoryToTransaction,
  removeNoReceiptCategoryFromTransaction,
  setNoReceiptCategoryForTransactions,
} from "../noReceiptCategories/categories";
import { getCategoryTemplate } from "../noReceiptCategories/templates";
import { TOOL_DEFINITIONS, TOOL_NAMES } from "./definitions";
import type { ToolName } from "./definitions";
import type { AccountKind } from "../sources/accountKind";
import { readBankOriginalAmount } from "../fx/bankOriginalAmount";
import {
  CADENCE_DAYS,
  CHARGE_SCAN_LIMIT,
  DEFAULT_COVERAGE_MONTHS,
  nextExpectedCharge,
  resolveEffectiveCycles,
  selectEffectiveCycleForAmount,
  summarizeChargeCoverage,
  type BillingCadence,
  type BillingDocumentExpectation,
  type ChargeDocumentation,
  type DeclaredCycleInput,
  type DerivedBillingCycle,
  type ExpectedChargeWindow,
  type ResolvedEffectiveCycle,
} from "../matching/billingCycle";
import { getPeriodStatus, listPendingMatches } from "./periodStatus";
import {
  assertFileNotClosed,
  changeFiscalYears,
  listFiscalYearChanges,
  openFromDate,
  readFiscalYears,
  splitUntracked,
} from "../fiscalYears/fiscalYears";
import { assertTransactionEditable, assertTransactionIdEditable } from "../transactions/writableFields";
import { PLANS, resolvePlanId } from "../billing/config";
import { KNOWN_AUSTRIAN_RATES } from "../uva/rateSet";
import { runUvaForPeriod } from "../reports/uvaPeriodRun";
import type { PlanId, PlanFeatures } from "../billing/config";
import { CLEAR_TX_PROVENANCE } from "../matching/partnerProvenance";
import { MCP_CALLER, actorOf, type ToolCaller } from "./caller";
import {
  agentConfidence,
  agentConnectRefusal,
  agentMayReplaceAutomated,
  agentSourceInfo,
} from "./agentConnectChecks";
import { activityEntry, logActivity } from "../utils/activity";
import { acceptCombinedMatch, listCombinedMatches, rejectCombinedMatch } from "../matching/combinedMatchOps";
import {
  bookingAccountTarget,
  parseBookingAccounts,
  setBookingAccounts,
} from "../bookingAccounts/setBookingAccounts";

/**
 * Convert a Firestore Timestamp to the YYYY-MM-DD calendar day it stands for.
 * Bank transactions are date-only — returning full ISO timestamps causes
 * timezone confusion (e.g. Dec 1 CET → Nov 30 UTC).
 *
 * The stored convention is UTC midnight of the Vienna calendar day, so the
 * day is read in UTC: that is the same convention the date-range filter and
 * the UVA report use. Rendering in Europe/Vienna instead agrees for every row
 * written to the convention, and disagrees with the window that selected the
 * row for anything written with a real time of day (the bank sync paths), so
 * a row could come back from a June query reporting a July date.
 */
function toLocalDate(
  ts: Timestamp | Date | { toDate?: () => Date } | string | null | undefined
): string | null {
  if (!ts) return null;
  if (typeof ts === "string") return ts;
  const date =
    ts instanceof Date
      ? ts
      : typeof (ts as Timestamp).toDate === "function"
        ? (ts as Timestamp).toDate()
        : null;
  if (!date || isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

export { TOOL_NAMES };
export type { ToolName };

const db = getFirestore();

/**
 * A Transaction's Combined Matches (#875), amounts in integer cents, without
 * the score breakdown. Each counted document carries its file name, so a
 * person approving the set sees which Files it holds.
 */
async function listCombinedMatchesTool(userId: string, args: Record<string, unknown>) {
  const matches = await listCombinedMatches(db, userId, args.transactionId);
  const ids = [...new Set(matches.flatMap((m) => m.files.map((f) => f.fileId)))];
  const snaps = await Promise.all(ids.map((id) => db.collection("files").doc(id).get()));
  // The matcher only proposes the User's own Files; the check stays anyway.
  const names = new Map(
    snaps
      .filter((s) => s.exists && s.data()?.userId === userId)
      .map((s) => [s.id, typeof s.data()?.fileName === "string" ? (s.data()!.fileName as string) : null])
  );
  return {
    combinedMatches: matches.map((m) => ({
      id: m.id,
      transactionId: m.transactionId,
      fileIds: m.fileIds,
      files: m.files.map((f) => ({ ...f, fileName: names.get(f.fileId) ?? null })),
      sum: m.sum,
      currency: m.currency,
      confidence: m.confidence,
      matchSources: m.matchSources,
    })),
  };
}

/**
 * Resume a paginated listing after the caller's cursor.
 *
 * `cursor` is a raw document id handed back as `nextCursor`, so the ownership
 * check is the load-bearing part: without it a caller who holds or guesses
 * another user's document id resumes paging from a position inside that
 * user's data. A cursor that is unknown, or that belongs to someone else, is
 * ignored rather than rejected — the page then starts from the top, which is
 * what every call site here already did.
 *
 * Exported for its own test: the in-memory Firestore the handler tests run
 * against resolves a cursor by locating its id inside the already-filtered
 * result set, so a foreign cursor is a no-op there whether the ownership check
 * exists or not. Only a direct test can hold that check in place.
 */
export async function startAfterCursor(
  query: FirebaseFirestore.Query,
  collection: string,
  userId: string,
  cursor: unknown
): Promise<FirebaseFirestore.Query> {
  if (typeof cursor !== "string" || !cursor) return query;

  const cursorSnap = await db.collection(collection).doc(cursor).get();
  if (!cursorSnap.exists || cursorSnap.data()?.userId !== userId) return query;

  return query.startAfter(cursorSnap);
}

/**
 * Check if a tool requires a feature the user's plan doesn't have.
 * Returns an error message if blocked, or null if allowed.
 */
async function checkToolFeatureGate(userId: string, tool: string): Promise<string | null> {
  const toolDef = TOOL_DEFINITIONS.find((t) => t.name === tool);
  if (!toolDef?.requiredFeature) return null;

  const subDoc = await db.collection("subscriptions").doc(userId).get();
  // The env plan lever (self-host FIBUKI_PLAN, #159) outranks the stored plan.
  const planId: PlanId = resolvePlanId(subDoc.exists ? subDoc.data()!.plan : null);
  const plan = PLANS[planId] || PLANS.free;

  if (!plan.planFeatures[toolDef.requiredFeature]) {
    return `Tool "${tool}" requires the "${toolDef.requiredFeature}" feature, which is not available on the ${plan.name} plan. Upgrade at https://fibuki.com/settings/billing`;
  }
  return null;
}

/**
 * Main tool dispatcher - routes tool calls to handlers.
 *
 * `caller` is set by the server, never by the arguments (#665): MCP and the
 * REST API leave it at the MCP caller, the runTool callable passes the chat
 * agent. Only the writes that record who made them, and the agent's connect
 * checks, read it.
 */
export async function handleTool(
  userId: string,
  tool: string,
  args: Record<string, unknown> = {},
  caller: ToolCaller = MCP_CALLER
): Promise<unknown> {
  // Check feature gate before executing
  const gateError = await checkToolFeatureGate(userId, tool);
  if (gateError) {
    throw new Error(gateError);
  }

  switch (tool) {
    // Sources
    case "list_sources":
      return listSources(userId, args);
    case "get_source":
      return getSource(userId, args.sourceId as string);
    case "create_source":
      return createSource(userId, args);
    case "delete_source":
      return deleteSource(userId, args);
    case "add_cash_payment":
      return addCashPaymentTool(userId, args, caller);
    case "add_cash_payment_from_file":
      return addCashPaymentFromFileTool(userId, args, caller);

    // Transactions
    case "list_transactions":
      return listTransactions(userId, args);
    case "get_transaction":
      return getTransaction(userId, args.transactionId as string);
    case "update_transaction":
      return updateTransaction(userId, args);
    case "accept_receipt_only":
      return acceptReceiptOnly(userId, args);
    case "accept_partial_payment":
      return acceptPartialPayment(userId, args);
    case "list_transactions_needing_files":
      return listTransactionsNeedingFiles(userId, args);
    case "list_transactions_missing_invoice":
      return listTransactionsMissingInvoice(userId, args);
    case "import_transactions":
      return importTransactions(userId, args);
    case "get_period_status":
      return getPeriodStatus(userId, args);
    case "get_fiscal_years":
      return getFiscalYearsTool(userId);
    case "set_fiscal_years":
      return setFiscalYearsTool(userId, args, caller);
    case "list_pending_matches":
      return listPendingMatches(userId, args);

    // Files
    case "list_files":
      return listFiles(userId, args);
    case "get_file":
      return getFile(userId, args.fileId as string);
    case "delete_file":
      return deleteFile(userId, args);
    case "restore_file":
      return restoreFile(userId, args);
    case "split_file":
      return splitFileTool(userId, args);
    case "dismiss_split_suggestion":
      return dismissSplitSuggestionTool(userId, args);
    case "connect_file_to_transaction":
      return connectFileToTransaction(userId, args, caller);
    case "disconnect_file_from_transaction":
      return disconnectFileFromTransaction(userId, args);
    case "auto_connect_file_suggestions":
      return autoConnectFileSuggestions(userId, args);
    case "upload_file":
      return uploadFile(userId, args, caller);
    case "score_file_transaction_match":
      return scoreFileTransactionMatch(userId, args);
    case "list_combined_matches":
      return listCombinedMatchesTool(userId, args);
    case "accept_combined_match":
      return acceptCombinedMatch(db, userId, args.transactionId, args.fileIds, caller.kind === "agent" ? "agent" : "mcp");
    case "reject_combined_match":
      return rejectCombinedMatch(db, userId, args.transactionId, args.fileIds, args.reason, actorOf(caller));
    case "mark_file_as_not_invoice":
      return markFileAsNotInvoice(userId, args);
    case "unmark_file_as_not_invoice":
      return unmarkFileAsNotInvoice(userId, args);
    case "mark_file_as_copy":
      return markFileAsCopy(db, userId, args, "user");
    case "unmark_file_as_copy":
      return unmarkFileAsCopyAndRematch(db, userId, args);
    case "make_file_the_original":
      return makeFileTheOriginal(db, userId, args);
    case "link_correction":
      return linkCorrection(db, userId, args);
    case "unlink_correction":
      return unlinkCorrection(db, userId, args);
    case "link_receipt":
      return linkReceipt(db, userId, args);
    case "unlink_receipt":
      return unlinkReceipt(db, userId, args);
    case "get_receipt_link":
      return getReceiptLink(db, userId, args);
    case "get_correction":
      return getCorrection(db, userId, args);
    case "confirm_file_recipient_is_user":
      return confirmFileRecipientIsUser(userId, args);
    case "unconfirm_file_recipient_is_user":
      return unconfirmFileRecipientIsUser(userId, args);
    case "mark_file_vat_not_claimable":
      return markFileVatNotClaimable(userId, args);
    case "unmark_file_vat_not_claimable":
      return unmarkFileVatNotClaimable(userId, args);
    case "update_file_extraction":
      return updateFileExtraction(userId, args);
    case "set_booking_accounts":
      return setBookingAccountsTool(userId, args);
    case "dismiss_transaction_suggestion":
      return dismissTransactionSuggestion(userId, args);
    case "undismiss_transaction_suggestion":
      return undismissTransactionSuggestion(userId, args);
    case "retry_file_extraction":
      return retryFileExtractionTool(userId, args);
    case "reclassify_documents":
      return reclassifyDocumentsTool(userId, args);

    // Identity entities (the user's personal/company entities used as invoice
    // sender). Returns id + name + vatId + ibans + address per entity.
    case "list_identity_entities":
      return listIdentityEntities(userId);
    case "update_identity_entity":
      return updateIdentityEntity(userId, args);
    case "create_identity_entity":
      return createIdentityEntity(userId, args);

    // Onboarding
    case "get_onboarding_status":
      return getOnboardingStatus(userId, args);
    case "skip_onboarding_step":
      return skipOnboardingStep(userId, args);

    // Partners
    case "list_partners":
      return listPartners(userId, args);
    case "get_partner":
      return getPartner(userId, args.partnerId as string);
    case "create_partner":
      return createPartner(userId, args);
    case "set_partner_billing_cycle":
      return setPartnerBillingCycle(userId, args);
    case "list_recurring_partners":
      return listRecurringPartners(userId, args);
    case "assign_partner_to_transaction":
      return assignPartnerToTx(userId, args, caller);
    case "remove_partner_from_transaction":
      return removePartnerFromTx(userId, args);
    case "assign_partner_to_file":
      return assignPartnerToFileTool(userId, args, caller);
    case "remove_partner_from_file":
      return removePartnerFromFileTool(userId, args);
    case "update_partner":
      return updatePartnerTool(userId, args);
    case "merge_partners":
      return mergePartnersTool(userId, args);
    case "partner_rematch_report":
      return partnerRematchReport(userId, args);
    case "rematch_assigned_partners":
      return rematchAssignedPartnersTool(userId, args);

    // Categories
    case "list_no_receipt_categories":
      return listNoReceiptCategories(userId);
    case "assign_no_receipt_category":
      return assignNoReceiptCategory(userId, args);
    case "remove_no_receipt_category":
      return removeNoReceiptCategory(userId, args.transactionId as string);
    case "set_no_receipt_category_for_transactions":
      // Who made the rows' writes is the caller's (#838, #665), never an argument.
      return setNoReceiptCategoryForTransactions(db, userId, { ids: args.transactionIds, categoryId: args.categoryId }, actorOf(caller));

    // UVA (read-only)
    case "get_uva_report":
      return getUvaReport(userId, args);

    // Invoicing
    case "create_invoice":
      return createInvoice(userId, args);
    case "update_invoice":
      return updateInvoice(userId, args);
    case "issue_invoice":
      return issueInvoice(userId, args);
    case "list_invoices":
      return listInvoices(userId, args);
    case "get_invoice":
      return getInvoice(userId, args);
    case "duplicate_invoice":
      return duplicateInvoice(userId, args);
    case "cancel_invoice":
      return cancelInvoice(userId, args);
    case "undo_issue_invoice":
      return undoIssueInvoice(userId, args);

    // Status
    case "get_profile":
      return { profileId: `fbp_${createHash("sha256").update(`fibuki-profile:${userId}`).digest("hex").slice(0, 32)}` };
    case "get_automation_status":
      return getAutomationStatus(userId);

    default:
      throw new Error(`Unknown tool: ${tool}`);
  }
}

// ============================================================================
// Sources
// ============================================================================

export async function listSources(userId: string, args: Record<string, unknown> = {}) {
  let query: FirebaseFirestore.Query = db.collection("sources").where("userId", "==", userId);
  if (args.includeInactive !== true) query = query.where("isActive", "==", true);
  const snapshot = await query.orderBy("name", "asc").get();

  return snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
}

export async function getSource(userId: string, sourceId: string) {
  if (!sourceId) throw new Error("sourceId is required");

  const doc = await db.collection("sources").doc(sourceId).get();
  if (!doc.exists || doc.data()?.userId !== userId) {
    throw new Error("Source not found");
  }
  return { id: doc.id, ...doc.data() };
}

// ============================================================================
// Transactions
// ============================================================================

/**
 * The most Transactions an in-memory filter reads (#616). Substring search,
 * amount bounds and the presence filters cannot be pushed into the query, so
 * the read is a scan window, not a page: anything outside it is invisible to
 * the filter. 5000 covers a typical single-user account outright; past it the
 * answer says it is partial (`scanTruncated`) instead of reading as a total.
 * A real account of 13,844 transactions held 631 Amazon rows, none in the
 * newest 500, so a narrower window answered "no Amazon spend".
 */
const TRANSACTION_SCAN_WINDOW = 5000;

/** An amount bound in cents, compared against the absolute amount. */
function amountBound(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${field} must be an amount in cents`);
  }
  return Math.abs(value);
}

export async function listTransactions(userId: string, args: Record<string, unknown>) {
  let query: FirebaseFirestore.Query = db
    .collection("transactions")
    .where("userId", "==", userId);

  if (args.sourceId) {
    query = query.where("sourceId", "==", args.sourceId);
  }
  if (args.isComplete !== undefined) {
    query = query.where("isComplete", "==", args.isComplete);
  }
  if (args.partnerId) {
    query = query.where("partnerId", "==", args.partnerId);
  }
  if (args.noReceiptCategoryId) {
    query = query.where("noReceiptCategoryId", "==", args.noReceiptCategoryId);
  }
  if (args.noReceiptCategoryTemplateId) {
    query = query.where("noReceiptCategoryTemplateId", "==", args.noReceiptCategoryTemplateId);
  }

  // Date range pushed into the query so filters apply BEFORE the limit.
  // Dates come in as YYYY-MM-DD calendar days and are stored as UTC midnight
  // of that day, so the window is pure-UTC (fork #65 — a Vienna offset
  // boundary misfiles rows that carry a real booking time).
  //
  // A malformed boundary is rejected, not dropped: silently widening the
  // window returns the newest transactions of all time, which reads to a
  // caller as "the period is empty of anything older".
  if (args.dateFrom) {
    const fromDate = dayStartUtc(args.dateFrom as string);
    if (!fromDate) {
      throw new Error(`dateFrom must be a calendar day as YYYY-MM-DD, got "${args.dateFrom}"`);
    }
    query = query.where("date", ">=", Timestamp.fromDate(fromDate));
  }
  if (args.dateTo) {
    const toExclusive = dayEndExclusiveUtc(args.dateTo as string);
    if (!toExclusive) {
      throw new Error(`dateTo must be a calendar day as YYYY-MM-DD, got "${args.dateTo}"`);
    }
    query = query.where("date", "<", Timestamp.fromDate(toExclusive));
  }

  query = query.orderBy("date", "desc");

  // Cursor pagination: cursor is the last document id from the previous page.
  query = await startAfterCursor(query, "transactions", userId, args.cursor);

  const requestedLimit = Math.min(Math.max((args.limit as number) || 50, 1), 500);
  const search = (args.search as string | undefined)?.toLowerCase();
  const minAmount = amountBound(args.minAmount, "minAmount");
  const maxAmount = amountBound(args.maxAmount, "maxAmount");
  const inMemory =
    !!search ||
    minAmount !== undefined ||
    maxAmount !== undefined ||
    args.hasPartner !== undefined ||
    args.hasNoReceiptCategory !== undefined ||
    args.hasFile !== undefined ||
    args.onlyIncome === true ||
    args.onlyExpenses === true;
  const fetchLimit = inMemory ? TRANSACTION_SCAN_WINDOW : requestedLimit;
  query = query.limit(fetchLimit);

  const snapshot = await query.get();
  const scanned = snapshot.docs.map((doc) => {
    const data = doc.data();
    return {
      id: doc.id,
      ...data,
      date: toLocalDate(data.date) || data.date,
      amountFormatted: `${((data.amount || 0) / 100).toFixed(2)} ${data.currency || "EUR"}`,
    } as Record<string, unknown>;
  });

  const amountOf = (t: Record<string, unknown>) => (typeof t.amount === "number" ? t.amount : 0);
  const fileCount = (t: Record<string, unknown>) => ((t.fileIds as unknown[] | undefined) || []).length;
  const matches = scanned.filter((t) => {
    if (
      search &&
      !(
        (t.name as string | undefined)?.toLowerCase().includes(search) ||
        (t.description as string | undefined)?.toLowerCase().includes(search) ||
        (t.partner as string | undefined)?.toLowerCase().includes(search)
      )
    ) {
      return false;
    }
    if (minAmount !== undefined && Math.abs(amountOf(t)) < minAmount) return false;
    if (maxAmount !== undefined && Math.abs(amountOf(t)) > maxAmount) return false;
    if (args.hasPartner !== undefined && !!t.partnerId !== (args.hasPartner === true)) return false;
    if (args.hasNoReceiptCategory !== undefined && !!t.noReceiptCategoryId !== (args.hasNoReceiptCategory === true)) {
      return false;
    }
    if (args.hasFile !== undefined && fileCount(t) > 0 !== (args.hasFile === true)) return false;
    if (args.onlyIncome === true && !(amountOf(t) > 0)) return false;
    if (args.onlyExpenses === true && args.onlyIncome !== true && !(amountOf(t) < 0)) return false;
    return true;
  });

  // Counts over every match in the scan, not just this page, so a caller can
  // report a breakdown without paging through the rest.
  const aggregates = {
    withPartner: 0,
    withoutPartner: 0,
    withFile: 0,
    withoutFile: 0,
    withoutNoReceiptCategory: 0,
    byNoReceiptCategoryTemplateId: {} as Record<string, number>,
  };
  for (const t of matches) {
    if (t.partnerId) aggregates.withPartner++;
    else aggregates.withoutPartner++;
    if (fileCount(t) > 0) aggregates.withFile++;
    else aggregates.withoutFile++;
    const templateId = t.noReceiptCategoryTemplateId as string | undefined;
    if (templateId) {
      aggregates.byNoReceiptCategoryTemplateId[templateId] =
        (aggregates.byNoReceiptCategoryTemplateId[templateId] || 0) + 1;
    } else {
      aggregates.withoutNoReceiptCategory++;
    }
  }

  // The cursor is the last row CONSUMED: a page cut short by the limit
  // resumes after its last row, a scan that ran out resumes after its last
  // scanned row, so rows the filters skipped are not read twice.
  const transactions = matches.slice(0, requestedLimit);
  const truncated = matches.length > requestedLimit;
  const scanFull = snapshot.docs.length === fetchLimit;
  const nextCursor = truncated
    ? (transactions[transactions.length - 1].id as string)
    : scanFull
      ? ((scanned[scanned.length - 1]?.id as string) ?? null)
      : null;

  return {
    transactions,
    nextCursor,
    count: transactions.length,
    total: matches.length,
    aggregates,
    ...(inMemory && scanFull
      ? {
          scanTruncated: true,
          scanned: scanned.length,
          note:
            `Filters were applied to the ${scanned.length} most recent transactions only, so this ` +
            `is NOT a complete answer. Narrow the range with dateFrom/dateTo or filter with ` +
            `sourceId/partnerId, or continue from nextCursor, and say the result is partial.`,
        }
      : {}),
  };
}

export async function getTransaction(userId: string, transactionId: string) {
  if (!transactionId) throw new Error("transactionId is required");

  const doc = await db.collection("transactions").doc(transactionId).get();
  if (!doc.exists || doc.data()?.userId !== userId) {
    throw new Error("Transaction not found");
  }

  const data = doc.data()!;
  return {
    id: doc.id,
    ...data,
    date: toLocalDate(data.date) || data.date,
    amountFormatted: `${((data.amount || 0) / 100).toFixed(2)} ${data.currency || "EUR"}`,
  };
}

/**
 * What update_transaction writes, and so what an edit's history entry holds
 * and what a rollback may restore (#616). Everything else on a Transaction
 * has its own writer.
 */
export const UPDATE_TRANSACTION_FIELDS = [
  "description",
  "isComplete",
  "vatRate",
  "isReverseCharge",
  "foreignSupplyKind",
  "saleSupplyKind",
] as const;

/**
 * Update a Transaction's description, completion or UVA answers.
 *
 * Every edit that changes a value leaves a history entry (previous and new
 * values of the fields it changed) under the Transaction, which is what
 * rollbackTransaction restores from. `rollbackFrom` marks the entry a
 * rollback writes.
 */
export async function updateTransaction(
  userId: string,
  args: Record<string, unknown>,
  options: { rollbackFrom?: string } = {}
) {
  const {
    transactionId,
    description,
    isComplete,
    vatRate,
    isReverseCharge,
    foreignSupplyKind,
    saleSupplyKind,
  } = args;
  if (!transactionId) throw new Error("transactionId is required");

  // Manual override lane (fork #64, spec §3 step 3): the UVA calculation
  // validates the rate against the transaction's period; this only rejects
  // values that are never an Austrian rate (19 = Jungholz/Mittelberg).
  if (vatRate !== undefined && vatRate !== null) {
    if (typeof vatRate !== "number" || !KNOWN_AUSTRIAN_RATES.includes(vatRate)) {
      throw new Error(
        `vatRate must be one of ${KNOWN_AUSTRIAN_RATES.join(", ")} (or null to clear the override)`
      );
    }
  }
  if (
    isReverseCharge !== undefined &&
    isReverseCharge !== null &&
    typeof isReverseCharge !== "boolean"
  ) {
    throw new Error("isReverseCharge must be true, false, or null to clear");
  }
  // #214: the goods/service answer to the foreign-regime review flag.
  if (
    foreignSupplyKind !== undefined &&
    foreignSupplyKind !== null &&
    foreignSupplyKind !== "goods" &&
    foreignSupplyKind !== "service"
  ) {
    throw new Error('foreignSupplyKind must be "goods", "service", or null to clear');
  }
  // #565: what a 0% sale is - the income-side mirror of foreignSupplyKind.
  if (
    saleSupplyKind !== undefined &&
    saleSupplyKind !== null &&
    !SALE_SUPPLY_KINDS.includes(saleSupplyKind as SaleSupplyKind)
  ) {
    throw new Error(`saleSupplyKind must be one of ${SALE_SUPPLY_KINDS.join(", ")}, or null to clear`);
  }

  const docRef = db.collection("transactions").doc(transactionId as string);
  const doc = await docRef.get();
  if (!doc.exists || doc.data()?.userId !== userId) {
    throw new Error("Transaction not found");
  }
  await assertTransactionEditable(db, userId, doc.data()!);

  const updates: Record<string, unknown> = { updatedAt: FieldValue.serverTimestamp() };
  if (description !== undefined) updates.description = description;
  if (isComplete !== undefined) {
    updates.isComplete = isComplete;
    // #215: marking complete changes neither fileIds nor noReceiptCategoryId,
    // so the onTransactionUpdate guard never re-derives — a bare line marked
    // complete would stay `undocumented` forever. Derive here so this writer
    // keeps the pair in step like every other one. The override itself stays:
    // isComplete is written as given, only the derived fact is refreshed.
    const derived = await deriveForTransaction(db, doc.data()!);
    if (documentationStateChanged(doc.data()?.documentationState, derived)) {
      updates.documentationState = derived;
    }
  }
  if (vatRate !== undefined) updates.vatRate = vatRate;
  if (isReverseCharge !== undefined) updates.isReverseCharge = isReverseCharge;
  if (foreignSupplyKind !== undefined) updates.foreignSupplyKind = foreignSupplyKind;
  if (saleSupplyKind !== undefined) updates.saleSupplyKind = saleSupplyKind;

  const stored = doc.data()!;
  const previousValues: Record<string, unknown> = {};
  const newValues: Record<string, unknown> = {};
  for (const field of UPDATE_TRANSACTION_FIELDS) {
    if (!(field in updates)) continue;
    const before = stored[field] ?? null;
    const after = updates[field] ?? null;
    if (before === after) continue;
    previousValues[field] = before;
    newValues[field] = after;
  }

  let historyId: string | undefined;
  if (Object.keys(newValues).length > 0) {
    const historyRef = docRef.collection("history").doc();
    await historyRef.set({
      changedAt: FieldValue.serverTimestamp(),
      changedBy: userId,
      previousValues,
      newValues,
      ...(options.rollbackFrom ? { rollbackFrom: options.rollbackFrom } : {}),
    });
    historyId = historyRef.id;
  }

  // The log (#752): the tool surface is an AI client, and the activity log
  // names what it changed, beside the undoable history entry above.
  const changed = Object.keys(newValues);
  if (changed.length > 0) {
    Object.assign(updates, logActivity(activityEntry({
      type: "transaction_edited",
      actor: "ai",
      summary: `${options.rollbackFrom ? "Edit undone by the assistant" : "Edited by the assistant"}: ${changed.join(", ")}`,
    })));
  }
  await docRef.update(updates);
  return {
    success: true,
    transactionId,
    ...(historyId ? { historyId, changes: newValues } : {}),
  };
}

/**
 * Restore the values one history entry says an edit replaced (#616), through
 * updateTransaction: the entry may name only UPDATE_TRANSACTION_FIELDS (any
 * other field refuses the whole entry), the values are validated as an edit,
 * and the rollback leaves its own entry marked `rollbackFrom`.
 */
export async function rollbackTransaction(userId: string, args: Record<string, unknown>) {
  const { transactionId, historyId } = args;
  if (typeof transactionId !== "string" || !transactionId) throw new Error("transactionId is required");
  if (typeof historyId !== "string" || !historyId || historyId.includes("/")) {
    throw new Error("historyId is required");
  }

  const txRef = db.collection("transactions").doc(transactionId);
  const tx = await txRef.get();
  if (!tx.exists || tx.data()?.userId !== userId) {
    throw new Error("Transaction not found");
  }

  const entry = await txRef.collection("history").doc(historyId).get();
  if (!entry.exists) throw new Error("History entry not found");

  const previous = entry.data()?.previousValues as unknown;
  if (!previous || typeof previous !== "object" || Array.isArray(previous) || Object.keys(previous).length === 0) {
    throw new Error("No previous values to restore");
  }
  const restorable = new Set<string>(UPDATE_TRANSACTION_FIELDS);
  const refused = Object.keys(previous).filter((field) => !restorable.has(field)).sort();
  if (refused.length > 0) {
    throw new Error(`A rollback restores only what an edit writes; this entry names ${refused.join(", ")}`);
  }

  const restoredValues = previous as Record<string, unknown>;
  const result = await updateTransaction(
    userId,
    { ...restoredValues, transactionId },
    { rollbackFrom: historyId }
  );
  return {
    success: true,
    transactionId,
    restoredValues,
    historyId: result.historyId ?? null,
  };
}

/**
 * Accepted Receipt (#165): record - or revoke - the ruling that a
 * receipt-only transaction's evidence is as good as it will ever get.
 *
 * Same rules as the acceptReceiptOnly callable: the ruling touches nothing
 * else (not documentationState, not isComplete, not the UVA or BMD), the
 * reason is required because it IS the record, and a claimed input VAT on
 * the bare receipt earns a warning, never a refusal - deductibility stays
 * the Tax Advisor's call. Liveness is derived on read, so the ruling goes
 * stale by itself when the files or the documentation state change.
 */
export async function acceptReceiptOnly(userId: string, args: Record<string, unknown>) {
  const { transactionId, reason, revoke } = args;
  if (!transactionId) throw new Error("transactionId is required");

  const docRef = db.collection("transactions").doc(transactionId as string);
  const doc = await docRef.get();
  if (!doc.exists || doc.data()?.userId !== userId) {
    throw new Error("Transaction not found");
  }
  const data = doc.data()!;
  await assertTransactionEditable(db, userId, data);

  if (revoke === true) {
    if (!data.receiptOnlyAcceptance) {
      throw new Error("No Accepted Receipt ruling is recorded on this transaction");
    }
    await docRef.update({
      receiptOnlyAcceptance: null,
      updatedAt: FieldValue.serverTimestamp(),
      ...logActivity(activityEntry({ type: "ruling_revoked", actor: "ai", summary: "Accepted Receipt ruling revoked" })),
    });
    return { success: true, transactionId };
  }

  if (data.documentationState !== "receipt-only") {
    throw new Error(
      `Only a receipt-only transaction can carry an Accepted Receipt ruling ` +
        `(this one is ${data.documentationState ?? "not yet derived"})`
    );
  }
  const trimmedReason = typeof reason === "string" ? reason.trim() : "";
  if (!trimmedReason) {
    throw new Error("A reason is required - the ruling IS the record");
  }

  const acceptance: ReceiptOnlyAcceptance = {
    by: userId,
    at: Timestamp.now(),
    reason: trimmedReason,
    fileIds: (data.fileIds as string[] | undefined) ?? [],
  };

  const warning = await claimedVatWarning(db, data);

  await docRef.update({
    receiptOnlyAcceptance: acceptance,
    updatedAt: FieldValue.serverTimestamp(),
    ...logActivity(activityEntry({ type: "ruling_recorded", actor: "ai", summary: `Accepted Receipt ruling recorded: ${trimmedReason}` })),
  });

  return warning
    ? { success: true, transactionId, warning }
    : { success: true, transactionId };
}

/**
 * Accepted Partial Payment (#554): record - or revoke - the ruling that a
 * tipped transaction's bank line really is short of document + tip.
 *
 * Same writer as the acceptPartialPayment callable. Another user's
 * transaction reads as not found, as everywhere else on this surface.
 */
export async function acceptPartialPayment(userId: string, args: Record<string, unknown>) {
  const { transactionId, reason, revoke } = args;
  if (!transactionId) throw new Error("transactionId is required");
  try {
    await rulePartialPayment(
      db,
      userId,
      { transactionId: transactionId as string, action: revoke === true ? "revoke" : "accept", reason },
      "ai"
    );
  } catch (error) {
    if (error instanceof PartialPaymentRulingError) {
      throw new Error(error.code === "permission-denied" ? "Transaction not found" : error.message);
    }
    throw error;
  }
  return { success: true, transactionId };
}

/**
 * One page of the user's transactions, newest first, filtered in memory.
 *
 * Every listing that selects on an absent field has to work this way:
 * Firestore has no "field missing" predicate, so the read deliberately
 * overfetches and a page is built from up to `scanLimit` documents. Rows past
 * that are reached via `nextCursor`, not silently dropped, and the caller's
 * `count` is the page size — never a count of what the account owes.
 *
 * The cursor is the last document actually CONSUMED, not the last one
 * returned, so the next page resumes exactly where this one stopped: rows
 * filtered out in memory are skipped, rows that simply didn't fit are not.
 */
async function scanTransactionsPage(
  userId: string,
  args: Record<string, unknown>,
  keep: (transaction: Record<string, unknown>) => boolean
): Promise<{ page: Array<Record<string, unknown>>; nextCursor: string | null }> {
  // Work lists only (#802): a Transaction outside the open stretch is not
  // work. The stretches run untracked, closed, open, so the open ones are
  // exactly those on or after its first month, and a closed year never fills
  // the scan window.
  const settings = await readFiscalYears(db, userId);
  let query: FirebaseFirestore.Query = db
    .collection("transactions")
    .where("userId", "==", userId)
    .where("date", ">=", Timestamp.fromDate(openFromDate(settings)))
    .orderBy("date", "desc");

  // Cursor pagination: cursor is the last document id from the previous page.
  query = await startAfterCursor(query, "transactions", userId, args.cursor);

  const requestedLimit = Math.min(Math.max((args.limit as number) || 50, 1), 500);
  const scanLimit = Math.min(requestedLimit * 5, 1000);
  query = query.limit(scanLimit);

  const snapshot = await query.get();
  const scanned = snapshot.docs.map((doc) => {
    const data = doc.data();
    return { id: doc.id, ...data, date: toLocalDate(data.date) || data.date } as Record<string, unknown>;
  });

  let matching = scanned.filter(keep);

  if (args.minAmount !== undefined) {
    const minAmount = args.minAmount as number;
    matching = matching.filter((t) => Math.abs((t.amount as number) || 0) >= minAmount);
  }

  const page = matching.slice(0, requestedLimit);
  const truncated = matching.length > requestedLimit;
  const hasMore = truncated || scanned.length === scanLimit;

  const nextCursor = !hasMore
    ? null
    : truncated
      ? (page[page.length - 1].id as string)
      : ((scanned[scanned.length - 1]?.id as string) ?? null);

  return { page, nextCursor };
}

export async function listTransactionsNeedingFiles(userId: string, args: Record<string, unknown>) {
  // "needs a receipt" is three absent-field tests: no files, no no-receipt
  // category, not parked on the quota limit.
  const { page, nextCursor } = await scanTransactionsPage(
    userId,
    args,
    (t) =>
      (!(t.fileIds as string[]) || (t.fileIds as string[]).length === 0) &&
      !t.noReceiptCategoryId &&
      !t.quotaExceeded
  );

  return { transactions: page, nextCursor, count: page.length };
}

/**
 * The chase queue (#104): transactions holding a receipt but no invoice.
 *
 * `documentationState` is a present-field equality Firestore could filter on
 * directly, but that needs a composite index alongside the date ordering, and
 * the sibling listing already established the over-fetch shape — so this uses
 * the same scan, with the same cursor semantics.
 */
export async function listTransactionsMissingInvoice(userId: string, args: Record<string, unknown>) {
  // #165: a live Accepted Receipt ruling closes the queue entry - the line
  // stays receipt-only, it just stops being work. `acceptedCount` reports how
  // many the scan excluded; like `count`, it is scoped to this page's scan
  // window, never a total of the account. A STALE ruling (files or state
  // changed since) excludes nothing.
  let acceptedCount = 0;
  const { page, nextCursor } = await scanTransactionsPage(userId, args, (t) => {
    if (t.documentationState !== "receipt-only") return false;
    if (isAcceptanceLive(t as AcceptanceSubject)) {
      acceptedCount++;
      return false;
    }
    return true;
  });

  // Only the page's own documents are read — the § 11 defect list is what
  // makes the row actionable, and reading it for rows nobody asked for would
  // turn a listing into a fan-out.
  const transactions = await Promise.all(
    page.map(async (t) => {
      const fileIds = (t.fileIds as string[] | undefined) ?? [];
      const files = await Promise.all(
        fileIds.slice(0, 10).map(async (fileId) => {
          const snap = await db.collection("files").doc(fileId).get();
          if (!snap.exists) return null;
          const data = snap.data()!;
          return {
            fileId,
            fileName: data.fileName ?? null,
            documentType: data.documentType ?? null,
            missingElements: data.documentTypeMissingElements ?? [],
            basisReason: (data.documentTypeBasis as { reason?: string } | undefined)?.reason ?? null,
          };
        })
      );

      const documents = files.filter((f): f is NonNullable<typeof f> => f !== null);
      const missingElements = [...new Set(documents.flatMap((d) => d.missingElements as string[]))];

      return {
        id: t.id,
        date: t.date,
        amount: t.amount,
        currency: t.currency ?? "EUR",
        name: t.name ?? null,
        partner: t.partner ?? t.partnerName ?? null,
        partnerId: t.partnerId ?? null,
        documentationState: t.documentationState,
        missingElements,
        documents,
      };
    })
  );

  return { transactions, nextCursor, count: transactions.length, acceptedCount };
}

// ============================================================================
// Files
// ============================================================================

/**
 * One page of the user's files, newest first, filtered in memory.
 *
 * Every filter below selects on a field that is absent on most documents, and
 * Firestore has no "field missing" predicate — so, like the transaction scan
 * above, the read deliberately overfetches and a page is built from up to
 * `scanLimit` documents. Rows past that are reached via `nextCursor`, not
 * silently dropped, and `count` is the size of this page and never a count of
 * the account (#116: filtering after a hard limit of 100 let this tool answer
 * "no files" to an account holding thousands).
 *
 * The cursor is the last document actually CONSUMED, not the last one
 * returned, so the next page resumes exactly where this one stopped: rows
 * filtered out in memory are skipped, rows that simply did not fit are not.
 */
export async function listFiles(userId: string, args: Record<string, unknown>) {
  let query: FirebaseFirestore.Query = db.collection("files").where("userId", "==", userId);
  if (args.partnerId) {
    query = query.where("partnerId", "==", args.partnerId);
  }
  query = query.orderBy("uploadedAt", "desc");

  // Cursor pagination: cursor is the last document id from the previous page.
  query = await startAfterCursor(query, "files", userId, args.cursor);

  const search = (args.search as string | undefined)?.toLowerCase();
  const minAmount = amountBound(args.minAmount, "minAmount");
  const maxAmount = amountBound(args.maxAmount, "maxAmount");
  let fromDay: Date | null = null;
  let toDayExclusive: Date | null = null;
  if (args.dateFrom) {
    fromDay = dayStartUtc(args.dateFrom as string);
    if (!fromDay) throw new Error(`dateFrom must be a calendar day as YYYY-MM-DD, got "${args.dateFrom}"`);
  }
  if (args.dateTo) {
    toDayExclusive = dayEndExclusiveUtc(args.dateTo as string);
    if (!toDayExclusive) throw new Error(`dateTo must be a calendar day as YYYY-MM-DD, got "${args.dateTo}"`);
  }
  const narrowing =
    !!search || minAmount !== undefined || maxAmount !== undefined || !!fromDay || !!toDayExclusive;

  const requestedLimit = Math.min(Math.max((args.limit as number) || 50, 1), 500);
  // Search, amount and date bounds run in memory (#616), so a narrow page
  // still scans a useful window.
  const scanLimit = Math.min(narrowing ? Math.max(requestedLimit * 5, 500) : requestedLimit * 5, 1000);
  query = query.limit(scanLimit);

  const snapshot = await query.get();
  const scanned = snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }) as Record<string, unknown>);

  // Deleted Files are hidden unless asked for (#267); restore_file brings one
  // back. A purged File is gone for good (#268): its skeleton record exists
  // only for deduplication and is never listed, deleted view or not.
  let files = scanned.filter(
    (f: Record<string, unknown>) =>
      (args.includeDeleted === true || !f.deletedAt) && !f.isNotInvoice && !f.purgedAt
  );

  // #162: whether each File is a Copy right now (its original live). The
  // unmatched queue (hasConnections: false) leaves Copies out unless they are
  // asked for: a Copy is never work.
  const copies = await liveCopyIds(
    db,
    files.map((f) => ({ id: f.id as string, data: f as FirebaseFirestore.DocumentData }))
  );
  if (args.isCopy !== undefined) {
    files = files.filter((f) => (args.isCopy ? copies.has(f.id as string) : !copies.has(f.id as string)));
  }

  if (args.hasConnections !== undefined) {
    files = files.filter((f: Record<string, unknown>) =>
      args.hasConnections
        ? ((f.transactionIds as string[])?.length || 0) > 0
        : ((f.transactionIds as string[])?.length || 0) === 0 &&
          (args.isCopy === true || !copies.has(f.id as string))
    );
  }

  if (args.hasSuggestions !== undefined) {
    files = files.filter((f: Record<string, unknown>) =>
      args.hasSuggestions
        ? ((f.transactionSuggestions as unknown[])?.length || 0) > 0
        : ((f.transactionSuggestions as unknown[])?.length || 0) === 0
    );
  }

  // #203: the review queue for documents printing a rate Austria does not
  // have. In memory like the filters above, and for the same reason — the flag
  // is absent on every record written before the detector existed, and
  // Firestore has no "field missing" predicate.
  if (args.needsVatRateReview !== undefined) {
    files = files.filter((f: Record<string, unknown>) =>
      args.needsVatRateReview ? f.needsVatRateReview === true : f.needsVatRateReview !== true
    );
  }

  // #166: receipts whose printed Rate Group block the RKSV Code contradicts.
  // In memory for the same reason as the flags around it.
  if (args.needsRksvCodeReview !== undefined) {
    files = files.filter((f: Record<string, unknown>) =>
      args.needsRksvCodeReview ? f.needsRksvCodeReview === true : f.needsRksvCodeReview !== true
    );
  }

  // #233: the direction review list — a conflict against a linked transaction,
  // or a direction that was never established. In memory for the same reason
  // as the flags around it.
  if (args.needsDirectionReview !== undefined) {
    files = files.filter((f: Record<string, unknown>) =>
      args.needsDirectionReview
        ? f.needsDirectionReview === true
        : f.needsDirectionReview !== true
    );
  }

  // #229: the documents addressed to somebody else. Same in-memory treatment
  // as the flags above, and for the same reason — absent on every record
  // written before the rule existed.
  if (args.foreignRecipient !== undefined) {
    files = files.filter((f: Record<string, unknown>) =>
      args.foreignRecipient ? f.foreignRecipient === true : f.foreignRecipient !== true
    );
  }

  // #184: the corrected population, so a re-extraction sweep can build its own
  // exclusion list from the records instead of carrying one by hand. In memory
  // like the filters above — the marker is absent on every record written
  // before it existed, and Firestore has no "field missing" predicate.
  if (args.handCorrected !== undefined) {
    files = files.filter((f: Record<string, unknown>) =>
      args.handCorrected ? hasHandCorrections(f) : !hasHandCorrections(f)
    );
  }

  // #616: what the chat assistant's own listing filtered on. Amounts are the
  // document's total in cents (#504: the stored total, else the line items
  // unless they contradict the document), compared without sign; the date is
  // the document's date, else the upload's, as a calendar day.
  if (search) {
    files = files.filter(
      (f) =>
        (f.fileName as string | undefined)?.toLowerCase().includes(search) ||
        (f.extractedPartner as string | undefined)?.toLowerCase().includes(search)
    );
  }
  if (minAmount !== undefined || maxAmount !== undefined) {
    files = files.filter((f) => {
      const amount = documentAmountCents(f);
      if (amount === null) return false;
      if (minAmount !== undefined && Math.abs(amount) < minAmount) return false;
      if (maxAmount !== undefined && Math.abs(amount) > maxAmount) return false;
      return true;
    });
  }
  if (fromDay || toDayExclusive) {
    files = files.filter((f) => {
      const date = asDate(f.extractedDate) ?? asDate(f.uploadedAt);
      if (!date) return false;
      if (fromDay && date < fromDay) return false;
      if (toDayExclusive && date >= toDayExclusive) return false;
      return true;
    });
  }

  // The page ends either at the requested limit or at the end of the scan.
  const page = await withoutDanglingSuggestions(
    userId,
    files.slice(0, requestedLimit).map((f): Record<string, unknown> => ({ ...f, isCopy: copies.has(f.id as string) }))
  );
  const truncated = files.length > requestedLimit;
  const hasMore = truncated || scanned.length === scanLimit;

  const nextCursor = !hasMore
    ? null
    : truncated
      ? (page[page.length - 1].id as string)
      : ((scanned[scanned.length - 1]?.id as string) ?? null);

  return { files: page, nextCursor, count: page.length };
}

/** A File's document total in cents, by the rule of lib/files/document-amount (#504). */
function documentAmountCents(f: Record<string, unknown>): number | null {
  if (typeof f.extractedAmount === "number" && Number.isFinite(f.extractedAmount)) return f.extractedAmount;
  const items = f.extractedLineItems;
  if (!Array.isArray(items) || items.length === 0 || f.lineItemsUnreconciled) return null;
  return items.reduce((sum: number, item) => {
    const amount = (item as { amount?: unknown })?.amount;
    return sum + (typeof amount === "number" && Number.isFinite(amount) ? amount : 0);
  }, 0);
}

function asDate(value: unknown): Date | null {
  if (!value) return null;
  if (value instanceof Date) return isNaN(value.getTime()) ? null : value;
  if (typeof (value as { toDate?: unknown }).toDate === "function") return (value as Timestamp).toDate();
  if (typeof value === "string") {
    const d = new Date(value);
    return isNaN(d.getTime()) ? null : d;
  }
  return null;
}

export async function getFile(userId: string, fileId: string) {
  if (!fileId) throw new Error("fileId is required");

  const doc = await db.collection("files").doc(fileId).get();
  if (!doc.exists || doc.data()?.userId !== userId) {
    throw new Error("File not found");
  }
  const [file] = await withoutDanglingSuggestions(userId, [{ id: doc.id, ...doc.data() }]);
  return file;
}

/**
 * Files as a tool answers them, without suggestions of Transactions that no
 * longer exist. A Transaction deleted with its bank account or import used to
 * leave its suggestions on the Files it was never connected to, and an agent
 * acting on one got "Transaction not found" for an 88% match.
 */
async function withoutDanglingSuggestions(
  userId: string,
  files: Array<Record<string, unknown>>
): Promise<Array<Record<string, unknown>>> {
  const suggested = new Set<string>();
  for (const f of files) {
    for (const s of (Array.isArray(f.transactionSuggestions) ? f.transactionSuggestions : []) as Array<{ transactionId?: unknown }>) {
      if (typeof s?.transactionId === "string" && s.transactionId) suggested.add(s.transactionId);
    }
  }
  if (suggested.size === 0) return files;
  const snaps = await db.getAll(...[...suggested].map((id) => db.collection("transactions").doc(id)));
  const live = new Set(snaps.filter((snap) => snap.exists && snap.data()?.userId === userId).map((snap) => snap.id));
  if (live.size === suggested.size) return files;
  return files.map((f) =>
    Array.isArray(f.transactionSuggestions)
      ? {
          ...f,
          transactionSuggestions: (f.transactionSuggestions as Array<{ transactionId?: string }>).filter(
            (s) => typeof s?.transactionId === "string" && live.has(s.transactionId)
          ),
        }
      : f
  );
}

/**
 * Delete a File, reversibly (#267, ADR-0006).
 *
 * Wraps the same delete the deleteFile callable runs: the File is hidden and
 * detached from its Transactions, its row and stored bytes survive, and
 * restore_file undoes it. No argument reaches a Purge; this surface has none.
 * A FiBuKI-generated invoice document is refused, naming the invoice.
 */
export async function deleteFile(userId: string, args: Record<string, unknown>) {
  const fileId = args.fileId as string;
  if (!fileId) throw new Error("fileId is required");
  if (args.confirm !== true) {
    throw new Error(
      "Must set confirm: true to delete a file. The delete is reversible with restore_file, " +
        "but it detaches the file from every transaction it is connected to."
    );
  }

  const fileSnap = await db.collection("files").doc(fileId).get();
  const fileData = fileSnap.data();
  if (!fileSnap.exists || !fileData || fileData.userId !== userId) {
    throw new Error("File not found");
  }

  const refusal = await generatedInvoiceRefusal(db, userId, fileData);
  if (refusal) throw new Error(refusal);

  if (fileData.deletedAt) {
    return { success: true, fileId, alreadyDeleted: true, reversible: true };
  }

  const { performDeleteFile } = await import("../files/deleteFile");
  const result = await performDeleteFile(db, userId, fileId, fileData, { actor: "ai", summary: "Deleted by the assistant" });

  const summarize = (t: (typeof result.detachedTransactions)[number]) => ({
    transactionId: t.transactionId,
    date: toLocalDate(t.date as Parameters<typeof toLocalDate>[0]),
    amount: t.amount,
    currency: t.currency,
    name: t.name,
    partner: t.partner,
  });

  return {
    success: true,
    fileId,
    fileName: fileData.fileName ?? null,
    reversible: true,
    reopenedTransactions: result.detachedTransactions.filter((t) => !t.isComplete).map(summarize),
    stillCompleteTransactions: result.detachedTransactions
      .filter((t) => t.isComplete)
      .map(summarize),
  };
}

/**
 * Restore a deleted File (#267). Its previous Transaction attachments are not
 * recreated; reconnect with connect_file_to_transaction where they still apply.
 */
export async function restoreFile(userId: string, args: Record<string, unknown>) {
  const fileId = args.fileId as string;
  if (!fileId) throw new Error("fileId is required");

  const fileSnap = await db.collection("files").doc(fileId).get();
  const fileData = fileSnap.data();
  if (!fileSnap.exists || !fileData || fileData.userId !== userId) {
    throw new Error("File not found");
  }

  const { performRestoreFile } = await import("../files/restoreFile");
  const { restored } = await performRestoreFile(db, userId, fileId, fileData);
  return { success: true, fileId, restored };
}

/**
 * Split a File into one File per invoice or Receipt (#550). The same operation
 * as the splitFile callable; a refusal comes back as its message.
 */
export async function splitFileTool(userId: string, args: Record<string, unknown>) {
  const { performSplitFile } = await import("../files/splitFile");
  return performSplitFile(db, userId, args.fileId as string, args.ranges);
}

/** "Not a bundle" (#550): the same dismissal as the dismissSplitSuggestion callable. */
export async function dismissSplitSuggestionTool(userId: string, args: Record<string, unknown>) {
  const { performDismissSplitSuggestion } = await import("../files/splitFile");
  return performDismissSplitSuggestion(db, userId, args.fileId as string);
}

export async function connectFileToTransaction(
  userId: string,
  args: Record<string, unknown>,
  caller: ToolCaller = MCP_CALLER
) {
  const { fileId, transactionId } = args;
  if (!fileId || !transactionId) {
    throw new Error("fileId and transactionId are required");
  }
  if (caller.kind === "agent") {
    if (typeof fileId !== "string" || typeof transactionId !== "string") {
      throw new Error("fileId and transactionId are required");
    }
    return connectFileAsAgent(userId, fileId, transactionId, args, caller.workerType);
  }

  // The File Connection writer (#612) owns the rules: a rejected pair does not
  // reconnect (fork #101), an over-quota Transaction refuses, a Copy holds no
  // File Connection (ADR-0010). This handler backs both
  // connect_file_to_transaction and the best-suggestion loop in
  // auto_connect_file_suggestions.
  //
  // There is no override argument on the MCP surface, and an argument named
  // like the agent's is ignored here: an external caller that means it can
  // lift the rejection first with undismiss_transaction_suggestion, which
  // leaves a record of having done so. Only the agent caller, which the server
  // sets (#665), reads `overrideDismissal`.
  const [outcome] = await connectFiles(
    db,
    userId,
    [{ fileId: fileId as string, transactionId: transactionId as string }],
    { origin: "mcp" }
  );
  if (outcome.status === "refused") {
    if (outcome.reason === "missing" || outcome.reason === "foreign") {
      throw new Error(outcome.message.startsWith("File") ? "File not found" : "Transaction not found");
    }
    throw new Error(outcome.message);
  }
  return {
    success: true,
    fileId,
    transactionId,
    ...(outcome.status === "already-connected" ? { alreadyConnected: true } : {}),
  };
}

/**
 * The chat agent's connect (#665): its checks first (agentConnectChecks.ts),
 * then the File Connection writer with Connection Origin `agent`, the
 * confidence and how the File was found. A refusal of the checks comes back
 * as the reply the model reads (PAIR_REJECTED, VALIDATION_FAILED), not thrown,
 * so the model sees its fields.
 */
async function connectFileAsAgent(
  userId: string,
  fileId: string,
  transactionId: string,
  args: Record<string, unknown>,
  workerType: string | null
) {
  const [fileSnap, txSnap] = await Promise.all([
    db.collection("files").doc(fileId).get(),
    db.collection("transactions").doc(transactionId).get(),
  ]);
  if (!fileSnap.exists || fileSnap.data()?.userId !== userId) throw new Error("File not found");
  if (!txSnap.exists || txSnap.data()?.userId !== userId) throw new Error("Transaction not found");
  const file = fileSnap.data()!;
  const tx = txSnap.data()!;

  if (tx.quotaExceeded) {
    throw new Error(
      "Cannot connect files to over-quota transactions. This transaction exceeds the plan's transaction limit."
    );
  }

  const refusal = agentConnectRefusal(fileId, transactionId, file, tx, args, workerType);
  if (refusal) return refusal;

  const [outcome] = await connectFiles(
    db,
    userId,
    [
      {
        fileId,
        transactionId,
        matchConfidence: agentConfidence(args),
        sourceInfo: agentSourceInfo(file, args),
        connectionType: "manual",
      },
    ],
    {
      origin: "agent",
      overrideRejection: args.overrideDismissal === true,
      replaceAutomated: agentMayReplaceAutomated(workerType),
    }
  );
  if (outcome.status === "refused") throw new Error(outcome.message);

  const fileName = file.fileName;
  const reassigned = outcome.status === "connected" ? outcome.reassignedConnections : 0;
  return {
    success: true,
    connectionId: outcome.connectionId,
    alreadyConnected: outcome.status === "already-connected",
    fileName,
    message:
      outcome.status === "already-connected"
        ? `File "${fileName}" was already connected to this transaction.`
        : reassigned > 0
          ? `Connected "${fileName}" and reassigned ${reassigned} previous auto match${reassigned === 1 ? "" : "es"}.`
          : `Connected "${fileName}" to transaction.`,
  };
}

export async function disconnectFileFromTransaction(userId: string, args: Record<string, unknown>) {
  const { fileId, transactionId } = args;
  if (!fileId || !transactionId) {
    throw new Error("fileId and transactionId are required");
  }

  const connSnapshot = await db
    .collection("fileConnections")
    .where("fileId", "==", fileId)
    .where("transactionId", "==", transactionId)
    .where("userId", "==", userId)
    .limit(1)
    .get();

  if (connSnapshot.empty) {
    throw new Error("Connection not found");
  }

  // The app's disconnect (#584): it reverts a Partner the connect copied
  // across. Records no Rejection: only the app's disconnect can.
  await performDisconnectFile(
    db,
    userId,
    { fileId: fileId as string, transactionId: transactionId as string },
    "ai"
  );
  return { success: true, fileId, transactionId };
}

/**
 * Flag a file as not an invoice — the tool-surface twin of the
 * markFileAsNotInvoice callable, writing the identical field set via the
 * shared builder in files/notInvoiceOps.
 *
 * Refuses while the file is still connected to a transaction. The callable has
 * no such guard because the UI shows the connection right next to the button;
 * an agent working from a list does not, and a flagged-but-connected file is a
 * transaction whose receipt has silently become a non-receipt.
 */
/**
 * Correct a file's extracted record by hand (fork #147): a Hand Correction
 * from the MCP door. The same contract as the UI's correction callable, the
 * figures and the descriptive fields alike, defined once by the File facts
 * module (#638); this owns only reading the arguments and the reply.
 */
export async function updateFileExtraction(userId: string, args: Record<string, unknown>) {
  const fileId = args.fileId as string;
  if (!fileId) {
    throw new Error("fileId is required");
  }

  // Read the keys off `args` rather than spreading it: a caller passing an
  // unknown key must not reach the update, and "absent" has to stay distinct
  // from "null" all the way down.
  const correction: FileExtractionCorrection = {};
  for (const key of CORRECTABLE_FIELDS) {
    if (args[key] !== undefined) {
      (correction as Record<string, unknown>)[key] = args[key];
    }
  }
  const details: ExtractedDetails = {};
  for (const key of Object.keys(DESCRIPTIVE_FIELDS)) {
    if (args[key] !== undefined) {
      (details as Record<string, unknown>)[key] = args[key];
    }
  }

  // `tipNotPrinted` is not a correctable field and deliberately not one
  // (#310): it states how to read the tip in this call, so it is never
  // recorded as hand-corrected. What it decided is kept, as extractedTipBound.
  const result = await applyFactChange(db, {
    fileId,
    userId,
    change: {
      origin: "mcp-correction",
      correction,
      details,
      tipNotPrinted: args.tipNotPrinted as boolean | undefined,
    },
  });

  if (result.refused) {
    throw new Error(result.message);
  }

  const after = result.after;
  console.log(`[updateFileExtraction] Corrected file ${fileId}`, {
    userId,
    changed: result.changed,
  });

  return {
    success: true,
    fileId,
    changed: result.changed,
    // The descriptive fields this call moved, by their stored names. They are
    // written but never recorded in the Hand Correction.
    detailsChanged: result.movedDetails,
    // Every field a human has ever set on this record, not only the ones this
    // call moved — this is what a re-extraction now refuses on (#184).
    correctedFields: correctedFieldsOf(after),
    file: {
      fileName: after.fileName ?? null,
      extractedAmount: after.extractedAmount ?? null,
      // #795: the currency that amount is in.
      extractedCurrency: after.extractedCurrency ?? null,
      // #217: reported beside the total precisely so a caller can see it was
      // not taken out of it.
      extractedTipAmount: after.extractedTipAmount ?? null,
      // #310: which total that tip was measured against, and what it was.
      extractedTipBound: after.extractedTipBound ?? null,
      extractedVatAmount: after.extractedVatAmount ?? null,
      extractedVatPercent: after.extractedVatPercent ?? null,
      lineItemsUnreconciled: after.lineItemsUnreconciled ?? false,
      extractedRateGroups: after.extractedRateGroups ?? null,
      extractedPartner: after.extractedPartner ?? null,
      // #638: the dates the rows state, read against the issue date, as days.
      extractedDueDate: toDateSafe(after.extractedDueDate)?.toISOString().slice(0, 10) ?? null,
      extractedDebitDate: toDateSafe(after.extractedDebitDate)?.toISOString().slice(0, 10) ?? null,
    },
  };
}

/**
 * Re-run the § 11 classifier over stored records and persist the verdict
 * (#204), then re-derive documentation state from what was just written.
 *
 * Dry run unless the caller passes dryRun exactly false — the same default as
 * rematch_assigned_partners, and for the same reason: a boolean that defaults
 * to "write" is how a whole corpus gets rewritten by a typo. The sweep itself
 * lives in documents/reclassifyStoredDocuments; this owns only the argument.
 */
export async function reclassifyDocumentsTool(userId: string, args: Record<string, unknown>) {
  if (args.dryRun !== undefined && typeof args.dryRun !== "boolean") {
    throw new Error("dryRun must be a boolean");
  }

  const { reclassifyStoredDocuments } = await import(
    "../documents/reclassifyStoredDocuments"
  );

  return reclassifyStoredDocuments(userId, {
    dryRun: args.dryRun === undefined ? true : (args.dryRun as boolean),
  });
}

export async function markFileAsNotInvoice(userId: string, args: Record<string, unknown>) {
  const fileId = args.fileId as string;
  if (!fileId) {
    throw new Error("fileId is required");
  }

  const fileRef = db.collection("files").doc(fileId);
  const fileSnap = await fileRef.get();

  if (!fileSnap.exists || fileSnap.data()?.userId !== userId) {
    throw new Error("File not found");
  }

  const fileData = fileSnap.data()!;

  const connectedTo = (fileData.transactionIds as string[] | undefined) ?? [];
  if (connectedTo.length > 0) {
    throw new Error(
      `File is connected to ${connectedTo.length} transaction(s) — disconnect it first ` +
        `(disconnect_file_from_transaction) before marking it as not an invoice`
    );
  }

  await markFileNotInvoice(db, fileId, userId, args.reason as string | undefined, "ai");

  console.log(`[markFileAsNotInvoice] Marked file ${fileId} as not invoice`, {
    userId,
    reason: (args.reason as string) || "Marked by user",
    via: "tools",
  });

  return { success: true, fileId, isNotInvoice: true };
}

/**
 * Restore a file as an invoice. Re-opens extraction, which is what recovers the
 * extracted fields that marking cleared — so the pair is reversible.
 */
export async function unmarkFileAsNotInvoice(userId: string, args: Record<string, unknown>) {
  const fileId = args.fileId as string;
  if (!fileId) {
    throw new Error("fileId is required");
  }

  const fileRef = db.collection("files").doc(fileId);
  const fileSnap = await fileRef.get();

  if (!fileSnap.exists || fileSnap.data()?.userId !== userId) {
    throw new Error("File not found");
  }

  const fileData = fileSnap.data()!;

  // Un-marking re-extracts the File, which a Hand Correction refuses (#639).
  const refused = unmarkRefusal(fileData);
  if (refused) {
    throw new Error(refused.message);
  }

  // Manual connections outrank a re-run of transaction matching.
  const manualConnections = await db
    .collection("fileConnections")
    .where("fileId", "==", fileId)
    .where("connectionType", "==", "manual")
    .get();

  await fileRef.update(buildUnmarkNotInvoiceUpdates(fileData, !manualConnections.empty));
  await queueExtractionAfterUnmark(fileId, userId);

  console.log(`[unmarkFileAsNotInvoice] Unmarked file ${fileId} as invoice`, {
    userId,
    via: "tools",
  });

  return { success: true, fileId, isNotInvoice: false };
}

/**
 * Re-run extraction on one file from the MCP surface.
 *
 * The eligibility rule, the reset and the ownership check live in
 * extraction/retryExtractionOps, shared with the retryFileExtraction callable
 * the UI drives — a file re-extracted by an agent and one re-extracted by a
 * click have to land in the same state.
 *
 * The Extraction is queued and this returns at once (#603): the agent reads
 * the File again later to see what it got.
 *
 * The refusal codes are surfaced as message prefixes, matching the
 * PAIR_REJECTED convention the connect handler uses: an agent working a list
 * needs to tell a stale id from a file that simply does not need re-extracting.
 * HAND_CORRECTED is the one a sweep meets most (#184): it names the fields a
 * person set, so the agent can decide per file instead of blanket-overriding.
 */
export async function retryFileExtractionTool(userId: string, args: Record<string, unknown>) {
  const fileId = args.fileId as string;
  if (!fileId) {
    throw new Error("fileId is required");
  }

  try {
    const result = await retryExtractionForFile(db, {
      fileId,
      userId,
      force: args.force === true,
      overwriteCorrections: args.overwriteCorrections === true,
    });

    console.log(`[retryFileExtraction] Queued re-extraction of file ${fileId}`, { userId, via: "tools" });

    return result;
  } catch (error) {
    if (error instanceof RetryExtractionError) {
      throw new Error(`${error.code}: ${error.message}`);
    }
    throw error;
  }
}

/**
 * Rule that the recipient a document names is the user after all (#229).
 *
 * The § 11 classification is stored, so lifting the block means reclassifying
 * in the same write — and a file that was excluded from matching has never had
 * its suggestions computed, so matching is re-run rather than merely re-enabled.
 */
export async function confirmFileRecipientIsUser(userId: string, args: Record<string, unknown>) {
  const fileId = args.fileId as string;
  if (!fileId) {
    throw new Error("fileId is required");
  }

  const fileRef = db.collection("files").doc(fileId);
  const fileSnap = await fileRef.get();

  if (!fileSnap.exists || fileSnap.data()?.userId !== userId) {
    throw new Error("File not found");
  }
  // The ruling decides whether the File's VAT is in the UVA: locked on a Closed File (#801).
  await assertFileNotClosed(db, userId, fileSnap.data());

  const updates = buildConfirmRecipientIsUserUpdates();
  const confirmed = { ...fileSnap.data()!, ...updates };
  Object.assign(updates, documentTypeFields(classifyFileRecord(confirmed)));

  await fileRef.update(updates);

  console.log(`[confirmFileRecipientIsUser] Confirmed recipient on file ${fileId}`, {
    userId,
    via: "tools",
  });

  // Matching was skipped while the file read as somebody else's, so there are
  // no suggestions to un-hide — they have to be computed now. Failures are
  // logged rather than thrown: the ruling itself is already stored, and the
  // trigger will pick the file up on its next update regardless.
  if (fileSnap.data()?.foreignRecipient === true) {
    try {
      await runTransactionMatching(fileId, { ...confirmed, ...updates });
    } catch (error) {
      console.error(`[confirmFileRecipientIsUser] Re-matching ${fileId} failed:`, error);
    }
  }

  return {
    success: true,
    fileId,
    recipientConfirmedAsUser: true,
    documentType: updates.documentType,
    foreignRecipient: updates.foreignRecipient,
  };
}

/** Withdraw the confirmation; the matcher's own verdict stands again. */
export async function unconfirmFileRecipientIsUser(userId: string, args: Record<string, unknown>) {
  const fileId = args.fileId as string;
  if (!fileId) {
    throw new Error("fileId is required");
  }

  const fileRef = db.collection("files").doc(fileId);
  const fileSnap = await fileRef.get();

  if (!fileSnap.exists || fileSnap.data()?.userId !== userId) {
    throw new Error("File not found");
  }
  // The ruling decides whether the File's VAT is in the UVA: locked on a Closed File (#801).
  await assertFileNotClosed(db, userId, fileSnap.data());

  const updates = buildClearRecipientConfirmationUpdates();
  Object.assign(
    updates,
    documentTypeFields(classifyFileRecord({ ...fileSnap.data()!, ...updates }))
  );

  await fileRef.update(updates);

  console.log(`[unconfirmFileRecipientIsUser] Withdrew recipient confirmation on ${fileId}`, {
    userId,
    via: "tools",
  });

  return {
    success: true,
    fileId,
    recipientConfirmedAsUser: false,
    documentType: updates.documentType,
    foreignRecipient: updates.foreignRecipient,
  };
}

/**
 * Set a File's or Transaction's Booking Accounts (#785). Every tool caller,
 * MCP client or chat agent, is an AI actor in the activity log.
 */
export async function setBookingAccountsTool(userId: string, args: Record<string, unknown>) {
  await assertTransactionIdEditable(db, userId, args.transactionId);
  return setBookingAccounts(
    db,
    userId,
    bookingAccountTarget(args),
    parseBookingAccounts(args.bookingAccounts),
    "ai"
  );
}

/**
 * Record that a document's printed VAT is not deductible Vorsteuer (#203).
 *
 * The state transition lives in `files/nonClaimableVatOps` so the rules can be
 * tested without a database; this owns ownership, the write, and the reply.
 *
 * No connection guard, unlike mark_file_as_not_invoice: a connected file is
 * exactly the case that matters here. The whole point is that the transaction
 * keeps its receipt and stops claiming the VAT on it.
 */
export async function markFileVatNotClaimable(userId: string, args: Record<string, unknown>) {
  const fileId = args.fileId as string;
  if (!fileId) {
    throw new Error("fileId is required");
  }

  const fileRef = db.collection("files").doc(fileId);
  const fileSnap = await fileRef.get();

  if (!fileSnap.exists || fileSnap.data()?.userId !== userId) {
    throw new Error("File not found");
  }

  let updates: Record<string, unknown>;
  try {
    updates = buildMarkVatNotClaimableUpdates(args.reason, args.note);
  } catch (error) {
    if (error instanceof NonClaimableVatError) {
      throw new Error(error.message);
    }
    throw error;
  }

  await fileRef.update(updates);

  console.log(`[markFileVatNotClaimable] Marked file ${fileId} non-claimable`, {
    userId,
    reason: updates.vatNotClaimableReason,
    via: "tools",
  });

  return {
    success: true,
    fileId,
    vatNotClaimableReason: updates.vatNotClaimableReason,
    vatNotClaimableNote: updates.vatNotClaimableNote,
  };
}

/** Clear the marker. The extracted figures never moved, so nothing is restored. */
export async function unmarkFileVatNotClaimable(userId: string, args: Record<string, unknown>) {
  const fileId = args.fileId as string;
  if (!fileId) {
    throw new Error("fileId is required");
  }

  const fileRef = db.collection("files").doc(fileId);
  const fileSnap = await fileRef.get();

  if (!fileSnap.exists || fileSnap.data()?.userId !== userId) {
    throw new Error("File not found");
  }

  await fileRef.update(buildClearVatNotClaimableUpdates());

  console.log(`[unmarkFileVatNotClaimable] Cleared non-claimable marker on ${fileId}`, {
    userId,
    via: "tools",
  });

  return { success: true, fileId, vatNotClaimableReason: null };
}

/**
 * Read the file, build the dismissal updates and write them in one Firestore
 * transaction. The builders rewrite whole arrays, so a plain read-then-update
 * would drop one of two rejections racing on the same file — and an agent sweep
 * is exactly the caller that issues them back to back.
 *
 * A missing file and another user's file are refused separately: an agent
 * working a list needs to tell "this id is stale" from "this id is not mine",
 * and the callable draws the same distinction.
 */
async function applyDismissalUpdate<T extends { updates: Record<string, unknown> }>(
  userId: string,
  args: Record<string, unknown>,
  build: (fileData: DismissibleFileState, transactionId: string) => T
): Promise<T & { fileId: string; transactionId: string }> {
  const fileId = args.fileId as string;
  const transactionId = args.transactionId as string;

  if (!fileId) {
    throw new Error("fileId is required");
  }
  if (!transactionId) {
    throw new Error("transactionId is required");
  }

  const fileRef = db.collection("files").doc(fileId);

  const outcome = await db.runTransaction(async (tx) => {
    const fileSnap = await tx.get(fileRef);

    if (!fileSnap.exists) {
      throw new Error("File not found");
    }
    if (fileSnap.data()?.userId !== userId) {
      throw new Error("Access denied");
    }

    const built = build(fileSnap.data() as DismissibleFileState, transactionId);
    // An undo of a pair that was never dismissed builds nothing, and Firestore
    // refuses an empty update — so there is no write at all, not even updatedAt.
    if (Object.keys(built.updates).length > 0) {
      tx.update(fileRef, built.updates);
    }
    return built;
  });

  return { ...outcome, fileId, transactionId };
}

/**
 * Reject a proposed file-to-transaction pair — the tool-surface twin of the
 * dismissTransactionSuggestion callable, writing the identical field set via
 * the shared builder in files/dismissSuggestionOps.
 *
 * Rejecting a pair that is not currently suggested succeeds and reports a null
 * confidence, so a sweep that re-runs over its own work list is a no-op rather
 * than a pile of duplicate rejection records.
 */
export async function dismissTransactionSuggestion(userId: string, args: Record<string, unknown>) {
  const reasonProblem = checkDismissalReason(args.reason);
  if (reasonProblem) {
    throw new Error(reasonProblem);
  }
  const reason = args.reason as string | undefined;

  await assertTransactionIdEditable(db, userId, args.transactionId);
  const { fileId, transactionId, dismissedConfidence, alreadyDismissed } =
    await applyDismissalUpdate(userId, args, (fileData, txId) =>
      buildDismissSuggestionUpdates(fileData, txId, reason)
    );

  console.log(`[dismissTransactionSuggestion] Dismissed suggestion for file ${fileId}`, {
    userId,
    transactionId,
    alreadyDismissed,
    via: "tools",
  });

  return { success: true, fileId, transactionId, dismissedConfidence };
}

/**
 * Undo a rejection — the tool-surface twin of the undismissTransactionSuggestion
 * callable, writing the identical field set via the shared builder.
 *
 * Clears the blacklist so transaction matching may propose the pair again; it
 * does not put the suggestion back, because the match sources that justified it
 * were not kept. The rejection itself stays on the file as history.
 */
export async function undismissTransactionSuggestion(
  userId: string,
  args: Record<string, unknown>
) {
  await assertTransactionIdEditable(db, userId, args.transactionId);
  const { fileId, transactionId, wasDismissed } = await applyDismissalUpdate(
    userId,
    args,
    buildUndismissSuggestionUpdates
  );

  console.log(`[undismissTransactionSuggestion] Restored suggestion for file ${fileId}`, {
    userId,
    transactionId,
    wasDismissed,
    via: "tools",
  });

  return { success: true, fileId, transactionId, wasDismissed };
}

export async function autoConnectFileSuggestions(userId: string, args: Record<string, unknown>) {
  const minConfidence = (args.minConfidence as number) || 89;
  const fileId = args.fileId as string | undefined;

  let files: Record<string, unknown>[];

  if (fileId) {
    const doc = await db.collection("files").doc(fileId).get();
    if (!doc.exists || doc.data()?.userId !== userId) {
      throw new Error("File not found");
    }
    files = [{ id: doc.id, ...doc.data() }];
  } else {
    const snapshot = await db
      .collection("files")
      .where("userId", "==", userId)
      .where("transactionMatchComplete", "==", true)
      .get();

    const copies = await liveCopyIds(
      db,
      snapshot.docs.map((doc) => ({ id: doc.id, data: doc.data() }))
    );
    files = snapshot.docs
      .map((doc) => ({ id: doc.id, ...doc.data() }))
      .filter(
        (f: Record<string, unknown>) =>
          !f.deletedAt &&
          !f.isNotInvoice &&
          !copies.has(f.id as string) &&
          (!(f.transactionIds as string[]) || (f.transactionIds as string[]).length === 0) &&
          (f.transactionSuggestions as Array<{ confidence: number }>)?.some(
            (s) => s.confidence >= minConfidence
          )
      );
  }

  const result = { connected: 0, skipped: 0, connections: [] as Record<string, unknown>[] };

  for (const file of files) {
    if ((file.transactionIds as string[])?.length > 0) {
      result.skipped++;
      continue;
    }

    const suggestions = file.transactionSuggestions as Array<{
      transactionId: string;
      confidence: number;
    }>;
    const bestSuggestion = suggestions
      ?.filter((s) => s.confidence >= minConfidence)
      .sort((a, b) => b.confidence - a.confidence)[0];

    if (!bestSuggestion) {
      result.skipped++;
      continue;
    }

    try {
      await connectFileToTransaction(userId, {
        fileId: file.id,
        transactionId: bestSuggestion.transactionId,
      });
      result.connected++;
      result.connections.push({
        fileId: file.id,
        transactionId: bestSuggestion.transactionId,
        confidence: bestSuggestion.confidence,
      });
    } catch {
      result.skipped++;
    }
  }

  return result;
}

// ============================================================================
// Categories
// ============================================================================

export async function listNoReceiptCategories(userId: string) {
  const snapshot = await db
    .collection("noReceiptCategories")
    .where("userId", "==", userId)
    .where("isActive", "==", true)
    .orderBy("name", "asc")
    .get();

  // A money-in-only category (#883) says so: it refuses a money-out line.
  return snapshot.docs.map((doc) => {
    const direction = getCategoryTemplate(doc.data().templateId)?.direction;
    return { id: doc.id, ...doc.data(), ...(direction ? { direction } : {}) };
  });
}

export async function assignNoReceiptCategory(userId: string, args: Record<string, unknown>) {
  const { transactionId, categoryId } = args;
  if (!transactionId || !categoryId) {
    throw new Error("transactionId and categoryId are required");
  }

  // #164: delegates to the same writer the web path's callable uses, so an
  // MCP assignment also teaches the category matcher via matchedPartnerIds.
  const result = await assignNoReceiptCategoryToTransaction(db, userId, {
    transactionId: transactionId as string,
    categoryId: categoryId as string,
    matchedBy: "manual",
    actor: "ai",
  });

  return {
    success: true,
    transactionId: result.transactionId,
    categoryId: result.categoryId,
    categoryName: result.categoryName,
  };
}

export async function removeNoReceiptCategory(userId: string, transactionId: string) {
  if (!transactionId) throw new Error("transactionId is required");

  const txDoc = await db.collection("transactions").doc(transactionId).get();
  await assertTransactionIdEditable(db, userId, transactionId);
  if (!txDoc.exists || txDoc.data()?.userId !== userId) {
    throw new Error("Transaction not found");
  }
  if (!txDoc.data()!.noReceiptCategoryId) {
    throw new Error("Transaction has no category assigned");
  }

  // One writer with the web's removal (#794, #630): the same fields, log, count
  // and what the removal teaches.
  const result = await removeNoReceiptCategoryFromTransaction(db, userId, transactionId, "ai");
  return { success: true, transactionId, isComplete: result.isComplete };
}

// ============================================================================
// Partners
// ============================================================================

/**
 * List the user's identity entities (personalEntity + companies[]). These
 * are the parties an invoice can be issued FROM. Returned in a flat array
 * with `type: "person" | "company"` so MCP callers can pick an entityId
 * to pass as `issuerEntityId` in update_invoice.
 */
export async function listIdentityEntities(userId: string) {
  const snap = await db.doc(`users/${userId}/settings/userData`).get();
  if (!snap.exists) return { entities: [] };
  const data = snap.data() || {};
  const entities: Array<Record<string, unknown>> = [];
  if (data.personalEntity && data.personalEntity.id) {
    entities.push({ ...data.personalEntity, type: "person" });
  }
  if (Array.isArray(data.companies)) {
    for (const c of data.companies) {
      if (c && c.id) entities.push({ ...c, type: "company" });
    }
  }
  return { entities };
}

/**
 * Patch an existing identity entity (personalEntity or one of companies[]), and
 * create the personal entity or a company for someone who has none yet. Both
 * write through the business identity module (#632), the same writer as the
 * settings screen, so one input stores one identity whichever way it came in.
 * Writing the document is what makes FiBuKI create the identity Partner and tell
 * the user's own issued invoices from the ones they receive.
 */
export async function updateIdentityEntity(userId: string, args: Record<string, unknown>) {
  return updateIdentityEntityInModule(db, userId, args);
}

export async function createIdentityEntity(userId: string, args: Record<string, unknown>) {
  return createIdentityEntityInModule(db, userId, args);
}

/**
 * Where the user is in onboarding. Records any step the user's data has completed
 * since the last look (the same rules the web app uses), so a tool call and a page
 * load always agree. `origin` is only used the first time, when it creates the record.
 */
export async function getOnboardingStatus(userId: string, args: Record<string, unknown>) {
  const origin = isOnboardingOrigin(args.origin) ? args.origin : "api";
  return toStatus(await syncOnboarding(db, userId, origin));
}

export async function skipOnboardingStep(userId: string, args: Record<string, unknown>) {
  if (!isOnboardingStep(args.step)) throw new Error("step is not an onboarding step");
  return toStatus(await updateOnboarding(db, userId, { action: "skip_step", step: args.step }));
}

/**
 * One page of the user's partners, by name.
 *
 * The read is bounded (#116): every filter Firestore can apply — the owner and
 * the active flag — is already in the query, and the ordering is a stored
 * field, so the page limit belongs in the query too. This used to read the
 * whole active collection on every call and slice to 100 afterwards, which is
 * the entire partner list of the account for a tool that was asked for fifty
 * of them, and left everything past the hundredth name unreachable.
 *
 * `search` is a substring match Firestore cannot push down, so when it is set
 * the read overfetches and filters in memory, exactly as `list_transactions`
 * does. The cursor is the last document actually CONSUMED, so a page that the
 * search filters away entirely still hands back a position to resume from.
 */
export async function listPartners(userId: string, args: Record<string, unknown>) {
  let query: FirebaseFirestore.Query = db
    .collection("partners")
    .where("userId", "==", userId)
    .where("isActive", "==", true)
    .orderBy("name", "asc");

  // Cursor pagination: cursor is the last document id from the previous page.
  query = await startAfterCursor(query, "partners", userId, args.cursor);

  const requestedLimit = Math.min(Math.max((args.limit as number) || 50, 1), 500);
  const search = (args.search as string | undefined)?.toLowerCase();
  const fetchLimit = search ? Math.min(requestedLimit * 5, 1000) : requestedLimit;
  query = query.limit(fetchLimit);

  const snapshot = await query.get();

  const scanned = snapshot.docs.map((doc) => {
    const data = doc.data();
    return {
      id: doc.id,
      name: data.name,
      aliases: data.aliases || [],
      vatId: data.vatId || null,
      ibans: data.ibans || [],
      website: data.website || null,
      country: data.country || null,
      defaultCategoryId: data.defaultCategoryId || null,
      billingCycle: toApiBillingCycle(data.billingCycle),
    };
  });

  const partners = search
    ? scanned.filter(
        (p) =>
          p.name?.toLowerCase().includes(search) ||
          p.aliases?.some((a: string) => a.toLowerCase().includes(search)) ||
          (p.vatId as string | null)?.toLowerCase().includes(search)
      )
    : scanned;

  const page = partners.slice(0, requestedLimit);
  const truncated = partners.length > requestedLimit;
  const hasMore = truncated || scanned.length === fetchLimit;

  const nextCursor = !hasMore
    ? null
    : truncated
      ? page[page.length - 1].id
      : (scanned[scanned.length - 1]?.id ?? null);

  return { partners: page, nextCursor, count: page.length };
}

export async function getPartner(userId: string, partnerId: string) {
  if (!partnerId) throw new Error("partnerId is required");

  const doc = await db.collection("partners").doc(partnerId).get();
  if (!doc.exists || doc.data()?.userId !== userId) {
    throw new Error("Partner not found");
  }
  const data = doc.data()!;
  // A Merged Partner reads back as itself, never as a silent redirect, and
  // names its survivor so a caller holding the stale id can update (#264).
  let survivor: { id: string; name: string | null } | undefined;
  if (data.mergedInto) {
    const survivorDoc = await db.collection("partners").doc(data.mergedInto as string).get();
    survivor = {
      id: data.mergedInto as string,
      name: survivorDoc.exists ? ((survivorDoc.data()?.name as string) ?? null) : null,
    };
  }
  // The stored cycle carries Timestamps, which do not survive JSON — the
  // billing cycle goes out in the same shape both partner tools return.
  return {
    id: doc.id,
    ...data,
    billingCycle: toApiBillingCycle(data.billingCycle),
    ...(survivor ? { survivor } : {}),
  };
}

export async function createPartner(userId: string, args: Record<string, unknown>) {
  const { createUserPartnerInternal } = await import("../partners/createUserPartner");
  return createUserPartnerInternal(db, userId, {
    name: args.name as string,
    aliases: args.aliases as string[] | undefined,
    vatId: args.vatId as string | undefined,
    ibans: args.ibans as string[] | undefined,
    website: args.website as string | undefined,
    country: args.country as string | undefined,
  });
}

// ============================================================================
// Partner billing cycle (#167)
// ============================================================================

const DOCUMENT_EXPECTATIONS: BillingDocumentExpectation[] = [
  "invoice",
  "no-receipt-category",
  "nothing",
];

/** A partner's stored billing cycle, one entry per recurrence in each half. */
interface StoredBillingCycle {
  learned?: Array<DerivedBillingCycle & { learnedAt?: unknown }>;
  declared?: DeclaredCycleInput[];
  effective?: ResolvedEffectiveCycle[];
}

function readStoredBillingCycle(raw: unknown): StoredBillingCycle {
  if (!raw || typeof raw !== "object") return {};
  const cycle = raw as StoredBillingCycle;
  return {
    learned: Array.isArray(cycle.learned) ? cycle.learned : [],
    declared: Array.isArray(cycle.declared) ? cycle.declared : [],
    effective: Array.isArray(cycle.effective) ? cycle.effective : [],
  };
}

/**
 * The billing cycle as the tools return it: the effective view plus the two
 * halves it was resolved from. Null for a partner that does not bill on a
 * schedule, so a client can test the field rather than an empty hull.
 */
function toApiBillingCycle(raw: unknown): Record<string, unknown> | null {
  const { learned = [], declared = [], effective = [] } = readStoredBillingCycle(raw);
  if (learned.length === 0 && declared.length === 0 && effective.length === 0) return null;

  return {
    effective,
    // learnedAt is an instant, not a calendar day: ISO, not YYYY-MM-DD.
    learned: learned.map((cycle) => ({
      ...cycle,
      learnedAt: toIsoInstant(cycle.learnedAt),
    })),
    declared,
  };
}

function toIsoInstant(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) return isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === "object" && typeof (value as Timestamp).toDate === "function") {
    const date = (value as Timestamp).toDate();
    return isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === "string") return value;
  return null;
}

/**
 * Declare, change or clear the declared half of a partner's billing cycle.
 *
 * The learned half is never written here — a re-learn and a declaration are
 * two independent lanes over one field, and the effective view is re-resolved
 * from both by the same pure function the learner uses. `declared: null`
 * drops every declaration; with nothing learned to fall back on the field
 * goes entirely rather than lingering as an empty hull.
 */
export async function setPartnerBillingCycle(userId: string, args: Record<string, unknown>) {
  const { partnerId } = args;
  if (!partnerId) throw new Error("partnerId is required");
  if (!("declared" in args)) {
    throw new Error("declared is required (pass null to clear the declared cycle)");
  }

  const partnerRef = db.collection("partners").doc(partnerId as string);
  const partnerSnap = await partnerRef.get();
  if (!partnerSnap.exists || partnerSnap.data()?.userId !== userId) {
    throw new Error("Partner not found");
  }

  const declared = args.declared === null ? [] : parseDeclaredCycles(args.declared);
  const { learned = [] } = readStoredBillingCycle(partnerSnap.data()!.billingCycle);
  const effective = resolveEffectiveCycles(learned, declared);

  if (declared.length === 0 && learned.length === 0) {
    await partnerRef.update({
      billingCycle: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { success: true, partnerId, billingCycle: null };
  }

  // Written whole rather than by dotted path: clearing has to remove the
  // declared half, and a field-path delete cannot run in the same update as
  // the effective view it changes.
  const billingCycle = {
    ...(learned.length > 0 ? { learned } : {}),
    ...(declared.length > 0 ? { declared } : {}),
    effective,
  };
  await partnerRef.update({ billingCycle, updatedAt: FieldValue.serverTimestamp() });

  return { success: true, partnerId, billingCycle: toApiBillingCycle(billingCycle) };
}

/** One declared recurrence, or an array of them (one per amount band). */
function parseDeclaredCycles(raw: unknown): DeclaredCycleInput[] {
  const entries = Array.isArray(raw) ? raw : [raw];
  if (entries.length === 0) return [];

  const declared = entries.map(parseDeclaredCycle);

  // Resolution matches a declaration to a learned recurrence by its band, so
  // two declarations that cannot be told apart would fold onto one another.
  const bands = declared.map((d) => d.amountBand ?? null);
  if (new Set(bands).size !== bands.length) {
    throw new Error("each declared recurrence needs its own amountBand");
  }

  return declared;
}

function parseDeclaredCycle(raw: unknown): DeclaredCycleInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("declared must be an object, an array of objects, or null");
  }
  const input = raw as Record<string, unknown>;

  const cadence = input.cadence as BillingCadence | undefined;
  if (cadence !== undefined && !(cadence in CADENCE_DAYS)) {
    throw new Error(
      `declared.cadence must be one of: ${Object.keys(CADENCE_DAYS).join(", ")} ` +
      "(or give declared.frequencyDays instead)"
    );
  }

  const frequencyDays = requireDays(input, cadence);
  const expectedAmountMin = optionalCents(input.expectedAmountMin, "declared.expectedAmountMin");
  const expectedAmountMax = optionalCents(input.expectedAmountMax, "declared.expectedAmountMax");
  if (
    expectedAmountMin !== undefined &&
    expectedAmountMax !== undefined &&
    expectedAmountMin > expectedAmountMax
  ) {
    throw new Error("declared.expectedAmountMin must not exceed declared.expectedAmountMax");
  }

  let amountBand = optionalCents(input.amountBand, "declared.amountBand");
  // A band given as a range still needs its nominal amount: that is what a
  // declaration is matched to a learned recurrence by.
  if (amountBand === undefined && expectedAmountMin !== undefined && expectedAmountMax !== undefined) {
    amountBand = Math.round(((expectedAmountMin + expectedAmountMax) / 2) * 100) / 100;
  }

  const expectation = (input.documentExpectation ?? "invoice") as BillingDocumentExpectation;
  if (!DOCUMENT_EXPECTATIONS.includes(expectation)) {
    throw new Error(
      `declared.documentExpectation must be one of: ${DOCUMENT_EXPECTATIONS.join(", ")}`
    );
  }

  let currency: string | undefined;
  if (input.currency !== undefined && input.currency !== null) {
    if (typeof input.currency !== "string" || !/^[A-Za-z]{3}$/.test(input.currency)) {
      throw new Error("declared.currency must be a three-letter code, e.g. EUR");
    }
    currency = input.currency.toUpperCase();
  }

  // Spread conditionally: Firestore rejects an undefined value outright.
  return {
    frequencyDays,
    ...(amountBand !== undefined ? { amountBand } : {}),
    ...(expectedAmountMin !== undefined ? { expectedAmountMin } : {}),
    ...(expectedAmountMax !== undefined ? { expectedAmountMax } : {}),
    ...(currency !== undefined ? { currency } : {}),
    documentExpectation: expectation,
  };
}

function requireDays(input: Record<string, unknown>, cadence: BillingCadence | undefined): number {
  const named = cadence !== undefined ? CADENCE_DAYS[cadence] : undefined;
  const given = input.frequencyDays;

  if (given !== undefined && given !== null) {
    if (typeof given !== "number" || !Number.isFinite(given) || given <= 0) {
      throw new Error("declared.frequencyDays must be a positive number of days");
    }
    if (named !== undefined && Math.round(given) !== named) {
      throw new Error(
        `declared.cadence "${cadence}" is ${named} days — drop declared.frequencyDays or give ${named}`
      );
    }
    return Math.round(given);
  }

  if (named === undefined) {
    throw new Error("declared needs either a cadence or frequencyDays");
  }
  return named;
}

function optionalCents(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${field} must be a non-negative amount in cents`);
  }
  return value;
}

/**
 * Every partner that bills on a schedule, with what a subscription view needs
 * to render without a second call per partner: the cycle, the last charge
 * seen, the next expected window and the document coverage of its charges.
 *
 * **This response shape is a contract** — yazzbert/homelab#134 renders from it
 * directly. Keep it stable.
 *
 * "Recurring" is an effective cycle, declared or learned, which lives in a
 * nested array Firestore cannot filter on. So unlike `list_partners`, which
 * pages inside the query, this one reads every active partner and filters
 * here, and its cursor is a position in that scan rather than a document to
 * resume after. Only the page's partners cost a transaction query.
 */
export async function listRecurringPartners(userId: string, args: Record<string, unknown>) {
  const dateTo = (args.dateTo as string | undefined) ?? new Date().toISOString().slice(0, 10);
  const rangeEnd = dayEndExclusiveUtc(dateTo);
  if (!rangeEnd) {
    throw new Error(`dateTo must be a calendar day as YYYY-MM-DD, got "${args.dateTo}"`);
  }
  const dateFrom = (args.dateFrom as string | undefined) ?? defaultCoverageStart(dateTo);
  const rangeStart = dayStartUtc(dateFrom);
  if (!rangeStart) {
    throw new Error(`dateFrom must be a calendar day as YYYY-MM-DD, got "${args.dateFrom}"`);
  }

  const snapshot = await db
    .collection("partners")
    .where("userId", "==", userId)
    .where("isActive", "==", true)
    .orderBy("name", "asc")
    .get();

  const recurring = snapshot.docs
    .map((doc) => ({ id: doc.id, data: doc.data(), cycle: readStoredBillingCycle(doc.data().billingCycle) }))
    .filter((partner) => (partner.cycle.effective?.length ?? 0) > 0);

  // The cursor is the last partner id of the previous page; an unknown one
  // starts from the beginning, as it does in the transaction listings.
  const cursorIndex = args.cursor
    ? recurring.findIndex((partner) => partner.id === (args.cursor as string))
    : -1;
  const start = cursorIndex >= 0 ? cursorIndex + 1 : 0;
  const limit = Math.min(Math.max((args.limit as number) || 25, 1), 100);
  const page = recurring.slice(start, start + limit);

  const partners = [];
  for (const partner of page) {
    partners.push(
      await buildRecurringPartner(
        userId,
        partner.id,
        partner.data,
        partner.cycle,
        rangeStart,
        rangeEnd
      )
    );
  }

  return {
    partners,
    nextCursor: start + page.length < recurring.length ? page[page.length - 1].id : null,
    count: partners.length,
    dateFrom,
    dateTo,
  };
}

/** Default coverage window: wide enough that a yearly charge is seen once. */
function defaultCoverageStart(dateTo: string): string {
  const end = dayStartUtc(dateTo) ?? new Date();
  const from = new Date(end);
  from.setUTCMonth(from.getUTCMonth() - DEFAULT_COVERAGE_MONTHS);
  return from.toISOString().slice(0, 10);
}

/** One charge of a recurring partner, as read off the transaction. */
interface RecurringCharge {
  id: string;
  date: Date;
  /** Signed, in the account's currency — the amount the bands were learned on. */
  amount: number;
  currency: string;
  hasFile: boolean;
  hasCategory: boolean;
  noReceiptCategoryId: string | null;
  /** What the bank says it actually charged, before settling (#112). */
  billed: { amount: number; currency: string } | null;
}

async function buildRecurringPartner(
  userId: string,
  partnerId: string,
  data: Record<string, unknown>,
  cycle: StoredBillingCycle,
  rangeStart: Date,
  rangeEnd: Date
) {
  // partnerId only — never bankPartnerId: the card descriptor's partner is
  // not the supplier whose cycle this is.
  const snapshot = await db
    .collection("transactions")
    .where("userId", "==", userId)
    .where("partnerId", "==", partnerId)
    .where("date", "<", Timestamp.fromDate(rangeEnd))
    .orderBy("date", "desc")
    .limit(CHARGE_SCAN_LIMIT)
    .get();

  const charges = snapshot.docs
    .map((doc) => toRecurringCharge(doc.id, doc.data()))
    .filter((charge): charge is RecurringCharge => charge !== null)
    .sort((a, b) => b.date.getTime() - a.date.getTime());

  const effective = cycle.effective ?? [];
  const primary = effective[0];
  // Which recurrence a charge belongs to is the same band selection the
  // matcher makes, on the same amount the bands were learned from. A charge
  // that belongs to no band — a one-off payment to a recurring vendor — is
  // counted for the partner but is nobody's recurrence, so it can't push a
  // stray amount into the weekly band's last charge.
  const bandOf = (charge: RecurringCharge) =>
    selectEffectiveCycleForAmount(effective, charge.amount);
  const expectationOf = (charge: RecurringCharge) => bandOf(charge) ?? primary;
  const inRange = charges.filter((charge) => charge.date.getTime() >= rangeStart.getTime());
  const lastCharge = charges[0] ?? null;

  return {
    partnerId,
    name: data.name ?? null,
    // The vendor's own site is where a missing invoice gets downloaded from.
    website: data.website ?? null,
    billingCycle: toApiBillingCycle(data.billingCycle),
    lastCharge: lastCharge ? toApiCharge(lastCharge) : null,
    nextExpected: toApiWindow(
      nextExpectedCharge(lastCharge?.date ?? null, lastCharge ? expectationOf(lastCharge) : primary)
    ),
    coverage: summarizeChargeCoverage(
      inRange.map((charge) => toDocumentation(charge, expectationOf(charge)))
    ),
    recurrences: effective.map((band) => {
      const ofBand = (charge: RecurringCharge) => bandOf(charge) === band;
      const last = charges.find(ofBand) ?? null;
      return {
        amountBand: band.amountBand ?? null,
        source: band.source,
        frequencyDays: band.frequencyDays,
        frequencyConfidence: band.frequencyConfidence ?? null,
        typicalDayOfMonth: band.typicalDayOfMonth ?? null,
        documentExpectation: band.documentExpectation ?? "invoice",
        lastCharge: last ? toApiCharge(last) : null,
        nextExpected: toApiWindow(nextExpectedCharge(last?.date ?? null, band)),
        coverage: summarizeChargeCoverage(
          inRange.filter(ofBand).map((charge) => toDocumentation(charge, band))
        ),
      };
    }),
  };
}

function toRecurringCharge(id: string, data: Record<string, unknown>): RecurringCharge | null {
  const date = data.date instanceof Date
    ? data.date
    : typeof (data.date as Timestamp | undefined)?.toDate === "function"
      ? (data.date as Timestamp).toDate()
      : null;
  if (!date || isNaN(date.getTime())) return null;

  const original = readBankOriginalAmount(
    (data._original as { rawRow?: Record<string, string> } | undefined)?.rawRow
  );

  return {
    id,
    date,
    amount: typeof data.amount === "number" ? data.amount : 0,
    currency: (data.currency as string) || "EUR",
    hasFile: ((data.fileIds as string[] | undefined) ?? []).length > 0,
    hasCategory: !!data.noReceiptCategoryId,
    noReceiptCategoryId: (data.noReceiptCategoryId as string | undefined) ?? null,
    billed: original ? { amount: original.amount, currency: original.currency } : null,
  };
}

function toDocumentation(
  charge: RecurringCharge,
  band: ResolvedEffectiveCycle | undefined
): ChargeDocumentation {
  return {
    hasFile: charge.hasFile,
    hasCategory: charge.hasCategory,
    documentExpectation: band?.documentExpectation,
  };
}

/**
 * A charge, in the currency it was billed in and in EUR.
 *
 * The bank books in the account's currency; what the vendor actually charged
 * is the bank's own stated original (#112), which is why nothing here
 * converts. Both figures are ABSOLUTE cents — unlike the signed amounts
 * `list_transactions` returns, a charge is a charge whichever way it was
 * booked. `amountEur` is null when the account is not in EUR: no rate is
 * stored to convert with, and a guess would end up in a run-rate.
 */
function toApiCharge(charge: RecurringCharge) {
  return {
    transactionId: charge.id,
    date: toLocalDate(charge.date),
    amount: charge.billed ? charge.billed.amount : Math.abs(charge.amount),
    currency: charge.billed ? charge.billed.currency : charge.currency,
    amountEur: charge.currency.toUpperCase() === "EUR" ? Math.abs(charge.amount) : null,
    hasFile: charge.hasFile,
    hasCategory: charge.hasCategory,
    noReceiptCategoryId: charge.noReceiptCategoryId,
  };
}

function toApiWindow(window: ExpectedChargeWindow | null) {
  if (!window) return null;
  return {
    expectedAt: toLocalDate(window.expectedAt),
    from: toLocalDate(window.from),
    to: toLocalDate(window.to),
    varianceDays: window.varianceDays,
  };
}

/**
 * Assign a Partner to a Transaction through the assignment the callable runs
 * (#665), so MCP and the chat agent share one implementation of the write. The
 * agent's assignment is recorded as `ai`: refused for a Partner the User
 * removed from this Transaction before, learned from, shown in the re-match
 * review. An external client's is recorded as `api` (see PartnerMatchedBy).
 * Replacing another Partner relearns that one. A Merged Partner is refused
 * naming its survivor.
 */
export async function assignPartnerToTx(
  userId: string,
  args: Record<string, unknown>,
  caller: ToolCaller = MCP_CALLER
) {
  const { transactionId, partnerId } = args;
  if (!transactionId) throw new Error("transactionId is required");
  if (!partnerId) throw new Error("partnerId is required");

  // Ownership first: another User's record reads as missing, not as denied.
  const txDoc = await db.collection("transactions").doc(transactionId as string).get();
  if (!txDoc.exists || txDoc.data()?.userId !== userId) {
    throw new Error("Transaction not found");
  }
  await loadWritablePartner(userId, partnerId as string);

  const { assignPartnerToTransactionInternal } = await import("../partners/assignPartnerToTransaction");
  await assignPartnerToTransactionInternal(
    { db, userId },
    {
      transactionId: transactionId as string,
      partnerId: partnerId as string,
      partnerType: "user",
      matchedBy: caller.kind === "agent" ? "ai" : "api",
    }
  );

  return { success: true, transactionId, partnerId };
}

export async function removePartnerFromTx(userId: string, args: Record<string, unknown>) {
  const { transactionId } = args;
  if (!transactionId) throw new Error("transactionId is required");

  const txDoc = await db.collection("transactions").doc(transactionId as string).get();
  await assertTransactionIdEditable(db, userId, transactionId);
  if (!txDoc.exists || txDoc.data()?.userId !== userId) {
    throw new Error("Transaction not found");
  }

  const txData = txDoc.data()!;
  const previousPartnerId = txData.partnerId;

  // Look up partner name for activity log
  let partnerName: string | null = null;
  if (previousPartnerId) {
    try {
      const pSnap = await db.collection("partners").doc(previousPartnerId).get();
      partnerName = pSnap.data()?.name || null;
    } catch { /* best effort */ }
  }

  const now = FieldValue.serverTimestamp();
  await db.collection("transactions").doc(transactionId as string).update({
    ...CLEAR_TX_PROVENANCE,
    partnerId: null,
    partnerType: null,
    partnerMatchedBy: null,
    partnerMatchConfidence: null,
    updatedAt: now,
    automationHistory: FieldValue.arrayUnion({
      type: "partner_removed",
      ranAt: Timestamp.now(),
      status: "completed",
      actor: "ai",
      level: "outcome",
      partnerName: partnerName || previousPartnerId || null,
      forPartnerId: previousPartnerId || null,
      summary: `Partner "${partnerName || previousPartnerId}" removed by the assistant`,
    }),
  });

  return { success: true, transactionId };
}

// ============================================================================
// Partner on a File, Partner edit, Partner Merge (#213, #264)
// ============================================================================

/**
 * A Partner id an agent may write onto a record: owned and not merged away.
 * A Merged Partner is refused naming its survivor, so a caller holding a stale
 * id corrects itself once instead of attaching records to a tombstone nothing
 * lists (ADR-0005).
 */
async function loadWritablePartner(userId: string, partnerId: string) {
  const partnerDoc = await db.collection("partners").doc(partnerId).get();
  if (!partnerDoc.exists || partnerDoc.data()?.userId !== userId) {
    throw new Error("Partner not found");
  }
  const mergedInto = partnerDoc.data()!.mergedInto as string | undefined;
  if (mergedInto) {
    throw new Error(
      `Partner ${partnerId} is a Merged Partner (merged into ${mergedInto}); use ${mergedInto} instead`
    );
  }
  return partnerDoc;
}

/**
 * Attach a Partner to a File through the shared server path the UI uses
 * (`files/filePartner.ts`, #627): `partnerMatchedBy: "manual"`, confidence
 * 100, and the File cleared from the Partner's `manualFileRemovals` if a
 * person had pulled it off earlier. The File write goes through the
 * `updateFile` contract, which also cancels running partner workers for it.
 *
 * Alias learning is not done here. `matchFilePartner` learns the File's
 * extracted name on any manual assignment, and refuses the name the
 * Extraction recorded as the Invoicing Agent (`learnPartnerAlias`, #156,
 * #265), so this path inherits that guard rather than re-deciding it.
 *
 * The chat agent's assignment is not a person's (#665): it is recorded as
 * `ai`, keeps the File's stored confidence, leaves the Partner's removal list
 * alone and teaches no alias, as the chat's assignment always has.
 */
export async function assignPartnerToFileTool(
  userId: string,
  args: Record<string, unknown>,
  caller: ToolCaller = MCP_CALLER
) {
  const fileId = args.fileId as string;
  const partnerId = args.partnerId as string;
  if (!fileId) throw new Error("fileId is required");
  if (!partnerId) throw new Error("partnerId is required");

  const byAgent = caller.kind === "agent";
  const { assignPartnerToFile } = await import("../files/filePartner");
  const result = await assignPartnerToFile(db, userId, {
    fileId,
    partnerId,
    partnerType: "user",
    ...(byAgent ? { matchedBy: "ai" as const } : { matchedBy: "manual" as const, confidence: 100 }),
    actor: "ai",
  });

  return { success: true, ...result };
}

/**
 * Detach a File's Partner through the shared server path the UI uses
 * (`files/filePartner.ts`, #627). A system-recommended assignment (`auto` or
 * `suggestion`) is recorded on the Partner's `manualFileRemovals`, so the
 * matcher learns the pair was wrong; a manual one is simply cleared.
 */
export async function removePartnerFromFileTool(userId: string, args: Record<string, unknown>) {
  const fileId = args.fileId as string;
  if (!fileId) throw new Error("fileId is required");

  const { removePartnerFromFile } = await import("../files/filePartner");
  const result = await removePartnerFromFile(db, userId, fileId, "ai");
  return { success: true, ...result };
}

/** The fields `update_partner` writes: `create_partner`'s set, nothing else. */
const UPDATE_PARTNER_FIELDS = ["name", "aliases", "vatId", "ibans", "website", "country"] as const;

/**
 * Edit a Partner through `updateUserPartnerInternal`, the Partners page's own
 * edit. `aliases` and `ibans` replace the stored arrays wholesale: an agent
 * reads them with get_partner or list_partners, changes them, writes them back.
 * A VAT ID is checked against VIES and the reply carries `vatIdCheck`; VIES
 * fills the name only for a Partner that has none.
 */
export async function updatePartnerTool(userId: string, args: Record<string, unknown>) {
  const partnerId = args.partnerId as string;
  if (!partnerId) throw new Error("partnerId is required");

  const data: Record<string, unknown> = {};
  for (const field of UPDATE_PARTNER_FIELDS) {
    if (args[field] !== undefined) data[field] = args[field];
  }
  if (Object.keys(data).length === 0) {
    throw new Error(`Nothing to update: pass at least one of ${UPDATE_PARTNER_FIELDS.join(", ")}`);
  }
  if (data.name !== undefined && (typeof data.name !== "string" || !data.name.trim())) {
    throw new Error("name must be a non-empty string");
  }
  for (const field of ["aliases", "ibans"] as const) {
    const value = data[field];
    if (value !== undefined && (!Array.isArray(value) || value.some((v) => typeof v !== "string"))) {
      throw new Error(`${field} must be an array of strings (it replaces the stored list)`);
    }
  }

  if (data.vatId !== undefined && typeof data.vatId !== "string") {
    throw new Error("vatId must be a string (empty string clears it)");
  }

  const partnerDoc = await loadWritablePartner(userId, partnerId);

  // A VAT ID is checked against VIES on every surface (#665): checking one is
  // domain logic, not the chat's. VIES never blocks the write: an unknown or
  // unreachable VAT ID is stored as given, and the reply says what VIES said.
  let vatIdCheck: VatIdCheck | undefined;
  if (typeof data.vatId === "string" && data.vatId.trim()) {
    vatIdCheck = await checkVatId(data.vatId.toUpperCase().replace(/\s/g, ""));
    if (vatIdCheck.valid && vatIdCheck.name && data.name === undefined && !partnerDoc.data()!.name) {
      data.name = vatIdCheck.name;
    }
  }

  const { updateUserPartnerInternal } = await import("../partners/updateUserPartner");
  await updateUserPartnerInternal(db, userId, { partnerId, data });

  const partner = await getPartner(userId, partnerId);
  return vatIdCheck ? { ...partner, vatIdCheck } : partner;
}

/** What VIES said about a VAT ID: `valid` is null when VIES could not be asked. */
interface VatIdCheck {
  vatId: string;
  valid: boolean | null;
  name: string | null;
  error: string | null;
}

async function checkVatId(vatId: string): Promise<VatIdCheck> {
  try {
    const { lookupVatId, VIES_NOT_VALID } = await import("../ai/lookupCompany");
    const result = await lookupVatId(vatId);
    if (result.viesValid === true) return { vatId, valid: true, name: result.name ?? null, error: null };
    // VIES said no, or VIES could not be asked (a timeout, an outage).
    const error = result.viesError ?? null;
    return { vatId, valid: error === VIES_NOT_VALID ? false : null, name: null, error };
  } catch (err) {
    // Not shaped like an EU VAT ID is a no; anything else is VIES not asked.
    const malformed = (err as { code?: unknown })?.code === "invalid-argument";
    return { vatId, valid: malformed ? false : null, name: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Partner Merge over the tool surface (#264): the same operation as the
 * Partners page (`mergeUserPartnersInternal`), so the same refusals: no merge
 * into a Merged Partner, no source's Partner as loser or survivor, and differing VAT
 * IDs only with `confirmVatIdConflict`. The tool adds one refusal of its own:
 * a Merge cannot be undone, so it runs only with `confirm: true`, and the VAT
 * affirmation is a separate field so a habitual `confirm` never carries it.
 */
export async function mergePartnersTool(userId: string, args: Record<string, unknown>) {
  if (args.confirm !== true) {
    throw new Error(
      "A Partner Merge cannot be undone. Pass confirm: true to merge the losers into the survivor."
    );
  }
  if (args.confirmVatIdConflict !== undefined && typeof args.confirmVatIdConflict !== "boolean") {
    throw new Error("confirmVatIdConflict must be a boolean");
  }
  if (!Array.isArray(args.loserIds) || args.loserIds.some((id) => typeof id !== "string")) {
    throw new Error("loserIds must be an array of partner ids");
  }

  const { mergeUserPartnersInternal } = await import("../partners/mergeUserPartners");
  return mergeUserPartnersInternal(
    db,
    userId,
    {
      survivorId: args.survivorId as string,
      loserIds: args.loserIds as string[],
      confirmVatIdConflict: args.confirmVatIdConflict === true,
    },
    "ai"
  );
}

/**
 * Read-only re-match review (fork #86). Deliberately no write path: the only
 * existing way to re-match an assigned transaction is to remove the partner
 * first, and that records a false positive that permanently vetoes the pair —
 * including for the assignments that were correct all along.
 */
function rematchNumberArg(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${field} must be a number`);
  }
  return value;
}

function rematchAssignedBeforeArg(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new Error("assignedBefore must be an ISO 8601 string");
  }
  if (isNaN(new Date(value).getTime())) {
    throw new Error("assignedBefore must be a valid ISO 8601 date");
  }
  return value;
}

export async function partnerRematchReport(
  userId: string,
  args: Record<string, unknown>
) {
  const { buildPartnerRematchReport } = await import(
    "../matching/partnerRematchReport"
  );

  const asNumber = rematchNumberArg;

  let matchedBy: string[] | undefined;
  if (args.matchedBy !== undefined) {
    if (!Array.isArray(args.matchedBy) ||
        args.matchedBy.some((v) => typeof v !== "string")) {
      throw new Error("matchedBy must be an array of strings");
    }
    matchedBy = args.matchedBy as string[];
  }

  return buildPartnerRematchReport(userId, {
    minConfidence: asNumber(args.minConfidence, "minConfidence"),
    maxConfidence: asNumber(args.maxConfidence, "maxConfidence"),
    assignedBefore: rematchAssignedBeforeArg(args.assignedBefore),
    matchedBy,
    limit: asNumber(args.limit, "limit"),
    includeAgreements: args.includeAgreements === true,
  });
}

/**
 * Whole-account re-match (fork #86, piece 2). Dry run unless the caller passes
 * dryRun exactly false — a boolean that defaults to "write" is how an account
 * gets rewritten by a typo.
 */
export async function rematchAssignedPartnersTool(
  userId: string,
  args: Record<string, unknown>
) {
  const { rematchAssignedPartners } = await import(
    "../matching/rematchAssignedPartners"
  );

  for (const field of ["dryRun", "clearUnconfirmed", "includeKept"]) {
    if (args[field] !== undefined && typeof args[field] !== "boolean") {
      throw new Error(`${field} must be a boolean`);
    }
  }

  // The tool takes no matchedBy: this path rewrites `auto` assignments only, and
  // an argument implying otherwise would invite exactly the mistake it forbids.
  if (args.matchedBy !== undefined) {
    throw new Error(
      "matchedBy is not accepted here — this tool only re-matches auto-assigned " +
      "transactions. Manual, suggestion and ai assignments are judgements it must not overwrite; " +
      "use partner_rematch_report to inspect those read-only."
    );
  }

  return rematchAssignedPartners(userId, {
    dryRun: args.dryRun === undefined ? true : (args.dryRun as boolean),
    clearUnconfirmed: args.clearUnconfirmed === true,
    minConfidence: rematchNumberArg(args.minConfidence, "minConfidence"),
    maxConfidence: rematchNumberArg(args.maxConfidence, "maxConfidence"),
    assignedBefore: rematchAssignedBeforeArg(args.assignedBefore),
    maxWrites: rematchNumberArg(args.maxWrites, "maxWrites"),
    limit: rematchNumberArg(args.limit, "limit"),
    includeKept: args.includeKept === true,
  });
}

// ============================================================================
// Source Management
// ============================================================================

export async function createSource(userId: string, args: Record<string, unknown>) {
  const { createSourceInternal } = await import("../sources/createSource");
  return createSourceInternal(db, userId, {
    name: args.name as string,
    accountKind: (args.accountKind as AccountKind | undefined) || "bank_account",
    iban: args.iban as string | undefined,
    currency: (args.currency as string) || "EUR",
    type: "manual",
  });
}

/**
 * One Cash Payment by hand (#788), through the Cash Payment writer the web UI
 * uses. Who added it is the caller's, never an argument's: an external client
 * is `api`, the chat agent `ai`; both log the activity as `ai`.
 */
export async function addCashPaymentTool(
  userId: string,
  args: Record<string, unknown>,
  caller: ToolCaller = MCP_CALLER
) {
  const { addCashPayment, cashPaymentAuthorOf } = await import("../transactions/cashPayment");
  const result = await addCashPayment(
    db,
    userId,
    {
      sourceId: args.sourceId as string,
      date: args.date as string,
      amount: args.amount as number,
      name: args.name as string,
      description: args.description as string | undefined,
      partnerId: args.partnerId as string | undefined,
    },
    cashPaymentAuthorOf(caller)
  );
  return { success: true, ...result };
}

/**
 * A Cash Payment from a File (#789), through the Cash Payment writer the web
 * UI uses. Who added it, and so the File Connection's origin, is the
 * caller's: an external client connects as `mcp`, the chat agent as `agent`.
 */
export async function addCashPaymentFromFileTool(
  userId: string,
  args: Record<string, unknown>,
  caller: ToolCaller = MCP_CALLER
) {
  const { addCashPaymentFromFile, cashPaymentAuthorOf } = await import("../transactions/cashPayment");
  const result = await addCashPaymentFromFile(
    db,
    userId,
    {
      fileId: args.fileId as string,
      sourceId: args.sourceId as string | undefined,
      date: args.date as string | undefined,
      amount: args.amount as number | undefined,
      name: args.name as string | undefined,
      description: args.description as string | undefined,
      partnerId: args.partnerId as string | undefined,
    },
    cashPaymentAuthorOf(caller)
  );
  return { success: true, ...result };
}

// ============================================================================
// Fiscal Years (#794)
// ============================================================================

export async function getFiscalYearsTool(userId: string) {
  return {
    settings: await readFiscalYears(db, userId),
    changes: await listFiscalYearChanges(db, userId),
  };
}

export async function setFiscalYearsTool(userId: string, args: Record<string, unknown>, caller: ToolCaller) {
  return changeFiscalYears(
    db,
    userId,
    { startMonth: args.startMonth, trackedFrom: args.trackedFrom, closedThrough: args.closedThrough },
    caller.kind === "agent" ? "chat" : "mcp"
  );
}

export async function deleteSource(userId: string, args: Record<string, unknown>) {
  const { sourceId, confirm } = args;
  if (!sourceId) throw new Error("sourceId is required");
  if (confirm !== true) {
    throw new Error("Must set confirm: true to delete a source. This will delete all associated transactions.");
  }

  const { deleteSourceInternal } = await import("../sources/deleteSource");
  return deleteSourceInternal(db, userId, sourceId as string);
}

// ============================================================================
// Import
// ============================================================================

export async function importTransactions(userId: string, args: Record<string, unknown>) {
  const { sourceId, transactions: rawTxs } = args;
  if (!sourceId) throw new Error("sourceId is required");
  if (!rawTxs || !Array.isArray(rawTxs)) throw new Error("transactions array is required");

  // Verify source ownership
  const sourceDoc = await db.collection("sources").doc(sourceId as string).get();
  if (!sourceDoc.exists || sourceDoc.data()?.userId !== userId) {
    throw new Error("Source not found");
  }

  // Calls that belong to one file share an importJobId, so identical rows inside
  // that file are never taken for duplicates of each other (see imports/dedupe.ts).
  const importJobId =
    typeof args.importJobId === "string" && args.importJobId
      ? args.importJobId
      : `api_${Date.now()}_${randomUUID().slice(0, 8)}`;

  // The same hash the web import stores: Bank Account IBAN, or its id when it has none.
  const sourceIdentifier = (sourceDoc.data()?.iban as string | undefined) || (sourceId as string);

  const candidates = (rawTxs as Array<Record<string, unknown>>).map((tx, index) => {
    // The importer's own id for the line (#796): unique per Bank Account, never derived here.
    const externalRowId = readExternalRowId(tx.externalRowId, index);
    const date = tx.date as string;
    const amount = tx.amount as number;
    const name = tx.name as string;
    const currency = (tx.currency as string) || "EUR";
    const reference = (tx.reference as string) || null;

    return {
      sourceId: sourceId as string,
      date,
      amount,
      currency,
      name,
      description: (tx.description as string) || null,
      partner: (tx.partner as string) || null,
      reference,
      partnerIban: (tx.partnerIban as string) || null,
      dedupeHash: computeDedupeHash({ date, amount, sourceIdentifier, reference }),
      externalRowId,
      importJobId,
      csvRowIndex: index,
      _original: {
        date: date,
        amount: String(amount),
        rawRow: tx as Record<string, string>,
      },
    };
  });

  // Rows before Tracked From are skipped and counted per fiscal year (#794); no setting moves.
  const { tracked, ...untracked } = await splitUntracked(db, userId, candidates, (tx) => tx.date);
  // Rows an earlier import already stored are skipped here, on the server, for every caller.
  const { fresh: transactions, duplicates } = await splitDuplicates(
    db,
    userId,
    sourceId as string,
    tracked,
    importJobId
  );
  let duplicateCount = duplicates.length;

  if (transactions.length === 0) {
    return {
      success: true,
      transactionIds: [] as string[],
      count: 0,
      duplicateCount,
      ...untracked,
      quotaExceeded: false,
      overLimitCount: 0,
    };
  }

  // Use bulk create directly (not via callable to avoid double auth check)
  const { Timestamp: AdminTimestamp } = await import("firebase-admin/firestore");
  const { checkTransactionQuota, incrementTransactionCount } = await import("../billing/checkTransactionQuota");

  const quota = await checkTransactionQuota(userId, transactions.length, false);
  const overLimitStartIndex = quota.allowed ? transactions.length : quota.remainingSlots;

  const now = AdminTimestamp.now();
  const transactionIds: string[] = [];
  const overLimitTransactionIds: string[] = [];
  const BATCH_SIZE = 500;

  let globalIndex = 0;
  for (let i = 0; i < transactions.length; i += BATCH_SIZE) {
    const docs: Array<Record<string, unknown>> = [];
    const chunk = transactions.slice(i, i + BATCH_SIZE);

    for (const txData of chunk) {
      const isOverLimit = globalIndex >= overLimitStartIndex;

      const dateObj = new Date(txData.date);
      if (isNaN(dateObj.getTime())) {
        throw new Error(`Invalid date: ${txData.date}`);
      }
      // Store the convention the rest of the system reads: UTC midnight of the
      // calendar day. A date carrying a time of day would otherwise sit an
      // hour outside the period windows that select it.
      const dateAtUtcMidnight = new Date(
        Date.UTC(dateObj.getUTCFullYear(), dateObj.getUTCMonth(), dateObj.getUTCDate())
      );

      const transactionDoc: Record<string, unknown> = {
        userId,
        sourceId: txData.sourceId,
        date: AdminTimestamp.fromDate(dateAtUtcMidnight),
        amount: txData.amount,
        currency: txData.currency,
        name: txData.name,
        description: txData.description,
        partner: txData.partner,
        reference: txData.reference,
        partnerIban: txData.partnerIban,
        dedupeHash: txData.dedupeHash,
        ...(txData.externalRowId ? { externalRowId: txData.externalRowId } : {}),
        importJobId: txData.importJobId,
        csvRowIndex: txData.csvRowIndex,
        _original: txData._original,
        fileIds: [],
        isComplete: false,
        partnerId: null,
        partnerType: null,
        partnerMatchConfidence: null,
        partnerMatchedBy: null,
        noReceiptCategoryId: null,
        createdAt: now,
        updatedAt: now,
      };

      if (isOverLimit) {
        transactionDoc.quotaExceeded = true;
      }

      docs.push(transactionDoc);
      globalIndex++;
    }

    // A row whose External Row Id another call stored since the check above is a
    // duplicate, decided by the store (createTransactions, #809).
    (await createTransactions(db, docs)).forEach((id, index) => {
      if (!id) duplicateCount++;
      else {
        transactionIds.push(id);
        if (docs[index].quotaExceeded) overLimitTransactionIds.push(id);
      }
    });
  }

  const withinQuotaCount = transactionIds.length - overLimitTransactionIds.length;
  if (withinQuotaCount > 0) {
    incrementTransactionCount(userId, withinQuotaCount).catch((err) =>
      console.error("[importTransactions] Failed to increment transaction count:", err)
    );
  }

  return {
    success: true,
    transactionIds,
    count: transactionIds.length,
    duplicateCount,
    ...untracked,
    quotaExceeded: overLimitTransactionIds.length > 0,
    overLimitCount: overLimitTransactionIds.length,
  };
}

// ============================================================================
// File Upload & Scoring
// ============================================================================

export async function uploadFile(
  userId: string,
  args: Record<string, unknown>,
  caller: ToolCaller = MCP_CALLER
) {
  const { base64, fileName, mimeType } = args;
  // A file the user attached in ChatGPT arrives as { download_url, file_id }: a short-lived public
  // https link, so it takes the same guarded download as `url`.
  const attached = args.file as { download_url?: unknown } | undefined;
  const url = args.url ?? (typeof attached?.download_url === "string" ? attached.download_url : undefined);
  if (!fileName) throw new Error("fileName is required");
  if (!mimeType) throw new Error("mimeType is required");
  if (!url && !base64) throw new Error("Either file, url or base64 is required");

  // The facts the caller already knows (#795). Checked before anything is
  // stored, so a refused value leaves no File behind.
  const given = await checkGivenFacts(userId, args, caller);

  let fileBuffer: Buffer;

  if (base64) {
    fileBuffer = Buffer.from(base64 as string, "base64");
  } else {
    // The URL comes from whoever called the tool, so it is fetched under the SSRF rules in
    // utils/safeFetch.ts: public https only, checked at connect time, size and time capped.
    if (typeof url !== "string") throw new Error("url must be a string");
    try {
      ({ buffer: fileBuffer } = await fetchPublicUrl(url));
    } catch (error) {
      if (error instanceof UnsafeUrlError) {
        throw new Error(`${error.message}. upload_file downloads public https URLs only; send the file as base64 instead.`);
      }
      throw error;
    }
  }

  // Hash the bytes before touching storage (#182). This tool used to write a
  // File with no hash at all, so the copy it created could never be recognised
  // as one afterwards — and the only thing that noticed was the matcher, three
  // layers and one paid extraction later. Asking the write point's own lookup
  // here just saves uploading bytes we already hold; createFileRecord below is
  // what actually refuses the duplicate.
  const contentHash = createHash("sha256").update(fileBuffer).digest("hex");
  const alreadyOnFile = await findFileByContentHash(db, userId, contentHash);
  if (alreadyOnFile) {
    const existing = alreadyOnFile.data();
    return {
      success: true,
      fileId: alreadyOnFile.id,
      fileName: existing.fileName ?? fileName,
      storagePath: existing.storagePath ?? null,
      fileSize: existing.fileSize ?? fileBuffer.length,
      duplicate: true,
      // The File on record keeps its own facts, deleted or not (#795).
      ...(given.named.length > 0 ? { givenFactsIgnored: true } : {}),
    };
  }

  // Upload to Storage with a Firebase download token (avoids signBlob IAM)
  const bucket = getStorage().bucket();
  // The name is the caller's: made one plain segment, as the browser upload
  // makes it, and the path checked to be the caller's own before anything is written.
  const storagePath = `users/${userId}/files/${Date.now()}_${storageFileName(String(fileName))}`;
  if (!isOwnObject(userId, storagePath)) throw new Error("fileName cannot be stored");
  const file = bucket.file(storagePath);
  const downloadToken = randomUUID();

  await file.save(fileBuffer, {
    contentType: mimeType as string,
    metadata: {
      metadata: {
        userId,
        firebaseStorageDownloadTokens: downloadToken,
      },
    },
  });

  const downloadUrl = buildDownloadUrl(bucket.name, storagePath, downloadToken);

  // Create file record in Firestore, through the shared write point. The
  // given facts are part of the record the creation writes (#795), so the
  // File never exists without them and its Extraction sees them from the start.
  const now = FieldValue.serverTimestamp();
  const { fileId, duplicate } = await createFileRecord(db, {
    userId,
    fileName: fileName as string,
    // `fileType` is the field every reader classifies by; `mimeType` alone left
    // the File with no preview (#248).
    fileType: mimeType as string,
    mimeType: mimeType as string,
    storagePath,
    downloadUrl,
    contentHash,
    fileSize: fileBuffer.length,
    transactionIds: [],
    isNotInvoice: false,
    extractionComplete: false,
    partnerMatchComplete: false,
    transactionMatchComplete: false,
    uploadedAt: now,
    createdAt: now,
    updatedAt: now,
    ...given.fileFields,
  });

  if (!duplicate) await logGivenFacts(fileId, given);

  return {
    success: true,
    fileId,
    fileName,
    storagePath,
    fileSize: fileBuffer.length,
    duplicate,
    ...(given.named.length > 0 ? (duplicate ? { givenFactsIgnored: true } : { givenFacts: given.named }) : {}),
  };
}

/** The facts `upload_file` takes beside the bytes (#795), in the correction's own names. */
const GIVEN_FACT_FIELDS = ["date", "amount", "currency", "vatAmount", "vatPercent"] as const;

interface GivenFacts {
  /** The fields the creating record carries for them: the facts, the Partner. */
  fileFields: Record<string, unknown>;
  /** What was given, by argument name, as the response reports it. */
  named: string[];
  /** The File's log lines for them, written after the creation. */
  activity: Record<string, unknown>[];
}

/**
 * Read and check the given facts, before any byte is stored. The figures
 * pass the File facts module's own validation (the refusals
 * `update_file_extraction` gives) and three more an upload needs because no
 * reading backs them: whole cents, a currency beside any amount, and a VAT
 * amount that fits inside the amount it belongs to. The Partner must be one
 * the User may assign; it is recorded as `assign_partner_to_file` would for
 * the same caller.
 */
async function checkGivenFacts(
  userId: string,
  args: Record<string, unknown>,
  caller: ToolCaller
): Promise<GivenFacts> {
  const correction: Record<string, unknown> = {};
  for (const key of GIVEN_FACT_FIELDS) {
    if (args[key] !== undefined && args[key] !== null) correction[key] = args[key];
  }
  checkGivenFigures(correction);

  const fileFields: Record<string, unknown> = {};
  const named: string[] = [];
  const activity: Record<string, unknown>[] = [];

  if (Object.keys(correction).length > 0) {
    const outcome = uploadedFileFacts(correction as FileExtractionCorrection);
    if (outcome.refused) throw new Error(outcome.message);
    Object.assign(fileFields, outcome.update);
    named.push(...outcome.changed);
    const entry = factChangeActivity({ origin: "upload", correction }, outcome.update, undefined);
    if (entry) activity.push(entry);
  }

  if (args.partnerId !== undefined && args.partnerId !== null) {
    const { loadUsablePartner } = await import("../files/filePartner");
    const partner = await loadUsablePartner(db, userId, args.partnerId as string, "user");
    const byAgent = caller.kind === "agent";
    Object.assign(fileFields, {
      partnerId: partner.id,
      partnerType: "user",
      partnerMatchedBy: byAgent ? "ai" : "manual",
      ...(byAgent ? {} : { partnerMatchConfidence: 100 }),
    });
    named.push("partnerId");
    const name = (partner.data()!.name as string | undefined) ?? partner.id;
    activity.push(
      activityEntry({
        type: "partner_assigned",
        actor: "ai",
        partnerName: name,
        forPartnerId: partner.id,
        confidence: byAgent ? null : 100,
        summary: `Partner "${name}" assigned`,
      })
    );
  }

  return { fileFields, named, activity };
}

/** The checks on given figures that a reading would otherwise back. */
function checkGivenFigures(given: Record<string, unknown>): void {
  for (const key of ["amount", "vatAmount"] as const) {
    if (given[key] !== undefined && !Number.isInteger(given[key])) {
      throw new Error(`${key} must be a whole number of cents`);
    }
  }
  const amount = given.amount as number | undefined;
  const vat = given.vatAmount as number | undefined;
  if ((amount !== undefined || vat !== undefined) && given.currency === undefined) {
    throw new Error("Give the currency with an amount: a given amount is never read in a guessed currency");
  }
  if (vat === undefined) return;
  if (amount === undefined) {
    throw new Error("vatAmount needs amount: give the total the VAT belongs to");
  }
  if (Math.abs(vat) > Math.abs(amount)) {
    throw new Error("vatAmount is larger than the amount it belongs to");
  }
  if (vat !== 0 && Math.sign(vat) !== Math.sign(amount)) {
    throw new Error("vatAmount must have the amount's sign (both negative on a credit note)");
  }
}

/** The new File's log lines for its given facts. A log is not the facts: a failure is only logged. */
async function logGivenFacts(fileId: string, given: GivenFacts): Promise<void> {
  if (given.activity.length === 0) return;
  try {
    await db.collection("files").doc(fileId).update(logActivity(...given.activity));
  } catch (error) {
    console.error(`[uploadFile] Could not log the given facts of file ${fileId}:`, error);
  }
}

export async function scoreFileTransactionMatch(userId: string, args: Record<string, unknown>) {
  const { fileId, transactionId } = args;
  if (!fileId) throw new Error("fileId is required");
  if (!transactionId) throw new Error("transactionId is required");

  // Verify ownership
  const [fileDoc, txDoc] = await Promise.all([
    db.collection("files").doc(fileId as string).get(),
    db.collection("transactions").doc(transactionId as string).get(),
  ]);

  if (!fileDoc.exists || fileDoc.data()?.userId !== userId) {
    throw new Error("File not found");
  }
  if (!txDoc.exists || txDoc.data()?.userId !== userId) {
    throw new Error("Transaction not found");
  }

  // The matcher's own assembly and eligibility rule (#308, #327, #613): the
  // tip (#217), the Remainder (#239), the bank-stated original amount and raw
  // row (#112, #137), the precision-search hint, the ECB rate (#555) and the
  // Partner's aliases, bands and weights all reach this score too. The pair
  // is scored whatever its date, since the caller named it.
  const { scorePair } = await import("../matching/matcher");
  const { formatScoreBreakdown } = await import("../matching/transactionScoring");
  const { match: result, ineligible, hidden } = await scorePair(
    db,
    userId,
    { id: fileDoc.id, data: fileDoc.data()! },
    txDoc
  );

  return {
    fileId,
    transactionId,
    confidence: result.confidence,
    matchSources: result.matchSources,
    breakdown: formatScoreBreakdown(result.breakdown),
    // #104: why a confident pair still scored zero, or why it will not
    // auto-connect. Absent when the transaction has no documentation state.
    documentation: result.documentation ?? null,
    // #613: the File is never matched (deleted, a Copy, not an invoice,
    // addressed to someone else), or the pair is held back (rejected, an
    // over-quota Transaction). Null when the matcher could propose it.
    ineligible,
    hidden,
  };
}

// ============================================================================
// Automation Status
// ============================================================================

/** Filter tools to those available for a given plan's features */
function getAvailableTools(features: PlanFeatures) {
  return TOOL_DEFINITIONS.filter((tool) => {
    if (!tool.requiredFeature) return true;
    return features[tool.requiredFeature];
  });
}

export async function getAutomationStatus(userId: string) {
  const subDoc = await db.collection("subscriptions").doc(userId).get();

  // The env plan lever (self-host FIBUKI_PLAN, #159) outranks the stored plan.
  const planId: PlanId = resolvePlanId(subDoc.exists ? subDoc.data()!.plan : null);
  const plan = PLANS[planId] || PLANS.free;
  const features = plan.planFeatures;
  const availableTools = getAvailableTools(features);

  if (!subDoc.exists) {
    return {
      automationMode: "active",
      plan: planId,
      planFeatures: features,
      availableTools,
      rateLimit: plan.rateLimit,
      aiBudget: {
        fairUseLimitEur: 0.5,
        usageCurrentPeriodEur: 0,
        creditsEur: 0,
        paused: false,
      },
    };
  }

  const sub = subDoc.data()!;
  return {
    automationMode: sub.automationMode || "active",
    plan: planId,
    planFeatures: features,
    availableTools,
    rateLimit: plan.rateLimit,
    aiBudget: {
      fairUseLimitEur: sub.aiFairUseLimitEur ?? 0.5,
      usageCurrentPeriodEur: sub.aiUsageCurrentPeriodEur ?? 0,
      creditsEur: sub.aiCreditsEur ?? 0,
      overageCapEur: sub.aiOverageCapEur ?? 0,
      overageUsedEur: sub.aiOverageCurrentPeriodEur ?? 0,
      paused: sub.aiPaused ?? false,
    },
    transactionQuota: {
      currentCount: sub.transactionCountCurrentMonth ?? 0,
      month: sub.transactionCountMonth ?? null,
    },
  };
}

// ============================================================================
// Invoicing
// ============================================================================

export async function createInvoice(userId: string, args: Record<string, unknown>) {
  const { performCreateInvoice } = await import("../invoicing/createInvoice");
  const result = await performCreateInvoice(db, userId, {
    partnerId: args.partnerId as string,
    partnerType: ((args.partnerType as "user" | "global") || "user") as "user" | "global",
    issuerEntityId: args.issuerEntityId as string | undefined,
    issuerIban: args.issuerIban as string | undefined,
    issueDate: args.issueDate as string | undefined,
    paymentTerms: args.paymentTerms as string | undefined,
    currency: args.currency as string | undefined,
    lineItems: args.lineItems as Array<{
      description: string;
      quantity: number;
      unitPrice: number;
      vatRate?: number;
    }> | undefined,
    notes: args.notes as string | undefined,
    supplyAbroad: args.supplyAbroad === true,
  });

  // Look up the freshly-created invoice number for the response.
  const snap = await db.collection("invoices").doc(result.invoiceId).get();
  const number = snap.exists ? (snap.data() as { number?: string }).number || "" : "";
  return { invoiceId: result.invoiceId, status: "draft" as const, number };
}

export async function updateInvoice(userId: string, args: Record<string, unknown>) {
  const { performUpdateInvoice } = await import("../invoicing/updateInvoice");
  if (!args.invoiceId) throw new Error("invoiceId is required");
  if (!args.patch || typeof args.patch !== "object") {
    throw new Error("patch is required");
  }
  const result = await performUpdateInvoice(db, userId, {
    invoiceId: args.invoiceId as string,
    patch: args.patch as Record<string, unknown>,
  });
  return { invoiceId: result.invoiceId, status: result.status };
}

export async function undoIssueInvoice(userId: string, args: Record<string, unknown>) {
  const { performUndoIssueInvoice } = await import("../invoicing/undoIssueInvoice");
  const result = await performUndoIssueInvoice(db, userId, {
    invoiceId: args.invoiceId as string,
  });
  return { invoiceId: result.invoiceId, status: result.status, numberSeq: result.numberSeq };
}

export async function issueInvoice(userId: string, args: Record<string, unknown>) {
  const { performIssueInvoice } = await import("../invoicing/issueInvoice");
  const result = await performIssueInvoice(db, userId, {
    invoiceId: args.invoiceId as string,
    createShareLink: args.createShareLink as boolean | undefined,
  });
  const response: Record<string, unknown> = {
    invoiceId: result.invoiceId,
    fileId: result.fileId,
    downloadUrl: result.downloadUrl,
  };
  if (result.shareUrl) response.shareUrl = result.shareUrl;
  if (result.shareToken) response.shareToken = result.shareToken;
  return response;
}

export async function listInvoices(userId: string, args: Record<string, unknown>) {
  const { performListInvoices } = await import("../invoicing/listInvoices");
  const result = await performListInvoices(db, userId, {
    status: args.status as
      | "draft"
      | "issued"
      | "sent"
      | "paid"
      | "cancelled"
      | undefined,
    partnerId: args.partnerId as string | undefined,
    fromDate: args.fromDate as string | undefined,
    toDate: args.toDate as string | undefined,
    limit: args.limit as number | undefined,
  });
  return result.invoices;
}

export async function getInvoice(userId: string, args: Record<string, unknown>) {
  const { performGetInvoice } = await import("../invoicing/getInvoice");
  const result = await performGetInvoice(db, userId, {
    invoiceId: args.invoiceId as string,
  });
  const response: Record<string, unknown> = { invoice: result.invoice };
  if (result.downloadUrl) response.downloadUrl = result.downloadUrl;
  if (result.shareUrl) response.shareUrl = result.shareUrl;
  return response;
}

export async function duplicateInvoice(userId: string, args: Record<string, unknown>) {
  const { performDuplicateInvoice } = await import("../invoicing/duplicateInvoice");
  const result = await performDuplicateInvoice(db, userId, {
    invoiceId: args.invoiceId as string,
  });
  return { invoiceId: result.invoiceId };
}

export async function cancelInvoice(userId: string, args: Record<string, unknown>) {
  const { performCancelInvoice } = await import("../invoicing/cancelInvoice");
  const result = await performCancelInvoice(db, userId, {
    invoiceId: args.invoiceId as string,
  });
  return {
    invoiceId: result.invoiceId,
    status: result.status,
    correctionInvoiceId: result.correctionInvoiceId,
    correctionNumber: result.correctionNumber,
    correctionFileId: result.correctionFileId,
  };
}

// ============================================================================
// UVA (read-only, #160)
// ============================================================================

/**
 * The UVA figures for one period, from the same run the reports page reads.
 *
 * `runUvaForPeriod` is the fetch-and-derive half of the `calculateUva`
 * callable behind /api/reports/calculate. Calling it here, rather than a copy
 * of it, is the point: a tool that computed its own numbers would let an agent
 * confirm a figure the human never sees. Read-only by construction; nothing in
 * the run writes.
 */
export async function getUvaReport(userId: string, args: Record<string, unknown>) {
  const period = {
    year: args.year,
    period: args.period,
    type: args.type,
  } as Parameters<typeof runUvaForPeriod>[2];

  const { result, stats } = await runUvaForPeriod(db, userId, period);

  return {
    period: result.period,
    kennzahlen: Object.fromEntries(
      Object.entries(result.kennzahlen).map(([kz, figure]) => [kz, figure.value])
    ),
    totalOutputVat: result.totalOutputVat,
    totalInputVat: result.totalInputVat,
    balance: result.balance,
    unresolved: result.unresolved,
    transactionCount: stats.total,
  };
}
