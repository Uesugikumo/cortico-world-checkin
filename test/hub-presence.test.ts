import test from 'node:test';
import assert from 'node:assert/strict';
import { PerceptionPolicy } from '../src/perception/policy.ts';
import { UsageTracker } from '../src/perception/usage-tracker.ts';
import { PerceptionHub } from '../src/perception/hub.ts';
import { PerceptionIngestServer } from '../src/perception/ingest-server.ts';
import { buildPerceptionContextPacket } from '../src/perception/context-builder.ts';
import type { DeviceActivitySample, DeviceInfo, PageTextSnapshot } from '../src/perception/types.ts';
const base = new Date(2026, 0, 2, 12).getTime();
const device = (id: string): DeviceInfo => ({ deviceId: id, name: id, platform: id === 'phone' ? 'android' : 'win32', capabilities: ['presence'], maxTier: 4, lastSeenAt: base, online: true });
const sample = (id: string, at: number, appId = 'editor', extra: Partial<DeviceActivitySample> = {}): DeviceActivitySample => ({ deviceId: id, platform: id === 'phone' ? 'android' : 'win32', at, appId, title: appId, idleMs: 0, screenOn: true, ...extra });
const page = (id: string, at: number): PageTextSnapshot => ({ id: 'p', deviceId: id, platform: 'win32', capturedAt: at, appId: 'editor', pageTitle: 'Document', summaryText: 'Working', highlights: ['Heading'], blocks: [], contentHash: 'x', redactedCount: 0, truncated: false });
test('policy caps tiers, denies password managers and user denylist, applies quiet hours and rate limits', () => {
  const p = new PerceptionPolicy({ globalMaxTier: 4, deviceTierOverrides: { pc: 2 }, quietFrom: '22:00', quietTo: '07:00', privacyAppDenylist: ['My Bank'], cooldownMs: { 2: 1000 }, rateLimits: { 2: { max: 2, windowMs: 10000 } } });
  assert.equal(p.resolveEffectiveTier(device('pc')), 2);
  assert.equal(p.isAppDenied('1password'), true);
  assert.equal(p.isAppDenied('My Bank'), true);
  assert.equal(p.isAppDenied('editor'), false);
  // Default policy does not match broad substrings like "bank", "password", or "incognito" in titles.
  const def = new PerceptionPolicy({ globalMaxTier: 4 });
  assert.equal(def.isAppDenied({ appIds: ['chrome'], titles: ['The river bank is beautiful'] }), false);
  assert.equal(def.isAppDenied({ appIds: ['chrome'], titles: ['How to reset a password in incognito'] }), false);
  assert.equal(def.isAppDenied({ appIds: ['com.x8bit.bitwarden'], titles: ['Vault'] }), true);
  assert.equal(p.isQuietHour(new Date(2026, 0, 2, 23)), true); assert.equal(p.isQuietHour(new Date(2026, 0, 2, 6)), true); assert.equal(p.isQuietHour(base), false);
  assert.equal(p.allows(device('pc'), 3, base), false); assert.equal(p.allows(device('pc'), 2, base), true); assert.equal(p.allows(device('pc'), 2, base + 500), false); assert.equal(p.allows(device('pc'), 2, base + 1000), true); assert.equal(p.allows(device('pc'), 2, base + 2000), false);
});
test('usage clips windows, idle and gaps, counts sessions and cadence, survives hydration', () => {
  const u = new UsageTracker({ maxSampleGapMs: 120000, idleThresholdMs: 60000 });
  u.ingest(sample('pc', base, 'a', { unlockDelta: 1 })); u.ingest(sample('pc', base + 60000, 'b', { idleMs: 30000 })); u.ingest(sample('pc', base + 120000, 'b', { screenOn: false })); u.ingest(sample('pc', base + 600000, 'a'));
  const entries = u.getUsage('pc', '1h', base + 660000); assert.deepEqual(entries.map(e => [e.appId, e.activeMs, e.sessionCount]), [['a', 120000, 2], ['b', 30000, 1]]);
  const c = u.getCadence('pc', 60, base + 660000); assert.equal(c.activeMs, 150000); assert.equal(c.appSwitchCount, 1); assert.equal(c.unlockCount, 1); assert.equal(c.longestFocusMs, 60000);
  assert.deepEqual(UsageTracker.fromJSON(JSON.parse(JSON.stringify(u))).getUsage('pc', '1h', base + 660000), entries);
  assert.equal(u.getUsage('pc', 1, base + 660000)[0].activeMs, 60000);
  assert.deepEqual(u.getUsage('pc', 'daily', new Date(2026, 0, 3, 1).getTime()), []);
});
test('hub hands off, expires devices, and hides stale or denied page content', () => {
  const h = new PerceptionHub({ policy: new PerceptionPolicy({ globalMaxTier: 4, privacyAppDenylist: ['banking'] }), offlineAfterMs: 120000 }); h.registerDevice(device('pc')); h.registerDevice(device('phone'));
  h.ingestActivity(sample('pc', base)); assert.equal(h.ingestPageText(page('pc', base)), true);
  h.ingestActivity(sample('phone', base + 1000)); assert.equal(h.getPresenceSnapshot(base + 1000).activeDeviceId, 'phone');
  h.ingestActivity(sample('pc', base + 2000, 'banking')); assert.equal(h.getPageTexts(base + 2000).length, 0); assert.equal(h.ingestPageText({ ...page('pc', base + 2000), appId: 'banking' }), false);
  assert.equal(h.getPresenceSnapshot(base + 200000).state, 'offline'); assert.ok(h.getPresenceSnapshot(base + 200000).recentTransitions.length >= 3);
});
test('context layers respect tier and contain page and frame metadata', () => {
  const h = new PerceptionHub({ policy: new PerceptionPolicy({ globalMaxTier: 4 }) }); h.registerDevice(device('pc')); h.ingestActivity(sample('pc', base)); h.ingestPageText(page('pc', base));
  assert.equal(h.ingestScreenFrame({ id: 'f', deviceId: 'pc', platform: 'win32', kind: 'desktop_screen', capturedAt: base, mime: 'image/png', blobHandle: 'mem:1', appId: 'editor' }), true);
  const packet = buildPerceptionContextPacket(h, { now: base + 1000, maxTier: 3 }); assert.match(packet.promptText, /L1/); assert.match(packet.promptText, /Working/); assert.match(packet.promptText, /desktop_screen/); assert.equal(packet.selectedFrames.length, 1); assert.doesNotMatch(packet.promptText, /L4/);
  assert.equal(buildPerceptionContextPacket(h, { now: base, maxTier: 1 }).pageTexts.length, 0);
});
test('HTTP authentication, registration, batch activity, content and size limit', async () => {
  const h = new PerceptionHub({ policy: new PerceptionPolicy({ globalMaxTier: 3 }) }); const s = new PerceptionIngestServer(h, { token: 'secret', bodyLimitBytes: 4096 }); const address = await s.start('127.0.0.1', 0); const url = `http://127.0.0.1:${address.port}`;
  const req = (path: string, data?: unknown, token = 'secret') => fetch(url + path, { method: data === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
  try { assert.equal((await req('/health', undefined, 'bad')).status, 401); assert.equal((await req('/health')).status, 200); assert.equal((await req('/v1/devices/register', device('pc'))).status, 200); assert.equal((await req('/v1/l1/activity', [sample('pc', base), sample('pc', base + 1000)])).status, 200); assert.equal((await req('/v1/l2/page-text', page('pc', base + 1000))).status, 200); assert.equal((await req('/v1/l3/screen-frame', { id: 'f', deviceId: 'pc', platform: 'win32', kind: 'desktop_screen', capturedAt: base, mime: 'image/png', base64: 'aGk=' })).status, 200); assert.equal((await req('/v1/snapshot')).status, 200); assert.equal((await req('/v1/l1/activity', { junk: 'x'.repeat(5000) })).status, 413); assert.equal((await req('/missing')).status, 404); } finally { await s.stop(); }
});

test('locked screens count screen-on time but not active time; media relaxes idle', () => {
  const u = new UsageTracker({ maxSampleGapMs: 600000, idleThresholdMs: 60000, mediaIdleThresholdMs: 300000 });
  u.ingest(sample('pc', base, 'video', { idleMs: 90000, media: true }));
  u.ingest(sample('pc', base + 120000, 'video', { locked: true }));
  const c = u.getCadence('pc', 10, base + 180000); assert.equal(c.screenOnMs, 180000); assert.equal(c.activeMs, 120000);
});
test('content is hidden when locked and cannot reappear after an app round trip', () => {
  const h = new PerceptionHub({ policy: new PerceptionPolicy({ globalMaxTier: 3 }) }); h.registerDevice(device('pc')); h.ingestActivity(sample('pc', base)); h.ingestPageText(page('pc', base));
  h.ingestActivity(sample('pc', base + 1000, 'editor', { locked: true })); assert.equal(h.getPageTexts(base + 1000).length, 0);
  h.ingestActivity(sample('pc', base + 2000, 'other')); h.ingestActivity(sample('pc', base + 3000, 'editor')); assert.equal(h.getPageTexts(base + 3000).length, 0);
});
