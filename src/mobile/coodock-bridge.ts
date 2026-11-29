import { createHash } from 'node:crypto';
import type { DeviceActivitySample, DeviceInfo, PageTextSnapshot, RedactionLevel, ScreenFrame } from '../perception/types.ts';
import { deriveDeviceInfo, normalizeValidatedActivity, normalizeValidatedScreenFrame, parseCooDockEnvelope } from './protocol.ts';
import { PageTextOrganizer } from './text-organizer.ts';

export interface CooDockBridgeOptions {
  /** Return false to indicate rejection (dedup state will not be committed). */
  onActivity?: (sample: DeviceActivitySample, device: DeviceInfo) => boolean | void;
  /** Return false to indicate Hub rejection so the same page can be retried after policy/tier changes. */
  onPageText?: (snapshot: PageTextSnapshot, device: DeviceInfo) => boolean | void;
  /** Return false to indicate Hub rejection so the same frame can be retried after policy/tier changes. */
  onScreenFrame?: (frame: ScreenFrame, device: DeviceInfo) => boolean | void;
  minPageChangeRatio?: number;
  maxChars?: number;
  redactionLevel?: RedactionLevel;
}

interface DeviceForegroundState {
  appId: string;
  locked?: boolean;
  screenOn?: boolean;
}

export class CooDockBridge {
  private options: CooDockBridgeOptions;
  private organizer: PageTextOrganizer;
  private lastPage = new Map<string, string>();
  private lastScreen = new Map<string, string>();
  private lastActivity = new Map<string, string>();
  private lastForeground = new Map<string, DeviceForegroundState>();
  constructor(options: CooDockBridgeOptions = {}) {
    const ratio = options.minPageChangeRatio ?? 0;
    if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) throw new RangeError('minPageChangeRatio must be between 0 and 1');
    this.options = options;
    this.organizer = new PageTextOrganizer({ maxChars: options.maxChars, redactionLevel: options.redactionLevel });
  }
  setMaxChars(maxChars: number): void {
    if (this.organizer.maxChars !== maxChars) {
      this.organizer.setMaxChars(maxChars);
      this.invalidate();
    }
  }
  setRedactionLevel(level: RedactionLevel): void {
    if (this.organizer.redactionLevel !== level) {
      this.organizer.setRedactionLevel(level);
      this.invalidate();
    }
  }
  invalidate(deviceId?: string): void {
    if (deviceId === undefined) {
      this.lastPage.clear();
      this.lastScreen.clear();
      this.organizer.reset();
    } else {
      this.lastPage.delete(deviceId);
      this.lastScreen.delete(deviceId);
      this.organizer.reset(deviceId);
    }
  }
  ingest(input: unknown): boolean {
    const e = parseCooDockEnvelope(input);
    const device = deriveDeviceInfo(e);
    if (e.type === 'coo_mobile.page_text') {
      // Compare against the last accepted page so suppressed or rejected changes can recover.
      const s = this.organizer.organizeValidated(e, false);
      if (this.lastPage.get(e.deviceId) === s.contentHash || (s.changeRatio ?? 1) < (this.options.minPageChangeRatio ?? 0)) {
        this.organizer.discardPending(e.deviceId);
        return false;
      }
      const accepted = this.options.onPageText ? this.options.onPageText(s, device) !== false : true;
      if (!accepted) {
        this.organizer.discardPending(e.deviceId);
        return false;
      }
      this.lastPage.set(e.deviceId, s.contentHash);
      this.organizer.acceptPending(e.deviceId);
      return true;
    }
    if (e.type === 'coo_mobile.screen' || e.type === 'coo_mobile.desktop_screen') {
      const f = normalizeValidatedScreenFrame(e);
      const hash = createHash('sha256').update(JSON.stringify([f.kind, f.mime, f.width, f.height, f.appId, f.title, f.blobHandle])).update(f.bytes || new Uint8Array()).digest('hex');
      if (this.lastScreen.get(e.deviceId) === hash) return false;
      const accepted = this.options.onScreenFrame ? this.options.onScreenFrame(f, device) !== false : true;
      if (!accepted) return false;
      this.lastScreen.set(e.deviceId, hash);
      return true;
    }
    const a = normalizeValidatedActivity(e);
    // Deltas are events and must not be discarded merely because values repeat.
    const key = JSON.stringify([e.type, e.at, e.payload]);
    if (this.lastActivity.get(e.deviceId) === key) return false;
    const accepted = this.options.onActivity ? this.options.onActivity(a, device) !== false : true;
    if (!accepted) return false;
    this.lastActivity.set(e.deviceId, key);
    // When foreground app or lock/screen visibility changes, invalidate page/screen dedup
    // so returning to the same page after an app round-trip or unlock re-ingests cleanly.
    if (e.type === 'coo_mobile.activity') {
      const prevFg = this.lastForeground.get(e.deviceId);
      if (prevFg && (prevFg.appId !== a.appId || prevFg.locked !== a.locked || prevFg.screenOn !== a.screenOn)) {
        this.invalidate(e.deviceId);
      }
      this.lastForeground.set(e.deviceId, { appId: a.appId, locked: a.locked, screenOn: a.screenOn });
    }
    return true;
  }
}
