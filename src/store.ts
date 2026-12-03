import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export type ThreadStatus = 'pending' | 'done' | 'dropped';

/**
 * 一条跟进最多问几次。
 *
 * 到点只问一次是不够的：人可能正在忙、可能刚说完话、可能整晚都在安静时段——
 * 那一次没问出口，这条跟进就等于没存在过。所以给它三次机会，问不到再放弃。
 */
export const MAX_TRIES = 3;

/**
 * 第 n 次问完之后，隔多久才允许问下一次（退避）。
 * 一次都没问过时不看这个，只看 `dueAt`。
 */
const RETRY_GAPS = [90 * 60_000, 3 * 3_600_000];

/** 一条「以后要问的事」。 */
export interface Thread {
  id: string;
  text: string;
  dueAt: number;
  createdAt: number;
  /** 问过几次；0 = 还没轮到 */
  tries: number;
  /** 上次问的时刻，用来算退避 */
  lastAskAt?: number;
  /** 当时的语境。`text` 写得够清楚时可以不给 */
  context?: string;
  /** 结掉时记下的结果：他怎么说、事情怎么样了 */
  result?: string;
  /** 结掉的时刻。判断「最近有结果的」按它算，不按问的时刻 */
  closedAt?: number;
  status: ThreadStatus;
}

/** 搭话（副通道）的账本：今天说了几条、上次是什么时候、被无视过几次。 */
export interface SoftStats {
  day: string;
  count: number;
  lastAt: number;
  ignored: number;
  /** 今天每次搭话的时刻，用来算「每小时最多几条」 */
  at: number[];
}

interface State {
  version: 1;
  threads: Thread[];
  soft: SoftStats;
}

const EMPTY: State = {
  version: 1,
  threads: [],
  soft: { day: '', count: 0, lastAt: 0, ignored: 0, at: [] },
};

/** 太久以前结掉的事留个短尾巴就够了，别让文件一直长。 */
const KEEP_MS = 30 * 24 * 60 * 60_000;
const MAX_THREADS = 200;
/** 「每小时几条」只需要最近几小时的记录 */
const MAX_SOFT_AT = 64;

export class ThreadStore {
  private readonly file: string;
  private state: State;

  constructor(file: string) {
    this.file = file;
    this.state = load(file);
  }

  pending(): Thread[] {
    return this.state.threads
      .filter((t) => t.status === 'pending')
      .sort((a, b) => a.dueAt - b.dueAt);
  }

  /**
   * 现在该提的那些：到点了、还没问够次数、而且离上次问够久了。
   *
   * 跟旧版最大的差别是「问过不等于作废」——`tries` 才是判据，
   * 上次没问出口（人在忙、安静时段、被别的由头打断）还有下一次。
   */
  due(now: number): Thread[] {
    return this.pending().filter((t) => {
      if (t.dueAt > now) return false;
      if (t.tries >= MAX_TRIES) return false;
      if (t.lastAskAt && t.tries > 0) {
        const gap = RETRY_GAPS[Math.min(t.tries - 1, RETRY_GAPS.length - 1)] ?? RETRY_GAPS[0]!;
        if (now - t.lastAskAt < gap) return false;
      }
      return true;
    });
  }

  add(text: string, dueAt: number, context = ''): Thread {
    const th: Thread = {
      id: randomUUID(),
      text,
      dueAt,
      createdAt: Date.now(),
      tries: 0,
      status: 'pending',
      ...(context ? { context } : {}),
    };
    this.state.threads.push(th);
    this.prune();
    this.save();
    return th;
  }

  /**
   * 记一次「已经提过」。
   * 调用点必须在由头**真的递出去之后**——递失败不该消耗一次机会。
   */
  ask(id: string, at: number): boolean {
    const th = this.state.threads.find((t) => t.id === id);
    if (!th || th.status !== 'pending' || th.tries >= MAX_TRIES) return false;
    th.tries += 1;
    th.lastAskAt = at;
    this.save();
    return true;
  }

  /**
   * 按 id（支持写前几位）或按一句话找一条还挂着的。
   *
   * 「按一句话」是给「他随口说一句『赶车那条结了』」用的：先试双向包含，
   * 不行再按字重合度挑最像的那条。不做语义理解，只是别因为措辞不一样就找不到。
   * 要看「有多确定」用 `match()`；这里只返回结果。
   */
  find(sel: { id?: string; text?: string }): Thread | null {
    const open = this.pending();
    const id = typeof sel.id === 'string' ? sel.id.trim().replace(/^#/, '') : '';
    if (id) {
      const hit = open.find((t) => t.id === id) ?? open.find((t) => t.id.startsWith(id));
      if (hit) return hit;
    }
    const needle = typeof sel.text === 'string' ? sel.text.trim() : '';
    if (!needle) return null;
    return this.match(needle).best;
  }

  /**
   * 按一句话找最像的一条，同时告诉调用方「有多确定」。
   *
   * 拿不准的时候宁可让模型再问一句，也别默默结错一条——
   * 结错是静默的，模型会以为办好了，那条跟进从此不会再提。
   */
  match(needle: string): { best: Thread | null; score: number; second: Thread | null } {
    // 空 text 的历史脏数据不参与匹配：`q.includes('')` 恒真，会把任意查询都吸走
    const open = this.pending().filter((t) => t.text.trim() !== '');
    const q = needle.trim();
    if (!q) return { best: null, score: 0, second: null };
    const direct = open.filter((t) => {
      const text = t.text.trim();
      return text.includes(q) || q.includes(text);
    });
    if (direct.length) {
      const exact = direct.filter((t) => t.text.trim() === q);
      // 原文完全相等就是它，不因为别的条目也包含这几个字就动摇
      if (exact.length === 1) return { best: exact[0]!, score: 1, second: null };
      // 两条以上都直接包含：置信度压到 0.6 以下，让调用方回去问一句，别静默结错
      return {
        best: direct[0]!,
        score: direct.length > 1 ? 0.5 : 1,
        second: direct[1] ?? null,
      };
    }
    let best: Thread | null = null;
    let second: Thread | null = null;
    let bestScore = 0;
    let secondScore = 0;
    for (const t of open) {
      const score = overlap(q, t.text);
      if (score > bestScore) {
        second = best;
        secondScore = bestScore;
        best = t;
        bestScore = score;
      } else if (score > secondScore) {
        second = t;
        secondScore = score;
      }
    }
    return { best: bestScore >= 0.3 ? best : null, score: bestScore, second };
  }

  close(id: string, status: 'done' | 'dropped', result = '', at = Date.now()): Thread | null {
    const th = this.state.threads.find((t) => t.id === id);
    if (!th) return null;
    th.status = status;
    th.closedAt = at;
    const trimmed = result.trim();
    if (trimmed) th.result = trimmed;
    this.prune();
    this.save();
    return th;
  }

  /**
   * 最近几条**有结果**的跟进。
   *
   * `sinceMs` 给了就只算这段时间内结掉的——心事那边要的是「最近想到过什么」，
   * 三个月前的结果翻出来反而干扰。
   */
  recentDone(limit = 3, sinceMs = 0): Thread[] {
    const from = sinceMs > 0 ? Date.now() - sinceMs : 0;
    return this.state.threads
      .filter((t) => t.status === 'done' && t.result && (t.closedAt ?? 0) >= from)
      .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))
      .slice(0, Math.max(1, limit));
  }

  /**
   * 自动回收过期的跟进。三条线分开算：
   *
   * - 一次都没轮到的（比如整夜在安静时段）：从 `dueAt` 起留 `unaskedMs`，别一直挂着
   * - 问过但还没问够：从上次问起留 `midMs`——正常情况退避会在 3 小时内把它捞回来，
   *   能走到这里基本是宿主关了几天
   * - 问够 `MAX_TRIES` 次还是没结果：从上次问起留 `exhaustedMs`，然后放弃
   *
   * 回收的记为 `dropped`，不是 `done`——它没被处理，只是问到上限了。
   */
  sweep(
    now: number,
    opts: { exhaustedMs: number; midMs: number; unaskedMs: number },
  ): Thread[] {
    const gone: Thread[] = [];
    for (const t of this.state.threads) {
      if (t.status !== 'pending') continue;
      const base = t.tries > 0 ? (t.lastAskAt ?? t.dueAt) : t.dueAt;
      const ttl =
        t.tries === 0 ? opts.unaskedMs : t.tries >= MAX_TRIES ? opts.exhaustedMs : opts.midMs;
      if (now - base > ttl) {
        t.status = 'dropped';
        gone.push(t);
      }
    }
    if (gone.length) {
      this.prune();
      this.save();
    }
    return gone;
  }

  soft(): SoftStats {
    return this.state.soft;
  }

  /** 换日就把今天说的条数清零（上次时刻和退避要留着）。 */
  rollDay(day: string): void {
    if (this.state.soft.day === day) return;
    this.state.soft = { day, count: 0, lastAt: this.state.soft.lastAt, ignored: this.state.soft.ignored, at: [] };
    this.save();
  }

  /** 最近 windowMs 里搭过几条（今天的账）。 */
  countSince(now: number, windowMs: number): number {
    const from = now - windowMs;
    return this.state.soft.at.filter((t) => t > from).length;
  }

  markSoft(day: string, at: number, ignored: number): void {
    const s = this.state.soft;
    const today = s.day === day;
    s.count = today ? s.count + 1 : 1;
    s.day = day;
    s.lastAt = at;
    s.ignored = Math.max(0, ignored);
    const keep = today ? s.at : [];
    s.at = [...keep, at].slice(-MAX_SOFT_AT);
    this.save();
  }

  save(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8');
      renameSync(tmp, this.file);
    } catch {
      // 落盘失败不该把 World 带崩；内存里的记录继续用
    }
  }

  private prune(): void {
    const now = Date.now();
    this.state.threads = this.state.threads
      .filter((t) => t.status === 'pending' || t.createdAt > now - KEEP_MS)
      .slice(-MAX_THREADS);
  }
}

/**
 * 两句话的字面重合度（0~1）：中文按 2-gram 切，拿短的那边当分母。
 * 只用来在「他说的话」和「记下的原文」之间挑最像的一条，不做语义理解。
 */
function overlap(a: string, b: string): number {
  const grams = (s: string): Set<string> => {
    const out = new Set<string>();
    const clean = s.replace(/\s+/g, '');
    for (let i = 0; i + 1 < clean.length; i += 1) out.add(clean.slice(i, i + 2));
    return out;
  };
  const ga = grams(a);
  const gb = grams(b);
  if (!ga.size || !gb.size) return 0;
  let hit = 0;
  for (const g of ga) if (gb.has(g)) hit += 1;
  return hit / Math.min(ga.size, gb.size);
}

function load(file: string): State {
  try {
    if (!existsSync(file)) return structuredClone(EMPTY);
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<State>;
    const threads = Array.isArray(raw.threads)
      ? raw.threads
          .filter(
            (t): t is Record<string, unknown> =>
              !!t && typeof t === 'object' && typeof (t as Record<string, unknown>).id === 'string',
          )
          .map((t) => {
            // 旧版只有一个 `askedAt`：有值就说明问过一次，推成 tries=1，
            // 否则升级后所有历史跟进会一次性全部重新提醒。
            const legacyAsked = Number.isFinite(t.askedAt) ? (t.askedAt as number) : 0;
            const lastAskAt = Number.isFinite(t.lastAskAt)
              ? (t.lastAskAt as number)
              : legacyAsked || undefined;
            const createdAt = Number.isFinite(t.createdAt) ? (t.createdAt as number) : Date.now();
            const status: ThreadStatus =
              t.status === 'done' || t.status === 'dropped' ? t.status : 'pending';
            return {
              id: String(t.id),
              text: typeof t.text === 'string' ? t.text : '',
              dueAt: Number.isFinite(t.dueAt) ? (t.dueAt as number) : Date.now(),
              createdAt,
              tries: Number.isFinite(t.tries) ? (t.tries as number) : legacyAsked ? 1 : 0,
              lastAskAt,
              // 旧数据没有 closedAt：结掉的按最后一次问的时刻倒推，别让它变成 0 排到最后
              closedAt: Number.isFinite(t.closedAt)
                ? (t.closedAt as number)
                : status === 'pending'
                  ? undefined
                  : (lastAskAt ?? createdAt),
              context: typeof t.context === 'string' && t.context ? t.context : undefined,
              result: typeof t.result === 'string' && t.result ? t.result : undefined,
              status,
            };
          })
      : [];
    const soft = raw.soft && typeof raw.soft === 'object' ? raw.soft : EMPTY.soft;
    return {
      version: 1,
      threads,
      soft: {
        day: typeof soft.day === 'string' ? soft.day : '',
        count: Number.isFinite(soft.count) ? soft.count : 0,
        lastAt: Number.isFinite(soft.lastAt) ? soft.lastAt : 0,
        ignored: Number.isFinite(soft.ignored) ? soft.ignored : 0,
        at: Array.isArray(soft.at)
          ? soft.at.filter((t): t is number => Number.isFinite(t)).slice(-MAX_SOFT_AT)
          : [],
      },
    };
  } catch {
    return structuredClone(EMPTY);
  }
}
