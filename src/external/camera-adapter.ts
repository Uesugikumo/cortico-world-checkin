import { createHash, randomUUID } from 'node:crypto';
import type { CameraFrame } from '../perception/types.ts';
import type { CameraFeedProvider, ExternalProviderInfo } from './contracts.ts';

export interface HttpCameraOptions {
  id: string;
  deviceId: string;
  /** Full snapshot URL, or a base URL resolving to /v1/frames. */
  url: string;
  snapshotUrl?: string;
  timeoutMs?: number;
  maxBytes?: number;
  headers?: Record<string, string>;
}

export class HttpCameraFeedAdapter implements CameraFeedProvider {
  readonly info: ExternalProviderInfo;
  private options: HttpCameraOptions;
  private previousHash?: string;
  constructor(options: HttpCameraOptions) {
    this.options = options;
    this.info = { id: options.id, name: options.id };
    if (!Number.isSafeInteger(options.maxBytes ?? 5_000_000) || (options.maxBytes ?? 5_000_000) < 1) throw new RangeError('maxBytes must be a positive integer');
  }
  async getFrame(): Promise<CameraFrame> {
    const response = await fetch(this.options.snapshotUrl ?? new URL('/v1/frames', this.options.url), { headers: this.options.headers, signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000) });
    if (!response.ok) throw new Error(`Camera HTTP ${response.status}`);
    const limit = this.options.maxBytes ?? 5_000_000;
    const declared = Number(response.headers.get('content-length'));
    if (declared > limit) { await response.body?.cancel(); throw new Error('Camera frame exceeds size cap'); }
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Camera response has no body');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) { await reader.cancel(); throw new Error('Camera frame exceeds size cap'); }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const hash = createHash('sha256').update(bytes).digest('hex');
    const changeRatio = this.previousHash === undefined ? undefined : Number(hash !== this.previousHash);
    this.previousHash = hash;
    return { id: randomUUID(), sourceId: this.info.id, deviceId: this.options.deviceId, capturedAt: Date.now(), mime: response.headers.get('content-type')?.split(';')[0].trim() || 'application/octet-stream', bytes, changeRatio };
  }
}

export class MockCameraProvider implements CameraFeedProvider {
  readonly info: ExternalProviderInfo;
  private frames: CameraFrame[];
  constructor(id: string, frames: CameraFrame[] = []) { this.info = { id, name: id }; this.frames = frames.slice(); }
  async getFrame(): Promise<CameraFrame | null> { return this.frames.shift() ?? null; }
}
