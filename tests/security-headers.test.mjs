import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as headers from "../lib/security/headers.js";

const { securityHeaderRules } = headers;

const CSP = "default-src 'self'";

function headersFor(path, options) {
  const merged = new Map();
  for (const rule of securityHeaderRules(CSP, options)) {
    const pattern = new RegExp(`^${rule.source.replace("(.*)", ".*")}$`);
    if (!pattern.test(path)) continue;
    for (const { key, value } of rule.headers) merged.set(key, value);
  }
  return merged;
}

/** The values of one directive of the CSP a build sends. */
// An exact entry of the directive's source list, never a substring of the policy.
function hasSource(sources, origin) {
  return sources.some((source) => source === origin);
}

function directive(options, name) {
  const csp = headers.contentSecurityPolicy(options);
  const found = csp
    .split("; ")
    .map((part) => part.split(" "))
    .find(([key]) => key === name);
  assert.ok(found, `${name} is in the policy`);
  return found.slice(1);
}

const PRODUCTION = { isDev: false, selfHostConnectSrc: [], selfHostMediaSrc: [] };
const DEVELOPMENT = { isDev: true, selfHostConnectSrc: [], selfHostMediaSrc: [] };

test("every path carries CORP same-origin", () => {
  assert.equal(headersFor("/transactions").get("Cross-Origin-Resource-Policy"), "same-origin");
});

test("the email logo stays embeddable from webmail clients", () => {
  assert.equal(headersFor("/email-image.png").get("Cross-Origin-Resource-Policy"), "cross-origin");
});

test("COEP is declined on purpose (#255): it breaks the Google sign-in popup and document viewers", () => {
  assert.equal(headersFor("/transactions").has("Cross-Origin-Embedder-Policy"), false);
  assert.equal(
    headersFor("/transactions", { selfHost: true }).has("Cross-Origin-Embedder-Policy"),
    false,
  );
});

test("the existing headers are kept", () => {
  const h = headersFor("/");
  assert.equal(h.get("X-Frame-Options"), "DENY");
  assert.equal(h.get("Content-Security-Policy"), CSP);
});

// ZAP 90004 covers COEP and COOP with one rule id, and COEP is an accepted
// risk, so the scan no longer reports a COOP regression. These two do (#684).
test("the self-host build isolates its window: COOP same-origin (#684)", () => {
  const h = headersFor("/", { selfHost: true });
  assert.equal(h.get("Cross-Origin-Opener-Policy"), "same-origin");
});

test("the Firebase build keeps COOP same-origin-allow-popups: signInWithPopup needs the opener", () => {
  assert.equal(headersFor("/").get("Cross-Origin-Opener-Policy"), "same-origin-allow-popups");
  assert.equal(
    headersFor("/", { selfHost: false }).get("Cross-Origin-Opener-Policy"),
    "same-origin-allow-popups",
  );
});

// ZAP 10055 covers 'unsafe-eval' and the accepted 'unsafe-inline' with one rule
// id too, so these hold what the scan no longer reports (#684).
test("production scripts may not eval (#684)", () => {
  assert.equal(directive(PRODUCTION, "script-src").includes("'unsafe-eval'"), false);
});

test("production still compiles pdf.js's wasm decoders (#681)", () => {
  assert.ok(directive(PRODUCTION, "script-src").includes("'wasm-unsafe-eval'"));
});

test("the dev server keeps eval: React's dev build needs it", () => {
  assert.ok(directive(DEVELOPMENT, "script-src").includes("'unsafe-eval'"));
});

test("the self-host origins reach connect-src, img-src and frame-src; dev hosts stay out of production", () => {
  const options = {
    isDev: false,
    selfHostConnectSrc: ["https://api.example.test", "https://id.example.test"],
    selfHostMediaSrc: ["https://api.example.test"],
  };
  assert.ok(hasSource(directive(options, "connect-src"), "https://id.example.test"));
  assert.ok(hasSource(directive(options, "img-src"), "https://api.example.test"));
  assert.ok(hasSource(directive(options, "frame-src"), "https://api.example.test"));
  assert.equal(directive(PRODUCTION, "connect-src").includes("http://localhost:*"), false);
  assert.ok(directive(DEVELOPMENT, "connect-src").includes("http://localhost:*"));
});

// Rule 10055 is the whole CSP rule: it also reports a wildcard source and a
// missing directive that has no default-src fallback. Ignored in the scan, held here.
for (const [name, options] of [["production", PRODUCTION], ["dev", DEVELOPMENT]]) {
  test(`the ${name} policy keeps the directives without a fallback and has no wildcard source (#684)`, () => {
    for (const required of ["frame-ancestors", "form-action", "object-src", "base-uri"]) {
      assert.ok(directive(options, required).length > 0, `${required} names its sources`);
    }
    assert.deepEqual(directive(options, "object-src"), ["'none'"]);
    assert.deepEqual(directive(options, "frame-ancestors"), ["'none'"]);
    for (const part of headers.contentSecurityPolicy(options).split("; ")) {
      const [key, ...sources] = part.split(" ");
      for (const source of sources) {
        assert.ok(
          !["*", "http:", "https:", "http://*", "https://*"].includes(source),
          `${key} has the wildcard source ${source}`,
        );
      }
    }
  });
}

// What next.config.ts ships: it hands its environment to securityHeadersFromEnv
// and returns the result, so these read the headers a deployment sends.
function shippedHeaders(env, path = "/") {
  const merged = new Map();
  for (const rule of headers.securityHeadersFromEnv(env)) {
    const pattern = new RegExp(`^${rule.source.replace("(.*)", ".*")}$`);
    if (!pattern.test(path)) continue;
    for (const { key, value } of rule.headers) merged.set(key, value);
  }
  return merged;
}

function shippedDirective(env, name) {
  const found = shippedHeaders(env)
    .get("Content-Security-Policy")
    .split("; ")
    .map((part) => part.split(" "))
    .find(([key]) => key === name);
  assert.ok(found, `${name} is in the policy`);
  return found.slice(1);
}

const FIBUKI_COM = {
  NODE_ENV: "production",
  FIBUKI_BACKEND: "selfhost",
  NEXT_PUBLIC_FIBUKI_API_URL: "https://api.example.test/v1",
  NEXT_PUBLIC_OIDC_ISSUER: "https://id.example.test/application/o/fibuki/",
};

test("a production self-host deployment ships COOP same-origin and a policy without eval (#684)", () => {
  assert.equal(shippedHeaders(FIBUKI_COM).get("Cross-Origin-Opener-Policy"), "same-origin");
  const scripts = shippedDirective(FIBUKI_COM, "script-src");
  assert.equal(scripts.includes("'unsafe-eval'"), false);
  assert.ok(scripts.includes("'wasm-unsafe-eval'"));
  assert.ok(hasSource(shippedDirective(FIBUKI_COM, "connect-src"), "https://api.example.test"));
  assert.ok(hasSource(shippedDirective(FIBUKI_COM, "connect-src"), "https://id.example.test"));
  assert.ok(hasSource(shippedDirective(FIBUKI_COM, "frame-src"), "https://api.example.test"));
  assert.equal(shippedDirective(FIBUKI_COM, "connect-src").includes("http://localhost:*"), false);
  assert.equal(shippedHeaders(FIBUKI_COM, "/email-image.png").get("Cross-Origin-Resource-Policy"), "cross-origin");
});

test("a production Firebase build ships COOP same-origin-allow-popups and ignores the self-host origins", () => {
  const env = { ...FIBUKI_COM, FIBUKI_BACKEND: undefined };
  assert.equal(shippedHeaders(env).get("Cross-Origin-Opener-Policy"), "same-origin-allow-popups");
  assert.equal(shippedDirective(env, "script-src").includes("'unsafe-eval'"), false);
  assert.equal(hasSource(shippedDirective(env, "connect-src"), "https://api.example.test"), false);
});

test("anything but NODE_ENV=production is the dev server and keeps eval", () => {
  for (const NODE_ENV of ["development", "test", undefined]) {
    assert.ok(shippedDirective({ ...FIBUKI_COM, NODE_ENV }, "script-src").includes("'unsafe-eval'"));
  }
});

test("an unreadable self-host URL adds no source", () => {
  const env = { ...FIBUKI_COM, NEXT_PUBLIC_FIBUKI_API_URL: "not a url", NEXT_PUBLIC_OIDC_ISSUER: "" };
  assert.equal(
    shippedHeaders(env).get("Content-Security-Policy"),
    shippedHeaders({ NODE_ENV: "production", FIBUKI_BACKEND: "selfhost" }).get("Content-Security-Policy"),
  );
});

test("next.config.ts returns those headers, built from its environment alone", () => {
  const config = readFileSync(new URL("../next.config.ts", import.meta.url), "utf8");
  assert.match(config, /async headers\(\) \{\s*return securityHeadersFromEnv\(process\.env\);\s*\}/);
  assert.equal(/contentSecurityPolicy|securityHeaderRules|Content-Security-Policy/.test(config), false);
});

// Every finding the scan may stop reporting is written down with its reason.
test("each IGNORE row in .zap/rules.tsv has its accepted-risk entry in the DAST report §8 (#684)", () => {
  const rows = readFileSync(new URL("../.zap/rules.tsv", import.meta.url), "utf8")
    .split("\n")
    .filter((line) => line.trim() && !line.startsWith("#"))
    .map((line) => line.split("\t"));
  for (const row of rows) {
    assert.equal(row.length, 3, `tab-separated id, threshold, comment: ${row.join(" | ")}`);
    assert.equal(row[1], "IGNORE");
    assert.ok(row[2].trim().length > 0, `rule ${row[0]} states its reason`);
  }
  assert.deepEqual(rows.map((row) => row[0]).sort(), ["10049", "10055", "10109", "90004"]);

  const report = readFileSync(
    new URL("../docs/casa/08-dast-remediation-report.md", import.meta.url),
    "utf8",
  );
  const accepted = report.slice(report.indexOf("## 8. Accepted risks"), report.indexOf("## 9."));
  for (const [id] of rows) {
    assert.ok(accepted.includes(`[${id}]`), `§8 has an entry for rule ${id}`);
  }
});
