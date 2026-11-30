/**
 * Re-score one File's suggestions after its facts moved (#637 user stories 12
 * and 13).
 *
 * The one entry point for "a File's facts changed, refresh what it suggests":
 * the File facts module asks for it after a Hand Correction that moved the
 * amount, the date, a Due or Debit Date, the partner, the IBAN or the VAT ID,
 * and any other path that changes those facts by hand calls this rather than
 * a matcher of its own, so the rule lives in one place.
 *
 * Suggestions only. The candidates and scores are the matcher's (#613), the
 * upload trigger's own, so what is stored here is what the trigger would
 * store; but nothing is auto-connected, disconnected or un-assigned, and the
 * pipeline flags (`transactionMatchComplete`) are left alone so the File-side
 * trigger does not re-fire off this write. A correction never changes a
 * booking behind the User's back. "Refresh matches" keeps its own rule,
 * which auto-connects (#612).
 *
 * Skipped when the File has a manual File Connection, the rule a Partner
 * change already follows: the User has decided what this File documents.
 * The date-edit trigger (#614) calls this too, so one rule decides.
 */

import { Timestamp } from "firebase-admin/firestore";
import { storedSuggestionsOf, transactionsForFile, type Match, type StoredSuggestion } from "./matcher";
import { SCORING_CONFIG } from "./transactionScoring";
import { transactionSuggestionsActivity } from "./suggestionActivity";
import { logActivity } from "../utils/activity";

export interface RescoreFileSuggestionsResult {
  rescored: boolean;
  /** Why nothing was written, when nothing was. */
  skipped?: "missing" | "not-yet-scored" | "manual-connection" | "ineligible";
  suggestionCount?: number;
}

export async function rescoreFileSuggestions(
  db: FirebaseFirestore.Firestore,
  fileId: string
): Promise<RescoreFileSuggestionsResult> {
  const ref = db.collection("files").doc(fileId);
  const snap = await ref.get();
  if (!snap.exists) return { rescored: false, skipped: "missing" };

  const data = snap.data()!;
  // A File still in its pipeline is scored by its own trigger, against the
  // facts as they now stand; racing it would store a second opinion.
  if (data.transactionMatchComplete !== true) return { rescored: false, skipped: "not-yet-scored" };

  const manual = await db
    .collection("fileConnections")
    .where("fileId", "==", fileId)
    .where("connectionType", "==", "manual")
    .limit(1)
    .get();
  if (!manual.empty) return { rescored: false, skipped: "manual-connection" };

  const result = await transactionsForFile(db, data.userId as string, { id: fileId, data });
  // Never matched (deleted, a Copy, not an invoice, addressed to someone
  // else): left as it is.
  if (result.ineligible) return { rescored: false, skipped: "ineligible" };

  const suggestions = storedSuggestionsOf(result.matches);
  const logged = transactionSuggestionsActivity(data.transactionSuggestions, suggestions, "rescoring after an edit");
  await ref.update({
    transactionSuggestions: suggestions,
    transactionMatchedAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
    ...(logged ? logActivity(logged) : {}),
  });

  return { rescored: true, suggestionCount: suggestions.length };
}

/**
 * Store a refund line as a suggestion on its original's File (#882, ADR-0010
 * D9), the matcher's `refundOriginalsFor` ranking, beside what the File
 * already suggests: a Transaction's suggestions are read from its candidates'
 * Files. Unlike a re-score, it also reaches a File the User connected by
 * hand: that decided the File's payment, not its refunds. Nothing is
 * connected or taken apart; a File still in its pipeline is left to its
 * trigger.
 */
export async function storeRefundSuggestions(
  db: FirebaseFirestore.Firestore,
  fileId: string,
  refunds: Match[]
): Promise<boolean> {
  const ref = db.collection("files").doc(fileId);
  const snap = await ref.get();
  if (!snap.exists) return false;
  const data = snap.data()!;
  if (data.transactionMatchComplete !== true) return false;

  const fresh = storedSuggestionsOf(refunds);
  if (fresh.length === 0) return false;
  const replaced = new Set(fresh.map((s) => s.transactionId));
  const before: StoredSuggestion[] = Array.isArray(data.transactionSuggestions) ? data.transactionSuggestions : [];
  const suggestions = [...before.filter((s) => !replaced.has(s.transactionId)), ...fresh]
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, SCORING_CONFIG.MAX_SUGGESTIONS);
  if (JSON.stringify(suggestions) === JSON.stringify(before)) return false;
  const logged = transactionSuggestionsActivity(before, suggestions, "a refund line of its Partner");
  await ref.update({
    transactionSuggestions: suggestions,
    updatedAt: Timestamp.now(),
    ...(logged ? logActivity(logged) : {}),
  });
  return true;
}
