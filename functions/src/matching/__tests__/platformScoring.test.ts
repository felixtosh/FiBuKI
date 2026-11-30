/**
 * #876: a Platform payee (Amazon, Uber, Bolt, eDreams/Opodo, AliExpress)
 * matches the receipts sold through it.
 *
 * A receipt names the seller or the driver's company; the bank line names the
 * Platform that collected the money. With the exact amount, dated the day
 * before, that pair scored 40 + 22 + 15 = 77 and stayed a suggestion. A
 * Platform hit is a Partner-level Score, so it clears the auto threshold.
 *
 * Driven as the matcher drives the core: stored File and Transaction records
 * in, through the matcher's own readers, a Match out.
 */

import { describe, it, expect } from "vitest";
import { Timestamp } from "firebase-admin/firestore";
import {
  SCORING_CONFIG,
  scoreTransaction,
  toFileMatchingData,
  toTransactionData,
} from "../transactionScoring";
import { platformOfBankLine, platformsOfDocument } from "../platforms";
import { stripGenericBankingTerms } from "../genericBankingTerms";

const day = (iso: string) => Timestamp.fromDate(new Date(`${iso}T00:00:00Z`));
const AUTO = SCORING_CONFIG.AUTO_MATCH_THRESHOLD;

/** A receipt as stored: the seller is its Partner, the Platform only on the page. */
function receipt(fields: Record<string, unknown>) {
  return {
    extractedAmount: 2399,
    extractedCurrency: "EUR",
    extractedDate: day("2025-06-10"),
    partnerId: "p-seller",
    ...fields,
  };
}

function charge(name: string, fields: Record<string, unknown> = {}) {
  return { amount: -2399, currency: "EUR", date: day("2025-06-11"), name, partnerId: "p-platform", ...fields };
}

function score(file: Record<string, unknown>, tx: Record<string, unknown>, learned: string[] = []) {
  const data = toFileMatchingData(file);
  return scoreTransaction({ ...data, platforms: [...(data.platforms ?? []), ...learned] }, toTransactionData("t-1", tx));
}

const amazonSeller = receipt({
  extractedPartner: "Shenzhen Lianchuang Trading Co., Ltd.",
  extractedText: "Rechnung\nVerkauft von Shenzhen Lianchuang Trading Co., Ltd.\nBestellt über Amazon.de",
});

describe("a Platform payee matches the receipts sold through it", () => {
  it("an Amazon seller's receipt against AMZN Mktp, exact amount, next day, reaches the auto threshold", () => {
    const match = score(amazonSeller, charge("AMZN Mktp DE*2K4LX7Q15"));

    expect(match.confidence).toBeGreaterThanOrEqual(AUTO);
    expect(match.matchSources).toContain("platform");
    expect(match.matchSources).not.toContain("partner");
    expect(match.breakdown.platform).toBe("Amazon");
  });

  it("was 77 without the Platform: the same pair against a line that names no Platform", () => {
    expect(score(amazonSeller, charge("KARTENZAHLUNG 4711")).confidence).toBe(77);
  });

  it("the same with a 2% amount difference does not reach it", () => {
    const match = score({ ...amazonSeller, extractedAmount: 2448 }, charge("AMZN Mktp DE*2K4LX7Q15"));

    expect(match.confidence).toBeLessThan(AUTO);
  });

  it("even a 1% difference on the same day does not reach it: only an exact amount gets the last push", () => {
    const match = score({ ...amazonSeller, extractedAmount: 2420 }, charge("AMZN Mktp DE*X", { date: day("2025-06-10") }));

    expect(match.matchSources).toContain("platform");
    expect(match.confidence).toBeLessThan(AUTO);
  });

  it("an Uber receipt naming the driver's company, written by Uber, against UBR* PENDING.UBER.COM", () => {
    const file = receipt({
      extractedPartner: "Taxi Muster GmbH",
      extractedInvoicingAgent: { name: "Uber B.V.", vatId: "NL852071589B01", address: null },
    });

    const match = score(file, charge("UBR* PENDING.UBER.COM"));

    expect(match.confidence).toBeGreaterThanOrEqual(AUTO);
    expect(match.breakdown.platform).toBe("Uber");
  });

  it("a Bolt receipt against its Bolt charge", () => {
    const file = receipt({
      extractedPartner: "Fahrtendienst Huber e.U.",
      extractedInvoicingAgent: { name: "Bolt Operations OÜ", vatId: null, address: null },
    });

    expect(score(file, charge("BOLT.EU/O/2506111234")).confidence).toBeGreaterThanOrEqual(AUTO);
  });

  it("an eDreams booking against an Opodo charge: one agency group", () => {
    const file = receipt({
      extractedPartner: "Austrian Airlines AG",
      extractedText: "Ihre Buchungsbestätigung bei eDreams\nBuchungsnummer 12345",
    });

    const match = score(file, charge("OPODO LTD LONDON"));

    expect(match.confidence).toBeGreaterThanOrEqual(AUTO);
    expect(match.breakdown.platform).toBe("eDreams/Opodo");
  });

  it("an AliExpress seller's receipt against the AliExpress charge", () => {
    const file = receipt({ extractedPartner: "Guangzhou Store", extractedText: "AliExpress order 8123" });

    expect(score(file, charge("ALIEXPRESS.COM LUXEMBOURG")).confidence).toBeGreaterThanOrEqual(AUTO);
  });

  it("a Platform learned from earlier connections counts as one named on the document", () => {
    const file = receipt({ extractedPartner: "Kleiner Versandhandel GmbH" });

    expect(score(file, charge("AMZN Mktp DE*X")).confidence).toBe(77);
    expect(score(file, charge("AMZN Mktp DE*X"), ["amazon"]).confidence).toBeGreaterThanOrEqual(AUTO);
  });

  it("never stacks with a Partner name Score", () => {
    // The File's own name already matches the line: the Partner Score applies, the Platform adds nothing.
    const file = receipt({ extractedPartner: "Amazon", extractedText: "Amazon.de Bestellung" });
    const withPlatform = score(file, charge("AMAZON.DE"));
    const withoutPlatform = score({ ...file, extractedText: null }, charge("AMAZON.DE"));

    expect(withPlatform.matchSources).toContain("partner");
    expect(withPlatform.matchSources).not.toContain("platform");
    expect(withPlatform.confidence).toBe(withoutPlatform.confidence);
  });

  it("a different Platform on each side is no hit", () => {
    expect(score(amazonSeller, charge("UBR* PENDING.UBER.COM")).matchSources).not.toContain("platform");
  });
});

describe("which bank line is a Platform payee", () => {
  it.each([
    ["AMZN Mktp DE*2K4LX7Q15", "amazon"],
    ["AMAZON.DE*RT5", "amazon"],
    ["IBA DE*12345", "amazon"],
    ["UBR* PENDING.UBER.COM", "uber"],
    ["UBER *TRIP HELP.UBER.COM", "uber"],
    ["BOLT.EU/O/2506111234", "bolt"],
    ["BOLT*TAXI TALLINN", "bolt"],
    ["OPODO LTD", "edreams-odigeo"],
    ["eDreams 8812", "edreams-odigeo"],
    ["ALIEXPRESS.COM", "aliexpress"],
  ])("%s is %s", (name, id) => {
    expect(platformOfBankLine({ name })?.id).toBe(id);
  });

  it.each(["AWS EMEA", "AMAZON WEB SERVICES EMEA SARL", "UBERALL GMBH", "BILLA DANKT", "BOLTENSTERN KG"])(
    "%s is none",
    (name) => {
      expect(platformOfBankLine({ name })).toBeNull();
    }
  );

  it("German text that lost its umlaut names no Uber", () => {
    expect(platformsOfDocument({ extractedText: "Lieferung uber die Strasse" })).toEqual([]);
  });
});

describe("platform noise is a generic banking term", () => {
  it("strips MKTP and PENDING from the bank line before names are compared", () => {
    expect(stripGenericBankingTerms("AMZN Mktp DE")).toBe("amzn de");
    expect(stripGenericBankingTerms("UBR* PENDING.UBER.COM")).toBe("ubr* .uber.com");
  });
});
