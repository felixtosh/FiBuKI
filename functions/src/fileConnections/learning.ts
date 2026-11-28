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
import { ORIGIN_RULES, type ConnectionOrigin } from "./rules";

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
}

const NOTHING_TAUGHT: ConnectionTaught = { partnerId: null, emailDomain: null, patterns: [] };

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
  await lowerPatternUse(db, userId, partnerId, transactionId, {
    sourceType,
    pattern: searchPattern,
    integrationId: (connection.gmailIntegrationId as string | undefined) ?? null,
    resultType: (connection.resultType as string | undefined) ?? null,
  });
}

/** One use less on the Partner's pattern; a pattern with no use left goes. */
async function lowerPatternUse(
  db: Db,
  userId: string,
  partnerId: string,
  transactionId: string,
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
  const remainingTxIds = (target.sourceTransactionIds || []).filter((id) => id !== transactionId);
  const nextUsageCount = Math.max(0, target.usageCount - 1);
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
 * A Rejection takes back what the connect taught (#606). Called after the
 * Unlink has committed, and after `unlearnFileSourcePattern`, which every
 * Unlink runs for the record's search pattern.
 *
 * - The email domain goes when this connect added it and no remaining File
 *   Connection of that Partner has a File from that sender: shared evidence
 *   wins.
 * - The other patterns the connect created or counted lose one use.
 * - A record from before #606 holds no `taught`: the File's sender domain and
 *   the Transaction's Partner stand in, under the same shared-evidence rule.
 */
export async function unlearnFromRejection(db: Db, userId: string, rejected: RejectedConnection): Promise<void> {
  const taught = rejected.connection.taught as ConnectionTaught | undefined;
  const partnerId = taught ? taught.partnerId : rejected.transactionPartnerId;
  if (!partnerId) return;
  const domain = taught ? taught.emailDomain : normalizeEmailDomain(rejected.fileData.gmailSenderDomain) || null;

  if (domain && !(await domainStillSupported(db, userId, partnerId, domain, rejected))) {
    await removePartnerEmailDomain(db, userId, partnerId, domain);
  }

  const recordPattern = String(rejected.connection.searchPattern ?? "").toLowerCase();
  const recordSourceType = rejected.connection.sourceType as string | undefined;
  for (const pattern of taught?.patterns ?? []) {
    // The record's own search pattern lost its use with the Unlink already.
    if (pattern.sourceType === recordSourceType && pattern.pattern.toLowerCase() === recordPattern) continue;
    await lowerPatternUse(db, userId, partnerId, rejected.transactionId, pattern);
  }
}

/**
 * Whether another File Connection of the Partner has a File from the sender
 * domain: a File from that sender, still connected to a Transaction, where the
 * Transaction's or the File's Partner is that Partner. The rejected pair is
 * gone from both id lists by now.
 */
async function domainStillSupported(
  db: Db,
  userId: string,
  partnerId: string,
  domain: string,
  rejected: RejectedConnection
): Promise<boolean> {
  const fromSender = await db.collection("files").where("userId", "==", userId).where("gmailSenderDomain", "==", domain).get();
  const files = new Map<string, Data>(fromSender.docs.map((d) => [d.id, d.data()]));
  // The rejected File itself may be connected elsewhere; its stored domain may differ in case.
  const own = await db.collection("files").doc(rejected.fileId).get();
  if (own.exists && normalizeEmailDomain(own.data()?.gmailSenderDomain) === domain) files.set(own.id, own.data()!);

  for (const [fileId, file] of files) {
    if (file.deletedAt || file.purgedAt) continue;
    const transactionIds = (Array.isArray(file.transactionIds) ? (file.transactionIds as string[]) : []).filter(
      (id) => !(fileId === rejected.fileId && id === rejected.transactionId)
    );
    if (transactionIds.length === 0) continue;
    if (file.partnerId === partnerId) return true;
    for (const transactionId of transactionIds) {
      const tx = await db.collection("transactions").doc(transactionId).get();
      if (tx.exists && tx.data()?.userId === userId && tx.data()?.partnerId === partnerId) return true;
    }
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
      fromDomain: incoming.fromDomain || current.fromDomain,
    };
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
