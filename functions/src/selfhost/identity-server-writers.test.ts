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

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { PassThrough } from "stream";
import { ZipArchive } from "archiver";
import { getFirestore, Timestamp, __resetFirestoreShim, __whenShimIdle } from "./firestore-shim";
import { drainTriggers, __resetTriggerShim } from "./trigger-shim";
import { getStorage, _resetStorageForTests } from "./storage-shim";

// REAL application code, unmodified:
import "../matching/onUserDataUpdate";
import "../user-import/processUserImportQueue";
import { saveIdentityCallable } from "../identity/saveIdentityCallable";

const db = getFirestore();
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
        archive.append(JSON.stringify(content), { name: `fibuki-export/${name}` });
      }
      void archive.finalize();
    });
  }

  const MANIFEST = { version: "1", exportDate: "2026-01-02", userId: USER, exportId: "e1", includesStorageFiles: false, counts: {} };

  /** The whole import job, as the confirmed upload starts it. */
  async function runImport(userData: Record<string, unknown> | null) {
    const path = `imports/${USER}/upload.zip`;
    const files: Record<string, unknown> = { "manifest.json": MANIFEST };
    if (userData) files["userData.json"] = userData;
    await getStorage().bucket().file(path).save(await zip(files));

    const importRef = db.collection("userImports").doc("import-1");
    await importRef.set({ userId: USER, status: "pending", uploadedZipPath: path, uploadedZipSize: 1, progress: {} });
    await importRef.update({ status: "validating" });
    await drainTriggers();

    const done = (await importRef.get()).data() as Record<string, any>;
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

  it("takes the import's FinanzOnline status when it carries one", async () => {
    await identityRef().set({ ...STORED, finanzonline: FINANZONLINE, createdAt: CREATED, updatedAt: CREATED });
    await drainTriggers();

    const carried = { ...FINANZONLINE, teilnehmerId: "T-999", connectionStatus: "untested" };
    await runImport({ ...RESTORED, finanzonline: carried });

    expect((await identity())!.finanzonline).toEqual(carried);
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

  it("restores the identity into an account that has none", async () => {
    await runImport(RESTORED);

    const after = (await identity())!;
    expect(after.taxNumber).toBe("999999999");
    expect(after.finanzonline).toBeUndefined();
  });
});
