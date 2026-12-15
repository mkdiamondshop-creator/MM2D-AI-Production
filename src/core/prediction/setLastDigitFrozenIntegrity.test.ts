import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { D1Database, D1PreparedStatement, D1Result, D1StorageAdapter } from '../storage/d1StorageAdapter';
import { ServerSideSetLastDigitCoordinator } from './serverSideSetLastDigitCoordinator';

interface SetLastDigitRow {
  id: string;
  date: string;
  session: string;
  signal_version: string;
  status: string;
  is_frozen: number;
  frozen_at: string;
  candidates_json: string;
  primary_digit: string;
  observed_set: number | null;
  live_observations_count: number;
  settlement_last_digit: string | null;
  settlement_status: string | null;
  created_at: string;
  updated_at: string;
}

interface LiveObservationRow {
  id: string;
  date: string;
  time: string;
  session: string;
  set_numeric: number;
  value_numeric: number;
  timestamp: string;
}

interface VerifiedRecordRow {
  id: string;
  date: string;
  time: string;
  session: string;
  is_settlement: number;
  set_raw: string;
  value_raw: string;
  set_numeric: number;
  value_numeric: number;
  twod: string;
  history_id: string;
  verified_at: string;
  provenance: string;
}

/**
 * Realistic SQLite/D1 mock that parses actual INSERT/UPDATE SET/WHERE clauses
 * for `set_last_digit_signals` so SQL-level guards (WHERE is_frozen = 0,
 * WHERE is_frozen = 1 AND settlement_status IS NULL, ON CONFLICT DO NOTHING)
 * are verified directly rather than stubbed.
 */
class RealisticSetLastDigitD1Mock implements D1Database {
  public signals = new Map<string, SetLastDigitRow>();
  public liveObservations: LiveObservationRow[] = [];
  public verifiedRecords: VerifiedRecordRow[] = [];
  public executedMutations: Array<{ sql: string; params: unknown[]; changes: number }> = [];

  public async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const out: D1Result<T>[] = [];
    for (const stmt of statements) {
      const res = await stmt.run<T>();
      out.push(res);
    }
    return out;
  }

  public async exec(): Promise<D1Result> {
    return { results: [], success: true, meta: { changes: 0 } };
  }

  public prepare(query: string): D1PreparedStatement {
    const self = this;
    const normalizedSql = query.replace(/\s+/g, ' ').trim();
    let boundParams: unknown[] = [];

    const stmt: D1PreparedStatement = {
      bind(...values: unknown[]) {
        boundParams = values;
        return stmt;
      },
      async first<T = unknown>(colName?: string): Promise<T | null> {
        const res = await stmt.all<T>();
        if (!res.results || res.results.length === 0) return null;
        if (colName) return ((res.results[0] as Record<string, unknown>)[colName] as T) ?? null;
        return res.results[0];
      },
      async all<T = unknown>(): Promise<D1Result<T>> {
        if (normalizedSql.startsWith('SELECT * FROM set_last_digit_signals')) {
          let rows = Array.from(self.signals.values());
          if (normalizedSql.includes('WHERE id = ?')) {
            const [id] = boundParams;
            rows = rows.filter((r) => r.id === String(id));
          } else {
            let pIdx = 0;
            if (normalizedSql.includes('date = ?')) {
              const date = String(boundParams[pIdx++]);
              rows = rows.filter((r) => r.date === date);
            }
            if (normalizedSql.includes('session = ?')) {
              const session = String(boundParams[pIdx++]);
              rows = rows.filter((r) => r.session === session);
            }
            rows.sort((a, b) => b.date.localeCompare(a.date) || a.session.localeCompare(b.session));
            if (normalizedSql.includes('LIMIT ?')) {
              const limit = Number(boundParams[pIdx++]);
              rows = rows.slice(0, limit);
            }
          }
          return { results: rows.map((r) => ({ ...r })) as unknown as T[], success: true, meta: {} };
        }

        if (normalizedSql.includes('FROM live_observations')) {
          let rows = [...self.liveObservations];
          let pIdx = 0;
          if (normalizedSql.includes('date = ?')) {
            const date = String(boundParams[pIdx++]);
            rows = rows.filter((r) => r.date === date);
          }
          if (normalizedSql.includes('session = ?')) {
            const session = String(boundParams[pIdx++]);
            rows = rows.filter((r) => r.session === session);
          }
          rows.sort((a, b) => a.time.localeCompare(b.time));
          return { results: rows as unknown as T[], success: true, meta: {} };
        }

        if (normalizedSql.includes('FROM verified_market_records')) {
          let rows = [...self.verifiedRecords];
          let pIdx = 0;
          if (normalizedSql.includes('date = ?')) {
            const date = String(boundParams[pIdx++]);
            rows = rows.filter((r) => r.date === date);
          }
          if (normalizedSql.includes('session = ?')) {
            const session = String(boundParams[pIdx++]);
            rows = rows.filter((r) => r.session === session);
          }
          rows.sort((a, b) => b.date.localeCompare(a.date) || b.time.localeCompare(a.time));
          if (normalizedSql.includes('LIMIT ?')) {
            const limit = Number(boundParams[pIdx++]);
            rows = rows.slice(0, limit);
          }
          return { results: rows as unknown as T[], success: true, meta: {} };
        }

        return { results: [], success: true, meta: {} };
      },
      async run<T = unknown>(): Promise<D1Result<T>> {
        if (normalizedSql.startsWith('INSERT INTO set_last_digit_signals')) {
          const [
            id,
            date,
            session,
            signal_version,
            status,
            is_frozen,
            frozen_at,
            candidates_json,
            primary_digit,
            observed_set,
            live_observations_count,
            settlement_last_digit,
            settlement_status,
            created_at,
            updated_at,
          ] = boundParams;

          const key = String(id);
          const hasDoNothing = normalizedSql.includes('ON CONFLICT(id) DO NOTHING');
          if (self.signals.has(key)) {
            if (hasDoNothing) {
              self.executedMutations.push({ sql: normalizedSql, params: [...boundParams], changes: 0 });
              return { success: true, meta: { changes: 0 } };
            }
            throw new Error(`UNIQUE constraint failed: set_last_digit_signals.id (${key})`);
          }

          self.signals.set(key, {
            id: key,
            date: String(date),
            session: String(session),
            signal_version: String(signal_version),
            status: String(status),
            is_frozen: Number(is_frozen),
            frozen_at: String(frozen_at),
            candidates_json: String(candidates_json),
            primary_digit: String(primary_digit),
            observed_set: observed_set !== null && observed_set !== undefined ? Number(observed_set) : null,
            live_observations_count: Number(live_observations_count || 0),
            settlement_last_digit: settlement_last_digit !== null && settlement_last_digit !== undefined ? String(settlement_last_digit) : null,
            settlement_status: settlement_status !== null && settlement_status !== undefined ? String(settlement_status) : null,
            created_at: String(created_at),
            updated_at: String(updated_at),
          });

          self.executedMutations.push({ sql: normalizedSql, params: [...boundParams], changes: 1 });
          return { success: true, meta: { changes: 1 } };
        }

        if (normalizedSql.startsWith('UPDATE set_last_digit_signals SET ')) {
          const whereIdx = normalizedSql.indexOf(' WHERE ');
          assert.ok(whereIdx > 0, `UPDATE must include WHERE clause: ${normalizedSql}`);
          const setClause = normalizedSql.slice('UPDATE set_last_digit_signals SET '.length, whereIdx);
          const whereClause = normalizedSql.slice(whereIdx + ' WHERE '.length);

          const setParts = setClause.split(',').map((s) => s.trim());
          let pIdx = 0;
          const updates: Partial<SetLastDigitRow> = {};

          for (const part of setParts) {
            const [colRaw, exprRaw] = part.split('=').map((s) => s.trim());
            const val = exprRaw === '?' ? boundParams[pIdx++] : exprRaw.replace(/^'|'$/g, '');
            (updates as Record<string, unknown>)[colRaw] = val;
          }

          // All SET ? params consumed; remaining params belong to WHERE clause (first param is id = ?)
          const targetId = String(boundParams[pIdx++]);
          const row = self.signals.get(targetId);

          let matchesWhere = Boolean(row);
          if (row) {
            if (whereClause.includes('is_frozen = 0') && Number(row.is_frozen) !== 0) {
              matchesWhere = false;
            }
            if (whereClause.includes('is_frozen = 1') && Number(row.is_frozen) !== 1) {
              matchesWhere = false;
            }
            if (
              whereClause.includes("(settlement_status IS NULL OR settlement_status = '')") &&
              row.settlement_status !== null &&
              row.settlement_status !== ''
            ) {
              matchesWhere = false;
            }
            if (
              whereClause.includes("(settlement_last_digit IS NULL OR settlement_last_digit = '')") &&
              row.settlement_last_digit !== null &&
              row.settlement_last_digit !== ''
            ) {
              matchesWhere = false;
            }
            if (whereClause.includes("status != 'SETTLED'") && row.status === 'SETTLED') {
              matchesWhere = false;
            }
          }

          if (!row || !matchesWhere) {
            self.executedMutations.push({ sql: normalizedSql, params: [...boundParams], changes: 0 });
            return { success: true, meta: { changes: 0 } };
          }

          self.signals.set(targetId, {
            ...row,
            ...updates,
            is_frozen: updates.is_frozen !== undefined ? Number(updates.is_frozen) : row.is_frozen,
            observed_set:
              updates.observed_set !== undefined
                ? updates.observed_set !== null
                  ? Number(updates.observed_set)
                  : null
                : row.observed_set,
            live_observations_count:
              updates.live_observations_count !== undefined
                ? Number(updates.live_observations_count)
                : row.live_observations_count,
          });

          self.executedMutations.push({ sql: normalizedSql, params: [...boundParams], changes: 1 });
          return { success: true, meta: { changes: 1 } };
        }

        return { success: true, meta: { changes: 0 } };
      },
    };
    return stmt;
  }
}

describe('Phase 1 Stage 1: D1 Set Last Digit Frozen Prediction Integrity', () => {
  it('1. Unfrozen prediction (is_frozen = 0) can be stored, refined pre-lock, and promoted once to frozen', async () => {
    const db = new RealisticSetLastDigitD1Mock();
    const adapter = new D1StorageAdapter(db);

    const first = await adapter.storeSetLastDigitSignal({
      date: '2026-10-05',
      session: 'AM',
      status: 'LIVE_ANALYSIS',
      isFrozen: false,
      frozenAt: '2026-10-05T11:15:00+07:00',
      candidates: ['1', '2'],
      primaryDigit: '1',
      observedSet: 1450.12,
      liveObservationsCount: 3,
    });
    assert.equal(first.inserted, true);
    assert.equal(first.rejected, false);

    // Refine unfrozen row before lock
    const refined = await adapter.storeSetLastDigitSignal({
      date: '2026-10-05',
      session: 'AM',
      status: 'LIVE_ANALYSIS',
      isFrozen: false,
      frozenAt: '2026-10-05T11:45:00+07:00',
      candidates: ['4', '5', '9'],
      primaryDigit: '4',
      observedSet: 1451.45,
      liveObservationsCount: 7,
    });
    assert.equal(refined.updated, true);
    assert.equal(refined.rejected, false);

    // Lock / freeze transition (0 -> 1)
    const locked = await adapter.storeSetLastDigitSignal({
      date: '2026-10-05',
      session: 'AM',
      status: 'FINAL_LOCKED',
      isFrozen: true,
      frozenAt: '2026-10-05T12:00:00+07:00',
      candidates: ['4', '5', '9'],
      primaryDigit: '4',
      observedSet: 1452.94,
      liveObservationsCount: 10,
    });
    assert.equal(locked.updated, true);
    assert.equal(locked.frozen, true);

    const stored = db.signals.get('set_digit_2026-10-05_AM')!;
    assert.equal(stored.is_frozen, 1);
    assert.equal(stored.candidates_json, '["4","5","9"]');
    assert.equal(stored.primary_digit, '4');
    assert.equal(stored.observed_set, 1452.94);
    assert.equal(stored.live_observations_count, 10);
  });

  it('2. Frozen prediction cannot be overwritten (candidates, primaryDigit, observedSet, liveCount, frozenAt remain immutable)', async () => {
    const db = new RealisticSetLastDigitD1Mock();
    const adapter = new D1StorageAdapter(db);

    await adapter.storeSetLastDigitSignal({
      date: '2026-10-05',
      session: 'AM',
      status: 'FINAL_LOCKED',
      isFrozen: true,
      frozenAt: '2026-10-05T12:00:00+07:00',
      candidates: ['2', '7'],
      primaryDigit: '2',
      observedSet: 1455.27,
      liveObservationsCount: 12,
    });
    const mutationCountBefore = db.executedMutations.length;

    const attempts = [
      { candidates: ['8', '9'], primaryDigit: '2', observedSet: 1455.27, liveObservationsCount: 12, frozenAt: '2026-10-05T12:00:00+07:00' },
      { candidates: ['2', '7'], primaryDigit: '7', observedSet: 1455.27, liveObservationsCount: 12, frozenAt: '2026-10-05T12:00:00+07:00' },
      { candidates: ['2', '7'], primaryDigit: '2', observedSet: 1499.99, liveObservationsCount: 12, frozenAt: '2026-10-05T12:00:00+07:00' },
      { candidates: ['2', '7'], primaryDigit: '2', observedSet: 1455.27, liveObservationsCount: 99, frozenAt: '2026-10-05T12:00:00+07:00' },
      { candidates: ['2', '7'], primaryDigit: '2', observedSet: 1455.27, liveObservationsCount: 12, frozenAt: '2026-10-05T12:05:00+07:00' },
    ];

    for (const attempt of attempts) {
      const res = await adapter.storeSetLastDigitSignal({
        date: '2026-10-05',
        session: 'AM',
        status: 'FINAL_LOCKED',
        isFrozen: true,
        ...attempt,
      });
      assert.equal(res.inserted, false);
      assert.equal(res.updated, false);
      assert.equal(res.frozen, true);
      assert.equal(res.rejected, true);
      assert.equal(res.reason, 'FROZEN_SIGNAL_IMMUTABLE');
    }

    // Even attempting altered prediction + initial settlement in one call must be rejected
    const sneakedOverwrite = await adapter.storeSetLastDigitSignal({
      date: '2026-10-05',
      session: 'AM',
      status: 'SETTLED',
      isFrozen: true,
      frozenAt: '2026-10-05T12:00:00+07:00',
      candidates: ['9', '0'],
      primaryDigit: '9',
      observedSet: 1455.27,
      liveObservationsCount: 12,
      settlementLastDigit: '9',
      settlementStatus: 'HIT',
    });
    assert.equal(sneakedOverwrite.updated, false);
    assert.equal(sneakedOverwrite.rejected, true);
    assert.equal(sneakedOverwrite.reason, 'FROZEN_SIGNAL_IMMUTABLE');

    assert.equal(db.executedMutations.length, mutationCountBefore, 'No SQL UPDATE/INSERT allowed on frozen overwrite attempts');

    const stored = db.signals.get('set_digit_2026-10-05_AM')!;
    assert.equal(stored.candidates_json, '["2","7"]');
    assert.equal(stored.primary_digit, '2');
    assert.equal(stored.observed_set, 1455.27);
    assert.equal(stored.live_observations_count, 12);
    assert.equal(stored.frozen_at, '2026-10-05T12:00:00+07:00');
    assert.equal(stored.settlement_status, null);
  });

  it('3. Frozen prediction cannot be unfrozen (is_frozen = 1 cannot revert to 0)', async () => {
    const db = new RealisticSetLastDigitD1Mock();
    const adapter = new D1StorageAdapter(db);

    await adapter.storeSetLastDigitSignal({
      date: '2026-10-05',
      session: 'PM',
      status: 'FINAL_LOCKED',
      isFrozen: true,
      frozenAt: '2026-10-05T16:00:00+07:00',
      candidates: ['3', '8'],
      primaryDigit: '3',
      observedSet: 1460.38,
      liveObservationsCount: 15,
    });
    const mutationCountBefore = db.executedMutations.length;

    const unfreezeRes = await adapter.storeSetLastDigitSignal({
      date: '2026-10-05',
      session: 'PM',
      status: 'LIVE_ANALYSIS',
      isFrozen: false,
      frozenAt: '2026-10-05T16:00:00+07:00',
      candidates: ['3', '8'],
      primaryDigit: '3',
      observedSet: 1460.38,
      liveObservationsCount: 15,
    });

    assert.equal(unfreezeRes.inserted, false);
    assert.equal(unfreezeRes.updated, false);
    assert.equal(unfreezeRes.frozen, true);
    assert.equal(unfreezeRes.rejected, true);
    assert.equal(unfreezeRes.reason, 'CANNOT_UNFREEZE_FROZEN_SIGNAL');
    assert.equal(db.executedMutations.length, mutationCountBefore);
    assert.equal(db.signals.get('set_digit_2026-10-05_PM')!.is_frozen, 1);
  });

  it('4. Settlement can be recorded once via settlement-only SQL without rewriting any prediction fields', async () => {
    const db = new RealisticSetLastDigitD1Mock();
    const adapter = new D1StorageAdapter(db);

    await adapter.storeSetLastDigitSignal({
      date: '2026-10-06',
      session: 'AM',
      status: 'FINAL_LOCKED',
      isFrozen: true,
      frozenAt: '2026-10-06T12:00:00+07:00',
      candidates: ['1', '6'],
      primaryDigit: '1',
      observedSet: 1462.16,
      liveObservationsCount: 14,
    });
    const beforeRow = { ...db.signals.get('set_digit_2026-10-06_AM')! };

    const settleRes = await adapter.recordSetLastDigitSettlement({
      date: '2026-10-06',
      session: 'AM',
      settlementLastDigit: '6',
      settlementStatus: 'HIT',
    });
    assert.equal(settleRes.updated, true);
    assert.equal(settleRes.frozen, true);
    assert.equal(settleRes.rejected, false);

    // Inspect actual executed settlement SQL statement
    const settlementMutation = db.executedMutations[db.executedMutations.length - 1];
    assert.equal(settlementMutation.changes, 1);
    const setClause = settlementMutation.sql.slice(
      settlementMutation.sql.indexOf('SET '),
      settlementMutation.sql.indexOf(' WHERE ')
    );
    assert.ok(setClause.includes("status = 'SETTLED'"));
    assert.ok(setClause.includes('settlement_last_digit = ?'));
    assert.ok(setClause.includes('settlement_status = ?'));
    assert.equal(setClause.includes('candidates_json'), false, 'Settlement SQL SET clause must NEVER include candidates_json');
    assert.equal(setClause.includes('primary_digit'), false, 'Settlement SQL SET clause must NEVER include primary_digit');
    assert.equal(setClause.includes('observed_set'), false, 'Settlement SQL SET clause must NEVER include observed_set');
    assert.equal(setClause.includes('live_observations_count'), false, 'Settlement SQL SET clause must NEVER include live_observations_count');
    assert.equal(setClause.includes('is_frozen'), false, 'Settlement SQL SET clause must NEVER include is_frozen');
    assert.equal(setClause.includes('frozen_at'), false, 'Settlement SQL SET clause must NEVER include frozen_at');

    const afterRow = db.signals.get('set_digit_2026-10-06_AM')!;
    assert.equal(afterRow.status, 'SETTLED');
    assert.equal(afterRow.settlement_last_digit, '6');
    assert.equal(afterRow.settlement_status, 'HIT');
    assert.equal(afterRow.candidates_json, beforeRow.candidates_json);
    assert.equal(afterRow.primary_digit, beforeRow.primary_digit);
    assert.equal(afterRow.observed_set, beforeRow.observed_set);
    assert.equal(afterRow.live_observations_count, beforeRow.live_observations_count);
    assert.equal(afterRow.is_frozen, beforeRow.is_frozen);
    assert.equal(afterRow.frozen_at, beforeRow.frozen_at);
    assert.equal(afterRow.created_at, beforeRow.created_at);
  });

  it('5. Duplicate and contradictory settlements are rejected (never flip HIT <-> MISS)', async () => {
    const db = new RealisticSetLastDigitD1Mock();
    const adapter = new D1StorageAdapter(db);

    // Case A: Frozen signal settled as HIT
    await adapter.storeSetLastDigitSignal({
      date: '2026-10-07',
      session: 'AM',
      status: 'FINAL_LOCKED',
      isFrozen: true,
      frozenAt: '2026-10-07T12:00:00+07:00',
      candidates: ['2', '7'],
      primaryDigit: '2',
      observedSet: 1470.22,
      liveObservationsCount: 9,
    });
    const hitRes = await adapter.recordSetLastDigitSettlement({
      date: '2026-10-07',
      session: 'AM',
      settlementLastDigit: '2',
      settlementStatus: 'HIT',
    });
    assert.equal(hitRes.updated, true);

    const mutationsAfterFirstSettle = db.executedMutations.length;

    // Duplicate HIT
    const dupRes = await adapter.recordSetLastDigitSettlement({
      date: '2026-10-07',
      session: 'AM',
      settlementLastDigit: '2',
      settlementStatus: 'HIT',
    });
    assert.equal(dupRes.updated, false);
    assert.equal(dupRes.rejected, true);
    assert.equal(dupRes.reason, 'DUPLICATE_SETTLEMENT_REJECTED');

    // Contradictory HIT -> MISS
    const flipToMiss = await adapter.recordSetLastDigitSettlement({
      date: '2026-10-07',
      session: 'AM',
      settlementLastDigit: '9',
      settlementStatus: 'MISS',
    });
    assert.equal(flipToMiss.updated, false);
    assert.equal(flipToMiss.rejected, true);
    assert.equal(flipToMiss.reason, 'CONTRADICTORY_SETTLEMENT_REJECTED');

    // Contradictory via storeSetLastDigitSignal compatibility path
    const compatFlip = await adapter.storeSetLastDigitSignal({
      date: '2026-10-07',
      session: 'AM',
      status: 'SETTLED',
      isFrozen: true,
      frozenAt: '2026-10-07T12:00:00+07:00',
      candidates: ['2', '7'],
      primaryDigit: '2',
      observedSet: 1470.22,
      liveObservationsCount: 9,
      settlementLastDigit: '9',
      settlementStatus: 'MISS',
    });
    assert.equal(compatFlip.updated, false);
    assert.equal(compatFlip.rejected, true);
    assert.equal(compatFlip.reason, 'CONTRADICTORY_SETTLEMENT_REJECTED');

    assert.equal(db.executedMutations.length, mutationsAfterFirstSettle);
    assert.equal(db.signals.get('set_digit_2026-10-07_AM')!.settlement_status, 'HIT');
    assert.equal(db.signals.get('set_digit_2026-10-07_AM')!.settlement_last_digit, '2');

    // Case B: Frozen signal settled as MISS cannot flip to HIT
    await adapter.storeSetLastDigitSignal({
      date: '2026-10-07',
      session: 'PM',
      status: 'FINAL_LOCKED',
      isFrozen: true,
      frozenAt: '2026-10-07T16:00:00+07:00',
      candidates: ['0', '5'],
      primaryDigit: '0',
      observedSet: 1471.05,
      liveObservationsCount: 11,
    });
    await adapter.recordSetLastDigitSettlement({
      date: '2026-10-07',
      session: 'PM',
      settlementLastDigit: '8',
      settlementStatus: 'MISS',
    });
    const flipToHit = await adapter.recordSetLastDigitSettlement({
      date: '2026-10-07',
      session: 'PM',
      settlementLastDigit: '0',
      settlementStatus: 'HIT',
    });
    assert.equal(flipToHit.updated, false);
    assert.equal(flipToHit.rejected, true);
    assert.equal(flipToHit.reason, 'CONTRADICTORY_SETTLEMENT_REJECTED');
    assert.equal(db.signals.get('set_digit_2026-10-07_PM')!.settlement_status, 'MISS');
    assert.equal(db.signals.get('set_digit_2026-10-07_PM')!.settlement_last_digit, '8');
  });

  it('6. Settlement is rejected for missing or unfrozen signals; SQL WHERE guards block concurrent/direct bypasses', async () => {
    const db = new RealisticSetLastDigitD1Mock();
    const adapter = new D1StorageAdapter(db);

    const missingRes = await adapter.recordSetLastDigitSettlement({
      date: '2026-10-08',
      session: 'AM',
      settlementLastDigit: '3',
      settlementStatus: 'HIT',
    });
    assert.equal(missingRes.updated, false);
    assert.equal(missingRes.rejected, true);
    assert.equal(missingRes.reason, 'SIGNAL_NOT_FOUND');

    // Store unfrozen signal -> settlement attachment must be rejected
    await adapter.storeSetLastDigitSignal({
      date: '2026-10-08',
      session: 'AM',
      status: 'LIVE_ANALYSIS',
      isFrozen: false,
      frozenAt: '2026-10-08T11:30:00+07:00',
      candidates: ['3', '8'],
      primaryDigit: '3',
      observedSet: 1465.38,
      liveObservationsCount: 4,
    });
    const unfrozenSettleRes = await adapter.recordSetLastDigitSettlement({
      date: '2026-10-08',
      session: 'AM',
      settlementLastDigit: '3',
      settlementStatus: 'HIT',
    });
    assert.equal(unfrozenSettleRes.updated, false);
    assert.equal(unfrozenSettleRes.rejected, true);
    assert.equal(unfrozenSettleRes.reason, 'SIGNAL_NOT_FROZEN');

    // Lock the signal, settle it once, then test raw SQL guards directly against RealisticSetLastDigitD1Mock
    await adapter.storeSetLastDigitSignal({
      date: '2026-10-08',
      session: 'AM',
      status: 'FINAL_LOCKED',
      isFrozen: true,
      frozenAt: '2026-10-08T12:00:00+07:00',
      candidates: ['3', '8'],
      primaryDigit: '3',
      observedSet: 1465.38,
      liveObservationsCount: 4,
    });

    // Direct SQL guard test: INSERT ON CONFLICT DO NOTHING must make 0 changes
    const directInsert = await db
      .prepare(`
        INSERT INTO set_last_digit_signals (
          id, date, session, signal_version, status, is_frozen, frozen_at,
          candidates_json, primary_digit, observed_set, live_observations_count,
          settlement_last_digit, settlement_status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO NOTHING
      `)
      .bind(
        'set_digit_2026-10-08_AM',
        '2026-10-08',
        'AM',
        'SET_LAST_DIGIT_V1',
        'FINAL_LOCKED',
        0,
        '2026-10-08T12:05:00+07:00',
        '["9"]',
        '9',
        9999,
        99,
        null,
        null,
        'now',
        'now'
      )
      .run();
    assert.equal(directInsert.meta.changes, 0);

    // Direct SQL guard test: UPDATE ... WHERE id = ? AND is_frozen = 0 must make 0 changes
    const directUnfrozenUpdate = await db
      .prepare(`UPDATE set_last_digit_signals SET candidates_json = ? WHERE id = ? AND is_frozen = 0`)
      .bind('["9"]', 'set_digit_2026-10-08_AM')
      .run();
    assert.equal(directUnfrozenUpdate.meta.changes, 0);

    await adapter.recordSetLastDigitSettlement({
      date: '2026-10-08',
      session: 'AM',
      settlementLastDigit: '3',
      settlementStatus: 'HIT',
    });

    // Direct SQL guard test: Settlement UPDATE with unset guard must make 0 changes after settled
    const directSecondSettle = await db
      .prepare(`
        UPDATE set_last_digit_signals
        SET status = 'SETTLED',
            settlement_last_digit = ?,
            settlement_status = ?,
            updated_at = ?
        WHERE id = ?
          AND is_frozen = 1
          AND (settlement_status IS NULL OR settlement_status = '')
          AND (settlement_last_digit IS NULL OR settlement_last_digit = '')
          AND status != 'SETTLED'
      `)
      .bind('9', 'MISS', 'now', 'set_digit_2026-10-08_AM')
      .run();
    assert.equal(directSecondSettle.meta.changes, 0);
    assert.equal(db.signals.get('set_digit_2026-10-08_AM')!.candidates_json, '["3","8"]');
    assert.equal(db.signals.get('set_digit_2026-10-08_AM')!.settlement_status, 'HIT');
  });

  it('7. ServerSideSetLastDigitCoordinator uses settlement-only path and preserves frozen/settled records across re-runs', async () => {
    const db = new RealisticSetLastDigitD1Mock();
    const adapter = new D1StorageAdapter(db);
    const targetDate = '2026-10-09'; // Friday

    // Seed pre-lock live observation
    db.liveObservations.push({
      id: `live_${targetDate}_AM_11:45:00`,
      date: targetDate,
      time: '11:45:00',
      session: 'AM',
      set_numeric: 1460.22,
      value_numeric: 42000,
      timestamp: `${targetDate}T11:45:00+07:00`,
    });

    // 1) Freeze at lock (12:00:00 BKK)
    const lockRes = await ServerSideSetLastDigitCoordinator.coordinateSession(adapter, 'AM', {
      targetDate,
      simulatedClock: `${targetDate}T12:00:00+07:00`,
    });
    assert.equal(lockRes.status, 'FINAL_LOCKED');
    assert.equal(lockRes.isLocked, true);
    assert.ok(lockRes.candidates.length >= 1 && lockRes.candidates.length <= 3);

    const frozenRowBeforeSettle = { ...db.signals.get(`set_digit_${targetDate}_AM`)! };
    assert.equal(frozenRowBeforeSettle.is_frozen, 1);

    // 2) Settlement arrives matching primary digit -> HIT via settlement-only SQL
    const matchingDigit = lockRes.primaryDigit;
    db.verifiedRecords.push({
      id: `${targetDate}_AM`,
      date: targetDate,
      time: '12:01:00',
      session: 'AM',
      is_settlement: 1,
      set_raw: `1,460.2${matchingDigit}`,
      value_raw: '43,000.00',
      set_numeric: Number(`1460.2${matchingDigit}`),
      value_numeric: 43000,
      twod: `${matchingDigit}0`,
      history_id: 'h1',
      verified_at: `${targetDate}T12:01:00Z`,
      provenance: 'OFFICIAL',
    });

    const settleRes = await ServerSideSetLastDigitCoordinator.coordinateSession(adapter, 'AM', {
      targetDate,
      simulatedClock: `${targetDate}T12:02:00+07:00`,
    });
    assert.equal(settleRes.status, 'SETTLED');
    assert.equal(settleRes.settlement?.status, 'HIT');
    assert.equal(settleRes.settlement?.officialSetLastDigit, matchingDigit);

    const lastMutation = db.executedMutations[db.executedMutations.length - 1];
    assert.ok(lastMutation.sql.startsWith("UPDATE set_last_digit_signals SET status = 'SETTLED'"));
    assert.equal(lastMutation.sql.slice(0, lastMutation.sql.indexOf(' WHERE ')).includes('candidates_json'), false);

    const rowAfterSettle = db.signals.get(`set_digit_${targetDate}_AM`)!;
    assert.equal(rowAfterSettle.candidates_json, frozenRowBeforeSettle.candidates_json);
    assert.equal(rowAfterSettle.primary_digit, frozenRowBeforeSettle.primary_digit);
    assert.equal(rowAfterSettle.observed_set, frozenRowBeforeSettle.observed_set);
    assert.equal(rowAfterSettle.live_observations_count, frozenRowBeforeSettle.live_observations_count);

    // 3) Even if settlement record were later altered to a contradictory digit, coordinator issues zero writes and never flips HIT -> MISS
    const nonCandidateDigit = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'].find(
      (d) => !lockRes.candidates.includes(d)
    )!;
    db.verifiedRecords[0].set_raw = `1,460.2${nonCandidateDigit}`;
    db.verifiedRecords[0].set_numeric = Number(`1460.2${nonCandidateDigit}`);

    const mutationsBeforeRerun = db.executedMutations.length;
    const rerunRes = await ServerSideSetLastDigitCoordinator.coordinateSession(adapter, 'AM', {
      targetDate,
      simulatedClock: `${targetDate}T12:10:00+07:00`,
    });
    assert.equal(db.executedMutations.length, mutationsBeforeRerun, 'Settled signal must trigger zero D1 mutations on subsequent runs');
    assert.equal(rerunRes.status, 'SETTLED');
    assert.equal(rerunRes.settlement?.status, 'HIT');
    assert.equal(rerunRes.settlement?.officialSetLastDigit, matchingDigit);
  });

  it('8. Concurrent settlement race (Promise.all): only one settlement succeeds and the losing request cannot overwrite it (mock-level SQL WHERE semantics)', async () => {
    // Note: RealisticSetLastDigitD1Mock models single-threaded JS microtask interleaving
    // against SQLite WHERE guards; true distributed D1/SQLite transaction contention
    // requires live D1 verification.
    const db = new RealisticSetLastDigitD1Mock();
    const adapter = new D1StorageAdapter(db);
    const targetDate = '2026-10-12';

    await adapter.storeSetLastDigitSignal({
      date: targetDate,
      session: 'AM',
      status: 'FINAL_LOCKED',
      isFrozen: true,
      frozenAt: `${targetDate}T12:00:00+07:00`,
      candidates: ['2', '7'],
      primaryDigit: '2',
      observedSet: 1472.27,
      liveObservationsCount: 11,
    });
    const mutationsBeforeRace = db.executedMutations.length;

    // 8a. Two competing settlement writes interleaved concurrently on D1StorageAdapter
    const [resA, resB] = await Promise.all([
      adapter.recordSetLastDigitSettlement({
        date: targetDate,
        session: 'AM',
        settlementLastDigit: '2',
        settlementStatus: 'HIT',
      }),
      adapter.recordSetLastDigitSettlement({
        date: targetDate,
        session: 'AM',
        settlementLastDigit: '9',
        settlementStatus: 'MISS',
      }),
    ]);

    const winners = [resA, resB].filter((r) => r.updated && !r.rejected);
    const losers = [resA, resB].filter((r) => !r.updated && r.rejected);
    assert.equal(winners.length, 1, 'Exactly one concurrent settlement request must succeed');
    assert.equal(losers.length, 1, 'Competing concurrent settlement request must be rejected');
    assert.equal(losers[0].reason, 'SETTLEMENT_UPDATE_GUARD_BLOCKED');

    const raceMutations = db.executedMutations.slice(mutationsBeforeRace);
    const successfulWrites = raceMutations.filter((m) => m.changes === 1);
    const blockedWrites = raceMutations.filter((m) => m.changes === 0);
    assert.equal(successfulWrites.length, 1);
    assert.equal(blockedWrites.length, 1);

    const rowAfterDirectRace = db.signals.get(`set_digit_${targetDate}_AM`)!;
    assert.equal(rowAfterDirectRace.status, 'SETTLED');
    assert.equal(rowAfterDirectRace.settlement_last_digit, '2');
    assert.equal(rowAfterDirectRace.settlement_status, 'HIT');
    assert.equal(rowAfterDirectRace.candidates_json, '["2","7"]');
    assert.equal(rowAfterDirectRace.primary_digit, '2');

    // 8b. Two competing ServerSideSetLastDigitCoordinator.coordinateSession calls on an unsettled PM frozen row
    await adapter.storeSetLastDigitSignal({
      date: targetDate,
      session: 'PM',
      status: 'FINAL_LOCKED',
      isFrozen: true,
      frozenAt: `${targetDate}T16:00:00+07:00`,
      candidates: ['4', '9'],
      primaryDigit: '4',
      observedSet: 1473.49,
      liveObservationsCount: 13,
    });
    db.verifiedRecords.push({
      id: `${targetDate}_PM`,
      date: targetDate,
      time: '16:30:00',
      session: 'PM',
      is_settlement: 1,
      set_raw: '1,473.94',
      value_raw: '46,000.00',
      set_numeric: 1473.94,
      value_numeric: 46000,
      twod: '94',
      history_id: 'h_race_pm',
      verified_at: `${targetDate}T16:30:00Z`,
      provenance: 'OFFICIAL',
    });

    const mutationsBeforeCoordRace = db.executedMutations.length;
    const [coordA, coordB] = await Promise.all([
      ServerSideSetLastDigitCoordinator.coordinateSession(adapter, 'PM', {
        targetDate,
        simulatedClock: `${targetDate}T16:31:00+07:00`,
      }),
      ServerSideSetLastDigitCoordinator.coordinateSession(adapter, 'PM', {
        targetDate,
        simulatedClock: `${targetDate}T16:31:05+07:00`,
      }),
    ]);

    const coordMutations = db.executedMutations.slice(mutationsBeforeCoordRace);
    assert.equal(
      coordMutations.filter((m) => m.changes === 1).length,
      1,
      'Coordinator race must produce exactly one D1 settlement write'
    );
    assert.equal(coordA.status, 'SETTLED');
    assert.equal(coordB.status, 'SETTLED');
    assert.deepEqual(coordA.settlement, { officialSetLastDigit: '4', status: 'HIT' });
    assert.deepEqual(coordB.settlement, { officialSetLastDigit: '4', status: 'HIT' });

    const pmRow = db.signals.get(`set_digit_${targetDate}_PM`)!;
    assert.equal(pmRow.settlement_last_digit, '4');
    assert.equal(pmRow.settlement_status, 'HIT');
    assert.equal(pmRow.candidates_json, '["4","9"]');
  });
});
