/**
 * Whether a Bank Account is no longer in use (#817), and the order a list or
 * a picker shows Bank Accounts in.
 *
 * A Bank Account is no longer in use when all three hold: it holds at least
 * one Transaction, its latest Transaction is dated on or before Closed
 * Through, and it has no live bank connection. This is derived on every read
 * and stored nowhere, so moving Closed Through back brings an account back by
 * itself.
 *
 * `isNoLongerInUse` is the one rule. The server answers it per Bank Account
 * (`getBankAccountsNoLongerInUse`); the Bank Account list and every place a
 * Bank Account is picked order by that answer through `splitByUse` /
 * `activeFirst`. Browser-safe: no imports.
 */

/** What the rule reads of a Bank Account. */
export interface BankAccountUse {
  /** The date of its latest Transaction (UTC midnight of the Vienna day), or null when it holds none. */
  latestTransactionDate: Date | null;
  /** Whether it syncs through a bank connection (finAPI or TrueLayer). */
  hasLiveBankConnection: boolean;
}

/**
 * The one rule. `closedThrough` is the last closed month (`YYYY-MM`) or null
 * for none; a Transaction dated anywhere in that month is on or before it.
 * The month is read from the UTC date part (the dates rule).
 */
export function isNoLongerInUse(account: BankAccountUse, closedThrough: string | null): boolean {
  if (closedThrough === null) return false;
  if (account.hasLiveBankConnection) return false;
  const latest = account.latestTransactionDate;
  if (!latest || Number.isNaN(latest.getTime())) return false;
  return latest.toISOString().slice(0, 7) <= closedThrough;
}

/**
 * Whether a stored Bank Account syncs through finAPI or TrueLayer. A bank
 * disconnect deletes `apiConfig`, so one that still names either provider is
 * connected, an expired consent included: the User renews it, and the account
 * is in use until they disconnect it.
 */
export function hasLiveBankConnection(source: { apiConfig?: unknown } | undefined): boolean {
  const provider = (source?.apiConfig as { provider?: unknown } | null | undefined)?.provider;
  return provider === "finapi" || provider === "truelayer";
}

/** Bank Accounts in the order given, split into the ones in use and the ones no longer in use. */
export function splitByUse<T extends { id: string }>(
  accounts: readonly T[],
  noLongerInUseIds: ReadonlySet<string>
): { active: T[]; noLongerInUse: T[] } {
  return {
    active: accounts.filter((a) => !noLongerInUseIds.has(a.id)),
    noLongerInUse: accounts.filter((a) => noLongerInUseIds.has(a.id)),
  };
}

/**
 * The order a picker offers Bank Accounts in: the ones in use first, the ones
 * no longer in use after them, each group keeping the order given. None is
 * dropped: an Import or a Cash Payment may still go into the Closed stretch.
 */
export function activeFirst<T extends { id: string }>(accounts: readonly T[], noLongerInUseIds: ReadonlySet<string>): T[] {
  const { active, noLongerInUse } = splitByUse(accounts, noLongerInUseIds);
  return [...active, ...noLongerInUse];
}
