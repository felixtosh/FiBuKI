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
 * Two kinds of finding. A write of one of the identity's own fields, by name.
 * And a write on the identity document itself, whatever it carries (a
 * whole-document set or delete has no field name to catch): on the document's
 * path, on a variable that holds its ref, or through a helper that is handed
 * its id.
 *
 * ALLOWED names single writes, not files: each entry is one shape in one file,
 * with the reason it writes no identity. Any other finding in that file is
 * still an offender. No writer of the identity is ever added to it.
 *
 * A static walk, so it reads shapes, not intent. A line it flags that writes
 * no identity gets an ALLOWED entry with the reason, never a looser pattern.
 * What it cannot see: a field named only at run time (`updates[field] = ...`)
 * and a ref that arrives as a parameter. Both still reach the document through
 * a write on its ref, which is flagged where the ref is made.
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
/** The identity document's ref: by path, as `.collection(...settings).doc("userData")`, or by the module's path helper. */
const IDENTITY_DOC = `(?:settings/userData[\`"']\\s*\\)|\\.doc\\(\\s*["']userData["']\\s*\\)|identityDocPath\\([^()]*\\)\\s*\\))`;
const WRITE = `(?:set|update|create|delete)`;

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
  ["write on the identity document", new RegExp(`${IDENTITY_DOC}\\s*\\.${WRITE}\\(`)],
  // `deleteDocById(db, \`users/\${uid}/settings\`, "userData")`: a helper that
  // writes the document it is handed the id of.
  ["helper write on the identity document", /\b\w*(?:delete|remove|set|update|write)\w*\(\s*[^()]*["']userData["']\s*\)/i],
];

/** `const ref = db.doc(\`users/\${uid}/settings/userData\`);`: a variable that holds the document's ref. */
const HELD_REF = new RegExp(`(?:const|let|var)\\s+(\\w+)\\s*(?::[^=;]+)?=\\s*[^;=]*?${IDENTITY_DOC}\\s*;`, "g");
const HELD_REF_RULE = "write through a held identity ref";

interface Finding {
  rule: string;
  line: number;
  /** The matched text. */
  text: string;
  /** The source from the end of the match on: a write's arguments. */
  rest: string;
}

function findings(source: string): Finding[] {
  const rules = [...RULES];
  // `ref.set(...)`, `ref.delete()`, `tx.set(ref, ...)`, `batch.update(ref, ...)`
  // for every variable that holds the document's ref.
  for (const held of source.matchAll(HELD_REF)) {
    const name = held[1];
    rules.push([HELD_REF_RULE, new RegExp(`\\b${name}\\s*\\.${WRITE}\\(|\\.${WRITE}\\(\\s*${name}\\b`)]);
  }

  const found: Finding[] = [];
  for (const [rule, pattern] of rules) {
    for (const match of source.matchAll(new RegExp(pattern.source, pattern.flags.replace("g", "") + "g"))) {
      found.push({
        rule,
        line: source.slice(0, match.index).split("\n").length,
        text: match[0],
        rest: source.slice(match.index + match[0].length),
      });
    }
  }
  return found;
}

const f = (...parts: string[]) => parts.join(sep);

interface Allowance {
  /** Why this write writes no identity. */
  why: string;
  rule: string;
  /** What the matched text must be. */
  text?: RegExp;
  /** What must follow the match: the only arguments this write may carry. */
  rest?: RegExp;
}

/** `{ finanzonline: { ... }, updatedAt: ... }, { merge: true })`: a merge of that one field and the clock. */
const MERGES_FINANZONLINE_ONLY = /^\s*\{\s*finanzonline:\s*\{[^{}]*\},\s*updatedAt:[^{},]*,?\s*\},\s*\{\s*merge:\s*true\s*\}\s*\)/;

/** Path (from the repo root) -> the writes on the identity document it may make. */
const ALLOWED: Record<string, Allowance[]> = {
  [f("functions", "src", "finanzonline", "credentialCallables.ts")]: [
    {
      why: "merges the FinanzOnline status, the field the server keeps beside the identity",
      rule: "write on the identity document",
      rest: MERGES_FINANZONLINE_ONLY,
    },
  ],
  [f("functions", "src", "finanzonline", "submitUvaCallable.ts")]: [
    {
      why: "merges the FinanzOnline status's last submission time",
      rule: "write on the identity document",
      rest: MERGES_FINANZONLINE_ONLY,
    },
  ],
  [f("functions", "src", "user", "deleteUserAccountCallable.ts")]: [
    {
      why: "account deletion removes the whole document with the account; nothing is kept or restored",
      rule: "helper write on the identity document",
      text: /^deleteDocById\(/,
    },
  ],
  [f("functions", "src", "auth", "migrateUserData.ts")]: [
    {
      why:
        "the one-off Firebase account migration copies the old account's whole document to the new uid, " +
        "server-kept fields included; it merges nothing and runs before the new account has an identity",
      rule: HELD_REF_RULE,
      text: /^newUserDataRef\.set\($/,
      rest: /^oldUserData\.data\(\)!\)/,
    },
  ],
  [f("functions", "src", "selfhost", "security", "victim.ts")]: [
    { why: "seeds the cross-user suites' fixture", rule: "write on the identity document" },
  ],
};

const allows = (allowance: Allowance, finding: Finding) =>
  allowance.rule === finding.rule &&
  (!allowance.text || allowance.text.test(finding.text)) &&
  (!allowance.rest || allowance.rest.test(finding.rest));

/** The findings in a file that no allowance of that file covers. */
function offendersIn(relative: string, source: string): string[] {
  const allowed = ALLOWED[relative] ?? [];
  return findings(source)
    .filter((finding) => !allowed.some((allowance) => allows(allowance, finding)))
    .map((finding) => `${relative}: ${finding.rule} at line ${finding.line}`);
}

const repoRoot = join(__dirname, "..", "..", "..", "..");
const moduleDir = join(repoRoot, "functions", "src", "identity");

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
      "const userDataRef = db.doc(`users/${userId}/settings/userData`);\nawait userDataRef.update({\n  ...updates,\n  updatedAt: now,\n});",
      // Other shapes a new writer could take.
      `await ref.update({ companies: next, updatedAt: now });`,
      `tx.update(ref, { "personalEntity.partnerId": partnerId });`,
      `await ref.set({ userId, markedAsMe: [partnerId] }, { merge: true });`,
      `await updateDoc(doc(db, "users", uid, "settings", "userData"), { identityPartnerIds: ids });`,
      `await db.doc(identityDocPath(userId)).set(data);`,
      // The document's ref held in a variable, whatever is written through it.
      "const ref = db.doc(`users/${uid}/settings/userData`);\nawait ref.set(doc, { merge: true });",
      "const ref = db.doc(`users/${uid}/settings/userData`);\nawait db.runTransaction(async (tx) => {\n  tx.set(ref, fields);\n});",
      "const target = db\n  .collection(`users/${uid}/settings`)\n  .doc(\"userData\");\nbatch.update(target, updates);",
      "const ref: DocumentReference = db.doc(identityDocPath(uid));\nawait ref.delete();",
      // A helper handed the document's id.
      "await deleteDocById(db, `users/${userId}/settings`, \"userData\");",
    ];
    for (const shape of shapes) expect(findings(shape), shape).not.toEqual([]);

    // Reads are not writes.
    expect(findings(`const companies = data.companies ?? [];`)).toEqual([]);
    expect(findings(`if (userData.personalEntity === undefined) return;`)).toEqual([]);
    expect(findings(`return { companies: data.companies, markedAsMe: data.markedAsMe };`)).toEqual([]);
    expect(findings("const snap = await db.doc(`users/${userId}/settings/userData`).get();")).toEqual([]);
    expect(findings(`const snap = await db.collection(path).doc("userData").get();`)).toEqual([]);
    expect(findings("const ref = db.doc(`users/${uid}/settings/userData`);\nconst snap = await ref.get();")).toEqual([]);
    // A snapshot of the document is not its ref.
    expect(
      findings("const snap = await db.doc(`users/${uid}/settings/userData`).get();\nawait other.set(snap.data());")
    ).toEqual([]);
    // A Map's set is not a write.
    expect(findings(`byUser.set(userId, { companies: data.companies });`)).toEqual([]);
    // Another document's write.
    expect(findings(`await ref.update({ transactionSuggestions: [] });`)).toEqual([]);
    expect(findings("await deleteDocById(db, `users/${userId}/settings`, \"fiscalYears\");")).toEqual([]);
    expect(findings(`await exportRef.update({ "progress.currentEntity": "userData" });`)).toEqual([]);
  });

  it("an allowance covers one write, not its file", () => {
    const finanzonline = f("functions", "src", "finanzonline", "credentialCallables.ts");
    const merge = (body: string) =>
      `await db.collection("users").doc(uid).collection("settings").doc("userData").set(\n  ${body},\n  { merge: true }\n);`;

    expect(
      offendersIn(finanzonline, merge(`{ finanzonline: { isConfigured: true, lastError: null }, updatedAt: now }`))
    ).toEqual([]);
    // The same call carrying an identity field, or anything beside the status.
    expect(
      offendersIn(finanzonline, merge(`{ finanzonline: { isConfigured: true }, companies: [], updatedAt: now }`))
    ).not.toEqual([]);
    expect(offendersIn(finanzonline, merge(`{ finanzonline: { isConfigured: true }, taxNumber: "1", updatedAt: now }`))).not.toEqual([]);
    expect(offendersIn(finanzonline, merge(`{ ...zipData.userData, updatedAt: now }`))).not.toEqual([]);
    // The same call without the merge replaces the document.
    expect(
      offendersIn(
        finanzonline,
        `await db.collection("settings").doc("userData").set({ finanzonline: { isConfigured: true }, updatedAt: now });`
      )
    ).not.toEqual([]);
    // Another write in the same file.
    expect(offendersIn(finanzonline, `updates.companies = next;`)).not.toEqual([]);
    expect(offendersIn(finanzonline, `await db.collection("settings").doc("userData").delete();`)).not.toEqual([]);

    // Account deletion may delete the document, not write it another way.
    const deletion = f("functions", "src", "user", "deleteUserAccountCallable.ts");
    expect(offendersIn(deletion, "await deleteDocById(db, `users/${userId}/settings`, \"userData\");")).toEqual([]);
    expect(offendersIn(deletion, "await db.doc(`users/${userId}/settings/userData`).set({ companies: [] });")).not.toEqual([]);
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
        offenders.push(...offendersIn(relative, readFileSync(path, "utf8")));
      }
    };
    for (const tree of [join("functions", "src"), "app", "lib", "components", "hooks"]) {
      walk(join(repoRoot, tree));
    }
    expect(offenders).toEqual([]);
  });

  it("every allowance still names a write that is there", () => {
    for (const [relative, allowances] of Object.entries(ALLOWED)) {
      const found = findings(readFileSync(join(repoRoot, relative), "utf8"));
      for (const allowance of allowances) {
        expect(found.some((finding) => allows(allowance, finding)), `${relative}: ${allowance.why}`).toBe(true);
      }
    }
  });
});
