import { randomUUID } from 'node:crypto';
import { asText, CollectorHealthTracker, defaultRunner, pageSnapshot } from './windows-collector.ts';
import type { CollectorHealthEntry, CollectorWarnFn, CommandRunner } from './windows-collector.ts';
import type { ProgressiveCollector, DeviceActivitySample, PageTextSnapshot, ScreenFrame, RedactionLevel } from '../perception/types.ts';

interface RunResult {
  ok: boolean;
  stdout: string;
}

export class LinuxCollector implements ProgressiveCollector {
  readonly platform = 'linux' as const;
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
  private async run(source: string, command: string, args: string[]): Promise<RunResult> {
    try {
      const stdout = asText(await this.runner(command, args)).trim();
      this.health.clear(source);
      return { ok: true, stdout };
    } catch (err) {
      this.health.record(source, err);
      return { ok: false, stdout: '' };
    }
  }
  private async probeForeground(): Promise<{ ok: boolean; appId: string; title: string }> {
    const idRes = await this.run('linux-collector:xdotool', 'xdotool', ['getactivewindow']);
    if (!idRes.ok || !idRes.stdout) return { ok: idRes.ok, appId: '', title: '' };
    const [titleRes, pidRes] = await Promise.all([
      this.run('linux-collector:xdotool-title', 'xdotool', ['getwindowname', idRes.stdout]),
      this.run('linux-collector:xdotool-pid', 'xdotool', ['getwindowpid', idRes.stdout]),
    ]);
    let appId = '';
    if (pidRes.ok && /^\d+$/.test(pidRes.stdout)) {
      const psRes = await this.run('linux-collector:ps', 'ps', ['-p', pidRes.stdout, '-o', 'comm=']);
      appId = psRes.stdout;
    }
    return { ok: true, appId: appId.toLowerCase(), title: titleRes.stdout };
  }
  async sampleActivity(): Promise<DeviceActivitySample | null> {
    const [fg, idleRes] = await Promise.all([
      this.probeForeground(),
      this.run('linux-collector:xprintidle', 'xprintidle', []),
    ]);
    const idleKnown = idleRes.ok && /^\d+$/.test(idleRes.stdout);
    if (!idleKnown && idleRes.ok) {
      this.health.record('linux-collector:xprintidle', `unexpected non-numeric xprintidle output: "${idleRes.stdout.slice(0, 40)}"`);
    }
    // Never forge an active (idleMs=0) sample when platform tools are unavailable.
    if (!fg.ok && !idleKnown) return null;
    return {
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      platform: this.platform,
      at: Date.now(),
      appId: fg.appId,
      title: fg.title,
      idleMs: idleKnown ? Number(idleRes.stdout) : null,
      ...(idleKnown ? {} : { idleUnknown: true, meta: { idleUnknown: true } }),
    };
  }
  async capturePageText(maxChars?: number, redactionLevel?: RedactionLevel): Promise<PageTextSnapshot | null> {
    const fg = await this.probeForeground();
    if (!fg.ok || !fg.title) return null;
    return pageSnapshot(this.deviceId, this.platform, { processName: fg.appId, title: fg.title, blocks: [{ role: 'title', text: fg.title }] }, maxChars, redactionLevel);
  }
  async captureScreen(): Promise<ScreenFrame | null> {
    try {
      const data = await this.runner('scrot', ['-']);
      const bytes = typeof data === 'string' ? Buffer.from(data, 'binary') : data;
      if (bytes.length < 8 || !Buffer.from(bytes).subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) {
        this.health.record('linux-collector:scrot', 'scrot output is not a valid PNG');
        return null;
      }
      this.health.clear('linux-collector:scrot');
      return { id: randomUUID(), deviceId: this.deviceId, platform: this.platform, kind: 'desktop_screen', capturedAt: Date.now(), mime: 'image/png', bytes };
    } catch (err) {
      this.health.record('linux-collector:scrot', err);
      return null;
    }
  }
  async capturePrint(): Promise<Uint8Array | null> { return null; }
}
