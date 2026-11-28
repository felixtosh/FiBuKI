"use client";

import { useEffect, useState } from "react";
import { callFunction } from "@/lib/firebase/callable";
import { useAuth } from "@/components/auth";

const NONE: ReadonlySet<string> = new Set<string>();

/**
 * The ids of the User's Bank Accounts that are no longer in use (#817). The
 * server derives the answer on every read; nothing is stored. Until it
 * answers, and when the read fails, every Bank Account counts as in use.
 *
 * `refreshKey` reads again when it changes: the Bank Account list passes what
 * the answer depends on in the accounts it already holds. A picker that is
 * not on screen yet passes `enabled: false` and reads once it opens.
 */
export function useBankAccountsNoLongerInUse({
  refreshKey = "",
  enabled = true,
}: { refreshKey?: string; enabled?: boolean } = {}): ReadonlySet<string> {
  const { userId } = useAuth();
  const [ids, setIds] = useState(NONE);

  useEffect(() => {
    if (!userId || !enabled) return;
    let stale = false;
    callFunction<Record<string, never>, { sourceIds: string[] }>("getBankAccountsNoLongerInUse", {})
      .then((res) => {
        if (!stale) setIds(new Set(res.sourceIds));
      })
      .catch(() => {
        if (!stale) setIds(NONE);
      });
    return () => {
      stale = true;
    };
  }, [userId, enabled, refreshKey]);

  return ids;
}
