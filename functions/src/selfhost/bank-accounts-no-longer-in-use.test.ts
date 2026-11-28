/**
 * Bank Accounts no longer in use (#817): the callable the Bank Account list
 * and the pickers read, against the self-host in-memory database. The answer
 * is derived from Closed Through, each account's bank connection and its
 * latest Transaction; nothing is stored for it.
 *
 *   npx vitest run --config vitest.selfhost.config.ts src/selfhost/bank-accounts-no-longer-in-use.test.ts --pool=forks --maxWorkers=1
 */

process.env.FIBUKI_STORAGE = "memory";

import { describe, it, expect, beforeEach } from "vitest";
import { getFirestore, Timestamp, __resetFirestoreShim, __whenShimIdle } from "./firestore-shim";
import { __resetTriggerShim } from "./trigger-shim";

// REAL application code, unmodified:
import { getBankAccountsNoLongerInUseCallable } from "../sources/getBankAccountsNoLongerInUse";
import { updateFiscalYearsCallable } from "../fiscalYears/fiscalYearsCallables";

const db = getFirestore();
const USER = "use-user";
const OTHER = "use-other";

const day = (iso: string) => Timestamp.fromDate(new Date(`${iso}T00:00:00Z`));

async function seedAccount(id: string, extra: Record<string, unknown> = {}, uid = USER) {
  await db
    .collection("sources")
    .doc(id)
    .set({
      userId: uid,
      name: id,
      accountKind: "bank_account",
      type: "csv",
      currency: "EUR",
      isActive: true,
      ...extra,
    });
}

let seq = 0;
async function seedTransaction(sourceId: string, iso: string, uid = USER) {
  await db
    .collection("transactions")
    .doc(`tx-${++seq}`)
    .set({
      userId: uid,
      sourceId,
      date: day(iso),
      amount: -1000,
      currency: "EUR",
      name: "Vendor",
      fileIds: [],
      isComplete: false,
    });
}

async function noLongerInUse(uid = USER): Promise<string[]> {
  const res = (await getBankAccountsNoLongerInUseCallable.run({ data: {}, auth: { uid, token: {} } } as never)) as {
    sourceIds: string[];
  };
  return [...res.sourceIds].sort();
}

function setClosedThrough(closedThrough: string | null, uid = USER) {
  return updateFiscalYearsCallable.run({ data: { closedThrough }, auth: { uid, token: {} } } as never);
}

beforeEach(async () => {
  await __whenShimIdle();
  await __resetFirestoreShim();
  __resetTriggerShim();
  seq = 0;
});

describe("getBankAccountsNoLongerInUse", () => {
  it("answers the accounts whose latest Transaction is on or before Closed Through and that have no bank connection", async () => {
    await seedAccount("old");
    await seedTransaction("old", "2021-03-10");
    await seedTransaction("old", "2022-12-31");
    await seedAccount("current");
    await seedTransaction("current", "2023-01-01");
    await seedTransaction("current", "2021-03-10");
    await seedAccount("empty");
    await seedAccount("connected-finapi", { type: "api", apiConfig: { provider: "finapi", bankConnectionId: 7 } });
    await seedTransaction("connected-finapi", "2021-03-10");
    await seedAccount("connected-truelayer", { type: "api", apiConfig: { provider: "truelayer", connectionId: "c1" } });
    await seedTransaction("connected-truelayer", "2021-03-10");
    await setClosedThrough("2022-12");

    expect(await noLongerInUse()).toEqual(["old"]);
  });

  it("with Closed Through none, answers nobody", async () => {
    await seedAccount("old");
    await seedTransaction("old", "2021-03-10");
    await setClosedThrough("2022-12");
    await setClosedThrough(null);

    expect(await noLongerInUse()).toEqual([]);
  });

  it("moving Closed Through back brings an account back with no other action", async () => {
    await seedAccount("old");
    await seedTransaction("old", "2022-06-15");
    await setClosedThrough("2022-12");
    expect(await noLongerInUse()).toEqual(["old"]);

    await setClosedThrough("2022-05");

    expect(await noLongerInUse()).toEqual([]);
  });

  it("a disconnected account counts by its dates again", async () => {
    await seedAccount("was-connected", { type: "api", apiConfig: { provider: "finapi", bankConnectionId: 7 } });
    await seedTransaction("was-connected", "2021-03-10");
    await setClosedThrough("2022-12");
    expect(await noLongerInUse()).toEqual([]);

    // What the bank disconnect leaves: a CSV account with no apiConfig.
    await seedAccount("was-connected");

    expect(await noLongerInUse()).toEqual(["was-connected"]);
  });

  it("stores nothing: a User who never opened the settings gets no default written by this read", async () => {
    await seedAccount("old");
    await seedTransaction("old", "2021-03-10");

    expect(await noLongerInUse()).toEqual([]);
    expect((await db.doc(`users/${USER}/settings/fiscalYears`).get()).exists).toBe(false);
  });

  it("reads only the caller's Bank Accounts and Transactions", async () => {
    await seedAccount("mine");
    await seedTransaction("mine", "2021-03-10");
    // Another User's later Transaction naming my account must not keep it in use.
    await seedTransaction("mine", "2024-02-01", OTHER);
    await seedAccount("theirs", {}, OTHER);
    await seedTransaction("theirs", "2021-03-10", OTHER);
    await setClosedThrough("2022-12");

    expect(await noLongerInUse()).toEqual(["mine"]);
    expect(await noLongerInUse(OTHER)).toEqual([]);
  });
});
