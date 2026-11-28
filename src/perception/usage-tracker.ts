import type { AppUsageEntry, DeviceActivitySample, ScreenCadenceStats } from './types.ts';

interface Segment { sample: DeviceActivitySample; start: number; end: number; activeStart: number; session: boolean; switched: boolean; unlocks: number }
export interface UsageTrackerOptions { maxSampleGapMs?: number; idleThresholdMs?: number; mediaIdleThresholdMs?: number }
export class UsageTracker {
  private samples = new Map<string, DeviceActivitySample[]>();
  readonly options: Required<UsageTrackerOptions>;
  constructor(options: UsageTrackerOptions = {}) { this.options = { maxSampleGapMs: options.maxSampleGapMs ?? 120000, idleThresholdMs: options.idleThresholdMs ?? 300000, mediaIdleThresholdMs: options.mediaIdleThresholdMs ?? 1800000 }; }
  ingest(sample: DeviceActivitySample): void {
    if (!Number.isFinite(sample.at) || !sample.deviceId) throw new Error('Invalid activity sample');
    const list = this.samples.get(sample.deviceId) ?? [];
    if (list.length && sample.at <= list[list.length - 1].at) throw new Error('Activity samples must be chronological');
    list.push({ ...sample });
    // Retain one prior sample to reconstruct an interval at the rolling cutoff.
    const cutoff = sample.at - 2 * 86400000;
    while (list.length > 1 && list[1].at < cutoff) list.shift();
    this.samples.set(sample.deviceId, list);
  }
  private segments(deviceId: string, start: number, end: number): Segment[] {
    const list = this.samples.get(deviceId) ?? [], out: Segment[] = [];
    for (let i = 0; i < list.length; i++) {
      const s = list[i], prev = list[i - 1], next = list[i + 1];
      if (s.at > end) break;
      const stop = Math.min(next?.at ?? end, s.at + this.options.maxSampleGapMs, end);
      const begin = Math.max(s.at, start);
      if (stop <= begin) continue;
      const on = s.screenOn !== false && !s.locked;
      const idleKnown = !s.idleUnknown && typeof s.idleMs === 'number' && Number.isFinite(s.idleMs) && s.idleMs >= 0;
      const threshold = s.media ? this.options.mediaIdleThresholdMs : this.options.idleThresholdMs;
      const activeEnd = on && idleKnown ? Math.min(stop, s.at + Math.max(0, threshold - Math.max(0, s.idleMs as number))) : begin;
      // Store active endpoint in activeStart; the active interval begins at segment start.
      out.push({ sample: s, start: begin, end: stop, activeStart: Math.max(begin, activeEnd), session: !prev || prev.appId !== s.appId || prev.screenOn === false || !!prev.locked || s.at - prev.at > this.options.maxSampleGapMs, switched: !!prev && prev.appId !== s.appId && prev.screenOn !== false && !prev.locked && on, unlocks: Math.max(0, s.unlockDelta ?? 0) });
    }
    return out;
  }
  getUsage(deviceId: string, window: '10m' | '1h' | 'daily' | number = 'daily', now = Date.now()): AppUsageEntry[] {
    const start = window === 'daily' ? new Date(new Date(now).getFullYear(), new Date(now).getMonth(), new Date(now).getDate()).getTime() : now - (typeof window === 'number' ? window * 60000 : window === '10m' ? 600000 : 3600000);
    const entries = new Map<string, AppUsageEntry>();
    for (const seg of this.segments(deviceId, start, now)) {
      const s = seg.sample, duration = seg.activeStart - seg.start;
      if (!duration) continue;
      let e = entries.get(s.appId);
      if (!e) { e = { appId: s.appId, appLabel: s.appLabel || s.appId, deviceId, activeMs: 0, sessionCount: 0, firstSeenAt: seg.start, lastSeenAt: seg.end }; entries.set(s.appId, e); }
      e.activeMs += duration; if (seg.session || e.sessionCount === 0) e.sessionCount++; e.lastSeenAt = seg.end; e.lastTitle = s.title;
    }
    return [...entries.values()].sort((a, b) => b.activeMs - a.activeMs);
  }
  getCadence(deviceId: string, windowMinutes = 60, now = Date.now()): ScreenCadenceStats {
    const segs = this.segments(deviceId, now - windowMinutes * 60000, now);
    let screenOnMs = 0, activeMs = 0, unlockCount = 0, appSwitchCount = 0, dwell = 0, longestFocusMs = 0, sessions = 0;
    for (const x of segs) {
      const on = x.sample.screenOn !== false && !x.sample.locked;
      if (x.sample.screenOn !== false) screenOnMs += x.end - x.start;
      const active = x.activeStart - x.start; activeMs += active;
      if (x.sample.at >= now - windowMinutes * 60000) { unlockCount += x.unlocks; if (x.switched) appSwitchCount++; }
      if (x.session || !active) { longestFocusMs = Math.max(longestFocusMs, dwell); dwell = 0; }
      if (active) { if (!dwell) sessions++; dwell += active; if (active < x.end - x.start) { longestFocusMs = Math.max(longestFocusMs, dwell); dwell = 0; } }
    }
    longestFocusMs = Math.max(longestFocusMs, dwell);
    const switchesPerHour = windowMinutes > 0 ? appSwitchCount * 60 / windowMinutes : 0, avgDwellMs = sessions ? activeMs / sessions : 0;
    const rhythm = activeMs < 60000 ? 'inactive' : longestFocusMs >= 25 * 60000 && switchesPerHour < 6 ? 'deep_focus' : switchesPerHour >= 20 ? 'frequent_switching' : avgDwellMs < 60000 ? 'brief_glances' : 'steady';
    return { deviceId, windowMinutes, screenOnMs, activeMs, unlockCount, appSwitchCount, switchesPerHour, avgDwellMs, longestFocusMs, rhythm };
  }
  toJSON(): { options: UsageTrackerOptions; samples: Record<string, DeviceActivitySample[]> } { return { options: this.options, samples: Object.fromEntries(this.samples) }; }
  static fromJSON(data: { options?: UsageTrackerOptions; samples: Record<string, DeviceActivitySample[]> }): UsageTracker { const tracker = new UsageTracker(data.options); for (const list of Object.values(data.samples)) for (const sample of list) tracker.ingest(sample); return tracker; }
}
