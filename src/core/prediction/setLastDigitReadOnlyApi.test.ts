import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import worker, { Env } from '../../worker/index';
import { D1Database, D1PreparedStatement, D1Result, D1StorageAdapter } from '../storage/d1StorageAdapter';
import { D1ApiStorageAdapter } from '../storage/storageAbstraction';
import { ServerSideSetLastDigitCoordinator } from './serverSideSetLastDigitCoordinator';
import { SetLastDigitSignalV1 } from './setLastDigitSignalV1';
import { resolveSetLastDigitViewSignal } from './clientFrozenSnapshotWorkflow';
import { SetLastDigitSignalView } from '../../components/SetLastDigitSignalView';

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
 * Realistic read-auditing D1 mock that tracks every write/DDL attempt
 * across run(), exec(), and batch().
 */
class ReadOnlySignalMockD1 implements D1Database {
  public signals = new Map<string, SetLastDigitRow>();
  public liveObservations: LiveObservationRow[] = [];
  public verifiedRecords: VerifiedRecordRow[] = [];
  public writeQueries: Array<{ sql: string; params: unknown[] }> = [];

  public get writeCount(): number {
    return this.writeQueries.length;
  }

  public resetWriteTracking(): void {
    this.writeQueries = [];
  }

  public async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const out: D1Result<T>[] = [];
    for (const stmt of statements) {
      out.push(await stmt.run<T>());
    }
    return out;
  }

  public async exec(query: string): Promise<D1Result> {
    this.writeQueries.push({ sql: query, params: [] });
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
          let pIdx = 0;
          if (normalizedSql.includes('WHERE id = ?')) {
            const id = String(boundParams[pIdx++]);
            rows = rows.filter((r) => r.id === id);
          } else {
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
        self.writeQueries.push({ sql: normalizedSql, params: [...boundParams] });
        return { success: true, meta: { changes: 0 } };
      },
    };

    return stmt;
  }
}

describe('Phase 1 Stage 2: Strictly Read-Only GET /api/set-last-digit/signal', () => {
  it('1. GET never writes to D1 and never calls predict(), coordinateSession(), or coordinateActiveCycle() across pre-lock, post-lock missing, frozen, and settled states', async () => {
    const db = new ReadOnlySignalMockD1();
    const env: Env = { DB: db };

    // Seed frozen AM signal & settled PM signal for a past trading day (2026-10-09, Friday)
    db.signals.set('set_digit_2026-10-09_AM', {
      id: 'set_digit_2026-10-09_AM',
      date: '2026-10-09',
      session: 'AM',
      signal_version: 'SET_LAST_DIGIT_V1',
      status: 'FINAL_LOCKED',
      is_frozen: 1,
      frozen_at: '2026-10-09T12:00:00+07:00',
      candidates_json: '["2","7"]',
      primary_digit: '2',
      observed_set: 1455.27,
      live_observations_count: 10,
      settlement_last_digit: null,
      settlement_status: null,
      created_at: '2026-10-09T12:00:00Z',
      updated_at: '2026-10-09T12:00:00Z',
    });

    // Seed live observations on another past trading day with NO frozen signal (2026-10-08)
    db.liveObservations.push({
      id: 'live_2026-10-08_AM_11:45:00',
      date: '2026-10-08',
      time: '11:45:00',
      session: 'AM',
      set_numeric: 1460.38,
      value_numeric: 41000,
      timestamp: '2026-10-08T11:45:00+07:00',
    });

    // Seed official settlement on 2026-10-07 AM matching stored SETTLED row
    db.signals.set('set_digit_2026-10-07_AM', {
      id: 'set_digit_2026-10-07_AM',
      date: '2026-10-07',
      session: 'AM',
      signal_version: 'SET_LAST_DIGIT_V1',
      status: 'SETTLED',
      is_frozen: 1,
      frozen_at: '2026-10-07T12:00:00+07:00',
      candidates_json: '["4","9"]',
      primary_digit: '4',
      observed_set: 1461.49,
      live_observations_count: 8,
      settlement_last_digit: '9',
      settlement_status: 'HIT',
      created_at: '2026-10-07T12:00:00Z',
      updated_at: '2026-10-07T12:05:00Z',
    });

    let predictCalls = 0;
    let coordinateSessionCalls = 0;
    let coordinateActiveCycleCalls = 0;
    const origPredict = SetLastDigitSignalV1.predict;
    const origCoordinateSession = ServerSideSetLastDigitCoordinator.coordinateSession;
    const origCoordinateActiveCycle = ServerSideSetLastDigitCoordinator.coordinateActiveCycle;

    SetLastDigitSignalV1.predict = ((...args: Parameters<typeof origPredict>) => {
      predictCalls++;
      return origPredict.apply(SetLastDigitSignalV1, args);
    }) as typeof origPredict;
    ServerSideSetLastDigitCoordinator.coordinateSession = ((
      ...args: Parameters<typeof origCoordinateSession>
    ) => {
      coordinateSessionCalls++;
      return origCoordinateSession.apply(ServerSideSetLastDigitCoordinator, args);
    }) as typeof origCoordinateSession;
    ServerSideSetLastDigitCoordinator.coordinateActiveCycle = ((
      ...args: Parameters<typeof origCoordinateActiveCycle>
    ) => {
      coordinateActiveCycleCalls++;
      return origCoordinateActiveCycle.apply(ServerSideSetLastDigitCoordinator, args);
    }) as typeof origCoordinateActiveCycle;

    try {
      // A) Pre-lock future trading date (Monday 2099-01-05)
      const preLockRes = await worker.fetch(
        new Request('https://worker.local/api/set-last-digit/signal?date=2099-01-05&session=AM'),
        env
      );
      assert.equal(preLockRes.status, 200);
      const preLockJson = (await preLockRes.json()) as Record<string, unknown>;
      assert.equal(preLockJson.status, 'WAITING_FOR_MARKET_OPEN');
      assert.equal(preLockJson.isLocked, false);
      assert.deepEqual(preLockJson.candidates, []);

      // B) Post-lock missing frozen signal despite live ticks present -> NO prediction generated
      const missingRes = await worker.fetch(
        new Request('https://worker.local/api/set-last-digit/signal?date=2026-10-08&session=AM'),
        env
      );
      assert.equal(missingRes.status, 200);
      const missingJson = (await missingRes.json()) as Record<string, unknown>;
      assert.equal(missingJson.status, 'WAITING_FOR_MARKET_OPEN');
      assert.equal(missingJson.isLocked, true);
      assert.deepEqual(missingJson.candidates, []);
      assert.equal(missingJson.candidateCount, 0);
      assert.equal(db.signals.has('set_digit_2026-10-08_AM'), false);

      // C) Post-lock existing frozen signal returned unchanged
      const frozenRes = await worker.fetch(
        new Request('https://worker.local/api/set-last-digit/signal?date=2026-10-09&session=AM'),
        env
      );
      assert.equal(frozenRes.status, 200);
      const frozenJson = (await frozenRes.json()) as Record<string, unknown>;
      assert.equal(frozenJson.status, 'FINAL_LOCKED');
      assert.equal(frozenJson.isLocked, true);
      assert.deepEqual(frozenJson.candidates, ['2', '7']);
      assert.equal(frozenJson.primaryDigit, '2');

      // D) Stored SETTLED signal displayed without mutation
      const settledRes = await worker.fetch(
        new Request('https://worker.local/api/set-last-digit/signal?date=2026-10-07&session=AM'),
        env
      );
      assert.equal(settledRes.status, 200);
      const settledJson = (await settledRes.json()) as Record<string, any>;
      assert.equal(settledJson.status, 'SETTLED');
      assert.deepEqual(settledJson.candidates, ['4', '9']);
      assert.deepEqual(settledJson.settlement, {
        officialSetLastDigit: '9',
        status: 'HIT',
      });

      // E) Active cycle GET without explicit session
      const cycleRes = await worker.fetch(
        new Request('https://worker.local/api/set-last-digit/signal?date=2026-10-09'),
        env
      );
      assert.equal(cycleRes.status, 200);
      const cycleJson = (await cycleRes.json()) as Record<string, any>;
      assert.equal(cycleJson.success, true);
      assert.equal(cycleJson.date, '2026-10-09');
      assert.deepEqual(cycleJson.amResult.candidates, ['2', '7']);
      assert.deepEqual(cycleJson.pmResult.candidates, []);

      assert.equal(db.writeCount, 0, 'GET /api/set-last-digit/signal must cause zero D1 writes');
      assert.equal(predictCalls, 0, 'GET /api/set-last-digit/signal must never call SetLastDigitSignalV1.predict()');
      assert.equal(coordinateSessionCalls, 0, 'GET must never call coordinateSession()');
      assert.equal(coordinateActiveCycleCalls, 0, 'GET must never call coordinateActiveCycle()');
    } finally {
      SetLastDigitSignalV1.predict = origPredict;
      ServerSideSetLastDigitCoordinator.coordinateSession = origCoordinateSession;
      ServerSideSetLastDigitCoordinator.coordinateActiveCycle = origCoordinateActiveCycle;
    }
  });

  it('2. Frozen FINAL_LOCKED signal with settlement in verified_market_records displays SETTLED without writing to D1', async () => {
    const db = new ReadOnlySignalMockD1();
    const env: Env = { DB: db };

    db.signals.set('set_digit_2026-10-09_PM', {
      id: 'set_digit_2026-10-09_PM',
      date: '2026-10-09',
      session: 'PM',
      signal_version: 'SET_LAST_DIGIT_V1',
      status: 'FINAL_LOCKED',
      is_frozen: 1,
      frozen_at: '2026-10-09T16:00:00+07:00',
      candidates_json: '["1","6"]',
      primary_digit: '1',
      observed_set: 1458.16,
      live_observations_count: 14,
      settlement_last_digit: null,
      settlement_status: null,
      created_at: '2026-10-09T16:00:00Z',
      updated_at: '2026-10-09T16:00:00Z',
    });

    db.verifiedRecords.push({
      id: '2026-10-09_PM',
      date: '2026-10-09',
      time: '16:30:00',
      session: 'PM',
      is_settlement: 1,
      set_raw: '1,458.61',
      value_raw: '45,000.00',
      set_numeric: 1458.61,
      value_numeric: 45000,
      twod: '10',
      history_id: 'h_pm',
      verified_at: '2026-10-09T16:30:00Z',
      provenance: 'OFFICIAL',
    });

    const res = await worker.fetch(
      new Request('https://worker.local/api/set-last-digit/signal?date=2026-10-09&session=PM'),
      env
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as Record<string, any>;
    assert.equal(json.status, 'SETTLED');
    assert.deepEqual(json.candidates, ['1', '6']);
    assert.deepEqual(json.settlement, { officialSetLastDigit: '1', status: 'HIT' });
    assert.equal(db.writeCount, 0);
    // Stored D1 row itself remains unmutated because GET must never write settlement data
    assert.equal(db.signals.get('set_digit_2026-10-09_PM')!.status, 'FINAL_LOCKED');
    assert.equal(db.signals.get('set_digit_2026-10-09_PM')!.settlement_status, null);
  });

  it('3. Pre-lock live analysis keeps candidates strictly hidden (even if a frozen row exists pre-lock) with zero D1 writes', async () => {
    const db = new ReadOnlySignalMockD1();
    const adapter = new D1StorageAdapter(db);
    const targetDate = '2026-10-09'; // Friday

    db.liveObservations.push({
      id: `live_${targetDate}_AM_10:45:00`,
      date: targetDate,
      time: '10:45:00',
      session: 'AM',
      set_numeric: 1452.34,
      value_numeric: 35000,
      timestamp: `${targetDate}T10:45:00+07:00`,
    });

    // Even if an anomalous row existed pre-lock, candidates must NEVER leak before lock time (12:00 BKK)
    db.signals.set(`set_digit_${targetDate}_AM`, {
      id: `set_digit_${targetDate}_AM`,
      date: targetDate,
      session: 'AM',
      signal_version: 'SET_LAST_DIGIT_V1',
      status: 'FINAL_LOCKED',
      is_frozen: 1,
      frozen_at: `${targetDate}T12:00:00+07:00`,
      candidates_json: '["3","4"]',
      primary_digit: '3',
      observed_set: 1452.34,
      live_observations_count: 1,
      settlement_last_digit: null,
      settlement_status: null,
      created_at: `${targetDate}T11:00:00Z`,
      updated_at: `${targetDate}T11:00:00Z`,
    });

    const preOpen = await ServerSideSetLastDigitCoordinator.getReadOnlySessionSignal(adapter, 'AM', {
      targetDate,
      referenceClock: `${targetDate}T09:30:00+07:00`,
    });
    assert.equal(preOpen.status, 'WAITING_FOR_MARKET_OPEN');
    assert.equal(preOpen.isLocked, false);
    assert.deepEqual(preOpen.candidates, []);

    const duringLive = await ServerSideSetLastDigitCoordinator.getReadOnlySessionSignal(adapter, 'AM', {
      targetDate,
      referenceClock: `${targetDate}T11:30:00+07:00`,
    });
    assert.equal(duringLive.status, 'LIVE_ANALYSIS');
    assert.equal(duringLive.isLocked, false);
    assert.deepEqual(duringLive.candidates, []);
    assert.equal(duringLive.candidateCount, 0);
    assert.equal(duringLive.primaryDigit, '');
    assert.equal(duringLive.liveSetObserved, 1452.34);
    assert.equal(duringLive.liveObservationCount, 1);

    const afterLock = await ServerSideSetLastDigitCoordinator.getReadOnlySessionSignal(adapter, 'AM', {
      targetDate,
      referenceClock: `${targetDate}T12:00:00+07:00`,
    });
    assert.equal(afterLock.status, 'FINAL_LOCKED');
    assert.equal(afterLock.isLocked, true);
    assert.deepEqual(afterLock.candidates, ['3', '4']);
    assert.equal(db.writeCount, 0);
  });

  it('4. Override/mutation parameters (forceLock, overrideGate, force, clock, simulatedClock, overrideMarketGate) and invalid date/session return HTTP 400', async () => {
    const db = new ReadOnlySignalMockD1();
    const env: Env = { DB: db };

    const badUrls = [
      'https://worker.local/api/set-last-digit/signal?date=2026-10-09&session=AM&forceLock=true',
      'https://worker.local/api/set-last-digit/signal?date=2026-10-09&session=AM&forceLock=false',
      'https://worker.local/api/set-last-digit/signal?date=2026-10-09&session=AM&overrideGate=true',
      'https://worker.local/api/set-last-digit/signal?date=2026-10-09&session=AM&force=true',
      'https://worker.local/api/set-last-digit/signal?date=2026-10-09&session=AM&clock=2026-10-09T12:05:00+07:00',
      'https://worker.local/api/set-last-digit/signal?date=2026-10-09&session=AM&simulatedClock=2026-10-09T12:05:00+07:00',
      'https://worker.local/api/set-last-digit/signal?date=2026-10-09&session=AM&overrideMarketGate=true',
      'https://worker.local/api/set-last-digit/signal?date=10-09-2026&session=AM',
      'https://worker.local/api/set-last-digit/signal?date=2026-10-09&session=MIDDAY',
    ];

    for (const url of badUrls) {
      const res = await worker.fetch(new Request(url, { method: 'GET' }), env);
      assert.equal(res.status, 400, `Expected HTTP 400 for ${url}`);
      const json = (await res.json()) as Record<string, unknown>;
      assert.equal(json.success, false);
    }

    assert.equal(db.writeCount, 0);
  });

  it('5. Unsupported HTTP methods (POST, PUT, DELETE, PATCH) return HTTP 405 with Allow header', async () => {
    const db = new ReadOnlySignalMockD1();
    const env: Env = { DB: db };

    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const res = await worker.fetch(
        new Request('https://worker.local/api/set-last-digit/signal?date=2026-10-09&session=AM', {
          method,
        }),
        env
      );
      assert.equal(res.status, 405, `Expected HTTP 405 for method ${method}`);
      assert.equal(res.headers.get('Allow'), 'GET, OPTIONS');
      const json = (await res.json()) as Record<string, unknown>;
      assert.equal(json.success, false);
    }

    assert.equal(db.writeCount, 0);
  });

  it('6. Normal UI response compatibility and D1ApiStorageAdapter client fetch (zero clock param) are preserved', async () => {
    const db = new ReadOnlySignalMockD1();
    const env: Env = { DB: db };

    db.signals.set('set_digit_2026-10-09_AM', {
      id: 'set_digit_2026-10-09_AM',
      date: '2026-10-09',
      session: 'AM',
      signal_version: 'SET_LAST_DIGIT_V1',
      status: 'FINAL_LOCKED',
      is_frozen: 1,
      frozen_at: '2026-10-09T12:00:00+07:00',
      candidates_json: '["2","7"]',
      primary_digit: '2',
      observed_set: 1455.27,
      live_observations_count: 10,
      settlement_last_digit: null,
      settlement_status: null,
      created_at: '2026-10-09T12:00:00Z',
      updated_at: '2026-10-09T12:00:00Z',
    });

    // Verify D1ApiStorageAdapter sends clean GET query with only date & session (no clock param)
    let capturedUrl = '';
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      capturedUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const pathOnly = capturedUrl.replace('https://worker.local', '');
      return worker.fetch(new Request(`https://worker.local${pathOnly}`, { method: 'GET' }), env);
    }) as typeof globalThis.fetch;

    try {
      const apiAdapter = new D1ApiStorageAdapter('https://worker.local');
      const fetched = await apiAdapter.fetchSetLastDigitSignal({
        date: '2026-10-09',
        session: 'AM',
      });

      assert.equal(capturedUrl, 'https://worker.local/api/set-last-digit/signal?date=2026-10-09&session=AM');
      assert.equal(capturedUrl.includes('clock'), false);
      assert.ok(fetched);
      assert.equal(fetched!.status, 'FINAL_LOCKED');
      assert.deepEqual(fetched!.candidates, ['2', '7']);

      // Feed fetched payload into SetLastDigitSignalView workflow helper
      const viewState = resolveSetLastDigitViewSignal({
        targetDate: '2026-10-09',
        eligibleSession: 'AM',
        lockTimeString: '12:00:00',
        serverSignal: fetched,
        currentTime: '2026-10-09T12:05:00+07:00',
        liveObservations: [],
        records: [],
      });
      assert.ok(viewState);
      assert.equal(viewState!.isLocked, true);
      assert.equal(viewState!.candidateCount, 2);
      assert.deepEqual(
        viewState!.candidates.map((c) => c.digit),
        ['2', '7']
      );

      // Verify SetLastDigitSignalView renders cleanly
      const html = renderToStaticMarkup(
        React.createElement(SetLastDigitSignalView, {
          records: [],
          onBack: () => {},
          currentTime: '2026-10-09T12:05:00+07:00',
        })
      );
      assert.ok(html.includes('SET Last Digit Signal'));
      assert.equal(db.writeCount, 0);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
