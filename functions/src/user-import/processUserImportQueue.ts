/**
 * Queue processor for user data imports.
 * Wipes existing data and imports from the uploaded ZIP file.
 */

import { onDocumentUpdated } from "firebase-functions/v2/firestore";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import * as unzipper from "unzipper";
import { Readable } from "stream";

import { UserImport, ExportManifest } from "../types/user-export";
import * as crypto from "crypto";
import {
  parseCsv,
  prepareDocForImport,
  isImportableDocId,
  importStoragePath,
  exportRelativeStoragePath,
} from "./csvParsers";
import {
  sourcesColumns,
  transactionsColumns,
  filesColumns,
  partnersColumns,
  categoriesColumns,
  noReceiptCategoriesColumns,
  fileConnectionsColumns,
} from "../user-export/csvGenerators";
import { buildDownloadUrl } from "../utils/buildDownloadUrl";
import { deleteIdentity, restoreIdentity } from "../identity/identity";

const BATCH_SIZE = 500;
const PROCESSING_TIMEOUT_MS = 4 * 60 * 1000; // 4 minutes

/**
 * Trigger when import status changes to "validating"
 * This indicates the user has confirmed the import
 */
export const processUserImportOnUpdate = onDocumentUpdated(
  {
    document: "userImports/{importId}",
    region: "europe-west1",
    memory: "2GiB",
    timeoutSeconds: 540, // 9 minutes
  },
  async (event) => {
    if (!event.data) return;

    const before = event.data.before.data() as Omit<UserImport, "id">;
    const after = event.data.after.data() as Omit<UserImport, "id">;
    const importId = event.params.importId;

    // Only process when transitioning to "validating" (user confirmed)
    if (before.status === "pending" && after.status === "validating") {
      await processImport(importId, after);
    }
  }
);

/**
 * Main import processing logic
 */
async function processImport(
  importId: string,
  importData: Omit<UserImport, "id">
): Promise<void> {
  const db = getFirestore();
  const storage = getStorage();
  const importRef = db.collection("userImports").doc(importId);
  const startTime = Date.now();

  const { userId, uploadedZipPath } = importData;

  console.log(`[processUserImport] Starting import ${importId} for user ${userId}`);

  // What the wipe took out of the identity document and the restore has not
  // put back yet (#734).
  let keptIdentityFields: Record<string, unknown> = {};

  try {
    // Download ZIP file
    const bucket = storage.bucket();
    const file = bucket.file(uploadedZipPath);
    const [zipContent] = await file.download();

    // Parse ZIP and extract files
    const zipData = await extractZipData(zipContent);

    if (!zipData.manifest) {
      throw new Error("Invalid export: missing manifest");
    }

    // Every id and path the import would write, checked before anything is
    // wiped: an export it cannot take fails while the account is still whole.
    const rows = parseImportRows(zipData);
    const downloadTokens = placeFilesInImporterFolder(rows.files, userId, bucket.name);
    await assertImportable(db, userId, rows, zipData);

    // Update progress: wiping
    await importRef.update({
      status: "wiping",
      "progress.phase": "wiping",
    });

    // Wipe existing user data. What the server keeps in the identity document
    // (the FinanzOnline status) is no part of an export's identity, so it is
    // carried over the wipe and put back with the restore (#734).
    keptIdentityFields = await wipeUserData(db, userId, importRef, startTime);

    // Check timeout
    if (Date.now() - startTime > PROCESSING_TIMEOUT_MS) {
      throw new Error("Timeout during data wipe");
    }

    // Update progress: importing
    await importRef.update({
      status: "importing",
      "progress.phase": "importing",
    });

    // Import data
    const importedCounts = await importData_(
      db,
      storage,
      userId,
      zipData,
      rows,
      downloadTokens,
      zipContent,
      importRef,
      startTime,
      keptIdentityFields
    );

    // Mark as completed
    await importRef.update({
      status: "completed",
      "progress.phase": "complete",
      importedCounts,
      completedAt: FieldValue.serverTimestamp(),
    });

    // Create notification
    await db.collection(`users/${userId}/notifications`).add({
      type: "data_import_complete",
      title: "Data Import Complete",
      message: `Successfully imported ${importedCounts.transactions || 0} transactions, ${importedCounts.files || 0} files, and ${importedCounts.partners || 0} partners.`,
      createdAt: FieldValue.serverTimestamp(),
      readAt: null,
      context: {
        importId,
        importCounts: importedCounts,
      },
    });

    // Clean up uploaded ZIP
    try {
      await file.delete();
    } catch (err) {
      console.log(`[processUserImport] Failed to delete uploaded ZIP: ${err}`);
    }

    console.log(`[processUserImport] Completed import ${importId}`);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    console.error(`[processUserImport] Failed import ${importId}:`, errorMessage);

    // An import that fails after the wipe leaves no identity, but what the
    // server kept in that document (the FinanzOnline status) was never the
    // import's to drop: put it back (#734).
    try {
      await restoreIdentity(db, userId, null, keptIdentityFields);
    } catch (restoreError) {
      console.error(`[processUserImport] Could not put back the kept identity fields:`, restoreError);
    }

    await importRef.update({
      status: "failed",
      error: errorMessage,
      completedAt: FieldValue.serverTimestamp(),
    });

    // Create failure notification
    await db.collection(`users/${userId}/notifications`).add({
      type: "data_import_failed",
      title: "Data Import Failed",
      message: `Your data import failed: ${errorMessage}`,
      createdAt: FieldValue.serverTimestamp(),
      readAt: null,
      context: {
        importId,
      },
    });
  }
}

interface ZipData {
  manifest: ExportManifest | null;
  userData: Record<string, unknown> | null;
  sourcesCsv: string | null;
  transactionCsvs: Map<string, string>;
  filesCsv: string | null;
  fileConnectionsCsv: string | null;
  partnersCsv: string | null;
  categoriesCsv: string | null;
  noReceiptCategoriesCsv: string | null;
  /** Each storage entry's path after `storage/`, as the ZIP names it. */
  storageEntries: string[];
}

/**
 * Extract data from ZIP file
 */
async function extractZipData(zipContent: Buffer): Promise<ZipData> {
  const data: ZipData = {
    manifest: null,
    userData: null,
    sourcesCsv: null,
    transactionCsvs: new Map(),
    filesCsv: null,
    fileConnectionsCsv: null,
    partnersCsv: null,
    categoriesCsv: null,
    noReceiptCategoriesCsv: null,
    storageEntries: [],
  };

  return new Promise((resolve, reject) => {
    const readable = Readable.from(zipContent);
    const extractPromises: Promise<void>[] = [];

    readable
      .pipe(unzipper.Parse())
      .on("entry", (entry) => {
        const path = entry.path;

        // Storage entries are only listed here (importStorageFiles reads
        // them), and before the CSV names, so a stored receipt that happens
        // to be called "files.csv" is not taken for the export's own.
        if (entry.type === "Directory" || path.includes("/storage/")) {
          const match = entry.type === "Directory" ? null : path.match(STORAGE_ENTRY);
          if (match) data.storageEntries.push(match[1]);
          entry.autodrain();
          return;
        }

        const chunks: Buffer[] = [];

        const extractPromise = new Promise<void>((resolveEntry) => {
          entry
            .on("data", (chunk: Buffer) => chunks.push(chunk))
            .on("end", () => {
              const content = Buffer.concat(chunks).toString("utf-8");

              if (path.endsWith("manifest.json")) {
                try {
                  data.manifest = JSON.parse(content);
                } catch {}
              } else if (path.endsWith("userData.json")) {
                try {
                  data.userData = JSON.parse(content);
                } catch {}
              } else if (path.endsWith("sources.csv")) {
                data.sourcesCsv = content;
              } else if (path.includes("/transactions/") && path.endsWith(".csv")) {
                const match = path.match(/\/transactions\/([^/]+)\.csv$/);
                if (match) {
                  data.transactionCsvs.set(match[1], content);
                }
              } else if (path.endsWith("files.csv")) {
                data.filesCsv = content;
              } else if (path.endsWith("fileConnections.csv")) {
                data.fileConnectionsCsv = content;
              } else if (path.endsWith("partners.csv")) {
                data.partnersCsv = content;
              } else if (path.endsWith("categories.csv")) {
                data.categoriesCsv = content;
              } else if (path.endsWith("noReceiptCategories.csv")) {
                data.noReceiptCategoriesCsv = content;
              }

              resolveEntry();
            });
        });

        extractPromises.push(extractPromise);
      })
      .on("finish", async () => {
        await Promise.all(extractPromises);
        resolve(data);
      })
      .on("error", reject);
  });
}

/** A storage entry, and its path after `storage/`. */
const STORAGE_ENTRY = /\/storage\/(.+)$/;

type Row = Record<string, unknown>;

/** The export's documents, per collection, in the order the import writes them. */
interface ImportRows {
  sources: Row[];
  /** Per Transaction file in the ZIP, for the progress line. */
  transactions: Array<[fileName: string, rows: Row[]]>;
  files: Row[];
  fileConnections: Row[];
  partners: Row[];
  categories: Row[];
  noReceiptCategories: Row[];
}

type Columns = ReadonlyArray<{ key: string }>;

/**
 * Only the fields the export writes, per collection: a round trip carries
 * every one of them, and a column the export never writes (a download or
 * thumbnail URL, say) is no field of the import's to set.
 */
function onlyExportedFields(rows: Row[], columns: Columns): Row[] {
  const top = new Set(["id", ...columns.map((c) => c.key.split(".")[0])]);
  const nested = new Map<string, Set<string>>();
  for (const { key } of columns) {
    const [parent, child] = key.split(".");
    if (child) nested.set(parent, (nested.get(parent) ?? new Set()).add(child));
  }
  return rows.map((row) => {
    const kept: Row = {};
    for (const [key, value] of Object.entries(row)) {
      if (!top.has(key)) continue;
      const children = nested.get(key);
      kept[key] =
        children && value && typeof value === "object"
          ? Object.fromEntries(Object.entries(value as Row).filter(([k]) => children.has(k)))
          : value;
    }
    return kept;
  });
}

function parseImportRows(zipData: ZipData): ImportRows {
  const parse = (csv: string | null, columns: Columns) => (csv ? onlyExportedFields(parseCsv(csv), columns) : []);
  return {
    sources: parse(zipData.sourcesCsv, sourcesColumns),
    transactions: [...zipData.transactionCsvs].map(([fileName, csv]) => [fileName, parse(csv, transactionsColumns)]),
    files: parse(zipData.filesCsv, filesColumns),
    fileConnections: parse(zipData.fileConnectionsCsv, fileConnectionsColumns),
    partners: parse(zipData.partnersCsv, partnersColumns),
    categories: parse(zipData.categoriesCsv, categoriesColumns),
    noReceiptCategories: parse(zipData.noReceiptCategoriesCsv, noReceiptCategoriesColumns),
  };
}

/**
 * Each File points into the importer's own folder: its stored path becomes
 * `files/<importer>/<path the export gave it under storage/>`, which is where
 * the import puts that blob, and its download URL is built from that path.
 * A path that cannot be placed there refuses the import (before the wipe).
 * Returns the download token per stored path, for the blob's metadata.
 */
function placeFilesInImporterFolder(files: Row[], userId: string, bucketName: string): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const file of files) {
    if (file.storagePath === null || file.storagePath === undefined || file.storagePath === "") continue;
    const target =
      typeof file.storagePath === "string"
        ? importStoragePath(userId, exportRelativeStoragePath(file.storagePath))
        : null;
    if (!target) throw new Error(INVALID_PATH);
    const token = tokens.get(target) ?? crypto.randomUUID();
    tokens.set(target, token);
    file.storagePath = target;
    file.downloadUrl = buildDownloadUrl(bucketName, target, token);
  }
  return tokens;
}

/**
 * What a refused import tells the User: one message for every record it
 * cannot take, so the answer never says which id, whether it exists, or
 * whose it is.
 */
const NOT_THIS_ACCOUNTS =
  "This export holds records that cannot be imported into this account. " +
  "An export can be imported into the account it was made from, or into a new FiBuKI installation.";
/** The same refusal met at the write, after the wipe: the account is not whole any more. */
const EMPTIED_NOT_COMPLETED =
  "The account was emptied for this import, and the import did not complete: " +
  "some of its records could not be written into this account. " +
  "Import an export of this account again to restore it.";
const INVALID_ID = "Invalid export: a record has an invalid id";
const INVALID_PATH = "Invalid export: a stored file has an invalid path";

/** How many documents one getAll reads. */
const READ_CHUNK = 300;

/**
 * The import keeps document ids (other documents refer to them), so it writes
 * only ids that are valid as they are and that are missing or the importer's
 * own: the wipe deletes the importer's, and the write then creates each one.
 * Checked for every id and every storage path before the wipe, so a refused
 * import leaves the account whole; the write checks again (create-only), for a
 * document made in between.
 */
async function assertImportable(
  db: FirebaseFirestore.Firestore,
  userId: string,
  rows: ImportRows,
  zipData: ZipData
): Promise<void> {
  if (zipData.manifest?.includesStorageFiles) {
    for (const entry of zipData.storageEntries) {
      if (!importStoragePath(userId, entry)) throw new Error(INVALID_PATH);
    }
  }

  const byCollection: Array<[string, Row[]]> = [
    ["sources", rows.sources],
    ["transactions", rows.transactions.flatMap(([, r]) => r)],
    ["files", rows.files],
    ["fileConnections", rows.fileConnections],
    ["partners", rows.partners],
    ["categories", rows.categories],
    ["noReceiptCategories", rows.noReceiptCategories],
  ];

  for (const [collectionName, docs] of byCollection) {
    const ids = new Set<string>();
    for (const doc of docs) {
      // A row without an id has always been skipped, never written.
      if (doc.id === null || doc.id === undefined || doc.id === "") continue;
      if (!isImportableDocId(doc.id)) throw new Error(INVALID_ID);
      // Two rows under one id: the second create would fail after the wipe.
      if (ids.has(doc.id)) throw new Error(INVALID_ID);
      ids.add(doc.id);
    }

    const all = [...ids];
    for (let i = 0; i < all.length; i += READ_CHUNK) {
      const refs = all.slice(i, i + READ_CHUNK).map((id) => db.collection(collectionName).doc(id));
      const snaps = await db.getAll(...refs);
      if (snaps.some((snap) => snap.exists && snap.data()?.userId !== userId)) {
        console.error(`[processUserImport] Refused before the wipe: ${collectionName} ids that are not the importer's`);
        throw new Error(NOT_THIS_ACCOUNTS);
      }
    }
  }
}

/** Firestore's ALREADY_EXISTS, what create() on an existing document throws. */
function isAlreadyExists(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 6 || code === "already-exists" || code === "ALREADY_EXISTS";
}

/**
 * Wipe all user data from collections
 */
async function wipeUserData(
  db: FirebaseFirestore.Firestore,
  userId: string,
  importRef: FirebaseFirestore.DocumentReference,
  startTime: number
): Promise<Record<string, unknown>> {
  const collections = [
    "fileConnections",
    "files",
    "transactions",
    "partners",
    "categories",
    "noReceiptCategories",
    "sources",
  ];

  for (const collectionName of collections) {
    if (Date.now() - startTime > PROCESSING_TIMEOUT_MS) {
      throw new Error(`Timeout during wipe of ${collectionName}`);
    }

    await importRef.update({
      "progress.currentEntity": `Deleting ${collectionName}...`,
    });

    await deleteCollection(db, collectionName, userId);
  }

  // Also delete userData
  await importRef.update({
    "progress.currentEntity": "Deleting user settings...",
  });

  // Delete notifications (optional, clean slate)
  await deleteSubcollection(db, `users/${userId}/notifications`);

  // Last, so nothing in the wipe can fail between taking the kept fields out
  // and handing them to the caller, who puts them back (#734).
  return deleteIdentity(db, userId);
}

/**
 * Delete all documents in a collection for a user
 */
async function deleteCollection(
  db: FirebaseFirestore.Firestore,
  collectionName: string,
  userId: string
): Promise<void> {
  let deleted = 0;

  while (true) {
    const snapshot = await db
      .collection(collectionName)
      .where("userId", "==", userId)
      .limit(BATCH_SIZE)
      .get();

    if (snapshot.empty) break;

    const batch = db.batch();
    for (const doc of snapshot.docs) {
      batch.delete(doc.ref);
    }
    await batch.commit();

    deleted += snapshot.size;
    console.log(`[processUserImport] Deleted ${deleted} ${collectionName}`);
  }
}

/**
 * Delete all documents in a subcollection
 */
async function deleteSubcollection(
  db: FirebaseFirestore.Firestore,
  path: string
): Promise<void> {
  while (true) {
    const snapshot = await db.collection(path).limit(BATCH_SIZE).get();
    if (snapshot.empty) break;

    const batch = db.batch();
    for (const doc of snapshot.docs) {
      batch.delete(doc.ref);
    }
    await batch.commit();
  }
}

/**
 * Import data from ZIP
 */
async function importData_(
  db: FirebaseFirestore.Firestore,
  storage: ReturnType<typeof getStorage>,
  userId: string,
  zipData: ZipData,
  rows: ImportRows,
  downloadTokens: Map<string, string>,
  zipContent: Buffer,
  importRef: FirebaseFirestore.DocumentReference,
  startTime: number,
  keptIdentityFields: Record<string, unknown>
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {
    sources: 0,
    transactions: 0,
    files: 0,
    fileConnections: 0,
    partners: 0,
    categories: 0,
    noReceiptCategories: 0,
  };

  // Import sources first
  if (zipData.sourcesCsv) {
    await importRef.update({ "progress.currentEntity": "Importing sources..." });
    counts.sources = await importDocuments(db, "sources", rows.sources, userId);
  }

  // Import transactions
  for (const [fileName, transactions] of rows.transactions) {
    if (Date.now() - startTime > PROCESSING_TIMEOUT_MS) {
      throw new Error("Timeout during transaction import");
    }

    await importRef.update({
      "progress.currentEntity": `Importing transactions (${fileName})...`,
    });
    counts.transactions += await importDocuments(db, "transactions", transactions, userId);
  }

  // Import files
  if (zipData.filesCsv) {
    await importRef.update({ "progress.currentEntity": "Importing files..." });
    counts.files = await importDocuments(db, "files", rows.files, userId);
  }

  // Import file connections
  if (zipData.fileConnectionsCsv) {
    await importRef.update({ "progress.currentEntity": "Importing file connections..." });
    counts.fileConnections = await importDocuments(db, "fileConnections", rows.fileConnections, userId);
  }

  // Import partners
  if (zipData.partnersCsv) {
    await importRef.update({ "progress.currentEntity": "Importing partners..." });
    counts.partners = await importDocuments(db, "partners", rows.partners, userId);
  }

  // Import categories
  if (zipData.categoriesCsv) {
    await importRef.update({ "progress.currentEntity": "Importing categories..." });
    counts.categories = await importDocuments(db, "categories", rows.categories, userId);
  }

  // Import no-receipt categories
  if (zipData.noReceiptCategoriesCsv) {
    await importRef.update({ "progress.currentEntity": "Importing no-receipt categories..." });
    counts.noReceiptCategories = await importDocuments(
      db,
      "noReceiptCategories",
      rows.noReceiptCategories,
      userId
    );
  }

  // Import user data. The identity module writes it (#734): the export's
  // document on top of what the server kept there, so an account's FinanzOnline
  // status survives an import that carries none.
  if (zipData.userData) {
    await importRef.update({ "progress.currentEntity": "Importing user settings..." });
  }
  await restoreIdentity(db, userId, zipData.userData, keptIdentityFields);

  // Import storage files if included
  if (zipData.manifest?.includesStorageFiles) {
    await importRef.update({ "progress.currentEntity": "Importing storage files..." });
    const storageCount = await importStorageFiles(
      storage,
      userId,
      zipContent,
      importRef,
      downloadTokens
    );
    counts.storageFiles = storageCount;
  }

  return counts;
}

/**
 * Import documents in batches, create-only. A chunk that meets a document
 * made since the wipe is written again in one transaction over the chunk,
 * which reads every document first: one that is the importer's own (an
 * import trigger got there first, or the job runs a second time) is written
 * over; one that is anyone else's stops the import and nothing in the chunk
 * is written. The transaction's reads are checked again at commit, so no
 * document can appear between the decision and the write.
 */
async function importDocuments(
  db: FirebaseFirestore.Firestore,
  collectionName: string,
  documents: Record<string, unknown>[],
  userId: string
): Promise<number> {
  let imported = 0;

  for (let i = 0; i < documents.length; i += BATCH_SIZE) {
    const batch = db.batch();
    const writes: Array<[FirebaseFirestore.DocumentReference, Record<string, unknown>]> = [];

    for (const doc of documents.slice(i, i + BATCH_SIZE)) {
      const id = doc.id as string;
      if (!id) continue;

      const prepared = prepareDocForImport(doc, userId);
      const ref = db.collection(collectionName).doc(id);
      batch.create(ref, prepared);
      writes.push([ref, prepared]);
      imported++;
    }

    try {
      await batch.commit();
    } catch (err) {
      if (!isAlreadyExists(err)) throw err;
      const refused = await db.runTransaction(async (tx) => {
        const snaps = await tx.getAll(...writes.map(([ref]) => ref));
        if (snaps.some((snap) => snap.exists && snap.data()?.userId !== userId)) return true;
        for (const [ref, prepared] of writes) tx.set(ref, prepared);
        return false;
      });
      if (refused) {
        console.error(`[processUserImport] Refused at the write: a ${collectionName} id that is not the importer's`);
        throw new Error(EMPTIED_NOT_COMPLETED);
      }
    }
  }

  console.log(`[processUserImport] Imported ${imported} ${collectionName}`);
  return imported;
}

/**
 * Import storage files from ZIP
 */
async function importStorageFiles(
  storage: ReturnType<typeof getStorage>,
  userId: string,
  zipContent: Buffer,
  importRef: FirebaseFirestore.DocumentReference,
  downloadTokens: Map<string, string>
): Promise<number> {
  const bucket = storage.bucket();
  let imported = 0;

  return new Promise((resolve, reject) => {
    const readable = Readable.from(zipContent);
    const uploadPromises: Promise<void>[] = [];

    readable
      .pipe(unzipper.Parse())
      .on("entry", (entry) => {
        const path = entry.path;

        // Only process storage files
        if (entry.type === "Directory" || !path.includes("/storage/")) {
          entry.autodrain();
          return;
        }

        const chunks: Buffer[] = [];
        const uploadPromise = new Promise<void>((resolveUpload) => {
          entry
            .on("data", (chunk: Buffer) => chunks.push(chunk))
            .on("end", async () => {
              try {
                const content = Buffer.concat(chunks);

                // Extract relative path. Only inside the importer's own
                // folder: every path was checked by this rule before the wipe.
                const match = path.match(STORAGE_ENTRY);
                const storagePath = match ? importStoragePath(userId, match[1]) : null;
                if (storagePath) {
                  const file = bucket.file(storagePath);
                  await file.save(content, {
                    metadata: {
                      metadata: {
                        importedAt: new Date().toISOString(),
                        // The token in the File's download URL (Firebase builds).
                        ...(downloadTokens.has(storagePath)
                          ? { firebaseStorageDownloadTokens: downloadTokens.get(storagePath) }
                          : {}),
                      },
                    },
                  });

                  imported++;

                  if (imported % 10 === 0) {
                    await importRef.update({
                      "progress.currentEntity": `Importing storage files (${imported})...`,
                    });
                  }
                }
              } catch (err) {
                console.error(`[processUserImport] Failed to upload ${path}:`, err);
              }

              resolveUpload();
            });
        });

        uploadPromises.push(uploadPromise);
      })
      .on("finish", async () => {
        await Promise.all(uploadPromises);
        resolve(imported);
      })
      .on("error", reject);
  });
}
