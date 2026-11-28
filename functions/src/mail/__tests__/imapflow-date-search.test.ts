/**
 * The REAL imapflow search compiler, not the mock ImapProvider.test.ts uses.
 *
 * ImapProvider passes its window as date-only STRINGS so that imapflow compiles
 * absolute SINCE/BEFORE (see `imapDate` in ../imap/ImapProvider.ts). That holds
 * only as long as imapflow leaves a string date alone. From 1.7.4 ("normalize
 * search dates") it turns the string into a Date first, and on a server that
 * advertises WITHIN (dovecot does) the window then goes out as YOUNGER/OLDER
 * <seconds from now>: compared against the full timestamp instead of the
 * calendar day, so mail on the window's edge days is found or missed by the
 * hour. Every other IMAP test mocks imapflow and cannot see this.
 *
 * If this fails after an imapflow upgrade, the upgrade changed what the search
 * sends. Do not adjust the expectation: make ImapProvider send absolute dates
 * again (or accept the new behaviour deliberately, with the live test run
 * against a WITHIN-capable server).
 */

import { describe, it, expect } from "vitest";

type Attribute = { type?: string; value?: string };
type SearchCompiler = (
  connection: unknown,
  query: Record<string, unknown>
) => Attribute[] | Promise<Attribute[]>;

async function compile(query: Record<string, unknown>, capabilities: string[]): Promise<string[]> {
  // Not part of imapflow's typed surface, hence the computed specifier.
  const specifier = "imapflow/lib/search-compiler";
  const { searchCompiler } = (await import(specifier)) as { searchCompiler: SearchCompiler };
  const connection = {
    capabilities: new Map(capabilities.map((c) => [c, true])),
    enabled: new Set<string>(),
    mailbox: { flags: new Set<string>(), permanentFlags: new Set<string>() },
  };
  const attributes = await searchCompiler(connection, query);
  return attributes.map((a) => String(a.value));
}

describe("imapflow compiles ImapProvider's date window", () => {
  const window = { since: "2025-01-01", before: "2025-02-01" };

  // The day may come zero-padded or not; both are valid IMAP dates.
  const absolute = [
    "SINCE",
    expect.stringMatching(/^0?1-Jan-2025$/),
    "BEFORE",
    expect.stringMatching(/^0?1-Feb-2025$/),
  ];

  it("as absolute SINCE/BEFORE on a server with WITHIN", async () => {
    expect(await compile(window, ["WITHIN"])).toEqual(absolute);
  });

  it("and the same on a server without it", async () => {
    expect(await compile(window, [])).toEqual(absolute);
  });
});
