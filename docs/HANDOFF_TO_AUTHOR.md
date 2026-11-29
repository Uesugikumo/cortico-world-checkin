# 给 Uesugikumo 的 v2 交接

这套扩展先服务 **CooDock 手机和多设备内部信息整理**：L1 汇总在线、前台应用、使用时长与亮屏节奏；L2 在授权后整理可见页面文字；L3 才是屏幕画面；L4 只是默认关闭、与硬件解耦的外部语音/说话人/摄像头插件接口，不假定用户有摄像头或麦克风。层级是上限，单设备权限、隐私名单和安静时段仍须由采集与 hub 策略执行。页面文字必须先清洗、去重、脱敏，再送入 bridge。

## 模块地图

- `src/perception/types.ts`：跨轨共享结构；`policy.ts`、`hub.ts`、`usage-tracker.ts`、`context-builder.ts`、`ingest-server.ts` 分别负责权限、状态、统计、上下文和接入。
- `src/mobile/`：CooDock 协议、文字整理和手机接入；`src/collectors/`、`src/agent/`：电脑采集、默认关闭的 SnowLuma QQ 只读采集器（详见 `docs/SNOWLUMA_COLLECTOR.md`）与远端代理。
- `src/external/`：外部提供者契约、注册表和 HTTP 参考适配器。
- `src/perception/config-ext.ts`、`tools-ext.ts`、`integration-bridge.ts`：配置增量、四个工具和与其他轨解耦的桥；`dist/webui-v2.js`：独立面板模块。

## 合并后的接线

1. 在 `src/config.ts` 引入 `PERCEPTION_V2_DEFAULTS` 和 `perceptionConfigGroups`，把默认值展开合并到现有 `CHECKIN_DEFAULTS`，保留所有旧键；在 World 配置声明中采用 `PerceptionV2Config`。避免让 `config-ext.ts` 运行时反向引用 `config.ts`（现有引用仅为类型）。每次构造配置时复制两个数组，避免实例共享可变默认值。监听地址/端口/令牌变更需要重启或明确实现重绑定；不要把令牌写入日志或返回给面板。
2. 在 `src/world.ts` 初始化 `CheckinV2Bridge`，提供 `PerceptionBridgeAdapter`：`status()` 返回 hub 的 `PresenceSnapshot`；`setTier(tier)` 同时持久化配置并更新 hub 策略，完成后 `status()` 必须反映新值；`context(reason)` 调用上下文构建器；`externalStatus()` 把注册表状态映射为 `{ id, kind, available, detail? }[]`。这些是适配契约，不假定各轨最终 API 名称。接线前核对各轨实际导出和生命周期，在 World 停止时关闭 hub、采集器及注册表。
3. `tools()` 在现有六个工具后展开 `...createPerceptionTools(bridge)`；在 `src/definition.ts` 的 `describe.tools` 同步四项名称、参数、标签与描述，保留原描述。`perception_set_tier` 只在用户要求时调用；权限仍由策略层执行。
4. `webUi()` 的 `panels` 增加 `{ id: 'perception', title: '渐进感知', description: '设备与感知层级', getMethods: ['status', 'usage', 'pageText', 'externalStatus'] }`，`invokePanel` 在原分支之前加 `if (panel === 'perception') return bridge.invoke(method, args)`；`config` 使用 `[...checkinConfigGroups(language), ...perceptionConfigGroups(language)]`。`setTier` 是写方法，不放进 `getMethods`。
5. 当前 `package.json` 只装载一个 `webUiClient`。把 `dist/webui-v2.js` 的 `perception` panel 合并进现有 `dist/webui.js` 的 bundle，或产出同时包含旧两个面板与新面板的组合模块，再修改入口；单独替换为 v2 文件会丢失旧面板。
6. 需要事件时，在已有 `checkin.activity` 等事件的生成路径用 `formatPerceptionEvent(snapshot)` 生成正文，再沿用原有事件发送和节流逻辑；不要把每次采样都推给模型。`bridge.context()` 信任构建器已按全局和逐设备策略过滤，策略变化时应失效缓存；它会在检测到层级不一致时退回 L1。旧截图、QQ 和跟进功能的行为不因引入配置自动改变，接线时需统一处理旧截图开关与 v2 上限。

## 验证

Node 22/24：`node --test test/world-ui-ext.test.ts`；合并后再运行 `node --test test/hub-presence.test.ts test/mobile-text.test.ts test/desktop-collectors.test.ts test/external-interfaces.test.ts test/world-ui-ext.test.ts` 和原有测试。用真实手机及电脑验证配对、离线、逐设备降级、敏感应用排除、安静时段、重启持久化与旧面板；L4 未启用时不启动外部采集。

## 文案可以改哪里

`config-ext.ts` 的中英文标题与说明、`tools-ext.ts` 的工具描述、`formatPerceptionEvent` 的第一人称正文、`webui-v2.js` 的层级说明和空状态均可调整。事件频率、是否开口仍由原 World 决定；设备状态只是线索，不要把推测写成事实。
