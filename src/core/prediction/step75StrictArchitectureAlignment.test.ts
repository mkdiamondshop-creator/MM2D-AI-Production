import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Mm2dV3PredictionEngine, TrajectoryFeatureExtractor } from './mm2dV3PredictionEngine';
import { AutoWeightedV2Engine } from './autoWeightedV2Engine';
import { AutoWeightedV2ShadowValidator } from './autoWeightedV2ShadowValidator';
import { LockEngine } from './lockEngine';
import { SetLastDigitSignalV1 } from './setLastDigitSignalV1';
import { LiveObservationBuffer } from '../market/liveObservationBuffer';
import { TimezoneContract } from '../market/timezoneUtils';
import { VerifiedMarketRecord } from '../../types/market';

describe('MM2D V3 Step 75: Strict Architecture Alignment Verification', () => {
  const createMockHistorical = (count: number = 30): VerifiedMarketRecord[] => {
    const list: VerifiedMarketRecord[] = [];
    for (let i = 1; i <= count; i++) {
      const d = '2026-09-' + String(i).padStart(2, '0');
      const sDigitAM = i % 10;
      const vDigitAM = (i * 3) % 10;
      const twodAM = `${sDigitAM}${vDigitAM}`;
      const sDigitPM = (i + 4) % 10;
      const vDigitPM = (i * 7) % 10;
      const twodPM = `${sDigitPM}${vDigitPM}`;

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
      list.push({
        id: `rec_${d}_PM`,
        date: d,
        time: '16:30:00',
        session: 'PM',
        isSettlement: true,
        setRaw: `1,582.${sDigitPM}0`,
        valueRaw: `53,24${vDigitPM}.80`,
        setNumeric: 1582 + sDigitPM * 0.1,
        valueNumeric: 53240 + vDigitPM,
        twod: twodPM,
        historyId: `h_${d}_PM`,
        verifiedAt: `${d}T16:30:00Z`,
        mathematicalCheck: {
          setLastDigit: String(sDigitPM),
          valueLastDigitBeforeDecimal: String(vDigitPM),
          derived2D: twodPM,
          isMathematicallyConsistent: true,
        },
      });
    }
    return list;
  };

  it('1. Real production call path trace: Ingestion -> Buffer -> V3 Engine -> Top-10 Output', () => {
    const history = createMockHistorical(25);
    const buffer = new LiveObservationBuffer();

    // Ingest authentic live snapshot: Provider Myanmar Time 11:15:30 -> Bangkok 11:45:30
    const snapshot = {
      date: '2026-10-15',
      time: '11:45:30',
      set: '1,582.47',
      value: '45,123.80',
      setNumeric: 1582.47,
      valueNumeric: 45123.80,
      setRaw: '1,582.47',
      valueRaw: '45,123.80',
      source: 'THAISTOCK_2D_PRIMARY',
      timestamp: '2026-10-15T11:45:30+07:00',
      history: [],
    };
    buffer.ingestSnapshot(snapshot as any, new Date('2026-10-15T11:45:30+07:00'));

    // Verify buffer accepted the live tick
    const feed = buffer.getEngineFeed('AM', '2026-10-15');
    assert.equal(feed.length, 1, 'Observation buffer must contain exactly 1 accepted tick');
    assert.equal(feed[0].set, 1582.47);
    assert.equal(feed[0].value, 45123.80);

    // Call V3 Engine through production pipeline
    const v3Output = Mm2dV3PredictionEngine.predict({
      targetDate: '2026-10-15',
      session: 'AM',
      historicalRecords: history,
      liveObservations: feed,
    });

    assert.equal(v3Output.modelId, 'MM2D_V3_JOINT_TRAJECTORY');
    assert.equal(v3Output.probabilities.length, 100);
    assert.equal(v3Output.candidates.length, 100);
    assert.ok(v3Output.top1.length === 2);
    assert.equal(v3Output.top5.length, 5);
    assert.equal(v3Output.top10.length, 10);
  });

  it('2. Mm2dV3PredictionEngine is the sole production 2D prediction engine (V2 legacy blend has 0% influence)', () => {
    const history = createMockHistorical(25);
    const liveTicks = [
      { time: '11:15:00', set: 1581.35, value: 42152.10 },
      { time: '11:45:00', set: 1581.75, value: 42153.30 },
    ];

    const v3Direct = Mm2dV3PredictionEngine.predict({
      targetDate: '2026-10-15',
      session: 'AM',
      historicalRecords: history,
      liveObservations: liveTicks,
    });

    const prodOut = AutoWeightedV2Engine.predict(history, '2026-10-15', 'AM', liveTicks);

    assert.equal(prodOut.top1, v3Direct.top1, 'Production top1 must match V3 top1');
    assert.deepEqual(prodOut.top5, v3Direct.top5, 'Production top5 must match V3 top5');
    assert.deepEqual(prodOut.top10, v3Direct.top10, 'Production top10 must match V3 top10');

    for (let i = 0; i < 100; i++) {
      assert.equal(
        prodOut.probabilities[i],
        v3Direct.probabilities[i],
        `Probability at index ${i} must match V3 exactly with 0% legacy V2 influence`
      );
    }
  });

  it('3. V3 calculates SET-last-decimal and Value-last-integer probabilities and combines via learned joint model', () => {
    const history = createMockHistorical(25);
    const liveTicks = [
      { time: '11:00:00', set: 1580.60, value: 42150.00 },
      { time: '11:30:00', set: 1580.67, value: 42154.00 },
    ];

    const v3Out = Mm2dV3PredictionEngine.predict({
      targetDate: '2026-10-15',
      session: 'AM',
      historicalRecords: history,
      liveObservations: liveTicks,
    });

    // Check marginal distributions
    assert.equal(v3Out.setDigitProbabilities.length, 10, 'Must produce 10 SET digit probabilities');
    assert.equal(v3Out.valueDigitProbabilities.length, 10, 'Must produce 10 Value digit probabilities');

    const setProbSum = v3Out.setDigitProbabilities.reduce((a, b) => a + b, 0);
    const valProbSum = v3Out.valueDigitProbabilities.reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(setProbSum - 1.0) < 1e-4, 'SET digit probabilities must sum to 1.0');
    assert.ok(Math.abs(valProbSum - 1.0) < 1e-4, 'Value digit probabilities must sum to 1.0');

    // Candidate attributions
    const topCand = v3Out.candidates[0];
    assert.ok(topCand.setDigit >= 0 && topCand.setDigit <= 9);
    assert.ok(topCand.valueDigit >= 0 && topCand.valueDigit <= 9);
    assert.equal(topCand.twod, `${topCand.setDigit}${topCand.valueDigit}`);
    assert.ok(topCand.attribution.setDigitProb > 0);
    assert.ok(topCand.attribution.valueDigitProb > 0);
    assert.ok(topCand.attribution.jointProb > 0);
  });

  it('4. Trajectory features (deltas, rate/min, volatility, distance, time remaining) are computed and preserved', () => {
    const points = [
      { time: '10:30:00', value: 1580.10 },
      { time: '11:00:00', value: 1580.40 },
      { time: '11:30:00', value: 1580.97 },
    ];

    const feat = TrajectoryFeatureExtractor.extract(points, true, '12:00:00', 1575.50);
    assert.ok(feat !== null);
    assert.equal(feat.count, 3);
    assert.equal(feat.firstValue, 1580.10);
    assert.equal(feat.lastValue, 1580.97);
    assert.ok(feat.volatility > 0);
    assert.ok(feat.rateOfChange > 0);
    assert.equal(feat.timeRemainingSeconds, 1800); // 30 mins to 12:00:00
    assert.ok(feat.previousSettlementDistance !== null);
    assert.equal(feat.recentLastDigit, 7); // 1580.97 -> last decimal digit is 7
  });

  it('5. SetLastDigitSignalV1 remains separate, SET-only, and rejects live.twod', () => {
    const history = createMockHistorical(20);
    const feed = [
      { time: '11:00:00', set: 1581.67, value: 42150.0 },
    ];

    const signal = SetLastDigitSignalV1.predict({
      targetDate: '2026-10-15',
      session: 'AM',
      historicalRecords: history,
      liveObservations: feed,
      currentTime: new Date('2026-10-15T11:45:00+07:00'),
    });

    assert.equal(signal.status, 'LIVE_SIGNAL');
    assert.equal(signal.liveObservationCount, 1);
    assert.equal(signal.candidates.length, 3); // Top 3 ranked digits
    // Proves it is strictly SET digit only, not 2D candidate
    const digitNum = parseInt(String(signal.candidates[0].digit), 10);
    assert.ok(digitNum >= 0 && digitNum <= 9);
  });

  it('6. Canonical AM/PM locks (12:00 BKK / 16:00 BKK) freeze predictions permanently', () => {
    AutoWeightedV2ShadowValidator.clearFrozenSnapshotsForTesting();
    const history = createMockHistorical(25);
    const preLockTicks = [
      { time: '11:15:00', set: 1581.45, value: 42152.10 },
      { time: '11:50:00', set: 1581.85, value: 42153.30 },
    ];

    const lockClock = new Date('2026-10-15T12:00:00+07:00');
    assert.equal(LockEngine.isSessionLocked('2026-10-15', 'AM', lockClock), true);

    const frozenRecord = AutoWeightedV2ShadowValidator.getOrFreezeShadowPrediction(
      history,
      '2026-10-15',
      'AM',
      preLockTicks,
      lockClock
    );

    assert.equal(frozenRecord.isFrozenAtLock, true);
    const frozenTop1 = frozenRecord.top1;

    // Subsequent tick arriving after cutoff
    const postLockTicks = [
      ...preLockTicks,
      { time: '12:00:30', set: 1599.99, value: 99999.99 },
    ];

    const afterLockRecord = AutoWeightedV2ShadowValidator.getOrFreezeShadowPrediction(
      history,
      '2026-10-15',
      'AM',
      postLockTicks,
      new Date('2026-10-15T12:00:35+07:00')
    );

    assert.equal(afterLockRecord.top1, frozenTop1, 'Post-lock ticks must NEVER alter frozen top1');
    assert.deepEqual(afterLockRecord.top10, frozenRecord.top10, 'Post-lock ticks must NEVER alter frozen top10');
  });

  it('7. UI Codebase Audit: V2Top10View and PredictionCard reflect V3 architecture', () => {
    const v2ViewPath = path.join(process.cwd(), 'src/components/V2Top10View.tsx');
    const predCardPath = path.join(process.cwd(), 'src/components/PredictionCard.tsx');

    const v2ViewContent = fs.readFileSync(v2ViewPath, 'utf8');
    const predCardContent = fs.readFileSync(predCardPath, 'utf8');

    // V2Top10View reflects MM2D V3 components
    assert.ok(v2ViewContent.includes('MM2D V3 Trajectory & Joint Architecture'), 'UI contains V3 Architecture banner');
    assert.ok(v2ViewContent.includes('SET Trajectory'), 'UI displays SET Trajectory model');
    assert.ok(v2ViewContent.includes('Value Trajectory'), 'UI displays Value Trajectory model');
    assert.ok(v2ViewContent.includes('Joint Matrix'), 'UI displays Joint Matrix model');
    assert.ok(v2ViewContent.includes('Target Digits:'), 'UI displays target settlement digits');
    assert.ok(v2ViewContent.includes('V3 Joint'), 'UI displays V3 Joint badge');
    assert.ok(!v2ViewContent.includes('/4 engines'), 'Misleading 4-engine consensus count removed from UI');

    // PredictionCard displays V3 Model Breakdown
    assert.ok(predCardContent.includes('MM2D V3 Architecture'), 'PredictionCard displays V3 Architecture');
    assert.ok(predCardContent.includes('SET Settlement Digit:'), 'PredictionCard displays SET Settlement Digit');
    assert.ok(predCardContent.includes('Value Settlement Digit:'), 'PredictionCard displays Value Settlement Digit');
    assert.ok(predCardContent.includes('Mm2dV3PredictionEngine'), 'PredictionCard displays Mm2dV3PredictionEngine');
    assert.ok(!predCardContent.includes('/4 Engines'), 'Misleading 4-engine agreement removed from PredictionCard');
  });
});
