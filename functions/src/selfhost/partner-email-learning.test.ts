/**
 * Partner email learning at its interface (#631, ADR-0016): adding and
 * removing a Partner's email domains and email search patterns, against the
 * self-host in-memory database, through the module and through the two
 * callables the browser uses.
 *
 *   npx vitest run --config vitest.selfhost.config.ts src/selfhost/partner-email-learning.test.ts --pool=forks --maxWorkers=1
 */

process.env.FIBUKI_STORAGE = "memory";

import { describe, it, expect, beforeEach } from "vitest";
import { getFirestore, Timestamp, __resetFirestoreShim, __whenShimIdle } from "./firestore-shim";
import { __resetTriggerShim, drainTriggers } from "./trigger-shim";
import {
  addPartnerEmailDomain,
  learnPartnerEmailSearchPattern,
  removeIntegrationFromEmailSearchPatterns,
  removePartnerEmailDomain,
  removePartnerEmailSearchPattern,
} from "../partners/emailLearning";
import { addEmailDomainToPartnerCallable, removeEmailPatternFromPartnerCallable } from "../partners/emailLearningCallables";

const db = getFirestore();
const USER = "learn-user";
const OTHER = "learn-other";

type Callable = { run: (r: never) => Promise<unknown> };
const call = (callable: unknown, data: Record<string, unknown>, uid = USER) =>
  (callable as Callable).run({ data, auth: { uid, token: {} } } as never);

const partner = async (id: string) => (await db.collection("partners").doc(id).get()).data()!;
const patternTexts = async (id: string) => ((await partner(id)).emailSearchPatterns as Array<{ pattern: string }>).map((p) => p.pattern);
const pattern = (text: string, extra: Record<string, unknown> = {}) => ({
  pattern: text,
  integrationIds: ["mail-1"],
  confidence: 60,
  usageCount: 1,
  ...extra,
});

beforeEach(async () => {
  await __whenShimIdle();
  await __resetFirestoreShim();
  __resetTriggerShim();
  await db.collection("partners").doc("p-1").set({ userId: USER, name: "Hetzner", isActive: true, emailDomains: [] });
  await db.collection("partners").doc("p-other").set({ userId: OTHER, name: "Theirs", isActive: true, emailDomains: ["theirs.test"], emailSearchPatterns: [pattern("from:theirs.test")] });
  await db.collection("globalPartners").doc("g-1").set({ name: "Global", isActive: true });
});

describe("email domains", () => {
  it("adding one twice keeps one, and stamps when the domains changed", async () => {
    expect(await addPartnerEmailDomain(db, USER, "p-1", " Hetzner.COM ")).toBe("added");
    const first = await partner("p-1");
    expect(first.emailDomains).toEqual(["hetzner.com"]);
    expect(first.emailDomainsUpdatedAt).toBeInstanceOf(Timestamp);

    expect(await addPartnerEmailDomain(db, USER, "p-1", "hetzner.com")).toBe("unchanged");
    const second = await partner("p-1");
    expect(second.emailDomains).toEqual(["hetzner.com"]);
    expect(second.emailDomainsUpdatedAt).toEqual(first.emailDomainsUpdatedAt);
  });

  it("adding at once from many writers keeps each domain once", async () => {
    await Promise.all([
      addPartnerEmailDomain(db, USER, "p-1", "a.test"),
      addPartnerEmailDomain(db, USER, "p-1", "b.test"),
      addPartnerEmailDomain(db, USER, "p-1", "a.test"),
      addPartnerEmailDomain(db, USER, "p-1", "c.test"),
    ]);
    expect(((await partner("p-1")).emailDomains as string[]).sort()).toEqual(["a.test", "b.test", "c.test"]);
  });

  it("removes by value and leaves the rest", async () => {
    await db.collection("partners").doc("p-1").update({ emailDomains: ["a.test", "hetzner.com", "b.test"] });
    expect(await removePartnerEmailDomain(db, USER, "p-1", "HETZNER.com")).toBe("removed");
    expect((await partner("p-1")).emailDomains).toEqual(["a.test", "b.test"]);
    expect(await removePartnerEmailDomain(db, USER, "p-1", "hetzner.com")).toBe("unchanged");
  });

  it("teaches only the User's own Partner", async () => {
    expect(await addPartnerEmailDomain(db, USER, "p-other", "mine.test")).toBe("not-found");
    expect(await addPartnerEmailDomain(db, USER, "g-1", "mine.test")).toBe("not-found");
    expect(await addPartnerEmailDomain(db, USER, "nope", "mine.test")).toBe("not-found");
    expect(await removePartnerEmailDomain(db, USER, "p-other", "theirs.test")).toBe("not-found");
    expect((await partner("p-other")).emailDomains).toEqual(["theirs.test"]);
    expect((await db.collection("globalPartners").doc("g-1").get()).data()!.emailDomains).toBeUndefined();
  });
});

describe("email search patterns", () => {
  it("learning one twice keeps one, more confident and counted", async () => {
    await learnPartnerEmailSearchPattern(db, USER, "p-1", { pattern: "from:hetzner.com rechnung", integrationIds: ["mail-1"], confidence: 60, sourceTransactionId: "t1" });
    await learnPartnerEmailSearchPattern(db, USER, "p-1", { pattern: " From:Hetzner.com Rechnung ", integrationIds: ["mail-2"], confidence: 60 });

    const stored = (await partner("p-1")).emailSearchPatterns as Array<Record<string, unknown>>;
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      pattern: "from:hetzner.com rechnung",
      integrationIds: ["mail-1", "mail-2"],
      confidence: 70,
      usageCount: 2,
      sourceTransactionId: "t1",
    });
  });

  it("removes by value, not by position", async () => {
    await db.collection("partners").doc("p-1").update({ emailSearchPatterns: [pattern("a"), pattern("b"), pattern("c")] });
    expect(await removePartnerEmailSearchPattern(db, USER, "p-1", " B ")).toBe("removed");
    expect(await patternTexts("p-1")).toEqual(["a", "c"]);
    // The pattern that now stands where "b" stood is not the one asked for.
    expect(await removePartnerEmailSearchPattern(db, USER, "p-1", "b")).toBe("unchanged");
    expect(await patternTexts("p-1")).toEqual(["a", "c"]);
  });

  it("a concurrent add and remove both land", async () => {
    await db.collection("partners").doc("p-1").update({ emailSearchPatterns: [pattern("a"), pattern("b")] });

    await Promise.all([
      removePartnerEmailSearchPattern(db, USER, "p-1", "a"),
      learnPartnerEmailSearchPattern(db, USER, "p-1", { pattern: "c", integrationIds: ["mail-1"], confidence: 60 }),
      addPartnerEmailDomain(db, USER, "p-1", "hetzner.com"),
      learnPartnerEmailSearchPattern(db, USER, "p-1", { pattern: "d", integrationIds: ["mail-1"], confidence: 60 }),
      removePartnerEmailSearchPattern(db, USER, "p-1", "b"),
    ]);

    expect((await patternTexts("p-1")).sort()).toEqual(["c", "d"]);
    expect((await partner("p-1")).emailDomains).toEqual(["hetzner.com"]);
  });

  it("a disconnected Mail Integration leaves the patterns, and one with none left goes", async () => {
    await db.collection("partners").doc("p-1").update({
      emailSearchPatterns: [pattern("only", { integrationIds: ["mail-1"] }), pattern("both", { integrationIds: ["mail-1", "mail-2"] }), pattern("other", { integrationIds: ["mail-2"] })],
    });
    await db.collection("partners").doc("p-other").update({ emailSearchPatterns: [pattern("from:theirs.test", { integrationIds: ["mail-1"] })] });

    await removeIntegrationFromEmailSearchPatterns(db, USER, "mail-1");

    expect((await partner("p-1")).emailSearchPatterns).toEqual([
      expect.objectContaining({ pattern: "both", integrationIds: ["mail-2"] }),
      expect.objectContaining({ pattern: "other", integrationIds: ["mail-2"] }),
    ]);
    expect((await partner("p-other")).emailSearchPatterns).toHaveLength(1);
  });

  it("teaches only the User's own Partner", async () => {
    expect(await learnPartnerEmailSearchPattern(db, USER, "p-other", { pattern: "x", integrationIds: ["mail-1"], confidence: 60 })).toBe("not-found");
    expect(await removePartnerEmailSearchPattern(db, USER, "p-other", "from:theirs.test")).toBe("not-found");
    expect(await patternTexts("p-other")).toEqual(["from:theirs.test"]);
  });
});

describe("the browser's two callables", () => {
  it("add this domain: once, for the caller's own Partner only", async () => {
    expect(await call(addEmailDomainToPartnerCallable, { partnerId: "p-1", domain: "Hetzner.com" })).toEqual({ success: true, added: true });
    expect(await call(addEmailDomainToPartnerCallable, { partnerId: "p-1", domain: "hetzner.com" })).toEqual({ success: true, added: false });
    expect((await partner("p-1")).emailDomains).toEqual(["hetzner.com"]);

    await expect(call(addEmailDomainToPartnerCallable, { partnerId: "p-other", domain: "mine.test" })).rejects.toMatchObject({ code: "not-found" });
    await expect(call(addEmailDomainToPartnerCallable, { partnerId: "g-1", domain: "mine.test" })).rejects.toMatchObject({ code: "not-found" });
    expect((await partner("p-other")).emailDomains).toEqual(["theirs.test"]);
  });

  it.each([[""], ["   "], ["not a domain"], ["billing@hetzner.com"], ["hetzner"], ["hetzner.com/path"], [7]])(
    "add this domain refuses %j",
    async (domain) => {
      await expect(call(addEmailDomainToPartnerCallable, { partnerId: "p-1", domain })).rejects.toMatchObject({ code: "invalid-argument" });
      expect((await partner("p-1")).emailDomains).toEqual([]);
    }
  );

  it("remove this pattern: by its text, for the caller's own Partner only", async () => {
    await db.collection("partners").doc("p-1").update({ emailSearchPatterns: [pattern("a"), pattern("b")] });

    expect(await call(removeEmailPatternFromPartnerCallable, { partnerId: "p-1", pattern: "a" })).toEqual({ success: true, removed: true });
    expect(await patternTexts("p-1")).toEqual(["b"]);

    await expect(call(removeEmailPatternFromPartnerCallable, { partnerId: "p-1", pattern: "a" })).rejects.toMatchObject({ code: "not-found" });
    await expect(call(removeEmailPatternFromPartnerCallable, { partnerId: "p-1", pattern: "" })).rejects.toMatchObject({ code: "invalid-argument" });
    await expect(call(removeEmailPatternFromPartnerCallable, { partnerId: "p-other", pattern: "from:theirs.test" })).rejects.toMatchObject({ code: "not-found" });
    expect(await patternTexts("p-other")).toEqual(["from:theirs.test"]);
  });
});

describe("adding a domain re-runs File matching for the Partner", () => {
  it("a File from that sender, with no Partner yet, is matched to it", async () => {
    await import("../matching/onPartnerUpdate");
    await db.collection("files").doc("f-1").set({
      userId: USER,
      fileName: "rechnung.pdf",
      gmailSenderDomain: "hetzner.com",
      extractionComplete: true,
      partnerMatchComplete: true,
      partnerId: null,
      transactionIds: [],
      uploadedAt: Timestamp.now(),
    });
    await drainTriggers();

    await call(addEmailDomainToPartnerCallable, { partnerId: "p-1", domain: "hetzner.com" });
    await drainTriggers();

    const file = (await db.collection("files").doc("f-1").get()).data()!;
    expect(file.partnerSuggestions).toEqual([expect.objectContaining({ partnerId: "p-1", source: "emailDomain" })]);
    expect(file.partnerId).toBe("p-1");
  });
});
