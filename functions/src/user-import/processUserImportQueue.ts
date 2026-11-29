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
import { parseCsv, prepareDocForImport } from "./csvParsers";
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
  };

  return new Promise((resolve, reject) => {
    const readable = Readable.from(zipContent);
    const extractPromises: Promise<void>[] = [];

    readable
      .pipe(unzipper.Parse())
      .on("entry", (entry) => {
        const path = entry.path;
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
    const sources = parseCsv(zipData.sourcesCsv);
    counts.sources = await importDocuments(db, "sources", sources, userId);
  }

  // Import transactions
  for (const [fileName, csv] of zipData.transactionCsvs) {
    if (Date.now() - startTime > PROCESSING_TIMEOUT_MS) {
      throw new Error("Timeout during transaction import");
    }

    await importRef.update({
      "progress.currentEntity": `Importing transactions (${fileName})...`,
    });
    const transactions = parseCsv(csv);
    counts.transactions += await importDocuments(db, "transactions", transactions, userId);
  }

  // Import files
  if (zipData.filesCsv) {
    await importRef.update({ "progress.currentEntity": "Importing files..." });
    const files = parseCsv(zipData.filesCsv);
    counts.files = await importDocuments(db, "files", files, userId);
  }

  // Import file connections
  if (zipData.fileConnectionsCsv) {
    await importRef.update({ "progress.currentEntity": "Importing file connections..." });
    const connections = parseCsv(zipData.fileConnectionsCsv);
    counts.fileConnections = await importDocuments(db, "fileConnections", connections, userId);
  }

  // Import partners
  if (zipData.partnersCsv) {
    await importRef.update({ "progress.currentEntity": "Importing partners..." });
    const partners = parseCsv(zipData.partnersCsv);
    counts.partners = await importDocuments(db, "partners", partners, userId);
  }

  // Import categories
  if (zipData.categoriesCsv) {
    await importRef.update({ "progress.currentEntity": "Importing categories..." });
    const categories = parseCsv(zipData.categoriesCsv);
    counts.categories = await importDocuments(db, "categories", categories, userId);
  }

  // Import no-receipt categories
  if (zipData.noReceiptCategoriesCsv) {
    await importRef.update({ "progress.currentEntity": "Importing no-receipt categories..." });
    const noReceiptCategories = parseCsv(zipData.noReceiptCategoriesCsv);
    counts.noReceiptCategories = await importDocuments(
      db,
      "noReceiptCategories",
      noReceiptCategories,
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
      importRef
    );
    counts.storageFiles = storageCount;
  }

  return counts;
}

/**
 * Import documents in batches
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
    const chunk = documents.slice(i, i + BATCH_SIZE);

    for (const doc of chunk) {
      const id = doc.id as string;
      if (!id) continue;

      const prepared = prepareDocForImport(doc, userId);
      const ref = db.collection(collectionName).doc(id);
      batch.set(ref, prepared);
      imported++;
    }

    await batch.commit();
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
  importRef: FirebaseFirestore.DocumentReference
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
        if (!path.includes("/storage/")) {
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

                // Extract relative path
                const match = path.match(/\/storage\/(.+)$/);
                if (match) {
                  const relativePath = match[1];
                  const storagePath = `files/${userId}/${relativePath}`;

                  const file = bucket.file(storagePath);
                  await file.save(content, {
                    metadata: {
                      metadata: {
                        importedAt: new Date().toISOString(),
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
