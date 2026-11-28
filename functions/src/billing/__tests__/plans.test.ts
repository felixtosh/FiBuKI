/**
 * The plan table has one copy (#689): `billing/plans.ts`. The server-side
 * billing config hands out that same table, it does not define a second one
 * (the frontend's `types/billing.ts` re-exports it the same way).
 *
 *   npx vitest run src/billing/__tests__/plans.test.ts --pool=forks --maxWorkers=1
 */

import { describe, it, expect } from "vitest";
import * as plans from "../plans";
import * as config from "../config";

describe("the plan table", () => {
  it("is the same object in the billing config", () => {
    expect(config.PLANS).toBe(plans.PLANS);
  });

  it("carries its constants and the legacy mapping into the billing config", () => {
    expect(config.USER_TOKEN_RATE_PER_100K_EUR).toBe(plans.USER_TOKEN_RATE_PER_100K_EUR);
    expect(config.TRIAL_DURATION_DAYS).toBe(plans.TRIAL_DURATION_DAYS);
    expect(config.TRIAL_TRANSACTION_LIMIT).toBe(plans.TRIAL_TRANSACTION_LIMIT);
    expect(config.mapLegacyPlan).toBe(plans.mapLegacyPlan);
  });

  it("maps the legacy plans to their successors", () => {
    expect(plans.mapLegacyPlan("starter")).toBe("data");
    expect(plans.mapLegacyPlan("business")).toBe("smart");
    expect(plans.mapLegacyPlan("pro")).toBe("pro");
  });
});
