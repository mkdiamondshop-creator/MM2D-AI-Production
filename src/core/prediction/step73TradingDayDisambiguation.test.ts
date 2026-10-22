import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { MarketCalendar } from '../market/marketCalendar';
import { MarketOpenGate } from '../market/marketOpenGate';
import { DataSufficiencyGate } from '../market/dataSufficiencyGate';
import { ThaiStock2dSource } from '../market/thaistock2dSource';
import { LockEngine } from './lockEngine';
import { SetLastDigitSignalV1 } from './setLastDigitSignalV1';
import { LiveObservationBuffer } from '../market/liveObservationBuffer';
import { AutoWeightedV2Engine } from './autoWeightedV2Engine';
import { VerifiedMarketRecord } from '../../types/market';

describe('MM2D V3 Step 73: Holiday Date Disambiguation & October 15 Trading Day Safety', () => {
  beforeEach(() => {
    MarketCalendar.clearHolidaysForTesting();
  });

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

  it('1. Holiday "2026-10-13" does not make "2026-10-15" a holiday', () => {
    // Register official holiday specifically for October 13
    MarketCalendar.registerOfficialHoliday('2026-10-13', 'Passing of King Bhumibol Adulyadej');

    const evalOct13 = MarketCalendar.isTradingDay('2026-10-13');
    assert.equal(evalOct13.isTradingDay, false, 'October 13 must be a holiday');
    assert.equal(evalOct13.status, 'NON_TRADING_DAY');
    assert(evalOct13.holidayName?.includes('King Bhumibol'));

    // October 15 (Thursday) must remain a normal trading day
    const evalOct15 = MarketCalendar.isTradingDay('2026-10-15');
    assert.equal(evalOct15.isTradingDay, true, 'October 15 must NOT be marked as holiday');
    assert.equal(evalOct15.status, 'PREDICTION_READY');
    assert.equal(evalOct15.holidayName, undefined);
  });

  it('2. October 15, 2026 is classified as a trading day when confirmed by authoritative data', async () => {
    const source = new ThaiStock2dSource();

    // Actual ThaiStock2D payload on October 15, 2026:
    // status: "2" (trading day), name: "NULL", live: active ticks
    const mockOct15Payload = {
      server_time: '2026-10-15 10:50:44',
      live: {
        set: '1,561.74',
        value: '26,094.08',
        time: '2026-10-15 10:50:41',
        twod: '44',
        date: '2026-10-15',
      },
      result: [],
      holiday: {
        status: '2',
        date: '2026-10-15',
        name: 'NULL',
      },
    };

    const inspected = MarketCalendar.inspectAndRegisterPayloadHoliday(mockOct15Payload, '2026-10-15');
    assert.equal(inspected.status, 'NORMAL_TRADING_DAY', 'status "2" must be recognized as NORMAL_TRADING_DAY');

    const calEval = MarketCalendar.isTradingDay('2026-10-15');
    assert.equal(calEval.isTradingDay, true, 'October 15 must be recognized as active SET trading day');

    // Lifecycle state during market open on October 15
    const clockDuringOpen = new Date('2026-10-15T10:50:44+07:00');
    const lifecycle = MarketOpenGate.resolveLifecycleState({
      targetDate: '2026-10-15',
      session: 'AM',
      currentBangkokTime: clockDuringOpen,
      hasLiveObservations: true,
      liveSourceStatus: 'SUCCESS',
    });

    assert.equal(lifecycle.isTradingDay, true);
    assert.equal(lifecycle.isMarketOpen, true);
    assert.equal(lifecycle.status, 'ANALYZING_LIVE_DATA');
  });

  it('3. October 13 and October 16 remain holidays', () => {
    // Official SET calendar dates
    MarketCalendar.registerOfficialHoliday('2026-10-13', 'King Rama IX Memorial Day');
    MarketCalendar.registerOfficialHoliday('2026-10-16', 'Special Public Holiday');

    // October 13 must be a holiday
    const oct13 = MarketCalendar.isTradingDay('2026-10-13');
    assert.equal(oct13.isTradingDay, false);
    assert.equal(oct13.status, 'NON_TRADING_DAY');
    assert.equal(oct13.holidayName, 'King Rama IX Memorial Day');

    // October 15 (Thursday) between the two holidays must remain a valid trading day
    const oct15 = MarketCalendar.isTradingDay('2026-10-15');
    assert.equal(oct15.isTradingDay, true);
    assert.equal(oct15.status, 'PREDICTION_READY');

    // October 16 (Friday) must be a holiday
    const oct16 = MarketCalendar.isTradingDay('2026-10-16');
    assert.equal(oct16.isTradingDay, false);
    assert.equal(oct16.status, 'NON_TRADING_DAY');
    assert.equal(oct16.holidayName, 'Special Public Holiday');
  });

  it('4. A null holiday name does not automatically mean the market is closed', () => {
    // Payload with holiday.name: null or "NULL" and status: "2"
    const payloadNullName = {
      server_time: '2026-10-15 11:15:00',
      live: { set: '1,562.10', value: '28,100.00', time: '11:15:00', date: '2026-10-15' },
      holiday: {
        status: '2',
        date: '2026-10-15',
        name: null,
      },
    };

    const res = MarketCalendar.inspectAndRegisterPayloadHoliday(payloadNullName, '2026-10-15');
    assert.equal(res.status, 'NORMAL_TRADING_DAY');
    assert.equal(MarketCalendar.getRegisteredHoliday('2026-10-15'), undefined);

    // Also test literal string "NULL"
    const payloadLiteralNull = {
      holiday: { status: '2', date: '2026-10-15', name: 'NULL' },
    };
    const resLiteral = MarketCalendar.inspectAndRegisterPayloadHoliday(payloadLiteralNull, '2026-10-15');
    assert.equal(resLiteral.status, 'NORMAL_TRADING_DAY');
    assert.equal(MarketCalendar.getRegisteredHoliday('2026-10-15'), undefined);
  });

  it('5. A stale holiday payload cannot override the current date\'s verified status', () => {
    // Simulate accidental or stale holiday registration for October 15
    MarketCalendar.registerOfficialHoliday('2026-10-15', 'Stale Buggy Entry');
    assert.equal(MarketCalendar.isTradingDay('2026-10-15').isTradingDay, false);

    // Now authoritative payload arrives with status "2" and live observations for October 15
    const authoritativePayload = {
      server_time: '2026-10-15 10:30:00',
      live: { set: '1,560.50', value: '25,000.00', time: '10:30:00', date: '2026-10-15' },
      holiday: { status: '2', date: '2026-10-15', name: 'NULL' },
    };

    const inspected = MarketCalendar.inspectAndRegisterPayloadHoliday(authoritativePayload, '2026-10-15');
    assert.equal(inspected.status, 'NORMAL_TRADING_DAY');

    // The stale entry must be purged and October 15 must be restored as an active trading day
    const updatedEval = MarketCalendar.isTradingDay('2026-10-15');
    assert.equal(updatedEval.isTradingDay, true, 'Stale holiday must be cleared by authoritative trading day verification');
    assert.equal(MarketCalendar.getRegisteredHoliday('2026-10-15'), undefined);
  });

  it('6. An unverified current status does not falsely display a confirmed holiday', () => {
    // When upstream holiday payload is absent or unverified on a regular weekday:
    const unverifiedPayload = {
      server_time: '2026-10-15 09:00:00',
      live: { set: '--', value: '--', time: '--', date: '2026-10-15' },
      holiday: null,
    };

    const statusRes = MarketCalendar.inspectAndRegisterPayloadHoliday(unverifiedPayload, '2026-10-15');
    assert.equal(statusRes.status, 'STATUS_UNVERIFIED');

    // MarketCalendar does NOT have October 15 registered as a confirmed holiday
    const registered = MarketCalendar.getRegisteredHoliday('2026-10-15');
    assert.equal(registered, undefined, 'Unverified status must NOT register a confirmed holiday');

    // And before market open (09:00 BKK), lifecycle state is MARKET_NOT_OPEN, NOT a holiday
    const lifecycle = MarketOpenGate.resolveLifecycleState({
      targetDate: '2026-10-15',
      session: 'AM',
      currentBangkokTime: new Date('2026-10-15T09:00:00+07:00'),
    });

    assert.equal(lifecycle.status, 'MARKET_NOT_OPEN');
    assert.equal(lifecycle.isTradingDay, true);
    assert.equal(lifecycle.isMarketOpen, false);
  });

  it('7. Existing holiday prediction suppression and AM/PM lock rules remain correct', () => {
    // On holiday (October 13):
    MarketCalendar.registerOfficialHoliday('2026-10-13', 'King Bhumibol Memorial Day');

    // Predictions are strictly blocked
    const lockHol = LockEngine.getOrFreezePrediction(
      createMockHistorical(10),
      '2026-10-13',
      'AM',
      undefined,
      new Date('2026-10-13T12:00:00+07:00')
    );
    assert.equal(lockHol.output.status, 'NON_TRADING_DAY');
    assert.equal(lockHol.output.top1, '--');

    // SetLastDigitSignalV1 on holiday returns MARKET_CLOSED and 0 candidates
    const setSigHol = SetLastDigitSignalV1.predict({
      targetDate: '2026-10-13',
      session: 'AM',
      historicalRecords: [],
      currentTime: new Date('2026-10-13T10:30:00+07:00'),
    });
    assert.equal(setSigHol.status, 'MARKET_CLOSED');
    assert.equal(setSigHol.candidates.length, 0);

    // On valid trading day (October 15):
    const liveTicks = [{ time: '11:15:00', set: 1561.74, value: 26094.08 }];
    const history = createMockHistorical(20);

    // AM lock is at 12:00:00 BKK
    assert.equal(LockEngine.isSessionLocked('2026-10-15', 'AM', new Date('2026-10-15T11:59:59+07:00')), false);
    assert.equal(LockEngine.isSessionLocked('2026-10-15', 'AM', new Date('2026-10-15T12:00:00+07:00')), true);

    // PM lock is at 16:00:00 BKK
    assert.equal(LockEngine.isSessionLocked('2026-10-15', 'PM', new Date('2026-10-15T15:59:59+07:00')), false);
    assert.equal(LockEngine.isSessionLocked('2026-10-15', 'PM', new Date('2026-10-15T16:00:00+07:00')), true);

    // Locked prediction at lock cutoff freezes valid V3 candidates
    const lockedPred = LockEngine.getOrFreezePrediction(
      history,
      '2026-10-15',
      'AM',
      liveTicks,
      new Date('2026-10-15T12:00:00+07:00')
    );
    assert.equal(lockedPred.output.status, 'PREDICTION_LOCKED');
    assert.equal(lockedPred.output.candidates.length, 100);
    assert(lockedPred.output.top1 !== '--');
  });
});
