/**
 * The activity level of an automation history entry: the one rule (#689, #844).
 *
 * The backend writers store it on every entry (`activityEntry` in
 * utils/activity.ts calls it), and the activity log in the UI calls it for
 * entries stored without a `level` (`types/transaction.ts` re-exports it).
 * Browser-safe: no imports.
 *
 * Until #844 the writers used a second rule, `activityLevelFor`. It read
 * telemetry and a matched category by the actor, where this one reads them as
 * info and an outcome; this one read suggestions by the actor and every
 * removal as a decision, where that one read suggestions as info and a
 * removal by the actor. The fold keeps info for telemetry and suggestions, an
 * outcome for a matched category, and the actor for a removal.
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

  // Suggestions are info, whoever made them
  if (type.endsWith("_suggested") || type === "suggestions_updated") {
    return "info";
  }

  // category_matched is always an automation outcome
  if (type === "category_matched") {
    return "outcome";
  }

  // Anything else, a removal included: an outcome if an algorithm or AI did it,
  // a decision if a person did (manual, or a suggestion they accepted)
  if (actor === "auto" || actor === "ai") {
    return "outcome";
  }

  return "decision";
}
