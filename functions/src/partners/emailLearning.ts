/**
 * Partner email learning (#631, ADR-0016): the only code that adds or removes a
 * Partner's email domains (`emailDomains`) and email search patterns
 * (`emailSearchPatterns`).
 *
 * Every writer goes through here: what a File Connection teaches, File Partner
 * matching, the Gmail learn-pattern and disconnect routes, and the two
 * callables behind the connect overlay's "add this domain" and the Partner
 * panel's "remove this pattern" (emailLearningCallables.ts).
 *
 * Each change is one transaction on the Partner, so two that run at once both
 * land: a pattern is found by its text, never by its position in the list,
 * which another writer may have moved. A domain change stamps
 * `emailDomainsUpdatedAt`; the changed list is what re-runs File matching for
 * the Partner (matching/onPartnerUpdate.ts).
 *
 * Only the User's own Partners learn. A Global Partner, another User's or a
 * missing one answers `not-found` and nothing is written.
 *
 * Imported by Next routes, so no `firebase-functions` here.
 * `__tests__/emailLearning-one-writer.test.ts` fails on a writer outside it.
 */

import { FieldValue, Timestamp } from "firebase-admin/firestore";

type Db = FirebaseFirestore.Firestore;

const PARTNERS = "partners";

export interface EmailSearchPattern {
  pattern: string;
  integrationIds: string[];
  confidence: number;
  sourceTransactionId?: string;
  createdAt?: Timestamp;
  usageCount?: number;
}

/** `added` / `removed`: the list changed. `unchanged`: it already was so. `not-found`: not the User's Partner. */
export type LearningOutcome = "added" | "removed" | "unchanged" | "not-found";

/** A domain as it is stored: lower case, no surrounding space. Empty when it is no text. */
export function normalizeEmailDomain(domain: unknown): string {
  return typeof domain === "string" ? domain.toLowerCase().trim() : "";
}

const patternKey = (pattern: unknown) => (typeof pattern === "string" ? pattern.toLowerCase().trim() : "");

function isDocId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && !id.includes("/");
}

/** Add an email domain to the User's Partner. Adding one it has changes nothing. */
export async function addPartnerEmailDomain(
  db: Db,
  userId: string,
  partnerId: string,
  domain: string
): Promise<LearningOutcome> {
  const value = normalizeEmailDomain(domain);
  if (!value || !isDocId(partnerId)) return "not-found";
  const ref = db.collection(PARTNERS).doc(partnerId);
  return db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    if (!snap.exists || snap.data()?.userId !== userId) return "not-found";
    if (((snap.data()?.emailDomains as string[] | undefined) ?? []).includes(value)) return "unchanged";
    const now = Timestamp.now();
    t.update(ref, { emailDomains: FieldValue.arrayUnion(value), emailDomainsUpdatedAt: now, updatedAt: now });
    return "added";
  });
}

/** Remove an email domain from the User's Partner, by its value. */
export async function removePartnerEmailDomain(
  db: Db,
  userId: string,
  partnerId: string,
  domain: string
): Promise<LearningOutcome> {
  const value = normalizeEmailDomain(domain);
  if (!value || !isDocId(partnerId)) return "not-found";
  const ref = db.collection(PARTNERS).doc(partnerId);
  return db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    if (!snap.exists || snap.data()?.userId !== userId) return "not-found";
    const stored = ((snap.data()?.emailDomains as string[] | undefined) ?? []).filter(
      (d) => normalizeEmailDomain(d) === value
    );
    if (stored.length === 0) return "unchanged";
    const now = Timestamp.now();
    t.update(ref, { emailDomains: FieldValue.arrayRemove(...stored), emailDomainsUpdatedAt: now, updatedAt: now });
    return "removed";
  });
}

/**
 * Learn an email search pattern. A pattern the Partner has (same text, case
 * and surrounding space aside) gains confidence, one use and the integrations;
 * a new one is appended.
 */
export async function learnPartnerEmailSearchPattern(
  db: Db,
  userId: string,
  partnerId: string,
  learned: { pattern: string; integrationIds: string[]; confidence: number; sourceTransactionId?: string }
): Promise<LearningOutcome> {
  const key = patternKey(learned.pattern);
  if (!key || !isDocId(partnerId)) return "not-found";
  const ref = db.collection(PARTNERS).doc(partnerId);
  return db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    if (!snap.exists || snap.data()?.userId !== userId) return "not-found";
    const patterns = [...((snap.data()?.emailSearchPatterns as EmailSearchPattern[] | undefined) ?? [])];
    const index = patterns.findIndex((p) => patternKey(p.pattern) === key);
    const now = Timestamp.now();
    if (index >= 0) {
      const existing = patterns[index];
      patterns[index] = {
        ...existing,
        integrationIds: Array.from(new Set([...(existing.integrationIds || []), ...learned.integrationIds])),
        confidence: Math.min(100, (existing.confidence || 60) + 10),
        usageCount: (existing.usageCount || 0) + 1,
      };
    } else {
      patterns.push({
        pattern: learned.pattern.trim(),
        integrationIds: learned.integrationIds,
        confidence: learned.confidence,
        ...(learned.sourceTransactionId ? { sourceTransactionId: learned.sourceTransactionId } : {}),
        createdAt: now,
        usageCount: 1,
      });
    }
    t.update(ref, { emailSearchPatterns: patterns, emailPatternsUpdatedAt: now, updatedAt: now });
    return "added";
  });
}

/** Remove an email search pattern by its text, wherever it stands in the list. */
export async function removePartnerEmailSearchPattern(
  db: Db,
  userId: string,
  partnerId: string,
  pattern: string
): Promise<LearningOutcome> {
  const key = patternKey(pattern);
  if (!key || !isDocId(partnerId)) return "not-found";
  const ref = db.collection(PARTNERS).doc(partnerId);
  return db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    if (!snap.exists || snap.data()?.userId !== userId) return "not-found";
    const patterns = (snap.data()?.emailSearchPatterns as EmailSearchPattern[] | undefined) ?? [];
    const kept = patterns.filter((p) => patternKey(p.pattern) !== key);
    if (kept.length === patterns.length) return "unchanged";
    const now = Timestamp.now();
    t.update(ref, { emailSearchPatterns: kept, emailPatternsUpdatedAt: now, updatedAt: now });
    return "removed";
  });
}

/**
 * A disconnected Mail Integration leaves every Partner's patterns: its id is
 * taken off each, and a pattern with no integration left goes.
 */
export async function removeIntegrationFromEmailSearchPatterns(
  db: Db,
  userId: string,
  integrationId: string
): Promise<void> {
  const partners = await db.collection(PARTNERS).where("userId", "==", userId).get();
  for (const partner of partners.docs) {
    const listed = ((partner.data().emailSearchPatterns as EmailSearchPattern[] | undefined) ?? []).some((p) =>
      (p.integrationIds || []).includes(integrationId)
    );
    if (!listed) continue;
    await db.runTransaction(async (t) => {
      const snap = await t.get(partner.ref);
      if (!snap.exists || snap.data()?.userId !== userId) return;
      const patterns = (snap.data()?.emailSearchPatterns as EmailSearchPattern[] | undefined) ?? [];
      const kept = patterns
        .map((p) => ({ ...p, integrationIds: (p.integrationIds || []).filter((id) => id !== integrationId) }))
        .filter((p) => p.integrationIds.length > 0);
      if (JSON.stringify(kept) === JSON.stringify(patterns)) return;
      const now = Timestamp.now();
      t.update(partner.ref, { emailSearchPatterns: kept, emailPatternsUpdatedAt: now, updatedAt: now });
    });
  }
}
