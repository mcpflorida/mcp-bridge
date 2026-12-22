import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DEMO_DATA, type BridgeConfig } from "../config.js";
import {
  BridgeError,
  addDays,
  ok,
  parseDateInput,
  readJsonFile,
  resolveRelative,
  safe,
  startOfDay,
  toLocalISO,
  writeJsonFile,
} from "../util.js";
import { secureOutput } from "../security.js";
const out = (data: object) => ok(secureOutput(data, "calendar"));
import { expand, parseIcs, type IcsEvent } from "./ics.js";
import type { BridgeModule } from "./types.js";

export interface StoredEvent {
  id: string;
  title: string;
  start: string;
  end: string;
  location?: string;
  description?: string;
  attendees?: string[];
}

export interface Occurrence {
  id: string;
  title: string;
  start: Date;
  end: Date;
  all_day: boolean;
  location?: string;
  description?: string;
  attendees?: string[];
  source: "local" | "ics";
}

const fmt = (o: Occurrence) => ({
  id: o.id,
  title: o.title,
  start: toLocalISO(o.start),
  end: toLocalISO(o.end),
  ...(o.all_day ? { all_day: true } : {}),
  ...(o.location ? { location: o.location } : {}),
  ...(o.description ? { description: o.description } : {}),
  ...(o.attendees?.length ? { attendees: o.attendees } : {}),
  source: o.source,
});

export class CalendarService {
  private icsCache?: { at: number; events: IcsEvent[] };

  constructor(private config: BridgeConfig) {}

  get mode(): "demo" | "live" {
    return this.config.calendar.file || this.config.calendar.ics ? "live" : "demo";
  }

  private get storePath(): string {
    return this.config.calendar.file ?? path.join(this.config.stateDir, "calendar", "events.json");
  }

  /** Local JSON store. When using the bundled demo data it is copied into the writable state dir on first use. */
  private async loadStore(): Promise<StoredEvent[]> {
    const p = this.storePath;
    if (!this.config.calendar.file) {
      try {
        await fs.access(p);
      } catch {
        const seed = this.config.calendar.ics
          ? []
          : await readJsonFile<StoredEvent[]>(path.join(DEMO_DATA, "calendar", "events.json"), []);
        await writeJsonFile(p, seed);
      }
    }
    return readJsonFile<StoredEvent[]>(p, []);
  }

  private async loadIcs(): Promise<IcsEvent[]> {
    const src = this.config.calendar.ics;
    if (!src) return [];
    if (this.icsCache && Date.now() - this.icsCache.at < 60_000) return this.icsCache.events;
    let text: string;
    if (/^(https?|webcal):\/\//i.test(src)) {
      const url = src.replace(/^webcal:/i, "https:");
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) }).catch((e) => {
        throw new BridgeError(`Could not download the calendar feed: ${e instanceof Error ? e.message : String(e)}`);
      });
      if (!res.ok) throw new BridgeError(`Calendar feed returned HTTP ${res.status}`);
      text = await res.text();
      if (text.length > 5_000_000) throw new BridgeError("Calendar feed is too large (over 5 MB).");
    } else {
      try {
        text = await fs.readFile(src, "utf8");
      } catch {
        throw new BridgeError(`Could not read the .ics file at MCP_CALENDAR_ICS.`);
      }
    }
    const events = parseIcs(text);
    this.icsCache = { at: Date.now(), events };
    return events;
  }

  /** All occurrences overlapping [from, to), sorted by start. */
  async between(from: Date, to: Date): Promise<Occurrence[]> {
    const now = this.config.now();
    const out: Occurrence[] = [];
    for (const e of await this.loadStore()) {
      const s = this.instant(e.start, now);
      const en = this.instant(e.end, now);
      if (s.getTime() < to.getTime() && en.getTime() > from.getTime()) {
        out.push({
          id: e.id,
          title: e.title,
          start: s,
          end: en,
          all_day: false,
          location: e.location,
          description: e.description,
          attendees: e.attendees,
          source: "local",
        });
      }
    }
    for (const ev of await this.loadIcs()) {
      for (const occ of expand(ev, from, to)) {
        out.push({
          id: `${ev.uid}@${occ.start.getTime()}`,
          title: ev.title,
          start: occ.start,
          end: occ.end,
          all_day: ev.allDay,
          location: ev.location,
          description: ev.description,
          source: "ics",
        });
      }
    }
    return out.sort((a, b) => a.start.getTime() - b.start.getTime());
  }

  private instant(v: string, now: Date): Date {
    const rel = resolveRelative(v, now);
    if (rel) return rel;
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) throw new BridgeError(`Calendar contains an invalid date: "${v}"`);
    return d;
  }

  /** Events that block time (all-day events are informational only). */
  conflicts(events: Occurrence[], start: Date, end: Date): Occurrence[] {
    return events.filter((e) => !e.all_day && e.start < end && e.end > start);
  }

  async create(input: {
    title: string;
    start: Date;
    end: Date;
    location?: string;
    description?: string;
    attendees?: string[];
  }): Promise<StoredEvent> {
    const store = await this.loadStore();
    const ev: StoredEvent = {
      id: `evt-${randomUUID().slice(0, 8)}`,
      title: input.title,
      start: toLocalISO(input.start),
      end: toLocalISO(input.end),
      ...(input.location ? { location: input.location } : {}),
      ...(input.description ? { description: input.description } : {}),
      ...(input.attendees?.length ? { attendees: input.attendees } : {}),
    };
    store.push(ev);
    await writeJsonFile(this.storePath, store);
    return ev;
  }

  /** Free gaps of at least `minutes` inside working hours between from and to. */
  freeSlots(busy: Occurrence[], from: Date, to: Date, minutes: number, max = 10): { start: string; end: string }[] {
    const [sh, sm] = this.config.calendar.workHours.start.split(":").map(Number) as [number, number];
    const [eh, em] = this.config.calendar.workHours.end.split(":").map(Number) as [number, number];
    const slots: { start: string; end: string }[] = [];
    for (let day = startOfDay(from); day < to && slots.length < max; day = addDays(day, 1)) {
      const ws = new Date(day);
      ws.setHours(sh, sm, 0, 0);
      const we = new Date(day);
      we.setHours(eh, em, 0, 0);
      let cursor = new Date(Math.max(ws.getTime(), from.getTime()));
      const limit = new Date(Math.min(we.getTime(), to.getTime()));
      const todays = busy
        .filter((b) => !b.all_day && b.start < limit && b.end > cursor)
        .sort((a, b) => a.start.getTime() - b.start.getTime());
      for (const b of [...todays, { start: limit, end: limit } as Occurrence]) {
        if (b.start.getTime() - cursor.getTime() >= minutes * 60_000 && slots.length < max) {
          slots.push({ start: toLocalISO(cursor), end: toLocalISO(b.start) });
        }
        if (b.end.getTime() > cursor.getTime()) cursor = b.end;
      }
    }
    return slots;
  }

  /** Agenda for the next `days` days starting today (used by resources and prompts). */
  async agenda(days: number) {
    const from = startOfDay(this.config.now());
    const events = await this.between(from, addDays(from, days));
    return events.map(fmt);
  }
}

export interface CalendarModule extends BridgeModule {
  service: CalendarService;
}

export function createCalendarModule(config: BridgeConfig): CalendarModule {
  const service = new CalendarService(config);
  const now = () => config.now();
  return {
    service,
    info: {
      name: "calendar",
      description: "List events, check availability and create events (local store, plus read-only .ics file/URL).",
      mode: service.mode,
      tools: ["calendar_list_events", "calendar_check_availability", "calendar_create_event"],
    },
    register(server: McpServer) {
      server.registerTool(
        "calendar_list_events",
        {
          title: "List calendar events",
          description:
            "List events in a date range, sorted by start time. Dates are ISO 8601 (2026-12-21 or 2026-12-21T09:30) in the server's local time zone. Defaults: from today, 14 days ahead.",
          inputSchema: {
            from: z.string().optional().describe("Range start. Default: start of today."),
            to: z.string().optional().describe("Range end (a date-only value includes that whole day). Default: 14 days after 'from'."),
            query: z.string().optional().describe("Only events whose title, location or description contains this text."),
            limit: z.number().int().min(1).max(200).default(50),
          },
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        safe(async ({ from, to, query, limit }) => {
          const start = from ? parseDateInput(from, now()) : startOfDay(now());
          const end = to ? parseDateInput(to, now(), { endOfDay: true }) : addDays(start, 14);
          if (end <= start) throw new BridgeError("'to' must be after 'from'.");
          let events = await service.between(start, end);
          if (query) {
            const q = query.toLowerCase();
            events = events.filter((e) => [e.title, e.location, e.description].join("\n").toLowerCase().includes(q));
          }
          const page = events.slice(0, limit);
          return out({ from: toLocalISO(start), to: toLocalISO(end), count: page.length, truncated: events.length > page.length, events: page.map(fmt) });
        }),
      );

      server.registerTool(
        "calendar_check_availability",
        {
          title: "Check availability",
          description:
            "Check whether a time window is free. Returns any conflicting events. If duration_minutes is given, also suggests free slots inside working hours (MCP_WORK_HOURS, default 09:00-17:00) within the window.",
          inputSchema: {
            start: z.string().describe("Window start, e.g. 2026-12-22T14:00"),
            end: z.string().describe("Window end, e.g. 2026-12-22T15:00 (or a date to cover whole days)"),
            duration_minutes: z.number().int().min(5).max(24 * 60).optional().describe("Also find free slots at least this long."),
          },
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        safe(async ({ start, end, duration_minutes }) => {
          const s = parseDateInput(start, now());
          const e = parseDateInput(end, now(), { endOfDay: true });
          if (e <= s) throw new BridgeError("'end' must be after 'start'.");
          const events = await service.between(s, e);
          const conflicts = service.conflicts(events, s, e);
          return out({
            start: toLocalISO(s),
            end: toLocalISO(e),
            available: conflicts.length === 0,
            conflicts: conflicts.map(fmt),
            all_day_events: events.filter((x) => x.all_day).map(fmt),
            ...(duration_minutes ? { free_slots: service.freeSlots(events, s, e, duration_minutes) } : {}),
          });
        }),
      );

      server.registerTool(
        "calendar_create_event",
        {
          title: "Create a calendar event",
          description:
            "Create an event in the local calendar store (it does not modify .ics feeds and does not send invitations). If the time overlaps an existing event, nothing is created unless allow_conflicts is true.",
          inputSchema: {
            title: z.string().min(1).max(200),
            start: z.string().describe("Start, e.g. 2026-12-22T14:00"),
            end: z.string().optional().describe("End. Default: start + duration_minutes."),
            duration_minutes: z.number().int().min(5).max(24 * 60).default(60),
            location: z.string().max(300).optional(),
            description: z.string().max(5000).optional(),
            attendees: z.array(z.string().max(200)).max(50).optional().describe("Names or email addresses (recorded only; no invitations are sent)."),
            allow_conflicts: z.boolean().default(false),
          },
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
        },
        safe(async ({ title, start, end, duration_minutes, location, description, attendees, allow_conflicts }) => {
          const s = parseDateInput(start, now());
          const e = end ? parseDateInput(end, now()) : new Date(s.getTime() + duration_minutes * 60_000);
          if (e <= s) throw new BridgeError("'end' must be after 'start'.");
          const conflicts = service.conflicts(await service.between(s, e), s, e);
          if (conflicts.length > 0 && !allow_conflicts) {
            return out({
              created: false,
              reason: "The requested time overlaps existing events. Pick another time or set allow_conflicts=true.",
              conflicts: conflicts.map(fmt),
            });
          }
          const ev = await service.create({ title, start: s, end: e, location, description, attendees });
          return out({ created: true, event: ev, conflicts_ignored: conflicts.length });
        }),
      );
    },
  };
}
