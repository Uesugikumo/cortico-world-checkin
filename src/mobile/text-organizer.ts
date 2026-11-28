import { createHash } from 'node:crypto';
import type { PageTextBlock, PageTextSnapshot, RedactionLevel } from '../perception/types.ts';
import { deriveDeviceInfo, isMobileL2PageTextPayload } from './protocol.ts';
import type { CooDockEnvelope, MobileTextNode, ValidatedPageTextEnvelope } from './protocol.ts';

const otpContext = /(?:verification|verify|security|one.time|otp|验证码|校验码|动态码|安全码)/i;
const standaloneOtp = /^(?:code|otp|验证码|校验码|动态码|安全码)?[\s:：-]*\d{6}$/i;
const cardContext = /(?:card|credit|debit|visa|mastercard|unionpay|amex|银行卡|卡号|信用卡|借记卡)/i;
const nonCardIdContext = /(?:order|tracking|waybill|shipment|invoice|serial|sku|ticket|订单|运单|快递|物流|流水号|单号|发票)/i;
const chineseIdContext = /(?:身份证|证件号|公民身份|id\s*card|national\s*id)/i;
const chrome = /^(?:\d{1,2}:\d{2}(?::\d{2})?|\d{1,3}%|[2-5]G|LTE|VoLTE|Wi-?Fi|[◀▶▲▼●○☰⋮←→⌂×+])$/i;
const punctuationOnly = /^[\p{P}\p{S}]+$/u;
const roles = new Set(['title', 'heading', 'body', 'input', 'button', 'tab', 'list_item', 'chat', 'other']);
const CHN_ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const CHN_ID_CHECK = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'];

export function isValidLuhn(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let doubleIt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (doubleIt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    doubleIt = !doubleIt;
  }
  return sum % 10 === 0;
}

function isKnownCardPrefix(digits: string): boolean {
  return /^(?:4\d{12}(?:\d{3})?(?:\d{3})?|5[1-5]\d{14}|2(?:22[1-9]|2[3-9]\d|[3-6]\d{2}|7[01]\d|720)\d{12}|3[47]\d{13}|62\d{14,17}|6011\d{12}|35(?:2[89]|[3-8]\d)\d{12})$/.test(digits);
}

export function isValidChineseId(id: string): boolean {
  if (!/^\d{17}[\dXx]$/.test(id)) return false;
  const year = Number(id.slice(6, 10));
  const month = Number(id.slice(10, 12));
  const day = Number(id.slice(12, 14));
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) return false;
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += (id.charCodeAt(i) - 48) * CHN_ID_WEIGHTS[i];
  return CHN_ID_CHECK[sum % 11] === id[17].toUpperCase();
}

export function hasOtpKeyword(text: string): boolean {
  return otpContext.test(text);
}

export function redactSensitiveText(
  value: string,
  options: { hasOtpContext?: boolean; level?: RedactionLevel } = {},
): { text: string; count: number } {
  const level = options.level ?? 'standard';
  let count = 0;
  let text = value;
  const replace = (pattern: RegExp, fn?: (...args: string[]) => string) => {
    text = text.replace(pattern, (...args) => { count++; return fn ? fn(...args) : '[REDACTED]'; });
  };
  replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi);
  replace(/((?:password|passwd|pwd|token|secret|密码|口令)\s*[:：=]\s*)[^\s,，;；]+/gi, (_match, prefix) => `${prefix}[REDACTED]`);
  if (level !== 'minimal') {
    const hasIdCtx = chineseIdContext.test(text);
    text = text.replace(/(?<!\d)\d{17}[\dXx](?!\d)/g, (match) => {
      if (level === 'strict' || isValidChineseId(match) || hasIdCtx) {
        count++;
        return '[REDACTED]';
      }
      return match;
    });
    const hasCardCtx = cardContext.test(text);
    const hasNonCardCtx = nonCardIdContext.test(text) && !hasCardCtx;
    text = text.replace(/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g, (match) => {
      const digits = match.replace(/[ -]/g, '');
      if (digits.length < 13 || digits.length > 19) return match;
      if (level === 'strict') {
        count++;
        return '[REDACTED]';
      }
      if (hasNonCardCtx) return match;
      if (isValidLuhn(digits) && (hasCardCtx || isKnownCardPrefix(digits))) {
        count++;
        return '[REDACTED]';
      }
      return match;
    });
  }
  const localOtp = options.hasOtpContext || otpContext.test(text);
  if (localOtp) replace(/(?<!\d)\d{6}(?!\d)/g);
  return { text, count };
}

function roleFor(node: MobileTextNode): PageTextBlock['role'] {
  const role = node.role?.toLowerCase();
  if (role && roles.has(role)) return role as PageTextBlock['role'];
  if (node.clickable) return 'button';
  return 'body';
}
function boundedInt(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative integer`);
  return value;
}
function nodeRawText(node: MobileTextNode | undefined): string {
  if (!node) return '';
  return `${node.text || ''} ${node.contentDesc || ''}`;
}
export class PageTextOrganizer {
  private previous = new Map<string, { identity: string; texts: Set<string> }>();
  private pending = new Map<string, { identity: string; texts: Set<string> }>();
  private _maxChars: number;
  private _redactionLevel: RedactionLevel;
  constructor(options: { maxChars?: number; redactionLevel?: RedactionLevel } = {}) {
    this._maxChars = boundedInt(options.maxChars ?? 4000, 'maxChars');
    this._redactionLevel = options.redactionLevel ?? 'standard';
  }
  get maxChars(): number { return this._maxChars; }
  setMaxChars(value: number): void { this._maxChars = boundedInt(value, 'maxChars'); }
  get redactionLevel(): RedactionLevel { return this._redactionLevel; }
  setRedactionLevel(level: RedactionLevel): void { this._redactionLevel = level; }
  organize(e: CooDockEnvelope, updatePrevious = true): PageTextSnapshot {
    if (e.type !== 'coo_mobile.page_text' || !isMobileL2PageTextPayload(e.payload)) throw new TypeError('Event is not page text');
    return this.organizeValidated(e as ValidatedPageTextEnvelope, updatePrevious);
  }
  organizeValidated(e: ValidatedPageTextEnvelope, updatePrevious = true): PageTextSnapshot {
    const p = e.payload;
    // Password nodes never participate in context, output, or hashing.
    const safeNodes = p.nodes.filter(n => !n.password && !n.sensitive && !/(?:password|passwd|secret|密码)/i.test(`${n.role || ''} ${n.className || ''}`));
    let redactedCount = 0;
    const seen = new Set<string>();
    const all: PageTextBlock[] = [];
    for (let i = 0; i < safeNodes.length; i++) {
      const node = safeNodes[i];
      const selfHasOtp = otpContext.test(nodeRawText(node));
      const adjacentHasOtp = otpContext.test(nodeRawText(safeNodes[i - 1])) || otpContext.test(nodeRawText(safeNodes[i + 1]));
      for (const raw of [node.text, node.contentDesc]) {
        if (!raw) continue;
        const clean = raw.replace(/\s+/g, ' ').trim();
        if (!clean || chrome.test(clean) || punctuationOnly.test(clean)) continue;
        const nodeOtpContext = selfHasOtp || (adjacentHasOtp && standaloneOtp.test(clean));
        const result = redactSensitiveText(clean, { hasOtpContext: nodeOtpContext, level: this._redactionLevel });
        redactedCount += result.count;
        if (seen.has(result.text)) continue;
        seen.add(result.text);
        const b = node.bounds;
        all.push({ text: result.text, role: roleFor(node), ...(b ? { boundsHint: `${b.left},${b.top},${b.right},${b.bottom}` } : {}) });
      }
    }
    // Page metadata may itself contain secrets; sanitize with its own local context only.
    const sanitize = (s: string) => {
      const cleaned = s.replace(/\s+/g, ' ').trim();
      const r = redactSensitiveText(cleaned, { hasOtpContext: otpContext.test(cleaned), level: this._redactionLevel });
      redactedCount += r.count;
      return r.text;
    };
    const pageTitle = sanitize(p.pageTitle || p.activityName || '');
    const routeHint = p.routeHint ? sanitize(p.routeHint) : p.activityName ? sanitize(p.activityName) : undefined;
    const appLabel = p.appLabel ? sanitize(p.appLabel) : undefined;
    const identity = JSON.stringify([p.packageName, pageTitle, routeHint || '']);
    const texts = new Set(all.map(b => b.text));
    const prev = this.previous.get(e.deviceId);
    let changeRatio = 1;
    if (prev && prev.identity === identity) {
      let intersection = 0;
      for (const t of texts) if (prev.texts.has(t)) intersection++;
      changeRatio = texts.size + prev.texts.size === 0 ? 0 : 1 - (2 * intersection) / (texts.size + prev.texts.size);
    }
    const current = { identity, texts };
    if (updatePrevious) this.previous.set(e.deviceId, current);
    else this.pending.set(e.deviceId, current);
    const full = all.map(b => b.text).join('\n');
    const summaryText = full.slice(0, this._maxChars);
    const blocks: PageTextBlock[] = [];
    let used = 0;
    for (const block of all) {
      const remaining = this._maxChars - used - (blocks.length ? 1 : 0);
      if (remaining <= 0) break;
      const text = block.text.slice(0, remaining);
      blocks.push({ ...block, text });
      used += text.length + (blocks.length > 1 ? 1 : 0);
      if (text.length < block.text.length) break;
    }
    const contentHash = createHash('sha256').update(JSON.stringify([identity, all.map(b => [b.role, b.text])])).digest('hex');
    return { id: `${e.deviceId}:page:${e.at}:${contentHash.slice(0, 12)}`, deviceId: e.deviceId, platform: deriveDeviceInfo(e).platform, capturedAt: e.at, appId: p.packageName, appLabel, pageTitle, routeHint, summaryText, highlights: blocks.filter(b => ['title', 'heading', 'tab'].includes(b.role || '')).map(b => b.text).slice(0, 5), blocks, contentHash, changeRatio, redactedCount, truncated: full.length > summaryText.length };
  }
  acceptPending(deviceId: string): void {
    const current = this.pending.get(deviceId);
    if (current) { this.previous.set(deviceId, current); this.pending.delete(deviceId); }
  }
  discardPending(deviceId: string): void {
    this.pending.delete(deviceId);
  }
  reset(deviceId?: string): void { if (deviceId === undefined) { this.previous.clear(); this.pending.clear(); } else { this.previous.delete(deviceId); this.pending.delete(deviceId); } }
}
export function summarizePageHistory(snapshots: PageTextSnapshot[], maxItems = 10): string {
  boundedInt(maxItems, 'maxItems');
  return snapshots.slice().sort((a, b) => b.capturedAt - a.capturedAt).slice(0, maxItems).reverse().map(s => `[${new Date(s.capturedAt).toISOString()}] ${s.appLabel || s.appId}${s.pageTitle ? ` — ${s.pageTitle}` : ''}: ${s.summaryText}`).join('\n');
}
