import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Top10HitMissTracker } from './top10HitMissTracker';
import { SetLastDigitObservationTracker } from './setLastDigitObservationTracker';
import { MarketSession, VerifiedMarketRecord } from '../../types/market';

function makeSettlement(
  date: string,
  session: MarketSession,
  setNumeric: number,
  valueNumeric: number,
  twod: string,
  isSettlement = true
): VerifiedMarketRecord {
  return {
    id: `${date}_${session}_${isSettlement ? 'settle' : 'pre'}`,
    date,
    time: isSettlement ? (session === 'AM' ? '12:01:00' : '16:30:00') : session === 'AM' ? '11:00:00' : '15:00:00',
    session,
    isSettlement,
    setRaw: setNumeric.toFixed(2),
    valueRaw: valueNumeric.toFixed(2),
    setNumeric,
    valueNumeric,
    twod,
    historyId: `h_${date}_${session}_${isSettlement ? 's' : 'p'}`,
    verifiedAt: `${date}T12:00:00Z`,
    mathematicalCheck: {
      setLastDigit: twod[0],
      valueLastDigitBeforeDecimal: twod[1],
      derived2D: twod,
      isMathematicallyConsistent: true,
    },
  };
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

describe('5-Day Temporary Rolling Tracker Repair Regression Suite', () => {
  // Valid trading days Mon 2026-10-12 .. Fri 2026-10-16 and Mon 2026-10-19
  const DAYS_6 = [
    '2026-10-12', // Oldest (Mon)
    '2026-10-13', // Tue
    '2026-10-14', // Wed
    '2026-10-15', // Thu
    '2026-10-16', // Fri
    '2026-10-19', // Mon (6th completed day)
  ];

  it('1. Rolling window contains latest 5 COMPLETED trading days where NOT_EVALUABLE occupies window slots and is excluded from HIT/MISS denominators', () => {
    const top10Tracker = new Top10HitMissTracker('TEST_REPAIR_5DAY_V2', false);
    const setTracker = new SetLastDigitObservationTracker('TEST_REPAIR_5DAY_SET', false);

    // 5 completed trading days (10-12 .. 10-16)
    const settlements: VerifiedMarketRecord[] = [
      makeSettlement('2026-10-12', 'AM', 1450.21, 40001.0, '11'),
      makeSettlement('2026-10-12', 'PM', 1451.43, 41002.0, '32'),
      makeSettlement('2026-10-13', 'AM', 1452.65, 42003.0, '53'),
      makeSettlement('2026-10-13', 'PM', 1453.87, 43004.0, '74'),
      makeSettlement('2026-10-14', 'AM', 1454.19, 44005.0, '95'), // no prediction -> NOT_EVALUABLE
      makeSettlement('2026-10-14', 'PM', 1455.30, 45006.0, '06'), // no prediction -> NOT_EVALUABLE
      makeSettlement('2026-10-15', 'AM', 1456.52, 46007.0, '27'),
      makeSettlement('2026-10-15', 'PM', 1457.74, 47008.0, '48'), // no prediction -> NOT_EVALUABLE
      makeSettlement('2026-10-16', 'AM', 1458.96, 48009.0, '69'), // no prediction -> NOT_EVALUABLE
      makeSettlement('2026-10-16', 'PM', 1459.18, 49000.0, '80'), // no prediction -> NOT_EVALUABLE
    ];

    const top10Summary = top10Tracker.syncFromExistingData(
      [
        { date: '2026-10-12', session: 'AM', top10: ['11', '22'], isFrozen: true, status: 'PREDICTION_LOCKED', modelVersion: 'AUTO_WEIGHTED_V2' }, // HIT
        { date: '2026-10-12', session: 'PM', top10: ['00', '99'], isFrozen: true, status: 'PREDICTION_LOCKED', modelVersion: 'AUTO_WEIGHTED_V2' }, // MISS
        { date: '2026-10-13', session: 'AM', top10: ['53', '10'], isFrozen: true, status: 'PREDICTION_LOCKED', modelVersion: 'AUTO_WEIGHTED_V2' }, // HIT
        { date: '2026-10-13', session: 'PM', top10: ['74', '20'], isFrozen: true, status: 'PREDICTION_LOCKED', modelVersion: 'AUTO_WEIGHTED_V2' }, // HIT
        { date: '2026-10-15', session: 'AM', top10: ['00', '01'], isFrozen: true, status: 'PREDICTION_LOCKED', modelVersion: 'AUTO_WEIGHTED_V2' }, // MISS
      ],
      settlements,
      { currentDate: '2026-10-19' }
    );

    assert.equal(top10Summary.tradingDays.length, 5, 'Must keep all 5 completed trading days including NOT_EVALUABLE days');
    assert.deepEqual(
      top10Summary.tradingDays.map((d) => d.date),
      ['2026-10-16', '2026-10-15', '2026-10-14', '2026-10-13', '2026-10-12']
    );
    assert.equal(top10Summary.am.hitCount, 2);
    assert.equal(top10Summary.am.total, 3, 'NOT_EVALUABLE days excluded from AM denominator');
    assert.equal(top10Summary.pm.hitCount, 1);
    assert.equal(top10Summary.pm.total, 2, 'NOT_EVALUABLE days excluded from PM denominator');
    assert.equal(top10Summary.overall.hitCount, 3);
    assert.equal(top10Summary.overall.total, 5);
    assert.equal(top10Summary.tradingDays[0].am?.status, 'NOT_EVALUABLE');
    assert.equal(top10Summary.tradingDays[0].pm?.status, 'NOT_EVALUABLE');

    const setSummary = setTracker.syncFromFrozenSignals(
      [
        { date: '2026-10-12', session: 'AM', candidates: ['1'], isFrozen: true, liveObservationsCount: 5 }, // HIT ('1')
        { date: '2026-10-12', session: 'PM', candidates: ['9'], isFrozen: true, liveObservationsCount: 5 }, // MISS ('3')
        { date: '2026-10-13', session: 'AM', candidates: ['5'], isFrozen: true, liveObservationsCount: 8 }, // HIT ('5')
        { date: '2026-10-13', session: 'PM', candidates: ['7'], isFrozen: true, liveObservationsCount: 7 }, // HIT ('7')
        { date: '2026-10-15', session: 'AM', candidates: ['0'], isFrozen: true, liveObservationsCount: 4 }, // MISS ('2')
      ],
      settlements,
      { currentDate: '2026-10-19' }
    );

    const setDays = Array.from(
      new Set([...setSummary.records.map((r) => r.date), ...setSummary.notEvaluableRecords.map((r) => r.date)])
    ).sort((a, b) => b.localeCompare(a));

    assert.deepEqual(setDays, ['2026-10-16', '2026-10-15', '2026-10-14', '2026-10-13', '2026-10-12']);
    assert.equal(setSummary.am.hitCount, 2);
    assert.equal(setSummary.am.total, 3);
    assert.equal(setSummary.pm.hitCount, 1);
    assert.equal(setSummary.pm.total, 2);
    assert.equal(setSummary.overall.hitCount, 3);
    assert.equal(setSummary.overall.total, 5);
    assert.equal(setSummary.notEvaluableRecords.length, 5);
  });

  it('2. Entering a 6th completed trading day (even if NOT_EVALUABLE) evicts ONLY the oldest completed day in memory & localStorage', () => {
    withMockLocalStorage((storeMap) => {
      const top10Key = 'TEST_EVICT_TOP10_V1';
      const setKey = 'TEST_EVICT_SET_V1';

      const top10Tracker = new Top10HitMissTracker(top10Key, true);
      const setTracker = new SetLastDigitObservationTracker(setKey, true);

      const initial5Settlements: VerifiedMarketRecord[] = DAYS_6.slice(0, 5).flatMap((d) => [
        makeSettlement(d, 'AM', 1450.25, 40001.0, '51'),
        makeSettlement(d, 'PM', 1451.46, 41002.0, '62'),
      ]);

      // Seed initial 5 completed days (10-12..10-16) into localStorage
      top10Tracker.syncFromExistingData(
        DAYS_6.slice(0, 5).flatMap((d) => [
          { date: d, session: 'AM' as const, top10: ['51'], isFrozen: true, status: 'PREDICTION_LOCKED', modelVersion: 'AUTO_WEIGHTED_V2' },
          { date: d, session: 'PM' as const, top10: ['62'], isFrozen: true, status: 'PREDICTION_LOCKED', modelVersion: 'AUTO_WEIGHTED_V2' },
        ]),
        initial5Settlements,
        { authoritativeSync: false, d1Available: false, isCompleteDataset: false, currentDate: '2026-10-19' }
      );
      setTracker.syncFromFrozenSignals(
        DAYS_6.slice(0, 5).flatMap((d) => [
          { date: d, session: 'AM' as const, candidates: ['5'], isFrozen: true, liveObservationsCount: 6 },
          { date: d, session: 'PM' as const, candidates: ['6'], isFrozen: true, liveObservationsCount: 6 },
        ]),
        initial5Settlements,
        { authoritativeSync: false, d1Available: false, isCompleteDataset: false, currentDate: '2026-10-19' }
      );

      assert.equal(JSON.parse(storeMap.get(top10Key)!).length, 10);
      assert.equal(JSON.parse(storeMap.get(setKey)!).length, 10);

      // 6th completed day (2026-10-19) enters WITHOUT frozen signals -> becomes NOT_EVALUABLE, and D1 is offline!
      const with6thSettlements = [
        ...initial5Settlements,
        makeSettlement('2026-10-19', 'AM', 1452.71, 42003.0, '13'),
        makeSettlement('2026-10-19', 'PM', 1453.82, 43004.0, '24'),
      ];

      const top10After = top10Tracker.syncFromExistingData([], with6thSettlements, {
        authoritativeSync: false,
        d1Available: false,
        isCompleteDataset: false,
        currentDate: '2026-10-20',
      });
      const setAfter = setTracker.syncFromFrozenSignals([], with6thSettlements, {
        authoritativeSync: false,
        d1Available: false,
        isCompleteDataset: false,
        currentDate: '2026-10-20',
      });

      // Only oldest day 2026-10-12 must be evicted; 10-13..10-16 must stay preserved in localStorage!
      assert.deepEqual(
        top10After.tradingDays.map((d) => d.date),
        ['2026-10-19', '2026-10-16', '2026-10-15', '2026-10-14', '2026-10-13']
      );
      const persistedTop10: Array<{ date: string }> = JSON.parse(storeMap.get(top10Key)!);
      const persistedSet: Array<{ date: string }> = JSON.parse(storeMap.get(setKey)!);
      assert.equal(persistedTop10.some((r) => r.date === '2026-10-12'), false, 'Oldest day 2026-10-12 must be evicted from Top10 localStorage');
      assert.equal(persistedTop10.length, 8, 'Remaining 4 evaluated days (8 sessions) must remain intact');
      assert.equal(persistedSet.some((r) => r.date === '2026-10-12'), false, 'Oldest day 2026-10-12 must be evicted from SET localStorage');
      assert.equal(persistedSet.length, 8, 'Remaining 4 evaluated days (8 sessions) must remain intact');
      assert.equal(top10After.tradingDays[0].am?.status, 'NOT_EVALUABLE');
      assert.equal(setAfter.notEvaluableRecords.filter((r) => r.date === '2026-10-19').length, 2);
    });
  });

  it('3. Incomplete current trading day (pre-settlement or AM-only before PM settlement) is excluded until PM official settlement completes the day', () => {
    const top10Tracker = new Top10HitMissTracker('TEST_INCOMPLETE_DAY_V2', false);
    const setTracker = new SetLastDigitObservationTracker('TEST_INCOMPLETE_DAY_SET', false);

    const prior5Settlements: VerifiedMarketRecord[] = DAYS_6.slice(0, 5).flatMap((d) => [
      makeSettlement(d, 'AM', 1450.25, 40001.0, '51'),
      makeSettlement(d, 'PM', 1451.46, 41002.0, '62'),
    ]);

    const preds = DAYS_6.flatMap((d) => [
      { date: d, session: 'AM' as const, top10: ['51'], isFrozen: true, status: 'PREDICTION_LOCKED', modelVersion: 'AUTO_WEIGHTED_V2' },
      { date: d, session: 'PM' as const, top10: ['62'], isFrozen: true, status: 'PREDICTION_LOCKED', modelVersion: 'AUTO_WEIGHTED_V2' },
    ]);
    const sigs = DAYS_6.flatMap((d) => [
      { date: d, session: 'AM' as const, candidates: ['5'], isFrozen: true, liveObservationsCount: 6 },
      { date: d, session: 'PM' as const, candidates: ['6'], isFrozen: true, liveObservationsCount: 6 },
    ]);

    // Case A: Mid-day 2026-10-19 — AM settled (12:01) & non-settlement PM checkpoint (15:00), PM NOT settled yet!
    const midDayRecords: VerifiedMarketRecord[] = [
      ...prior5Settlements,
      makeSettlement('2026-10-19', 'AM', 1450.25, 40001.0, '51', true),
      makeSettlement('2026-10-19', 'PM', 1451.46, 41002.0, '62', false), // isSettlement: false
    ];

    const top10Mid = top10Tracker.syncFromExistingData(preds, midDayRecords, { currentDate: '2026-10-19' });
    const setMid = setTracker.syncFromFrozenSignals(sigs, midDayRecords, { currentDate: '2026-10-19' });

    assert.deepEqual(
      top10Mid.tradingDays.map((d) => d.date),
      ['2026-10-16', '2026-10-15', '2026-10-14', '2026-10-13', '2026-10-12'],
      'Incomplete current day 2026-10-19 must NOT enter rolling window or evict 2026-10-12 before PM settlement'
    );
    assert.equal(setMid.records.some((r) => r.date === '2026-10-19'), false);
    assert.equal(setMid.notEvaluableRecords.some((r) => r.date === '2026-10-19'), false);
    assert.ok(setMid.records.some((r) => r.date === '2026-10-12'), '5th oldest completed day must remain intact mid-day');

    // Case B: 16:30 PM official settlement for 2026-10-19 arrives -> day becomes completed, enters slot #1, evicts 10-12!
    const completedDay6Records: VerifiedMarketRecord[] = [
      ...prior5Settlements,
      makeSettlement('2026-10-19', 'AM', 1450.25, 40001.0, '51', true),
      makeSettlement('2026-10-19', 'PM', 1451.46, 41002.0, '62', true),
    ];

    const top10Done = top10Tracker.syncFromExistingData(preds, completedDay6Records, { currentDate: '2026-10-19' });
    const setDone = setTracker.syncFromFrozenSignals(sigs, completedDay6Records, { currentDate: '2026-10-19' });

    assert.deepEqual(
      top10Done.tradingDays.map((d) => d.date),
      ['2026-10-19', '2026-10-16', '2026-10-15', '2026-10-14', '2026-10-13']
    );
    assert.equal(top10Done.tradingDays.some((d) => d.date === '2026-10-12'), false);
    assert.ok(setDone.records.some((r) => r.date === '2026-10-19'));
    assert.equal(setDone.records.some((r) => r.date === '2026-10-12'), false);
  });

  it('4. Rejects non-AUTO_WEIGHTED_V2 / unfrozen predictions and gives D1 frozen signals precedence over cached client entries', () => {
    withMockLocalStorage(() => {
      const preLockLive = [
        { date: '2026-10-15', time: '11:45:00', session: 'AM' as const, set: 1450.25, value: 40001.0, source: 'AUTHENTIC_LIVE_BUFFER' },
      ];
      Top10HitMissTracker.cacheGenuineFrozenPrediction('2026-10-15', 'AM', ['00', '11'], 5, {
        currentTime: '2026-10-15T11:55:00+07:00',
        provenance: 'AUTHENTIC_LIVE_BUFFER',
        modelVersion: 'AUTO_WEIGHTED_V2',
        hasSettlement: false,
        liveObservations: preLockLive,
      });
      SetLastDigitObservationTracker.cacheGenuineFrozenSignal('2026-10-15', 'AM', ['9'], 5, {
        currentTime: '2026-10-15T11:55:00+07:00',
        provenance: 'AUTHENTIC_LIVE_BUFFER',
        hasSettlement: false,
        liveObservations: preLockLive,
      });

      const top10Tracker = new Top10HitMissTracker('TEST_PREC_V2', true);
      const setTracker = new SetLastDigitObservationTracker('TEST_PREC_SET', true);

      const settlements = [
        makeSettlement('2026-10-15', 'AM', 1450.27, 40001.0, '71'), // 2D '71', SET last digit '7'
        makeSettlement('2026-10-15', 'PM', 1451.48, 41002.0, '82'), // 2D '82', SET last digit '8'
      ];

      // Non-AUTO_WEIGHTED_V2 or unfrozen predictions rejected; D1 frozen AUTO_WEIGHTED_V2 wins over client cache
      const top10Res = top10Tracker.syncFromExistingData(
        [
          { date: '2026-10-15', session: 'AM', top10: ['71', '99'], isFrozen: true, status: 'PREDICTION_LOCKED', modelVersion: 'AUTO_WEIGHTED_V2' },
          { date: '2026-10-15', session: 'PM', top10: ['82', '00'], isFrozen: true, status: 'PREDICTION_LOCKED', modelVersion: 'ALL_TIME_FREQUENCY_V1' },
        ],
        settlements,
        { authoritativeSync: true, d1Available: true, isCompleteDataset: true, currentDate: '2026-10-16' }
      );

      assert.equal(top10Res.am.hitCount, 1);
      assert.equal(top10Res.am.total, 1);
      assert.equal(top10Res.pm.total, 0, 'Non-AUTO_WEIGHTED_V2 predictions must NOT evaluate as HIT/MISS');
      assert.equal(top10Res.tradingDays[0].pm?.status, 'NOT_EVALUABLE');

      // SET D1 signal overrides client cache ['9'] (MISS) with D1 ['7', '2'] (HIT)
      const setRes = setTracker.syncFromFrozenSignals(
        [
          { date: '2026-10-15', session: 'AM', candidates: ['7', '2'], isFrozen: true, liveObservationsCount: 12 },
        ],
        settlements,
        { authoritativeSync: true, d1Available: true, isCompleteDataset: true, currentDate: '2026-10-16' }
      );
      assert.equal(setRes.am.hitCount, 1);
      assert.equal(setRes.am.total, 1);
      assert.equal(setRes.notEvaluableRecords.length, 1);
      assert.equal(setRes.notEvaluableRecords[0].id, '2026-10-15_PM');
    });
  });

  it('5. When D1 is unavailable/empty/partial, preserves localStorage HIT/MISS records AND populates NOT_EVALUABLE slots for settled completed days', () => {
    withMockLocalStorage((storeMap) => {
      const top10Key = 'TEST_D1_DOWN_TOP10';
      const setKey = 'TEST_D1_DOWN_SET';

      const top10Tracker = new Top10HitMissTracker(top10Key, true);
      const setTracker = new SetLastDigitObservationTracker(setKey, true);

      const settlements = [
        makeSettlement('2026-10-12', 'AM', 1450.21, 40001.0, '11'),
        makeSettlement('2026-10-13', 'AM', 1451.32, 41002.0, '22'),
        makeSettlement('2026-10-14', 'AM', 1452.43, 42003.0, '33'),
      ];

      top10Tracker.recordSession('2026-10-12', 'AM', ['11'], '11');
      setTracker.recordSession('2026-10-12', 'AM', ['1'], settlements[0]);

      // D1 unavailable (authoritativeSync: false, d1Available: false) -> MUST preserve 10-12 AND fill 10-13 & 10-14 as NOT_EVALUABLE!
      const top10Summary = top10Tracker.syncFromExistingData([], settlements, {
        authoritativeSync: false,
        d1Available: false,
        isCompleteDataset: false,
        currentDate: '2026-10-15',
      });
      const setSummary = setTracker.syncFromFrozenSignals([], settlements, {
        authoritativeSync: false,
        d1Available: false,
        isCompleteDataset: false,
        currentDate: '2026-10-15',
      });

      assert.equal(JSON.parse(storeMap.get(top10Key)!).length, 1, 'localStorage record 10-12 must stay preserved when D1 is offline');
      assert.equal(JSON.parse(storeMap.get(setKey)!).length, 1, 'localStorage record 10-12 must stay preserved when D1 is offline');
      assert.equal(top10Summary.tradingDays.length, 3, 'Settled completed days 10-14 and 10-13 must populate NOT_EVALUABLE slots even when D1 is offline');
      assert.equal(top10Summary.tradingDays[0].am?.status, 'NOT_EVALUABLE');
      assert.equal(top10Summary.tradingDays[1].am?.status, 'NOT_EVALUABLE');
      assert.equal(top10Summary.tradingDays[2].am?.status, 'HIT');
      assert.equal(top10Summary.am.ratioText, 'HIT 1/1');
      assert.equal(setSummary.notEvaluableRecords.length, 2);
      assert.equal(setSummary.am.ratioText, 'AM HIT: 1/1');
    });
  });

  it('6. Strictly prevents zero-live-tick historical fabrication (missing/zero liveObservationsCount -> NOT_EVALUABLE)', () => {
    withMockLocalStorage(() => {
      // Cache rejects 0 live ticks
      SetLastDigitObservationTracker.cacheGenuineFrozenSignal('2026-10-14', 'AM', ['2', '7'], 0);
      assert.equal(SetLastDigitObservationTracker.getCachedFrozenSignals().length, 0);

      const setTracker = new SetLastDigitObservationTracker('TEST_NO_ZERO_TICK', false);
      const settlements = [
        makeSettlement('2026-10-14', 'AM', 1450.25, 40001.0, '21'),
        makeSettlement('2026-10-14', 'PM', 1451.36, 41002.0, '32'),
      ];

      const summary = setTracker.syncFromFrozenSignals(
        [
          // Zero live ticks
          { date: '2026-10-14', session: 'AM', candidates: ['2'], isFrozen: true, liveObservationsCount: 0 },
          // Missing liveObservationsCount
          { date: '2026-10-14', session: 'PM', candidates: ['3'], isFrozen: true },
        ],
        settlements,
        { authoritativeSync: true, d1Available: true, isCompleteDataset: true, currentDate: '2026-10-15' }
      );

      assert.equal(summary.sessionCount, 0);
      assert.equal(summary.am.total, 0);
      assert.equal(summary.pm.total, 0);
      assert.equal(summary.notEvaluableRecords.length, 2);
      assert.equal(summary.notEvaluableRecords[0].status, 'NOT_EVALUABLE');
      assert.equal(summary.notEvaluableRecords[1].status, 'NOT_EVALUABLE');
    });
  });
});
