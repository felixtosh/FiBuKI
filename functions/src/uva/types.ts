/**
 * UVA calculation — pure data contracts (fork #64).
 *
 * Plain data in, report out. No Firestore types on this surface: the
 * two-container split means firebase/firestore (web) and firebase-admin
 * (api) types must never mix, so callers adapt their records to these
 * shapes before calling calculateUva.
 *
 * Spec: homelab work/finance/SPEC-uva-calculation.md (approved 2026-08-16).
 * All amounts are integer cents. All dates are ISO YYYY-MM-DD strings
 * denoting the Europe/Vienna calendar day of the bank movement (R3:
 * Ist-Besteuerung — the payment date decides the period).
 */

import type { EcbRateTable } from "../fx/ecbRates";

export interface UvaPeriod {
  year: number;
  /** 1-12 for monthly, 1-4 for quarterly */
  period: number;
  type: "monthly" | "quarterly";
}

/** One extracted line item, adapted from ExtractedLineItem. */
export interface UvaLineItem {
  description?: string | null;
  /** VAT rate (0-100), null when unknown */
  vatPercent: number | null;
  /** VAT amount in cents */
  vatAmount: number;
  /** Line amount in cents (gross) */
  amount: number;
}

/** A connected file, adapted from the files collection record. */
export interface UvaFile {
  id: string;
  /**
   * Document currency (extractedCurrency), ISO code; null/undefined = EUR.
   * A file whose currency differs from the transaction's is converted before
   * derivation — at the ECB rate published for the payment date where one is
   * available (#92), otherwise at the effective rate actually paid
   * (bank / totalGross) — and only when the effective rate is a plausible FX
   * rate for the pair (fork #87).
   */
  currency?: string | null;
  /** Document total in cents (extractedAmount) */
  totalGross?: number | null;
  /**
   * Freiwilliges Trinkgeld (extractedTipAmount), cents (#172) — printed on
   * the document, or set by hand where the document prints none (#217).
   * Outside the scope of VAT — 0 net, 0 VAT — so it never becomes a rate
   * group and never reaches a Kennzahl. Read in exactly one place: the R6
   * reconcile, where the bank line was charged `totalGross + tipAmount`.
   */
  tipAmount?: number | null;
  /** Top-level extracted VAT amount in cents (extractedVatAmount) */
  vatAmount?: number | null;
  /** Top-level extracted VAT rate (extractedVatPercent) */
  vatPercent?: number | null;
  /** Surviving extracted line items (extractedLineItems) */
  lineItems?: UvaLineItem[] | null;
  /**
   * The document's own printed per-rate VAT summary block
   * (extractedRateGroups), validated on ingest (spec §6 item 3). When
   * present it outranks the line items: one transcribed subtotal per rate
   * beats a sum of N itemised rows, and §11 makes it sufficient alone.
   */
  rateGroups?: RateGroup[] | null;
  /**
   * Set by the extraction fix (spec §6) when line items failed document-total
   * reconciliation. Such a file is never trusted for LINE-ITEM derivation —
   * absent a printed rate-group block, the transaction goes to the review
   * bucket as amount-mismatch.
   */
  lineItemsUnreconciled?: boolean;
  /**
   * Spec §6 item 2: the rates whose printed group the line items failed to
   * reproduce, when the damage could be localised. Informational here —
   * derivation prefers `rateGroups` outright — but it is what tells a human
   * which line to repair.
   */
  lineItemsUnreconciledRates?: number[] | null;
  /** Supplier VAT ID (extractedIssuer.vatId ?? extractedVatId), e.g. ATU…, DE… */
  supplierVatId?: string | null;
  /**
   * A human's standing decision that the VAT this document prints is not
   * deductible Vorsteuer (#203). Carries the REASON, never a bare boolean:
   * setting the rate to zero by hand produced the same figure and lost why,
   * leaving the record indistinguishable from a document that genuinely
   * printed 0%.
   */
  nonClaimableVatReason?: NonClaimableVatReason | null;
}

/**
 * Why a VAT-looking figure on a document is not deductible Vorsteuer (#203).
 * A closed set — an open note would not survive being read by a rule.
 *
 * The first four are a human's standing decision, set through
 * `mark_file_vat_not_claimable`. The last two are derived by a rule and are
 * deliberately not settable by hand: each says something about the document
 * itself, and the way to overrule one is to correct that fact rather than to
 * record a judgement about the VAT.
 *
 *  - insurance-tax    Versicherungssteuer. Insurance is VAT-exempt (§ 6 Abs 1
 *                     Z 9 lit. c UStG), so the 11% line on a policy is a
 *                     different tax that no § 12 deduction reaches.
 *  - levy             another public charge printed in the VAT column.
 *  - discount-to-zero a 100% discount leaves nothing due, so there is nothing
 *                     to deduct even though the document still prints a rate.
 *  - private          privately consumed, so no business deduction (§ 12
 *                     Abs 2 UStG).
 *  - foreign-recipient the document names a Leistungsempfänger who is not the
 *                     user (#229). § 11 is satisfied and § 12 still is not:
 *                     the supply was rendered to somebody else's Unternehmen,
 *                     so the deduction belongs to them.
 *  - not-an-invoice   the § 11 classifier ruled the document a Receipt or not
 *                     a financial document at all (#580). Only an invoice
 *                     carries Vorsteuer (§ 12 Abs 1 Z 1), so a VAT figure
 *                     printed on anything else is never claimed. `unknown`
 *                     is not this: the classifier could not judge, which is
 *                     no finding against the document.
 */
export type NonClaimableVatReason =
  | "insurance-tax"
  | "levy"
  | "discount-to-zero"
  | "private"
  | "foreign-recipient"
  | "not-an-invoice";

/** One document whose printed VAT the derivation refused to claim (#203). */
export interface NonClaimableVatEntry {
  transactionId: string;
  fileId: string;
  reason: NonClaimableVatReason;
  /** The VAT the document prints, kept out of Vorsteuer (cents). */
  excludedVat: number;
}

/** vatTreatment attribute on no-receipt categories (spec §3 step 0). */
export type VatTreatment =
  | "exempt-class"
  | "documented-elsewhere"
  | "needs-receipt";

/**
 * D3 foreign-regime classification, provided by the caller (heuristic or
 * manual override). The three regimes must never share a bucket:
 *  - service (any origin)      → reverse charge §19, KZ 057/066
 *  - goods + eu                → ig. Erwerb, KZ 070 + per-rate base + KZ 065
 *  - goods + third-country     → import, KZ 061/083 (needs documented EUSt)
 */
export interface UvaForeignRegime {
  kind: "service" | "goods";
  origin: "eu" | "third-country";
  basis: "heuristic" | "override";
  /**
   * service and goods/eu: the Austrian rate the supply would carry
   * domestically (default 20) — the self-assessment rate.
   * goods/third-country: ignored.
   */
  domesticRate?: number | null;
  /** goods/third-country only: Einfuhrumsatzsteuer actually paid, cents. */
  importVatPaid?: number | null;
  /**
   * goods/third-country only: how the EUSt was settled — "paid" (KZ 061,
   * default) or "deferred" via §26 Abs 3 Z 2 charge to the tax account
   * (KZ 083).
   */
  importVatScheme?: "paid" | "deferred" | null;
}

/**
 * What a 0% sale is (#565). Decides where its net lands, because a 0% rate
 * alone cannot: a B2B service supplied abroad (§ 3a Abs 6) is not taxable in
 * Austria and leaves the U30 entirely, while an export of goods (§ 7) is a
 * tax-free supply reported in KZ 011.
 *
 *  - service-eu      place of supply in another EU state; also due on the
 *                    Zusammenfassende Meldung
 *  - service-non-eu  place of supply outside the EU (GB and XI count here)
 *  - export-goods    Ausfuhrlieferung, KZ 011
 *  - undetermined    nothing says which; booked as KZ 011, as before #565,
 *                    and flagged so nothing silently leaves the form
 */
export type SaleSupplyKind = "service-eu" | "service-non-eu" | "export-goods";

/** The kinds a person can set on a Transaction (#565); the write paths validate against it. */
export const SALE_SUPPLY_KINDS: readonly SaleSupplyKind[] = [
  "service-eu",
  "service-non-eu",
  "export-goods",
];

/**
 * Where a sale's supply kind came from (#565), in precedence order: a
 * person's override on the Transaction, the setting on a FiBuKI Invoice, the
 * detection rule over a File that is not one.
 */
export type SaleSupplyBasis = "manual" | "invoice" | "detected";

/** A money-in Transaction's supply kind, as the adapter resolved it (#565). */
export interface UvaSaleSupply {
  kind: SaleSupplyKind | "undetermined";
  /** Null exactly when the kind is undetermined. */
  basis: SaleSupplyBasis | null;
  /** The customer's UID, when a document names one. */
  customerVatId?: string | null;
  /**
   * The day the service was performed, as the document dates it: the
   * invoice date. The Zusammenfassende Meldung is dated by the performance
   * of the service (Art 21 Abs 3 UStG), not by the payment, so this is the
   * one figure on this surface that is not the bank date.
   */
  serviceDate?: string | null;
}

/** Per-rate group: the atom of derivation (R4/R6). */
export interface RateGroup {
  /** VAT rate 0-100 */
  rate: number;
  /** Net amount, cents */
  net: number;
  /** VAT amount, cents */
  vat: number;
  /** Gross amount, cents */
  gross: number;
}

export interface UvaTransaction {
  id: string;
  /** Europe/Vienna calendar day of the bank movement, YYYY-MM-DD */
  date: string;
  /** Signed cents: negative = expense, positive = income */
  amount: number;
  /** Bank-line currency, ISO code; null/undefined = EUR. */
  currency?: string | null;
  partnerName?: string | null;
  /** Manual override lane (tx.vatRate) — spec §3 step 3. */
  vatRateOverride?: number | null;
  /** Assigned no-receipt category, with its vatTreatment when set. */
  noReceiptCategory?: {
    id: string;
    templateId?: string | null;
    vatTreatment?: VatTreatment | null;
  } | null;
  /** Connected files (already fetched by the caller). */
  files?: UvaFile[];
  /**
   * Income only: rate groups of the linked outgoing Fibuki invoice —
   * resolves output VAT before the defaulted-20 fallback fires.
   */
  invoiceRateGroups?: RateGroup[] | null;
  /** D3 classification; null/undefined = domestic. */
  foreignRegime?: UvaForeignRegime | null;
  /**
   * Income only: what the 0% part of this sale is (#565). Read only for a
   * 0% rate group; absent reads as undetermined.
   */
  saleSupply?: UvaSaleSupply | null;
  /**
   * Instalments: fraction of the connected file's total already claimed by
   * transactions in EARLIER periods (0-1). This period's claim is capped so
   * the file's cumulative claimed fraction never exceeds 1.
   */
  priorClaimedFraction?: number | null;
  /**
   * A live Accepted Partial Payment ruling (#554): a person ruled that this
   * tipped line's bank amount really is short of `document + tip` (a split
   * bill, an instalment). Derived by the adapter from the stored ruling and
   * the figures it was made over; a stale ruling reads as false. Without it a
   * tipped shortfall is `tip-partial-payment`, never a partial payment.
   */
  partialPaymentAccepted?: boolean;
  /**
   * This line moves money back for something already booked (#564,
   * ADR-0010): a supplier's refund of a purchase, or the User's refund to a
   * customer. Resolved by the period run from the correction link, never by
   * the calculation. Absent = an ordinary sale or purchase, decided by sign.
   */
  correction?: UvaCorrection | null;
}

/**
 * Which way a Transaction books (#564, ADR-0010). One function decides it
 * (`bookingSide`), and the UVA and the BMD Export both read that function: the
 * bank sign decides only when no File says otherwise.
 */
export type BookingSide = "sale" | "sale-correction" | "purchase" | "purchase-correction";

/** One rate of what an original claimed (purchase) or owed (sale), cents. */
export interface CorrectionRateGroup {
  rate: number;
  net: number;
  vat: number;
}

/** What the original File did, as the correction reverses it. */
export interface CorrectionOriginal {
  /** The File corrected. */
  fileId: string;
  /** The Transactions that paid it, through its File Connections. */
  paidByTransactionIds: string[];
  /** What paying it came to, cents (positive): the denominator of the fraction. */
  gross: number;
  /**
   * Per rate, what the original claimed as Vorsteuer (purchase) or owed as
   * output VAT (sale), cents (positive). Empty, or rate-0 only, when it
   * claimed nothing — and then the correction corrects nothing.
   */
  claimed: CorrectionRateGroup[];
}

/**
 * How the link to the original was found.
 *  - link                the File's stored correction link (auto, accepted, manual)
 *  - issued-correction   an Invoice Correction FiBuKI issued, which names its Invoice
 *  - connected-original  the original File itself sits on the refund line, already
 *                        connected to the Transaction that paid it (D9)
 */
export type CorrectionBasis = "link" | "issued-correction" | "connected-original";

/** The corrections settled with their original on one payment (#895). */
export interface SettledCorrection {
  /** What the corrections on the line take off the original, cents (positive). */
  correctionGross: number;
  /** The correction documents on the line. */
  correctionFileIds: string[];
}

export type UvaCorrection =
  | {
      status: "linked";
      /** The original's side: a purchase refunded by a supplier, or the User's sale. */
      kind: "purchase" | "sale";
      basis: CorrectionBasis;
      original: CorrectionOriginal;
      /**
       * Per rate, what earlier corrections of the same original already took
       * back, cents (positive). Earlier = an earlier bank day, any period.
       */
      priorCorrected: CorrectionRateGroup[];
      /** The correction document's own printed VAT total, cents (absolute); a cross-check only. */
      printedVat?: number | null;
      /** The correction document, when there is one (absent on `connected-original`). */
      correctionFileId?: string | null;
      /**
       * The original and its correction were settled against each other in
       * this one payment (#895): the line pays the original's total less the
       * corrections, so it claims (or owes) what the original did and
       * reverses the corrections' share of it, both on this line. Absent on
       * a refund.
       */
      settlement?: SettledCorrection | null;
    }
  | {
      status: "unlinked";
      /**
       * no-link          a correction document with no original linked
       * original-unpaid  the original is linked but no Transaction on file paid it
       */
      reason: "no-link" | "original-unpaid";
      /** The documents that make this line a correction. */
      fileIds: string[];
      /** The linked original, on `original-unpaid`. */
      originalFileId?: string | null;
    };

export type DerivationStep =
  /** The document's own printed per-rate VAT summary block (spec §6 item 3) */
  | "rate-groups"
  | "line-items"
  | "top-level"
  | "override"
  | "invoice"
  | "defaulted-20"
  | "exempt-class"
  /** Accounted for outside this report — transfers, private, PSP settlements */
  | "documented-elsewhere"
  /** A file marked non-claimable: the VAT is real, the deduction is not (#203) */
  | "non-claimable"
  | "reverse-charge"
  | "eu-acquisition"
  | "import"
  /** A refund reversing the Vorsteuer its original purchase claimed (#564) */
  | "purchase-correction"
  /** The User's refund reversing the output VAT its original sale owed (#564) */
  | "sale-correction";

export type UnresolvedReason =
  | "no-file"
  | "no-vat-data"
  | "foreign-or-invalid-rate"
  | "amount-mismatch"
  /**
   * The document is in another currency than the bank line and no effective
   * rate could be derived: several files on one payment, no document total,
   * an unknown currency, or an implied rate that is not a plausible FX rate
   * (fork #87). The document figures are NOT used — they would be read in
   * the wrong unit.
   */
  | "foreign-currency"
  /**
   * The summed `tipAmount` is not less than the bank line (#317), so it is
   * not a tip: a Gesamt transcribed into the Trinkgeld field, or a bank line
   * that is not the whole payment. Read as a reconcile total it makes every
   * such transaction look like a partial payment and claims a scaled slice of
   * the document's VAT; the BMD export refuses the same transaction (#194).
   * Nothing is claimed until the figure is corrected. See `./tip`.
   */
  | "impossible-tip"
  /**
   * The documents carry a tip, the tip is possible, and the bank line is short
   * of `document total + tip` beyond the reconcile tolerance (#554). That is a
   * mistyped tip or a genuine partial payment of a tipped bill (a split bill),
   * and arithmetic cannot tell which. Scaling it as R2 would claim a slice of
   * the document's VAT on a figure nobody confirmed, so nothing is claimed
   * until the tip is corrected or a person records an Accepted Partial
   * Payment. The BMD export refuses the same transaction. See `./tip`.
   */
  | "tip-partial-payment"
  | "needs-receipt"
  /**
   * A correction with no original on file (#564, ADR-0010): money in keeps
   * the defaulted-20 revenue and money out claims nothing, and the filing is
   * blocked until the original is linked or the line is reclassified.
   */
  | "correction-unlinked";

/** The pre-filing human checklist (spec §5). */
export interface UnresolvedEntry {
  transactionId: string;
  date: string;
  partner: string | null;
  /** Signed cents as on the bank line */
  amount: number;
  side: "income" | "expense";
  reason: UnresolvedReason;
  /**
   * Foregone input VAT where a rate guess exists (cents) — the value of
   * chasing this receipt. Null when no guess is possible.
   */
  foregoneVat: number | null;
  /** Income only: output VAT that was defaulted at 20% (cents). */
  defaultedOutputVat?: number;
}

/**
 * One transaction's derivation, as it happened (#85).
 *
 * The Kennzahlen are sums; this is the per-transaction record they were summed
 * from. Two things need it and neither can recompute it without running a
 * second copy of the ladder: the Vorsteuer trace ("every claimed cent traces
 * to a document, and what does not is listed") and the reconciliation against
 * an earlier run, which diffs on the derivation SOURCE rather than on field
 * equality — a figure that moved while its source stayed put is a different
 * event from one whose rung changed under it.
 */
export interface TransactionDerivationEntry {
  transactionId: string;
  /** Europe/Vienna calendar day of the bank movement (R3 — Ist). */
  date: string;
  partner: string | null;
  /** Signed cents as on the bank line. */
  amount: number;
  side: "income" | "expense";
  /** The rung that produced the claim; null when nothing was derived. */
  step: DerivationStep | null;
  /** Why it landed on the worklist. Set on a defaulted income too. */
  reason: UnresolvedReason | null;
  /** The documents the figures rest on. Empty = nothing to trace to. */
  fileIds: string[];
  /** Cents this transaction added to output VAT. */
  outputVat: number;
  /** Cents this transaction added to input VAT (Vorsteuer + self-assessed). */
  inputVat: number;
  /**
   * The claim was scaled as a partial payment of a tipped bill on the strength
   * of a live Accepted Partial Payment ruling (#554). Absent otherwise.
   */
  partialPaymentAccepted?: true;
}

/**
 * Which of the § 20 Abs 6 UStG methods produced the rate a document was read
 * at (#92).
 *
 *  - ecb-reference       method 2, "der letzte, von der Europäischen
 *                        Zentralbank veröffentlichte Umrechnungskurs". The
 *                        preferred one: it is published, reproducible, and
 *                        carries no card-issuer markup.
 *  - effective-bank-rate method 3, the Tageskurs evidenced by a Bankmitteilung
 *                        — here the card statement, whose settled amount over
 *                        the document total IS the rate the payment carried.
 *                        The fallback, because the issuer's markup (1-3%) sits
 *                        inside it and runs the claim slightly high.
 */
export type FxRateMethod = "ecb-reference" | "effective-bank-rate";

/**
 * Why that method and not the other (#92). Machine-readable, because "which
 * rate did this quarter use" is a question the next quarter asks of the data,
 * not of a sentence.
 */
export type FxRateReason =
  /** A published ECB rate reached the payment date. */
  | "ecb-published"
  /** Rates were available to the run, but not for this date or currency. */
  | "no-ecb-rate"
  /** The run was given no rate table at all — nothing to prefer. */
  | "no-ecb-table"
  /**
   * Income, deliberately. Under Ist-Besteuerung the Entgelt is what was
   * actually received, so the taxable base is the EUR that reached the
   * account — the effective rate. Preferring a published rate here would move
   * the declared turnover off the money, and when the published rate is the
   * lower one it would understate the liability.
   */
  | "income-cash-basis";

/**
 * A foreign-currency document converted into the bank line's currency
 * (fork #87, rate choice #92), reported so the filing can state the method it
 * used rather than leaving it implicit.
 *
 * Both rates are on the record, always. That is what lets the delta between
 * them be reported per file instead of asserted as a percentage band, and it
 * is what lets a filing say which rate it actually rests on.
 */
export interface FxConversionEntry {
  transactionId: string;
  fileId: string;
  /** The document's own currency, ISO code. */
  documentCurrency: string;
  /** Document total in its own currency, cents. */
  documentGross: number;
  /** The document's own VAT in its own currency, cents. */
  documentVat: number;
  /** The bank line actually paid, cents in the bank currency. */
  bankAmount: number;
  /** bank / document — the effective rate, markup included. */
  impliedRate: number;
  /** The rate the figures were actually converted at. */
  appliedRate: number;
  method: FxRateMethod;
  reason: FxRateReason;
  /** ECB publication date the rate came from; null on the bank-rate fallback. */
  rateDate: string | null;
  /** Plausibility band the implied rate fell in (fork #87). */
  band: "tight" | "loose";
}

export interface ForeignVatEntry {
  transactionId: string;
  fileId?: string;
  supplierVatId: string | null;
  /** Signed bank cents */
  amount: number;
  /** The foreign rate seen on the document, if any */
  rate: number | null;
  /** EU refund procedure candidate (D2) */
  refundCandidate: boolean;
}

export interface ReverseChargeEntry {
  transactionId: string;
  base: number;
  vat: number;
  origin: "eu" | "third-country";
  basis: "heuristic" | "override";
}

/**
 * One correction, and how its figure was derived (#564): the original, what
 * it claimed, the fraction this refund is of it, and what earlier refunds
 * already took back. The report states it so the figure can be audited.
 */
export interface CorrectionEntry {
  transactionId: string;
  date: string;
  partner: string | null;
  /** Signed cents as on the bank line. */
  amount: number;
  /** An unlinked line is placed by its sign: money in reads as a purchase refund. */
  side: "purchase-correction" | "sale-correction";
  status: "linked" | "unlinked";
  basis: CorrectionBasis | null;
  /** Why an unlinked correction is unlinked. */
  unlinkedReason: "no-link" | "original-unpaid" | null;
  /** The correction documents on this line (empty on `connected-original`). */
  fileIds: string[];
  originalFileId: string | null;
  paidByTransactionIds: string[];
  /** What paying the original came to, cents; 0 when unlinked. */
  originalGross: number;
  /** Per rate, what the original claimed (purchase) or owed (sale). */
  claimed: CorrectionRateGroup[];
  /** Per rate, what earlier corrections of the same original already took back. */
  priorCorrected: CorrectionRateGroup[];
  /** Per rate, what this line reverses, cents (positive). */
  corrected: CorrectionRateGroup[];
  /**
   * VAT this refund would reverse beyond what the original still had to give
   * back, cents. Above zero, the original is over-refunded or wrongly linked,
   * and the filing is blocked until it is resolved.
   */
  excessVat: number;
  /** The correction document's printed VAT total (absolute), when it has one. */
  printedVat: number | null;
  /** The printed VAT disagrees with the computed one beyond the reconcile tolerance. */
  printedVatMismatch: boolean;
}

/**
 * One sale's 0% net and what it was booked as (#565). Every money-in
 * Transaction with a 0% rate group in the period gets one, so the report can
 * show what left the form, what stayed in KZ 011, and what wants a review.
 */
export interface ZeroRatedSaleEntry {
  transactionId: string;
  /** Bank date (Ist). */
  date: string;
  partner: string | null;
  /** The 0% net this Transaction contributed, cents. */
  net: number;
  kind: SaleSupplyKind | "undetermined";
  basis: SaleSupplyBasis | null;
  customerVatId: string | null;
  /** True for a detected or undetermined kind: a person has not confirmed it. */
  needsReview: boolean;
}

/**
 * A service supplied to an EU business whose performance falls in the period
 * (#565), whenever it was paid. What the Zusammenfassende Meldung warning
 * counts: the ZM is dated by the service, not by the money.
 */
export interface ZmServiceEntry {
  transactionId: string;
  serviceDate: string;
  /** Bank date — may fall outside the period. */
  paidOn: string;
  partner: string | null;
  customerVatId: string | null;
  /** The 0% net, cents. */
  net: number;
}

export interface KennzahlFigure {
  /** Cents */
  value: number;
  /** Contributing transaction counts by derivation step (spec §5). */
  contributions: Partial<Record<DerivationStep, number>>;
}

export interface UvaReportResult {
  period: UvaPeriod & {
    /** First calendar day of the period, YYYY-MM-DD */
    start: string;
    /** Last calendar day of the period, YYYY-MM-DD */
    end: string;
    timezone: "Europe/Vienna";
    /** Rate set in force during the period (R1) */
    rateSet: number[];
  };
  /**
   * Figures keyed by Kennzahl ("000", "022", …). Only spec-§4 codes are
   * ever emitted; KZ096 does not exist and must never appear.
   */
  kennzahlen: Record<string, KennzahlFigure>;
  /** Output VAT per rate (tax is computed from base on the U30; this is provenance). */
  outputVatByRate: Array<{ rate: number; base: number; vat: number }>;
  totalOutputVat: number;
  totalInputVat: number;
  /** KZ095: Zahllast (>0) / Gutschrift (<0), single netted figure. */
  balance: number;
  unresolved: UnresolvedEntry[];
  /**
   * Every transaction the period contained, with the rung that booked it
   * (#85). The Kennzahlen are the sums; this is what they were summed from.
   */
  derivations: TransactionDerivationEntry[];
  /**
   * Foreign-currency documents converted at the effective rate actually paid.
   * The conversion is a filing exception with a legal basis, so it is reported
   * rather than folded silently into a Kennzahl.
   */
  fxConversions: FxConversionEntry[];
  /**
   * Documents whose VAT was excluded from Vorsteuer: a human marked them
   * non-claimable (#203), or a rule did (#229, #580). The exclusion is
   * reported rather than applied silently: a figure that leaves the report
   * has to be readable as a decision, not as a gap.
   */
  nonClaimableVat: NonClaimableVatEntry[];
  foreignVat: ForeignVatEntry[];
  reverseCharge: ReverseChargeEntry[];
  /** Refunds booked as corrections of their originals, and the unlinked ones (#564). */
  corrections: CorrectionEntry[];
  /**
   * Every 0% sale in the period and what it was booked as (#565). A service
   * supplied abroad here contributed to no Kennzahl. Optional: a run stored
   * before #565 has none.
   */
  zeroRatedSales?: ZeroRatedSaleEntry[];
  /**
   * EU services performed in the period, by service date (#565), for the ZM
   * warning. Optional for the same reason.
   */
  zmServices?: ZmServiceEntry[];
  /** Spec §3: EU Kennzahlen are structurally-empty-with-reason until real detection lands. */
  euKennzahlen: { basis: "not-implemented" | "measured" };
}

export interface UvaCalculationInput {
  period: UvaPeriod;
  /**
   * All candidate transactions; the module filters to the period by date
   * string comparison (timezone-proof — §7).
   */
  transactions: UvaTransaction[];
  /**
   * ECB reference rates for the period, loaded by the caller (#92). Present,
   * a foreign-currency document is converted at the rate published for its
   * payment date; absent — or not reaching that date — it falls back to the
   * effective bank rate, which is what every run did before #92.
   */
  ecbRates?: EcbRateTable | null;
}
