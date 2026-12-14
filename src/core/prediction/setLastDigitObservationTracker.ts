import { MarketSession, VerifiedMarketRecord } from '../../types/market';
import { SetLastDigitSignalV1, extractSetLastDigit } from './setLastDigitSignalV1';
import { MarketCalendar } from '../market/marketCalendar';
import { TimezoneContract } from '../market/timezoneUtils';
import { LiveObservationBuffer } from '../market/liveObservationBuffer';
import { SESSION_SCHEDULES } from '../market/marketOpenGate';

export type SetLastDigitObservationStatus = 'HIT' | 'MISS';
export type SetLastDigitSessionDisplayStatus = SetLastDigitObservationStatus | 'NOT_EVALUABLE';

export interface SetLastDigitObservationRecord {
  id: string; // Format: ${date}_${session}
  date: string; // YYYY-MM-DD
  session: MarketSession; // 'AM' | 'PM'
  candidateDigits: string[]; // Predicted candidate digits (1 to 3 digits)
  officialSetLastDigit: string; // Official SET settlement last decimal digit
  status: SetLastDigitObservationStatus; // Strictly HIT or MISS
  evaluatedAt: string; // ISO timestamp
}

export interface SetLastDigitNotEvaluableRecord {
  id: string; // Format: ${date}_${session}
  date: string; // YYYY-MM-DD
  session: MarketSession; // 'AM' | 'PM'
  officialSetLastDigit: string;
  status: 'NOT_EVALUABLE';
  reason: string;
}

export interface SetLastDigitObservationMetric {
  hitCount: number;
  total: number;
  hitRatePercent: number;
  ratioText: string; // e.g. "AM HIT: 2/2"
}

export interface SetLastDigitObservationSummary {
  am: SetLastDigitObservationMetric;
  pm: SetLastDigitObservationMetric;
  overall: SetLastDigitObservationMetric;
  records: SetLastDigitObservationRecord[];
  notEvaluableRecords: SetLastDigitNotEvaluableRecord[];
  sessionCount: number;
}

export interface CachedClientFrozenSetSignal {
  date: string;
  session: MarketSession;
  candidates: string[];
  isFrozen: true;
  status: 'FINAL_LOCKED';
  liveObservationsCount: number;
  frozenAt: string;
  provenance?: string;
}

export interface FrozenSignalCacheVerification {
  currentTime: Date | string;
  provenance: string;
  hasSettlement?: boolean;
  officialRecords?: VerifiedMarketRecord[];
  liveObservations: Array<{
    date?: string;
    time?: string;
    session?: MarketSession;
    set?: number;
    value?: number;
    timestamp?: string;
    source?: string;
  }>;
}

const VERIFIED_FROZEN_SIGNAL_STATUSES = new Set([
  'FINAL_LOCKED',
  'FINAL_SIGNAL',
  'LOCKED',
  'SETTLED',
  'FROZEN',
]);

function isGenuineSignalProvenance(provenance?: string | null): boolean {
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

function parseStrictSignalClock(input: Date | string | undefined | null): number | null {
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

const STORAGE_KEY = 'MM2D_SET_LAST_DIGIT_OBSERVATION_V1';
const CLIENT_FROZEN_CACHE_KEY = 'MM2D_SET_LAST_DIGIT_FROZEN_CACHE_V1';

/**
 * Step 63 / 65: SET_LAST_DIGIT_V1 Production Observation Tracker
 *
 * Rules:
 * 1. For each completed valid trading day (past days or current day once PM settlement closes):
 *    - Compare genuine frozen SET_LAST_DIGIT_V1 candidate digit(s) backed by pre-lock live observations
 *      with official SET settlement's last decimal digit.
 *    - If official digit is among candidates -> HIT.
 *    - Otherwise -> MISS.
 *    - Missing/unfrozen/zero-live-tick sessions -> NOT_EVALUABLE (occupies 5-day window slot, excluded from denominators).
 * 2. Incomplete current trading day is excluded until PM official settlement arrives.
 * 3. Never generate or store a historical signal without genuine pre-lock live observations.
 * 4. Frozen D1 server signals take precedence and replace stale local cache entries.
 * 5. Never use live.twod (extracts exclusively from official SET index settlement).
 * 6. Keep AM and PM separate.
 * 7. Saturday / Sunday / official SET holidays strictly excluded from observation count.
 * 8. Retention: keeps latest 5 completed trading days only (max 10 sessions); minimal temporary storage.
 *    When a 6th completed trading day enters, automatically evicts the oldest completed day.
 */
export class SetLastDigitObservationTracker {
  public static readonly MAX_TRADING_DAYS = 5;
  public static readonly MAX_SESSIONS = 10;

  private records: Map<string, SetLastDigitObservationRecord> = new Map();
  private notEvaluableRecords: Map<string, SetLastDigitNotEvaluableRecord> = new Map();
  private isLoaded = false;
  private storageKey: string;
  private isPersistent: boolean;
  private listeners: Set<(summary: SetLastDigitObservationSummary) => void> = new Set();

  constructor(storageKey = STORAGE_KEY, isPersistent = true) {
    this.storageKey = storageKey;
    this.isPersistent = isPersistent;
    if (this.isPersistent) {
      this.loadFromStorage();
    }
  }

  private getKey(date: string, session: MarketSession): string {
    return `${date}_${session}`;
  }

  public static extractValidSettlementDigitFromRecord(
    officialSettlement: VerifiedMarketRecord | string | number
  ): string | null {
    let officialDigit: string | null = null;

    if (typeof officialSettlement === 'object' && officialSettlement !== null) {
      if (!officialSettlement.isSettlement) {
        return null; // Unfinished session: cannot evaluate
      }
      const rawVal = officialSettlement.setRaw || officialSettlement.setNumeric;
      if (rawVal === undefined || rawVal === null || String(rawVal).trim() === '') {
        return null;
      }
      officialDigit = extractSetLastDigit(rawVal);
    } else if (typeof officialSettlement === 'string') {
      const cleanStr = officialSettlement.trim();
      if (!cleanStr) return null;
      officialDigit = extractSetLastDigit(cleanStr);
    } else if (typeof officialSettlement === 'number' && Number.isFinite(officialSettlement)) {
      officialDigit = extractSetLastDigit(officialSettlement);
    } else {
      return null;
    }

    if (officialDigit === null || !/^\d$/.test(officialDigit)) {
      return null;
    }

    return officialDigit;
  }

  /**
   * Resolves verified SET settlements belonging strictly to COMPLETED valid trading days.
   * Excludes weekends, holidays, unfinished checkpoints, future dates, and the current trading day
   * until PM official settlement arrives.
   */
  public static resolveCompletedTradingDays(
    officialRecords: VerifiedMarketRecord[],
    currentDate?: string
  ): {
    todayBkk: string;
    completedDates: Set<string>;
    incompleteDates: Set<string>;
    completedSettlements: Map<string, VerifiedMarketRecord>;
  } {
    const todayBkk = (currentDate || TimezoneContract.toBangkok(new Date()).dateStr).trim();
    const byDate = new Map<string, { am?: VerifiedMarketRecord; pm?: VerifiedMarketRecord }>();

    for (const r of officialRecords || []) {
      if (
        !r ||
        !Boolean(r.isSettlement) ||
        !r.date ||
        (r.session !== 'AM' && r.session !== 'PM')
      ) {
        continue;
      }
      const cleanDate = r.date.trim();
      if (cleanDate > todayBkk) continue;
      if (
        MarketCalendar.isWeekend(cleanDate) ||
        !MarketCalendar.isTradingDay(cleanDate, officialRecords, todayBkk).isTradingDay
      ) {
        continue;
      }
      if (!SetLastDigitObservationTracker.extractValidSettlementDigitFromRecord(r)) {
        continue;
      }

      const dayGroup = byDate.get(cleanDate) || {};
      if (r.session === 'AM') {
        dayGroup.am = { ...r, date: cleanDate };
      } else {
        dayGroup.pm = { ...r, date: cleanDate };
      }
      byDate.set(cleanDate, dayGroup);
    }

    const completedDates = new Set<string>();
    const incompleteDates = new Set<string>();
    const completedSettlements = new Map<string, VerifiedMarketRecord>();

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
   * Temporary 5-day localStorage cache for genuine client-captured pre-lock SET Last Digit signals.
   * Fails closed unless all verification invariants pass:
   * - Valid trading day, session ('AM' | 'PM'), 1-3 digit candidates, liveObservationsCount > 0
   * - Valid currentTime strictly matching target date and [openTime, lockTime) in Bangkok
   * - No official settlement present for (date, session)
   * - Verified non-checkpoint live provenance & >= 1 genuine pre-lock live observation
   */
  public static cacheGenuineFrozenSignal(
    date: string,
    session: MarketSession,
    candidates: readonly string[],
    liveObservationsCount: number,
    verification?: FrozenSignalCacheVerification
  ): boolean {
    try {
      if (
        !date ||
        !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        (session !== 'AM' && session !== 'PM') ||
        !Array.isArray(candidates) ||
        candidates.length === 0 ||
        typeof liveObservationsCount !== 'number' ||
        !Number.isFinite(liveObservationsCount) ||
        liveObservationsCount <= 0
      ) {
        return false;
      }

      if (!verification || typeof verification !== 'object') {
        return false;
      }

      if (!isGenuineSignalProvenance(verification.provenance)) {
        return false;
      }

      const clockMs = parseStrictSignalClock(verification.currentTime);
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

      if (!Array.isArray(verification.liveObservations) || verification.liveObservations.length === 0) {
        return false;
      }

      const genuineObsCount = verification.liveObservations.filter((obs) => {
        if (!obs || typeof obs !== 'object') return false;
        if (typeof obs.set !== 'number' || !Number.isFinite(obs.set) || obs.set < 100) return false;
        const source = obs.source ?? verification.provenance;
        if (!LiveObservationBuffer.isGenuineLiveSource(source)) return false;
        if (obs.date !== undefined && obs.date !== date) return false;
        if (obs.session !== undefined && obs.session !== session) return false;

        if (!obs.time || typeof obs.time !== 'string') return false;
        let cleanTime = obs.time.trim();
        if (cleanTime.includes('T')) cleanTime = cleanTime.split('T')[1].slice(0, 8);
        if (cleanTime.includes(' ')) cleanTime = cleanTime.split(' ')[1].slice(0, 8);
        if (!/^\d{2}:\d{2}:\d{2}$/.test(cleanTime)) return false;
        if (cleanTime < schedule.openTimeString || cleanTime >= schedule.lockTimeString) return false;

        if (obs.timestamp !== undefined) {
          const tsMs = parseStrictSignalClock(obs.timestamp);
          if (tsMs === null) return false;
          const obsBkk = TimezoneContract.toBangkok(tsMs);
          if (obsBkk.dateStr !== date) return false;
          if (obsBkk.timeStr < schedule.openTimeString || obsBkk.timeStr >= schedule.lockTimeString) return false;
        }
        return true;
      }).length;

      if (genuineObsCount <= 0) {
        return false;
      }

      const cleanCandidates = Array.from(
        new Set(candidates.map((d) => String(d).trim()).filter((d) => /^\d$/.test(d)))
      ).slice(0, 3);
      if (cleanCandidates.length === 0) return false;

      if (typeof window === 'undefined' || !window.localStorage) return false;

      const list = SetLastDigitObservationTracker.getCachedFrozenSignals();
      const map = new Map<string, CachedClientFrozenSetSignal>();
      for (const item of list) {
        map.set(`${item.date}_${item.session}`, item);
      }

      const key = `${date}_${session}`;
      map.set(key, {
        date,
        session,
        candidates: cleanCandidates,
        isFrozen: true,
        status: 'FINAL_LOCKED',
        liveObservationsCount,
        frozenAt: bkk.isoString,
        provenance: verification.provenance.trim(),
      });

      const distinctDates = Array.from(new Set(Array.from(map.values()).map((x) => x.date)))
        .sort((a, b) => b.localeCompare(a))
        .slice(0, SetLastDigitObservationTracker.MAX_TRADING_DAYS);
      const keepSet = new Set(distinctDates);
      const pruned = Array.from(map.values()).filter((x) => keepSet.has(x.date));
      window.localStorage.setItem(CLIENT_FROZEN_CACHE_KEY, JSON.stringify(pruned));
      return true;
    } catch {
      return false;
    }
  }

  public static getCachedFrozenSignals(): CachedClientFrozenSetSignal[] {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return [];
      const raw = window.localStorage.getItem(CLIENT_FROZEN_CACHE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (x): x is CachedClientFrozenSetSignal =>
          Boolean(x) &&
          typeof x.date === 'string' &&
          /^\d{4}-\d{2}-\d{2}$/.test(x.date) &&
          (x.session === 'AM' || x.session === 'PM') &&
          Array.isArray(x.candidates) &&
          x.candidates.length > 0 &&
          x.isFrozen === true &&
          typeof x.status === 'string' &&
          VERIFIED_FROZEN_SIGNAL_STATUSES.has(x.status.trim().toUpperCase()) &&
          typeof x.liveObservationsCount === 'number' &&
          x.liveObservationsCount > 0 &&
          typeof x.frozenAt === 'string' &&
          !Number.isNaN(Date.parse(x.frozenAt)) &&
          (x.provenance === undefined || isGenuineSignalProvenance(x.provenance))
      );
    } catch {
      return [];
    }
  }

  private loadFromStorage(): void {
    if (this.isLoaded) return;
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const raw = window.localStorage.getItem(this.storageKey);
        if (raw) {
          const parsed: SetLastDigitObservationRecord[] = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              if (
                item &&
                item.date &&
                item.session &&
                Array.isArray(item.candidateDigits) &&
                typeof item.officialSetLastDigit === 'string' &&
                (item.status === 'HIT' || item.status === 'MISS')
              ) {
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
      // Storage errors handled gracefully
    }
  }

  private notify(): void {
    const summary = this.getSummary();
    for (const listener of this.listeners) {
      try {
        listener(summary);
      } catch (err) {
        console.warn('Error in SetLastDigitObservationTracker listener:', err);
      }
    }
  }

  public subscribe(callback: (summary: SetLastDigitObservationSummary) => void): () => void {
    this.listeners.add(callback);
    callback(this.getSummary());
    return () => {
      this.listeners.delete(callback);
    };
  }

  private extractValidSettlementDigit(
    officialSettlement: VerifiedMarketRecord | string | number
  ): string | null {
    return SetLastDigitObservationTracker.extractValidSettlementDigitFromRecord(officialSettlement);
  }

  private buildRecord(
    date: string,
    session: MarketSession,
    candidateDigits: string[],
    officialSettlement: VerifiedMarketRecord | string | number
  ): SetLastDigitObservationRecord | null {
    const cleanDate = date.trim();
    if (!cleanDate) return null;

    if (MarketCalendar.isWeekend(cleanDate) || !MarketCalendar.isTradingDay(cleanDate).isTradingDay) {
      return null;
    }

    const officialDigit = this.extractValidSettlementDigit(officialSettlement);
    if (!officialDigit) {
      return null;
    }

    const cleanCandidates = Array.from(
      new Set(candidateDigits.map((d) => String(d).trim()).filter((d) => /^\d$/.test(d)))
    );

    if (cleanCandidates.length === 0) {
      return null;
    }

    const isHit = cleanCandidates.includes(officialDigit);
    const status: SetLastDigitObservationStatus = isHit ? 'HIT' : 'MISS';

    const key = this.getKey(cleanDate, session);
    return {
      id: key,
      date: cleanDate,
      session,
      candidateDigits: cleanCandidates,
      officialSetLastDigit: officialDigit,
      status,
      evaluatedAt: new Date().toISOString(),
    };
  }

  /**
   * Evaluates a completed session against official SET settlement.
   * If official SET last decimal digit is in candidateDigits -> HIT, else MISS.
   * Rejects unfinished sessions without official settlement.
   */
  public recordSession(
    date: string,
    session: MarketSession,
    candidateDigits: string[],
    officialSettlement: VerifiedMarketRecord | string | number
  ): SetLastDigitObservationRecord | null {
    this.loadFromStorage();

    const record = this.buildRecord(date, session, candidateDigits, officialSettlement);
    if (!record) return null;

    const key = record.id;
    this.notEvaluableRecords.delete(key);
    this.records.set(key, record);
    this.enforceRetention();
    this.persistToStorage();
    this.notify();

    return record;
  }

  /**
   * Enforces retention policy: keeps latest distinct completed trading days up to MAX_TRADING_DAYS
   * (including NOT_EVALUABLE slots).
   */
  public enforceRetention(): string[] {
    const dates = new Set<string>();
    for (const rec of this.records.values()) {
      dates.add(rec.date);
    }
    for (const rec of this.notEvaluableRecords.values()) {
      dates.add(rec.date);
    }

    const sortedDates = Array.from(dates).sort((a, b) => b.localeCompare(a));
    if (sortedDates.length <= SetLastDigitObservationTracker.MAX_TRADING_DAYS) {
      return [];
    }

    const activeDates = new Set(sortedDates.slice(0, SetLastDigitObservationTracker.MAX_TRADING_DAYS));
    const prunedDates: string[] = [];

    for (const [key, rec] of Array.from(this.records.entries())) {
      if (!activeDates.has(rec.date)) {
        this.records.delete(key);
        if (!prunedDates.includes(rec.date)) {
          prunedDates.push(rec.date);
        }
      }
    }

    for (const [key, rec] of Array.from(this.notEvaluableRecords.entries())) {
      if (!activeDates.has(rec.date)) {
        this.notEvaluableRecords.delete(key);
      }
    }

    return prunedDates;
  }

  /**
   * Returns all recorded evaluated HIT/MISS observations sorted latest first.
   */
  public getRecords(): SetLastDigitObservationRecord[] {
    this.loadFromStorage();
    this.enforceRetention();
    return Array.from(this.records.values()).sort((a, b) => {
      const cmp = b.date.localeCompare(a.date);
      if (cmp !== 0) return cmp;
      return a.session.localeCompare(b.session);
    });
  }

  /**
   * Returns all NOT_EVALUABLE settled sessions sorted latest first.
   */
  public getNotEvaluableRecords(): SetLastDigitNotEvaluableRecord[] {
    this.loadFromStorage();
    this.enforceRetention();
    return Array.from(this.notEvaluableRecords.values()).sort((a, b) => {
      const cmp = b.date.localeCompare(a.date);
      if (cmp !== 0) return cmp;
      return a.session.localeCompare(b.session);
    });
  }

  /**
   * Calculates overall, AM, and PM performance metrics strictly over actual evaluated sessions.
   * Excludes NOT_EVALUABLE sessions from denominators and percentages.
   */
  public getSummary(): SetLastDigitObservationSummary {
    this.loadFromStorage();
    this.enforceRetention();

    let amHit = 0;
    let amTotal = 0;
    let pmHit = 0;
    let pmTotal = 0;

    const records = this.getRecords();
    const notEvaluableRecords = this.getNotEvaluableRecords();

    for (const rec of records) {
      if (rec.session === 'AM') {
        amTotal++;
        if (rec.status === 'HIT') amHit++;
      } else {
        pmTotal++;
        if (rec.status === 'HIT') pmHit++;
      }
    }

    const overallTotal = amTotal + pmTotal;
    const overallHit = amHit + pmHit;

    return {
      am: {
        hitCount: amHit,
        total: amTotal,
        hitRatePercent: amTotal > 0 ? Math.round((amHit / amTotal) * 1000) / 10 : 0,
        ratioText: `AM HIT: ${amHit}/${amTotal}`,
      },
      pm: {
        hitCount: pmHit,
        total: pmTotal,
        hitRatePercent: pmTotal > 0 ? Math.round((pmHit / pmTotal) * 1000) / 10 : 0,
        ratioText: `PM HIT: ${pmHit}/${pmTotal}`,
      },
      overall: {
        hitCount: overallHit,
        total: overallTotal,
        hitRatePercent: overallTotal > 0 ? Math.round((overallHit / overallTotal) * 1000) / 10 : 0,
        ratioText: `TOTAL HIT: ${overallHit}/${overallTotal}`,
      },
      records,
      notEvaluableRecords,
      sessionCount: overallTotal,
    };
  }

  /**
   * Reconciles verified official settlement records ONLY when genuine pre-lock live SET
   * observations exist for that session and strictly for COMPLETED trading days.
   *
   * Zero-live-tick historical backfill is strictly prohibited:
   * - Never calls SetLastDigitSignalV1.predict without pre-lock live observations.
   * - Settled completed sessions lacking frozen candidates or live observations remain NOT_EVALUABLE
   *   and occupy a 5-day window slot while excluded from HIT/MISS denominators.
   */
  public syncFromOfficialSettlements(
    officialRecords: VerifiedMarketRecord[],
    liveObservationsBySession?: Map<string, Array<{ set: number; time: string; timestamp?: string }>>,
    options?: { currentDate?: string }
  ): SetLastDigitObservationSummary {
    this.loadFromStorage();

    if (!officialRecords || officialRecords.length === 0) {
      return this.getSummary();
    }

    const { todayBkk, completedDates, incompleteDates, completedSettlements } =
      SetLastDigitObservationTracker.resolveCompletedTradingDays(officialRecords, options?.currentDate);

    let recordsMutated = false;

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

    const settlementRecords = Array.from(completedSettlements.values()).sort((a, b) => {
      const d = a.date.localeCompare(b.date);
      if (d !== 0) return d;
      return a.session.localeCompare(b.session);
    });

    this.notEvaluableRecords.clear();

    for (const settlement of settlementRecords) {
      const key = this.getKey(settlement.date, settlement.session);

      if (this.records.has(key)) {
        continue;
      }

      const sessionLive = liveObservationsBySession?.get(key) || [];
      if (sessionLive.length === 0) {
        const officialDigit = this.extractValidSettlementDigit(settlement);
        if (officialDigit) {
          this.notEvaluableRecords.set(key, {
            id: key,
            date: settlement.date,
            session: settlement.session,
            officialSetLastDigit: officialDigit,
            status: 'NOT_EVALUABLE',
            reason: 'No frozen live-tick signal available',
          });
        }
        continue;
      }

      const lockTimeStr = settlement.session === 'AM' ? '12:00:00' : '16:00:00';
      const lockClockTime = `${settlement.date}T${lockTimeStr}+07:00`;

      const prediction = SetLastDigitSignalV1.predict({
        targetDate: settlement.date,
        session: settlement.session,
        historicalRecords: officialRecords,
        liveObservations: sessionLive,
        currentTime: lockClockTime,
      });

      if (prediction.candidates && prediction.candidates.length > 0 && prediction.liveObservationCount > 0) {
        const candidateDigits = prediction.candidates.map((c) => c.digit);
        const rec = this.buildRecord(settlement.date, settlement.session, candidateDigits, settlement);
        if (rec) {
          this.records.set(key, rec);
          recordsMutated = true;
        }
      } else {
        const officialDigit = this.extractValidSettlementDigit(settlement);
        if (officialDigit) {
          this.notEvaluableRecords.set(key, {
            id: key,
            date: settlement.date,
            session: settlement.session,
            officialSetLastDigit: officialDigit,
            status: 'NOT_EVALUABLE',
            reason: 'No frozen live-tick signal available',
          });
        }
      }
    }

    const prunedDates = this.enforceRetention();
    if (prunedDates.length > 0 || recordsMutated) {
      this.persistToStorage();
    }
    this.notify();

    return this.getSummary();
  }

  /**
   * Synchronizes observation records from frozen signals and verified completed-day settlements.
   *
   * Rules:
   * 1. Excludes incomplete current trading day until PM official settlement arrives.
   * 2. Genuine frozen D1 signals take precedence and REPLACE any stale local cache entry for the same session.
   * 3. Rejects unfrozen signals or signals without pre-lock live observations (liveObservationsCount <= 0 or missing).
   * 4. Preserves existing valid localStorage records on D1 unconfigured/offline/empty/partial responses.
   * 5. Populates NOT_EVALUABLE slots for settled completed trading sessions lacking valid frozen live-tick signals.
   * 6. Automatically evicts oldest completed day when a 6th completed day enters the 5-day window.
   */
  public syncFromFrozenSignals(
    signals: Array<{
      date: string;
      session: MarketSession;
      candidates: string[];
      isFrozen?: boolean | number | null;
      status?: string | null;
      liveObservationsCount?: number;
    }>,
    officialRecords: VerifiedMarketRecord[],
    options?: {
      authoritativeSync?: boolean;
      d1Available?: boolean;
      isCompleteDataset?: boolean;
      queryLimit?: number;
      currentDate?: string;
    }
  ): SetLastDigitObservationSummary {
    this.loadFromStorage();

    if (!officialRecords || officialRecords.length === 0) {
      return this.getSummary();
    }

    const { todayBkk, completedDates, incompleteDates, completedSettlements } =
      SetLastDigitObservationTracker.resolveCompletedTradingDays(officialRecords, options?.currentDate);

    let recordsMutated = false;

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
    const rejectedReasonByKey = new Map<string, string>();

    const sortedSignals = [...(signals || [])].sort((a, b) => {
      const d = a.date.localeCompare(b.date);
      if (d !== 0) return d;
      return a.session.localeCompare(b.session);
    });

    const isLimitedTruncated = Boolean(
      options?.queryLimit && options.queryLimit > 0 && sortedSignals.length >= options.queryLimit
    );
    const canReconcileDeletions = Boolean(
      options?.authoritativeSync &&
        options?.d1Available === true &&
        options?.isCompleteDataset === true &&
        sortedSignals.length > 0 &&
        !isLimitedTruncated
    );
    const minReturnedDate =
      options?.queryLimit && options.queryLimit > 0 && sortedSignals.length > 0
        ? sortedSignals[0].date
        : null;

    for (const sig of sortedSignals) {
      const key = this.getKey(sig.date, sig.session);
      const settlement = completedSettlements.get(key);

      if (
        incompleteDates.has(sig.date) ||
        sig.date > todayBkk ||
        (sig.date === todayBkk && !completedDates.has(todayBkk))
      ) {
        continue;
      }

      const explicitlyUnfrozen = sig.isFrozen !== undefined && sig.isFrozen !== true && sig.isFrozen !== 1;
      const statusNorm = typeof sig.status === 'string' ? sig.status.trim().toUpperCase() : '';
      const disallowedStatus =
        statusNorm === 'WAITING_FOR_MARKET_OPEN' ||
        statusNorm === 'LIVE_ANALYSIS' ||
        statusNorm === 'WAITING_FOR_LIVE_SET' ||
        statusNorm === 'MARKET_CLOSED';
      const missingOrZeroLiveTicks =
        typeof sig.liveObservationsCount !== 'number' || sig.liveObservationsCount <= 0;

      if (explicitlyUnfrozen || disallowedStatus || missingOrZeroLiveTicks || !sig.candidates || sig.candidates.length === 0) {
        rejectedReasonByKey.set(
          key,
          missingOrZeroLiveTicks ? 'Signal lacked pre-lock live observations' : 'Signal not frozen at lock'
        );
        if (!validFrozenKeys.has(key) && canReconcileDeletions && (!minReturnedDate || sig.date >= minReturnedDate)) {
          if (this.records.delete(key)) {
            recordsMutated = true;
          }
        }
        continue;
      }

      if (settlement) {
        const rec = this.buildRecord(sig.date, sig.session, sig.candidates, settlement);
        if (rec) {
          validFrozenKeys.add(key);
          const existing = this.records.get(key);
          if (
            !existing ||
            existing.status !== rec.status ||
            existing.officialSetLastDigit !== rec.officialSetLastDigit ||
            JSON.stringify(existing.candidateDigits) !== JSON.stringify(rec.candidateDigits)
          ) {
            this.notEvaluableRecords.delete(key);
            this.records.set(key, rec);
            recordsMutated = true;
          }
        }
      }
    }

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

    this.notEvaluableRecords.clear();
    const sortedSettlements = Array.from(completedSettlements.entries()).sort((a, b) => {
      const d = b[1].date.localeCompare(a[1].date);
      if (d !== 0) return d;
      return b[1].session.localeCompare(a[1].session);
    });

    for (const [key, settlement] of sortedSettlements) {
      if (!validFrozenKeys.has(key) && !this.records.has(key)) {
        const officialDigit = this.extractValidSettlementDigit(settlement);
        if (officialDigit) {
          this.notEvaluableRecords.set(key, {
            id: key,
            date: settlement.date,
            session: settlement.session,
            officialSetLastDigit: officialDigit,
            status: 'NOT_EVALUABLE',
            reason: rejectedReasonByKey.get(key) || 'No frozen live-tick signal available',
          });
        }
      }
    }

    const prunedDates = this.enforceRetention();
    if (canReconcileDeletions || prunedDates.length > 0 || recordsMutated) {
      this.persistToStorage();
    }
    this.notify();

    return this.getSummary();
  }

  /**
   * Clears in-memory and persistent records (primarily for testing)
   */
  public clear(): void {
    this.records.clear();
    this.notEvaluableRecords.clear();
    if (this.isPersistent && typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(this.storageKey);
    }
    this.notify();
  }
}

export const globalSetLastDigitObservationTracker = new SetLastDigitObservationTracker();

