/**
 * A stored timestamp, by its shape (#690, #647 decision 4).
 *
 * The browser reads a `Timestamp` from `firebase/firestore`, the server one
 * from `firebase-admin/firestore`. Both satisfy this type, so a module that
 * names it can be shared by both sides and neither converts anything.
 * `types/structural-timestamp.compile-test.ts` holds both SDKs to it.
 *
 * Browser-safe: no imports.
 */
export interface StructuralTimestamp {
  readonly seconds: number;
  readonly nanoseconds: number;
  toDate(): Date;
  toMillis(): number;
}
