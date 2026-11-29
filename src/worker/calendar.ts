import { planningDayBounds, shiftPlanningDay } from "../shared/daily-planning.js";

export const CALENDAR_SCOPES = [
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
  "https://www.googleapis.com/auth/calendar.events.readonly",
] as const;

export interface CalendarCredentials { clientId: string; clientSecret: string; refreshToken: string }
export interface CalendarEvent {
  id: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  status: "confirmed" | "tentative";
  url?: string;
}
export interface CalendarSnapshot {
  day: string;
  timezone: string;
  checkedAt: string;
  coverage: "complete" | "partial" | "unavailable";
  events: CalendarEvent[];
  issues: string[];
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid calendar data");
  return value as Record<string, unknown>;
}
function secret(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 16_384 && !/\s/.test(value);
}
export function parseCalendarCredentials(value: unknown): CalendarCredentials {
  const data = object(value);
  if (!secret(data.clientId) || !secret(data.clientSecret) || !secret(data.refreshToken)) throw new Error("Invalid calendar credentials");
  return { clientId: data.clientId, clientSecret: data.clientSecret, refreshToken: data.refreshToken };
}

const API = "https://www.googleapis.com/calendar/v3";
// Bound fan-out and pagination independently; hitting any bound is never complete coverage.
const LIST_PAGES = 5;
const CALENDARS = 32;
const EVENT_PAGES = 4;
const PAGE_SIZE = 250;
const MAX_EVENTS = 2_000;
const READ_ROLES: Record<string, true> = { reader: true, writerWithoutPrivateAccess: true, writer: true, owner: true };

function page(value: unknown): { data: Record<string, unknown>; items: unknown[]; next?: string } {
  const data = object(value);
  if (data.items !== undefined && !Array.isArray(data.items)) throw new Error("Invalid calendar page");
  if (data.nextPageToken !== undefined && (typeof data.nextPageToken !== "string" || !data.nextPageToken || data.nextPageToken.length > 8192)) throw new Error("Invalid calendar page");
  return { data, items: data.items as unknown[] | undefined ?? [], next: data.nextPageToken as string | undefined };
}

async function identity(calendar: string, event: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([calendar, event])));
  return `calendar-${Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("")}`;
}
function eventDate(value: unknown, allDay: boolean): string {
  if (typeof value !== "string") throw new Error("Invalid calendar date");
  if (allDay) return shiftPlanningDay(value, 0);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) throw new Error("Invalid calendar date");
  shiftPlanningDay(value.slice(0, 10), 0);
  return value;
}
async function calendarEvent(calendar: string, value: unknown): Promise<CalendarEvent | undefined> {
  const data = object(value);
  if (data.status === "cancelled") return undefined;
  if (data.attendees !== undefined && !Array.isArray(data.attendees)) throw new Error("Invalid calendar attendees");
  if ((data.attendees as unknown[] | undefined)?.some(value => {
    const attendee = object(value);
    return attendee.self === true && attendee.responseStatus === "declined";
  })) return undefined;
  if (typeof data.id !== "string" || !data.id || (data.status !== "confirmed" && data.status !== "tentative")) throw new Error("Invalid calendar event");
  const startData = object(data.start);
  const endData = object(data.end);
  const allDay = typeof startData.date === "string";
  const start = eventDate(allDay ? startData.date : startData.dateTime, allDay);
  const end = eventDate(allDay ? endData.date : endData.dateTime, allDay);
  // A zero-duration timed event (a deadline or a reminder slot) is valid; an all-day end date is exclusive.
  if (allDay ? end <= start : Date.parse(end) < Date.parse(start)) throw new Error("Invalid calendar interval");
  if (data.summary !== undefined && typeof data.summary !== "string") throw new Error("Invalid calendar title");
  const title = typeof data.summary === "string" && data.summary.trim() ? data.summary.replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim() : "Untitled event";
  const result: CalendarEvent = { id: await identity(calendar, data.id), title, start, end, allDay, status: data.status };
  if (typeof data.htmlLink === "string") {
    const url = new URL(data.htmlLink);
    if (url.protocol === "https:" && !url.username && !url.password) result.url = url.href;
  }
  return result;
}

/** Shown when a shared calendar hides an event's details. The event itself is still present. */
export const PRIVATE_DETAILS_ISSUE = "Some event details are private or unavailable.";

/** Sort key for mixed all-day ("YYYY-MM-DD") and timed events: the local start instant. */
function startInstant(event: CalendarEvent, timezone: string): number {
  return event.allDay ? Date.parse(planningDayBounds(event.start, timezone).start) : Date.parse(event.start);
}

/** Google's timeMin/timeMax overlap rule, plus zero-duration events at their start instant. */
function overlaps(event: CalendarEvent, day: string, bounds: { start: number; end: number }): boolean {
  if (event.allDay) return event.start <= day && day < event.end;
  const start = Date.parse(event.start), end = Date.parse(event.end);
  return start < bounds.end && (end > bounds.start || (end === start && start >= bounds.start));
}

/** One refresh owner, one attempt, no retries. Issues never contain remote response text or identifiers. */
export async function readCalendarDay(
  credentials: string | undefined, day: string, timezone: string, now = Date.now(), fetcher: typeof fetch = fetch,
): Promise<CalendarSnapshot> {
  return (await readCalendarDays(credentials, day, 1, timezone, now, fetcher))[0]!;
}

/**
 * One token refresh, one calendar list, and one events query per calendar for the whole window.
 * Events are split into local days here. An issue tied to one event applies only to the days it covers.
 */
export async function readCalendarDays(
  credentials: string | undefined, firstDay: string, dayCount: number, timezone: string, now = Date.now(), fetcher: typeof fetch = fetch,
): Promise<CalendarSnapshot[]> {
  const checkedAt = new Date(now).toISOString();
  const count = Number.isSafeInteger(dayCount) && dayCount >= 1 ? dayCount : 1;
  const issues: { message: string; days?: Set<string> }[] = [];
  const issue = (message: string, days?: string[]) => {
    const existing = issues.find(item => item.message === message);
    if (!days) { if (existing) delete existing.days; else issues.push({ message }); return; }
    if (!existing) issues.push({ message, days: new Set(days) });
    else if (existing.days) for (const day of days) existing.days.add(day);
  };
  let days: { day: string; start: number; end: number; bounds: { start: string; end: string } }[] = [];
  const finish = (events: CalendarEvent[], readablePages: number): CalendarSnapshot[] => (days.length ? days : [{ day: firstDay, start: 0, end: 0 }]).map(range => {
    const dayIssues = issues.filter(item => !item.days || item.days.has(range.day)).map(item => item.message);
    return { day: range.day, timezone, checkedAt, events: events.filter(event => overlaps(event, range.day, range)),
      issues: dayIssues, coverage: readablePages === 0 ? "unavailable" : dayIssues.length ? "partial" : "complete" };
  });
  try {
    days = Array.from({ length: count }, (_, offset) => {
      const day = shiftPlanningDay(firstDay, offset), bounds = planningDayBounds(day, timezone);
      return { day, start: Date.parse(bounds.start), end: Date.parse(bounds.end), bounds };
    });
  } catch { issue("Calendar day or timezone is invalid."); return finish([], 0); }
  const windowStart = days[0]!.bounds.start, windowEnd = days.at(-1)!.bounds.end;
  let auth: CalendarCredentials;
  try { auth = parseCalendarCredentials(JSON.parse(credentials ?? "null")); }
  catch { issue("Calendar authorization is missing or invalid."); return finish([], 0); }
  const signal = AbortSignal.timeout(45_000);
  let access: string;
  try {
    const response = await fetcher("https://oauth2.googleapis.com/token", {
      method: "POST", redirect: "manual", signal,
      body: new URLSearchParams({ client_id: auth.clientId, client_secret: auth.clientSecret, refresh_token: auth.refreshToken, grant_type: "refresh_token" }),
    });
    if (!response.ok) throw new Error();
    const token = object(await response.json());
    if (!secret(token.access_token)) throw new Error();
    access = token.access_token;
  } catch { issue("Calendar authorization could not be refreshed."); return finish([], 0); }
  const get = async (url: URL) => {
    const response = await fetcher(url, { method: "GET", redirect: "manual", signal, headers: { Authorization: `Bearer ${access}` } });
    if (!response.ok) throw new Error();
    return page(await response.json());
  };
  const calendars = new Map<string, string>();
  let listComplete = false;
  let next: string | undefined;
  try {
    for (let index = 0; index < LIST_PAGES; index++) {
      const url = new URL(`${API}/users/me/calendarList`);
      url.search = new URLSearchParams({ maxResults: String(PAGE_SIZE), showHidden: "true", showDeleted: "false", fields: "nextPageToken,items(id,primary,selected,hidden,deleted,accessRole)" }).toString();
      if (next) url.searchParams.set("pageToken", next);
      const result = await get(url);
      for (const value of result.items) {
        const calendar = object(value);
        if (calendar.deleted === true || !(calendar.primary === true || (calendar.selected === true && calendar.hidden !== true))) continue;
        if (typeof calendar.id !== "string" || !calendar.id || typeof calendar.accessRole !== "string") { issue("Some calendar metadata is unavailable."); continue; }
        if (calendars.size >= CALENDARS && !calendars.has(calendar.id)) { issue("Calendar selection exceeded the read limit."); continue; }
        calendars.set(calendar.id, calendar.accessRole);
      }
      next = result.next;
      if (!next) { listComplete = true; break; }
    }
    if (!listComplete) issue("Calendar list pagination exceeded the read limit.");
  } catch { issue("Calendar list could not be fully read."); }
  if (!calendars.size) { issue("No readable selected calendars were found."); return finish([], 0); }
  const events = new Map<string, CalendarEvent>();
  const coveredDays = (event: CalendarEvent) => days.filter(range => overlaps(event, range.day, range)).map(range => range.day);
  let readablePages = 0;
  for (const [id, role] of calendars) {
    if (!Object.hasOwn(READ_ROLES, role)) { issue("Some selected calendars expose no event details."); continue; }
    if (events.size >= MAX_EVENTS || signal.aborted) { issue("Calendar day exceeded the read limit."); break; }
    next = undefined;
    let complete = false;
    try {
      for (let index = 0; index < EVENT_PAGES; index++) {
        const url = new URL(`${API}/calendars/${encodeURIComponent(id)}/events`);
        url.search = new URLSearchParams({
          timeMin: windowStart, timeMax: windowEnd, timeZone: timezone, singleEvents: "true", orderBy: "startTime",
          showDeleted: "false", maxResults: String(PAGE_SIZE), maxAttendees: "1",
          fields: "nextPageToken,accessRole,items(id,status,summary,start(date,dateTime),end(date,dateTime),htmlLink,visibility,attendees(self,responseStatus))",
        }).toString();
        if (next) url.searchParams.set("pageToken", next);
        const result = await get(url);
        const effectiveRole = typeof result.data.accessRole === "string" ? result.data.accessRole : role;
        if (!Object.hasOwn(READ_ROLES, effectiveRole)) { issue("Some selected calendars expose no event details."); break; }
        readablePages++;
        for (const value of result.items) {
          try {
            const data = object(value);
            const event = await calendarEvent(id, data);
            if (!event) continue;
            if ((effectiveRole === "reader" || effectiveRole === "writerWithoutPrivateAccess") && (data.visibility === "private" || data.summary === undefined)) {
              issue(PRIVATE_DETAILS_ISSUE, coveredDays(event));
              if (data.summary === undefined) event.title = "Busy (details unavailable)";
            }
            events.set(event.id, event);
            if (events.size >= MAX_EVENTS) { issue("Calendar day exceeded the read limit."); break; }
          } catch { issue("Some calendar events could not be read."); }
        }
        next = result.next;
        if (events.size >= MAX_EVENTS) break;
        if (!next) { complete = true; break; }
      }
      if (!complete && next) issue("Calendar event pagination exceeded the read limit.");
    } catch { issue("Some selected calendar events could not be fetched."); }
  }
  const sorted = [...events.values()].sort((a, b) => startInstant(a, timezone) - startInstant(b, timezone) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return finish(sorted, readablePages);
}
