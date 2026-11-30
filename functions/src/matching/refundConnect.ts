/**
 * A refund with no credit note gets its original connected (#882, ADR-0010
 * D9): which pair connects is the matcher's (`selectRefundConnect`), this
 * module writes it, through the File Connection writer with the auto origin
 * and the reason `refund_original`, so the class is findable and every
 * connect lands in both items' activity logs. A refund line that stays a
 * suggestion has it stored on the original's File, where the Transaction's
 * suggestions are read from.
 *
 * Called from both ends: Partner matching, for the Partner's money-in lines
 * holding nothing, and the upload trigger, for the refund lines of a File
 * once it is paid.
 */

import { connectFiles } from "../fileConnections/writer";
import { refundLinesFor, selectRefundConnect, type Match } from "./matcher";
import { storeRefundSuggestions } from "./rescoreFileSuggestions";

type Db = FirebaseFirestore.Firestore;
type TxDoc = { id: string; data(): FirebaseFirestore.DocumentData | undefined };

/**
 * Judge each money-in line in turn and connect the originals the D9 rule
 * picks; each judgement sees what the ones before it connected. Returns the
 * Transactions that took their original.
 */
export async function connectRefundOriginals(db: Db, userId: string, txDocs: TxDoc[]): Promise<string[]> {
  const connected: string[] = [];
  const suggested = new Map<string, Match[]>();
  for (const txDoc of txDocs) {
    const amount = txDoc.data()?.amount;
    if (typeof amount !== "number" || amount <= 0) continue;
    // Read as stored now: an earlier line of this run may have changed it.
    const fresh = await db.collection("transactions").doc(txDoc.id).get();
    if (!fresh.exists || fresh.data()?.userId !== userId) continue;
    const { pick, candidates } = await selectRefundConnect(db, userId, fresh);
    if (!pick) {
      for (const { match } of candidates) {
        suggested.set(match.fileId, [...(suggested.get(match.fileId) ?? []), match]);
      }
      continue;
    }
    const [outcome] = await connectFiles(
      db,
      userId,
      [
        {
          fileId: pick.match.fileId,
          transactionId: pick.match.transactionId,
          matchSources: pick.match.matchSources,
          matchConfidence: pick.match.confidence,
          scoreBreakdown: pick.match.breakdown,
          autoConnectReason: "refund_original",
        },
      ],
      { origin: "auto", onlyUnconnectedFile: true }
    );
    if (outcome.status === "connected") {
      console.log(`[Refund] Connected original ${pick.match.fileId} to refund ${pick.match.transactionId} (D9)`);
      connected.push(pick.match.transactionId);
    }
  }
  // The suggestions a Transaction shows are its candidates' stored ones.
  for (const [fileId, matches] of suggested) await storeRefundSuggestions(db, fileId, matches);
  return connected;
}

/** The upload trigger's end: a paid purchase File's refund lines, judged from their side. */
export async function connectRefundsForFile(db: Db, userId: string, fileId: string): Promise<string[]> {
  const snap = await db.collection("files").doc(fileId).get();
  if (!snap.exists || snap.data()?.userId !== userId) return [];
  const lines = await refundLinesFor(db, userId, { id: fileId, data: snap.data()! });
  if (lines.length === 0) return [];
  const txDocs = await Promise.all(lines.map((l) => db.collection("transactions").doc(l.match.transactionId).get()));
  return connectRefundOriginals(db, userId, txDocs);
}
