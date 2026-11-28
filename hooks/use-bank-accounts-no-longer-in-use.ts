"use client";

import { useEffect, useState } from "react";
import { callFunction } from "@/lib/firebase/callable";
import { useAuth } from "@/components/auth";

export interface BankAccountsNoLongerInUse {
  /** The ids of the Bank Accounts no longer in use; empty until answered and after a failed read. */
  ids: ReadonlySet<string>;
  /** Whether the first read has settled: the server answered, or the read failed. */
  answered: boolean;
}

const NONE: ReadonlySet<string> = new Set<string>();
const UNANSWERED: BankAccountsNoLongerInUse = { ids: NONE, answered: false };

/**
 * The User's Bank Accounts that are no longer in use (#817), by id. The
 * server derives the answer on every read; nothing is stored. A failed read
 * counts as answered with every Bank Account in use.
 *
 * `answered` stays false until the first read settles, so a list can hold its
 * skeleton instead of showing accounts as in use and then moving them. A
 * later read (`refreshKey` changed) keeps the last answer on screen meanwhile.
 *
 * `refreshKey` reads again when it changes: the Bank Account list passes what
 * the answer depends on in the accounts it already holds. A caller that is
 * not ready (its accounts still load, its picker is not on screen) passes
 * `enabled: false` and reads once it is.
 */
export function useBankAccountsNoLongerInUse({
  refreshKey = "",
  enabled = true,
}: { refreshKey?: string; enabled?: boolean } = {}): BankAccountsNoLongerInUse {
  const { userId } = useAuth();
  const [state, setState] = useState(UNANSWERED);

  useEffect(() => {
    if (!userId || !enabled) return;
    let stale = false;
    callFunction<Record<string, never>, { sourceIds: string[] }>("getBankAccountsNoLongerInUse", {})
      .then((res) => {
        if (!stale) setState({ ids: new Set(res.sourceIds), answered: true });
      })
      .catch(() => {
        if (!stale) setState({ ids: NONE, answered: true });
      });
    return () => {
      stale = true;
    };
  }, [userId, enabled, refreshKey]);

  return state;
}
