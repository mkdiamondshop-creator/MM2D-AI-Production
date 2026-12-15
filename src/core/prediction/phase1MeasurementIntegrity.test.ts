import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Mm2dV3PredictionEngine } from './mm2dV3PredictionEngine';
import { Top10HitMissTracker } from './top10HitMissTracker';
import { SetLastDigitObservationTracker } from './setLastDigitObservationTracker';
import { SetLastDigitSignalV1 } from './setLastDigitSignalV1';
import { ServerSideSetLastDigitCoordinator } from './serverSideSetLastDigitCoordinator';
import { Top10HitMissCard } from '../../components/Top10HitMissCard';
import { SetLastDigitSignalView } from '../../components/SetLastDigitSignalView';
import { D1Database, D1SetLastDigitRecord, D1StorageAdapter, D1V2PredictionRecord } from '../storage/d1StorageAdapter';
import { D1ApiStorageAdapter, DatasetStorageManager } from '../storage/storageAbstraction';
import { MarketSession, VerifiedMarketRecord } from '../../types/market';

function makeSettlement(
  date: string,
  session: MarketSession,
  setNumeric: number,
  valueNumeric: number,
  twod: string
): VerifiedMarketRecord {
  return {
    id: `${date}_${session}`,
    date,
    time: session === 'AM' ? '12:01:00' : '16:30:00',
    session,
    isSettlement: true,
    setRaw: setNumeric.toFixed(2),
    valueRaw: valueNumeric.toFixed(2),
    setNumeric,
    valueNumeric,
    twod,
    historyId: `h_${date}_${session}`,
    verifiedAt: `${date}T${session === 'AM' ? '12:01:00' : '16:30:00'}Z`,
    mathematicalCheck: {
      setLastDigit: twod[0],
      valueLastDigitBeforeDecimal: twod[1],
      derived2D: twod,
      isMathematicallyConsistent: true,
    },
  };
}

class MinimalCoordinatorMockD1 implements D1Database {
  public async batch<T = unknown>(statements: unknown[]): Promise<Array<{ results: T[]; success: boolean; meta: Record<string, unknown> }>> {
    return statements.map(() => ({ results: [], success: true, meta: {} }));
  }

  public async exec(): Promise<{ results: unknown[]; success: boolean; meta: Record<string, unknown> }> {
    return { results: [], success: true, meta: {} };
  }

  public prepare(query: string) {
    const stmt = {
      bind() {
        return stmt;
      },
      async first<T = unknown>(): Promise<T | null> {
        return null;
      },
      async all<T = unknown>(): Promise<{ results: T[]; success: boolean; meta: Record<string, unknown> }> {
        if (query.includes('FROM verified_market_records')) {
          return {
            results: [
              {
                id: '2026-10-14_AM',
                date: '2026-10-14',
                time: '12:01:00',
                session: 'AM',
                is_settlement: 1,
                set_raw: '1,450.12',
                value_raw: '45,123.00',
                set_numeric: 1450.12,
                value_numeric: 45123.0,
                twod: '23',
                history_id: 'h1',
                verified_at: '2026-10-14T12:01:00Z',
                provenance: 'OFFICIAL',
              },
            ] as unknown as T[],
            success: true,
            meta: {},
          };
        }
        return { results: [], success: true, meta: {} };
      },
      async run(): Promise<{ success: boolean; meta: Record<string, unknown> }> {
        throw new Error(`Unexpected write query in zero-live-tick coordinator test: ${query}`);
      },
    };
    return stmt;
  }
}

describe('Phase 1: Measurement & Data Integrity Regression Suite', () => {
  it('1. Mm2dV3PredictionEngine selects chronologically latest prior settlement from both DESC and ASC record arrays', () => {
    const ascRecords: VerifiedMarketRecord[] = [
      makeSettlement('2026-10-01', 'AM', 1400.12, 40001.0, '21'),
      makeSettlement('2026-10-01', 'PM', 1405.34, 41002.0, '42'),
      makeSettlement('2026-10-02', 'AM', 1450.56, 45003.0, '63'),
      makeSettlement('2026-10-02', 'PM', 1495.78, 49004.0, '84'),
    ];
    const descRecords = [...ascRecords].reverse();
    const liveTicks = [{ time: '11:45:00', set: 1496.12, value: 49005.0 }];

    const outAsc = Mm2dV3PredictionEngine.predict({
      targetDate: '2026-10-05',
      session: 'AM',
      historicalRecords: ascRecords,
      liveObservations: liveTicks,
      isLocked: true,
    });

    const outDesc = Mm2dV3PredictionEngine.predict({
      targetDate: '2026-10-05',
      session: 'AM',
      historicalRecords: descRecords,
      liveObservations: liveTicks,
      isLocked: true,
    });

    assert.ok(outAsc.setTrajectoryFeatures !== null);
    assert.ok(outDesc.setTrajectoryFeatures !== null);
    assert.ok(outAsc.valTrajectoryFeatures !== null);
    assert.ok(outDesc.valTrajectoryFeatures !== null);

    // Must measure distance against 2026-10-02 PM (1495.78), NOT 2026-10-01 AM (1400.12)
    assert.ok(
      Math.abs((outDesc.setTrajectoryFeatures!.previousSettlementDistance ?? -1) - (1496.12 - 1495.78)) < 1e-6,
      'DESC input must still measure SET distance from latest prior settlement (2026-10-02 PM)'
    );
    assert.ok(
      Math.abs((outDesc.valTrajectoryFeatures!.previousSettlementDistance ?? -1) - (49005.0 - 49004.0)) < 1e-6,
      'DESC input must still measure Value distance from latest prior settlement (2026-10-02 PM)'
    );
    assert.deepEqual(outDesc.probabilities, outAsc.probabilities);
    assert.deepEqual(outDesc.top10, outAsc.top10);
  });

  it('2. Top10HitMissTracker enforces frozen-only ingestion and rejects unfrozen, early, refining, or missing freeze status', () => {
    const tracker = new Top10HitMissTracker('TEST_PHASE1_FROZEN_ONLY', false);
    const settlements: VerifiedMarketRecord[] = [
      makeSettlement('2026-10-01', 'AM', 1450.12, 40001.0, '12'),
      makeSettlement('2026-10-01', 'PM', 1451.34, 41002.0, '34'),
      makeSettlement('2026-10-02', 'AM', 1452.56, 42003.0, '56'),
      makeSettlement('2026-10-02', 'PM', 1453.78, 43004.0, '78'),
    ];

    const summary = tracker.syncFromExistingData(
      [
        // Valid frozen -> HIT
        { date: '2026-10-01', session: 'AM', top10: ['12', '99'], isFrozen: true, status: 'OFFICIAL_RESULT_AVAILABLE', modelVersion: 'AUTO_WEIGHTED_V2' },
        // Valid normalized numeric isFrozen=1 -> MISS
        { date: '2026-10-01', session: 'PM', top10: ['00', '11'], isFrozen: 1, status: 'LOCKED', modelVersion: 'AUTO_WEIGHTED_V2' },
        // Rejected: missing isFrozen
        { date: '2026-10-02', session: 'AM', top10: ['56', '10'] },
        // Rejected: explicitly unfrozen
        { date: '2026-10-02', session: 'PM', top10: ['78', '20'], isFrozen: false, status: 'REFINING' },
      ],
      settlements,
      { authoritativeSync: true, d1Available: true, isCompleteDataset: true }
    );

    assert.equal(summary.am.hitCount, 1);
    assert.equal(summary.am.total, 1);
    assert.equal(summary.am.ratioText, 'HIT 1/1');

    assert.equal(summary.pm.hitCount, 0);
    assert.equal(summary.pm.total, 1);
    assert.equal(summary.pm.ratioText, 'HIT 0/1');

    assert.equal(summary.overall.hitCount, 1);
    assert.equal(summary.overall.total, 2);
    assert.equal(summary.overall.ratioText, 'HIT 1/2');

    const day2 = summary.tradingDays.find((d) => d.date === '2026-10-02');
    assert.ok(day2);
    assert.equal(day2.am?.status, 'NOT_EVALUABLE');
    assert.equal(day2.am?.officialTwod, '56');
    assert.equal(day2.pm?.status, 'NOT_EVALUABLE');
    assert.equal(day2.pm?.officialTwod, '78');
  });

  it('3. SetLastDigitObservationTracker gives D1 frozen signals precedence and replaces stale local cache entries', () => {
    const tracker = new SetLastDigitObservationTracker('TEST_PHASE1_D1_PRECEDENCE', false);
    const settlements: VerifiedMarketRecord[] = [
      makeSettlement('2026-10-01', 'AM', 1450.23, 40001.0, '31'), // SET last digit: '3'
      makeSettlement('2026-10-01', 'PM', 1451.89, 41002.0, '92'), // SET last digit: '9'
    ];

    // Pre-populate stale local cache entries (e.g. AM wrong MISS ['0'], PM unbacked fabricated ['9'])
    tracker.recordSession('2026-10-01', 'AM', ['0'], settlements[0]);
    tracker.recordSession('2026-10-01', 'PM', ['9'], settlements[1]);
    assert.equal(tracker.getSummary().am.hitCount, 0);
    assert.equal(tracker.getSummary().pm.hitCount, 1);

    // Authoritative D1 frozen signal arrives:
    // - AM has genuine frozen signal ['3', '8'] with liveObservationsCount: 15 -> must REPLACE stale AM MISS with HIT
    // - PM is missing from D1 -> stale PM entry must be purged and marked NOT_EVALUABLE
    const updated = tracker.syncFromFrozenSignals(
      [
        {
          date: '2026-10-01',
          session: 'AM',
          candidates: ['3', '8'],
          isFrozen: true,
          status: 'SETTLED',
          liveObservationsCount: 15,
        },
      ],
      settlements,
      { authoritativeSync: true, d1Available: true, isCompleteDataset: true }
    );

    assert.equal(updated.am.hitCount, 1);
    assert.equal(updated.am.total, 1);
    assert.equal(updated.am.ratioText, 'AM HIT: 1/1');
    assert.equal(updated.pm.hitCount, 0);
    assert.equal(updated.pm.total, 0);
    assert.equal(updated.pm.ratioText, 'PM HIT: 0/0');
    assert.equal(updated.overall.total, 1);
    assert.equal(updated.overall.ratioText, 'TOTAL HIT: 1/1');
    assert.equal(updated.notEvaluableRecords.length, 1);
    assert.equal(updated.notEvaluableRecords[0].id, '2026-10-01_PM');
    assert.equal(updated.notEvaluableRecords[0].status, 'NOT_EVALUABLE');
  });

  it('4. Direct SetLastDigitSignalV1 retains original hasCompletedHistoricalSettlement bypass while Coordinator & Tracker reject zero-live-tick persistence/evaluation', async () => {
    const settlements: VerifiedMarketRecord[] = [
      makeSettlement('2026-10-14', 'AM', 1450.12, 45123.0, '23'),
    ];

    // A1) Direct SetLastDigitSignalV1 on active session WITHOUT settlement & 0 live ticks -> WAITING_FOR_LIVE_SET
    const openNoSettlement = SetLastDigitSignalV1.predict({
      targetDate: '2026-10-15',
      session: 'AM',
      historicalRecords: settlements,
      liveObservations: [],
      currentTime: '2026-10-15T11:30:00+07:00',
    });
    assert.equal(openNoSettlement.candidates.length, 0);
    assert.equal(openNoSettlement.status, 'WAITING_FOR_LIVE_SET');

    // A2) Direct SetLastDigitSignalV1 WITH completed historical settlement in history retains original bypass behavior
    const historicalBypassV1 = SetLastDigitSignalV1.predict({
      targetDate: '2026-10-14',
      session: 'AM',
      historicalRecords: settlements,
      liveObservations: [],
      currentTime: '2026-10-14T12:30:00+07:00',
    });
    assert.equal(historicalBypassV1.status, 'FINAL_SIGNAL');
    assert.ok(historicalBypassV1.candidates.length >= 1 && historicalBypassV1.candidates.length <= 3);
    assert.equal(historicalBypassV1.antiLeakageAudit.zeroOfficialSettlementUsed, true);

    // B) ServerSideSetLastDigitCoordinator refuses to generate/store a 0-live-tick signal after lock
    const mockD1 = new D1StorageAdapter(new MinimalCoordinatorMockD1());
    const coordRes = await ServerSideSetLastDigitCoordinator.coordinateSession(mockD1, 'AM', {
      targetDate: '2026-10-14',
      simulatedClock: '2026-10-14T12:30:00+07:00',
      overrideMarketGate: true,
    });
    assert.equal(coordRes.candidates.length, 0);
    assert.equal(coordRes.liveObservationCount, 0);

    // C) SetLastDigitObservationTracker rejects zero-live-tick D1 signal rows and settlement backfill
    const tracker = new SetLastDigitObservationTracker('TEST_PHASE1_NO_ZERO_BACKFILL', false);
    tracker.syncFromFrozenSignals(
      [
        {
          date: '2026-10-14',
          session: 'AM',
          candidates: ['2', '7'],
          isFrozen: true,
          status: 'FINAL_LOCKED',
          liveObservationsCount: 0,
        },
      ],
      settlements,
      { authoritativeSync: true, d1Available: true, isCompleteDataset: true }
    );
    const summary = tracker.getSummary();
    assert.equal(summary.overall.total, 0);
    assert.equal(summary.notEvaluableRecords.length, 1);
    assert.equal(summary.notEvaluableRecords[0].status, 'NOT_EVALUABLE');
  });

  it('5. Rolling HIT/MISS denominators exclude NOT_EVALUABLE and handle zero evaluated sessions safely without NaN', () => {
    const tracker = new Top10HitMissTracker('TEST_PHASE1_ZERO_EVAL', false);
    const settlements = [makeSettlement('2026-10-05', 'AM', 1450.11, 40000.0, '10')];

    const summary = tracker.syncFromExistingData([], settlements, { authoritativeSync: true });
    assert.equal(summary.am.hitCount, 0);
    assert.equal(summary.am.total, 0);
    assert.equal(summary.am.ratioText, 'HIT 0/0');
    assert.equal(summary.pm.total, 0);
    assert.equal(summary.pm.ratioText, 'HIT 0/0');
    assert.equal(summary.overall.total, 0);
    assert.equal(summary.overall.ratioText, 'HIT 0/0');

    const html = renderToStaticMarkup(React.createElement(Top10HitMissCard, { summary }));
    assert.equal(html.includes('NaN'), false, 'Top10HitMissCard must never render NaN on zero evaluated sessions');
    assert.equal(html.includes('Infinity'), false, 'Top10HitMissCard must never render Infinity');
    assert.ok(html.includes('HIT 0/0'));
    assert.ok(html.includes('NOT EVALUABLE'));
    assert.equal(html.includes('>MISS<'), false, 'Missing prediction must never render as MISS');
  });

  it('6. SetLastDigitSignalView source and server rendering never show synthetic V1 probabilities or hardcoded HIGH confidence', () => {
    const viewPath = path.join(process.cwd(), 'src/components/SetLastDigitSignalView.tsx');
    const source = fs.readFileSync(viewPath, 'utf8');

    // Verify synthetic V1 formulas and hardcoded 'HIGH' confidence were removed
    assert.equal(source.includes('Math.max(0.2, (candidates.length - idx)'), false);
    assert.equal(source.includes('candidates.includes(String(i)) ? 0.25 : 0.1'), false);
    assert.equal(source.includes("confidenceLevel: 'HIGH'"), false);
    assert.ok(source.includes('Probability unavailable'));
    assert.ok(!source.includes('AM HIT: {observationSummary.am.hitCount}/5'));
    assert.ok(!source.includes('PM HIT: {observationSummary.pm.hitCount}/5'));
    assert.ok(!source.includes('TOTAL HIT: {observationSummary.overall.hitCount}/10'));
    assert.ok(source.includes('observationSummary.am.ratioText'));
    assert.ok(source.includes('observationSummary.pm.ratioText'));
    assert.ok(source.includes('observationSummary.overall.ratioText'));
    assert.ok(source.includes('NOT EVALUABLE'));

    // Also render SetLastDigitSignalView at a settled/holiday/trading instant to verify clean SSR render without NaN
    const html = renderToStaticMarkup(
      React.createElement(SetLastDigitSignalView, {
        records: [makeSettlement('2026-10-02', 'AM', 1450.72, 45000.0, '25')],
        onBack: () => {},
        currentTime: '2026-10-02T12:30:00+07:00',
      })
    );
    assert.equal(html.includes('NaN'), false);
    assert.equal(html.includes('HIGH Confidence'), false);
  });

  it('7. DatasetStorageManager authoritative query helpers distinguish D1 unconfigured, network failure, empty, partial, and complete results', async () => {
    const samplePred = (date: string): D1V2PredictionRecord => ({
      id: `pred_${date}_AM`,
      date,
      session: 'AM',
      modelVersion: 'AUTO_WEIGHTED_V2',
      status: 'OFFICIAL_RESULT_AVAILABLE',
      isFrozen: 1,
      frozenAt: `${date}T12:00:00+07:00`,
      top1: '12',
      top5Json: '["12"]',
      top10Json: '["12","34"]',
      candidatesJson: '[]',
      probabilitiesJson: '[]',
      engineWeightsJson: '{}',
      observedSet: 1450.12,
      observedValue: 40000,
      liveObservationsCount: 10,
      liveSnapshotJson: '[]',
      integrityHash: 'h',
      settlementComparisonJson: null,
      createdAt: `${date}T12:00:00Z`,
      updatedAt: `${date}T12:00:00Z`,
    });

    const sampleSignal = (date: string): D1SetLastDigitRecord => ({
      id: `sig_${date}_AM`,
      date,
      session: 'AM',
      signalVersion: 'SET_LAST_DIGIT_V1',
      status: 'SETTLED',
      isFrozen: 1,
      frozenAt: `${date}T12:00:00+07:00`,
      candidatesJson: '["2","7"]',
      primaryDigit: '2',
      observedSet: 1450.12,
      liveObservationsCount: 10,
      settlementLastDigit: '2',
      settlementStatus: 'HIT',
      createdAt: `${date}T12:00:00Z`,
      updatedAt: `${date}T12:00:00Z`,
    });

    // 1. Unconfigured D1
    const unconfiguredStorage = new DatasetStorageManager(new D1ApiStorageAdapter(''));
    const unconfPred = await unconfiguredStorage.queryV2PredictionsAuthoritative({ limit: 50 });
    const unconfSig = await unconfiguredStorage.querySetLastDigitSignalsAuthoritative({ limit: 20 });
    assert.equal(unconfPred.fromD1, false);
    assert.equal(unconfPred.isCompleteForScope, false);
    assert.equal(unconfSig.fromD1, false);
    assert.equal(unconfSig.isCompleteForScope, false);

    // 2. Network failure
    class FailingD1Adapter extends D1ApiStorageAdapter {
      constructor() {
        super('https://example.invalid');
      }
      public override async queryV2Predictions(): Promise<D1V2PredictionRecord[]> {
        throw new Error('Network unreachable');
      }
      public override async querySetLastDigitSignals(): Promise<D1SetLastDigitRecord[]> {
        throw new Error('HTTP 503');
      }
    }
    const failingStorage = new DatasetStorageManager(new FailingD1Adapter());
    const failPred = await failingStorage.queryV2PredictionsAuthoritative({ limit: 50 });
    const failSig = await failingStorage.querySetLastDigitSignalsAuthoritative({ limit: 20 });
    assert.equal(failPred.fromD1, false);
    assert.equal(failPred.isCompleteForScope, false);
    assert.equal(failSig.fromD1, false);
    assert.equal(failSig.isCompleteForScope, false);

    // 3. Empty D1 result -> fromD1 true, isCompleteForScope false
    class EmptyD1Adapter extends D1ApiStorageAdapter {
      constructor() {
        super('https://example.invalid');
      }
      public override async queryV2Predictions(): Promise<D1V2PredictionRecord[]> {
        return [];
      }
      public override async querySetLastDigitSignals(): Promise<D1SetLastDigitRecord[]> {
        return [];
      }
    }
    const emptyStorage = new DatasetStorageManager(new EmptyD1Adapter());
    const emptyPred = await emptyStorage.queryV2PredictionsAuthoritative({ limit: 50 });
    const emptySig = await emptyStorage.querySetLastDigitSignalsAuthoritative({ limit: 20 });
    assert.equal(emptyPred.fromD1, true);
    assert.equal(emptyPred.isCompleteForScope, false);
    assert.equal(emptySig.fromD1, true);
    assert.equal(emptySig.isCompleteForScope, false);

    // 4. Truncated 20-row limit result -> fromD1 true, isCompleteForScope false
    class Limited20D1Adapter extends D1ApiStorageAdapter {
      constructor() {
        super('https://example.invalid');
      }
      public override async queryV2Predictions(): Promise<D1V2PredictionRecord[]> {
        return Array.from({ length: 20 }, (_, i) => samplePred(`2026-10-${String(i + 1).padStart(2, '0')}`));
      }
      public override async querySetLastDigitSignals(): Promise<D1SetLastDigitRecord[]> {
        return Array.from({ length: 20 }, (_, i) => sampleSignal(`2026-10-${String(i + 1).padStart(2, '0')}`));
      }
    }
    const limitedStorage = new DatasetStorageManager(new Limited20D1Adapter());
    const limSig = await limitedStorage.querySetLastDigitSignalsAuthoritative({ limit: 20 });
    assert.equal(limSig.fromD1, true);
    assert.equal(limSig.isCompleteForScope, false);

    // 5. Complete non-truncated D1 result
    class CompleteD1Adapter extends D1ApiStorageAdapter {
      constructor() {
        super('https://example.invalid');
      }
      public override async queryV2Predictions(): Promise<D1V2PredictionRecord[]> {
        return [samplePred('2026-10-16')];
      }
      public override async querySetLastDigitSignals(): Promise<D1SetLastDigitRecord[]> {
        return [sampleSignal('2026-10-16')];
      }
    }
    const completeStorage = new DatasetStorageManager(new CompleteD1Adapter());
    const compPred = await completeStorage.queryV2PredictionsAuthoritative({ limit: 50 });
    const compSig = await completeStorage.querySetLastDigitSignalsAuthoritative({ limit: 20 });
    assert.equal(compPred.fromD1, true);
    assert.equal(compPred.isCompleteForScope, true);
    assert.equal(compSig.fromD1, true);
    assert.equal(compSig.isCompleteForScope, true);
  });

  it('8. Existing localStorage tracker records are preserved on D1 unconfigured/failure/empty/partial cases and updated only by valid frozen D1 entries', () => {
    const storeMap = new Map<string, string>();
    const prevWindow = (globalThis as unknown as { window?: unknown }).window;
    let removeItemCalled = false;

    const mockLocalStorage = {
      getItem: (k: string) => storeMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storeMap.set(k, v);
      },
      removeItem: (k: string) => {
        removeItemCalled = true;
        storeMap.delete(k);
      },
      clear: () => {
        removeItemCalled = true;
        storeMap.clear();
      },
    };
    (globalThis as unknown as { window: unknown }).window = { localStorage: mockLocalStorage };

    try {
      const top10Key = 'TEST_SAFE_TOP10_LOCAL_V1';
      const setDigitKey = 'TEST_SAFE_SETDIGIT_LOCAL_V1';

      const settlements: VerifiedMarketRecord[] = [
        makeSettlement('2026-10-01', 'AM', 1450.23, 40001.0, '31'), // SET last digit '3', 2D '31'
        makeSettlement('2026-10-02', 'AM', 1451.45, 41002.0, '52'), // SET last digit '5', 2D '52'
        makeSettlement('2026-10-05', 'AM', 1452.67, 42003.0, '73'), // SET last digit '7', 2D '73'
      ];

      // Pre-seed genuine localStorage records (including stale 2026-10-05 AM that D1 can overwrite)
      const top10Tracker = new Top10HitMissTracker(top10Key, true);
      top10Tracker.recordSession('2026-10-01', 'AM', ['31', '99'], '31'); // HIT
      top10Tracker.recordSession('2026-10-05', 'AM', ['00', '11'], '73'); // stale MISS

      const setTracker = new SetLastDigitObservationTracker(setDigitKey, true);
      setTracker.recordSession('2026-10-01', 'AM', ['3'], settlements[0]); // HIT
      setTracker.recordSession('2026-10-05', 'AM', ['0'], settlements[2]); // stale MISS

      assert.equal(JSON.parse(storeMap.get(top10Key)!).length, 2);
      assert.equal(JSON.parse(storeMap.get(setDigitKey)!).length, 2);

      // Case A: D1 unconfigured / network failed (authoritativeSync: false, d1Available: false)
      top10Tracker.syncFromExistingData([], settlements, {
        authoritativeSync: false,
        d1Available: false,
        isCompleteDataset: false,
      });
      setTracker.syncFromFrozenSignals([], settlements, {
        authoritativeSync: false,
        d1Available: false,
        isCompleteDataset: false,
      });
      assert.equal(JSON.parse(storeMap.get(top10Key)!).length, 2);
      assert.equal(JSON.parse(storeMap.get(setDigitKey)!).length, 2);

      // Case B: Empty D1 result even if authoritativeSync: true & d1Available: true
      top10Tracker.syncFromExistingData([], settlements, {
        authoritativeSync: true,
        d1Available: true,
        isCompleteDataset: true,
      });
      setTracker.syncFromFrozenSignals([], settlements, {
        authoritativeSync: true,
        d1Available: true,
        isCompleteDataset: true,
      });
      assert.equal(JSON.parse(storeMap.get(top10Key)!).length, 2);
      assert.equal(JSON.parse(storeMap.get(setDigitKey)!).length, 2);

      // Case C: Partial / 20-row limited D1 response updates matching 2026-10-05 AM entry WITHOUT deleting 2026-10-01 AM outside window
      top10Tracker.syncFromExistingData(
        [{ date: '2026-10-05', session: 'AM', top10: ['73', '88'], isFrozen: true, status: 'OFFICIAL_RESULT_AVAILABLE', modelVersion: 'AUTO_WEIGHTED_V2' }],
        settlements,
        {
          authoritativeSync: false,
          d1Available: true,
          isCompleteDataset: false,
          queryLimit: 20,
        }
      );
      setTracker.syncFromFrozenSignals(
        [{ date: '2026-10-05', session: 'AM', candidates: ['7', '2'], isFrozen: true, status: 'SETTLED', liveObservationsCount: 12 }],
        settlements,
        {
          authoritativeSync: false,
          d1Available: true,
          isCompleteDataset: false,
          queryLimit: 20,
        }
      );

      const persistedTop10: Array<{ id: string; status: string }> = JSON.parse(storeMap.get(top10Key)!);
      const persistedSet: Array<{ id: string; status: string }> = JSON.parse(storeMap.get(setDigitKey)!);
      assert.equal(persistedTop10.length, 2, 'Older 2026-10-01 record must stay preserved under partial 20-row query');
      assert.equal(persistedSet.length, 2, 'Older 2026-10-01 record must stay preserved under partial 20-row query');
      assert.equal(persistedTop10.find((r) => r.id === '2026-10-05_AM')?.status, 'HIT');
      assert.equal(persistedSet.find((r) => r.id === '2026-10-05_AM')?.status, 'HIT');

      // Case D: Query limited to 20 rows even with authoritativeSync=true, isCompleteDataset=true cannot delete records older than returned minDate
      top10Tracker.syncFromExistingData(
        [{ date: '2026-10-05', session: 'AM', top10: ['73'], isFrozen: true, status: 'OFFICIAL_RESULT_AVAILABLE', modelVersion: 'AUTO_WEIGHTED_V2' }],
        settlements,
        {
          authoritativeSync: true,
          d1Available: true,
          isCompleteDataset: true,
          queryLimit: 20,
        }
      );
      setTracker.syncFromFrozenSignals(
        [{ date: '2026-10-05', session: 'AM', candidates: ['7'], isFrozen: true, status: 'SETTLED', liveObservationsCount: 12 }],
        settlements,
        {
          authoritativeSync: true,
          d1Available: true,
          isCompleteDataset: true,
          queryLimit: 20,
        }
      );
      assert.equal(JSON.parse(storeMap.get(top10Key)!).length, 2, 'Record before minReturnedDate (2026-10-01 < 2026-10-05) must not be deleted');
      assert.equal(JSON.parse(storeMap.get(setDigitKey)!).length, 2, 'Record before minReturnedDate (2026-10-01 < 2026-10-05) must not be deleted');

      // Re-instantiating from localStorage confirms persistence & no storage key clearing occurred
      const reloadedTop10 = new Top10HitMissTracker(top10Key, true);
      const reloadedSet = new SetLastDigitObservationTracker(setDigitKey, true);
      assert.equal(reloadedTop10.getRecords().length, 2);
      assert.equal(reloadedSet.getRecords().length, 2);
      assert.equal(removeItemCalled, false, 'Neither tracker storage key may ever be cleared during sync');
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as unknown as { window?: unknown }).window;
      } else {
        (globalThis as unknown as { window?: unknown }).window = prevWindow;
      }
    }
  });
});
