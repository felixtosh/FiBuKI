/**
 * Both renderers print NET in the line amount column (Austrian convention: the
 * line column is net, only "Gesamt" is gross). The app renderers go through
 * `lineItemColumnCents` (lib/invoicing/invoice-totals.ts); the server PDF
 * calls `computeLineItemTotals` inline, because the backend cannot import the
 * app's `lib/`. So this reads both as text.
 *
 * Kept from invoice-totals.sync.test.ts, whose copy checks went when the
 * invoice money math became one module (#690); this one was never a copy check.
 *
 *   npx vitest run src/invoicing/__tests__/netColumn.test.ts --pool=forks --maxWorkers=1
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const REPO = path.resolve(__dirname, "../../../..");
const APP_TOTALS = path.join(REPO, "lib/invoicing/invoice-totals.ts");
const SERVER_RENDERER = path.join(REPO, "functions/src/invoicing/invoiceDocument.tsx");

/**
 * The full `export function name(...) {...}` source: from its declaration to the
 * first line that is only `}`. Whitespace is collapsed.
 */
function functionSource(file: string, name: string): string {
  const src = readFileSync(file, "utf8");
  const start = src.indexOf(`export function ${name}(`);
  if (start === -1) throw new Error(`${name} not found in ${path.relative(REPO, file)}`);
  const close = /\n\}[ \t]*(?:\r?\n|$)/.exec(src.slice(start));
  if (!close) throw new Error(`${name}: no closing brace on a line of its own`);
  return src
    .slice(start, start + close.index + 2)
    .replace(/\s+/g, " ")
    .trim();
}

describe("the line amount column", () => {
  it("is NET in the app renderers and in the server PDF", () => {
    expect(functionSource(APP_TOTALS, "lineItemColumnCents")).toContain(
      "return computeLineItemTotals(item).netCents;",
    );
    expect(readFileSync(SERVER_RENDERER, "utf8")).toContain(
      "computeLineItemTotals(item).netCents",
    );
  });

  it("the app helper defines no invoice money math of its own", () => {
    const src = readFileSync(APP_TOTALS, "utf8");
    for (const name of ["computeLineItemTotals", "computeInvoiceTotals"]) {
      expect(src).not.toContain(`function ${name}(`);
    }
  });
});
