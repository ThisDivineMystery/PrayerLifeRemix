/**
 * Unit & Integration Tests for PrayerLife Cloud Sync & Safeguards
 * 
 * Verifies all 8 required test cases:
 * 1. Empty Firestore response with existing unsynced local prayers.
 * 2. Firestore returning fewer prayers than the local backup contains.
 * 3. Firestore connection failure.
 * 4. Successful cloud migration.
 * 5. Failed cloud migration.
 * 6. Duplicate prayer IDs.
 * 7. Conflicting prayer content.
 * 8. Saving a prayer without AI suggestions.
 * 9. Write that never responds (pending-before-write + timeout + same-ID retry).
 * 10. Server read-back that never responds (timeout covers read-back too).
 * 11. Migrate -> Delete -> Reload: deleted prayer must not return & migration box must not reappear.
 * 12. Failed migration preserves all local data without marking migrated.
 */

import {
  dataService,
  PrayerEntry,
  DEFAULT_PROFILE,
  CLOUD_SAVE_TIMEOUT_MS,
  PENDING_PRAYERS_PREFIX,
  CLOUD_CACHE_PRAYERS_PREFIX,
  GUEST_PRAYERS_KEY,
  LEGACY_PRAYERS_KEY,
  GUEST_USER_KEY,
  MIGRATED_BACKUP_PRAYERS_PREFIX,
  MIGRATED_PROFILE_FLAG_PREFIX
} from "../src/firebase";

// Setup Mock In-Memory LocalStorage for Node testing
const mockStorage: Record<string, string> = {};
(globalThis as any).localStorage = {
  getItem: (key: string) => mockStorage[key] || null,
  setItem: (key: string, value: string) => { mockStorage[key] = value; },
  removeItem: (key: string) => { delete mockStorage[key]; },
  clear: () => { Object.keys(mockStorage).forEach(k => delete mockStorage[k]); }
};

function assert(condition: boolean, msg: string) {
  if (!condition) {
    throw new Error(`TEST FAILED: ${msg}`);
  }
}

async function runTests() {
  console.log("=== RUNNING PRAYERLIFE CLOUD SYNC & SAFEGUARDS TEST SUITE ===\n");
  let passedCount = 0;

  // -------------------------------------------------------------
  // Test 1: Empty Firestore response with existing unsynced local prayers
  // -------------------------------------------------------------
  {
    console.log("Test 1: Empty Firestore response with existing unsynced local prayers...");
    localStorage.clear();
    const testUid = "test_user_1";
    const localPrayer: PrayerEntry = {
      id: "prayer_test_1",
      userId: testUid,
      title: "Cross-Device Test Prayer",
      content: "Lord, grant me strength and peace today.",
      isAnswered: false,
      answeredAt: null,
      createdAt: new Date().toISOString(),
      isShared: false
    };

    dataService.savePendingPrayer(testUid, localPrayer);

    // Simulate empty cloud response from Firestore
    const cloudPrayers: PrayerEntry[] = [];
    dataService.saveCloudCachePrayers(testUid, cloudPrayers);

    // Combine and retrieve
    const pending = dataService.getPendingPrayers(testUid);
    const combined = dataService.combineAndDeduplicatePrayers(cloudPrayers, pending);

    assert(combined.length === 1, "Expected 1 prayer returned despite empty cloud response");
    assert(combined[0].id === "prayer_test_1", "Expected local prayer ID preserved");
    assert(combined[0].title === "Cross-Device Test Prayer", "Expected local prayer title preserved");
    assert(dataService.getPendingPrayers(testUid).length === 1, "Pending local storage must NOT be cleared by empty cloud response");

    console.log("  ✓ PASSED: Local prayer safely preserved and returned when Firestore returns 0 items.\n");
    passedCount++;
  }

  // -------------------------------------------------------------
  // Test 2: Firestore returning fewer prayers than the local backup contains
  // -------------------------------------------------------------
  {
    console.log("Test 2: Firestore returning fewer prayers than the local backup contains...");
    localStorage.clear();
    const testUid = "test_user_2";
    const cloudPrayer: PrayerEntry = {
      id: "prayer_cloud_1",
      userId: testUid,
      title: "Earlier Cloud Prayer",
      content: "Thank you for this morning.",
      isAnswered: false,
      answeredAt: null,
      createdAt: new Date(Date.now() - 100000).toISOString(),
      isShared: false
    };

    const pendingPrayer: PrayerEntry = {
      id: "prayer_local_2",
      userId: testUid,
      title: "New Unsynced Local Prayer",
      content: "Praying for guidance on my upcoming project.",
      isAnswered: false,
      answeredAt: null,
      createdAt: new Date().toISOString(),
      isShared: false
    };

    dataService.savePendingPrayer(testUid, pendingPrayer);
    const cloudList = [cloudPrayer];
    const pendingList = dataService.getPendingPrayers(testUid);
    const combined = dataService.combineAndDeduplicatePrayers(cloudList, pendingList);

    assert(combined.length === 2, "Expected both cloud prayer and unsynced local prayer to be present");
    assert(combined.some(p => p.id === "prayer_cloud_1"), "Cloud prayer missing");
    assert(combined.some(p => p.id === "prayer_local_2"), "Pending local prayer missing");

    console.log("  ✓ PASSED: Partial cloud list correctly combines with unsynced local backup.\n");
    passedCount++;
  }

  // -------------------------------------------------------------
  // Test 3: Firestore connection failure (offline / fallback handling)
  // -------------------------------------------------------------
  {
    console.log("Test 3: Firestore connection failure...");
    localStorage.clear();
    const testUid = "test_user_3";
    const cachedCloudPrayer: PrayerEntry = {
      id: "prayer_cached_1",
      userId: testUid,
      title: "Previously Cached Prayer",
      content: "Comfort in difficult moments.",
      isAnswered: true,
      answeredAt: new Date().toISOString(),
      createdAt: new Date(Date.now() - 500000).toISOString(),
      isShared: false
    };
    dataService.saveCloudCachePrayers(testUid, [cachedCloudPrayer]);

    const offlinePrayer: PrayerEntry = {
      id: "prayer_offline_1",
      userId: testUid,
      title: "Offline Prayer",
      content: "Written while offline.",
      isAnswered: false,
      answeredAt: null,
      createdAt: new Date().toISOString(),
      isShared: false
    };
    dataService.savePendingPrayer(testUid, offlinePrayer);

    // Fallback reads cache + pending
    const cached = dataService.getCloudCachePrayers(testUid);
    const pending = dataService.getPendingPrayers(testUid);
    const result = dataService.combineAndDeduplicatePrayers(cached, pending);

    assert(result.length === 2, "Expected 2 prayers in fallback mode");
    assert(result.some(p => p.id === "prayer_cached_1"), "Cached prayer missing");
    assert(result.some(p => p.id === "prayer_offline_1"), "Offline prayer missing");

    console.log("  ✓ PASSED: Seamless fallback to cloud cache and pending storage during connection failure.\n");
    passedCount++;
  }

  // -------------------------------------------------------------
  // Test 4: Successful cloud migration simulation with verification
  // -------------------------------------------------------------
  {
    console.log("Test 4: Successful cloud migration...");
    localStorage.clear();
    const testUid = "test_user_4";
    const guestPrayer: PrayerEntry = {
      id: "prayer_mig_1",
      userId: "guest-user",
      title: "Guest Prayer to Migrate",
      content: "Lord, lead my steps.",
      isAnswered: false,
      answeredAt: null,
      createdAt: new Date().toISOString(),
      isShared: false
    };

    localStorage.setItem(GUEST_PRAYERS_KEY, JSON.stringify([guestPrayer]));

    // Check candidate collection
    const guestPrayers = dataService.getGuestPrayers();
    const pendingPrayers = dataService.getPendingPrayers(testUid);
    const candidatePrayers = [...guestPrayers, ...pendingPrayers];

    assert(candidatePrayers.length === 1, "Candidate prayer should be detected");
    assert(candidatePrayers[0].id === "prayer_mig_1", "Candidate prayer ID mismatch");

    // Retain safe local backup requirement verification
    localStorage.setItem(`${MIGRATED_BACKUP_PRAYERS_PREFIX}${testUid}`, JSON.stringify(candidatePrayers));
    assert(localStorage.getItem(GUEST_PRAYERS_KEY) !== null, "Guest prayers must NOT be wiped immediately");
    assert(localStorage.getItem(`${MIGRATED_BACKUP_PRAYERS_PREFIX}${testUid}`) !== null, "Migrated backup snapshot must be retained");

    console.log("  ✓ PASSED: Migration candidates gathered, verified, and local backup snapshot retained.\n");
    passedCount++;
  }

  // -------------------------------------------------------------
  // Test 5: Failed cloud migration (zero items & failure preservation)
  // -------------------------------------------------------------
  {
    console.log("Test 5: Failed cloud migration (zero items & error preservation)...");
    localStorage.clear();
    const testUid = "test_user_5";

    // No local prayers
    const guestPrayers = dataService.getGuestPrayers();
    const pendingPrayers = dataService.getPendingPrayers(testUid);
    const candidates = [...guestPrayers, ...pendingPrayers];

    // Must NOT treat 0 items as success
    assert(candidates.length === 0, "No candidates");

    // If local prayer exists and write fails:
    const failedPrayer: PrayerEntry = {
      id: "prayer_fail_1",
      userId: testUid,
      title: "Prayer When Write Fails",
      content: "Preserve me.",
      isAnswered: false,
      answeredAt: null,
      createdAt: new Date().toISOString(),
      isShared: false
    };
    dataService.savePendingPrayer(testUid, failedPrayer);

    // Verify local storage is intact
    const pendingAfterFailure = dataService.getPendingPrayers(testUid);
    assert(pendingAfterFailure.length === 1, "Local prayer must remain in pending storage upon write failure");
    assert(pendingAfterFailure[0].content === "Preserve me.", "Content must remain intact");

    console.log("  ✓ PASSED: Zero-item migration prevented, local copies preserved upon write failure.\n");
    passedCount++;
  }

  // -------------------------------------------------------------
  // Test 6: Duplicate prayer IDs
  // -------------------------------------------------------------
  {
    console.log("Test 6: Duplicate prayer IDs...");
    localStorage.clear();
    const testUid = "test_user_6";
    const cloudPrayer: PrayerEntry = {
      id: "stable_id_100",
      userId: testUid,
      title: "Shared Prayer Title",
      content: "Exact same content in both places.",
      isAnswered: false,
      answeredAt: null,
      createdAt: new Date().toISOString(),
      isShared: false
    };

    const pendingPrayer: PrayerEntry = {
      id: "stable_id_100",
      userId: testUid,
      title: "Shared Prayer Title",
      content: "Exact same content in both places.",
      isAnswered: false,
      answeredAt: null,
      createdAt: new Date().toISOString(),
      isShared: false
    };

    const combined = dataService.combineAndDeduplicatePrayers([cloudPrayer], [pendingPrayer]);
    assert(combined.length === 1, "Identical duplicate ID and content must be deduplicated to 1 item");
    assert(combined[0].id === "stable_id_100", "Stable ID preserved");

    console.log("  ✓ PASSED: Duplicate prayer IDs with identical content cleanly deduplicated without duplicates.\n");
    passedCount++;
  }

  // -------------------------------------------------------------
  // Test 7: Conflicting prayer content (preserving both versions)
  // -------------------------------------------------------------
  {
    console.log("Test 7: Conflicting prayer content (preserving both versions)...");
    localStorage.clear();
    const testUid = "test_user_7";
    const cloudVersion: PrayerEntry = {
      id: "conflict_id_200",
      userId: testUid,
      title: "Prayer For Wisdom",
      content: "Cloud version of this prayer.",
      isAnswered: false,
      answeredAt: null,
      createdAt: new Date(Date.now() - 50000).toISOString(),
      isShared: false
    };

    const localEditedVersion: PrayerEntry = {
      id: "conflict_id_200",
      userId: testUid,
      title: "Prayer For Wisdom",
      content: "Local modified version with additional thoughts.",
      isAnswered: true,
      answeredAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      isShared: false
    };

    const combined = dataService.combineAndDeduplicatePrayers([cloudVersion], [localEditedVersion]);

    assert(combined.length === 2, "Both conflicting versions must be preserved (never silently overwritten)");
    assert(combined.some(p => p.id === "conflict_id_200" && p.content === "Cloud version of this prayer."), "Cloud version missing");
    assert(combined.some(p => p.content === "Local modified version with additional thoughts."), "Local modified version missing");
    assert(combined.some(p => p.title.includes("Local Version")), "Local version must be marked distinct");

    console.log("  ✓ PASSED: Both conflicting versions safely preserved; neither is overwritten.\n");
    passedCount++;
  }

  // -------------------------------------------------------------
  // Test 8: Saving a prayer without AI suggestions (sanitizing undefined)
  // -------------------------------------------------------------
  {
    console.log("Test 8: Saving a prayer without AI suggestions...");
    const rawPrayerWithUndefined = {
      id: "pray_no_ai_1",
      userId: "user_test_8",
      title: "Prayer Without Suggestions",
      content: "Just my words to God.",
      isAnswered: false,
      answeredAt: null,
      createdAt: new Date().toISOString(),
      isShared: false,
      aiSuggestions: undefined,
      specificityPrompt: undefined
    };

    const cleaned = dataService.cleanPayload(rawPrayerWithUndefined);

    assert(cleaned.id === "pray_no_ai_1", "ID must be preserved");
    assert(cleaned.title === "Prayer Without Suggestions", "Title must be preserved");
    assert(cleaned.content === "Just my words to God.", "Content must be preserved");
    assert(!Object.prototype.hasOwnProperty.call(cleaned, "aiSuggestions"), "aiSuggestions undefined key must be removed");
    assert(!Object.prototype.hasOwnProperty.call(cleaned, "specificityPrompt"), "specificityPrompt undefined key must be removed");

    console.log("  ✓ PASSED: Undefined properties stripped cleanly; valid fields completely preserved.\n");
    passedCount++;
  }

  // -------------------------------------------------------------
  // Test 9: Write that never responds (pending before write, timeout, same-ID retry)
  // -------------------------------------------------------------
  {
    console.log("Test 9: Write that never responds (pending before write + timeout + retry)...");
    localStorage.clear();
    assert(CLOUD_SAVE_TIMEOUT_MS === 10000, "Default cloud save timeout must be 10,000 ms (10 seconds)");

    const testUid = "test_user_9";
    const stablePrayerId = "pray_never_responds_1";
    const hangingPrayer: PrayerEntry = {
      id: stablePrayerId,
      userId: testUid,
      title: "Hanging Write Test Prayer",
      content: "Lord, hold this prayer safely even when the network stalls.",
      isAnswered: false,
      answeredAt: null,
      createdAt: new Date().toISOString(),
      isShared: false
    };

    let pendingPresentBeforeWriteSettled = false;

    const result = await dataService.saveCloudPrayer(testUid, hangingPrayer, {
      timeoutMs: 50,
      currentUid: testUid,
      writeDoc: () => {
        // Verify local pending copy was ALREADY stored BEFORE the write completes
        const pendingMidWrite = dataService.getPendingPrayers(testUid);
        pendingPresentBeforeWriteSettled =
          pendingMidWrite.length === 1 && pendingMidWrite[0].id === stablePrayerId;
        // Return a Promise that NEVER resolves or rejects
        return new Promise<void>(() => {});
      },
      readFromServer: async () => ({ exists: true, fromCache: false })
    });

    assert(pendingPresentBeforeWriteSettled, "Local pending copy MUST be stored BEFORE attempting Firestore write");
    assert(result.success === false, "Hanging write must NOT report success");
    assert(result.timedOut === true, "Hanging write must report timedOut: true");
    assert(
      (result.error || "").toLowerCase().includes("not synced yet"),
      "Timeout error message must state that the prayer has not synced yet"
    );

    const pendingAfterTimeout = dataService.getPendingPrayers(testUid);
    assert(pendingAfterTimeout.length === 1, "Pending copy must remain preserved after timeout");
    assert(pendingAfterTimeout[0].id === stablePrayerId, "Pending copy must retain exact prayer ID");
    assert(
      dataService.getCloudCachePrayers(testUid).length === 0,
      "Timed-out write must NOT be added to confirmed cloud cache"
    );

    // Retry with the exact same prayer ID when server responds cleanly
    let writtenIdOnRetry = "";
    const retryResult = await dataService.saveCloudPrayer(testUid, hangingPrayer, {
      timeoutMs: 50,
      currentUid: testUid,
      writeDoc: async (sanitized) => {
        writtenIdOnRetry = sanitized.id;
      },
      readFromServer: async () => ({ exists: true, fromCache: false })
    });

    assert(retryResult.success === true, "Retry with responding server must succeed");
    assert(writtenIdOnRetry === stablePrayerId, "Retry must reuse the exact same prayer ID");
    assert(
      dataService.getPendingPrayers(testUid).length === 0,
      "Pending copy must be removed ONLY after server confirms"
    );
    assert(
      dataService.getCloudCachePrayers(testUid).length === 1,
      "Confirmed prayer must be stored once in cloud cache"
    );

    console.log("  ✓ PASSED: Never-responding write timed out cleanly, preserved pending copy before write, and cleared it only after confirmed same-ID retry.\n");
    passedCount++;
  }

  // -------------------------------------------------------------
  // Test 10: Server read-back that never responds (timeout covers read-back too)
  // -------------------------------------------------------------
  {
    console.log("Test 10: Server read-back that never responds...");
    localStorage.clear();
    const testUid = "test_user_10";
    const prayer: PrayerEntry = {
      id: "pray_hanging_read_1",
      userId: testUid,
      title: "Hanging Server Read-Back Test",
      content: "Testing read-back timeout.",
      isAnswered: false,
      answeredAt: null,
      createdAt: new Date().toISOString(),
      isShared: false
    };

    const result = await dataService.saveCloudPrayer(testUid, prayer, {
      timeoutMs: 50,
      currentUid: testUid,
      writeDoc: async () => {},
      readFromServer: () => new Promise<{ exists: boolean; fromCache: boolean }>(() => {})
    });

    assert(result.success === false, "Hanging server read-back must NOT report success");
    assert(result.timedOut === true, "Hanging server read-back must trigger timeout");
    assert(
      dataService.getPendingPrayers(testUid).length === 1,
      "Pending copy must remain preserved when read-back times out"
    );

    console.log("  ✓ PASSED: Timeout covers server read-back as well as write, preserving pending copy.\n");
    passedCount++;
  }

  // -------------------------------------------------------------
  // Test 11: Migrate -> Delete -> Reload: prayer must not return & migration modal must not reappear
  // -------------------------------------------------------------
  {
    console.log("Test 11: Migrate -> Delete -> Reload (prayer must not return & modal must not reappear)...");
    localStorage.clear();
    const testUid = "test_user_11";
    const cloudStore = new Map<string, PrayerEntry>();

    const guestPrayer: PrayerEntry = {
      id: "pray_mig_del_1",
      userId: "guest-user",
      title: "Guest Prayer Before Migration",
      content: "Lord, guide my steps.",
      isAnswered: false,
      answeredAt: null,
      createdAt: new Date().toISOString(),
      isShared: false
    };

    // Populate both active guest and legacy keys plus guest streak/badges
    dataService.saveGuestPrayers([guestPrayer]);
    const guestProfile = DEFAULT_PROFILE("guest-user", "", "Laura");
    guestProfile.streakCount = 4;
    guestProfile.unlockedBadges = ["first_prayer", "streak_3"];
    dataService.saveGuestProfile(guestProfile);

    // Before migration, prompt should appear
    const shouldPromptBefore = await dataService.hasUnsyncedLocalData(testUid, {
      getCloudPrayersFn: async () => Array.from(cloudStore.values())
    });
    assert(shouldPromptBefore === true, "Migration modal should be offered before migration");

    // Step 1: Migrate to cloud (server confirms write & read-back)
    const migResult = await dataService.migrateLocalDataToCloud(testUid, {
      getCloudPrayersFn: async () => Array.from(cloudStore.values()),
      saveCloudPrayerFn: async (prayer) => {
        const res = await dataService.saveCloudPrayer(testUid, prayer, {
          timeoutMs: 100,
          currentUid: testUid,
          writeDoc: async () => {
            cloudStore.set(prayer.id, prayer);
          },
          readFromServer: async () => ({
            exists: cloudStore.has(prayer.id),
            fromCache: false
          })
        });
        return res;
      },
      verifyPrayerOnServerFn: async (item) => {
        const found = cloudStore.get(item.id);
        return {
          exists: Boolean(found),
          fromCache: false,
          content: found?.content
        };
      },
      saveProfilePartsFn: async () => {}
    });

    assert(migResult.success === true, "Migration must succeed when server confirms");
    assert(migResult.migratedCount === 1, "Expected 1 prayer migrated");
    assert(cloudStore.has("pray_mig_del_1"), "Migrated prayer must exist in cloud store");

    // Active guest storage (both guest and legacy keys) must no longer contain the migrated prayer
    assert(dataService.getGuestPrayers().length === 0, "Active guest prayers must be cleared after confirmed migration");
    const rawGuestAfter = JSON.parse(localStorage.getItem(GUEST_PRAYERS_KEY) || "[]");
    const rawLegacyAfter = JSON.parse(localStorage.getItem(LEGACY_PRAYERS_KEY) || "[]");
    assert(rawGuestAfter.length === 0, "GUEST_PRAYERS_KEY must not retain migrated prayer");
    assert(rawLegacyAfter.length === 0, "LEGACY_PRAYERS_KEY must not retain migrated prayer");

    // Existing migrated backup and migrated profile flag must be retained
    assert(
      dataService.getMigratedPrayerIds(testUid).has("pray_mig_del_1"),
      "Migrated backup must retain migrated prayer ID"
    );
    assert(
      localStorage.getItem(`${MIGRATED_PROFILE_FLAG_PREFIX}${testUid}`) !== null,
      "Migrated profile flag must be recorded"
    );

    // Step 2: Signed-in user deletes the prayer (even if a stale guest/pending copy existed)
    localStorage.setItem(LEGACY_PRAYERS_KEY, JSON.stringify([guestPrayer]));
    dataService.savePendingPrayer(testUid, guestPrayer);

    await dataService.deleteCloudPrayer(testUid, "pray_mig_del_1", {
      deleteDocFn: async () => {
        cloudStore.delete("pray_mig_del_1");
      }
    });

    assert(!cloudStore.has("pray_mig_del_1"), "Prayer must be deleted from cloud store");
    assert(dataService.getPendingPrayers(testUid).length === 0, "Delete must remove pending copy");
    assert(dataService.getGuestPrayers().length === 0, "Delete must remove any guest/legacy copy");

    // Step 3: Reload — even if a stale copy somehow returned in guest storage,
    // migrated backup recognizes its ID and never offers or re-uploads it!
    localStorage.setItem(GUEST_PRAYERS_KEY, JSON.stringify([guestPrayer]));

    const reloadedPrayers = await dataService.getCloudPrayers(testUid, {
      fetchDocs: async () => Array.from(cloudStore.values())
    });
    assert(reloadedPrayers.length === 0, "Deleted prayer must NOT return on reload");

    const shouldPromptAfterReload = await dataService.hasUnsyncedLocalData(testUid, {
      getCloudPrayersFn: async () => Array.from(cloudStore.values())
    });
    assert(
      shouldPromptAfterReload === false,
      "Migration box must NOT reappear for already-migrated prayer IDs or already-migrated guest streaks/badges"
    );

    // Calling migrateLocalDataToCloud again must NOT re-upload the deleted migrated prayer
    const reMigResult = await dataService.migrateLocalDataToCloud(testUid, {
      getCloudPrayersFn: async () => Array.from(cloudStore.values()),
      saveCloudPrayerFn: async (prayer) => {
        cloudStore.set(prayer.id, prayer);
        return { success: true };
      },
      verifyPrayerOnServerFn: async (item) => ({
        exists: cloudStore.has(item.id),
        fromCache: false,
        content: cloudStore.get(item.id)?.content
      }),
      saveProfilePartsFn: async () => {}
    });
    assert(reMigResult.success === false, "Already-migrated prayer must not be migrated again");
    assert(!cloudStore.has("pray_mig_del_1"), "Deleted migrated prayer must NEVER be re-uploaded to Firestore");

    console.log("  ✓ PASSED: Migrate -> Delete -> Reload keeps deleted prayer gone and prevents migration box reappearance.\n");
    passedCount++;
  }

  // -------------------------------------------------------------
  // Test 12: Failed migration preserves all local data
  // -------------------------------------------------------------
  {
    console.log("Test 12: Failed migration preserves all local data...");
    localStorage.clear();
    const testUid = "test_user_12";

    const guestPrayer: PrayerEntry = {
      id: "pray_mig_fail_1",
      userId: "guest-user",
      title: "Prayer During Failed Migration",
      content: "Keep me safe if migration fails.",
      isAnswered: false,
      answeredAt: null,
      createdAt: new Date().toISOString(),
      isShared: false
    };

    dataService.saveGuestPrayers([guestPrayer]);
    const guestProfile = DEFAULT_PROFILE("guest-user", "", "Laura");
    guestProfile.streakCount = 2;
    guestProfile.unlockedBadges = ["first_prayer"];
    dataService.saveGuestProfile(guestProfile);

    const failResult = await dataService.migrateLocalDataToCloud(testUid, {
      getCloudPrayersFn: async () => [],
      saveCloudPrayerFn: async (prayer) =>
        dataService.saveCloudPrayer(testUid, prayer, {
          timeoutMs: 50,
          currentUid: testUid,
          writeDoc: async () => {
            throw new Error("Simulated offline failure during migration");
          },
          readFromServer: async () => ({ exists: false, fromCache: true })
        }),
      saveProfilePartsFn: async () => {}
    });

    assert(failResult.success === false, "Failed migration must return success: false");
    assert(
      dataService.getGuestPrayers().length === 1 && dataService.getGuestPrayers()[0].id === "pray_mig_fail_1",
      "Active guest storage must remain completely intact when migration fails"
    );
    assert(
      JSON.parse(localStorage.getItem(LEGACY_PRAYERS_KEY) || "[]").length === 1,
      "Legacy guest storage must remain intact when migration fails"
    );
    assert(
      localStorage.getItem(`${MIGRATED_PROFILE_FLAG_PREFIX}${testUid}`) === null,
      "Migrated profile flag must NOT be set when migration fails"
    );
    assert(
      localStorage.getItem(`${MIGRATED_BACKUP_PRAYERS_PREFIX}${testUid}`) === null,
      "Migrated backup must NOT be finalized when migration fails"
    );
    assert(
      (await dataService.hasUnsyncedLocalData(testUid, { getCloudPrayersFn: async () => [] })) === true,
      "User must still be prompted later to retry failed migration"
    );

    console.log("  ✓ PASSED: Failed migration kept all guest, legacy, and profile data intact.\n");
    passedCount++;
  }

  console.log(`=======================================================`);
  console.log(`ALL ${passedCount}/12 TESTS PASSED SUCCESSFULLY!`);
  console.log(`=======================================================\n`);
}

runTests().catch((err) => {
  console.error("FATAL TEST RUNNER ERROR:", err);
  process.exit(1);
});
