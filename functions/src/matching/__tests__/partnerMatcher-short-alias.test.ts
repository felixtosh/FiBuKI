/**
 * #842: the Partner name matcher found a short name anywhere in the bank
 * line. "AWS" matched inside "Lawson", and "H&M", normalised to "h m",
 * matched any line with an "h" before an "m" ("Smith Media"). A short name,
 * or one holding a single letter between separators, now matches only as
 * whole words of the line; longer names match as before.
 *
 * Every bank line here is invented for the test. None is taken from a real
 * account.
 */

import { describe, it, expect } from "vitest";
import {
  calculateCompanyNameSimilarity,
  matchTransaction,
  normalizeCompanyName,
  PartnerData,
  TransactionData,
} from "../../utils/partner-matcher";

const tx = (o: Partial<TransactionData>): TransactionData => ({
  id: "t1",
  partner: null,
  partnerIban: null,
  name: "",
  reference: null,
  ...o,
});

const partner = (name: string, aliases: string[] = []): PartnerData => ({
  id: name,
  name,
  aliases,
  ibans: [],
});

const AWS = partner("Amazon Web Services, Inc.", ["AWS"]);
const HM = partner("H&M Austria", ["H&M"]);
const SPAR = partner("SPAR Österreichische Warenhandels-AG", ["SPAR"]);
const CISCO = partner("Cisco Systems, Inc.", ["Cisco"]);
const BAWAG = partner("BAWAG Group AG", ["BAWAG"]);
const NETFLIX = partner("Netflix", []);

/** The Partners the matcher finds for a line, in the name field or the partner field. */
const found = (line: string, field: "name" | "partner", partners: PartnerData[]) =>
  matchTransaction(tx(field === "name" ? { name: line } : { name: "Kartenzahlung", partner: line }), [], partners).map(
    (m) => m.partnerName
  );

describe("a short name matches only as whole words (#842)", () => {
  it.each(["name", "partner"] as const)("'Lawson' does not match the alias AWS (%s field)", (field) => {
    expect(found("Lawson EMEA Ltd", field, [AWS])).toEqual([]);
    expect(found("LAWSON", field, [AWS])).toEqual([]);
  });

  it.each(["name", "partner"] as const)("'AWS EMEA' still matches AWS (%s field)", (field) => {
    expect(found("AWS EMEA", field, [AWS])).toEqual([AWS.name]);
    expect(found("aws.amazon.com 1234", field, [AWS])).toEqual([AWS.name]);
  });

  it.each(["name", "partner"] as const)("H&M matches its own spellings only (%s field)", (field) => {
    for (const line of ["H&M Wien Mariahilf", "H & M 1234", "H+M FIL 0815"]) {
      expect(found(line, field, [HM]), line).toEqual([HM.name]);
    }
    for (const line of ["Smith Media GmbH", "Zahlung Bach Musik"]) {
      expect(found(line, field, [HM]), line).toEqual([]);
    }
  });

  it("'SPAR' is not found inside 'Sparkasse'", () => {
    expect(found("Sparkasse Wien Kontoführung", "name", [SPAR])).toEqual([]);
    expect(found("SPAR DANKT 4711", "name", [SPAR])).toEqual([SPAR.name]);
  });

  it("a longer name is still found inside a word run together, as before", () => {
    expect(found("PAYPAL *NETFLIXCOM", "name", [NETFLIX])).toEqual([NETFLIX.name]);
  });

  it("the similarity score does not count a short name inside a longer word", () => {
    expect(calculateCompanyNameSimilarity("Lawson EMEA Ltd", "AWS")).toBeLessThan(60);
    expect(calculateCompanyNameSimilarity("Smith Media", "H&M")).toBeLessThan(60);
    expect(calculateCompanyNameSimilarity("AWS EMEA", "AWS")).toBeGreaterThanOrEqual(75);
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
    ["Datadog, Inc.", "datadog"],
    ["Example GmbH", "example"],
    ["Example,GmbH", "example"],
    ["Müller & Co. KG", "mueller"],
    ["AXA S.A.", "axa"],
    ["AG", ""],
  ])("%s -> %s", (name, normalized) => {
    expect(normalizeCompanyName(name)).toBe(normalized);
  });

  it("names whose last letters look like a suffix are found by their whole name", () => {
    expect(found("CISCO WEBEX 1234", "name", [CISCO])).toEqual([CISCO.name]);
    expect(found("BAWAG P.S.K. Kontogebühr", "name", [BAWAG])).toEqual([BAWAG.name]);
  });
});
