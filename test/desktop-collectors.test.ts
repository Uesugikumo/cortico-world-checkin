import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WindowsCollector } from '../src/collectors/windows-collector.ts';
import { LinuxCollector } from '../src/collectors/linux-collector.ts';
import { RemotePerceptionAgent } from '../src/agent/remote-agent.ts';
import type { ProgressiveCollector } from '../src/perception/types.ts';

test('Windows parses activity and cleans, redacts and deduplicates visible text', async () => {
  const c = new WindowsCollector('pc', 'Desk', async (_cmd, args) => args.at(-1)!.includes('probe-l1') ? JSON.stringify({ processName: 'Code.EXE', title: 'Editor', idleMs: 23, locked: false, screenOn: true }) : JSON.stringify({ processName: 'Code.EXE', title: 'Editor', blocks: [{ role: 'heading', text: '  Hello  world ' }, { role: 'heading', text: 'Hello world' }, { role: 'input', text: 'private', isPassword: true }, { role: 'password', text: 'private2' }, { role: 'body', text: 'token: abc123' }] }));
  const activity = await c.sampleActivity(); assert.equal(activity?.appId, 'code'); assert.equal(activity?.idleMs, 23); assert.equal(activity?.locked, false);
  const page = await c.capturePageText(); assert.deepEqual(page?.blocks.map(b => b.text), ['Hello world', 'token: [REDACTED]']); assert.equal(page?.redactedCount, 1); assert.equal(page?.contentHash.length, 64);
  assert.equal((await c.capturePageText(5))?.truncated, true);
  const bad = new WindowsCollector('p', 'n', async () => { throw Error('missing'); }); assert.equal(await bad.sampleActivity(), null); assert.equal(await bad.capturePageText(), null);
});

test('Linux samples X11 and reports failures without forging idle=0 when tools are missing', async () => {
  const c = new LinuxCollector('pc', 'Linux', async (cmd, args) => { if (cmd === 'xdotool') return args[0] === 'getactivewindow' ? '42' : args[0] === 'getwindowpid' ? '123' : 'A window'; if (cmd === 'xprintidle') return '450'; if (cmd === 'ps') return 'Firefox'; throw Error('missing'); });
  const sample = await c.sampleActivity(); assert.equal(sample?.appId, 'firefox'); assert.equal(sample?.title, 'A window'); assert.equal(sample?.idleMs, 450); assert.equal((await c.capturePageText())?.summaryText, 'A window'); assert.equal(await c.captureScreen(), null);
  const warns: string[] = [];
  const missing = new LinuxCollector('pc', 'Linux', async () => { throw Error('not found'); }, (src, msg) => warns.push(`${src}:${msg}`));
  assert.equal(await missing.sampleActivity(), null);
  assert.equal(await missing.capturePageText(), null);
  assert.equal(await missing.captureScreen(), null);
  assert.ok(warns.some(w => w.includes('linux-collector')));
  // Partial failure: xdotool works but xprintidle is missing -> idleMs is null + idleUnknown=true, NEVER forged as 0.
  const noIdle = new LinuxCollector('pc', 'Linux', async (cmd, args) => { if (cmd === 'xdotool') return args[0] === 'getactivewindow' ? '42' : args[0] === 'getwindowpid' ? '123' : 'Doc'; if (cmd === 'ps') return 'Code'; throw Error('xprintidle missing'); });
  const partial = await noIdle.sampleActivity();
  assert.equal(partial?.appId, 'code');
  assert.equal(partial?.idleMs, null);
  assert.equal(partial?.idleUnknown, true);
});

test('agent registers, retries, sends changes and respects max tier and lock', async () => {
  const requests: Array<{ path: string; body: any; auth: string | undefined }> = []; let fail = true;
  const server = createServer(async (req, res) => { let data = ''; for await (const chunk of req) data += chunk; requests.push({ path: req.url!, body: JSON.parse(data), auth: req.headers.authorization }); if (req.url === '/v1/devices/register' && fail) { fail = false; res.writeHead(503).end(); } else res.writeHead(200).end('{}'); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address(); assert.ok(address && typeof address !== 'string'); let locked = false; let hash = 'one'; let image = 0;
    const collector: ProgressiveCollector = { platform: 'linux', deviceId: 'd', deviceName: 'n', async sampleActivity() { return { deviceId: 'd', platform: 'linux', at: Date.now(), appId: 'app', title: 'title', idleMs: 0, locked }; }, async capturePageText() { return { id: 'p', deviceId: 'd', platform: 'linux', capturedAt: 1, appId: 'app', pageTitle: 'title', summaryText: 'text', highlights: [], blocks: [], contentHash: hash, redactedCount: 0, truncated: false }; }, async capturePrint() { return new Uint8Array([image]); }, async captureScreen() { return { id: 'f', deviceId: 'd', platform: 'linux', kind: 'desktop_screen', capturedAt: 1, mime: 'image/png', bytes: new Uint8Array([1, 2]) }; } };
    const agent = new RemotePerceptionAgent({ hub: `http://127.0.0.1:${address.port}`, token: 'secret', collector, maxTier: 3, retryBaseMs: 1 });
    await agent.pollOnce(); await agent.pollOnce(); hash = 'two'; image++; await agent.pollOnce(); locked = true; await agent.pollOnce();
    const count = (p: string) => requests.filter(r => r.path === p).length;
    assert.equal(count('/v1/devices/register'), 2); assert.equal(count('/v1/l1/activity'), 4); assert.equal(count('/v1/l2/page-text'), 2); assert.equal(count('/v1/l3/screen-frame'), 2); assert.ok(requests.every(r => r.auth === 'Bearer secret')); assert.equal(requests.find(r => r.path === '/v1/l3/screen-frame')?.body.base64, 'AQI='); assert.equal(requests.find(r => r.path === '/v1/l3/screen-frame')?.body.bytes, undefined);
    const l1 = new RemotePerceptionAgent({ hub: `http://127.0.0.1:${address.port}`, token: 'secret', collector, maxTier: 1 }); locked = false; await l1.pollOnce(); assert.equal(count('/v1/l2/page-text'), 2); assert.equal(count('/v1/l3/screen-frame'), 2);
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});
