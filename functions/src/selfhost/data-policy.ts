/**
 * Client data-plane access policy, enforced server-side by data-plane.ts.
 * This is the source of truth for what a browser may read or write. It began
 * as a mirror of firestore.rules; those now only lock the retained Firebase
 * project (the frozen rollback anchor) to deny-all.
 * Sibling of manifest.ts: additive, loud on anything unlisted.
 *
 * Access levels:
 *   owner   row-scoped: data.userId === auth.uid (queries get the owner
 *           filter INJECTED server-side — the rules trusted the client to
 *           add where("userId","==",uid) on list; we don't). A read level
 *           only: see WriteAccess.
 *   uidKey  doc id === auth.uid (subscriptions/{uid}). A read level only too.
 *   authed  any authenticated user
 *   admin   auth token carries admin: true
 *   none    denied for the client (Cloud-Functions-only in the rules)
 *
 * The users/{uid}/... subtree is handled separately (SUBTREE_POLICIES):
 * path uid must equal auth.uid, then the first subcollection name decides.
 * Collections of excluded modules (billing/expand/referral/MFA) are simply
 * unlisted -> denied.
 */

export type Access = "owner" | "uidKey" | "authed" | "admin" | "none";

/**
 * What a client write may be granted at. Not `owner`: no table is
 * owner-writable since #631 (the browser reads domain data and the server
 * writes it, ADR-0016), so the data plane's owner-write path (the userId
 * stamp on create, ownership of the existing row on update and delete) was
 * removed with #849. The writes the browser keeps are scoped by their path
 * (users/{uid}/..., `authed` below it) or by the admin claim, never by a row's
 * userId. A table that needs owner writes again brings that path back, with
 * its cross-user tests, in the same change; the data plane refuses a write
 * that names `owner` (data-plane.test.ts).
 *
 * Not `uidKey` either: the data plane's doc-id check keys off the READ level,
 * so as a write level beside another read level it would check nothing and
 * let anyone write any id. No table writes at it (subscriptions are read-only).
 */
export type WriteAccess = "authed" | "admin" | "none";

export interface CollectionPolicy {
  read: Access;
  create: WriteAccess;
  update: WriteAccess;
  delete: WriteAccess;
  /**
   * When set, a client update may write only these top-level fields: an
   * update or merge-set naming any other field is refused, and so is a set
   * that would replace the whole document.
   */
  updateFields?: readonly string[];
}

// No table is owner-writable: the browser reads domain data and the server
// writes it (ADR-0016). `owner` is a read level only (WriteAccess, #849).
const ownerReadOnly: CollectionPolicy = { read: "owner", create: "none", update: "none", delete: "none" };
const adminOnly: CollectionPolicy = { read: "admin", create: "admin", update: "admin", delete: "admin" };
const denied: CollectionPolicy = { read: "none", create: "none", update: "none", delete: "none" };

export const TOP_LEVEL_POLICIES: Readonly<Record<string, CollectionPolicy>> = {
  // Bank Accounts: the routes write through the server (#813) and the browser's last
  // writer is gone (#634).
  sources: ownerReadOnly,
  // Read-only since #794: a Transaction in the Closed stretch refuses every change, and only
  // the callables check that. browser-writes.test.ts holds no browser writer remains.
  transactions: ownerReadOnly,
  // Files: every change is a callable; the browser's last writer is gone (#635).
  files: ownerReadOnly,
  // Partners: every change is a callable; the last browser writers, a Partner's
  // email domains and search patterns, went to Partner email learning (#631).
  partners: ownerReadOnly,
  // No-document Categories: written only by their module on the server
  // (functions/src/noReceiptCategories, #629).
  noReceiptCategories: ownerReadOnly,
  // File Connections are written only by their one writer on the server (#612).
  fileConnections: ownerReadOnly,

  // The browser reads domain data; only the server writes it (ADR-0016). These
  // lost their last browser writer in #625.
  emailIntegrations: ownerReadOnly,
  agentSearchSessions: ownerReadOnly,
  aiUsage: ownerReadOnly,
  precisionSearchQueue: ownerReadOnly,
  // Their four callables are the only writers (#626).
  inboundEmailAddresses: ownerReadOnly,
  // Remapping an Import saves its mappings in applyImportRemap (#628).
  imports: ownerReadOnly,

  invoices: ownerReadOnly,
  functionCalls: ownerReadOnly,
  gmailSyncQueue: ownerReadOnly,
  gmailSyncHistory: ownerReadOnly,
  // Folder Integrations (ADR-0009): the screen reads them, only callables write.
  folderIntegrations: ownerReadOnly,
  inboundEmailLogs: ownerReadOnly,
  userExports: ownerReadOnly,
  userImports: ownerReadOnly,
  bmdExports: ownerReadOnly,
  apiKeys: ownerReadOnly,
  mfaAuditLogs: ownerReadOnly,

  subscriptions: { read: "uidKey", create: "none", update: "none", delete: "none" },
  config: { read: "authed", create: "none", update: "none", delete: "none" },
  globalPartners: { read: "authed", create: "admin", update: "admin", delete: "admin" },

  allowedEmails: adminOnly,
  promotionCandidates: adminOnly,
  accessRequests: { read: "admin", create: "none", update: "none", delete: "none" },

  // Signup attribution (GTM Phase 1): first-touch UTM + referrer per user,
  // written only by the recordSignupAttribution callable (Admin SDK, which
  // bypasses this policy). Admins read it for the go-to-market earmark; clients
  // never write it. On self-host the GROWTH module is unmounted (manifest.ts),
  // so nothing writes here and admin reads an empty collection.
  signupAttribution: adminOnly,

  // Explicitly denied (rules: allow read, write: if false) — listed so a
  // future edit consciously flips them instead of "fixing" a 403.
  emailTokens: denied,
  // OAuth for connected apps (functions/src/oauth): registered clients and one-time
  // authorization codes. Server-only; the grants themselves live in apiKeys.
  oauthClients: denied,
  oauthCodes: denied,
  oauthRateLimits: denied,
  folderTokens: denied,
  folderEntries: denied,
  invoiceShares: denied,
  // ECB reference rates (#92): server-side only, and not user data at all.
  fxReferenceRates: denied,
  // The shared benchmark data (functions/src/benchmark): consent records,
  // versions with real bank lines, and the download log. Server-only; the
  // admin callables and the download route are the only doors.
  benchmarkMembers: denied,
  benchmarkVersions: denied,
  benchmarkDownloads: denied,
};

/**
 * transactions/{id}/history is the only client-visible subcollection outside
 * users/: readable/creatable when authenticated, entries immutable. The
 * entries carry no userId, so data-plane.ts additionally requires the parent
 * transaction to be the caller's (firestore.rules never did).
 */
export const TRANSACTION_HISTORY_POLICY: CollectionPolicy = {
  read: "authed",
  create: "authed",
  update: "none",
  delete: "none",
};

/**
 * Single documents inside a users/{uid}/<subtree> that are stricter than the subtree, keyed
 * "<subtree>/<docId>". Checked before SUBTREE_POLICIES.
 */
export const SUBTREE_DOC_POLICIES: Readonly<Record<string, CollectionPolicy>> = {
  // Onboarding state is decided on the server (onboarding/onboardingState.ts) and changed through
  // callables. The client only reads it: a client write could mark steps done or change where the
  // user came from.
  "settings/onboarding": { read: "authed", create: "none", update: "none", delete: "none" },
  // The business identity: the screens read it, only its module on the server writes it
  // (functions/src/identity, #632, ADR-0016). A client write replaced the whole document
  // and wiped the FinanzOnline status the server keeps in it.
  "settings/userData": { read: "authed", create: "none", update: "none", delete: "none" },
  // The lock every invoice-number claim goes through (invoicing/numberAllocator.ts). Server-only:
  // nothing on it is the client's to read or change.
  "settings/invoiceNumbering": { read: "none", create: "none", update: "none", delete: "none" },
  // The lock that keeps a User at one active inbound email address
  // (email-inbound/inboundAddressCallables.ts, #626). Server-only, like the one above.
  "settings/inboundEmail": { read: "none", create: "none", update: "none", delete: "none" },
  // Fiscal Years (#794, ADR-0018): the settings page reads them; only their writer
  // (fiscalYears/fiscalYears.ts) changes them, because every change appends a record.
  "settings/fiscalYears": { read: "authed", create: "none", update: "none", delete: "none" },
  // What the hint about Files before Tracked From already showed (#805); read and written
  // only by its callables (fiscalYears/untrackedImportCallables.ts).
  "settings/untrackedFilesHint": { read: "none", create: "none", update: "none", delete: "none" },
};

/** users/{uid}/<name>/... — uid must equal auth.uid, then this table. */
export const SUBTREE_POLICIES: Readonly<Record<string, CollectionPolicy>> = {
  settings: { read: "authed", create: "authed", update: "authed", delete: "authed" },
  // Created and pruned only on the server; the browser only marks one or all read
  // (markNotificationRead / markAllNotificationsRead write readAt; ADR-0016, #711).
  notifications: { read: "authed", create: "none", update: "authed", delete: "none", updateFields: ["readAt"] },
  chatSessions: { read: "authed", create: "authed", update: "authed", delete: "authed" },
  // Read by the reports screen; written only on the server (ADR-0016, #625).
  reports: { read: "authed", create: "none", update: "none", delete: "none" },
  // The WebAuthn challenge a passkey signature is verified against. Written
  // only by generatePasskey*Options; a client that could write it could set it
  // to the challenge of an assertion it captured earlier and replay that.
  passkeyChallenge: denied,
  workerRequests: { read: "authed", create: "authed", update: "authed", delete: "authed" },
  // Read by the settings screen; changed only by the MFA callables, which
  // verify the factor first. A client write here would let a signed-in session
  // switch the account's MFA off without ever presenting it.
  mfaSettings: { read: "authed", create: "none", update: "none", delete: "none" },
  workerRuns: { read: "authed", create: "none", update: "none", delete: "none" },
  directionSweeps: { read: "authed", create: "none", update: "none", delete: "none" },
  passkeys: { read: "authed", create: "none", update: "none", delete: "none" },
  backupCodes: denied,
  system: denied, // learningQueue etc. — server-only
  // Stored No-document Category lessons (#848): server-only jobs that carry
  // bank-line text; written with the row, run and deleted by the server.
  categoryLessons: denied,
};

/**
 * The users/{uid} document itself, when uid matches: read only. The browser
 * never creates or updates it; the server does (ADR-0016, #625, #711).
 */
export const USER_DOC_POLICY: CollectionPolicy = {
  read: "authed",
  create: "none",
  update: "none",
  delete: "none",
};

/** The admin bit, read the one way the data plane and the change stream both use. */
export function isAdminToken(token: Record<string, unknown> | undefined): boolean {
  return token?.admin === true;
}

/**
 * Who may read one document, derived from the policies above. This is what the
 * realtime change stream routes on, so a write is announced to the browsers
 * that could read it and to nobody else.
 *
 * It must stay a projection of the read rules, never a second set of them:
 * that is why it lives here and reads the same tables. Getting it too wide only
 * costs requests (a tab asks about a document and is told it does not match).
 * Getting it too narrow costs freshness, never correctness: every listen still
 * revalidates in full on the safety-net timer, so a missed frame heals.
 *
 *   users/{uid} and users/{uid}/...   that uid
 *   owner                             the userId before and after the write,
 *                                     so a document changing hands reaches both
 *   uidKey                            the doc id
 *   admin                             admins
 *   authed                            everyone in the tenant
 *   none, unlisted, other subtrees    nobody (no client can read it)
 *   transactions/{id}/history         nobody (owner is the parent, see below)
 */
export type ReadAudience =
  | { kind: "users"; uids: string[] }
  | { kind: "admins" }
  | { kind: "everyone" }
  | { kind: "nobody" };

export function readAudience(
  collectionPath: string,
  id: string,
  versions: ReadonlyArray<Record<string, unknown> | undefined>,
): ReadAudience {
  const segs = collectionPath.split("/");

  if (segs[0] === "users") {
    // users/{uid} itself, or anything below it: the path names the reader.
    const uid = segs.length === 1 ? id : segs[1];
    return { kind: "users", uids: [uid] };
  }
  if (segs.length === 3 && segs[0] === "transactions" && segs[2] === "history") {
    // Readable only by the parent transaction's owner (data-plane.ts), and an
    // entry carries no userId to name them. "Everyone" announced every edit
    // to every user; nobody costs only freshness, and no client listens here.
    return { kind: "nobody" };
  }
  if (segs.length !== 1) return { kind: "nobody" };

  const policy = TOP_LEVEL_POLICIES[segs[0]];
  return policy ? audienceFor(policy.read, id, versions) : { kind: "nobody" };
}

function audienceFor(
  access: Access,
  id: string,
  versions: ReadonlyArray<Record<string, unknown> | undefined>,
): ReadAudience {
  switch (access) {
    case "owner": {
      const uids = [
        ...new Set(
          versions
            .map((v) => v?.userId)
            .filter((u): u is string => typeof u === "string" && u.length > 0),
        ),
      ];
      // No owner on either side: the owner filter hides it from every client.
      return uids.length ? { kind: "users", uids } : { kind: "nobody" };
    }
    case "uidKey":
      return { kind: "users", uids: [id] };
    case "admin":
      return { kind: "admins" };
    case "authed":
      return { kind: "everyone" };
    case "none":
      return { kind: "nobody" };
  }
}
