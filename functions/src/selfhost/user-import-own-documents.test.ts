/**
 * The account import writes only the importer's own documents and blobs.
 *
 * The real export job, the real import callables and the real import job run
 * unmodified on the selfhost shims: a User's own export imports as before (on
 * the same deployment and on a fresh one, ids kept), and a ZIP whose ids or
 * paths the import cannot take is refused before anything is wiped.
 *
 *   npx vitest run --config vitest.selfhost.config.ts src/selfhost/user-import-own-documents.test.ts --pool=forks --maxWorkers=1
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { PassThrough } from "stream";
import { ZipArchive } from "archiver";
import { getFirestore, Timestamp, __resetFirestoreShim, __whenShimIdle } from "./firestore-shim";
import { drainTriggers, __resetTriggerShim } from "./trigger-shim";
import { getStorage, _resetStorageForTests } from "./storage-shim";

/** Runs once, between the wipe and the first write, when a test sets it. */
const between = vi.hoisted(() => ({ wipeAndWrite: null as null | (() => Promise<void>) }));

vi.mock("../identity/identity", async (importOriginal) => {
  const real = await importOriginal<typeof import("../identity/identity")>();
  return {
    ...real,
    // The identity is the wipe's last step.
    deleteIdentity: async (...args: Parameters<typeof real.deleteIdentity>) => {
      const kept = await real.deleteIdentity(...args);
      const run = between.wipeAndWrite;
      between.wipeAndWrite = null;
      if (run) await run();
      return kept;
    },
  };
});

// REAL application code, unmodified:
import "../user-export/processUserExportQueue";
import "../user-import/processUserImportQueue";
import { requestUserExportCallable } from "../user-export/requestUserExport";
import { validateUserImportCallable } from "../user-import/validateUserImport";
import { executeUserImportCallable } from "../user-import/executeUserImport";

const db = getFirestore();
const USER = "stefan-test";
const OTHER = "other-user";
const NOW = Timestamp.fromDate(new Date("2026-03-04T00:00:00.000Z"));
const BLOB = `files/${USER}/1700000000000_receipt.pdf`;
/** A split part, stored where splitFile and the upload tool store theirs. */
const PART = `users/${USER}/files/1700000000001_1_part.pdf`;

const auth = (uid: string) => ({ uid, token: { email: `${uid}@example.test`, email_verified: true } });
const call = <T>(fn: { run: (req: never) => Promise<unknown> }, uid: string, data: unknown) =>
  fn.run({ data, auth: auth(uid) } as never) as Promise<T>;

/** The documents the import writes, as id -> owner, per collection. */
const COLLECTIONS = ["sources", "transactions", "files", "fileConnections", "partners", "categories", "noReceiptCategories"];

async function owners(): Promise<Record<string, Record<string, unknown>>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const name of COLLECTIONS) {
    const snap = await db.collection(name).get();
    out[name] = Object.fromEntries(snap.docs.map((d) => [d.id, d.data()?.userId]));
  }
  return out;
}

async function seedAccount(): Promise<void> {
  const mine = { userId: USER, createdAt: NOW, updatedAt: NOW };
  await db.doc("sources/src-1").set({ ...mine, name: "Giro", iban: "AT611904300234573201", type: "manual", isActive: true });
  await db.doc("transactions/tx-1").set({ ...mine, sourceId: "src-1", name: "REWE", amount: -1250, currency: "EUR", date: NOW, fileIds: ["file-1"], partnerId: "partner-1" });
  await db.doc("transactions/tx-2").set({ ...mine, sourceId: "src-1", name: "Gehalt", amount: 300000, currency: "EUR", date: NOW, fileIds: [] });
  await db.doc("files/file-1").set({ ...mine, fileName: "receipt.pdf", storagePath: BLOB, transactionIds: ["tx-1"], uploadedAt: NOW });
  await db.doc("files/file-2").set({ ...mine, fileName: "part.pdf", storagePath: PART, transactionIds: [], uploadedAt: NOW });
  await getStorage().bucket().file(PART).save(Buffer.from("%PDF part"));
  await db.doc("fileConnections/fc-1").set({ ...mine, fileId: "file-1", transactionId: "tx-1" });
  await db.doc("partners/partner-1").set({ ...mine, name: "REWE", aliases: [], isActive: true });
  await db.doc("categories/cat-1").set({ ...mine, name: "Groceries" });
  await db.doc("noReceiptCategories/nrc-1").set({ ...mine, name: "Bank fees", templateId: "bank-fees", isActive: true });
  await getStorage().bucket().file(BLOB).save(Buffer.from("%PDF receipt"));
  await drainTriggers();
}

/** The User's own export, made by the real export job. */
async function exportAccount(uid: string): Promise<Buffer> {
  const { exportId } = await call<{ exportId: string }>(requestUserExportCallable, uid, { includeStorageFiles: true });
  await drainTriggers();
  const record = (await db.doc(`userExports/${exportId}`).get()).data() as Record<string, any>;
  expect(record.status).toBe("completed");
  const [zip] = await getStorage().bucket().file(record.storagePath).download();
  return zip;
}

/** Upload, validate, confirm and run the import as `uid`; the import's final record. */
async function importZip(uid: string, zip: Buffer): Promise<Record<string, any>> {
  const path = `user-imports/${uid}/${Date.now()}/upload.zip`;
  await getStorage().bucket().file(path).save(zip);
  const validation = await call<{ valid: boolean; importId: string; errors: string[] }>(validateUserImportCallable, uid, { uploadPath: path });
  expect(validation.errors).toEqual([]);
  await call(executeUserImportCallable, uid, { importId: validation.importId, confirmWipe: true });
  await drainTriggers();
  return (await db.doc(`userImports/${validation.importId}`).get()).data() as Record<string, any>;
}

/**
 * A ZIP laid out as the export lays it out, with the given entries as raw
 * text. The archiver tidies entry names, so each is written under a
 * placeholder of the same length and the name bytes are put in afterwards:
 * the entries carry exactly the names given.
 */
async function zipOf(entries: Record<string, string>): Promise<Buffer> {
  const names = Object.keys(entries).map((name) => `fibuki-export/${name}`);
  const placeholders = names.map((name, i) => `#${i}#`.padEnd(name.length, "q"));
  let zip = await new Promise<Buffer>((resolve, reject) => {
    const archive = new ZipArchive({ zlib: { level: 1 } });
    const out = new PassThrough();
    const chunks: Buffer[] = [];
    out.on("data", (chunk: Buffer) => chunks.push(chunk));
    out.on("end", () => resolve(Buffer.concat(chunks)));
    archive.on("error", reject);
    archive.pipe(out);
    Object.values(entries).forEach((content, i) => archive.append(content, { name: placeholders[i] }));
    void archive.finalize();
  });
  names.forEach((name, i) => {
    zip = Buffer.from(zip.toString("latin1").split(placeholders[i]).join(name), "latin1");
  });
  return zip;
}

const manifest = (includesStorageFiles = false) =>
  JSON.stringify({ version: "1.0", exportDate: "2026-03-04", userId: USER, exportId: "e1", includesStorageFiles, counts: {} });

/** The smallest export the validation accepts, plus the given entries. */
const exportOf = (entries: Record<string, string>, includesStorageFiles = false) =>
  zipOf({
    "manifest.json": manifest(includesStorageFiles),
    "sources.csv": "id,name\nsrc-new,Giro\n",
    "files.csv": "id,fileName\n",
    "partners.csv": "id,name\n",
    ...entries,
  });

beforeEach(async () => {
  await __whenShimIdle();
  await __resetFirestoreShim();
  __resetTriggerShim();
  process.env.FIBUKI_STORAGE = "memory";
  _resetStorageForTests();
  between.wipeAndWrite = null;
});

afterEach(() => {
  delete process.env.FIBUKI_STORAGE;
  _resetStorageForTests();
});

describe("a User's own export imports as before", () => {
  const EXPECTED = {
    sources: { "src-1": USER },
    transactions: { "tx-1": USER, "tx-2": USER },
    files: { "file-1": USER, "file-2": USER },
    fileConnections: { "fc-1": USER },
    partners: { "partner-1": USER },
    categories: { "cat-1": USER },
    noReceiptCategories: { "nrc-1": USER },
  };

  it("into the same account on the same deployment, ids kept", async () => {
    await seedAccount();
    const zip = await exportAccount(USER);

    const done = await importZip(USER, zip);

    expect(done.error).toBeUndefined();
    expect(done.status).toBe("completed");
    expect(await owners()).toEqual(EXPECTED);
    expect((await db.doc("transactions/tx-1").get()).data()).toMatchObject({ sourceId: "src-1", fileIds: ["file-1"], partnerId: "partner-1" });
    expect((await db.doc("fileConnections/fc-1").get()).data()).toMatchObject({ fileId: "file-1", transactionId: "tx-1" });
    const [blob] = await getStorage().bucket().file(BLOB).download();
    expect(blob.toString()).toBe("%PDF receipt");
  });

  it("into an account on a fresh deployment, ids kept", async () => {
    await seedAccount();
    const zip = await exportAccount(USER);
    await __whenShimIdle();
    await __resetFirestoreShim();
    __resetTriggerShim();
    _resetStorageForTests();

    const done = await importZip(USER, zip);

    expect(done.error).toBeUndefined();
    expect(done.status).toBe("completed");
    expect(await owners()).toEqual(EXPECTED);
    const [blob] = await getStorage().bucket().file(BLOB).download();
    expect(blob.toString()).toBe("%PDF receipt");
  });

  it("a File points at its blob in the importer's folder, same deployment", async () => {
    await seedAccount();

    await importZip(USER, await exportAccount(USER));

    const file = (await db.doc("files/file-1").get()).data() as Record<string, any>;
    expect(file.storagePath).toBe(BLOB);
    expect(file.downloadUrl).toBe(`/__storage/download/${BLOB}`);
    const [blob] = await getStorage().bucket().file(file.storagePath).download();
    expect(blob.toString()).toBe("%PDF receipt");

    const part = (await db.doc("files/file-2").get()).data() as Record<string, any>;
    expect(part.storagePath).toBe(PART);
    expect(part.downloadUrl).toBe(`/__storage/download/${PART}`);
    const [partBlob] = await getStorage().bucket().file(part.storagePath).download();
    expect(partBlob.toString()).toBe("%PDF part");
  });

  it("a File points at its blob in the importer's folder, fresh deployment and another uid", async () => {
    await seedAccount();
    const zip = await exportAccount(USER);
    await __whenShimIdle();
    await __resetFirestoreShim();
    __resetTriggerShim();
    _resetStorageForTests();
    const NEW_UID = "stefan-elsewhere";

    const done = await importZip(NEW_UID, zip);

    expect(done.status).toBe("completed");
    const file = (await db.doc("files/file-1").get()).data() as Record<string, any>;
    expect(file.userId).toBe(NEW_UID);
    expect(file.storagePath).toBe(`files/${NEW_UID}/1700000000000_receipt.pdf`);
    expect(file.downloadUrl).toBe(`/__storage/download/files/${NEW_UID}/1700000000000_receipt.pdf`);
    const [blob] = await getStorage().bucket().file(file.storagePath).download();
    expect(blob.toString()).toBe("%PDF receipt");

    const part = (await db.doc("files/file-2").get()).data() as Record<string, any>;
    expect(part.storagePath).toBe(`users/${NEW_UID}/files/1700000000001_1_part.pdf`);
    const [partBlob] = await getStorage().bucket().file(part.storagePath).download();
    expect(partBlob.toString()).toBe("%PDF part");
  });

  it("takes only the fields the export writes", async () => {
    const done = await importZip(
      USER,
      await exportOf({ "files.csv": "id,fileName,storagePath,downloadUrl,thumbnailUrl\nfile-x,x.pdf,files/someone/1_x.pdf,https://elsewhere.test/x,https://elsewhere.test/t\n" })
    );

    expect(done.status).toBe("completed");
    const file = (await db.doc("files/file-x").get()).data() as Record<string, any>;
    expect(file.storagePath).toBe(`files/${USER}/1_x.pdf`);
    expect(file.downloadUrl).toBe(`/__storage/download/files/${USER}/1_x.pdf`);
    expect(file).not.toHaveProperty("thumbnailUrl");
  });
});

describe("an export the import cannot take is refused before anything is wiped", () => {
  async function expectRefusedAndWhole(done: Record<string, any>, before: Record<string, Record<string, unknown>>) {
    expect(done.status).toBe("failed");
    expect(done.status).not.toBe("completed");
    expect(await owners()).toEqual(before);
    const [blob] = await getStorage().bucket().file(BLOB).exists();
    expect(blob).toBe(true);
  }

  it.each([
    ["a slash", "src/../../transactions/tx-x"],
    ["a slash at the end", "src-x/"],
    ["a dot", "."],
    ["two dots", ".."],
    ["a reserved name", "__src__"],
    ["a NUL", "src\u0000x"],
    ["a control character", "src\u0001x"],
  ])("a document id with %s", async (_label, id) => {
    await seedAccount();
    const before = await owners();

    const done = await importZip(USER, await exportOf({ "sources.csv": `id,name\n${id},Giro\n` }));

    await expectRefusedAndWhole(done, before);
    expect(done.error).toMatch(/invalid/i);
  });

  it("the same document id twice in one collection", async () => {
    await seedAccount();
    const before = await owners();

    const done = await importZip(USER, await exportOf({ "transactions/a.csv": "id,name\ntx-x,One\n", "transactions/b.csv": "id,name\ntx-x,Two\n" }));

    await expectRefusedAndWhole(done, before);
  });

  it.each([
    ["two dots", "storage/../other-user/1_x.pdf"],
    ["two dots further in", "storage/a/../../other-user/1_x.pdf"],
    ["a backslash", "storage/..\\other-user\\1_x.pdf"],
    ["an empty segment", "storage/a//1_x.pdf"],
    ["an absolute path", "storage//etc/passwd"],
  ])("a storage path with %s", async (_label, entry) => {
    await seedAccount();
    const before = await owners();

    const done = await importZip(USER, await exportOf({ [entry]: "%PDF x" }, true));

    await expectRefusedAndWhole(done, before);
    expect(done.error).toMatch(/invalid/i);
    const [stray] = await getStorage().bucket().getFiles({ prefix: `files/${OTHER}` });
    expect(stray).toEqual([]);
  });

  it.each([
    ["two dots", "files/someone/../other-user/1_x.pdf"],
    ["an empty segment", "files/someone//1_x.pdf"],
    ["a backslash", "files/someone/..\\1_x.pdf"],
  ])("a File's storage path with %s", async (_label, storagePath) => {
    await seedAccount();
    const before = await owners();

    const done = await importZip(USER, await exportOf({ "files.csv": `id,fileName,storagePath\nfile-x,x.pdf,${storagePath}\n` }));

    await expectRefusedAndWhole(done, before);
    expect(done.error).toMatch(/invalid/i);
  });

  it("a storage path inside the account imports", async () => {
    const done = await importZip(USER, await exportOf({ "storage/invoices/1_x.pdf": "%PDF x" }, true));

    expect(done.status).toBe("completed");
    const [blob] = await getStorage().bucket().file(`files/${USER}/invoices/1_x.pdf`).download();
    expect(blob.toString()).toBe("%PDF x");
  });
});

describe("the write stops at a document that is not the importer's", () => {
  it("one another User created between the check and the write is left as it is", async () => {
    await seedAccount();
    between.wipeAndWrite = async () => {
      await db.doc("partners/partner-race").set({ userId: OTHER, name: "Theirs", createdAt: NOW, updatedAt: NOW });
    };

    const done = await importZip(USER, await exportOf({ "partners.csv": "id,name\npartner-race,Mine\n" }));

    expect(done.status).toBe("failed");
    expect(done.error).not.toContain("partner-race");
    expect(done.error).toMatch(/emptied/);
    expect(done.error).not.toMatch(/partner/i);
    expect((await db.doc("partners/partner-race").get()).data()).toMatchObject({ userId: OTHER, name: "Theirs" });
  });

  it("one of the importer's own made between the check and the write is written over", async () => {
    await seedAccount();
    const zip = await exportAccount(USER);
    // What an import trigger or a second run of the job writes: the importer's own.
    between.wipeAndWrite = async () => {
      await db.doc("fileConnections/fc-1").set({ userId: USER, fileId: "file-1", transactionId: "tx-1", connectionType: "auto" });
      await db.doc("partners/partner-1").set({ userId: USER, name: "Early", createdAt: NOW, updatedAt: NOW });
    };

    const done = await importZip(USER, zip);

    expect(done.error).toBeUndefined();
    expect(done.status).toBe("completed");
    expect((await db.doc("partners/partner-1").get()).data()).toMatchObject({ userId: USER, name: "REWE" });
    expect((await db.doc("fileConnections/fc-1").get()).data()).toMatchObject({ userId: USER, fileId: "file-1", transactionId: "tx-1" });
  });
});
