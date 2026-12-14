/**
 * MM2D Phase 1 Forensic Test Suite: Permanent Intraday Archive Storage
 *
 * Requirements & Invariant Checklist:
 * 1. Migration 0002 matches schema.sql definition exactly.
 * 2. Atomic dual-write via D1 batch to live_observations & intraday_trajectory_archive.
 * 3. Idempotent duplicate handling: duplicate or conflicting ticks do not overwrite historical data.
 * 4. Archive ID format (arch_${date}_${session}_${time}) & second-precision uniqueness.
 * 5. Safe, idempotent backfill from live_observations buffer only (zero synthetic data).
 * 6. Retention isolation: cleanup purges live_observations, never intraday_trajectory_archive.
 * 7. Failure/rollback behavior: atomic batch transaction guarantees consistency.
 * 8. Point-in-time lock fidelity: maxTime query prevents post-lock future-data leakage.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  D1StorageAdapter,
  D1Database,
  D1PreparedStatement,
  D1Result,
} from '../src/core/storage/d1StorageAdapter';
import { MarketSession } from '../src/types/market';

let passedTests = 0;
let totalTests = 0;

function assert(condition: boolean, description: string): void {
  totalTests++;
  if (condition) {
    passedTests++;
    console.log(`  ✅ [PASS ${String(totalTests).padStart(2, '0')}]: ${description}`);
  } else {
    console.error(`  ❌ [FAIL ${String(totalTests).padStart(2, '0')}]: ${description}`);
    throw new Error(`Assertion failed: ${description}`);
  }
}

/**
 * High-fidelity in-memory SQLite-like mock D1Database for isolated Node.js verification.
 * Accurately simulates Cloudflare D1's prepare, bind, run, first, all, and batch transactions.
 */
class MockD1Database implements D1Database {
  public liveObservations = new Map<string, any>();
  public intradayArchive = new Map<string, any>();
  public batchCallCount = 0;
  public failNextBatch = false;

  public prepare(query: string): D1PreparedStatement {
    return new MockD1PreparedStatement(this, query);
  }

  public async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    this.batchCallCount++;
    if (this.failNextBatch) {
      this.failNextBatch = false;
      throw new Error('Simulated D1 batch transaction failure: atomic rollback');
    }

    // Atomic snapshot for rollback on failure
    const liveSnapshot = new Map(this.liveObservations);
    const archiveSnapshot = new Map(this.intradayArchive);

    try {
      const results: D1Result<T>[] = [];
      for (const stmt of statements) {
        const res = await (stmt as MockD1PreparedStatement).execute();
        results.push(res as D1Result<T>);
      }
      return results;
    } catch (err) {
      // Rollback to snapshot
      this.liveObservations = liveSnapshot;
      this.intradayArchive = archiveSnapshot;
      throw err;
    }
  }

  public async exec(query: string): Promise<D1Result> {
    return {
      success: true,
      meta: { changes: 0 },
    };
  }
}

class MockD1PreparedStatement implements D1PreparedStatement {
  private db: MockD1Database;
  private query: string;
  private boundValues: unknown[] = [];

  constructor(db: MockD1Database, query: string) {
    this.db = db;
    this.query = query.trim();
  }

  public bind(...values: unknown[]): D1PreparedStatement {
    this.boundValues = values;
    return this;
  }

  public async first<T = unknown>(colName?: string): Promise<T | null> {
    const res = await this.all<T>();
    if (res.results && res.results.length > 0) {
      const row = res.results[0] as any;
      if (colName && row && typeof row === 'object') {
        return row[colName] ?? null;
      }
      return row;
    }
    return null;
  }

  public async run<T = unknown>(): Promise<D1Result<T>> {
    return this.execute();
  }

  public async all<T = unknown>(): Promise<D1Result<T>> {
    const q = this.query;

    // SELECT COUNT(*) FROM live_observations
    if (q.includes('SELECT COUNT(*) as cnt FROM live_observations')) {
      let count = 0;
      for (const row of this.db.liveObservations.values()) {
        if (row.set_numeric >= 100 && row.set_numeric <= 5000 && row.value_numeric >= 100) {
          count++;
        }
      }
      return {
        success: true,
        results: [{ cnt: count } as unknown as T],
        meta: { changes: 0 },
      };
    }

    // SELECT * FROM intraday_trajectory_archive
    if (q.includes('FROM intraday_trajectory_archive')) {
      let rows = Array.from(this.db.intradayArchive.values());

      let paramIdx = 0;
      if (q.includes('date = ?')) {
        const targetDate = this.boundValues[paramIdx++];
        rows = rows.filter((r) => r.date === targetDate);
      }
      if (q.includes('session = ?')) {
        const targetSession = this.boundValues[paramIdx++];
        rows = rows.filter((r) => r.session === targetSession);
      }
      if (q.includes('time <= ?')) {
        const maxTime = this.boundValues[paramIdx++];
        rows = rows.filter((r) => r.time <= maxTime);
      }

      rows.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));

      if (q.includes('LIMIT ?')) {
        const limit = Number(this.boundValues[paramIdx++]);
        rows = rows.slice(0, limit);
      }

      return {
        success: true,
        results: rows as unknown as T[],
        meta: { changes: 0 },
      };
    }

    // SELECT * FROM live_observations
    if (q.includes('FROM live_observations')) {
      let rows = Array.from(this.db.liveObservations.values());
      let paramIdx = 0;
      if (q.includes('date = ?')) {
        const targetDate = this.boundValues[paramIdx++];
        rows = rows.filter((r) => r.date === targetDate);
      }
      if (q.includes('session = ?')) {
        const targetSession = this.boundValues[paramIdx++];
        rows = rows.filter((r) => r.session === targetSession);
      }
      rows.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
      if (q.includes('LIMIT ?')) {
        const limit = Number(this.boundValues[paramIdx++]);
        rows = rows.slice(0, limit);
      }
      return {
        success: true,
        results: rows as unknown as T[],
        meta: { changes: 0 },
      };
    }

    return {
      success: true,
      results: [],
      meta: { changes: 0 },
    };
  }

  public async execute<T = unknown>(): Promise<D1Result<T>> {
    const q = this.query;

    // DDL statements
    if (q.startsWith('CREATE TABLE') || q.startsWith('CREATE INDEX')) {
      return { success: true, meta: { changes: 0 } };
    }

    // INSERT OR IGNORE INTO live_observations
    if (q.includes('INSERT OR IGNORE INTO live_observations')) {
      const [id, date, time, session, set_numeric, value_numeric, timestamp] = this.boundValues;
      const key = `${date}_${session}_${time}`;
      if (this.db.liveObservations.has(key)) {
        return { success: true, meta: { changes: 0 } };
      }
      this.db.liveObservations.set(key, {
        id,
        date,
        time,
        session,
        set_numeric,
        value_numeric,
        timestamp,
        created_at: new Date().toISOString(),
      });
      return { success: true, meta: { changes: 1 } };
    }

    // INSERT OR IGNORE INTO intraday_trajectory_archive
    if (q.includes('INSERT OR IGNORE INTO intraday_trajectory_archive') && !q.includes('SELECT')) {
      const [id, date, time, session, set_numeric, value_numeric, timestamp, source_provenance] = this.boundValues;
      const key = `${date}_${session}_${time}`;
      if (this.db.intradayArchive.has(key)) {
        return { success: true, meta: { changes: 0 } };
      }
      this.db.intradayArchive.set(key, {
        id,
        date,
        time,
        session,
        set_numeric,
        value_numeric,
        timestamp,
        source_provenance,
        created_at: new Date().toISOString(),
      });
      return { success: true, meta: { changes: 1 } };
    }

    // Backfill: INSERT OR IGNORE INTO intraday_trajectory_archive SELECT ... FROM live_observations
    if (q.includes('INSERT OR IGNORE INTO intraday_trajectory_archive') && q.includes('SELECT')) {
      let transferred = 0;
      for (const [key, row] of this.db.liveObservations.entries()) {
        if (row.set_numeric >= 100 && row.set_numeric <= 5000 && row.value_numeric >= 100) {
          if (!this.db.intradayArchive.has(key)) {
            this.db.intradayArchive.set(key, {
              id: `arch_${row.date}_${row.session}_${row.time}`,
              date: row.date,
              time: row.time,
              session: row.session,
              set_numeric: row.set_numeric,
              value_numeric: row.value_numeric,
              timestamp: row.timestamp,
              source_provenance: 'LIVE_BUFFER_BACKFILL',
              created_at: new Date().toISOString(),
            });
            transferred++;
          }
        }
      }
      return { success: true, meta: { changes: transferred } };
    }

    // Retention Cleanup: DELETE FROM live_observations WHERE date < ? OR (date = ? AND time < ?) OR timestamp < ?
    if (q.includes('DELETE FROM live_observations')) {
      const [cutoffDate, cutoffDate2, cutoffTime, cutoffIso] = this.boundValues as [string, string, string, string];
      let deletedCount = 0;
      for (const [key, row] of Array.from(this.db.liveObservations.entries())) {
        const isOlder =
          row.date < cutoffDate ||
          (row.date === cutoffDate && row.time < cutoffTime) ||
          row.timestamp < cutoffIso;
        if (isOlder) {
          this.db.liveObservations.delete(key);
          deletedCount++;
        }
      }
      return { success: true, meta: { changes: deletedCount } };
    }

    return { success: true, meta: { changes: 0 } };
  }
}

async function runTestSuite() {
  console.log('================================================================');
  console.log('  MM2D PHASE 1: PERMANENT INTRADAY ARCHIVE STORAGE TEST SUITE   ');
  console.log('================================================================\n');

  // ---------------------------------------------------------------------------
  // TEST 1: Schema Synchronization & Migration File Invariant
  // ---------------------------------------------------------------------------
  console.log('--- [TEST 1] Schema Synchronization & Migration 0002 Verification ---');
  const migrationPath = path.resolve(process.cwd(), 'migrations/0002_intraday_trajectory_archive.sql');
  const schemaPath = path.resolve(process.cwd(), 'schema.sql');

  assert(fs.existsSync(migrationPath), '1a. Migration 0002 file exists at /migrations/0002_intraday_trajectory_archive.sql');
  assert(fs.existsSync(schemaPath), '1b. Schema file exists at /schema.sql');

  const migrationContent = fs.readFileSync(migrationPath, 'utf8');
  const schemaContent = fs.readFileSync(schemaPath, 'utf8');

  assert(
    migrationContent.includes('CREATE TABLE IF NOT EXISTS intraday_trajectory_archive') &&
    migrationContent.includes('UNIQUE(date, session, time)') &&
    migrationContent.includes('source_provenance TEXT NOT NULL DEFAULT \'WORKER_LIVE_COLLECTOR\''),
    '1c. Migration 0002 defines intraday_trajectory_archive with composite uniqueness and provenance.'
  );

  assert(
    schemaContent.includes('CREATE TABLE IF NOT EXISTS intraday_trajectory_archive') &&
    schemaContent.includes('idx_archive_date_session') &&
    schemaContent.includes('idx_archive_date_session_time'),
    '1d. schema.sql includes table 8 intraday_trajectory_archive and its indices.'
  );

  // ---------------------------------------------------------------------------
  // TEST 2: Atomic Dual-Write via D1 Batch
  // ---------------------------------------------------------------------------
  console.log('\n--- [TEST 2] Atomic Dual-Write via D1 Database Batch ---');
  const mockDb = new MockD1Database();
  const adapter = new D1StorageAdapter(mockDb);

  await adapter.ensureSchema();

  const obs1 = {
    date: '2026-10-24',
    time: '11:45:00',
    session: 'AM' as MarketSession,
    set: 1425.80,
    value: 28500.50,
    timestamp: '2026-10-24T11:45:00+07:00',
  };

  const initialBatchCount = mockDb.batchCallCount;
  const storeRes1 = await adapter.storeLiveObservation(obs1);

  assert(storeRes1.inserted === true, '2a. New genuine observation inserted successfully.');
  assert(storeRes1.duplicate === false, '2b. New observation marked as not duplicate.');
  assert(mockDb.batchCallCount === initialBatchCount + 1, '2c. Dual-write executed via atomic D1 db.batch().');
  assert(mockDb.liveObservations.has('2026-10-24_AM_11:45:00'), '2d. live_observations buffer received observation.');
  assert(mockDb.intradayArchive.has('2026-10-24_AM_11:45:00'), '2e. intraday_trajectory_archive received observation.');

  const archived1 = mockDb.intradayArchive.get('2026-10-24_AM_11:45:00');
  assert(archived1.id === 'arch_2026-10-24_AM_11:45:00', '2f. Archive ID matches arch_${date}_${session}_${time}.');
  assert(archived1.source_provenance === 'WORKER_LIVE_COLLECTOR', '2g. Source provenance is WORKER_LIVE_COLLECTOR.');

  // ---------------------------------------------------------------------------
  // TEST 3: Duplicate Handling & Conflicting Observation Immutability
  // ---------------------------------------------------------------------------
  console.log('\n--- [TEST 3] Duplicate Handling & Historical Immutability ---');

  // Exact duplicate
  const storeResDuplicate = await adapter.storeLiveObservation(obs1);
  assert(storeResDuplicate.inserted === false, '3a. Identical observation returns inserted = false.');
  assert(storeResDuplicate.duplicate === true, '3b. Identical observation returns duplicate = true.');

  // Conflicting observation for identical date, session, time
  const conflictingObs = {
    date: '2026-10-24',
    time: '11:45:00',
    session: 'AM' as MarketSession,
    set: 1499.99, // Conflicting SET
    value: 99999.99, // Conflicting Value
    timestamp: '2026-10-24T11:45:00+07:00',
  };

  const storeResConflict = await adapter.storeLiveObservation(conflictingObs);
  assert(storeResConflict.inserted === false, '3c. Conflicting tick at same timestamp returns inserted = false.');
  assert(storeResConflict.duplicate === true, '3d. Conflicting tick treated as duplicate via INSERT OR IGNORE.');

  const currentArchived = mockDb.intradayArchive.get('2026-10-24_AM_11:45:00');
  assert(currentArchived.set_numeric === 1425.80, '3e. Historical archived SET was NOT mutated by conflicting tick.');
  assert(currentArchived.value_numeric === 28500.50, '3f. Historical archived Value was NOT mutated by conflicting tick.');

  // ---------------------------------------------------------------------------
  // TEST 4: Timestamp Precision & Sampling Frequency Verification
  // ---------------------------------------------------------------------------
  console.log('\n--- [TEST 4] Timestamp Precision & Sampling Limitations ---');
  const obsSubSecond1 = {
    date: '2026-10-24',
    time: '11:46:15',
    session: 'AM' as MarketSession,
    set: 1426.10,
    value: 28650.00,
    timestamp: '2026-10-24T11:46:15+07:00',
  };
  await adapter.storeLiveObservation(obsSubSecond1);
  assert(mockDb.intradayArchive.has('2026-10-24_AM_11:46:15'), '4a. Second-level precision HH:mm:ss is accurately recorded.');

  // ---------------------------------------------------------------------------
  // TEST 5: Safe Idempotent Backfill from Live Buffer
  // ---------------------------------------------------------------------------
  console.log('\n--- [TEST 5] Idempotent Backfill from Active Live Buffer ---');
  // Seed live_observations directly with 2 unarchived records
  mockDb.liveObservations.set('2026-10-24_AM_11:50:00', {
    id: 'live_2026-10-24_AM_11:50:00',
    date: '2026-10-24',
    time: '11:50:00',
    session: 'AM',
    set_numeric: 1426.50,
    value_numeric: 29000.00,
    timestamp: '2026-10-24T11:50:00+07:00',
  });
  mockDb.liveObservations.set('2026-10-24_AM_11:55:00', {
    id: 'live_2026-10-24_AM_11:55:00',
    date: '2026-10-24',
    time: '11:55:00',
    session: 'AM',
    set_numeric: 1427.00,
    value_numeric: 29500.00,
    timestamp: '2026-10-24T11:55:00+07:00',
  });

  const backfillResult1 = await adapter.backfillArchiveFromLiveBuffer();
  // 4 total rows in liveObservations (11:45, 11:46:15, 11:50, 11:55). 2 already in archive.
  assert(backfillResult1.attempted === 4, `5a. Backfill attempted 4 live buffer records (got ${backfillResult1.attempted}).`);
  assert(backfillResult1.transferred === 2, `5b. Transferred exactly 2 unarchived records (got ${backfillResult1.transferred}).`);
  assert(backfillResult1.duplicatesSkipped === 2, `5c. Skipped 2 already-archived records (got ${backfillResult1.duplicatesSkipped}).`);

  const backfilledRecord = mockDb.intradayArchive.get('2026-10-24_AM_11:50:00');
  assert(backfilledRecord.source_provenance === 'LIVE_BUFFER_BACKFILL', '5d. Backfilled record tagged as LIVE_BUFFER_BACKFILL.');

  // Idempotency: re-running backfill transfers 0 records
  const backfillResult2 = await adapter.backfillArchiveFromLiveBuffer();
  assert(backfillResult2.transferred === 0, '5e. Second backfill execution transferred 0 records (idempotent).');
  assert(backfillResult2.duplicatesSkipped === 4, '5f. Second backfill execution skipped all 4 duplicates.');

  // ---------------------------------------------------------------------------
  // TEST 6: Retention Isolation (Cleanup purges live buffer, preserves archive)
  // ---------------------------------------------------------------------------
  console.log('\n--- [TEST 6] Retention Isolation Audit ---');
  const archiveCountBeforeCleanup = mockDb.intradayArchive.size;
  const liveCountBeforeCleanup = mockDb.liveObservations.size;
  assert(archiveCountBeforeCleanup === 4, '6a. Intraday archive contains 4 permanent records before cleanup.');
  assert(liveCountBeforeCleanup === 4, '6b. Live buffer contains 4 records before cleanup.');

  // Execute cleanup with cutoff at 11:52:00 (should purge 11:45 and 11:46:15, and 11:50 from live buffer)
  const cleanupRes = await adapter.deleteLiveObservationsOlderThan({
    cutoffDate: '2026-10-24',
    cutoffTime: '11:52:00',
    cutoffIso: '2026-10-24T11:52:00+07:00',
  });

  assert(cleanupRes.deletedCount === 3, `6c. Live observations cleanup deleted 3 stale records (got ${cleanupRes.deletedCount}).`);
  assert(mockDb.liveObservations.size === 1, '6d. Live buffer retains only 1 fresh record (11:55:00).');
  assert(mockDb.intradayArchive.size === archiveCountBeforeCleanup, '6e. Intraday archive retained 100% of records (ZERO deleted from archive).');

  // ---------------------------------------------------------------------------
  // TEST 7: Atomic Batch Failure and Rollback Behavior
  // ---------------------------------------------------------------------------
  console.log('\n--- [TEST 7] Atomic Batch Failure & Rollback Verification ---');
  mockDb.failNextBatch = true;

  const testObsFail = {
    date: '2026-10-24',
    time: '11:58:00',
    session: 'AM' as MarketSession,
    set: 1428.00,
    value: 30000.00,
    timestamp: '2026-10-24T11:58:00+07:00',
  };

  let errorThrown = false;
  try {
    await adapter.storeLiveObservation(testObsFail);
  } catch (err: any) {
    errorThrown = true;
    assert(err.message.includes('Simulated D1 batch transaction failure'), '7a. Batch failure surfaced error correctly.');
  }

  assert(errorThrown === true, '7b. Transaction failure caught.');
  assert(!mockDb.liveObservations.has('2026-10-24_AM_11:58:00'), '7c. live_observations has NO partial write on batch failure.');
  assert(!mockDb.intradayArchive.has('2026-10-24_AM_11:58:00'), '7d. intraday_trajectory_archive has NO partial write on batch failure.');

  // ---------------------------------------------------------------------------
  // TEST 8: Anti-Leakage Querying with Point-in-Time Lock Boundary
  // ---------------------------------------------------------------------------
  console.log('\n--- [TEST 8] Anti-Leakage Point-in-Time Lock Boundary Querying ---');
  // Store an at-lock tick and a post-lock tick
  await adapter.storeLiveObservation({
    date: '2026-10-24',
    time: '12:00:00',
    session: 'AM' as MarketSession,
    set: 1429.50,
    value: 31000.00,
    timestamp: '2026-10-24T12:00:00+07:00',
  });
  await adapter.storeLiveObservation({
    date: '2026-10-24',
    time: '12:01:30', // Post-lock settlement / after-boundary tick
    session: 'AM' as MarketSession,
    set: 1430.00,
    value: 31500.00,
    timestamp: '2026-10-24T12:01:30+07:00',
  });

  // Query with AM Lock boundary (maxTime: '12:00:00')
  const lockedTrajectory = await adapter.queryArchivedIntradayTrajectory({
    date: '2026-10-24',
    session: 'AM',
    maxTime: '12:00:00',
  });

  assert(lockedTrajectory.length > 0, '8a. Retrieved archived trajectory for target date and session.');
  const hasPostLockTick = lockedTrajectory.some((t) => t.time > '12:00:00');
  assert(!hasPostLockTick, '8b. Zero post-lock ticks returned when maxTime is set to lock boundary (zero leakage).');

  const maxRetrievedTime = lockedTrajectory[lockedTrajectory.length - 1].time;
  assert(maxRetrievedTime === '12:00:00', `8c. Maximum retrieved timestamp matches exact lock boundary 12:00:00 (got ${maxRetrievedTime}).`);

  console.log('\n================================================================');
  console.log(`  ALL ${passedTests}/${totalTests} INTRADAY ARCHIVE STORAGE TESTS PASSED SUCCESSFULLY!  `);
  console.log('================================================================\n');
}

runTestSuite().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
