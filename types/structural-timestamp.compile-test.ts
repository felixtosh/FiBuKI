/**
 * Compile-only test (#690): both SDKs' `Timestamp` are assignable to the
 * structural timestamp type the shared modules use, so neither the browser nor
 * the server converts anything. Nothing runs here; the app's type-check
 * (`npx tsc --noEmit`, in CI) fails when either stops fitting. It lives in the
 * app tree because only the app installs both SDKs.
 */

import type { Timestamp as ClientTimestamp } from "firebase/firestore";
import type { Timestamp as AdminTimestamp } from "firebase-admin/firestore";
import type { StructuralTimestamp } from "@/functions/src/utils/structuralTimestamp";

/** `true` when From is assignable to To; otherwise `never`, which `true` does not fit. */
type Assignable<From, To> = [From] extends [To] ? true : never;

export const clientTimestampFits: Assignable<ClientTimestamp, StructuralTimestamp> = true;
export const adminTimestampFits: Assignable<AdminTimestamp, StructuralTimestamp> = true;
