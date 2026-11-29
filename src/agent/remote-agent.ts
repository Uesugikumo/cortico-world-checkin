import { createHash } from 'node:crypto';
import type { ProgressiveCollector, DeviceInfo, PerceptionTier } from '../perception/types.ts';

export interface RemoteAgentOptions { hub: string; token: string; collector: ProgressiveCollector; maxTier: 1 | 2 | 3; location?: string; pollIntervalMs?: number; retryBaseMs?: number; maxAttempts?: number; }
export class RemotePerceptionAgent {
  private options: RemoteAgentOptions; private registered = false; private pageHash: string | null = null; private frameHash: string | null = null; private stopped = false;
  constructor(options: RemoteAgentOptions) { if (![1, 2, 3].includes(options.maxTier)) throw new Error('maxTier must be 1, 2, or 3'); this.options = options; }
  private async post(path: string, body: unknown): Promise<void> {
    const attempts = Math.max(1, Math.floor(this.options.maxAttempts ?? 4)); let last: unknown;
    for (let i = 0; i < attempts; i++) {
      try { const response = await fetch(new URL(path, this.options.hub), { method: 'POST', headers: { authorization: `Bearer ${this.options.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) }); if (response.ok) return; last = new Error(`Hub returned ${response.status} for ${path}`); if (response.status < 500 && response.status !== 429) throw last; } catch (error) { last = error; if (error instanceof Error && /^Hub returned 4(?!29)/.test(error.message)) throw error; }
      if (i + 1 < attempts) await new Promise(resolve => setTimeout(resolve, Math.min(30000, (this.options.retryBaseMs ?? 500) * 2 ** i)));
    }
    throw last;
  }
  async register(): Promise<void> {
    const c = this.options.collector; const tier = this.options.maxTier;
    const info: DeviceInfo = { deviceId: c.deviceId, name: c.deviceName, platform: c.platform, capabilities: ['presence', 'app_usage', ...(tier >= 2 && c.capturePageText ? ['page_text' as const] : []), ...(tier >= 3 && c.captureScreen ? ['screen_image' as const] : [])], maxTier: tier as PerceptionTier, ...(this.options.location ? { locationHint: this.options.location } : {}), agentVersion: '2', lastSeenAt: Date.now(), online: true };
    await this.post('/v1/devices/register', info); this.registered = true;
  }
  async pollOnce(): Promise<void> {
    if (!this.registered) await this.register();
    const c = this.options.collector; const activity = await c.sampleActivity();
    if (activity) await this.post('/v1/l1/activity', { ...activity, ...(this.options.location ? { locationHint: this.options.location } : {}) });
    if (activity?.locked || activity?.screenOn === false) {
      this.pageHash = null;
      this.frameHash = null;
      return;
    }
    if (this.options.maxTier >= 2 && c.capturePageText) { const page = await c.capturePageText(); if (page && page.contentHash !== this.pageHash) { await this.post('/v1/l2/page-text', page); this.pageHash = page.contentHash; } }
    if (this.options.maxTier >= 3 && c.captureScreen) {
      const fingerprint = c.capturePrint ? await c.capturePrint() : null;
      const fingerprintHash = fingerprint?.length ? createHash('sha256').update(fingerprint).digest('hex') : null;
      if (fingerprintHash && fingerprintHash === this.frameHash) return;
      const frame = await c.captureScreen(); if (frame) { const hash = fingerprintHash ?? (frame.bytes ? createHash('sha256').update(frame.bytes).digest('hex') : null); if (!hash || hash !== this.frameHash) { const { bytes, ...metadata } = frame; await this.post('/v1/l3/screen-frame', { ...metadata, ...(bytes ? { base64: Buffer.from(bytes).toString('base64') } : {}) }); this.frameHash = hash; } }
    }
  }
  stop(): void { this.stopped = true; }
  async run(): Promise<void> { this.stopped = false; while (!this.stopped) { try { await this.pollOnce(); } catch (error) { console.error('Perception agent poll failed:', error); } if (!this.stopped) await new Promise(resolve => setTimeout(resolve, this.options.pollIntervalMs ?? 10000)); } }
}
