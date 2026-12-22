import { addDays, startOfDay } from "../util.js";

/** A parsed VEVENT (before recurrence expansion). Times are real instants. */
export interface IcsEvent {
  uid: string;
  title: string;
  start: Date;
  end: Date;
  allDay: boolean;
  location?: string;
  description?: string;
  rrule?: string;
  exdates: number[];
}

function unfold(text: string): string[] {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n[ \t]/g, "").split("\n");
}

function unescapeText(s: string): string {
  return s.replace(/\\n/gi, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");
}

/** Parse an iCalendar date or date-time. TZID-qualified and floating times are treated as local time. */
export function parseIcsDate(value: string): { date: Date; allDay: boolean } | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(value.trim());
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  if (m[4] === undefined) return { date: new Date(y, mo, d), allDay: true };
  const [h, mi, s] = [Number(m[4]), Number(m[5]), Number(m[6] ?? 0)];
  return { date: m[7] ? new Date(Date.UTC(y, mo, d, h, mi, s)) : new Date(y, mo, d, h, mi, s), allDay: false };
}

export function parseIcs(text: string): IcsEvent[] {
  const events: IcsEvent[] = [];
  let cur: Record<string, { params: string; value: string }[]> | undefined;
  for (const line of unfold(text)) {
    if (line === "BEGIN:VEVENT") cur = {};
    else if (line === "END:VEVENT") {
      if (cur) {
        const ev = build(cur);
        if (ev) events.push(ev);
      }
      cur = undefined;
    } else if (cur) {
      const idx = line.indexOf(":");
      if (idx < 0) continue;
      const [name, ...params] = line.slice(0, idx).split(";");
      const key = name!.toUpperCase();
      (cur[key] ??= []).push({ params: params.join(";"), value: line.slice(idx + 1) });
    }
  }
  return events;
}

function build(p: Record<string, { params: string; value: string }[]>): IcsEvent | undefined {
  const first = (k: string) => p[k]?.[0]?.value;
  const s = first("DTSTART") ? parseIcsDate(first("DTSTART")!) : undefined;
  if (!s) return undefined;
  const e = first("DTEND") ? parseIcsDate(first("DTEND")!) : undefined;
  let end: Date;
  if (e) end = e.date;
  else if (first("DURATION")) end = new Date(s.date.getTime() + parseDuration(first("DURATION")!));
  else end = s.allDay ? addDays(s.date, 1) : s.date;
  if (first("STATUS")?.toUpperCase() === "CANCELLED") return undefined;
  const exdates = (p["EXDATE"] ?? [])
    .flatMap((x) => x.value.split(","))
    .map((v) => parseIcsDate(v)?.date.getTime())
    .filter((v): v is number => v !== undefined);
  return {
    uid: first("UID") ?? `ics-${s.date.getTime()}-${first("SUMMARY") ?? ""}`,
    title: unescapeText(first("SUMMARY") ?? "(untitled)"),
    start: s.date,
    end,
    allDay: s.allDay,
    location: first("LOCATION") ? unescapeText(first("LOCATION")!) : undefined,
    description: first("DESCRIPTION") ? unescapeText(first("DESCRIPTION")!) : undefined,
    rrule: first("RRULE"),
    exdates,
  };
}

function parseDuration(v: string): number {
  const m = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v);
  if (!m) return 0;
  const [w, d, h, mi, s] = m.slice(1).map((x) => Number(x ?? 0));
  return (((w! * 7 + d!) * 24 + h!) * 60 + mi!) * 60_000 + s! * 1000;
}

const DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

/**
 * Expand an event into the occurrences that overlap [from, to).
 * Supports FREQ=DAILY|WEEKLY|MONTHLY|YEARLY with INTERVAL, COUNT, UNTIL, BYDAY (weekly) and EXDATE.
 */
export function expand(ev: IcsEvent, from: Date, to: Date): { start: Date; end: Date }[] {
  const dur = ev.end.getTime() - ev.start.getTime();
  const overlaps = (s: Date) => s.getTime() < to.getTime() && s.getTime() + dur > from.getTime() - (dur === 0 ? 1 : 0);
  if (!ev.rrule) return overlaps(ev.start) ? [{ start: ev.start, end: ev.end }] : [];

  const rule = Object.fromEntries(ev.rrule.split(";").map((kv) => kv.split("=") as [string, string]));
  const freq = rule.FREQ;
  const interval = Math.max(1, Number(rule.INTERVAL ?? 1));
  const count = rule.COUNT ? Number(rule.COUNT) : Infinity;
  const until = rule.UNTIL ? parseIcsDate(rule.UNTIL)?.date : undefined;
  const byday = rule.BYDAY ? rule.BYDAY.split(",").map((d) => DAYS.indexOf(d.slice(-2))).filter((d) => d >= 0) : undefined;
  const out: { start: Date; end: Date }[] = [];
  let produced = 0;

  const sameTime = (day: Date) => {
    const d = new Date(day.getTime());
    d.setHours(ev.start.getHours(), ev.start.getMinutes(), ev.start.getSeconds(), 0);
    return d;
  };
  const emit = (s: Date): boolean => {
    if (until && s.getTime() > until.getTime()) return false;
    if (++produced > count) return false;
    if (s.getTime() >= to.getTime()) return false;
    if (!ev.exdates.includes(s.getTime()) && overlaps(s)) out.push({ start: s, end: new Date(s.getTime() + dur) });
    return true;
  };

  const base = startOfDay(ev.start);
  const weekStart = (d: Date) => addDays(startOfDay(d), -((d.getDay() + 6) % 7));
  let guard = 0;
  if (freq === "DAILY") {
    for (let i = 0; guard++ < 20000; i += interval) if (!emit(sameTime(addDays(base, i)))) break;
  } else if (freq === "WEEKLY") {
    const days = byday && byday.length ? byday : [ev.start.getDay()];
    const w0 = weekStart(ev.start).getTime();
    for (let i = 0; guard++ < 50000; i++) {
      const day = addDays(base, i);
      const weeks = Math.round((weekStart(day).getTime() - w0) / (7 * 86_400_000));
      if (weeks % interval !== 0 || !days.includes(day.getDay())) continue;
      if (!emit(sameTime(day))) break;
    }
  } else if (freq === "MONTHLY" || freq === "YEARLY") {
    const step = freq === "MONTHLY" ? interval : interval * 12;
    for (let i = 0; guard++ < 5000; i += step) {
      const s = new Date(ev.start.getTime());
      s.setMonth(ev.start.getMonth() + i);
      if (s.getDate() !== ev.start.getDate()) continue; // e.g. the 31st in a 30-day month
      if (!emit(s)) break;
    }
  } else if (overlaps(ev.start)) out.push({ start: ev.start, end: ev.end });
  return out;
}
