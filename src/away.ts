/**
 * 离开计划与「这一趟离开」的持久状态。
 *
 * 为什么要单独存：远程操作会让键鼠看起来像本地输入，一次输入就把「离开」结束掉，
 * 之后又离开就会再问一遍。这里把计划和这趟的编号落盘，重启也不丢。
 * 只存时间和一句原因，不存任何屏幕内容。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface AwayPlan {
  /** 计划到什么时候（毫秒时间戳） */
  until: number;
  /** 去干什么，一句；可以空 */
  reason: string;
  /** 会不会远程操作这台电脑（只影响文案，不影响判定） */
  remote: boolean;
  /** 什么时候说的 */
  declaredAt: number;
  /** 计划还没到期、但连续在场够了，问过一次「提前回来了？」 */
  earlyAskedAt?: number;
  /** 到期还没回来，递过一次关心 */
  expiryAskedAt?: number;
}

export interface AwayTrip {
  /** 这趟离开从什么时候算起 */
  startedAt: number;
  /** 这趟已经问过「去哪了」 */
  askedAt?: number;
  /** 这趟回来时已经打过招呼 */
  greetedAt?: number;
  /** 这趟结束（确认回来）的时刻；有值就不再算进行中的一趟 */
  closedAt?: number;
}

interface State {
  version: 1;
  plan?: AwayPlan;
  trip?: AwayTrip;
}

const EMPTY: State = { version: 1 };

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function load(file: string): State {
  try {
    if (!existsSync(file)) return { ...EMPTY };
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<State>;
    const p = raw.plan as Partial<AwayPlan> | undefined;
    const plan: AwayPlan | undefined =
      p && num(p.until) !== undefined && num(p.declaredAt) !== undefined
        ? {
            until: num(p.until)!,
            declaredAt: num(p.declaredAt)!,
            reason: typeof p.reason === 'string' ? p.reason : '',
            remote: p.remote === true,
            ...(num(p.earlyAskedAt) !== undefined ? { earlyAskedAt: num(p.earlyAskedAt) } : {}),
            ...(num(p.expiryAskedAt) !== undefined ? { expiryAskedAt: num(p.expiryAskedAt) } : {}),
          }
        : undefined;
    const t = raw.trip as Partial<AwayTrip> | undefined;
    const trip: AwayTrip | undefined =
      t && num(t.startedAt) !== undefined
        ? {
            startedAt: num(t.startedAt)!,
            ...(num(t.askedAt) !== undefined ? { askedAt: num(t.askedAt) } : {}),
            ...(num(t.greetedAt) !== undefined ? { greetedAt: num(t.greetedAt) } : {}),
            ...(num(t.closedAt) !== undefined ? { closedAt: num(t.closedAt) } : {}),
          }
        : undefined;
    return { version: 1, ...(plan ? { plan } : {}), ...(trip ? { trip } : {}) };
  } catch {
    // 状态文件坏了就当没有计划：宁可少拦一次，也别把 World 带崩
    return { ...EMPTY };
  }
}

export class AwayStore {
  constructor(
    private readonly file: string,
    private readonly warn: (message: string) => void,
  ) {
    this.state = load(file);
  }

  private state: State;

  /** 当前计划（不判断有没有到期）。 */
  plan(): AwayPlan | null {
    return this.state.plan ?? null;
  }

  /** 还在进行中的这一趟；已结束的返回 null。 */
  trip(): AwayTrip | null {
    const t = this.state.trip;
    return t && t.closedAt === undefined ? t : null;
  }

  setPlan(plan: AwayPlan): void {
    this.state.plan = plan;
    this.save();
  }

  /** 只改计划里的几个字段（提前询问/到期询问的标记）。 */
  patchPlan(patch: Partial<AwayPlan>): void {
    if (!this.state.plan) return;
    Object.assign(this.state.plan, patch);
    this.save();
  }

  clearPlan(): void {
    if (!this.state.plan) return;
    delete this.state.plan;
    this.save();
  }

  startTrip(startedAt: number, askedAt?: number): AwayTrip {
    const trip: AwayTrip = { startedAt, ...(askedAt !== undefined ? { askedAt } : {}) };
    this.state.trip = trip;
    this.save();
    return trip;
  }

  markAsked(at: number): void {
    if (!this.state.trip || this.state.trip.closedAt !== undefined) return;
    this.state.trip.askedAt = at;
    this.save();
  }

  markGreeted(at: number): void {
    if (!this.state.trip || this.state.trip.closedAt !== undefined) return;
    this.state.trip.greetedAt = at;
    this.save();
  }

  closeTrip(at: number): void {
    if (!this.state.trip) return;
    this.state.trip.closedAt = at;
    this.save();
  }

  save(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8');
      renameSync(tmp, this.file);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.warn(`checkin: 离开状态没存下来：${msg}`);
    }
  }
}
