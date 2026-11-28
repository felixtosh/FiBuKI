/**
 * The No-document Categories module is the only code that writes a
 * Transaction's category fields or a category's count (#630, ADR-0016).
 *
 * Every surface used to carry its own copy of the write, and each copy missed
 * something: the count, the Partner link, what a removal teaches. A new
 * writer would start that drift again, so this walk fails the build when one
 * appears in `functions/src`, `app`, `lib`, `components` or `hooks`.
 *
 * ALLOWED may name only a file that sets no category (a fixture, a row-shape
 * migration). No writer that assigns, removes or counts is ever added to it.
 *
 * What the walk cannot see, so a review still has to: an update object built
 * first and passed by name (`const row = { noReceiptCategoryId }; ref.update(row)`,
 * unless the name ends in a field assignment the first rule reads), a spread
 * of another row's fields, the path form `update("noReceiptCategoryId", v)`, a
 * key nested more than one object deep, and writers that copy whole rows by a
 * table of field names: the API-twin merge (transactions/apiTwins.ts carries
 * `receiptLostEntry`), the import remap, the data import's restore and the
 * account delete. It also reads `transactionCount` on any document, not only
 * a category's.
 *
 * A static walk, as fileFacts/__tests__/one-writer.test.ts: it reads shapes,
 * not intent. A line it flags that writes no category goes in ALLOWED with
 * the reason, never a looser pattern.
 *
 *   npx vitest run src/noReceiptCategories/__tests__/one-writer.test.ts --pool=forks --maxWorkers=1
 */

import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";

/** The category fields on a Transaction, and the count on a category. */
const FIELDS = [
  "noReceiptCategoryId",
  "noReceiptCategoryTemplateId",
  "noReceiptCategoryMatchedBy",
  "noReceiptCategoryConfidence",
  "receiptLostEntry",
  "categorySuggestions",
  "transactionCount",
].join("|");

/** One call argument: a name, a member chain or a call, as far as a static walk can tell. */
const ARG = `(?:[\\w.\\[\\]"']|\\([^()]*\\))+`;
/** An object literal's body up to the key, nested one level deep at most. */
const BODY = `(?:[^{}]|\\{[^{}]*\\})*?`;

const RULES: Array<[string, RegExp]> = [
  // `updates.noReceiptCategoryId = id`, `update["transactionCount"] = n`
  ["field assignment", new RegExp(`(?:\\.\\s*(?:${FIELDS})|\\[\\s*["'](?:${FIELDS})["']\\s*\\])\\s*=(?![=>])`)],
  // `ref.update({ noReceiptCategoryId: ... })`, `batch.update(ref, { ..., transactionCount: ... })`,
  // `db.collection("transactions").doc(id).set({ ... })`, `collection.add({ ... })`.
  // A two-argument `set` is a batch's or a transaction's; a Map's `set(key, value)` is not a write.
  [
    "write literal (Admin SDK)",
    new RegExp(
      `(?:\\.(?:update|create|add)\\(\\s*(?:${ARG}\\s*,\\s*)?|\\.set\\(\\s*|\\b(?:\\w*[Bb]atch|\\w*[Tt]ransaction|tx|t)\\.set\\(\\s*${ARG}\\s*,\\s*)\\{${BODY}\\b(?:${FIELDS})\\s*:`
    ),
  ],
  // The client SDK's free functions.
  ["write literal (client SDK)", new RegExp(`(?:updateDoc|setDoc|addDoc)\\(\\s*${ARG}\\s*,\\s*\\{${BODY}\\b(?:${FIELDS})\\s*:`)],
];

/**
 * Path (from the repo root, with the platform's separator) -> why it sets no
 * category. Empty: nothing outside the module is flagged today.
 */
const ALLOWED: Record<string, string> = {};

const repoRoot = join(__dirname, "..", "..", "..", "..");
const moduleDir = join(repoRoot, "functions", "src", "noReceiptCategories");

function findings(source: string): string[] {
  const found: string[] = [];
  for (const [name, rule] of RULES) {
    const global = new RegExp(rule.source, "g");
    for (const match of source.matchAll(global)) {
      const line = source.slice(0, match.index).split("\n").length;
      found.push(`${name} at line ${line}`);
    }
  }
  return found;
}

describe("the No-document Categories module is the only writer of category fields and counts", () => {
  it("each rule catches the shape it is for", () => {
    const shapes = [
      `updates.noReceiptCategoryId = topMatch.categoryId;`,
      `update["noReceiptCategoryMatchedBy"] = "auto";`,
      `await txRef.update({ noReceiptCategoryId: null, isComplete: false });`,
      `batch.update(txDoc.ref, {\n  updatedAt: now,\n  categorySuggestions: [],\n});`,
      `batch.update(categoryRef, { transactionCount: FieldValue.increment(1), updatedAt: now });`,
      `await db.collection("transactions").doc(id).set({ userId, receiptLostEntry: entry });`,
      `await updateDoc(doc(db, "noReceiptCategories", id), { transactionCount: actualCount });`,
      `await updateDoc(txDoc, { noReceiptCategoryConfidence: 100 });`,
    ];
    for (const shape of shapes) expect(findings(shape), shape).not.toEqual([]);

    // Reads are not writes, and neither is another count.
    expect(findings(`const has = !!data.noReceiptCategoryId;`)).toEqual([]);
    expect(findings(`if (before.noReceiptCategoryId !== after.noReceiptCategoryId) return;`)).toEqual([]);
    expect(findings(`return { transactionCount: snapshot.size };`)).toEqual([]);
    expect(findings(`await ref.update({ transactionCountCurrentMonth: 0 });`)).toEqual([]);
    expect(findings(`rows.set(id, { noReceiptCategoryId: data.noReceiptCategoryId });`)).toEqual([]);
    expect(findings(`query.where("noReceiptCategoryId", "==", null)`)).toEqual([]);
  });

  it("no code outside it writes them", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === "__tests__" || entry.name === ".next") continue;
          if (path === moduleDir) continue;
          walk(path);
          continue;
        }
        if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) continue;
        const relative = path.slice(repoRoot.length + 1);
        if (ALLOWED[relative]) continue;
        for (const finding of findings(readFileSync(path, "utf8"))) offenders.push(`${relative}: ${finding}`);
      }
    };
    for (const tree of [join("functions", "src"), "app", "lib", "components", "hooks"]) {
      walk(join(repoRoot, tree));
    }
    expect(offenders).toEqual([]);
  });

  it("every allowance still names a file the walk flags", () => {
    for (const relative of Object.keys(ALLOWED)) {
      const source = readFileSync(join(repoRoot, relative), "utf8");
      expect(findings(source), relative).not.toEqual([]);
    }
  });
});
