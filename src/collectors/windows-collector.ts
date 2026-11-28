import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { captureScreen as shot, capturePrint as print } from '../shot.ts';
import { hasOtpKeyword, redactSensitiveText } from '../mobile/text-organizer.ts';
import type { ProgressiveCollector, DeviceActivitySample, PageTextSnapshot, PageTextBlock, ScreenFrame, DevicePlatform, RedactionLevel } from '../perception/types.ts';

export type CommandRunner = (command: string, args: string[]) => Promise<string | Uint8Array>;
export type CollectorWarnFn = (source: string, message: string) => void;
export interface CollectorHealthEntry {
  source: string;
  message: string;
  at: number;
  count: number;
}

const WARN_COOLDOWN_MS = 60_000;
const punctuationOnly = /^[\p{P}\p{S}]+$/u;
const standaloneOtp = /^(?:code|otp|验证码|校验码|动态码|安全码)?[\s:：-]*\d{6}$/i;

export class CollectorHealthTracker {
  private errors = new Map<string, CollectorHealthEntry>();
  private lastWarnAt = new Map<string, number>();
  private onWarn?: CollectorWarnFn;
  constructor(onWarn?: CollectorWarnFn) { this.onWarn = onWarn; }
  record(source: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    const now = Date.now();
    const prev = this.errors.get(source);
    const count = (prev?.count ?? 0) + 1;
    this.errors.set(source, { source, message, at: now, count });
    const lastAt = this.lastWarnAt.get(source) ?? 0;
    if (now - lastAt >= WARN_COOLDOWN_MS || prev?.message !== message) {
      this.lastWarnAt.set(source, now);
      this.onWarn?.(source, message);
    }
  }
  clear(source: string): void { this.errors.delete(source); }
  snapshot(): CollectorHealthEntry[] { return [...this.errors.values()]; }
}

export const defaultRunner: CommandRunner = (command, args) => new Promise((resolve, reject) => {
  execFile(command, args, { encoding: 'buffer', timeout: 10000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout) => error ? reject(error) : resolve(stdout));
});
export function asText(value: string | Uint8Array): string { return typeof value === 'string' ? value : Buffer.from(value).toString('utf8'); }
export function pageSnapshot(
  deviceId: string,
  platform: DevicePlatform,
  raw: { processName?: unknown; title?: unknown; blocks?: unknown },
  maxChars = 6000,
  redactionLevel: RedactionLevel = 'standard',
): PageTextSnapshot {
  const appId = typeof raw.processName === 'string' ? raw.processName.trim().replace(/\.exe$/i, '').toLowerCase() : '';
  const pageTitle = typeof raw.title === 'string' ? raw.title : '';
  const blocks: PageTextBlock[] = []; const seen = new Set<string>(); let redactedCount = 0; let length = 0; let truncated = false;
  const limit = Math.max(0, Math.min(50000, Number.isFinite(maxChars) ? Math.floor(maxChars) : 6000));
  const roles = new Set(['title', 'heading', 'body', 'input', 'button', 'tab', 'list_item', 'chat', 'other']);
  const rawBlocks = Array.isArray(raw.blocks) ? raw.blocks.slice(0, 500) : [];
  const safeBlocks = rawBlocks.filter(
    (value): value is { role?: string; text: string; isPassword?: boolean; password?: boolean; sensitive?: boolean } =>
      !!value && typeof value === 'object' && !value.isPassword && !value.password && !value.sensitive &&
      !/password/i.test(String(value.role ?? '')) && typeof value.text === 'string',
  );
  for (let i = 0; i < safeBlocks.length; i++) {
    const value = safeBlocks[i];
    const clean = value.text.replace(/\s+/g, ' ').trim();
    if (!clean || punctuationOnly.test(clean)) continue;
    const selfOtp = hasOtpKeyword(clean);
    const adjOtp = (i > 0 && hasOtpKeyword(safeBlocks[i - 1].text)) || (i + 1 < safeBlocks.length && hasOtpKeyword(safeBlocks[i + 1].text));
    const redacted = redactSensitiveText(clean, {
      hasOtpContext: selfOtp || (adjOtp && standaloneOtp.test(clean)),
      level: redactionLevel,
    });
    redactedCount += redacted.count;
    let text = redacted.text;
    if (seen.has(text)) continue; seen.add(text);
    const sep = blocks.length ? 1 : 0;
    if (length + sep + text.length > limit) {
      text = text.slice(0, Math.max(0, limit - length - sep));
      truncated = true;
    }
    if (text) {
      blocks.push({ role: roles.has(value.role ?? '') ? (value.role as PageTextBlock['role']) : 'other', text });
      length += sep + text.length;
    }
    if (truncated || length >= limit) {
      if (i + 1 < safeBlocks.length || truncated) truncated = true;
      break;
    }
  }
  const contentHash = createHash('sha256').update(JSON.stringify([appId, pageTitle, blocks])).digest('hex');
  return { id: randomUUID(), deviceId, platform, capturedAt: Date.now(), appId, pageTitle, summaryText: blocks.map(b => b.text).join('\n'), highlights: blocks.filter(b => b.role === 'heading' || b.role === 'title' || b.role === 'tab').map(b => b.text), blocks, contentHash, redactedCount, truncated };
}
export class WindowsCollector implements ProgressiveCollector {
  readonly platform = 'win32' as const;
  readonly deviceId: string;
  readonly deviceName: string;
  private runner: CommandRunner;
  private health: CollectorHealthTracker;
  constructor(deviceId: string, deviceName: string, runner: CommandRunner = defaultRunner, onWarn?: CollectorWarnFn) {
    this.deviceId = deviceId;
    this.deviceName = deviceName;
    this.runner = runner;
    this.health = new CollectorHealthTracker(onWarn);
  }
  getHealth(): CollectorHealthEntry[] { return this.health.snapshot(); }
  private async script(name: string): Promise<any> {
    const path = fileURLToPath(new URL(`./${name}`, import.meta.url));
    const out = asText(await this.runner('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path]));
    return JSON.parse(out.trim().replace(/^\uFEFF/, ''));
  }
  async sampleActivity(): Promise<DeviceActivitySample | null> {
    try {
      const raw = await this.script('probe-l1.ps1');
      if (raw && typeof raw.error === 'string' && raw.error) {
        this.health.record('windows-collector:probe-l1', raw.error);
        return null;
      }
      const idleKnown = typeof raw?.idleMs === 'number' && Number.isFinite(raw.idleMs) && raw.idleMs >= 0;
      if (!idleKnown) {
        this.health.record('windows-collector:probe-l1:idle', 'idleMs unavailable from probe-l1.ps1');
      } else {
        this.health.clear('windows-collector:probe-l1');
        this.health.clear('windows-collector:probe-l1:idle');
      }
      return {
        deviceId: this.deviceId,
        deviceName: this.deviceName,
        platform: this.platform,
        at: Date.now(),
        appId: typeof raw.processName === 'string' ? raw.processName.trim().replace(/\.exe$/i, '').toLowerCase() : '',
        title: typeof raw.title === 'string' ? raw.title : '',
        idleMs: idleKnown ? Math.max(0, raw.idleMs) : null,
        ...(idleKnown ? {} : { idleUnknown: true }),
        ...(typeof raw.locked === 'boolean' ? { locked: raw.locked } : {}),
        ...(typeof raw.screenOn === 'boolean' ? { screenOn: raw.screenOn } : {}),
        ...(typeof raw.audioActive === 'boolean' ? { audioActive: raw.audioActive } : {}),
      };
    } catch (err) {
      this.health.record('windows-collector:probe-l1', err);
      return null;
    }
  }
  async capturePageText(maxChars?: number, redactionLevel?: RedactionLevel): Promise<PageTextSnapshot | null> {
    try {
      const raw = await this.script('page-text-l2.ps1');
      if (raw && typeof raw.error === 'string' && raw.error) {
        this.health.record('windows-collector:page-text-l2', raw.error);
        return null;
      }
      if (typeof raw?.skippedErrors === 'number' && raw.skippedErrors > 0) {
        this.health.record('windows-collector:page-text-l2:nodes', `skipped ${raw.skippedErrors} UI Automation nodes due to read errors`);
      } else {
        this.health.clear('windows-collector:page-text-l2');
        this.health.clear('windows-collector:page-text-l2:nodes');
      }
      return pageSnapshot(this.deviceId, this.platform, raw, maxChars, redactionLevel);
    } catch (err) {
      this.health.record('windows-collector:page-text-l2', err);
      return null;
    }
  }
  async captureScreen(width?: number, quality?: number): Promise<ScreenFrame | null> {
    const result = await shot(width, quality, (message) => this.health.record('windows-collector:screen', message));
    if (result) this.health.clear('windows-collector:screen');
    return result ? { id: randomUUID(), deviceId: this.deviceId, platform: this.platform, kind: 'desktop_screen', capturedAt: Date.now(), ...result } : null;
  }
  capturePrint(): Promise<Uint8Array | null> {
    return print((message) => this.health.record('windows-collector:print', message));
  }
}
