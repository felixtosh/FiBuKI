/**
 * #842: the Partner name matcher found a short name anywhere in the bank
 * line. "AWS" matched inside "Lawson", and "H&M", normalised to "h m",
 * matched any line with an "h" before an "m" ("Smith Media"). A short name,
 * or one holding a single letter between separators, now matches only as
 * whole words of the line (a letter run into digits is two words); longer
 * names match as before. Every case asserts the score and whether it
 * auto-applies, so a change in either direction shows.
 *
 * Every bank line here is invented for the test. None is taken from a real
 * account.
 */

import { describe, it, expect } from "vitest";
import {
  AUTO_APPLY_THRESHOLD,
  calculateCompanyNameSimilarity,
  matchTransaction,
  normalizeCompanyName,
  PartnerData,
  TransactionData,
} from "../../utils/partner-matcher";
import { PRESET_PARTNERS } from "../../../../lib/data/preset-partners";

const tx = (o: Partial<TransactionData>): TransactionData => ({
  id: "t1",
  partner: null,
  partnerIban: null,
  name: "",
  reference: null,
  ...o,
});

const partner = (name: string, aliases: string[] = []): PartnerData => ({ id: name, name, aliases, ibans: [] });

const PRESETS: PartnerData[] = PRESET_PARTNERS.map((p) => ({
  id: p.name,
  name: p.name,
  aliases: p.aliases,
  ibans: [],
  website: p.website,
  patterns: p.patterns,
}));

const AWS = partner("Amazon Web Services, Inc.", ["AWS"]);
const HM = partner("H&M Austria", ["H&M"]);
const SPAR = partner("SPAR Österreichische Warenhandels-AG", ["SPAR"]);
const CISCO = partner("Cisco Systems, Inc.", ["Cisco"]);
const BAWAG = partner("BAWAG Group AG", ["BAWAG"]);
const NETFLIX = partner("Netflix", []);
const BILLA = partner("BILLA", []);
const OMV = partner("OMV AG", ["OMV"]);

/** Each match as "Partner name/confidence", best first; "+" marks one that auto-applies. */
function scores(o: Partial<TransactionData>, users: PartnerData[], globals: PartnerData[] = []): string[] {
  return matchTransaction(tx(o), users, globals).map(
    (m) => `${m.partnerName}/${m.confidence}${m.confidence >= AUTO_APPLY_THRESHOLD ? "+" : ""}`
  );
}
const onName = (line: string, ps: PartnerData[]) => scores({ name: line }, ps);
const onPartner = (line: string, ps: PartnerData[]) => scores({ name: "Kartenzahlung", partner: line }, ps);
const preset = (line: string) => scores({ name: line }, [], PRESETS);

describe("a short name matches only as whole words (#842)", () => {
  it("'Lawson' does not match the alias AWS", () => {
    expect(onName("Lawson EMEA Ltd", [AWS])).toEqual([]);
    expect(onPartner("Lawson EMEA Ltd", [AWS])).toEqual([]);
    expect(onName("LAWSON", [AWS])).toEqual([]);
    // Main: Amazon Web Services 86, a suggestion.
    expect(preset("Lawson EMEA Ltd")).toEqual([]);
  });

  it("'AWS EMEA' still matches AWS", () => {
    expect(onName("AWS EMEA", [AWS])).toEqual(["Amazon Web Services, Inc./86"]);
    expect(onName("aws.amazon.com 1234", [AWS])).toEqual(["Amazon Web Services, Inc./86"]);
    expect(preset("AWS EMEA")).toEqual(["Amazon Web Services, Inc./92+"]);
  });

  it("H&M matches its own spellings only, each at its score on main", () => {
    expect(onName("H&M", [HM])).toEqual(["H&M Austria/94+"]);
    expect(onName("H&M Wien Mariahilf", [HM])).toEqual(["H&M Austria/74"]);
    expect(onName("H & M 1234", [HM])).toEqual(["H&M Austria/78"]);
    expect(onName("H+M FIL 0815", [HM])).toEqual(["H&M Austria/76"]);
    expect(onName("H&M0123", [HM])).toEqual(["H&M Austria/80"]);
    for (const line of ["Smith Media GmbH", "Zahlung Bach Musik"]) {
      expect(onName(line, [HM]), line).toEqual([]);
      expect(onPartner(line, [HM]), line).toEqual([]);
    }
    // Main: H&M Austria 86 on "Smith Media".
    expect(preset("Smith Media")).toEqual([]);
  });

  it("'SPAR' is not found inside 'Sparkasse'", () => {
    expect(onName("Sparkasse Wien Kontoführung", [SPAR])).toEqual([]);
    expect(onName("SPAR DANKT 4711", [SPAR])).toEqual(["SPAR Österreichische Warenhandels-AG/86"]);
    // Main: Erste 86 and SPAR 86.
    expect(preset("Sparkasse Wien")).toEqual(["Erste Group Bank AG/86"]);
  });

  it("a longer name is still found inside a word run together, as before", () => {
    expect(onName("PAYPAL *NETFLIXCOM", [NETFLIX])).toEqual(["Netflix/86"]);
  });

  it("a short name run into digits still matches, as on main", () => {
    expect(onName("BILLA0123", [BILLA])).toEqual(["BILLA/86"]);
    expect(onName("POS 0123 BILLA0123 K1", [BILLA])).toEqual(["BILLA/86"]);
    expect(onName("OMV1234", [OMV])).toEqual(["OMV AG/90+"]);
    expect(preset("OMV1234")).toEqual(["OMV AG/90+"]);
    for (const line of ["BIPA1234", "PENNY1234", "BILLA0123"]) {
      expect(preset(line), line).toEqual(["REWE International AG/86"]);
    }
  });

  it("a short name run into letters is lost (accepted): 'LIDLDANKT' was Lidl 86 on main", () => {
    expect(preset("LIDLDANKT")).toEqual([]);
    expect(preset("LIDL DANKT")).toEqual(["Lidl Österreich GmbH/86"]);
  });

  it("the similarity score does not count a short name inside a longer word", () => {
    expect(calculateCompanyNameSimilarity("Lawson EMEA Ltd", "AWS")).toBeLessThan(60);
    expect(calculateCompanyNameSimilarity("Smith Media", "H&M")).toBeLessThan(60);
    expect(calculateCompanyNameSimilarity("AWS EMEA", "AWS")).toBe(84);
  });
});

describe("an exact name keeps the score of main (#842)", () => {
  // Main scored these 100 through the similarity (the line equals the name
  // once normalised), 90 with auto-apply. Found as whole words first, they
  // would drop to 86.
  it.each([
    ["ÖBB", "Österreichische Bundesbahnen/90+"],
    ["ARBÖ", "ARBÖ/90+"],
    ["BA-CA", "Bank Austria/90+"],
    ["GPT-4", "OpenAI, LLC/90+"],
    ["BP p.l.c.", "BP p.l.c./90+"],
  ])("%s -> %s", (line, expected) => {
    expect(preset(line)[0]).toBe(expected);
  });

  it("a User Partner 'H&M' on the line 'H&M' auto-applies", () => {
    expect(onName("H&M", [partner("H&M")])).toEqual(["H&M/90+"]);
  });

  it("the two lines that would tie land on the preset of main", () => {
    expect(preset("T-MOBILE AUSTRIA GMBH")).toEqual(["Magenta Telekom/90+", "Deutsche Telekom AG/81"]);
    expect(preset("H&M Hennes & Mauritz AB")).toEqual(["H&M Hennes & Mauritz AB/90+", "H&M Austria/84"]);
  });

  it("a plain containment line is not lifted beyond main", () => {
    expect(preset("OMV 1234 WIEN")).toEqual(["OMV AG/90+"]);
    expect(onName("OMV 1234 WIEN", [partner("OMV")])).toEqual(["OMV/86"]);
  });
});

describe("a card scheme is no name evidence inside a longer line (#842)", () => {
  // "Visa Inc." normalised to "vi" on main and never matched; once it is
  // "visa", name and alias would agree on every Visa card line at 90.
  it("Visa and Mastercard are not found in a card line", () => {
    expect(preset("VISA BILLA DANKT 0123")).toEqual(["REWE International AG/86"]);
    expect(scores({ name: "VISA 1234 BILLA DANKT", partner: "BILLA" }, [], PRESETS)).toEqual(["REWE International AG/86"]);
    expect(preset("VISA-Kartenumsatz Hotel Sacher")).toEqual([]);
    // Main auto-applied Mastercard at 90 here.
    expect(preset("Mastercard 1234 SPAR")).toEqual(["SPAR Österreichische Warenhandels-AG/86"]);
  });

  it("a line that is only a scheme's name suggests the preset scheme, never auto-applies it", () => {
    // A card settlement: the money goes to the card issuer, not to Visa Inc.
    expect(preset("VISA")).toEqual(["Visa Inc./88"]);
    expect(scores({ name: "Kreditkartenabrechnung", partner: "VISA" }, [], PRESETS)).toEqual(["Visa Inc./88"]);
    // Main auto-applied Mastercard at 90 here.
    expect(preset("MASTERCARD")).toEqual(["Mastercard Incorporated/88"]);
  });

  it("a User's own Partner named after a scheme keeps the equal-name score", () => {
    expect(scores({ name: "Kreditkartenabrechnung", partner: "VISA" }, [partner("Visa")])).toEqual(["Visa/90+"]);
    expect(onName("VISA", [partner("Visa")])).toEqual(["Visa/90+"]);
  });
});

describe("a legal suffix is stripped only as a word of its own (#842)", () => {
  // Stripping "co", "ag" or "og" from the end of a word turned "Cisco" into
  // "cis" and "BAWAG" into "baw", short names the whole-word rule would no
  // longer find in "CISCO WEBEX" or "BAWAG P.S.K.".
  it.each([
    ["Cisco", "cisco"],
    ["Tesco PLC", "tesco"],
    ["BAWAG", "bawag"],
    ["KELAG", "kelag"],
    ["Costco", "costco"],
    ["PostHog", "posthog"],
    ["Datadog, Inc.", "datadog"],
    ["Example GmbH", "example"],
    ["Example,GmbH", "example"],
    ["AXA S.A.", "axa"],
    ["AG", ""],
    // Until nothing changes, as main did for these before "GmbH" was left over.
    ["Müller GmbH & Co. KG", "mueller"],
    ["Wiener Linien GmbH & Co KG", "wiener linien"],
    ["Energie Graz GmbH & Co KG", "energie graz"],
    ["C&A Mode GmbH & Co. KG", "c a mode"],
    // A dotted form goes even when run onto the word, as on main.
    ["Deichmann Schuhvertriebsges.m.b.H.", "deichmann schuhvertriebs"],
  ])("%s -> %s", (name, normalized) => {
    expect(normalizeCompanyName(name)).toBe(normalized);
  });

  it("names whose last letters look like a suffix are found by their whole name", () => {
    expect(onName("CISCO WEBEX 1234", [CISCO])).toEqual(["Cisco Systems, Inc./86"]);
    expect(onName("BAWAG P.S.K. Kontogebühr", [BAWAG])).toEqual(["BAWAG Group AG/86"]);
  });
});
