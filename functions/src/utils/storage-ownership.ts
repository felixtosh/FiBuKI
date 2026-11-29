/**
 * Whose a stored object is, by its path: the one rule the blob route
 * (selfhost/storage-routes.ts) and the server's own readers share. Pure, no
 * imports, so both sides can take it without a cycle.
 *
 * A User reaches their own objects, on the prefixes the app uses, with the
 * methods it uses there. `{uid}` is where the owner's uid sits; at least one
 * segment follows the prefix. Anything not on this table is no one's to reach
 * through a User's request, and no File's to point at.
 *
 *   prefix                 read  write/delete  written by
 *   files/{uid}/           yes   yes           the browser's uploads; every server File writer
 *   users/{uid}/files/     yes   no            splitFile, the upload tool
 *   csvImports/{uid}/      yes   yes           a CSV import's source file (lib/operations/csv-storage-ops.ts)
 *   user-imports/{uid}/    yes   yes           an account import's ZIP (hooks/use-user-import.ts)
 *   user-exports/{uid}/    yes   no            the account export job
 *   bmd-exports/{uid}/     yes   no            the BMD export job
 *   thumbnails/{uid}/      yes   no            older accounts' thumbnails
 *   receipts/{uid}/        yes   no            older accounts' receipts
 *   imports/{uid}/         yes   no            older accounts' CSV import files
 *   exports/{uid}/         yes   no            older accounts' exports
 */

const OWN_OBJECTS: ReadonlyArray<{ prefix: readonly string[]; write: boolean }> = [
  { prefix: ["files", "{uid}"], write: true },
  { prefix: ["users", "{uid}", "files"], write: false },
  { prefix: ["csvImports", "{uid}"], write: true },
  { prefix: ["user-imports", "{uid}"], write: true },
  { prefix: ["user-exports", "{uid}"], write: false },
  { prefix: ["bmd-exports", "{uid}"], write: false },
  { prefix: ["thumbnails", "{uid}"], write: false },
  { prefix: ["receipts", "{uid}"], write: false },
  { prefix: ["imports", "{uid}"], write: false },
  { prefix: ["exports", "{uid}"], write: false },
];

/** A uid that can stand for one path segment. */
function isPathUid(uid: unknown): uid is string {
  return typeof uid === "string" && uid !== "" && uid !== "." && uid !== ".." && !uid.includes("/");
}

/** A path made only of real segments: none empty, ".", ".." or holding a backslash. */
function isPlainPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path !== "" &&
    !path.includes("\\") &&
    path.split("/").every((s) => s !== "" && s !== "." && s !== "..")
  );
}

/** Whether `uid` may read (or, with `write`, write and delete) the object at `path`. */
export function mayReach(uid: unknown, path: unknown, write: boolean): boolean {
  if (!isPathUid(uid) || !isPlainPath(path)) return false;
  const segments = path.split("/");
  return OWN_OBJECTS.some(
    (rule) =>
      (rule.write || !write) &&
      segments.length > rule.prefix.length &&
      rule.prefix.every((seg, i) => (seg === "{uid}" ? segments[i] === uid : segments[i] === seg))
  );
}

/** Whether a stored object is `uid`'s own: what a server reader checks before following a stored path. */
export function isOwnObject(uid: unknown, path: unknown): boolean {
  return mayReach(uid, path, false);
}

/** Whether `path` is where a User's own upload of a File goes: `files/<uid>/...`. */
export function isOwnFileUpload(uid: unknown, path: unknown): boolean {
  return mayReach(uid, path, true) && (path as string).startsWith("files/");
}

/** Whether `path` is where a User's own upload of a given prefix goes, e.g. `csvImports`. */
export function isOwnUpload(uid: unknown, path: unknown, prefix: string): boolean {
  return mayReach(uid, path, true) && (path as string).startsWith(`${prefix}/`);
}

/**
 * A file name as a stored object's last segment: every character but letters,
 * digits, "." and "-" becomes "_", so no name can add a segment. The rule the
 * browser upload uses (lib/files/upload-file.ts) and the upload tool shares.
 */
export function storageFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9.-]/g, "_");
}

/**
 * What the storage SDK throws for a missing object, for a path a reader
 * refuses: the step fails as it would for a missing document, and says no more.
 */
export function objectNotFound(path: string): Error {
  return Object.assign(new Error(`No such object: ${path}`), { code: 404 });
}
