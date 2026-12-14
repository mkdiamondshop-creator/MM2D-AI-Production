import { MarketSession, VerifiedMarketRecord } from '../../types/market';
import { MarketCalendar } from '../market/marketCalendar';
import { TimezoneContract } from '../market/timezoneUtils';
import { LiveObservationBuffer } from '../market/liveObservationBuffer';
import { SESSION_SCHEDULES } from '../market/marketOpenGate';

export type HitMissStatus = 'HIT' | 'MISS';
export type Top10SessionOutcomeStatus = HitMissStatus | 'NOT_EVALUABLE';

export interface HitMissRecord {
  id: string; // Format: ${date}_${session}
  date: string; // YYYY-MM-DD
  session: MarketSession; // 'AM' | 'PM'
  officialTwod: string; // Official 2D result from Stock Exchange of Thailand
  status: HitMissStatus; // Strictly HIT or MISS (no Top-1 vs Top-10 separation)
  evaluatedAt: string; // ISO timestamp
}

export interface SessionHitMissDetail {
  status: Top10SessionOutcomeStatus;
  officialTwod: string;
  reason?: string;
}

export interface TradingDayHitMissDetail {
  date: string;
  am?: SessionHitMissDetail;
  pm?: SessionHitMissDetail;
}

export interface SessionPerformanceMetric {
  hitCount: number;
  total: number;
  ratioText: string; // e.g. "HIT 2/2" or "HIT 3/5"
}

export interface RollingPerformanceSummary {
  am: SessionPerformanceMetric;
  pm: SessionPerformanceMetric;
  overall: SessionPerformanceMetric;
  tradingDays: TradingDayHitMissDetail[];
}

interface NotEvaluableSessionEntry {
  id: string;
  date: string;
  session: MarketSession;
  officialTwod: string;
  reason: string;
}

export interface CachedClientFrozenV2Prediction {
  date: string;
  session: MarketSession;
  top10: string[];
  isFrozen: true;
  modelVersion: 'AUTO_WEIGHTED_V2';
  status: 'PREDICTION_LOCKED';
  liveObservationsCount: number;
  frozenAt: string;
  provenance?: string;
}

export interface FrozenCacheLiveObservationInput {
  date?: string;
  time?: string;
  session?: MarketSession;
  set?: number;
  value?: number;
  timestamp?: string;
  source?: string;
}

export interface FrozenPredictionCacheVerification {
  currentTime: Date | string;
  provenance: string;
  modelVersion: string;
  hasSettlement?: boolean;
  officialRecords?: VerifiedMarketRecord[];
  liveObservations: FrozenCacheLiveObservationInput[];
}

const VERIFIED_FROZEN_V2_STATUSES = new Set([
  'PREDICTION_LOCKED',
  'LOCKED',
  'FINAL_LOCKED',
  'OFFICIAL_RESULT_AVAILABLE',
  'SETTLED',
  'ALREADY_FROZEN',
  'FROZEN',
]);

function isGenuineProvenanceLabel(provenance?: string | null): boolean {
  if (!provenance || typeof provenance !== 'string') return false;
  const norm = provenance.trim().toUpperCase();
  if (!norm) return false;
  if (!LiveObservationBuffer.isGenuineLiveSource(norm)) return false;
  return (
    norm.includes('LIVE') ||
    norm.includes('THAISTOCK') ||
    norm.includes('AUTHENTIC') ||
    norm.includes('PRE_LOCK') ||
    norm.includes('D1_SERVER_COLLECTOR') ||
    norm.includes('WORKER_LIVE_COLLECTOR')
  );
}

function parseStrictClock(input: Date | string | undefined | null): number | null {
  if (input === undefined || input === null) return null;
  if (input instanceof Date) {
    const ms = input.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function validatePreLockLiveObservations(
  observations: FrozenCacheLiveObservationInput[] | undefined,
  targetDate: string,
  session: MarketSession,
  provenance: string
): boolean {
  if (!Array.isArray(observations) || observations.length === 0) return false;
  const schedule = SESSION_SCHEDULES[session];

  const genuineCount = observations.filter((obs) => {
    if (!obs || typeof obs !== 'object') return false;
    if (typeof obs.set !== 'number' || !Number.isFinite(obs.set) || obs.set < 100) return false;
    const source = obs.source ?? provenance;
    if (!LiveObservationBuffer.isGenuineLiveSource(source)) return false;
    if (obs.date !== undefined && obs.date !== targetDate) return false;
    if (obs.session !== undefined && obs.session !== session) return false;

    if (!obs.time || typeof obs.time !== 'string') return false;
    let cleanTime = obs.time.trim();
    if (cleanTime.includes('T')) cleanTime = cleanTime.split('T')[1].slice(0, 8);
    if (cleanTime.includes(' ')) cleanTime = cleanTime.split(' ')[1].slice(0, 8);
    if (!/^\d{2}:\d{2}:\d{2}$/.test(cleanTime)) return false;
    if (cleanTime < schedule.openTimeString || cleanTime >= schedule.lockTimeString) return false;

    if (obs.timestamp !== undefined) {
      const tsMs = parseStrictClock(obs.timestamp);
      if (tsMs === null) return false;
      const bkk = TimezoneContract.toBangkok(tsMs);
      if (bkk.dateStr !== targetDate) return false;
      if (bkk.timeStr < schedule.openTimeString || bkk.timeStr >= schedule.lockTimeString) return false;
    }

    return true;
  }).length;

  return genuineCount > 0;
}

const STORAGE_KEY = 'MM2D_TOP10_HIT_MISS_1WEEK_V1';
const CLIENT_FROZEN_CACHE_KEY = 'MM2D_V2_GENUINE_FROZEN_TOP10_V1';

/**
 * Top-10 HIT/MISS Tracking System (1-Week Observation Period)
 *
 * Strict Rules & Invariants:
 * 1. For each completed trading session, compares official 2D result with FROZEN AUTO_WEIGHTED_V2 Top 10.
 *    - Official 2D in Final Frozen Top 10 -> HIT.
 *    - Not included -> MISS.
 *    - Missing, unfrozen, early, refining, or unverified prediction -> NOT_EVALUABLE (occupies window slot, excluded from denominators).
 * 2. Zero separation of Top-1 vs Top-10.
 * 3. Zero calculation or storage of probability/rank performance.
 * 4. Zero live SET/Value stored in this feature.
 * 5. Zero duplicate prediction data stored.
 * 6. Retention: Strictly keeps only the latest 5 completed trading days (max 10 sessions).
 * 7. Incomplete/current trading day is excluded until its PM official settlement is available.
 * 8. When a 6th completed trading day enters the window, automatically evicts the oldest completed day.
 * 9. Official 2D result is the only ground truth (zero synthetic/mock/fake fallback).
 */
export class Top10HitMissTracker {
  public static readonly MAX_TRADING_DAYS = 5;
  public static readonly MAX_SESSIONS = 10;

  private records: Map<string, HitMissRecord> = new Map();
  private notEvaluableRecords: Map<string, NotEvaluableSessionEntry> = new Map();
  private isLoaded = false;
  private storageKey: string;
  private isPersistent: boolean;
  private listeners: Set<(summary: RollingPerformanceSummary) => void> = new Set();

  constructor(storageKey = STORAGE_KEY, isPersistent = true) {
    this.storageKey = storageKey;
    this.isPersistent = isPersistent;
    if (this.isPersistent) {
      this.loadFromStorage();
    }
  }

  public static isPredictionFrozen(pred: {
    isFrozen?: boolean | number | null;
    status?: string | null;
    modelVersion?: string | null;
  }): boolean {
    if (typeof pred.modelVersion !== 'string' || pred.modelVersion.trim().toUpperCase() !== 'AUTO_WEIGHTED_V2') {
      return false;
    }
    const frozenFlag = pred.isFrozen === true || pred.isFrozen === 1;
    if (!frozenFlag) return false;
    if (typeof pred.status !== 'string' || pred.status.trim().length === 0) {
      return false;
    }
    const normalizedStatus = pred.status.trim().toUpperCase();
    return VERIFIED_FROZEN_V2_STATUSES.has(normalizedStatus);
  }

  /**
   * Resolves verified settlements belonging exclusively to COMPLETED valid trading days:
   * - Excludes weekends, official holidays, non-settlement records, and future dates.
   * - Past trading days (date < currentDate) are completed once at least one verified settlement exists.
   * - Current trading day (date === currentDate) is incomplete and excluded until PM official settlement is available.
   */
  public static resolveCompletedTradingDays(
    officialRecords: VerifiedMarketRecord[],
    currentDate?: string
  ): {
    todayBkk: string;
    completedDates: Set<string>;
    incompleteDates: Set<string>;
    completedSettlements: Map<string, { date: string; session: MarketSession; twod: string }>;
  } {
    const todayBkk = (currentDate || TimezoneContract.toBangkok(new Date()).dateStr).trim();
    const byDate = new Map<
      string,
      {
        am?: { date: string; session: MarketSession; twod: string };
        pm?: { date: string; session: MarketSession; twod: string };
      }
    >();

    for (const r of officialRecords || []) {
      if (
        !r ||
        !r.isSettlement ||
        !r.date ||
        (r.session !== 'AM' && r.session !== 'PM') ||
        typeof r.twod !== 'string'
      ) {
        continue;
      }
      const cleanDate = r.date.trim();
      const cleanTwod = r.twod.trim();
      if (!/^\d{2}$/.test(cleanTwod)) continue;
      if (cleanDate > todayBkk) continue;
      if (
        MarketCalendar.isWeekend(cleanDate) ||
        !MarketCalendar.isTradingDay(cleanDate, officialRecords, todayBkk).isTradingDay
      ) {
        continue;
      }

      const dayGroup = byDate.get(cleanDate) || {};
      if (r.session === 'AM') {
        dayGroup.am = { date: cleanDate, session: 'AM', twod: cleanTwod };
      } else {
        dayGroup.pm = { date: cleanDate, session: 'PM', twod: cleanTwod };
      }
      byDate.set(cleanDate, dayGroup);
    }

    const completedDates = new Set<string>();
    const incompleteDates = new Set<string>();
    const completedSettlements = new Map<string, { date: string; session: MarketSession; twod: string }>();

    for (const [date, group] of byDate.entries()) {
      const isCompleted = date < todayBkk || (date === todayBkk && Boolean(group.pm));
      if (!isCompleted) {
        incompleteDates.add(date);
        continue;
      }
      completedDates.add(date);
      if (group.am) {
        completedSettlements.set(`${date}_AM`, group.am);
      }
      if (group.pm) {
        completedSettlements.set(`${date}_PM`, group.pm);
      }
    }

    return { todayBkk, completedDates, incompleteDates, completedSettlements };
  }

  /**
   * Temporary 5-day localStorage cache for genuine client-captured pre-lock V2 Top-10 snapshots.
   * Fails closed unless all verification invariants pass:
   * - Valid trading day, session ('AM' | 'PM'), non-empty Top-10, liveObservationsCount > 0
   * - modelVersion === 'AUTO_WEIGHTED_V2'
   * - Valid currentTime strictly matching target date and [openTime, lockTime) in Bangkok
   * - No official settlement present for (date, session)
   * - Verified non-checkpoint live provenance & >= 1 genuine pre-lock live observation
   */
  public static cacheGenuineFrozenPrediction(
    date: string,
    session: MarketSession,
    top10: readonly string[],
    liveObservationsCount: number,
    verification?: FrozenPredictionCacheVerification
  ): boolean {
    try {
      if (
        !date ||
        !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        (session !== 'AM' && session !== 'PM') ||
        !Array.isArray(top10) ||
        top10.length === 0 ||
        typeof liveObservationsCount !== 'number' ||
        !Number.isFinite(liveObservationsCount) ||
        liveObservationsCount <= 0
      ) {
        return false;
      }

      if (!verification || typeof verification !== 'object') {
        return false;
      }

      if (
        typeof verification.modelVersion !== 'string' ||
        verification.modelVersion.trim().toUpperCase() !== 'AUTO_WEIGHTED_V2'
      ) {
        return false;
      }

      if (!isGenuineProvenanceLabel(verification.provenance)) {
        return false;
      }

      const clockMs = parseStrictClock(verification.currentTime);
      if (clockMs === null) {
        return false;
      }

      const bkk = TimezoneContract.toBangkok(clockMs);
      const schedule = SESSION_SCHEDULES[session];
      if (bkk.dateStr !== date) {
        return false;
      }
      if (bkk.timeStr < schedule.openTimeString || bkk.timeStr >= schedule.lockTimeString) {
        return false;
      }

      if (MarketCalendar.isWeekend(date)) {
        return false;
      }
      if (!MarketCalendar.isTradingDay(date, verification.officialRecords, date).isTradingDay) {
        return false;
      }

      if (verification.hasSettlement === true) {
        return false;
      }
      if (
        Array.isArray(verification.officialRecords) &&
        verification.officialRecords.some(
          (r) => r && r.date === date && r.session === session && Boolean(r.isSettlement)
        )
      ) {
        return false;
      }

      if (!validatePreLockLiveObservations(verification.liveObservations, date, session, verification.provenance)) {
        return false;
      }

      const cleanTop10 = top10.slice(0, 10).map((c) => String(c).trim()).filter((c) => /^\d{2}$/.test(c));
      if (cleanTop10.length === 0) {
        return false;
      }

      if (typeof window === 'undefined' || !window.localStorage) return false;

      const list = Top10HitMissTracker.getCachedFrozenPredictions();
      const map = new Map<string, CachedClientFrozenV2Prediction>();
      for (const item of list) {
        map.set(`${item.date}_${item.session}`, item);
      }

      const key = `${date}_${session}`;
      map.set(key, {
        date,
        session,
        top10: cleanTop10,
        isFrozen: true,
        modelVersion: 'AUTO_WEIGHTED_V2',
        status: 'PREDICTION_LOCKED',
        liveObservationsCount,
        frozenAt: bkk.isoString,
        provenance: verification.provenance.trim(),
      });

      const distinctDates = Array.from(new Set(Array.from(map.values()).map((x) => x.date)))
        .sort((a, b) => b.localeCompare(a))
        .slice(0, Top10HitMissTracker.MAX_TRADING_DAYS);
      const keepSet = new Set(distinctDates);
      const pruned = Array.from(map.values()).filter((x) => keepSet.has(x.date));
      window.localStorage.setItem(CLIENT_FROZEN_CACHE_KEY, JSON.stringify(pruned));
      return true;
    } catch {
      return false;
    }
  }

  public static getCachedFrozenPredictions(): CachedClientFrozenV2Prediction[] {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return [];
      const raw = window.localStorage.getItem(CLIENT_FROZEN_CACHE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (x): x is CachedClientFrozenV2Prediction =>
          Boolean(x) &&
          typeof x.date === 'string' &&
          /^\d{4}-\d{2}-\d{2}$/.test(x.date) &&
          (x.session === 'AM' || x.session === 'PM') &&
          Array.isArray(x.top10) &&
          x.top10.length > 0 &&
          x.isFrozen === true &&
          typeof x.modelVersion === 'string' &&
          x.modelVersion.trim().toUpperCase() === 'AUTO_WEIGHTED_V2' &&
          typeof x.status === 'string' &&
          VERIFIED_FROZEN_V2_STATUSES.has(x.status.trim().toUpperCase()) &&
          typeof x.liveObservationsCount === 'number' &&
          x.liveObservationsCount > 0 &&
          typeof x.frozenAt === 'string' &&
          !Number.isNaN(Date.parse(x.frozenAt)) &&
          (x.provenance === undefined || isGenuineProvenanceLabel(x.provenance))
      );
    } catch {
      return [];
    }
  }

  private getKey(date: string, session: MarketSession): string {
    return `${date}_${session}`;
  }

  private loadFromStorage(): void {
    if (this.isLoaded) return;
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const raw = window.localStorage.getItem(this.storageKey);
        if (raw) {
          const parsed: HitMissRecord[] = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              if (item && item.date && item.session && item.officialTwod && (item.status === 'HIT' || item.status === 'MISS')) {
                this.records.set(this.getKey(item.date, item.session), item);
              }
            }
          }
        }
      }
    } catch {
      // Gracefully continue with in-memory map
    } finally {
      this.isLoaded = true;
      this.enforceRetention();
    }
  }

  private persistToStorage(): void {
    if (!this.isPersistent) return;
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const list = Array.from(this.records.values());
        window.localStorage.setItem(this.storageKey, JSON.stringify(list));
      }
    } catch {
      // Ignore storage quota or environment restrictions
    }
  }

  private notify(): void {
    const summary = this.getRollingSummary();
    for (const listener of this.listeners) {
      try {
        listener(summary);
      } catch (err) {
        console.warn('Error in Top10HitMissTracker listener:', err);
      }
    }
  }

  public subscribe(callback: (summary: RollingPerformanceSummary) => void): () => void {
    this.listeners.add(callback);
    callback(this.getRollingSummary());
    return () => {
      this.listeners.delete(callback);
    };
  }

  private buildRecord(
    date: string,
    session: MarketSession,
    finalTop10: readonly string[] | string[],
    officialTwod: string
  ): HitMissRecord {
    const cleanDate = date.trim();
    const cleanTwod = officialTwod.trim();

    if (!cleanTwod || cleanTwod.length !== 2 || !/^\d{2}$/.test(cleanTwod)) {
      throw new Error(`Invalid official 2D result: "${officialTwod}". Expected 2 digits.`);
    }

    const top10Candidates = Array.isArray(finalTop10) ? finalTop10.slice(0, 10).map((c) => String(c).trim()) : [];
    const isHit = top10Candidates.includes(cleanTwod);
    const status: HitMissStatus = isHit ? 'HIT' : 'MISS';

    const key = this.getKey(cleanDate, session);
    return {
      id: key,
      date: cleanDate,
      session,
      officialTwod: cleanTwod,
      status,
      evaluatedAt: new Date().toISOString(),
    };
  }

  /**
   * Evaluates a session against official 2D settlement and records HIT or MISS.
   * Immediately triggers automatic 5-day retention cleanup.
   */
  public recordSession(
    date: string,
    session: MarketSession,
    finalTop10: readonly string[] | string[],
    officialTwod: string
  ): { record: HitMissRecord; prunedDates: string[] } {
    this.loadFromStorage();

    const record = this.buildRecord(date, session, finalTop10, officialTwod);
    const key = record.id;

    this.notEvaluableRecords.delete(key);
    this.records.set(key, record);

    // Automatic retention pruning: deletes records older than latest 5 completed trading days
    const prunedDates = this.enforceRetention();

    this.persistToStorage();
    this.notify();

    return { record, prunedDates };
  }

  /**
   * Enforces 5-trading-day retention:
   * - Retains only records from the latest 5 distinct completed trading dates (including NOT_EVALUABLE slots).
   * - Automatically deletes all records belonging to older dates.
   * - Maximum 10 sessions retained.
   */
  public enforceRetention(): string[] {
    const distinctDates = this.getDistinctTradingDays();
    if (distinctDates.length <= Top10HitMissTracker.MAX_TRADING_DAYS) {
      return [];
    }

    const retainedDates = new Set(distinctDates.slice(0, Top10HitMissTracker.MAX_TRADING_DAYS));
    const prunedDates: string[] = [];

    for (const [key, record] of Array.from(this.records.entries())) {
      if (!retainedDates.has(record.date)) {
        this.records.delete(key);
        if (!prunedDates.includes(record.date)) {
          prunedDates.push(record.date);
        }
      }
    }

    for (const [key, entry] of Array.from(this.notEvaluableRecords.entries())) {
      if (!retainedDates.has(entry.date)) {
        this.notEvaluableRecords.delete(key);
      }
    }

    return prunedDates;
  }

  /**
   * Retrieves all distinct trading dates across evaluated and not-evaluable sessions in descending order (latest first).
   */
  public getDistinctTradingDays(): string[] {
    const dates = new Set<string>();
    for (const rec of this.records.values()) {
      dates.add(rec.date);
    }
    for (const entry of this.notEvaluableRecords.values()) {
      dates.add(entry.date);
    }
    return Array.from(dates).sort((a, b) => b.localeCompare(a));
  }

  /**
   * Retrieves all stored evaluated HIT/MISS records.
   */
  public getRecords(): HitMissRecord[] {
    this.loadFromStorage();
    this.enforceRetention();
    return Array.from(this.records.values()).sort((a, b) => {
      const dateCompare = b.date.localeCompare(a.date);
      if (dateCompare !== 0) return dateCompare;
      return a.session.localeCompare(b.session);
    });
  }

  /**
   * Generates the rolling performance summary using ONLY actual evaluated sessions:
   * - AM: HIT x/amEvaluatedCount
   * - PM: HIT y/pmEvaluatedCount
   * - Overall: HIT (x+y)/overallEvaluatedCount
   * - Excludes NOT_EVALUABLE sessions from denominators while keeping them in the 5-day window slots
   * - Up to 5 latest completed trading days in tradingDays detail table
   */
  public getRollingSummary(): RollingPerformanceSummary {
    this.loadFromStorage();
    this.enforceRetention();

    const distinctDates = this.getDistinctTradingDays();
    const activeDates = distinctDates.slice(0, Top10HitMissTracker.MAX_TRADING_DAYS);

    let amHitCount = 0;
    let amEvaluatedCount = 0;
    let pmHitCount = 0;
    let pmEvaluatedCount = 0;

    const tradingDays: TradingDayHitMissDetail[] = [];

    for (const date of activeDates) {
      const amKey = this.getKey(date, 'AM');
      const pmKey = this.getKey(date, 'PM');
      const amRec = this.records.get(amKey);
      const pmRec = this.records.get(pmKey);
      const amNotEval = !amRec ? this.notEvaluableRecords.get(amKey) : undefined;
      const pmNotEval = !pmRec ? this.notEvaluableRecords.get(pmKey) : undefined;

      if (amRec) {
        amEvaluatedCount++;
        if (amRec.status === 'HIT') amHitCount++;
      }
      if (pmRec) {
        pmEvaluatedCount++;
        if (pmRec.status === 'HIT') pmHitCount++;
      }

      tradingDays.push({
        date,
        am: amRec
          ? { status: amRec.status, officialTwod: amRec.officialTwod }
          : amNotEval
          ? { status: 'NOT_EVALUABLE', officialTwod: amNotEval.officialTwod, reason: amNotEval.reason }
          : undefined,
        pm: pmRec
          ? { status: pmRec.status, officialTwod: pmRec.officialTwod }
          : pmNotEval
          ? { status: 'NOT_EVALUABLE', officialTwod: pmNotEval.officialTwod, reason: pmNotEval.reason }
          : undefined,
      });
    }

    const overallHitCount = amHitCount + pmHitCount;
    const overallEvaluatedCount = amEvaluatedCount + pmEvaluatedCount;

    return {
      am: {
        hitCount: amHitCount,
        total: amEvaluatedCount,
        ratioText: `HIT ${amHitCount}/${amEvaluatedCount}`,
      },
      pm: {
        hitCount: pmHitCount,
        total: pmEvaluatedCount,
        ratioText: `HIT ${pmHitCount}/${pmEvaluatedCount}`,
      },
      overall: {
        hitCount: overallHitCount,
        total: overallEvaluatedCount,
        ratioText: `HIT ${overallHitCount}/${overallEvaluatedCount}`,
      },
      tradingDays,
    };
  }

  /**
   * Synchronizes HIT/MISS tracking by matching strictly FROZEN AUTO_WEIGHTED_V2 prediction records
   * and verified official settlements belonging ONLY to completed trading days.
   * - Excludes incomplete current trading day until PM official settlement arrives.
   * - Preserves valid localStorage records on D1 unavailable/empty/partial responses.
   * - Populates NOT_EVALUABLE slots for settled completed days lacking frozen predictions.
   * - Automatically evicts oldest completed day when a 6th completed day enters the window.
   */
  public syncFromExistingData(
    predictions: Array<{
      date: string;
      session: MarketSession;
      top10: readonly string[] | string[];
      isFrozen?: boolean | number | null;
      status?: string | null;
      modelVersion?: string | null;
    }>,
    officialRecords: VerifiedMarketRecord[],
    options?: {
      authoritativeSync?: boolean;
      d1Available?: boolean;
      isCompleteDataset?: boolean;
      queryLimit?: number;
      currentDate?: string;
    }
  ): RollingPerformanceSummary {
    this.loadFromStorage();

    if (!officialRecords || officialRecords.length === 0) {
      return this.getRollingSummary();
    }

    const { todayBkk, completedDates, incompleteDates, completedSettlements } =
      Top10HitMissTracker.resolveCompletedTradingDays(officialRecords, options?.currentDate);

    let recordsMutated = false;

    // Exclude incomplete current trading day and any future dates from active records
    for (const [key, rec] of Array.from(this.records.entries())) {
      if (
        incompleteDates.has(rec.date) ||
        rec.date > todayBkk ||
        (rec.date === todayBkk && !completedDates.has(todayBkk))
      ) {
        this.records.delete(key);
        recordsMutated = true;
      }
    }

    const validFrozenKeys = new Set<string>();
    const rejectedPredictionKeys = new Set<string>();

    // Sort predictions chronologically (ascending) so newest dates arrive last
    const sortedPredictions = [...(predictions || [])].sort((a, b) => {
      const d = a.date.localeCompare(b.date);
      if (d !== 0) return d;
      return a.session.localeCompare(b.session);
    });

    const isLimitedTruncated = Boolean(
      options?.queryLimit && options.queryLimit > 0 && sortedPredictions.length >= options.queryLimit
    );
    const canReconcileDeletions = Boolean(
      options?.authoritativeSync &&
        options?.d1Available === true &&
        options?.isCompleteDataset === true &&
        sortedPredictions.length > 0 &&
        !isLimitedTruncated
    );
    const minReturnedDate =
      options?.queryLimit && options.queryLimit > 0 && sortedPredictions.length > 0
        ? sortedPredictions[0].date
        : null;

    for (const pred of sortedPredictions) {
      const key = this.getKey(pred.date, pred.session);
      const settlement = completedSettlements.get(key);

      // Ignore incomplete current trading days and future dates
      if (
        incompleteDates.has(pred.date) ||
        pred.date > todayBkk ||
        (pred.date === todayBkk && !completedDates.has(todayBkk))
      ) {
        continue;
      }

      if (!Top10HitMissTracker.isPredictionFrozen(pred) || !pred.top10 || pred.top10.length === 0) {
        rejectedPredictionKeys.add(key);
        // Only remove stale cached entries when D1 authority is positively confirmed and complete
        if (!validFrozenKeys.has(key) && canReconcileDeletions && (!minReturnedDate || pred.date >= minReturnedDate)) {
          if (this.records.delete(key)) {
            recordsMutated = true;
          }
        }
        continue;
      }

      if (settlement) {
        validFrozenKeys.add(key);
        const existing = this.records.get(key);
        const nextRec = this.buildRecord(pred.date, pred.session, pred.top10, settlement.twod);
        if (
          !existing ||
          existing.status !== nextRec.status ||
          existing.officialTwod !== nextRec.officialTwod
        ) {
          this.notEvaluableRecords.delete(key);
          this.records.set(key, nextRec);
          recordsMutated = true;
        }
      }
    }

    // Reconcile unbacked local entries ONLY when D1 is positively available, non-empty,
    // and complete for the scope (never delete on empty, failed, offline, or partial/limited responses)
    if (canReconcileDeletions) {
      for (const [key, rec] of Array.from(this.records.entries())) {
        if (minReturnedDate && rec.date < minReturnedDate) {
          continue;
        }
        if (!validFrozenKeys.has(key)) {
          this.records.delete(key);
          recordsMutated = true;
        }
      }
    }

    // Populate NOT_EVALUABLE slots for ALL settled completed trading sessions without an evaluated record
    // (preserving existing valid localStorage records within the 5-completed-day window).
    this.notEvaluableRecords.clear();
    const settledSorted = Array.from(completedSettlements.entries()).sort((a, b) => {
      const d = b[1].date.localeCompare(a[1].date);
      if (d !== 0) return d;
      return b[1].session.localeCompare(a[1].session);
    });

    for (const [key, settlement] of settledSorted) {
      if (!validFrozenKeys.has(key) && !this.records.has(key)) {
        this.notEvaluableRecords.set(key, {
          id: key,
          date: settlement.date,
          session: settlement.session,
          officialTwod: settlement.twod,
          reason: rejectedPredictionKeys.has(key)
            ? 'Prediction not frozen at lock'
            : 'Frozen prediction unavailable',
        });
      }
    }

    const prunedDates = this.enforceRetention();
    if (canReconcileDeletions || prunedDates.length > 0 || recordsMutated) {
      this.persistToStorage();
    }
    this.notify();

    return this.getRollingSummary();
  }

  /**
   * Resets tracker (strictly for tests).
   */
  public clear(): void {
    this.records.clear();
    this.notEvaluableRecords.clear();
    if (this.isPersistent) {
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.removeItem(this.storageKey);
        }
      } catch {
        // Ignore
      }
    }
    this.notify();
  }
}

/**
 * Singleton instance for app-wide rolling 1-week Top-10 observation.
 */
export const globalTop10HitMissTracker = new Top10HitMissTracker();

