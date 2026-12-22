import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { expand, parseIcs } from "../src/modules/ics.js";
import { call, connect, demoConfig, tmpDir, type Connected } from "./helpers.js";

describe("calendar module (demo mode)", () => {
  let c: Connected;
  before(async () => void (c = await connect(await demoConfig())));
  after(async () => c.close());

  it("calendar_list_events defaults to today + 14 days", async () => {
    const { data } = await call(c.client, "calendar_list_events");
    assert.ok(data.count >= 10);
    assert.equal(data.events[0].title, "Staff stand-up");
    const starts = data.events.map((e: { start: string }) => e.start);
    assert.deepEqual([...starts].sort(), starts);
    assert.ok(!data.events.some((e: { title: string }) => e.title.startsWith("Past:")), "past events excluded");
  });

  it("calendar_list_events filters by range and query", async () => {
    const day = await call(c.client, "calendar_list_events", { from: "2026-12-22", to: "2026-12-22" });
    assert.deepEqual(day.data.events.map((e: { id: string }) => e.id), ["evt-005", "evt-006"]);
    const q = await call(c.client, "calendar_list_events", { query: "boiler" });
    assert.equal(q.data.count, 1);
  });

  it("calendar_list_events rejects bad dates and inverted ranges", async () => {
    assert.equal((await call(c.client, "calendar_list_events", { from: "banana" })).isError, true);
    assert.equal((await call(c.client, "calendar_list_events", { from: "2026-12-25", to: "2026-12-20" })).isError, true);
  });

  it("calendar_check_availability reports conflicts", async () => {
    const busy = await call(c.client, "calendar_check_availability", { start: "2026-12-21T10:30", end: "2026-12-21T11:30" });
    assert.equal(busy.data.available, false);
    assert.equal(busy.data.conflicts[0].id, "evt-002");
    const free = await call(c.client, "calendar_check_availability", { start: "2026-12-21T11:00", end: "2026-12-21T12:00" });
    assert.equal(free.data.available, true, "back-to-back events do not conflict");
  });

  it("calendar_check_availability suggests free slots within working hours", async () => {
    const { data } = await call(c.client, "calendar_check_availability", {
      start: "2026-12-21T09:00",
      end: "2026-12-21T17:00",
      duration_minutes: 90,
    });
    assert.ok(data.free_slots.length > 0);
    for (const s of data.free_slots) {
      assert.ok(new Date(s.end).getTime() - new Date(s.start).getTime() >= 90 * 60_000);
    }
    // 13:00-14:30 is free; 14:30-15:30 estimate blocks the afternoon after.
    assert.ok(data.free_slots.some((s: { start: string }) => s.start.startsWith("2026-12-21T13:00")));
  });

  it("calendar_create_event writes to the local store (and not the bundled demo file)", async () => {
    const before = await fs.readFile(new URL("../demo-data/calendar/events.json", import.meta.url), "utf8");
    const r = await call(c.client, "calendar_create_event", { title: "Estimate: Lakeview Church", start: "2026-12-23T13:00", duration_minutes: 45, location: "Lakeview" });
    assert.equal(r.data.created, true);
    assert.equal(r.data.event.end.slice(0, 16), "2026-12-23T13:45");
    const listed = await call(c.client, "calendar_list_events", { from: "2026-12-23", to: "2026-12-23" });
    assert.ok(listed.data.events.some((e: { title: string }) => e.title === "Estimate: Lakeview Church"));
    assert.equal(await fs.readFile(new URL("../demo-data/calendar/events.json", import.meta.url), "utf8"), before);
  });

  it("calendar_create_event refuses conflicts unless allow_conflicts", async () => {
    const r = await call(c.client, "calendar_create_event", { title: "Double booked", start: "2026-12-21T10:15", duration_minutes: 30 });
    assert.equal(r.data.created, false);
    assert.equal(r.data.conflicts[0].id, "evt-002");
    const forced = await call(c.client, "calendar_create_event", { title: "Double booked", start: "2026-12-21T10:15", duration_minutes: 30, allow_conflicts: true });
    assert.equal(forced.data.created, true);
    assert.equal(forced.data.conflicts_ignored, 1);
  });
});

const ICS = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "BEGIN:VEVENT",
  "UID:weekly-1@example",
  "SUMMARY:Team sync",
  "DTSTART:20261221T150000",
  "DTEND:20261221T153000",
  "RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=6",
  "EXDATE:20261223T150000",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:one-off@example",
  "SUMMARY:Supplier visit\\, parts demo",
  "DESCRIPTION:Line one\\nLine two that is long enough to be folded by the",
  "  producer",
  "LOCATION:Shop",
  "DTSTART:20261222T140000Z",
  "DTEND:20261222T150000Z",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:holiday@example",
  "SUMMARY:Shop closed",
  "DTSTART;VALUE=DATE:20261225",
  "DTEND;VALUE=DATE:20261226",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:cancelled@example",
  "SUMMARY:Cancelled thing",
  "STATUS:CANCELLED",
  "DTSTART:20261224T100000",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

describe("ICS parsing", () => {
  it("parses events, escapes, folding, all-day and skips cancelled", () => {
    const events = parseIcs(ICS);
    assert.equal(events.length, 3);
    const one = events.find((e) => e.uid === "one-off@example")!;
    assert.equal(one.title, "Supplier visit, parts demo");
    assert.match(one.description!, /Line one\nLine two.* producer$/);
    assert.equal(one.start.toISOString(), "2026-12-22T14:00:00.000Z");
    const holiday = events.find((e) => e.uid === "holiday@example")!;
    assert.equal(holiday.allDay, true);
  });

  it("expands weekly BYDAY with COUNT and EXDATE", () => {
    const ev = parseIcs(ICS).find((e) => e.uid === "weekly-1@example")!;
    const occ = expand(ev, new Date(2026, 11, 1), new Date(2027, 0, 31));
    // MO,WE x 3 weeks = 6 occurrences, minus the excluded Wed 23 Dec.
    assert.equal(occ.length, 5);
    assert.ok(!occ.some((o) => o.start.getDate() === 23 && o.start.getMonth() === 11));
    assert.equal(occ[0]!.start.getHours(), 15);
  });
});

describe("calendar module with MCP_CALENDAR_ICS", () => {
  let c: Connected;
  let dir: string;
  before(async () => {
    dir = await tmpDir();
    const file = path.join(dir, "feed.ics");
    await fs.writeFile(file, ICS);
    c = await connect(await demoConfig({ MCP_CALENDAR_ICS: file }));
  });
  after(async () => c.close());

  it("serves ICS events (and not the demo events)", async () => {
    const { data } = await call(c.client, "calendar_list_events", { from: "2026-12-21", to: "2027-01-10" });
    const titles = data.events.map((e: { title: string }) => e.title);
    assert.ok(titles.includes("Team sync") && titles.includes("Supplier visit, parts demo") && titles.includes("Shop closed"));
    assert.ok(!titles.includes("Staff stand-up"));
    assert.ok(data.events.every((e: { source: string }) => e.source === "ics"));
  });

  it("checks availability against recurring ICS events and ignores all-day events for blocking", async () => {
    const busy = await call(c.client, "calendar_check_availability", { start: "2026-12-28T15:00", end: "2026-12-28T15:30" });
    assert.equal(busy.data.available, false);
    const holiday = await call(c.client, "calendar_check_availability", { start: "2026-12-25T10:00", end: "2026-12-25T11:00" });
    assert.equal(holiday.data.available, true);
    assert.equal(holiday.data.all_day_events.length, 1);
  });

  it("can still create local events alongside the read-only feed", async () => {
    const r = await call(c.client, "calendar_create_event", { title: "Local thing", start: "2026-12-30T09:00" });
    assert.equal(r.data.created, true);
    const { data } = await call(c.client, "calendar_list_events", { from: "2026-12-30", to: "2026-12-30" });
    assert.ok(data.events.some((e: { source: string }) => e.source === "local"));
  });
});
