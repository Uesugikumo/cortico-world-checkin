import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import {
  SnowLumaCollector,
  buildSnowLumaPageSnapshot,
  extractAnchoredChatSlices,
  formatSnowLumaElements,
  rollbackSnowLumaSubscriptions,
  syncSnowLumaGroupSubscriptions,
  touchesOwner,
  type SnowLumaRawEventRow,
} from '../src/collectors/snowluma-collector.ts';
import { RemotePerceptionAgent } from '../src/agent/remote-agent.ts';
import { main as agentCliMain } from '../src/agent/cli.ts';
import { CHECKIN_DEFAULTS } from '../src/config.ts';
import { CheckinWorld } from '../src/world.ts';

function makeTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'way-snowluma-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setupSnowLumaFixture(rootDir: string, params?: {
  ownerUin?: string;
  token?: string;
  port?: number;
  groups?: Array<{ id: number; name: string; active: number }>;
  events?: Array<{ cursor: number; body: Record<string, unknown> }>;
}) {
  const ownerUin = params?.ownerUin ?? '10001';
  const configDir = join(rootDir, 'config');
  const dataDir = join(rootDir, 'data');
  const ownerDir = join(dataDir, ownerUin);
  mkdirSync(configDir, { recursive: true });
  mkdirSync(ownerDir, { recursive: true });

  const bridgeConfigPath = join(configDir, 'native-bridge.json');
  writeFileSync(
    bridgeConfigPath,
    JSON.stringify(
      {
        accountId: Number(ownerUin),
        port: params?.port ?? 5101,
        token: params?.token ?? 'test-bridge-secret',
        allowedConversations: [{ kind: 'group', id: 900001 }],
        additionalConversations: [],
      },
      null,
      2,
    ),
    'utf8',
  );

  const identityDbPath = join(ownerDir, 'snowluma_identity.db');
  const idDb = new DatabaseSync(identityDbPath);
  try {
    idDb.exec('CREATE TABLE groups (group_id INTEGER PRIMARY KEY, group_name TEXT, active INTEGER)');
    const stmt = idDb.prepare('INSERT INTO groups (group_id, group_name, active) VALUES (?, ?, ?)');
    const groups = params?.groups ?? [
      { id: 900001, name: 'Test Group Alpha', active: 1 },
      { id: 900002, name: 'Test Group Beta', active: 1 },
      { id: 900003, name: 'Archived Group', active: 0 },
    ];
    for (const g of groups) stmt.run(g.id, g.name, g.active);
  } finally {
    idDb.close();
  }

  const eventsDbPath = join(dataDir, 'cortico-native.sqlite');
  const evDb = new DatabaseSync(eventsDbPath);
  try {
    evDb.exec('CREATE TABLE events (cursor INTEGER PRIMARY KEY, body TEXT)');
    const stmt = evDb.prepare('INSERT INTO events (cursor, body) VALUES (?, ?)');
    for (const ev of params?.events ?? []) {
      stmt.run(ev.cursor, JSON.stringify(ev.body));
    }
  } finally {
    evDb.close();
  }

  return { bridgeConfigPath, identityDbPath, eventsDbPath, ownerUin };
}

test('formatSnowLumaElements formats all element types and collapses whitespace', () => {
  const text = formatSnowLumaElements([
    { type: 'reply', replySenderUin: 10001 },
    { type: 'at', targetUin: '20002' },
    { type: 'at', uid: 'u_fallback' },
    { type: 'text', text: ' hello\n\n  world ' },
    { type: 'image' },
    { type: 'face', id: 178 },
    { type: 'record' },
    { type: 'forward' },
    { type: 'video' },
    { type: 'file', name: 'spec.pdf' },
    { type: 'file' },
    { type: 'custom_card' },
  ]);
  assert.equal(
    text,
    '[回复:10001]@20002@u_fallback hello / world [图片][表情:178][语音][转发][视频][文件:spec.pdf][文件][custom_card]',
  );
  assert.equal(formatSnowLumaElements(undefined), '');
});

test('touchesOwner detects owner sender, @mention, reply, and private messages', () => {
  assert.equal(touchesOwner({ kind: 'group_message', senderUin: '10001' }, '10001'), true);
  assert.equal(touchesOwner({ kind: 'private_message', senderUin: '20002' }, '10001'), true);
  assert.equal(
    touchesOwner({ kind: 'group_message', senderUin: '20002', elements: [{ type: 'at', targetUin: 10001 }] }, '10001'),
    true,
  );
  assert.equal(
    touchesOwner({ kind: 'group_message', senderUin: '20002', elements: [{ type: 'reply', replySenderUin: '10001' }] }, '10001'),
    true,
  );
  assert.equal(
    touchesOwner({ kind: 'group_message', senderUin: '20002', elements: [{ type: 'text', text: 'unrelated' }] }, '10001'),
    false,
  );
  assert.equal(touchesOwner({ kind: 'group_message', senderUin: '10001' }, ''), false);
});

test('extractAnchoredChatSlices slices around owner anchors, merges overlaps, and filters allow/deny/private', () => {
  const nowMs = Date.parse('2026-11-28T12:00:00Z');
  const baseSec = Math.floor(nowMs / 1000) - 600;
  const mkRow = (cursor: number, body: Record<string, unknown>): SnowLumaRawEventRow => ({
    cursor,
    body: JSON.stringify(body),
  });

  const rows: SnowLumaRawEventRow[] = [
    // Expired message outside 30-min window
    mkRow(1, { kind: 'group_message', groupId: 900001, senderUin: '10001', time: baseSec - 3600, elements: [{ type: 'text', text: 'old' }] }),
    // Group 900001: 8 messages, hits at index 1 (@owner) and index 3 (owner) -> overlap merge, and index 7 (reply) -> separate range
    mkRow(2, { kind: 'group_message', groupId: 900001, senderUin: '20001', senderNick: 'Alice', time: baseSec + 10, elements: [{ type: 'text', text: 'm0' }] }),
    mkRow(3, { kind: 'group_message', groupId: 900001, senderUin: '20002', senderNick: 'Bob', time: baseSec + 20, elements: [{ type: 'at', targetUin: '10001' }, { type: 'text', text: ' ping' }] }),
    mkRow(4, { kind: 'group_message', groupId: 900001, senderUin: '20003', senderNick: 'Carol', time: baseSec + 30, elements: [{ type: 'text', text: 'm2' }] }),
    mkRow(5, { kind: 'group_message', groupId: 900001, senderUin: '10001', senderCard: 'OwnerCard', time: baseSec + 40, elements: [{ type: 'text', text: 'pong' }] }),
    mkRow(6, { kind: 'group_message', groupId: 900001, senderUin: '20001', senderNick: 'Alice', time: baseSec + 50, elements: [{ type: 'text', text: 'm4' }] }),
    mkRow(7, { kind: 'group_message', groupId: 900001, senderUin: '20002', senderNick: 'Bob', time: baseSec + 60, elements: [{ type: 'text', text: 'm5' }] }),
    mkRow(8, { kind: 'group_message', groupId: 900001, senderUin: '20003', senderNick: 'Carol', time: baseSec + 70, elements: [{ type: 'text', text: 'm6' }] }),
    mkRow(9, { kind: 'group_message', groupId: 900001, senderUin: '20001', senderNick: 'Alice', time: baseSec + 80, elements: [{ type: 'reply', replySenderUin: '10001' }, { type: 'text', text: ' got it' }] }),
    // Group 900002: no owner touch (should appear in activeGroups only)
    mkRow(10, { kind: 'group_message', groupId: 900002, senderUin: '20005', senderNick: 'Dave', time: baseSec + 90, elements: [{ type: 'text', text: 'chatter' }] }),
    // Private message
    mkRow(11, { kind: 'private_message', peerUin: '30001', senderUin: '30001', senderNick: 'Eve', time: baseSec + 100, elements: [{ type: 'text', text: 'dm hello' }] }),
  ];

  const groupNames = new Map([['900001', 'Alpha'], ['900002', 'Beta']]);
  const res = extractAnchoredChatSlices(rows, {
    ownerUin: '10001',
    nowMs,
    windowMinutes: 30,
    beforeCount: 1,
    afterCount: 1,
    includePrivate: false,
    groupNames,
  });

  assert.equal(res.maxCursor, 11);
  assert.equal(res.activeGroups.length, 2);
  assert.equal(res.slices.length, 1);
  assert.equal(res.slices[0].conversationName, 'Alpha');
  assert.equal(res.slices[0].hitCount, 3);
  // Range 1: indices [0..4] (merged [0..2] + [2..4]), Range 2: indices [6..7]
  assert.equal(res.slices[0].ranges.length, 2);
  assert.deepEqual(res.slices[0].ranges[0].map((m) => m.cursor), [2, 3, 4, 5, 6]);
  assert.deepEqual(res.slices[0].ranges[1].map((m) => m.cursor), [8, 9]);
  assert.equal(res.lastOwnerSentAtMs, (baseSec + 40) * 1000);
  assert.equal(res.lastAnchoredAtMs, (baseSec + 80) * 1000);

  // Allowlist / denylist and includePrivate
  const denied = extractAnchoredChatSlices(rows, {
    ownerUin: '10001',
    nowMs,
    windowMinutes: 30,
    groupDenylist: ['900001'],
    includePrivate: true,
  });
  assert.equal(denied.slices.length, 1);
  assert.equal(denied.slices[0].kind, 'private_message');
  assert.equal(denied.slices[0].conversationId, '30001');

  const allowedOnlyBeta = extractAnchoredChatSlices(rows, {
    ownerUin: '10001',
    nowMs,
    windowMinutes: 30,
    groupAllowlist: ['900002'],
  });
  assert.equal(allowedOnlyBeta.slices.length, 0);
  assert.equal(allowedOnlyBeta.activeGroups.length, 1);
  assert.equal(allowedOnlyBeta.activeGroups[0].conversationId, '900002');
});

test('extractAnchoredChatSlices defaults to before 40 / after 10 and merges overlapping owner clusters without duplication', () => {
  assert.equal(CHECKIN_DEFAULTS.snowlumaBeforeCount, 40);
  assert.equal(CHECKIN_DEFAULTS.snowlumaAfterCount, 10);

  const nowMs = Date.parse('2026-11-28T12:00:00Z');
  const baseSec = Math.floor(nowMs / 1000) - 600;
  // 160 messages in one group; owner hits at indices 50, 62, 85 (overlapping cluster) and 145 (separate cluster)
  const hitSet = new Set([50, 62, 85, 145]);
  const rows: SnowLumaRawEventRow[] = Array.from({ length: 160 }, (_, idx) => ({
    cursor: idx + 1,
    body: JSON.stringify({
      kind: 'group_message',
      groupId: 900001,
      senderUin: hitSet.has(idx) ? '10001' : '20001',
      senderNick: hitSet.has(idx) ? 'Owner' : 'Peer',
      time: baseSec + idx,
      elements: [{ type: 'text', text: `msg-${idx}` }],
    }),
  }));

  const res = extractAnchoredChatSlices(rows, {
    ownerUin: '10001',
    nowMs,
    windowMinutes: 30,
  });

  assert.equal(res.slices.length, 1);
  const slice = res.slices[0];
  assert.equal(slice.hitCount, 4);
  assert.equal(slice.ranges.length, 2);
  // Cluster 1 (hits 50, 62, 85) merges into [50-40, 85+10] = [10..95] (86 unique messages, cursors 11..96)
  assert.equal(slice.ranges[0][0].cursor, 11);
  assert.equal(slice.ranges[0].at(-1)?.cursor, 96);
  assert.equal(slice.ranges[0].length, 86);
  // Cluster 2 (hit 145) spans [145-40, 145+10] = [105..155] (51 unique messages, cursors 106..156)
  assert.equal(slice.ranges[1][0].cursor, 106);
  assert.equal(slice.ranges[1].at(-1)?.cursor, 156);
  assert.equal(slice.ranges[1].length, 51);
});

test('buildSnowLumaPageSnapshot redacts OTPs and secrets while respecting maxChars', () => {
  const nowMs = Date.parse('2026-11-28T12:00:00Z');
  const baseSec = Math.floor(nowMs / 1000) - 120;
  const rows: SnowLumaRawEventRow[] = [
    {
      cursor: 1,
      body: JSON.stringify({
        kind: 'group_message',
        groupId: 900001,
        senderUin: '10001',
        senderNick: 'Me',
        time: baseSec,
        elements: [{ type: 'text', text: '验证码' }],
      }),
    },
    {
      cursor: 2,
      body: JSON.stringify({
        kind: 'group_message',
        groupId: 900001,
        senderUin: '10001',
        senderNick: 'Me',
        time: baseSec + 5,
        elements: [{ type: 'text', text: '654321' }],
      }),
    },
    {
      cursor: 3,
      body: JSON.stringify({
        kind: 'group_message',
        groupId: 900001,
        senderUin: '10001',
        senderNick: 'Me',
        time: baseSec + 10,
        elements: [{ type: 'text', text: 'token: secret_abc123456 normal 202611' }],
      }),
    },
  ];
  const result = extractAnchoredChatSlices(rows, {
    ownerUin: '10001',
    nowMs,
    groupNames: new Map([['900001', 'Dev Group']]),
  });
  const snap = buildSnowLumaPageSnapshot({
    deviceId: 'snowluma-test',
    platform: 'linux',
    result,
    capturedAt: nowMs,
    redactionLevel: 'standard',
    timezone: 'UTC',
  });
  assert.equal(snap.appId, 'qq-snowluma');
  assert.ok(!snap.summaryText.includes('654321'));
  assert.ok(!snap.summaryText.includes('secret_abc123456'));
  assert.ok(snap.summaryText.includes('202611'));
  assert.ok(snap.redactedCount >= 2);
  assert.equal(snap.truncated, false);

  const truncated = buildSnowLumaPageSnapshot({
    deviceId: 'snowluma-test',
    platform: 'linux',
    result,
    capturedAt: nowMs,
    maxChars: 40,
    timezone: 'UTC',
  });
  assert.equal(truncated.truncated, true);
  assert.ok(truncated.summaryText.length <= 40);
});

test('SnowLumaCollector reads real temp SQLite DBs, reports idleUnknown when owner silent, and tracks health errors', async (t) => {
  const root = makeTempDir(t);
  const nowSec = Math.floor(Date.now() / 1000);
  setupSnowLumaFixture(root, {
    ownerUin: '10001',
    events: [
      {
        cursor: 10,
        body: {
          kind: 'group_message',
          groupId: 900001,
          senderUin: '20002',
          senderNick: 'Friend',
          time: nowSec - 30,
          elements: [{ type: 'at', targetUin: '10001' }, { type: 'text', text: ' dinner tonight?' }],
        },
      },
    ],
  });

  // Auto-reads ownerUin from native-bridge.json when omitted
  const collector = new SnowLumaCollector({ snowlumaDir: root, timezone: 'UTC' });
  assert.equal(collector.deviceId, 'snowluma-qq-10001');
  const activity = await collector.sampleActivity();
  assert.ok(activity);
  assert.equal(activity.appId, 'qq-snowluma');
  assert.equal(activity.idleMs, null);
  assert.equal(activity.idleUnknown, true);
  assert.equal(activity.meta?.anchoredGroupCount, 1);

  const page = await collector.capturePageText(2000);
  assert.ok(page);
  assert.match(page.summaryText, /Test Group Alpha/);
  assert.match(page.summaryText, /dinner tonight\?/);
  assert.equal(collector.getHealth().length, 0);

  // Error health reporting for missing DB and missing config
  const warns: string[] = [];
  const badCollector = new SnowLumaCollector({
    snowlumaDir: join(root, 'nonexistent'),
    ownerUin: '10001',
    onWarn: (src, m) => warns.push(`${src}:${m}`),
  });
  assert.equal(await badCollector.sampleActivity(), null);
  assert.equal(badCollector.getHealth().length, 1);
  assert.equal(badCollector.getHealth()[0].source, 'snowluma-collector:sqlite');
  assert.ok(warns.some((w) => w.includes('snowluma-collector:sqlite')));

  const unconfigured = new SnowLumaCollector({});
  assert.equal(await unconfigured.sampleActivity(), null);
  assert.equal(unconfigured.getHealth()[0].source, 'snowluma-collector:config');
});

test('syncSnowLumaGroupSubscriptions and rollbackSnowLumaSubscriptions handle dryRun, backup, live sync, and rollback', async (t) => {
  const root = makeTempDir(t);
  const { bridgeConfigPath } = setupSnowLumaFixture(root, {
    ownerUin: '10001',
    token: 'mock-secret-tok',
    port: 5199,
  });

  // Dry run touches nothing and returns only active=1 groups
  const dry = await syncSnowLumaGroupSubscriptions({ snowlumaDir: root, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.backupPath, null);
  assert.equal(dry.activeGroupCount, 2);
  assert.deepEqual(dry.conversations, [
    { kind: 'group', id: 900001 },
    { kind: 'group', id: 900002 },
  ]);

  const calls: Array<{ op: string; auth: string | null; count: number }> = [];
  const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string>;
    const payload = JSON.parse(String(init?.body ?? '{}')) as {
      operation: string;
      input?: { conversations?: Array<{ kind: string; id: number }> };
    };
    calls.push({
      op: payload.operation,
      auth: headers?.authorization ?? null,
      count: payload.input?.conversations?.length ?? 0,
    });
    if (payload.operation === 'subscription.add') {
      const cfg = JSON.parse(readFileSync(bridgeConfigPath, 'utf8'));
      cfg.additionalConversations = payload.input?.conversations ?? [];
      writeFileSync(bridgeConfigPath, JSON.stringify(cfg, null, 2), 'utf8');
      return new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
    }
    if (payload.operation === 'subscription.read') {
      return new Response(JSON.stringify({ result: { count: 2 } }), { status: 200 });
    }
    if (payload.operation === 'subscription.replace') {
      return new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;

  const synced = await syncSnowLumaGroupSubscriptions({
    snowlumaDir: root,
    fetchImpl: mockFetch,
  });
  assert.equal(synced.ok, true);
  assert.equal(synced.dryRun, false);
  assert.ok(synced.backupPath && existsSync(synced.backupPath));
  assert.equal(synced.verifiedCount, 2);
  assert.equal(synced.diskAdditionalCount, 2);
  assert.ok(!JSON.stringify(synced).includes('mock-secret-tok'));
  assert.deepEqual(calls.map((c) => c.op), ['subscription.add', 'subscription.read']);
  assert.equal(calls[0].auth, 'Bearer mock-secret-tok');

  const rolled = await rollbackSnowLumaSubscriptions({
    bridgeConfigPath,
    backupPath: synced.backupPath!,
    fetchImpl: mockFetch,
  });
  assert.equal(rolled.ok, true);
  assert.equal(rolled.liveSynced, true);
  assert.equal(rolled.restoredAdditionalCount, 0);
  const afterCfg = JSON.parse(readFileSync(bridgeConfigPath, 'utf8'));
  assert.deepEqual(afterCfg.additionalConversations, []);
  assert.equal(calls.at(-1)?.op, 'subscription.replace');
});

test('RemotePerceptionAgent and CLI push SnowLuma L1/L2 samples and deduplicate unchanged pages', async (t) => {
  const root = makeTempDir(t);
  const nowSec = Math.floor(Date.now() / 1000);
  setupSnowLumaFixture(root, {
    ownerUin: '10001',
    events: [
      {
        cursor: 1,
        body: {
          kind: 'group_message',
          groupId: 900001,
          senderUin: '10001',
          senderNick: 'Owner',
          time: nowSec - 15,
          elements: [{ type: 'text', text: 'status update' }],
        },
      },
    ],
  });

  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push({ path: req.url!, body: JSON.parse(raw) });
    res.writeHead(200).end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const hubUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const collector = new SnowLumaCollector({ snowlumaDir: root, deviceId: 'qq-remote-1', timezone: 'UTC' });
  const agent = new RemotePerceptionAgent({ hub: hubUrl, token: 'hub-tok', collector, maxTier: 2, retryBaseMs: 1 });
  await agent.pollOnce();
  await agent.pollOnce();
  assert.equal(requests.filter((r) => r.path === '/v1/devices/register').length, 1);
  assert.equal(requests.filter((r) => r.path === '/v1/l1/activity').length, 2);
  assert.equal(requests.filter((r) => r.path === '/v1/l2/page-text').length, 1);

  // CLI --collector snowluma --once
  await agentCliMain([
    '--collector', 'snowluma',
    '--hub', hubUrl,
    '--token', 'hub-tok',
    '--device-id', 'qq-cli-1',
    '--max-tier', '2',
    '--snowluma-dir', root,
    '--owner-uin', '10001',
    '--window-minutes', '30',
    '--before-count', '2',
    '--after-count', '2',
    '--include-private',
    '--once',
  ]);
  assert.ok(requests.some((r) => r.path === '/v1/l2/page-text' && r.body.deviceId === 'qq-cli-1'));
});

test('CheckinWorld wires opt-in SnowLuma collector locally with L1/L2, hot tier upgrade, diagnostics, and clean stop', async (t) => {
  const dataDir = makeTempDir(t);
  const snowlumaDir = makeTempDir(t);
  const nowSec = Math.floor(Date.now() / 1000);
  setupSnowLumaFixture(snowlumaDir, {
    ownerUin: '10001',
    events: [
      {
        cursor: 1,
        body: {
          kind: 'group_message',
          groupId: 900001,
          senderUin: '10001',
          senderNick: 'Owner',
          time: nowSec - 10,
          elements: [{ type: 'text', text: 'working on v2 collector' }],
        },
      },
    ],
  });

  // Default-off: never polls or registers SnowLuma device
  const defaultWorld = new CheckinWorld({
    dataDir,
    timezone: 'UTC',
    cfg: { ...CHECKIN_DEFAULTS, privacyAppDenylist: [], tier4CameraUrls: [] },
  });
  assert.equal(await defaultWorld.pollSnowLumaOnce(), false);
  assert.equal((await defaultWorld.getPerceptionBridge().status()).devices.length, 0);

  // Enabled without snowlumaDir surfaces clear blocking reason in diagnostics
  const misconfigured = new CheckinWorld({
    dataDir: makeTempDir(t),
    timezone: 'UTC',
    cfg: {
      ...CHECKIN_DEFAULTS,
      privacyAppDenylist: [],
      tier4CameraUrls: [],
      snowlumaPerceptionEnabled: true,
      snowlumaDir: '',
    },
  });
  const misDiag = (await misconfigured.getPerceptionBridge().status()).diagnostics;
  assert.equal(misDiag?.snowlumaPerceptionEnabled, true);
  assert.ok(misDiag?.blockingReasons.some((r) => r.includes('snowlumaDir')));

  // Enabled at L1 -> registers device + L1 activity, blocks L2 pageText -> upgrade to L2 -> surfaces L2 context
  const world = new CheckinWorld({
    dataDir: makeTempDir(t),
    timezone: 'UTC',
    cfg: {
      ...CHECKIN_DEFAULTS,
      privacyAppDenylist: [],
      tier4CameraUrls: [],
      perceptionTier: 1,
      snowlumaPerceptionEnabled: true,
      snowlumaDir,
      snowlumaPollSeconds: 60,
    },
  });
  assert.equal(await world.pollSnowLumaOnce(), true);
  const l1Status = await world.getPerceptionBridge().status();
  assert.equal(l1Status.devices.length, 1);
  assert.equal(l1Status.devices[0].device.deviceId, 'snowluma-qq-10001');
  assert.equal((await world.getPerceptionBridge().pageText('snowluma-qq-10001')).length, 0);

  await world.getPerceptionBridge().setTier(2);
  assert.equal(await world.pollSnowLumaOnce(), true);
  const pages = await world.getPerceptionBridge().pageText('snowluma-qq-10001');
  assert.equal(pages.length, 1);
  assert.match(pages[0].summaryText, /working on v2 collector/);
  const ctx = await world.getPerceptionBridge().context('test');
  assert.match(ctx, /working on v2 collector/);

  // Lifecycle start() + stop() cleanly manages SnowLuma polling timer on any platform
  const fakeHost = {
    log: { info: () => {}, warn: () => {}, error: () => {} },
    store: { latestCursor: () => 0, range: () => [] },
    pushEvent: async () => {},
  };
  await world.start(fakeHost as never);
  await world.stop();
});
