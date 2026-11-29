/**
 * The production CSP has no 'unsafe-eval' (#684). zod probes for eval with
 * `new Function("")` on its first object parse; the browser reports that as a
 * CSP violation even though zod catches the throw. The chat validates its
 * stream with zod (through `ai`), so the chat's bundle switches the probe off.
 */

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("zod in the browser", () => {
  it("parses an object without constructing a Function", async () => {
    await import("@/lib/zod-jitless");

    let constructed = 0;
    const RealFunction = globalThis.Function;
    vi.stubGlobal(
      "Function",
      new Proxy(RealFunction, {
        construct(target, args) {
          constructed += 1;
          return Reflect.construct(target, args);
        },
      }),
    );

    expect(z.config().jitless).toBe(true);
    expect(z.object({ amount: z.number() }).parse({ amount: 1250 })).toEqual({ amount: 1250 });
    expect(constructed).toBe(0);
  });

  it("the chat, the one browser bundle that loads zod, switches the probe off first", () => {
    const source = readFileSync("components/chat/chat-provider.tsx", "utf8");
    expect(source).toContain('import "@/lib/zod-jitless";');
    expect(source.indexOf('import "@/lib/zod-jitless";')).toBeLessThan(source.indexOf("@ai-sdk/react"));
  });
});
