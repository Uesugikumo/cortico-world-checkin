import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PERCEPTION_V2_DEFAULTS, perceptionConfigGroups } from '../src/perception/config-ext.ts';
import { CheckinV2Bridge, formatPerceptionEvent } from '../src/perception/integration-bridge.ts';
import { createPerceptionTools } from '../src/perception/tools-ext.ts';
import type { PerceptionTier, PresenceSnapshot, PageTextSnapshot } from '../src/perception/types.ts';
import type { PerceptionBridgeAdapter } from '../src/perception/integration-bridge.ts';
const page: PageTextSnapshot = { id: 'p', deviceId: 'phone', platform: 'android', capturedAt: 1, appId: 'reader', pageTitle: 'Book', summaryText: 'clean text', highlights: [], blocks: [], contentHash: 'hash', redactedCount: 1, truncated: false };
function fixture() {
 let tier: PerceptionTier = 1;
 const snapshot = (): PresenceSnapshot => ({ at: 1, state: 'active', globalMaxTier: tier, activeDeviceId: 'phone', activeDeviceName: '手机', locationHint: null, globalIdleMs: 0, devices: [{ device: { deviceId: 'phone', name: '手机', platform: 'android', capabilities: ['presence', 'page_text'], maxTier: 4, lastSeenAt: 1, online: true }, state: 'active', effectiveTier: tier, lastActivity: null, effectiveIdleMs: 0, streakMinutes: 1, cadence1h: null, latestPageText: page, latestScreenAt: null }], topAppsToday: [], recentTransitions: [], summary: '正在使用设备' });
 const adapter: PerceptionBridgeAdapter = { status: snapshot, setTier: value => { tier = value; }, externalStatus: () => [{ id: 'asr', kind: 'audio', available: false }], context: reason => ({ generatedAt: 1, timezone: 'UTC', triggerReason: reason, effectiveMaxTier: tier, presence: snapshot(), pageTexts: [page], selectedFrames: [], externalAudio: null, externalCameras: [], promptText: '整理后的上下文' }) };
 return { bridge: new CheckinV2Bridge(adapter), snapshot, adapter };
}
test('defaults and localized configuration', () => {
 assert.equal(PERCEPTION_V2_DEFAULTS.perceptionTier, 1); assert.equal(PERCEPTION_V2_DEFAULTS.mobilePerceptionEnabled, true); assert.equal(PERCEPTION_V2_DEFAULTS.mobilePageTextMaxChars, 4000); assert.equal(PERCEPTION_V2_DEFAULTS.desktopPageTextMaxChars, 6000); assert.equal(PERCEPTION_V2_DEFAULTS.desktopPageTextEnabled, false); assert.equal(PERCEPTION_V2_DEFAULTS.desktopScreenCaptureEnabled, false); assert.equal(PERCEPTION_V2_DEFAULTS.tier4ExternalEnabled, false);
 for (const language of ['zh', 'en'] as const) { const g = perceptionConfigGroups(language)[0]; assert.equal(g.owner, 'world:checkin'); for (const key of Object.keys(PERCEPTION_V2_DEFAULTS)) assert.ok(g.schema.properties[`worlds.checkin.${key}`], key); }
 assert.notEqual(perceptionConfigGroups('zh')[0].schema.title, perceptionConfigGroups('en')[0].schema.title);
});
test('RPC validates tier and filters page text', async () => {
 const { bridge } = fixture(); assert.equal((await bridge.status()).devices[0].latestPageText, null); assert.deepEqual(await bridge.invoke('pageText'), []); assert.deepEqual(await bridge.invoke('usage'), { apps: [], cadence: [{ deviceId: 'phone', cadence: null }] }); assert.equal((await bridge.externalStatus())[0].available, false);
 for (const bad of [0, 5, 1.5, '2', null]) await assert.rejects(bridge.invoke('setTier', [{ tier: bad }]));
 assert.equal((await bridge.invoke('setTier', [{ tier: 2 }]) as PresenceSnapshot).globalMaxTier, 2); assert.deepEqual(await bridge.pageText('phone'), [page]); assert.deepEqual(await bridge.pageText('other'), []); await bridge.setTier(1); assert.deepEqual(await bridge.pageText(), []); await assert.rejects(bridge.invoke('bogus'), /unknown perception method/);
});
test('context and event formatting use safe fallback on stale policy', async () => {
 const { bridge, snapshot, adapter } = fixture(); assert.match(formatPerceptionEvent(snapshot()), /手机/); assert.match(await bridge.context(), /正在使用设备/); await bridge.setTier(2); assert.equal(await bridge.context('test'), '整理后的上下文'); const original = adapter.context; adapter.context = async reason => ({ ...await original(reason), effectiveMaxTier: 4, promptText: 'secret stale' }); assert.doesNotMatch(await bridge.context(), /secret stale/);
});
test('all four Cortico tool handlers', async () => {
 const { bridge } = fixture(); const tools = createPerceptionTools(bridge); assert.deepEqual(tools.map(t => t.name), ['perception_status', 'perception_page_text', 'perception_set_tier', 'perception_context']);
 const invoke = async (name: string, args: Record<string, unknown> = {}) => tools.find(t => t.name === name)!.handler(args as never, {} as never);
 assert.match(String(await invoke('perception_status')), /globalMaxTier/); assert.equal(await invoke('perception_page_text'), '[]'); await invoke('perception_set_tier', { tier: 2 }); assert.match(String(await invoke('perception_page_text', { deviceId: 'phone' })), /clean text/); assert.equal(await invoke('perception_context'), '整理后的上下文'); await assert.rejects(invoke('perception_set_tier', { tier: 9 }));
});
test('browser module parses and exports the perception panel', async () => { const module = await import('../dist/webui-v2.js'); assert.equal(typeof module.default.panels.perception.mount, 'function'); });

test('device policy, offline state and L1 context prevent higher-tier reads', async () => {
 const { adapter, snapshot } = fixture(); let calls = 0;
 const originalContext = adapter.context;
 adapter.context = reason => { calls++; return originalContext(reason); };
 const bridge = new CheckinV2Bridge(adapter);
 await bridge.context(); assert.equal(calls, 0);
 await bridge.setTier(2);
 const originalStatus = snapshot;
 adapter.status = () => { const s = originalStatus(); s.devices[0].effectiveTier = 1; return s; };
 assert.deepEqual(await bridge.pageText(), []); await bridge.context(); assert.equal(calls, 0);
 adapter.status = () => { const s = originalStatus(); s.devices[0].device.online = false; return s; };
 assert.deepEqual(await bridge.pageText(), []);
});
