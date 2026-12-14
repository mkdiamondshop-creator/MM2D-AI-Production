import { MarketSession, VerifiedMarketRecord } from '../../types/market';
import { PRODUCTION_MODEL_VERSION } from '../../types/prediction';
import { ShadowSessionRecord } from '../../types/autoWeightedV2';
import { DataSufficiencyResult } from '../market/dataSufficiencyGate';
import { LiveObservationBuffer } from '../market/liveObservationBuffer';
import { MarketCalendar } from '../market/marketCalendar';
import { SESSION_SCHEDULES } from '../market/marketOpenGate';
import { TimezoneContract } from '../market/timezoneUtils';
import { AutoWeightedV2ShadowTracker } from './autoWeightedV2ShadowTracker';
import { AutoWeightedV2ShadowValidator } from './autoWeightedV2ShadowValidator';
import { LockEngine } from './lockEngine';
import { ServerSideSetLastDigitResult } from './serverSideSetLastDigitCoordinator';
import { SetLastDigitObservationTracker } from './setLastDigitObservationTracker';
import { SetLastDigitSignalV1 } from './setLastDigitSignalV1';
import { Top10HitMissTracker } from './top10HitMissTracker';

export interface ClientLiveFeedTick {
  date?: string;
  time: string;
  session?: MarketSession;
  set: number;
  value: number;
  timestamp?: string;
  source?: string;
}

function parseClockStrict(input: Date | string | number | undefined | null): number | null {
  if (input === undefined || input === null) return null;
  if (input instanceof Date) {
    const ms = input.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof input === 'number') {
    return Number.isFinite(input) ? input : null;
  }
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

export function filterGenuineSessionLiveFeed(
  ticks: readonly ClientLiveFeedTick[] | undefined,
  targetDate: string,
  session: MarketSession
): ClientLiveFeedTick[] {
  if (!Array.isArray(ticks) || ticks.length === 0) return [];
  const schedule = SESSION_SCHEDULES[session];

  return ticks.filter((obs) => {
    if (!obs || typeof obs !== 'object') return false;
    if (typeof obs.set !== 'number' || !Number.isFinite(obs.set) || obs.set < 100) return false;
    if (typeof obs.value !== 'number' || !Number.isFinite(obs.value) || obs.value < 100) return false;
    if (obs.date !== undefined && obs.date !== targetDate) return false;
    if (obs.session !== undefined && obs.session !== session) return false;

    const src = obs.source ?? 'AUTHENTIC_LIVE_BUFFER';
    if (!LiveObservationBuffer.isGenuineLiveSource(src)) return false;

    if (!obs.time || typeof obs.time !== 'string') return false;
    let cleanTime = obs.time.trim();
    if (cleanTime.includes('T')) cleanTime = cleanTime.split('T')[1].slice(0, 8);
    if (cleanTime.includes(' ')) cleanTime = cleanTime.split(' ')[1].slice(0, 8);
    if (!/^\d{2}:\d{2}:\d{2}$/.test(cleanTime)) return false;
    if (cleanTime < schedule.openTimeString || cleanTime >= schedule.lockTimeString) return false;

    if (obs.timestamp !== undefined) {
      const tsMs = parseClockStrict(obs.timestamp);
      if (tsMs === null) return false;
      const bkk = TimezoneContract.toBangkok(tsMs);
      if (bkk.dateStr !== targetDate) return false;
      if (bkk.timeStr < schedule.openTimeString || bkk.timeStr >= schedule.lockTimeString) return false;
    }

    return true;
  });
}

function hasSessionSettlement(
  records: readonly VerifiedMarketRecord[],
  targetDate: string,
  session: MarketSession
): boolean {
  return records.some((r) => r && r.date === targetDate && r.session === session && Boolean(r.isSettlement));
}

/**
 * Captures and caches genuine pre-lock V2 and SET Last Digit client snapshots strictly BEFORE lock
 * and BEFORE settlement. Never runs at/after lock or after settlement.
 */
export function capturePreLockClientSnapshots(params: {
  targetDate: string;
  session: MarketSession;
  historicalRecords: VerifiedMarketRecord[];
  liveObservations?: ClientLiveFeedTick[];
  currentTime: Date | string | number;
  preLockSnapshotStore: Map<string, ShadowSessionRecord>;
}): {
  captured: boolean;
  v2Snapshot: ShadowSessionRecord | null;
  cachedTop10: boolean;
  cachedSetSignal: boolean;
} {
  const { targetDate, session, historicalRecords, liveObservations, currentTime, preLockSnapshotStore } = params;

  if (!historicalRecords || historicalRecords.length === 0) {
    return { captured: false, v2Snapshot: null, cachedTop10: false, cachedSetSignal: false };
  }

  const clockMs = parseClockStrict(currentTime);
  if (clockMs === null) {
    return { captured: false, v2Snapshot: null, cachedTop10: false, cachedSetSignal: false };
  }

  const bkk = TimezoneContract.toBangkok(clockMs);
  const schedule = SESSION_SCHEDULES[session];
  if (bkk.dateStr !== targetDate || bkk.timeStr < schedule.openTimeString || bkk.timeStr >= schedule.lockTimeString) {
    return { captured: false, v2Snapshot: null, cachedTop10: false, cachedSetSignal: false };
  }

  if (LockEngine.isSessionLocked(targetDate, session, clockMs)) {
    return { captured: false, v2Snapshot: null, cachedTop10: false, cachedSetSignal: false };
  }

  if (MarketCalendar.isWeekend(targetDate) || !MarketCalendar.isTradingDay(targetDate, historicalRecords, targetDate).isTradingDay) {
    return { captured: false, v2Snapshot: null, cachedTop10: false, cachedSetSignal: false };
  }

  if (hasSessionSettlement(historicalRecords, targetDate, session)) {
    return { captured: false, v2Snapshot: null, cachedTop10: false, cachedSetSignal: false };
  }

  const validFeed = filterGenuineSessionLiveFeed(liveObservations, targetDate, session);
  if (validFeed.length === 0) {
    return { captured: false, v2Snapshot: null, cachedTop10: false, cachedSetSignal: false };
  }

  const provenance = validFeed[validFeed.length - 1].source || 'AUTHENTIC_CLIENT_LIVE_BUFFER';
  const v2Snapshot = AutoWeightedV2ShadowValidator.generateShadowPrediction(
    historicalRecords,
    targetDate,
    session,
    validFeed,
    clockMs
  );

  preLockSnapshotStore.set(`${targetDate}_${session}`, v2Snapshot);

  const clockDate = new Date(clockMs);
  const cachedTop10 = Top10HitMissTracker.cacheGenuineFrozenPrediction(
    targetDate,
    session,
    v2Snapshot.top10,
    validFeed.length,
    {
      currentTime: clockDate,
      provenance,
      modelVersion: PRODUCTION_MODEL_VERSION,
      hasSettlement: false,
      officialRecords: historicalRecords,
      liveObservations: validFeed,
    }
  );

  let cachedSetSignal = false;
  try {
    const sigPred = SetLastDigitSignalV1.predict({
      targetDate,
      session,
      historicalRecords,
      liveObservations: validFeed,
      currentTime: clockDate,
    });
    if (sigPred.liveObservationCount > 0 && sigPred.candidates.length > 0) {
      cachedSetSignal = SetLastDigitObservationTracker.cacheGenuineFrozenSignal(
        targetDate,
        session,
        sigPred.candidates.map((c) => c.digit),
        sigPred.liveObservationCount,
        {
          currentTime: clockDate,
          provenance,
          hasSettlement: false,
          officialRecords: historicalRecords,
          liveObservations: validFeed,
        }
      );
    }
  } catch {
    cachedSetSignal = false;
  }

  return {
    captured: Boolean(v2Snapshot),
    v2Snapshot,
    cachedTop10,
    cachedSetSignal,
  };
}

/**
 * Promotes an already-captured in-session pre-lock V2 snapshot at/after lock without recomputing.
 * Returns null if no genuine pre-lock snapshot was captured (zero post-lock/post-settlement recomputation).
 */
export function promotePreLockSnapshotIfAvailable(params: {
  targetDate: string;
  session: MarketSession;
  historicalRecords: VerifiedMarketRecord[];
  preLockSnapshotStore: Map<string, ShadowSessionRecord>;
  shadowTracker: AutoWeightedV2ShadowTracker;
  hasSettlement?: boolean;
}): ShadowSessionRecord | null {
  const { targetDate, session, historicalRecords, preLockSnapshotStore, shadowTracker, hasSettlement } = params;
  const key = `${targetDate}_${session}`;

  const existing = shadowTracker.getEvaluation(targetDate, session);
  if (existing && existing.isFrozenAtLock) {
    if (hasSettlement && !existing.settlementComparison) {
      try {
        const evaluated = AutoWeightedV2ShadowValidator.evaluateSettlement(existing, historicalRecords);
        shadowTracker.hydrateRecord(evaluated);
        return evaluated;
      } catch {
        return existing;
      }
    }
    return existing;
  }

  const capturedPreLock = preLockSnapshotStore.get(key);
  if (
    !capturedPreLock ||
    capturedPreLock.targetDate !== targetDate ||
    capturedPreLock.session !== session ||
    !Array.isArray(capturedPreLock.liveObservationSnapshot) ||
    capturedPreLock.liveObservationSnapshot.length === 0
  ) {
    return null;
  }

  const lockBoundaryTime = session === 'AM' ? '12:00:00' : '16:00:00';
  let frozenSnapshot: ShadowSessionRecord = {
    ...capturedPreLock,
    isFrozenAtLock: true,
    frozenAtTimestamp: `${targetDate}T${lockBoundaryTime}+07:00`,
  };

  if (hasSettlement) {
    try {
      frozenSnapshot = AutoWeightedV2ShadowValidator.evaluateSettlement(frozenSnapshot, historicalRecords);
    } catch {
      // Keep frozen snapshot without settlement comparison if evaluation throws
    }
  }

  shadowTracker.hydrateRecord(frozenSnapshot);
  return frozenSnapshot;
}

/**
 * Resolves the V2 display record for App.tsx strictly enforcing:
 * - Pre-lock only generation (with genuine pre-lock live ticks)
 * - At/after lock or settlement: original D1/captured pre-lock snapshot only; NEVER recomputes missing frozen predictions.
 */
export function resolveV2SessionDisplayRecord(params: {
  targetDate: string;
  session: MarketSession;
  historicalRecords: VerifiedMarketRecord[];
  liveFeed?: ClientLiveFeedTick[];
  sufficiency: DataSufficiencyResult;
  isLocked: boolean;
  isPreOpen: boolean;
  settlementRecord?: VerifiedMarketRecord;
  currentTime: Date | string | number;
  preLockSnapshotStore: Map<string, ShadowSessionRecord>;
  shadowTracker: AutoWeightedV2ShadowTracker;
}): ShadowSessionRecord | null {
  const {
    targetDate,
    session,
    historicalRecords,
    liveFeed,
    sufficiency,
    isLocked,
    isPreOpen,
    settlementRecord,
    currentTime,
    preLockSnapshotStore,
    shadowTracker,
  } = params;

  if (!historicalRecords || historicalRecords.length === 0) return null;
  if (MarketCalendar.isWeekend(targetDate) || !MarketCalendar.isTradingDay(targetDate, historicalRecords, targetDate).isTradingDay) {
    return null;
  }

  const hasSettlement = Boolean(settlementRecord && settlementRecord.twod);
  const serverTracked = shadowTracker.getEvaluation(targetDate, session);

  if (serverTracked) {
    if (hasSettlement) {
      if (!serverTracked.isFrozenAtLock) {
        return promotePreLockSnapshotIfAvailable({
          targetDate,
          session,
          historicalRecords,
          preLockSnapshotStore,
          shadowTracker,
          hasSettlement: true,
        });
      }
      if (serverTracked.settlementComparison) {
        return serverTracked;
      }
      try {
        const evaluated = AutoWeightedV2ShadowValidator.evaluateSettlement(serverTracked, historicalRecords);
        shadowTracker.hydrateRecord(evaluated);
        return evaluated;
      } catch {
        return serverTracked;
      }
    }

    if (isLocked) {
      if (serverTracked.isFrozenAtLock) {
        return serverTracked;
      }
      return promotePreLockSnapshotIfAvailable({
        targetDate,
        session,
        historicalRecords,
        preLockSnapshotStore,
        shadowTracker,
        hasSettlement: false,
      });
    }

    return serverTracked;
  }

  // At/after lock or settled without D1 frozen record:
  // Read ONLY an already-frozen snapshot or genuine pre-lock snapshot captured earlier in-session.
  // NEVER recompute or fabricate missing frozen predictions after lock/settlement.
  if (hasSettlement || isLocked) {
    const validatorFrozen = AutoWeightedV2ShadowValidator.getFrozenSnapshot(targetDate, session);
    if (
      validatorFrozen &&
      validatorFrozen.isFrozenAtLock &&
      validatorFrozen.targetDate === targetDate &&
      validatorFrozen.session === session &&
      validatorFrozen.liveObservationSnapshot.length > 0
    ) {
      if (hasSettlement && !validatorFrozen.settlementComparison) {
        try {
          const evaluated = AutoWeightedV2ShadowValidator.evaluateSettlement(validatorFrozen, historicalRecords);
          shadowTracker.hydrateRecord(evaluated);
          return evaluated;
        } catch {
          return validatorFrozen;
        }
      }
      return validatorFrozen;
    }

    return promotePreLockSnapshotIfAvailable({
      targetDate,
      session,
      historicalRecords,
      preLockSnapshotStore,
      shadowTracker,
      hasSettlement,
    });
  }

  if (isPreOpen) {
    return null;
  }

  if (!sufficiency.isPredictionPermitted || sufficiency.state === 'AWAITING_DATA') {
    return null;
  }

  const validFeed = filterGenuineSessionLiveFeed(liveFeed, targetDate, session);
  if (validFeed.length === 0) {
    return null;
  }

  try {
    const snapshot = AutoWeightedV2ShadowValidator.generateShadowPrediction(
      historicalRecords,
      targetDate,
      session,
      validFeed,
      currentTime
    );
    preLockSnapshotStore.set(`${targetDate}_${session}`, snapshot);
    return snapshot;
  } catch {
    return null;
  }
}

/**
 * Caches SET Last Digit signal into client frozen cache strictly BEFORE lock and settlement.
 * Returns false at/after lock or settlement without running recomputation.
 */
export function syncPreLockSetLastDigitCache(params: {
  targetDate: string;
  session: MarketSession;
  historicalRecords: VerifiedMarketRecord[];
  liveObservations: ClientLiveFeedTick[];
  currentTime?: Date | string;
  serverSignal?: ServerSideSetLastDigitResult | null;
}): boolean {
  const { targetDate, session, historicalRecords, liveObservations, currentTime, serverSignal } = params;
  if (serverSignal) return false;

  const clockMs = parseClockStrict(currentTime ?? new Date());
  if (clockMs === null) return false;

  const bkk = TimezoneContract.toBangkok(clockMs);
  const schedule = SESSION_SCHEDULES[session];
  if (bkk.dateStr !== targetDate || bkk.timeStr < schedule.openTimeString || bkk.timeStr >= schedule.lockTimeString) {
    return false;
  }

  if (hasSessionSettlement(historicalRecords, targetDate, session)) {
    return false;
  }

  const validLive = filterGenuineSessionLiveFeed(liveObservations, targetDate, session);
  if (validLive.length === 0) {
    return false;
  }

  try {
    const pred = SetLastDigitSignalV1.predict({
      targetDate,
      session,
      historicalRecords,
      liveObservations: validLive,
      currentTime: new Date(clockMs),
    });
    if (pred.liveObservationCount <= 0 || pred.candidates.length === 0) {
      return false;
    }

    const provenance = validLive[validLive.length - 1].source || 'AUTHENTIC_CLIENT_LIVE_BUFFER';
    return SetLastDigitObservationTracker.cacheGenuineFrozenSignal(
      targetDate,
      session,
      pred.candidates.map((c) => c.digit),
      pred.liveObservationCount,
      {
        currentTime: new Date(clockMs),
        provenance,
        hasSettlement: false,
        officialRecords: historicalRecords,
        liveObservations: validLive,
      }
    );
  } catch {
    return false;
  }
}

export interface SetLastDigitViewSignalState {
  status: string;
  isLocked: boolean;
  candidates: Array<{ digit: string; probability: number | null; rank: number }>;
  candidateCount: number;
  liveSetObserved: number | null;
  liveObservationCount: number;
  distribution: Array<{ digit: string; probability: number }>;
  evidenceSummary: {
    confidenceLevel: string | null;
    rationale: string;
  };
}

/**
 * Resolves the UI state for SetLastDigitSignalView strictly without post-lock recomputation.
 * At/after lock without serverSignal, reads ONLY existing genuine pre-lock cached signals;
 * otherwise returns WAITING_FOR_LIVE_SET with zero candidates.
 */
export function resolveSetLastDigitViewSignal(params: {
  targetDate: string;
  eligibleSession: MarketSession | null;
  lockTimeString: string;
  serverSignal: ServerSideSetLastDigitResult | null;
  currentTime?: Date | string;
  liveObservations: ClientLiveFeedTick[];
  records: VerifiedMarketRecord[];
}): SetLastDigitViewSignalState | null {
  const { targetDate, eligibleSession, lockTimeString, serverSignal, currentTime, liveObservations, records } = params;
  if (!targetDate || !eligibleSession) {
    return null;
  }

  const clock = currentTime ? TimezoneContract.toBangkok(currentTime) : TimezoneContract.toBangkok(new Date());
  const schedule = SESSION_SCHEDULES[eligibleSession];
  const isToday = clock.dateStr === targetDate;
  const isBeforeOpen = isToday && clock.timeStr < schedule.openTimeString;
  const isPastLock = (isToday && clock.timeStr >= schedule.lockTimeString) || targetDate < clock.dateStr;
  const hasSettlement = hasSessionSettlement(records, targetDate, eligibleSession);

  const acceptedObservations = filterGenuineSessionLiveFeed(liveObservations, targetDate, eligibleSession);
  const observationCount = acceptedObservations.length;
  const acceptedLiveSet = observationCount > 0 ? acceptedObservations[observationCount - 1].set : null;

  if (serverSignal) {
    const candidates = serverSignal.isLocked ? serverSignal.candidates || [] : [];
    const liveSet = serverSignal.liveSetObserved !== null ? serverSignal.liveSetObserved : acceptedLiveSet;
    const obsCount = serverSignal.liveObservationCount ?? observationCount;
    const persistedProbs = (serverSignal as unknown as { candidateProbabilities?: Record<string, number> }).candidateProbabilities;
    const persistedDist = Array.isArray((serverSignal as unknown as { distribution?: Array<{ digit: string; probability: number }> }).distribution)
      ? (serverSignal as unknown as { distribution: Array<{ digit: string; probability: number }> }).distribution
      : [];
    const persistedConfidence = (serverSignal as unknown as { confidenceLevel?: string | null }).confidenceLevel ?? null;

    return {
      status: serverSignal.status,
      isLocked: serverSignal.isLocked,
      candidates: candidates.map((digit, idx) => ({
        digit,
        probability: persistedProbs && typeof persistedProbs[digit] === 'number' ? persistedProbs[digit] : null,
        rank: idx + 1,
      })),
      candidateCount: candidates.length,
      liveSetObserved: liveSet,
      liveObservationCount: obsCount,
      distribution: persistedDist,
      evidenceSummary: {
        confidenceLevel: persistedConfidence,
        rationale: `Server-side autonomous pipeline: ${serverSignal.status}`,
      },
    };
  }

  if (isBeforeOpen) {
    return {
      status: 'WAITING_FOR_MARKET_OPEN',
      isLocked: false,
      candidates: [],
      candidateCount: 0,
      liveSetObserved: null,
      liveObservationCount: 0,
      distribution: [],
      evidenceSummary: {
        confidenceLevel: null,
        rationale: `Waiting for market open (${eligibleSession === 'AM' ? '10:00 AM' : '2:00 PM'} BKK)`,
      },
    };
  }

  if (!isPastLock && !hasSettlement) {
    return {
      status: 'LIVE_ANALYSIS',
      isLocked: false,
      candidates: [],
      candidateCount: 0,
      liveSetObserved: acceptedLiveSet,
      liveObservationCount: observationCount,
      distribution: [],
      evidenceSummary: {
        confidenceLevel: null,
        rationale:
          observationCount > 0
            ? `Analyzing ${observationCount} live SET observation${observationCount === 1 ? '' : 's'}. Candidate digits freeze at ${lockTimeString} BKK.`
            : `Awaiting verified intraday ticks. Candidate digits freeze at ${lockTimeString} BKK.`,
      },
    };
  }

  // At/after lock or settlement without server signal:
  // Read ONLY an already-persisted genuine pre-lock snapshot from cache. Never recompute after lock.
  const cachedSignal = SetLastDigitObservationTracker.getCachedFrozenSignals().find(
    (s) => s.date === targetDate && s.session === eligibleSession && s.isFrozen === true && s.liveObservationsCount > 0
  );

  if (cachedSignal && cachedSignal.candidates.length > 0) {
    return {
      status: 'FINAL_LOCKED',
      isLocked: true,
      candidates: cachedSignal.candidates.map((digit, idx) => ({
        digit,
        probability: null,
        rank: idx + 1,
      })),
      candidateCount: cachedSignal.candidates.length,
      liveSetObserved: acceptedLiveSet,
      liveObservationCount: cachedSignal.liveObservationsCount,
      distribution: [],
      evidenceSummary: {
        confidenceLevel: null,
        rationale: `Loaded genuine pre-lock frozen snapshot (${cachedSignal.liveObservationsCount} pre-lock ticks).`,
      },
    };
  }

  return {
    status: 'WAITING_FOR_LIVE_SET',
    isLocked: true,
    candidates: [],
    candidateCount: 0,
    liveSetObserved: null,
    liveObservationCount: 0,
    distribution: [],
    evidenceSummary: {
      confidenceLevel: null,
      rationale: 'No genuine pre-lock live SET snapshot was frozen for this session.',
    },
  };
}
