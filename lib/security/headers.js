// Response headers for every page, consumed by next.config.ts headers().
//
// Cross-Origin-Embedder-Policy is deliberately absent (#255): cross-origin
// isolation buys nothing FiBuKI uses, and require-corp breaks the Google
// sign-in popup and the document and mail-attachment viewers.

/**
 * The Content-Security-Policy a build sends.
 *
 * @param {object} options
 * @param {boolean} options.isDev the dev server (`next dev`), not a production build
 * @param {string[]} options.selfHostConnectSrc the self-host API and OIDC issuer origins
 * @param {string[]} options.selfHostMediaSrc the self-host API origin, which serves storage downloads
 */
export function contentSecurityPolicy({ isDev, selfHostConnectSrc, selfHostMediaSrc }) {
  // In dev we need to talk to the Firebase emulators (auth:9099, firestore:8080,
  // storage:9199, functions:5001) and Next's HMR (ws://localhost:*) over plain
  // HTTP. Production keeps the strict allow-list for CASA Tier 2.
  const devConnectSrc = isDev
    ? [
        "http://127.0.0.1:*",
        "http://localhost:*",
        "ws://127.0.0.1:*",
        "ws://localhost:*",
      ]
    : [];

  const devImgSrc = isDev ? ["http://127.0.0.1:*", "http://localhost:*"] : [];

  /** @type {Record<string, string[]>} */
  const directives = {
    "default-src": ["'self'"],
    "base-uri": ["'self'"],
    "object-src": ["'none'"],
    "frame-ancestors": ["'none'"],
    "form-action": ["'self'", "https://accounts.google.com"],
    "manifest-src": ["'self'"],
    "worker-src": ["'self'", "blob:"],
    "script-src": [
      "'self'",
      "'unsafe-inline'",
      // No eval in production (#684). 'wasm-unsafe-eval' allows WebAssembly
      // only: pdf.js compiles its JPEG 2000 decoder with it (#681), and without
      // it scans draw blank in the PDF viewer and thumbnail. The dev server
      // keeps 'unsafe-eval', which React's dev build needs and which covers
      // WebAssembly too.
      isDev ? "'unsafe-eval'" : "'wasm-unsafe-eval'",
      "https://apis.google.com",
      "https://www.gstatic.com",
      "https://www.google.com",
      "https://www.googletagmanager.com",
    ],
    "style-src": ["'self'", "'unsafe-inline'"],
    "img-src": [
      "'self'",
      "data:",
      "blob:",
      "https://*.googleusercontent.com",
      "https://*.googleapis.com",
      "https://www.google.com",
      "https://www.gstatic.com",
      "https://asset.brandfetch.io",
      ...selfHostMediaSrc,
      ...devImgSrc,
    ],
    "font-src": ["'self'", "data:"],
    "connect-src": [
      "'self'",
      // PdfPageViewer (pdf.js) reads the document over XHR, and on the self-host
      // stack that document is a blob: URL — the file is fetched with an
      // Authorization header and handed to the viewer as a blob rather than as a
      // tokenised URL (hooks/use-file-object-url.ts). `'self'` does NOT cover the
      // blob: scheme, so without this the full-screen preview is blocked while the
      // iframe thumbnail still works, because frame-src already allows blob:.
      //
      // Low risk: a blob: URL is origin-bound, unguessable, and created by this page,
      // so this permits reading our own buffers and cannot reach an external host.
      // Same reasoning already applied to img-src, worker-src and frame-src.
      "blob:",
      "https://*.googleapis.com",
      "https://*.cloudfunctions.net",
      "https://*.firebaseio.com",
      "https://*.firebaseapp.com",
      "https://firebasestorage.googleapis.com",
      "https://identitytoolkit.googleapis.com",
      "https://securetoken.googleapis.com",
      "https://oauth2.googleapis.com",
      "https://api.truelayer.com",
      "https://api.truelayer-sandbox.com",
      "https://auth.truelayer.com",
      "https://auth.truelayer-sandbox.com",
      "https://*.finapi.io",
      "https://*.plaid.com",
      "https://www.google.com",
      "https://www.gstatic.com",
      ...selfHostConnectSrc,
      ...devConnectSrc,
    ],
    "frame-src": [
      "'self'",
      // PDF/file previews render fetched attachments as iframes from blob: URLs.
      "blob:",
      // Issued invoice PDFs are served from Firebase Storage signed URLs.
      "https://firebasestorage.googleapis.com",
      "https://*.firebaseapp.com",
      "https://accounts.google.com",
      "https://www.google.com",
      // Self-host storage downloads render as <iframe> from the API origin.
      ...selfHostMediaSrc,
      // Firebase Auth emulator injects an iframe for OAuth popup flows in dev.
      ...(isDev ? ["http://127.0.0.1:*", "http://localhost:*"] : []),
    ],
    // `upgrade-insecure-requests` would rewrite http://127.0.0.1:* emulator URLs
    // to https://, which the emulators don't serve. Only apply in production.
    ...(isDev ? {} : { "upgrade-insecure-requests": [] }),
  };

  return Object.entries(directives)
    .map(([directive, values]) =>
      values.length > 0 ? `${directive} ${values.join(" ")}` : directive
    )
    .join("; ");
}

/**
 * @param {string} csp
 * @param {boolean} selfHost
 */
function baseHeaders(csp, selfHost) {
  return [
    {
      key: "Cross-Origin-Opener-Policy",
      // Self-host opens nothing that reports back through window.opener:
      // sign-in is a full-page redirect (lib/selfhost/auth-client.ts
      // signInWithPopup), and the mail and folder connects navigate in the same
      // tab. The Firebase build's signInWithPopup needs the opener (#684).
      value: selfHost ? "same-origin" : "same-origin-allow-popups",
    },
    { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
    {
      key: "Strict-Transport-Security",
      value: "max-age=63072000; includeSubDomains; preload",
    },
    { key: "X-Frame-Options", value: "DENY" },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    {
      key: "Permissions-Policy",
      value:
        "camera=(), microphone=(), geolocation=(), payment=(self), interest-cohort=()",
    },
    { key: "Content-Security-Policy", value: csp },
  ];
}

// Outgoing emails hotlink this image, and webmail clients load it from their
// own origin, so it must stay cross-origin readable. Next applies the later
// rule's value when two rules set the same key.
const EMBEDDABLE_ASSETS = ["/email-image.png"];

/**
 * @param {string} csp
 * @param {{ selfHost?: boolean }} [options] `selfHost`: the self-host build (FIBUKI_BACKEND=selfhost)
 */
export function securityHeaderRules(csp, { selfHost = false } = {}) {
  return [
    { source: "/(.*)", headers: baseHeaders(csp, selfHost) },
    ...EMBEDDABLE_ASSETS.map((source) => ({
      source,
      headers: [{ key: "Cross-Origin-Resource-Policy", value: "cross-origin" }],
    })),
  ];
}

/** @param {string | undefined} url */
function safeOrigin(url) {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * The header rules a build ships, from its environment alone: what
 * next.config.ts headers() returns.
 *
 * The self-host client talks to fibuki-api and Authentik from the browser, so
 * the strict CSP must allow those origins. connect-src: XHR/fetch to the data
 * plane (API) + OIDC discovery/token endpoints (issuer). img-src/frame-src: the
 * API origin serves storage downloads rendered as <img>/<iframe> (?token= URLs).
 *
 * @param {Record<string, string | undefined>} env `process.env`
 */
export function securityHeadersFromEnv(env) {
  const selfHost = env.FIBUKI_BACKEND === "selfhost";
  const apiOrigin = selfHost ? safeOrigin(env.NEXT_PUBLIC_FIBUKI_API_URL) : null;
  const oidcOrigin = selfHost ? safeOrigin(env.NEXT_PUBLIC_OIDC_ISSUER) : null;
  const csp = contentSecurityPolicy({
    isDev: env.NODE_ENV !== "production",
    selfHostConnectSrc: [apiOrigin, oidcOrigin].filter((origin) => origin !== null),
    selfHostMediaSrc: [apiOrigin].filter((origin) => origin !== null),
  });
  return securityHeaderRules(csp, { selfHost });
}
