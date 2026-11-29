import type { StructuralTimestamp as Timestamp } from "../utils/structuralTimestamp";

/**
 * The Invoice types and the invoice money math. One copy (#690): the frontend
 * re-exports this module (`types/invoice.ts`), so the stored PDF, the in-app
 * preview and the public view compute the same totals. Browser-safe: type-only
 * imports. `Timestamp` here is the structural type both SDKs' `Timestamp`
 * satisfy, so neither side converts anything.
 */

export type InvoiceStatus = "draft" | "issued" | "sent" | "paid" | "cancelled";

/** A postal address as an Invoice freezes it; the shape of a Partner's address. */
export interface InvoicePartnerAddress {
  street?: string;
  city?: string;
  postalCode?: string;
  /** ISO 3166-1 alpha-2 country code */
  country: string;
}

export interface InvoiceLineItem {
  id: string;
  description: string;
  quantity: number;
  unitPrice: number;
  vatRate: number;
}

export interface InvoiceIssuerSnapshot {
  entityId: string;
  name: string;
  vatId?: string;
  address?: InvoicePartnerAddress;
  iban: string;
  bic?: string;
}

export interface InvoiceRecipientSnapshot {
  partnerId: string;
  partnerType: "user" | "global";
  name: string;
  vatId?: string;
  address?: InvoicePartnerAddress;
}

/**
 * What an Invoice Correction (Rechnungskorrektur) corrects: the original
 * Invoice, frozen at Cancel so the correction's document can print the
 * reference without reading the original again.
 */
export interface InvoiceCorrectionRef {
  invoiceId: string;
  number: string;
  issueDate: Timestamp;
}

export interface Invoice {
  id: string;
  userId: string;

  number: string;
  status: InvoiceStatus;

  /**
   * Optional short user-defined prefix used to compose the display name, e.g.
   * "INV" -> "INV-2026-0007". When absent, the composed name falls back to a
   * 3-letter uppercase abbreviation of the recipient's name.
   */
  namePrefix?: string;
  /**
   * The integer sequence number for this invoice within its
   * (year, namePrefix) bucket. Persisted from draft time so the user can see
   * and edit the upcoming number. Zero-padded to 4 digits at display time.
   */
  numberSeq?: number;

  issuer: InvoiceIssuerSnapshot;
  recipient: InvoiceRecipientSnapshot;

  issueDate: Timestamp;
  paymentTerms: string;
  dueDate: Timestamp;

  lineItems: InvoiceLineItem[];
  notes?: string;
  currency: string;
  /**
   * "Service, place of supply abroad (§ 3a Abs 6)" (#565): every line at 0%,
   * the reverse-charge or not-taxable note printed, and the kind recorded on
   * the Invoice's File for the UVA.
   */
  supplyAbroad?: boolean;

  subtotal: number;
  vatAmount: number;
  total: number;

  fileId?: string;
  shareToken?: string;
  shareTokenCreatedAt?: Timestamp;

  issuedAt?: Timestamp;
  sentAt?: Timestamp;
  sentVia?: "gmail_draft" | "gmail_sent" | "manual";
  paidByTransactionId?: string;
  paidAt?: Timestamp;
  cancelledAt?: Timestamp;
  /** Set on an Invoice Correction: the Invoice it cancels (#133). */
  correctsInvoice?: InvoiceCorrectionRef;
  /** Set on a cancelled Invoice: the Invoice Correction that cancels it (#133). */
  correctedByInvoiceId?: string;

  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface InvoiceShare {
  token: string;
  invoiceId: string;
  userId: string;
  createdAt: Timestamp;
  revokedAt?: Timestamp;
  accessCount: number;
  lastAccessedAt?: Timestamp;
}

export const DEFAULT_PAYMENT_TERMS = "Zahlbar innerhalb von 14 Tagen";
export const DEFAULT_CURRENCY = "EUR";
export const DEFAULT_VAT_RATE = 20;

export function computeLineItemTotals(item: InvoiceLineItem): {
  netCents: number;
  vatCents: number;
  grossCents: number;
} {
  // Half away from zero, so a negated line (an Invoice Correction) rounds to
  // exactly the negative of the line it reverses.
  const round = (x: number) => Math.sign(x) * Math.round(Math.abs(x));
  const netCents = round(item.quantity * item.unitPrice);
  const vatCents = round((netCents * item.vatRate) / 100);
  return { netCents, vatCents, grossCents: netCents + vatCents };
}

export function computeInvoiceTotals(lineItems: InvoiceLineItem[]): {
  subtotal: number;
  vatAmount: number;
  total: number;
} {
  let subtotal = 0;
  let vatAmount = 0;
  for (const item of lineItems) {
    const { netCents, vatCents } = computeLineItemTotals(item);
    subtotal += netCents;
    vatAmount += vatCents;
  }
  return { subtotal, vatAmount, total: subtotal + vatAmount };
}

/**
 * Build a 3-letter uppercase abbreviation from a recipient name. Strips
 * non-letter characters (so "P.H. Häusler" -> "PHH") and pads with "X" if the
 * name is shorter than 3 alphabetic characters.
 */
export function partnerAbbrev(name?: string): string {
  if (!name) return "XXX";
  const letters = name.replace(/[^A-Za-zÄÖÜäöüß]/g, "");
  const upper = letters.toUpperCase();
  if (upper.length === 0) return "XXX";
  return upper.slice(0, 3).padEnd(3, "X");
}

/**
 * Compose the human-readable invoice name from its parts. The shape is:
 *   {namePrefix || partnerAbbrev(recipient)}-{year}-{padded numberSeq}
 *
 * Falls back to "(Entwurf)" when there's no year or sequence yet.
 */
export function composeInvoiceName(parts: {
  namePrefix?: string;
  recipientName?: string;
  year?: number;
  numberSeq?: number;
}): string {
  const seq = parts.numberSeq;
  const year = parts.year;
  if (!year || !seq || seq < 1) return "(Entwurf)";
  const prefix = parts.namePrefix?.trim() || partnerAbbrev(parts.recipientName);
  return `${prefix}-${year}-${String(seq).padStart(4, "0")}`;
}

export function parsePaymentTermsToDays(terms: string): number {
  const match = terms.match(/(\d+)\s*day/i);
  if (match) return parseInt(match[1], 10);
  const matchDe = terms.match(/(\d+)\s*tag/i);
  if (matchDe) return parseInt(matchDe[1], 10);
  return 14;
}
