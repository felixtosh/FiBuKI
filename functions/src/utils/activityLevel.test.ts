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

  it("reads a removal as a decision, even an automatic one", () => {
    for (const type of ["partner_removed", "file_disconnected", "category_removed"]) {
      expect(deriveActivityLevel({ type, actor: "auto" })).toBe("decision");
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
