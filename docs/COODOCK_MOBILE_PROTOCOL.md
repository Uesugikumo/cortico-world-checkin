# CooDock Mobile perception protocol / 移动端感知协议

All messages are UTF-8 JSON. Timestamps are Unix milliseconds, durations milliseconds. Send one envelope per observation. `deviceId` is a stable installation-specific identifier; `at` is the source capture time. `deviceName` and `platform` are optional; platform defaults to `android`, except `coo_mobile.desktop_screen` defaults to `win32`. Supported platforms: `android`, `ios`, `win32`, `linux`, `darwin`, `camera`, `robot`, `other`. Invalid envelopes and payloads are rejected. Unknown fields are ignored by normalization. Do not reuse timestamps for different observations when possible.

## L1: app usage and screen state / 应用使用与屏幕状态

Use Android `UsageStatsManager` (with usage access granted) to identify the foreground package and collect aggregate usage; use screen on/off and user-present/lock state broadcasts plus platform APIs for screen and lock status. `idleMs` is time since the last direct interaction as measured by the app; do not invent an exact value if the OS does not expose one. Deltas are nonnegative, accumulated since the previous successful report, and must not be replayed with a new timestamp. `usageStats` is optional; `sessionCount` is a nonnegative integer.

```json
{"type":"coo_mobile.activity","deviceId":"phone-1","deviceName":"Phone","platform":"android","at":1730000000000,"payload":{"packageName":"com.example.reader","appLabel":"Reader","activityName":"ReaderActivity","pageTitle":"Article","screenOn":true,"locked":false,"unlockDelta":1,"activeDurationMsDelta":15000,"idleMs":1200,"usageStats":[{"packageName":"com.example.reader","appLabel":"Reader","activeDurationMs":15000,"sessionCount":1}]}}
```

`packageName` (前台包名), `screenOn` (屏幕开启), `locked` (锁定), `unlockDelta` (新增解锁次数), `activeDurationMsDelta` (新增活跃时长), and `idleMs` (空闲时长) are required. `appLabel` (应用名), `activityName` (Activity), `pageTitle` (页面标题), and `usageStats` (使用统计明细) are optional. `usageStats[].activeDurationMs` is the duration over the sender's stated collection window, not necessarily a delta; coordinate the window with the receiver.

## L2: visible page text / 可见页面文本

Use an explicitly enabled AccessibilityService to walk the visible foreground view tree. Exclude password fields and sensitive views **on the device**; never capture text from other apps without user consent. Supply only visible text and useful content descriptions. Avoid status bar and navigation chrome, notifications, hidden/offscreen nodes, and full unbounded trees. The receiver performs additional filtering, redaction, deduplication and length limiting, but that is not a substitute for source-side privacy filtering. Apply app deny lists and consent/policy controls before sending. Scroll and window-change events can trigger a fresh snapshot; `scrollHint` is descriptive only.

```json
{"type":"coo_mobile.page_text","deviceId":"phone-1","at":1730000001000,"payload":{"packageName":"com.example.reader","appLabel":"Reader","activityName":"ReaderActivity","pageTitle":"Article","routeHint":"/article/1","nodes":[{"text":"Article title","role":"heading","className":"android.widget.TextView","clickable":false,"password":false,"bounds":{"left":0,"top":100,"right":500,"bottom":160}},{"text":"Paragraph","contentDesc":"","role":"body"}],"scrollHint":"down"}}
```

`packageName` and `nodes` are required; `appLabel`, `activityName`, `pageTitle`, `routeHint` (路由), and `scrollHint` (滚动提示) are optional strings. Each node requires `text` (文本, may be empty); optional `className`, `contentDesc` (无障碍描述), `role`, `clickable`, `password`, `sensitive`, and `bounds` are typed as shown. Bounds are finite coordinates with right ≥ left and bottom ≥ top. Mark sensitive/password nodes, even though the sender should omit them. The receiver redacts recognizable OTPs near verification text, card/ID numbers, bearer tokens and labeled passwords; unknown secret formats can escape pattern matching. Use source-side exclusion for all private data.

## L3: screen capture / 屏幕截图

Use Android MediaProjection only with user consent and visible OS capture indication. Respect per-app restrictions and secure windows; do not bypass `FLAG_SECURE`. Prefer an opaque attachment handle when the receiver can resolve it; otherwise send standard padded base64. Width and height are positive integers. MIME must be `image/*`. At least one of `blobHandle` or `base64` is required.

```json
{"type":"coo_mobile.screen","deviceId":"phone-1","at":1730000002000,"payload":{"blobHandle":"log:attachment-123","mime":"image/jpeg","width":720,"height":1600,"packageName":"com.example.reader","pageTitle":"Article"}}
```

Desktop capture uses the same payload with `type` = `coo_mobile.desktop_screen` and an appropriate `platform`. `base64` (图像字节) can replace `blobHandle` (附件句柄). `packageName` and `pageTitle` are optional.

## Interaction events / 互动事件

`coo_mobile.message` and `coo_mobile.pet_touch` are normalized as activity, not as page text. Their payload is an object with optional string `packageName`, `appLabel`, `pageTitle`, `text`, and nonnegative `idleMs`. Message text is deliberately not propagated into activity metadata.

```json
{"type":"coo_mobile.pet_touch","deviceId":"phone-1","at":1730000003000,"payload":{"idleMs":0}}
```

## Cadence and budget / 采样频率与电量预算

Starting targets, not OS guarantees: L1 every 15–30 seconds while interactive and on state changes, backing off to 1–5 minutes when locked; L2 on meaningful window/scroll changes, debounced 1–3 seconds and capped at one capture per 5 seconds; L3 only while explicitly enabled, initially no more often than every 30–60 seconds and only when content changes. Stop L2/L3 when locked, screen off, denied, or permission revoked. Batch network transfers and back off offline. Target under 1% additional battery per hour for L1 and under 2–3% per hour for L1+L2 on a representative phone; measure L3 separately because encoding and upload dominate. Validate with Android battery profiling across devices and make all intervals configurable.
