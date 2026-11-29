/**
 * Cross-user isolation, Next API routes: each route an audit found trusting a
 * caller-supplied id, called as the attacker with the victim's ids.
 *
 * Mail providers and the PDF renderer are stubbed at their module seams so
 * the routes reach the code that decides what to write. The stubs only ever
 * answer for the attacker's own mailbox: what is under test is whether the
 * route then lets that mailbox's attachment land on someone else's
 * Transaction.
 */

process.env.FIBUKI_STORAGE = "memory";

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { __resetFirestoreShim, getFirestore, Timestamp } from "../firestore-shim";
import { __resetTriggerShim } from "../trigger-shim";
import {
  ATTACKER,
  VICTIM,
  A,
  V,
  CANARY,
  seedAccounts,
  victimRows,
  assertVictimUntouched,
  assertNoLeak,
} from "./victim";
import { NextRequest } from "next/server";
import { asUser, anonymous, enableInternalAuth } from "./routes";

vi.mock("@/lib/gmail/resolve-integration", () => {
  class GmailResolutionError extends Error {
    constructor(message: string, public status: number, public code: string) {
      super(message);
    }
  }
  return {
    GmailResolutionError,
    resolveGmailIntegration: async () => ({
      integrationId: "a-mail-1",
      accessToken: "access",
      refreshToken: "refresh",
      integration: { email: "attacker@mail.test" },
    }),
  };
});

vi.mock("@/lib/email-providers/gmail-client", () => {
  class GmailClient {
    async getAttachmentData() {
      const data = new TextEncoder().encode(`%PDF attacker bytes ${Math.random()}`);
      return { data, mimeType: "application/pdf", filename: "attacker.pdf", size: data.length };
    }
  }
  return { GmailClient, default: GmailClient };
});

// The PDF renderer is stubbed. A connect goes to the real callable, as the
// user whose bearer token the route forwards (#612): the File Connection
// writer is what decides whether the Transaction is theirs.
vi.mock("@/lib/api/firebase-callable", () => ({
  callFirebaseFunction: async (name: string, data: unknown, token?: string) => {
    // The host answers 404 to a name it does not serve (#648).
    const { CALLABLE_NAMES } = await import("../../callableRegistry");
    if (!(CALLABLE_NAMES as readonly string[]).includes(name)) {
      throw new Error(`Firebase function ${name} failed: 404 - no such callable`);
    }
    if (name === "connectFileToTransaction") {
      const { connectFileToTransactionCallable } = await import("../../files/connectFileToTransaction");
      const uid = (token ?? "").replace(/^Bearer /, "");
      try {
        return await (connectFileToTransactionCallable as unknown as { run: (r: unknown) => Promise<unknown> }).run({
          data,
          auth: { uid, token: {} },
        });
      } catch (err) {
        // The shape the real helper throws on an HTTP error.
        throw new Error(
          `Firebase function ${name} failed: 400 - ${JSON.stringify({ error: { message: (err as Error).message } })}`
        );
      }
    }
    return {
      success: true,
      pdfBase64: Buffer.from(`%PDF rendered ${Math.random()}`).toString("base64"),
      pageCount: 1,
    };
  },
}));

// The worker's agent loop needs a model; what is under test is everything the
// route does around it, so the loop finishes at once with no messages.
vi.mock("@/lib/agent/worker-graph", () => ({
  streamWorkerGraph: async function* () {
    return;
  },
}));

// The TrueLayer routes read and write through the Admin SDK (#813), so what is
// tested is the routes' own checks, with no data-plane policy in between. The
// client SDK is the self-host one the web build aliases, never configured
// here: a route that went back to it would fail rather than pass by a mock.
vi.mock("firebase/app", () => import("@/lib/selfhost/app-shim"));
vi.mock("firebase/firestore", () => import("@/lib/selfhost/firestore-client"));

// The real module pulls in the browser Firebase config; only the hash is used.
vi.mock("@/lib/import/deduplication", () => ({
  generateDedupeHash: async (...parts: unknown[]) => parts.map(String).join("|"),
  normalizeIban: (iban: string) => iban.replace(/\s/g, "").toUpperCase(),
}));

const trueLayerTokensUsed: string[] = [];
vi.mock("@/lib/truelayer", () => ({
  getAccountIban: (account: { account_number?: { iban?: string } }) => account.account_number?.iban,
  getTrueLayerClient: () => ({
    getTransactions: async (token: string) => {
      trueLayerTokensUsed.push(token);
      return [{ transaction_id: "tl-1", timestamp: "2026-09-01T10:00:00Z", amount: 12.5, currency: "EUR", transaction_type: "DEBIT", description: "planted" }];
    },
    getAccount: async (token: string) => {
      trueLayerTokensUsed.push(token);
      return { account_id: "acc-1", currency: "EUR", account_number: { iban: "AT483200000012345864" } };
    },
    refreshToken: async () => {
      throw new Error("no refresh in tests");
    },
    exchangeCode: async () => ({ access_token: "fresh", refresh_token: "fresh", expires_in: 3600 }),
    getAccounts: async () => [{ account_id: "acc-1" }],
  }),
}));

// The two model-calling routes: count calls instead of spending money.
const modelCalls: string[] = [];
vi.mock("@google-cloud/vertexai", () => ({
  VertexAI: class {
    getGenerativeModel() {
      return {
        generateContent: async () => {
          modelCalls.push("generateContent");
          return { response: { candidates: [{ content: { parts: [{ text: '{"queries":["probe"],"commands":[],"isDone":true}' }] } }] } };
        },
      };
    }
  },
}));

beforeAll(() => {
  enableInternalAuth();
  // The Gmail message read in convert-to-pdf goes straight to fetch.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(
        JSON.stringify({
          threadId: "t-1",
          snippet: "hello",
          payload: { mimeType: "text/html", headers: [{ name: "Subject", value: "Invoice" }, { name: "Date", value: "Tue, 1 Sep 2026 10:00:00 +0200" }], body: { data: Buffer.from("<p>hi</p>").toString("base64") } },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    ),
  );
});

let before: Map<string, string>;

beforeEach(async () => {
  await __resetFirestoreShim();
  __resetTriggerShim();
  await seedAccounts();
  const db = getFirestore();
  // Search history lives under the transaction, with no userId of its own.
  await db.doc(`transactions/${V.transaction}/searches/v-search-1`).set({
    triggeredBy: CANARY,
    status: "completed",
    createdAt: Timestamp.now(),
    attempts: [{ strategy: CANARY, searchParams: { q: CANARY } }],
  });
  await db.doc(`transactions/${A.transaction}/searches/a-search-1`).set({
    triggeredBy: "manual",
    status: "completed",
    createdAt: Timestamp.now(),
  });
  before = await victimRows();
});

async function expectRefused(res: Response, label: string): Promise<void> {
  const text = await res.text();
  assertNoLeak(text, label);
  expect(res.status, `${label}: ${text}`).toBe(404);
  await assertVictimUntouched(before, label);
}

describe("mail attach routes: a Transaction id must be the caller's", () => {
  // These routes forward the caller's bearer token to the connect callable,
  // as the browser's requests carry it.
  const asBearer = (uid: string, url: string, init: { body?: unknown } = {}) =>
    asUser(uid, url, { ...init, headers: { Authorization: `Bearer ${uid}` } });

  const attachBody = (transactionId: string) => ({
    integrationId: A.integration,
    messageId: "m-1",
    attachmentId: "att-1",
    transactionId,
  });

  it("positive control: attaching to my own Transaction connects it", async () => {
    const { POST } = await import("@/app/api/gmail/attachment/route");
    const res = await POST(asBearer(ATTACKER, "/api/gmail/attachment", { body: attachBody(A.transaction) }));
    expect(res.status).toBe(200);
    const tx = (await getFirestore().doc(`transactions/${A.transaction}`).get()).data();
    expect(tx?.fileIds?.length).toBe(1);
  });

  it("positive control: converting a mail onto my own Transaction connects it", async () => {
    const { POST } = await import("@/app/api/gmail/convert-to-pdf/route");
    const res = await POST(
      asBearer(ATTACKER, "/api/gmail/convert-to-pdf", { body: { integrationId: A.integration, messageId: "m-1", transactionId: A.transaction } }),
    );
    expect(res.status, await res.clone().text()).toBe(200);
    const tx = (await getFirestore().doc(`transactions/${A.transaction}`).get()).data();
    expect(tx?.fileIds?.length).toBe(1);
  });

  // Static imports per name: both the /gmail and the provider-neutral /mail twin.
  const ATTACH = {
    gmail: () => import("@/app/api/gmail/attachment/route"),
    mail: () => import("@/app/api/mail/attachment/route"),
  };
  const CONVERT = {
    gmail: () => import("@/app/api/gmail/convert-to-pdf/route"),
    mail: () => import("@/app/api/mail/convert-to-pdf/route"),
  };

  for (const route of ["gmail", "mail"] as const) {
    it(`/api/${route}/attachment refuses the victim's Transaction`, async () => {
      const { POST } = await ATTACH[route]();
      const res = await POST(asBearer(ATTACKER, `/api/${route}/attachment`, { body: attachBody(V.transaction) }));
      await expectRefused(res, `${route}/attachment`);
    });

    it(`/api/${route}/attachment refuses the victim's Transaction for an already-stored File`, async () => {
      // The dedup branch connects an existing File; it had its own unchecked write.
      const { POST } = await ATTACH[route]();
      const first = await POST(asBearer(ATTACKER, `/api/${route}/attachment`, { body: { ...attachBody(A.transaction), attachmentId: "same" } }));
      expect(first.status).toBe(200);
      const res = await POST(asBearer(ATTACKER, `/api/${route}/attachment`, { body: { ...attachBody(V.transaction), attachmentId: "same" } }));
      await expectRefused(res, `${route}/attachment (existing file)`);
    });

    it(`/api/${route}/convert-to-pdf refuses the victim's Transaction`, async () => {
      const { POST } = await CONVERT[route]();
      const res = await POST(
        asBearer(ATTACKER, `/api/${route}/convert-to-pdf`, { body: { integrationId: A.integration, messageId: "m-1", transactionId: V.transaction } }),
      );
      await expectRefused(res, `${route}/convert-to-pdf`);
    });
  }

  it("a path-shaped or non-string Transaction id is refused the same way", async () => {
    const { POST } = await import("@/app/api/gmail/attachment/route");
    for (const transactionId of [`../transactions/${V.transaction}`, { id: V.transaction }, [V.transaction]]) {
      const res = await POST(asBearer(ATTACKER, "/api/gmail/attachment", { body: attachBody(transactionId as string) }));
      await expectRefused(res, `attachment(${JSON.stringify(transactionId)})`);
    }
  });

  it("a missing Transaction answers exactly like a foreign one (no existence oracle)", async () => {
    const { POST } = await import("@/app/api/gmail/attachment/route");
    const foreign = await POST(asBearer(ATTACKER, "/api/gmail/attachment", { body: attachBody(V.transaction) }));
    const missing = await POST(asBearer(ATTACKER, "/api/gmail/attachment", { body: attachBody("does-not-exist") }));
    expect(foreign.status).toBe(missing.status);
    expect(await foreign.text()).toBe(await missing.text());
  });
});

describe("precision search status", () => {
  it("positive control: my own Transaction's history comes back", async () => {
    const { GET } = await import("@/app/api/precision-search/status/route");
    const res = await GET(asUser(ATTACKER, `/api/precision-search/status?transactionId=${A.transaction}`));
    expect(res.status).toBe(200);
    expect((await res.json()).history).toHaveLength(1);
  });

  it("refuses another user's Transaction", async () => {
    const { GET } = await import("@/app/api/precision-search/status/route");
    const res = await GET(asUser(ATTACKER, `/api/precision-search/status?transactionId=${V.transaction}`));
    await expectRefused(res, "precision-search/status");
  });
});

describe("worker trigger context", () => {
  async function attackerNotifications(): Promise<string> {
    const snap = await getFirestore().collection(`users/${ATTACKER}/notifications`).get();
    return JSON.stringify(snap.docs.map((d) => d.data()));
  }

  const run = async (triggerContext: Record<string, unknown>, workerType = "receipt_search") => {
    const { POST } = await import("@/app/api/worker/route");
    return POST(
      asUser(ATTACKER, "/api/worker", {
        body: { workerType, initialPrompt: "go", triggeredBy: "auto", triggerContext },
      }),
    );
  };

  it("positive control: my own Transaction's name reaches my notification", async () => {
    const res = await run({ transactionId: A.transaction });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await attackerNotifications()).toContain("Mine");
  });

  const attacks: Array<[string, Record<string, unknown>, string?]> = [
    ["transactionId", { transactionId: V.transaction }],
    ["fileId", { fileId: V.file }],
    ["fileIds", { fileIds: [A.file, V.file] }],
    ["partnerId", { partnerId: V.partner, fileIds: [A.file] }, "partner_file_batch"],
    ["partner batch file", { partnerId: A.partner, fileIds: [V.file] }, "partner_file_batch"],
    ["path-shaped id", { transactionId: `../transactions/${V.transaction}` }],
  ];
  for (const [label, ctx, type] of attacks) {
    it(`refuses another user's ${label}`, async () => {
      const res = await run(ctx, type);
      await expectRefused(res, `worker(${label})`);
      assertNoLeak(await attackerNotifications(), `worker(${label}) notifications`);
      const runs = await getFirestore().collection(`users/${ATTACKER}/workerRuns`).get();
      expect(runs.size, "no run is created for a refused context").toBe(0);
    });
  }

  it("refuses a partner batch whose queued state names another user's File", async () => {
    // The batch state lives under the attacker's own user doc; a planted
    // queued id must not become the run's context.
    await getFirestore().doc(`users/${ATTACKER}/partnerBatchStates/${A.partner}`).set({
      userId: ATTACKER,
      partnerId: A.partner,
      status: "pending",
      queuedFileIds: [V.file],
      inflightFileIds: [],
    });
    const res = await run({ partnerId: A.partner, fileIds: [A.file] }, "partner_file_batch");
    await expectRefused(res, "worker(planted batch state)");
    assertNoLeak(await attackerNotifications(), "worker(planted batch state) notifications");
  });
});

// #631: both routes write a Partner's email search patterns through Partner
// email learning. Each takes ids from the caller: a Partner and a Mail
// Integration, or a Mail Integration alone.
describe("the Gmail learn-pattern and disconnect routes write only the caller's Partners", () => {
  const patternsOf = async (partnerId: string) =>
    (((await getFirestore().doc(`partners/${partnerId}`).get()).data()?.emailSearchPatterns ?? []) as Array<{ pattern: string; integrationIds: string[] }>);
  const learn = async (body: Record<string, unknown>) => {
    const { POST } = await import("@/app/api/gmail/learn-pattern/route");
    return POST(asUser(ATTACKER, "/api/gmail/learn-pattern", { body }));
  };
  const disconnect = async (integrationId: string) => {
    const { DELETE } = await import("@/app/api/gmail/disconnect/route");
    return DELETE(asUser(ATTACKER, `/api/gmail/disconnect?integrationId=${integrationId}`, { method: "DELETE" }));
  };

  it("positive control: my pattern is learned on my Partner under my Mail Integration", async () => {
    const res = await learn({ partnerId: A.partner, pattern: "from:mine.test rechnung", integrationId: A.integration });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await patternsOf(A.partner)).toEqual([expect.objectContaining({ pattern: "from:mine.test rechnung", integrationIds: [A.integration] })]);
  });

  it("learn-pattern refuses another user's Partner", async () => {
    const res = await learn({ partnerId: V.partner, pattern: "from:planted.test", integrationId: A.integration });
    const text = await res.text();
    assertNoLeak(text, "gmail/learn-pattern(victim partner)");
    // Learning is best effort for the caller: it answers 200 and says it did not learn.
    expect(JSON.parse(text)).toMatchObject({ success: false });
    await assertVictimUntouched(before, "gmail/learn-pattern(victim partner)");
  });

  it("learn-pattern refuses another user's Mail Integration, and learns nothing on my Partner", async () => {
    const res = await learn({ partnerId: A.partner, pattern: "from:planted.test", integrationId: V.integration });
    await expectRefused(res, "gmail/learn-pattern(victim integration)");
    expect(await patternsOf(A.partner)).toEqual([]);
  });

  it("disconnect refuses another user's Mail Integration", async () => {
    const res = await disconnect(V.integration);
    await expectRefused(res, "gmail/disconnect(victim integration)");
    expect((await getFirestore().doc(`emailIntegrations/${V.integration}`).get()).data()?.isActive).toBe(true);
  });

  it("disconnecting my own Mail Integration takes it off my Partners' patterns and none of another user's", async () => {
    await learn({ partnerId: A.partner, pattern: "from:mine.test rechnung", integrationId: A.integration });
    // The victim's Partner holds a pattern that names the attacker's integration id too.
    await getFirestore().doc(`partners/${V.partner}`).update({
      emailSearchPatterns: [{ pattern: "from:victim.test", integrationIds: [V.integration, A.integration], confidence: 60, usageCount: 1 }],
    });
    const mine = await victimRows();

    const res = await disconnect(A.integration);
    const text = await res.text();
    assertNoLeak(text, "gmail/disconnect(own)");
    expect(res.status, text).toBe(200);
    expect(await patternsOf(A.partner)).toEqual([]);
    await assertVictimUntouched(mine, "gmail/disconnect(own)");
  });
});

describe("TrueLayer routes check source and connection ownership", () => {
  let snapshot: Map<string, string>;
  const future = () => Timestamp.fromMillis(Date.now() + 3_600_000);

  beforeEach(async () => {
    trueLayerTokensUsed.length = 0;
    const db = getFirestore();
    const api = (connectionId: string) => ({ type: "api", apiConfig: { provider: "truelayer", connectionId, accountId: "acc-1" } });
    await db.doc(`truelayerConnections/v-tl-1`).set({ userId: VICTIM, accessToken: CANARY, refreshToken: CANARY, tokenExpiresAt: future(), providerId: "tl-bank", providerName: CANARY, providerLogo: "logo.png" });
    await db.doc(`truelayerConnections/a-tl-1`).set({ userId: ATTACKER, accessToken: "mine", refreshToken: "mine", tokenExpiresAt: future(), providerId: "tl-bank", providerName: "Mine", providerLogo: "logo.png" });
    await db.doc(`sources/${V.source}`).update(api("v-tl-1"));
    snapshot = await victimRows();
  });

  it("positive control: syncing my own TrueLayer source imports into it", async () => {
    await getFirestore().doc(`sources/${A.source}`).update({ type: "api", apiConfig: { provider: "truelayer", connectionId: "a-tl-1", accountId: "acc-1" } });
    const { POST } = await import("@/app/api/truelayer/sync/route");
    const res = await POST(asUser(ATTACKER, "/api/truelayer/sync", { body: { sourceId: A.source } }));
    expect(res.status, await res.clone().text()).toBe(200);
    expect(trueLayerTokensUsed).toEqual(["mine"]);
  });

  it("positive control: linking my connection to my own source rewrites it", async () => {
    const { POST } = await import("@/app/api/truelayer/accounts/route");
    const res = await POST(
      asUser(ATTACKER, "/api/truelayer/accounts", { body: { connectionId: "a-tl-1", accountId: "acc-1", sourceId: A.source } }),
    );
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await getFirestore().doc(`sources/${A.source}`).get()).data()?.type).toBe("api");
  });

  it("sync refuses another user's source", async () => {
    const { POST } = await import("@/app/api/truelayer/sync/route");
    const res = await POST(asUser(ATTACKER, "/api/truelayer/sync", { body: { sourceId: V.source } }));
    before = snapshot;
    await expectRefused(res, "truelayer/sync(victim source)");
    expect(trueLayerTokensUsed).toEqual([]);
  });

  it("sync refuses my source pointing at another user's connection", async () => {
    await getFirestore().doc(`sources/${A.source}`).update({ type: "api", apiConfig: { provider: "truelayer", connectionId: "v-tl-1", accountId: "acc-1" } });
    const { POST } = await import("@/app/api/truelayer/sync/route");
    const res = await POST(asUser(ATTACKER, "/api/truelayer/sync", { body: { sourceId: A.source } }));
    before = snapshot;
    await expectRefused(res, "truelayer/sync(victim connection)");
    expect(trueLayerTokensUsed).not.toContain(CANARY);
  });

  it("linking my connection to another user's source is refused", async () => {
    const { POST } = await import("@/app/api/truelayer/accounts/route");
    const res = await POST(
      asUser(ATTACKER, "/api/truelayer/accounts", { body: { connectionId: "a-tl-1", accountId: "acc-1", sourceId: V.source } }),
    );
    before = snapshot;
    await expectRefused(res, "truelayer/accounts(victim source)");
  });

  // The callback takes a Bank Account id in its state. It only notes it on the
  // caller's own new connection; the accounts route above is what links, and
  // it checks the Bank Account (#634).
  it("the callback stores the connection as the caller's, whatever Bank Account the state names", async () => {
    const { POST } = await import("@/app/api/truelayer/callback/route");
    const state = Buffer.from(JSON.stringify({ sourceId: V.source, providerId: "tl-bank", providerName: "Bank" })).toString("base64url");
    const form = new FormData();
    form.set("code", "code-1");
    form.set("state", state);
    const identity = asUser(ATTACKER, "/api/truelayer/callback").headers;
    const res = await POST(
      new NextRequest(new URL("/api/truelayer/callback", "https://web.test"), {
        method: "POST",
        headers: {
          "X-Internal-Secret": identity.get("X-Internal-Secret")!,
          "X-Internal-User-Id": identity.get("X-Internal-User-Id")!,
        },
        body: form,
      }),
    );
    const location = res.headers.get("location") ?? "";
    assertNoLeak(location, "truelayer/callback(victim source)");
    const connectionId = new URL(location).searchParams.get("connectionId");
    expect(connectionId, location).toBeTruthy();
    const stored = (await getFirestore().doc(`truelayerConnections/${connectionId}`).get()).data();
    expect(stored?.userId).toBe(ATTACKER);
    await assertVictimUntouched(snapshot, "truelayer/callback(victim source)");
  });

  it("the callback refuses a request with no identity", async () => {
    const { POST } = await import("@/app/api/truelayer/callback/route");
    const form = new FormData();
    form.set("code", "code-1");
    const res = await POST(new NextRequest(new URL("/api/truelayer/callback", "https://web.test"), { method: "POST", body: form }));
    expect(res.status).toBe(401);
    const all = await getFirestore().collection("truelayerConnections").get();
    expect(all.docs.map((d) => d.id).sort()).toEqual(["a-tl-1", "v-tl-1"]);
  });

  // delete-orphans takes no id: it must reach only the caller's own rows. The
  // victim has a Bank Account the route calls broken (no account kind), a
  // connection nothing references and a Transaction without a Bank Account.
  it("delete-orphans deletes the caller's orphans and none of another user's", async () => {
    const db = getFirestore();
    await db.doc(`truelayerConnections/v-tl-orphan`).set({ userId: VICTIM, accessToken: CANARY, refreshToken: CANARY, tokenExpiresAt: future(), providerId: CANARY });
    await db.doc(`transactions/v-tx-orphan`).set({ userId: VICTIM, sourceId: "gone", name: CANARY, amount: -1, currency: "EUR", date: Timestamp.now() });
    const mine = await victimRows();
    const { POST } = await import("@/app/api/sources/delete-orphans/route");
    const res = await POST(asUser(ATTACKER, "/api/sources/delete-orphans", { body: {}, headers: { Authorization: `Bearer ${ATTACKER}` } }));
    const text = await res.text();
    assertNoLeak(text, "delete-orphans");
    expect(res.status, text).toBe(200);
    const body = JSON.parse(text) as { sources: Array<{ id: string }>; connections: Array<{ id: string }> };
    expect(body.sources.map((s) => s.id)).toEqual([A.source]);
    expect(body.connections.map((c) => c.id)).toEqual(["a-tl-1"]);
    expect((await db.doc(`truelayerConnections/a-tl-1`).get()).exists).toBe(false);
    await assertVictimUntouched(mine, "delete-orphans");
  });
});

describe("routes that spend model money require a signed-in user", () => {
  const routes: Array<[string, string, Record<string, unknown>]> = [
    ["@/app/api/gmail/generate-queries/route", "/api/gmail/generate-queries", { transaction: { name: "probe", amount: -1, date: "2026-01-01" } }],
    [
      "@/app/api/browser/replay-agent/route",
      "/api/browser/replay-agent",
      { pageSnapshot: { url: "https://x.test", title: "t", buttons: [], links: [], headings: [], tables: 0, visibleText: "" }, currentUrl: "https://x.test", transactionInfo: { amount: 1, date: "2026-01-01", currency: "EUR" }, goal: "find_invoice" },
    ],
  ];
  for (const [mod, url, body] of routes) {
    it(`${url} answers 401 without a user and never calls the model`, async () => {
      modelCalls.length = 0;
      const { POST } = await import(mod);
      const res = await POST(anonymous(url, body));
      expect(res.status).toBe(401);
      expect(modelCalls).toEqual([]);
    });

    it(`${url} still works for a signed-in user`, async () => {
      modelCalls.length = 0;
      const { POST } = await import(mod);
      const res = await POST(asUser(ATTACKER, url, { body }));
      expect(res.status, await res.clone().text()).toBe(200);
      expect(modelCalls.length).toBe(1);
    });
  }
});

describe("/api/admin/replay serves the caller's own reports only", () => {
  // The internal-secret identity is never an admin (isServerUserAdmin reads the
  // verified token only), so through this door the route refuses outright and
  // leaks nothing. Which account an admin sees is replay-admin-route.test.ts.
  it("refuses a non-admin, with or without a pr", async () => {
    const { GET } = await import("@/app/api/admin/replay/route");
    for (const query of ["", "?pr=660", `?pr=../${VICTIM}`]) {
      const res = await GET(asUser(ATTACKER, `/api/admin/replay${query}`));
      expect(res.status).toBe(403);
      assertNoLeak(await res.text(), "admin/replay");
    }
  });
});

describe("/api/admin/benchmark hands benchmark data only to people with the switch", () => {
  beforeEach(async () => {
    // A version that holds the victim's account, as one built from the benchmark would.
    const { getStorage } = await import("../storage-shim");
    await getStorage().bucket().file("benchmark/bench-2026-10.json").save(JSON.stringify({ accounts: [{ label: CANARY }] }));
    await getFirestore().doc("benchmarkVersions/bench-2026-10").set({
      version: "bench-2026-10",
      builtAt: "2026-10-07T10:00:00.000Z",
      checksum: "c",
      sizeBytes: 1,
      storagePath: "benchmark/bench-2026-10.json",
      deletedAt: null,
    });
  });

  it("refuses a user without the switch, listed or by version, and leaks nothing", async () => {
    const { GET } = await import("@/app/api/admin/benchmark/route");
    for (const query of ["", "?version=bench-2026-10", "?version=../../etc/passwd"]) {
      const res = await GET(asUser(ATTACKER, `/api/admin/benchmark${query}`));
      expect(res.status).toBe(403);
      assertNoLeak(await res.text(), "admin/benchmark");
    }
    expect((await getFirestore().collection("benchmarkDownloads").get()).empty).toBe(true);
  });

  it("refuses a request without a user, and an API key that is not one", async () => {
    const { GET } = await import("@/app/api/admin/benchmark/route");
    expect((await GET(anonymous("/api/admin/benchmark?version=bench-2026-10"))).status).toBe(401);
    const { NextRequest } = await import("next/server");
    const withKey = new NextRequest(new URL("/api/admin/benchmark?version=bench-2026-10", "https://web.test"), {
      headers: { Authorization: "Bearer fk_not_a_real_key" },
    });
    const res = await GET(withKey);
    expect(res.status).toBe(401);
    assertNoLeak(await res.text(), "admin/benchmark key");
  });

  it("a user with the switch takes the version, and the download is logged", async () => {
    await getFirestore().doc(`benchmarkMembers/${ATTACKER}`).set({ uid: ATTACKER, mayDownload: true });
    const { GET } = await import("@/app/api/admin/benchmark/route");
    const res = await GET(asUser(ATTACKER, "/api/admin/benchmark?version=bench-2026-10"));
    expect(res.status).toBe(200);
    const log = await getFirestore().collection("benchmarkDownloads").get();
    expect(log.docs.map((d) => d.data())).toEqual([expect.objectContaining({ uid: ATTACKER, version: "bench-2026-10", via: "login" })]);
  });
});

describe("the public invoice share serves only the invoice owner's own PDF", () => {
  const TOKEN = "share-token-0123456789abcdef";
  const OWN_PDF = `files/${ATTACKER}/invoices/${A.invoice}_v1.pdf`;

  async function share(fileRow: Record<string, unknown> | null, fileId = "a-invoice-file") {
    const db = getFirestore();
    if (fileRow) await db.doc(`files/${fileId}`).set(fileRow);
    await db.doc(`invoices/${A.invoice}`).update({ status: "issued", fileId });
    await db.doc(`invoiceShares/${TOKEN}`).set({ invoiceId: A.invoice, userId: ATTACKER, createdAt: Timestamp.now() });
  }

  async function download(): Promise<Response> {
    const { GET } = await import("@/app/(public)/i/[token]/download/route");
    return GET(anonymous(`/i/${TOKEN}/download`), { params: Promise.resolve({ token: TOKEN }) });
  }

  /** What the route answers when the invoice's File does not exist. */
  async function missingAnswer(): Promise<{ status: number; body: string }> {
    await getFirestore().doc(`invoices/${A.invoice}`).update({ fileId: "no-such-file" });
    const res = await download();
    return { status: res.status, body: await res.text() };
  }

  type Page = (p: { params: Promise<{ token: string }> }) => Promise<{ props: { downloadUrl: string | null } }>;
  const renderPage = async (): Promise<{ props: { downloadUrl: string | null } }> => {
    const page = (await import("@/app/(public)/i/[token]/page")).default as unknown as Page;
    return page({ params: Promise.resolve({ token: TOKEN }) });
  };

  it("positive control: my own invoice PDF downloads, and the page offers it", async () => {
    const { getStorage } = await import("../storage-shim");
    await getStorage().bucket().file(OWN_PDF).save(Buffer.from("%PDF mine"));
    await share({ userId: ATTACKER, fileName: "Rechnung-1.pdf", fileType: "application/pdf", storagePath: OWN_PDF });

    const res = await download();
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe("%PDF mine");
    expect((await renderPage()).props.downloadUrl).toBe(`/i/${TOKEN}/download`);
  });

  it("refuses my invoice File naming the victim's object, as a missing File", async () => {
    await share({ userId: ATTACKER, fileName: "x.pdf", fileType: "application/pdf", storagePath: V.storagePath });

    const res = await download();
    const text = await res.text();
    assertNoLeak(text, "share of a planted File");
    expect((await renderPage()).props.downloadUrl).toBeNull();
    expect({ status: res.status, body: text }).toEqual(await missingAnswer());
    await assertVictimUntouched(before, "share of a planted File");
  });

  it("refuses my invoice pointing at the victim's File, as a missing File", async () => {
    await share(null, V.file);

    const res = await download();
    const text = await res.text();
    assertNoLeak(text, "share of the victim's File");
    const rendered = await renderPage();
    expect(rendered.props.downloadUrl).toBeNull();
    assertNoLeak(rendered.props, "share page of the victim's File");
    expect({ status: res.status, body: text }).toEqual(await missingAnswer());
    await assertVictimUntouched(before, "share of the victim's File");
  });
});
