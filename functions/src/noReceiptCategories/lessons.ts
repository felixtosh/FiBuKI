/**
 * The five-minute sweep of stored No-document Category lessons (#848): what a
 * restart left behind (a lesson never started, or one whose claim went stale)
 * and lessons whose retry is due. The lessons themselves, and the rules for
 * running them, are in categories.ts; this is only the schedule, like the
 * export queue's retry (user-export/processUserExportQueue.ts).
 */

import { onSchedule } from "firebase-functions/v2/scheduler";
import { getFirestore } from "firebase-admin/firestore";
import { resumeCategoryLessons } from "./categories";

export const processCategoryLessons = onSchedule(
  {
    schedule: "every 5 minutes",
    region: "europe-west1",
    memory: "512MiB",
    timeoutSeconds: 540,
  },
  async () => {
    const users = await resumeCategoryLessons(getFirestore());
    if (users > 0) console.log(`[categories] resumed stored lessons for ${users} user(s)`);
  }
);
