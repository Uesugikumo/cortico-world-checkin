import type { CheckinConfigSection } from '../config.ts';
import type { PerceptionTier, RedactionLevel } from './types.ts';
import type { ConfigGroup } from 'cortico/core/types.ts';
import type { Language } from 'cortico/core/language.ts';

/** Additional keys for worlds.checkin; merge with CHECKIN_DEFAULTS, never replace it. */
export interface PerceptionV2Config extends CheckinConfigSection {
  perceptionTier: PerceptionTier;
  hubListenHost: string;
  hubListenPort: number;
  hubToken: string;
  mobilePerceptionEnabled: boolean;
  mobilePageTextMaxChars: number;
  desktopPageTextEnabled: boolean;
  desktopPageTextMaxChars: number;
  desktopPageTextIntervalSeconds: number;
  desktopScreenCaptureEnabled: boolean;
  perceptionQuietFrom: string;
  perceptionQuietTo: string;
  privacyDefaultPasswordManagers: boolean;
  privacyAppDenylist: string[];
  redactionLevel: RedactionLevel;
  tier4ExternalEnabled: boolean;
  tier4AsrUrl: string;
  tier4DiarizationUrl: string;
  tier4CameraUrls: string[];
  snowlumaPerceptionEnabled: boolean;
  snowlumaDir: string;
  snowlumaOwnerUin: string;
  snowlumaPollSeconds: number;
  snowlumaWindowMinutes: number;
  snowlumaBeforeCount: number;
  snowlumaAfterCount: number;
  snowlumaIncludePrivate: boolean;
  snowlumaGroupAllowlist: string[];
  snowlumaGroupDenylist: string[];
}

export const PERCEPTION_V2_DEFAULTS = {
  perceptionTier: 1 as PerceptionTier,
  hubListenHost: '127.0.0.1', hubListenPort: 18790, hubToken: '',
  mobilePerceptionEnabled: true, mobilePageTextMaxChars: 4000,
  desktopPageTextEnabled: false, desktopPageTextMaxChars: 6000, desktopPageTextIntervalSeconds: 20,
  desktopScreenCaptureEnabled: false,
  perceptionQuietFrom: '', perceptionQuietTo: '',
  privacyDefaultPasswordManagers: true,
  privacyAppDenylist: [] as string[],
  redactionLevel: 'standard' as RedactionLevel,
  tier4ExternalEnabled: false,
  tier4AsrUrl: '', tier4DiarizationUrl: '', tier4CameraUrls: [] as string[],
  snowlumaPerceptionEnabled: false,
  snowlumaDir: '',
  snowlumaOwnerUin: '',
  snowlumaPollSeconds: 30,
  snowlumaWindowMinutes: 60,
  snowlumaBeforeCount: 40,
  snowlumaAfterCount: 10,
  snowlumaIncludePrivate: false,
  snowlumaGroupAllowlist: [] as string[],
  snowlumaGroupDenylist: [] as string[],
};

/** Same owner and fully qualified keys as the v0.4.0 settings groups. */
export function perceptionConfigGroups(language: Language): ConfigGroup[] {
  const zh = language === 'zh';
  const label = (cn: string, en: string) => zh ? cn : en;
  return [{
    id: 'world:checkin:perception', owner: 'world:checkin',
    schema: { type: 'object', title: label('渐进感知', 'Progressive perception'),
      description: label('先连接手机和设备；更高层级需要主动开启。', 'Connect your phone and devices first; higher tiers are opt-in.'),
      properties: {
        'worlds.checkin.perceptionTier': { type: 'integer', enum: [1, 2, 3, 4], title: label('感知层级上限', 'Perception tier cap'), 'x-hot': true },
        'worlds.checkin.hubListenHost': { type: 'string', title: label('Hub 监听地址', 'Hub listen host') },
        'worlds.checkin.hubListenPort': { type: 'integer', minimum: 1, maximum: 65535, title: label('Hub 端口', 'Hub port') },
        'worlds.checkin.hubToken': { type: 'string', title: label('Hub 令牌', 'Hub token') },
        'worlds.checkin.mobilePerceptionEnabled': { type: 'boolean', title: label('手机感知', 'Mobile perception'), 'x-hot': true },
        'worlds.checkin.mobilePageTextMaxChars': { type: 'integer', minimum: 1, title: label('手机页面文字上限', 'Mobile page text character limit'), 'x-hot': true },
        'worlds.checkin.desktopPageTextEnabled': { type: 'boolean', title: label('电脑页面文字', 'Desktop page text'), 'x-hot': true },
        'worlds.checkin.desktopPageTextMaxChars': { type: 'integer', minimum: 1, title: label('电脑页面文字上限', 'Desktop page text character limit'), 'x-hot': true },
        'worlds.checkin.desktopPageTextIntervalSeconds': { type: 'integer', minimum: 5, maximum: 3600, title: label('电脑页面文字采样间隔（秒）', 'Desktop page text interval (seconds)'), 'x-hot': true },
        'worlds.checkin.desktopScreenCaptureEnabled': { type: 'boolean', title: label('电脑屏幕画面', 'Desktop screen capture'), 'x-hot': true },
        'worlds.checkin.perceptionQuietFrom': { type: 'string', title: label('暂停感知从（可选 HH:MM）', 'Pause perception from (optional HH:MM)'), 'x-hot': true },
        'worlds.checkin.perceptionQuietTo': { type: 'string', title: label('暂停感知到（可选 HH:MM）', 'Pause perception to (optional HH:MM)'), 'x-hot': true },
        'worlds.checkin.privacyDefaultPasswordManagers': { type: 'boolean', title: label('自动排除常见密码管理器', 'Exclude well-known password managers'), 'x-hot': true },
        'worlds.checkin.privacyAppDenylist': { type: 'array', items: { type: 'string' }, title: label('隐私应用排除名单', 'Private app denylist'), 'x-hot': true },
        'worlds.checkin.redactionLevel': { type: 'string', enum: ['minimal', 'standard', 'strict'], title: label('敏感文本脱敏强度', 'Text redaction level'), 'x-hot': true },
        'worlds.checkin.tier4ExternalEnabled': { type: 'boolean', title: label('外部感知插件', 'External perception plugins'), 'x-hot': true },
        'worlds.checkin.tier4AsrUrl': { type: 'string', title: label('语音转写地址', 'ASR URL') },
        'worlds.checkin.tier4DiarizationUrl': { type: 'string', title: label('说话人分离地址', 'Diarization URL') },
        'worlds.checkin.tier4CameraUrls': { type: 'array', items: { type: 'string' }, title: label('摄像头地址', 'Camera URLs') },
        'worlds.checkin.snowlumaPerceptionEnabled': { type: 'boolean', title: label('SnowLuma QQ 群聊感知（本地只读）', 'SnowLuma QQ chat perception (local read-only)'), 'x-hot': true },
        'worlds.checkin.snowlumaDir': { type: 'string', title: label('SnowLuma 数据根目录', 'SnowLuma root directory'), 'x-hot': true },
        'worlds.checkin.snowlumaOwnerUin': { type: 'string', title: label('SnowLuma 主人 QQ 号（留空自动读配置）', 'SnowLuma owner UIN (blank to auto-read)'), 'x-hot': true },
        'worlds.checkin.snowlumaPollSeconds': { type: 'integer', minimum: 5, maximum: 3600, title: label('SnowLuma 轮询间隔（秒）', 'SnowLuma poll interval (seconds)'), 'x-hot': true },
        'worlds.checkin.snowlumaWindowMinutes': { type: 'integer', minimum: 1, maximum: 1440, title: label('SnowLuma 回看时间窗（分钟）', 'SnowLuma lookback window (minutes)'), 'x-hot': true },
        'worlds.checkin.snowlumaBeforeCount': { type: 'integer', minimum: 0, maximum: 200, title: label('锚点前保留条数', 'Messages before owner anchor'), 'x-hot': true },
        'worlds.checkin.snowlumaAfterCount': { type: 'integer', minimum: 0, maximum: 200, title: label('锚点后保留条数', 'Messages after owner anchor'), 'x-hot': true },
        'worlds.checkin.snowlumaIncludePrivate': { type: 'boolean', title: label('SnowLuma 包含私聊消息', 'SnowLuma include private messages'), 'x-hot': true },
        'worlds.checkin.snowlumaGroupAllowlist': { type: 'array', items: { type: 'string' }, title: label('SnowLuma 群白名单（留空全部）', 'SnowLuma group allowlist (blank for all)'), 'x-hot': true },
        'worlds.checkin.snowlumaGroupDenylist': { type: 'array', items: { type: 'string' }, title: label('SnowLuma 群排除名单', 'SnowLuma group denylist'), 'x-hot': true },
      } },
  }];
}
