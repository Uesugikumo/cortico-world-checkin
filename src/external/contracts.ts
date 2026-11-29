import type { AudioUtterance, CameraFrame } from '../perception/types.ts';

export interface ExternalProviderHealth {
  ok: boolean;
  message?: string;
}

export interface ExternalProviderInfo {
  id: string;
  name: string;
}

/** Providers own no hardware; callers explicitly supply audio or poll frames. */
export interface ExternalSensePlugin {
  readonly info: ExternalProviderInfo;
  start?(): Promise<void>;
  stop?(): Promise<void>;
  health?(): Promise<ExternalProviderHealth>;
}

export interface AudioInput {
  bytes: Uint8Array;
  mime: string;
  filename?: string;
  deviceId: string;
  startedAt: number;
  endedAt: number;
}

export interface AudioTranscriptProvider extends ExternalSensePlugin {
  transcribe(input: AudioInput): Promise<AudioUtterance[]>;
}

export interface SpeakerDiarizationProvider extends ExternalSensePlugin {
  diarize(utterances: AudioUtterance[]): Promise<AudioUtterance[]>;
}

export interface CameraFeedProvider extends ExternalSensePlugin {
  getFrame(): Promise<CameraFrame | null>;
}
