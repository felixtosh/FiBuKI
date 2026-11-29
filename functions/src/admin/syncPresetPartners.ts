/**
 * Apply the current preset list to a deployment whose presets are enabled
 * (#836). A change to the list in the code (#551's collision fixes) reached no
 * stored Global Partner: "Disable Presets" deletes every preset, the IBANs,
 * addresses and ids an admin added with it, and only then can "Enable" write
 * the new list.
 *
 * This writes a stored preset's names, aliases and patterns from the list and
 * nothing else, so what an admin added or corrected (IBANs, address, ids, VAT
 * id, website, country) survives. A preset the list has and the deployment
 * lacks is created; a stored preset the list no longer has is left as it is
 * and counted. A preset written here raises the Partner catalog version
 * (`partnerCatalogVersion.ts`), so each User's unassigned Transactions are
 * matched against the new list on their next catch-up, as for any Global
 * Partner change. It writes no User Partner and no Transaction: a Transaction
 * already assigned keeps its Partner.
 */

import { Timestamp } from "firebase-admin/firestore";
import { createCallable, HttpsError } from "../utils/createCallable";
import { isAdminCaller } from "../utils/adminCaller";
import { PRESET_PARTNERS, generatePresetId, type PresetPartner } from "../partners/presetPartners";

/** The fields of a stored preset this sync owns. Every other field is the admin's. */
const SYNCED_FIELDS = ["name", "aliases", "patterns"] as const;

export interface SyncPresetPartnersResponse {
  /** Stored presets whose names, aliases or patterns changed. */
  updated: number;
  /** Presets of the list the deployment did not have yet. */
  created: number;
  unchanged: number;
  /** Stored presets the list no longer has: left as they are. */
  notInList: number;
  /** The names of the updated and created presets. */
  changedNames: string[];
}

function syncedValues(preset: PresetPartner) {
  return { name: preset.name, aliases: preset.aliases, patterns: preset.patterns ?? [] };
}

/** JSON with object keys sorted: the store does not keep a pattern's key order. */
function canonical(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v
  );
}

function differs(stored: Record<string, unknown>, next: ReturnType<typeof syncedValues>): boolean {
  return SYNCED_FIELDS.some((field) => canonical(stored[field]) !== canonical(next[field]));
}

export const syncPresetPartnersCallable = createCallable<Record<string, never> | null, SyncPresetPartnersResponse>(
  { name: "syncPresetPartners", timeoutSeconds: 120 },
  async (ctx) => {
    // Admin-only, decided from the verified token, never from the user doc.
    if (!isAdminCaller(ctx.request.auth)) {
      throw new HttpsError("permission-denied", "Admin only");
    }

    const stored = await ctx.db.collection("globalPartners").where("source", "==", "preset").get();
    if (stored.empty) {
      throw new HttpsError("failed-precondition", "Presets are not enabled on this deployment");
    }

    const byId = new Map<string, FirebaseFirestore.QueryDocumentSnapshot>();
    // A legacy preset with a random id is found by its name, as "Enable Presets" finds it.
    const byName = new Map<string, FirebaseFirestore.QueryDocumentSnapshot>();
    for (const doc of stored.docs) {
      byId.set(doc.id, doc);
      const name = String(doc.data().name ?? "").toLowerCase().trim();
      if (name) byName.set(name, doc);
    }

    const now = Timestamp.now();
    const seen = new Set<string>();
    const writes: Array<{ ref: FirebaseFirestore.DocumentReference; data: Record<string, unknown>; create: boolean }> = [];
    const result: SyncPresetPartnersResponse = { updated: 0, created: 0, unchanged: 0, notInList: 0, changedNames: [] };

    for (const preset of PRESET_PARTNERS) {
      const id = generatePresetId(preset.name);
      const doc = byId.get(id) ?? byName.get(preset.name.toLowerCase().trim());
      const next = syncedValues(preset);

      if (doc) {
        seen.add(doc.id);
        if (!differs(doc.data(), next)) {
          result.unchanged++;
          continue;
        }
        writes.push({ ref: doc.ref, data: { ...next, updatedAt: now }, create: false });
        result.updated++;
        result.changedNames.push(preset.name);
        continue;
      }

      // The same document "Enable Presets" creates.
      writes.push({
        ref: ctx.db.collection("globalPartners").doc(id),
        data: {
          ...next,
          country: preset.country,
          vatId: preset.vatId || null,
          website: preset.website || null,
          address: null,
          ibans: [],
          externalIds: null,
          source: "preset",
          sourceDetails: { contributingUserIds: ["system"], confidence: 100, verifiedAt: now, verifiedBy: "system" },
          isActive: true,
          createdAt: now,
          updatedAt: now,
        },
        create: true,
      });
      result.created++;
      result.changedNames.push(preset.name);
    }

    result.notInList = stored.docs.filter((doc) => !seen.has(doc.id)).length;

    const BATCH_SIZE = 400;
    for (let i = 0; i < writes.length; i += BATCH_SIZE) {
      const batch = ctx.db.batch();
      for (const write of writes.slice(i, i + BATCH_SIZE)) {
        if (write.create) batch.set(write.ref, write.data);
        else batch.update(write.ref, write.data);
      }
      await batch.commit();
    }

    console.log(
      `[syncPresetPartners] updated=${result.updated} created=${result.created} ` +
        `unchanged=${result.unchanged} notInList=${result.notInList}`
    );
    return result;
  }
);
