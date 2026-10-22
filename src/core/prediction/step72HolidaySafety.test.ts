import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MarketCalendar } from '../market/marketCalendar';
import { MarketOpenGate } from '../market/marketOpenGate';
import { DataSufficiencyGate } from '../market/dataSufficiencyGate';
import { ThaiStock2dSource } from '../market/thaistock2dSource';
import { AutoWeightedV2Engine } from './autoWeightedV2Engine';
import { AutoWeightedV2ShadowValidator } from './autoWeightedV2ShadowValidator';
import { SetLastDigitSignalV1 } from './setLastDigitSignalV1';
import { LockEngine } from './lockEngine';
import { LiveObservationBuffer } from '../market/liveObservationBuffer';
import { VerifiedMarketRecord } from '../../types/market';

describe('MM2D V3 Step 72: Market Holiday Detection & Prediction Safety Audit', () => {
  const createMockHistorical = (count: number = 20): VerifiedMarketRecord[] => {
    const list: VerifiedMarketRecord[] = [];
    for (let i = 1; i <= count; i++) {
      const d = '2026-09-' + String(i).padStart(2, '0');
      const sDigitAM = i % 10;
      const vDigitAM = (i * 3) % 10;
      const twodAM = `${sDigitAM}${vDigitAM}`;
      list.push({
        id: `rec_${d}_AM`,
        date: d,
        time: '12:01:00',
        session: 'AM',
        isSettlement: true,
        setRaw: `1,580.${sDigitAM}0`,
        valueRaw: `42,15${vDigitAM}.20`,
        setNumeric: 1580 + sDigitAM * 0.1,
        valueNumeric: 42150 + vDigitAM,
        twod: twodAM,
        historyId: `h_${d}_AM`,
        verifiedAt: `${d}T12:01:00Z`,
        mathematicalCheck: {
          setLastDigit: String(sDigitAM),
          valueLastDigitBeforeDecimal: String(vDigitAM),
          derived2D: twodAM,
          isMathematicallyConsistent: true,
        },
      });
    }
    return list;
  };

  it('1. October 13, 2026 is recognized as an official Thai market holiday from upstream payload', async () => {
    // Upstream live payload fixture containing official holiday block
    const mockPayload = {
      server_time: '2026-10-13 14:15:58',
      live: { set: '--', value: '--', time: '--', twod: '--', date: '2026-10-13' },
      holiday: {
        status: '1',
        date: '2026-10-13',
        name: 'H.M. King Bhumibol Adulyadej the Great Memorial Day',
      },
    };

    const registered = MarketCalendar.inspectAndRegisterPayloadHoliday(mockPayload, '2026-10-13');
    assert.equal(registered.status, 'HOLIDAY');

    const evalRes = MarketCalendar.isTradingDay('2026-10-13');
    assert.equal(evalRes.isTradingDay, false);
    assert.equal(evalRes.status, 'NON_TRADING_DAY');
    assert(evalRes.holidayName?.includes('King Bhumibol'));
  });

  it('2. A verified holiday never displays TRADING DAY or MARKET OPEN', () => {
    MarketCalendar.registerOfficialHoliday('2026-10-13', 'King Bhumibol Memorial Day');

    const clockDuringDay = new Date('2026-10-13T11:00:00+07:00'); // Normally during active AM trading
    const amState = MarketOpenGate.resolveLifecycleState({
      targetDate: '2026-10-13',
      session: 'AM',
      currentBangkokTime: clockDuringDay,
      historicalRecords: [],
    });

    assert.equal(amState.isTradingDay, false, 'Holiday must NOT be a trading day');
    assert.equal(amState.isMarketOpen, false, 'Holiday market must NOT be open');
    assert.equal(amState.status, 'NON_TRADING_DAY');
  });

  it('3. AM and PM current-day prediction numbers are suppressed on holidays', () => {
    MarketCalendar.registerOfficialHoliday('2026-10-13', 'King Bhumibol Memorial Day');
    const history = createMockHistorical(10);
    const buffer = new LiveObservationBuffer();

    const amSufficiency = DataSufficiencyGate.evaluate({
      session: 'AM',
      targetDate: '2026-10-13',
      currentBangkokTime: new Date('2026-10-13T14:00:00+07:00'),
      buffer,
      isSessionLocked: true,
      hasOfficialResult: false,
    });

    assert.equal(amSufficiency.isPredictionPermitted, false, 'Prediction must NOT be permitted on holiday');

    // AutoWeightedV2ShadowValidator throws error or blocks prediction generation on non-trading day
    assert.throws(() => {
      AutoWeightedV2ShadowValidator.getOrFreezeShadowPrediction(
        history,
        '2026-10-13',
        'AM',
        [],
        new Date('2026-10-13T14:00:00+07:00')
      );
    });
  });

  it('4. Stale previous-day predictions cannot appear as today\'s predictions', () => {
    MarketCalendar.registerOfficialHoliday('2026-10-13', 'King Bhumibol Memorial Day');

    // LockEngine verifies non-trading day and returns status NON_TRADING_DAY with top1 = '--'
    const lockRes = LockEngine.getOrFreezePrediction(
      createMockHistorical(10),
      '2026-10-13',
      'AM',
      undefined,
      new Date('2026-10-13T12:00:00+07:00')
    );

    assert.equal(lockRes.output.status, 'NON_TRADING_DAY');
    assert.equal(lockRes.output.top1, '--');
    assert.equal(lockRes.output.candidates.length, 0);
  });

  it('5. Missing or unverifiable holiday status does not incorrectly activate predictions without live data', () => {
    const buffer = new LiveObservationBuffer();
    // 0 observations in buffer during open market window
    const suff = DataSufficiencyGate.evaluate({
      session: 'AM',
      targetDate: '2026-10-14', // regular weekday
      currentBangkokTime: new Date('2026-10-14T10:30:00+07:00'),
      buffer,
      isSessionLocked: false,
      hasOfficialResult: false,
    });

    assert.equal(suff.state, 'AWAITING_DATA');
    assert.equal(suff.isPredictionPermitted, false, 'No prediction permitted without authentic live observations');
  });

  it('6. Missing live SET or Value prevents current-day prediction generation', () => {
    const history = createMockHistorical(10);
    // When live feed is empty on a trading day, AutoWeightedV2Engine produces distribution, but LockEngine suppresses it before lock
    const lockEngineRes = LockEngine.getOrFreezePrediction(
      history,
      '2026-10-14',
      'AM',
      [], // Empty live feed
      new Date('2026-10-14T10:30:00+07:00')
    );

    assert.equal(lockEngineRes.output.status, 'WAITING_FOR_LIVE_DATA');
    assert.equal(lockEngineRes.output.top1, '--');
  });

  it('7. Normal verified trading days still follow the existing AM/PM prediction workflow', () => {
    // Normal weekday (2026-10-14 Wednesday)
    assert.equal(MarketCalendar.isWeekend('2026-10-14'), false);
    const dayEval = MarketCalendar.isTradingDay('2026-10-14');
    assert.equal(dayEval.isTradingDay, true);

    const history = createMockHistorical(20);
    const liveTicks = [{ time: '11:15:00', set: 1582.40, value: 43200.00 }];
    const pred = AutoWeightedV2Engine.predict(history, '2026-10-14', 'AM', liveTicks);
    assert(typeof pred.top1 === 'string' && pred.top1.length === 2);
    assert.equal(pred.candidates.length, 100);
  });

  it('8. Prediction locks use the exact established BKK/MMT times (AM: 12:00 BKK / 11:30 MMT; PM: 16:00 BKK / 15:30 MMT)', () => {
    // 11:59:59 BKK -> AM Not locked
    assert.equal(LockEngine.isSessionLocked('2026-10-14', 'AM', new Date('2026-10-14T11:59:59+07:00')), false);
    // 12:00:00 BKK -> AM Locked
    assert.equal(LockEngine.isSessionLocked('2026-10-14', 'AM', new Date('2026-10-14T12:00:00+07:00')), true);

    // 15:59:59 BKK -> PM Not locked
    assert.equal(LockEngine.isSessionLocked('2026-10-14', 'PM', new Date('2026-10-14T15:59:59+07:00')), false);
    // 16:00:00 BKK -> PM Locked
    assert.equal(LockEngine.isSessionLocked('2026-10-14', 'PM', new Date('2026-10-14T16:00:00+07:00')), true);
  });

  it('9. Locked predictions remain unchanged after the lock', () => {
    AutoWeightedV2ShadowValidator.clearFrozenSnapshotsForTesting();
    const history = createMockHistorical(20);
    const preLockTicks = [{ time: '11:15:00', set: 1582.40, value: 43200.00 }];

    const locked1 = AutoWeightedV2ShadowValidator.getOrFreezeShadowPrediction(
      history,
      '2026-10-14',
      'AM',
      preLockTicks,
      new Date('2026-10-14T12:00:00+07:00')
    );

    // Post-lock tick with completely different values
    const postLockTicks = [
      ...preLockTicks,
      { time: '12:00:30', set: 1599.99, value: 99999.99 },
    ];

    const locked2 = AutoWeightedV2ShadowValidator.getOrFreezeShadowPrediction(
      history,
      '2026-10-14',
      'AM',
      postLockTicks,
      new Date('2026-10-14T12:00:35+07:00')
    );

    assert.equal(locked1.top1, locked2.top1);
    assert.deepEqual(locked1.top10, locked2.top10);
  });

  it('10. SetLastDigitSignalV1 returns MARKET_CLOSED and 0 candidates on a holiday', () => {
    MarketCalendar.registerOfficialHoliday('2026-10-13', 'King Bhumibol Memorial Day');
    const holidayClock = new Date('2026-10-13T10:30:00+07:00');

    const elig = SetLastDigitSignalV1.resolveEligibility({
      currentTime: holidayClock,
    });

    assert.equal(elig.isTradingDay, false);
    assert.equal(elig.isMarketClosed, true);
    assert.equal(elig.targetDate, null);

    const sig = SetLastDigitSignalV1.predict({
      targetDate: '2026-10-13',
      session: 'AM',
      historicalRecords: [],
      currentTime: holidayClock,
    });

    assert.equal(sig.candidates.length, 0);
    assert.equal(sig.status, 'MARKET_CLOSED');
  });
});
