"use client";

import { useCallback, useEffect, useState } from "react";
import { callFunction } from "@/lib/firebase/callable";

/** One File of a Combined Match, with what it pays in cents. */
export interface CombinedMatchFile {
  fileId: string;
  amount: number;
}

/** A set of Files the matcher proposes for one Transaction (#875). */
export interface CombinedMatch {
  id: string;
  transactionId: string;
  fileIds: string[];
  files: CombinedMatchFile[];
  sum: number;
  currency: string;
  confidence: number;
  matchSources: string[];
}

/**
 * A Transaction's Combined Matches, asked of the matcher while `enabled`, and
 * asked again when `refreshKey` changes. Accepting and rejecting go through
 * the callables; the list is the server's answer, never derived here.
 */
export function useCombinedMatches(transactionId: string, enabled: boolean, refreshKey: string) {
  const [matches, setMatches] = useState<CombinedMatch[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    callFunction<{ transactionId: string }, { matches: CombinedMatch[] }>("getCombinedMatches", { transactionId })
      .then((result) => {
        if (!cancelled) setMatches(result.matches);
      })
      .catch((err) => {
        if (!cancelled) {
          console.error("Failed to load combined matches:", err);
          setMatches([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [transactionId, enabled, refreshKey, version]);

  const run = useCallback(
    async (name: "acceptCombinedMatch" | "rejectCombinedMatch", match: CombinedMatch) => {
      setBusyId(match.id);
      setError(null);
      try {
        await callFunction(name, { transactionId: match.transactionId, fileIds: match.fileIds });
        setMatches((current) => current.filter((m) => m.id !== match.id));
        setVersion((v) => v + 1);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
      }
    },
    []
  );

  return {
    // What an earlier, enabled run found is never shown once the Transaction holds a File.
    matches: enabled ? matches : [],
    busyId,
    error,
    accept: (match: CombinedMatch) => run("acceptCombinedMatch", match),
    reject: (match: CombinedMatch) => run("rejectCombinedMatch", match),
  };
}
