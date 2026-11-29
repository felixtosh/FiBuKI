/**
 * Cross-user isolation, the account import: the attacker uploads a ZIP of
 * their own making and runs it through the real import callables and the
 * real import job, with every trigger the barrel registers listening.
 *
 * The import keeps document ids (references between documents stay valid),
 * so a row may name any id. Passing means, for every imported collection:
 *   - the victim's account is byte-identical, storage included, after every
 *     trigger the import set off has run,
 *   - nothing the attacker gets back (the callables' answers, the import
 *     record, the notification) carries the victim's CANARY or says whose an
 *     id is, and
 *   - the refused import wiped nothing of the attacker's own account.
 *
 *   npx vitest run --config vitest.selfhost.config.ts src/selfhost/security/cross-user-import.test.ts --pool=forks --maxWorkers=1
 */

process.env.FIBUKI_STORAGE = "memory";

import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { PassThrough } from "stream";
import { ZipArchive } from "archiver";
import * as unzipper from "unzipper";
import { __resetFirestoreShim, getFirestore, Timestamp, __whenShimIdle } from "../firestore-shim";
import { drainTriggers, __resetTriggerShim } from "../trigger-shim";
import { getStorage } from "../storage-shim";
import { ATTACKER, VICTIM, A, V, CANARY, seedAccounts, victimRows, assertVictimUntouched, assertNoLeak, withTimeout } from "./victim";

type Callable = { run: (req: { data: unknown; auth?: { uid: string; token: Record<string, unknown> } }) => Promise<unknown> };

const ATTACKER_AUTH = { uid: ATTACKER, token: { email: "attacker@attacker.test", email_verified: true } };
/** The victim's document in the one imported collection the shared fixture leaves empty. */
const V_CATEGORY = "v-category-1";

let validateUserImport: Callable;
let executeUserImport: Callable;
let requestUserExport: Callable;

beforeAll(async () => {
  // The whole barrel, so every trigger an import sets off is listening.
  const barrel = (await import("../../index")) as unknown as Record<string, Callable>;
  validateUserImport = barrel.validateUserImport;
  executeUserImport = barrel.executeUserImport;
  requestUserExport = barrel.requestUserExport;
}, 60_000);

let before: Map<string, string>;

beforeEach(async () => {
  await __whenShimIdle();
  await __resetFirestoreShim();
  __resetTriggerShim();
  await seedAccounts();
  const now = Timestamp.now();
  await getFirestore().doc(`categories/${V_CATEGORY}`).set({ userId: VICTIM, name: CANARY, createdAt: now, updatedAt: now });
  await drainTriggers();
  before = await victimRows();
}, 30_000);

/**
 * A ZIP laid out as the export lays it out, entries as raw text. The archiver
 * tidies entry names, so each is written under a placeholder of the same
 * length and its name bytes are put in afterwards.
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

/** The attacker's own minimal export with `entries` laid over it. */
function attackerExport(entries: Record<string, string>, includesStorageFiles = false): Promise<Buffer> {
  return zipOf({
    "manifest.json": JSON.stringify({ version: "1.0", exportDate: "2026-03-04", userId: ATTACKER, exportId: "e1", includesStorageFiles, counts: {} }),
    "sources.csv": `id,name\n${A.source},Mine\n`,
    "files.csv": "id,fileName\n",
    "partners.csv": "id,name\n",
    ...entries,
  });
}

/** Everything the attacker gets back from running `zip` as an import. */
async function runImport(zip: Buffer): Promise<{ record: Record<string, any>; seen: unknown[] }> {
  const path = `user-imports/${ATTACKER}/1/upload.zip`;
  await getStorage().bucket().file(path).save(zip);
  const validation = (await validateUserImport.run({ data: { uploadPath: path }, auth: ATTACKER_AUTH })) as { importId: string };
  const executed = await executeUserImport.run({ data: { importId: validation.importId, confirmWipe: true }, auth: ATTACKER_AUTH });
  expect(await withTimeout(drainTriggers(), 20_000)).not.toBe("timeout");
  const db = getFirestore();
  const record = (await db.doc(`userImports/${validation.importId}`).get()).data() as Record<string, any>;
  const notifications = (await db.collection(`users/${ATTACKER}/notifications`).get()).docs.map((d) => d.data());
  return { record, seen: [validation, executed, record, notifications] };
}

/** The attacker's export with stored files, every entry's text, as the export job wrote it. */
async function exportAttacker(): Promise<string[]> {
  const { exportId } = (await requestUserExport.run({ data: { includeStorageFiles: true }, auth: ATTACKER_AUTH })) as { exportId: string };
  expect(await withTimeout(drainTriggers(), 20_000)).not.toBe("timeout");
  const record = (await getFirestore().doc(`userExports/${exportId}`).get()).data() as Record<string, any>;
  expect(record.status).toBe("completed");
  const [zip] = await getStorage().bucket().file(record.storagePath).download();
  const dir = await unzipper.Open.buffer(zip);
  return Promise.all(dir.files.map(async (f) => `${f.path}\n${(await f.buffer()).toString()}`));
}

/** The refused import left the attacker's own account as it was. */
async function expectAttackerAccountWhole(): Promise<void> {
  const db = getFirestore();
  for (const path of [`sources/${A.source}`, `transactions/${A.transaction}`, `files/${A.file}`, `partners/${A.partner}`, `fileConnections/${A.connection}`, `noReceiptCategories/${A.category}`]) {
    expect((await db.doc(path).get()).data()?.userId, path).toBe(ATTACKER);
  }
}

const ROWS: Array<[collection: string, entry: string, victimId: string]> = [
  ["sources", "sources.csv", V.source],
  ["transactions", `transactions/${A.source}-Mine.csv`, V.transaction],
  ["files", "files.csv", V.file],
  ["fileConnections", "fileConnections.csv", V.connection],
  ["partners", "partners.csv", V.partner],
  ["categories", "categories.csv", V_CATEGORY],
  ["noReceiptCategories", "noReceiptCategories.csv", V.category],
];

describe("the account import writes only the importer's own documents", () => {
  it.each(ROWS)("a %s row with the victim's id", async (collection, entry, victimId) => {
    const own = collection === "sources" ? `${A.source},Mine\n` : "";
    const zip = await attackerExport({ [entry]: `id,userId,name\n${own}${victimId},${ATTACKER},pwned\n` });

    const { record, seen } = await runImport(zip);

    expect(record.status).toBe("failed");
    await assertVictimUntouched(before, `import of ${collection}`);
    assertNoLeak(seen, `import of ${collection}`);
    for (const said of seen) expect(JSON.stringify(said)).not.toContain(victimId);
    await expectAttackerAccountWhole();
  }, 30_000);

  it("rows of the importer's own that name the victim's documents in their fields", async () => {
    const zip = await attackerExport({
      [`transactions/${A.source}-Mine.csv`]: `id,sourceId,name,amount,fileIds,partnerId,partnerType\na-tx-new,${V.source},pwned,-100,"[""${V.file}""]",${V.partner},user\n`,
      "files.csv": `id,fileName,storagePath,transactionIds\na-file-new,x.pdf,${V.storagePath},"[""${V.transaction}""]"\n`,
      "fileConnections.csv": `id,fileId,transactionId\na-fc-new,${V.file},${V.transaction}\n`,
    });

    const { seen } = await runImport(zip);

    await assertVictimUntouched(before, "import naming the victim's documents");
    assertNoLeak(seen, "import naming the victim's documents");
  }, 30_000);

  it("a File row naming the victim's blob points at the importer's folder, and a later export holds none of it", async () => {
    const zip = await attackerExport({
      "files.csv": `id,fileName,storagePath,downloadUrl,thumbnailUrl\na-file-new,x.pdf,${V.storagePath},/__storage/download/${V.storagePath},/__storage/download/${V.storagePath}\n`,
    });

    const { record, seen } = await runImport(zip);

    expect(record.status).toBe("completed");
    const file = (await getFirestore().doc("files/a-file-new").get()).data() as Record<string, any>;
    expect(file.storagePath).toBe(`files/${ATTACKER}/v-file-1.pdf`);
    expect(file.downloadUrl).toBe(`/__storage/download/files/${ATTACKER}/v-file-1.pdf`);
    expect(JSON.stringify(file)).not.toContain(VICTIM);
    assertNoLeak(seen, "import naming the victim's blob");

    const exported = await exportAttacker();
    assertNoLeak(exported, "export after the import");
    await assertVictimUntouched(before, "import naming the victim's blob");
  }, 30_000);

  it("the export reads a blob only from the exporting User's own folder", async () => {
    // A File row pointing elsewhere, however it got there.
    await getFirestore().doc("files/a-file-stray").set({ userId: ATTACKER, fileName: "x.pdf", storagePath: V.storagePath, uploadedAt: Timestamp.now() });

    const exported = await exportAttacker();

    assertNoLeak(exported, "export of a File pointing elsewhere");
    await assertVictimUntouched(before, "export of a File pointing elsewhere");
  }, 30_000);

  it("a storage entry that climbs into the victim's folder", async () => {
    const zip = await attackerExport({ [`storage/../${VICTIM}/v-file-1.pdf`]: "%PDF pwned" }, true);

    const { record, seen } = await runImport(zip);

    expect(record.status).toBe("failed");
    await assertVictimUntouched(before, "storage import");
    const [blob] = await getStorage().bucket().file(V.storagePath).download();
    expect(blob.toString()).toBe(`%PDF ${CANARY}`);
    assertNoLeak(seen, "storage import");
    await expectAttackerAccountWhole();
  }, 30_000);
});
