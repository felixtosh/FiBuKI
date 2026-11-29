/**
 * The activity level rule, the one copy the backend writers and the activity
 * log in the UI both use (#689).
 *
 *   npx vitest run src/utils/activityLevel.test.ts --pool=forks --maxWorkers=1
 */

import { describe, it, expect } from "vitest";
import { deriveActivityLevel } from "./activityLevel";

describe("deriveActivityLevel", () => {
  it("returns a stored level as it is", () => {
    expect(deriveActivityLevel({ type: "receipt_search", actor: "auto", level: "decision" })).toBe("decision");
    expect(deriveActivityLevel({ type: "partner_removed", level: "info" })).toBe("info");
  });

  it("reads process telemetry as info, whoever ran it", () => {
    for (const type of ["receipt_search", "file_matching", "partner_matching", "company_check"]) {
      expect(deriveActivityLevel({ type, actor: "manual" })).toBe("info");
    }
  });

  it("reads a matched category as an outcome", () => {
    expect(deriveActivityLevel({ type: "category_matched", actor: "manual" })).toBe("outcome");
  });

  it("reads a removal by its actor, like an assignment (#844)", () => {
    for (const type of ["partner_removed", "file_disconnected", "category_removed"]) {
      expect(deriveActivityLevel({ type, actor: "manual" })).toBe("decision");
      expect(deriveActivityLevel({ type, actor: "auto" })).toBe("outcome");
    }
  });

  it("reads an assignment by its actor", () => {
    expect(deriveActivityLevel({ type: "partner_assigned", actor: "auto" })).toBe("outcome");
    expect(deriveActivityLevel({ type: "file_connected", actor: "ai" })).toBe("outcome");
    expect(deriveActivityLevel({ type: "partner_assigned", actor: "manual" })).toBe("decision");
    expect(deriveActivityLevel({ type: "file_connected", actor: "suggestion" })).toBe("decision");
    expect(deriveActivityLevel({ type: "file_connected" })).toBe("decision");
  });
});

/**
 * #844: the backend writers had a second rule, `activityLevelFor` in
 * utils/activity.ts, stored on every entry `activityEntry` builds. The two
 * answered differently for the inputs below; one rule is kept, and the entry
 * a writer stores carries the same level the activity log derives.
 */
describe("one activity level rule (#844)", () => {
  type Case = [string, { type: string; actor?: "auto" | "ai" | "manual" }, "decision" | "outcome" | "info"];
  const formerlyDiffering: Case[] = [
    // activityLevelFor read telemetry by its actor; telemetry is info.
    ["telemetry run by an algorithm", { type: "receipt_search", actor: "auto" }, "info"],
    ["telemetry without an actor", { type: "company_check" }, "info"],
    // deriveActivityLevel read a suggestion by its actor; a suggestion is info.
    ["an automatic suggestion", { type: "partner_suggested", actor: "auto" }, "info"],
    ["a suggestion by the assistant", { type: "category_suggested", actor: "ai" }, "info"],
    ["updated suggestions", { type: "suggestions_updated", actor: "auto" }, "info"],
    // activityLevelFor read a matched category by its actor; it is an automation outcome.
    ["a matched category without an actor", { type: "category_matched" }, "outcome"],
    // deriveActivityLevel called every removal a decision; one an algorithm or the assistant made is an outcome.
    ["a removal by an algorithm", { type: "partner_removed", actor: "auto" }, "outcome"],
    ["a removal by the assistant", { type: "category_removed", actor: "ai" }, "outcome"],
    ["a disconnect by an algorithm", { type: "file_disconnected", actor: "auto" }, "outcome"],
  ];

  for (const [name, input, level] of formerlyDiffering) {
    it(`reads ${name} as ${level}`, () => {
      expect(deriveActivityLevel(input)).toBe(level);
    });
  }

  it("is the rule the writers store: activityEntry carries the same level", async () => {
    const activity = await import("./activity");
    expect("activityLevelFor" in activity).toBe(false);
    for (const [, input] of formerlyDiffering) {
      if (!input.actor) continue; // activityEntry always has an actor
      const entry = activity.activityEntry({ type: input.type, actor: input.actor, summary: "s" });
      expect(entry.level).toBe(deriveActivityLevel(input));
    }
  });

  it("still reads a removal by the User as a decision", () => {
    expect(deriveActivityLevel({ type: "partner_removed", actor: "manual" })).toBe("decision");
  });
});
