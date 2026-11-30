/**
 * The payee rule (#550, ADR-0011): a Transaction's Partner is the business
 * the money went to; a File's Partner is the supplier. Connecting a File
 * never overwrites the Transaction's Partner and never gives the File the
 * Transaction's. An empty one is filled only when every File names the same
 * Partner.
 *
 * Every case runs through each writer that used to sync "the File wins", so
 * the result cannot depend on which of them ran last.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { getFirestore, __resetFirestoreShim, __whenShimIdle } from "./firestore-shim";
import { __resetTriggerShim } from "./trigger-shim";

// REAL application code, unmodified:
import { handleTool } from "../tools/handlers";
import { payeeFillFromFiles, payeeLineOf } from "../partners/payeeRule";
import { connectFileToTransactionCallable } from "../files/connectFileToTransaction";
import { matchFilePartner } from "../matching/matchFilePartner";

const db = getFirestore();
const USER = "stefan-test";

interface Scenario {
  /** The Transaction before the File arrives. */
  tx: { partnerId?: string; partnerMatchedBy?: string };
  /** The bank line's text; a supplier's own transfer unless a case says otherwise. */
  name?: string;
  /** Files already on the Transaction, by their Partner. */
  others?: Array<string | null>;
  /** The arriving File's Partner. */
  filePartnerId: string;
}

type Writer = (s: Scenario) => Promise<void>;

async function seedTransaction(s: Scenario, extraFileIds: string[] = []) {
  const otherIds = (s.others ?? []).map((_, i) => `f-other-${i}`);
  for (const [i, partnerId] of (s.others ?? []).entries()) {
    await db.collection("files").doc(otherIds[i]).set({
      userId: USER,
      fileName: `other-${i}.pdf`,
      partnerId,
      partnerType: partnerId ? "user" : null,
      transactionIds: ["t-1"],
      extractionComplete: true,
    });
  }
  await db.collection("transactions").doc("t-1").set({
    userId: USER,
    amount: -2020,
    name: s.name ?? "HETZNER ONLINE GMBH",
    ...s.tx,
    fileIds: [...otherIds, ...extraFileIds],
  });
}

async function seedFile(partnerId: string | null, transactionIds: string[] = []) {
  await db.collection("files").doc("f-new").set({
    userId: USER,
    fileName: "new.pdf",
    partnerId,
    partnerType: partnerId ? "user" : null,
    partnerMatchConfidence: partnerId ? 92 : null,
    partnerMatchedBy: partnerId ? "auto" : null,
    partnerMatchComplete: true,
    extractionComplete: true,
    transactionIds,
  });
}

const connectByTool = () => handleTool(USER, "connect_file_to_transaction", { fileId: "f-new", transactionId: "t-1" });
const connectByCallable = () =>
  connectFileToTransactionCallable.run({
    data: { fileId: "f-new", transactionId: "t-1" },
    auth: { uid: USER, token: {} },
  } as never);

const viaConnectTool: Writer = async (s) => {
  await seedTransaction(s);
  await seedFile(s.filePartnerId);
  await connectByTool();
};

const viaConnectCallable: Writer = async (s) => {
  await seedTransaction(s);
  await seedFile(s.filePartnerId);
  await connectByCallable();
};

/** The File is already on the Transaction; Partner matching then assigns its Partner. */
const viaFilePartnerMatch: Writer = async (s) => {
  await seedTransaction(s, ["f-new"]);
  await seedFile(null, ["t-1"]);
  await db.collection("fileConnections").doc("c-new").set({ userId: USER, fileId: "f-new", transactionId: "t-1" });
  const before = (await db.collection("files").doc("f-new").get()).data()!;
  const after = { ...before, partnerId: s.filePartnerId, partnerType: "user", partnerMatchedBy: "auto" };
  await db.collection("files").doc("f-new").update(after);
  await (matchFilePartner as unknown as (e: unknown) => Promise<void>)({
    data: { before: { data: () => before }, after: { data: () => after } },
    params: { fileId: "f-new" },
  });
};

const WRITERS: Array<[string, Writer]> = [
  ["connect_file_to_transaction", viaConnectTool],
  ["the connect callable", viaConnectCallable],
  ["the File Partner match", viaFilePartnerMatch],
];

async function tx() {
  return (await db.collection("transactions").doc("t-1").get()).data()!;
}

beforeEach(async () => {
  await __whenShimIdle();
  await __resetFirestoreShim();
  __resetTriggerShim();
});

describe.each(WRITERS)("the payee rule through %s", (_name, write) => {
  it("keeps a set Transaction Partner when the File names another", async () => {
    await write({ tx: { partnerId: "p-amazon", partnerMatchedBy: "auto" }, filePartnerId: "p-seller-pl" });
    expect(await tx()).toMatchObject({ partnerId: "p-amazon", partnerMatchedBy: "auto" });
    expect((await tx()).bankPartnerId).toBeUndefined();
  });

  it("keeps a Transaction Partner set by hand", async () => {
    await write({ tx: { partnerId: "p-uber", partnerMatchedBy: "manual" }, filePartnerId: "p-taxi-operator" });
    expect(await tx()).toMatchObject({ partnerId: "p-uber", partnerMatchedBy: "manual" });
  });

  it("fills an empty Transaction Partner when every File names the same one", async () => {
    await write({ tx: {}, others: ["p-hetzner"], filePartnerId: "p-hetzner" });
    expect(await tx()).toMatchObject({ partnerId: "p-hetzner", partnerMatchedBy: "auto", partnerType: "user" });
  });

  it("fills an empty Transaction Partner from its only File", async () => {
    await write({ tx: {}, filePartnerId: "p-hetzner" });
    expect((await tx()).partnerId).toBe("p-hetzner");
  });

  it("leaves an empty Transaction Partner empty when the Files name different ones", async () => {
    await write({ tx: {}, others: ["p-seller-pl"], filePartnerId: "p-seller-hk" });
    expect((await tx()).partnerId ?? null).toBeNull();
  });

  it("leaves it empty while another File has no Partner yet", async () => {
    await write({ tx: {}, others: [null], filePartnerId: "p-seller-hk" });
    expect((await tx()).partnerId ?? null).toBeNull();
  });
});

// #887: a Platform collects the payment for the seller or driver company
// that did the work (ADR-0019). Its charge never takes that seller as its
// Partner, or the next Platform line is matched against one seller.
describe.each(WRITERS)("a Platform charge without a Partner, through %s", (_name, write) => {
  it.each([
    ["an Amazon marketplace line", "AMZN Mktp DE*2K4LX81"],
    ["an Uber ride", "UBR* PENDING.UBER.COM"],
    ["an Opodo booking", "OPODO LTD"],
  ])("does not take the File's seller on %s", async (_case, name) => {
    await write({ tx: {}, name, filePartnerId: "p-seller-hk" });
    const after = await tx();
    expect(after.partnerId ?? null).toBeNull();
    const history = (after.automationHistory ?? []) as Array<Record<string, unknown>>;
    expect(history.filter((e) => e.type === "partner_assigned")).toEqual([]);
  });

  it("does not take the seller even when every File names it", async () => {
    await write({ tx: {}, name: "AMZN Mktp DE*2K4LX81", others: ["p-seller-hk"], filePartnerId: "p-seller-hk" });
    expect((await tx()).partnerId ?? null).toBeNull();
  });

  it("keeps the Platform it already has", async () => {
    await write({ tx: { partnerId: "p-amazon", partnerMatchedBy: "auto" }, name: "AMZN Mktp DE*2K4LX81", filePartnerId: "p-seller-hk" });
    expect((await tx()).partnerId).toBe("p-amazon");
  });
});

// #887's guard needs the bank line; the rule's input type requires all of it,
// so a caller cannot hand over the Partner alone and skip the guard.
describe("the payee rule's input", () => {
  it("is read from a stored Transaction with its whole bank line", () => {
    const line = payeeLineOf({ partnerId: null, partner: "AMZN Mktp DE*2K4LX81", amount: -2020 });
    expect(line).toEqual({ partnerId: null, name: null, partner: "AMZN Mktp DE*2K4LX81", partnerName: null });
    expect(payeeFillFromFiles(line, [{ partnerId: "p-seller-hk" }])).toBeNull();
  });

  it("refuses a Partner without its bank line at compile time", () => {
    // @ts-expect-error a Partner alone would skip the Platform guard (#887)
    expect(payeeFillFromFiles({ partnerId: null }, [{ partnerId: "p-seller-hk" }])).not.toBeNull();
  });
});

describe("a File without a Partner", () => {
  it.each([
    ["connect_file_to_transaction", connectByTool],
    ["the connect callable", connectByCallable],
  ] as Array<[string, () => Promise<unknown>]>)("is not given the Transaction's Partner through %s", async (_name, connect) => {
    await seedTransaction({ tx: { partnerId: "p-uber", partnerMatchedBy: "auto" }, filePartnerId: "" });
    await seedFile(null);
    await connect();
    expect((await db.collection("files").doc("f-new").get()).data()!.partnerId).toBeNull();
    expect((await tx()).partnerId).toBe("p-uber");
  });
});
