/**
 * A Platform learned from the User's own connections (#880, ADR-0019).
 *
 * A marketplace seller's receipt often names no marketplace at all. When a
 * Partner's Files have repeatedly been connected to Transactions whose payee
 * is a Platform, that Partner's next File gets that Platform as a Learned
 * Pattern: the seller is one the User pays through `AMZN Mktp`.
 *
 * Only what a User or someone they direct connected teaches it, never
 * automation's own connections (the Connection Origin rule, #612), so the
 * matcher never trains on its own guesses.
 *
 * Read from the File Connections each time a Partner is scored rather than
 * stored on the Partner: an Unlink removes the File Connection, so it takes
 * the lesson back with nothing to undo.
 */

import { ORIGIN_RULES, isConnectionOrigin } from "../fileConnections/rules";
import { platformOfBankLine } from "./platforms";

type Db = FirebaseFirestore.Firestore;

/** How many of a Partner's Files must be connected to one Platform's charges before it is learned. */
export const LEARNED_PLATFORM_MIN_FILES = 2;

/** Firestore's `in` limit. */
const IN_LIMIT = 30;

function chunks<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += IN_LIMIT) out.push(items.slice(i, i + IN_LIMIT));
  return out;
}

/**
 * The Platforms a Partner's Files were directed onto, by id: each one at
 * least LEARNED_PLATFORM_MIN_FILES of the Partner's Files are connected to a
 * Transaction whose payee it is, by a User's pick, an accepted suggestion,
 * MCP or the agent. The caller has checked that the Partner is the User's.
 */
export async function learnedPlatformsOf(db: Db, userId: string, partnerId: string): Promise<string[]> {
  const files = await db
    .collection("files")
    .where("userId", "==", userId)
    .where("partnerId", "==", partnerId)
    .get();
  const connectedFileIds = files.docs
    .filter((doc) => {
      const ids = doc.data().transactionIds;
      return Array.isArray(ids) && ids.length > 0;
    })
    .map((doc) => doc.id);
  if (connectedFileIds.length === 0) return [];

  const directed: Array<{ fileId: string; transactionId: string }> = [];
  for (const ids of chunks(connectedFileIds)) {
    const snapshot = await db
      .collection("fileConnections")
      .where("userId", "==", userId)
      .where("fileId", "in", ids)
      .get();
    for (const doc of snapshot.docs) {
      const { origin, fileId, transactionId } = doc.data();
      if (!isConnectionOrigin(origin) || ORIGIN_RULES[origin].learning !== "directed") continue;
      if (typeof fileId === "string" && typeof transactionId === "string") directed.push({ fileId, transactionId });
    }
  }
  if (directed.length === 0) return [];

  const payeePlatform = new Map<string, string>();
  for (const ids of chunks([...new Set(directed.map((c) => c.transactionId))])) {
    const snapshot = await db.collection("transactions").where("__name__", "in", ids).get();
    for (const doc of snapshot.docs) {
      const data = doc.data();
      if (data.userId !== userId) continue;
      const platform = platformOfBankLine(data);
      if (platform) payeePlatform.set(doc.id, platform.id);
    }
  }

  const filesByPlatform = new Map<string, Set<string>>();
  for (const { fileId, transactionId } of directed) {
    const platform = payeePlatform.get(transactionId);
    if (!platform) continue;
    filesByPlatform.set(platform, (filesByPlatform.get(platform) ?? new Set()).add(fileId));
  }
  return [...filesByPlatform.entries()]
    .filter(([, fileIds]) => fileIds.size >= LEARNED_PLATFORM_MIN_FILES)
    .map(([platform]) => platform);
}
