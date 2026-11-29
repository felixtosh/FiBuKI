/**
 * The report of suspect learned email domains (#606): a read for an admin.
 *
 * A File Connection teaches its Partner the File's sender domain. Before
 * #606 nothing took a wrong lesson back, so stored domains may be wrong. This
 * lists the two shapes a wrong lesson leaves and removes nothing.
 */

import { createCallable, HttpsError } from "../utils/createCallable";
import { isAdminCaller } from "../utils/adminCaller";

type Db = FirebaseFirestore.Firestore;

export interface EmailDomainSuspects {
  /** One domain on two or more of the User's Partners. */
  domainsOnSeveralPartners: Array<{ domain: string; partners: Array<{ partnerId: string; partnerName: string }> }>;
  /** A domain on a Partner that has no File from that sender. */
  domainsWithoutFile: Array<{ partnerId: string; partnerName: string; domain: string }>;
}

const lower = (value: unknown) => (typeof value === "string" ? value.toLowerCase().trim() : "");

export async function emailDomainSuspects(db: Db, userId: string): Promise<EmailDomainSuspects> {
  const [partners, files, transactions] = await Promise.all([
    db.collection("partners").where("userId", "==", userId).get(),
    db.collection("files").where("userId", "==", userId).get(),
    db.collection("transactions").where("userId", "==", userId).get(),
  ]);

  const partnerOfTransaction = new Map<string, string>();
  for (const t of transactions.docs) {
    const partnerId = t.data().partnerId;
    if (typeof partnerId === "string" && partnerId) partnerOfTransaction.set(t.id, partnerId);
  }
  // Sender domain -> the Partners that have a File from it: the File's own
  // Partner, and the Partner of each Transaction the File is connected to.
  const partnersWithFile = new Map<string, Set<string>>();
  for (const f of files.docs) {
    const data = f.data();
    const domain = lower(data.gmailSenderDomain);
    if (!domain || data.deletedAt || data.purgedAt) continue;
    const holders = partnersWithFile.get(domain) ?? new Set<string>();
    if (typeof data.partnerId === "string" && data.partnerId) holders.add(data.partnerId);
    for (const transactionId of Array.isArray(data.transactionIds) ? (data.transactionIds as string[]) : []) {
      const partnerId = partnerOfTransaction.get(transactionId);
      if (partnerId) holders.add(partnerId);
    }
    partnersWithFile.set(domain, holders);
  }

  const byDomain = new Map<string, Array<{ partnerId: string; partnerName: string }>>();
  const domainsWithoutFile: EmailDomainSuspects["domainsWithoutFile"] = [];
  // A Partner merged into another, or switched off, takes no part in matching:
  // its stored domains are not live evidence.
  const live = partners.docs.filter((p) => !p.data().mergedInto && p.data().isActive !== false);
  const sorted = [...live].sort((a, b) => a.id.localeCompare(b.id));
  for (const p of sorted) {
    const partnerName = String(p.data().name ?? p.id);
    const domains = Array.isArray(p.data().emailDomains) ? (p.data().emailDomains as unknown[]) : [];
    for (const domain of [...new Set(domains.map(lower).filter(Boolean))].sort()) {
      byDomain.set(domain, [...(byDomain.get(domain) ?? []), { partnerId: p.id, partnerName }]);
      if (!partnersWithFile.get(domain)?.has(p.id)) domainsWithoutFile.push({ partnerId: p.id, partnerName, domain });
    }
  }

  return {
    domainsOnSeveralPartners: [...byDomain]
      .filter(([, holders]) => holders.length > 1)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([domain, holders]) => ({ domain, partners: holders })),
    domainsWithoutFile,
  };
}

export const listEmailDomainSuspectsCallable = createCallable<{ userId?: string }, EmailDomainSuspects>(
  { name: "listEmailDomainSuspects", timeoutSeconds: 120 },
  async (ctx, request) => {
    if (!isAdminCaller(ctx.request.auth)) {
      throw new HttpsError("permission-denied", "Only admins can read this report");
    }
    const target = typeof request.userId === "string" && request.userId ? request.userId : ctx.userId;
    return emailDomainSuspects(ctx.db, target);
  }
);
