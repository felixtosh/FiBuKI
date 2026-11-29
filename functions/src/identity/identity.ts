/**
 * The business identity module (#632): the one writer of
 * users/{uid}/settings/userData's identity fields — the person and companies
 * the User is, their VAT ids, IBANs, tax number and own emails.
 *
 * The settings screen and the Partner detail panel's "this is me" reach it
 * through the saveIdentity callable; MCP's create_identity_entity and
 * update_identity_entity through the shared tool handler. All of them go
 * through `writeIdentity`, so one input stores one identity whichever way it
 * came in.
 *
 * The server's own writers go through it too (#734): the identity Partner
 * sync links the Partners it made (`linkIdentityPartners`), a Partner merge
 * repoints (`repointIdentityPartners`), and the account import wipes and
 * restores the document (`deleteIdentity`, `restoreIdentity`). Each reads and
 * writes in one transaction; identity/__tests__/one-writer.test.ts fails on a
 * writer outside this folder.
 *
 * The normalisation is the browser's (`saveUserData` in
 * lib/operations/user-data-ops.ts before #632), ported as it was. The write
 * merges: it sets the identity fields and nothing else, so what the server
 * keeps in the same document (the FinanzOnline status) survives a save. The
 * browser's save replaced the whole document and wiped it.
 *
 * Saving is what fires onUserDataUpdate, which syncs the identity Partners and
 * re-derives invoice direction.
 */

import { Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";

type Db = FirebaseFirestore.Firestore;
type Doc = Record<string, any>;

export interface IdentityAddress {
  street?: string;
  postalCode?: string;
  city?: string;
  country?: string;
}

/** One entity as a form sends it (IdentityEntityFormData in types/user-data.ts). */
export interface IdentityEntityForm {
  id?: string;
  type: "person" | "company";
  name: string;
  aliases: string[];
  vatId?: string;
  ibans: string[];
  address?: IdentityAddress;
  partnerId?: string;
  order?: number;
}

/** The whole identity as a form sends it (UserDataFormData in types/user-data.ts). */
export interface IdentityForm {
  country?: string;
  taxNumber?: string;
  ownEmails?: string[];
  personalEntity?: IdentityEntityForm;
  companies?: IdentityEntityForm[];
  // Deprecated fields, kept for backward compatibility
  name?: string;
  companyName?: string;
  aliases?: string[];
  vatIds?: string[];
  ibans?: string[];
  markedAsMe?: string[];
  identityPartnerIds?: { name?: string; companyName?: string };
}

export const identityDocPath = (userId: string) => `users/${userId}/settings/userData`;

export function generateEntityId(): string {
  return `entity_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
}

// ============================================================================
// Normalisation (ported from the browser's saveUserData)
// ============================================================================

const normalizeVatId = (v: string | undefined) => v?.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
const normalizeIban = (i: string) => i.trim().toUpperCase().replace(/\s/g, "");

/**
 * Strip empty strings from an address; undefined if nothing meaningful is
 * left. Firestore doesn't accept undefined fields, so callers omit the whole
 * `address` key when this returns undefined.
 */
function normalizeIdentityAddress(raw: IdentityAddress | undefined | null): IdentityAddress | undefined {
  if (!raw) return undefined;
  const trimmed: IdentityAddress = {};
  if (raw.street?.trim()) trimmed.street = raw.street.trim();
  if (raw.postalCode?.trim()) trimmed.postalCode = raw.postalCode.trim();
  if (raw.city?.trim()) trimmed.city = raw.city.trim();
  if (raw.country?.trim()) trimmed.country = raw.country.trim().toUpperCase();
  return Object.keys(trimmed).length > 0 ? trimmed : undefined;
}

/**
 * The identity fields to store for `form`, given the stored document. Fields
 * the form leaves out keep their stored value.
 */
export function buildIdentity(existingData: Doc | undefined, form: IdentityForm, now: Timestamp): Doc {
  const userData: Doc = {
    country: form.country || existingData?.country || "AT",
    taxNumber: form.taxNumber?.replace(/\D/g, "") || existingData?.taxNumber || "",
    ownEmails: (form.ownEmails || existingData?.ownEmails || [])
      .map((e: string) => e.trim().toLowerCase())
      .filter(Boolean),
    updatedAt: now,
    createdAt: existingData ? existingData.createdAt ?? now : now,
  };

  if (form.personalEntity) {
    const p = form.personalEntity;
    const personalVatId = normalizeVatId(p.vatId);
    const personalPartnerId = p.partnerId || existingData?.personalEntity?.partnerId;

    const personalEntity: Doc = {
      id: p.id || existingData?.personalEntity?.id || generateEntityId(),
      type: "person",
      name: p.name.trim(),
      aliases: p.aliases.map((a) => a.trim()).filter(Boolean),
      ibans: p.ibans.map(normalizeIban).filter(Boolean),
      order: p.order ?? 0,
      createdAt: existingData?.personalEntity?.createdAt || now,
    };

    // Only include optional fields if they have values (Firestore doesn't accept undefined)
    if (personalVatId) personalEntity.vatId = personalVatId;
    if (personalPartnerId) personalEntity.partnerId = personalPartnerId;
    const personalAddress = normalizeIdentityAddress(p.address ?? existingData?.personalEntity?.address);
    if (personalAddress) personalEntity.address = personalAddress;

    userData.personalEntity = personalEntity;
  } else if (existingData?.personalEntity) {
    userData.personalEntity = existingData.personalEntity;
  }

  if (form.companies !== undefined) {
    userData.companies = form.companies.map((c, index) => {
      const companyVatId = normalizeVatId(c.vatId);

      const company: Doc = {
        id: c.id || generateEntityId(),
        type: "company",
        name: c.name.trim(),
        aliases: c.aliases.map((a) => a.trim()).filter(Boolean),
        ibans: c.ibans.map(normalizeIban).filter(Boolean),
        order: c.order ?? index,
        createdAt: existingData?.companies?.find((ec: Doc) => ec.id === c.id)?.createdAt || now,
      };

      if (companyVatId) company.vatId = companyVatId;
      if (c.partnerId) company.partnerId = c.partnerId;
      const companyAddress = normalizeIdentityAddress(c.address);
      if (companyAddress) company.address = companyAddress;

      return company;
    });
  } else if (existingData?.companies) {
    userData.companies = existingData.companies;
  }

  // Legacy format (backward compatibility)
  if (form.name !== undefined) userData.name = form.name.trim();
  else if (existingData?.name !== undefined) userData.name = existingData.name;

  if (form.companyName !== undefined) userData.companyName = form.companyName.trim();
  else if (existingData?.companyName !== undefined) userData.companyName = existingData.companyName;

  if (form.aliases !== undefined) userData.aliases = form.aliases.map((a) => a.trim()).filter(Boolean);
  else if (existingData?.aliases !== undefined) userData.aliases = existingData.aliases;

  if (form.vatIds !== undefined) userData.vatIds = form.vatIds.map((v) => normalizeVatId(v)!).filter(Boolean);
  else if (existingData?.vatIds !== undefined) userData.vatIds = existingData.vatIds;

  if (form.ibans !== undefined) userData.ibans = form.ibans.map(normalizeIban).filter(Boolean);
  else if (existingData?.ibans !== undefined) userData.ibans = existingData.ibans;

  if (form.markedAsMe !== undefined) userData.markedAsMe = form.markedAsMe;
  else if (existingData?.markedAsMe !== undefined) userData.markedAsMe = existingData.markedAsMe;

  // Only include identityPartnerIds if it exists (avoid undefined in Firestore)
  const identityPartnerIds = form.identityPartnerIds || existingData?.identityPartnerIds;
  if (identityPartnerIds) userData.identityPartnerIds = identityPartnerIds;

  return userData;
}

// ============================================================================
// The write
// ============================================================================

/** Every Partner id an identity document names: each entity's link and the legacy lists. */
function identityPartnerIds(data: Doc | undefined): string[] {
  if (!data) return [];
  const ids: unknown[] = [
    data.personalEntity?.partnerId,
    ...(Array.isArray(data.companies) ? data.companies.map((c: Doc) => c?.partnerId) : []),
    ...(Array.isArray(data.markedAsMe) ? data.markedAsMe : []),
    data.identityPartnerIds?.name,
    data.identityPartnerIds?.companyName,
  ];
  return ids.filter((id): id is string => typeof id === "string" && id.length > 0);
}

/**
 * Write the fields `build` returns for the stored document, in one
 * transaction that reads first; null writes nothing. `build` may throw to
 * refuse; it can run more than once, so it must not have side effects. Every
 * writer of identity fields in this module goes through here, so each gets the
 * Partner-ownership check.
 */
async function transactIdentity(
  db: Db,
  userId: string,
  build: (existing: Doc | undefined, now: Timestamp) => Doc | null
): Promise<Doc | null> {
  const ref = db.doc(identityDocPath(userId));
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const existing = snap.exists ? (snap.data() as Doc) : undefined;
    const fields = build(existing, Timestamp.now());
    if (!fields) return null;

    // A Partner id the identity did not hold yet must be one of the User's own
    // Partners ("this is me" sends one). The identity sync trusts an unchanged
    // entity's partnerId, so this is where a foreign id is refused.
    const stored = new Set(identityPartnerIds(existing));
    const added = [...new Set(identityPartnerIds(fields))].filter((id) => !stored.has(id));
    for (const id of added) {
      const partner = await tx.get(db.collection("partners").doc(id));
      if (!partner.exists || partner.data()?.userId !== userId) {
        throw invalid(`Partner ${id} is not one of your Partners`);
      }
    }

    // The merge: an update replaces each identity field whole (so a cleared
    // vatId or address goes, which a deep set-merge would keep) and leaves every
    // other field of the document as it is.
    if (snap.exists) tx.update(ref, fields);
    else tx.set(ref, fields);
    return fields;
  });
}

/**
 * Write the identity `change` returns for the stored document, in one
 * transaction. `change` may throw to refuse; it can run more than once, so it
 * must not have side effects.
 */
export async function writeIdentity(
  db: Db,
  userId: string,
  change: (existing: Doc | undefined) => IdentityForm
): Promise<Doc> {
  const written = await transactIdentity(db, userId, (existing, now) => buildIdentity(existing, change(existing), now));
  return written as Doc;
}

// ============================================================================
// The server's own writers (#734): the identity Partner sync's links, a
// Partner merge's repoint, the account import's restore
// ============================================================================

/** One link the identity sync wants set. */
export interface IdentityPartnerLink {
  /** The Partner the sync made or found for the entity. */
  partnerId: string;
  /** The link the sync read on the entity and means to replace (a Partner that is gone), if any. */
  replaces?: string;
}

/** The Partners the identity sync made or found for the identity's entities. */
export interface IdentityPartnerLinks {
  /** The personal entity's Partner. */
  personal?: IdentityPartnerLink;
  /** Company id -> that company's Partner. */
  companies?: Record<string, IdentityPartnerLink>;
  /** Position in the stored list -> the Partner of a company stored without an id (a raw copy can hold one). */
  companiesByPosition?: Record<number, IdentityPartnerLink>;
  /** The deprecated name / companyName pointers; set only where none is stored. */
  legacy?: { name?: string; companyName?: string };
}

/** A link is set where the entity has none, or still has the one the sync read: a newer link is never replaced. */
const takesLink = (stored: unknown, link: IdentityPartnerLink | undefined): link is IdentityPartnerLink =>
  !!link && stored !== link.partnerId && (!stored || stored === link.replaces);

/**
 * Link identity entities to their Partners (the identity sync's write-back).
 * It sets the links on the entities as they are stored now, not as the sync
 * read them: an entity that is gone by now gets no link and is not brought
 * back, an entity linked to another Partner since the sync read it keeps that
 * link, and nothing else a save changed in the meantime is touched. Returns
 * the fields it wrote.
 */
export async function linkIdentityPartners(db: Db, userId: string, links: IdentityPartnerLinks): Promise<string[]> {
  const written = await transactIdentity(db, userId, (existing, now) => {
    if (!existing) return null;
    const fields: Doc = {};

    const personal = existing.personalEntity;
    if (isObject(personal) && takesLink(personal.partnerId, links.personal)) {
      fields.personalEntity = { ...personal, partnerId: links.personal.partnerId };
    }

    if (Array.isArray(existing.companies)) {
      let changed = false;
      const next = (existing.companies as Doc[]).map((company, index) => {
        if (!isObject(company)) return company;
        const link = company.id ? links.companies?.[String(company.id)] : links.companiesByPosition?.[index];
        if (!takesLink(company.partnerId, link)) return company;
        changed = true;
        return { ...company, partnerId: link.partnerId };
      });
      if (changed) fields.companies = next;
    }

    const legacy: Doc = isObject(existing.identityPartnerIds) ? { ...existing.identityPartnerIds } : {};
    let legacyChanged = false;
    for (const key of ["name", "companyName"] as const) {
      const partnerId = links.legacy?.[key];
      if (!partnerId || legacy[key]) continue;
      legacy[key] = partnerId;
      legacyChanged = true;
    }
    if (legacyChanged) fields.identityPartnerIds = legacy;

    if (Object.keys(fields).length === 0) return null;
    return { ...fields, updatedAt: now };
  });
  return written ? Object.keys(written).filter((key) => key !== "updatedAt") : [];
}

export interface IdentityRepoint {
  /** The identity fields that change; empty when no pointer moves. */
  fields: Doc;
  /** How many pointers move. */
  repointed: number;
  /**
   * The entity that now names the survivor, as the identity sync marks its
   * Partner (`"personalEntity"` or `company:{id}`); null when no entity moved.
   * The first entity wins. The deprecated pointers hand over no marker.
   */
  identitySourceField: string | null;
}

const idText = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * What a Partner merge changes in a stored identity: every pointer at a loser
 * (an entity's link, `markedAsMe`, the two deprecated pointers) names the
 * survivor instead. Pure: the merge plans with it, `repointIdentityPartners`
 * writes with it.
 */
export function planIdentityRepoint(data: Doc | undefined, loserIds: Set<string>, survivorId: string): IdentityRepoint {
  const fields: Doc = {};
  let repointed = 0;
  let identitySourceField: string | null = null;
  if (!data) return { fields, repointed, identitySourceField };

  const repointEntity = (entity: unknown, sourceField: string | null): Doc | null => {
    const record: Doc = isObject(entity) ? entity : {};
    if (!loserIds.has(idText(record.partnerId))) return null;
    repointed++;
    // First entity wins, so a survivor that swallows two identity Partners at
    // once is marked for one of them rather than for whichever came last.
    if (identitySourceField === null && sourceField) identitySourceField = sourceField;
    return { ...record, partnerId: survivorId };
  };

  const personal = repointEntity(data.personalEntity, "personalEntity");
  if (personal) fields.personalEntity = personal;

  if (Array.isArray(data.companies)) {
    let anyChanged = false;
    const next = data.companies.map((company: unknown) => {
      // An entity with no id cannot be named by a marker; it still repoints.
      const companyId = idText(isObject(company) ? company.id : undefined);
      const repointedCompany = repointEntity(company, companyId ? `company:${companyId}` : null);
      if (!repointedCompany) return company;
      anyChanged = true;
      return repointedCompany;
    });
    if (anyChanged) fields.companies = next;
  }

  const marked = data.markedAsMe;
  if (Array.isArray(marked) && marked.some((id) => loserIds.has(idText(id)))) {
    const next: string[] = [];
    for (const id of marked) {
      const mapped = loserIds.has(idText(id)) ? survivorId : idText(id);
      if (mapped && !next.includes(mapped)) next.push(mapped);
    }
    repointed += marked.filter((id) => loserIds.has(idText(id))).length;
    fields.markedAsMe = next;
  }

  const legacy: Doc = isObject(data.identityPartnerIds) ? data.identityPartnerIds : {};
  const legacyNext: Doc = { ...legacy };
  let legacyChanged = false;
  for (const key of ["name", "companyName"]) {
    if (loserIds.has(idText(legacy[key]))) {
      legacyNext[key] = survivorId;
      legacyChanged = true;
      repointed++;
    }
  }
  if (legacyChanged) fields.identityPartnerIds = legacyNext;

  return { fields, repointed, identitySourceField };
}

/**
 * A Partner merge's repoint of the identity, worked out on the document as it
 * is stored when this runs, so a save that landed since the merge planned is
 * kept and what it linked is repointed too. Returns how many pointers moved
 * and the marker of the entity that names the survivor now.
 */
export async function repointIdentityPartners(
  db: Db,
  userId: string,
  loserIds: Set<string>,
  survivorId: string
): Promise<{ repointed: number; identitySourceField: string | null }> {
  let result = { repointed: 0, identitySourceField: null as string | null };
  await transactIdentity(db, userId, (existing, now) => {
    const plan = planIdentityRepoint(existing, loserIds, survivorId);
    result = { repointed: plan.repointed, identitySourceField: plan.identitySourceField };
    return Object.keys(plan.fields).length > 0 ? { ...plan.fields, updatedAt: now } : null;
  });
  return result;
}

/** What the server keeps in the identity document beside the identity: every field no form holds (FinanzOnline). */
function serverKeptFields(data: Doc | undefined): Doc {
  const kept: Doc = {};
  for (const [key, value] of Object.entries(data ?? {})) {
    if (!FORM_KEYS.has(key) && key !== "createdAt" && key !== "updatedAt") kept[key] = value;
  }
  return kept;
}

/**
 * Whether a stored identity document holds any identity field. Every save
 * writes at least the country, tax number and own emails, so only the import's
 * wipe (`deleteIdentity`) leaves a document that holds none: the identity
 * trigger takes that for "no identity yet", not for "the User removed it all".
 */
export function holdsIdentity(data: Doc | undefined): boolean {
  return Object.keys(data ?? {}).some((key) => FORM_KEYS.has(key));
}

/**
 * The account import's wipe: take the identity out of the document. What the
 * server keeps beside it (the FinanzOnline status) stays where it is, so a job
 * stopped between the wipe and the restore loses none of it (#840); a document
 * holding nothing else is deleted. The document left behind holds no identity
 * field (`holdsIdentity`), so the identity trigger does not act on the wipe.
 */
export async function deleteIdentity(db: Db, userId: string): Promise<void> {
  const ref = db.doc(identityDocPath(userId));
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const kept = serverKeptFields(snap.data() as Doc);
    if (Object.keys(kept).length === 0) tx.delete(ref);
    else tx.set(ref, kept);
  });
}

/**
 * The identity an export's userData.json holds, as a form, or null when it
 * holds none. The export copies the whole document, so only the fields a form
 * takes are read, and of each entity only what a form sends: the FinanzOnline
 * status is the deployment's, never the export's (#840), and the clocks are the
 * store's. Pure, and refuses (invalid-argument) what a save would refuse, so
 * the import can check it before it wipes anything.
 */
export function identityFormFromExport(raw: unknown): IdentityForm | null {
  if (!isObject(raw)) return null;
  const pickEntity = (e: unknown) =>
    isObject(e) ? Object.fromEntries(Object.entries(e).filter(([key]) => ENTITY_KEYS.has(key))) : e;
  const picked: Doc = {};
  for (const key of FORM_KEYS) {
    if (raw[key] !== undefined) picked[key] = raw[key];
  }
  if (Object.keys(picked).length === 0) return null;
  if (picked.personalEntity !== undefined) picked.personalEntity = pickEntity(picked.personalEntity);
  if (Array.isArray(picked.companies)) picked.companies = picked.companies.map(pickEntity);
  return parseIdentityForm(picked);
}

/** `form` without the Partner references outside `own`. */
function withOnlyOwnPartners(form: IdentityForm, own: Set<string>): IdentityForm {
  const entity = <E extends IdentityEntityForm>(e: E): E => {
    if (!e.partnerId || own.has(e.partnerId)) return e;
    const { partnerId: _dropped, ...rest } = e;
    return rest as E;
  };
  const next: IdentityForm = { ...form };
  if (form.personalEntity) next.personalEntity = entity(form.personalEntity);
  if (form.companies) next.companies = form.companies.map(entity);
  if (form.markedAsMe) next.markedAsMe = form.markedAsMe.filter((id) => own.has(id));
  if (form.identityPartnerIds) {
    const ids: { name?: string; companyName?: string } = {};
    for (const key of ["name", "companyName"] as const) {
      const id = form.identityPartnerIds[key];
      if (id && own.has(id)) ids[key] = id;
    }
    if (Object.keys(ids).length > 0) next.identityPartnerIds = ids;
    else delete next.identityPartnerIds;
  }
  return next;
}

/**
 * The account import's restore: the exported identity (`identityFormFromExport`)
 * written like a save, normalised and merged into the document, so what the
 * server keeps there stays (#840). A Partner it names that is not the User's
 * own (one the import did not bring along) is dropped rather than refused, so
 * an export never fails half-imported over it; the identity sync links that
 * entity to a Partner of the User's own. The write checks ownership again.
 */
export async function restoreIdentity(db: Db, userId: string, form: IdentityForm | null): Promise<void> {
  if (!form) return;
  const own = new Set<string>();
  for (const id of new Set(identityPartnerIds(form as Doc))) {
    const partner = await db.collection("partners").doc(id).get();
    if (partner.exists && partner.data()?.userId === userId) own.add(id);
  }
  const restored = withOnlyOwnPartners(form, own);
  await writeIdentity(db, userId, () => restored);
}

// ============================================================================
// The settings screen's save (saveIdentity callable)
// ============================================================================

const ENTITY_KEYS = new Set(["id", "type", "name", "aliases", "vatId", "ibans", "address", "partnerId", "order"]);
const ADDRESS_KEYS = new Set(["street", "postalCode", "city", "country"]);
const FORM_KEYS = new Set([
  "country", "taxNumber", "ownEmails", "personalEntity", "companies",
  "name", "companyName", "aliases", "vatIds", "ibans", "markedAsMe", "identityPartnerIds",
]);

const invalid = (message: string) => new HttpsError("invalid-argument", message);

/** The keys of `raw` that hold a value, refusing any outside `allowed`. */
function knownKeys(raw: Doc, allowed: Set<string>, where: string): string[] {
  const keys = Object.keys(raw).filter((k) => raw[k] !== undefined);
  const unknown = keys.filter((k) => !allowed.has(k));
  if (unknown.length > 0) throw invalid(`${where} does not take ${unknown.join(", ")}`);
  return keys;
}

const isObject = (v: unknown): v is Doc => typeof v === "object" && v !== null && !Array.isArray(v);

function optionalString(v: unknown, field: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw invalid(`${field} must be a string`);
  return v;
}

function stringList(v: unknown, field: string): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((s) => typeof s !== "string")) throw invalid(`${field} must be a list of strings`);
  return v as string[];
}

function parseAddress(v: unknown, field: string): IdentityAddress | undefined {
  if (v === undefined || v === null) return undefined;
  if (!isObject(v)) throw invalid(`${field} must be an object`);
  knownKeys(v, ADDRESS_KEYS, field);
  const address: IdentityAddress = {};
  for (const k of ADDRESS_KEYS) {
    const s = optionalString(v[k], `${field}.${k}`);
    if (s !== undefined) address[k as keyof IdentityAddress] = s;
  }
  return address;
}

function parseEntity(v: unknown, type: "person" | "company", field: string): IdentityEntityForm {
  if (!isObject(v)) throw invalid(`${field} must be an object`);
  knownKeys(v, ENTITY_KEYS, field);
  if (v.type !== undefined && v.type !== type) throw invalid(`${field}.type must be ${type}`);
  if (v.order !== undefined && v.order !== null && typeof v.order !== "number") throw invalid(`${field}.order must be a number`);
  const entity: IdentityEntityForm = {
    type,
    name: optionalString(v.name, `${field}.name`) ?? "",
    aliases: stringList(v.aliases, `${field}.aliases`) ?? [],
    ibans: stringList(v.ibans, `${field}.ibans`) ?? [],
  };
  const id = optionalString(v.id, `${field}.id`);
  if (id) entity.id = id;
  const vatId = optionalString(v.vatId, `${field}.vatId`);
  if (vatId !== undefined) entity.vatId = vatId;
  const partnerId = optionalString(v.partnerId, `${field}.partnerId`);
  if (partnerId) entity.partnerId = partnerId;
  const address = parseAddress(v.address, `${field}.address`);
  if (address) entity.address = address;
  if (typeof v.order === "number") entity.order = v.order;
  return entity;
}

/**
 * The identity a request asks for, or invalid-argument. Takes only the fields
 * the identity holds: anything else in the document (FinanzOnline, the
 * clocks) is the server's.
 */
export function parseIdentityForm(raw: unknown): IdentityForm {
  if (!isObject(raw)) throw invalid("the identity must be an object");
  knownKeys(raw, FORM_KEYS, "the identity");

  const form: IdentityForm = {};
  const country = optionalString(raw.country, "country");
  if (country !== undefined) form.country = country;
  const taxNumber = optionalString(raw.taxNumber, "taxNumber");
  if (taxNumber !== undefined) form.taxNumber = taxNumber;
  const ownEmails = stringList(raw.ownEmails, "ownEmails");
  if (ownEmails) form.ownEmails = ownEmails;

  if (raw.personalEntity !== undefined && raw.personalEntity !== null) {
    form.personalEntity = parseEntity(raw.personalEntity, "person", "personalEntity");
  }
  if (raw.companies !== undefined && raw.companies !== null) {
    if (!Array.isArray(raw.companies)) throw invalid("companies must be a list");
    form.companies = raw.companies.map((c, i) => parseEntity(c, "company", `companies[${i}]`));
  }

  const name = optionalString(raw.name, "name");
  if (name !== undefined) form.name = name;
  const companyName = optionalString(raw.companyName, "companyName");
  if (companyName !== undefined) form.companyName = companyName;
  for (const key of ["aliases", "vatIds", "ibans", "markedAsMe"] as const) {
    const list = stringList(raw[key], key);
    if (list) form[key] = list;
  }
  if (raw.identityPartnerIds !== undefined && raw.identityPartnerIds !== null) {
    const ids = raw.identityPartnerIds;
    if (!isObject(ids)) throw invalid("identityPartnerIds must be an object");
    knownKeys(ids, new Set(["name", "companyName"]), "identityPartnerIds");
    form.identityPartnerIds = {};
    const n = optionalString(ids.name, "identityPartnerIds.name");
    if (n) form.identityPartnerIds.name = n;
    const c = optionalString(ids.companyName, "identityPartnerIds.companyName");
    if (c) form.identityPartnerIds.companyName = c;
  }
  return form;
}

/** The settings screen's save: the whole identity form. */
export async function saveIdentity(db: Db, userId: string, raw: unknown): Promise<{ success: true }> {
  const form = parseIdentityForm(raw);
  await writeIdentity(db, userId, () => form);
  return { success: true };
}

// ============================================================================
// MCP: create_identity_entity / update_identity_entity
// ============================================================================

/** A stored entity as the form that would store it again. */
function entityForm(e: Doc, type: "person" | "company"): IdentityEntityForm {
  const form: IdentityEntityForm = {
    type,
    name: typeof e.name === "string" ? e.name : "",
    aliases: Array.isArray(e.aliases) ? e.aliases.map(String) : [],
    ibans: Array.isArray(e.ibans) ? e.ibans.map(String) : [],
  };
  if (e.id) form.id = String(e.id);
  if (typeof e.vatId === "string") form.vatId = e.vatId;
  if (e.partnerId) form.partnerId = String(e.partnerId);
  if (isObject(e.address)) form.address = e.address as IdentityAddress;
  if (typeof e.order === "number") form.order = e.order;
  return form;
}

/**
 * Apply an MCP patch (name, vatId, ibans, aliases, address) to an entity form.
 * `address: null` clears the address.
 */
function patchEntity(entity: IdentityEntityForm, patch: Doc): IdentityEntityForm {
  const next: IdentityEntityForm = { ...entity };
  if (typeof patch.name === "string") next.name = patch.name;
  if (typeof patch.vatId === "string") next.vatId = patch.vatId;
  if (Array.isArray(patch.ibans)) next.ibans = patch.ibans.map(String);
  if (Array.isArray(patch.aliases)) next.aliases = patch.aliases.map(String);
  if (patch.address === null) next.address = {};
  else if (isObject(patch.address)) next.address = patch.address as IdentityAddress;
  return next;
}

/**
 * Create the user's personal entity or a company, for someone who has none
 * yet (create_identity_entity). Refuses a second personal entity and a
 * company whose name is already taken.
 */
export async function createIdentityEntity(db: Db, userId: string, args: Doc) {
  const type = args.type;
  if (type !== "person" && type !== "company") throw new Error("type must be 'person' or 'company'");
  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (!name) throw new Error("name is required");

  const entityId = generateEntityId();

  const written = await writeIdentity(db, userId, (existing) => {
    const companies = Array.isArray(existing?.companies) ? (existing!.companies as Doc[]) : [];
    if (type === "person" && existing?.personalEntity?.id) {
      throw new Error("A personal entity already exists. Use update_identity_entity to change it.");
    }
    if (type === "company" && companies.some((c) => String(c.name ?? "").trim().toLowerCase() === name.toLowerCase())) {
      throw new Error(`A company named "${name}" already exists. Use update_identity_entity to change it.`);
    }

    const created = patchEntity(
      { id: entityId, type, name, aliases: [], ibans: [], order: type === "person" ? 0 : companies.length },
      { ...args, name }
    );
    return type === "person"
      ? { personalEntity: created }
      : { companies: [...companies.map((c) => entityForm(c, "company")), created] };
  });

  const entity = type === "person" ? written.personalEntity : (written.companies as Doc[]).find((c) => c.id === entityId);
  return { success: true, entityId, entity };
}

/**
 * Patch an existing identity entity, personal or a company
 * (update_identity_entity).
 */
export async function updateIdentityEntity(db: Db, userId: string, args: Doc) {
  const entityId = String(args.entityId || "");
  if (!entityId) throw new Error("entityId is required");
  const patch = isObject(args.patch) ? args.patch : {};

  await writeIdentity(db, userId, (existing) => {
    if (!existing) throw new Error("User data not found");
    if (existing.personalEntity?.id === entityId) {
      return { personalEntity: patchEntity(entityForm(existing.personalEntity, "person"), patch) };
    }
    const companies = Array.isArray(existing.companies) ? (existing.companies as Doc[]) : [];
    if (!companies.some((c) => c.id === entityId)) throw new Error(`Identity entity ${entityId} not found`);
    return {
      companies: companies.map((c) => {
        const form = entityForm(c, "company");
        return c.id === entityId ? patchEntity(form, patch) : form;
      }),
    };
  });

  return { success: true, entityId };
}
