import { createServer } from 'node:http';
import type { Server, IncomingMessage, ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { DeviceActivitySample, DeviceInfo, PageTextSnapshot, ScreenFrame } from './types.ts';
import type { PerceptionHub } from './hub.ts';
export interface IngestServerOptions { token: string; bodyLimitBytes?: number }
export class PerceptionIngestServer {
  private server: Server | null = null;
  private hub: PerceptionHub;
  private options: IngestServerOptions;
  constructor(hub: PerceptionHub, options: IngestServerOptions) { if (!options.token) throw new Error('A bearer token is required'); this.hub = hub; this.options = options; }
  async start(host = '127.0.0.1', port = 0): Promise<AddressInfo> { if (this.server) throw new Error('Already started'); const server = createServer((req, res) => { void this.handle(req, res); }); this.server = server; try { await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => { server.off('error', reject); resolve(); }); }); } catch (e) { this.server = null; throw e; } return server.address() as AddressInfo; }
  async stop(): Promise<void> { const server = this.server; if (!server) return; await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())); this.server = null; }
  private send(res: ServerResponse, status: number, data: unknown): void { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); }
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const supplied = Buffer.from(req.headers.authorization ?? ''), expected = Buffer.from(`Bearer ${this.options.token}`);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) { this.send(res, 401, { error: 'Unauthorized' }); return; }
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (req.method === 'GET' && path === '/health') { this.send(res, 200, { ok: true }); return; }
    if (req.method === 'GET' && path === '/v1/snapshot') { this.send(res, 200, this.hub.getPresenceSnapshot()); return; }
    if (req.method !== 'POST' || !['/v1/devices/register','/v1/l1/activity','/v1/l2/page-text','/v1/l3/screen-frame'].includes(path)) { this.send(res, 404, { error: 'Not found' }); return; }
    try {
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of req) { const b = Buffer.from(chunk); size += b.length; if (size > (this.options.bodyLimitBytes ?? 2 * 1024 * 1024)) { this.send(res, 413, { error: 'Body too large' }); return; } chunks.push(b); }
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (path === '/v1/devices/register') this.hub.registerDevice(data as DeviceInfo);
      else if (path === '/v1/l1/activity') { const samples = Array.isArray(data) ? data : [data]; if (!samples.length) throw new Error('Empty batch'); for (const sample of samples) this.hub.ingestActivity(sample as DeviceActivitySample); }
      else if (path === '/v1/l2/page-text') { if (!this.hub.ingestPageText(data as PageTextSnapshot)) { this.send(res, 403, { error: 'Denied by policy' }); return; } }
      else { const frame = data as ScreenFrame & { base64?: string }; if (typeof frame.base64 === 'string') { if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(frame.base64)) throw new Error('Invalid base64'); frame.bytes = Buffer.from(frame.base64, 'base64'); delete frame.base64; } else if (frame.bytes) throw new Error('Use base64 or blobHandle'); if (!this.hub.ingestScreenFrame(frame)) { this.send(res, 403, { error: 'Denied by policy' }); return; } }
      this.send(res, 200, { ok: true });
    } catch (e) { this.send(res, 400, { error: e instanceof Error ? e.message : 'Invalid request' }); }
  }
}
