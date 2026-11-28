import type { DeviceInfo, PerceptionTier } from './types.ts';

export interface PerceptionPolicyConfig {
  globalMaxTier?: PerceptionTier;
  deviceTierOverrides?: Record<string, PerceptionTier>;
  quietFrom?: string;
  quietTo?: string;
  timezone?: string;
  /** Enable built-in exact-match denylist for well-known password managers (default: true). */
  privacyDefaultPasswordManagers?: boolean;
  /** User-configured explicit app/title/route exclusions. */
  privacyAppDenylist?: string[];
  cooldownMs?: Partial<Record<PerceptionTier, number>>;
  rateLimits?: Partial<Record<PerceptionTier, { max: number; windowMs: number }>>;
}

export interface AppPrivacyInput {
  appIds?: (string | undefined)[];
  titles?: (string | undefined)[];
  routes?: (string | undefined)[];
}

/** Exact normalized package/process names of well-known password managers only. */
export const DEFAULT_PASSWORD_MANAGERS = new Set<string>([
  '1password',
  '1password-browser-support',
  'com.onepassword.android',
  'com.agilebits.onepassword',
  'com.agilebits.onepassword7',
  'bitwarden',
  'com.x8bit.bitwarden',
  'keepass',
  'keepassxc',
  'keepass2',
  'keepass2android.keepass2android',
  'com.kunzisoft.keepass.free',
  'com.kunzisoft.keepass.pro',
  'lastpass',
  'com.lastpass.lpandroid',
  'dashlane',
  'com.dashlane',
  'enpass',
  'io.enpass.app',
  'nordpass',
  'com.nordpass.android.app.password.manager',
  'protonpass',
  'proton.android.pass',
  'com.apple.passwords',
  'keychain access',
]);

function normalizeAppId(value: string): string {
  return value.trim().replace(/\.exe$/i, '').toLowerCase();
}

function minutes(value?: string): number | null {
  if (!value || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value.trim())) return null;
  const [h, m] = value.trim().split(':').map(Number);
  return h * 60 + m;
}

function minuteOfDay(at: number | Date, timezone?: string): number {
  const date = at instanceof Date ? at : new Date(at);
  if (timezone) {
    try {
      const fmt = new Intl.DateTimeFormat('en-GB', {
        timeZone: timezone,
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
      const [h, m] = fmt.format(date).split(':');
      return (Number(h) % 24) * 60 + Number(m);
    } catch {
      // Fall back to process local time only if timezone string is invalid.
    }
  }
  return date.getHours() * 60 + date.getMinutes();
}

function isPrivacyInput(value: unknown): value is AppPrivacyInput {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export class PerceptionPolicy {
  readonly config: PerceptionPolicyConfig;
  private accepted = new Map<string, number[]>();
  constructor(config: PerceptionPolicyConfig = {}) { this.config = config; }
  get globalMaxTier(): PerceptionTier { return this.config.globalMaxTier ?? 1; }
  resolveEffectiveTier(device: DeviceInfo | string, advertised?: PerceptionTier): PerceptionTier {
    const id = typeof device === 'string' ? device : device.deviceId;
    const maximum = typeof device === 'string' ? (advertised ?? 4) : device.maxTier;
    return Math.min(this.globalMaxTier, maximum, this.config.deviceTierOverrides?.[id] ?? 4) as PerceptionTier;
  }
  isAppDenied(...values: (string | AppPrivacyInput | undefined)[]): boolean {
    const appIds: string[] = [];
    const allTexts: string[] = [];
    for (const v of values) {
      if (typeof v === 'string') {
        const trimmed = v.trim();
        if (trimmed) {
          appIds.push(normalizeAppId(trimmed));
          allTexts.push(trimmed.toLowerCase());
        }
      } else if (isPrivacyInput(v)) {
        for (const id of v.appIds ?? []) {
          if (typeof id === 'string' && id.trim()) {
            appIds.push(normalizeAppId(id));
            allTexts.push(id.trim().toLowerCase());
          }
        }
        for (const t of v.titles ?? []) {
          if (typeof t === 'string' && t.trim()) allTexts.push(t.trim().toLowerCase());
        }
        for (const r of v.routes ?? []) {
          if (typeof r === 'string' && r.trim()) allTexts.push(r.trim().toLowerCase());
        }
      }
    }
    if (this.config.privacyDefaultPasswordManagers !== false) {
      if (appIds.some(id => DEFAULT_PASSWORD_MANAGERS.has(id))) return true;
    }
    const userRules = (this.config.privacyAppDenylist ?? [])
      .map(v => v.trim().toLowerCase())
      .filter(v => v.length > 0);
    if (!userRules.length) return false;
    const joined = allTexts.join(' ');
    return userRules.some(rule => joined.includes(rule) || appIds.some(id => id === normalizeAppId(rule)));
  }
  isQuietHour(at: number | Date = Date.now()): boolean {
    const from = minutes(this.config.quietFrom), to = minutes(this.config.quietTo);
    if (from === null || to === null || from === to) return false;
    const now = minuteOfDay(at, this.config.timezone);
    return from < to ? now >= from && now < to : now >= from || now < to;
  }
  allows(device: DeviceInfo, tier: PerceptionTier, at: number, ...app: (string | AppPrivacyInput | undefined)[]): boolean {
    if (tier > this.resolveEffectiveTier(device) || (tier > 1 && (this.isQuietHour(at) || this.isAppDenied(...app)))) return false;
    const key = `${device.deviceId}:${tier}`, limit = this.config.rateLimits?.[tier], cooldown = this.config.cooldownMs?.[tier] ?? 0;
    const history = this.accepted.get(key) ?? [];
    const recent = limit ? history.filter(t => t > at - limit.windowMs && t <= at) : history.filter(t => t <= at).slice(-1);
    if ((recent.length && at - recent[recent.length - 1] < cooldown) || (limit && recent.length >= limit.max)) return false;
    recent.push(at); this.accepted.set(key, recent); return true;
  }
}
