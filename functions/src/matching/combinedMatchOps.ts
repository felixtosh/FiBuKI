/**
 * Accepting and rejecting a Combined Match (#875, #879), shared by the
 * callables and the MCP tools so both surfaces write the same thing.
 *
 * Neither takes a set on trust. Accepting re-runs the matcher and connects
 * only a set it proposes now, at the score it gives now, one File Connection
 * per File through the File Connection writer, all carrying the set's id.
 * Rejecting stores the set on its Transaction through the Rejection builder
 * (`buildRejectCombinedMatchUpdates`), so exactly that set is never proposed
 * again while its Files still are, alone or in another set.
 */

import { HttpsError } from "firebase-functions/v2/https";
import { connectFiles, type ConnectOutcome } from "../fileConnections/writer";
import type { ConnectionOrigin } from "../fileConnections/rules";
import { buildRejectCombinedMatchUpdates, checkDismissalReason } from "../files/dismissSuggestionOps";
import { assertTransactionIdEditable } from "../transactions/writableFields";
import { activityEntry, logActivity } from "../utils/activity";
import { sameFileSet } from "./combinedMatch";
import { combinedMatchesForTransaction, type CombinedMatch } from "./matcher";

type Db = FirebaseFirestore.Firestore;

/** The User's Transaction, or not-found: someone else's answers like one that does not exist. */
async function ownTransaction(db: Db, userId: string, transactionId: unknown) {
  if (typeof transactionId !== "string" || !transactionId || transactionId.includes("/")) {
    throw new HttpsError("invalid-argument", "transactionId is required");
  }
  const snap = await db.collection("transactions").doc(transactionId).get();
  if (!snap.exists || snap.data()?.userId !== userId) throw new HttpsError("not-found", "Transaction not found");
  return snap;
}

/** Two or more distinct File ids, or invalid-argument. */
function fileSetOf(fileIds: unknown): string[] {
  if (!Array.isArray(fileIds) || fileIds.some((id) => typeof id !== "string" || !id || id.includes("/"))) {
    throw new HttpsError("invalid-argument", "fileIds must be a list of File ids");
  }
  const ids = [...new Set(fileIds as string[])].sort();
  if (ids.length < 2) throw new HttpsError("invalid-argument", "A Combined Match holds two or more Files");
  return ids;
}

/** The Combined Matches the matcher proposes for one of the User's Transactions now. */
export async function listCombinedMatches(db: Db, userId: string, transactionId: unknown): Promise<CombinedMatch[]> {
  const txDoc = await ownTransaction(db, userId, transactionId);
  return combinedMatchesForTransaction(db, userId, txDoc);
}

export interface AcceptCombinedMatchResult {
  combinedMatchId: string;
  outcomes: ConnectOutcome[];
}

/**
 * Accept one Combined Match: a File Connection per File, in one call to the
 * writer. Refused (failed-precondition) when the matcher does not propose
 * this set for the Transaction now: it was rejected, a File was connected
 * elsewhere, or the amounts changed.
 */
export async function acceptCombinedMatch(
  db: Db,
  userId: string,
  transactionId: unknown,
  fileIds: unknown,
  origin: Extract<ConnectionOrigin, "suggestion" | "mcp" | "agent">
): Promise<AcceptCombinedMatchResult> {
  const ids = fileSetOf(fileIds);
  const matches = await listCombinedMatches(db, userId, transactionId);
  const match = matches.find((m) => sameFileSet(m.fileIds, ids));
  if (!match) {
    throw new HttpsError(
      "failed-precondition",
      "These Files are not a Combined Match for this Transaction now. List the current ones with list_combined_matches."
    );
  }
  const outcomes = await connectFiles(
    db,
    userId,
    match.fileIds.map((fileId) => ({
      fileId,
      transactionId: match.transactionId,
      matchConfidence: match.confidence,
      matchSources: match.matchSources,
      scoreBreakdown: match.breakdown,
      combinedMatchId: match.id,
    })),
    // One File refused (another run connected it since, a Rejection landed)
    // leaves the whole set unconnected: half a set is no Coverage.
    { origin, onlyUnconnectedFile: true, allOrNothing: true }
  );
  const refused = outcomes.find((o) => o.status === "refused");
  if (refused && refused.status === "refused") throw new HttpsError(refused.code, refused.message);
  return { combinedMatchId: match.id, outcomes };
}

/**
 * Reject one set of Files for a Transaction. Stored whether or not the
 * matcher proposes the set right now, so a ruling made from a stale screen
 * still holds. The Files must be the User's.
 */
export async function rejectCombinedMatch(
  db: Db,
  userId: string,
  transactionId: unknown,
  fileIds: unknown,
  reason: unknown,
  actor: "manual" | "ai"
): Promise<{ alreadyRejected: boolean; fileIds: string[] }> {
  const problem = checkDismissalReason(reason);
  if (problem) throw new HttpsError("invalid-argument", problem);
  const ids = fileSetOf(fileIds);
  const txDoc = await ownTransaction(db, userId, transactionId);
  // A suggestion's rejection is refused in the Closed stretch (ADR-0018).
  await assertTransactionIdEditable(db, userId, txDoc.id);
  const files = await Promise.all(ids.map((id) => db.collection("files").doc(id).get()));
  if (files.some((f) => !f.exists || f.data()?.userId !== userId)) {
    throw new HttpsError("not-found", "File not found");
  }
  const current = (await combinedMatchesForTransaction(db, userId, txDoc)).find((m) => sameFileSet(m.fileIds, ids));

  const ref = db.collection("transactions").doc(txDoc.id);
  const alreadyRejected = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const { updates, alreadyRejected } = buildRejectCombinedMatchUpdates(
      snap.data() ?? {},
      ids,
      current?.confidence ?? null,
      typeof reason === "string" ? reason : null
    );
    if (Object.keys(updates).length > 0) {
      const logged = activityEntry({
        type: "combined_match_rejected",
        actor,
        summary: `Combined Match of ${ids.length} Files rejected: ${ids.join(", ")}`,
      });
      tx.update(ref, { ...updates, ...logActivity(logged) });
    }
    return alreadyRejected;
  });
  return { alreadyRejected, fileIds: ids };
}
