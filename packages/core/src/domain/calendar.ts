/** Custom fantasy calendar and travel calculator (pure TS). */

export type CalendarMonth = {
  name: string;
  days: number;
};

export type FantasyDate = {
  year: number;
  monthIndex: number; // 0-based
  day: number; // 1-based
};

export type CalendarEvent = {
  id: string;
  title: string;
  date: FantasyDate;
  category: 'festival' | 'history' | 'session' | 'travel' | 'deadline';
  description: string;
  linkedRecordId?: string | null;
  audience: 'dm' | 'party' | 'public';
};

export type TravelPace = 'slow' | 'normal' | 'fast';
export type TravelTerrain =
  'road' | 'plains' | 'forest' | 'hills' | 'mountains' | 'swamp' | 'sea';

export type Journey = {
  id: string;
  name: string;
  origin: string;
  destination: string;
  distanceMiles: number;
  pace: TravelPace;
  terrain: TravelTerrain;
  startDate: FantasyDate;
  completed: boolean;
  notes: string;
};

export type CalendarData = {
  name: string;
  eraLabel: string;
  weekdays: string[];
  months: CalendarMonth[];
  currentDate: FantasyDate;
  events: CalendarEvent[];
  journeys: Journey[];
};

export const CALENDAR_PRESETS: Record<
  string,
  Omit<CalendarData, 'events' | 'journeys'>
> = {
  'atlas-standard': {
    name: 'Atlas Reckoning',
    eraLabel: 'AR',
    weekdays: ['Sable', 'Ember', 'Ash', 'Tide', 'Iron', 'Veil', 'Crown'],
    months: [
      { name: 'Frostwane', days: 30 },
      { name: 'Cindermelt', days: 30 },
      { name: 'Sowing', days: 30 },
      { name: 'Rainreach', days: 30 },
      { name: 'Highsun', days: 30 },
      { name: 'Amberfall', days: 30 },
      { name: 'Duskharvest', days: 30 },
      { name: 'Ironwind', days: 30 },
      { name: 'Longnight', days: 30 },
      { name: 'Lanternwatch', days: 30 },
      { name: 'Stillfrost', days: 30 },
      { name: 'Yearend', days: 30 },
    ],
    currentDate: { year: 1412, monthIndex: 2, day: 14 },
  },
  'lunar-13': {
    name: 'Thirteen Moons',
    eraLabel: 'MC',
    weekdays: ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh'],
    months: Array.from({ length: 13 }, (_, i) => ({
      name: `Moon ${String(i + 1)}`,
      days: 28,
    })),
    currentDate: { year: 304, monthIndex: 0, day: 1 },
  },
  gregorian: {
    name: 'Standard Gregorian',
    eraLabel: 'CE',
    weekdays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
    months: [
      { name: 'January', days: 31 },
      { name: 'February', days: 28 },
      { name: 'March', days: 31 },
      { name: 'April', days: 30 },
      { name: 'May', days: 31 },
      { name: 'June', days: 30 },
      { name: 'July', days: 31 },
      { name: 'August', days: 31 },
      { name: 'September', days: 30 },
      { name: 'October', days: 31 },
      { name: 'November', days: 30 },
      { name: 'December', days: 31 },
    ],
    currentDate: { year: 2026, monthIndex: 0, day: 1 },
  },
};

export function daysInYear(months: readonly CalendarMonth[]): number {
  return months.reduce((sum, m) => sum + Math.max(1, m.days), 0);
}

export function dateToAbsoluteDay(
  date: FantasyDate,
  months: readonly CalendarMonth[],
): number {
  const yearDays = daysInYear(months);
  let offset = date.year * yearDays;
  for (let i = 0; i < Math.min(date.monthIndex, months.length); i += 1) {
    offset += months[i]?.days ?? 30;
  }
  return offset + (date.day - 1);
}

export function absoluteDayToDate(
  absDay: number,
  months: readonly CalendarMonth[],
): FantasyDate {
  const yearDays = Math.max(1, daysInYear(months));
  const year = Math.floor(absDay / yearDays);
  let rem = absDay - year * yearDays;
  if (rem < 0) rem += yearDays;
  for (let i = 0; i < months.length; i += 1) {
    const days = Math.max(1, months[i]?.days ?? 30);
    if (rem < days) return { year, monthIndex: i, day: rem + 1 };
    rem -= days;
  }
  return { year, monthIndex: 0, day: 1 };
}

export function advanceFantasyDate(
  date: FantasyDate,
  deltaDays: number,
  months: readonly CalendarMonth[],
): FantasyDate {
  return absoluteDayToDate(dateToAbsoluteDay(date, months) + deltaDays, months);
}

export function formatFantasyDate(
  date: FantasyDate,
  calendar: Pick<CalendarData, 'months' | 'eraLabel'>,
): string {
  const month =
    calendar.months[date.monthIndex]?.name ?? `Month ${String(date.monthIndex + 1)}`;
  return `${String(date.day)} ${month}, ${String(date.year)} ${calendar.eraLabel}`;
}

export function sameFantasyDate(a: FantasyDate, b: FantasyDate): boolean {
  return a.year === b.year && a.monthIndex === b.monthIndex && a.day === b.day;
}

const PACE_MILES_PER_DAY: Record<TravelPace, number> = {
  slow: 18,
  normal: 24,
  fast: 30,
};

const TERRAIN_MULTIPLIER: Record<TravelTerrain, number> = {
  road: 1.15,
  plains: 1.0,
  forest: 0.75,
  hills: 0.7,
  mountains: 0.5,
  swamp: 0.55,
  sea: 2.0,
};

export function calculateJourneyDays(
  distanceMiles: number,
  pace: TravelPace,
  terrain: TravelTerrain,
): number {
  const daily = PACE_MILES_PER_DAY[pace] * TERRAIN_MULTIPLIER[terrain];
  if (daily <= 0 || distanceMiles <= 0) return 0;
  return Math.max(1, Math.ceil(distanceMiles / daily));
}
