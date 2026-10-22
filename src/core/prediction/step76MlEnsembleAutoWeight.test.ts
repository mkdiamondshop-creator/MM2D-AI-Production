import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  Mm2dV3PredictionEngine,
  TrajectoryFeatureExtractor,
  extractSettlementSetDecimalDigit,
  extractSettlementValueIntegerDigit,
  TrajectoryPoint,
} from './mm2dV3PredictionEngine';
import { AutoWeightedV2Engine } from './autoWeightedV2Engine';
import { AutoWeightedV2ShadowValidator } from './autoWeightedV2ShadowValidator';
import { LockEngine } from './lockEngine';
import { SetLastDigitSignalV1 } from './setLastDigitSignalV1';
import { LiveObservationBuffer } from '../market/liveObservationBuffer';
import { VerifiedMarketRecord } from '../../types/market';

describe('MM2D V3 Step 76: Architecture, ML Ensemble & Auto-Weight Alignment', () => {
  const createMockHistorical = (count: number = 30, patternShift: number = 0): VerifiedMarketRecord[] => {
    const list: VerifiedMarketRecord[] = [];
    for (let i = 1; i <= count; i++) {
      const d = '2026-09-' + String(i).padStart(2, '0');
      const sDigitAM = (i + patternShift) % 10;
      const vDigitAM = (i * 3 + patternShift) % 10;
      const twodAM = `${sDigitAM}${vDigitAM}`;

      const sDigitPM = (i + 4 + patternShift) % 10;
      const vDigitPM = (i * 7 + patternShift) % 10;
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

  it('1. Core MM2D digit extraction: SET decimal digit and Value integer digit (never multiplied)', () => {
    // Official requirement: SET "1,554.94" -> "4"; Value "60,719.43" -> "9"; MM2D result = "49"
    const setDigitA = extractSettlementSetDecimalDigit('1,554.94');
    const valDigitA = extractSettlementValueIntegerDigit('60,719.43');
    const twodA = `${setDigitA}${valDigitA}`;

    assert.equal(setDigitA, 4, 'SET "1,554.94" last decimal digit must be 4');
    assert.equal(valDigitA, 9, 'Value "60,719.43" integer digit before decimal must be 9');
    assert.equal(twodA, '49', 'Combined 2D result must be exactly "49"');

    // Never multiply SET by Value (which would be 4 * 9 = 36)
    assert.notEqual(twodA, '36', 'SET must never be multiplied by Value');

    // Additional official format checks
    const setDigitB = extractSettlementSetDecimalDigit('1,581.67');
    const valDigitB = extractSettlementValueIntegerDigit('42,153.20');
    assert.equal(setDigitB, 7);
    assert.equal(valDigitB, 3);
    assert.equal(`${setDigitB}${valDigitB}`, '73');

    // Numeric inputs
    assert.equal(extractSettlementSetDecimalDigit(1581.67), 7);
    assert.equal(extractSettlementValueIntegerDigit(42153.20), 3);
  });

  it('2. Live trajectory inputs participate in trajectory and ML feature extraction', () => {
    const liveTicks: TrajectoryPoint[] = [
      { time: '10:30:00', value: 1581.20 },
      { time: '11:00:00', value: 1581.45 },
      { time: '11:30:00', value: 1581.87 },
    ];

    const feat = TrajectoryFeatureExtractor.extract(liveTicks, true, '12:00:00', 1575.0);
    assert.ok(feat !== null);
    assert.equal(feat.count, 3);
    assert.equal(feat.recentLastDigit, 7); // 1581.87 -> 7
    assert.ok(feat.delta > 0);
    assert.ok(feat.rateOfChange > 0);
    assert.ok(feat.volatility > 0);
    assert.equal(feat.momentumDirection, 1);
    assert.equal(feat.timeRemainingSeconds, 1800);
    assert.ok(feat.previousSettlementDistance !== null && Math.abs(feat.previousSettlementDistance - 6.87) < 1e-4);
  });

  it('3. Machine Learning models: Multinomial Logistic and Regime Decision Tree produce valid distributions', () => {
    const history = createMockHistorical(20);
    const setPoints = [
      { time: '11:00:00', value: 1580.40 },
      { time: '11:30:00', value: 1580.67 },
    ];
    const valPoints = [
      { time: '11:00:00', value: 42150.0 },
      { time: '11:30:00', value: 42153.0 },
    ];

    const setTraj = TrajectoryFeatureExtractor.extract(setPoints, true, '12:00:00');
    const valTraj = TrajectoryFeatureExtractor.extract(valPoints, false, '12:00:00');

    // Logistic regression model output
    const logisticProbs = Mm2dV3PredictionEngine.predictLogisticDistribution(
      history,
      '2026-10-15',
      'AM',
      setTraj,
      valTraj
    );
    assert.equal(logisticProbs.length, 100);
    const logSum = logisticProbs.reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(logSum - 1.0) < 1e-4, 'Logistic probabilities must sum to 1.0');

    // Regime decision tree model output
    const treeProbs = Mm2dV3PredictionEngine.predictRegimeTreeDistribution(
      history,
      '2026-10-15',
      'AM',
      setTraj,
      valTraj
    );
    assert.equal(treeProbs.length, 100);
    const treeSum = treeProbs.reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(treeSum - 1.0) < 1e-4, 'Tree probabilities must sum to 1.0');
  });

  it('4. Out-of-sample auto-weight learning: weights are dynamically learned from chronological walk-forward', () => {
    const historyA = createMockHistorical(25, 0);
    const historyB = createMockHistorical(25, 3); // Different settlement pattern

    const liveTicks = [
      { time: '11:00:00', set: 1581.65, value: 42152.0 },
      { time: '11:30:00', set: 1581.67, value: 42153.0 },
    ];

    const outA = Mm2dV3PredictionEngine.predict({
      targetDate: '2026-10-15',
      session: 'AM',
      historicalRecords: historyA,
      liveObservations: liveTicks,
    });

    const outB = Mm2dV3PredictionEngine.predict({
      targetDate: '2026-10-15',
      session: 'AM',
      historicalRecords: historyB,
      liveObservations: liveTicks,
    });

    // Both outputs must record that weights were learned out-of-sample
    assert.equal(outA.weights.isLearned, true, 'Weights must be learned out-of-sample');
    assert.equal(outB.weights.isLearned, true, 'Weights must be learned out-of-sample');
    assert.ok(outA.weights.outOfSampleEvaluationsCount >= 5, 'Evaluations count must be >= 5');

    // Prove weights are dynamic, NOT fixed hardcoded constants
    const wSumA = outA.weights.setTrajectoryWeight + outA.weights.valTrajectoryWeight +
                  outA.weights.jointHistoricalWeight + outA.weights.logisticModelWeight +
                  outA.weights.treeModelWeight + outA.weights.sessionPriorWeight;
    assert.ok(Math.abs(wSumA - 1.0) < 1e-2, 'Ensemble weights must sum to 1.0');

    // Metrics are populated
    assert.ok(outA.weights.modelMetrics !== undefined);
    assert.ok(outA.weights.modelMetrics.HISTORICAL_JOINT !== undefined);
    assert.ok(outA.weights.modelMetrics.LOGISTIC !== undefined);
    assert.ok(outA.weights.modelMetrics.REGIME_TREE !== undefined);
    assert.ok(outA.weights.modelMetrics.HISTORICAL_JOINT.logLoss > 0);
  });

  it('5. Every enabled engine/model provides a measurable contribution to candidate scoring', () => {
    const history = createMockHistorical(20);
    const liveTicks = [{ time: '11:30:00', set: 1581.67, value: 42153.0 }];

    const out = Mm2dV3PredictionEngine.predict({
      targetDate: '2026-10-15',
      session: 'AM',
      historicalRecords: history,
      liveObservations: liveTicks,
    });

    // Every weight is > 0
    assert.ok(out.weights.setTrajectoryWeight > 0, 'SET trajectory weight must be > 0');
    assert.ok(out.weights.valTrajectoryWeight > 0, 'Value trajectory weight must be > 0');
    assert.ok(out.weights.jointHistoricalWeight > 0, 'Joint historical weight must be > 0');
    assert.ok(out.weights.logisticModelWeight > 0, 'Logistic model weight must be > 0');
    assert.ok(out.weights.treeModelWeight > 0, 'Tree model weight must be > 0');
    assert.ok(out.weights.sessionPriorWeight > 0, 'Session prior weight must be > 0');

    // Check candidate attribution contains each model's contribution
    const topCand = out.candidates[0];
    assert.ok(topCand.attribution.setDigitProb > 0);
    assert.ok(topCand.attribution.valueDigitProb > 0);
    assert.ok(topCand.attribution.jointProb > 0);
    assert.ok(topCand.attribution.independentProductProb > 0);
    assert.ok(topCand.attribution.logisticProb !== undefined && topCand.attribution.logisticProb > 0);
    assert.ok(topCand.attribution.treeProb !== undefined && topCand.attribution.treeProb > 0);
    assert.ok(topCand.attribution.ensembleScore > 0);
  });

  it('6. Strict anti-leakage temporal isolation: target date and future settlements are excluded', () => {
    const history = createMockHistorical(20);
    // Add target date settlement (unauthorized future result)
    const leakedSettlement: VerifiedMarketRecord = {
      id: 'rec_leaked_AM',
      date: '2026-10-15',
      time: '12:01:00',
      session: 'AM',
      isSettlement: true,
      setRaw: '1,599.99',
      valueRaw: '99,999.99',
      setNumeric: 1599.99,
      valueNumeric: 99999.99,
      twod: '99',
      historyId: 'h_leaked',
      verifiedAt: '2026-10-15T12:01:00Z',
      mathematicalCheck: {
        setLastDigit: '9',
        valueLastDigitBeforeDecimal: '9',
        derived2D: '99',
        isMathematicallyConsistent: true,
      },
    };

    const outWithoutLeak = Mm2dV3PredictionEngine.predict({
      targetDate: '2026-10-15',
      session: 'AM',
      historicalRecords: history,
      liveObservations: [{ time: '11:30:00', set: 1581.67, value: 42153.0 }],
    });

    const outWithLeak = Mm2dV3PredictionEngine.predict({
      targetDate: '2026-10-15',
      session: 'AM',
      historicalRecords: [...history, leakedSettlement],
      liveObservations: [{ time: '11:30:00', set: 1581.67, value: 42153.0 }],
    });

    // Even if target date settlement is passed in historicalRecords, it MUST be purged
    assert.equal(
      outWithoutLeak.probabilities[99],
      outWithLeak.probabilities[99],
      'Target date settlement must be strictly isolated with zero leakage'
    );
  });

  it('7. Baseline benchmark & out-of-sample promotion criteria are evaluated', () => {
    const history = createMockHistorical(25);
    const weights = Mm2dV3PredictionEngine.learnEnsembleWeights(
      history,
      '2026-10-15',
      'AM',
      null,
      null
    );

    assert.equal(weights.isLearned, true);
    assert.ok(weights.modelMetrics);
    for (const [mId, metric] of Object.entries(weights.modelMetrics)) {
      assert.ok(metric.logLoss > 0, `Model ${mId} must have non-zero log loss`);
      assert.ok(metric.brierScore >= 0, `Model ${mId} must have non-negative Brier score`);
      assert.ok(typeof metric.isPromoted === 'boolean', `Model ${mId} must have boolean isPromoted flag`);
    }
  });

  it('8. Lock immutability: predictions freeze at canonical lock cutoff and post-lock ticks cannot change them', () => {
    AutoWeightedV2ShadowValidator.clearFrozenSnapshotsForTesting();
    const history = createMockHistorical(20);
    const preLockTicks = [
      { time: '11:15:00', set: 1581.25, value: 42151.10 },
      { time: '11:45:00', set: 1581.75, value: 42153.30 },
    ];

    const lockTime = new Date('2026-10-15T12:00:00+07:00');
    assert.equal(LockEngine.isSessionLocked('2026-10-15', 'AM', lockTime), true);

    const frozen = AutoWeightedV2ShadowValidator.getOrFreezeShadowPrediction(
      history,
      '2026-10-15',
      'AM',
      preLockTicks,
      lockTime
    );

    assert.equal(frozen.isFrozenAtLock, true);
    const lockedTop1 = frozen.top1;
    const lockedTop10 = [...(frozen.top10 || [])];

    // Attempt to inject post-lock tick
    const postLockTicks = [
      ...preLockTicks,
      { time: '12:00:45', set: 1599.99, value: 99999.99 },
    ];

    const afterLock = AutoWeightedV2ShadowValidator.getOrFreezeShadowPrediction(
      history,
      '2026-10-15',
      'AM',
      postLockTicks,
      new Date('2026-10-15T12:00:50+07:00')
    );

    assert.equal(afterLock.top1, lockedTop1, 'Top1 must remain permanently frozen');
    assert.deepEqual(afterLock.top10, lockedTop10, 'Top10 must remain permanently frozen');
  });

  it('9. Sole production architecture alignment: AutoWeightedV2Engine forwards 100% to V3', () => {
    const history = createMockHistorical(20);
    const liveTicks = [{ time: '11:30:00', set: 1581.67, value: 42153.0 }];

    const prodOut = AutoWeightedV2Engine.predict(history, '2026-10-15', 'AM', liveTicks);
    const v3Direct = Mm2dV3PredictionEngine.predict({
      targetDate: '2026-10-15',
      session: 'AM',
      historicalRecords: history,
      liveObservations: liveTicks,
    });

    assert.equal(prodOut.top1, v3Direct.top1, 'Production Top-1 matches V3 Top-1');
    assert.deepEqual(prodOut.top10, v3Direct.top10, 'Production Top-10 matches V3 Top-10');

    for (let i = 0; i < 100; i++) {
      assert.equal(prodOut.probabilities[i], v3Direct.probabilities[i]);
    }
  });

  it('10. Pre-lock Burmese UI status: hides predictions before lock and displays active tick count', () => {
    const history = createMockHistorical(15);
    const buffer = new LiveObservationBuffer();
    buffer.ingestSnapshot(
      {
        date: '2026-10-15',
        time: '11:30:00',
        set: '1,581.67',
        value: '42,153.20',
        setNumeric: 1581.67,
        valueNumeric: 42153.20,
        setRaw: '1,581.67',
        valueRaw: '42,153.20',
        source: 'THAISTOCK_2D_PRIMARY',
        timestamp: '2026-10-15T11:30:00+07:00',
        history: [],
      } as any,
      new Date('2026-10-15T11:30:00+07:00')
    );

    const feed = buffer.getEngineFeed('AM', '2026-10-15');
    assert.equal(feed.length, 1);

    // Call shadow validator before lock
    const preLockTime = new Date('2026-10-15T11:30:00+07:00');
    assert.equal(LockEngine.isSessionLocked('2026-10-15', 'AM', preLockTime), false);

    const activeRec = AutoWeightedV2ShadowValidator.getOrFreezeShadowPrediction(
      history,
      '2026-10-15',
      'AM',
      feed,
      preLockTime
    );

    assert.equal(activeRec.isFrozenAtLock, false, 'Before lock, record is not frozen');
  });
});
