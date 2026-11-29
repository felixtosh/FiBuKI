/**
 * Partner email learning is the only code that writes a Partner's email
 * domains or email search patterns (#631, ADR-0016).
 *
 * Learning an email domain was written six times, and the Partner panel
 * removed a pattern by its position while learning could move the list. A new
 * writer would start that again, so this walk fails the build when one
 * appears in `functions/src`, `app`, `lib`, `components` or `hooks`.
 *
 * ALLOWED names only files that learn nothing: a new Partner starts with the
 * list it is created from, a fixture seeds one. (A merge carries both Partners'
 * lists into the one that stays through its generic field table, which this
 * walk does not read.) No writer that adds or removes a single domain or
 * pattern is ever added to it.
 *
 * What the walk cannot see, so a review still has to: an update object built
 * first and passed by name (`const row = { emailDomains }; ref.update(row)`,
 * unless it is filled by a field assignment the first rule reads), a spread
 * of another Partner's fields, the path form `update("emailDomains", v)`, a
 * key nested more than one object deep, and writers that copy whole rows by a
 * table of field names: the Partner merge (partners/mergeUserPartners.ts
 * unions both lists into the Partner that stays), the data import's restore
 * and the account delete.
 *
 * A static walk, as fileFacts/__tests__/one-writer.test.ts: it reads shapes,
 * not intent. A line it flags that writes neither field goes in ALLOWED with
 * the reason, never a looser pattern.
 *
 *   npx vitest run src/partners/__tests__/emailLearning-one-writer.test.ts --pool=forks --maxWorkers=1
 */

import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "fs";
import { join, sep } from "path";

const FIELDS = ["emailDomains", "emailSearchPatterns", "emailDomainsUpdatedAt", "emailPatternsUpdatedAt"].join("|");

/** One call argument: a name, a member chain or a call, as far as a static walk can tell. */
const ARG = `(?:[\\w.\\[\\]"']|\\([^()]*\\))+`;
/** An object literal's body up to the key, nested one level deep at most. */
const BODY = `(?:[^{}]|\\{[^{}]*\\})*?`;

const RULES: Array<[string, RegExp]> = [
  // `updates.emailDomains = ...`, `partnerData["emailSearchPatterns"] = ...`
  ["field assignment", new RegExp(`(?:\\.\\s*(?:${FIELDS})|\\[\\s*["'](?:${FIELDS})["']\\s*\\])\\s*=(?![=>])`)],
  // `ref.update({ emailDomains: ... })`, `batch.update(ref, { ..., emailSearchPatterns: ... })`,
  // `db.collection("partners").add({ ... })`. A two-argument `set` is a batch's
  // or a transaction's; a Map's `set(key, value)` is not a write.
  [
    "write literal (Admin SDK)",
    new RegExp(
      `(?:\\.(?:update|create|add)\\(\\s*(?:${ARG}\\s*,\\s*)?|\\.set\\(\\s*|\\b(?:\\w*[Bb]atch|\\w*[Tt]ransaction|tx|t)\\.set\\(\\s*${ARG}\\s*,\\s*)\\{${BODY}\\b(?:${FIELDS})\\s*:`
    ),
  ],
  // The client SDK's free functions.
  ["write literal (client SDK)", new RegExp(`(?:updateDoc|setDoc|addDoc)\\(\\s*${ARG}\\s*,\\s*\\{${BODY}\\b(?:${FIELDS})\\s*:`)],
];

const f = (...parts: string[]) => parts.join(sep);

/** Path (from the repo root) -> why it learns nothing. */
const ALLOWED: Record<string, string> = {
  [f("functions", "src", "matching", "createLocalPartnerFromGlobal.ts")]:
    "a new Partner made from a Global Partner starts with that Partner's common domains",
  [f("functions", "src", "selfhost", "security", "victim.ts")]: "seeds the cross-user suites' fixture",
};

const repoRoot = join(__dirname, "..", "..", "..", "..");
const MODULE = join(repoRoot, "functions", "src", "partners", "emailLearning.ts");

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

describe("Partner email learning is the only writer of a Partner's email domains and search patterns", () => {
  it("each rule catches the shape it is for", () => {
    const shapes = [
      `updates.emailDomains = FieldValue.arrayUnion(senderDomain);`,
      `updates.emailDomainsUpdatedAt = now;`,
      `await partnerRef.update({ emailSearchPatterns: patterns, updatedAt: now });`,
      `await partnerDoc.ref.update({\n  emailDomains: FieldValue.arrayUnion(domain),\n  emailDomainsUpdatedAt: Timestamp.now(),\n});`,
      `await updateDoc(partnerRef, { emailDomains: updatedDomains });`,
      `await updateDoc(partnerRef, {\n  emailSearchPatterns: patterns,\n  emailPatternsUpdatedAt: Timestamp.now(),\n});`,
      `t.update(ref, { emailDomains: FieldValue.arrayRemove(value) });`,
    ];
    for (const shape of shapes) expect(findings(shape), shape).not.toEqual([]);

    // Reads are not writes.
    expect(findings(`const domains = partner.emailDomains || [];`)).toEqual([]);
    expect(findings(`return { emailDomains: doc.data().emailDomains || [] };`)).toEqual([]);
    expect(findings(`if (JSON.stringify(before.emailDomains) !== JSON.stringify(after.emailDomains)) return true;`)).toEqual([]);
    expect(findings(`query.where("emailDomains", "array-contains", domain)`)).toEqual([]);
  });

  it("no code outside it writes them", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === "__tests__" || entry.name === ".next") continue;
          walk(path);
          continue;
        }
        if (path === MODULE) continue;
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
