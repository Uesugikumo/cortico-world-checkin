import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export type ThreadStatus = 'pending' | 'done' | 'dropped';

/** 一条「以后要问的事」。 */
export interface Thread {
  id: string;
  text: string;
  dueAt: number;
  createdAt: number;
  /** 已经提醒过这一次的时刻；有值就不再重复提醒 */
  askedAt?: number;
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
  private readonly warn?: (message: string) => void;
  private state: State;
  private corruptOnLoad = false;
  private persisted = true;
  private lastSaveError: string | null = null;

  constructor(file: string, warn?: (message: string) => void) {
    this.file = file;
    this.warn = warn;
    const loaded = load(file, warn);
    this.state = loaded.state;
    this.corruptOnLoad = loaded.corrupt;
    if (loaded.error) {
      this.persisted = false;
      this.lastSaveError = loaded.error;
    }
  }

  isPersisted(): boolean {
    return this.persisted;
  }

  lastError(): string | null {
    return this.lastSaveError;
  }

  pending(): Thread[] {
    return this.state.threads
      .filter((t) => t.status === 'pending')
      .sort((a, b) => a.dueAt - b.dueAt);
  }

  /** 到点、还没提醒过的。 */
  due(now: number): Thread[] {
    return this.pending().filter((t) => !t.askedAt && t.dueAt <= now);
  }

  add(text: string, dueAt: number): Thread {
    const th: Thread = {
      id: randomUUID(),
      text,
      dueAt,
      createdAt: Date.now(),
      status: 'pending',
    };
    this.state.threads.push(th);
    this.prune();
    this.save();
    return th;
  }

  markAsked(id: string, at: number): boolean {
    const th = this.state.threads.find((t) => t.id === id);
    if (!th || th.status !== 'pending' || th.askedAt) return false;
    th.askedAt = at;
    this.save();
    return true;
  }

  /** 按 id（支持写前几位）或按原文找一条还挂着的。 */
  find(sel: { id?: string; text?: string }): Thread | null {
    const open = this.pending();
    const id = typeof sel.id === 'string' ? sel.id.trim().replace(/^#/, '') : '';
    if (id) {
      const hit = open.find((t) => t.id === id) ?? open.find((t) => t.id.startsWith(id));
      if (hit) return hit;
    }
    const needle = typeof sel.text === 'string' ? sel.text.trim() : '';
    if (needle) {
      const hit = open.find((t) => t.text.includes(needle));
      if (hit) return hit;
    }
    return null;
  }

  close(id: string, status: 'done' | 'dropped'): Thread | null {
    const th = this.state.threads.find((t) => t.id === id);
    if (!th) return null;
    th.status = status;
    this.prune();
    this.save();
    return th;
  }

  /**
   * 自动回收过期的跟进：已经提醒过一次、却一直没结果的最多再留 `askedMs`；
   * 从来没轮到问的（比如安静时段一直跨过去）留 `unaskedMs`，免得一直挂在列表里。
   * 回收的记为 `dropped`，不是 `done`——它没被处理，只是没意义了。
   */
  sweep(now: number, askedMs: number, unaskedMs: number): Thread[] {
    const gone: Thread[] = [];
    for (const t of this.state.threads) {
      if (t.status !== 'pending') continue;
      const base = t.askedAt ?? t.dueAt;
      const ttl = t.askedAt ? askedMs : unaskedMs;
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

  save(): boolean {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      if (this.corruptOnLoad && existsSync(this.file) && statSync(this.file).isFile()) {
        const backup = `${this.file}.corrupt-${Date.now()}`;
        try {
          renameSync(this.file, backup);
          this.warn?.(`checkin: 已备份损坏的跟进文件到 ${backup}`);
        } catch (bakErr) {
          this.warn?.(`checkin: 备份损坏的跟进文件失败：${errMsg(bakErr)}`);
        }
        this.corruptOnLoad = false;
      }
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8');
      renameSync(tmp, this.file);
      this.persisted = true;
      this.lastSaveError = null;
      return true;
    } catch (err) {
      // 落盘失败不把 World 带崩，但必须显式标记未持久化并告警
      this.persisted = false;
      this.lastSaveError = errMsg(err);
      this.warn?.(`checkin: 保存跟进文件失败（${this.file}）：${this.lastSaveError}`);
      return false;
    }
  }

  private prune(): void {
    const now = Date.now();
    this.state.threads = this.state.threads
      .filter((t) => t.status === 'pending' || t.createdAt > now - KEEP_MS)
      .slice(-MAX_THREADS);
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isEnoent(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 'ENOENT');
}

function load(file: string, warn?: (message: string) => void): { state: State; corrupt: boolean; error: string | null } {
  try {
    const text = readFileSync(file, 'utf8');
    const raw = JSON.parse(text) as Partial<State>;
    const threads = Array.isArray(raw.threads)
      ? raw.threads
          .filter((t): t is Thread => !!t && typeof t === 'object' && typeof (t as Thread).id === 'string')
          .map((t) => ({
            id: t.id,
            text: typeof t.text === 'string' ? t.text : '',
            dueAt: Number.isFinite(t.dueAt) ? t.dueAt : Date.now(),
            createdAt: Number.isFinite(t.createdAt) ? t.createdAt : Date.now(),
            askedAt: Number.isFinite(t.askedAt) ? t.askedAt : undefined,
            status: t.status === 'done' || t.status === 'dropped' ? t.status : 'pending',
          }))
      : [];
    const soft = raw.soft && typeof raw.soft === 'object' ? raw.soft : EMPTY.soft;
    return {
      state: {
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
      },
      corrupt: false,
      error: null,
    };
  } catch (err) {
    if (isEnoent(err)) {
      return { state: structuredClone(EMPTY), corrupt: false, error: null };
    }
    const detail = errMsg(err);
    warn?.(`checkin: 读取跟进文件失败（${file}），已回落空状态并将在下次写入前备份原文件：${detail}`);
    return { state: structuredClone(EMPTY), corrupt: true, error: detail };
  }
}
