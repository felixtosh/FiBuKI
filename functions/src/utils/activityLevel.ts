/**
 * The activity level of an automation history entry: the one copy (#689).
 *
 * The backend writers call it when they build an entry, and the activity log
 * in the UI calls it for entries stored without a `level`
 * (`types/transaction.ts` re-exports it). Browser-safe: no imports.
 */

export type ActivityLevel = "decision" | "outcome" | "info";

interface ActivityLevelInput {
  type: string;
  actor?: string;
  /** The level stored on the entry, when there is one. */
  level?: ActivityLevel;
}

export function deriveActivityLevel(entry: ActivityLevelInput): ActivityLevel {
  // Use persisted level if available
  if (entry.level) return entry.level;

  const { type, actor } = entry;

  // Process telemetry types are always info
  if (
    type === "receipt_search" ||
    type === "file_matching" ||
    type === "partner_matching" ||
    type === "company_check"
  ) {
    return "info";
  }

  // category_matched is always an automation outcome
  if (type === "category_matched") {
    return "outcome";
  }

  // Removal types are always user decisions
  if (type === "partner_removed" || type === "file_disconnected" || type === "category_removed") {
    return "decision";
  }

  // Assignment types: decision if manual/suggestion, outcome if auto/ai
  if (actor === "auto" || actor === "ai") {
    return "outcome";
  }

  return "decision";
}
