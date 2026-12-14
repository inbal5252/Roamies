// The timed morning briefing: when it's due, the weather fetch, calendar detection, and what the note asks for. Run: npm test
import assert from 'node:assert/strict';
process.env.TZ = 'Asia/Jerusalem';
const { briefDay, parseBriefTime, briefTimeText, timedBriefDue, findCalendar, timedBriefNote } = await import('../brief.mjs');
const { parseLocation, todaysWeather, describeCode } = await import('../weather.mjs');

const at = (d, h, mi = 0) => new Date(2026, 11, d, h, mi).getTime();
// times
assert.equal(parseBriefTime('08:00'), 480);
assert.equal(parseBriefTime('8:05'), 485);
assert.equal(parseBriefTime('02:00'), 240, 'never before the day turns over');
assert.equal(parseBriefTime('25:00'), null);
assert.equal(parseBriefTime('soon'), null);
assert.equal(briefTimeText(undefined), '08:00');
assert.equal(briefTimeText('7:30'), '07:30');

// due: at/after the time, once a day, catch-up until noon
const base = { on: true, time: '08:00', lastDay: '2026-12-13' };
assert.equal(timedBriefDue({ ...base, now: at(14, 7, 59) }), false, 'not before');
assert.equal(timedBriefDue({ ...base, now: at(14, 8, 0) }), true, 'at the time');
assert.equal(timedBriefDue({ ...base, now: at(14, 9, 30) }), true, 'catch-up when started late');
assert.equal(timedBriefDue({ ...base, now: at(14, 11, 59) }), true);
assert.equal(timedBriefDue({ ...base, now: at(14, 12, 0) }), false, 'not after noon');
assert.equal(timedBriefDue({ ...base, now: at(14, 15) }), false);
assert.equal(timedBriefDue({ ...base, lastDay: '2026-12-14', now: at(14, 8, 1) }), false, 'once a day');
assert.equal(timedBriefDue({ ...base, on: false, now: at(14, 8, 1) }), false, 'off');
assert.equal(timedBriefDue({ ...base, lastDay: undefined, now: at(14, 8, 1) }), true, 'first ever');
assert.equal(timedBriefDue({ ...base, now: at(15, 2, 0) }), false, '2 am is still the day before');
assert.equal(timedBriefDue({ on: true, time: undefined, lastDay: '2026-12-13', now: at(14, 8, 0) }), true, 'default 08:00');
assert.equal(timedBriefDue({ on: true, time: '14:00', lastDay: '', now: at(14, 15, 30) }), true, 'a late set time gets two hours');
assert.equal(timedBriefDue({ on: true, time: '14:00', lastDay: '', now: at(14, 16, 30) }), false);
assert.equal(timedBriefDue({ on: true, time: '14:00', lastDay: '', now: at(14, 13, 59) }), false);
// shared with the first-request briefing: it already ran today
assert.equal(timedBriefDue({ ...base, lastDay: briefDay(at(14, 8)), now: at(14, 8, 5) }), false);

// location
assert.deepEqual(parseLocation('32.08, 34.78'), { lat: 32.08, lon: 34.78 });
assert.deepEqual(parseLocation('-33.9 151.2'), { lat: -33.9, lon: 151.2 });
assert.deepEqual(parseLocation({ lat: 1, lon: 2 }), { lat: 1, lon: 2 });
assert.equal(parseLocation('91, 0'), null);
assert.equal(parseLocation('Tel Aviv'), null);
assert.equal(parseLocation(''), null);
assert.equal(describeCode(61), 'rainy');

// weather, with a fake fetch
let url = '';
const ok = { current: { temperature_2m: 17.4, weather_code: 3 }, daily: { weather_code: [3], temperature_2m_max: [21.6], temperature_2m_min: [13.2], precipitation_probability_max: [40] } };
const w = await todaysWeather('32.08, 34.78', { fetchImpl: async (u) => { url = u; return { ok: true, json: async () => ok }; } });
assert.match(url, /^https:\/\/api\.open-meteo\.com\/v1\/forecast\?latitude=32\.08&longitude=34\.78/);
assert.match(url, /timezone=auto/);
assert.equal(w.high, 22); assert.equal(w.low, 13); assert.equal(w.now, 17);
assert.match(w.text, /overcast.*high 22°C.*low 13°C.*17°C right now.*40% chance of rain/);
let called = false;
assert.equal(await todaysWeather('', { fetchImpl: async () => { called = true; } }), null, 'no location: no fetch');
assert.equal(called, false);
assert.equal(await todaysWeather('1, 2', { fetchImpl: async () => ({ ok: false }) }), null, 'HTTP error');
assert.equal(await todaysWeather('1, 2', { fetchImpl: async () => { throw new Error('offline'); } }), null, 'offline');
assert.equal(await todaysWeather('1, 2', { fetchImpl: async () => ({ ok: true, json: async () => ({}) }) }), null, 'odd answer');
assert.equal(await todaysWeather('1, 2', { timeoutMs: 20, fetchImpl: (u, { signal }) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')))) }), null, 'timeout');

// calendar detection
const mk = (status, tools = {}) => ({ status: () => status, tools: async (s) => tools[s] ?? [] });
assert.equal(await findCalendar(mk([{ name: 'gcal', enabled: true, state: 'connected' }])), 'gcal');
assert.equal(await findCalendar(mk([{ name: 'google-calendar', enabled: true, state: 'connected' }])), 'google-calendar');
assert.equal(await findCalendar(mk([{ name: 'gcal', enabled: true, state: 'needs-login' }])), null, 'not signed in');
assert.equal(await findCalendar(mk([{ name: 'gcal', enabled: false, state: 'connected' }])), null, 'switched off');
assert.equal(await findCalendar(mk([{ name: 'todoist', enabled: true, state: 'connected' }], { todoist: [{ name: 'list_tasks', description: 'tasks' }] })), null);
assert.equal(await findCalendar(mk([{ name: 'google', enabled: true, state: 'connected' }], { google: [{ name: 'list_events', description: 'Lists events on a calendar' }] })), 'google', 'by its tools');
assert.equal(await findCalendar(mk([])), null);

// the note
const full = timedBriefNote({ name: 'Sam', now: at(14, 8), weather: 'overcast, high 22°C', calendar: 'gcal', panel: 'the panel' });
assert.match(full, /Sam's morning briefing/);
assert.match(full, /3 to 5 short spoken sentences/);
assert.match(full, /Weather today.*overcast, high 22°C/);
assert.match(full, /"gcal".*READ-ONLY/);
assert.match(full, /never creates, changes, deletes, accepts or sends/);
assert.doesNotMatch(full, /connect Google Calendar/);
const bare = timedBriefNote({ name: 'Sam', now: at(14, 8), panel: 'the panel (click my icon)' });
assert.doesNotMatch(bare, /Weather/, 'no location: nothing about weather');
assert.doesNotMatch(bare, /use_connection/);
assert.match(bare, /no calendar connected, so say nothing about their events/);
assert.match(bare, /offering to connect Google Calendar.*Connections tab/);
assert.doesNotMatch(bare, /Todoist/);
assert.match(timedBriefNote({ todoist: true, canRead: true }), /read_window with target "Todoist"/);
console.log('timed briefing tests: passed');
