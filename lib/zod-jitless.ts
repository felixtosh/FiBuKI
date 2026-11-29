// zod in the browser never evals (#684).
//
// The production CSP has no 'unsafe-eval'. zod probes for eval with
// `new Function("")` on its first object parse; the browser reports that as a
// CSP violation although zod catches the throw and parses without it. Under
// `jitless` zod skips the probe. Import this before anything that parses with
// zod in a browser bundle: today that is the chat, whose stream `ai` validates.
//
// Browser only: zod's config is one object per process, and a client component
// is also rendered on the server, where no CSP applies and the chat's tools
// keep zod's compiled parsers.
import { z } from "zod";

if (typeof window !== "undefined") {
  z.config({ jitless: true });
}
