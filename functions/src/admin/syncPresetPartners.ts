/**
 * Apply the current preset list to a deployment whose presets are enabled
 * (#836). A change to the list in the code (#551's collision fixes) reached no
 * stored Global Partner: "Disable Presets" deletes every preset, the IBANs,
 * addresses and ids an admin added with it, and only then can "Enable" write
 * the new list.
 *
 * Provenance: each stored preset keeps, in `presetList`, the list values this
 * sync last wrote (aliases, patterns, VAT id, website, country). What differs
 * from them was added since, by an admin or by a promotion
 * (`generatePromotionCandidates` appends Users' aliases to a Global Partner
 * matched by VAT id), and survives.
 *
 * - Aliases and patterns: the new value is the list's plus the additions,
 *   minus an alias that is now another preset's name or alias and a pattern
 *   that now matches one (#551: one name, one preset). A stored pattern with
 *   the same text as one of the list's is replaced by the list's.
 * - VAT id, website, country: the list's value is written when the stored
 *   one is empty or is the value the sync last wrote, so a value the list
 *   dropped since is cleared. A stored value that differs from both is left
 *   and reported as a conflict, except a website or country the list has
 *   none for, which is the admin's and left quietly.
 * - First run on a deployment (no `presetList` yet): nothing tells a stale
 *   list entry from an addition, so every stored extra stays, except one
 *   that is now another preset's name or alias, a pattern that matches one,
 *   and the entries the list dropped from every preset
 *   (`RETIRED_PRESET_ALIASES`, `RETIRED_PRESET_PATTERNS`). A stored VAT id
 *   that is exactly the one #361 removed or corrected for that preset
 *   (`RETIRED_PRESET_VAT_IDS`) takes the list's value; any other stored VAT
 *   id, website or country that differs from the list is a conflict.
 * - A pattern on the allow-list of `preset-partner-names.test.ts`
 *   (`ALLOWED_PATTERN_MATCHES`) may match the other preset it names.
 *
 * Name is always the list's. A preset the list has and the deployment lacks
 * is created; a stored preset the list no longer has is left as it is and
 * reported. A preset whose matching fields change raises the Partner catalog
 * version (`partnerCatalogVersion.ts`), so each User's unassigned
 * Transactions are matched against the new list on their next catch-up. It
 * writes no User Partner and no Transaction: a Transaction already assigned
 * keeps its Partner. A second run writes nothing.
 */

import { Timestamp } from "firebase-admin/firestore";
import { createCallable, HttpsError } from "../utils/createCallable";
import { isAdminCaller } from "../utils/adminCaller";
import { globMatch } from "../utils/pattern-utils";
import {
  PRESET_PARTNERS,
  RETIRED_PRESET_ALIASES,
  RETIRED_PRESET_PATTERNS,
  RETIRED_PRESET_VAT_IDS,
  ALLOWED_PATTERN_MATCHES,
  generatePresetId,
  type PresetPartner,
  type PresetPattern,
} from "../partners/presetPartners";

const SCALAR_FIELDS = ["vatId", "website", "country"] as const;
type ScalarField = (typeof SCALAR_FIELDS)[number];

/** The list values the sync last wrote onto a stored preset. */
export interface PresetListProvenance {
  aliases: string[];
  patterns: PresetPattern[];
  vatId: string | null;
  website: string | null;
  country: string | null;
}

export interface PresetConflict {
  preset: string;
  field: ScalarField;
  stored: string;
  /** Null when the list has no value for the field. */
  list: string | null;
}

export interface SyncPresetPartnersResponse {
  /** Stored presets whose name, aliases, patterns, VAT id, website or country changed. */
  updated: number;
  /** Presets of the list the deployment did not have yet. */
  created: number;
  unchanged: number;
  /** Stored presets the list no longer has: left as they are. */
  notInList: number;
  updatedNames: string[];
  createdNames: string[];
  notInListNames: string[];
  /** Fields whose stored value is neither empty, the list's, nor the one last written: left as they are. */
  conflicts: PresetConflict[];
}

const key = (text: string) => text.trim().toLowerCase();

/** JSON with object keys sorted: the store does not keep a pattern's key order. */
function canonical(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v
  );
}

const emptyToNull = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value : null;

function listProvenance(preset: PresetPartner): PresetListProvenance {
  return {
    aliases: preset.aliases,
    patterns: preset.patterns ?? [],
    vatId: emptyToNull(preset.vatId),
    website: emptyToNull(preset.website),
    country: emptyToNull(preset.country),
  };
}

/** For each preset, the names and aliases of every other preset. */
function otherPresetNames(): Map<PresetPartner, string[]> {
  const result = new Map<PresetPartner, string[]>();
  for (const preset of PRESET_PARTNERS) {
    result.set(
      preset,
      PRESET_PARTNERS.filter((other) => other !== preset).flatMap((other) => [other.name, ...other.aliases])
    );
  }
  return result;
}

/** Whether a pattern claims a text: it matches and none of its exclusions does, as the matcher reads it. */
const claims = (p: PresetPattern, text: string) =>
  globMatch(p.pattern, text) && !(p.exclude ?? []).some((exclusion) => globMatch(exclusion, text));

export function mergeAliases(
  stored: string[],
  list: string[],
  last: string[] | undefined,
  others: string[]
): string[] {
  const baseline = new Set((last ?? list).map(key));
  const taken = new Set(others.map(key));
  const retired = new Set(last === undefined ? RETIRED_PRESET_ALIASES.map(key) : []);
  // The list's own entries are written as they are; an addition only once, and not over one of them.
  const seen = new Set(list.map(key));
  const additions = stored.filter(
    (a) => !baseline.has(key(a)) && !taken.has(key(a)) && !retired.has(key(a)) && !seen.has(key(a)) && seen.add(key(a))
  );
  return [...list, ...additions];
}

/** Whether the guard's allow-list lets this preset's pattern match that text. */
const allowed = (owner: string, p: PresetPattern, text: string) =>
  ALLOWED_PATTERN_MATCHES.some(
    (a) => a.owner === owner && a.pattern === p.pattern && key(a.matches) === key(text)
  );

export function mergePatterns(
  stored: PresetPattern[],
  list: PresetPattern[],
  last: PresetPattern[] | undefined,
  others: string[],
  owner: string
): PresetPattern[] {
  const baseline = new Set((last ?? []).map(canonical));
  const listTexts = new Set(list.map((p) => p.pattern));
  const retired = new Set(last === undefined ? RETIRED_PRESET_PATTERNS : []);
  const additions = stored.filter(
    (p) =>
      !baseline.has(canonical(p)) &&
      !listTexts.has(p.pattern) &&
      !retired.has(p.pattern) &&
      !others.some((text) => claims(p, text) && !allowed(owner, p, text))
  );
  return [...list, ...additions];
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

    // One stored document per list entry and one list entry per document:
    // first by the deterministic id, then a legacy random-id preset by its
    // name, as "Enable Presets" finds it, among the documents left.
    const docsById = new Map(stored.docs.map((doc) => [doc.id, doc]));
    const claimed = new Set<string>();
    const docOf = new Map<PresetPartner, FirebaseFirestore.QueryDocumentSnapshot>();
    for (const preset of PRESET_PARTNERS) {
      const doc = docsById.get(generatePresetId(preset.name));
      if (doc && !claimed.has(doc.id)) {
        docOf.set(preset, doc);
        claimed.add(doc.id);
      }
    }
    for (const preset of PRESET_PARTNERS) {
      if (docOf.has(preset)) continue;
      const doc = stored.docs.find((d) => !claimed.has(d.id) && key(String(d.data().name ?? "")) === key(preset.name));
      if (doc) {
        docOf.set(preset, doc);
        claimed.add(doc.id);
      }
    }

    const others = otherPresetNames();
    const now = Timestamp.now();
    const writes: Array<{ ref: FirebaseFirestore.DocumentReference; data: Record<string, unknown>; create: boolean }> = [];
    const result: SyncPresetPartnersResponse = {
      updated: 0,
      created: 0,
      unchanged: 0,
      notInList: 0,
      updatedNames: [],
      createdNames: [],
      notInListNames: [],
      conflicts: [],
    };

    for (const preset of PRESET_PARTNERS) {
      const list = listProvenance(preset);
      const doc = docOf.get(preset);

      if (!doc) {
        // The same document "Enable Presets" creates, with its provenance.
        writes.push({
          ref: ctx.db.collection("globalPartners").doc(generatePresetId(preset.name)),
          data: {
            name: preset.name,
            aliases: list.aliases,
            patterns: list.patterns,
            country: list.country,
            vatId: list.vatId,
            website: list.website,
            presetList: list,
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
        result.createdNames.push(preset.name);
        continue;
      }

      const data = doc.data();
      const last = data.presetList as Partial<PresetListProvenance> | undefined;
      const next: Record<string, unknown> = {
        name: preset.name,
        aliases: mergeAliases((data.aliases as string[]) ?? [], list.aliases, last?.aliases, others.get(preset)!),
        patterns: mergePatterns((data.patterns as PresetPattern[]) ?? [], list.patterns, last?.patterns, others.get(preset)!, preset.name),
      };
      for (const field of SCALAR_FIELDS) {
        const listValue = list[field];
        const storedValue = emptyToNull(data[field]);
        if (storedValue === listValue) continue;
        const lastWritten = last === undefined ? undefined : emptyToNull(last[field]);
        const retired = last === undefined && field === "vatId" && storedValue === RETIRED_PRESET_VAT_IDS[preset.name];
        if (storedValue === null || storedValue === lastWritten || retired) {
          // Empty, what the sync wrote, or a VAT id #361 removed: the list's value, null included.
          next[field] = listValue;
        } else if (listValue !== null || field === "vatId") {
          // Only a VAT id is reported when the list has none: it routes invoices.
          result.conflicts.push({ preset: preset.name, field, stored: storedValue!, list: listValue });
        }
      }

      const changed = Object.fromEntries(Object.entries(next).filter(([field, value]) => canonical(data[field]) !== canonical(value)));
      const provenanceChanged = canonical(data.presetList) !== canonical(list);
      if (Object.keys(changed).length === 0 && !provenanceChanged) {
        result.unchanged++;
        continue;
      }
      writes.push({ ref: doc.ref, data: { ...changed, presetList: list, updatedAt: now }, create: false });
      if (Object.keys(changed).length > 0) {
        result.updated++;
        result.updatedNames.push(preset.name);
      } else {
        // Only the provenance is new (a first run): nothing the matcher reads changed.
        result.unchanged++;
      }
    }

    for (const doc of stored.docs) {
      if (claimed.has(doc.id)) continue;
      result.notInList++;
      result.notInListNames.push(String(doc.data().name ?? doc.id));
    }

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
      `[syncPresetPartners] updated=${result.updated} created=${result.created} unchanged=${result.unchanged} ` +
        `notInList=${result.notInList} conflicts=${result.conflicts.length}`
    );
    return result;
  }
);
