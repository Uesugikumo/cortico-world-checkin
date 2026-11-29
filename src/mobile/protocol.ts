import type { DeviceActivitySample, DeviceInfo, DevicePlatform, ScreenFrame } from '../perception/types.ts';

export interface UsageBreakdown { packageName: string; appLabel?: string; activeDurationMs: number; sessionCount?: number }
export interface MobileL1UsagePayload {
  packageName: string; appLabel?: string; activityName?: string; pageTitle?: string;
  screenOn: boolean; locked: boolean; unlockDelta: number; activeDurationMsDelta: number; idleMs: number;
  usageStats?: UsageBreakdown[];
}
export interface TextBounds { left: number; top: number; right: number; bottom: number }
export interface MobileTextNode { text: string; className?: string; contentDesc?: string; role?: string; clickable?: boolean; password?: boolean; sensitive?: boolean; bounds?: TextBounds }
export interface MobileL2PageTextPayload { packageName: string; appLabel?: string; activityName?: string; pageTitle?: string; routeHint?: string; nodes: MobileTextNode[]; scrollHint?: string }
export interface MobileL3ScreenPayload { blobHandle?: string; base64?: string; mime: string; width: number; height: number; packageName?: string; pageTitle?: string }
export type CooDockEventType = 'coo_mobile.activity' | 'coo_mobile.page_text' | 'coo_mobile.screen' | 'coo_mobile.desktop_screen' | 'coo_mobile.message' | 'coo_mobile.pet_touch';
export interface CooDockEnvelope { type: CooDockEventType; deviceId: string; deviceName?: string; platform?: DevicePlatform; at: number; payload: unknown }
export interface MobileInteractionPayload { packageName?: string; appLabel?: string; pageTitle?: string; text?: string; idleMs?: number }

export type ValidatedActivityEnvelope = Omit<CooDockEnvelope, 'type' | 'payload'> & (
  | { type: 'coo_mobile.activity'; payload: MobileL1UsagePayload }
  | { type: 'coo_mobile.message' | 'coo_mobile.pet_touch'; payload: MobileInteractionPayload }
);
export type ValidatedPageTextEnvelope = Omit<CooDockEnvelope, 'type' | 'payload'> & { type: 'coo_mobile.page_text'; payload: MobileL2PageTextPayload };
export type ValidatedScreenEnvelope = Omit<CooDockEnvelope, 'type' | 'payload'> & { type: 'coo_mobile.screen' | 'coo_mobile.desktop_screen'; payload: MobileL3ScreenPayload };
export type ValidatedCooDockEnvelope = ValidatedActivityEnvelope | ValidatedPageTextEnvelope | ValidatedScreenEnvelope;

const object = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
const str = (x: unknown): x is string => typeof x === 'string';
const nonempty = (x: unknown): x is string => str(x) && x.trim().length > 0;
const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0;
const opt = (x: unknown, test: (v: unknown) => boolean) => x === undefined || test(x);
const bool = (x: unknown) => typeof x === 'boolean';
const integer = (x: unknown) => num(x) && Number.isSafeInteger(x);
const platforms = new Set(['android', 'ios', 'win32', 'linux', 'darwin', 'camera', 'robot', 'other']);
const types = new Set(['coo_mobile.activity', 'coo_mobile.page_text', 'coo_mobile.screen', 'coo_mobile.desktop_screen', 'coo_mobile.message', 'coo_mobile.pet_touch']);
export function isMobileL1UsagePayload(x: unknown): x is MobileL1UsagePayload {
  return object(x) && nonempty(x.packageName) && opt(x.appLabel, str) && opt(x.activityName, str) && opt(x.pageTitle, str) && bool(x.screenOn) && bool(x.locked) && integer(x.unlockDelta) && num(x.activeDurationMsDelta) && num(x.idleMs) && (x.usageStats === undefined || (Array.isArray(x.usageStats) && x.usageStats.every(v => object(v) && nonempty(v.packageName) && opt(v.appLabel, str) && num(v.activeDurationMs) && opt(v.sessionCount, integer))));
}
function isNode(x: unknown): x is MobileTextNode {
  return object(x) && str(x.text) && opt(x.className, str) && opt(x.contentDesc, str) && opt(x.role, str) && opt(x.clickable, bool) && opt(x.password, bool) && opt(x.sensitive, bool) && (x.bounds === undefined || (object(x.bounds) && ['left', 'top', 'right', 'bottom'].every(k => typeof (x.bounds as Record<string, unknown>)[k] === 'number' && Number.isFinite((x.bounds as Record<string, number>)[k])) && (x.bounds as unknown as TextBounds).right >= (x.bounds as unknown as TextBounds).left && (x.bounds as unknown as TextBounds).bottom >= (x.bounds as unknown as TextBounds).top));
}
export function isMobileL2PageTextPayload(x: unknown): x is MobileL2PageTextPayload {
  return object(x) && nonempty(x.packageName) && opt(x.appLabel, str) && opt(x.activityName, str) && opt(x.pageTitle, str) && opt(x.routeHint, str) && opt(x.scrollHint, str) && Array.isArray(x.nodes) && x.nodes.every(isNode);
}
export function isMobileL3ScreenPayload(x: unknown): x is MobileL3ScreenPayload {
  return object(x) && (nonempty(x.blobHandle) || (nonempty(x.base64) && x.base64.length % 4 === 0 && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(x.base64))) && opt(x.blobHandle, nonempty) && opt(x.base64, nonempty) && nonempty(x.mime) && /^image\/[a-z0-9.+-]+$/i.test(x.mime) && integer(x.width) && x.width > 0 && integer(x.height) && x.height > 0 && opt(x.packageName, str) && opt(x.pageTitle, str);
}
export function isCooDockEnvelope(x: unknown): x is CooDockEnvelope {
  return object(x) && str(x.type) && types.has(x.type) && nonempty(x.deviceId) && opt(x.deviceName, str) && (x.platform === undefined || (str(x.platform) && platforms.has(x.platform))) && num(x.at) && 'payload' in x;
}
export function parseCooDockEnvelope(input: unknown): ValidatedCooDockEnvelope {
  let value = input;
  if (typeof input === 'string') { try { value = JSON.parse(input); } catch { throw new TypeError('Invalid CooDock JSON'); } }
  if (!isCooDockEnvelope(value)) throw new TypeError('Invalid CooDock envelope');
  const valid = value.type === 'coo_mobile.activity' ? isMobileL1UsagePayload(value.payload) : value.type === 'coo_mobile.page_text' ? isMobileL2PageTextPayload(value.payload) : value.type === 'coo_mobile.screen' || value.type === 'coo_mobile.desktop_screen' ? isMobileL3ScreenPayload(value.payload) : isInteractionPayload(value.payload);
  if (!valid) throw new TypeError(`Invalid payload for ${value.type}`);
  return value as ValidatedCooDockEnvelope;
}
export function isInteractionPayload(x: unknown): x is MobileInteractionPayload {
  return object(x) && opt(x.packageName, str) && opt(x.appLabel, str) && opt(x.pageTitle, str) && opt(x.text, str) && opt(x.idleMs, num);
}
export function deriveDeviceInfo(e: CooDockEnvelope): DeviceInfo {
  const desktop = e.type === 'coo_mobile.desktop_screen';
  return { deviceId: e.deviceId, name: e.deviceName || e.deviceId, platform: e.platform || (desktop ? 'win32' : 'android'), capabilities: ['presence', 'app_usage', 'page_text', 'screen_image', 'pet'], maxTier: 3, lastSeenAt: e.at, online: true };
}
export function normalizeValidatedActivity(e: ValidatedActivityEnvelope): DeviceActivitySample {
  if (e.type === 'coo_mobile.activity') {
    const p = e.payload;
    return { deviceId: e.deviceId, deviceName: e.deviceName, platform: deriveDeviceInfo(e).platform, at: e.at, appId: p.packageName, appLabel: p.appLabel, title: p.pageTitle || p.activityName || '', idleMs: p.idleMs, screenOn: p.screenOn, locked: p.locked, unlockDelta: p.unlockDelta, activeDurationMsDelta: p.activeDurationMsDelta, ...(p.usageStats ? { meta: { usageStats: p.usageStats } } : {}) };
  }
  const p = e.payload;
  return { deviceId: e.deviceId, deviceName: e.deviceName, platform: deriveDeviceInfo(e).platform, at: e.at, appId: p.packageName || 'coodock', appLabel: p.appLabel, title: p.pageTitle || '', idleMs: p.idleMs ?? 0, meta: { eventType: e.type } };
}
export function normalizeActivity(e: CooDockEnvelope): DeviceActivitySample {
  if (e.type === 'coo_mobile.activity' && isMobileL1UsagePayload(e.payload)) {
    return normalizeValidatedActivity(e as ValidatedActivityEnvelope);
  }
  if ((e.type === 'coo_mobile.message' || e.type === 'coo_mobile.pet_touch') && isInteractionPayload(e.payload)) {
    return normalizeValidatedActivity(e as ValidatedActivityEnvelope);
  }
  throw new TypeError('Event is not an activity');
}
export function normalizeValidatedScreenFrame(e: ValidatedScreenEnvelope): ScreenFrame {
  const p = e.payload;
  return { id: `${e.deviceId}:${e.type}:${e.at}`, deviceId: e.deviceId, platform: deriveDeviceInfo(e).platform, kind: e.type === 'coo_mobile.desktop_screen' ? 'desktop_screen' : 'phone_screen', capturedAt: e.at, mime: p.mime, width: p.width, height: p.height, appId: p.packageName, title: p.pageTitle, ...(p.blobHandle ? { blobHandle: p.blobHandle } : {}), ...(p.base64 ? { bytes: new Uint8Array(Buffer.from(p.base64, 'base64')) } : {}) };
}
export function normalizeScreenFrame(e: CooDockEnvelope): ScreenFrame {
  if ((e.type !== 'coo_mobile.screen' && e.type !== 'coo_mobile.desktop_screen') || !isMobileL3ScreenPayload(e.payload)) throw new TypeError('Event is not a screen frame');
  return normalizeValidatedScreenFrame(e as ValidatedScreenEnvelope);
}
