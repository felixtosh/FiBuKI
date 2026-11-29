/**
 * Work item 6, slice A — client data plane over a real socket.
 *
 * Covers: auth requirement, owner-filter injection on queries (rules
 * trusted the client's where; we don't), where/orderBy/limit/dotted
 * fields/__name__ translation, uidKey + users-subtree + serverOnly +
 * unlisted policy enforcement, wire Timestamp round-trip, sentinel writes
 * (serverTimestamp/increment/arrayUnion/arrayRemove/deleteField), batch
 * atomicity surface, ifUnchanged preconditions (the client runTransaction
 * seam), delete idempotency, and that client-style writes fire the SAME
 * trigger bus the backend chains run on.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";

// `owner` is a read level only (#849): no table is owner-writable (ADR-0016),
// so the data plane has no write path for it. This table names it for every
// write anyway, as a cast or a plain-JS edit could, so the test can show the
// data plane refuses such a write instead of letting it through unchecked.
// The write mechanics (sentinels, merge, batches, preconditions) run on the
// chat sessions, which the browser still writes. data-policy.test.ts holds the
// real policy.
vi.mock("./data-policy", async (original) => {
  const actual = await original<typeof import("./data-policy")>();
  return {
    ...actual,
    TOP_LEVEL_POLICIES: {
      ...actual.TOP_LEVEL_POLICIES,
      strayOwnerRows: { read: "owner", create: "owner", update: "owner", delete: "owner" },
      // Same for uidKey: its id check keys off the READ level, so as a write
      // level beside another read level it would check nothing.
      strayUidKeyRows: { read: "authed", create: "uidKey", update: "uidKey", delete: "uidKey" },
    },
  };
});
import { getFirestore, Timestamp, __resetFirestoreShim, __whenShimIdle } from "./firestore-shim";
import { drainTriggers, __resetTriggerShim, onDocumentCreated } from "./trigger-shim";
import { startTestDataPlane, type TestServer } from "./test-helpers";

const db = getFirestore();
const USER = "stefan-test";
const OTHER = "someone-else";
const GOOD_TOKEN = "tok-stefan";
const ADMIN_TOKEN = "tok-admin";
/** The User's own chat sessions: a table the browser still writes (ADR-0016). */
const CHATS = `users/${USER}/chatSessions`;

let server: TestServer;
let base: string;

beforeAll(async () => {
  server = await startTestDataPlane(async (token) => {
      if (token === GOOD_TOKEN) return { uid: USER, token: {} };
      if (token === ADMIN_TOKEN) return { uid: "admin-user", token: { admin: true } };
      return null;
    });
  base = server.base;
});

afterAll(() => server.close());

beforeEach(async () => {
  await __whenShimIdle(); // the previous test's fire-and-forget writes, finished
  await __resetFirestoreShim();
  __resetTriggerShim();
});

// token: null = send no Authorization header (an explicit undefined argument
// would fall back to the default parameter and silently authenticate).
async function call(route: string, body: unknown, token: string | null = GOOD_TOKEN) {
  const res = await fetch(`${base}/__data/${route}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

describe("data plane: auth", () => {
  it("rejects missing and invalid tokens", async () => {
    const missing = await call("query", { path: "transactions" }, null);
    expect(missing.status).toBe(401);
    const invalid = await call("query", { path: "transactions" }, "nope");
    expect(invalid.status).toBe(401);
    expect(invalid.body.error.status).toBe("UNAUTHENTICATED");
  });
});

describe("data plane: stays authenticated-only (#415)", () => {
  beforeEach(async () => {
    await db.collection("config").doc("openSeats").set({ totalSeats: 10, remainingSeats: 3, claimedSeats: 7 });
    await db.collection("config").doc("pricing").set({ secret: "not for anonymous readers" });
    await db.collection("transactions").doc("t-anon").set({ userId: USER, name: "REWE" });
    await drainTriggers();
  });

  // firestore.rules makes config/* public, but the self-host data plane does
  // not mirror that: the register page reads seats via the public
  // getOpenSeats callable, so the data plane keeps no anonymous surface.
  it("refuses every tokenless request, config/openSeats included", async () => {
    for (const [route, body] of [
      ["get", { path: "config/openSeats" }],
      ["get", { path: "config/pricing" }],
      ["get", { path: "transactions/t-anon" }],
      ["get", { path: "users/stefan-test" }],
      ["query", { path: "config" }],
      ["query", { path: "transactions" }],
      ["write", { ops: [{ type: "set", path: "config/openSeats", data: { remainingSeats: 999 } }] }],
    ] as const) {
      const r = await call(route, body, null);
      expect(r.status, `${route} ${JSON.stringify(body)}`).toBe(401);
    }
    const seats = await db.collection("config").doc("openSeats").get();
    expect(seats.data()?.remainingSeats).toBe(3);
  });
});

describe("data plane: query", () => {
  beforeEach(async () => {
    await db.collection("transactions").doc("t-mine-1").set({
      userId: USER, name: "REWE", amount: -1200, date: new Timestamp(1750000000, 0),
      period: { year: 2026, type: "monthly" },
    });
    await db.collection("transactions").doc("t-mine-2").set({
      userId: USER, name: "Migadu", amount: -1900, date: new Timestamp(1760000000, 0),
      period: { year: 2025, type: "monthly" },
    });
    await db.collection("transactions").doc("t-other").set({
      userId: OTHER, name: "Foreign", amount: -1, date: new Timestamp(1770000000, 0),
    });
    await drainTriggers();
  });

  it("injects the owner filter even when the client sends none", async () => {
    const r = await call("query", { path: "transactions" });
    expect(r.status).toBe(200);
    expect(r.body.docs.map((d: any) => d.id).sort()).toEqual(["t-mine-1", "t-mine-2"]);
  });

  it("translates where/orderBy/limit and dotted fields, round-trips Timestamps", async () => {
    const r = await call("query", {
      path: "transactions",
      wheres: [{ field: "period.year", op: ">=", value: 2026 }],
      orderBys: [{ field: "date", dir: "desc" }],
      limit: 5,
    });
    expect(r.body.docs.map((d: any) => d.id)).toEqual(["t-mine-1"]);
    expect(r.body.docs[0].data.date).toEqual({ __ts: [1750000000, 0] });
  });

  it("supports __name__ in-filters (documentId batching)", async () => {
    const r = await call("query", {
      path: "transactions",
      wheres: [{ field: "__name__", op: "in", value: ["t-mine-2", "t-other", "nope"] }],
    });
    // t-other is filtered by the injected owner clause, not just the id list
    expect(r.body.docs.map((d: any) => d.id)).toEqual(["t-mine-2"]);
  });

  it("cannot query another user's rows by spoofing the userId where", async () => {
    const r = await call("query", {
      path: "transactions",
      wheres: [{ field: "userId", op: "==", value: OTHER }],
    });
    expect(r.body.docs).toEqual([]); // both filters apply — empty, never foreign rows
  });

  it("enforces subtree ownership and unlisted collections", async () => {
    const foreign = await call("query", { path: `users/${OTHER}/notifications` });
    expect(foreign.status).toBe(403);
    const unlisted = await call("query", { path: "countryExpansion" });
    expect(unlisted.status).toBe(403);
    const serverOnlySub = await call("query", { path: `users/${USER}/system` });
    expect(serverOnlySub.status).toBe(403);
  });

  it("admin collections require the admin claim", async () => {
    const denied = await call("query", { path: "allowedEmails" });
    expect(denied.status).toBe(403);
    const allowed = await call("query", { path: "allowedEmails" }, ADMIN_TOKEN);
    expect(allowed.status).toBe(200);
  });
});

describe("data plane: get", () => {
  it("owner doc reads work; a foreign doc reads exactly like a missing one", async () => {
    await db.collection("files").doc("f-1").set({ userId: USER, fileName: "a.pdf" });
    await db.collection("files").doc("f-2").set({ userId: OTHER, fileName: "b.pdf" });
    await drainTriggers();

    const mine = await call("get", { path: "files/f-1" });
    expect(mine.body).toMatchObject({ exists: true, id: "f-1", data: { fileName: "a.pdf" } });

    const foreign = await call("get", { path: "files/f-2" });
    const missing = await call("get", { path: "files/f-none" });
    expect(missing.body).toMatchObject({ exists: false, data: null });
    // No oracle: "someone else's" and "nobody's" are one answer.
    expect(foreign.status).toBe(missing.status);
    expect(foreign.body).toEqual({ ...missing.body, id: "f-2" });
  });

  it("uidKey: subscriptions readable only under your own uid", async () => {
    await db.collection("subscriptions").doc(USER).set({ plan: "selfhost" });
    await db.collection("subscriptions").doc(OTHER).set({ plan: "pro" });
    await drainTriggers();

    const mine = await call("get", { path: `subscriptions/${USER}` });
    expect(mine.body.data.plan).toBe("selfhost");
    const foreign = await call("get", { path: `subscriptions/${OTHER}` });
    expect(foreign.status).toBe(403);
  });
});

describe("data plane: write", () => {
  it("add: stamps a new id, decodes sentinels, fires the trigger bus", async () => {
    const fired: string[] = [];
    onDocumentCreated({ document: "users/{uid}/chatSessions/{id}" }, async (e) => {
      fired.push(e.params.id);
    });

    const r = await call("write", {
      ops: [{
        type: "add",
        path: CHATS,
        data: {
          name: "Hetzner",
          createdAt: { __sv: "serverTimestamp" },
          tags: { __sv: "arrayUnion", v: ["hosting"] },
        },
      }],
    });
    expect(r.status).toBe(200);
    const id = r.body.ids[0];

    await drainTriggers();
    expect(fired).toEqual([id]);

    const doc = (await db.collection(CHATS).doc(id).get()).data()!;
    expect(doc.name).toBe("Hetzner");
    expect(doc.createdAt).toBeInstanceOf(Timestamp);
    expect(doc.tags).toEqual(["hosting"]);
  });

  it("uidKey is a read level only: a write a policy grants as uidKey is refused, at any id (#849)", async () => {
    await db.collection("strayUidKeyRows").doc(OTHER).set({ name: "theirs" });
    await db.collection("strayUidKeyRows").doc(USER).set({ name: "mine" });
    await drainTriggers();

    for (const id of [OTHER, USER]) {
      for (const op of [
        { type: "set", path: `strayUidKeyRows/${id}`, data: { name: "changed" }, merge: true },
        { type: "update", path: `strayUidKeyRows/${id}`, data: { name: "changed" } },
        { type: "delete", path: `strayUidKeyRows/${id}` },
      ]) {
        const r = await call("write", { ops: [op] });
        expect(r.status, `${op.type} ${op.path}`).toBe(403);
      }
    }
    const add = await call("write", { ops: [{ type: "add", path: "strayUidKeyRows", data: { name: "new" } }] });
    expect(add.status).toBe(403);
    const rows = await db.collection("strayUidKeyRows").get();
    expect(rows.docs.map((d) => [d.id, d.data().name]).sort()).toEqual([[USER, "mine"], [OTHER, "theirs"]].sort());
  });

  it("owner is a read level only: a write a policy grants as owner is refused, own row included (#849)", async () => {
    await db.collection("strayOwnerRows").doc("r-1").set({ userId: USER, name: "mine" });
    await drainTriggers();
    // The read side of owner is untouched.
    expect((await call("get", { path: "strayOwnerRows/r-1" })).body).toMatchObject({ exists: true, data: { name: "mine" } });

    for (const op of [
      { type: "add", path: "strayOwnerRows", data: { userId: USER, name: "new" } },
      { type: "set", path: "strayOwnerRows/r-2", data: { userId: USER, name: "new" } },
      { type: "set", path: "strayOwnerRows/r-1", data: { name: "changed" }, merge: true },
      { type: "update", path: "strayOwnerRows/r-1", data: { name: "changed" } },
      { type: "delete", path: "strayOwnerRows/r-1" },
    ]) {
      const r = await call("write", { ops: [op] });
      expect(r.status, `${op.type} ${op.path}`).toBe(403);
    }
    const rows = await db.collection("strayOwnerRows").get();
    expect(rows.docs.map((d) => [d.id, d.data()])).toEqual([["r-1", { userId: USER, name: "mine" }]]);
  });

  it("update: increment/arrayRemove/deleteField sentinels against the real store", async () => {
    await db.collection(CHATS).doc("c-1").set({
      name: "Fees", useCount: 2, examples: ["a", "b"], stale: true,
    });
    await drainTriggers();

    const r = await call("write", {
      ops: [{
        type: "update",
        path: `${CHATS}/c-1`,
        data: {
          useCount: { __sv: "increment", n: 1 },
          examples: { __sv: "arrayRemove", v: ["a"] },
          stale: { __sv: "deleteField" },
        },
      }],
    });
    expect(r.status).toBe(200);

    const doc = (await db.collection(CHATS).doc("c-1").get()).data()!;
    expect(doc.useCount).toBe(3);
    expect(doc.examples).toEqual(["b"]);
    expect("stale" in doc).toBe(false);
  });

  it("serverOnly writes are denied; delete of a missing doc is a no-op, update a 404", async () => {
    const inv = await call("write", {
      ops: [{ type: "update", path: "invoices/i-1", data: { status: "paid" } }],
    });
    expect(inv.status).toBe(403);

    const del = await call("write", { ops: [{ type: "delete", path: `${CHATS}/never-existed` }] });
    expect(del.status).toBe(200);
    expect(del.body.ids).toEqual(["never-existed"]);
    const upd = await call("write", { ops: [{ type: "update", path: `${CHATS}/never-existed`, data: { title: "x" } }] });
    expect(upd.status).toBe(404);
  });

  it("a multi-op request validates everything before writing anything", async () => {
    await db.collection(CHATS).doc("s-1").set({ name: "N26" });
    await drainTriggers();

    const r = await call("write", {
      ops: [
        { type: "update", path: `${CHATS}/s-1`, data: { name: "N26 Business" } },
        { type: "update", path: "invoices/i-1", data: { status: "paid" } }, // denied
      ],
    });
    expect(r.status).toBe(403);
    // First op must NOT have landed.
    expect((await db.collection(CHATS).doc("s-1").get()).data()!.name).toBe("N26");
  });

  it("ifUnchanged precondition: succeeds when field matches, 409 aborted when raced", async () => {
    await db.collection(`users/${USER}/workerRequests`).doc("wr-1").set({
      status: "pending", task: "sync",
    });
    await drainTriggers();

    const claim = await call("write", {
      ops: [{
        type: "update",
        path: `users/${USER}/workerRequests/wr-1`,
        data: { status: "claimed" },
        ifUnchanged: { status: "pending" },
      }],
    });
    expect(claim.status).toBe(200);

    const second = await call("write", {
      ops: [{
        type: "update",
        path: `users/${USER}/workerRequests/wr-1`,
        data: { status: "claimed" },
        ifUnchanged: { status: "pending" },
      }],
    });
    expect(second.status).toBe(409);
    expect(second.body.error.status).toBe("ABORTED");
  });

  // Only real Postgres can fail this (CI's compose job): PGlite answers without
  // yielding to the event loop, so on it one request's read and commit never
  // have another request between them. The isolation suite pins the mechanism
  // on both databases.
  it("ifUnchanged holds when the claims arrive at the same moment: exactly one wins (#503)", async () => {
    await db.collection(`users/${USER}/workerRequests`).doc("wr-race").set({ status: "pending", task: "sync" });
    await drainTriggers();

    const claims = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        call("write", {
          ops: [{
            type: "update",
            path: `users/${USER}/workerRequests/wr-race`,
            data: { status: "claimed", claimedBy: `worker-${i}` },
            ifUnchanged: { status: "pending" },
          }],
        }),
      ),
    );
    expect(claims.filter((c) => c.status === 200)).toHaveLength(1);
    expect(claims.filter((c) => c.status === 409)).toHaveLength(19);
  });

  it("set with merge patches instead of replacing", async () => {
    await db.collection(CHATS).doc("s-m").set({ name: "N26", isActive: true });
    await drainTriggers();

    const r = await call("write", {
      ops: [{ type: "set", path: `${CHATS}/s-m`, data: { name: "N26 v2" }, merge: true }],
    });
    expect(r.status).toBe(200);
    const doc = (await db.collection(CHATS).doc("s-m").get()).data()!;
    expect(doc.name).toBe("N26 v2");
    expect(doc.isActive).toBe(true);
  });

  it("rejects unknown wire tags loudly instead of storing them", async () => {
    const r = await call("write", {
      ops: [{ type: "add", path: CHATS, data: { weird: { __blob: "x" } } }],
    });
    expect(r.status).toBe(400);
    expect(r.body.error.message).toContain("__blob");
  });

  it("rejects dotted __proto__ field paths (no prototype pollution)", async () => {
    await db.collection(`users/${USER}/settings`).doc("s-1").set({ theme: "dark" });
    await drainTriggers();

    const r = await call("write", {
      ops: [{
        type: "update",
        path: `users/${USER}/settings/s-1`,
        data: { "a.__proto__.polluted": "PWNED" },
      }],
    });
    expect(r.status).toBe(400);
    expect(r.body.error.message).toContain("unsafe field path");
    // Global prototype must be untouched.
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("honors ifUnchanged on set and delete, not just update", async () => {
    await db.collection(`users/${USER}/workerRequests`).doc("wr-2").set({
      status: "pending", task: "sync",
    });
    await drainTriggers();

    const staleSet = await call("write", {
      ops: [{
        type: "set",
        path: `users/${USER}/workerRequests/wr-2`,
        data: { status: "claimed", task: "sync" },
        merge: true,
        ifUnchanged: { status: "done" },
      }],
    });
    expect(staleSet.status).toBe(409);

    const staleDelete = await call("write", {
      ops: [{
        type: "delete",
        path: `users/${USER}/workerRequests/wr-2`,
        ifUnchanged: { status: "done" },
      }],
    });
    expect(staleDelete.status).toBe(409);
    // Doc still there — neither stale op applied.
    expect((await db.collection(`users/${USER}/workerRequests`).doc("wr-2").get()).exists).toBe(true);
  });

  it("the onboarding record is readable by its owner but never writable from the client", async () => {
    await db.doc(`users/${USER}/settings/onboarding`).set({ isComplete: false, currentStep: "set_identity" });
    await drainTriggers();
    const path = `users/${USER}/settings/onboarding`;

    expect((await call("get", { path })).status).toBe(200);
    for (const op of [
      { type: "set", path, data: { isComplete: true } },
      { type: "set", path, data: { isComplete: true }, merge: true },
      { type: "update", path, data: { origin: "chatgpt" } },
      { type: "delete", path },
    ]) {
      const r = await call("write", { ops: [op] });
      expect(r.status, `${op.type}`).toBe(403);
    }
    const stored = (await db.doc(path).get()).data()!;
    expect(stored.isComplete).toBe(false);

    // Neighbouring settings documents are unaffected. (Not userData: the business
    // identity is read-only for the client too since #632.)
    const other = await call("write", {
      ops: [{ type: "set", path: `users/${USER}/settings/preferences`, data: { theme: "dark" } }],
    });
    expect(other.status).toBe(200);
    // And it is still the caller's own: another user's is out of reach.
    expect((await call("get", { path: `users/${OTHER}/settings/onboarding` })).status).toBe(403);
  });

  it("keeps the invoice-numbering lock server-only: no read, no write", async () => {
    const path = `users/${USER}/settings/invoiceNumbering`;
    await db.doc(path).set({ updatedAt: new Date() });
    await drainTriggers();

    expect((await call("get", { path })).status).toBe(403);
    for (const op of [
      { type: "set", path, data: { updatedAt: 1 } },
      { type: "update", path, data: { updatedAt: 1 } },
      { type: "delete", path },
    ]) {
      const r = await call("write", { ops: [op] });
      expect(r.status, `${op.type}`).toBe(403);
    }
  });

  it("rejects a malformed __ts value as 400, not 500", async () => {
    const r = await call("write", {
      ops: [{ type: "add", path: CHATS, data: { at: { __ts: [1, 9_999_999_999] } } }],
    });
    expect(r.status).toBe(400);
  });
});

describe("data plane: uidKeyed query with limit", () => {
  it("returns the caller's own subscription even when foreign rows sort ahead", async () => {
    // Seed a foreign row that sorts first, then the caller's — a query-level
    // limit(1) would slice the caller's row off before the uid post-filter.
    await db.collection("subscriptions").doc("aaa-other").set({ userId: OTHER, plan: "pro" });
    await db.collection("subscriptions").doc(USER).set({ userId: USER, plan: "selfhost" });
    await drainTriggers();

    const r = await call("query", { path: "subscriptions", orderBys: [{ field: "plan", dir: "asc" }], limit: 1 });
    expect(r.status).toBe(200);
    expect(r.body.docs.map((d: any) => d.id)).toEqual([USER]);
  });
});
