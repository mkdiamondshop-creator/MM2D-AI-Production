import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TimezoneContract } from '../market/timezoneUtils';
import { LiveObservationBuffer } from '../market/liveObservationBuffer';
import { SetLastDigitSignalV1 } from './setLastDigitSignalV1';
import { LockEngine } from './lockEngine';
import { executeLiveCollectionCycle, Env } from '../../worker/index';
import { D1Database } from '../storage/d1StorageAdapter';
import { ThaiStock2dSource } from '../market/thaistock2dSource';
import { VerifiedMarketRecord } from '../../types/market';

/**
 * In-memory Mock D1 Database for isolated unit testing
 */
class MockD1Database implements D1Database {
  public rows: Array<{
    id: string;
    date: string;
    session: string;
    time: string;
    set_numeric: number;
    value_numeric: number;
    timestamp: string;
  }> = [];

  prepare(query: string) {
    const self = this;
    let boundParams: any[] = [];
    const stmt = {
      bind(...params: any[]) {
        boundParams = params;
        return stmt;
      },
      async first<T = unknown>(_colName?: string): Promise<T | null> {
        return null;
      },
      async all<T = unknown>(): Promise<{ results: T[]; success: boolean; meta: any }> {
        return { results: self.rows as unknown as T[], success: true, meta: {} };
      },
      async run<T = unknown>(): Promise<{ success: boolean; meta: any }> {
        if (query.includes('INSERT INTO live_observations')) {
          const [id, date, time, session, set_numeric, value_numeric, timestamp] = boundParams;
          const exists = self.rows.find((r) => r.id === id);
          if (exists) {
            return { success: true, meta: { changes: 0 } };
          }
          self.rows.push({ id, date, session, time, set_numeric, value_numeric, timestamp });
          return { success: true, meta: { changes: 1 } };
        }
        return { success: true, meta: { changes: 0 } };
      },
    };
    return stmt as any;
  }

  async batch<T = unknown>(statements: any[]): Promise<any[]> {
    return statements.map(() => ({ success: true, meta: { changes: 1 } }));
  }

  async exec(query: string): Promise<any> {
    return { success: true, meta: {} };
  }
}

const createMockHistoricalRecords = (): VerifiedMarketRecord[] => {
  const list: VerifiedMarketRecord[] = [];
  for (let i = 1; i <= 20; i++) {
    const d = '2026-09-' + String(i).padStart(2, '0');
    const sDigit = i % 10;
    const vDigit = (i * 2) % 10;
    list.push({
      id: `rec_${d}_AM`,
      date: d,
      time: '12:01:00',
      session: 'AM',
      isSettlement: true,
      setRaw: `1,520.${sDigit}0`,
      valueRaw: `35,00${vDigit}.00`,
      setNumeric: 1520 + sDigit * 0.1,
      valueNumeric: 35000 + vDigit,
      twod: `${sDigit}${vDigit}`,
      historyId: `h_${d}_AM`,
      verifiedAt: `${d}T12:01:00Z`,
      mathematicalCheck: {
        setLastDigit: String(sDigit),
        valueLastDigitBeforeDecimal: String(vDigit),
        derived2D: `${sDigit}${vDigit}`,
        isMathematicallyConsistent: true,
      },
    });
  }
  return list;
};

describe('MM2D V3 Step 74: Live SET Observation Intake Verification', () => {
  const targetDate = '2026-10-15';

  it('1. A valid Myanmar-time provider timestamp converts to the correct Bangkok instant', () => {
    // ThaiStock2D provider emits "YYYY-MM-DD HH:mm:ss" in Myanmar Time (UTC+6:30)
    // Wall clock 11:26:55 Myanmar = 11:56:55 Bangkok (UTC+7)
    const myanmarIso = `${targetDate}T11:26:55+06:30`;
    const bkk = TimezoneContract.toBangkok(myanmarIso);

    assert.equal(bkk.dateStr, targetDate);
    assert.equal(bkk.timeStr, '11:56:55');
    assert.equal(bkk.hours, 11);
    assert.equal(bkk.minutes, 56);
    assert.equal(bkk.seconds, 55);
    assert.equal(bkk.isoString, `${targetDate}T11:56:55+07:00`);
  });

  it('2. Valid live observations are accepted instead of falsely rejected as 30 minutes stale', () => {
    const buffer = new LiveObservationBuffer();
    // Observation timestamp represents 11:56:55 Bangkok time
    const tickTime = '11:56:55';
    const tickTimestamp = `${targetDate}T11:56:55+07:00`;
    // Current Bangkok clock is 11:58:00 (2 minutes after tick)
    const currentClock = `${targetDate}T11:58:00+07:00`;

    const validation = buffer.validateObservation(
      {
        date: targetDate,
        time: tickTime,
        set: 1566.74,
        value: 32221.79,
        timestamp: tickTimestamp,
        session: 'AM',
      },
      currentClock
    );

    assert.equal(validation.isValid, true, `Expected valid observation but got: ${validation.reason}`);
    assert.ok(validation.sanitizedObservation);
    assert.equal(validation.sanitizedObservation?.set, 1566.74);
    assert.equal(validation.sanitizedObservation?.time, '11:56:55');
  });

  it('3. Multiple distinct eligible ticks increase the buffer count correctly', () => {
    const buffer = new LiveObservationBuffer();

    const added1 = buffer.addObservation(
      { date: targetDate, time: '10:15:00', set: 1560.1, value: 20000, timestamp: `${targetDate}T10:15:00+07:00` },
      `${targetDate}T10:15:30+07:00`
    );
    const added2 = buffer.addObservation(
      { date: targetDate, time: '10:45:00', set: 1562.3, value: 24000, timestamp: `${targetDate}T10:45:00+07:00` },
      `${targetDate}T10:45:30+07:00`
    );
    const added3 = buffer.addObservation(
      { date: targetDate, time: '11:20:00', set: 1564.5, value: 28000, timestamp: `${targetDate}T11:20:00+07:00` },
      `${targetDate}T11:20:30+07:00`
    );
    const added4 = buffer.addObservation(
      { date: targetDate, time: '11:56:55', set: 1566.74, value: 32221.79, timestamp: `${targetDate}T11:56:55+07:00` },
      `${targetDate}T11:57:30+07:00`
    );

    assert.equal(added1, true);
    assert.equal(added2, true);
    assert.equal(added3, true);
    assert.equal(added4, true);

    const observations = buffer.getObservations('AM', targetDate);
    assert.equal(observations.length, 4, 'Buffer must hold exactly 4 distinct observations');
    assert.equal(observations[0].time, '10:15:00');
    assert.equal(observations[3].time, '11:56:55');
  });

  it('4. Duplicate ticks do not inflate the count', () => {
    const buffer = new LiveObservationBuffer();
    const currentClock = `${targetDate}T11:57:30+07:00`;

    buffer.addObservation(
      { date: targetDate, time: '11:56:55', set: 1566.74, value: 32221.79, timestamp: `${targetDate}T11:56:55+07:00` },
      currentClock
    );
    // Identical tick re-ingested
    const dupAdded = buffer.addObservation(
      { date: targetDate, time: '11:56:55', set: 1566.74, value: 32221.79, timestamp: `${targetDate}T11:56:55+07:00` },
      currentClock
    );

    assert.equal(dupAdded, false, 'Duplicate observation must return false');
    const observations = buffer.getObservations('AM', targetDate);
    assert.equal(observations.length, 1, 'Duplicate must not inflate observation count');
  });

  it('5. The displayed count is zero when the buffer is empty', () => {
    const buffer = new LiveObservationBuffer();
    const observations = buffer.getObservations('AM', targetDate);
    assert.equal(observations.length, 0, 'Empty buffer must return 0 observations');

    // When no observations exist, signal engine reports 0 observations
    const pred = SetLastDigitSignalV1.predict({
      targetDate,
      session: 'AM',
      historicalRecords: createMockHistoricalRecords(),
      liveObservations: [],
      currentTime: new Date(`${targetDate}T12:00:00+07:00`),
    });

    assert.equal(pred.liveObservationCount, 0, 'Signal prediction must report 0 when buffer is empty');
    assert.equal(pred.liveSetObserved, null, 'No live SET observed when buffer is empty');
  });

  it('6. The signal engine receives the accepted eligible observations', () => {
    const buffer = new LiveObservationBuffer();

    buffer.addObservation(
      { date: targetDate, time: '10:15:00', set: 1560.1, value: 20000, timestamp: `${targetDate}T10:15:00+07:00` },
      `${targetDate}T10:15:30+07:00`
    );
    buffer.addObservation(
      { date: targetDate, time: '11:56:55', set: 1566.74, value: 32221.79, timestamp: `${targetDate}T11:56:55+07:00` },
      `${targetDate}T11:57:30+07:00`
    );

    const eligible = buffer.getObservations('AM', targetDate);
    assert.equal(eligible.length, 2);

    const pred = SetLastDigitSignalV1.predict({
      targetDate,
      session: 'AM',
      historicalRecords: createMockHistoricalRecords(),
      liveObservations: eligible,
      currentTime: new Date(`${targetDate}T12:00:00+07:00`),
    });

    assert.equal(pred.liveObservationCount, 2, 'Signal engine must analyze both eligible observations');
    assert.equal(pred.liveSetObserved, 1566.74, 'Latest SET observed must match last pre-lock observation');
  });

  it('7. AM and PM observations remain isolated', () => {
    const buffer = new LiveObservationBuffer();

    buffer.addObservation(
      { date: targetDate, time: '10:30:00', set: 1560.0, value: 20000, session: 'AM' },
      `${targetDate}T10:31:00+07:00`
    );
    buffer.addObservation(
      { date: targetDate, time: '14:30:00', set: 1570.0, value: 35000, session: 'PM' },
      `${targetDate}T14:31:00+07:00`
    );

    const amObs = buffer.getObservations('AM', targetDate);
    const pmObs = buffer.getObservations('PM', targetDate);

    assert.equal(amObs.length, 1);
    assert.equal(amObs[0].time, '10:30:00');
    assert.equal(amObs[0].session, 'AM');

    assert.equal(pmObs.length, 1);
    assert.equal(pmObs[0].time, '14:30:00');
    assert.equal(pmObs[0].session, 'PM');
  });

  it('8. Post-lock ticks cannot change locked results', () => {
    const buffer = new LiveObservationBuffer();
    const preLockClock = `${targetDate}T11:55:00+07:00`;

    buffer.addObservation(
      { date: targetDate, time: '11:50:00', set: 1565.4, value: 30000 },
      preLockClock
    );

    const initialPred = SetLastDigitSignalV1.predict({
      targetDate,
      session: 'AM',
      historicalRecords: createMockHistoricalRecords(),
      liveObservations: buffer.getObservations('AM', targetDate),
      currentTime: new Date(`${targetDate}T12:00:00+07:00`),
    });

    // Attempt to add a post-lock tick (12:05:00 Bangkok time for AM session)
    const postLockAdded = buffer.addObservation(
      { date: targetDate, time: '12:05:00', set: 1568.9, value: 35000, session: 'AM' },
      `${targetDate}T12:05:01+07:00`
    );

    assert.equal(postLockAdded, false, 'Post-lock tick must be rejected by buffer');

    // Run prediction after lock cutoff
    const postLockPred = SetLastDigitSignalV1.predict({
      targetDate,
      session: 'AM',
      historicalRecords: createMockHistoricalRecords(),
      liveObservations: buffer.getObservations('AM', targetDate),
      currentTime: new Date(`${targetDate}T12:05:00+07:00`),
    });

    assert.deepEqual(initialPred.candidates, postLockPred.candidates, 'Locked candidates must remain immutable');
    assert.equal(LockEngine.isSessionLocked(targetDate, 'AM', new Date(`${targetDate}T12:00:00+07:00`)), true);
  });

  it('9. Invalid and genuinely stale observations remain rejected', () => {
    const buffer = new LiveObservationBuffer();
    const nowBkk = `${targetDate}T11:00:00+07:00`;

    // Genuinely stale observation (> 15 minutes old: 10:20:00 when now is 11:00:00 = 40 min stale)
    const staleRes = buffer.validateObservation(
      { date: targetDate, time: '10:20:00', set: 1560.0, value: 20000, timestamp: `${targetDate}T10:20:00+07:00` },
      nowBkk
    );
    assert.equal(staleRes.isValid, false);
    assert.ok(staleRes.reason?.includes('stale'));

    // Placeholder SET (0.00 or '--')
    const placeholderRes = buffer.validateObservation(
      { date: targetDate, time: '10:55:00', set: '0.00', value: 20000 },
      nowBkk
    );
    assert.equal(placeholderRes.isValid, false);

    // Before market open (< 10:00:00)
    const preMarketRes = buffer.validateObservation(
      { date: targetDate, time: '09:45:00', set: 1560.0, value: 20000 },
      nowBkk
    );
    assert.equal(preMarketRes.isValid, false);
  });

  it('10. Worker parsing handles the full provider timestamp format correctly', async () => {
    const mockDb = new MockD1Database();
    const env = { DB: mockDb };

    // Custom source delivering a snapshot that reflects ThaiStock2D upstream payload format
    // With converted Bangkok timestamp from Myanmar Time 11:26:55 -> 11:56:55
    const customSource = {
      sourceType: 'THAISTOCK_2D_PRIMARY',
      sourceName: 'Mock ThaiStock2D',
      isConfigured: () => true,
      async fetchLiveSnapshot(dateStr?: string) {
        return {
          success: true,
          status: 'AVAILABLE' as const,
          snapshot: {
            source: 'THAISTOCK_2D_PRIMARY' as const,
            sourceName: 'Mock ThaiStock2D',
            date: dateStr || targetDate,
            time: '11:56:55',
            timestamp: `${dateStr || targetDate}T11:56:55+07:00`,
            setNumeric: 1566.74,
            valueNumeric: 32221.79,
            setRaw: '1,566.74',
            valueRaw: '32,221.79',
            isCheckpoint1100: false,
            isCheckpoint1500: false,
            provenance: 'TEST_PROVIDER',
            quality: 'OFFICIAL_VERIFIED' as const,
            latencyMs: 120,
          },
          totalLatencyMs: 120,
          sourceAttempts: [],
        };
      },
    } as unknown as ThaiStock2dSource;

    const result = await executeLiveCollectionCycle(env as Env, {
      targetDate,
      targetTime: '11:58:00',
      overrideMarketGate: true,
      customSource,
      simulatedClock: `${targetDate}T11:58:00+07:00`,
    });

    assert.equal(result.success, true);
    assert.equal(result.inserted, true);
    assert.equal(mockDb.rows.length, 1);
    assert.equal(mockDb.rows[0].date, targetDate);
    assert.equal(mockDb.rows[0].time, '11:56:55');
    assert.equal(mockDb.rows[0].set_numeric, 1566.74);
    assert.equal(mockDb.rows[0].value_numeric, 32221.79);
    assert.equal(mockDb.rows[0].timestamp, `${targetDate}T11:56:55+07:00`);
  });
});
