/** Time counted only while a company is open, in its own time zone. Every instant is in unix seconds. */
export type BusinessDay = {
  /** 0 is Sunday. */
  day: number;
  isOpen: boolean;
  opensAt: string;
  closesAt: string;
};
export type Schedule = {
  timezone: string;
  hours: BusinessDay[];
  holidays: Set<string>;
};

const formats = new Map<string, Intl.DateTimeFormat>();

/** The clock on the wall in that zone, read as if it were UTC. */
function wallClock(timezone: string, at: number) {
  let format = formats.get(timezone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formats.set(timezone, format);
  }
  const p = Object.fromEntries(
    format.formatToParts(at * 1000).map((x) => [x.type, Number(x.value)]),
  );
  return (
    Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000
  );
}

/** YYYY-MM-DD in that zone. */
export const localDate = (timezone: string, at: number) =>
  new Date(wallClock(timezone, at) * 1000).toISOString().slice(0, 10);

export function nextDate(date: string) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** When the zone's clock shows this date and HH:MM. */
export function instant(timezone: string, date: string, time = '00:00') {
  const wanted = Date.parse(`${date}T${time}:00Z`) / 1000;
  const offset = (at: number) => wallClock(timezone, at) - at;
  // The second pass corrects a guess that landed across a daylight-saving change.
  return wanted - offset(wanted - offset(wanted));
}

function* openings(s: Schedule, from: number) {
  let date = localDate(s.timezone, from);
  // Ten years, so a schedule closed by holidays cannot loop forever.
  for (let i = 0; i < 3660; i++, date = nextDate(date)) {
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    const hours = s.hours.find((h) => h.day === weekday);
    if (hours?.isOpen && !s.holidays.has(date))
      yield [
        instant(s.timezone, date, hours.opensAt),
        instant(s.timezone, date, hours.closesAt),
      ] as const;
  }
}

/** A company with no open day is treated as always open. */
const neverOpen = (s: Schedule) => !s.hours.some((h) => h.isOpen);

export function addBusinessMinutes(
  s: Schedule,
  start: number,
  minutes: number,
) {
  let left = minutes * 60;
  if (!neverOpen(s))
    for (const [opens, closes] of openings(s, start)) {
      const begin = Math.max(opens, start);
      if (closes <= begin) continue;
      if (begin + left <= closes) return begin + left;
      left -= closes - begin;
    }
  return start + minutes * 60;
}

export function businessMinutesBetween(s: Schedule, from: number, to: number) {
  if (to <= from) return 0;
  if (neverOpen(s)) return Math.round((to - from) / 60);
  let total = 0;
  for (const [opens, closes] of openings(s, from)) {
    if (opens >= to) break;
    total += Math.max(0, Math.min(closes, to) - Math.max(opens, from));
  }
  return Math.round(total / 60);
}
