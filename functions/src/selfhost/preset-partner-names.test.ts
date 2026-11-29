/**
 * #551: one company name points at one preset Partner. A preset is the
 * business named on the invoice as its issuer; each name or alias belongs to
 * at most one preset, and a name that could mean two businesses belongs to
 * none. A pattern is held to the same rule: it may not match another
 * preset's name or alias, in either copy of the pattern list
 * (`preset-partners.ts` and `migrateGlobalPartnerPatterns.ts`). A pattern
 * with an `exclude` that matches the name does not claim it, exactly as the
 * Partner matcher skips it (`matchSinglePartner`).
 */

import { describe, it, expect } from "vitest";
import { PRESET_PARTNERS } from "../../../lib/data/preset-partners";
import { GLOBAL_PARTNER_PATTERNS } from "../admin/migrateGlobalPartnerPatterns";
import { globMatch } from "../utils/pattern-utils";
import { matchTransaction, shouldAutoApply, type PartnerData } from "../utils/partner-matcher";

/**
 * A pattern that may match another preset's name or alias, each with its
 * reason. An entry nothing needs any more fails the test below: delete it.
 */
const ALLOWED_PATTERN_MATCHES: Array<{ pattern: string; owner: string; matches: string; reason: string }> = [
  // Product buckets beside their parent. Whether they are issuers of their
  // own is not ruled (#551 triage), so the parent's pattern keeps them, as before.
  ...["Apple Services", "Apple Music"].map((matches) => ({
    pattern: "*apple*",
    owner: "Apple Inc.",
    matches,
    reason: "no issuer ruling yet (#551 triage)",
  })),
  { pattern: "*icloud*", owner: "Apple Inc.", matches: "iCloud", reason: "no issuer ruling yet (#551 triage)" },
  ...["Google Services", "Google One", "Google Workspace"].map((matches) => ({
    pattern: "*google*",
    owner: "Alphabet Inc.",
    matches,
    reason: "no issuer ruling yet (#551 triage)",
  })),
  {
    pattern: "*twilio*",
    owner: "Twilio Inc.",
    matches: "Twilio SendGrid",
    reason:
      "SendGrid is sold under the name Twilio SendGrid; which of the two issues its invoices is not settled " +
      "(#551 names no evidence for it). The pattern is only in the migration's list, never in the presets.",
  },
];

const key = (text: string) => text.trim().toLowerCase();

interface OwnedPattern {
  owner: string;
  pattern: string;
  exclude?: string[];
}

/** Every pattern of each preset, from both copies of the list. */
function allPatterns(): OwnedPattern[] {
  return [
    ...PRESET_PARTNERS.flatMap((preset) => (preset.patterns ?? []).map((p) => ({ ...p, owner: preset.name }))),
    ...Object.entries(GLOBAL_PARTNER_PATTERNS).flatMap(([owner, list]) => list.map((p) => ({ ...p, owner }))),
  ];
}

/** Whether the pattern claims the text: it matches and none of its exclusions does. */
const claims = (p: OwnedPattern, text: string) =>
  globMatch(p.pattern, text) && !(p.exclude ?? []).some((exclusion) => globMatch(exclusion, text));

function patternMatches(): Array<{ pattern: string; owner: string; matches: string; of: string }> {
  const found: Array<{ pattern: string; owner: string; matches: string; of: string }> = [];
  for (const p of allPatterns()) {
    for (const other of PRESET_PARTNERS) {
      if (other.name === p.owner) continue;
      for (const text of [other.name, ...other.aliases]) {
        if (claims(p, text)) found.push({ pattern: p.pattern, owner: p.owner, matches: text, of: other.name });
      }
    }
  }
  return found;
}

const isAllowed = (m: { pattern: string; owner: string; matches: string }) =>
  ALLOWED_PATTERN_MATCHES.some(
    (a) => a.pattern === m.pattern && a.owner === m.owner && key(a.matches) === key(m.matches)
  );

describe("one company name points at one preset Partner (#551)", () => {
  it("no name or alias belongs to two presets, case-insensitive", () => {
    const owners = new Map<string, Set<string>>();
    for (const preset of PRESET_PARTNERS) {
      for (const text of [preset.name, ...preset.aliases]) {
        owners.set(key(text), (owners.get(key(text)) ?? new Set<string>()).add(preset.name));
      }
    }
    const shared = [...owners]
      .filter(([, presets]) => presets.size > 1)
      .map(([text, presets]) => `"${text}": ${[...presets].join(" / ")}`);
    expect(shared).toEqual([]);
  });

  it("no preset's pattern matches another preset's name or alias, in either pattern list", () => {
    const collisions = patternMatches()
      .filter((m) => !isAllowed(m))
      .map((m) => `${m.owner} ${m.pattern} matches "${m.matches}" (${m.of})`);
    expect(collisions).toEqual([]);
  });

  it("every allow-list entry has a reason and is still needed", () => {
    const found = patternMatches();
    for (const entry of ALLOWED_PATTERN_MATCHES) {
      expect(entry.reason.trim(), `${entry.owner} ${entry.pattern}`).not.toBe("");
      expect(
        found.some((m) => m.pattern === entry.pattern && m.owner === entry.owner && key(m.matches) === key(entry.matches)),
        `${entry.owner} ${entry.pattern} no longer matches "${entry.matches}"`
      ).toBe(true);
    }
  });

  it("a preset with patterns in both lists has the same patterns in both", () => {
    const differing = PRESET_PARTNERS.filter(
      (preset) =>
        preset.patterns &&
        GLOBAL_PARTNER_PATTERNS[preset.name] &&
        JSON.stringify(preset.patterns) !== JSON.stringify(GLOBAL_PARTNER_PATTERNS[preset.name])
    ).map((preset) => preset.name);
    expect(differing).toEqual([]);
  });

  it("every preset in the migration's pattern list is a preset", () => {
    const names = new Set(PRESET_PARTNERS.map((p) => p.name));
    expect(Object.keys(GLOBAL_PARTNER_PATTERNS).filter((name) => !names.has(name))).toEqual([]);
  });
});

describe("a bank line lands on the preset that issued it (#551)", () => {
  const presets: PartnerData[] = PRESET_PARTNERS.map((p) => ({
    id: p.name,
    name: p.name,
    aliases: p.aliases,
    ibans: [],
    patterns: p.patterns,
  }));
  const matchesOf = (name: string) =>
    matchTransaction({ id: "t", name, partner: null, partnerIban: null, reference: null }, [], presets);
  const best = (name: string) => matchesOf(name)[0]?.partnerName;

  // Every bank line here is invented for the test, in the shapes bank and
  // card statements use (spaced, `*`-joined, run together). None is taken
  // from a real account.
  const LINES: Array<[line: string, preset: string]> = [
    // The pairs #551 resolves.
    ["AWS EMEA aws.amazon.co", "Amazon Web Services, Inc."],
    ["Amazon Web Services EMEA SARL", "Amazon Web Services, Inc."],
    ["AMAZON*WEB*SERVICES", "Amazon Web Services, Inc."],
    ["Google Cloud EMEA Limited", "Google Cloud"],
    ["GOOGLECLOUD 01AB", "Google Cloud"],
    ["IKEA Wien Nord", "IKEA Austria GmbH"],
    ["Austrian Airlines AG", "Austrian Airlines AG"],
    ["Merkur Versicherung AG", "Merkur Versicherung AG"],
    // The parents keep what is theirs.
    ["Amazon Prime", "Amazon.com, Inc."],
    ["AMZN Mktp", "Amazon.com, Inc."],
    ["AMAZON MKTPL*533BV1XM0", "Amazon.com, Inc."],
    ["GOOGLE *YouTube", "Alphabet Inc."],
    ["GOOGLE*ADS1234567", "Alphabet Inc."],
    ["APPLE.COM/BILL", "Apple Inc."],
    // The carve-outs stay narrow: another word with "cloud" or "aws" in it
    // is not Google Cloud or AWS.
    ["GOOGLE *SoundCloud", "Alphabet Inc."],
    // A known limit: the `*`-joined form stays with Alphabet, as on main.
    // No real Google Cloud card descriptor is in hand to say how it reads.
    ["GOOGLE*CLOUD 01AB", "Alphabet Inc."],
    // No issuer ruling yet (#551 triage): as on main, the parent takes these.
    ["APPLE.COM/BILL ICLOUD", "Apple Inc."],
    ["APPLE.COM/BILL APPLE MUSIC", "Apple Inc."],
    ["Google Workspace fibuki.com", "Alphabet Inc."],
    ["Google Cloud EMEA Limited Google Workspace", "Google Cloud"],
  ];

  it.each(LINES)("%s -> %s", (line, preset) => {
    expect(best(line)).toBe(preset);
  });

  it("a name that only holds the words apart is not auto-applied to AWS or Google Cloud", () => {
    // No AWS pattern matches. The name matcher still finds the alias "AWS"
    // inside "Lawson" (it looks for an alias anywhere in the text, as on
    // main): a suggestion at 86, below auto-apply.
    const lawson = matchesOf("Lawson EMEA Ltd");
    expect(lawson.map((m) => [m.partnerName, m.source, m.confidence])).toEqual([
      ["Amazon Web Services, Inc.", "name", 86],
    ]);
    expect(lawson.filter((m) => shouldAutoApply(m.confidence))).toEqual([]);
    // Alphabet takes it (asserted with the lines above); Google Cloud is at
    // most a suggestion by name similarity, never by its pattern.
    const soundCloud = matchesOf("GOOGLE *SoundCloud").filter((m) => m.partnerName === "Google Cloud");
    expect(soundCloud.filter((m) => m.source === "pattern" || shouldAutoApply(m.confidence))).toEqual([]);
  });

  it("no test bank line ties two presets at or above the auto-apply threshold", () => {
    // A tie there is decided by the order of the presets, not by evidence.
    const ties = LINES.map(([line]) => {
      const [first, second] = matchesOf(line).filter((m) => shouldAutoApply(m.confidence));
      return second && second.confidence === first.confidence
        ? `${line}: ${first.partnerName} / ${second.partnerName} at ${first.confidence}`
        : null;
    }).filter(Boolean);
    expect(ties).toEqual([]);
  });

  it("a bare 'Merkur' is no alias of either preset: the insurer is only suggested, REWE not at all", () => {
    for (const name of ["Merkur Versicherung AG", "REWE International AG"]) {
      expect(PRESET_PARTNERS.find((p) => p.name === name)!.aliases.map(key)).not.toContain("merkur");
    }
    const matches = matchesOf("MERKUR");
    // By its own name, which holds the word: a suggestion, below auto-apply.
    expect(matches.map((m) => [m.partnerName, m.source, m.confidence])).toEqual([
      ["Merkur Versicherung AG", "name", 77],
    ]);
    expect(matches.filter((m) => shouldAutoApply(m.confidence))).toEqual([]);
  });
});
