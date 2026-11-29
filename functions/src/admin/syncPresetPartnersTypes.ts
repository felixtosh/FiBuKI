/**
 * The wire types of `syncPresetPartners` (#836), shared with the web app. No
 * imports, so the app's typecheck never reaches `createCallable` or
 * `firebase-functions` through them (held by IMPORT_FREE in
 * `browser-imports.test.ts`).
 */

/** The stored fields the sync writes from the list when they are empty or what it last wrote. */
export type PresetSyncField = "vatId" | "website" | "country";

/** The callable takes no arguments. */
export type SyncPresetPartnersRequest = Record<string, never> | null;

export interface PresetConflict {
  preset: string;
  field: PresetSyncField;
  stored: string;
  /** Null when the list has no value for the field. */
  list: string | null;
}

export interface SyncPresetPartnersResponse {
  /** Stored presets whose name, aliases, patterns, VAT id, website or country changed. */
  updated: number;
  /** Presets of the list the deployment did not have yet. */
  created: number;
  unchanged: number;
  /** Stored presets the list no longer has: left as they are. */
  notInList: number;
  updatedNames: string[];
  createdNames: string[];
  notInListNames: string[];
  /** Fields whose stored value is neither empty, the list's, nor the one last written: left as they are. */
  conflicts: PresetConflict[];
}
