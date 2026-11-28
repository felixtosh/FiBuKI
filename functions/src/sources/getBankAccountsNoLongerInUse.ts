/**
 * The User's Bank Accounts that are no longer in use (#817), by id.
 *
 * Read-only and derived on every call: Closed Through, each Bank Account's
 * bank connection and the date of its latest Transaction (one row per Bank
 * Account, read here so the browser never loads the Transactions for it).
 * Nothing is stored. The rule itself is `isNoLongerInUse`.
 */

import { createCallable } from "../utils/createCallable";
import { parseStored, settingsRef, storedDate } from "../fiscalYears/settings";
import { hasLiveBankConnection, isNoLongerInUse } from "./bankAccountUse";

type Db = FirebaseFirestore.Firestore;

/** The date of a Bank Account's latest Transaction, or null when it holds none. */
async function latestTransactionDate(db: Db, userId: string, sourceId: string): Promise<Date | null> {
  const snap = await db
    .collection("transactions")
    .where("userId", "==", userId)
    .where("sourceId", "==", sourceId)
    .orderBy("date", "desc")
    .limit(1)
    .get();
  return snap.empty ? null : storedDate(snap.docs[0].data().date);
}

/** The ids of the User's Bank Accounts that are no longer in use. */
export async function bankAccountsNoLongerInUse(db: Db, userId: string): Promise<string[]> {
  // The stored value only: with none stored nothing is closed, and a read of
  // the Bank Account list must not be what stores the default.
  const closedThrough = parseStored((await settingsRef(db, userId).get()).data())?.closedThrough ?? null;
  if (closedThrough === null) return [];

  const sources = (await db.collection("sources").where("userId", "==", userId).get()).docs;
  const answers = await Promise.all(
    sources.map(async (doc) => {
      const live = hasLiveBankConnection(doc.data());
      // A connected Bank Account is in use whatever its dates: no read needed.
      const latest = live ? null : await latestTransactionDate(db, userId, doc.id);
      return isNoLongerInUse({ latestTransactionDate: latest, hasLiveBankConnection: live }, closedThrough);
    })
  );
  return sources.filter((_, i) => answers[i]).map((doc) => doc.id);
}

interface GetBankAccountsNoLongerInUseResponse {
  sourceIds: string[];
}

export const getBankAccountsNoLongerInUseCallable = createCallable<
  Record<string, never>,
  GetBankAccountsNoLongerInUseResponse
>({ name: "getBankAccountsNoLongerInUse" }, async (ctx) => ({
  sourceIds: await bankAccountsNoLongerInUse(ctx.db, ctx.userId),
}));
