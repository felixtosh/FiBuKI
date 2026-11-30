import type { Timestamp } from "firebase/firestore";
import {
  FileSourceType,
  FileSourceResultType,
  PartnerSuggestion,
} from "./partner";
import { InvoiceDirection } from "./user-data";
import type { AutomationHistoryEntry } from "./transaction";

/**
 * Entity information extracted from a document (issuer or recipient).
 * Used to store both parties so we can determine the counterparty in post-processing.
 */
export interface ExtractedEntity {
  /** Company or person name */
  name: string | null;
  /** VAT identification number */
  vatId: string | null;
  /** Full address */
  address: string | null;
  /** IBAN (typically only issuer has this visible) */
  iban?: string | null;
  /** Website domain */
  website?: string | null;
  /** ISO 3166-1 alpha-2 country of the party (#540) */
  country?: string | null;
}

/**
 * Raw text for an extracted entity (for PDF search/highlight)
 */
export interface ExtractedEntityRaw {
  name?: string | null;
  vatId?: string | null;
  address?: string | null;
  iban?: string | null;
  website?: string | null;
}

/**
 * A single extracted invoice line item — a rate-group fallback with a human
 * label, not a bill of goods (#252). `quantity` and `unitPrice` are gone:
 * nothing ever computed with them. Outgoing invoice line items are a
 * different object (`types/invoice.ts`) and keep both.
 * Monetary fields are stored in cents.
 */
export interface ExtractedLineItem {
  description: string;
  /** VAT rate for this item (0-100), null when unknown */
  vatPercent: number | null;
  /** VAT amount for this item (in cents) */
  vatAmount: number;
  /** Line amount in cents (preferably gross; some extractions provide net) */
  amount: number;
}

/**
 * One row of the document's own printed VAT summary block (fork #67).
 * Read off the receipt, never derived from line items.
 * Monetary fields are stored in cents.
 */
export interface ExtractedRateGroup {
  /** VAT rate for this group (0-100) */
  rate: number;
  /** Net (excl. VAT) subtotal, cents */
  net: number;
  /** VAT amount, cents */
  vat: number;
  /** Gross (incl. VAT) subtotal, cents */
  gross: number;
}

/**
 * What kind of document this is under § 11 UStG (#104).
 *
 * Duplicated from `functions/src/documents/types.ts` the same way
 * `ExtractedRateGroup` is: `functions/tsconfig.json` pins `rootDir: "src"`,
 * so the two trees cannot share a file. The backend module is the source of
 * truth for the RULES; this is the shape the UI reads.
 *
 * Reverse charge is deliberately not a fifth value — a reverse-charge
 * document is an invoice.
 */
export type DocumentType = "invoice" | "receipt" | "other" | "unknown";

/**
 * Why a VAT-looking figure on a document is not deductible Vorsteuer (#203).
 * A closed set. See `functions/src/uva/types.ts` for what each one means.
 */
export type NonClaimableVatReason =
  | "insurance-tax"
  | "levy"
  | "discount-to-zero"
  | "private"
  /** Derived, never set by hand: the document is addressed to somebody else (#229). */
  | "foreign-recipient"
  /** Derived, never set by hand: Document Type `receipt` or `other` (#580). */
  | "not-an-invoice";

/**
 * Whether the recipient a document names is the user (#229). See
 * `functions/src/documents/types.ts` for what each value means; `unknown` is
 * the answer to every question the comparison could not answer.
 */
export type RecipientIdentity = "user" | "third-party" | "unknown";

/** Why a file is on the direction review list (#233). See the backend module. */
export type DirectionReviewReason = "conflict" | "unknown-direction";

/** The § 11 elements the classifier can judge. See the backend module. */
export type Section11Element =
  | "issue-date"
  | "supplier-name"
  | "supplier-address"
  | "description"
  | "steuersatz"
  | "invoice-number"
  | "supplier-vat-id"
  | "recipient"
  | "recipient-vat-id";

/** Why the classifier decided what it did — shown, not acted on. */
export interface DocumentTypeBasis {
  reason: string;
  regime: "kleinbetrag" | "standard" | null;
  grossTotal: number | null;
  selfDesignation: string | null;
  selfDesignationClass: "invoice" | "receipt" | "credit-note" | null;
  zeroVatReason:
    | "reverse-charge"
    | "exempt"
    | "foreign-supplier"
    | "cross-border-b2b"
    | "zero-rated"
    | null;
  degraded: boolean;
}

/**
 * Match sources for transaction matching - indicates which criteria contributed to a match
 */
export type TransactionMatchSource =
  | "amount_exact"
  | "amount_close"
  | "date_exact"
  | "date_close"
  | "partner"
  | "iban"
  | "reference"
  /** Booked on the File's Debit Date or within its settlement lag (#136). */
  | "debit_date"
  /** Scored against the Transaction's Remainder, not its full amount (#239). */
  | "amount_remainder"
  /** The File was sold through the Platform that is the Transaction's payee (#876). */
  | "platform";

/**
 * A suggested transaction match for a file
 */
export interface TransactionSuggestion {
  transactionId: string;
  confidence: number; // 0-100
  matchSources: TransactionMatchSource[];
  /** The Platform of a Platform hit (#876): "Amazon". */
  platform?: string;

  /** Cached transaction info for display (avoids extra lookup) */
  preview: {
    date: Timestamp;
    amount: number;
    currency: string;
    name: string;
    partner: string | null;
  };
}

/**
 * A file (PDF/image) uploaded to FiBuKI.
 * Files are standalone entities that can be connected to multiple transactions.
 * Collection: /files/{id}
 */
/** One separately issued invoice or Receipt inside a File (#550). */
export interface SplitSegment {
  pages: [number, number];
  invoiceNumber: string | null;
  issuer: string | null;
  /** Cents, as printed. */
  total: number | null;
}

/** One instalment a document prints (#615): its amount, due day and printed wording. */
export interface ExtractedInstalment {
  /** Cents, as printed. */
  amount: number;
  /** The day it is due, UTC midnight of that day; null when the row prints none. */
  dueDate: Timestamp | null;
  /** The printed wording ("Anzahlung", "Rate 1/3"), or null. */
  label: string | null;
}

export interface TaxFile {
  id: string;

  /** Owner of this file */
  userId: string;

  /**
   * The File's activity log (#752): every change a person, the matcher or an
   * AI made to it, the same entries a Transaction keeps.
   */
  automationHistory?: AutomationHistoryEntry[];

  // === Storage ===

  /** Original filename */
  fileName: string;

  /** MIME type (image/jpeg, image/png, application/pdf) */
  fileType: string;

  /** File size in bytes */
  fileSize: number;

  /** Firebase Storage path */
  storagePath: string;

  /** Public download URL */
  downloadUrl: string;

  /** Thumbnail URL for images/PDFs (optional) */
  thumbnailUrl?: string;

  /** SHA-256 hash of file content for duplicate detection */
  contentHash?: string;

  // === Source Tracking ===

  /** How the file was added to FiBuKI (defaults to "upload" for legacy files) */
  sourceType?: "upload" | "gmail" | "gmail_html_invoice" | "gmail_invoice_link" | "browser" | "email_inbound" | "email_inbound_body" | "fibuki_invoice" | "dropbox" | "gdrive";

  /** Search pattern/query that produced this file (when known) */
  sourceSearchPattern?: string;

  /** Result type for the original file source */
  sourceResultType?: FileSourceResultType;

  /** For browser imports: original source URL */
  sourceUrl?: string;

  /** For browser imports: source domain */
  sourceDomain?: string;

  /** For browser imports: run ID for the pull session */
  sourceRunId?: string;

  /** For browser imports: collector ID */
  sourceCollectorId?: string;

  /** For cloud-storage imports (Dropbox, Drive): which integration the file came from */
  sourceIntegrationId?: string;

  /** For cloud-storage imports: the provider's id for the file, the dedup and sync key */
  sourceExternalId?: string;

  /** For cloud-storage imports: link back to the file at the provider */
  sourceExternalUrl?: string;

  /** For mail imports: provider message id (Gmail message id, IMAP UID) — dedup key (#102) */
  mailMessageId?: string;

  /** For Gmail imports: which integration (account) the file came from */
  gmailIntegrationId?: string;

  /** For Gmail imports: email address of the integration account (e.g., "myaccount@gmail.com") */
  gmailIntegrationEmail?: string;

  /** For Gmail imports: email subject */
  gmailSubject?: string;

  /** For mail imports: provider attachment handle (Gmail attachmentId, IMAP BODYSTRUCTURE part id) — dedup key (#102) */
  mailAttachmentId?: string;

  /** For Gmail imports: sender email address */
  gmailSenderEmail?: string;

  /** For Gmail imports: sender email domain (e.g., "amazon.de") */
  gmailSenderDomain?: string;

  /** For Gmail imports: sender display name */
  gmailSenderName?: string;

  /** For Gmail imports: when the email was sent */
  gmailEmailDate?: Timestamp;

  // === Inbound Email Source Tracking ===

  /** For email inbound: the inbound address ID that received this email */
  inboundEmailId?: string;

  /** For email inbound: the email address that received the email */
  inboundEmailAddress?: string;

  /** For email inbound: Message-ID header of the email */
  inboundMessageId?: string;

  /** For email inbound: sender email address */
  inboundFrom?: string;

  /** For email inbound: sender display name */
  inboundFromName?: string;

  /** For email inbound: email subject */
  inboundSubject?: string;

  /** For email inbound: when the email was received */
  inboundReceivedAt?: Timestamp;

  // === AI Extracted Data ===

  /** AI-extracted document date (when the document was issued) */
  extractedDate?: Timestamp | null;

  /**
   * The Due Date (Fälligkeitsdatum) the document states, typed from the
   * `dueDate` row of `extractedAdditionalFields` (#236). With `extractedDate`
   * it spans the payment window a Transaction date is scored against. Never
   * a Zahlungsziel, which is a period. Absent on records written before the
   * field existed (the scorer reads the row itself); null when none stated.
   */
  extractedDueDate?: Timestamp | null;
  /** The Debit Date (Einzugsdatum) a SEPA direct-debit invoice states (#136). */
  extractedDebitDate?: Timestamp | null;

  /**
   * The instalments the document prints (#615, ADR-0013): a deposit, part
   * payments or a schedule of due dates with amounts, each due date the
   * stored day. A payment of exactly one of them may connect itself; the
   * matcher scores a first payment against the nearest one. null when the
   * document prints none (a single due date of the full amount is none);
   * absent on Files extracted before the field existed.
   */
  extractedInstalments?: ExtractedInstalment[] | null;

  /** AI-extracted amount in cents */
  extractedAmount?: number | null;

  /**
   * Freiwilliges Trinkgeld the document prints on its own line (#172), cents.
   *
   * A restaurant Beleg paid by card prints Summe / Trinkgeld / Gesamt.
   * `extractedAmount` is the Summe — the VAT-bearing total the printed rate
   * groups add up to — and this is the tip beside it. The tip is not Entgelt
   * for the restaurant's supply, so it is outside the scope of VAT: 0 net,
   * 0 VAT, no Vorsteuer, and never a rate group. What the bank was charged is
   * `extractedAmount + extractedTipAmount`, and that is the only figure that
   * reconciles against a bank line.
   *
   * A tip the document does NOT print has the same shape and the opposite
   * origin (#217): the terminal took it, the receipt is silent, so only a
   * person can put it here — through the correction door, stamped like any
   * other correction. There `extractedAmount` already is the VAT-bearing
   * total, so this is added to it and never taken out of it.
   *
   * Absent on a file extracted before the field existed; null when neither
   * the document nor a person recorded a tip.
   */
  extractedTipAmount?: number | null;

  /**
   * What bounded a hand-set tip at correction time (#310, #554).
   *
   * A correction checks only what the document can show. A printed tip is
   * inside the document total, so it is bounded by it: `{ bound: "document",
   * total }`, the total in cents as it stood then. A tip declared as not
   * printed on the invoice sits on top of the document total, so the document
   * has nothing to bound it by: `{ bound: "not-printed" }`. Whether
   * `document + tip` lands on the bank line is for matching (the Remainder)
   * and the UVA (`tip-partial-payment`) to say, not for the correction.
   *
   * `{ bound: "transaction", total }` is how #310 recorded the not-printed
   * declaration, when it still measured the tip against the bank line. Such a
   * record reads as not printed too.
   *
   * Stored so the check is reproducible later and a reader can tell an
   * unprinted tip from an ordinary one. Absent on every file whose tip
   * predates the guard, and on one the extractor transcribed from the page —
   * a printed tip is evidence, not a hand-set figure.
   */
  extractedTipBound?:
    | { bound: "document"; total: number }
    | { bound: "not-printed" }
    | { bound: "transaction"; total: number }
    | null;

  /**
   * The figure the document itself designates as due, in cents, transcribed
   * from beside its own wording ("Zahlbetrag", "Rechnungsbetrag", "zu zahlen",
   * "Amount Due") (#206). A Mahnung prints both the original invoice amount
   * and the sum now demanded, so this sits BESIDE `extractedAmount` rather
   * than replacing it.
   *
   * Evidence, not verdict: nothing downstream is required to prefer it.
   *
   * Absent on every file extracted before the field existed; null when the
   * document designates no figure as due.
   */
  extractedPayableAmount?: number | null;
  /**
   * The document's printed TOTAL VAT, cents (#540): "davon 20% USt 11,25",
   * "Tax 11,25". Transcribed, never computed; null when none is printed.
   */
  extractedDocumentVatAmount?: number | null;
  /** ISO 3166-1 alpha-2 country of the counterparty (#540). */
  extractedCountry?: string | null;
  /** Decoded QR codes, parsed by format (RKSV, EPC GiroCode, Swiss QR-bill) (#540). */
  extractedQrCodes?: ExtractedQrCode[] | null;

  /** AI-extracted currency code */
  extractedCurrency?: string | null;

  /** AI-extracted VAT percentage (0-100) */
  extractedVatPercent?: number | null;

  /** AI-extracted total VAT amount in cents */
  extractedVatAmount?: number | null;

  /** AI-extracted line items */
  extractedLineItems?: ExtractedLineItem[] | null;

  /**
   * The accounts this File is booked to (#785), beside the Extraction, not in
   * it: a re-extraction leaves them alone. Written only by set_booking_accounts.
   */
  bookingAccounts?: import("@/functions/src/bookingAccounts/types").BookingAccount[];

  /**
   * The document's own printed per-rate VAT summary block (fork #67),
   * validated on ingest: each row is internally consistent and the rows
   * sum to the document total. Absent when the document prints no such
   * block or the printed figures did not validate — never back-filled by
   * summing line items, so its presence means "the receipt said so".
   */
  extractedRateGroups?: ExtractedRateGroup[] | null;

  /**
   * Where `extractedRateGroups` came from (#166): the block the page prints,
   * or the receipt's RKSV Code when the page printed none. Written and cleared
   * with the Rate Groups. Absent on records written before it existed, which
   * says nothing either way.
   */
  extractedRateGroupsSource?: "document" | "rksvCode" | null;

  /**
   * Set when the extracted line items failed reconciliation against the
   * document total (fork #64): the items are kept for human repair but
   * must not be trusted for VAT derivation.
   */
  lineItemsUnreconciled?: boolean;

  /**
   * Fork #67: which VAT rates actually failed reconciliation, when the
   * printed rate groups let us localise the damage. OCR noise usually
   * hits one group; the untouched groups stay usable. Empty/absent while
   * `lineItemsUnreconciled` is true means the whole document is suspect.
   */
  lineItemsUnreconciledRates?: number[] | null;

  /**
   * Fork #137: this file's last re-extraction read the document's VAT worse
   * than the record it replaced. Re-extraction is destructive, so without
   * this the loss leaves no trace at all in the record afterwards.
   */
  vatSourceDowngraded?: boolean;

  /**
   * Fork #137: the downgrade above was refused — the previous VAT fields are
   * still the ones stored, while the rest of the newer extraction was
   * written. False alongside `vatSourceDowngraded` means the document total
   * moved as well, so the older VAT fields described a different reading and
   * could not be carried forward; that file needs a human.
   */
  vatFieldsPreserved?: boolean;

  /**
   * #184: which extracted fields a human set by hand, and when each was set —
   * `{ amount: Timestamp, vatPercent: Timestamp }`, keyed by the names
   * `update_file_extraction` takes. Per field rather than one timestamp on the
   * document, because a `vatPercent: 0` ruling on a levy says nothing about the
   * total. Present means a re-extraction would discard a person's work, which
   * is why `retryFileExtraction` refuses the file without `overwriteCorrections`.
   *
   * The rules live in `functions/src/files/extractionProvenanceOps.ts`; this is
   * the shape the client reads, duplicated the way `DocumentType` is.
   */
  extractionCorrectedFields?: Record<string, Timestamp>;

  /** The newest of those, so the corrected population is one query. */
  extractionCorrectedAt?: Timestamp | null;

  /**
   * A human's standing decision that the VAT this document prints is not
   * deductible Vorsteuer (#203) — 11% Versicherungssteuer on an insurance
   * policy, a 100% discount leaving nothing due. The reason IS the marker:
   * typing the rate down to zero produced the same figure and lost the why.
   *
   * Duplicated from `functions/src/uva/types.ts` the same way `DocumentType`
   * is; the backend module is the source of truth for the RULES.
   */
  vatNotClaimableReason?: NonClaimableVatReason | null;

  /** Free-text detail stored alongside the reason. */
  vatNotClaimableNote?: string | null;

  /** When the marker was set. */
  vatNotClaimableAt?: Timestamp | null;

  /**
   * The document prints at least one VAT rate that is not an Austrian rate on
   * its date (#203) — 11% Versicherungssteuer is the case this was built for.
   * Written by the detector at extraction time, queryable as a review list.
   */
  needsVatRateReview?: boolean;

  /** Which rates those are, so the queue reads without opening the PDF. */
  vatRatesOutsideSet?: number[];

  /**
   * A value on this file came through an ambiguous escape (#275). The model's
   * response did not parse, the repair pass had to neutralise a backslash in a
   * string that also carried a `\b \f \n \r \t`, and it read that one as JSON
   * defines it — so the stored text may be a control character where the
   * document prints a backslash. Written at extraction time, queryable as a
   * review list. Records written before the detector stay unflagged: the raw
   * response is gone, so the ambiguity is unrecoverable.
   */
  needsRepairReview?: boolean;

  /** Which fields those are, so the record reads without opening the PDF. */
  repairAmbiguousFields?: string[];

  /**
   * The printed Rate Group block and the receipt's RKSV Code disagree at 20,
   * 10 or 13 % (#166). The printed block is what is stored; this says a human
   * should look. Written at extraction and on every correction, queryable as
   * a review list.
   */
  needsRksvCodeReview?: boolean;

  /** The rates at which they disagree, so the record reads without opening the PDF. */
  rksvCodeDisagreeingRates?: number[];

  /**
   * The document names a Leistungsempfänger who is not the user (#229), on a
   * document the user did not issue. § 11 can be perfectly satisfied and § 12
   * still not reached: the supply was rendered to somebody else's Unternehmen,
   * so the VAT is their Vorsteuer. Such a file is kept out of the UVA and out
   * of transaction matching.
   *
   * Written by the § 11 classifier alongside `documentType`.
   */
  foreignRecipient?: boolean;

  /**
   * Whether the recipient is the user, as the identity comparison saw it
   * (#229). `unknown` on every record written before the rule, and on every
   * user who has configured no identity data — it demotes nothing.
   */
  recipientIdentityMatch?: RecipientIdentity;

  /**
   * A human's ruling that the recipient IS the user despite the comparison —
   * a maiden name, a c/o address, OCR noise (#229). Outranks the verdict and
   * survives re-extraction, because it is a fact about the user rather than
   * about the page.
   */
  recipientConfirmedAsUser?: boolean;

  /** When that ruling was made. */
  recipientConfirmedAt?: Timestamp | null;

  /**
   * The invoice direction needs a person (#233): either it contradicts a
   * transaction this file is linked to, or it was never established at all.
   * Queryable as a review list, the same shape as `needsVatRateReview`.
   */
  needsDirectionReview?: boolean;

  /** Which of the two put it on the list. */
  directionReviewReason?: DirectionReviewReason | null;

  /** What the linked transactions say the direction should be, when they agree. */
  directionSuggested?: InvoiceDirection | null;

  /** The linked transactions whose sign contradicts the stored direction. */
  directionConflictTransactionIds?: string[];

  /** AI-extracted partner/company name */
  extractedPartner?: string | null;

  /**
   * The document's own printed heading, transcribed exactly as it appears
   * ("Rechnung", "Invoice", "Quittung", "Zahlungsbestätigung"). Evidence for
   * the § 11 classification, never the verdict (#104). Absent on every file
   * extracted before the field existed; null when the document prints none.
   */
  extractedSelfDesignation?: string | null;

  /**
   * The sequential invoice number § 11 Abs 1 lit. h requires above 400 EUR,
   * transcribed (#104). Absent on pre-#104 records; null when none printed.
   */
  extractedInvoiceNumber?: string | null;

  /**
   * The number of the invoice this document corrects, as a credit note or
   * Rechnungskorrektur prints it ("zu Rechnung Nr.", "Original invoice").
   * Transcribed (#564); null when the document references none.
   */
  extractedReferencedInvoiceNumber?: string | null;

  // === Invoice Correction (#564, ADR-0010) ===

  /**
   * What the document reads as (D8): an Invoice Correction (a credit note
   * reducing an earlier invoice) or a Self-billed Invoice (revenue). Written
   * by the correction check after Extraction.
   */
  correctionKind?: "invoice-correction" | "self-billed-invoice" | null;

  /** The signals disagree (a reference on positive figures, or the reverse); a person decides. */
  correctionSignalsDisagree?: boolean;

  /**
   * The File this correction corrects. Points at a File, never a
   * Transaction: the Transaction that paid the original is found through
   * that File's File Connections.
   */
  correctionLink?: {
    fileId: string;
    setBy: "auto" | "suggested-accepted" | "manual";
    setAt: Timestamp;
  } | null;

  /** Files that could be the original, by Partner and amount; a person confirms one. */
  correctionSuggestions?: Array<{ fileId: string; suggestedAt: Timestamp }>;

  /** Files a person declined or unlinked as this correction's original; never linked automatically again. */
  correctionDeclinedFileIds?: string[];

  // === Receipt Link (#571, ADR-0012) ===

  /**
   * The number of the invoice whose payment this document confirms, as a
   * Receipt prints it ("Invoice number" on a receipt, "Zahlung zu Rechnung").
   * Transcribed by the Extraction; null when the document cites none. Never
   * the document's own number (`extractedInvoiceNumber`), never the number a
   * correction refers to (`extractedReferencedInvoiceNumber`).
   */
  extractedPaidInvoiceNumber?: string | null;

  /**
   * The invoice this File is the Receipt of. Held on the Receipt, points at
   * the invoice's File. While both are live and connected to the same
   * Transaction, the pair counts as one document (derived on read).
   */
  receiptLink?: {
    fileId: string;
    setBy: "auto" | "suggested-accepted" | "manual";
    setAt: Timestamp;
  } | null;

  /**
   * Files this one may pair with, by Partner, day and amount. Unoriented: a
   * suggestion names the pair, not which File is the Receipt.
   */
  receiptPairSuggestions?: Array<{ fileId: string; suggestedAt: Timestamp }>;

  /** Files a person declined or unlinked as this File's pair; written on both, never paired again. */
  receiptPairDeclinedFileIds?: string[];

  /**
   * What kind of document this is, decided by the § 11 rules at extraction
   * time and stored here rather than recomputed at read time — two readers
   * must not be able to disagree about the same document (#104).
   */
  documentType?: DocumentType;

  /** Why the classifier decided that, so a borderline call can be judged. */
  documentTypeBasis?: DocumentTypeBasis;

  /**
   * Which § 11 elements the document is missing at its amount — the list a
   * request to the supplier can name.
   */
  documentTypeMissingElements?: Section11Element[];

  /** AI-extracted VAT ID */
  extractedVatId?: string | null;

  /** AI-extracted IBAN */
  extractedIban?: string | null;

  /** AI-extracted address */
  extractedAddress?: string | null;

  /** AI-extracted website domain */
  extractedWebsite?: string | null;

  // === Extracted Entities (for counterparty determination) ===

  /**
   * The entity that issued/created the document (letterhead, sender).
   * Contains name, VAT ID, address, IBAN, website.
   */
  extractedIssuer?: ExtractedEntity | null;

  /**
   * The entity that receives the document (bill-to, recipient).
   * Contains name, VAT ID, address.
   */
  extractedRecipient?: ExtractedEntity | null;

  /**
   * The Invoicing Agent (§ 11 Abs 2 UStG): the business that WROTE this
   * document in the name of the supplier, with its own VAT ID — the footer
   * one, on the templates that print both (#156).
   *
   * Recorded so a user who reads "Uber" on the document and sees a taxi
   * operator in FiBuKI has something that says why. Never consulted to
   * derive a Partner, to match a Transaction, or in a Vorsteuer trail
   * (ADR-0003).
   *
   * Additive: absent on every File extracted before the field existed, and
   * on every single-party document.
   */
  extractedInvoicingAgent?: ExtractedEntity | null;

  /**
   * Which party matched user data (if any).
   * - "issuer" = user is the sender (outgoing invoice)
   * - "recipient" = user is the receiver (incoming invoice)
   * - null = neither matched (e.g., forwarded invoice, or no user data configured)
   */
  matchedUserAccount?: "issuer" | "recipient" | null;

  /**
   * Raw text as it appears in the document for each field.
   * Used for PDF text search/highlight (since we normalize values for storage).
   * E.g., amount might be stored as 12345 (cents) but raw is "123,45 €"
   */
  extractedRaw?: {
    date?: string | null;
    amount?: string | null;
    vatPercent?: string | null;
    partner?: string | null;
    vatId?: string | null;
    iban?: string | null;
    address?: string | null;
    website?: string | null;
    issuer?: ExtractedEntityRaw | null;
    recipient?: ExtractedEntityRaw | null;
  } | null;

  /**
   * Additional fields extracted from the document beyond standard invoice fields.
   * E.g., invoice number, due date, reference, PO number, etc.
   */
  extractedAdditionalFields?: ExtractedAdditionalField[] | null;

  /** AI-extracted text (OCR result) */
  extractedText?: string | null;

  /** AI confidence score (0-100) */
  extractionConfidence?: number | null;

  /** Whether AI extraction has been completed */
  extractionComplete: boolean;

  /** Error message if extraction failed */
  extractionError?: string | null;

  /**
   * Which Extraction Service produced the Extraction (#161): the built-in
   * Gemini or the deployment's external one. Absent on Files extracted
   * before #161, which read as Gemini.
   */
  extractionProvider?: "gemini" | "external";

  /** The service's own name and version; for Gemini, "gemini" and the model id (#161). */
  extractionService?: { name: string; version: string };

  /** The Extraction Service contract version the Extraction was made under (#161). */
  extractionContractVersion?: string;

  /**
   * When an extraction worker picked this File up (#603). Until then an
   * incomplete Extraction is only queued; after it, it is being analyzed.
   * Cleared when a Retry queues the File again.
   */
  extractionStartedAt?: Timestamp | null;

  /** Extracted field locations for overlay rendering */
  extractedFields?: ExtractedFieldLocation[];

  // === Relationships ===

  /** Transaction IDs this file is connected to (denormalized for queries) */
  transactionIds: string[];

  // === Transaction Matching ===

  /** Auto-matched transaction suggestions (stored after extraction) */
  transactionSuggestions?: TransactionSuggestion[];

  /** Whether transaction matching has been completed */
  transactionMatchComplete?: boolean;

  /** When transaction matching was last run */
  transactionMatchedAt?: Timestamp | null;

  /**
   * Transaction IDs that user dismissed as suggestions.
   * @deprecated Use dismissedTransactions instead (which includes timestamps)
   */
  dismissedTransactionIds?: string[];

  /**
   * Dismissed transaction records with timestamps and context.
   * Prevents re-suggesting these transactions to this file.
   * New format — code should handle both dismissedTransactionIds (legacy) and dismissedTransactions.
   */
  dismissedTransactions?: Array<{
    transactionId: string;
    dismissedAt: Timestamp;
    /** Confidence of the suggestion that was dismissed */
    confidence?: number | null;
    /**
     * Why the pair was rejected, when the caller gave a reason. Absent on every
     * record written before fork #93 added the field.
     */
    reason?: string | null;
  }>;

  // === Partner Matching ===

  /** Whether partner matching has been completed (triggers transaction matching) */
  partnerMatchComplete?: boolean;

  /** When partner matching was last run */
  partnerMatchedAt?: Timestamp | null;

  /** Partner suggestions from auto-matching (top 3) */
  partnerSuggestions?: PartnerSuggestion[];

  // === Partner Assignment ===

  /** Assigned partner ID (user or global) */
  partnerId?: string | null;

  /** Partner type (user = custom, global = shared) */
  partnerType?: "user" | "global" | null;

  /** How the partner was matched */
  partnerMatchedBy?: "manual" | "suggestion" | "auto" | "ai" | null;

  /** Confidence score for partner match (0-100) */
  partnerMatchConfidence?: number | null;

  // === Classification ===

  /** Whether AI classification (invoice vs not-invoice) has completed */
  classificationComplete?: boolean;

  /** AI determined this is not an invoice (tax form, spam, etc.) */
  isNotInvoice?: boolean;

  /** Reason why this is not an invoice */
  notInvoiceReason?: string | null;

  /**
   * Invoice direction: incoming (user is recipient) or outgoing (user is issuer).
   * Determined by comparing extracted partner against user data.
   */
  invoiceDirection?: InvoiceDirection;

  // === Copy (#162, ADR-0010) ===

  /**
   * This File is a Copy of that File, its original: a second File of the same
   * document. A Copy holds no File Connection and is never proposed as a
   * Match. It is a Copy only while the original is live; with the original
   * deleted it is an ordinary File again (derived on read, nothing written).
   * Always the root of the chain, never a File that is itself a Copy.
   */
  copyOfFileId?: string | null;

  /** Who recorded the Copy: the Copy check, or a person (click, chat, MCP). */
  copyRecordedBy?: "system" | "user" | null;

  copyRecordedAt?: Timestamp | null;

  /**
   * The Copy check found that this File may be a Copy of another, but did not
   * record it: marking it would take a File Connection apart, or an invoice
   * number is missing. A person accepts (mark as Copy) or declines (Not a
   * Copy). Shown only while the named File is live.
   */
  copySuggestion?: {
    originalFileId: string;
    reason: CopySuggestionReason;
    suggestedAt: Timestamp;
  } | null;

  /**
   * Standing "not a Copy" rulings: Files a person said this one is not a Copy
   * of (or the original of). Written on both Files of the pair, survives
   * re-extraction, so the pair is never suggested or recorded again. Marking
   * the pair as a Copy revokes it.
   */
  notCopyOfFileIds?: string[];

  // === Fibuki-generated invoices ===

  /** If set, this file is a Fibuki-generated invoice. Points to /invoices/{id}. */
  invoiceId?: string;

  /** When true, file was created by Fibuki (not uploaded). Bypasses extraction trigger. */
  isFibukiGenerated?: boolean;

  // === Split (#550) ===

  /** Pages in the stored PDF, read at Extraction; absent for an image. */
  pageCount?: number | null;

  /**
   * The separately issued invoices or Receipts the Extraction read in this
   * PDF, by page range. A suggestion only: the User confirms, adjusts or
   * dismisses it, and nothing splits on its own.
   */
  splitSuggestion?: {
    segments: SplitSegment[];
    pageCount: number;
  } | null;

  /** "Not a bundle": while set, re-extraction stores no split suggestion. */
  splitSuggestionDismissed?: boolean;

  /** On a part: the File it was split from, and its pages there. */
  splitFrom?: { fileId: string; pages: [number, number] } | null;

  /** On a split original: its parts, in page order. */
  splitInto?: string[] | null;

  // === Delete and Purge (ADR-0006, #268) ===

  /** Deleting hides the File: set on delete, cleared by restore. A deleted
   * File is not re-imported by a Sync. */
  deletedAt?: Timestamp | null;

  /**
   * The File was attached to at least one Transaction when it was deleted.
   * Stamped by the delete, because the delete clears `transactionIds` — the
   * Purge confirmation reads its BAO § 132 retention warning from this.
   * Absent on Files deleted before the field existed, and on Files that were
   * not attached.
   */
  hadTransactionConnections?: boolean;

  /**
   * The File was purged: the document and its stored bytes are destroyed, and
   * this record is a skeleton keeping only the keys deduplication needs.
   * A purged File shows in no view and cannot be restored.
   */
  purgedAt?: Timestamp | null;

  // === Metadata ===

  uploadedAt: Timestamp;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/**
 * Why the Copy check only suggested a Copy (#162): marking would take a File
 * Connection apart, an invoice number is missing, or the one-time pass found
 * the pair (same bytes, or a re-send hidden as "not an invoice").
 */
export type CopySuggestionReason =
  | "connected"
  | "no-invoice-number"
  | "same-content"
  | "marked-not-invoice";

/**
 * Junction collection for File <-> Transaction relationship
 * Collection: /fileConnections/{id}
 *
 * This exists for:
 * 1. Querying "all files for a transaction" efficiently
 * 2. Querying "all transactions for a file" efficiently
 * 3. Storing connection metadata (when connected, how matched)
 */
export interface FileConnection {
  id: string;

  fileId: string;
  transactionId: string;
  userId: string;

  /** How this connection was made */
  connectionType:
    | "manual"
    | "auto_matched"
    | "suggestion_accepted"
    | "gmail_import"
    | "gmail_html_conversion"
    | "email_inbound";

  /** Which matching criteria led to the match (for auto/suggestion) */
  matchSources?: TransactionMatchSource[];

  /** AI confidence if auto-matched (0-100) */
  matchConfidence?: number | null;

  /**
   * Why an auto-connection was permitted, when it was not the ordinary
   * full-amount case (#242). `remainder_same_day`: the File closed the
   * Transaction's Remainder and carried the same extracted date as every File
   * already on it — see
   * [ADR-0008](../docs/adr/0008-remainder-auto-connect-is-same-day-only.md).
   * `paired` (#571): the File followed the other File of its Receipt Link
   * onto the Transaction, past the Coverage gate (ADR-0012 rule 6).
   * `instalment` (#615): one payment of several of the File, its amount a
   * printed instalment or the exact close of the File's Outstanding amount —
   * see [ADR-0013](../docs/adr/0013-an-instalment-auto-connects-only-on-printed-evidence.md).
   * `refund_original` (#882): a paid purchase File on its Partner's refund
   * line, which gives back its full total and has no other candidate — see
   * [ADR-0010](../docs/adr/0010-an-invoice-correction-is-filed-only-with-its-original.md) (D9).
   * `combined_exact` (#881): one File of a Combined Match that connected by
   * itself as the only set adding up to the Transaction to the cent; the set's
   * File Connections share a `combinedMatchId` — see
   * [ADR-0020](../docs/adr/0020-a-combined-match-auto-connects-when-it-is-the-only-exact-set.md).
   * Absent on every other Connection, including a full-amount auto-connect.
   */
  autoConnectReason?: "remainder_same_day" | "paired" | "instalment" | "refund_original" | "combined_exact";

  /**
   * The Combined Match this Connection is one File of (#875, #881): shared by
   * the set's File Connections, accepted or connected by itself. Unlinking one
   * File leaves the others and their id as they are.
   */
  combinedMatchId?: string;

  /** Score breakdown by factor (amount, date, partner, iban, reference, hint) */
  scoreBreakdown?: {
    amount: number;
    date: number;
    partner: number;
    iban: number;
    reference: number;
    hint: number;
  };

  /** Whether this transaction was in the file's suggestions at time of manual connection */
  wasSuggested?: boolean;

  /** Confidence of the suggestion at time of manual connection */
  suggestedConfidence?: number | null;

  /** Rank in suggestions list at time of manual connection (0-indexed) */
  suggestedRank?: number | null;

  // === Source Tracking (how the file was found during connection) ===

  /** Where the file was found when connecting */
  sourceType?: FileSourceType;

  /** The search pattern/query used to find this file */
  searchPattern?: string;

  /** For Gmail: which integration (account) was searched */
  gmailIntegrationId?: string;

  /** For Gmail: integration email */
  gmailIntegrationEmail?: string;

  /** For mail: provider message id containing the attachment */
  mailMessageId?: string;

  /** For Gmail: sender email address */
  gmailMessageFrom?: string;

  /** For Gmail: sender display name */
  gmailMessageFromName?: string;

  /** Type of result selected during the connection */
  resultType?: FileSourceResultType;

  createdAt: Timestamp;
}

/**
 * Filters for file queries
 */
export interface FileFilters {
  /** Text search in file name, extracted partner, invoice number and amount */
  search?: string;

  /**
   * Filter by connection status. false ("Unassigned") leaves Copies out: a
   * Copy is never work (#162).
   */
  hasConnections?: boolean;

  /** The Connections chip's third value (#162): only Files that are a Copy right now. */
  copiesOnly?: boolean;

  /** Filter by extraction status */
  extractionComplete?: boolean;

  /** Date range for upload date */
  uploadedFrom?: Date;
  uploadedTo?: Date;

  /** Date range for extracted document date */
  extractedDateFrom?: Date;
  extractedDateTo?: Date;

  /** Include soft-deleted files (default: false) */
  includeDeleted?: boolean;

  /**
   * The deleted-files view (#268): only deleted Files, in the same table with
   * the same filters. Purge is reachable from this view and nowhere else.
   * Wins over `includeDeleted`.
   */
  deletedOnly?: boolean;

  /**
   * Operations layer (`listFiles`) only: true = only files marked not-invoice,
   * false = hide them. The Files page filters on `documentTypes` instead.
   */
  isNotInvoice?: boolean;

  /**
   * Files page Document chip (#250): keep only these Document Types. Absent =
   * every type. A File with no stored type counts as `unknown`.
   */
  documentTypes?: DocumentType[];

  /** Filter by assigned partner IDs */
  partnerIds?: string[];

  /**
   * Filter by partner state: true = has a partner, false = has none.
   * Ignored when partnerIds picks specific partners — those win.
   */
  hasPartner?: boolean;

  /**
   * The Files page Type chip (#519): income = outgoing invoices, expense =
   * incoming ones, not-invoice = Files marked not a financial document. Income
   * and expense never include a not-invoice File. undetermined = Files not
   * marked not-an-invoice with no direction yet.
   */
  amountType?: "all" | "income" | "expense" | "not-invoice" | "undetermined";
}

/**
 * Form data for creating a file record (after upload to storage)
 */
export interface FileCreateData {
  fileName: string;
  fileType: string;
  fileSize: number;
  storagePath: string;
  downloadUrl: string;
  thumbnailUrl?: string;
  /**
   * SHA-256 of the uploaded bytes. Required: the write refuses a File without
   * one, because a record with no hash can never be recognised as a copy (#182).
   */
  contentHash: string;

  // Source tracking
  sourceType?: "upload" | "gmail" | "gmail_html_invoice" | "gmail_invoice_link" | "browser" | "email_inbound" | "email_inbound_body" | "fibuki_invoice" | "dropbox" | "gdrive";
  sourceSearchPattern?: string;
  sourceResultType?: FileSourceResultType;
  sourceUrl?: string;
  sourceDomain?: string;
  sourceRunId?: string;
  sourceCollectorId?: string;
  mailMessageId?: string;
  gmailIntegrationId?: string;
  gmailIntegrationEmail?: string;
  gmailSubject?: string;
  mailAttachmentId?: string;
  gmailSenderEmail?: string;
  gmailSenderDomain?: string;
  gmailSenderName?: string;
  gmailEmailDate?: Date;

  // Inbound email tracking
  inboundEmailId?: string;
  inboundEmailAddress?: string;
  inboundMessageId?: string;
  inboundFrom?: string;
  inboundFromName?: string;
  inboundSubject?: string;
  inboundReceivedAt?: Date;
}


/**
 * Location of an extracted field on the document for overlay rendering
 */
export interface ExtractedFieldLocation {
  /** Which field this location refers to */
  field: "date" | "amount" | "currency" | "vatPercent" | "partner" | "vatId" | "iban" | "address";

  /** The extracted value as text */
  value: string;

  /** Confidence score (0-1) */
  confidence: number;

  /** Bounding box for overlay rendering */
  boundingBox?: {
    /** Normalized coordinates (0-1) */
    vertices: Array<{ x: number; y: number }>;
    /** Page index for multi-page PDFs */
    pageIndex: number;
  };
}

/**
 * An additional field extracted from a document beyond the standard invoice fields.
 * Used for invoice numbers, due dates, references, etc.
 *
 * Extraction only ever writes a field whose `key` is in the closed vocabulary
 * (#252). `key` is optional here because two other kinds of record exist: rows
 * a person typed into the panel by hand, and rows stored before the vocabulary
 * closed.
 */
/**
 * A QR code on the document, decoded by the model and parsed by format
 * (#540). Mirrors `ParsedQrCode` in functions/src/extraction/qrCodes.ts.
 */
export interface ExtractedQrCode {
  format: "rksv" | "epc" | "swissQr" | "url" | "unknown";
  payload: string;
  /**
   * How the payload was decoded (#161): by a barcode decoder, or transcribed
   * by a model. Absent on codes stored before the field existed: "model".
   */
  decodedBy?: "barcode" | "model";
  cashRegisterId?: string;
  receiptNumber?: string;
  date?: string;
  /** Per RKSV bucket; `rate` is null for Null and Besonders, which name no single rate (#166). */
  grossByRate?: Array<{
    bucket: "normal" | "reduced1" | "reduced2" | "zero" | "special";
    rate: number | null;
    gross: number;
  }>;
  /** RKSV: the till marks this receipt as a cancellation or a training receipt (#166). */
  receiptKind?: "cancellation" | "training";
  payeeName?: string;
  iban?: string;
  amount?: number;
  currency?: string;
  reference?: string;
  country?: string;
}

export interface ExtractedAdditionalField {
  /**
   * Canonical key from the extraction vocabulary (functions/src/extraction/fieldVocabulary.ts) — "invoiceNumber",
   * "customerNumber", "dueDate", "paymentTerms", "orderNumber",
   * "deliveryNoteNumber", "referenceNumber", "poNumber".
   */
  key?: string;

  /** The label as the document prints it (e.g., "Rechnungsnummer", "Due Date") */
  label: string;

  /** The extracted value */
  value: string;

  /** Raw text as it appears in the document (for PDF search) */
  rawValue?: string;
}
