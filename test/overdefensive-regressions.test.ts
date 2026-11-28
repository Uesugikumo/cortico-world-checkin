import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { CHECKIN_DEFAULTS } from '../src/config.ts';
import { CheckinWorld } from '../src/world.ts';
import { PerceptionHub } from '../src/perception/hub.ts';
import { PerceptionPolicy } from '../src/perception/policy.ts';
import { CheckinV2Bridge } from '../src/perception/integration-bridge.ts';
import { buildPerceptionContextPacket } from '../src/perception/context-builder.ts';
import { PageTextOrganizer } from '../src/mobile/text-organizer.ts';
import { CooDockBridge } from '../src/mobile/coodock-bridge.ts';
import { normalizeActivity, normalizeScreenFrame } from '../src/mobile/protocol.ts';
import { WindowsCollector, pageSnapshot } from '../src/collectors/windows-collector.ts';
import { LinuxCollector } from '../src/collectors/linux-collector.ts';
import { ExternalSenseRegistry } from '../src/external/registry.ts';
import { ThreadStore } from '../src/store.ts';
import { Journal } from '../src/journal.ts';
import { QqRelay, cleanRelayText } from '../src/relay.ts';
import type { DeviceInfo, PageTextSnapshot } from '../src/perception/types.ts';

function makeTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'way-v2-fix-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeWorld(dir: string, cfgPatch: Record<string, unknown> = {}, timezone = 'Asia/Shanghai'): CheckinWorld {
  return new CheckinWorld({
    dataDir: dir,
    timezone,
    cfg: {
      ...CHECKIN_DEFAULTS,
      privacyAppDenylist: [],
      tier4CameraUrls: [],
      ...cfgPatch,
    },
  });
}

// #1: Single low-tier or offline device must not downgrade other devices' context
test('#1 offline or L1 device does not downgrade online L2 device context; revocation still enforced', async () => {
  const now = Date.now();
  const policy = new PerceptionPolicy({ globalMaxTier: 2 });
  const hub = new PerceptionHub({ policy });
  const phone: DeviceInfo = { deviceId: 'phone', name: 'Phone', platform: 'android', capabilities: ['presence', 'page_text'], maxTier: 3, lastSeenAt: now, online: true };
  const pcOffline: DeviceInfo = { deviceId: 'pc-old', name: 'OldPC', platform: 'win32', capabilities: ['presence'], maxTier: 1, lastSeenAt: now - 600_000, online: false };
  const pcL1: DeviceInfo = { deviceId: 'pc-l1', name: 'L1PC', platform: 'linux', capabilities: ['presence'], maxTier: 1, lastSeenAt: now, online: true };
  hub.registerDevice(phone);
  hub.registerDevice(pcOffline);
  hub.registerDevice(pcL1);
  hub.ingestActivity({ deviceId: 'phone', platform: 'android', at: now, appId: 'reader', title: 'Book', idleMs: 0, screenOn: true });
  hub.ingestActivity({ deviceId: 'pc-l1', platform: 'linux', at: now, appId: 'terminal', title: 'bash', idleMs: 0, screenOn: true });
  const page: PageTextSnapshot = { id: 'p1', deviceId: 'phone', platform: 'android', capturedAt: now, appId: 'reader', pageTitle: 'Chapter 1', summaryText: 'Phone chapter text', highlights: [], blocks: [], contentHash: 'h1', redactedCount: 0, truncated: false };
  assert.equal(hub.ingestPageText(page), true);

  const bridge = new CheckinV2Bridge({
    status: () => hub.getPresenceSnapshot(now),
    setTier: (tier) => { policy.config.globalMaxTier = tier; },
    context: (reason) => buildPerceptionContextPacket(hub, { now, triggerReason: reason, maxTier: policy.globalMaxTier }),
    externalStatus: () => [],
  });

  const ctx = await bridge.context('test');
  assert.match(ctx, /Phone chapter text/);
  assert.doesNotMatch(ctx, /OldPC/);

  // Mid-build revocation of phone from L2 -> L1 must never leak revoked phone page text.
  let firstCall = true;
  const revokingBridge = new CheckinV2Bridge({
    status: () => hub.getPresenceSnapshot(now),
    setTier: () => {},
    context: (reason) => {
      const pkt = buildPerceptionContextPacket(hub, { now, triggerReason: reason, maxTier: policy.globalMaxTier });
      if (firstCall) {
        firstCall = false;
        policy.config.deviceTierOverrides = { phone: 1 };
      }
      return pkt;
    },
    externalStatus: () => [],
  });
  const afterRevoke = await revokingBridge.context('test');
  assert.doesNotMatch(afterRevoke, /Phone chapter text/);
});

// #2: Mobile page/screen dedup only commits after Hub accepts & recovers after policy/tier/app changes
test('#2 mobile page and screen dedup commits only after Hub accepts and recovers on tier upgrade & app switch', async (t) => {
  const dir = makeTempDir(t);
  const world = makeWorld(dir, { perceptionTier: 1 });
  const now = Date.now() - 10_000;
  const act = (at: number, pkg = 'reader', extra: Record<string, unknown> = {}) => ({
    type: 'coo_mobile.activity', deviceId: 'phone-1', deviceName: 'MyPhone', at,
    payload: { packageName: pkg, screenOn: true, locked: false, unlockDelta: 0, activeDurationMsDelta: 1000, idleMs: 0, ...extra },
  });
  const pg = (at: number) => ({
    type: 'coo_mobile.page_text', deviceId: 'phone-1', deviceName: 'MyPhone', at,
    payload: { packageName: 'reader', pageTitle: 'Article', nodes: [{ text: 'Important content' }] },
  });
  const scr = (at: number) => ({
    type: 'coo_mobile.screen', deviceId: 'phone-1', deviceName: 'MyPhone', at,
    payload: { blobHandle: 'mem:frame-1', mime: 'image/jpeg', width: 100, height: 200, packageName: 'reader', pageTitle: 'Article' },
  });

  assert.equal(world.ingestCooDockEvent(act(now)), true);
  // At L1, Hub rejects page & screen -> bridge must NOT commit dedup state.
  assert.equal(world.ingestCooDockEvent(pg(now + 100)), false);
  assert.equal(world.ingestCooDockEvent(scr(now + 200)), false);

  // Upgrade to L2: identical page must now succeed!
  await world.getPerceptionBridge().setTier(2);
  assert.equal(world.ingestCooDockEvent(pg(now + 300)), true);
  assert.equal((await world.getPerceptionBridge().pageText('phone-1')).length, 1);

  // Upgrade to L3: identical screen must now succeed!
  await world.getPerceptionBridge().setTier(3);
  assert.equal(world.ingestCooDockEvent(scr(now + 400)), true);
  assert.equal(world.getPerceptionHub().getFrames(now + 500).length, 1);

  // App switch round-trip invalidates dedup so returning to the same page re-ingests cleanly.
  assert.equal(world.ingestCooDockEvent(act(now + 1000, 'other-app')), true);
  assert.equal(world.ingestCooDockEvent(act(now + 2000, 'reader')), true);
  assert.equal(world.ingestCooDockEvent(pg(now + 2100)), true);
  assert.equal((await world.getPerceptionBridge().pageText('phone-1')).length, 1);
});

// #3: Narrow default privacy denylist (exact password manager package/process only)
test('#3 default privacy denylist only exact-matches password manager apps and allows toggling/custom rules', () => {
  const def = new PerceptionPolicy({ globalMaxTier: 3 });
  assert.equal(def.isAppDenied({ appIds: ['chrome'], titles: ['The river bank is beautiful'] }), false);
  assert.equal(def.isAppDenied({ appIds: ['chrome'], titles: ['Password reset guide'], routes: ['/incognito-help'] }), false);
  assert.equal(def.isAppDenied({ appIds: ['chrome'], titles: ['1password'] }), false);
  assert.equal(def.isAppDenied({ appIds: ['1Password.exe'], titles: ['Vault'] }), true);
  assert.equal(def.isAppDenied({ appIds: ['com.x8bit.bitwarden'], titles: ['Login'] }), true);

  const disabledDefault = new PerceptionPolicy({ globalMaxTier: 3, privacyDefaultPasswordManagers: false });
  assert.equal(disabledDefault.isAppDenied({ appIds: ['1password'] }), false);

  const custom = new PerceptionPolicy({ globalMaxTier: 3, privacyAppDenylist: ['com.my.bank'] });
  assert.equal(custom.isAppDenied({ appIds: ['com.my.bank'] }), true);
});

// #4: Split quiet speaking hours vs perception quiet hours + configured timezone
test('#4 speaking quiet hours do not block L2-L4 perception; perception quiet hours obey configured timezone', (t) => {
  const dir = makeTempDir(t);
  const world = makeWorld(dir, { perceptionTier: 2, quietFrom: '00:30', quietTo: '04:30' }, 'Asia/Shanghai');
  // 2026-01-02T18:00:00Z is 02:00 Asia/Shanghai (inside default speaking quiet 00:30-04:30)
  const shanghai2am = Date.parse('2026-01-02T18:00:00Z');
  assert.equal(world.getPerceptionHub().policy.isQuietHour(shanghai2am), false);

  // Explicit perception quiet hours use configured timezone, not process local time.
  const tzPolicy = new PerceptionPolicy({
    globalMaxTier: 2,
    quietFrom: '00:30',
    quietTo: '04:30',
    timezone: 'Asia/Shanghai',
  });
  assert.equal(tzPolicy.isQuietHour(shanghai2am), true);
  assert.equal(tzPolicy.isQuietHour(Date.parse('2026-01-02T02:00:00Z')), false); // 10:00 Asia/Shanghai
});

// #5: Refined OTP, Luhn/Chinese ID, order number safety, and single-char retention
test('#5 OTP is node/adjacent-scoped, order numbers and single CJK chars are preserved', () => {
  const organizer = new PageTextOrganizer();
  const snap = organizer.organize({
    type: 'coo_mobile.page_text',
    deviceId: 'phone',
    at: 1000,
    payload: {
      packageName: 'chat',
      pageTitle: 'Discussion',
      nodes: [
        { text: '验证码原理解析', role: 'heading' },
        { text: '发布日期 202611 价格 100200' },
        { text: '验证码' },
        { text: '654321' },
        { text: 'order 1234567890123' },
        { text: '订单号 4111111111111111' },
        { text: 'Card 4111 1111 1111 1111' },
        { text: '好' },
        { text: '是' },
        { text: '!' },
      ],
    },
  });
  assert.ok(snap.summaryText.includes('202611'));
  assert.ok(snap.summaryText.includes('100200'));
  assert.ok(!snap.summaryText.includes('654321'));
  assert.ok(snap.summaryText.includes('order 1234567890123'));
  assert.ok(snap.summaryText.includes('订单号 4111111111111111'));
  assert.ok(!snap.summaryText.includes('4111 1111 1111 1111'));
  assert.ok(snap.blocks.some(b => b.text === '好'));
  assert.ok(snap.blocks.some(b => b.text === '是'));
  assert.ok(!snap.blocks.some(b => b.text === '!'));

  // Windows collector pageSnapshot preserves order numbers & short Chinese strings
  const winPage = pageSnapshot('pc', 'win32', {
    processName: 'chrome.exe',
    title: 'Shop',
    blocks: [
      { role: 'body', text: 'order 1234567890123' },
      { role: 'body', text: '确定' },
      { role: 'body', text: '好' },
    ],
  });
  assert.deepEqual(winPage.blocks.map(b => b.text), ['order 1234567890123', '确定', '好']);
  assert.equal(winPage.redactedCount, 0);
});

// #6: Hot-reload mobilePageTextMaxChars + truncation marker
test('#6 hot-updating mobilePageTextMaxChars immediately updates mobile organizer and reports truncation', async (t) => {
  const dir = makeTempDir(t);
  const cfg = { ...CHECKIN_DEFAULTS, privacyAppDenylist: [], tier4CameraUrls: [], perceptionTier: 2 as const, mobilePageTextMaxChars: 15 };
  const world = new CheckinWorld({ dataDir: dir, timezone: 'Asia/Shanghai', cfg });
  const now = Date.now() - 10_000;
  world.ingestCooDockEvent({
    type: 'coo_mobile.activity', deviceId: 'phone', at: now,
    payload: { packageName: 'reader', screenOn: true, locked: false, unlockDelta: 0, activeDurationMsDelta: 100, idleMs: 0 },
  });
  const longText = 'A'.repeat(60);
  assert.equal(world.ingestCooDockEvent({
    type: 'coo_mobile.page_text', deviceId: 'phone', at: now + 100,
    payload: { packageName: 'reader', pageTitle: 'Long', nodes: [{ text: longText }] },
  }), true);
  let pages = await world.getPerceptionBridge().pageText('phone');
  assert.equal(pages[0].truncated, true);
  assert.equal(pages[0].summaryText.length, 15);
  assert.match(await world.getPerceptionBridge().context('test'), /\[truncated\]/);

  // Hot-update config without restarting World
  cfg.mobilePageTextMaxChars = 200;
  assert.equal(world.ingestCooDockEvent({
    type: 'coo_mobile.page_text', deviceId: 'phone', at: now + 200,
    payload: { packageName: 'reader', pageTitle: 'Long', nodes: [{ text: longText }] },
  }), true);
  pages = await world.getPerceptionBridge().pageText('phone');
  assert.equal(pages[0].truncated, false);
  assert.equal(pages[0].summaryText.length, 60);
});

// #7: Multi-layer observability & diagnostics
test('#7 perception status exposes blocking reasons and allows explicit desktop L2 toggle', async (t) => {
  const dir = makeTempDir(t);
  const world = makeWorld(dir, { perceptionTier: 2, desktopPageTextEnabled: false });
  const statusBefore = await world.getPerceptionBridge().status();
  assert.ok(statusBefore.diagnostics);
  assert.equal(statusBefore.diagnostics.desktopPageTextEnabled, false);
  assert.ok(statusBefore.diagnostics.blockingReasons.some(r => r.includes('desktopPageTextEnabled')));

  const statusAfter = await world.getPerceptionBridge().invoke('setOption', [{ desktopPageTextEnabled: true }]) as Awaited<ReturnType<CheckinV2Bridge['status']>>;
  assert.equal(statusAfter.diagnostics?.desktopPageTextEnabled, true);
  assert.ok(!statusAfter.diagnostics?.blockingReasons.some(r => r.includes('desktopPageTextEnabled')));
});

// #8: Collector error visibility & no fake idle=0 in Windows/Linux/Hub
test('#8 collectors report errors via onWarn/health and never forge idle=0 when idle is unknown', async () => {
  const warns: string[] = [];
  const winErr = new WindowsCollector('pc', 'Desk', async () => JSON.stringify({ error: 'UIAutomation failed' }), (src, m) => warns.push(`${src}:${m}`));
  assert.equal(await winErr.sampleActivity(), null);
  assert.equal(await winErr.capturePageText(), null);
  assert.equal(winErr.getHealth().length, 2);
  assert.ok(warns.some(w => w.includes('UIAutomation failed')));

  const winNoIdle = new WindowsCollector('pc', 'Desk', async () => JSON.stringify({ processName: 'code', title: 'file.ts', idleMs: null }));
  const sample = await winNoIdle.sampleActivity();
  assert.equal(sample?.idleMs, null);
  assert.equal(sample?.idleUnknown, true);

  // Hub accepts idleUnknown sample without fabricating active state or active usage
  const now = Date.now();
  const hub = new PerceptionHub({ policy: new PerceptionPolicy({ globalMaxTier: 2 }) });
  hub.registerDevice({ deviceId: 'lin', name: 'Linux', platform: 'linux', capabilities: ['presence'], maxTier: 2, lastSeenAt: now, online: true });
  hub.ingestActivity({ deviceId: 'lin', platform: 'linux', at: now, appId: 'code', title: 'main.ts', idleMs: null, idleUnknown: true, screenOn: true });
  const snap = hub.getPresenceSnapshot(now + 1000);
  assert.equal(snap.devices[0].effectiveIdleMs, null);
  assert.equal(snap.devices[0].state, 'idle');
  assert.equal(hub.usage.getUsage('lin', '1h', now + 60_000).length, 0);
});

// #9: ExternalSenseRegistry tracks provider errors & surfaces failure status
test('#9 external registry isolates failures, tracks health/errors, and surfaces failure status', async (t) => {
  const errors: string[] = [];
  const registry = new ExternalSenseRegistry({
    tier4Enabled: true,
    onError: (id, kind, err) => errors.push(`${kind}:${id}:${err instanceof Error ? err.message : String(err)}`),
  });
  registry.registerCamera({ info: { id: 'cam-fail', name: 'CamFail' }, async getFrame() { throw new Error('timeout'); } });
  const batch = await registry.pollCamerasWithStatus();
  assert.equal(batch.ok, false);
  assert.equal(batch.items.length, 0);
  assert.equal(batch.errors.length, 1);
  assert.equal(batch.errors[0].providerId, 'cam-fail');
  assert.ok(errors.some(e => e.includes('cam-fail:timeout')));
  const st = registry.getProviderStatuses().find(s => s.id === 'cam-fail');
  assert.equal(st?.available, false);
  assert.equal(st?.lastError, 'timeout');
  assert.equal(st?.consecutiveErrors, 1);

  // World externalStatus reflects real runtime provider failure
  const dir = makeTempDir(t);
  const world = makeWorld(dir, { perceptionTier: 4, tier4ExternalEnabled: true, tier4CameraUrls: ['http://127.0.0.1:1'] });
  const camResult = await world.getExternalRegistry().pollCamerasWithStatus();
  assert.equal(camResult.ok, false);
  const extStatus = await world.getPerceptionBridge().externalStatus();
  assert.equal(extStatus[0].available, false);
  assert.ok(extStatus[0].lastError);
});

// #10: File I/O error handling, corrupt backup, deferred startup warning, no fake save success
test('#10 file I/O distinguishes ENOENT vs corrupt, backs up corrupt files, flushes startup warnings, and reports save failures', async (t) => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, 'threads.json'), '{not-valid-json', 'utf8');
  writeFileSync(join(dir, 'relay.json'), '{not-valid-json', 'utf8');
  writeFileSync(join(dir, 'perception-usage.json'), '{not-valid-json', 'utf8');
  writeFileSync(join(dir, 'wake.json'), '{not-valid-json', 'utf8');

  const world = makeWorld(dir);
  // Constructor warnings must be flushed once start(host) runs!
  const loggedWarns: string[] = [];
  const fakeHost = {
    log: { info: () => {}, warn: (m: string) => loggedWarns.push(m), error: () => {} },
    store: { latestCursor: () => 0, range: () => [] },
    pushEvent: async () => {},
  };
  await world.start(fakeHost as never);
  await world.stop();
  assert.ok(loggedWarns.some(w => w.includes('threads.json')));
  assert.ok(loggedWarns.some(w => w.includes('relay.json')));
  assert.ok(loggedWarns.some(w => w.includes('perception-usage.json')));
  // Corrupt files should have been backed up on save!
  const files = readdirSync(dir);
  assert.ok(files.some(f => f.startsWith('threads.json.corrupt-')));
  assert.ok(files.some(f => f.startsWith('relay.json.corrupt-')));
  assert.ok(files.some(f => f.startsWith('perception-usage.json.corrupt-')));

  // Save failure: target file is an existing directory -> rename fails, store reports !isPersisted() and tool does not claim success.
  const badDir = makeTempDir(t);
  mkdirSync(join(badDir, 'threads.json'));
  const badWorld = makeWorld(badDir);
  const noteTool = badWorld.tools().find(tool => tool.name === 'checkin_note')!;
  const res = await noteTool.handler({ text: '记得买牛奶', afterMinutes: 30 } as never, {} as never);
  assert.match(String(res), /写入磁盘失败/);

  // Journal warns on corrupt wake.json
  const jWarns: string[] = [];
  const j = new Journal(dir, m => jWarns.push(m));
  j.book();
  assert.ok(jWarns.some(w => w.includes('wake.json')));
});

// #11: Relay strips only protocol action tags and deduplicates by event ID/cursor, not body text
test('#11 relay preserves normal brackets/generics and forwards genuine repeated messages while deduping same event ID', async (t) => {
  assert.equal(cleanRelayText('【动作：挥手】早安！<expr:happy>'), '早安！');
  assert.equal(cleanRelayText('【会议通知】讨论 Array<T> 且 a < b && c > d'), '【会议通知】讨论 Array<T> 且 a < b && c > d');

  const received: string[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    received.push(parsed.message);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ status: 'ok', retcode: 0 }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const dir = makeTempDir(t);
  const relay = new QqRelay(join(dir, 'relay.json'), () => {});
  const cfg = { ...CHECKIN_DEFAULTS, relayAlways: true, relayTarget: '123456', relayApi: api };
  let cursor = 1;
  let events: Array<Record<string, unknown>> = [];
  const host = {
    store: {
      latestCursor: () => cursor,
      range: () => events,
    },
  };
  // First pump initializes cursor to 1
  await relay.pump(host as never, cfg, true, 1000);
  // Two genuinely distinct events with the exact same text "好的"
  cursor = 3;
  events = [
    { id: 'evt-1', cursor: 2, type: 'desktop-pet.self', meta: { kind: 'say' }, text: '【动作：点头】好的' },
    { id: 'evt-2', cursor: 3, type: 'desktop-pet.self', meta: { kind: 'say' }, text: '好的' },
    // Duplicate replay of evt-1 should be deduplicated
    { id: 'evt-1', cursor: 2, type: 'desktop-pet.self', meta: { kind: 'say' }, text: '【动作：点头】好的' },
  ];
  await relay.pump(host as never, cfg, true, 2000);
  assert.deepEqual(received, ['好的', '好的']);
});

// #12: Journal only rejects blank entries
test('#12 journal accepts short and repeated entries and only rejects blank', (t) => {
  const dir = makeTempDir(t);
  const j = new Journal(dir, () => {});
  assert.equal(j.append('2026-11-28 09:00', 'q', '   ', '').ok, false);
  assert.equal(j.append('2026-11-28 09:00', 'q', '好', '').ok, true);
  assert.equal(j.append('2026-11-29 09:00', 'q', '好', '').ok, true);
});

// #13: gap=0 truly disables interval & backoff; markSoft accounts only after delivery succeeds
test('#13 gap=0 disables interval/backoff and failed pushEvent does not increment soft quota', async (t) => {
  const dir = makeTempDir(t);
  const world = makeWorld(dir, { softGapMinutes: 0, softPerHour: 10, softPerDay: 10, sameAppMinutes: 5, screenshot: false });
  const now = Date.now();
  // Seed samples every 60s for 10 minutes continuous in 'code'
  (world as unknown as { samples: Array<{ at: number; proc: string; title: string; idleMs: number }> }).samples =
    Array.from({ length: 11 }, (_, i) => ({
      at: now - (10 - i) * 60_000,
      proc: 'code',
      title: 'app.ts',
      idleMs: 0,
    }));

  let shouldFail = true;
  let pushed = 0;
  const host = {
    log: { info: () => {}, warn: () => {}, error: () => {} },
    store: { latestCursor: () => 0, range: () => [] },
    pushEvent: async () => {
      if (shouldFail) throw new Error('bus down');
      pushed++;
    },
  };
  (world as unknown as { host: unknown }).host = host;

  // Failed delivery must NOT count!
  await (world as unknown as { maybeNudge: (h: unknown, n: number) => Promise<void> }).maybeNudge(host, now);
  const store = (world as unknown as { store: ThreadStore }).store;
  assert.equal(store.soft().count, 0);

  // Succeed twice back-to-back (10 seconds apart) with gap=0 -> neither blocked by 5-min backoff!
  shouldFail = false;
  await (world as unknown as { maybeNudge: (h: unknown, n: number) => Promise<void> }).maybeNudge(host, now);
  await (world as unknown as { maybeNudge: (h: unknown, n: number) => Promise<void> }).maybeNudge(host, now + 10_000);
  assert.equal(pushed, 2);
  assert.equal(store.soft().count, 2);
});

// #14: Public entry validation still rejects invalid direct inputs
test('#14 protocol public normalizers still validate untrusted direct calls', () => {
  assert.throws(() => normalizeActivity({ type: 'coo_mobile.activity', deviceId: 'p', at: 1, payload: { bad: true } }), TypeError);
  assert.throws(() => normalizeScreenFrame({ type: 'coo_mobile.screen', deviceId: 'p', at: 1, payload: { mime: 'text/plain' } }), TypeError);
  const bridge = new CooDockBridge();
  assert.throws(() => bridge.ingest({ type: 'coo_mobile.page_text', deviceId: 'p', at: 1, payload: { packageName: '', nodes: [] } }), TypeError);
});

// #15: ENV_PROMPT.md & describe.json soften absolute prohibition wording
test('#15 ENV_PROMPT.md and describe.json remove absolute no-send/no-file wording', () => {
  const prompt = readFileSync(new URL('../src/ENV_PROMPT.md', import.meta.url), 'utf8');
  const desc = JSON.parse(readFileSync(new URL('../describe.json', import.meta.url), 'utf8'));
  assert.doesNotMatch(prompt, /绝不外发/);
  assert.doesNotMatch(prompt, /不写进文件/);
  assert.match(prompt, /按用户意图处理/);
  assert.equal(desc.prompts[0].content.replace(/\r\n/g, '\n'), prompt.replace(/\r\n/g, '\n'));
});
