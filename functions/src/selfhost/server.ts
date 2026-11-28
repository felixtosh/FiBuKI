/**
 * fibuki-api process entry: boots the index.ts barrel through the selfhost
 * shims and serves every mounted callable/request function.
 *
 * Must run with the module aliases active, which vite-node gets from the
 * same config the tests use:
 *
 *   npx vite-node --config vitest.selfhost.config.ts src/selfhost/server.ts
 *
 * Auth (in precedence order):
 *   1. FIBUKI_DEV_UID=<uid>  — dev bypass, accepts ANY bearer as that uid.
 *   2. OIDC_ISSUER set       — external OIDC (Authentik/Keycloak/Entra):
 *      verify id_token via JWKS (createOidcVerifier), map sub->uid,
 *      OIDC_ADMIN_GROUP -> token.admin. Built-in auth stays unmounted.
 *   3. neither               — Better Auth built-in (the default since W1
 *      chunk 3): createSelfhostAuth() verifies its own JWTs and its fetch
 *      handler is mounted at /__auth. Requires FIBUKI_AUTH_SECRET whenever
 *      DATABASE_URL is set (createSelfhostAuth refuses to start otherwise).
 * Never set FIBUKI_DEV_UID in production; it defeats the other two.
 */

import { enableAutoDrain } from "./bus";
import { startTriggerQueueDrain } from "./trigger-queue-drain";
import { createCronHost } from "./cron-host";
import { resweepPendingExtractions } from "./extraction-resweep";
import { startExtractionWorker } from "./extraction-worker";
import { createHost, type TokenVerifier } from "./host";
import { createOidcVerifier } from "./oidc-verifier";
import { createSelfhostAuth } from "./better-auth";
import { withAccountProvisioning } from "./ensure-account";

interface ResolvedAuth {
  verifyToken: TokenVerifier;
  /** Set only in built-in mode: the Better Auth handler for /__auth. */
  authHandler?: (req: Request) => Promise<Response>;
}

async function resolveVerifier(): Promise<ResolvedAuth> {
  // #159 findings 1+3: every successfully verified request provisions its
  // account (auth_users row + subscriptions doc with budget fields). In OIDC
  // mode the token's group-derived admin flag is additionally mirrored into
  // auth_users.customClaims (the one store the admin panel reads), so panel
  // and guard share a single identity source. Better Auth mode must NOT sync:
  // there the claims store is the token's source, and an old token would
  // write a stale admin bit back.
  const devUid = process.env.FIBUKI_DEV_UID;
  if (devUid) {
    console.warn(`fibuki-api: DEV AUTH MODE — every bearer token authenticates as "${devUid}"`);
    return {
      verifyToken: withAccountProvisioning(
        // Admin follows the web's dev user, so both sides agree on what it may read.
        async () => ({ uid: devUid, token: { admin: process.env.NEXT_PUBLIC_FIBUKI_DEV_ADMIN === "true" } }),
        { syncAdminClaim: false },
      ),
    };
  }

  const issuer = process.env.OIDC_ISSUER;
  if (issuer) {
    console.log(`fibuki-api: external OIDC verification against issuer ${issuer}`);
    return {
      verifyToken: withAccountProvisioning(
        createOidcVerifier({
          issuer,
          jwksUri: process.env.OIDC_JWKS_URI,
          audience: process.env.OIDC_AUDIENCE,
          adminGroup: process.env.OIDC_ADMIN_GROUP,
          groupsClaim: process.env.OIDC_GROUPS_CLAIM,
        }),
        { syncAdminClaim: true },
      ),
    };
  }

  console.log("fibuki-api: built-in auth (Better Auth) — endpoints at /__auth");
  if (
    (process.env.GOOGLE_CLIENT_ID || process.env.GOOGLE_CLIENT_SECRET) &&
    !process.env.FIBUKI_AUTH_ISSUER &&
    !process.env.BETTER_AUTH_URL
  ) {
    // The issuer doubles as the OAuth redirect_uri base — without it Google
    // gets the unreachable internal placeholder and every social sign-in dies
    // at the consent screen with a redirect_uri mismatch.
    console.warn(
      "fibuki-api: GOOGLE_CLIENT_ID is set but FIBUKI_AUTH_ISSUER is not — " +
        "Google OAuth would use the internal placeholder URL. Set FIBUKI_AUTH_ISSUER " +
        "to this deployment's public URL.",
    );
  }
  const auth = await createSelfhostAuth();
  return {
    verifyToken: withAccountProvisioning(auth.verifier, { syncAdminClaim: false }),
    authHandler: auth.handler,
  };
}

async function main() {
  // Without this, no trigger fires in a deployed host: the barrel's
  // onDocumentCreated/Updated handlers register on the bus, but only tests
  // ever called drainChanges(). Extraction, matching cascades and invoicing
  // hooks all queued in memory forever. Enable BEFORE the barrel import so
  // nothing registered can outrun it.
  enableAutoDrain();

  const barrel = await import("../index");

  const { verifyToken, authHandler } = await resolveVerifier();

  const { app, inventory } = createHost(barrel as Record<string, unknown>, {
    verifyToken,
    authHandler,
    log: (m) => console.error(m),
  });

  // FIBUKI_NO_CRON=1 runs the HTTP host without schedules (e.g. a second
  // replica, or poking callables without the queue drains firing).
  const cron = createCronHost(barrel as Record<string, unknown>, {
    log: (m) => console.error(m),
  });
  if (process.env.FIBUKI_NO_CRON) {
    console.warn(`fibuki-api: FIBUKI_NO_CRON set — ${cron.jobs.length} scheduled jobs NOT started`);
  } else {
    cron.start();
    for (const job of cron.jobs) {
      console.log(`cron: ${job.name} [${job.schedule} -> ${job.cron} ${job.timezone}]`);
    }
  }

  // Cross-process trigger delivery. fibuki-web writes through the same shim but
  // has no trigger registry and nothing draining its bus, so its changes land in
  // `trigger_events` and are dispatched here. Without this, every trigger whose
  // originating write comes from `app/api/**` stays dead — silently, which is
  // how it went unnoticed until the mailbox-connect sync never queued.
  const triggerQueue = startTriggerQueueDrain({ log: (m) => console.log(m) });

  // Extraction runs outside the trigger queue (#603): the upload trigger
  // writes a job, and this worker runs it. Every replica runs one, whatever
  // FIBUKI_NO_CRON says; claims are safe without a lock.
  const extractionWorker = startExtractionWorker();

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      triggerQueue.stop();
      void Promise.allSettled([extractionWorker.stop(), cron.stop()]).finally(() =>
        process.exit(0),
      );
    });
  }

  // A File waiting for its Extraction with no job (written before the queue
  // existed, or its job lost between the two writes) would stay unextracted
  // forever. Fire-and-forget: a failed sweep logs and the next boot retries.
  void resweepPendingExtractions((m) => console.log(m)).catch((err) => {
    console.error("extraction resweep failed:", err);
  });

  const port = Number(process.env.PORT ?? 8788);
  app.listen(port, (err?: Error) => {
    // Express 5 calls this with the error when the port cannot be bound (in
    // use, not permitted), where Express 4 left it to crash the process. A
    // host that is not listening must not say it is, nor stay up.
    if (err) {
      console.error(`fibuki-api: fatal startup error — cannot listen on :${port}: ${err.message}`);
      process.exit(1);
    }
    console.log(
      `fibuki-api listening on :${port} — ${inventory.callables.length} callables, ` +
        `${inventory.requests.length} request functions, ${cron.jobs.length} scheduled jobs, ` +
        `${inventory.excluded.length} excluded`,
    );
  });
}

main().catch((err) => {
  // Fatal boot errors (e.g. DATABASE_URL without FIBUKI_AUTH_SECRET) exit
  // cleanly with the message instead of an unhandled-rejection trace.
  console.error(`fibuki-api: fatal startup error — ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
