/**
 * #836: an admin applies the current preset list to a deployment whose
 * presets are enabled, without "Disable Presets" deleting what an admin
 * added. syncPresetPartners writes a stored preset's names, aliases and
 * patterns, creates a preset the deployment lacks, and leaves every other
 * field, every User Partner and every Transaction as they are.
 *
 * The IBAN, address and ids below are invented for the test.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { getFirestore, Timestamp, __resetFirestoreShim } from "./firestore-shim";
import { drainTriggers, __resetTriggerShim } from "./trigger-shim";
import { PRESET_PARTNERS, generatePresetId } from "../partners/presetPartners";
import { syncPresetPartnersCallable } from "../admin/syncPresetPartners";
import { PARTNER_CATALOG_DOC } from "../matching/partnerCatalogVersion";

const db = getFirestore();
const ADMIN = { uid: "admin-1", token: { admin: true, email: "admin@fibuki.test" } };
const USER = { uid: "user-1", token: { email: "user@fibuki.test" } };

const sync = (auth: { uid: string; token: Record<string, unknown> }) =>
  syncPresetPartnersCallable.run({ data: null, auth } as never) as Promise<{
    updated: number;
    created: number;
    unchanged: number;
    notInList: number;
    changedNames: string[];
  }>;

const LUFTHANSA = PRESET_PARTNERS.find((p) => p.name === "Deutsche Lufthansa AG")!;
const AMAZON = PRESET_PARTNERS.find((p) => p.name === "Amazon.com, Inc.")!;
const OLD_UPDATED_AT = Timestamp.fromMillis(Date.UTC(2026, 0, 1));

/** A stored preset as "Enable Presets" writes it, from the list or with the given overrides. */
function storedPreset(preset: (typeof PRESET_PARTNERS)[number], overrides: Record<string, unknown> = {}) {
  return {
    name: preset.name,
    aliases: preset.aliases,
    country: preset.country,
    vatId: preset.vatId || null,
    website: preset.website || null,
    patterns: preset.patterns || [],
    address: null,
    ibans: [],
    externalIds: null,
    source: "preset",
    isActive: true,
    createdAt: OLD_UPDATED_AT,
    updatedAt: OLD_UPDATED_AT,
    ...overrides,
  };
}

const presetDoc = (name: string) => db.doc(`globalPartners/${generatePresetId(name)}`);

beforeEach(async () => {
  await __resetFirestoreShim();
  __resetTriggerShim();
});

async function seedEnabledDeployment(): Promise<void> {
  // Every preset as the list has it, but Lufthansa as it was before #551,
  // with what an admin added to it since.
  let written = 0;
  for (const preset of PRESET_PARTNERS) {
    if (preset === LUFTHANSA || preset === AMAZON) continue;
    await presetDoc(preset.name).set(storedPreset(preset));
    // Each write queues the catalog trigger; drain in steps, under the bus's loop guard.
    if (++written % 50 === 0) await drainTriggers();
  }
  await presetDoc(LUFTHANSA.name).set(
    storedPreset(LUFTHANSA, {
      aliases: [...LUFTHANSA.aliases, "Austrian Airlines"],
      patterns: [{ pattern: "*lufthansa*", field: "name", confidence: 92 }, { pattern: "*austrian*", field: "name", confidence: 90 }],
      ibans: ["DE00 0000 0000 0000 0000 01"],
      address: { street: "Teststraße 1", city: "Köln", country: "DE" },
      externalIds: { justizOnline: "FN-TEST-1" },
      vatId: "DE000000001",
      website: "lufthansa.test",
    })
  );
  // A preset the list no longer has.
  await db.doc("globalPartners/preset_gone_gmbh").set({ ...storedPreset(LUFTHANSA), name: "Gone GmbH", aliases: ["Gone"] });
  // An admin's own Global Partner.
  await db.doc("globalPartners/manual-1").set({ name: "Admin Partner", aliases: ["AP"], source: "manual", isActive: true });
  // A User's local copy of the preset, with the old alias, and a Transaction assigned through it.
  await db.doc("partners/local-lh").set({
    userId: USER.uid,
    name: LUFTHANSA.name,
    aliases: [...LUFTHANSA.aliases, "Austrian Airlines"],
    globalPartnerId: generatePresetId(LUFTHANSA.name),
    isActive: true,
  });
  await db.doc("transactions/t-aua").set({
    userId: USER.uid,
    name: "AUSTRIAN AIRLINES 0815",
    amount: -12000,
    date: Timestamp.fromMillis(Date.UTC(2026, 5, 1)),
    partnerId: "local-lh",
    partnerType: "user",
    partnerMatchedBy: "auto",
  });
  await drainTriggers();
}

describe("syncPresetPartners (#836)", () => {
  it("refuses a caller without the admin claim", async () => {
    await seedEnabledDeployment();
    await expect(sync(USER)).rejects.toMatchObject({ code: "permission-denied" });
    expect((await presetDoc(LUFTHANSA.name).get()).data()!.aliases).toContain("Austrian Airlines");
  });

  it("refuses a deployment whose presets are not enabled, and writes nothing", async () => {
    await expect(sync(ADMIN)).rejects.toMatchObject({ code: "failed-precondition" });
    expect((await db.collection("globalPartners").get()).size).toBe(0);
  });

  it("writes names, aliases and patterns from the list and keeps what an admin added", async () => {
    await seedEnabledDeployment();
    const result = await sync(ADMIN);

    expect(result).toMatchObject({ updated: 1, created: 1, unchanged: PRESET_PARTNERS.length - 2, notInList: 1 });
    expect(result.changedNames.sort()).toEqual([AMAZON.name, LUFTHANSA.name].sort());

    const lufthansa = (await presetDoc(LUFTHANSA.name).get()).data()!;
    expect(lufthansa.aliases).toEqual(LUFTHANSA.aliases);
    expect(lufthansa.patterns).toEqual(LUFTHANSA.patterns ?? []);
    expect(lufthansa).toMatchObject({
      ibans: ["DE00 0000 0000 0000 0000 01"],
      address: { street: "Teststraße 1", city: "Köln", country: "DE" },
      externalIds: { justizOnline: "FN-TEST-1" },
      vatId: "DE000000001",
      website: "lufthansa.test",
      createdAt: OLD_UPDATED_AT,
    });

    const amazon = (await presetDoc(AMAZON.name).get()).data()!;
    expect(amazon).toMatchObject({ name: AMAZON.name, aliases: AMAZON.aliases, source: "preset", isActive: true, ibans: [] });

    // Unchanged presets are not written at all.
    const unchanged = PRESET_PARTNERS.find((p) => p !== LUFTHANSA && p !== AMAZON)!;
    expect((await presetDoc(unchanged.name).get()).data()!.updatedAt.toMillis()).toBe(OLD_UPDATED_AT.toMillis());
    // Neither the preset the list dropped nor the admin's own Partner.
    expect((await db.doc("globalPartners/preset_gone_gmbh").get()).data()!.aliases).toEqual(["Gone"]);
    expect((await db.doc("globalPartners/manual-1").get()).data()).toMatchObject({ name: "Admin Partner", aliases: ["AP"] });
  });

  it("touches no User Partner and no Transaction, and raises the Partner catalog version", async () => {
    await seedEnabledDeployment();
    const versionBefore = ((await db.doc(PARTNER_CATALOG_DOC).get()).data()?.version as number) ?? 0;
    const partnerBefore = (await db.doc("partners/local-lh").get()).data();
    const txBefore = (await db.doc("transactions/t-aua").get()).data();

    await sync(ADMIN);
    await drainTriggers();

    expect((await db.doc("partners/local-lh").get()).data()).toEqual(partnerBefore);
    expect((await db.doc("transactions/t-aua").get()).data()).toEqual(txBefore);
    expect((await db.doc(PARTNER_CATALOG_DOC).get()).data()!.version).toBeGreaterThan(versionBefore);
  });

  it("a second run changes nothing", async () => {
    await seedEnabledDeployment();
    await sync(ADMIN);
    const again = await sync(ADMIN);
    expect(again).toMatchObject({ updated: 0, created: 0, unchanged: PRESET_PARTNERS.length, changedNames: [] });
  });
});
