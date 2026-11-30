/**
 * The bounded, cent-exact search behind a Combined Match (#872, #875): which
 * sets of 2 to COMBINED_MAX_SIZE documents add up to a Transaction's amount.
 *
 * Pure and small on purpose. Which Files are candidates, what each one counts
 * for and how a set is scored are the matcher's (`combinedMatchesForTransaction`
 * in `matcher.ts`); this only answers "which subsets of these amounts sum to
 * that one", bounded so a User with hundreds of unconnected Files is never
 * slow: the pool is capped at the COMBINED_POOL_CAP nearest by date before it
 * gets here, and the search stops at COMBINED_MAX_SETS sets.
 */

/** Sets hold 2 to this many documents. */
export const COMBINED_MAX_SIZE = 4;

/** At most this many documents, the nearest to the Transaction by date, are searched. */
export const COMBINED_POOL_CAP = 25;

/** The search stops once it has found this many sets. */
export const COMBINED_MAX_SETS = 20;

/** Days before the Transaction a File of a set may be dated. */
export const COMBINED_DAYS_BEFORE = 30;

/** Days after the Transaction a File of a set may be dated. */
export const COMBINED_DAYS_AFTER = 7;

/**
 * One document a set is built from: a File, or a Receipt and the invoice it
 * pays counted once (ADR-0012), with what it pays in cents (positive).
 */
export interface CombinedUnit {
  /** The File ids it stands for: one, or the two of a Receipt Link. */
  fileIds: string[];
  amount: number;
}

/**
 * Every set of 2 to `maxSize` units whose amounts add up to `target` exactly,
 * at most `maxSets` of them. Units are searched in the order given.
 */
export function exactSets<U extends CombinedUnit>(
  units: U[],
  target: number,
  maxSize = COMBINED_MAX_SIZE,
  maxSets = COMBINED_MAX_SETS
): U[][] {
  const found: U[][] = [];
  if (target <= 0) return found;
  // Largest first, so the running sum passes the target early and prunes.
  const sorted = units.filter((u) => u.amount > 0).sort((a, b) => b.amount - a.amount);
  const chosen: U[] = [];
  const walk = (start: number, sum: number): void => {
    for (let i = start; i < sorted.length && found.length < maxSets; i++) {
      const next = sum + sorted[i].amount;
      if (next > target) continue;
      chosen.push(sorted[i]);
      if (next === target) {
        if (chosen.length >= 2) found.push([...chosen]);
      } else if (chosen.length < maxSize) {
        walk(i + 1, next);
      }
      chosen.pop();
    }
  };
  walk(0, 0);
  return found;
}

/** The id a Combined Match is known by: its Transaction and its Files, sorted. */
export function combinedMatchIdOf(transactionId: string, fileIds: string[]): string {
  return `${transactionId}:${[...fileIds].sort().join("+")}`;
}

/** Whether two lists of File ids name the same set. */
export function sameFileSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((id, i) => id === right[i]);
}
