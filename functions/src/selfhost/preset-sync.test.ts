/**
 * #836: an admin applies the current preset list to a deployment whose
 * presets are enabled, without "Disable Presets" deleting what an admin
 * added. syncPresetPartners writes what the list changed, keeps what was
 * added since (it stores the list values it last wrote), creates a preset
 * the deployment lacks, and writes no User Partner and no Transaction.
 *
 * The IBAN, address, ids, VAT ids and aliases an admin or a promotion
 * "added" below are invented for the test.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { getFirestore, Timestamp, __resetFirestoreShim } from "./firestore-shim";
import { drainTriggers, __resetTriggerShim } from "./trigger-shim";
import {
  PRESET_PARTNERS,
  RETIRED_PRESET_VAT_IDS,
  ALLOWED_PATTERN_MATCHES,
  generatePresetId,
} from "../partners/presetPartners";
import { syncPresetPartnersCallable, type SyncPresetPartnersResponse } from "../admin/syncPresetPartners";
import { PARTNER_CATALOG_DOC } from "../matching/partnerCatalogVersion";

const db = getFirestore();
const ADMIN = { uid: "admin-1", token: { admin: true, email: "admin@fibuki.test" } };
const USER = { uid: "user-1", token: { email: "user@fibuki.test" } };

const sync = (auth: { uid: string; token: Record<string, unknown> }) =>
  syncPresetPartnersCallable.run({ data: null, auth } as never) as Promise<SyncPresetPartnersResponse>;

const preset = (name: string) => PRESET_PARTNERS.find((p) => p.name === name)!;
const LUFTHANSA = preset("Deutsche Lufthansa AG");
const ALPHABET = preset("Alphabet Inc.");
const POST = preset("Österreichische Post AG");
const REWE = preset("REWE International AG");
const MERKUR = preset("Merkur Versicherung AG");
const HOFER = preset("Hofer KG");
const LIDL = preset("Lidl Österreich GmbH");
const GOOGLE_CLOUD = preset("Google Cloud");
const OLD_UPDATED_AT = Timestamp.fromMillis(Date.UTC(2026, 0, 1));

/** A stored preset as "Enable Presets" wrote it (no provenance), from the list or with the given overrides. */
function storedPreset(p: (typeof PRESET_PARTNERS)[number], overrides: Record<string, unknown> = {}) {
  return {
    name: p.name,
    aliases: p.aliases,
    country: p.country,
    vatId: p.vatId || null,
    website: p.website || null,
    patterns: p.patterns || [],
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
const read = async (name: string) => (await presetDoc(name).get()).data()!;

/** What the list said before a run, as the sync records it. */
const provenanceOf = (p: (typeof PRESET_PARTNERS)[number], overrides: Record<string, unknown> = {}) => ({
  aliases: p.aliases,
  patterns: p.patterns ?? [],
  vatId: p.vatId || null,
  website: p.website || null,
  country: p.country,
  ...overrides,
});

const SEEDED_SPECIALLY = new Set([LUFTHANSA, ALPHABET, POST, REWE, MERKUR, HOFER, LIDL, GOOGLE_CLOUD]);

beforeEach(async () => {
  await __resetFirestoreShim();
  __resetTriggerShim();
});

async function seedEnabledDeployment(): Promise<void> {
  let written = 0;
  for (const p of PRESET_PARTNERS) {
    if (SEEDED_SPECIALLY.has(p)) continue;
    await presetDoc(p.name).set(storedPreset(p));
    // Each write queues the catalog trigger; drain in steps, under the bus's loop guard.
    if (++written % 50 === 0) await drainTriggers();
  }
  // Lufthansa as before #551, with what an admin or a promotion added since.
  await presetDoc(LUFTHANSA.name).set(
    storedPreset(LUFTHANSA, {
      aliases: [...LUFTHANSA.aliases, "Austrian Airlines", "Lufthansa Group"],
      patterns: [
        { pattern: "*austrian*", field: "name", confidence: 90 },
        { pattern: "*lufthansa cargo*", field: "name", confidence: 90 },
      ],
      ibans: ["DE00 0000 0000 0000 0000 01"],
      address: { street: "Teststraße 1", city: "Köln", country: "DE" },
      externalIds: { justizOnline: "FN-TEST-1" },
      vatId: "DE000000001",
    })
  );
  // Alphabet as before #551: "Google Cloud" an alias, the broad pattern without its carve-out.
  await presetDoc(ALPHABET.name).set(
    storedPreset(ALPHABET, {
      aliases: [...ALPHABET.aliases, "Google Cloud"],
      patterns: [{ pattern: "*google*", field: "name", confidence: 92 }],
    })
  );
  // "Merkur" on both, as before #551.
  await presetDoc(REWE.name).set(storedPreset(REWE, { aliases: [...REWE.aliases, "Merkur"] }));
  await presetDoc(MERKUR.name).set(storedPreset(MERKUR, { aliases: ["Merkur"] }));
  // Post: synced before; an admin corrected the VAT id since.
  await presetDoc(POST.name).set(storedPreset(POST, { vatId: "ATU99999999", presetList: provenanceOf(POST) }));
  // Hofer's document, renamed by an admin to Lidl's name; Lidl has none.
  await presetDoc(HOFER.name).set(storedPreset(HOFER, { name: LIDL.name }));
  // A preset the list no longer has, and an admin's own Global Partner.
  await db.doc("globalPartners/preset_gone_gmbh").set({ ...storedPreset(LUFTHANSA), name: "Gone GmbH", aliases: ["Gone"] });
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
    expect((await read(LUFTHANSA.name)).aliases).toContain("Austrian Airlines");
  });

  it("refuses a deployment whose presets are not enabled, and writes nothing", async () => {
    await expect(sync(ADMIN)).rejects.toMatchObject({ code: "failed-precondition" });
    expect((await db.collection("globalPartners").get()).size).toBe(0);
  });

  it("first run: the #551 stale entries go, what was added stays", async () => {
    await seedEnabledDeployment();
    const result = await sync(ADMIN);

    const lufthansa = await read(LUFTHANSA.name);
    // "Austrian Airlines" is now another preset's name, "*austrian*" matches one.
    expect(lufthansa.aliases).toEqual([...LUFTHANSA.aliases, "Lufthansa Group"]);
    expect(lufthansa.patterns).toEqual([{ pattern: "*lufthansa cargo*", field: "name", confidence: 90 }]);
    expect(lufthansa).toMatchObject({
      ibans: ["DE00 0000 0000 0000 0000 01"],
      address: { street: "Teststraße 1", city: "Köln", country: "DE" },
      externalIds: { justizOnline: "FN-TEST-1" },
      // The list has no VAT id for Lufthansa: the admin's stays (and is reported, below).
      vatId: "DE000000001",
      createdAt: OLD_UPDATED_AT,
    });

    const alphabet = await read(ALPHABET.name);
    expect(alphabet.aliases).toEqual(ALPHABET.aliases);
    expect(alphabet.patterns).toEqual(ALPHABET.patterns);
    // Retired from every preset.
    expect((await read(REWE.name)).aliases).toEqual(REWE.aliases);
    expect((await read(MERKUR.name)).aliases).toEqual([]);

    expect(result.updatedNames.sort()).toEqual([ALPHABET.name, HOFER.name, LUFTHANSA.name, MERKUR.name, REWE.name].sort());
    expect(result.createdNames.sort()).toEqual([GOOGLE_CLOUD.name, LIDL.name].sort());
    expect(result).toMatchObject({ updated: 5, created: 2, unchanged: PRESET_PARTNERS.length - 7, notInList: 1 });
    expect(result.notInListNames).toEqual(["Gone GmbH"]);

    // Unchanged presets get their provenance and nothing else.
    const unchanged = PRESET_PARTNERS.find((p) => !SEEDED_SPECIALLY.has(p))!;
    expect((await read(unchanged.name)).presetList).toEqual(provenanceOf(unchanged));
    // Neither the preset the list dropped nor the admin's own Partner.
    expect((await db.doc("globalPartners/preset_gone_gmbh").get()).data()!.aliases).toEqual(["Gone"]);
    expect((await db.doc("globalPartners/manual-1").get()).data()).toMatchObject({ name: "Admin Partner", aliases: ["AP"] });
  });

  it("a stored document matches one list entry: a preset renamed to another's name is not written twice", async () => {
    await seedEnabledDeployment();
    await sync(ADMIN);
    expect((await read(HOFER.name)).name).toBe(HOFER.name);
    expect(await read(LIDL.name)).toMatchObject({ name: LIDL.name, aliases: LIDL.aliases, source: "preset" });
  });

  it("a list VAT id correction lands; an admin's own VAT id is kept and reported", async () => {
    await seedEnabledDeployment();
    // Alphabet was synced with a wrong VAT id the list has corrected since.
    await presetDoc(ALPHABET.name).update({ vatId: "IE0000000X", presetList: provenanceOf(ALPHABET, { vatId: "IE0000000X" }) });
    const result = await sync(ADMIN);

    expect((await read(ALPHABET.name)).vatId).toBe(ALPHABET.vatId);
    expect((await read(POST.name)).vatId).toBe("ATU99999999");
    expect((await read(LUFTHANSA.name)).vatId).toBe("DE000000001");
    expect(result.conflicts).toEqual([
      { preset: POST.name, field: "vatId", stored: "ATU99999999", list: POST.vatId },
      { preset: LUFTHANSA.name, field: "vatId", stored: "DE000000001", list: null },
    ]);
  });

  it("a VAT id #361 removed or corrected goes on the first run; one the sync wrote and the list dropped goes later", async () => {
    await seedEnabledDeployment();
    const NETFLIX = preset("Netflix, Inc.");
    const MAGENTA = preset("Magenta Telekom");
    expect(NETFLIX.vatId).toBeUndefined();
    // As seeded before #361.
    await presetDoc(NETFLIX.name).update({ vatId: RETIRED_PRESET_VAT_IDS[NETFLIX.name] });
    await presetDoc(MAGENTA.name).update({ vatId: "ATU62895668" });
    // Synced once with a VAT id the list has dropped since.
    const DROPPED = PRESET_PARTNERS.find((p) => !p.vatId && !SEEDED_SPECIALLY.has(p) && p !== NETFLIX)!;
    await presetDoc(DROPPED.name).update({ vatId: "XX000000001", presetList: provenanceOf(DROPPED, { vatId: "XX000000001" }) });
    const result = await sync(ADMIN);

    expect((await read(NETFLIX.name)).vatId).toBeNull();
    expect((await read(MAGENTA.name)).vatId).toBe("ATU45011703");
    expect((await read(DROPPED.name)).vatId).toBeNull();
    expect(result.updatedNames).toEqual(expect.arrayContaining([NETFLIX.name, MAGENTA.name, DROPPED.name]));
    expect(result.conflicts.map((c) => c.preset)).not.toEqual(expect.arrayContaining([NETFLIX.name]));
    expect(result.conflicts).toContainEqual({ preset: LUFTHANSA.name, field: "vatId", stored: "DE000000001", list: null });
  });

  it("keeps a pattern the names guard allows: Twilio's migration pattern that matches 'Twilio SendGrid'", async () => {
    await seedEnabledDeployment();
    const TWILIO = preset("Twilio Inc.");
    const pattern = ALLOWED_PATTERN_MATCHES.find((a) => a.owner === TWILIO.name)!.pattern;
    await presetDoc(TWILIO.name).update({ patterns: [{ pattern, field: "name", confidence: 92 }] });
    await sync(ADMIN);
    expect((await read(TWILIO.name)).patterns).toEqual([...(TWILIO.patterns ?? []), { pattern, field: "name", confidence: 92 }]);
  });

  it("an alias a promotion adds survives two runs, and a run with nothing new writes nothing", async () => {
    await seedEnabledDeployment();
    await sync(ADMIN);
    // What generatePromotionCandidates does to a Global Partner matched by VAT id.
    const before = await read(LUFTHANSA.name);
    await presetDoc(LUFTHANSA.name).update({ aliases: [...before.aliases, "Miles & More"] });

    const second = await sync(ADMIN);
    expect((await read(LUFTHANSA.name)).aliases).toEqual([...LUFTHANSA.aliases, "Lufthansa Group", "Miles & More"]);
    expect(second).toMatchObject({ updated: 0, created: 0, unchanged: PRESET_PARTNERS.length, updatedNames: [] });

    const stamp = (await read(LUFTHANSA.name)).updatedAt.toMillis();
    const third = await sync(ADMIN);
    expect((await read(LUFTHANSA.name)).aliases).toEqual([...LUFTHANSA.aliases, "Lufthansa Group", "Miles & More"]);
    expect((await read(LUFTHANSA.name)).updatedAt.toMillis()).toBe(stamp);
    expect(third).toMatchObject({ updated: 0, created: 0, unchanged: PRESET_PARTNERS.length });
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
});
