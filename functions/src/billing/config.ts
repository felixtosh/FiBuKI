/**
 * Server-side billing config.
 * Contains the Stripe mapping and the server-side plan helpers.
 *
 * The plans themselves (ids, feature flags, limits, the plan table) live in
 * `./plans`, the one copy the frontend imports too (#689); they are re-exported
 * here so backend code keeps one import.
 */

import { envPlanOverride } from "./planSource";
import { PLANS, TRIAL_DURATION_DAYS, TRIAL_TRANSACTION_LIMIT } from "./plans";
import type { PlanId, PlanFeatureKey, BillingPeriod } from "./plans";

export type {
  PlanId,
  BillingPeriod,
  StripeSubscriptionStatus,
  PlanFeatures,
  PlanFeatureKey,
  RateLimitConfig,
  PlanConfig,
  AIBudgetCheckResult,
  TransactionQuotaResult,
} from "./plans";
export {
  PLANS,
  USER_TOKEN_RATE_PER_100K_EUR,
  TRIAL_DURATION_DAYS,
  TRIAL_TRANSACTION_LIMIT,
  mapLegacyPlan,
} from "./plans";

export type AdminOverride = "free_plan" | "plan_tester" | null;
export type AutomationMode = "active" | "passive";

// Referral coupon ID in Stripe
export const REFERRAL_COUPON_ID = "referral_20_off_yearly";

// =============================================================================
// Stripe Price ID Mapping
//
// Mode is auto-detected from the Stripe secret key prefix:
//   sk_test_... → test prices, sk_live_... → live prices
// No env vars needed — just switch the STRIPE_SECRET_KEY secret.
// =============================================================================

type StripePriceMap = Record<PlanId, Record<BillingPeriod, string | null>>;

const STRIPE_PRICES_TEST: StripePriceMap = {
  free: { monthly: null, yearly: null },
  data: {
    monthly: "price_1TEIi9K7O16U1uWZu4HCSsgl",
    yearly: "price_1TEIiAK7O16U1uWZfKvaUJH1",
  },
  smart: {
    monthly: "price_1TEIiAK7O16U1uWZrcCVnoIy",
    yearly: "price_1TEIiAK7O16U1uWZiN0wrRCk",
  },
  pro: {
    monthly: "price_1TEIiBK7O16U1uWZjmyZysRt",
    yearly: "price_1TEIiBK7O16U1uWZV2eLJCi3",
  },
  // Legacy (still active for existing subscribers)
  starter: { monthly: null, yearly: null },
  business: { monthly: null, yearly: null },
};

const STRIPE_PRICES_LIVE: StripePriceMap = {
  free: { monthly: null, yearly: null },
  data: {
    monthly: "price_1TEV7ZKIIWnfuvheGdeDxixu",
    yearly: "price_1TEV7aKIIWnfuvheELsdsK64",
  },
  smart: {
    monthly: "price_1TEV7cKIIWnfuvhesSp2LXEZ",
    yearly: "price_1TEV7fKIIWnfuvheBtjmhPmF",
  },
  pro: {
    monthly: "price_1TEV7gKIIWnfuvhewA61dSJA",
    yearly: "price_1TEV7jKIIWnfuvheFP7GNUuN",
  },
  starter: { monthly: null, yearly: null },
  business: { monthly: null, yearly: null },
};

const STRIPE_PRODUCTS_TEST = {
  data: "prod_UCi8a8Wh6qdOR2",
  smart: "prod_UCi8uhdzcnNxZD",
  pro: "prod_UCi8cMYKTlV5gv",
  aiCredits: "prod_UCi8e3CSqpERqE",
  // Legacy
  starter: null as string | null,
  business: null as string | null,
};

const STRIPE_PRODUCTS_LIVE = {
  data: "prod_UCux1WumJFI9g5",
  smart: "prod_UCuxdYEQrRq9wH",
  pro: "prod_UCuxQcDZVBESKV",
  aiCredits: "prod_UCux5Pqor3STZT",
  starter: null as string | null,
  business: null as string | null,
};

/** Detect Stripe mode from the secret key prefix. */
export function getStripeMode(secretKey: string): "test" | "live" {
  return secretKey.startsWith("sk_test_") ? "test" : "live";
}

/** Get price IDs for the current Stripe mode. */
export function getStripePrices(secretKey: string): StripePriceMap {
  return getStripeMode(secretKey) === "test" ? STRIPE_PRICES_TEST : STRIPE_PRICES_LIVE;
}

/** Get product IDs for the current Stripe mode. */
export function getStripeProducts(secretKey: string) {
  return getStripeMode(secretKey) === "test" ? STRIPE_PRODUCTS_TEST : STRIPE_PRODUCTS_LIVE;
}

// Legacy export for backward compat (tests, etc.) — defaults to test
export const STRIPE_PRICE_IDS = STRIPE_PRICES_TEST;

// =============================================================================
// Feature Helpers
// =============================================================================

/**
 * The effective plan for a user, given what their subscription document says.
 *
 * The environment may override the stored plan: on the self-host build the
 * planSource module is swapped for selfhost/plan-source-shim.ts, where
 * FIBUKI_PLAN (default: the full plan) decides - #159. On the Firebase build
 * and the cloud tier the override is always null and the stored plan rules.
 */
export function resolvePlanId(storedPlan?: PlanId | null): PlanId {
  return envPlanOverride() ?? storedPlan ?? "free";
}

/**
 * Check if a plan has a specific feature.
 * For legacy starter plans with grandfathering, checks the grandfatheredUntil date.
 * Accepts optional addons to check addon-based feature access.
 * The env plan lever (see resolvePlanId) outranks the planId argument.
 */
export function hasFeature(
  planId: PlanId,
  feature: PlanFeatureKey,
  grandfatheredUntil?: Date | null,
  addons?: { bmdExport?: { active?: boolean } } | null
): boolean {
  planId = resolvePlanId(planId);
  const plan = PLANS[planId];
  if (!plan) return false;

  // Check addon-based feature access
  if (feature === "bmdExport" && addons?.bmdExport?.active) {
    return true;
  }

  // Legacy starter users get AI features during grandfathering period
  if (planId === "starter" && grandfatheredUntil) {
    if (new Date() < grandfatheredUntil) {
      return PLANS.smart.planFeatures[feature];
    }
  }

  return plan.planFeatures[feature];
}

/**
 * Check trial status from subscription data.
 */
export function getTrialStatus(sub: {
  trialStartedAt?: { toDate?: () => Date } | null;
  trialTransactionCount?: number;
  trialExpired?: boolean;
}): {
  isOnTrial: boolean;
  trialDaysRemaining: number;
  trialTransactionsRemaining: number;
  trialExpired: boolean;
} {
  if (sub.trialExpired) {
    return { isOnTrial: false, trialDaysRemaining: 0, trialTransactionsRemaining: 0, trialExpired: true };
  }

  if (!sub.trialStartedAt) {
    return { isOnTrial: false, trialDaysRemaining: 0, trialTransactionsRemaining: 0, trialExpired: false };
  }

  const startDate = sub.trialStartedAt.toDate ? sub.trialStartedAt.toDate() : new Date(sub.trialStartedAt as unknown as string);
  const now = new Date();
  const daysSinceStart = Math.floor((now.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24));
  const daysRemaining = Math.max(0, TRIAL_DURATION_DAYS - daysSinceStart);
  const txCount = sub.trialTransactionCount ?? 0;
  const txRemaining = Math.max(0, TRIAL_TRANSACTION_LIMIT - txCount);

  const expired = daysRemaining <= 0 || txRemaining <= 0;

  return {
    isOnTrial: !expired,
    trialDaysRemaining: daysRemaining,
    trialTransactionsRemaining: txRemaining,
    trialExpired: expired,
  };
}

/**
 * Create a default subscription doc for a new/free user.
 */
export function createDefaultSubscriptionData(userId: string) {
  const plan = PLANS.free;
  const now = new Date();
  const periodEnd = new Date(now);
  periodEnd.setUTCMonth(periodEnd.getUTCMonth() + 1);
  const yearMonth = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;

  return {
    userId,
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    stripeSubscriptionStatus: "none" as const,
    plan: "free" as const,
    billingPeriod: "monthly" as const,
    currentPeriodStart: now,
    currentPeriodEnd: periodEnd,
    cancelAtPeriodEnd: false,
    aiFairUseLimitEur: plan.aiFairUseLimitEur,
    aiUsageCurrentPeriodEur: 0,
    aiCreditsEur: 0,
    aiOverageCapEur: 0,
    aiOverageCurrentPeriodEur: 0,
    aiPaused: false,
    aiWarning90Sent: false,
    aiWarning100Sent: false,
    transactionCountCurrentMonth: 0,
    transactionCountMonth: yearMonth,
    createdAt: now,
    updatedAt: now,
  };
}
