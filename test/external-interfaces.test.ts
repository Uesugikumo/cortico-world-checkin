import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AudioUtterance, CameraFrame } from '../src/perception/types.ts';
import { ExternalSenseRegistry } from '../src/external/registry.ts';
import { HttpAudioTranscriptAdapter, HttpDiarizationAdapter, MockAudioProvider } from '../src/external/audio-adapter.ts';
import { HttpCameraFeedAdapter, MockCameraProvider } from '../src/external/camera-adapter.ts';

const input = { bytes: new Uint8Array([1, 2]), mime: 'audio/wav', deviceId: 'device', startedAt: 1000, endedAt: 3000 };
const utterance = (id: string, speakerId: string, startedAt: number, endedAt: number): AudioUtterance => ({ id, sourceId: 'audio', deviceId: 'device', startedAt, endedAt, speakerId, speakerLabel: speakerId, isOwner: speakerId === 'owner', text: id });
const frame = (id: string): CameraFrame => ({ id, sourceId: 'camera', deviceId: 'device', capturedAt: 1, mime: 'image/jpeg' });

test('disabled by default prevents provider calls and hides results', async () => {
  const registry = new ExternalSenseRegistry();
  let calls = 0;
  registry.registerAudio({ info: { id: 'a', name: 'a' }, async transcribe() { calls++; return []; } });
  registry.registerCamera({ info: { id: 'c', name: 'c' }, async getFrame() { calls++; return frame('x'); } });
  registry.registerDiarization({ info: { id: 'd', name: 'd' }, async diarize(u) { calls++; return u; } });
  assert.deepEqual(await registry.transcribe(input), []);
  assert.deepEqual(await registry.pollCameras(), []);
  assert.equal(registry.summarizeAudio([utterance('x', 'a', 1, 2)], 1, 10).utteranceCount, 0);
  assert.deepEqual(registry.getFrames(), []);
  assert.equal(calls, 0);
});

test('summarizes recent attributed audio and clips duration to window', async () => {
  const registry = new ExternalSenseRegistry({ tier4Enabled: true });
  registry.registerAudio(new MockAudioProvider('a', [utterance('second', 'guest', 90000, 95000), utterance('first', 'owner', 30000, 45000), utterance('old', 'owner', 1, 1000)]));
  registry.registerDiarization({ info: { id: 'd', name: 'd' }, async diarize(u) { return u.map(x => ({ ...x, text: x.text.toUpperCase() })); } });
  registry.registerDiarization({ info: { id: 'bad', name: 'bad' }, async diarize() { throw Error('down'); } });
  const summary = registry.summarizeAudio(await registry.transcribe(input), 1, 100000);
  assert.equal(summary.multiParty, true);
  assert.equal(summary.utteranceCount, 2);
  assert.deepEqual(summary.speakers.map(s => s.talkSeconds), [5, 5]);
  assert.equal(summary.transcript, 'owner: FIRST\nguest: SECOND');
  assert.throws(() => registry.summarizeAudio([], 0), RangeError);
});

test('camera ring is bounded, ordered, isolated, and hidden when disabled', async () => {
  const registry = new ExternalSenseRegistry({ tier4Enabled: true, cameraBufferSize: 2 });
  registry.registerCamera(new MockCameraProvider('good', [frame('1'), frame('2'), frame('3')]));
  registry.registerCamera({ info: { id: 'bad', name: 'bad' }, async getFrame() { throw Error('down'); } });
  await registry.pollCameras(); await registry.pollCameras(); await registry.pollCameras();
  assert.deepEqual(registry.getFrames().map(f => f.id), ['2', '3']);
  registry.getFrames().pop();
  assert.equal(registry.getFrames().length, 2);
  registry.tier4Enabled = false;
  assert.deepEqual(registry.getFrames(), []);
  assert.throws(() => new ExternalSenseRegistry({ cameraBufferSize: 0 }), RangeError);
});

test('HTTP adapters exchange data, enforce limits and isolate timeout/errors', async (t) => {
  let camera = 'abc';
  const server = createServer(async (req, res) => {
    if (req.url === '/slow') { setTimeout(() => res.end('late'), 200); return; }
    if (req.url === '/fail') { res.writeHead(503).end(); return; }
    if (req.url === '/v1/audio/transcriptions') {
      assert.equal(req.method, 'POST'); assert.match(req.headers['content-type'] ?? '', /^multipart\/form-data/);
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      assert.match(Buffer.concat(chunks).toString(), /whisper-1/);
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ text: 'hello' })); return;
    }
    if (req.url === '/v1/diarizations') {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ utterances: body.utterances.map((u: AudioUtterance) => ({ ...u, speakerId: 'owner', speakerLabel: 'Owner', isOwner: true })) })); return;
    }
    res.setHeader('content-type', 'image/jpeg'); res.end(camera);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const registry = new ExternalSenseRegistry({ tier4Enabled: true });
  registry.registerAudio(new HttpAudioTranscriptAdapter({ baseUrl, id: 'asr' }));
  registry.registerAudio({ info: { id: 'bad', name: 'bad' }, async transcribe() { throw Error('down'); } });
  registry.registerDiarization(new HttpDiarizationAdapter({ baseUrl, id: 'diar' }));
  const audio = await registry.transcribe(input);
  assert.equal(audio[0].text, 'hello'); assert.equal(audio[0].speakerId, 'owner');
  const adapter = new HttpCameraFeedAdapter({ url: baseUrl, id: 'camera', deviceId: 'device', maxBytes: 4 });
  assert.equal((await adapter.getFrame()).changeRatio, undefined);
  assert.equal((await adapter.getFrame()).changeRatio, 0);
  camera = 'xyz'; assert.equal((await adapter.getFrame()).changeRatio, 1);
  camera = '12345'; await assert.rejects(adapter.getFrame(), /size cap/);
  registry.registerCamera(adapter);
  registry.registerCamera(new HttpCameraFeedAdapter({ url: baseUrl, snapshotUrl: `${baseUrl}/slow`, id: 'slow', deviceId: 'd', timeoutMs: 20 }));
  registry.registerCamera(new HttpCameraFeedAdapter({ url: baseUrl, snapshotUrl: `${baseUrl}/fail`, id: 'fail', deviceId: 'd' }));
  registry.registerCamera(new MockCameraProvider('good', [frame('ok')]));
  assert.deepEqual((await registry.pollCameras()).map(f => f.id), ['ok']);
});
