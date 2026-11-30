/**
 * Per-transaction VAT, for consumers that book one transaction at a time
 * (fork #66).
 *
 * `calculateUva` answers "what goes in each Kennzahl this period". A bookkeeping
 * export asks a narrower question — "what VAT does THIS line carry" — and used
 * to answer it with `tx.vatRate ?? 20`, which reads no receipts at all. Two
 * answers to the same question is how a BMD/DATEV trail and a filed UVA come to
 * disagree about the same transaction.
 *
 * So the derivation ladder itself is shared: this module runs the gates and then
 * delegates to `deriveRateGroups`, the exact function `calculateUva` uses. What
 * is intentionally NOT shared is the accumulation — Kennzahlen are a period
 * concept and have no meaning on a single booking row.
 *
 * Spec: homelab work/finance/SPEC-uva-calculation.md §3.
 */

import { deriveRateGroups } from "./calculateUva";
import { bookingSide, correctionAmounts, settlementAmounts } from "./correction";
import { isSameCurrency } from "../fx/fxPlausibility";
import type { EcbRateTable } from "../fx/ecbRates";
import type {
  DerivationStep,
  ForeignVatEntry,
  NonClaimableVatEntry,
  RateGroup,
  UnresolvedReason,
  UvaTransaction,
} from "./types";

/**
 * Why a transaction carries no VAT on its booking line, distinct from failing
 * to work the VAT out. Both produce a zero, but only one of them is a gap.
 */
export type NoVatReason =
  /** Zero input VAT by law — bank fees, interest, wages, public charges (R9). */
  | "exempt-class"
  /** Accounted for outside this trail — transfers, private, PSP settlements. */
  | "documented-elsewhere"
  /**
   * Reverse charge §19: the supplier charged nothing, and the self-assessment
   * is its own posting rather than tax on this line.
   */
  | "reverse-charge"
  /** ig. Erwerb Art 1 BMR — Erwerbsteuer is likewise a separate posting. */
  | "eu-acquisition"
  /** Import: Einfuhrumsatzsteuer is settled with customs, not on this line. */
  | "import";

export type TransactionVat =
  | {
      kind: "groups";
      /** Which rung of the ladder produced this, for provenance. */
      step: DerivationStep;
      /** One entry per VAT rate found on the document. */
      groups: RateGroup[];
      foreignVat: ForeignVatEntry[];
      /**
       * Documents whose VAT was excluded as non-claimable (#203). Their gross
       * is in `groups` at rate 0, so the booking still covers the payment.
       */
      nonClaimableVat: NonClaimableVatEntry[];
      /**
       * The Trinkgeld this payment carries, scaled with the groups when the
       * payment is partial (#554). Set by the file ladder only; absent on the
       * lanes that never read a document's tip.
       */
      tip?: number;
    }
  | { kind: "no-vat"; why: NoVatReason }
  | {
      kind: "unresolved";
      reason: UnresolvedReason;
      /** Input VAT likely forgone, where a guess is possible (cents). */
      foregoneVat: number | null;
      foreignVat: ForeignVatEntry[];
    };

/**
 * Resolve one transaction's VAT.
 *
 * Order matches spec §3, and the order is load-bearing: the class gate runs
 * before the manual-override lane, so an Eigenbeleg ("receipt-lost",
 * needs-receipt) stays unresolved even when a rate was typed in. A self-issued
 * voucher never creates a deduction (D1), and letting an override rescue it
 * would put input VAT in the export that the UVA refuses to claim.
 */
export function deriveTransactionVat(
  tx: UvaTransaction,
  ecbRates?: EcbRateTable | null
): TransactionVat {
  // A bank line in another currency cannot be read as EUR cents anywhere
  // (fork #87). Surfaced, never guessed.
  if (!isSameCurrency(tx.currency, "EUR")) {
    return { kind: "unresolved", reason: "foreign-currency", foregoneVat: null, foreignVat: [] };
  }

  // A correction reverses its original's figures, never its own document's
  // (#564). Unlinked, it keeps the safe default the UVA preview books: money
  // in at 20% revenue, money out claiming nothing.
  const correction = tx.correction;
  if (correction?.status === "linked" && correction.settlement) {
    // Settled with its correction on this line (#895): what the original
    // claimed less what the correction reverses, on the original's side.
    const { net } = settlementAmounts(
      correction.original.claimed,
      correction.original.gross,
      correction.settlement.correctionGross,
      correction.priorCorrected
    );
    return {
      kind: "groups",
      step: bookingSide(tx) === "purchase" ? "purchase-correction" : "sale-correction",
      groups: net.map((g) => ({ ...g, gross: g.net + g.vat })),
      foreignVat: [],
      nonClaimableVat: [],
    };
  }
  if (correction?.status === "linked") {
    const amounts = correctionAmounts(
      Math.abs(tx.amount),
      correction.original.claimed,
      correction.original.gross,
      correction.priorCorrected
    );
    return {
      kind: "groups",
      step: bookingSide(tx) === "purchase-correction" ? "purchase-correction" : "sale-correction",
      groups: amounts.groups.map((g) => ({ ...g, gross: g.net + g.vat })),
      foreignVat: [],
      nonClaimableVat: [],
    };
  }
  if (correction?.status === "unlinked") {
    if (tx.amount > 0) return defaultedIncomeAt20(tx.amount, []);
    return { kind: "unresolved", reason: "correction-unlinked", foregoneVat: null, foreignVat: [] };
  }

  if (tx.foreignRegime) {
    const regime = tx.foreignRegime;
    if (regime.kind === "service") return { kind: "no-vat", why: "reverse-charge" };
    if (regime.origin === "eu") return { kind: "no-vat", why: "eu-acquisition" };
    return { kind: "no-vat", why: "import" };
  }

  const treatment = tx.noReceiptCategory?.vatTreatment;
  if (treatment === "exempt-class" || treatment === "documented-elsewhere") {
    return { kind: "no-vat", why: treatment };
  }
  if (treatment === "needs-receipt") {
    // The gate is direction-aware (fork #129). An Eigenbeleg is a self-issued
    // voucher, so an EXPENSE claims no Vorsteuer and only earns a place on the
    // chasing list. INCOME is the understating direction: a sale whose receipt
    // was lost still owes output VAT, so it takes the same defaulted-20 lane an
    // underivable sale takes below instead of dropping out at zero.
    if (tx.amount > 0) return defaultedIncomeAt20(tx.amount, []);
    return {
      kind: "unresolved",
      reason: "needs-receipt",
      foregoneVat: Math.round((Math.abs(tx.amount) * 20) / 120),
      foreignVat: [],
    };
  }

  const derivation = deriveRateGroups(tx, ecbRates);
  if (derivation.ok) {
    return {
      kind: "groups",
      step: derivation.step,
      groups: derivation.groups,
      foreignVat: derivation.foreignVat,
      nonClaimableVat: derivation.nonClaimableVat,
      ...(derivation.tip !== undefined ? { tip: derivation.tip } : {}),
    };
  }

  // Income keeps the D1 asymmetry that calculateUva applies: understating
  // output VAT is the worse error, so an undocumented sale still books 20%.
  // An undocumented purchase claims nothing.
  if (tx.amount > 0) return defaultedIncomeAt20(tx.amount, derivation.foreignVat);

  return {
    kind: "unresolved",
    reason: derivation.reason,
    foregoneVat: derivation.foregoneVat,
    foreignVat: derivation.foreignVat,
  };
}

/**
 * The D1 asymmetry as a booking outcome: income that cannot be derived books
 * 20% anyway, because understating output VAT is the worse error.
 */
function defaultedIncomeAt20(bank: number, foreignVat: ForeignVatEntry[]): TransactionVat {
  const net = Math.round((bank * 100) / 120);
  return {
    kind: "groups",
    step: "defaulted-20",
    groups: [{ rate: 20, net, vat: bank - net, gross: bank }],
    foreignVat,
    nonClaimableVat: [],
  };
}

/** Total VAT across the resolved groups, cents. Zero for every other outcome. */
export function totalVatOf(v: TransactionVat): number {
  return v.kind === "groups" ? v.groups.reduce((s, g) => s + g.vat, 0) : 0;
}
