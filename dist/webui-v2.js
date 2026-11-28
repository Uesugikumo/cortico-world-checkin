// Where Are You v2 · 渐进感知。宿主通过 ctx.invoke 提供数据。
function mountPerception(ctx) {
  const ui = ctx.ui;
  const sheet = ui.sheet({ title: '' });
  const head = sheet.el.querySelector('h3');
  if (head) head.remove();
  const root = document.createElement('div');
  const message = document.createElement('p');
  message.setAttribute('role', 'status');
  const selector = document.createElement('fieldset');
  const legend = document.createElement('legend');
  legend.textContent = '全局感知层级上限（仅控制上限，各端能力与开关需对应开启）';
  selector.append(legend);
  const tiers = [
    ['L1 在线、应用与屏幕节奏', '轻 · 基础设备信息'],
    ['L2 页面文字摘要', '中 · 可见文字（桌面端需开启「电脑页面文字」）'],
    ['L3 屏幕画面', '重 · 图像内容（桌面端需开启「电脑屏幕画面」）'],
    ['L4 外部音视频插件', '最重 · 需额外开启 L4 插件开关与服务地址'],
  ];
  const radios = tiers.map(([name, detail], i) => {
    const label = document.createElement('label');
    label.style.display = 'block';
    const radio = document.createElement('input');
    radio.type = 'radio'; radio.name = 'perception-tier'; radio.value = String(i + 1);
    radio.addEventListener('change', async () => {
      if (!radio.checked) return;
      radios.forEach(r => { r.disabled = true; });
      try { await ctx.invoke('setTier', [{ tier: i + 1 }]); await refresh(); }
      catch (err) { message.textContent = `设置失败：${err instanceof Error ? err.message : String(err)}`; await refresh(false); }
      finally { radios.forEach(r => { r.disabled = false; }); }
    });
    label.append(radio, document.createTextNode(` ${name} — ${detail}`)); selector.append(label); return radio;
  });
  const content = document.createElement('div');
  root.append(selector, message, content); sheet.body.append(root); ctx.root.appendChild(sheet.el);
  const add = (parent, tag, value) => { const el = document.createElement(tag); el.textContent = value; parent.append(el); return el; };
  const minutes = ms => `${Math.round((ms || 0) / 60000)} 分钟`;
  async function refresh(clearMessage = true) {
    try {
      const [status, usage, pages, slots] = await Promise.all([
        ctx.invoke('status'), ctx.invoke('usage'), ctx.invoke('pageText'), ctx.invoke('externalStatus'),
      ]);
      if (ctx.signal && ctx.signal.aborted) return;
      radios.forEach((radio, i) => { radio.checked = status.globalMaxTier === i + 1; });
      content.replaceChildren();
      const diag = status.diagnostics;
      if (diag && (diag.blockingReasons?.length || diag.collectorErrors?.length || diag.perceptionQuietWindow)) {
        add(content, 'h4', '状态与阻塞说明');
        if (diag.perceptionQuietWindow) {
          add(content, 'p', `暂停感知时段：${diag.perceptionQuietWindow}（${diag.timezone || 'local'}，${diag.perceptionQuietActive ? '生效中' : '未生效'}）`);
        }
        for (const reason of diag.blockingReasons || []) add(content, 'p', `· ${reason}`);
        if (status.globalMaxTier >= 2 && diag.desktopPageTextEnabled === false) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.textContent = '开启本机电脑页面文字 (L2)';
          btn.addEventListener('click', async () => {
            btn.disabled = true;
            try { await ctx.invoke('setOption', [{ desktopPageTextEnabled: true }]); await refresh(); }
            catch (err) { message.textContent = `开启失败：${err instanceof Error ? err.message : String(err)}`; }
            finally { btn.disabled = false; }
          });
          content.append(btn);
        }
        for (const err of diag.collectorErrors || []) {
          add(content, 'p', `采集异常 [${err.source}]（${err.count} 次）：${err.message}`);
        }
      }
      add(content, 'h4', '设备');
      if (!status.devices.length) add(content, 'p', '还没有设备');
      for (const d of status.devices) {
        const card = document.createElement('section');
        add(card, 'strong', `${d.device.name} · ${d.device.online ? '在线' : '离线'}`);
        const caps = Array.isArray(d.device.capabilities) ? d.device.capabilities.join(', ') : '';
        add(card, 'p', `${d.state} · 有效 L${d.effectiveTier}（设备上限 L${d.device.maxTier}）· ${d.lastActivity?.appLabel || d.lastActivity?.appId || '暂无前台应用'}${caps ? ` · 能力：${caps}` : ''}`);
        if (Array.isArray(d.blockingReasons) && d.blockingReasons.length) {
          add(card, 'p', `受限原因：${d.blockingReasons.join('；')}`);
        }
        content.append(card);
      }
      add(content, 'h4', '今天的应用与最近一小时的屏幕节奏');
      add(content, 'p', usage.apps.map(a => `${a.appLabel || a.appId} ${minutes(a.activeMs)}（${a.sessionCount} 次）`).join('；') || '暂无应用记录');
      for (const { deviceId, cadence } of usage.cadence) if (cadence) add(content, 'p', `${deviceId}：亮屏 ${minutes(cadence.screenOnMs)}，解锁 ${cadence.unlockCount} 次，切换 ${cadence.appSwitchCount} 次，${cadence.rhythm}`);
      const details = document.createElement('details'); add(details, 'summary', 'L2 页面文字预览');
      if (!pages.length) {
        const hints = [];
        if (status.globalMaxTier < 2) hints.push('当前全局感知上限为 L1');
        if (diag?.blockingReasons?.length) hints.push(...diag.blockingReasons);
        for (const d of status.devices) if (d.blockingReasons?.length) hints.push(`${d.device.name}：${d.blockingReasons.join('、')}`);
        add(details, 'p', hints.length ? `当前没有可用的页面文字（${hints.join('；')}）` : '当前没有可用的页面文字');
      }
      for (const page of pages) {
        add(details, 'p', `${page.appLabel || page.appId} · ${page.pageTitle}${page.truncated ? '（已截断）' : ''}：${page.summaryText}`);
      }
      content.append(details);
      add(content, 'h4', 'L4 外部插件');
      if (!slots.length) add(content, 'p', '没有连接外部插件');
      for (const slot of slots) {
        const errInfo = slot.lastError ? ` · 错误：${slot.lastError}${slot.consecutiveErrors ? `（连续 ${slot.consecutiveErrors} 次）` : ''}` : '';
        add(content, 'p', `${slot.kind} · ${slot.id}：${slot.available ? '可用' : '不可用'}${slot.detail ? `（${slot.detail}）` : ''}${errInfo}`);
      }
      if (clearMessage) message.textContent = '';
    } catch (err) { if (!ctx.signal?.aborted) message.textContent = `读不到：${err instanceof Error ? err.message : String(err)}`; }
  }
  void refresh();
  ctx.interval(() => void refresh(), 15000);
}
const bundle = { panels: { perception: { mount: mountPerception } } };
export { bundle as default };
