/**
 * The No-document Category templates a User's categories are seeded from. One copy
 * for both sides: the server seeds from it (categories.ts) and the frontend reads it
 * as `@/lib/data/no-receipt-category-templates`. Keep it browser-safe: type-only
 * imports, nothing from the server SDKs.
 */
import type { NoReceiptCategoryId } from "../utils/category-matcher";

/** The same shape as `NoReceiptCategoryTemplate` in the frontend's types. */
export interface NoReceiptCategoryTemplate {
  id: NoReceiptCategoryId;
  name: string;
  description: string;
  helperText: string;
  /**
   * Never applied by automation, only suggested, and a User's assignment does
   * not teach it the Partner: each Transaction is the User's own call (#883).
   */
  requiresConfirmation?: boolean;
  /** UVA treatment; copied onto a User's category when it is seeded. */
  vatTreatment?: "exempt-class" | "documented-elsewhere" | "needs-receipt";
  /** Money in only ("in"); left out, the category fits either direction. */
  direction?: "in";
}

/**
 * Predefined no-receipt category templates.
 * These are used to initialize user-specific categories.
 */
export const NO_RECEIPT_CATEGORY_TEMPLATES: NoReceiptCategoryTemplate[] = [
  {
    id: "bank-fees",
    name: "Bank & Payment Fees",
    description: "Fees charged by banks, payment processors, or financial services",
    helperText: "e.g., Account maintenance fees, transfer fees, card fees, FX fees, PSP fee portions (Stripe, PayPal)",
    vatTreatment: "exempt-class",
  },
  {
    id: "interest",
    name: "Interest",
    description: "Interest charged or paid by banks and financial institutions",
    helperText: "e.g., Loan interest, overdraft interest, credit interest, savings interest",
    vatTreatment: "exempt-class",
  },
  {
    id: "bank-rewards",
    name: "Bank Rewards & Credits",
    description: "Interest-like bonuses paid by the bank itself (§ 6 (1) 8 UStG)",
    helperText: "Only for interest-like bonuses the bank pays on your account (e.g., welcome or loyalty interest bonuses). Cashback and referral bonuses do NOT belong here and still need a document.",
    vatTreatment: "exempt-class",
  },
  {
    // Business income that pays for no supply, so it is not taxable turnover
    // and reaches no Kennzahl (#883). Unlike Private, it stays in the books.
    id: "compensation-grants",
    name: "Compensation & Grants (no VAT)",
    description: "Business income that pays for no goods or service: compensation, damages, public grants with no service in return",
    helperText: "e.g., EU flight delay compensation, insurance payouts, damages, public grants with no service in return (öffentliche Förderungen ohne Gegenleistung). Not for payments for goods or services you sold, nor for a grant or subsidy tied to a service you provide.",
    vatTreatment: "exempt-class",
    direction: "in",
    // A Partner that once paid compensation also pays for services: its next
    // money-in line is revenue until the User says otherwise.
    requiresConfirmation: true,
  },
  {
    id: "internal-transfers",
    name: "Internal Transfers",
    description: "Money transfers between your own accounts",
    helperText: "e.g., Account-to-account transfers, wallet movements, clearing & timing differences",
    vatTreatment: "documented-elsewhere",
  },
  {
    id: "payment-provider-settlements",
    name: "Payment Provider Settlements",
    description: "Automated payouts and fee settlements from payment providers",
    helperText: "e.g., Stripe payouts, PayPal withdrawals, Adyen settlements (net payouts minus fees)",
    vatTreatment: "documented-elsewhere",
  },
  {
    id: "taxes-government",
    name: "Taxes & Government Payments",
    description: "Tax payments and fees to public authorities",
    helperText: "e.g., VAT payments, corporate tax, payroll taxes, social security contributions, late fees",
    vatTreatment: "exempt-class",
  },
  {
    id: "payroll",
    name: "Payroll Payments",
    description: "Salary payments and employment-related contributions",
    helperText: "e.g., Net salaries, employer contributions, payroll taxes (documented through payroll records)",
    vatTreatment: "exempt-class",
  },
  {
    id: "private-personal",
    name: "Private or Personal Spending",
    description: "Personal expenses paid with the business account",
    helperText: "Not a business expense - will be settled privately (shareholder/employee clearing account)",
    vatTreatment: "documented-elsewhere",
  },
  {
    id: "zero-value",
    name: "Zero-Value Transactions",
    description: "Transactions with no financial impact",
    helperText: "e.g., Authorizations, reversals, technical corrections, zero-amount entries",
    vatTreatment: "documented-elsewhere",
  },
  {
    id: "receipt-lost",
    name: "Receipt Lost",
    description: "Receipt was lost or unavailable - requires documentation",
    helperText: "Creates an Eigenbeleg (self-generated receipt). Should be exceptional.",
    vatTreatment: "needs-receipt",
    requiresConfirmation: true,
  },
];

/**
 * Get a category template by its ID
 */
export function getCategoryTemplate(
  templateId: string
): NoReceiptCategoryTemplate | undefined {
  return NO_RECEIPT_CATEGORY_TEMPLATES.find((t) => t.id === templateId);
}

/**
 * Whether a category made from this template may be given a Transaction of
 * this amount: a money-in-only template takes positive amounts only. An
 * unknown template fits either direction.
 */
export function templateFitsAmount(templateId: unknown, amount: unknown): boolean {
  const template = typeof templateId === "string" ? getCategoryTemplate(templateId) : undefined;
  if (template?.direction !== "in") return true;
  return typeof amount === "number" && amount > 0;
}

/**
 * Whether a category made from this template is the User's call on every
 * Transaction: automation only suggests it and an assignment teaches nothing.
 */
export function templateRequiresConfirmation(templateId: unknown): boolean {
  return typeof templateId === "string" && getCategoryTemplate(templateId)?.requiresConfirmation === true;
}

/**
 * Get all category templates
 */
export function getAllCategoryTemplates(): NoReceiptCategoryTemplate[] {
  return NO_RECEIPT_CATEGORY_TEMPLATES;
}
