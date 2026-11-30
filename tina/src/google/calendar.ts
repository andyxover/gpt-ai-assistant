import type {Google} from './client.js';

/**
 * The principal's calendar, reached through Tina's own account: the principal shares it with her
 * ("Make changes to events"), and she reads and writes events on it. Invitations go out from that calendar.
 * https://developers.google.com/workspace/calendar/api/v3/reference/events
 */
const API = 'https://www.googleapis.com/calendar/v3';
export interface Ev { id: string; title: string; start: string; end: string; allDay: boolean; location?: string; description?: string; attendees: {email: string; response: string}[]; busy: boolean; link?: string; meet?: string }
export interface Slot { start: string; end: string }

/** Wall-clock time in `tz` as an instant. A value that already carries an offset (or Z) is taken as written. */
export function zoned(s: string, tz: string): Date {
  const v = s.trim();
  if (/([zZ]|[+-]\d\d:?\d\d)$/.test(v)) { const d = new Date(v); if (Number.isNaN(d.getTime())) throw new Error(`Not a date and time: ${s}`); return d; }
  const m = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::(\d{2}))?)?$/.exec(v);
  if (!m) throw new Error(`Not a date and time: ${s}. Use e.g. 2026-12-03T14:00`);
  const asUtc = new Date(`${m[1]}T${m[2] ?? '00:00'}:${m[3] ?? '00'}Z`);
  if (Number.isNaN(asUtc.getTime())) throw new Error(`Not a date and time: ${s}`);
  return new Date(asUtc.getTime() - offsetMs(asUtc, tz));
}
function offsetMs(at: Date, tz: string): number {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'}).formatToParts(at).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(at.getTime() / 1000) * 1000;
}
/** An instant as local date and time in `tz`: 2026-12-03 14:00 Thu */
export function local(at: Date | string, tz: string): string {
  const d = typeof at === 'string' ? new Date(at) : at;
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short'}).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${p.weekday}`;
}

function calendar(g: Google): string {
  if (!g.settings.calendarId) throw new Error('The principal\'s calendar is not configured. An administrator must set GOOGLE_PRINCIPAL_CALENDAR_ID (normally the principal\'s school email address) and the principal must share that calendar with Tina.');
  return `${API}/calendars/${encodeURIComponent(g.settings.calendarId)}`;
}

function toEv(e: any, owner: string): Ev {
  const allDay = Boolean(e.start?.date);
  const mine = (e.attendees ?? []).find((a: any) => String(a.email ?? '').toLowerCase() === owner.toLowerCase());
  return {
    id: String(e.id), title: String(e.summary ?? '(no title)'), allDay, start: String(e.start?.dateTime ?? e.start?.date ?? ''), end: String(e.end?.dateTime ?? e.end?.date ?? ''),
    location: e.location || undefined, description: e.description ? String(e.description).slice(0, 2000) : undefined,
    attendees: (e.attendees ?? []).filter((a: any) => !a.resource).map((a: any) => ({email: String(a.email ?? ''), response: String(a.responseStatus ?? 'needsAction')})),
    // an event the principal declined, or one marked "free", does not take up their time
    busy: e.transparency !== 'transparent' && mine?.responseStatus !== 'declined' && !allDay,
    link: e.htmlLink || undefined, meet: e.hangoutLink || undefined,
  };
}

export async function listEvents(g: Google, o: {from: string; to: string; query?: string; max?: number}): Promise<{events: Ev[]; accessRole: string}> {
  const from = zoned(o.from, g.settings.timeZone); const to = zoned(o.to, g.settings.timeZone);
  if (to <= from) throw new Error('The end of the period must be after its start.');
  const events: Ev[] = [];
  let pageToken: string | undefined; let accessRole = '';
  do {
    const r = await g.call('GET', `${calendar(g)}/events`, {query: {timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: true, orderBy: 'startTime', maxResults: 250, q: o.query, pageToken}});
    accessRole = String(r?.accessRole ?? accessRole);
    for (const e of r?.items ?? []) if (e.status !== 'cancelled') events.push(toEv(e, g.settings.calendarId!));
    pageToken = r?.nextPageToken;
  } while (pageToken && events.length < (o.max ?? 500));
  return {events: events.slice(0, o.max ?? 500), accessRole};
}

/** When the principal is taken, as merged blocks with nothing else attached: no titles, no people, no count of meetings. */
export async function busy(g: Google, from: string, to: string): Promise<Slot[]> {
  const {events} = await listEvents(g, {from, to});
  const blocks = events.filter((e) => e.busy).map((e) => ({start: new Date(e.start).getTime(), end: new Date(e.end).getTime()})).sort((a, b) => a.start - b.start);
  const merged: {start: number; end: number}[] = [];
  for (const b of blocks) { const last = merged.at(-1); if (last && b.start <= last.end) last.end = Math.max(last.end, b.end); else merged.push({...b}); }
  return merged.map((b) => ({start: new Date(b.start).toISOString(), end: new Date(b.end).toISOString()}));
}

export interface NewEvent { title: string; start: string; end: string; description?: string; location?: string; attendees?: string[]; meet?: boolean }
const when = (g: Google, s: string) => ({dateTime: zoned(s, g.settings.timeZone).toISOString(), timeZone: g.settings.timeZone});
const guests = (emails: string[] | undefined) => (emails ?? []).map((email) => { if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error(`Not an email address: ${email}`); return {email: email.toLowerCase()}; });

export async function createEvent(g: Google, e: NewEvent, requestId: string): Promise<Ev> {
  if (zoned(e.end, g.settings.timeZone) <= zoned(e.start, g.settings.timeZone)) throw new Error('The event must end after it starts.');
  const body: Record<string, unknown> = {summary: e.title, start: when(g, e.start), end: when(g, e.end), description: e.description, location: e.location, attendees: guests(e.attendees)};
  if (e.meet) body.conferenceData = {createRequest: {requestId, conferenceSolutionKey: {type: 'hangoutsMeet'}}};
  const r = await g.call('POST', `${calendar(g)}/events`, {query: {sendUpdates: 'all', conferenceDataVersion: e.meet ? 1 : undefined}, json: body});
  return toEv(r, g.settings.calendarId!);
}

export async function updateEvent(g: Google, id: string, p: Partial<NewEvent>): Promise<Ev> {
  const body: Record<string, unknown> = {};
  if (p.title !== undefined) body.summary = p.title;
  if (p.start !== undefined) body.start = when(g, p.start);
  if (p.end !== undefined) body.end = when(g, p.end);
  if (p.description !== undefined) body.description = p.description;
  if (p.location !== undefined) body.location = p.location;
  if (p.attendees !== undefined) body.attendees = guests(p.attendees);
  if (!Object.keys(body).length) throw new Error('Nothing to change was given.');
  return toEv(await g.call('PATCH', `${calendar(g)}/events/${encodeURIComponent(id)}`, {query: {sendUpdates: 'all'}, json: body}), g.settings.calendarId!);
}

export async function getEvent(g: Google, id: string): Promise<Ev> {
  return toEv(await g.call('GET', `${calendar(g)}/events/${encodeURIComponent(id)}`), g.settings.calendarId!);
}

/** Cancelling removes the event from the calendar and tells its guests. */
export async function cancelEvent(g: Google, id: string): Promise<void> {
  await g.call('DELETE', `${calendar(g)}/events/${encodeURIComponent(id)}`, {query: {sendUpdates: 'all'}});
}
