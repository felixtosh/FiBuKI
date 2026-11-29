/**
 * How a failure the IMAP library raises is named on the mailbox page. The
 * live test (classify-error.live.test.ts) covers a real server; this one pins
 * failures that are hard to stage live.
 */
import { describe, it, expect } from "vitest";
import { classifyImapError } from "./classify-error";

describe("classifyImapError", () => {
  it("names imapflow's own socket timeout as an unreachable server", () => {
    // imapflow raises this when the server stops answering: message
    // "Socket timeout", code "ETIMEOUT" (not Node's ETIMEDOUT).
    const timeout = Object.assign(new Error("Socket timeout"), { code: "ETIMEOUT" });
    expect(classifyImapError(timeout).code).toBe("unreachable");
  });

  it("names a timeout that carries only the code as an unreachable server", () => {
    const timeout = Object.assign(new Error("Connection lost"), { code: "ETIMEOUT" });
    expect(classifyImapError(timeout).code).toBe("unreachable");
  });

  it("keeps an unrecognised failure as connect_failed", () => {
    expect(classifyImapError(new Error("Unexpected close")).code).toBe("connect_failed");
  });
});
