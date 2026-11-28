# Where Are You v2 — Progressive Multi-Device Perception Architecture

## Vision
Upgrade `cortico-world-checkin` ("Where Are You" v0.4.0) into a **Single-Hub, Multi-Device Progressive Perception World** for Cortico, with **CooDock Mobile App** and **Multi-Device Internal Info Organization** as the primary focus.

Instead of all-or-nothing surveillance, perception is organized into **4 progressive tiers (L1 -> L4)** where each tier adds richer context and higher intimacy/cost, controllable globally and per-device:

- **Tier 1 (`L1` — Presence, App Usage & Screen Cadence, lightest)**:
  - Per-device online/heartbeat, screen on/off, lock state.
  - Foreground app/package & window/activity title.
  - **App Usage Duration**: active time per app across rolling windows (10m, 1h, daily) & session counts.
  - **Screen Time & Frequency**: screen-on/unlock frequency, app-switch rate, average dwell time, active vs idle ratio.
  - Cross-device presence fusion (which device the user is actively on right now, handoff history PC <-> Phone).
- **Tier 2 (`L2` — In-App Page Text & Semantic Description, medium)**:
  - Captures and organizes the visible text on the current screen/page without needing raw screenshots:
    - **CooDock Mobile App**: AccessibilityNodeInfo / view-tree text extraction -> cleaned, deduplicated, privacy-redacted summary of "what text is on the screen page the user is reading/viewing".
    - **Windows PC**: UI Automation (UIA) visible foreground text extraction (document/heading/tab/text nodes, password fields excluded).
    - **Linux PC**: AT-SPI2 / window-title fallback adapter.
  - Noise stripping (status bars, nav chrome, repeated icons), secret/OTP redaction, scroll/page-change diffing, and rolling page narrative.
- **Tier 3 (`L3` — Full Screen Visual Content, heavier)**:
  - Full-screen / active-window image capture (`ScreenFrame`) from Windows PC, Linux desktop, or CooDock phone (`coo_mobile.screen` / `coo_mobile.desktop_screen`).
  - Perceptual fingerprint / change-ratio gating (32x18 luma print + byte/hash fallback), rate-limited, quiet-hour aware, privacy app denylist enforced.
- **Tier 4 (`L4` — External Audio/ASR/Diarization & Camera Monitoring, heaviest — Pluggable Interface Only)**:
  - Deliberately lightweight, opt-in, disabled by default, decoupled from any specific hardware.
  - Defines clean plugin contracts (`AudioTranscriptProvider`, `SpeakerDiarizationProvider`, `CameraFeedProvider`) and an isolated `ExternalSenseRegistry`.
  - Provides small HTTP reference adapters for OpenAI-compatible ASR (`POST /v1/audio/transcriptions`), diarization sidecar (`POST /v1/diarizations`), and passive camera HTTP frame feeds (`GET /v1/frames`).

## Core Constraints
1. **100% Backward Compatible with v0.4.0**: Existing config keys, tools (`checkin_note`, `checkin_list`, `checkin_done`, `checkin_activity`, `journal_read`, `journal_append`), events, and QQ relay stay intact.
2. **Windows-First Executable, Linux-Ready**: Runs cleanly on Windows (`win32`) using Node >=22/24 + PowerShell, with a clean `ProgressiveCollector` abstraction and Linux adapter so migrating the hub back to Linux requires minimal effort.
3. **Zero Heavy Runtime Dependencies**: Pure Node.js >=22/24 ESM + TypeScript (compatible with Node 24 native strip-types: NO `enum`, NO `namespace`, NO constructor parameter properties; always use `import type` for type-only imports; use explicit `.ts` extensions in relative imports). Tests use built-in `node:test` and `node:assert/strict`.
4. **Clean Upstream Handoff**: Modular, readable, well-tested code so the original author can easily polish copy, prompt cadence, and UI details.

## Parallel Module Ownership (5 Disjoint Tracks)
- Shared base (`feat/way-v2-base`): `docs/ARCHITECTURE.md`, `src/perception/types.ts`
- Track 1 (`wt-hub` / `feat/hub-presence`): `src/perception/policy.ts`, `src/perception/usage-tracker.ts`, `src/perception/hub.ts`, `src/perception/ingest-server.ts`, `src/perception/context-builder.ts`, `test/hub-presence.test.ts`
- Track 2 (`wt-mobile-text` / `feat/mobile-text`): `src/mobile/protocol.ts`, `src/mobile/text-organizer.ts`, `src/mobile/coodock-bridge.ts`, `docs/COODOCK_MOBILE_PROTOCOL.md`, `test/mobile-text.test.ts`
- Track 3 (`wt-desktop-collectors` / `feat/desktop-collectors`): `src/collectors/probe-l1.ps1`, `src/collectors/page-text-l2.ps1`, `src/collectors/windows-collector.ts`, `src/collectors/linux-collector.ts`, `src/agent/remote-agent.ts`, `src/agent/cli.ts`, `test/desktop-collectors.test.ts`
- Track 4 (`wt-external-interfaces` / `feat/external-interfaces`): `src/external/contracts.ts`, `src/external/registry.ts`, `src/external/audio-adapter.ts`, `src/external/camera-adapter.ts`, `test/external-interfaces.test.ts`
- Track 5 (`wt-world-ui-handoff` / `feat/world-ui-handoff`): `src/perception/config-ext.ts`, `src/perception/tools-ext.ts`, `src/perception/integration-bridge.ts`, `dist/webui-v2.js`, `docs/HANDOFF_TO_AUTHOR.md`, `test/world-ui-ext.test.ts`
