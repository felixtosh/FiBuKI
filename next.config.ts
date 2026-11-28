import type { NextConfig } from "next";
import path from "path";
import { fileURLToPath } from "url";
import createNextIntlPlugin from "next-intl/plugin";
import { contentSecurityPolicy, securityHeaderRules } from "./lib/security/headers.js";

const withNextIntl = createNextIntlPlugin("./i18n/request.ts");

const IS_DEV = process.env.NODE_ENV !== "production";

// ---------------------------------------------------------------------------
// Self-host backend (work item 6): swap the Firebase client SDK for the
// API-client shims at module resolution, the same trick the backend shims use.
// Active ONLY when FIBUKI_BACKEND=selfhost; a normal Firebase build is a no-op.
// Shims live in lib/selfhost/, so the app code is unmodified. See
// frontend-shim-design.md §1.
// ---------------------------------------------------------------------------
const IS_SELFHOST = process.env.FIBUKI_BACKEND === "selfhost";
const SELFHOST_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "lib/selfhost");
const SELFHOST_SHIMS: Record<string, string> = {
  "firebase/app": "app-shim.ts",
  "firebase/firestore": "firestore-client.ts",
  "firebase/storage": "storage-client.ts",
  "firebase/functions": "functions-client.ts",
  "firebase/auth": "auth-client.ts",
  // SERVER-side auth for the ~45 routes under app/api. Not a client SDK, but the
  // same problem: the upstream helper verifies a FIREBASE ID token (RS256, via
  // firebase-admin), while a self-host deployment's tokens come from Better Auth and
  // are signed EdDSA. firebase-admin rejects them outright —
  //   "incorrect algorithm. Expected RS256 but got EdDSA"
  // — so every server-authenticated route answered 401. Aliasing here fixes all of
  // them at once and keeps Firebase code out of a Firebase-free build, rather than
  // branching inside the helper. Same technique the API build already uses for
  // utils/mailer and utils/buildDownloadUrl.
  "@/lib/auth/get-server-user": "get-server-user-shim.ts",
  // SERVER-side document IO. Same class of problem as the auth helper above, one
  // layer deeper: `lib/firebase/admin.ts` boots the Firebase Admin SDK, which
  // authenticates with Google Application Default Credentials. Off GCP there are
  // none, so all ~35 modules calling getAdminDb() died with
  //   Could not load the default credentials
  // — the chat agent's tools, the public invoice share page, precision search, the
  // worker endpoint, Gmail and the auth routes. One alias, all of them.
  "@/lib/firebase/admin": "admin-shim.ts",
  // ~20 modules import Timestamp/FieldValue straight from this specifier instead of
  // going through the helper above. They need no credentials, so it "works"
  // unaliased — but the shim's serialiser does `instanceof Timestamp` against its
  // own copy of @google-cloud/firestore, and a second nested copy would make
  // timestamps round-trip as opaque objects. Aliasing makes the web build resolve
  // what the api build and the test profile already resolve.
  "firebase-admin/firestore": "firestore-admin-shim.ts",
};
// Webpack resolves aliases to absolute filesystem paths.
const SELFHOST_ALIASES: Record<string, string> = Object.fromEntries(
  Object.entries(SELFHOST_SHIMS).map(([spec, file]) => [spec, path.join(SELFHOST_DIR, file)]),
);
// Turbopack's resolveAlias interprets values as project-root-relative (or bare
// module) specifiers — an ABSOLUTE path gets mis-resolved (e.g. /app/lib/... →
// ./app/lib/...), so it must get `./lib/selfhost/<file>` instead.
const SELFHOST_ALIASES_TURBO: Record<string, string> = Object.fromEntries(
  Object.entries(SELFHOST_SHIMS).map(([spec, file]) => [spec, `./lib/selfhost/${file}`]),
);

// The self-host client talks to fibuki-api and Authentik from the browser, so
// the strict CSP must allow those origins. connect-src: XHR/fetch to the data
// plane (API) + OIDC discovery/token endpoints (issuer). img-src/frame-src: the
// API origin serves storage downloads rendered as <img>/<iframe> (?token= URLs).
function safeOrigin(u?: string): string | null {
  if (!u) return null;
  try {
    return new URL(u).origin;
  } catch {
    return null;
  }
}
const SELFHOST_API_ORIGIN = IS_SELFHOST ? safeOrigin(process.env.NEXT_PUBLIC_FIBUKI_API_URL) : null;
const SELFHOST_OIDC_ORIGIN = IS_SELFHOST ? safeOrigin(process.env.NEXT_PUBLIC_OIDC_ISSUER) : null;
const SELFHOST_CONNECT_SRC = [SELFHOST_API_ORIGIN, SELFHOST_OIDC_ORIGIN].filter(Boolean) as string[];
const SELFHOST_MEDIA_SRC = [SELFHOST_API_ORIGIN].filter(Boolean) as string[];

const CSP = contentSecurityPolicy({
  isDev: IS_DEV,
  selfHostConnectSrc: SELFHOST_CONNECT_SRC,
  selfHostMediaSrc: SELFHOST_MEDIA_SRC,
});

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // imapflow is a Node-only IMAP client used by /api/mail/imap/connect; keep it
  // out of the bundle so its dynamic requires resolve at runtime.
  // Node-only server packages: kept out of the bundle so their native/dynamic
  // requires resolve at runtime. minio and pg arrive with the self-host document
  // and blob IO shims (lib/selfhost/admin-shim.ts).
  serverExternalPackages: ["imapflow", "minio", "pg"],
  // Surface the backend choice to the client bundle so the shared UI can gate
  // self-host-only differences (e.g. hiding the GitHub button, which the
  // self-host auth client can't service). FIBUKI_BACKEND itself is server-only;
  // this is the NEXT_PUBLIC_* mirror the browser reads. Absent (undefined) in a
  // normal Firebase build. See lib/auth/social-providers.ts.
  ...(IS_SELFHOST ? { env: { NEXT_PUBLIC_FIBUKI_BACKEND: "selfhost" } } : {}),
  // Turbopack (Next 16 default for dev + build): exact-specifier aliases.
  ...(IS_SELFHOST
    ? { turbopack: { resolveAlias: SELFHOST_ALIASES_TURBO } }
    : {}),
  // Webpack fallback (e.g. `next build --webpack`): same map, exact match via
  // the `$` suffix so `firebase/firestore/lite`-style subpaths are untouched.
  webpack(config: { resolve: { alias: Record<string, string> } }) {
    if (IS_SELFHOST) {
      for (const [spec, target] of Object.entries(SELFHOST_ALIASES)) {
        config.resolve.alias[`${spec}$`] = target;
      }
    }
    return config;
  },
  async headers() {
    return securityHeaderRules(CSP, { selfHost: IS_SELFHOST });
  },
  async redirects() {
    // /categories was a duplicate of /settings/categories (#650). Next keeps the
    // query string on a config redirect, so /categories?id=x still opens x.
    return [
      { source: "/categories", destination: "/settings/categories", permanent: false },
    ];
  },
  async rewrites() {
    // In dev the Firebase Auth emulator hosts its own /__/auth/ handler at
    // 127.0.0.1:9099; forwarding to prod intercepts the OAuth callback and
    // breaks sign-in via the emulator.
    if (IS_DEV) return [];
    return [
      {
        source: "/__/auth/:path*",
        destination: "https://taxstudio-f12fb.firebaseapp.com/__/auth/:path*",
      },
    ];
  },
};

export default withNextIntl(nextConfig);
