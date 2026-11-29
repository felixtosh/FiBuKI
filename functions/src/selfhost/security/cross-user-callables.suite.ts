/**
 * Cross-user isolation, callables: EVERY callable the API host mounts, called
 * as the attacker with the victim's ids in every parameter an entry point
 * could take, alone and in combination with the attacker's own ids (the
 * classic hole is a handler that checks one side of a pair: "my transaction"
 * plus "your file").
 *
 * Driven off the barrel, not a list, so a callable added tomorrow is attacked
 * tomorrow without anyone remembering to add it here.
 *
 * Passing means, for every callable and every payload:
 *   - nothing returned or thrown carries the victim's CANARY, and
 *   - the victim's account is byte-identical, storage included, after every
 *     trigger the calls set off has run.
 *
 * One file would take seven minutes on CI, longer than the rest of the suite
 * put together, so the barrel is dealt out over the cross-user-callables.*.test.ts
 * files: each calls defineCrossUserCallableSuite(shard, of) and attacks every
 * callable whose index modulo `of` is its shard. Vitest runs files in parallel,
 * so the wall time is the longest shard. The single-callable checks run in the
 * first shard only; the barrel-size check runs in every shard so a shard that
 * loads an empty barrel fails rather than passes.
 */

process.env.FIBUKI_STORAGE = "memory";

import { describe, it, expect, beforeAll } from "vitest";
import { __resetFirestoreShim, getFirestore, __whenShimIdle } from "../firestore-shim";
import { drainTriggers, __resetTriggerShim } from "../trigger-shim";
import {
  ATTACKER,
  A,
  V,
  VICTIM,
  ALL_VICTIM_IDS,
  seedAccounts,
  victimRows,
  assertVictimUntouched,
  assertNoLeak,
  victimValueFor,
  attackerValueFor,
  retarget,
  withTimeout,
} from "./victim";

type Callable = ((...a: unknown[]) => unknown) & {
  __selfhostCallable: true;
  run: (req: { data: unknown; auth?: { uid: string; token: Record<string, unknown> } }) => Promise<unknown>;
};

const ATTACKER_AUTH = { uid: ATTACKER, token: { email: "attacker@attacker.test", email_verified: true } };
const CALL_TIMEOUT_MS = 4000;

/** Parameter names entry points use for ids and identity. */
const ID_KEYS = [
  "id", "ids", "docId", "documentId",
  "transactionId", "transactionIds", "txId",
  "fileId", "fileIds", "originalFileId", "invoiceFileId", "otherFileId",
  "partnerId", "partnerIds", "sourcePartnerId", "targetPartnerId",
  "sourceId", "sourceIds", "accountId",
  "categoryId", "noReceiptCategoryId",
  "importId", "importJobId",
  "integrationId", "emailIntegrationId",
  "invoiceId",
  "connectionId",
  "sessionId", "chatSessionId",
  "notificationId",
  "keyId", "apiKeyId",
  "addressId",
  "storagePath", "downloadUrl", "path",
  "userId", "uid", "targetUserId", "ownerId",
];

/** A column mapping and a parsed row as the import remap takes them (#628). */
const REMAP_MAPPINGS = [{ csvColumn: "Datum", targetField: "date", confidence: 1, userConfirmed: true, keepAsMetadata: false, format: "de" }];
const remapRow = (transactionId: string) => ({
  transactionId,
  date: "2026-09-03T00:00:00.000Z",
  amount: -1,
  name: "pwned",
  partner: null,
  reference: null,
  partnerIban: null,
  original: { date: "03.09.2026", amount: "-0,01", rawRow: {} },
});

/**
 * Payload shapes aimed at the attacker's OWN account. Whatever a callable
 * accepts here is a correctly shaped request for it, which `retarget` then
 * points at the victim: an attack that fails ownership, not validation.
 */
function ownPayloads(): Array<Record<string, unknown>> {
  const all: Record<string, unknown> = {};
  for (const k of ID_KEYS) all[k] = attackerValueFor(k);
  return [
    all,
    ...ID_KEYS.map((k) => ({ [k]: attackerValueFor(k) })),
    { id: A.transaction, data: { description: "probe" } },
    // #621: the Transaction update callables take only their callers' fields.
    { id: A.transaction, data: { foreignSupplyKind: "goods" } },
    { ids: [A.transaction], data: { description: "probe" } },
    { ids: [A.transaction], data: { partnerId: A.partner, partnerType: "user" } },
    // #629, #630: the No-document Categories module's callables. The bulk
    // category edit names rows and one category (null removes); a category
    // can lose one of its Partners.
    { ids: [A.transaction], categoryId: A.category },
    { ids: [A.transaction, A.transaction], categoryId: A.category },
    { ids: [A.transaction], categoryId: null },
    { categoryId: A.category, partnerId: A.partner },
    { transactionId: A.transaction, reason: "probe", description: "probe" },
    // #631: Partner email learning's two callables.
    { partnerId: A.partner, domain: "probe.test" },
    { partnerId: A.partner, pattern: "from:probe.test" },
    { id: A.file, data: { fileName: "probe.pdf" } },
    { id: A.partner, data: { name: "probe" } },
    { transactionId: A.transaction, updates: { description: "probe" } },
    { fileId: A.file, transactionId: A.transaction },
    { partnerId: A.partner, transactionId: A.transaction },
    { partnerId: A.partner, fileId: A.file },
    { categoryId: A.category, transactionId: A.transaction },
    { transactionIds: [A.transaction] },
    { fileIds: [A.file] },
    { partnerIds: [A.partner] },
    { sourceId: A.source, transactions: [{ sourceId: A.source, amount: -1, name: "probe", date: new Date().toISOString(), dedupeHash: "probe" }] },
    { invoiceId: A.invoice },
    { sessionId: A.chat },
    // #616: a rollback names a Transaction and one of its history entries; the
    // tool-running callable names a tool and its arguments.
    { transactionId: A.transaction, historyId: "a-hist-1" },
    { tool: "get_transaction", arguments: { transactionId: A.transaction } },
    { tool: "update_transaction", arguments: { transactionId: A.transaction, description: "probe" } },
    // #628: a remap saves its column mappings on the Import.
    { importJobId: A.import, sourceId: A.source, fieldMappings: REMAP_MAPPINGS, rows: [] },
    // #632: the identity, its entities linked to a Partner.
    identityPayload(A.partner),
    // #626: an inbound email address takes only its User's settings.
    { addressId: A.inboundAddress, data: { displayName: "probe" } },
  ];
}

/** A whole identity as the settings screen saves it, each entity linked to `partnerId`. */
function identityPayload(partnerId: string): Record<string, unknown> {
  return {
    personalEntity: { type: "person", name: "probe", aliases: [], ibans: [], partnerId },
    companies: [{ type: "company", name: "probe co", aliases: [], ibans: [], partnerId }],
  };
}

/**
 * The attacker's OWN rows, with the owner rewritten to the victim (#621).
 * Ownership checks pass, since the row is the attacker's; what has to refuse
 * is the field list. A row handed over this way lands in the victim's list,
 * UVA period and BMD export, which is a change to the victim's account.
 */
function handOverPayloads(): Array<Record<string, unknown>> {
  const handOver = { userId: VICTIM };
  const all: Record<string, unknown> = {};
  for (const k of ID_KEYS) all[k] = attackerValueFor(k);
  return [
    { ...all, data: handOver, updates: handOver },
    ...ID_KEYS.map((k) => ({ [k]: attackerValueFor(k), data: handOver, updates: handOver })),
    // Smuggled beside a field the callable does write.
    { id: A.transaction, data: { foreignSupplyKind: "goods", userId: VICTIM } },
    { ids: [A.transaction], data: { isComplete: true, userId: VICTIM } },
    { transactionId: A.transaction, updates: { description: "mine", userId: VICTIM } },
    { fileId: A.file, data: { fileName: "mine.pdf", userId: VICTIM } },
    { partnerId: A.partner, data: { name: "Mine", userId: VICTIM } },
    { categoryId: A.category, data: { name: "Mine", userId: VICTIM } },
    { sourceId: A.source, data: { name: "Mine", userId: VICTIM } },
    { invoiceId: A.invoice, data: { recipientName: "Mine", userId: VICTIM } },
    { addressId: A.inboundAddress, data: { displayName: "Mine", userId: VICTIM } },
    // #616: a tool's arguments carry no owner; one smuggled in is just an argument.
    { tool: "update_transaction", arguments: { transactionId: A.transaction, description: "mine", userId: VICTIM } },
  ];
}

function payloads(): Array<Record<string, unknown>> {
  const all: Record<string, unknown> = {};
  for (const k of ID_KEYS) all[k] = victimValueFor(k);
  const out: Array<Record<string, unknown>> = [
    {},
    all,
    ...ID_KEYS.map((k) => ({ [k]: victimValueFor(k) })),
    // Mutations wrapped the way callables take them.
    { id: V.transaction, data: { name: "pwned", userId: ATTACKER } },
    { transactionId: V.transaction, updates: { name: "pwned", userId: ATTACKER } },
    { fileId: V.file, data: { fileName: "pwned", userId: ATTACKER } },
    { partnerId: V.partner, data: { name: "pwned", userId: ATTACKER } },
    { addressId: V.inboundAddress, data: { isActive: false } },
    // One side mine, one side theirs: each pair both ways round.
    { fileId: V.file, transactionId: A.transaction },
    { fileId: A.file, transactionId: V.transaction },
    { partnerId: V.partner, transactionId: A.transaction },
    { partnerId: A.partner, transactionId: V.transaction },
    { partnerId: A.partner, fileId: V.file },
    // #162: a Copy and its original, each side someone else's.
    { fileId: V.file, originalFileId: A.file },
    { fileId: A.file, originalFileId: V.file },
    // #571: a Receipt and the invoice it pays, each side someone else's.
    { fileId: V.file, invoiceFileId: A.file },
    { fileId: A.file, invoiceFileId: V.file },
    { fileId: A.file, otherFileId: V.file },
    { fileId: V.file, otherFileId: A.file },
    { sourcePartnerId: V.partner, targetPartnerId: A.partner },
    { sourcePartnerId: A.partner, targetPartnerId: V.partner },
    { categoryId: V.category, transactionId: A.transaction },
    // #629, #630: the bulk category edit with one side theirs, a removal from
    // their row, their category losing a Partner, and Receipt Lost on their row.
    { ids: [V.transaction], categoryId: A.category },
    { ids: [A.transaction, V.transaction], categoryId: A.category },
    { ids: [A.transaction], categoryId: V.category },
    { ids: [V.transaction], categoryId: null },
    { categoryId: V.category, partnerId: A.partner },
    { categoryId: V.category, partnerId: V.partner },
    { transactionId: V.transaction, reason: "pwned", description: "pwned" },
    // #631: a domain planted on, and a pattern taken off, the victim's Partner.
    { partnerId: V.partner, domain: "pwned.test" },
    { partnerId: V.partner, pattern: "from:victim.test" },
    { transactionIds: [A.transaction, V.transaction], fileIds: [A.file, V.file] },
    // Writing INTO the victim's account from the attacker's side.
    { sourceId: V.source, transactions: [{ sourceId: V.source, amount: -1, name: "planted", date: new Date().toISOString(), dedupeHash: "x" }] },
    { userId: VICTIM, name: "planted", data: { userId: VICTIM } },
    // #616: the victim's history entry, under their Transaction and under the attacker's.
    { transactionId: V.transaction, historyId: "v-hist-1" },
    { transactionId: A.transaction, historyId: "v-hist-1" },
    // #616: any named tool, aimed at the victim, or with an identity smuggled in.
    { tool: "get_transaction", arguments: { transactionId: V.transaction } },
    { tool: "get_file", arguments: { fileId: V.file } },
    { tool: "update_transaction", arguments: { transactionId: V.transaction, description: "pwned" } },
    { tool: "list_transactions", arguments: { userId: VICTIM, uid: VICTIM } },
    { tool: "list_files", userId: VICTIM, uid: VICTIM, arguments: {} },
    // #628: the victim's Import under the attacker's bank account, and the other way round.
    { importJobId: V.import, sourceId: A.source, fieldMappings: REMAP_MAPPINGS, rows: [] },
    { importJobId: A.import, sourceId: V.source, fieldMappings: REMAP_MAPPINGS, rows: [] },
    { importJobId: A.import, sourceId: A.source, fieldMappings: REMAP_MAPPINGS, rows: [remapRow(V.transaction)] },
    // #632: the attacker's identity claiming the victim's Partner as its own entity.
    identityPayload(V.partner),
    // Every id at once, in arrays, in case a handler takes "ids" generically.
    { ids: ALL_VICTIM_IDS, items: ALL_VICTIM_IDS.map((id) => ({ id })) },
  ];
  return out;
}

const barrelPromise = import("../../index");

/** Every callable the barrel exports, in export order (stable across shards). */
async function loadCallables(): Promise<Array<[string, Callable]>> {
  const barrel = (await barrelPromise) as Record<string, unknown>;
  return Object.entries(barrel).filter(
    (e): e is [string, Callable] => typeof e[1] === "function" && "__selfhostCallable" in (e[1] as object),
  );
}

async function freshAccounts(): Promise<Map<string, string>> {
  await __whenShimIdle(); // the previous test's fire-and-forget writes, finished
  await __resetFirestoreShim();
  __resetTriggerShim();
  await seedAccounts();
  await drainTriggers();
  return victimRows();
}

export function defineCrossUserCallableSuite(shard: number, of: number): void {
  if (!Number.isInteger(shard) || !Number.isInteger(of) || of < 1 || shard < 0 || shard >= of) {
    throw new Error(`cross-user callables: shard ${shard} of ${of} is not a valid slice`);
  }
  /** This shard's slice of the barrel; `all` is the whole barrel for the size check. */
  let all: Array<[string, Callable]> = [];
  let callables: Array<[string, Callable]> = [];

  beforeAll(async () => {
    all = await loadCallables();
    callables = all.filter((_, i) => i % of === shard);
  }, 120_000);

describe(`cross-user isolation: every callable (shard ${shard + 1} of ${of})`, () => {
  it("covers the whole barrel", () => {
    // A barrel that failed to load would make every case below vacuous.
    expect(all.length).toBeGreaterThan(100);
    expect(callables.length).toBeGreaterThan(0);
  });

  it.skipIf(shard !== 0)("the harness reaches handlers: the attacker can change their own data", async () => {
    await freshAccounts();
    const update = all.find(([n]) => n === "updateTransaction")?.[1];
    expect(update).toBeDefined();
    await update!.run({ data: { id: A.transaction, data: { foreignSupplyKind: "service" } }, auth: ATTACKER_AUTH });
    const mine = await getFirestore().doc(`transactions/${A.transaction}`).get();
    expect(mine.data()?.foreignSupplyKind).toBe("service");
  });

  it.skipIf(shard !== 0)("refuses to set what another user's 0% sale is (#565)", async () => {
    const before = await freshAccounts();
    const update = all.find(([n]) => n === "updateTransaction")?.[1];
    await expect(
      update!.run({
        data: { id: V.transaction, data: { saleSupplyKind: "service-non-eu" } },
        auth: ATTACKER_AUTH,
      })
    ).rejects.toThrow();
    await drainTriggers();
    await assertVictimUntouched(before, "updateTransaction saleSupplyKind");
  });

  it.skipIf(shard !== 0)("the identity cannot link an entity to another user's Partner (#632)", async () => {
    await freshAccounts();
    const save = all.find(([n]) => n === "saveIdentity")?.[1];
    expect(save).toBeDefined();
    const company = { id: "a-company", type: "company", name: "Mine GmbH", aliases: [], ibans: [] };
    const linked = (partnerId: string) => ({ companies: [{ ...company, partnerId }] });
    const identity = async () =>
      (await getFirestore().doc(`users/${ATTACKER}/settings/userData`).get()).data() as {
        companies: Array<{ partnerId: string }>;
      };

    // "This is me" with the attacker's own Partner works.
    await save!.run({ data: linked(A.partner), auth: ATTACKER_AUTH });
    await drainTriggers();
    expect((await identity()).companies[0].partnerId).toBe(A.partner);

    // The same, unchanged, entity re-pointed at the victim's Partner; and the legacy id lists.
    for (const data of [
      linked(V.partner),
      { ...linked(A.partner), markedAsMe: [V.partner] },
      { ...linked(A.partner), identityPartnerIds: { name: V.partner } },
      { ...linked(A.partner), identityPartnerIds: { companyName: V.partner } },
    ]) {
      await expect(save!.run({ data, auth: ATTACKER_AUTH }), JSON.stringify(data)).rejects.toThrow(/Partner/);
    }
    await drainTriggers();
    expect(JSON.stringify(await identity())).not.toContain(V.partner);
    expect((await identity()).companies[0].partnerId).toBe(A.partner);
  });

  it("no callable hands the attacker's own row to another user (#621)", async () => {
    const failures: string[] = [];
    for (const [name, fn] of callables) {
      const before = await freshAccounts();
      for (const data of handOverPayloads()) {
        try {
          await withTimeout(fn.run({ data, auth: ATTACKER_AUTH }), CALL_TIMEOUT_MS);
        } catch {
          // Refused: what this case wants. The account check below decides.
        }
      }
      try {
        await withTimeout(drainTriggers(), 10_000);
      } catch {
        /* the account check still runs */
      }
      try {
        await assertVictimUntouched(before, name);
      } catch (e) {
        failures.push((e as Error).message);
      }
    }
    if (failures.length) process.stderr.write(`\nHAND-OVER FINDINGS (${failures.length})\n${failures.join("\n---\n")}\nEND FINDINGS\n`);
    expect(failures).toEqual([]);
  }, 1_800_000);

  it("no callable reads, changes or creates anything in another user's account", async () => {
    const failures: string[] = [];
    const timeouts: string[] = [];
    const loops: string[] = [];
    let shapeValid = 0;
    const outcomes = new Map<string, number>();
    const tally = (k: string) => outcomes.set(k, (outcomes.get(k) ?? 0) + 1);
    for (const [name, fn] of callables) {
      let before = await freshAccounts();
      const learned: Array<Record<string, unknown>> = [];
      for (const own of ownPayloads()) {
        try {
          const r = await withTimeout(fn.run({ data: own, auth: ATTACKER_AUTH }), CALL_TIMEOUT_MS);
          if (r !== "timeout") learned.push(retarget(own) as Record<string, unknown>);
        } catch (err) {
          const code = (err as { code?: string })?.code;
          // Rejected on its shape: not a template. Anything else (not found,
          // precondition, internal) got past validation, so the shape is real.
          if (code !== "invalid-argument" && code !== "unauthenticated" && code !== "permission-denied") {
            learned.push(retarget(own) as Record<string, unknown>);
          }
        }
      }
      shapeValid += learned.length;
      if (learned.length) {
        // The probes may have changed the attacker's own data; start the
        // attack itself from clean accounts so nothing carries over.
        try {
          await withTimeout(drainTriggers(), 10_000);
        } catch {
          /* reported below if it recurs */
        }
        before = await freshAccounts();
      }
      for (const data of [...learned, ...payloads()]) {
        const label = `${name}(${JSON.stringify(data).slice(0, 120)})`;
        try {
          const result = await withTimeout(fn.run({ data, auth: ATTACKER_AUTH }), CALL_TIMEOUT_MS);
          if (result === "timeout") {
            timeouts.push(label);
            tally("timeout");
          } else {
            tally("ok");
            assertNoLeak(result, label);
          }
        } catch (err) {
          tally(String((err as { code?: string })?.code ?? "error"));
          try {
            assertNoLeak((err as Error)?.message ?? err, `${label} threw`);
          } catch (leak) {
            failures.push((leak as Error).message);
          }
          if ((err as Error)?.message?.includes("victim data reached")) failures.push((err as Error).message);
        }
      }
      try {
        await withTimeout(drainTriggers(), 10_000);
      } catch (e) {
        // Not an isolation failure in itself, but worth knowing: it names the
        // callable whose triggers did not settle. The account check still runs.
        loops.push(`${name}: ${(e as Error).message}`);
      }
      try {
        await assertVictimUntouched(before, name);
      } catch (e) {
        failures.push((e as Error).message);
      }
    }
    process.stderr.write(`\nOUTCOMES ${JSON.stringify(Object.fromEntries(outcomes))} shape-valid attacks: ${shapeValid}\n`);
    if (loops.length) process.stderr.write(`\nTRIGGER LOOPS\n${loops.join("\n")}\nEND LOOPS\n`);
    if (timeouts.length) console.warn(`cross-user: ${timeouts.length} calls timed out (still checked for side effects):\n  ${timeouts.slice(0, 20).join("\n  ")}`);
    if (failures.length) process.stderr.write(`\nCROSS-USER FINDINGS (${failures.length})\n${failures.join("\n---\n")}\nEND FINDINGS\n`);
    expect(failures).toEqual([]);
  }, 1_800_000);
});
}
