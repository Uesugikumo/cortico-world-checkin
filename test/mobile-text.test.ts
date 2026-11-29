import test from 'node:test';
import assert from 'node:assert/strict';
import { isMobileL1UsagePayload, isMobileL2PageTextPayload, isMobileL3ScreenPayload, parseCooDockEnvelope, normalizeActivity, normalizeScreenFrame } from '../src/mobile/protocol.ts';
import { PageTextOrganizer, summarizePageHistory } from '../src/mobile/text-organizer.ts';
import { CooDockBridge } from '../src/mobile/coodock-bridge.ts';
import type { CooDockEnvelope, MobileTextNode } from '../src/mobile/protocol.ts';

const activity = { packageName: 'reader', screenOn: true, locked: false, unlockDelta: 1, activeDurationMsDelta: 10, idleMs: 0 };
const event = (type: CooDockEnvelope['type'], payload: unknown, at = 1000, deviceId = 'phone'): CooDockEnvelope => ({ type, deviceId, at, payload });
const page = (nodes: MobileTextNode[], at = 1000, pageTitle = 'Article', deviceId = 'phone') => event('coo_mobile.page_text', { packageName: 'reader', pageTitle, nodes }, at, deviceId);
test('validates payloads, JSON and ranges', () => {
  assert.equal(isMobileL1UsagePayload(activity), true);
  assert.equal(isMobileL1UsagePayload({ ...activity, idleMs: -1 }), false);
  assert.equal(isMobileL1UsagePayload({ ...activity, unlockDelta: 1.5 }), false);
  assert.equal(isMobileL2PageTextPayload({ packageName: 'x', nodes: [{ text: '', bounds: { left: 2, right: 1, top: 0, bottom: 1 } }] }), false);
  assert.equal(isMobileL3ScreenPayload({ base64: '!!!!', mime: 'image/png', width: 1, height: 1 }), false);
  assert.equal(isMobileL3ScreenPayload({ base64: 'YQ==', mime: 'image/png', width: 1, height: 1 }), true);
  assert.throws(() => parseCooDockEnvelope('{'), TypeError);
  assert.throws(() => parseCooDockEnvelope(event('coo_mobile.activity', {})), TypeError);
  assert.equal(parseCooDockEnvelope(JSON.stringify(event('coo_mobile.activity', activity))).deviceId, 'phone');
});
test('normalizes usage and image', () => {
  const a = normalizeActivity(event('coo_mobile.activity', { ...activity, activityName: 'Main', usageStats: [{ packageName: 'reader', activeDurationMs: 3 }] }));
  assert.equal(a.title, 'Main'); assert.equal(a.platform, 'android'); assert.equal(a.unlockDelta, 1);
  assert.ok(a.meta?.usageStats);
  const f = normalizeScreenFrame(event('coo_mobile.desktop_screen', { base64: 'YQ==', mime: 'image/png', width: 1, height: 1 }));
  assert.equal(f.kind, 'desktop_screen'); assert.equal(f.platform, 'win32'); assert.deepEqual([...f.bytes!], [97]);
});
test('filters chrome and sensitive nodes, redacts secrets and deduplicates', () => {
  const organizer = new PageTextOrganizer();
  const snapshot = organizer.organize(page([
    { text: '14:32' }, { text: '5G' }, { text: '98%' }, { text: '←' },
    { text: 'Verification code 123456', role: 'heading' }, { text: 'Verification code 123456' },
    { text: 'Card 4111 1111 1111 1111' }, { text: 'ID 11010519491231002X' },
    { text: 'Bearer abc.def_123' }, { text: 'password: hunter2' },
    { text: 'private password', password: true, contentDesc: 'secret' }, { text: 'secret 2', sensitive: true }
  ]));
  assert.equal(snapshot.redactedCount, 6);
  for (const secret of ['123456', '4111', '11010519491231002X', 'abc.def', 'hunter2', 'private password', 'secret 2', '14:32', '5G', '98%']) assert.equal(snapshot.summaryText.includes(secret), false, secret);
  assert.equal(snapshot.highlights.length, 1);
  assert.equal(snapshot.blocks.length, 5);
});
test('bounds output and compares scroll and page changes independently per device', () => {
  const o = new PageTextOrganizer({ maxChars: 12 });
  const first = o.organize(page([{ text: 'Heading', role: 'title' }, { text: 'First paragraph' }]));
  assert.equal(first.summaryText.length, 12); assert.equal(first.truncated, true);
  assert.equal(first.blocks.map(b => b.text).join('\n'), first.summaryText);
  const same = o.organize(page([{ text: 'Heading', role: 'title' }, { text: 'First paragraph' }], 1001));
  assert.equal(same.changeRatio, 0); assert.equal(first.contentHash, same.contentHash);
  const scroll = o.organize(page([{ text: 'Heading', role: 'title' }, { text: 'Second paragraph' }], 1002));
  assert.equal(scroll.changeRatio, 0.5);
  assert.equal(o.organize(page([{ text: 'Heading' }], 1003, 'New page')).changeRatio, 1);
  assert.equal(o.organize(page([{ text: 'Heading' }], 1004, 'Article', 'other')).changeRatio, 1);
  assert.equal(summarizePageHistory([scroll, first], 1).includes('1970-01-01'), true);
  assert.throws(() => new PageTextOrganizer({ maxChars: -1 }), RangeError);
});
test('bridge adapts, deduplicates and gates events', () => {
  const activities: unknown[] = [], pages: unknown[] = [], screens: unknown[] = [];
  const b = new CooDockBridge({ minPageChangeRatio: 0.6, onActivity: a => activities.push(a), onPageText: p => pages.push(p), onScreenFrame: f => screens.push(f) });
  const a = event('coo_mobile.activity', activity); assert.equal(b.ingest(a), true); assert.equal(b.ingest(a), false);
  assert.equal(b.ingest(event('coo_mobile.activity', activity, 1001)), true);
  assert.equal(b.ingest(event('coo_mobile.message', { text: 'private' }, 1002)), true);
  assert.equal(b.ingest(event('coo_mobile.pet_touch', {}, 1003)), true);
  assert.equal(JSON.stringify(activities).includes('private'), false);
  assert.equal(b.ingest(page([{ text: 'One' }, { text: 'Two' }])), true);
  assert.equal(b.ingest(page([{ text: 'One' }, { text: 'Two' }], 1001)), false);
  assert.equal(b.ingest(page([{ text: 'One' }, { text: 'Three' }], 1002)), false);
  assert.equal(b.ingest(page([{ text: 'Three' }, { text: 'Four' }], 1003)), true);
  assert.equal(b.ingest(page([{ text: 'New' }], 1003, 'Different')), true);
  const screen = event('coo_mobile.screen', { blobHandle: 'log:one', mime: 'image/jpeg', width: 10, height: 20 });
  assert.equal(b.ingest(screen), true); assert.equal(b.ingest({ ...screen, at: 1001 }), false);
  assert.equal(activities.length, 4); assert.equal(pages.length, 3); assert.equal(screens.length, 1);
  assert.throws(() => new CooDockBridge({ minPageChangeRatio: 2 }), RangeError);
});
