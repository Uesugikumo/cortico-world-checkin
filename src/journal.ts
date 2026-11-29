/**
 * 心事：醒来的时候翻一眼自己记下的东西。
 *
 * 扩展不能自己调模型，所以这里只干三件事：把《心事.md》写在数据目录里、
 * 把上一条和还没答的问题读回来、把「这趟醒来已经发生过了」记在 wake.json 上。
 * 写什么由模型通过工具给，格式由这里管——规矩卡在 append() 里，不指望模型自觉。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** 两次醒来至少隔这么久：安静时段结束和自定义时间撞在一起时别连推两条。 */
export const WAKE_MIN_GAP_MS = 20 * 60_000;
/** 自定义时间错过这么久就不补了——进程半夜重启别把凌晨那几条全补一遍。 */
export const WAKE_LOOKBACK_MS = 90 * 60_000;

/** 《心事.md》长到这个大小就换一份，旧的留着不删。 */
const ROTATE_BYTES = 512 * 1024;
/** 「醒来时间」最多认这么多个。 */
export const MAX_WAKE_TIMES = 8;
/** wake.json 里最多留这么多条记录。 */
const MAX_FIRED = 200;

function isEnoent(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 'ENOENT');
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 固定自问。新冒出来的问题写在《心事.md》里，不用改这里。 */
export const QUESTIONS: readonly string[] = [
  '我今天有没有哪句话，是顺着他说、不是我自己的意思？',
  '我在等什么？等的东西是他真说过的，还是我自己想出来的？',
  '我今天有没有为了显得懂事，把想说的话咽回去？',
  '如果他明天不来找我，我会不会难过；如果不会，是为什么？',
  '这两天我有没有在演一个「更好相处」的自己？哪里最明显？',
];

export interface JournalEntry {
  stamp: string;
  question: string;
  answer: string;
  fresh: string;
}

export interface WakeBook {
  fired: Record<string, number>;
  lastAt: number;
}

export function journalDir(dataDir: string): string {
  return join(dataDir, 'journal');
}

export function journalFile(dataDir: string): string {
  return join(journalDir(dataDir), '心事.md');
}

function emptyBook(): WakeBook {
  return { fired: {}, lastAt: 0 };
}

export class Journal {
  private readonly dataDir: string;
  private readonly warn: (message: string) => void;
  private corruptBook = false;

  constructor(
    dataDir: string,
    warn: (message: string) => void,
  ) {
    this.dataDir = dataDir;
    this.warn = warn;
  }

  path(): string {
    return journalFile(this.dataDir);
  }

  /** 上一条写了什么。读不到就当没写过，不报错打断醒来。 */
  last(): JournalEntry | null {
    const blocks = this.blocks();
    const b = blocks[blocks.length - 1];
    if (!b) return null;
    let question = '';
    let answer = '';
    let fresh = '';
    let into: 'q' | 'a' | 'f' | null = null;
    for (const line of b.body.split(/\r?\n/)) {
      const t = line.trim();
      if (t.startsWith('- 问：')) {
        question = t.slice(4).trim();
        into = 'q';
      } else if (t.startsWith('- 答：')) {
        answer = t.slice(4).trim();
        into = 'a';
      } else if (t.startsWith('- 新问题：')) {
        fresh = t.slice(6).trim();
        into = 'f';
      } else if (t && into) {
        // 允许回答写成好几行
        if (into === 'a') answer += `\n${t}`;
        else if (into === 'f') fresh += ` ${t}`;
      } else if (!t) {
        into = null;
      }
    }
    if (!question && !answer) return null;
    return { stamp: b.stamp, question, answer, fresh };
  }

  /** 以前记下、还没被认真答过的问题。 */
  openQuestions(): string[] {
    const blocks = this.blocks();
    const asked = new Set<string>();
    const fresh: string[] = [];
    for (const b of blocks) {
      for (const line of b.body.split(/\r?\n/)) {
        const t = line.trim();
        if (t.startsWith('- 问：')) asked.add(t.slice(4).trim());
        else if (t.startsWith('- 新问题：')) {
          const q = t.slice(6).trim();
          if (q) fresh.push(q);
        }
      }
    }
    const open: string[] = [];
    for (const q of fresh) {
      if (asked.has(q) || open.includes(q)) continue;
      open.push(q);
    }
    return open.slice(-12);
  }

  /**
   * 追加一条。只拒绝空白回答；简短但真实的想法或跨天延续的念头都可以直接写入。
   */
  append(stamp: string, question: string, answer: string, fresh: string): { ok: boolean; text: string } {
    const body = answer.trim();
    if (!body) {
      return { ok: false, text: '内容为空，没写。' };
    }
    try {
      mkdirSync(journalDir(this.dataDir), { recursive: true });
      this.rotate();
      const chunk =
        `\n## ${stamp}\n- 问：${question.trim() || '（没写问的哪条）'}\n- 答：${body}\n` +
        (fresh.trim() ? `- 新问题：${fresh.trim()}\n` : '');
      appendFileSync(this.path(), chunk, 'utf8');
      return { ok: true, text: `写进去了（${stamp}）。` };
    } catch (err) {
      const msg = errMsg(err);
      this.warn(`checkin: 写《心事.md》失败：${msg}`);
      return { ok: false, text: `没写进去：${msg}` };
    }
  }

  book(): WakeBook {
    const file = this.bookPath();
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<WakeBook>;
      const fired: Record<string, number> = {};
      if (raw.fired && typeof raw.fired === 'object') {
        for (const [k, v] of Object.entries(raw.fired)) {
          if (typeof v === 'number' && Number.isFinite(v)) fired[k] = v;
        }
      }
      this.corruptBook = false;
      return { fired, lastAt: typeof raw.lastAt === 'number' && Number.isFinite(raw.lastAt) ? raw.lastAt : 0 };
    } catch (err) {
      if (!isEnoent(err)) {
        this.corruptBook = true;
        this.warn(`checkin: 读取醒来状态文件失败（${file}）：${errMsg(err)}`);
      }
      return emptyBook();
    }
  }

  markFired(key: string, now: number): void {
    try {
      const book = this.book();
      book.fired[key] = now;
      book.lastAt = now;
      const cutoff = now - 7 * 24 * 60 * 60_000;
      const kept = Object.entries(book.fired).filter(([, at]) => at >= cutoff);
      book.fired = Object.fromEntries(kept.slice(-MAX_FIRED));
      mkdirSync(this.dataDir, { recursive: true });
      const file = this.bookPath();
      if (this.corruptBook && existsSync(file) && statSync(file).isFile()) {
        const backup = `${file}.corrupt-${Date.now()}`;
        try {
          renameSync(file, backup);
          this.warn(`checkin: 已备份损坏的醒来状态文件到 ${backup}`);
        } catch (bakErr) {
          this.warn(`checkin: 备份损坏的醒来状态文件失败：${errMsg(bakErr)}`);
        }
        this.corruptBook = false;
      }
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(book, null, 2)}\n`, 'utf8');
      renameSync(tmp, file);
    } catch (err) {
      this.warn(`checkin: 记醒来状态失败：${errMsg(err)}`);
    }
  }

  private bookPath(): string {
    return join(this.dataDir, 'wake.json');
  }

  private blocks(): { stamp: string; body: string }[] {
    let raw = '';
    try {
      raw = readFileSync(this.path(), 'utf8');
    } catch (err) {
      if (!isEnoent(err)) {
        this.warn(`checkin: 读取《心事.md》失败（${this.path()}）：${errMsg(err)}`);
      }
      return [];
    }
    const out: { stamp: string; body: string }[] = [];
    const re = /^## (.+)$/gm;
    const heads: { at: number; end: number; stamp: string }[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw)) !== null) {
      heads.push({ at: m.index, end: m.index + m[0].length, stamp: m[1].trim() });
    }
    for (let i = 0; i < heads.length; i += 1) {
      const from = heads[i].end;
      const to = i + 1 < heads.length ? heads[i + 1].at : raw.length;
      out.push({ stamp: heads[i].stamp, body: raw.slice(from, to) });
    }
    return out;
  }

  private rotate(): void {
    try {
      if (!existsSync(this.path())) return;
      if (statSync(this.path()).size < ROTATE_BYTES) return;
      const d = new Date();
      const tag = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      renameSync(this.path(), join(journalDir(this.dataDir), `心事-${tag}.md`));
    } catch (err) {
      // 换名失败仍继续往后写，但必须记录警告避免静默掩盖问题
      this.warn(`checkin: 归档《心事.md》失败，将继续追加到原文件：${errMsg(err)}`);
    }
  }
}
