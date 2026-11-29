import type { ToolDef } from 'cortico/core/types.ts';
import type { CheckinV2Bridge } from './integration-bridge.ts';

const empty = { type: 'object', additionalProperties: false, properties: {} } as const;
/** Runtime tool shapes match CheckinWorld.tools(); descriptions can also populate definition.describe. */
export function createPerceptionTools(bridge: CheckinV2Bridge): ToolDef[] {
  return [
    { name: 'perception_status', tags: ['read'], description: '查看多设备在线与当前状态。', parameters: empty,
      handler: async () => JSON.stringify(await bridge.status()) },
    { name: 'perception_page_text', tags: ['read'], description: '查看当前允许的设备页面文字摘要。',
      parameters: { type: 'object', additionalProperties: false, properties: { deviceId: { type: 'string', description: '可选设备编号' } } },
      handler: async (args) => JSON.stringify(await bridge.pageText(typeof args.deviceId === 'string' ? args.deviceId : undefined)) },
    { name: 'perception_set_tier', tags: ['write'], description: '按用户要求设置全局感知层级 1–4。',
      parameters: { type: 'object', additionalProperties: false, properties: { tier: { type: 'integer', enum: [1, 2, 3, 4] } }, required: ['tier'] },
      handler: async (args) => JSON.stringify(await bridge.setTier(args.tier)) },
    { name: 'perception_context', tags: ['read'], description: '查看当前可用的简短感知上下文。', parameters: empty,
      handler: async () => bridge.context('tool') },
  ];
}
