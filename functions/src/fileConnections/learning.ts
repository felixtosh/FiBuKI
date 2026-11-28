/**
 * What a File Connection teaches the Partner, and what an Unlink takes back.
 *
 * Runs after the write has committed and never fails it: the Connection is
 * already made, and a failed lesson must not be reported as a failed connect.
 *
 * A connect says what it taught (`ConnectionTaught`), and the writer keeps
 * that on the File Connection record. A plain Unlink usually means "right
 * Partner, wrong Transaction", so it keeps the email domain and only lowers
 * the search pattern's use. A Rejection says the pair was wrong: it takes
 * back exactly what that connect taught (#606).
 */

import { Timestamp } from "firebase-admin/firestore";
import { learnBillingCycleForPartner } from "../matching/learnBillingCycle";
import { addPartnerEmailDomain, normalizeEmailDomain, removePartnerEmailDomain } from "../partners/emailLearning";
import { ORIGIN_RULES, connectionDocId, type ConnectionOrigin } from "./rules";

type Db = FirebaseFirestore.Firestore;
type Data = FirebaseFirestore.DocumentData;

/** How the File was found, when a search found it. Stored on the record. */
export interface FileConnectionSourceInfo {
  sourceType?: string;
  searchPattern?: string;
  gmailIntegrationId?: string;
  gmailIntegrationEmail?: string;
  mailMessageId?: string;
  gmailMessageFrom?: string;
  gmailMessageFromName?: string;
  resultType?: string;
}

interface PartnerFileSourcePattern {
  sourceType: string;
  pattern: string;
  integrationId?: string | null;
  resultType?: string;
  confidence: number;
  usageCount: number;
  sourceTransactionIds?: string[];
  filenameExamples?: string[];
  createdAt?: Timestamp;
  lastUsedAt?: Timestamp;
  fromDomain?: string;
}

/** A learned file source pattern, as a File Connection names the one it created or counted. */
export interface TaughtPattern {
  sourceType: string;
  pattern: string;
  integrationId: string | null;
  resultType: string | null;
}

/**
 * What one connect taught, stored on its File Connection record as `taught`.
 * A record from before #606 has none.
 */
export interface ConnectionTaught {
  /** The Partner taught, or null when the pair had none. */
  partnerId: string | null;
  /** The email domain, only if this connect added it to the Partner. */
  emailDomain: string | null;
  /** The file source patterns this connect created or counted. An automated connect has none. */
  patterns: TaughtPattern[];
  /**
   * True from the connect's own write until its lesson has been learned and
   * recorded. A Rejection that finds it takes nothing back: nothing is known
   * to have been taught yet, and the record is not one from before #606.
   */
  pending?: true;
}

const NOTHING_TAUGHT: ConnectionTaught = { partnerId: null, emailDomain: null, patterns: [] };

/** What a record holds between the connect's write and its lesson. */
export const PENDING_TAUGHT: ConnectionTaught = { ...NOTHING_TAUGHT, pending: true };

export interface ConnectionLesson {
  origin: ConnectionOrigin;
  partnerId: string | null;
  transactionId: string;
  fileData: Data;
  sourceInfo?: FileConnectionSourceInfo;
}

export async function learnFromConnection(db: Db, userId: string, lesson: ConnectionLesson): Promise<ConnectionTaught> {
  const { partnerId } = lesson;
  if (!partnerId) return { ...NOTHING_TAUGHT };
  const directed = ORIGIN_RULES[lesson.origin].learning === "directed";
  const taught: ConnectionTaught = { partnerId, emailDomain: null, patterns: [] };
  try {
    await learnOnPartner(db, userId, partnerId, lesson, directed, taught);
  } catch (err) {
    console.error(`[fileConnections] Failed to learn from connection on partner ${partnerId}:`, err);
  }
  // yazzbert/FiBuKI-selfhost#166: the document just attached carries the
  // invoice date the invoice-to-transaction delay is derived from, so the one
  // Partner is learned again, history only, no AI call.
  if (directed) {
    try {
      await learnBillingCycleForPartner(db, userId, partnerId);
    } catch (err) {
      console.error(`[fileConnections] Failed to learn billing cycle for ${partnerId}:`, err);
    }
  }
  return taught;
}

async function learnOnPartner(
  db: Db,
  userId: string,
  partnerId: string,
  lesson: ConnectionLesson,
  directed: boolean,
  taught: ConnectionTaught
): Promise<void> {
  const { sourceInfo, fileData, transactionId } = lesson;
  const senderDomain =
    (directed && sourceInfo?.gmailMessageFrom ? extractEmailDomain(sourceInfo.gmailMessageFrom) : null) ??
    (typeof fileData.gmailSenderDomain === "string" && fileData.gmailSenderDomain.trim()
      ? fileData.gmailSenderDomain.toLowerCase().trim()
      : null);
  const searchPattern = directed ? sourceInfo?.searchPattern?.trim() : undefined;
  if (!senderDomain && !searchPattern) return;

  const partnerRef = db.collection("partners").doc(partnerId);
  const partnerSnap = await partnerRef.get();
  if (!partnerSnap.exists || partnerSnap.data()?.userId !== userId) return;
  const partnerData = partnerSnap.data()!;

  const now = Timestamp.now();
  const updates: Record<string, unknown> = { updatedAt: now };
  let changed = false;

  // The email domain goes through Partner email learning, its one writer (#631).
  if (senderDomain && (await addPartnerEmailDomain(db, userId, partnerId, senderDomain)) === "added") {
    taught.emailDomain = senderDomain;
  }

  if (directed) {
    const patterns = [...((partnerData.fileSourcePatterns || []) as PartnerFileSourcePattern[])];
    const filenameExample = typeof fileData.fileName === "string" ? fileData.fileName : undefined;
    const integrationId = sourceInfo?.gmailIntegrationId || null;
    let patternsChanged = false;

    // Gmail sender domain as a search pattern, only when the connect says the
    // File came from that sender.
    const fromDomain = sourceInfo?.gmailMessageFrom ? extractEmailDomain(sourceInfo.gmailMessageFrom) : null;
    if (fromDomain) {
      patternsChanged =
        upsertPattern(
          patterns,
          {
            sourceType: "gmail",
            pattern: `from:${fromDomain}`,
            integrationId,
            resultType: "gmail_attachment",
            confidence: 80,
            usageCount: 1,
            fromDomain,
          },
          transactionId,
          filenameExample,
          (p) =>
            (p.sourceType || "").toLowerCase() === "gmail" &&
            (p.integrationId || null) === integrationId &&
            ((p.pattern || "").toLowerCase() === `from:${fromDomain}` || p.fromDomain === fromDomain)
        ) || patternsChanged;
      taught.patterns.push({ sourceType: "gmail", pattern: `from:${fromDomain}`, integrationId, resultType: "gmail_attachment" });
    }

    // The search query that found the File.
    if (searchPattern) {
      const sourceType = sourceInfo?.sourceType || "gmail";
      const resultType = sourceInfo?.resultType || "gmail_attachment";
      patternsChanged =
        upsertPattern(
          patterns,
          { sourceType, pattern: searchPattern, integrationId, resultType, confidence: 85, usageCount: 1 },
          transactionId,
          filenameExample,
          (p) =>
            (p.sourceType || "").toLowerCase() === sourceType.toLowerCase() &&
            (p.pattern || "").toLowerCase() === searchPattern.toLowerCase() &&
            (p.integrationId || null) === integrationId &&
            (p.resultType || null) === (resultType || null)
        ) || patternsChanged;
      taught.patterns.push({ sourceType, pattern: searchPattern, integrationId, resultType: resultType || null });
    }

    if (patternsChanged) {
      updates.fileSourcePatterns = patterns;
      updates.fileSourcePatternsUpdatedAt = now;
      changed = true;
    }
  }

  if (changed) await partnerRef.update(updates);
}

/**
 * A removed File Connection that a search found counts one use less on the
 * Partner's learned file source pattern; a pattern with no use left goes.
 */
export async function unlearnFileSourcePattern(
  db: Db,
  userId: string,
  partnerId: string,
  transactionId: string,
  connection: Data
): Promise<void> {
  const sourceType = connection.sourceType as string | undefined;
  const searchPattern = connection.searchPattern as string | undefined;
  if (!sourceType || !searchPattern) return;
  await lowerPatternUse(db, userId, partnerId, transactionId, String(connection.fileId ?? ""), {
    sourceType,
    pattern: searchPattern,
    integrationId: (connection.gmailIntegrationId as string | undefined) ?? null,
    resultType: (connection.resultType as string | undefined) ?? null,
  });
}

const samePattern = (a: TaughtPattern, b: { sourceType?: string; pattern?: string }) =>
  a.sourceType === b.sourceType && a.pattern.toLowerCase() === String(b.pattern ?? "").toLowerCase();

/**
 * Whether another File Connection still on the Transaction counted the same
 * pattern for the Partner: two Files from one sender on one Transaction share
 * the pattern, and its list of Transactions names that Transaction once.
 */
async function countedByAnotherConnection(
  db: Db,
  userId: string,
  partnerId: string,
  transactionId: string,
  fileId: string,
  taught: TaughtPattern
): Promise<boolean> {
  const others = await db
    .collection("fileConnections")
    .where("userId", "==", userId)
    .where("transactionId", "==", transactionId)
    .get();
  return others.docs.some((doc) => {
    const data = doc.data();
    if (data.fileId === fileId) return false;
    const lesson = data.taught as ConnectionTaught | undefined;
    if (lesson && !lesson.pending) {
      return lesson.partnerId === partnerId && lesson.patterns.some((p) => samePattern(taught, p));
    }
    // A record with no lesson recorded: its own search pattern is what it counted.
    return samePattern(taught, { sourceType: data.sourceType, pattern: data.searchPattern });
  });
}

/**
 * One use less on the Partner's pattern; a pattern with no use left goes. The
 * pattern stays, and keeps the Transaction, while another File Connection on
 * that Transaction counted it too.
 */
async function lowerPatternUse(
  db: Db,
  userId: string,
  partnerId: string,
  transactionId: string,
  fileId: string,
  taught: TaughtPattern
): Promise<void> {
  const partnerRef = db.collection("partners").doc(partnerId);
  const partnerSnap = await partnerRef.get();
  if (!partnerSnap.exists || partnerSnap.data()?.userId !== userId) return;

  const patterns = (partnerSnap.data()!.fileSourcePatterns || []) as PartnerFileSourcePattern[];
  const index = patterns.findIndex((p) => {
    if (p.sourceType !== taught.sourceType) return false;
    if ((p.pattern || "").toLowerCase() !== taught.pattern.toLowerCase()) return false;
    if (taught.sourceType === "gmail" && (p.integrationId ?? null) !== (taught.integrationId ?? null)) {
      return false;
    }
    if (taught.resultType && p.resultType && p.resultType !== taught.resultType) return false;
    return true;
  });
  if (index < 0) return;

  const now = Timestamp.now();
  const target = patterns[index];
  const shared = await countedByAnotherConnection(db, userId, partnerId, transactionId, fileId, taught);
  const remainingTxIds = shared
    ? target.sourceTransactionIds || []
    : (target.sourceTransactionIds || []).filter((id) => id !== transactionId);
  const nextUsageCount = Math.max(shared ? 1 : 0, target.usageCount - 1);
  const next =
    nextUsageCount === 0 || remainingTxIds.length === 0
      ? patterns.filter((_, i) => i !== index)
      : patterns.map((p, i) =>
          i !== index
            ? p
            : {
                ...p,
                usageCount: nextUsageCount,
                confidence: Math.max(50, p.confidence - 5),
                sourceTransactionIds: remainingTxIds.slice(-20),
                lastUsedAt: now,
              }
        );

  await partnerRef.update({
    fileSourcePatterns: next,
    fileSourcePatternsUpdatedAt: now,
    updatedAt: now,
  });
}

export interface RejectedConnection {
  fileId: string;
  transactionId: string;
  /** The File as it was when the pair was taken apart. */
  fileData: Data;
  /** The removed File Connection record. */
  connection: Data;
  /** The Transaction's Partner when the pair was taken apart: who a legacy record taught. */
  transactionPartnerId: string | null;
}

/**
 * The Partner a lesson lives on today: a Partner merged into another since is
 * hidden, and the one that stays carries its domains and patterns, so the
 * lesson is taken back there. Null when it is not the User's.
 */
async function activePartnerId(db: Db, userId: string, partnerId: string): Promise<string | null> {
  let id = partnerId;
  for (let hop = 0; hop < 10; hop++) {
    const snap = await db.collection("partners").doc(id).get();
    if (!snap.exists || snap.data()?.userId !== userId) return null;
    const mergedInto = snap.data()?.mergedInto;
    if (typeof mergedInto !== "string" || !mergedInto || mergedInto.includes("/")) return id;
    id = mergedInto;
  }
  return null;
}

/**
 * A Rejection takes back what the connect taught (#606). Called after the
 * Unlink has committed, and after `unlearnFileSourcePattern`, which every
 * Unlink runs for the record's search pattern.
 *
 * - The email domain goes when this connect added it and no remaining File
 *   Connection of that Partner has a File from that sender: shared evidence
 *   wins.
 * - The other patterns the connect created or counted lose one use.
 * - A record still pending (its lesson not learned yet) takes nothing back;
 *   the writer does it once the lesson has landed.
 * - A record from before #606 holds no `taught`: the File's sender domain and
 *   the Transaction's Partner stand in, under the same shared-evidence rule.
 *
 * Only what the connect itself added is taken back. A domain File Partner
 * matching learned from the File before the connect (the usual order on
 * upload) was not taught by the File Connection: the connect finds it there
 * and records no domain, so rejecting the pair leaves it. That lesson rests on
 * the File's Partner, which a Rejection of the File and Transaction pair does
 * not dispute.
 */
export async function unlearnFromRejection(db: Db, userId: string, rejected: RejectedConnection): Promise<void> {
  const taught = rejected.connection.taught as ConnectionTaught | undefined;
  if (taught?.pending) return;
  const taughtPartnerId = taught ? taught.partnerId : rejected.transactionPartnerId;
  if (!taughtPartnerId) return;
  const partnerId = await activePartnerId(db, userId, taughtPartnerId);
  if (!partnerId) return;
  const domain = taught
    ? normalizeEmailDomain(taught.emailDomain) || null
    : normalizeEmailDomain(rejected.fileData.gmailSenderDomain) || null;

  if (domain && !(await domainStillSupported(db, userId, partnerId, domain, rejected))) {
    await removePartnerEmailDomain(db, userId, partnerId, domain);
  }

  const recordPattern = { sourceType: rejected.connection.sourceType as string | undefined, pattern: rejected.connection.searchPattern as string | undefined };
  for (const pattern of taught?.patterns ?? []) {
    // The record's own search pattern lost its use with the Unlink already.
    if (samePattern(pattern, recordPattern)) continue;
    await lowerPatternUse(db, userId, partnerId, rejected.transactionId, rejected.fileId, pattern);
  }
}

/**
 * Whether another File Connection of the Partner has a File from the sender
 * domain. The Partner's File Connections are the pairs whose Transaction or
 * whose File has that Partner; the rejected pair is gone from both id lists
 * by now. A File is from the sender when its own sender domain or the sender
 * its File Connection was found under (`gmailMessageFrom` on the record) is
 * that domain, both read the way a connect reads them.
 */
async function domainStillSupported(
  db: Db,
  userId: string,
  partnerId: string,
  domain: string,
  rejected: RejectedConnection
): Promise<boolean> {
  const [transactions, partnerFiles] = await Promise.all([
    db.collection("transactions").where("userId", "==", userId).where("partnerId", "==", partnerId).get(),
    db.collection("files").where("userId", "==", userId).where("partnerId", "==", partnerId).get(),
  ]);
  const pairs = new Map<string, { fileId: string; transactionId: string }>();
  const add = (fileId: unknown, transactionId: unknown) => {
    if (typeof fileId !== "string" || !fileId || typeof transactionId !== "string" || !transactionId) return;
    if (fileId === rejected.fileId && transactionId === rejected.transactionId) return;
    pairs.set(`${fileId}|${transactionId}`, { fileId, transactionId });
  };
  const files = new Map<string, Data>(partnerFiles.docs.map((d) => [d.id, d.data()]));
  for (const t of transactions.docs) for (const fileId of t.data().fileIds ?? []) add(fileId, t.id);
  for (const f of partnerFiles.docs) for (const transactionId of f.data().transactionIds ?? []) add(f.id, transactionId);

  for (const { fileId, transactionId } of pairs.values()) {
    let file = files.get(fileId);
    if (!file) {
      const snap = await db.collection("files").doc(fileId).get();
      if (!snap.exists || snap.data()?.userId !== userId) continue;
      file = snap.data()!;
      files.set(fileId, file);
    }
    if (file.deletedAt || file.purgedAt) continue;
    if (!(Array.isArray(file.transactionIds) && file.transactionIds.includes(transactionId))) continue;
    if (normalizeEmailDomain(file.gmailSenderDomain) === domain) return true;
    const record = await db.collection("fileConnections").doc(connectionDocId(fileId, transactionId)).get();
    const from = record.exists && record.data()?.userId === userId ? record.data()?.gmailMessageFrom : null;
    if (typeof from === "string" && extractEmailDomain(from) === domain) return true;
  }
  return false;
}

function extractEmailDomain(email: string): string | null {
  if (!email) return null;
  const match = email.toLowerCase().match(/@([a-z0-9.-]+\.[a-z]{2,})/i);
  return match ? match[1] : null;
}

function upsertPattern(
  patterns: PartnerFileSourcePattern[],
  incoming: PartnerFileSourcePattern,
  transactionId: string,
  filenameExample: string | undefined,
  matcher: (pattern: PartnerFileSourcePattern) => boolean
): boolean {
  const now = Timestamp.now();
  const index = patterns.findIndex(matcher);

  if (index >= 0) {
    const current = patterns[index];
    patterns[index] = {
      ...current,
      sourceType: incoming.sourceType || current.sourceType,
      pattern: incoming.pattern || current.pattern,
      integrationId: incoming.integrationId ?? current.integrationId ?? null,
      resultType: incoming.resultType || current.resultType,
      confidence: Math.max(current.confidence || 0, incoming.confidence || 0),
      usageCount: (current.usageCount || 0) + 1,
      sourceTransactionIds: appendUnique(current.sourceTransactionIds || [], transactionId, 20),
      filenameExamples: filenameExample
        ? appendUnique(current.filenameExamples || [], filenameExample, 10)
        : current.filenameExamples || [],
      createdAt: current.createdAt || now,
      lastUsedAt: now,
    };
    // Only a sender pattern has one; an undefined field fails the whole update.
    const fromDomain = incoming.fromDomain || current.fromDomain;
    if (fromDomain) patterns[index].fromDomain = fromDomain;
    else delete patterns[index].fromDomain;
    return true;
  }

  patterns.push({
    ...incoming,
    usageCount: 1,
    sourceTransactionIds: [transactionId],
    filenameExamples: filenameExample ? [filenameExample] : [],
    createdAt: now,
    lastUsedAt: now,
  });
  return true;
}

function appendUnique(existing: string[], next: string, maxItems: number): string[] {
  const merged = [...existing.filter(Boolean)];
  if (!merged.includes(next)) merged.push(next);
  return merged.slice(-maxItems);
}
