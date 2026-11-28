/**
 * The one rule for a Bank Account that is no longer in use (#817), and the
 * order a list or a picker shows Bank Accounts in.
 *
 *   npx vitest run src/sources/__tests__/bankAccountUse.test.ts --pool=forks --maxWorkers=1
 */

import { describe, it, expect } from "vitest";
import { activeFirst, hasLiveBankConnection, isNoLongerInUse, splitByUse } from "../bankAccountUse";

/** A stored date: UTC midnight of the Vienna day. */
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
const unconnected = (iso: string | null) => ({
  latestTransactionDate: iso ? day(iso) : null,
  hasLiveBankConnection: false,
});

describe("isNoLongerInUse", () => {
  it("latest Transaction on or before Closed Through, no bank connection: no longer in use", () => {
    expect(isNoLongerInUse(unconnected("2023-11-04"), "2023-12")).toBe(true);
  });

  it("the last day of the Closed Through month is still on or before it", () => {
    expect(isNoLongerInUse(unconnected("2023-12-31"), "2023-12")).toBe(true);
  });

  it("a Transaction after Closed Through keeps the account in use", () => {
    expect(isNoLongerInUse(unconnected("2024-01-01"), "2023-12")).toBe(false);
  });

  it("an account with no Transactions stays in use", () => {
    expect(isNoLongerInUse(unconnected(null), "2023-12")).toBe(false);
  });

  it("a live bank connection keeps the account in use whatever its dates", () => {
    expect(isNoLongerInUse({ latestTransactionDate: day("2019-05-01"), hasLiveBankConnection: true }, "2023-12")).toBe(
      false
    );
  });

  it("with Closed Through none, no account is no longer in use", () => {
    expect(isNoLongerInUse(unconnected("2019-05-01"), null)).toBe(false);
  });

  it("moving Closed Through back brings the account back", () => {
    const account = unconnected("2023-11-04");
    expect(isNoLongerInUse(account, "2023-12")).toBe(true);
    expect(isNoLongerInUse(account, "2023-10")).toBe(false);
  });

  it("reads the month from the UTC date part, not the host's zone", () => {
    const original = process.env.TZ;
    try {
      // UTC midnight of 1 January is still 31 December in zones west of UTC.
      process.env.TZ = "America/Los_Angeles";
      expect(isNoLongerInUse(unconnected("2024-01-01"), "2023-12")).toBe(false);
      // And 31 December is already 1 January in zones far east of it.
      process.env.TZ = "Pacific/Kiritimati";
      expect(isNoLongerInUse(unconnected("2023-12-31"), "2023-12")).toBe(true);
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
  });

  it("an invalid date counts as no Transaction", () => {
    expect(isNoLongerInUse({ latestTransactionDate: new Date("nope"), hasLiveBankConnection: false }, "2023-12")).toBe(
      false
    );
  });
});

describe("hasLiveBankConnection", () => {
  it("finAPI and TrueLayer are bank connections", () => {
    expect(hasLiveBankConnection({ apiConfig: { provider: "finapi", bankConnectionId: 7 } })).toBe(true);
    expect(hasLiveBankConnection({ apiConfig: { provider: "truelayer", connectionId: "c1" } })).toBe(true);
  });

  it("a CSV account, a disconnected one and another provider are not", () => {
    expect(hasLiveBankConnection({})).toBe(false);
    expect(hasLiveBankConnection({ apiConfig: null })).toBe(false);
    expect(hasLiveBankConnection({ apiConfig: { provider: "custom" } })).toBe(false);
    expect(hasLiveBankConnection(undefined)).toBe(false);
  });
});

describe("the order Bank Accounts are shown in", () => {
  const accounts = [{ id: "a-old" }, { id: "b" }, { id: "c-old" }, { id: "d" }];
  const old = new Set(["a-old", "c-old"]);

  it("a picker offers the ones in use first and the ones no longer in use last, dropping none", () => {
    expect(activeFirst(accounts, old).map((a) => a.id)).toEqual(["b", "d", "a-old", "c-old"]);
  });

  it("each group keeps the order given", () => {
    const reversed = [...accounts].reverse();
    expect(activeFirst(reversed, old).map((a) => a.id)).toEqual(["d", "b", "c-old", "a-old"]);
  });

  it("with none no longer in use the order is unchanged", () => {
    expect(activeFirst(accounts, new Set())).toEqual(accounts);
  });

  it("the list splits into the two groups", () => {
    const { active, noLongerInUse } = splitByUse(accounts, old);
    expect(active.map((a) => a.id)).toEqual(["b", "d"]);
    expect(noLongerInUse.map((a) => a.id)).toEqual(["a-old", "c-old"]);
  });
});
