import type { InvoiceLineItem } from "@/functions/src/invoicing/types";

/** The Invoice types and the invoice money math: one copy, in the backend module (#690). */
export type {
  InvoiceStatus,
  InvoiceLineItem,
  InvoiceIssuerSnapshot,
  InvoiceRecipientSnapshot,
  InvoiceCorrectionRef,
  Invoice,
  InvoiceShare,
} from "@/functions/src/invoicing/types";
export {
  DEFAULT_PAYMENT_TERMS,
  DEFAULT_CURRENCY,
  DEFAULT_VAT_RATE,
  computeLineItemTotals,
  computeInvoiceTotals,
  partnerAbbrev,
  composeInvoiceName,
  parsePaymentTermsToDays,
} from "@/functions/src/invoicing/types";

/** What the invoice form holds while the User edits; only the frontend reads it. */
export interface InvoiceFormData {
  partnerId: string;
  partnerType: "user" | "global";
  issuerEntityId: string;
  issuerIban: string;
  issueDate: Date;
  paymentTerms: string;
  dueDate?: Date;
  lineItems: Array<Omit<InvoiceLineItem, "id"> & { id?: string }>;
  notes?: string;
  currency?: string;
}
