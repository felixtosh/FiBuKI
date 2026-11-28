/**
 * The browser's two doors into Partner email learning (#631): the connect
 * overlay's "add this domain" and the Partner panel's "remove this pattern".
 * The Partner must be the caller's own.
 */

import { createCallable, HttpsError } from "../utils/createCallable";
import {
  addPartnerEmailDomain,
  normalizeEmailDomain,
  removePartnerEmailSearchPattern,
} from "./emailLearning";

function partnerIdOf(value: unknown): string {
  if (typeof value !== "string" || !value || value.includes("/")) {
    throw new HttpsError("invalid-argument", "partnerId is required");
  }
  return value;
}

/** A sender domain such as `hetzner.com`: no address, no path, nothing but a host name. */
const DOMAIN = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/;

export const addEmailDomainToPartnerCallable = createCallable<
  { partnerId: string; domain: string },
  { success: boolean; added: boolean }
>({ name: "addEmailDomainToPartner" }, async (ctx, request) => {
  const partnerId = partnerIdOf(request.partnerId);
  const domain = normalizeEmailDomain(request.domain);
  if (!DOMAIN.test(domain) || domain.length > 253) {
    throw new HttpsError("invalid-argument", "domain must be an email domain, like example.com");
  }
  const outcome = await addPartnerEmailDomain(ctx.db, ctx.userId, partnerId, domain);
  if (outcome === "not-found") throw new HttpsError("not-found", "Partner not found");
  return { success: true, added: outcome === "added" };
});

export const removeEmailPatternFromPartnerCallable = createCallable<
  { partnerId: string; pattern: string },
  { success: boolean; removed: boolean }
>({ name: "removeEmailPatternFromPartner" }, async (ctx, request) => {
  const partnerId = partnerIdOf(request.partnerId);
  if (typeof request.pattern !== "string" || !request.pattern.trim()) {
    throw new HttpsError("invalid-argument", "pattern is required");
  }
  const outcome = await removePartnerEmailSearchPattern(ctx.db, ctx.userId, partnerId, request.pattern);
  if (outcome === "not-found") throw new HttpsError("not-found", "Partner not found");
  if (outcome === "unchanged") throw new HttpsError("not-found", "Pattern not found");
  return { success: true, removed: true };
});
