import type { Timestamp } from "firebase/firestore";
import type {
  PlanId,
  BillingPeriod,
  StripeSubscriptionStatus,
} from "@/functions/src/billing/plans";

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
} from "@/functions/src/billing/plans";
export {
  PLANS,
  USER_TOKEN_RATE_PER_100K_EUR,
  TRIAL_DURATION_DAYS,
  TRIAL_TRANSACTION_LIMIT,
  mapLegacyPlan,
} from "@/functions/src/billing/plans";

// The plans (ids, feature flags, limits, the plan table) have one copy, in the
// backend module above (#689). This file keeps what only the frontend reads.

// =============================================================================
// Subscription Document (Firestore: subscriptions/{userId})
// =============================================================================

export interface Subscription {
  userId: string;
  // Stripe
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  stripeSubscriptionStatus: StripeSubscriptionStatus;
  // Plan
  plan: PlanId;
  billingPeriod: BillingPeriod;
  currentPeriodStart: Timestamp;
  currentPeriodEnd: Timestamp;
  cancelAtPeriodEnd: boolean;
  // AI Budget (current billing period)
  aiFairUseLimitEur: number;
  aiUsageCurrentPeriodEur: number;
  aiCreditsEur: number;
  aiOverageCapEur: number;
  aiOverageCurrentPeriodEur: number;
  aiPaused: boolean;
  // Warning flags (reset each period)
  aiWarning90Sent: boolean;
  aiWarning100Sent: boolean;
  // Transaction count (calendar month)
  transactionCountCurrentMonth: number;
  transactionCountMonth: string; // "YYYY-MM"
  // Addons
  addons?: {
    investments?: {
      active: boolean;
      stripeSubscriptionItemId?: string;
      activatedAt?: Timestamp;
    };
    bmdExport?: {
      active: boolean;
      stripeSubscriptionItemId?: string;
      activatedAt?: Timestamp;
    };
    prioritySupport?: {
      active: boolean;
      stripeSubscriptionItemId?: string;
      activatedAt?: Timestamp;
    };
  };
  // Trial
  trialTier?: PlanId | null;
  trialStartedAt?: Timestamp | null;
  trialTransactionCount?: number;
  trialExpired?: boolean;
  // Migration
  grandfatheredUntil?: Timestamp | null;
  // Automation mode
  automationMode?: "active" | "passive";
  // Referral
  referredBy?: string;
  // Email preferences
  digestEnabled?: boolean;
  budgetWarningsEnabled?: boolean;
  // Admin overrides
  adminOverride?: "free_plan" | "plan_tester" | null;
  adminOverrideSetBy?: string | null;
  adminOverrideSetAt?: Timestamp | null;
  // Timestamps
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

// =============================================================================
// Callable Request/Response Types
// =============================================================================

export interface CreateCheckoutSessionRequest {
  plan: PlanId;
  billingPeriod: BillingPeriod;
  successUrl: string;
  cancelUrl: string;
}

export interface CreateCheckoutSessionResponse {
  checkoutUrl: string;
}

export interface CreatePortalSessionRequest {
  returnUrl: string;
}

export interface CreatePortalSessionResponse {
  portalUrl: string;
}

export interface AddAICreditsRequest {
  amountEur: number;
  successUrl: string;
  cancelUrl: string;
}

export interface AddAICreditsResponse {
  checkoutUrl: string;
}

export interface UpdateOverageSettingsRequest {
  overageCapEur: number;
}

export interface UpdateOverageSettingsResponse {
  success: boolean;
  aiPaused: boolean;
}

export interface SwitchPlanRequest {
  plan: PlanId;
}

export interface SwitchPlanResponse {
  success: boolean;
}

// =============================================================================
// Feature Helpers
// =============================================================================

// `hasFeature` has one copy, server and browser (#843): billing/plans.ts. The
// plan the browser passes is its subscription document's, which the server
// re-points at the self-host plan lever (FIBUKI_PLAN) on a User's first verified
// request per process. A later write to the stored plan (an admin override,
// switchPlan) leaves browser and server apart until the next restart.
export { hasFeature } from "@/functions/src/billing/plans";
