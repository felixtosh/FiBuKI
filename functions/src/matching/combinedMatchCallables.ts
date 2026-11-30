/**
 * Callables for a Combined Match (#875, #879): list a Transaction's, accept
 * one, reject one. Thin over `combinedMatchOps.ts`, which the MCP tools share.
 * Every set is the matcher's answer, never the client's.
 */

import { createCallable } from "../utils/createCallable";
import { acceptCombinedMatch, listCombinedMatches, rejectCombinedMatch } from "./combinedMatchOps";
import type { CombinedMatch } from "./matcher";
import type { ConnectOutcome } from "../fileConnections/writer";

export const getCombinedMatchesCallable = createCallable<{ transactionId: string }, { matches: CombinedMatch[] }>(
  { name: "getCombinedMatches", timeoutSeconds: 30 },
  async (ctx, request) => ({ matches: await listCombinedMatches(ctx.db, ctx.userId, request?.transactionId) })
);

export const acceptCombinedMatchCallable = createCallable<
  { transactionId: string; fileIds: string[] },
  { combinedMatchId: string; outcomes: ConnectOutcome[] }
>({ name: "acceptCombinedMatch", timeoutSeconds: 60 }, async (ctx, request) =>
  acceptCombinedMatch(ctx.db, ctx.userId, request?.transactionId, request?.fileIds, "suggestion")
);

export const rejectCombinedMatchCallable = createCallable<
  { transactionId: string; fileIds: string[]; reason?: string },
  { alreadyRejected: boolean; fileIds: string[] }
>({ name: "rejectCombinedMatch", timeoutSeconds: 30 }, async (ctx, request) =>
  rejectCombinedMatch(ctx.db, ctx.userId, request?.transactionId, request?.fileIds, request?.reason, "manual")
);
