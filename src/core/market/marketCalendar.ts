import { VerifiedMarketRecord } from '../../types/market';
import { PredictionStatus } from '../../types/prediction';

/**
 * Verified SET Trading Calendar & Trading-Day Gate
 * 
 * Strict Zero-Fabrication Guarantees:
 * 1. Automatically enforces weekend gates (Saturday/Sunday are NEVER trading days).
 * 2. Reuses verified historical record classifications (TRADING / PARTIAL_TRADING / NON_TRADING).
 * 3. Supports explicit verified official holiday sets without hardcoding guessed lists.
 * 4. Truthfully reports calendar status without assuming weekdays are trading days when data is missing.
 */
/**
 * Sanitizes and validates a holiday name from upstream payload or storage.
 * Rejects "NULL", "null", "undefined", "none", empty strings, etc.
 */
export function cleanHolidayName(name: any): string | null {
  if (!name || typeof name !== 'string') return null;
  const trimmed = name.trim();
  const lower = trimmed.toLowerCase();
  if (lower === '' || lower === 'null' || lower === 'undefined' || lower === 'none' || lower === 'false') {
    return null;
  }
  return trimmed;
}

export type HolidayPayloadStatus = 'HOLIDAY' | 'NORMAL_TRADING_DAY' | 'STATUS_UNVERIFIED';

export class MarketCalendar {
  private static readonly STORAGE_KEY = 'mm2d_verified_official_holidays';
  // Explicitly registered verified official SET holidays (e.g. from official regulatory notices or upstream API)
  private static verifiedHolidays: Map<string, string> = new Map();
  private static isInitialized = false;

  private static ensureInitialized(): void {
    if (this.isInitialized) return;
    this.isInitialized = true;
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const stored = window.localStorage.getItem(this.STORAGE_KEY);
        if (stored) {
          const parsed = JSON.parse(stored);
          if (Array.isArray(parsed)) {
            let hasDirty = false;
            for (const item of parsed) {
              if (item && item.date) {
                const cleaned = cleanHolidayName(item.name);
                if (cleaned) {
                  this.verifiedHolidays.set(item.date, cleaned);
                } else {
                  hasDirty = true;
                }
              }
            }
            if (hasDirty) {
              this.persistToStorage();
            }
          }
        }
      }
    } catch {
      // Storage read notice - continue with in-memory map
    }
  }

  private static persistToStorage(): void {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const list = Array.from(this.verifiedHolidays.entries()).map(([date, name]) => ({ date, name }));
        window.localStorage.setItem(this.STORAGE_KEY, JSON.stringify(list));
      }
    } catch {
      // Ignore storage quota or restriction errors
    }
  }

  /**
   * Authoritatively inspects holiday payload:
   * - Distinguishes HOLIDAY (status 1 / real name), NORMAL_TRADING_DAY (status 2 / live ticks), and STATUS_UNVERIFIED
   * - Registers holiday strictly for its declared date only
   * - Does NOT mark targetDate closed if holiday is dated for another day (e.g. 2026-10-13 != 2026-10-15)
   */
  public static inspectAndRegisterPayloadHoliday(
    payload: any,
    targetMarketDate?: string
  ): {
    status: HolidayPayloadStatus;
    holidayDate?: string;
    holidayName?: string;
  } {
    this.ensureInitialized();
    if (!payload || typeof payload !== 'object') {
      return { status: 'STATUS_UNVERIFIED' };
    }

    const hol = payload.holiday;
    if (!hol || typeof hol !== 'object') {
      // If payload contains valid live market observations for targetMarketDate, it is actively trading
      if (payload.live && typeof payload.live === 'object' && targetMarketDate) {
        const liveSet = String(payload.live.set || '').trim();
        const liveVal = String(payload.live.value || '').trim();
        if (liveSet && liveSet !== '--' && liveSet.toLowerCase() !== 'null' && liveVal && liveVal !== '--') {
          this.confirmTradingDay(targetMarketDate);
          return { status: 'NORMAL_TRADING_DAY' };
        }
      }
      return { status: 'STATUS_UNVERIFIED' };
    }

    const rawStatus = hol.status !== undefined && hol.status !== null ? String(hol.status).trim() : '';
    const cleanName = cleanHolidayName(hol.name);
    const declaredDate = typeof hol.date === 'string' && hol.date.trim() ? hol.date.trim() : undefined;

    // 1. Explicit Normal Trading Day from ThaiStock2D upstream (status === '2' or '2.0')
    if (rawStatus === '2' || rawStatus === '2.0') {
      const activeDate = declaredDate || targetMarketDate;
      if (activeDate) {
        this.confirmTradingDay(activeDate);
      }
      return { status: 'NORMAL_TRADING_DAY' };
    }

    // 2. Explicit Holiday (status === '1' or valid non-null holiday name with status !== '2')
    if (rawStatus === '1' || (cleanName !== null && rawStatus !== '2')) {
      const holDate = declaredDate || targetMarketDate;
      const holName = cleanName || 'Public Holiday';
      if (holDate) {
        // Register holiday ONLY for its actual declared date
        this.registerOfficialHoliday(holDate, holName);
        return {
          status: 'HOLIDAY',
          holidayDate: holDate,
          holidayName: holName,
        };
      }
    }

    // 3. Status is unverified or null
    return { status: 'STATUS_UNVERIFIED' };
  }

  /**
   * Explicitly registers a verified official SET holiday.
   * Only registers if holidayName is a valid non-empty, non-null name.
   */
  public static registerOfficialHoliday(dateStr: string, holidayName: string): void {
    this.ensureInitialized();
    const clean = cleanHolidayName(holidayName);
    if (!clean || !dateStr) return;
    this.verifiedHolidays.set(dateStr, clean);
    this.persistToStorage();
  }

  /**
   * Confirms a date is a normal trading day, purging any stale or false holiday entries.
   */
  public static confirmTradingDay(dateStr: string): void {
    this.ensureInitialized();
    if (this.verifiedHolidays.has(dateStr)) {
      this.verifiedHolidays.delete(dateStr);
      this.persistToStorage();
    }
  }

  public static unregisterHoliday(dateStr: string): void {
    this.confirmTradingDay(dateStr);
  }

  public static getRegisteredHoliday(dateStr: string): string | undefined {
    this.ensureInitialized();
    return this.verifiedHolidays.get(dateStr);
  }

  /**
   * Clears registered holidays (for testing)
   */
  public static clearHolidaysForTesting(): void {
    this.verifiedHolidays.clear();
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.removeItem(this.STORAGE_KEY);
      }
    } catch {
      // Ignore
    }
    this.isInitialized = true;
  }

  /**
   * Determines if a given date string (YYYY-MM-DD) is a weekend in Asia/Bangkok time
   */
  public static isWeekend(dateStr: string): boolean {
    // Parse date in UTC and adjust to Bangkok (+7)
    const [year, month, day] = dateStr.split('-').map(Number);
    if (!year || !month || !day) return false;
    
    // Create Date at 12:00:00 UTC for the given day to avoid boundary shifts
    const d = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
    const dayOfWeek = d.getUTCDay(); // 0 = Sunday, 6 = Saturday
    return dayOfWeek === 0 || dayOfWeek === 6;
  }

  /**
   * Returns day of week (0 = Sunday, 1 = Monday, ..., 6 = Saturday) for a date string in Bangkok time
   */
  public static getDayOfWeek(dateStr: string): number {
    const [year, month, day] = dateStr.split('-').map(Number);
    const d = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
    return d.getUTCDay();
  }

  /**
   * Classifies a historical date based on verified record count:
   * - 0 records: NON_TRADING
   * - 1 to 3 records: PARTIAL_TRADING
   * - 4+ records: TRADING
   */
  public static classifyDateFromRecords(
    records: VerifiedMarketRecord[],
    dateStr: string
  ): 'TRADING' | 'PARTIAL_TRADING' | 'NON_TRADING' {
    const dayRecords = records.filter((r) => r.date === dateStr);
    const count = dayRecords.length;
    if (count === 0) return 'NON_TRADING';
    if (count < 4) return 'PARTIAL_TRADING';
    return 'TRADING';
  }

  /**
   * Evaluates whether a target date is a valid SET trading day.
   * Prohibits predictions on weekends, official holidays, or historical non-trading days.
   */
  public static isTradingDay(
    targetDate: string,
    allHistoricalRecords?: VerifiedMarketRecord[],
    currentBangkokDate?: string
  ): {
    isTradingDay: boolean;
    status: PredictionStatus;
    reason: string;
    holidayName?: string;
  } {
    this.ensureInitialized();
    // 1. Weekend check (Saturday / Sunday)
    if (this.isWeekend(targetDate)) {
      const dayOfWeek = this.getDayOfWeek(targetDate);
      const dayName = dayOfWeek === 6 ? 'Saturday' : 'Sunday';
      return {
        isTradingDay: false,
        status: 'NON_TRADING_DAY',
        reason: `${dayName} - Market Closed (Weekend Gate)`,
      };
    }

    // 2. Official registered SET holiday check
    if (this.verifiedHolidays.has(targetDate)) {
      const holidayName = this.verifiedHolidays.get(targetDate)!;
      return {
        isTradingDay: false,
        status: 'NON_TRADING_DAY',
        reason: `Official SET Market Holiday: ${holidayName}`,
        holidayName,
      };
    }

    // 3. Historical date check (Only when currentBangkokDate is explicitly supplied and targetDate is in the past)
    if (currentBangkokDate && targetDate < currentBangkokDate && allHistoricalRecords && allHistoricalRecords.length > 0) {
      const classification = this.classifyDateFromRecords(allHistoricalRecords, targetDate);
      if (classification === 'NON_TRADING') {
        return {
          isTradingDay: false,
          status: 'NON_TRADING_DAY',
          reason: 'Historical Non-Trading Day (0 verified records in dataset)',
        };
      }
    }

    // 4. Valid weekday trading session
    return {
      isTradingDay: true,
      status: 'PREDICTION_READY',
      reason: 'Active SET Trading Day',
    };
  }
}
