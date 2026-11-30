/**
 * The payee rule (#550, ADR-0011): which Partner a Transaction gets from the
 * Files connected to it.
 *
 * A Transaction's Partner is the payee, the business the money went to. A
 * File's Partner is the supplier, the business that did the work (ADR-0003).
 * They differ on a marketplace charge (one Amazon line, three sellers) and on
 * an Uber ride (Uber is paid, the taxi operator did the work), so a File's
 * Partner never overwrites a Transaction's. It may fill an empty one, and only
 * when every File on the Transaction names the same Partner.
 *
 * A Platform's charge (an `AMZN Mktp` line, an Uber ride) is never filled
 * from its Files (#887): their Partner is the seller or driver company the
 * Platform collected for (ADR-0019), not the payee, and a seller taken onto
 * the line would match the next Platform charge against that one seller. The
 * line keeps no Partner until Partner matching gives it the Platform.
 *
 * Nothing flows the other way: the payee is not evidence of the supplier, so a
 * File without a Partner waits for Partner matching or a person.
 *
 * Pure, with no database import, so the connect step in the browser and the
 * server writers apply the identical rule.
 */

import { platformOfBankLine, type BankLineFields } from "../matching/platforms";

/** A connected File's Partner, as stored on the File. */
export interface FilePartnerRef {
  partnerId?: string | null;
  partnerType?: string | null;
  partnerMatchConfidence?: number | null;
}

/** The Partner fields a fill writes onto the Transaction. */
export interface PayeeFill {
  partnerId: string;
  partnerType: string;
  partnerMatchedBy: "auto";
  partnerMatchConfidence: number | null;
}

/**
 * The Partner every File names, or null when they do not all name one and
 * the same. A File without a Partner names none, so it blocks agreement.
 */
export function agreedFilePartnerId(files: readonly FilePartnerRef[]): string | null {
  if (files.length === 0) return null;
  const first = files[0].partnerId ?? null;
  if (!first) return null;
  return files.every((f) => (f.partnerId ?? null) === first) ? first : null;
}

/**
 * A Transaction as the payee rule reads it: its Partner and its whole bank
 * line, which says whether a Platform is the payee (#887). Every field is
 * required, null when the line has none, so a caller cannot pass the Partner
 * alone and skip the Platform check; `payeeLineOf` reads one from a stored
 * Transaction.
 */
export type PayeeLine = { partnerId: string | null } & { [K in keyof BankLineFields]-?: BankLineFields[K] };

const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** A stored Transaction's Partner and bank line, as the payee rule reads them. */
export function payeeLineOf(data: Record<string, unknown>): PayeeLine {
  return {
    partnerId: textOrNull(data.partnerId) || null,
    name: textOrNull(data.name),
    partner: textOrNull(data.partner),
    partnerName: textOrNull(data.partnerName),
  };
}

/**
 * What a Transaction's Partner becomes from its connected Files: the fill to
 * write, or null to leave the Transaction as it is.
 *
 * `transaction` carries its bank line, which says whether a Platform is the
 * payee (`payeeLineOf`). `files` is every File connected to the Transaction once the current change
 * has landed, the one being connected included.
 */
export function payeeFillFromFiles(
  transaction: PayeeLine,
  files: readonly FilePartnerRef[]
): PayeeFill | null {
  if (transaction.partnerId) return null;
  if (platformOfBankLine(transaction)) return null;
  const agreed = agreedFilePartnerId(files);
  if (!agreed) return null;
  const source = files.find((f) => f.partnerId === agreed)!;
  return {
    partnerId: agreed,
    partnerType: source.partnerType ?? "user",
    partnerMatchedBy: "auto",
    partnerMatchConfidence: source.partnerMatchConfidence ?? null,
  };
}

/**
 * The Partner a BMD Export books a Transaction to (its Personenkonto): the
 * Partner every connected File names when they agree, so a one-supplier line
 * books to its supplier as it did before the payee rule; the Transaction's
 * Partner, the payee, otherwise, including when no File has a Partner.
 */
export function personenkontoPartnerId(
  transactionPartnerId: string | null | undefined,
  files: readonly FilePartnerRef[]
): string | null {
  return agreedFilePartnerId(files) ?? transactionPartnerId ?? null;
}
