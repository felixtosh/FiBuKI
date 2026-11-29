/**
 * Cross-user isolation, a File's stored path: the server's own readers of a
 * File's bytes (extraction, split, the account export, purge) follow
 * `storagePath` with the storage SDK, where no route rule applies. A File
 * reaches only its owner's objects (utils/storage-ownership.ts):
 *   - createFile takes only a path under the caller's own `files/<uid>/`, and
 *     builds the download URL itself;
 *   - a File row naming another User's object (one written before this rule)
 *     gets nothing from it: no bytes or text come back anywhere its owner can
 *     read, and the other User's object still exists.
 * Positive controls: the owner's own upload, extraction, split (parts under
 * `users/<uid>/files/`), export and purge still work.
 *
 *   npx vitest run --config vitest.selfhost.config.ts src/selfhost/security/cross-user-file-paths.test.ts --pool=forks --maxWorkers=1
 */

process.env.FIBUKI_STORAGE = "memory";

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PDFDocument, StandardFonts } from "pdf-lib";
import * as unzipper from "unzipper";
import { __resetFirestoreShim, getFirestore, Timestamp, __whenShimIdle } from "../firestore-shim";
import { drainTriggers, __resetTriggerShim } from "../trigger-shim";
import { getStorage } from "../storage-shim";
import { ATTACKER, VICTIM, A, V, CANARY, seedAccounts, victimRows, assertVictimUntouched, assertNoLeak, withTimeout } from "./victim";

const gemini = vi.hoisted(() => ({ requests: [] as unknown[] }));

vi.mock("@google-cloud/vertexai", () => ({
  VertexAI: class {
    getGenerativeModel() {
      return {
        generateContent: async (req: unknown) => {
          gemini.requests.push(req);
          return {
            response: {
              candidates: [{ content: { role: "model", parts: [{ text: "{}" }] } }],
              usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
            },
          };
        },
      };
    }
  },
}));

// REAL application code, unmodified:
import { runExtraction } from "../../extraction/extractionCore";
import { handleTool } from "../../tools/handlers";
import { createFileCallable } from "../../files/createFile";
import { purgeFilesCallable } from "../../files/purgeFiles";
import { requestUserExportCallable } from "../../user-export/requestUserExport";
import "../../user-export/processUserExportQueue";

const db = getFirestore();
const ATTACKER_AUTH = { uid: ATTACKER, token: { email: "attacker@attacker.test", email_verified: true } };
const call = (fn: { run: (req: never) => Promise<unknown> }, data: unknown) =>
  fn.run({ data, auth: ATTACKER_AUTH } as never);

/** A File row of the attacker's naming the victim's object, as one stored before this rule. */
const PLANTED = "a-file-planted";
/** The attacker's own two-page PDF, for the positive controls. */
const OWN_PATH = `files/${ATTACKER}/1700000000000_own.pdf`;
const OWN_FILE = "a-file-own";

async function twoPagePdf(text: string): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= 2; i++) pdf.addPage([300, 400]).drawText(`${text} ${i}`, { x: 40, y: 300, size: 18, font });
  return Buffer.from(await pdf.save());
}

let before: Map<string, string>;

beforeAll(() => {
  process.env.GCLOUD_PROJECT = "file-paths-test";
});

beforeEach(async () => {
  await __whenShimIdle();
  await __resetFirestoreShim();
  __resetTriggerShim();
  gemini.requests.length = 0;
  await seedAccounts();
  // The victim's stored object is a real PDF, so a split of it would succeed;
  // the CANARY rides along as a trailing comment, so a copy of the bytes shows.
  await getStorage().bucket().file(V.storagePath).save(Buffer.concat([await twoPagePdf("Theirs"), Buffer.from(`\n%${CANARY}\n`)]));
  const now = Timestamp.now();
  await db.doc(`files/${PLANTED}`).set({
    userId: ATTACKER,
    fileName: "planted.pdf",
    fileType: "application/pdf",
    storagePath: V.storagePath,
    downloadUrl: `/__storage/download/${V.storagePath}`,
    thumbnailUrl: `https://firebasestorage.googleapis.com/v0/b/b/o/${encodeURIComponent(V.storagePath)}?alt=media`,
    contentHash: "planted-hash",
    transactionIds: [],
    extractionComplete: false,
    uploadedAt: now,
  });
  await getStorage().bucket().file(OWN_PATH).save(await twoPagePdf("Mine"));
  await db.doc(`files/${OWN_FILE}`).set({
    userId: ATTACKER,
    fileName: "own.pdf",
    fileType: "application/pdf",
    storagePath: OWN_PATH,
    contentHash: "own-hash",
    transactionIds: [],
    extractionComplete: false,
    uploadedAt: now,
  });
  await drainTriggers();
  before = await victimRows();
}, 30_000);

/** Everything the attacker's account holds afterwards, as text. */
async function attackerSees(): Promise<string> {
  const snap = await db.collection("files").where("userId", "==", ATTACKER).get();
  const blobs: string[] = [];
  for (const doc of snap.docs) {
    const path = doc.data()?.storagePath;
    if (typeof path === "string" && path.includes(ATTACKER)) {
      const [exists] = await getStorage().bucket().file(path).exists();
      if (exists) blobs.push((await getStorage().bucket().file(path).download())[0].toString("latin1"));
    }
  }
  return JSON.stringify(snap.docs.map((d) => d.data())) + blobs.join("\n");
}

async function exportEntries(): Promise<string[]> {
  const { exportId } = (await call(requestUserExportCallable, { includeStorageFiles: true })) as { exportId: string };
  expect(await withTimeout(drainTriggers(), 20_000)).not.toBe("timeout");
  const record = (await db.doc(`userExports/${exportId}`).get()).data() as Record<string, any>;
  expect(record.status).toBe("completed");
  const [zip] = await getStorage().bucket().file(record.storagePath).download();
  const dir = await unzipper.Open.buffer(zip);
  return Promise.all(dir.files.map(async (f) => `${f.path}\n${(await f.buffer()).toString("latin1")}`));
}

async function victimObjectIntact(): Promise<void> {
  const [exists] = await getStorage().bucket().file(V.storagePath).exists();
  expect(exists).toBe(true);
}

describe("createFile takes only the caller's own upload path", () => {
  it.each([
    ["the victim's object", V.storagePath],
    ["the victim's split folder", `users/${VICTIM}/files/1_part.pdf`],
    ["an export ZIP", `user-exports/${ATTACKER}/e1/export.zip`],
    ["a climb out of the own folder", `files/${ATTACKER}/../${VICTIM}/v-file-1.pdf`],
  ])("refuses %s", async (_label, storagePath) => {
    await expect(
      call(createFileCallable, { data: { fileName: "x.pdf", fileType: "application/pdf", fileSize: 1, storagePath, downloadUrl: "/x", contentHash: `h-${storagePath}` } })
    ).rejects.toThrow();
    const made = await db.collection("files").where("contentHash", "==", `h-${storagePath}`).get();
    expect(made.empty).toBe(true);
  });

  it("takes the owner's own path and builds the download URL itself", async () => {
    const path = `files/${ATTACKER}/1700000000001_new.pdf`;
    await getStorage().bucket().file(path).save(Buffer.from("%PDF new"));

    const { fileId } = (await call(createFileCallable, {
      data: { fileName: "new.pdf", fileType: "application/pdf", fileSize: 8, storagePath: path, downloadUrl: `/__storage/download/${V.storagePath}`, contentHash: "new-hash" },
    })) as { fileId: string };

    const file = (await db.doc(`files/${fileId}`).get()).data() as Record<string, any>;
    expect(file.storagePath).toBe(path);
    expect(file.downloadUrl).toBe(`/__storage/download/${path}`);
  });
});

describe("a File row naming another User's object gets nothing from it", () => {
  it("extraction", async () => {
    const data = (await db.doc(`files/${PLANTED}`).get()).data()!;
    await runExtraction(PLANTED, data, {}).catch(() => undefined);

    expect(JSON.stringify(gemini.requests)).not.toContain(Buffer.from(CANARY).toString("base64").slice(0, 12));
    expect(gemini.requests).toHaveLength(0);
    assertNoLeak(await attackerSees(), "extraction of a planted File");
    await victimObjectIntact();
    await assertVictimUntouched(before, "extraction of a planted File");
  });

  it("split", async () => {
    await handleTool(ATTACKER, "split_file", { fileId: PLANTED, ranges: [{ from: 1, to: 1 }, { from: 2, to: 2 }] }).catch(() => undefined);
    await drainTriggers();

    assertNoLeak(await attackerSees(), "split of a planted File");
    const [parts] = await getStorage().bucket().getFiles({ prefix: `users/${ATTACKER}/files/` });
    expect(parts).toEqual([]);
    await victimObjectIntact();
    await assertVictimUntouched(before, "split of a planted File");
  });

  it("the account export", async () => {
    assertNoLeak(await exportEntries(), "export with a planted File");
    await victimObjectIntact();
    await assertVictimUntouched(before, "export with a planted File");
  }, 30_000);

  it("purge deletes the row and leaves the object", async () => {
    await db.doc(`files/${PLANTED}`).update({ deletedAt: Timestamp.now() });

    await call(purgeFilesCallable, { fileIds: [PLANTED] });

    const row = (await db.doc(`files/${PLANTED}`).get()).data()!;
    expect(row.purgedAt).toBeTruthy();
    await victimObjectIntact();
    await assertVictimUntouched(before, "purge of a planted File");
  });
});

describe("the owner's own File still works", () => {
  it("extraction reads its bytes", async () => {
    const data = (await db.doc(`files/${OWN_FILE}`).get()).data()!;
    await runExtraction(OWN_FILE, data, {}).catch(() => undefined);

    expect(gemini.requests.length).toBeGreaterThan(0);
  });

  it("split writes its parts under users/<uid>/files/ and an export carries them", async () => {
    const reply = (await handleTool(ATTACKER, "split_file", { fileId: OWN_FILE, ranges: [{ from: 1, to: 1 }, { from: 2, to: 2 }] })) as { fileIds: string[] };
    expect(reply.fileIds).toHaveLength(2);
    for (const id of reply.fileIds) {
      const part = (await db.doc(`files/${id}`).get()).data() as Record<string, any>;
      expect(part.storagePath.startsWith(`users/${ATTACKER}/files/`)).toBe(true);
      const [exists] = await getStorage().bucket().file(part.storagePath).exists();
      expect(exists).toBe(true);
    }
    await drainTriggers();

    const entries = await exportEntries();
    expect(entries.filter((e) => e.includes(`/storage/users/${ATTACKER}/files/`))).toHaveLength(2);
  }, 30_000);

  it("the export carries its blob", async () => {
    const entries = await exportEntries();
    expect(entries.some((e) => e.startsWith(`fibuki-export-`) && e.includes("/storage/1700000000000_own.pdf"))).toBe(true);
  }, 30_000);

  it("purge deletes its blob", async () => {
    await db.doc(`files/${OWN_FILE}`).update({ deletedAt: Timestamp.now() });

    await call(purgeFilesCallable, { fileIds: [OWN_FILE] });

    const [exists] = await getStorage().bucket().file(OWN_PATH).exists();
    expect(exists).toBe(false);
  });
});

void A;
