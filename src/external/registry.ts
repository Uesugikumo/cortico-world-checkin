import type { AudioTimelineSummary, AudioUtterance, CameraFrame } from '../perception/types.ts';
import type { AudioInput, AudioTranscriptProvider, CameraFeedProvider, SpeakerDiarizationProvider } from './contracts.ts';

export type ExternalProviderKind = 'audio' | 'diarization' | 'camera';

export interface ExternalProviderStatus {
  id: string;
  kind: ExternalProviderKind;
  name: string;
  available: boolean;
  lastSuccessAt: number | null;
  lastErrorAt: number | null;
  lastError: string | null;
  consecutiveErrors: number;
}

export interface ExternalProviderError {
  providerId: string;
  kind: ExternalProviderKind;
  error: string;
}

export interface ExternalBatchResult<T> {
  ok: boolean;
  items: T[];
  errors: ExternalProviderError[];
}

export interface ExternalRegistryOptions {
  tier4Enabled?: boolean;
  cameraBufferSize?: number;
  onError?: (providerId: string, kind: ExternalProviderKind, error: unknown) => void;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Explicitly opt in before any provider is invoked. Provider failures are isolated and recorded. */
export class ExternalSenseRegistry {
  tier4Enabled: boolean;
  readonly cameraBufferSize: number;
  private onError?: (providerId: string, kind: ExternalProviderKind, error: unknown) => void;
  private audio = new Map<string, AudioTranscriptProvider>();
  private diarization = new Map<string, SpeakerDiarizationProvider>();
  private cameras = new Map<string, CameraFeedProvider>();
  private statuses = new Map<string, ExternalProviderStatus>();
  private lastAudioBatch: { ok: boolean; errors: ExternalProviderError[]; at: number } | null = null;
  private lastCameraBatch: { ok: boolean; errors: ExternalProviderError[]; at: number } | null = null;
  private frames: CameraFrame[] = [];

  constructor(options: ExternalRegistryOptions = {}) {
    this.tier4Enabled = options.tier4Enabled ?? false;
    this.cameraBufferSize = options.cameraBufferSize ?? 32;
    this.onError = options.onError;
    if (!Number.isSafeInteger(this.cameraBufferSize) || this.cameraBufferSize < 1) throw new RangeError('cameraBufferSize must be a positive integer');
  }

  private statusKey(kind: ExternalProviderKind, id: string): string {
    return `${kind}:${id}`;
  }

  private initStatus(kind: ExternalProviderKind, id: string, name: string): void {
    this.statuses.set(this.statusKey(kind, id), {
      id,
      kind,
      name,
      available: true,
      lastSuccessAt: null,
      lastErrorAt: null,
      lastError: null,
      consecutiveErrors: 0,
    });
  }

  private recordSuccess(kind: ExternalProviderKind, id: string): void {
    const s = this.statuses.get(this.statusKey(kind, id));
    if (!s) return;
    s.available = true;
    s.lastSuccessAt = Date.now();
    s.lastError = null;
    s.consecutiveErrors = 0;
  }

  private recordFailure(kind: ExternalProviderKind, id: string, error: unknown): string {
    const message = errMsg(error);
    const s = this.statuses.get(this.statusKey(kind, id));
    if (s) {
      s.available = false;
      s.lastErrorAt = Date.now();
      s.lastError = message;
      s.consecutiveErrors += 1;
    }
    this.onError?.(id, kind, error);
    return message;
  }

  registerAudio(provider: AudioTranscriptProvider): void {
    this.audio.set(provider.info.id, provider);
    this.initStatus('audio', provider.info.id, provider.info.name);
  }
  registerDiarization(provider: SpeakerDiarizationProvider): void {
    this.diarization.set(provider.info.id, provider);
    this.initStatus('diarization', provider.info.id, provider.info.name);
  }
  registerCamera(provider: CameraFeedProvider): void {
    this.cameras.set(provider.info.id, provider);
    this.initStatus('camera', provider.info.id, provider.info.name);
  }

  getProviderStatuses(): ExternalProviderStatus[] {
    return [...this.statuses.values()].map(s => ({
      ...s,
      available: this.tier4Enabled ? s.available : false,
    }));
  }

  getLastBatchStatus(): {
    audio: { ok: boolean; errors: ExternalProviderError[]; at: number } | null;
    cameras: { ok: boolean; errors: ExternalProviderError[]; at: number } | null;
  } {
    return {
      audio: this.lastAudioBatch ? { ...this.lastAudioBatch, errors: this.lastAudioBatch.errors.slice() } : null,
      cameras: this.lastCameraBatch ? { ...this.lastCameraBatch, errors: this.lastCameraBatch.errors.slice() } : null,
    };
  }

  async transcribeWithStatus(input: AudioInput): Promise<ExternalBatchResult<AudioUtterance>> {
    if (!this.tier4Enabled) return { ok: true, items: [], errors: [] };
    const providers = [...this.audio.values()];
    const results = await Promise.allSettled(providers.map(p => Promise.resolve().then(() => p.transcribe(input))));
    let utterances: AudioUtterance[] = [];
    const errors: ExternalProviderError[] = [];
    let audioSuccess = 0;
    for (let i = 0; i < results.length; i++) {
      const provider = providers[i];
      const result = results[i];
      if (result.status === 'fulfilled') {
        audioSuccess += 1;
        this.recordSuccess('audio', provider.info.id);
        utterances.push(...result.value);
      } else {
        const message = this.recordFailure('audio', provider.info.id, result.reason);
        errors.push({ providerId: provider.info.id, kind: 'audio', error: message });
      }
    }
    for (const provider of this.diarization.values()) {
      try {
        utterances = await provider.diarize(utterances);
        this.recordSuccess('diarization', provider.info.id);
      } catch (err) {
        // Retain previous attribution while recording provider failure diagnostics.
        const message = this.recordFailure('diarization', provider.info.id, err);
        errors.push({ providerId: provider.info.id, kind: 'diarization', error: message });
      }
    }
    const ok = providers.length === 0 || audioSuccess > 0;
    this.lastAudioBatch = { ok, errors, at: Date.now() };
    return { ok, items: utterances, errors };
  }

  async transcribe(input: AudioInput): Promise<AudioUtterance[]> {
    return (await this.transcribeWithStatus(input)).items;
  }

  summarizeAudio(utterances: AudioUtterance[], windowMinutes: number, now = Date.now()): AudioTimelineSummary {
    if (!Number.isFinite(windowMinutes) || windowMinutes <= 0) throw new RangeError('windowMinutes must be positive');
    const recent = this.tier4Enabled ? utterances.filter(u => u.endedAt >= now - windowMinutes * 60_000 && u.startedAt <= now).slice().sort((a, b) => a.startedAt - b.startedAt) : [];
    const speakers = new Map<string, AudioTimelineSummary['speakers'][number]>();
    for (const u of recent) {
      let speaker = speakers.get(u.speakerId);
      if (!speaker) {
        speaker = { speakerId: u.speakerId, speakerLabel: u.speakerLabel, isOwner: u.isOwner, utteranceCount: 0, talkSeconds: 0 };
        speakers.set(u.speakerId, speaker);
      }
      speaker.utteranceCount++;
      speaker.talkSeconds += Math.max(0, Math.min(now, u.endedAt) - Math.max(now - windowMinutes * 60_000, u.startedAt)) / 1000;
    }
    return { windowMinutes, utteranceCount: recent.length, multiParty: speakers.size > 1, speakers: [...speakers.values()], transcript: recent.map(u => `${u.speakerLabel}: ${u.text}`).join('\n'), utterances: recent };
  }

  async pollCamerasWithStatus(): Promise<ExternalBatchResult<CameraFrame>> {
    if (!this.tier4Enabled) return { ok: true, items: [], errors: [] };
    const providers = [...this.cameras.values()];
    const results = await Promise.allSettled(providers.map(p => Promise.resolve().then(() => p.getFrame())));
    const added: CameraFrame[] = [];
    const errors: ExternalProviderError[] = [];
    let cameraSuccess = 0;
    for (let i = 0; i < results.length; i++) {
      const provider = providers[i];
      const result = results[i];
      if (result.status === 'fulfilled') {
        cameraSuccess += 1;
        this.recordSuccess('camera', provider.info.id);
        if (result.value) added.push(result.value);
      } else {
        const message = this.recordFailure('camera', provider.info.id, result.reason);
        errors.push({ providerId: provider.info.id, kind: 'camera', error: message });
      }
    }
    this.frames.push(...added);
    if (this.frames.length > this.cameraBufferSize) this.frames.splice(0, this.frames.length - this.cameraBufferSize);
    const ok = providers.length === 0 || cameraSuccess > 0;
    this.lastCameraBatch = { ok, errors, at: Date.now() };
    return { ok, items: added, errors };
  }

  async pollCameras(): Promise<CameraFrame[]> {
    return (await this.pollCamerasWithStatus()).items;
  }
  getFrames(): CameraFrame[] { return this.tier4Enabled ? this.frames.slice() : []; }
}

