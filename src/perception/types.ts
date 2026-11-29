/**
 * Canonical shared types for Where Are You v2 (Progressive Multi-Device Perception).
 * Node >=22/24 native strip-types compatible: no enums, no namespaces, interfaces & unions only.
 */

/** Progressive perception tier: 1=Presence/Usage/Cadence, 2=PageText, 3=FullScreenImage, 4=ExternalAudioCamera */
export type PerceptionTier = 1 | 2 | 3 | 4;

export type RedactionLevel = 'minimal' | 'standard' | 'strict';

export const PERCEPTION_TIER_LABELS: Record<PerceptionTier, string> = {
  1: 'L1: Presence, App Usage & Screen Cadence',
  2: 'L2: In-App Page Text Summary',
  3: 'L3: Full Screen Visual Capture',
  4: 'L4: External Audio/Voiceprint & Camera Plugins',
};

export type DevicePlatform =
  | 'android'
  | 'ios'
  | 'win32'
  | 'linux'
  | 'darwin'
  | 'camera'
  | 'robot'
  | 'other';

export type DeviceCapability =
  | 'presence'
  | 'app_usage'
  | 'page_text'
  | 'screen_image'
  | 'audio_transcript'
  | 'camera_feed'
  | 'pet';

export type PresenceState = 'active' | 'watching' | 'idle' | 'away' | 'offline';

export interface DeviceInfo {
  deviceId: string;
  name: string;
  platform: DevicePlatform;
  capabilities: DeviceCapability[];
  /** Highest tier currently allowed/advertised by this device */
  maxTier: PerceptionTier;
  /** Optional physical/context hint, e.g. "phone", "office-pc", "laptop" */
  locationHint?: string;
  agentVersion?: string;
  lastSeenAt: number;
  online: boolean;
}

/** Tier 1: Lightweight device activity & screen state sample */
export interface DeviceActivitySample {
  deviceId: string;
  deviceName?: string;
  platform: DevicePlatform;
  /** Timestamp (ms) when sampled on the source device */
  at: number;
  /** Normalized foreground app / package / process name */
  appId: string;
  /** Optional human-friendly app label (e.g. "微信", "Bilibili", "VS Code") */
  appLabel?: string;
  /** Window title, page title, or Android activity/route name */
  title: string;
  /** Milliseconds since last direct user interaction on this device; null when unmeasurable */
  idleMs: number | null;
  /** True when the platform collector could not measure idle time (never forged as 0) */
  idleUnknown?: boolean;
  /** Screen power state (true=on, false=off/sleeping) */
  screenOn?: boolean;
  /** Lock screen / screensaver active */
  locked?: boolean;
  /** True when watching video/media so idle threshold can relax */
  media?: boolean;
  /** Audio playback or mic active on the device */
  audioActive?: boolean;
  /** Optional incremental screen unlock / wake events since previous sample */
  unlockDelta?: number;
  /** Optional explicit screen-on duration delta (ms) reported by mobile OS UsageStats */
  activeDurationMsDelta?: number;
  locationHint?: string;
  meta?: Record<string, unknown>;
}

/** Tier 1: Per-app usage duration statistics */
export interface AppUsageEntry {
  appId: string;
  appLabel: string;
  deviceId: string;
  activeMs: number;
  sessionCount: number;
  firstSeenAt: number;
  lastSeenAt: number;
  lastTitle?: string;
}

/** Tier 1: Screen viewing time & interaction cadence statistics */
export interface ScreenCadenceStats {
  deviceId: string;
  windowMinutes: number;
  /** Total screen-on / active viewing time in window (ms) */
  screenOnMs: number;
  /** Total active non-idle interaction time in window (ms) */
  activeMs: number;
  /** Number of screen unlock / wake episodes in window */
  unlockCount: number;
  /** Number of foreground app switches in window */
  appSwitchCount: number;
  /** Switches per hour normalized to window */
  switchesPerHour: number;
  /** Average continuous dwell time per app session (ms) */
  avgDwellMs: number;
  /** Longest single continuous focus block (ms) */
  longestFocusMs: number;
  /** Qualitative rhythm tag derived from cadence metrics */
  rhythm: 'deep_focus' | 'steady' | 'frequent_switching' | 'brief_glances' | 'inactive';
}

/** Tier 2: Raw or structured visible text block inside an app/window */
export interface PageTextBlock {
  role?: 'title' | 'heading' | 'body' | 'input' | 'button' | 'tab' | 'list_item' | 'chat' | 'other';
  text: string;
  boundsHint?: string;
  sensitive?: boolean;
}

/** Tier 2: Organized snapshot of what text is currently shown on screen */
export interface PageTextSnapshot {
  id: string;
  deviceId: string;
  platform: DevicePlatform;
  capturedAt: number;
  appId: string;
  appLabel?: string;
  pageTitle: string;
  /** Optional route / URL / Android Activity name */
  routeHint?: string;
  /** Cleaned, deduplicated, redacted compact description of the page content */
  summaryText: string;
  /** Key headings / tabs / highlighted lines */
  highlights: string[];
  /** Bounded cleaned text blocks */
  blocks: PageTextBlock[];
  /** Structural hash for fast dedup / scroll-change detection */
  contentHash: string;
  /** 0..1 text diff ratio compared with previous snapshot on this device */
  changeRatio?: number;
  /** Number of sensitive tokens redacted (passwords, OTPs, card numbers, etc.) */
  redactedCount: number;
  truncated: boolean;
}

/** Tier 3: Full-screen or active-window visual capture */
export type ScreenFrameKind = 'desktop_screen' | 'phone_screen' | 'window_capture';

export interface ScreenFrame {
  id: string;
  deviceId: string;
  platform: DevicePlatform;
  kind: ScreenFrameKind;
  capturedAt: number;
  mime: string;
  appId?: string;
  title?: string;
  bytes?: Uint8Array;
  /** Cortico attachment handle (log:... / mem:...) when bridged from event bus */
  blobHandle?: string;
  width?: number;
  height?: number;
  /** 0..1 visual change ratio vs previous frame from same device */
  changeRatio?: number;
  caption?: string;
  meta?: Record<string, unknown>;
}

/** Tier 4 (Optional Interface): Timestamped speaker-attributed utterance */
export interface AudioUtterance {
  id: string;
  sourceId: string;
  deviceId: string;
  startedAt: number;
  endedAt: number;
  speakerId: string;
  speakerLabel: string;
  isOwner: boolean;
  text: string;
  confidence?: number;
}

export interface AudioTimelineSummary {
  windowMinutes: number;
  utteranceCount: number;
  multiParty: boolean;
  speakers: Array<{
    speakerId: string;
    speakerLabel: string;
    isOwner: boolean;
    utteranceCount: number;
    talkSeconds: number;
  }>;
  transcript: string;
  utterances: AudioUtterance[];
}

/** Tier 4 (Optional Interface): External camera frame metadata */
export interface CameraFrame {
  id: string;
  sourceId: string;
  deviceId: string;
  capturedAt: number;
  mime: string;
  bytes?: Uint8Array;
  blobHandle?: string;
  changeRatio?: number;
  caption?: string;
  meta?: Record<string, unknown>;
}

export interface DeviceStateSummary {
  device: DeviceInfo;
  state: PresenceState;
  effectiveTier: PerceptionTier;
  lastActivity: DeviceActivitySample | null;
  effectiveIdleMs: number | null;
  streakMinutes: number;
  cadence1h: ScreenCadenceStats | null;
  latestPageText: PageTextSnapshot | null;
  latestScreenAt: number | null;
  /** Reasons why higher-tier data up to globalMaxTier is currently unavailable on this device */
  blockingReasons?: string[];
}

export interface CollectorErrorRecord {
  source: string;
  message: string;
  at: number;
  count: number;
}

export interface PerceptionDiagnostics {
  perceptionQuietActive?: boolean;
  perceptionQuietWindow?: string | null;
  timezone?: string;
  mobilePerceptionEnabled?: boolean;
  desktopPageTextEnabled?: boolean;
  desktopScreenCaptureEnabled?: boolean;
  tier4ExternalEnabled?: boolean;
  snowlumaPerceptionEnabled?: boolean;
  blockingReasons: string[];
  collectorErrors?: CollectorErrorRecord[];
}

export interface PresenceTransition {
  at: number;
  fromState: PresenceState;
  toState: PresenceState;
  activeDeviceId: string | null;
  reason: string;
}

export interface PresenceSnapshot {
  at: number;
  state: PresenceState;
  globalMaxTier: PerceptionTier;
  activeDeviceId: string | null;
  activeDeviceName: string | null;
  locationHint: string | null;
  globalIdleMs: number | null;
  devices: DeviceStateSummary[];
  topAppsToday: AppUsageEntry[];
  recentTransitions: PresenceTransition[];
  summary: string;
  diagnostics?: PerceptionDiagnostics;
}

export interface PerceptionContextPacket {
  generatedAt: number;
  timezone: string;
  triggerReason: string;
  effectiveMaxTier: PerceptionTier;
  presence: PresenceSnapshot;
  pageTexts: PageTextSnapshot[];
  selectedFrames: ScreenFrame[];
  externalAudio: AudioTimelineSummary | null;
  externalCameras: CameraFrame[];
  /** Layered, prompt-ready structured text for LLM active semantic analysis */
  promptText: string;
}

/** Cross-platform local collector contract implemented on Windows (win32) and Linux */
export interface ProgressiveCollector {
  readonly platform: DevicePlatform;
  readonly deviceId: string;
  readonly deviceName: string;
  sampleActivity(): Promise<DeviceActivitySample | null>;
  capturePageText?(maxChars?: number): Promise<PageTextSnapshot | null>;
  captureScreen?(width?: number, quality?: number): Promise<ScreenFrame | null>;
  capturePrint?(): Promise<Uint8Array | null>;
}
