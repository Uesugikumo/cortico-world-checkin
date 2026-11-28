import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import type { EventEnvelope, WorldHost } from 'cortico/core/types.ts';
import type { CheckinConfigSection } from './config.ts';

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 桌宠自己记对话用的类型；`meta.kind === 'say'` 的就是冒出去的气泡 */
const SELF_TYPE = 'desktop-pet.self';
/** QQ 那边的消息事件；只用来认「最近跟谁私聊」，不转发它 */
const CHAT_TYPE = 'qq.message';
/** QQ world 的 source id；先按它查，查不到再全库翻 */
const QQ_SOURCE = 'qqbot';
/** 老配置里没有这个键时的兜底：SnowLuma / NapCat 的默认 HTTP 口 */
const DEFAULT_API = 'http://127.0.0.1:3000';
/** 一次最多读多少条事件（30 秒一跳，正常远少于这个数） */
const MAX_PER_PUMP = 200;
/** 攒着还没发出去的最多几条，超了丢最老的，免得网断了攒成山 */
const MAX_PENDING = 40;
const SEND_TIMEOUT_MS = 5_000;
/** 同一事件 ID/游标这么久之内不重复发（防止游标回退时补发同一事件，但不拦截真实的重复发言） */
const DEDUPE_MS = 10 * 60_000;
/** 攒了这么久还没发出去的就丢了，人也早回来了 */
const STALE_PENDING_MS = 6 * 3_600_000;
/** 「没找到发给谁」这类没法做事的原因，最多这么频繁地念一次 */
const WARN_EVERY_MS = 10 * 60_000;
/** 最近发过的事件 ID 上限，只在内存与状态文件里 */
const RECENT_MAX = 64;

/** 仅移除协议明确定义的动作/表情标签，不误伤正文中的【会议通知】或 <T> / 比较表达式 */
const PROTOCOL_ACTION_TAG_RE =
  /【(?:动作|表情|情绪|姿态|动画|音效|语音)\s*[:：=][^】]{0,60}】|<(?:action|motion|expr|expression|emotion|pose|anim|mood|sfx|voice)\s*[:=][^<>]{0,60}>/gi;

interface Pending {
  eventId?: string;
  text: string;
  at: number;
}

interface RecentEvent {
  id: string;
  at: number;
}

interface RelayState {
  /** 读到哪个游标了；null = 还没初始化（从「现在」开始，不补历史） */
  cursor: number | null;
  pending: Pending[];
  recentIds: RecentEvent[];
  /** 上一次认到的私聊号；事件库里暂时翻不到时拿它顶上 */
  target?: string;
}

function emptyState(): RelayState {
  return { cursor: null, pending: [], recentIds: [] };
}

function isEnoent(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 'ENOENT');
}

function loadState(file: string, warn: (message: string) => void): { state: RelayState; corrupt: boolean } {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<RelayState>;
    return {
      state: {
        cursor: typeof raw.cursor === 'number' ? raw.cursor : null,
        pending: Array.isArray(raw.pending) ? raw.pending.filter(isPending) : [],
        recentIds: Array.isArray(raw.recentIds) ? raw.recentIds.filter(isRecentEvent) : [],
        target: typeof raw.target === 'string' && raw.target ? raw.target : undefined,
      },
      corrupt: false,
    };
  } catch (err) {
    if (isEnoent(err)) return { state: emptyState(), corrupt: false };
    warn(`checkin: 读取转 QQ 状态文件失败（${file}），已重置并将在下次保存前备份原文件：${msg(err)}`);
    return { state: emptyState(), corrupt: true };
  }
}

function isPending(x: unknown): x is Pending {
  const p = x as Pending | null;
  return !!p && typeof p.text === 'string' && typeof p.at === 'number' && (p.eventId === undefined || typeof p.eventId === 'string');
}

function isRecentEvent(x: unknown): x is RecentEvent {
  const r = x as RecentEvent | null;
  return !!r && typeof r.id === 'string' && r.id.length > 0 && typeof r.at === 'number';
}

function eventKey(e: EventEnvelope): string | null {
  const rec = e as unknown as { id?: unknown; cursor?: unknown; ts?: unknown };
  if (typeof rec.id === 'string' && rec.id.trim()) return `id:${rec.id.trim()}`;
  if (typeof rec.cursor === 'number' && Number.isFinite(rec.cursor)) return `cursor:${rec.cursor}`;
  if (typeof rec.ts === 'string' && rec.ts.trim()) return `ts:${rec.ts.trim()}`;
  return null;
}

/** 仅移除协议明确定义的动作/表情标签，保留正常正文中的【…】与<…>。 */
export function cleanRelayText(raw: string): string {
  return raw
    .replace(PROTOCOL_ACTION_TAG_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 把桌宠冒出来的话抄一份到 QQ。
 *
 * 走的是本机 OneBot 的 HTTP 接口（SnowLuma / NapCat 都是这个形状），不开 WS：
 * 宿主那边的 qqbot 已经占着 WS，这里只借一条短连接 `send_private_msg`，两边互不影响。
 *
 * 读的是事件库而不是工具调用：`pet_say` 说完会往 `desktop-pet.self` 里记一条
 * `meta.kind === 'say'`，正文就是气泡里那句话。所以模型用别的写法绕开也照样抄得到。
 */
export class QqRelay {
  private state: RelayState;
  private corruptOnLoad = false;
  private lastWarnAt = 0;
  private lastWarn = '';

  private readonly file: string;
  private readonly warn: (message: string) => void;

  constructor(
    file: string,
    warn: (message: string) => void,
  ) {
    this.file = file;
    this.warn = warn;
    const loaded = loadState(file, warn);
    this.state = loaded.state;
    this.corruptOnLoad = loaded.corrupt;
  }

  /** 两个开关任意一个开着才算「要抄」。 */
  static enabled(cfg: CheckinConfigSection): boolean {
    return cfg.relayAlways === true || cfg.relayAway === true;
  }

  save(): boolean {
    try {
      if (this.corruptOnLoad && existsSync(this.file) && statSync(this.file).isFile()) {
        const backup = `${this.file}.corrupt-${Date.now()}`;
        try {
          renameSync(this.file, backup);
          this.warn(`checkin: 已备份损坏的转 QQ 状态文件到 ${backup}`);
        } catch (bakErr) {
          this.warn(`checkin: 备份损坏的转 QQ 状态文件失败：${msg(bakErr)}`);
        }
        this.corruptOnLoad = false;
      }
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.state), 'utf8');
      renameSync(tmp, this.file);
      return true;
    } catch (err) {
      this.warn(`checkin: 转 QQ 的游标没存下来：${msg(err)}`);
      return false;
    }
  }

  /**
   * 一跳干完：读新事件 → 排队 → 逐条发。
   * `active` 是「这一跳该不该抄」（离开才转 / 全都转），关着的时候只把游标推到现在，
   * 这样下一趟打开不会把人在的时候说的话补发出去。
   */
  async pump(host: WorldHost, cfg: CheckinConfigSection, active: boolean, now: number): Promise<void> {
    const latest = host.store.latestCursor();

    if (!QqRelay.enabled(cfg)) {
      if (this.state.cursor !== null) {
        this.state.cursor = latest;
        this.state.pending = [];
        this.save();
      }
      return;
    }

    if (this.state.cursor === null) {
      // 第一次跑：从现在开始，不补历史
      this.state.cursor = latest;
      this.save();
      return;
    }

    if (!active) {
      // 不抄的时段：游标跟上，攒着的丢掉——人都回来了，气泡他也看见了
      if (this.state.cursor !== latest || this.state.pending.length) {
        this.state.cursor = latest;
        this.state.pending = [];
        this.save();
      }
      return;
    }

    const target = this.target(host, cfg);
    const api = String(cfg.relayApi || DEFAULT_API).trim();
    if (!api || !target) {
      this.note(!api ? '没有配 OneBot 地址' : '不知道发给谁（填个号，或者先跟我私聊一句）', now);
      return;
    }

    if (latest > this.state.cursor) {
      let events: EventEnvelope[];
      try {
        events = host.store.range({ fromCursor: this.state.cursor + 1, toCursor: latest, limit: MAX_PER_PUMP });
      } catch (err) {
        this.warn(`checkin: 读事件库失败，这一跳没抄：${msg(err)}`);
        return;
      }
      if (events.length >= MAX_PER_PUMP) {
        this.warn(`checkin: 攒了 ${events.length} 条事件（上限 ${MAX_PER_PUMP}），只抄了最后一段`);
      }
      for (const e of events) this.collect(e, now);
      this.state.cursor = latest;
      this.save();
    }

    await this.flush(api, String(cfg.relayToken ?? '').trim(), target, now);
  }

  /** 把一条事件里该抄的话收进队列（按事件 ID/游标去重，保留真实的重复发言）。 */
  private collect(e: EventEnvelope, now: number): void {
    if (e.type !== SELF_TYPE) return;
    const meta = e.meta as { kind?: unknown } | undefined;
    if (meta?.kind !== 'say') return;
    const text = cleanRelayText(typeof e.text === 'string' ? e.text : '');
    if (!text) return;
    const key = eventKey(e);
    if (key) {
      if (this.state.pending.some((p) => p.eventId === key)) return;
      if (this.state.recentIds.some((r) => r.id === key && now - r.at < DEDUPE_MS)) return;
    }
    this.state.pending.push({ ...(key ? { eventId: key } : {}), text, at: now });
    if (this.state.pending.length > MAX_PENDING) {
      const dropped = this.state.pending.splice(0, this.state.pending.length - MAX_PENDING);
      this.warn(`checkin: 转 QQ 的队列满了，丢了 ${dropped.length} 条旧的`);
    }
  }

  /** 逐条发；发不出去就留着下一跳再试（网断一会儿不至于把话吞了）。 */
  private async flush(api: string, token: string, target: string, now: number): Promise<void> {
    while (this.state.pending.length) {
      const head = this.state.pending[0]!;
      if (now - head.at > STALE_PENDING_MS) {
        this.state.pending.shift();
        this.warn('checkin: 转 QQ 的队列里有太旧的，丢了');
        this.save();
        continue;
      }
      try {
        await sendPrivate(api, token, target, head.text);
      } catch (err) {
        this.warn(`checkin: 转 QQ 没发出去，攒着下一跳再试：${msg(err)}`);
        break;
      }
      this.state.pending.shift();
      if (head.eventId) {
        this.state.recentIds.push({ id: head.eventId, at: now });
        if (this.state.recentIds.length > RECENT_MAX) {
          this.state.recentIds.splice(0, this.state.recentIds.length - RECENT_MAX);
        }
      }
      this.save();
    }
  }

  /** 配了号就用号；没配就用「最近一次跟我私聊」的那个号（认不到就拿上次认到的）。 */
  private target(host: WorldHost, cfg: CheckinConfigSection): string {
    const fixed = String(cfg.relayTarget ?? '').trim();
    if (fixed) return fixed;
    for (const query of [{ source: QQ_SOURCE, limit: 200 }, { limit: 200 }]) {
      try {
        const events = host.store.range(query);
        for (let i = events.length - 1; i >= 0; i--) {
          const e = events[i]!;
          if (e.type !== CHAT_TYPE) continue;
          const conv = (e.meta as { conv?: unknown } | undefined)?.conv;
          if (typeof conv === 'string' && conv.startsWith('private:')) {
            const id = conv.slice('private:'.length);
            if (id !== this.state.target) {
              this.state.target = id;
              this.save();
            }
            return id;
          }
        }
      } catch {
        // 这个查法不行就换下一种
      }
    }
    return this.state.target ?? '';
  }

  /** 同样的原因不重复念：只在内容变了、或者过了十分钟再说一次。 */
  private note(reason: string, now: number): void {
    if (this.lastWarn === reason && now - this.lastWarnAt < WARN_EVERY_MS) return;
    this.lastWarn = reason;
    this.lastWarnAt = now;
    this.warn(`checkin: 转 QQ 没做成，${reason}`);
  }
}

/** 一条 OneBot v11 `send_private_msg`。 */
async function sendPrivate(api: string, token: string, target: string, text: string): Promise<void> {
  const id = Number(target);
  if (!Number.isFinite(id) || id <= 0) throw new Error(`「${target}」不像 QQ 号`);
  const url = `${api.replace(/\/+$/, '')}/send_private_msg`;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ user_id: id, message: text }),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  const raw = await res.text();
  let ok = res.ok;
  let detail = `HTTP ${res.status}`;
  try {
    const body = JSON.parse(raw) as { status?: unknown; retcode?: unknown };
    ok = ok && (body.status === 'ok' || body.retcode === 0);
    if (body.retcode !== undefined) detail += ` retcode=${String(body.retcode)}`;
  } catch {
    // 不是 JSON 就只报状态码
  }
  if (!ok) throw new Error(`${detail}: ${raw.slice(0, 120)}`);
}
