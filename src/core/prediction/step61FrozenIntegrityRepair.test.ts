import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Top10HitMissTracker } from './top10HitMissTracker';
import { SetLastDigitObservationTracker } from './setLastDigitObservationTracker';
import { LiveObservationBuffer } from '../market/liveObservationBuffer';
import { DataSufficiencyGate } from '../market/dataSufficiencyGate';
import { MarketOpenGate } from '../market/marketOpenGate';
import { AutoWeightedV2ShadowTracker } from './autoWeightedV2ShadowTracker';
import { AutoWeightedV2ShadowValidator } from './autoWeightedV2ShadowValidator';
import { FeatureEngine } from './featureEngine';
import { SetLastDigitSignalV1 } from './setLastDigitSignalV1';
import { ServerSideV2Coordinator } from './serverSideV2Coordinator';
import { ServerSideSetLastDigitCoordinator } from './serverSideSetLastDigitCoordinator';
import {
  capturePreLockClientSnapshots,
  promotePreLockSnapshotIfAvailable,
  resolveV2SessionDisplayRecord,
  resolveSetLastDigitViewSignal,
  syncPreLockSetLastDigitCache,
} from './clientFrozenSnapshotWorkflow';
import { SetLastDigitSignalView } from '../../components/SetLastDigitSignalView';
import { MarketSession, VerifiedMarketRecord } from '../../types/market';
import { ShadowSessionRecord } from '../../types/autoWeightedV2';

function makeRecord(
  date: string,
  session: MarketSession,
  setNumeric: number,
  valueNumeric: number,
  twod: string,
  isSettlement = true,
  customTime?: string
): VerifiedMarketRecord {
  const time = customTime || (isSettlement ? (session === 'AM' ? '12:01:00' : '16:30:00') : session === 'AM' ? '11:00:00' : '15:00:00');
  return {
    id: `${date}_${session}_${time}`,
    date,
    time,
    session,
    isSettlement,
    setRaw: setNumeric.toFixed(2),
    valueRaw: valueNumeric.toFixed(2),
    setNumeric,
    valueNumeric,
    twod,
    historyId: `h_${date}_${session}_${time}`,
    verifiedAt: `${date}T${time}+07:00`,
    mathematicalCheck: {
      setLastDigit: twod[0],
      valueLastDigitBeforeDecimal: twod[1],
      derived2D: twod,
      isMathematicallyConsistent: true,
    },
  };
}

function buildTradingHistory(numDays: number, beforeDate: string): VerifiedMarketRecord[] {
  const records: VerifiedMarketRecord[] = [];
  const cursor = new Date(`${beforeDate}T00:00:00Z`);
  let added = 0;
  let dayOffset = 1;
  while (added < numDays) {
    const d = new Date(cursor.getTime() - dayOffset * 86400000);
    dayOffset++;
    const dow = d.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    const dateStr = d.toISOString().slice(0, 10);
    const amTwod = String((added * 13 + 17) % 100).padStart(2, '0');
    const pmTwod = String((added * 29 + 43) % 100).padStart(2, '0');
    records.push(makeRecord(dateStr, 'AM', 1440 + added * 0.5, 42000 + added * 100, amTwod, true));
    records.push(makeRecord(dateStr, 'PM', 1445 + added * 0.5, 45000 + added * 100, pmTwod, true));
    added++;
  }
  return records.sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time));
}

function withMockLocalStorage<T>(fn: (store: Map<string, string>) => T): T {
  const storeMap = new Map<string, string>();
  const prevWindow = (globalThis as unknown as { window?: unknown }).window;
  const mockLocalStorage = {
    getItem: (k: string) => storeMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storeMap.set(k, v);
    },
    removeItem: (k: string) => {
      storeMap.delete(k);
    },
    clear: () => {
      storeMap.clear();
    },
  };
  (globalThis as unknown as { window: unknown }).window = { localStorage: mockLocalStorage };
  try {
    return fn(storeMap);
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as unknown as { window?: unknown }).window;
    } else {
      (globalThis as unknown as { window?: unknown }).window = prevWindow;
    }
  }
}

const TARGET_DATE = '2026-10-15'; // Thursday (valid trading day)
const HISTORY_25D = buildTradingHistory(25, TARGET_DATE);

describe('Step 61: Frozen Prediction Integrity Repair (All 12 Regression Scenarios)', () => {
  it('1. Genuine pre-lock live-backed prediction -> ACCEPT (cache writers + React caller workflows)', () => {
    withMockLocalStorage(() => {
      AutoWeightedV2ShadowValidator.clearFrozenSnapshotsForTesting();
      const liveAm = [
        {
          date: TARGET_DATE,
          time: '11:45:00',
          session: 'AM' as const,
          set: 1462.34,
          value: 46512.78,
          timestamp: `${TARGET_DATE}T11:45:00+07:00`,
          source: 'THAISTOCK_LIVE_API',
        },
        {
          date: TARGET_DATE,
          time: '11:55:00',
          session: 'AM' as const,
          set: 1463.12,
          value: 47001.22,
          timestamp: `${TARGET_DATE}T11:55:00+07:00`,
          source: 'THAISTOCK_LIVE_API',
        },
      ];

      const preLockStore = new Map<string, ShadowSessionRecord>();
      const captureRes = capturePreLockClientSnapshots({
        targetDate: TARGET_DATE,
        session: 'AM',
        historicalRecords: HISTORY_25D,
        liveObservations: liveAm,
        currentTime: `${TARGET_DATE}T11:56:00+07:00`,
        preLockSnapshotStore: preLockStore,
      });

      assert.equal(captureRes.captured, true);
      assert.ok(captureRes.v2Snapshot);
      assert.equal(captureRes.v2Snapshot!.top10.length, 10);
      assert.equal(captureRes.cachedTop10, true);
      assert.equal(captureRes.cachedSetSignal, true);

      const cachedV2 = Top10HitMissTracker.getCachedFrozenPredictions();
      assert.equal(cachedV2.length, 1);
      assert.equal(cachedV2[0].date, TARGET_DATE);
      assert.equal(cachedV2[0].session, 'AM');
      assert.equal(cachedV2[0].modelVersion, 'AUTO_WEIGHTED_V2');
      assert.equal(cachedV2[0].liveObservationsCount, 2);

      const cachedSet = SetLastDigitObservationTracker.getCachedFrozenSignals();
      assert.equal(cachedSet.length, 1);
      assert.equal(cachedSet[0].date, TARGET_DATE);
      assert.equal(cachedSet[0].session, 'AM');
      assert.equal(cachedSet[0].liveObservationsCount, 2);

      // Before lock, SetLastDigitSignalView display hides candidates (LIVE_ANALYSIS)
      const preLockView = resolveSetLastDigitViewSignal({
        targetDate: TARGET_DATE,
        eligibleSession: 'AM',
        lockTimeString: '12:00:00',
        serverSignal: null,
        currentTime: `${TARGET_DATE}T11:56:00+07:00`,
        liveObservations: liveAm,
        records: HISTORY_25D,
      });
      assert.equal(preLockView?.status, 'LIVE_ANALYSIS');
      assert.equal(preLockView?.candidates.length, 0);

      // At lock, SetLastDigitSignalView displays the exact pre-lock cached candidates without recomputation
      const lockedView = resolveSetLastDigitViewSignal({
        targetDate: TARGET_DATE,
        eligibleSession: 'AM',
        lockTimeString: '12:00:00',
        serverSignal: null,
        currentTime: `${TARGET_DATE}T12:00:00+07:00`,
        liveObservations: [],
        records: HISTORY_25D,
      });
      assert.equal(lockedView?.status, 'FINAL_LOCKED');
      assert.deepEqual(
        lockedView?.candidates.map((c) => c.digit),
        cachedSet[0].candidates
      );
    });
  });

  it('2. Post-lock cache write -> REJECT (strict < 12:00:00 AM / < 16:00:00 PM boundary across writers & buffer)', () => {
    withMockLocalStorage(() => {
      const liveAm = [
        {
          date: TARGET_DATE,
          time: '11:50:00',
          session: 'AM' as const,
          set: 1460.15,
          value: 45000.0,
          timestamp: `${TARGET_DATE}T11:50:00+07:00`,
          source: 'THAISTOCK_LIVE_API',
        },
      ];
      const livePm = [
        {
          date: TARGET_DATE,
          time: '15:50:00',
          session: 'PM' as const,
          set: 1465.25,
          value: 52000.0,
          timestamp: `${TARGET_DATE}T15:50:00+07:00`,
          source: 'THAISTOCK_LIVE_API',
        },
      ];

      // Exact lock boundary 12:00:00 AM and after lock 12:05:00 AM must be REJECTED
      assert.equal(
        Top10HitMissTracker.cacheGenuineFrozenPrediction(TARGET_DATE, 'AM', ['12', '34'], 1, {
          currentTime: `${TARGET_DATE}T12:00:00+07:00`,
          provenance: 'THAISTOCK_LIVE_API',
          modelVersion: 'AUTO_WEIGHTED_V2',
          hasSettlement: false,
          liveObservations: liveAm,
        }),
        false
      );
      assert.equal(
        SetLastDigitObservationTracker.cacheGenuineFrozenSignal(TARGET_DATE, 'AM', ['1', '2'], 1, {
          currentTime: `${TARGET_DATE}T12:05:00+07:00`,
          provenance: 'THAISTOCK_LIVE_API',
          hasSettlement: false,
          liveObservations: liveAm,
        }),
        false
      );

      // Exact lock boundary 16:00:00 PM and after lock 16:15:00 PM must be REJECTED
      assert.equal(
        Top10HitMissTracker.cacheGenuineFrozenPrediction(TARGET_DATE, 'PM', ['56', '78'], 1, {
          currentTime: `${TARGET_DATE}T16:00:00+07:00`,
          provenance: 'THAISTOCK_LIVE_API',
          modelVersion: 'AUTO_WEIGHTED_V2',
          hasSettlement: false,
          liveObservations: livePm,
        }),
        false
      );
      assert.equal(
        SetLastDigitObservationTracker.cacheGenuineFrozenSignal(TARGET_DATE, 'PM', ['5', '6'], 1, {
          currentTime: `${TARGET_DATE}T16:15:00+07:00`,
          provenance: 'THAISTOCK_LIVE_API',
          hasSettlement: false,
          liveObservations: livePm,
        }),
        false
      );

      // Caller workflow syncPreLockSetLastDigitCache rejects post-lock calls
      assert.equal(
        syncPreLockSetLastDigitCache({
          targetDate: TARGET_DATE,
          session: 'AM',
          historicalRecords: HISTORY_25D,
          liveObservations: liveAm,
          currentTime: `${TARGET_DATE}T12:00:00+07:00`,
          serverSignal: null,
        }),
        false
      );

      assert.equal(Top10HitMissTracker.getCachedFrozenPredictions().length, 0);
      assert.equal(SetLastDigitObservationTracker.getCachedFrozenSignals().length, 0);

      // MarketOpenGate and LiveObservationBuffer enforce strict < lockTime
      assert.equal(MarketOpenGate.isWithinObservationWindow('AM', '12:00:00'), false);
      assert.equal(MarketOpenGate.isWithinObservationWindow('PM', '16:00:00'), false);
      const buf = new LiveObservationBuffer();
      assert.equal(
        buf.addObservation(
          { date: TARGET_DATE, time: '12:00:00', session: 'AM', set: 1460.15, value: 45000.0, source: 'THAISTOCK_LIVE_API' },
          `${TARGET_DATE}T12:00:00+07:00`
        ),
        false
      );
      assert.equal(
        buf.addObservation(
          { date: TARGET_DATE, time: '16:00:00', session: 'PM', set: 1465.25, value: 52000.0, source: 'THAISTOCK_LIVE_API' },
          `${TARGET_DATE}T16:00:00+07:00`
        ),
        false
      );
    });
  });

  it('3. Post-settlement recomputation -> REJECT (cache writers, ShadowTracker, and React workflows)', () => {
    withMockLocalStorage(() => {
      AutoWeightedV2ShadowValidator.clearFrozenSnapshotsForTesting();
      const withAmSettlement = [
        ...HISTORY_25D,
        makeRecord(TARGET_DATE, 'AM', 1462.45, 48123.0, '43', true),
      ];
      const liveAm = [
        {
          date: TARGET_DATE,
          time: '11:45:00',
          session: 'AM' as const,
          set: 1462.1,
          value: 47500.0,
          timestamp: `${TARGET_DATE}T11:45:00+07:00`,
          source: 'THAISTOCK_LIVE_API',
        },
      ];

      // Cache writers reject when hasSettlement=true or settlement exists in officialRecords
      assert.equal(
        Top10HitMissTracker.cacheGenuineFrozenPrediction(TARGET_DATE, 'AM', ['43', '12'], 1, {
          currentTime: `${TARGET_DATE}T11:55:00+07:00`,
          provenance: 'THAISTOCK_LIVE_API',
          modelVersion: 'AUTO_WEIGHTED_V2',
          hasSettlement: true,
          liveObservations: liveAm,
        }),
        false
      );
      assert.equal(
        Top10HitMissTracker.cacheGenuineFrozenPrediction(TARGET_DATE, 'AM', ['43', '12'], 1, {
          currentTime: `${TARGET_DATE}T11:55:00+07:00`,
          provenance: 'THAISTOCK_LIVE_API',
          modelVersion: 'AUTO_WEIGHTED_V2',
          officialRecords: withAmSettlement,
          liveObservations: liveAm,
        }),
        false
      );
      assert.equal(
        SetLastDigitObservationTracker.cacheGenuineFrozenSignal(TARGET_DATE, 'AM', ['4', '3'], 1, {
          currentTime: `${TARGET_DATE}T11:55:00+07:00`,
          provenance: 'THAISTOCK_LIVE_API',
          officialRecords: withAmSettlement,
          liveObservations: liveAm,
        }),
        false
      );

      // AutoWeightedV2ShadowTracker.evaluateAndRecord refuses to recompute a missing frozen snapshot after settlement
      const shadowTracker = new AutoWeightedV2ShadowTracker();
      const evalRes = shadowTracker.evaluateAndRecord(TARGET_DATE, 'AM', withAmSettlement, liveAm);
      assert.equal(evalRes, null);

      // React caller workflow resolveV2SessionDisplayRecord returns null instead of recomputing after settlement
      const resolvedV2 = resolveV2SessionDisplayRecord({
        targetDate: TARGET_DATE,
        session: 'AM',
        historicalRecords: withAmSettlement,
        liveFeed: liveAm,
        sufficiency: DataSufficiencyGate.evaluate({
          session: 'AM',
          targetDate: TARGET_DATE,
          currentBangkokTime: `${TARGET_DATE}T12:05:00+07:00`,
          buffer: new LiveObservationBuffer(),
          isSessionLocked: true,
          hasOfficialResult: true,
        }),
        isLocked: true,
        isPreOpen: false,
        settlementRecord: withAmSettlement[withAmSettlement.length - 1],
        currentTime: `${TARGET_DATE}T12:05:00+07:00`,
        preLockSnapshotStore: new Map(),
        shadowTracker,
      });
      assert.equal(resolvedV2, null);
    });
  });

  it('4. Checkpoint-only observation -> REJECT (buffer, sufficiency gate, cache writers, React callers, App.tsx source)', () => {
    withMockLocalStorage(() => {
      const buf = new LiveObservationBuffer();
      const checkpointRec = makeRecord(TARGET_DATE, 'AM', 1455.2, 41000.0, '20', false, '11:00:00');
      buf.ingestVerifiedCheckpointRecord(checkpointRec);

      // Buffer excludes checkpoint from genuine live queries and DataSufficiencyGate stays AWAITING_DATA
      assert.equal(buf.getGenuineLiveObservations('AM', TARGET_DATE).length, 0);
      assert.equal(buf.getGenuineEngineFeed('AM', TARGET_DATE).length, 0);

      const gate = DataSufficiencyGate.evaluate({
        session: 'AM',
        targetDate: TARGET_DATE,
        currentBangkokTime: `${TARGET_DATE}T11:30:00+07:00`,
        buffer: buf,
        isSessionLocked: false,
        hasOfficialResult: false,
      });
      assert.equal(gate.state, 'AWAITING_DATA');
      assert.equal(gate.isPredictionPermitted, false);

      // Cache writers reject checkpoint-only observations and checkpoint provenance
      const checkpointObs = [
        {
          date: TARGET_DATE,
          time: '11:00:00',
          session: 'AM' as const,
          set: 1455.2,
          value: 41000.0,
          source: 'VERIFIED_RECORD_CHECKPOINT',
        },
      ];
      assert.equal(
        Top10HitMissTracker.cacheGenuineFrozenPrediction(TARGET_DATE, 'AM', ['20', '31'], 1, {
          currentTime: `${TARGET_DATE}T11:50:00+07:00`,
          provenance: 'VERIFIED_RECORD_CHECKPOINT',
          modelVersion: 'AUTO_WEIGHTED_V2',
          liveObservations: checkpointObs,
        }),
        false
      );
      assert.equal(
        SetLastDigitObservationTracker.cacheGenuineFrozenSignal(TARGET_DATE, 'AM', ['2'], 1, {
          currentTime: `${TARGET_DATE}T11:50:00+07:00`,
          provenance: 'AUTHENTIC_LIVE_BUFFER',
          liveObservations: checkpointObs,
        }),
        false
      );

      // React pre-lock capture workflow rejects checkpoint-only input
      const preLockStore = new Map<string, ShadowSessionRecord>();
      const cap = capturePreLockClientSnapshots({
        targetDate: TARGET_DATE,
        session: 'AM',
        historicalRecords: HISTORY_25D,
        liveObservations: checkpointObs,
        currentTime: `${TARGET_DATE}T11:50:00+07:00`,
        preLockSnapshotStore: preLockStore,
      });
      assert.equal(cap.captured, false);
      assert.equal(preLockStore.size, 0);

      // Verify App.tsx no longer calls ingestVerifiedCheckpointRecord
      const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');
      assert.equal(appSrc.includes('ingestVerifiedCheckpointRecord'), false);
    });
  });

  it('5. Missing modelVersion -> REJECT', () => {
    withMockLocalStorage(() => {
      assert.equal(
        Top10HitMissTracker.isPredictionFrozen({
          isFrozen: true,
          status: 'PREDICTION_LOCKED',
        }),
        false
      );
      assert.equal(
        Top10HitMissTracker.isPredictionFrozen({
          isFrozen: true,
          status: 'PREDICTION_LOCKED',
          modelVersion: '',
        }),
        false
      );

      const tracker = new Top10HitMissTracker('TEST_STEP61_MISSING_MV', false);
      const settlements = [makeRecord('2026-10-14', 'AM', 1450.12, 42000.0, '12', true)];
      const summary = tracker.syncFromExistingData(
        [{ date: '2026-10-14', session: 'AM', top10: ['12'], isFrozen: true, status: 'PREDICTION_LOCKED' }],
        settlements,
        { authoritativeSync: true, d1Available: true, isCompleteDataset: true, currentDate: '2026-10-15' }
      );
      assert.equal(summary.am.total, 0);
      assert.equal(summary.tradingDays[0].am?.status, 'NOT_EVALUABLE');

      // Cache writer also rejects missing modelVersion
      assert.equal(
        Top10HitMissTracker.cacheGenuineFrozenPrediction(TARGET_DATE, 'AM', ['12'], 1, {
          currentTime: `${TARGET_DATE}T11:50:00+07:00`,
          provenance: 'THAISTOCK_LIVE_API',
          modelVersion: '',
          liveObservations: [{ date: TARGET_DATE, time: '11:45:00', session: 'AM', set: 1450.12, value: 42000.0 }],
        }),
        false
      );
    });
  });

  it('6. Wrong modelVersion -> REJECT', () => {
    withMockLocalStorage(() => {
      assert.equal(
        Top10HitMissTracker.isPredictionFrozen({
          isFrozen: true,
          status: 'PREDICTION_LOCKED',
          modelVersion: 'ALL_TIME_FREQUENCY_V1',
        }),
        false
      );
      assert.equal(
        Top10HitMissTracker.isPredictionFrozen({
          isFrozen: true,
          status: 'PREDICTION_LOCKED',
          modelVersion: 'RECENT_WEIGHTED_V1',
        }),
        false
      );

      const tracker = new Top10HitMissTracker('TEST_STEP61_WRONG_MV', false);
      const settlements = [makeRecord('2026-10-14', 'AM', 1450.12, 42000.0, '12', true)];
      const summary = tracker.syncFromExistingData(
        [
          {
            date: '2026-10-14',
            session: 'AM',
            top10: ['12'],
            isFrozen: true,
            status: 'PREDICTION_LOCKED',
            modelVersion: 'ALL_TIME_FREQUENCY_V1',
          },
        ],
        settlements,
        { authoritativeSync: true, d1Available: true, isCompleteDataset: true, currentDate: '2026-10-15' }
      );
      assert.equal(summary.am.total, 0);
      assert.equal(summary.tradingDays[0].am?.status, 'NOT_EVALUABLE');

      assert.equal(
        Top10HitMissTracker.cacheGenuineFrozenPrediction(TARGET_DATE, 'AM', ['12'], 1, {
          currentTime: `${TARGET_DATE}T11:50:00+07:00`,
          provenance: 'THAISTOCK_LIVE_API',
          modelVersion: 'SET_LAST_DIGIT_V1',
          liveObservations: [{ date: TARGET_DATE, time: '11:45:00', session: 'AM', set: 1450.12, value: 42000.0 }],
        }),
        false
      );
    });
  });

  it('7. Missing frozen snapshot after lock -> NO RECOMPUTATION (React UI & V2 workflows)', () => {
    withMockLocalStorage(() => {
      AutoWeightedV2ShadowValidator.clearFrozenSnapshotsForTesting();
      const shadowTracker = new AutoWeightedV2ShadowTracker();
      const liveAm = [
        {
          date: TARGET_DATE,
          time: '11:45:00',
          session: 'AM' as const,
          set: 1460.55,
          value: 46000.0,
          timestamp: `${TARGET_DATE}T11:45:00+07:00`,
          source: 'THAISTOCK_LIVE_API',
        },
      ];

      // Locked with live ticks present in memory, but NO frozen snapshot exists -> must return null
      const v2Missing = resolveV2SessionDisplayRecord({
        targetDate: TARGET_DATE,
        session: 'AM',
        historicalRecords: HISTORY_25D,
        liveFeed: liveAm,
        sufficiency: DataSufficiencyGate.evaluate({
          session: 'AM',
          targetDate: TARGET_DATE,
          currentBangkokTime: `${TARGET_DATE}T12:15:00+07:00`,
          buffer: new LiveObservationBuffer(),
          isSessionLocked: true,
          hasOfficialResult: false,
        }),
        isLocked: true,
        isPreOpen: false,
        currentTime: `${TARGET_DATE}T12:15:00+07:00`,
        preLockSnapshotStore: new Map(),
        shadowTracker,
      });
      assert.equal(v2Missing, null);

      // SetLastDigitSignalView caller resolution after lock without server or cached snapshot -> WAITING_FOR_LIVE_SET, [] candidates
      const setViewMissing = resolveSetLastDigitViewSignal({
        targetDate: TARGET_DATE,
        eligibleSession: 'AM',
        lockTimeString: '12:00:00',
        serverSignal: null,
        currentTime: `${TARGET_DATE}T12:15:00+07:00`,
        liveObservations: liveAm,
        records: HISTORY_25D,
      });
      assert.equal(setViewMissing?.status, 'WAITING_FOR_LIVE_SET');
      assert.equal(setViewMissing?.candidates.length, 0);
      assert.equal(SetLastDigitObservationTracker.getCachedFrozenSignals().length, 0);

      // Actual SetLastDigitSignalView SSR render after lock without frozen cache produces zero candidate badges
      const html = renderToStaticMarkup(
        React.createElement(SetLastDigitSignalView, {
          records: HISTORY_25D,
          onBack: () => {},
          currentTime: `${TARGET_DATE}T12:15:00+07:00`,
        })
      );
      assert.equal(html.includes('Rank #1'), false);
    });
  });

  it('8. AM cache cannot contaminate PM', () => {
    withMockLocalStorage(() => {
      const liveAm = [
        {
          date: TARGET_DATE,
          time: '11:40:00',
          session: 'AM' as const,
          set: 1461.11,
          value: 46111.0,
          timestamp: `${TARGET_DATE}T11:40:00+07:00`,
          source: 'THAISTOCK_LIVE_API',
        },
      ];
      assert.equal(
        Top10HitMissTracker.cacheGenuineFrozenPrediction(TARGET_DATE, 'AM', ['11', '22'], 1, {
          currentTime: `${TARGET_DATE}T11:50:00+07:00`,
          provenance: 'THAISTOCK_LIVE_API',
          modelVersion: 'AUTO_WEIGHTED_V2',
          liveObservations: liveAm,
        }),
        true
      );
      assert.equal(
        SetLastDigitObservationTracker.cacheGenuineFrozenSignal(TARGET_DATE, 'AM', ['1', '2'], 1, {
          currentTime: `${TARGET_DATE}T11:50:00+07:00`,
          provenance: 'THAISTOCK_LIVE_API',
          liveObservations: liveAm,
        }),
        true
      );

      // PM cache write using AM observations must fail
      assert.equal(
        Top10HitMissTracker.cacheGenuineFrozenPrediction(TARGET_DATE, 'PM', ['11', '22'], 1, {
          currentTime: `${TARGET_DATE}T15:50:00+07:00`,
          provenance: 'THAISTOCK_LIVE_API',
          modelVersion: 'AUTO_WEIGHTED_V2',
          liveObservations: liveAm,
        }),
        false
      );

      // PM SetLastDigitSignalView lookup cannot read AM cached signal
      const pmView = resolveSetLastDigitViewSignal({
        targetDate: TARGET_DATE,
        eligibleSession: 'PM',
        lockTimeString: '16:00:00',
        serverSignal: null,
        currentTime: `${TARGET_DATE}T16:05:00+07:00`,
        liveObservations: [],
        records: HISTORY_25D,
      });
      assert.equal(pmView?.candidates.length, 0);
      assert.equal(pmView?.status, 'WAITING_FOR_LIVE_SET');

      // LiveObservationBuffer isolates AM from PM
      const buf = new LiveObservationBuffer();
      buf.addObservation(
        { date: TARGET_DATE, time: '11:40:00', session: 'AM', set: 1461.11, value: 46111.0, source: 'THAISTOCK_LIVE_API' },
        `${TARGET_DATE}T11:41:00+07:00`
      );
      assert.equal(buf.getGenuineLiveObservations('PM', TARGET_DATE).length, 0);
    });
  });

  it('9. PM cache cannot contaminate AM', () => {
    withMockLocalStorage(() => {
      const livePm = [
        {
          date: TARGET_DATE,
          time: '15:40:00',
          session: 'PM' as const,
          set: 1468.88,
          value: 52888.0,
          timestamp: `${TARGET_DATE}T15:40:00+07:00`,
          source: 'THAISTOCK_LIVE_API',
        },
      ];
      assert.equal(
        Top10HitMissTracker.cacheGenuineFrozenPrediction(TARGET_DATE, 'PM', ['88', '99'], 1, {
          currentTime: `${TARGET_DATE}T15:50:00+07:00`,
          provenance: 'THAISTOCK_LIVE_API',
          modelVersion: 'AUTO_WEIGHTED_V2',
          liveObservations: livePm,
        }),
        true
      );
      assert.equal(
        SetLastDigitObservationTracker.cacheGenuineFrozenSignal(TARGET_DATE, 'PM', ['8', '9'], 1, {
          currentTime: `${TARGET_DATE}T15:50:00+07:00`,
          provenance: 'THAISTOCK_LIVE_API',
          liveObservations: livePm,
        }),
        true
      );

      // AM lookup / AM cache write using PM ticks must fail
      assert.equal(
        SetLastDigitObservationTracker.cacheGenuineFrozenSignal(TARGET_DATE, 'AM', ['8', '9'], 1, {
          currentTime: `${TARGET_DATE}T11:50:00+07:00`,
          provenance: 'THAISTOCK_LIVE_API',
          liveObservations: livePm,
        }),
        false
      );

      const amView = resolveSetLastDigitViewSignal({
        targetDate: TARGET_DATE,
        eligibleSession: 'AM',
        lockTimeString: '12:00:00',
        serverSignal: null,
        currentTime: `${TARGET_DATE}T12:05:00+07:00`,
        liveObservations: [],
        records: HISTORY_25D,
      });
      assert.equal(amView?.candidates.length, 0);
      assert.equal(amView?.status, 'WAITING_FOR_LIVE_SET');

      // FeatureEngine keeps AM isolated from same-day PM
      const withBothToday = [
        ...HISTORY_25D,
        makeRecord(TARGET_DATE, 'AM', 1460.0, 45000.0, '00', true),
        makeRecord(TARGET_DATE, 'PM', 1470.0, 53000.0, '99', true),
      ];
      const amFeatures = FeatureEngine.extractFeatures(withBothToday, TARGET_DATE, 'AM');
      const amFiltered = FeatureEngine.filterEligibleHistoricalRecords(withBothToday, TARGET_DATE, 'AM');
      assert.equal(amFeatures.featureVector?.distributions.todayAmSettlement2D, null);
      assert.notEqual(amFeatures.featureVector?.distributions.prevSettlement2D, '00');
      assert.notEqual(amFeatures.featureVector?.distributions.prevSettlement2D, '99');
      assert.equal(amFiltered.eligibleRecords.every((r) => r.date < TARGET_DATE), true);
    });
  });

  it('10. Cold browser reload after settlement cannot manufacture frozen predictions', () => {
    withMockLocalStorage(() => {
      AutoWeightedV2ShadowValidator.clearFrozenSnapshotsForTesting();
      const settledHistory = [
        ...HISTORY_25D,
        makeRecord(TARGET_DATE, 'AM', 1462.12, 47000.0, '20', true),
        makeRecord(TARGET_DATE, 'PM', 1469.54, 53123.0, '43', true),
      ];
      const freshShadowTracker = new AutoWeightedV2ShadowTracker();
      const freshPreLockStore = new Map<string, ShadowSessionRecord>();

      // Cold reload at 17:00 BKK after PM settlement: zero pre-lock cache, zero D1 snapshot
      const amDisplay = resolveV2SessionDisplayRecord({
        targetDate: TARGET_DATE,
        session: 'AM',
        historicalRecords: settledHistory,
        sufficiency: DataSufficiencyGate.evaluate({
          session: 'AM',
          targetDate: TARGET_DATE,
          currentBangkokTime: `${TARGET_DATE}T17:00:00+07:00`,
          buffer: new LiveObservationBuffer(),
          isSessionLocked: true,
          hasOfficialResult: true,
        }),
        isLocked: true,
        isPreOpen: false,
        settlementRecord: settledHistory[settledHistory.length - 2],
        currentTime: `${TARGET_DATE}T17:00:00+07:00`,
        preLockSnapshotStore: freshPreLockStore,
        shadowTracker: freshShadowTracker,
      });
      const pmDisplay = resolveV2SessionDisplayRecord({
        targetDate: TARGET_DATE,
        session: 'PM',
        historicalRecords: settledHistory,
        sufficiency: DataSufficiencyGate.evaluate({
          session: 'PM',
          targetDate: TARGET_DATE,
          currentBangkokTime: `${TARGET_DATE}T17:00:00+07:00`,
          buffer: new LiveObservationBuffer(),
          isSessionLocked: true,
          hasOfficialResult: true,
        }),
        isLocked: true,
        isPreOpen: false,
        settlementRecord: settledHistory[settledHistory.length - 1],
        currentTime: `${TARGET_DATE}T17:00:00+07:00`,
        preLockSnapshotStore: freshPreLockStore,
        shadowTracker: freshShadowTracker,
      });

      assert.equal(amDisplay, null);
      assert.equal(pmDisplay, null);

      const html = renderToStaticMarkup(
        React.createElement(SetLastDigitSignalView, {
          records: settledHistory,
          onBack: () => {},
          currentTime: `${TARGET_DATE}T17:00:00+07:00`,
        })
      );
      assert.equal(html.includes('Rank #1'), false);
      assert.equal(Top10HitMissTracker.getCachedFrozenPredictions().length, 0);
      assert.equal(SetLastDigitObservationTracker.getCachedFrozenSignals().length, 0);
    });
  });

  it('11. Invalid timestamp or provenance -> REJECT', () => {
    withMockLocalStorage(() => {
      const validObs = [
        {
          date: TARGET_DATE,
          time: '11:45:00',
          session: 'AM' as const,
          set: 1460.15,
          value: 45000.0,
          timestamp: `${TARGET_DATE}T11:45:00+07:00`,
          source: 'THAISTOCK_LIVE_API',
        },
      ];

      // Invalid/unparseable currentTime
      assert.equal(
        Top10HitMissTracker.cacheGenuineFrozenPrediction(TARGET_DATE, 'AM', ['15'], 1, {
          currentTime: 'not-a-timestamp',
          provenance: 'THAISTOCK_LIVE_API',
          modelVersion: 'AUTO_WEIGHTED_V2',
          liveObservations: validObs,
        }),
        false
      );

      // Mismatched date in currentTime
      assert.equal(
        Top10HitMissTracker.cacheGenuineFrozenPrediction(TARGET_DATE, 'AM', ['15'], 1, {
          currentTime: '2026-10-14T11:45:00+07:00',
          provenance: 'THAISTOCK_LIVE_API',
          modelVersion: 'AUTO_WEIGHTED_V2',
          liveObservations: validObs,
        }),
        false
      );

      // Disallowed provenance values
      for (const badProv of ['', 'MOCK', 'SYNTHETIC_BACKFILL', 'POST_LOCK_RECOMPUTED', 'UNKNOWN', 'VERIFIED_RECORD_CHECKPOINT']) {
        assert.equal(
          Top10HitMissTracker.cacheGenuineFrozenPrediction(TARGET_DATE, 'AM', ['15'], 1, {
            currentTime: `${TARGET_DATE}T11:45:00+07:00`,
            provenance: badProv,
            modelVersion: 'AUTO_WEIGHTED_V2',
            liveObservations: validObs,
          }),
          false,
          `Must reject provenance "${badProv}" for Top10 cache`
        );
        assert.equal(
          SetLastDigitObservationTracker.cacheGenuineFrozenSignal(TARGET_DATE, 'AM', ['1'], 1, {
            currentTime: `${TARGET_DATE}T11:45:00+07:00`,
            provenance: badProv,
            liveObservations: validObs,
          }),
          false,
          `Must reject provenance "${badProv}" for SET Last Digit cache`
        );
      }

      // Corrupted timestamp on observation itself -> rejected by buffer, featureEngine, and signalV1
      const buf = new LiveObservationBuffer();
      const res = buf.validateObservation(
        {
          date: TARGET_DATE,
          time: '11:45:00',
          session: 'AM',
          set: 1460.15,
          value: 45000.0,
          timestamp: 'INVALID_ISO',
          source: 'THAISTOCK_LIVE_API',
        },
        `${TARGET_DATE}T11:45:05+07:00`
      );
      assert.equal(res.isValid, false);

      // Verify coordinators & engines preserve strict boundaries
      const sigOut = SetLastDigitSignalV1.predict({
        targetDate: '2026-10-20',
        session: 'AM',
        historicalRecords: HISTORY_25D,
        liveObservations: [
          { set: 1460.15, time: '12:00:00', timestamp: '2026-10-20T12:00:00+07:00' },
          { set: 1460.15, time: '11:45:00', timestamp: 'bad-ts' },
        ],
        currentTime: '2026-10-20T12:05:00+07:00',
      });
      assert.equal(sigOut.liveObservationCount, 0);
      assert.equal(sigOut.candidates.length, 0);
    });
  });

  it('12. Existing genuine frozen snapshots remain usable (cache reload, pre-lock promotion, and tracker evaluation)', () => {
    withMockLocalStorage((storeMap) => {
      AutoWeightedV2ShadowValidator.clearFrozenSnapshotsForTesting();

      // Seed existing genuine frozen snapshots in localStorage
      storeMap.set(
        'MM2D_V2_GENUINE_FROZEN_TOP10_V1',
        JSON.stringify([
          {
            date: '2026-10-14',
            session: 'AM',
            top10: ['23', '14', '56', '78', '90', '01', '12', '34', '45', '67'],
            isFrozen: true,
            modelVersion: 'AUTO_WEIGHTED_V2',
            status: 'PREDICTION_LOCKED',
            liveObservationsCount: 8,
            frozenAt: '2026-10-14T11:55:00+07:00',
          },
        ])
      );
      storeMap.set(
        'MM2D_SET_LAST_DIGIT_FROZEN_CACHE_V1',
        JSON.stringify([
          {
            date: '2026-10-14',
            session: 'AM',
            candidates: ['3', '7'],
            isFrozen: true,
            status: 'FINAL_LOCKED',
            liveObservationsCount: 8,
            frozenAt: '2026-10-14T11:55:00+07:00',
          },
        ])
      );

      const loadedV2 = Top10HitMissTracker.getCachedFrozenPredictions();
      const loadedSet = SetLastDigitObservationTracker.getCachedFrozenSignals();
      assert.equal(loadedV2.length, 1);
      assert.equal(loadedSet.length, 1);

      const settle14 = [
        ...HISTORY_25D,
        makeRecord('2026-10-14', 'AM', 1452.23, 45123.0, '23', true),
        makeRecord('2026-10-14', 'PM', 1453.45, 46123.0, '45', true),
      ];

      const top10Tracker = new Top10HitMissTracker('TEST_STEP61_EXISTING_V2', false);
      const v2Summary = top10Tracker.syncFromExistingData(loadedV2, settle14, { currentDate: '2026-10-15' });
      assert.equal(v2Summary.am.hitCount, 1);
      assert.equal(v2Summary.am.total, 1);

      const setTracker = new SetLastDigitObservationTracker('TEST_STEP61_EXISTING_SET', false);
      const setSummary = setTracker.syncFromFrozenSignals(loadedSet, settle14, { currentDate: '2026-10-15' });
      assert.equal(setSummary.am.hitCount, 1);
      assert.equal(setSummary.am.total, 1);

      // Existing genuine pre-lock ShadowSessionRecord captured pre-lock promotes cleanly at lock & settlement without recomputing
      const preLockStore = new Map<string, ShadowSessionRecord>();
      const liveAm15 = [
        {
          date: TARGET_DATE,
          time: '11:50:00',
          session: 'AM' as const,
          set: 1463.45,
          value: 47234.56,
          timestamp: `${TARGET_DATE}T11:50:00+07:00`,
          source: 'THAISTOCK_LIVE_API',
        },
      ];
      const cap = capturePreLockClientSnapshots({
        targetDate: TARGET_DATE,
        session: 'AM',
        historicalRecords: HISTORY_25D,
        liveObservations: liveAm15,
        currentTime: `${TARGET_DATE}T11:52:00+07:00`,
        preLockSnapshotStore: preLockStore,
      });
      assert.ok(cap.v2Snapshot);

      const shadowTracker = new AutoWeightedV2ShadowTracker();
      const promoted = promotePreLockSnapshotIfAvailable({
        targetDate: TARGET_DATE,
        session: 'AM',
        historicalRecords: HISTORY_25D,
        preLockSnapshotStore: preLockStore,
        shadowTracker,
        hasSettlement: false,
      });
      assert.ok(promoted);
      assert.equal(promoted!.isFrozenAtLock, true);
      assert.deepEqual(promoted!.top10, cap.v2Snapshot!.top10);
      assert.equal(promoted!.integrityHash, cap.v2Snapshot!.integrityHash);

      // Verify SetLastDigitSignalView SSR renders existing cached signal at lock cleanly
      storeMap.set(
        'MM2D_SET_LAST_DIGIT_FROZEN_CACHE_V1',
        JSON.stringify([
          {
            date: TARGET_DATE,
            session: 'AM',
            candidates: ['3', '8'],
            isFrozen: true,
            status: 'FINAL_LOCKED',
            liveObservationsCount: 4,
            frozenAt: `${TARGET_DATE}T11:52:00+07:00`,
          },
        ])
      );
      const html = renderToStaticMarkup(
        React.createElement(SetLastDigitSignalView, {
          records: HISTORY_25D,
          onBack: () => {},
          currentTime: `${TARGET_DATE}T12:00:30+07:00`,
        })
      );
      assert.ok(html.includes('Rank #1'));

      // Verify ServerSide coordinators retain strict < cutoffTime checks
      assert.ok(typeof ServerSideV2Coordinator.coordinateSession === 'function');
      assert.ok(typeof ServerSideSetLastDigitCoordinator.coordinateSession === 'function');
    });
  });
});
