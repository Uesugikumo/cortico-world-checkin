# SnowLuma QQ 群聊渐进采集器（Opt-in）

`SnowLumaCollector` 是 `Where Are You` v2 渐进感知体系的一个**默认关闭、纯本地只读**的采集器，用来把本机 SnowLuma 已经落库的 QQ 群聊（以及可选私聊）整理成 L1 活跃度与 L2 上下文摘要，送入 `PerceptionHub`。

## 设计原则

- **默认关闭（Opt-in）**：`worlds.checkin.snowlumaPerceptionEnabled` 默认为 `false`，未主动开启时不会访问任何数据库或启动轮询定时器。
- **本地只读**：直接以只读方式读取 SnowLuma 的 `data/cortico-native.sqlite`（`events` 表）和 `data/<ownerUin>/snowluma_identity.db`（`groups` 表），不写入事件库、不占 OneBot WebSocket。
- **主人锚点切片（Owner-Anchor Slicing）**：不是把所有群聊原封不动塞进上下文，而是只保留与主人相关的消息（主人本人发言、被 `@`、被回复，或可选的私聊），默认按**前 40 条、后 10 条**（`beforeCount: 40` / `afterCount: 10`）提取上下文；当多条命中发言的窗口存在重叠或相邻时，直接合并为一段连续上下文（从该段首条命中前 40 条到末条命中后 10 条，不按单条重复展开），未命中群仅保留轻量活跃统计。
- **敏感内容脱敏与截断**：复用 `mobile/text-organizer.ts` 的脱敏逻辑（支持 `minimal` / `standard` / `strict` 三档），自动屏蔽验证码、密钥/令牌与敏感号段，并遵守字符上限与 `truncated` 标记。
- **跨平台可用**：支持本地挂载在 `CheckinWorld` 中运行（Windows / Linux / macOS 均可用），也可以通过远端 Agent CLI 独立运行上报到 Hub。

## 两种用法

### 1. 在 `Where Are You`（`worlds.checkin`）中本地开启

在 `config.json` 的 `worlds.checkin` 中配置（所有项均支持热更新）：

```json
{
  "worlds": {
    "checkin": {
      "enabled": true,
      "perceptionTier": 2,
      "snowlumaPerceptionEnabled": true,
      "snowlumaDir": "/path/to/snowluma",
      "snowlumaOwnerUin": "",
      "snowlumaPollSeconds": 30,
      "snowlumaWindowMinutes": 60,
      "snowlumaBeforeCount": 40,
      "snowlumaAfterCount": 10,
      "snowlumaIncludePrivate": false,
      "snowlumaGroupAllowlist": [],
      "snowlumaGroupDenylist": []
    }
  }
}
```

说明：

- `snowlumaOwnerUin` 留空时，会自动从 `<snowlumaDir>/config/native-bridge.json` 的 `accountId` 读取。
- 当全局感知层级为 `L1` 时，仅上报设备在线与 QQ 活跃概览（L1）；升到 `L2` 及以上时，才会把锚点切片后的群聊上下文作为 `PageTextSnapshot` 送入 `PerceptionHub`。
- 异常（路径缺失、SQLite 读取失败等）会写入 `CollectorHealthTracker`，并通过 `perception_status` 的 `diagnostics.collectorErrors` 暴露，绝不静默伪造 `idleMs: 0`。

### 2. 通过远端 Agent CLI 独立上报

如果 SnowLuma 运行在另一台机器上，可以用 `src/agent/cli.ts` 作为独立采集代理向 Hub 推送：

```bash
node src/agent/cli.ts \
  --collector snowluma \
  --hub http://127.0.0.1:18790 \
  --token <your-hub-token> \
  --device-id snowluma-qq-main \
  --name "QQ (SnowLuma)" \
  --max-tier 2 \
  --snowluma-dir /path/to/snowluma \
  --owner-uin 10001 \
  --window-minutes 60 \
  --before-count 40 \
  --after-count 10
```

可选标志：

- `--include-private`：同时纳入私聊消息。
- `--once`：只采样并上报一次后退出（适合 cron / 一次性验证）。

## 群订阅批量同步与回滚（可选工具函数）

SnowLuma 默认只把 `native-bridge.json` 中已订阅会话的事件写入 `cortico-native.sqlite`。模块额外导出了两个可审计、可回滚的辅助函数：

- `syncSnowLumaGroupSubscriptions(options)`：从 `snowluma_identity.db` 读取所有 `active = 1` 的群，先支持 `dryRun: true` 预览；实跑时先对 `native-bridge.json` 落盘带时间戳的 `.bak-*` 备份，再通过本机 native bridge 的 `subscription.add` / `subscription.read` 生效并核验（永不打印或返回 `token`）。
- `rollbackSnowLumaSubscriptions(options)`：按备份文件通过 `subscription.replace` 恢复实时订阅并原子写回 `native-bridge.json`。
