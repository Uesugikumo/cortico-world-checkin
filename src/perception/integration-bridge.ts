import type { PerceptionTier, PresenceSnapshot, PerceptionContextPacket, PageTextSnapshot, AppUsageEntry } from './types.ts';

type MaybePromise<T> = T | Promise<T>;
export interface ExternalSlotStatus {
  id: string;
  kind: string;
  available: boolean;
  detail?: string;
  lastSuccessAt?: number | null;
  lastErrorAt?: number | null;
  lastError?: string | null;
  consecutiveErrors?: number;
}
/** Adapt these methods to the merged hub, context builder and registry. */
export interface PerceptionBridgeAdapter {
  status(): MaybePromise<PresenceSnapshot>;
  setTier(tier: PerceptionTier): MaybePromise<void>;
  context(reason: string): MaybePromise<PerceptionContextPacket>;
  externalStatus(): MaybePromise<ExternalSlotStatus[]>;
  setOption?(patch: Record<string, unknown>): MaybePromise<void>;
}

function tierValue(value: unknown): PerceptionTier {
  if (value !== 1 && value !== 2 && value !== 3 && value !== 4) throw new Error('perception tier must be an integer from 1 to 4');
  return value;
}

/** Status is safe to expose at L1: do not leak nested page text. */
function safeStatus(status: PresenceSnapshot): PresenceSnapshot {
  return { ...status, devices: status.devices.map(device => ({ ...device, latestPageText: null })) };
}

function hasAnyHigherTierDevice(status: PresenceSnapshot): boolean {
  return status.devices.some(d => d.device.online && d.effectiveTier >= 2);
}

function hasRevokedPacketContent(packet: PerceptionContextPacket, current: PresenceSnapshot): boolean {
  const byId = new Map(current.devices.map(d => [d.device.deviceId, d]));
  const revoked = (deviceId: string, requiredTier: PerceptionTier): boolean => {
    const d = byId.get(deviceId);
    return !d || !d.device.online || d.effectiveTier < requiredTier;
  };
  return (
    packet.pageTexts.some(p => revoked(p.deviceId, 2)) ||
    packet.selectedFrames.some(f => revoked(f.deviceId, 3)) ||
    (packet.externalAudio?.utterances.some(u => revoked(u.deviceId, 4)) ?? false) ||
    packet.externalCameras.some(c => revoked(c.deviceId, 4))
  );
}

export class CheckinV2Bridge {
  private adapter: PerceptionBridgeAdapter;
  constructor(adapter: PerceptionBridgeAdapter) { this.adapter = adapter; }
  async status(): Promise<PresenceSnapshot> { return safeStatus(await this.adapter.status()); }
  async setTier(tier: unknown): Promise<PresenceSnapshot> {
    await this.adapter.setTier(tierValue(tier));
    return this.status();
  }
  async setOption(patch: Record<string, unknown>): Promise<PresenceSnapshot> {
    if (!this.adapter.setOption) throw new Error('setOption is not supported');
    await this.adapter.setOption(patch);
    return this.status();
  }
  async usage(): Promise<{ apps: AppUsageEntry[]; cadence: Array<{ deviceId: string; cadence: PresenceSnapshot['devices'][number]['cadence1h'] }> }> {
    const s = await this.adapter.status();
    return { apps: s.topAppsToday, cadence: s.devices.map(d => ({ deviceId: d.device.deviceId, cadence: d.cadence1h })) };
  }
  async pageText(deviceId?: string): Promise<PageTextSnapshot[]> {
    const s = await this.adapter.status();
    if (s.globalMaxTier < 2) return [];
    return s.devices.filter(d => d.device.online && d.effectiveTier >= 2 && (!deviceId || d.device.deviceId === deviceId))
      .flatMap(d => d.latestPageText && d.latestPageText.deviceId === d.device.deviceId ? [d.latestPageText] : []);
  }
  async externalStatus(): Promise<ExternalSlotStatus[]> { return this.adapter.externalStatus(); }
  async context(reason = 'manual'): Promise<string> {
    // Per-device filtering lives in Hub; only skip higher-tier build if global tier is L1
    // or no online device is authorized for L2+. Offline or L1 devices only affect themselves.
    const before = await this.adapter.status();
    if (before.globalMaxTier < 2 || !hasAnyHigherTierDevice(before)) return formatPerceptionEvent(before);
    const packet = await this.adapter.context(reason);
    // Recheck global tier and per-device revocation after building to avoid stale data.
    const current = await this.adapter.status();
    if (current.globalMaxTier < 2 || packet.effectiveMaxTier !== current.globalMaxTier || !hasAnyHigherTierDevice(current)) {
      return formatPerceptionEvent(current);
    }
    if (hasRevokedPacketContent(packet, current)) {
      // One rebuild attempt against the updated per-device state; fall back to L1 if still inconsistent.
      const rebuilt = await this.adapter.context(reason);
      const after = await this.adapter.status();
      if (after.globalMaxTier < 2 || rebuilt.effectiveMaxTier !== after.globalMaxTier || hasRevokedPacketContent(rebuilt, after)) {
        return formatPerceptionEvent(after);
      }
      return rebuilt.promptText || formatPerceptionEvent(after);
    }
    return packet.promptText || formatPerceptionEvent(current);
  }
  async invoke(method: string, args: unknown[] = []): Promise<unknown> {
    const input = args[0] && typeof args[0] === 'object' ? args[0] as Record<string, unknown> : {};
    switch (method) {
      case 'status': return this.status();
      case 'setTier': return this.setTier(input.tier);
      case 'setOption': return this.setOption(input);
      case 'usage': return this.usage();
      case 'pageText': return this.pageText(typeof input.deviceId === 'string' ? input.deviceId : undefined);
      case 'externalStatus': return this.externalStatus();
      default: throw new Error(`unknown perception method: ${method}`);
    }
  }
}

/** First-person event text; the World decides when to emit and whether to speak. */
export function formatPerceptionEvent(snapshot: PresenceSnapshot): string {
  const device = snapshot.activeDeviceName ? `，现在主要在 ${snapshot.activeDeviceName}` : '';
  return `我看了一眼设备状态：${snapshot.summary || snapshot.state}${device}。要不要接话，由你决定。`;
}

