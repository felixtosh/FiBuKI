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
import { platformOfBankLine, platformsOfDocument, soldThroughPhrasesIn } from "../platforms";
import { stripGenericBankingTerms } from "../genericBankingTerms";

const day = (iso: string) => Timestamp.fromDate(new Date(`${iso}T00:00:00Z`));
const AUTO = SCORING_CONFIG.AUTO_MATCH_THRESHOLD;

/** A receipt as stored: the seller is its Partner; a Platform, if any, wrote it or issued it. */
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

/** A marketplace receipt Amazon wrote in the seller's name (§ 11 Abs 2 UStG). */
const amazonSeller = receipt({
  extractedPartner: "Shenzhen Lianchuang Trading Co., Ltd.",
  extractedIssuer: { name: "Shenzhen Lianchuang Trading Co., Ltd.", vatId: null, address: null },
  extractedInvoicingAgent: { name: "Amazon EU S.à r.l.", vatId: "LU20260743", address: null },
  extractedText: "Rechnung\nVerkauft von Shenzhen Lianchuang Trading Co., Ltd.\nAusgestellt von Amazon EU S.à r.l.",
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
      extractedInvoicingAgent: { name: "Vacaciones eDreams S.L.", vatId: "ESB61965778", address: null },
      extractedText: "Ihre Buchungsbestätigung bei eDreams\nBuchungsnummer 12345",
    });

    const match = score(file, charge("OPODO LTD LONDON"));

    expect(match.confidence).toBeGreaterThanOrEqual(AUTO);
    expect(match.breakdown.platform).toBe("eDreams/Opodo");
  });

  it("an AliExpress seller's receipt against the AliExpress charge", () => {
    const file = receipt({
      extractedPartner: "Guangzhou Store",
      extractedInvoicingAgent: { name: "AliExpress E-Commerce One Pte. Ltd.", vatId: null, address: null },
    });

    expect(score(file, charge("ALIEXPRESS.COM LUXEMBOURG")).confidence).toBeGreaterThanOrEqual(AUTO);
  });

  it("a receipt the Platform issued itself (Amazon selling its own stock) has it as its Platform", () => {
    const file = receipt({
      extractedPartner: "Amazon EU S.à r.l.",
      extractedIssuer: { name: "Amazon EU S.à r.l.", vatId: "LU20260743", address: null },
    });

    expect(score(file, charge("IBA DE*12345")).matchSources).toContain("platform");
  });

  it("a seller's invoice whose only Amazon mention is the marketplace footer is sold through Amazon", () => {
    const file = receipt({
      extractedPartner: "Shenzhen Beispiel Handel Co., Ltd.",
      extractedIssuer: { name: "Shenzhen Beispiel Handel Co., Ltd.", vatId: null, address: null },
      extractedText:
        "Rechnung\nUSB-C Ladekabel 2m\nUm unseren Kundenservice zu kontaktieren, besuche www.amazon.de/contact-us",
    });

    const match = score(file, charge("AMZN Mktp DE*2K4LX7Q15"));

    expect(match.matchSources).toContain("platform");
    expect(match.breakdown.platform).toBe("Amazon");
    expect(match.confidence).toBe(92);
  });

  it("a seller's receipt that only mentions Amazon in its text is not sold through it (#889)", () => {
    // A product name or a delivery note does not make Amazon the seller's Platform.
    const file = receipt({
      extractedPartner: "Elektro Huber e.U.",
      extractedIssuer: { name: "Elektro Huber e.U.", vatId: null, address: null },
      extractedText:
        "Rechnung\nHülle für Amazon Echo\nLadegerät, amazon basics kompatibel\nVersand mit Amazon Logistics",
    });

    const match = score(file, charge("AMZN Mktp DE*2K4LX7Q15"));

    expect(match.matchSources).not.toContain("platform");
    expect(match.confidence).toBe(77);
  });

  it("a store's receipt with AliExpress's third-party-seller notice is sold through AliExpress", () => {
    const file = receipt({
      extractedPartner: "Beispiel Lighting Official Store",
      extractedIssuer: { name: "Beispiel Lighting Official Store", vatId: null, address: null },
      extractedText:
        "AliExpress\nLED strip 5m\n1. Items are sold by a third-party seller, not AliExpress. For more information on the seller, please check on",
    });

    const match = score(file, charge("ALIEXPRESS.COM"));

    expect(match.matchSources).toContain("platform");
    expect(match.breakdown.platform).toBe("AliExpress");
  });

  it("an AliExpress or eDreams mention in the text alone is no Platform either (#889)", () => {
    const ali = score(receipt({ extractedText: "AliExpress order 8123" }), charge("ALIEXPRESS.COM"));
    const edreams = score(receipt({ extractedText: "Ihre Buchungsbestätigung bei eDreams" }), charge("OPODO LTD"));

    expect(ali.matchSources).not.toContain("platform");
    expect(edreams.matchSources).not.toContain("platform");
  });

  it("a Platform learned from earlier connections counts as one that wrote the document", () => {
    // Its text names Amazon; only what the seller's Partner learned makes it a Platform receipt.
    const file = receipt({ extractedPartner: "Kleiner Versandhandel GmbH", extractedText: "Hülle für Amazon Echo" });

    expect(score(file, charge("AMZN Mktp DE*X")).confidence).toBe(77);
    expect(score(file, charge("AMZN Mktp DE*X"), ["amazon"]).confidence).toBeGreaterThanOrEqual(AUTO);
  });

  it("never stacks with a Partner name Score", () => {
    // The File's own name already matches the line: the Partner Score applies, the Platform adds nothing.
    const file = receipt({
      extractedPartner: "Amazon",
      extractedIssuer: { name: "Amazon EU S.à r.l.", vatId: null, address: null },
    });
    const withPlatform = score(file, charge("AMAZON.DE"));
    const withoutPlatform = score({ ...file, extractedIssuer: null }, charge("AMAZON.DE"));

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

describe("a document says it was sold through a Platform", () => {
  it.each([
    "Um unseren Kundenservice zu kontaktieren, besuche www.amazon.de/contact-us",
    "Kundenservice: amazon.at/contact-us",
    "Contact us at https://www.amazon.co.uk/contact-us",
    "Service client : http://amazon.fr/contact-us",
    "Servizio clienti www.amazon.it/contact-us",
    "Atención al cliente amazon.es/contact-us",
    "Customer service: amazon.com/contact-us",
    "Bestellt über Amazon",
    "Verkauft von Beispiel Handel GmbH über Amazon",
    "Sold by Example Trading Ltd. via Amazon",
    "sold by Example Trading Ltd. through Amazon.co.uk",
    "Amazon Marketplace",
  ])("%s", (text) => {
    expect(platformsOfDocument({ extractedText: `Rechnung\n${text}\nSumme 23,99` })).toEqual(["amazon"]);
  });

  it.each([
    "Hülle für Amazon Echo",
    "amazon basics kompatibel",
    "Versand mit Amazon Logistics",
    "www.amazon.de",
    "notamazon.de/contact-us",
    "AliExpress order 8123",
    "Ihre Buchungsbestätigung bei eDreams",
  ])("%s names none", (text) => {
    expect(platformsOfDocument({ extractedText: text })).toEqual([]);
  });

  it("gives the replay the phrases as printed, and only them", () => {
    expect(
      soldThroughPhrasesIn("Rechnung 4711\nKabel\nUm unseren Kundenservice zu kontaktieren, besuche www.amazon.de/contact-us")
    ).toEqual(["www.amazon.de/contact-us"]);
    expect(soldThroughPhrasesIn("Hülle für Amazon Echo")).toEqual([]);
  });
});

describe("platform noise is a generic banking term", () => {
  it("strips MKTP and PENDING from the bank line before names are compared", () => {
    expect(stripGenericBankingTerms("AMZN Mktp DE")).toBe("amzn de");
    expect(stripGenericBankingTerms("UBR* PENDING.UBER.COM")).toBe("ubr* .uber.com");
  });
});
