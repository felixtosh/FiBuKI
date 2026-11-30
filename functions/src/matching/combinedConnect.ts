/**
 * A Combined Match connects by itself when it is the only exact set (#881,
 * ADR-0020). Which set connects is the matcher's (`selectCombinedConnect`);
 * this module writes it, through the File Connection writer with the auto
 * origin, all or nothing, every pair carrying the reason `combined_exact` and
 * the set's id, so the class is findable and every connect lands in both
 * items' activity logs (actor `auto`).
 *
 * Called from both ends: the upload trigger, for the Transactions a File
 * still unconnected may complete a set of, and Partner matching, for the
 * Partner's Transactions holding nothing (a bank line imported after its
 * Files).
 */

import { connectFiles } from "../fileConnections/writer";
import { combinedLinesFor, loadCombinedMatchView, selectCombinedConnect, type CombinedMatchView } from "./matcher";

type Db = FirebaseFirestore.Firestore;
type TxDoc = { id: string; data(): FirebaseFirestore.DocumentData | undefined };

/**
 * Judge each Transaction in turn and connect the set the rule picks; each
 * judgement sees what the ones before it connected. Returns the Transactions
 * that took a set.
 */
export async function connectCombinedMatches(db: Db, userId: string, txDocs: TxDoc[]): Promise<string[]> {
  const connected: string[] = [];
  // The User's Files are read once, and again after each set connects.
  let view: CombinedMatchView | null = null;
  for (const txDoc of txDocs) {
    // Read as stored now: an earlier line of this run may have changed it.
    const fresh = await db.collection("transactions").doc(txDoc.id).get();
    if (!fresh.exists || fresh.data()?.userId !== userId) continue;
    view ??= await loadCombinedMatchView(db, userId);
    const { pick, refusal, matches } = await selectCombinedConnect(db, userId, fresh, view);
    if (!pick) {
      if (refusal && matches.length > 0) {
        console.log(`[Combined] Suggestion only for ${txDoc.id} at ${matches[0].confidence}% (${refusal})`);
      }
      continue;
    }
    const outcomes = await connectFiles(
      db,
      userId,
      pick.fileIds.map((fileId) => ({
        fileId,
        transactionId: pick.transactionId,
        matchConfidence: pick.confidence,
        matchSources: pick.matchSources,
        scoreBreakdown: pick.breakdown,
        combinedMatchId: pick.id,
        autoConnectReason: "combined_exact" as const,
      })),
      // Half a set is no Coverage: one File refused (another run connected
      // it since, a Rejection landed) leaves every File unconnected.
      { origin: "auto", onlyUnconnectedFile: true, allOrNothing: true }
    );
    view = null;
    if (outcomes.every((o) => o.status === "connected")) {
      console.log(
        `[Combined] Connected ${pick.fileIds.length} Files to ${pick.transactionId} at ${pick.confidence}% (the only exact set)`
      );
      connected.push(pick.transactionId);
    }
  }
  return connected;
}

/** The upload trigger's end: the Transactions a still unconnected File may complete a set of. */
export async function connectCombinedForFile(db: Db, userId: string, fileId: string): Promise<string[]> {
  const snap = await db.collection("files").doc(fileId).get();
  if (!snap.exists || snap.data()?.userId !== userId) return [];
  const lines = await combinedLinesFor(db, userId, { id: fileId, data: snap.data()! });
  if (lines.length === 0) return [];
  return connectCombinedMatches(db, userId, lines);
}
