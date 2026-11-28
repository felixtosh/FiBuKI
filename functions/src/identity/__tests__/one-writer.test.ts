/**
 * The identity module is the only code that writes the business identity
 * (#632, #734): the entities and Partner pointers in
 * users/{uid}/settings/userData. A writer outside it skips the transaction
 * that reads first (a Partner merge overwrote a save's companies), the
 * Partner-ownership check, or the fields the server keeps in the same document
 * (an account import wiped the FinanzOnline status). So this walk fails the
 * build when one appears in `functions/src`, `app`, `lib`, `components` or
 * `hooks`.
 *
 * Two kinds of finding: a write of one of the identity's own fields, and a
 * write on the identity document itself (a whole-document set or delete has no
 * field name to catch). ALLOWED names the files that write the document and no
 * identity field. No writer of the identity is ever added to it.
 *
 * A static walk, so it reads shapes, not intent. A line it flags that writes
 * no identity goes in ALLOWED with the reason, never a looser pattern.
 *
 *   npx vitest run src/identity/__tests__/one-writer.test.ts --pool=forks --maxWorkers=1
 */

import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "fs";
import { join, sep } from "path";

/** The stored fields only the module writes: the entities and every pointer at a Partner. */
const FIELDS = ["personalEntity", "companies", "markedAsMe", "identityPartnerIds"].join("|");

/** One call argument: a name, a member chain or a call, as far as a static walk can tell. */
const ARG = `(?:[\\w.\\[\\]"']|\\([^()]*\\))+`;
/** An object literal's body up to the key, nested one level deep at most. */
const BODY = `(?:[^{}]|\\{[^{}]*\\})*?`;
/** The identity document, as a path or as `.collection(...settings).doc("userData")`. */
const IDENTITY_DOC = `(?:settings/userData[\`"']\\s*\\)|\\.doc\\(\\s*["']userData["']\\s*\\)|identityDocPath\\([^()]*\\)\\s*\\))`;

const RULES: Array<[string, RegExp]> = [
  // `updates.personalEntity = ...`, `updates["companies"] = ...`,
  // `updates["personalEntity.partnerId"] = ...`
  [
    "field assignment",
    new RegExp(`(?:\\.\\s*(?:${FIELDS})|\\[\\s*["'](?:${FIELDS})(?:\\.[\\w.]+)?["']\\s*\\])\\s*=(?![=>])`),
  ],
  // `ref.update({ companies: ... })`, `tx.update(ref, { "personalEntity.partnerId": id })`,
  // `ref.set({ markedAsMe: [...] })`. A two-argument `set` is a batch's or a
  // transaction's; a Map's `set(key, value)` is not a write.
  [
    "write literal (Admin SDK)",
    new RegExp(
      `(?:\\.(?:update|create)\\(\\s*(?:${ARG}\\s*,\\s*)?|\\.set\\(\\s*|\\b(?:\\w*[Bb]atch|\\w*[Tt]ransaction|tx|t)\\.set\\(\\s*${ARG}\\s*,\\s*)\\{${BODY}(?:\\b|["'])(?:${FIELDS})(?:\\.[\\w.]+)?["']?\\s*:`
    ),
  ],
  // The client SDK's free functions.
  [
    "write literal (client SDK)",
    new RegExp(`(?:updateDoc|setDoc)\\(\\s*${ARG}\\s*,\\s*\\{${BODY}(?:\\b|["'])(?:${FIELDS})(?:\\.[\\w.]+)?["']?\\s*:`),
  ],
  // `db.doc(\`users/\${uid}/settings/userData\`).set(...)`, `.doc("userData").delete()`:
  // a write on the document itself, whatever it carries.
  ["write on the identity document", new RegExp(`${IDENTITY_DOC}\\s*\\.(?:set|update|create|delete)\\(`)],
];

const f = (...parts: string[]) => parts.join(sep);

/** Path (from the repo root) -> why its write on the identity document writes no identity. */
const ALLOWED: Record<string, string> = {
  [f("functions", "src", "finanzonline", "credentialCallables.ts")]:
    "merges the FinanzOnline status, the field the server keeps beside the identity",
  [f("functions", "src", "finanzonline", "submitUvaCallable.ts")]:
    "merges the FinanzOnline status's last submission time",
  [f("functions", "src", "selfhost", "security", "victim.ts")]: "seeds the cross-user suites' fixture",
};

const repoRoot = join(__dirname, "..", "..", "..", "..");
const moduleDir = join(repoRoot, "functions", "src", "identity");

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

describe("the identity module is the only writer of the business identity", () => {
  it("each rule catches the shape it is for", () => {
    const shapes = [
      // The three writers #734 moved into the module, as they were.
      `updates.personalEntity = personal;`,
      `if (anyChanged) updates.companies = next;`,
      `updates.markedAsMe = next;`,
      `if (legacyChanged) updates.identityPartnerIds = legacyNext;`,
      `updates["personalEntity.partnerId"] = personalResult.partnerId;`,
      `updates["companies"] = updatedCompanies;`,
      "await db.doc(`users/${userId}/settings/userData`).set({\n  ...zipData.userData,\n  updatedAt: now,\n});",
      "await db.doc(`users/${userId}/settings/userData`).delete();",
      "await db\n  .collection(`users/${userId}/settings`)\n  .doc(\"userData\")\n  .update({ ...plan.updates, updatedAt: now });",
      // Other shapes a new writer could take.
      `await ref.update({ companies: next, updatedAt: now });`,
      `tx.update(ref, { "personalEntity.partnerId": partnerId });`,
      `await ref.set({ userId, markedAsMe: [partnerId] }, { merge: true });`,
      `await updateDoc(doc(db, "users", uid, "settings", "userData"), { identityPartnerIds: ids });`,
      `await db.doc(identityDocPath(userId)).set(data);`,
    ];
    for (const shape of shapes) expect(findings(shape), shape).not.toEqual([]);

    // Reads are not writes.
    expect(findings(`const companies = data.companies ?? [];`)).toEqual([]);
    expect(findings(`if (userData.personalEntity === undefined) return;`)).toEqual([]);
    expect(findings(`return { companies: data.companies, markedAsMe: data.markedAsMe };`)).toEqual([]);
    expect(findings("const snap = await db.doc(`users/${userId}/settings/userData`).get();")).toEqual([]);
    expect(findings(`const snap = await db.collection(path).doc("userData").get();`)).toEqual([]);
    // A Map's set is not a write.
    expect(findings(`byUser.set(userId, { companies: data.companies });`)).toEqual([]);
    // Another document's write.
    expect(findings(`await ref.update({ transactionSuggestions: [] });`)).toEqual([]);
  });

  it("no code outside it writes the business identity", () => {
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

  it("every allowance still names a file that writes the identity document", () => {
    for (const relative of Object.keys(ALLOWED)) {
      const source = readFileSync(join(repoRoot, relative), "utf8");
      expect(findings(source), relative).not.toEqual([]);
    }
  });
});
