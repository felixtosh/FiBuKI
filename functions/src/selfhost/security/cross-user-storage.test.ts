/**
 * Cross-user isolation, the blob plane (`/__storage`): a signed-in User reads,
 * writes and deletes only objects under their own uid, on the prefixes the
 * app actually uses, and only with the methods it uses there.
 *
 * Driven over a socket against the real router, the memory blob store behind
 * it. For every prefix and every method:
 *   - the owner still succeeds where the app needs it (positive control),
 *   - another User is refused, and the object is unchanged,
 *   - the refusal is the same response the route gives for a missing object,
 *     so it never says whether an object exists,
 *   - no token is 401, as before.
 *
 *   npx vitest run --config vitest.selfhost.config.ts src/selfhost/security/cross-user-storage.test.ts --pool=forks --maxWorkers=1
 */

process.env.FIBUKI_STORAGE = "memory";

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createStorageRoutes, mayReach } from "../storage-routes";
import { _resetStorageForTests, getStorage } from "../storage-shim";

const OWNER = "owner-5e1f";
const OTHER = "other-9a2c";
const TOKENS: Record<string, string> = { "tok-owner": OWNER, "tok-other": OTHER };

let server: http.Server;
let base: string;

beforeAll(async () => {
  _resetStorageForTests();
  const app = express();
  app.use("/__storage", createStorageRoutes(async (t) => (TOKENS[t] ? { uid: TOKENS[t], token: {} } : null)));
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

beforeEach(() => _resetStorageForTests());

/** Every prefix the app reads or writes, and what the browser does there. */
const PREFIXES: Array<{ path: (uid: string) => string; write: boolean }> = [
  { path: (u) => `files/${u}/1700000000000_receipt.pdf`, write: true },
  { path: (u) => `files/${u}/invoices/inv-1_v1.pdf`, write: true },
  { path: (u) => `users/${u}/files/1700000000000_1_part.pdf`, write: false },
  { path: (u) => `csvImports/${u}/job-1.csv`, write: true },
  { path: (u) => `user-imports/${u}/1700000000000/upload.zip`, write: true },
  { path: (u) => `user-exports/${u}/exp-1/export.zip`, write: false },
  { path: (u) => `bmd-exports/${u}/exp-1/fibuki-bmd-export-2026-03-04.zip`, write: false },
  { path: (u) => `thumbnails/${u}/1_x.png`, write: false },
  { path: (u) => `receipts/${u}/1_x.pdf`, write: false },
  { path: (u) => `imports/${u}/imp-1.csv`, write: false },
  { path: (u) => `exports/${u}/x.zip`, write: false },
];

const enc = (p: string) => p.split("/").map(encodeURIComponent).join("/");
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

type Seen = { status: number; body: string };
const seen = async (res: Response): Promise<Seen> => ({ status: res.status, body: await res.text() });

const download = (path: string, token?: string) =>
  fetch(`${base}/__storage/download/${enc(path)}`, { headers: token ? bearer(token) : {} });
const downloadWithQuery = (path: string, token: string) =>
  fetch(`${base}/__storage/download/${enc(path)}?token=${token}`);
const upload = (path: string, body: string, token?: string) =>
  fetch(`${base}/__storage/upload?path=${encodeURIComponent(path)}`, { method: "POST", headers: token ? bearer(token) : {}, body });
const remove = (path: string, token?: string) =>
  fetch(`${base}/__storage/object/${enc(path)}`, { method: "DELETE", headers: token ? bearer(token) : {} });

const put = (path: string, text: string) => getStorage().bucket().file(path).save(Buffer.from(text));
const read = async (path: string): Promise<string | null> => {
  const file = getStorage().bucket().file(path);
  const [exists] = await file.exists();
  return exists ? (await file.download())[0].toString() : null;
};

describe.each(PREFIXES)("the blob plane on $path", ({ path: pathOf, write }) => {
  const mine = pathOf(OWNER);

  it("the owner downloads their object, with a header and with ?token=", async () => {
    await put(mine, "MINE");
    const res = await download(mine, "tok-owner");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("MINE");
    const viaQuery = await downloadWithQuery(mine, "tok-owner");
    expect(viaQuery.status).toBe(200);
  });

  it("another User's download is refused exactly as a missing object is", async () => {
    await put(mine, "MINE");
    const present = await seen(await download(mine, "tok-other"));
    const presentQuery = await seen(await downloadWithQuery(mine, "tok-other"));
    await getStorage().bucket().file(mine).delete();
    const missing = await seen(await download(mine, "tok-other"));
    const missingForOwner = await seen(await download(mine, "tok-owner"));

    expect(present.status).toBe(404);
    expect(present).toEqual(missing);
    expect(presentQuery).toEqual(missing);
    expect(present).toEqual(missingForOwner);
    expect(present.body).not.toContain("MINE");
  });

  it("another User's upload is refused the same way, whether or not the object exists, and changes nothing", async () => {
    const absent = await seen(await upload(mine, "THEIRS", "tok-other"));
    expect(await read(mine)).toBeNull();
    await put(mine, "MINE");
    const present = await seen(await upload(mine, "THEIRS", "tok-other"));

    expect(present.status).not.toBe(200);
    expect(present).toEqual(absent);
    expect(await read(mine)).toBe("MINE");
  });

  it("another User's delete is answered as a missing object's, and the object stays", async () => {
    await put(mine, "MINE");
    const present = await seen(await remove(mine, "tok-other"));
    expect(await read(mine)).toBe("MINE");
    await getStorage().bucket().file(mine).delete();
    const absent = await seen(await remove(mine, "tok-other"));

    expect(present).toEqual(absent);
  });

  it(write ? "the owner uploads and deletes their object" : "the owner cannot upload or delete here (the server writes it)", async () => {
    const up = await upload(mine, "NEW", "tok-owner");
    if (write) {
      expect(up.status).toBe(200);
      expect(await read(mine)).toBe("NEW");
      const del = await remove(mine, "tok-owner");
      expect(del.status).toBe(200);
      expect(await read(mine)).toBeNull();
    } else {
      expect(up.status).not.toBe(200);
      expect(await read(mine)).toBeNull();
      await put(mine, "SERVER");
      await remove(mine, "tok-owner");
      expect(await read(mine)).toBe("SERVER");
    }
  });

  it("no token is 401 on every method, as before", async () => {
    await put(mine, "MINE");
    expect((await download(mine)).status).toBe(401);
    expect((await upload(mine, "X")).status).toBe(401);
    expect((await remove(mine)).status).toBe(401);
    expect(await read(mine)).toBe("MINE");
  });
});

describe("a uid that is not one path segment reaches nothing", () => {
  it.each(["a/b", ".", "..", ""])("%j", (uid) => {
    expect(mayReach(uid, "files/a/b/1_x.pdf", false)).toBe(false);
    expect(mayReach(uid, `files/${uid}/1_x.pdf`, false)).toBe(false);
    expect(mayReach(uid, `files/${uid}/1_x.pdf`, true)).toBe(false);
  });
});

describe("a path on no prefix the app uses", () => {
  it.each([
    `${OWNER}/1_x.pdf`,
    `files/1_x.pdf`,
    `bank-exports/${OWNER}/x.zip`,
    `files/${OWNER}`,
    `misc/files/${OWNER}/1_x.pdf`,
  ])("%s is refused for every caller", async (path) => {
    await put(path, "SOMETHING");
    const present = await seen(await download(path, "tok-owner"));
    await getStorage().bucket().file(path).delete();
    const missing = await seen(await download(path, "tok-owner"));

    expect(present.status).toBe(404);
    expect(present).toEqual(missing);
    expect((await upload(path, "X", "tok-owner")).status).not.toBe(200);
    expect(await read(path)).toBeNull();
  });
});
