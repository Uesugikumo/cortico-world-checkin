import type { AudioUtterance, CameraFrame, DeviceActivitySample, DeviceInfo, DeviceStateSummary, PageTextSnapshot, PerceptionTier, PresenceSnapshot, PresenceState, PresenceTransition, ScreenFrame } from './types.ts';
import { PerceptionPolicy, type AppPrivacyInput } from './policy.ts';
import { UsageTracker } from './usage-tracker.ts';

export interface HubOptions { policy?: PerceptionPolicy; usage?: UsageTracker; offlineAfterMs?: number; bufferSize?: number }
export class PerceptionHub {
  readonly policy: PerceptionPolicy;
  readonly usage: UsageTracker;
  readonly offlineAfterMs: number;
  readonly bufferSize: number;
  private devices = new Map<string, DeviceInfo>();
  private activities = new Map<string, DeviceActivitySample[]>();
  private pages = new Map<string, PageTextSnapshot[]>();
  private frames = new Map<string, ScreenFrame[]>();
  private audio = new Map<string, AudioUtterance[]>();
  private cameras = new Map<string, CameraFrame[]>();
  private transitions: PresenceTransition[] = [];
  private previous: { state: PresenceState; id: string | null } = { state: 'offline', id: null };
  constructor(options: HubOptions = {}) { this.policy = options.policy ?? new PerceptionPolicy(); this.usage = options.usage ?? new UsageTracker(); this.offlineAfterMs = options.offlineAfterMs ?? 120000; this.bufferSize = Math.max(1, options.bufferSize ?? 50); }
  registerDevice(device: DeviceInfo): void { if (!device.deviceId || !device.name || !device.platform || !Array.isArray(device.capabilities) || ![1,2,3,4].includes(device.maxTier) || !Number.isFinite(device.lastSeenAt)) throw new Error('Invalid device'); this.devices.set(device.deviceId, { ...device, capabilities: [...device.capabilities] }); }
  private add<T>(map: Map<string, T[]>, id: string, item: T): void { const list = map.get(id) ?? []; list.push(item); if (list.length > this.bufferSize) list.shift(); map.set(id, list); }
  private device(id: string): DeviceInfo { const d = this.devices.get(id); if (!d) throw new Error('Unknown device'); return d; }
  ingestActivity(sample: DeviceActivitySample): void {
    const d = this.device(sample.deviceId);
    const validIdle = sample.idleUnknown === true
      ? (sample.idleMs === null || sample.idleMs === undefined)
      : (typeof sample.idleMs === 'number' && Number.isFinite(sample.idleMs) && sample.idleMs >= 0);
    if (!validIdle || typeof sample.appId !== 'string' || typeof sample.title !== 'string') throw new Error('Invalid activity');
    this.usage.ingest(sample); this.add(this.activities, sample.deviceId, { ...sample }); d.lastSeenAt = Math.max(d.lastSeenAt, sample.at); d.online = true; this.getPresenceSnapshot(sample.at);
  }
  private allow(id: string, tier: PerceptionTier, at: number, ctx?: AppPrivacyInput): boolean {
    const d = this.device(id), latest = this.activities.get(id)?.at(-1);
    const privacy: AppPrivacyInput = {
      appIds: [...(ctx?.appIds ?? []), latest?.appId],
      titles: [...(ctx?.titles ?? []), latest?.title],
      routes: ctx?.routes ?? [],
    };
    return this.policy.allows(d, tier, at, privacy);
  }
  ingestPageText(page: PageTextSnapshot): boolean { if (!Number.isFinite(page.capturedAt) || typeof page.appId !== 'string' || !Array.isArray(page.highlights) || !Array.isArray(page.blocks)) throw new Error('Invalid page text'); if (!this.allow(page.deviceId, 2, page.capturedAt, { appIds: [page.appId], titles: [page.pageTitle], routes: [page.routeHint] })) return false; this.add(this.pages, page.deviceId, page); return true; }
  ingestScreenFrame(frame: ScreenFrame): boolean { if (!Number.isFinite(frame.capturedAt) || (!frame.bytes && !frame.blobHandle)) throw new Error('Invalid screen frame'); if (!this.allow(frame.deviceId, 3, frame.capturedAt, { appIds: [frame.appId], titles: [frame.title] })) return false; this.add(this.frames, frame.deviceId, frame); return true; }
  ingestAudio(utterance: AudioUtterance): boolean { if (!Number.isFinite(utterance.endedAt)) throw new Error('Invalid audio'); if (!this.allow(utterance.deviceId, 4, utterance.endedAt)) return false; this.add(this.audio, utterance.deviceId, utterance); return true; }
  ingestCamera(frame: CameraFrame): boolean { if (!Number.isFinite(frame.capturedAt)) throw new Error('Invalid camera frame'); if (!this.allow(frame.deviceId, 4, frame.capturedAt)) return false; this.add(this.cameras, frame.deviceId, frame); return true; }
  private currentCapture(id: string, capturedAt: number, now: number): boolean {
    const list = this.activities.get(id) ?? [], latest = list.at(-1);
    if (!latest || latest.screenOn === false || latest.locked || capturedAt > now) return false;
    let start = latest.at;
    for (let i = list.length - 2; i >= 0; i--) { const a = list[i]; if (a.appId !== latest.appId || a.screenOn === false || a.locked) break; start = a.at; }
    return capturedAt >= start;
  }
  getPageTexts(now = Date.now()): PageTextSnapshot[] { return [...this.pages].flatMap(([id, list]) => { const d = this.device(id), a = this.activities.get(id)?.at(-1), p = list.at(-1); return p && this.currentCapture(id, p.capturedAt, now) && d.online && now >= d.lastSeenAt && now - d.lastSeenAt <= this.offlineAfterMs && this.policy.resolveEffectiveTier(d) >= 2 && !this.policy.isQuietHour(now) && !this.policy.isAppDenied({ appIds: [a?.appId, p.appId], titles: [a?.title, p.pageTitle], routes: [p.routeHint] }) && a?.appId === p.appId ? [p] : []; }); }
  getFrames(now = Date.now()): ScreenFrame[] { return [...this.frames].flatMap(([id, list]) => { const d = this.device(id), a = this.activities.get(id)?.at(-1), f = list.at(-1); return f && this.currentCapture(id, f.capturedAt, now) && d.online && now >= d.lastSeenAt && now - d.lastSeenAt <= this.offlineAfterMs && this.policy.resolveEffectiveTier(d) >= 3 && !this.policy.isQuietHour(now) && !this.policy.isAppDenied({ appIds: [a?.appId, f.appId], titles: [a?.title, f.title] }) && (!f.appId || a?.appId === f.appId) ? [f] : []; }); }
  getAudio(now = Date.now()): AudioUtterance[] { return [...this.audio].flatMap(([id, list]) => this.visibleExternal(id, now) ? list : []); }
  getCameras(now = Date.now()): CameraFrame[] { return [...this.cameras].flatMap(([id, list]) => this.visibleExternal(id, now) ? list : []); }
  private visibleExternal(id: string, now: number): boolean { const d = this.device(id), a = this.activities.get(id)?.at(-1); return d.online && now >= d.lastSeenAt && now - d.lastSeenAt <= this.offlineAfterMs && this.policy.resolveEffectiveTier(d) >= 4 && !this.policy.isQuietHour(now) && !this.policy.isAppDenied({ appIds: [a?.appId], titles: [a?.title] }); }
  private deviceBlockingReasons(d: DeviceInfo, a: DeviceActivitySample | null, online: boolean, effectiveTier: PerceptionTier, now: number): string[] {
    const reasons: string[] = [];
    const globalMax = this.policy.globalMaxTier;
    if (!online) reasons.push('device offline');
    if (a?.screenOn === false) reasons.push('screen off');
    if (a?.locked) reasons.push('screen locked');
    if (a?.idleUnknown) reasons.push('idle time unknown (platform idle probe unavailable)');
    if (globalMax >= 2) {
      if (d.maxTier < globalMax) reasons.push(`device maxTier is L${d.maxTier} (< global L${globalMax})`);
      const override = this.policy.config.deviceTierOverrides?.[d.deviceId];
      if (override !== undefined && override < globalMax) reasons.push(`device tier override caps at L${override}`);
      if (!d.capabilities.includes('page_text')) reasons.push('device does not advertise page_text capability');
      if (globalMax >= 3 && !d.capabilities.includes('screen_image')) reasons.push('device does not advertise screen_image capability');
      if (this.policy.isQuietHour(now)) reasons.push('perception quiet hours active');
      if (a && this.policy.isAppDenied({ appIds: [a.appId], titles: [a.title] })) reasons.push(`foreground app "${a.appId || a.title}" is denied by privacy policy`);
    }
    return reasons;
  }
  getPresenceSnapshot(now = Date.now()): PresenceSnapshot {
    const devices: DeviceStateSummary[] = [...this.devices.values()].map(d => {
      const a = this.activities.get(d.deviceId)?.at(-1) ?? null, online = d.online && now >= d.lastSeenAt && now - d.lastSeenAt <= this.offlineAfterMs;
      const idleKnown = !!a && !a.idleUnknown && typeof a.idleMs === 'number' && Number.isFinite(a.idleMs);
      const idle = idleKnown ? Math.max(0, (a!.idleMs as number) + Math.max(0, now - a!.at)) : null;
      const state: PresenceState = !online ? 'offline' : !a || a.screenOn === false || a.locked ? 'away' : a.media && (idle === null || idle < 1800000) ? 'watching' : idle === null ? 'idle' : idle < 300000 ? 'active' : 'idle';
      const effectiveTier = this.policy.resolveEffectiveTier(d);
      const blockingReasons = this.deviceBlockingReasons(d, a, online, effectiveTier, now);
      return { device: { ...d, online }, state, effectiveTier, lastActivity: a, effectiveIdleMs: idle, streakMinutes: a ? Math.max(0, now - a.at) / 60000 : 0, cadence1h: a ? this.usage.getCadence(d.deviceId, 60, now) : null, latestPageText: null, latestScreenAt: null, ...(blockingReasons.length ? { blockingReasons } : {}) };
    });
    const rank: Record<PresenceState, number> = { active: 0, watching: 1, idle: 2, away: 3, offline: 4 };
    const ranked = devices.filter(d => d.state !== 'offline').sort((a,b) => rank[a.state] - rank[b.state] || (a.effectiveIdleMs ?? Number.MAX_SAFE_INTEGER) - (b.effectiveIdleMs ?? Number.MAX_SAFE_INTEGER) || (b.lastActivity?.at ?? 0) - (a.lastActivity?.at ?? 0));
    const chosen = ranked[0], state = chosen?.state ?? 'offline', id = chosen?.device.deviceId ?? null;
    if (state !== this.previous.state || id !== this.previous.id) { this.transitions.push({ at: now, fromState: this.previous.state, toState: state, activeDeviceId: id, reason: id !== this.previous.id ? 'active device changed' : 'presence changed' }); if (this.transitions.length > this.bufferSize) this.transitions.shift(); this.previous = { state, id }; }
    const pages = this.getPageTexts(now), frames = this.getFrames(now);
    for (const d of devices) { d.latestPageText = pages.find(p => p.deviceId === d.device.deviceId) ?? null; d.latestScreenAt = frames.find(f => f.deviceId === d.device.deviceId)?.capturedAt ?? null; }
    return { at: now, state, globalMaxTier: this.policy.globalMaxTier, activeDeviceId: id, activeDeviceName: chosen?.device.name ?? null, locationHint: chosen?.lastActivity?.locationHint ?? chosen?.device.locationHint ?? null, globalIdleMs: chosen?.effectiveIdleMs ?? null, devices, topAppsToday: devices.flatMap(d => this.usage.getUsage(d.device.deviceId, 'daily', now)).sort((a,b) => b.activeMs - a.activeMs), recentTransitions: [...this.transitions], summary: chosen ? `${chosen.device.name}: ${state}` : 'All devices offline' };
  }
}
