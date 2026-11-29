/**
 * #156, end to end on the self-host shims: what a third-party-issuance
 * document leaves on the File, and what the Partner side does with it.
 *
 * The parser-level rules are pinned in
 * `extraction/__tests__/multi-party-attribution.test.ts`. What this file adds
 * is the two seams the ticket says the defect actually travels through:
 * `runExtraction` storing the Invoicing Agent under its own field name, and
 * the manual-correction path, which used to write the agent's name into the
 * aliases of the Partner a file was corrected to — the repair that spread the
 * defect further than the defect did.
 */

import { describe, it, expect, beforeEach, beforeAll, vi } from "vitest";
import { getFirestore, Timestamp, __resetFirestoreShim, __whenShimIdle } from "./firestore-shim";
import { drainTriggers, __resetTriggerShim } from "./trigger-shim";
import { getStorage } from "./storage-shim";

const gemini = vi.hoisted(() => ({ queue: [] as string[] }));

vi.mock("@google-cloud/vertexai", () => ({
  VertexAI: class {
    getGenerativeModel() {
      return {
        generateContent: async () => ({
          response: {
            candidates: [
              { content: { role: "model", parts: [{ text: gemini.queue.shift() ?? "{}" }] } },
            ],
            usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7 },
          },
        }),
      };
    }
  },
}));

// REAL application code, unmodified:
import { runExtraction } from "../extraction/extractionCore";
import { runPartnerMatching } from "../matching/matchFilePartner";

const db = getFirestore();
const USER = "stefan-test";
const STORAGE_PATH = `files/${USER}/im-namen-von.pdf`;

const AGENT = {
  name: "Agent Platform GmbH",
  vatId: "ATU87654321",
  address: "Agenturweg 9, 1030 Wien",
  iban: null,
  website: null,
};
const SUPPLIER = {
  name: "AL&FA Taxi KG",
  vatId: "ATU12345678",
  address: "Fahrweg 3, 1100 Wien",
  iban: null,
  website: null,
};

function q(response: Record<string, unknown> | string): void {
  gemini.queue.push(typeof response === "string" ? response : JSON.stringify(response));
}

async function seedFile(fileId: string, extra: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = {
    userId: USER,
    storagePath: STORAGE_PATH,
    fileType: "application/pdf",
    fileName: "im-namen-von.pdf",
    extractionComplete: false,
    ...extra,
  };
  await db.collection("files").doc(fileId).set(data);
  return data;
}

async function fileDoc(fileId: string): Promise<Record<string, unknown>> {
  return (await db.collection("files").doc(fileId).get()).data()!;
}

beforeAll(() => {
  process.env.GCLOUD_PROJECT = "invoicing-agent-test-project";
  process.env.FIBUKI_STORAGE = "memory";
});

beforeEach(async () => {
  await __whenShimIdle(); // the previous test's fire-and-forget writes, finished
  await __resetFirestoreShim();
  __resetTriggerShim();
  gemini.queue.length = 0;
  await getStorage().bucket().file(STORAGE_PATH).save(Buffer.from("fake-pdf-bytes"));
  // Passive mode: the deterministic path is what is under test, AI steps skip.
  await db.collection("subscriptions").doc(USER).set({
    userId: USER,
    automationMode: "passive",
    planId: "free",
  });
  await db.collection("users").doc(USER).collection("settings").doc("userData").set({
    companies: [{ name: "House of Bandits GmbH", vatId: "ATU99999999" }],
  });
});

describe("runExtraction: a document written im Namen von the supplier", () => {
  it("stores the agent under extractedInvoicingAgent and the supplier as the Partner", async () => {
    const fileData = await seedFile("f-agent");
    q({ isInvoice: true, confidence: 0.95 });
    q({
      rawText: "Rechnung ausgestellt von Agent Platform GmbH im Namen von: AL&FA Taxi KG",
      extracted: {
        date: "2026-07-01",
        amount: 2400,
        currency: "EUR",
        confidence: 0.9,
        issuer: { ...SUPPLIER },
        invoicingAgent: { ...AGENT },
        recipient: { name: "House of Bandits GmbH", vatId: "ATU99999999" },
      },
    });

    await runExtraction("f-agent", fileData, {});
    const doc = await fileDoc("f-agent");

    expect(doc.extractedInvoicingAgent).toEqual(AGENT);
    // #540: the country follows from the supplier's ATU prefix.
    expect(doc.extractedIssuer).toEqual({ ...SUPPLIER, country: "AT" });
    expect(doc.invoiceDirection).toBe("incoming");
    // The Vorsteuer trail follows the Leistungserbringer (ADR-0003).
    expect(doc.extractedPartner).toBe(SUPPLIER.name);
    expect(doc.extractedVatId).toBe(SUPPLIER.vatId);
  });

  it("writes no Partner data at all when the agent was the only party read", async () => {
    const fileData = await seedFile("f-agent-only");
    q({ isInvoice: true, confidence: 0.95 });
    q({
      rawText: "Rechnung ausgestellt von Agent Platform GmbH im Namen von: AL&FA Taxi KG",
      extracted: {
        date: "2026-07-01",
        amount: 2400,
        currency: "EUR",
        confidence: 1,
        issuer: { ...AGENT },
        invoicingAgent: { ...AGENT },
        partner: AGENT.name,
        vatId: AGENT.vatId,
        recipient: { name: "House of Bandits GmbH", vatId: "ATU99999999" },
      },
    });

    await runExtraction("f-agent-only", fileData, {});
    const doc = await fileDoc("f-agent-only");

    expect(doc.extractedInvoicingAgent).toEqual(AGENT);
    expect(doc.extractedIssuer).toBeNull();
    expect(doc.extractedPartner ?? null).toBeNull();
    expect(doc.extractedVatId ?? null).toBeNull();
  });

  it("leaves a single-party document exactly as before, with no agent", async () => {
    const fileData = await seedFile("f-single");
    q({ isInvoice: true, confidence: 0.95 });
    q({
      rawText: "Rechnung Vendor GmbH",
      extracted: {
        date: "2026-07-01",
        amount: 12000,
        currency: "EUR",
        confidence: 0.9,
        issuer: { name: "Vendor GmbH", vatId: "DE123456789" },
        recipient: { name: "House of Bandits GmbH", vatId: "ATU99999999" },
      },
    });

    await runExtraction("f-single", fileData, {});
    const doc = await fileDoc("f-single");

    expect(doc.extractedInvoicingAgent).toBeNull();
    expect(doc.extractedPartner).toBe("Vendor GmbH");
    expect(doc.extractedVatId).toBe("DE123456789");
  });
});

describe("re-extraction replaces the counterparty fields of the run it replaces (#376)", () => {
  // What a File extracted before #156 landed holds: the agent, read as the issuer.
  const STALE_AGENT_READ = {
    extractionComplete: true,
    extractedPartner: AGENT.name,
    extractedVatId: AGENT.vatId,
    extractedAddress: AGENT.address,
    extractedIban: "AT611904300234573201",
    extractedWebsite: "agent-platform.example",
  };
  // A Kleinunternehmer prints no UID; the only one on the page is the agent's.
  const KLEINUNTERNEHMER = { ...SUPPLIER, vatId: null };

  it("clears the agent's footer UID when the supplier prints none", async () => {
    const fileData = await seedFile("f-stale-ku", STALE_AGENT_READ);
    q({ isInvoice: true, confidence: 0.95 });
    q({
      rawText: "Rechnung ausgestellt von Agent Platform GmbH im Namen von: AL&FA Taxi KG",
      extracted: {
        date: "2026-07-01",
        amount: 2400,
        currency: "EUR",
        confidence: 0.9,
        issuer: { ...KLEINUNTERNEHMER },
        invoicingAgent: { ...AGENT },
        recipient: { name: "House of Bandits GmbH", vatId: "ATU99999999" },
      },
    });

    await runExtraction("f-stale-ku", fileData, {});
    const doc = await fileDoc("f-stale-ku");

    expect(doc.extractedPartner).toBe(SUPPLIER.name);
    expect(doc.extractedAddress).toBe(SUPPLIER.address);
    expect(doc.extractedVatId).toBeNull();
    expect(doc.extractedIban).toBeNull();
    expect(doc.extractedWebsite).toBeNull();
  });

  it("clears the agent read as the issuer when the agent is the only party read", async () => {
    const fileData = await seedFile("f-stale-agent-only", STALE_AGENT_READ);
    q({ isInvoice: true, confidence: 0.95 });
    q({
      rawText: "Rechnung ausgestellt von Agent Platform GmbH im Namen von: AL&FA Taxi KG",
      extracted: {
        date: "2026-07-01",
        amount: 2400,
        currency: "EUR",
        confidence: 1,
        issuer: { ...AGENT },
        invoicingAgent: { ...AGENT },
        partner: AGENT.name,
        vatId: AGENT.vatId,
        recipient: { name: "House of Bandits GmbH", vatId: "ATU99999999" },
      },
    });

    await runExtraction("f-stale-agent-only", fileData, {});
    const doc = await fileDoc("f-stale-agent-only");

    expect(doc.extractedPartner).toBeNull();
    expect(doc.extractedVatId).toBeNull();
    expect(doc.extractedAddress).toBeNull();
    expect(doc.extractedIban).toBeNull();
    expect(doc.extractedWebsite).toBeNull();
  });
});

describe("manual correction does not teach the agent's name as a supplier alias", () => {
  async function seedPartner(): Promise<void> {
    await db.collection("partners").doc("p-supplier").set({
      userId: USER,
      name: SUPPLIER.name,
      aliases: [],
      ibans: [],
      isActive: true,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });
  }

  async function correctByHand(fileId: string, extractedPartner: string): Promise<void> {
    await seedFile(fileId, {
      extractionComplete: true,
      partnerMatchComplete: true,
      partnerId: null,
      extractedPartner,
      extractedInvoicingAgent: { ...AGENT },
      transactionIds: [],
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });
    await db.collection("files").doc(fileId).update({
      partnerId: "p-supplier",
      partnerType: "user",
      partnerMatchedBy: "manual",
      updatedAt: Timestamp.now(),
    });
    await drainTriggers();
    // The trigger learns the alias without awaiting it (fire-and-forget with a
    // .catch): wait for that write to finish before reading it back.
    await __whenShimIdle();
  }

  async function aliases(): Promise<string[]> {
    const partner = (await db.collection("partners").doc("p-supplier").get()).data()!;
    return (partner.aliases as string[]) || [];
  }

  it("refuses the agent's name, however it reached extractedPartner", async () => {
    await seedPartner();
    // A File extracted before the agent had a field of its own: the agent is
    // what its extractedPartner holds, and correcting it is what used to put
    // the agent's name on four Partners in the reported corpus.
    await correctByHand("f-corrected", AGENT.name);
    expect(await aliases()).toEqual([]);
  });

  it("still learns a genuine variant of the supplier's own name", async () => {
    await seedPartner();
    await correctByHand("f-variant", "AL&FA Taxi KG (Wien)");
    expect(await aliases()).toEqual(["AL&FA Taxi KG (Wien)"]);
  });

  // #213: the tool surface writes the same manual assignment, so the same
  // trigger guard has to hold for it. This is the #156 repair path.
  it("refuses the agent's name when the correction comes over assign_partner_to_file", async () => {
    await seedPartner();
    await seedFile("f-tool", {
      extractionComplete: true,
      partnerMatchComplete: true,
      partnerId: null,
      extractedPartner: AGENT.name,
      extractedInvoicingAgent: { ...AGENT },
      transactionIds: [],
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });

    const { handleTool } = await import("../tools/handlers");
    await handleTool(USER, "assign_partner_to_file", { fileId: "f-tool", partnerId: "p-supplier" });
    await drainTriggers();
    await __whenShimIdle();

    expect(await fileDoc("f-tool")).toMatchObject({
      partnerId: "p-supplier",
      partnerMatchedBy: "manual",
    });
    expect(await aliases()).toEqual([]);
  });
});

describe("automatic matching does not fold the agent's name into a Partner (#265)", () => {
  // A File extracted before the agent had a field of its own: its
  // extractedPartner IS the agent, and matching re-runs on it. Automation is
  // on, so the lookup and the LLM dedup behind it both run (mocked Gemini).
  async function seedMatchableFile(
    fileId: string,
    extractedPartner: string,
    invoicingAgent: typeof AGENT | null
  ) {
    await db.collection("subscriptions").doc(USER).set({
      userId: USER,
      automationMode: "active",
      planId: "free",
      // Unlimited AI budget, so the lookup runs instead of the basic fallback.
      adminOverride: "free_plan",
    });
    return seedFile(fileId, {
      extractionComplete: true,
      partnerMatchComplete: false,
      partnerId: null,
      extractedPartner,
      ...(invoicingAgent && { extractedInvoicingAgent: { ...invoicingAgent } }),
      transactionIds: [],
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });
  }

  async function allAliases(): Promise<string[]> {
    const snap = await db.collection("partners").where("userId", "==", USER).get();
    return snap.docs.flatMap((d) => (d.data().aliases as string[]) || []);
  }

  it("leaves the operator's aliases untouched when the extraction folds into it", async () => {
    await db.collection("partners").doc("p-supplier").set({
      userId: USER,
      name: SUPPLIER.name,
      vatId: SUPPLIER.vatId,
      aliases: [],
      ibans: [],
      isActive: true,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });
    const fileData = await seedMatchableFile("f-fold", AGENT.name, AGENT);
    // Company lookup on the agent's name lands on the operator's VAT ID...
    q({ name: SUPPLIER.name, vatId: SUPPLIER.vatId, country: "AT" });
    // ...and the dedup folds the extraction into the existing Partner.
    q({ match: true, matchIndex: 1, reason: "same VAT ID" });

    await runPartnerMatching("f-fold", fileData);

    expect((await fileDoc("f-fold")).partnerId).toBe("p-supplier");
    const supplier = (await db.collection("partners").doc("p-supplier").get()).data()!;
    expect(supplier.aliases).toEqual([]);
  });

  it("does not put the agent's name in the aliases of a newly created Partner", async () => {
    const fileData = await seedMatchableFile("f-create", AGENT.name, AGENT);
    q({ name: SUPPLIER.name, vatId: SUPPLIER.vatId, country: "AT" });

    await runPartnerMatching("f-create", fileData);

    expect((await fileDoc("f-create")).partnerId).toBeTruthy();
    expect(await allAliases()).not.toContain(AGENT.name);
  });

  async function partnerNames(): Promise<string[]> {
    const snap = await db.collection("partners").where("userId", "==", USER).get();
    return snap.docs.map((d) => d.data().name as string);
  }

  it("creates no Partner named after the agent when the lookup finds nothing (#440)", async () => {
    const fileData = await seedMatchableFile("f-fallback", AGENT.name, AGENT);
    // An empty lookup answer: the path that used to fall back to a basic
    // Partner built from the extracted name, which here is the agent.
    q({});

    await runPartnerMatching("f-fallback", fileData);

    expect(await partnerNames()).not.toContain(AGENT.name);
    const file = await fileDoc("f-fallback");
    expect(file.partnerId ?? null).toBeNull();
    expect(file.partnerMatchComplete).toBe(true);
  });

  it("creates no Partner named after the agent when the lookup answers with the agent (#440)", async () => {
    const fileData = await seedMatchableFile("f-agent-lookup", AGENT.name, AGENT);
    q({ name: AGENT.name, vatId: AGENT.vatId, country: "AT" });

    await runPartnerMatching("f-agent-lookup", fileData);

    expect(await partnerNames()).not.toContain(AGENT.name);
    expect((await fileDoc("f-agent-lookup")).partnerId ?? null).toBeNull();
  });

  it("creates a basic Partner from the extracted name as before when the File has no agent (#440)", async () => {
    const fileData = await seedMatchableFile("f-plain-fallback", "Plain Supplier OG", null);
    q({});

    await runPartnerMatching("f-plain-fallback", fileData);

    expect(await partnerNames()).toContain("Plain Supplier OG");
  });

  it("still learns the extracted name when the File has no agent", async () => {
    const fileData = await seedMatchableFile("f-no-agent", AGENT.name, null);
    q({ name: SUPPLIER.name, vatId: SUPPLIER.vatId, country: "AT" });

    await runPartnerMatching("f-no-agent", fileData);

    expect(await allAliases()).toContain(AGENT.name);
  });
});
