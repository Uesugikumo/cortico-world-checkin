import { randomUUID } from 'node:crypto';
import type { AudioUtterance } from '../perception/types.ts';
import type { AudioInput, AudioTranscriptProvider, ExternalProviderInfo, SpeakerDiarizationProvider } from './contracts.ts';

export interface HttpAudioOptions {
  baseUrl: string;
  id: string;
  model?: string;
  apiKey?: string;
  timeoutMs?: number;
}

export class HttpAudioTranscriptAdapter implements AudioTranscriptProvider {
  readonly info: ExternalProviderInfo;
  private options: HttpAudioOptions;
  constructor(options: HttpAudioOptions) { this.options = options; this.info = { id: options.id, name: options.id }; }
  async transcribe(input: AudioInput): Promise<AudioUtterance[]> {
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(input.bytes)], { type: input.mime }), input.filename ?? 'audio');
    form.set('model', this.options.model ?? 'whisper-1');
    const headers: Record<string, string> = {};
    if (this.options.apiKey) headers.Authorization = `Bearer ${this.options.apiKey}`;
    const response = await fetch(new URL('/v1/audio/transcriptions', this.options.baseUrl), { method: 'POST', headers, body: form, signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000) });
    if (!response.ok) throw new Error(`Transcription HTTP ${response.status}`);
    const result = await response.json() as { text?: unknown };
    if (typeof result.text !== 'string') throw new Error('Invalid transcription response');
    return [{ id: randomUUID(), sourceId: this.info.id, deviceId: input.deviceId, startedAt: input.startedAt, endedAt: input.endedAt, speakerId: 'unknown', speakerLabel: 'Unknown', isOwner: false, text: result.text }];
  }
}

export class HttpDiarizationAdapter implements SpeakerDiarizationProvider {
  readonly info: ExternalProviderInfo;
  private options: HttpAudioOptions;
  constructor(options: HttpAudioOptions) { this.options = options; this.info = { id: options.id, name: options.id }; }
  async diarize(utterances: AudioUtterance[]): Promise<AudioUtterance[]> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.options.apiKey) headers.Authorization = `Bearer ${this.options.apiKey}`;
    const response = await fetch(new URL('/v1/diarizations', this.options.baseUrl), { method: 'POST', headers, body: JSON.stringify({ utterances }), signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000) });
    if (!response.ok) throw new Error(`Diarization HTTP ${response.status}`);
    const result = await response.json() as { utterances?: unknown };
    if (!Array.isArray(result.utterances)) throw new Error('Invalid diarization response');
    return result.utterances as AudioUtterance[];
  }
}

export class MockAudioProvider implements AudioTranscriptProvider {
  readonly info: ExternalProviderInfo;
  private utterances: AudioUtterance[];
  constructor(id: string, utterances: AudioUtterance[] = []) { this.info = { id, name: id }; this.utterances = utterances; }
  async transcribe(_input: AudioInput): Promise<AudioUtterance[]> { return this.utterances.map(u => ({ ...u })); }
}
