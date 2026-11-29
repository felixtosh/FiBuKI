/**
 * The server's own writers of the business identity go through the identity
 * module too (#734): the identity Partner sync's write-back and the account
 * import's restore. (Partner merging is covered beside the merge, in
 * partners/__tests__/mergeUserPartners.test.ts.)
 *
 * The real triggers and the real import job run unmodified on the selfhost
 * shims.
 *
 *   npx vitest run --config vitest.selfhost.config.ts src/selfhost/identity-server-writers.test.ts --pool=forks --maxWorkers=1
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { PassThrough } from "stream";
import { ZipArchive } from "archiver";
import { getFirestore, Timestamp, __resetFirestoreShim, __whenShimIdle } from "./firestore-shim";
import { drainTriggers, __resetTriggerShim } from "./trigger-shim";
import { getStorage, _resetStorageForTests } from "./storage-shim";

// REAL application code, unmodified:
import "../matching/onUserDataUpdate";
import "../user-import/processUserImportQueue";
import { saveIdentityCallable } from "../identity/saveIdentityCallable";
import { deleteIdentity, identityFormFromExport, linkIdentityPartners, restoreIdentity } from "../identity/identity";

const db = getFirestore();
/** The shim, as the module takes it. */
const adminDb = db as unknown as FirebaseFirestore.Firestore;
const USER = "stefan-test";

const identityRef = () => db.doc(`users/${USER}/settings/userData`);
const identity = async () => (await identityRef().get()).data() as Record<string, any> | undefined;

const save = (data: Record<string, unknown>) =>
  saveIdentityCallable.run({ data, auth: { uid: USER, token: {} } } as never) as Promise<{ success: boolean }>;

const FINANZONLINE = {
  isConfigured: true,
  teilnehmerId: "T-123",
  benutzerId: "B-456",
  connectionStatus: "valid",
  lastError: null,
};

const CREATED = Timestamp.fromDate(new Date("2026-01-02T00:00:00.000Z"));

const PERSON = { id: "entity_person", type: "person", name: "Max Muster", aliases: [], ibans: [], order: 0 };
const COMPANY = { id: "entity_co", type: "company", name: "Muster GmbH", aliases: [], ibans: [], order: 0 };

beforeEach(async () => {
  await __whenShimIdle();
  await __resetFirestoreShim();
  __resetTriggerShim();
  process.env.FIBUKI_STORAGE = "memory";
  _resetStorageForTests();
});

afterEach(() => {
  delete process.env.FIBUKI_STORAGE;
  _resetStorageForTests();
});

describe("the identity Partner sync writes its links back through the module", () => {
  it("a company removed while its Partner was being created stays removed", async () => {
    await identityRef().set({ country: "AT", companies: [], createdAt: CREATED, updatedAt: CREATED });
    await drainTriggers();

    // Two saves before the sync of the first one runs: add a company, remove it again.
    await save({ companies: [COMPANY] });
    await save({ companies: [] });
    await drainTriggers();

    expect((await identity())!.companies).toEqual([]);
  });

  it("links the Partner it created and keeps what a later save changed", async () => {
    await identityRef().set({ country: "AT", companies: [], createdAt: CREATED, updatedAt: CREATED });
    await drainTriggers();

    await save({ companies: [COMPANY] });
    await save({ companies: [COMPANY, { id: "entity_co2", type: "company", name: "Zweite GmbH", aliases: [], ibans: [] }] });
    await drainTriggers();

    const companies = (await identity())!.companies as Array<Record<string, any>>;
    expect(companies.map((c) => c.name)).toEqual(["Muster GmbH", "Zweite GmbH"]);
    for (const company of companies) {
      const partner = await db.collection("partners").doc(company.partnerId).get();
      expect(partner.data()).toMatchObject({ userId: USER, name: company.name });
    }
  });

  it("keeps a link a later save made, over the Partner it created itself", async () => {
    await identityRef().set({ country: "AT", companies: [], createdAt: CREATED, updatedAt: CREATED });
    await db.collection("partners").doc("p-mine").set({ userId: USER, name: "Muster GmbH", isActive: true });
    await drainTriggers();

    // Add a company, then "this is me" on an existing Partner, before the first sync runs.
    await save({ companies: [COMPANY] });
    await save({ companies: [{ ...COMPANY, partnerId: "p-mine" }] });
    await drainTriggers();

    expect((await identity())!.companies[0].partnerId).toBe("p-mine");
  });

  it("links a company stored without an id, by its place in the list", async () => {
    // A raw copy of the document (an import, an account migration), not a save.
    await identityRef().set({
      country: "AT",
      companies: [
        { type: "company", name: "Erste GmbH", aliases: [], ibans: [], partnerId: "p-kept" },
        { type: "company", name: "Ohne Id GmbH", aliases: [], ibans: [] },
      ],
    });
    await drainTriggers();

    const companies = (await identity())!.companies as Array<Record<string, any>>;
    expect(companies[0].partnerId).toBe("p-kept");
    const partner = await db.collection("partners").doc(companies[1].partnerId).get();
    expect(partner.data()).toMatchObject({ userId: USER, name: "Ohne Id GmbH" });
  });

  it("refuses to link a Partner that is not the User's own, and writes nothing", async () => {
    await identityRef().set({ country: "AT", companies: [COMPANY], createdAt: CREATED, updatedAt: CREATED });
    await db.collection("partners").doc("p-foreign").set({ userId: "someone-else", name: "Fremd GmbH", isActive: true });
    await drainTriggers();
    const linkedBySync = (await identity())!.companies[0].partnerId;

    await expect(
      linkIdentityPartners(adminDb, USER, { companies: { [COMPANY.id]: { partnerId: "p-foreign", replaces: linkedBySync } } })
    ).rejects.toThrow(/not one of your Partners/);
    await expect(
      linkIdentityPartners(adminDb, USER, { companies: { [COMPANY.id]: { partnerId: "p-gone", replaces: linkedBySync } } })
    ).rejects.toThrow(/not one of your Partners/);

    expect((await identity())!.companies[0].partnerId).toBe(linkedBySync);
  });

  it("a first save still gets its identity Partners linked", async () => {
    await save({ personalEntity: PERSON, companies: [COMPANY] });
    await drainTriggers();

    const after = (await identity())!;
    const person = await db.collection("partners").doc(after.personalEntity.partnerId).get();
    expect(person.data()).toMatchObject({ userId: USER, name: "Max Muster", identitySourceField: "personalEntity" });
    const company = await db.collection("partners").doc(after.companies[0].partnerId).get();
    expect(company.data()).toMatchObject({ userId: USER, name: "Muster GmbH" });
  });
});

describe("an account import keeps what the server keeps in the identity document", () => {
  function zip(files: Record<string, unknown>): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const archive = new ZipArchive({ zlib: { level: 1 } });
      const out = new PassThrough();
      const chunks: Buffer[] = [];
      out.on("data", (chunk: Buffer) => chunks.push(chunk));
      out.on("end", () => resolve(Buffer.concat(chunks)));
      archive.on("error", reject);
      archive.pipe(out);
      for (const [name, content] of Object.entries(files)) {
        archive.append(typeof content === "string" ? content : JSON.stringify(content), { name: `fibuki-export/${name}` });
      }
      void archive.finalize();
    });
  }

  const MANIFEST = { version: "1", exportDate: "2026-01-02", userId: USER, exportId: "e1", includesStorageFiles: false, counts: {} };

  /** The whole import job, as the confirmed upload starts it; returns the import's final record. */
  async function startImport(files: Record<string, unknown>) {
    const path = `imports/${USER}/upload.zip`;
    await getStorage().bucket().file(path).save(await zip({ "manifest.json": MANIFEST, ...files }));

    const importRef = db.collection("userImports").doc("import-1");
    await importRef.set({ userId: USER, status: "pending", uploadedZipPath: path, uploadedZipSize: 1, progress: {} });
    await importRef.update({ status: "validating" });
    await drainTriggers();

    return (await importRef.get()).data() as Record<string, any>;
  }

  async function runImport(userData: Record<string, unknown> | null) {
    const done = await startImport(userData ? { "userData.json": userData } : {});
    expect(done.error).toBeUndefined();
    expect(done.status).toBe("completed");
  }

  const STORED = { country: "AT", taxNumber: "111111111", personalEntity: { ...PERSON, name: "Alt Name" }, companies: [] };
  const RESTORED = { country: "AT", taxNumber: "999999999", personalEntity: PERSON, companies: [] };

  it("keeps the account's FinanzOnline status when the import carries none", async () => {
    await identityRef().set({ ...STORED, finanzonline: FINANZONLINE, createdAt: CREATED, updatedAt: CREATED });
    await drainTriggers();

    await runImport(RESTORED);

    const after = (await identity())!;
    expect(after.taxNumber).toBe("999999999");
    expect(after.personalEntity.name).toBe("Max Muster");
    expect(after.finanzonline).toEqual(FINANZONLINE);
  });

  it("an older export does not change the FinanzOnline status (#840)", async () => {
    await identityRef().set({ ...STORED, finanzonline: FINANZONLINE, createdAt: CREATED, updatedAt: CREATED });
    await drainTriggers();

    // The export copies the whole document, so an old one carries the status of its day.
    const stale = { ...FINANZONLINE, teilnehmerId: "T-999", connectionStatus: "untested" };
    await runImport({ ...RESTORED, finanzonline: stale });

    expect((await identity())!.finanzonline).toEqual(FINANZONLINE);
  });

  it("an export's FinanzOnline status is not taken into an account that has none (#840)", async () => {
    await runImport({ ...RESTORED, finanzonline: FINANZONLINE });

    expect((await identity())!.finanzonline).toBeUndefined();
  });

  it("keeps the status and drops the old identity when the import has no identity", async () => {
    await identityRef().set({ ...STORED, finanzonline: FINANZONLINE, createdAt: CREATED, updatedAt: CREATED });
    await drainTriggers();

    await runImport(null);

    const after = (await identity())!;
    expect(after.finanzonline).toEqual(FINANZONLINE);
    expect(after.personalEntity).toBeUndefined();
    expect(after.taxNumber).toBeUndefined();
  });

  it("keeps the status when the import fails after the wipe", async () => {
    await identityRef().set({ ...STORED, finanzonline: FINANZONLINE, createdAt: CREATED, updatedAt: CREATED });
    await drainTriggers();

    // The import runs out of time between the wipe and the restore: the clock
    // jumps for the timeout check the import makes before each Transaction file.
    const realNow = Date.now.bind(Date);
    const clock = vi
      .spyOn(Date, "now")
      .mockImplementation(() => realNow() + (new Error().stack?.includes("importData_") ? 10 * 60 * 1000 : 0));
    let done: Record<string, any>;
    try {
      done = await startImport({ "userData.json": RESTORED, "transactions/src-1.csv": "id" });
    } finally {
      clock.mockRestore();
    }

    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/Timeout during transaction import/);
    const after = (await identity())!;
    expect(after.finanzonline).toEqual(FINANZONLINE);
    expect(after.personalEntity).toBeUndefined();
  });

  it("the wipe leaves the FinanzOnline status in the document, so a job killed after it loses nothing (#840)", async () => {
    await identityRef().set({ ...STORED, finanzonline: FINANZONLINE, createdAt: CREATED, updatedAt: CREATED });

    // What a process stopped hard between the wipe and the restore leaves behind.
    await deleteIdentity(adminDb, USER);

    const after = (await identity())!;
    expect(after.finanzonline).toEqual(FINANZONLINE);
    expect(after.personalEntity).toBeUndefined();
    expect(after.taxNumber).toBeUndefined();
  });

  it("a round trip of the account's own export keeps its identity Partners and their ids", async () => {
    await db.collection("partners").doc("p-me").set({ userId: USER, name: "Max Muster", isActive: true, identitySourceField: "personalEntity" });
    await db.collection("partners").doc("p-co").set({ userId: USER, name: "Muster GmbH", isActive: true, identitySourceField: `company:${COMPANY.id}` });
    const account = {
      ...STORED,
      personalEntity: { ...PERSON, partnerId: "p-me" },
      companies: [{ ...COMPANY, partnerId: "p-co" }],
      finanzonline: FINANZONLINE,
      createdAt: CREATED,
      updatedAt: CREATED,
    };
    await identityRef().set(account);
    await drainTriggers();
    const sweepsBefore = (await db.collection(`users/${USER}/directionSweeps`).get()).size;

    // The export copies the whole document and every Partner.
    const done = await startImport({
      "userData.json": account,
      "partners.csv": "id,name,isActive\np-me,Max Muster,true\np-co,Muster GmbH,true\n",
    });
    expect(done.status).toBe("completed");

    const after = (await identity())!;
    expect(after.personalEntity.partnerId).toBe("p-me");
    expect(after.companies[0].partnerId).toBe("p-co");
    expect((await db.collection("partners").doc("p-co").get()).exists).toBe(true);
    expect((await db.collection("partners").doc("p-me").get()).exists).toBe(true);
    // One direction sweep, the restore's: none ran against the wiped, empty identity.
    expect((await db.collection(`users/${USER}/directionSweeps`).get()).size - sweepsBefore).toBe(1);
  });

  it("a save that removes the last company still deletes that company's identity Partner", async () => {
    await identityRef().set({ finanzonline: FINANZONLINE });
    await save({ personalEntity: PERSON, companies: [COMPANY] });
    await drainTriggers();
    const companyPartner = (await identity())!.companies[0].partnerId as string;
    expect((await db.collection("partners").doc(companyPartner).get()).exists).toBe(true);

    await save({ companies: [] });
    await drainTriggers();

    expect((await db.collection("partners").doc(companyPartner).get()).exists).toBe(false);
  });

  it("the restore merges around what was written between the wipe and it", async () => {
    await identityRef().set({ ...STORED, finanzonline: FINANZONLINE, createdAt: CREATED, updatedAt: CREATED });
    await deleteIdentity(adminDb, USER);

    // During the job: a FinanzOnline credentials write and a settings save.
    const newer = { ...FINANZONLINE, connectionStatus: "invalid" };
    await identityRef().set({ finanzonline: newer }, { merge: true });
    await save({ taxNumber: "222222222", ownEmails: ["mid@example.com"] });

    await restoreIdentity(adminDb, USER, identityFormFromExport({ ...RESTORED, finanzonline: FINANZONLINE }));

    const after = (await identity())!;
    expect(after.finanzonline).toEqual(newer);
    // The export's identity replaces each field it carries; one it does not carry keeps the save's value.
    expect(after.taxNumber).toBe("999999999");
    expect(after.personalEntity.name).toBe("Max Muster");
    expect(after.ownEmails).toEqual(["mid@example.com"]);
  });

  it("the wipe deletes a document that holds nothing the server keeps", async () => {
    await identityRef().set({ ...STORED, createdAt: CREATED, updatedAt: CREATED });

    await deleteIdentity(adminDb, USER);

    expect((await identityRef().get()).exists).toBe(false);
  });

  it("drops a reference to another User's Partner from the exported identity (#840)", async () => {
    await db.collection("partners").doc("p-foreign").set({ userId: "someone-else", name: "Fremd GmbH", isActive: true });

    await runImport({
      ...RESTORED,
      personalEntity: { ...PERSON, partnerId: "p-foreign" },
      companies: [{ ...COMPANY, partnerId: "p-foreign" }],
      markedAsMe: ["p-foreign"],
      identityPartnerIds: { companyName: "p-foreign" },
    });

    const after = (await identity())!;
    expect(after.personalEntity.name).toBe("Max Muster");
    expect(after.personalEntity.partnerId).not.toBe("p-foreign");
    expect(after.companies[0].partnerId).not.toBe("p-foreign");
    expect(after.markedAsMe ?? []).not.toContain("p-foreign");
    expect(after.identityPartnerIds?.companyName).not.toBe("p-foreign");
    expect((await db.collection("partners").doc("p-foreign").get()).data()).toMatchObject({ userId: "someone-else" });
  });

  it("keeps a reference to a Partner the import brings along", async () => {
    const done = await startImport({
      "userData.json": { ...RESTORED, companies: [{ ...COMPANY, partnerId: "p-own" }] },
      "partners.csv": "id,name,isActive\np-own,Muster GmbH,true\n",
    });
    expect(done.status).toBe("completed");

    expect((await identity())!.companies[0].partnerId).toBe("p-own");
  });

  it("an identity a save would refuse fails the import before anything is wiped", async () => {
    await identityRef().set({ ...STORED, finanzonline: FINANZONLINE, createdAt: CREATED, updatedAt: CREATED });
    await drainTriggers();

    const done = await startImport({ "userData.json": { ...RESTORED, ownEmails: "not-a-list" } });

    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/ownEmails/);
    expect(await identity()).toMatchObject({ taxNumber: "111111111", finanzonline: FINANZONLINE });
  });

  it("normalises the exported identity like a save (#840)", async () => {
    await runImport({
      country: "at",
      taxNumber: "12-345/6789",
      ownEmails: [" Max@Example.COM ", ""],
      personalEntity: {
        ...PERSON,
        name: "  Max Muster ",
        vatId: " atu 1234-5678 ",
        ibans: ["at61 1904 3002 3457 3201"],
        aliases: [" Maxi ", ""],
        address: { street: " Gasse 1 ", city: "", country: "at" },
        // An export's JSON holds a stored entity's clock as a plain object.
        createdAt: { _seconds: 1, _nanoseconds: 0 },
      },
      companies: [],
      createdAt: { _seconds: 1, _nanoseconds: 0 },
    });

    const after = (await identity())!;
    expect(after.taxNumber).toBe("123456789");
    expect(after.ownEmails).toEqual(["max@example.com"]);
    expect(after.personalEntity).toMatchObject({
      name: "Max Muster",
      vatId: "ATU12345678",
      ibans: ["AT611904300234573201"],
      aliases: ["Maxi"],
      address: { street: "Gasse 1", country: "AT" },
    });
    expect(after.createdAt).toBeInstanceOf(Timestamp);
  });

  it("restores the identity into an account that has none", async () => {
    await runImport(RESTORED);

    const after = (await identity())!;
    expect(after.taxNumber).toBe("999999999");
    expect(after.finanzonline).toBeUndefined();
  });
});
