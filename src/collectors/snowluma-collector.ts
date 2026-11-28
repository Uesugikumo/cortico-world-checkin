import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hasOtpKeyword, redactSensitiveText } from '../mobile/text-organizer.ts';
import type {
  DeviceActivitySample,
  DevicePlatform,
  PageTextBlock,
  PageTextSnapshot,
  ProgressiveCollector,
  RedactionLevel,
} from '../perception/types.ts';
import { CollectorHealthTracker, type CollectorHealthEntry, type CollectorWarnFn } from './windows-collector.ts';

export interface SnowLumaElement {
  type?: string;
  text?: string;
  targetUin?: string | number;
  uid?: string;
  replySenderUin?: string | number;
  id?: string | number;
  name?: string;
}

export interface SnowLumaEventBody {
  kind?: string;
  groupId?: string | number;
  group_id?: string | number;
  groupName?: string;
  group_name?: string;
  peerUin?: string | number;
  peerNick?: string;
  senderUin?: string | number;
  sender_uin?: string | number;
  senderCard?: string;
  sender_card?: string;
  senderNick?: string;
  sender_nick?: string;
  time?: number;
  elements?: SnowLumaElement[];
}

export interface SnowLumaRawEventRow {
  cursor: number;
  body: string;
}

export interface SnowLumaParsedMessage {
  cursor: number;
  timeSec: number;
  kind: 'group_message' | 'private_message';
  conversationId: string;
  conversationName: string;
  senderUin: string;
  senderDisplay: string;
  text: string;
  isOwner: boolean;
  touchesOwner: boolean;
}

export interface SnowLumaGroupSlice {
  conversationId: string;
  conversationName: string;
  kind: 'group_message' | 'private_message';
  hitCount: number;
  totalMessages: number;
  ranges: SnowLumaParsedMessage[][];
  lastCursor: number;
}

export interface SnowLumaActiveGroupStat {
  conversationId: string;
  conversationName: string;
  kind: 'group_message' | 'private_message';
  count: number;
  lastCursor: number;
}

export interface SnowLumaFilterResult {
  maxCursor: number;
  windowMinutes: number;
  ownerUin: string;
  activeGroups: SnowLumaActiveGroupStat[];
  slices: SnowLumaGroupSlice[];
  lastOwnerSentAtMs: number | null;
  lastAnchoredAtMs: number | null;
}

export interface SnowLumaAnchorFilterOptions {
  ownerUin: string | number;
  nowMs?: number;
  windowMinutes?: number;
  beforeCount?: number;
  afterCount?: number;
  afterCursor?: number;
  includePrivate?: boolean;
  groupAllowlist?: Array<string | number>;
  groupDenylist?: Array<string | number>;
  groupNames?: Map<string, string>;
  maxGroups?: number;
  maxMessageChars?: number;
}

export interface SnowLumaDatabaseReadResult {
  maxCursor: number;
  rows: SnowLumaRawEventRow[];
  groupNames: Map<string, string>;
}

export type SnowLumaDatabaseReader = (params: {
  eventsDbPath: string;
  identityDbPath?: string;
  afterCursor: number;
  maxMessagesScan: number;
}) => Promise<SnowLumaDatabaseReadResult>;

export interface SnowLumaBridgeConfig {
  accountId?: string | number;
  port?: number;
  token?: string;
  allowedConversations?: Array<{ kind: string; id: number }>;
  additionalConversations?: Array<{ kind: string; id: number }>;
}

export interface SnowLumaCollectorOptions {
  deviceId?: string;
  deviceName?: string;
  platform?: DevicePlatform;
  snowlumaDir?: string;
  eventsDbPath?: string;
  identityDbPath?: string;
  bridgeConfigPath?: string;
  ownerUin?: string | number;
  windowMinutes?: number;
  beforeCount?: number;
  afterCount?: number;
  maxGroups?: number;
  maxMessagesScan?: number;
  maxChars?: number;
  redactionLevel?: RedactionLevel;
  includePrivate?: boolean;
  groupAllowlist?: Array<string | number>;
  groupDenylist?: Array<string | number>;
  timezone?: string;
  reader?: SnowLumaDatabaseReader;
  onWarn?: CollectorWarnFn;
}

interface NodeSqliteStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
}

interface NodeSqliteDatabase {
  prepare(sql: string): NodeSqliteStatement;
  close(): void;
}

interface NodeSqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => NodeSqliteDatabase;
}

const standaloneOtp = /^(?:code|otp|验证码|校验码|动态码|安全码)?[\s:：-]*\d{6}$/i;
let cachedSqliteModule: Promise<NodeSqliteModule> | null = null;

async function loadNodeSqlite(): Promise<NodeSqliteModule> {
  if (!cachedSqliteModule) {
    cachedSqliteModule = import('node:sqlite') as unknown as Promise<NodeSqliteModule>;
  }
  return cachedSqliteModule;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function normalizeUin(value: string | number | undefined | null): string {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

function normalizeTimeSec(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
}

export function formatSnowLumaElements(elements: SnowLumaElement[] | undefined): string {
  if (!Array.isArray(elements) || !elements.length) return '';
  return elements
    .map((e) => {
      if (!e || typeof e !== 'object') return '';
      switch (e.type) {
        case 'text':
          return typeof e.text === 'string' ? e.text : '';
        case 'at':
          return `@${normalizeUin(e.targetUin) || e.uid || ''}`;
        case 'reply':
          return `[回复:${normalizeUin(e.replySenderUin)}]`;
        case 'image':
          return '[图片]';
        case 'face':
          return `[表情:${e.id ?? ''}]`;
        case 'record':
          return '[语音]';
        case 'forward':
          return '[转发]';
        case 'video':
          return '[视频]';
        case 'file':
          return e.name ? `[文件:${e.name}]` : '[文件]';
        default:
          return e.type ? `[${e.type}]` : '';
      }
    })
    .join('')
    .replace(/\r?\n+/g, ' / ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function touchesOwner(body: SnowLumaEventBody, ownerUin: string): boolean {
  if (!ownerUin) return false;
  const sender = normalizeUin(body.senderUin ?? body.sender_uin);
  if (sender === ownerUin) return true;
  if (body.kind === 'private_message') return true;
  for (const el of body.elements ?? []) {
    if (!el || typeof el !== 'object') continue;
    if (el.type === 'at' && normalizeUin(el.targetUin) === ownerUin) return true;
    if (el.type === 'reply' && normalizeUin(el.replySenderUin) === ownerUin) return true;
  }
  return false;
}

export function extractAnchoredChatSlices(
  rows: SnowLumaRawEventRow[],
  options: SnowLumaAnchorFilterOptions,
): SnowLumaFilterResult {
  const ownerUin = normalizeUin(options.ownerUin);
  const nowMs = options.nowMs ?? Date.now();
  const windowMinutes = clampInt(options.windowMinutes, 60, 1, 1440);
  const beforeCount = clampInt(options.beforeCount, 40, 0, 200);
  const afterCount = clampInt(options.afterCount, 10, 0, 200);
  const afterCursor = clampInt(options.afterCursor, 0, 0, Number.MAX_SAFE_INTEGER);
  const maxGroups = clampInt(options.maxGroups, 8, 1, 50);
  const maxMessageChars = clampInt(options.maxMessageChars, 180, 20, 2000);
  const includePrivate = options.includePrivate === true;
  const cutoffSec = Math.floor(nowMs / 1000) - windowMinutes * 60;
  const groupNames = options.groupNames ?? new Map<string, string>();
  const allow = options.groupAllowlist?.length
    ? new Set(options.groupAllowlist.map((v) => normalizeUin(v)).filter(Boolean))
    : null;
  const deny = options.groupDenylist?.length
    ? new Set(options.groupDenylist.map((v) => normalizeUin(v)).filter(Boolean))
    : null;

  const byConv = new Map<
    string,
    {
      conversationId: string;
      conversationName: string;
      kind: 'group_message' | 'private_message';
      msgs: SnowLumaParsedMessage[];
    }
  >();
  const activeMap = new Map<string, SnowLumaActiveGroupStat>();
  let maxCursor = 0;
  let lastOwnerSentAtMs: number | null = null;
  let lastAnchoredAtMs: number | null = null;

  const sortedRows = rows.slice().sort((a, b) => a.cursor - b.cursor);
  for (const row of sortedRows) {
    if (typeof row.cursor === 'number' && row.cursor > maxCursor) maxCursor = row.cursor;
    if (afterCursor > 0 && row.cursor <= afterCursor) continue;
    let body: SnowLumaEventBody;
    try {
      body = JSON.parse(row.body) as SnowLumaEventBody;
    } catch {
      continue;
    }
    if (!body || typeof body !== 'object') continue;
    const isGroup = body.kind === 'group_message';
    const isPrivate = includePrivate && body.kind === 'private_message';
    if (!isGroup && !isPrivate) continue;

    const timeSec = normalizeTimeSec(body.time);
    if (afterCursor === 0 && timeSec > 0 && timeSec < cutoffSec) continue;

    const kind: 'group_message' | 'private_message' = isGroup ? 'group_message' : 'private_message';
    const convId = isGroup
      ? normalizeUin(body.groupId ?? body.group_id)
      : normalizeUin(body.peerUin ?? body.senderUin ?? body.sender_uin);
    if (!convId) continue;
    if (isGroup && allow && !allow.has(convId)) continue;
    if (isGroup && deny && deny.has(convId)) continue;

    const convName = isGroup
      ? (body.groupName || body.group_name || groupNames.get(convId) || convId).trim()
      : (body.peerNick || body.senderNick || convId).trim();
    const senderUin = normalizeUin(body.senderUin ?? body.sender_uin);
    const senderDisplay = (
      body.senderCard ||
      body.sender_card ||
      body.senderNick ||
      body.sender_nick ||
      senderUin ||
      'unknown'
    ).trim();
    const text = formatSnowLumaElements(body.elements).slice(0, maxMessageChars);
    const isOwner = !!ownerUin && senderUin === ownerUin;
    const touched = touchesOwner(body, ownerUin);

    const msgTimeMs = timeSec > 0 ? timeSec * 1000 : nowMs;
    if (isOwner && (lastOwnerSentAtMs === null || msgTimeMs > lastOwnerSentAtMs)) {
      lastOwnerSentAtMs = msgTimeMs;
    }
    if (touched && (lastAnchoredAtMs === null || msgTimeMs > lastAnchoredAtMs)) {
      lastAnchoredAtMs = msgTimeMs;
    }

    const key = `${kind}:${convId}`;
    let bucket = byConv.get(key);
    if (!bucket) {
      bucket = { conversationId: convId, conversationName: convName, kind, msgs: [] };
      byConv.set(key, bucket);
    }
    bucket.msgs.push({
      cursor: row.cursor,
      timeSec,
      kind,
      conversationId: convId,
      conversationName: convName,
      senderUin,
      senderDisplay,
      text,
      isOwner,
      touchesOwner: touched,
    });
    const prevStat = activeMap.get(key);
    activeMap.set(key, {
      conversationId: convId,
      conversationName: convName,
      kind,
      count: (prevStat?.count ?? 0) + 1,
      lastCursor: row.cursor,
    });
  }

  const slices: SnowLumaGroupSlice[] = [];
  for (const bucket of byConv.values()) {
    const hitIndices: number[] = [];
    for (let i = 0; i < bucket.msgs.length; i++) {
      if (bucket.msgs[i].touchesOwner) hitIndices.push(i);
    }
    if (!hitIndices.length) continue;
    const merged: Array<[number, number]> = [];
    for (const idx of hitIndices) {
      const start = Math.max(0, idx - beforeCount);
      const end = Math.min(bucket.msgs.length - 1, idx + afterCount);
      if (merged.length && start <= merged[merged.length - 1][1] + 1) {
        merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], end);
      } else {
        merged.push([start, end]);
      }
    }
    slices.push({
      conversationId: bucket.conversationId,
      conversationName: bucket.conversationName,
      kind: bucket.kind,
      hitCount: hitIndices.length,
      totalMessages: bucket.msgs.length,
      ranges: merged.map(([s, e]) => bucket.msgs.slice(s, e + 1)),
      lastCursor: bucket.msgs[bucket.msgs.length - 1].cursor,
    });
  }

  slices.sort((a, b) => b.lastCursor - a.lastCursor);
  const activeGroups = [...activeMap.values()].sort((a, b) => b.lastCursor - a.lastCursor);
  return {
    maxCursor,
    windowMinutes,
    ownerUin,
    activeGroups,
    slices: slices.slice(0, maxGroups),
    lastOwnerSentAtMs,
    lastAnchoredAtMs,
  };
}

function formatTimeHms(timeSec: number, timezone?: string): string {
  if (!timeSec) return '--:--:--';
  const date = new Date(timeSec * 1000);
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return date.toISOString().slice(11, 19);
  }
}

export function buildSnowLumaPageSnapshot(params: {
  deviceId: string;
  platform: DevicePlatform;
  result: SnowLumaFilterResult;
  capturedAt?: number;
  maxChars?: number;
  redactionLevel?: RedactionLevel;
  timezone?: string;
}): PageTextSnapshot {
  const capturedAt = params.capturedAt ?? Date.now();
  const limit = clampInt(params.maxChars, 12000, 1, 50000);
  const redactionLevel: RedactionLevel = params.redactionLevel ?? 'standard';
  const { result } = params;

  const rawLines: Array<{ role: PageTextBlock['role']; text: string; bodyText?: string }> = [];
  if (result.slices.length) {
    for (const slice of result.slices) {
      const tag = slice.kind === 'group_message' ? '群' : '私聊';
      rawLines.push({
        role: 'heading',
        text: `[${tag} ${slice.conversationId}] ${slice.conversationName} (相关 ${slice.hitCount} 处 / 共 ${slice.totalMessages} 条)`,
      });
      for (let rIdx = 0; rIdx < slice.ranges.length; rIdx++) {
        if (rIdx > 0) rawLines.push({ role: 'other', text: '---' });
        for (const m of slice.ranges[rIdx]) {
          const mark = m.isOwner ? '★' : m.touchesOwner ? '→' : '·';
          const t = formatTimeHms(m.timeSec, params.timezone);
          rawLines.push({
            role: 'chat',
            text: `${mark} [${t}] ${m.senderDisplay}: ${m.text || '(空消息)'}`,
            bodyText: m.text,
          });
        }
      }
    }
  } else if (result.activeGroups.length) {
    const top = result.activeGroups
      .slice(0, 8)
      .map((g) => `${g.conversationName}(${g.count}条)`)
      .join('、');
    rawLines.push({
      role: 'body',
      text: `最近 ${result.windowMinutes} 分钟暂无主人相关发言或被@记录；活跃群：${top}`,
    });
  } else {
    rawLines.push({
      role: 'body',
      text: `最近 ${result.windowMinutes} 分钟内暂无 SnowLuma QQ 群聊记录`,
    });
  }

  const blocks: PageTextBlock[] = [];
  let redactedCount = 0;
  let used = 0;
  let truncated = false;

  for (let i = 0; i < rawLines.length; i++) {
    const item = rawLines[i];
    const rawBody = (item.bodyText ?? item.text).trim();
    const selfOtp = hasOtpKeyword(rawBody);
    const adjOtp =
      (i > 0 && hasOtpKeyword(rawLines[i - 1].bodyText ?? rawLines[i - 1].text)) ||
      (i + 1 < rawLines.length && hasOtpKeyword(rawLines[i + 1].bodyText ?? rawLines[i + 1].text));
    const redacted = redactSensitiveText(item.text, {
      hasOtpContext: selfOtp || (adjOtp && standaloneOtp.test(rawBody)),
      level: redactionLevel,
    });
    redactedCount += redacted.count;
    let text = redacted.text;
    const sep = blocks.length ? 1 : 0;
    if (used + sep + text.length > limit) {
      text = text.slice(0, Math.max(0, limit - used - sep));
      truncated = true;
    }
    if (text) {
      blocks.push({ role: item.role, text });
      used += sep + text.length;
    }
    if (truncated || used >= limit) {
      if (i + 1 < rawLines.length || truncated) truncated = true;
      break;
    }
  }

  const summaryText = blocks.map((b) => b.text).join('\n');
  const highlights = blocks
    .filter((b) => b.role === 'heading')
    .map((b) => b.text)
    .slice(0, 6);
  const pageTitle = result.slices.length
    ? `QQ 相关群聊上下文（${result.slices.length} 群 / 活跃 ${result.activeGroups.length} 群）`
    : `QQ 群聊概览（活跃 ${result.activeGroups.length} 群）`;
  const contentHash = createHash('sha256')
    .update(JSON.stringify(['qq-snowluma', pageTitle, blocks]))
    .digest('hex');

  return {
    id: randomUUID(),
    deviceId: params.deviceId,
    platform: params.platform,
    capturedAt,
    appId: 'qq-snowluma',
    appLabel: 'QQ (SnowLuma)',
    pageTitle,
    routeHint: 'snowluma://qq/anchored-context',
    summaryText,
    highlights,
    blocks,
    contentHash,
    redactedCount,
    truncated,
  };
}

export const defaultSnowLumaReader: SnowLumaDatabaseReader = async (params) => {
  const { DatabaseSync } = await loadNodeSqlite();
  if (!existsSync(params.eventsDbPath)) {
    throw new Error(`SnowLuma events database not found: ${params.eventsDbPath}`);
  }
  const groupNames = new Map<string, string>();
  if (params.identityDbPath && existsSync(params.identityDbPath)) {
    const idDb = new DatabaseSync(params.identityDbPath, { readOnly: true });
    try {
      const rows = idDb.prepare('SELECT group_id, group_name FROM groups').all() as Array<{
        group_id?: string | number;
        group_name?: string;
      }>;
      for (const r of rows) {
        const gid = normalizeUin(r.group_id);
        if (gid && typeof r.group_name === 'string' && r.group_name.trim()) {
          groupNames.set(gid, r.group_name.trim());
        }
      }
    } finally {
      idDb.close();
    }
  }

  const db = new DatabaseSync(params.eventsDbPath, { readOnly: true });
  try {
    const maxRow = db.prepare('SELECT COALESCE(MAX(cursor), 0) AS mc FROM events').get() as { mc?: number } | undefined;
    const maxCursor = Number(maxRow?.mc ?? 0);
    const rawRows = (
      params.afterCursor > 0
        ? db.prepare('SELECT cursor, body FROM events WHERE cursor > ? ORDER BY cursor ASC LIMIT ?').all(
            params.afterCursor,
            params.maxMessagesScan,
          )
        : db.prepare('SELECT cursor, body FROM events ORDER BY cursor DESC LIMIT ?').all(params.maxMessagesScan).reverse()
    ) as Array<{ cursor?: number; body?: string }>;
    const rows: SnowLumaRawEventRow[] = rawRows
      .filter((r) => typeof r.cursor === 'number' && typeof r.body === 'string')
      .map((r) => ({ cursor: r.cursor as number, body: r.body as string }));
    return { maxCursor, rows, groupNames };
  } finally {
    db.close();
  }
};

export function readSnowLumaBridgeConfig(bridgeConfigPath: string): SnowLumaBridgeConfig | null {
  if (!bridgeConfigPath || !existsSync(bridgeConfigPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(bridgeConfigPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as SnowLumaBridgeConfig) : null;
  } catch {
    return null;
  }
}

export class SnowLumaCollector implements ProgressiveCollector {
  readonly platform: DevicePlatform;
  readonly deviceId: string;
  readonly deviceName: string;
  private options: SnowLumaCollectorOptions;
  private reader: SnowLumaDatabaseReader;
  private health: CollectorHealthTracker;
  private lastSampleAt = 0;

  constructor(options: SnowLumaCollectorOptions) {
    this.options = { ...options };
    this.platform =
      options.platform ??
      (process.platform === 'win32' || process.platform === 'linux' || process.platform === 'darwin'
        ? process.platform
        : 'other');
    const resolvedOwner = this.resolveOwnerUin();
    this.deviceId = options.deviceId?.trim() || `snowluma-qq-${resolvedOwner || 'local'}`;
    this.deviceName = options.deviceName?.trim() || 'QQ (SnowLuma)';
    this.reader = options.reader ?? defaultSnowLumaReader;
    this.health = new CollectorHealthTracker(options.onWarn);
  }

  getHealth(): CollectorHealthEntry[] {
    return this.health.snapshot();
  }

  private resolveBridgeConfigPath(): string {
    if (this.options.bridgeConfigPath) return this.options.bridgeConfigPath;
    if (this.options.snowlumaDir) return join(this.options.snowlumaDir, 'config', 'native-bridge.json');
    return '';
  }

  private resolveOwnerUin(): string {
    const explicit = normalizeUin(this.options.ownerUin);
    if (explicit) return explicit;
    const cfg = readSnowLumaBridgeConfig(this.resolveBridgeConfigPath());
    return normalizeUin(cfg?.accountId);
  }

  private resolveEventsDbPath(): string {
    if (this.options.eventsDbPath) return this.options.eventsDbPath;
    if (this.options.snowlumaDir) return join(this.options.snowlumaDir, 'data', 'cortico-native.sqlite');
    return '';
  }

  private resolveIdentityDbPath(ownerUin: string): string | undefined {
    if (this.options.identityDbPath) return this.options.identityDbPath;
    if (this.options.snowlumaDir && ownerUin) {
      return join(this.options.snowlumaDir, 'data', ownerUin, 'snowluma_identity.db');
    }
    return undefined;
  }

  async scan(nowMs = Date.now()): Promise<SnowLumaFilterResult | null> {
    const eventsDbPath = this.resolveEventsDbPath();
    if (!eventsDbPath) {
      this.health.record('snowluma-collector:config', 'snowlumaDir or eventsDbPath is not configured');
      return null;
    }
    const ownerUin = this.resolveOwnerUin();
    const identityDbPath = this.resolveIdentityDbPath(ownerUin);
    const maxMessagesScan = clampInt(this.options.maxMessagesScan, 3000, 50, 20000);
    try {
      const data = await this.reader({
        eventsDbPath,
        identityDbPath,
        afterCursor: 0,
        maxMessagesScan,
      });
      this.health.clear('snowluma-collector:config');
      this.health.clear('snowluma-collector:sqlite');
      return extractAnchoredChatSlices(data.rows, {
        ownerUin,
        nowMs,
        windowMinutes: this.options.windowMinutes,
        beforeCount: this.options.beforeCount,
        afterCount: this.options.afterCount,
        includePrivate: this.options.includePrivate,
        groupAllowlist: this.options.groupAllowlist,
        groupDenylist: this.options.groupDenylist,
        groupNames: data.groupNames,
        maxGroups: this.options.maxGroups,
      });
    } catch (err) {
      this.health.record('snowluma-collector:sqlite', err);
      return null;
    }
  }

  async sampleActivity(): Promise<DeviceActivitySample | null> {
    const now = Math.max(Date.now(), this.lastSampleAt + 1);
    const result = await this.scan(now);
    if (!result) return null;
    this.lastSampleAt = now;
    const idleKnown = result.lastOwnerSentAtMs !== null && result.lastOwnerSentAtMs <= now;
    const idleMs = idleKnown ? Math.max(0, now - (result.lastOwnerSentAtMs as number)) : null;
    const title = result.slices.length
      ? `QQ 群聊（${result.slices.length} 个相关群 / ${result.activeGroups.length} 个活跃群）`
      : `QQ 群聊（活跃 ${result.activeGroups.length} 群，暂无相关发言）`;
    return {
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      platform: this.platform,
      at: now,
      appId: 'qq-snowluma',
      appLabel: 'QQ (SnowLuma)',
      title,
      idleMs,
      ...(idleKnown ? {} : { idleUnknown: true }),
      screenOn: true,
      locked: false,
      locationHint: 'qq-snowluma',
      meta: {
        source: 'snowluma',
        maxCursor: result.maxCursor,
        activeGroupCount: result.activeGroups.length,
        anchoredGroupCount: result.slices.length,
      },
    };
  }

  async capturePageText(maxChars?: number, redactionLevel?: RedactionLevel): Promise<PageTextSnapshot | null> {
    const now = Math.max(Date.now(), this.lastSampleAt);
    const result = await this.scan(now);
    if (!result) return null;
    return buildSnowLumaPageSnapshot({
      deviceId: this.deviceId,
      platform: this.platform,
      result,
      capturedAt: now,
      maxChars: maxChars ?? this.options.maxChars ?? 12000,
      redactionLevel: redactionLevel ?? this.options.redactionLevel ?? 'standard',
      timezone: this.options.timezone,
    });
  }
}

export interface SnowLumaSubscriptionSyncOptions {
  snowlumaDir?: string;
  bridgeConfigPath?: string;
  identityDbPath?: string;
  ownerUin?: string | number;
  bridgeBaseUrl?: string;
  dryRun?: boolean;
  fetchImpl?: typeof fetch;
}

export interface SnowLumaSubscriptionSyncResult {
  ok: boolean;
  dryRun: boolean;
  backupPath: string | null;
  activeGroupCount: number;
  verifiedCount: number | null;
  diskBaseCount: number;
  diskAdditionalCount: number;
  conversations: Array<{ kind: 'group'; id: number }>;
}

function backupStamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * Safely backs up native-bridge.json, subscribes all active groups from snowluma_identity.db
 * via SnowLuma's local native bridge HTTP API, and verifies both live and on-disk state.
 * Never logs or returns the bridge token.
 */
export async function syncSnowLumaGroupSubscriptions(
  options: SnowLumaSubscriptionSyncOptions,
): Promise<SnowLumaSubscriptionSyncResult> {
  const bridgeConfigPath =
    options.bridgeConfigPath ??
    (options.snowlumaDir ? join(options.snowlumaDir, 'config', 'native-bridge.json') : '');
  if (!bridgeConfigPath || !existsSync(bridgeConfigPath)) {
    throw new Error(`SnowLuma native-bridge.json not found: ${bridgeConfigPath || '(unspecified)'}`);
  }
  const cfg = JSON.parse(readFileSync(bridgeConfigPath, 'utf8')) as SnowLumaBridgeConfig;
  const ownerUin = normalizeUin(options.ownerUin ?? cfg.accountId);
  const identityDbPath =
    options.identityDbPath ??
    (options.snowlumaDir && ownerUin ? join(options.snowlumaDir, 'data', ownerUin, 'snowluma_identity.db') : '');
  if (!identityDbPath || !existsSync(identityDbPath)) {
    throw new Error(`SnowLuma identity database not found: ${identityDbPath || '(unspecified)'}`);
  }

  const { DatabaseSync } = await loadNodeSqlite();
  const db = new DatabaseSync(identityDbPath, { readOnly: true });
  let conversations: Array<{ kind: 'group'; id: number }> = [];
  try {
    const rows = db
      .prepare('SELECT group_id FROM groups WHERE active = 1 ORDER BY group_id')
      .all() as Array<{ group_id?: string | number }>;
    conversations = rows
      .map((r) => Number(r.group_id))
      .filter((id) => Number.isSafeInteger(id) && id > 0)
      .map((id) => ({ kind: 'group' as const, id }));
  } finally {
    db.close();
  }

  const diskBaseCount = Array.isArray(cfg.allowedConversations) ? cfg.allowedConversations.length : 0;
  const diskAdditionalBefore = Array.isArray(cfg.additionalConversations) ? cfg.additionalConversations.length : 0;
  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      backupPath: null,
      activeGroupCount: conversations.length,
      verifiedCount: null,
      diskBaseCount,
      diskAdditionalCount: diskAdditionalBefore,
      conversations,
    };
  }

  if (!cfg.token) throw new Error('SnowLuma native-bridge.json is missing token');
  const port = Number(cfg.port ?? 5101);
  const baseUrl = (options.bridgeBaseUrl ?? `http://127.0.0.1:${port}`).replace(/\/+$/, '');
  const backupPath = `${bridgeConfigPath}.bak-${backupStamp()}`;
  copyFileSync(bridgeConfigPath, backupPath);

  const fetcher = options.fetchImpl ?? fetch;
  const headers = {
    authorization: `Bearer ${cfg.token}`,
    'content-type': 'application/json',
  };
  const addRes = await fetcher(`${baseUrl}/native/v1/call`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ operation: 'subscription.add', input: { conversations } }),
    signal: AbortSignal.timeout(15000),
  });
  if (!addRes.ok) {
    throw new Error(`SnowLuma subscription.add failed with HTTP ${addRes.status}`);
  }
  const addJson = (await addRes.json()) as { error?: { message?: string } };
  if (addJson.error) {
    throw new Error(`SnowLuma subscription.add returned error: ${addJson.error.message ?? 'unknown'}`);
  }

  const readRes = await fetcher(`${baseUrl}/native/v1/call`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ operation: 'subscription.read', input: {} }),
    signal: AbortSignal.timeout(15000),
  });
  const readJson = readRes.ok
    ? ((await readRes.json()) as { result?: { count?: number } })
    : {};
  const verifiedCount = typeof readJson.result?.count === 'number' ? readJson.result.count : null;
  const afterCfg = JSON.parse(readFileSync(bridgeConfigPath, 'utf8')) as SnowLumaBridgeConfig;

  return {
    ok: true,
    dryRun: false,
    backupPath,
    activeGroupCount: conversations.length,
    verifiedCount,
    diskBaseCount: Array.isArray(afterCfg.allowedConversations) ? afterCfg.allowedConversations.length : 0,
    diskAdditionalCount: Array.isArray(afterCfg.additionalConversations) ? afterCfg.additionalConversations.length : 0,
    conversations,
  };
}

export async function rollbackSnowLumaSubscriptions(options: {
  bridgeConfigPath: string;
  backupPath: string;
  bridgeBaseUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; restoredAdditionalCount: number; liveSynced: boolean }> {
  if (!existsSync(options.backupPath)) {
    throw new Error(`Backup file not found: ${options.backupPath}`);
  }
  const rawBackup = readFileSync(options.backupPath, 'utf8');
  const parsed = JSON.parse(rawBackup) as SnowLumaBridgeConfig;
  const restoredAdditional = Array.isArray(parsed.additionalConversations) ? parsed.additionalConversations : [];
  let liveSynced = false;

  if (parsed.token) {
    const port = Number(parsed.port ?? 5101);
    const baseUrl = (options.bridgeBaseUrl ?? `http://127.0.0.1:${port}`).replace(/\/+$/, '');
    const fetcher = options.fetchImpl ?? fetch;
    try {
      const res = await fetcher(`${baseUrl}/native/v1/call`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${parsed.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          operation: 'subscription.replace',
          input: { conversations: restoredAdditional },
        }),
        signal: AbortSignal.timeout(10000),
      });
      liveSynced = res.ok;
    } catch {
      liveSynced = false;
    }
  }

  const tmp = `${options.bridgeConfigPath}.rollback.tmp`;
  writeFileSync(tmp, rawBackup, 'utf8');
  renameSync(tmp, options.bridgeConfigPath);
  return { ok: true, restoredAdditionalCount: restoredAdditional.length, liveSynced };
}
