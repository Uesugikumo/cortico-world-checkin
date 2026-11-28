import type { AudioTimelineSummary, PerceptionContextPacket, PerceptionTier } from './types.ts';
import type { PerceptionHub } from './hub.ts';
export interface ContextOptions { now?: number; timezone?: string; triggerReason?: string; maxTier?: PerceptionTier }
export function buildPerceptionContextPacket(hub: PerceptionHub, options: ContextOptions = {}): PerceptionContextPacket {
  const now = options.now ?? Date.now(), presence = hub.getPresenceSnapshot(now), tier = Math.min(options.maxTier ?? 4, presence.globalMaxTier) as PerceptionTier;
  const pageTexts = tier >= 2 ? hub.getPageTexts(now) : [], selectedFrames = tier >= 3 ? hub.getFrames(now) : [], externalCameras = tier >= 4 ? hub.getCameras(now) : [];
  const utterances = tier >= 4 ? hub.getAudio(now).filter(u => u.endedAt <= now && u.endedAt >= now - 3600000) : [];
  let externalAudio: AudioTimelineSummary | null = null;
  if (utterances.length) {
    const speakers = new Map<string, AudioTimelineSummary['speakers'][number]>();
    for (const u of utterances) { let s = speakers.get(u.speakerId); if (!s) { s = { speakerId: u.speakerId, speakerLabel: u.speakerLabel, isOwner: u.isOwner, utteranceCount: 0, talkSeconds: 0 }; speakers.set(u.speakerId, s); } s.utteranceCount++; s.talkSeconds += Math.max(0, u.endedAt - u.startedAt) / 1000; }
    externalAudio = { windowMinutes: 60, utteranceCount: utterances.length, multiParty: speakers.size > 1, speakers: [...speakers.values()], transcript: utterances.map(u => `${u.speakerLabel}: ${u.text}`).join('\n'), utterances };
  }
  const cadence = presence.devices.find(d => d.device.deviceId === presence.activeDeviceId)?.cadence1h;
  const lines = ['L1 — Presence and usage', `Active device: ${presence.activeDeviceName ?? 'none'}; state: ${presence.state}`, `Today: ${presence.topAppsToday.slice(0, 5).map(a => `${a.appLabel} ${Math.round(a.activeMs / 60000)}m`).join(', ') || 'none'}`, `1h cadence: ${cadence ? `${cadence.rhythm}, ${Math.round(cadence.activeMs / 60000)}m active, ${cadence.appSwitchCount} switches` : 'unavailable'}`, `Recent transitions: ${presence.recentTransitions.slice(-5).map(t => `${new Date(t.at).toISOString()} ${t.toState} (${t.activeDeviceId ?? 'none'})`).join('; ') || 'none'}`];
  if (tier >= 2) lines.push('L2 — Page text', ...pageTexts.map(p => `${p.appLabel ?? p.appId}: ${p.pageTitle} — ${p.summaryText}${p.truncated ? ' [truncated]' : ''}${p.highlights.length ? `; highlights: ${p.highlights.join('; ')}` : ''}`));
  if (tier >= 3) lines.push('L3 — Screen frames', ...selectedFrames.map(f => `${f.deviceId}: ${f.kind}, ${f.mime}, ${new Date(f.capturedAt).toISOString()}${f.caption ? ` — ${f.caption}` : ''}`));
  if (tier >= 4) lines.push('L4 — External senses', externalAudio?.transcript ?? 'No audio', ...externalCameras.map(f => `${f.deviceId}: ${f.caption ?? 'camera frame'}`));
  return { generatedAt: now, timezone: options.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone, triggerReason: options.triggerReason ?? 'unspecified', effectiveMaxTier: tier, presence, pageTexts, selectedFrames, externalAudio, externalCameras, promptText: lines.join('\n') };
}
