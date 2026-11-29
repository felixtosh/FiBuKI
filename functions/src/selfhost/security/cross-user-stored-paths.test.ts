/**
 * Cross-user isolation, more readers of a stored path: undoing an issued
 * invoice, the file-type backfill, and the upload tool. Each follows or
 * builds a path with the storage SDK, so each must keep to its owner's
 * objects (utils/storage-ownership.ts):
 *   - undo deletes only its own File's own object, and resets only its own File;
 *   - the backfill reads only a File's own object, and says nothing about
 *     another one (a refused path counts as skipped, like a missing one);
 *   - the upload tool writes under the caller's own folder whatever the name.
 * Positive controls beside each.
 *
 *   npx vitest run --config vitest.selfhost.config.ts src/selfhost/security/cross-user-stored-paths.test.ts --pool=forks --maxWorkers=1
 */

process.env.FIBUKI_STORAGE = "memory";

import { describe, it, expect, beforeEach } from "vitest";
import { __resetFirestoreShim, getFirestore, Timestamp, __whenShimIdle } from "../firestore-shim";
import { drainTriggers, __resetTriggerShim } from "../trigger-shim";
import { getStorage } from "../storage-shim";
import { ATTACKER, VICTIM, A, V, seedAccounts, victimRows, assertVictimUntouched, assertNoLeak } from "./victim";
import { isOwnObject } from "../../utils/storage-ownership";

// REAL application code, unmodified:
import { undoIssueInvoiceCallable } from "../../invoicing/undoIssueInvoice";
import { backfillFileTypesCallable } from "../../files/backfillFileTypes";
import { handleTool } from "../../tools/handlers";

const db = getFirestore();
const ATTACKER_AUTH = { uid: ATTACKER, token: { email: "attacker@attacker.test", email_verified: true } };
const call = (fn: { run: (req: never) => Promise<unknown> }, data: unknown) =>
  fn.run({ data, auth: ATTACKER_AUTH } as never);

const PDF = Buffer.from("%PDF-1.4\n%own\n");
let before: Map<string, string>;

beforeEach(async () => {
  await __whenShimIdle();
  await __resetFirestoreShim();
  __resetTriggerShim();
  await seedAccounts();
  await drainTriggers();
  before = await victimRows();
}, 30_000);

const exists = async (path: string) => (await getStorage().bucket().file(path).exists())[0];

describe("undoing an issued invoice", () => {
  /** The attacker's issued invoice, the latest of this year, on File `fileId`. */
  async function issued(fileId: string) {
    const year = new Date().getUTCFullYear();
    await db.doc(`invoices/${A.invoice}`).set({
      userId: ATTACKER,
      status: "issued",
      number: `RE-${year}-0001`,
      numberSeq: 1,
      issueDate: Timestamp.fromDate(new Date(Date.UTC(year, new Date().getUTCMonth(), 1))),
      issuedAt: Timestamp.now(),
      fileId,
    });
  }

  it("positive control: deletes my own invoice PDF", async () => {
    const path = `files/${ATTACKER}/invoices/${A.invoice}_v1.pdf`;
    await getStorage().bucket().file(path).save(PDF);
    await db.doc("files/a-inv-file").set({ userId: ATTACKER, storagePath: path, transactionIds: [], invoiceId: A.invoice });
    await issued("a-inv-file");

    await call(undoIssueInvoiceCallable, { invoiceId: A.invoice });

    expect(await exists(path)).toBe(false);
  });

  it("leaves the victim's object when my invoice File names it", async () => {
    await db.doc("files/a-inv-file").set({ userId: ATTACKER, storagePath: V.storagePath, transactionIds: [], invoiceId: A.invoice });
    await issued("a-inv-file");

    await call(undoIssueInvoiceCallable, { invoiceId: A.invoice });

    expect((await db.doc(`invoices/${A.invoice}`).get()).data()?.status).toBe("draft");
    expect(await exists(V.storagePath)).toBe(true);
    await assertVictimUntouched(before, "undo naming the victim's object");
  });

  it("leaves the victim's File and object when my invoice points at their File", async () => {
    // The victim's File is connected; an unconnected one is what undo would take.
    await db.doc(`files/${V.file}`).update({ transactionIds: [] });
    before = await victimRows();
    await issued(V.file);

    await call(undoIssueInvoiceCallable, { invoiceId: A.invoice }).catch(() => undefined);

    expect(await exists(V.storagePath)).toBe(true);
    await assertVictimUntouched(before, "undo pointing at the victim's File");
  });
});

describe("the file-type backfill", () => {
  it("counts my File naming the victim's object as skipped, as a missing object, and reads nothing", async () => {
    await db.doc("files/a-typeless").set({ userId: ATTACKER, storagePath: V.storagePath, transactionIds: [] });
    await db.doc("files/a-typeless-missing").set({ userId: ATTACKER, storagePath: `files/${ATTACKER}/gone.pdf`, transactionIds: [] });

    const res = (await call(backfillFileTypesCallable, {})) as { updated: number; skipped: number; unidentified: number };

    expect(res.updated).toBe(0);
    expect(res.unidentified).toBe(0);
    expect((await db.doc("files/a-typeless").get()).data()?.fileType).toBeUndefined();
    assertNoLeak(res, "backfill of a planted File");
    await assertVictimUntouched(before, "backfill of a planted File");
  });

  it("positive control: sets the type of my own File", async () => {
    const path = `files/${ATTACKER}/1_own.pdf`;
    await getStorage().bucket().file(path).save(PDF);
    await db.doc("files/a-typeless").set({ userId: ATTACKER, storagePath: path, transactionIds: [] });

    const res = (await call(backfillFileTypesCallable, {})) as { updated: number };

    expect(res.updated).toBe(1);
    expect((await db.doc("files/a-typeless").get()).data()?.fileType).toBe("application/pdf");
  });
});

describe("updateFile takes no thumbnail URL", () => {
  it("refuses one naming the victim's object, and writes nothing", async () => {
    const { updateFileCallable } = await import("../../files/updateFile");
    await expect(
      call(updateFileCallable, { fileId: A.file, data: { thumbnailUrl: `/__storage/download/${V.storagePath}` } })
    ).rejects.toThrow();
    expect((await db.doc(`files/${A.file}`).get()).data()?.thumbnailUrl).toBeUndefined();
  });
});

describe("the upload tool writes under the caller's own folder whatever the name", () => {
  it.each([
    `../../${VICTIM}/files/x.pdf`,
    `a/../../b.pdf`,
    `..`,
    `back\\slash.pdf`,
  ])("%j", async (fileName) => {
    const reply = (await handleTool(ATTACKER, "upload_file", { base64: Buffer.from(`%PDF ${fileName}`).toString("base64"), fileName, mimeType: "application/pdf" })) as { fileId: string };

    const file = (await db.doc(`files/${reply.fileId}`).get()).data() as Record<string, any>;
    expect(file.storagePath.startsWith(`users/${ATTACKER}/files/`)).toBe(true);
    expect(file.storagePath.split("/")).toHaveLength(4);
    expect(isOwnObject(ATTACKER, file.storagePath)).toBe(true);
    expect(await exists(file.storagePath)).toBe(true);
    const [stray] = await getStorage().bucket().getFiles({ prefix: `users/${VICTIM}` });
    expect(stray).toEqual([]);
    await assertVictimUntouched(before, "upload with a path-shaped name");
  });
});
