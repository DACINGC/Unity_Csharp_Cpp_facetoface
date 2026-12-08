/* 真实浏览器验证（无头 Chrome + CDP），覆盖本轮改动的运行时行为。
 * 用法: node md_viewer/verify_browser.js            （需服务已启动）
 * 说明: 只读验证——不重启/不关闭服务，不改任何文件。
 *       Node 22+ 内置 WebSocket，因此无需安装 CDP 库。
 */
"use strict";
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const BASE = process.env.MDVIEWER_URL || "http://127.0.0.1:8765";
const CHROME = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  path.join(process.env.LOCALAPPDATA || "", "Google\\Chrome\\Application\\chrome.exe"),
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
].find((p) => { try { return fs.existsSync(p); } catch (e) { return false; } });

let failures = 0;
const ok = (m) => console.log("  ✓ " + m);
const fail = (m) => { failures++; console.log("  ✗ " + m); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- 极简 CDP 客户端 ---------- */
class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.events = [];
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      } else if (msg.method) this.events.push(msg);
    });
  }
  send(method, params) {
    const id = ++this.id;
    const msg = { id, method, params: params || {} };
    if (this.sessionId) msg.sessionId = this.sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(msg));
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error("CDP timeout: " + method)); } }, 15000);
    });
  }
  async eval(expr) {
    const r = await this.send("Runtime.evaluate", {
      expression: expr, returnByValue: true, awaitPromise: true
    });
    if (r.exceptionDetails) throw new Error("页面异常: " + JSON.stringify(r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
    return r.result.value;
  }
}

(async () => {
  if (!CHROME) { console.log("未找到 Chrome/Edge，跳过浏览器验证"); process.exitCode = 0; return; }
  const profile = path.join(os.tmpdir(), "dsh-cdp-profile-" + Date.now());
  const port = 9333;
  const child = spawn(CHROME, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--remote-debugging-port=" + port, "--user-data-dir=" + profile, "about:blank"
  ], { stdio: "ignore", detached: false });

  const cleanup = () => {
    try { ws && ws.close(); } catch (e) {}
    try { child.kill("SIGKILL"); } catch (e) {}
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {}
  };
  // 注意：不要用 process.on("exit") 做清理——该钩子在 process.exit() 时不会执行，
  // 而打开的 WebSocket 与未杀死的 Chrome 子进程都会让 Node 事件循环一直不退出（表现为脚本挂起）。
  // 这里改为显式收尾 + 强制退出。
  const finish = (code) => {
    cleanup();
    process.exitCode = code;
    // 给 stdout 一点时间冲刷，然后强制退出，避免残留句柄拖住进程
    setTimeout(() => process.exit(code), 50).unref();
  };

  // 等调试端口就绪
  let version = null;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      version = await r.json(); break;
    } catch (e) { await sleep(250); }
  }
  if (!version) { fail("Chrome 调试端口未就绪"); finish(1); return; }
  console.log("真实浏览器验证（" + (version.Browser || "Chrome") + "）");

  // 用浏览器级 WebSocket 建目标（/json/new 在新版 Chrome 需要 PUT 且返回格式不同，不可靠）
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener("open", res); ws.addEventListener("error", rej); });
  const cdp = new CDP(ws);
  await cdp.send("Target.setDiscoverTargets", { discover: true }).catch(() => {});
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const attached = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const sessionId = attached.sessionId;
  // flatten 模式下所有会话消息都走同一连接；给 CDP 加上 sessionId 支持
  cdp.sessionId = sessionId;
  await cdp.send("Runtime.enable");
  await cdp.send("Page.enable");
  await cdp.send("Log.enable");
  await cdp.send("Network.enable");
  /* 固定视口宽度：headless 默认窗口只有 800px 宽，会落进 .home-grid 的单列降级分支 ——
   * 那时两卡各占一行、行高互相独立，「两卡等高」这类只在双列下成立的布局契约就测不出来。 */
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url: BASE + "/" });

  // 等首页渲染完成（标题栏出现「学习工作台」）
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      ready = await cdp.eval("!!document.querySelector('#home-page') && !document.querySelector('#home-page').classList.contains('hidden')");
      if (ready) break;
    } catch (e) {}
    await sleep(250);
  }
  if (!ready) fail("页面未在预期时间内完成首页渲染");
  else ok("页面加载并渲染首页");

  /* 0) 首页「待复习」与「最近打开」两卡必须等高。
   * 依赖 .home-grid 的 align-items:stretch + 两卡内列表限同一 max-height。
   * 历史上用的是 align-items:start —— 两张卡各按自身内容高度渲染，
   * 一边 6 条、一边 8 条就会一高一低参差。这是布局行为，静态断言测不出来。 */
  const cardHeights = await cdp.eval(`(function(){
    var grid = document.querySelector('.home-grid');
    if (!grid) return null;
    var cards = Array.prototype.slice.call(grid.children);
    return { count: cards.length, heights: cards.map(function(c){ return Math.round(c.getBoundingClientRect().height); }) };
  })()`);
  if (cardHeights && cardHeights.count === 2 && cardHeights.heights[0] > 0 &&
      cardHeights.heights[0] === cardHeights.heights[1]) {
    ok("首页两卡等高（待复习 / 最近打开 均为 " + cardHeights.heights[0] + "px）");
  } else {
    fail("首页两卡不等高：" + JSON.stringify(cardHeights));
  }

  /* 1) 运行时无真实错误。
   * 注意：不能用 Log 域的 error 文本判断——favicon.ico 的 404 也走 Log 且文本里**没有 URL**，
   * 过滤不掉。改为看 Network 域的响应状态，并按 URL 精确排除 favicon（浏览器默认请求，与本应用无关）。 */
  const badResponses = cdp.events
    .filter((e) => e.method === "Network.responseReceived" && e.params.response.status >= 400)
    .map((e) => e.params.response.status + " " + e.params.response.url)
    .filter((s) => !/favicon\.ico/i.test(s));
  const jsErrors = cdp.events
    .filter((e) => e.method === "Runtime.exceptionThrown")
    .map((e) => (e.params.exceptionDetails.exception && e.params.exceptionDetails.exception.description) || e.params.exceptionDetails.text);
  if (badResponses.length) fail("有失败请求: " + badResponses.slice(0, 3).join(" | "));
  else ok("无失败请求（已按 URL 排除 favicon.ico）");
  if (jsErrors.length) fail("有未捕获异常: " + jsErrors.slice(0, 2).join(" | "));
  else ok("无未捕获异常");

  /* 打开一篇真实文档：后续 aria-busy / 锚点检查需要处于文档视图 */
  const opened = await cdp.eval(`(async function(){
    var idx = await (await fetch('/api/index')).json();
    var md = idx.files.filter(function(f){ return f.type === 'md' && f.headings && f.headings.length > 3; })[0];
    return md ? { path: md.path, anchor: md.headings[1].anchor } : null;
  })()`);
  if (!opened) { fail("找不到可用于验证的文档"); finish(1); return; }
  await cdp.send("Page.navigate", { url: BASE + "/?path=" + encodeURIComponent(opened.path) + "&anchor=" + encodeURIComponent(opened.anchor) });
  let docReady = false;
  for (let i = 0; i < 40; i++) {
    try {
      docReady = await cdp.eval("!!document.querySelector('.doc h2[id], .doc h3[id]')");
      if (docReady) break;
    } catch (e) {}
    await sleep(250);
  }
  if (docReady) ok("文档视图已渲染（" + opened.path + "，锚点 " + opened.anchor + "）");
  else fail("文档未渲染出带 id 的标题");

  /* 2) P2-16：弹层打开时单键快捷键不作用到背后页面 */
  const modalGuard = await cdp.eval(`(function(){
    var before = document.documentElement.getAttribute('data-theme');
    // 打开帮助弹层
    var help = document.getElementById('help-overlay');
    help.classList.remove('hidden');
    var openOk = !help.classList.contains('hidden');
    // 在弹层打开状态下按 T（切主题）
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true }));
    var after = document.documentElement.getAttribute('data-theme');
    help.classList.add('hidden');
    return { openOk: openOk, guarded: before === after, before: before, after: after };
  })()`);
  if (modalGuard.openOk && modalGuard.guarded) ok("弹层打开时 't' 不再切换主题（P2-16 生效）");
  else fail("弹层未拦住单键快捷键：" + JSON.stringify(modalGuard));

  /* 3) 弹层关闭后快捷键恢复。
   * 注意：主题切换走了 View Transitions 的涟漪揭示，`data-theme` 是在 update 回调里写入的（异步，约一帧），
   * 所以这里必须轮询而不是同步读取——这测的正是"揭示动画生效 + 最终一定落到新主题"。 */
  const restored = await cdp.eval(`(async function(){
    var waitTheme = function (target) {
      return new Promise(function (done) {
        var n = 0;
        (function poll() {
          if (document.documentElement.getAttribute('data-theme') !== target || n++ > 60) return done();
          setTimeout(poll, 25);
        })();
      });
    };
    var before = document.documentElement.getAttribute('data-theme');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true }));
    await waitTheme(before);
    var after = document.documentElement.getAttribute('data-theme');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true })); // 还原
    await waitTheme(after);
    return before !== after;
  })()`);
  if (restored) ok("弹层关闭后 't' 恢复可用");
  else fail("弹层关闭后快捷键未恢复");

  /* 4) P2-3：锚点精确匹配——文档里存在带 id 的标题，且锚点确实滚到了对应位置 */
  const anchorJump = await cdp.eval(`(function(){
    var h = document.getElementById(${JSON.stringify(opened.anchor)});
    if (!h) return { found: false };
    var main = document.getElementById('main');
    return { found: true, id: h.id, scrollTop: main ? main.scrollTop : -1, hasTocLink: !!document.querySelector('.toc-link[data-anchor="' + h.id + '"]') };
  })()`);
  if (anchorJump.found && anchorJump.hasTocLink)
    ok("锚点 " + opened.anchor + " 在正文与目录中都能定位（P2-3 副作用：精确 id 匹配可用）");
  else fail("锚点定位异常：" + JSON.stringify(anchorJump));

  /* 5) P2-17：aria-busy 在渲染完成后为 false */
  const busy = await cdp.eval(`document.getElementById('content').getAttribute('aria-busy')`);
  if (busy === "false" || busy === null) ok("aria-busy 已复位（实际=" + busy + "）");
  else fail("aria-busy 仍是 " + busy + "（应已复位）");

  /* 6) P2-11：拖拽后 body.resizing 一定被清除 */
  const dragClean = await cdp.eval(`(function(){
    var r = document.getElementById('resizer');
    if (!r) return { skip: true };
    r.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientX: 500 }));
    var during = document.body.classList.contains('resizing');
    window.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 1 }));
    var afterCancel = document.body.classList.contains('resizing');
    // 再试一次：pointerdown 后用 pointerup 收尾
    r.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 2, clientX: 500 }));
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 2 }));
    var afterUp = document.body.classList.contains('resizing');
    return { during: during, afterCancel: afterCancel, afterUp: afterUp };
  })()`);
  if (dragClean.skip) console.log("  · 未找到 resizer，跳过拖拽检查");
  else if (dragClean.during && !dragClean.afterCancel && !dragClean.afterUp)
    ok("拖拽中加 resizing，pointercancel / pointerup 后均清除（P2-11 生效）");
  else fail("拖拽状态未正确收尾：" + JSON.stringify(dragClean));

  /* 7) P2-2：深链被筛选器挡住时不再静默回首页 */
  const deepLink = await cdp.eval(`(async function(){
    // 先把筛选设成 md，再用一个 txt 的 path 重新加载页面
    localStorage.setItem('mdviewer:filter', 'md');
    var idx = await (await fetch('/api/index')).json();
    var txt = idx.files.filter(function(f){ return f.type === 'txt'; })[0];
    if (!txt) return { skip: true };
    return { txtPath: txt.path };
  })()`);
  if (!deepLink.skip) {
    await cdp.send("Page.navigate", { url: BASE + "/?path=" + encodeURIComponent(deepLink.txtPath) });
    await sleep(2500);
    const landed = await cdp.eval(`(function(){
      var f = localStorage.getItem('mdviewer:filter');
      var toasts = Array.from(document.querySelectorAll('#toast')).map(function(t){return t.textContent;}).join(' ');
      return { filter: f, toast: toasts };
    })()`);
    if (landed.filter === "all") ok("深链打开后筛选被放宽为 'all'（P2-2 生效）");
    else fail("深链未放宽筛选，filter=" + landed.filter);
    // 还原筛选
    await cdp.eval("localStorage.setItem('mdviewer:filter','all')");
  } else console.log("  · 无 txt 文件，跳过深链检查");

  /* ===== 本轮特色动效：静态断言测不到「动画真的在跑」，这里用运行时探针逐个确认 ===== */
  console.log("本轮特色动效探针");
  // 前面的深链检查可能把页面留在 txt 上，回到一个长文档再测
  await cdp.send("Page.navigate", { url: BASE + "/?path=" + encodeURIComponent(opened.path) });
  await sleep(2000);

  /* 8) 全局搜索：首条结果不被 sticky 表头盖住（评审 F4）。
   *    表头高 31px；setActive 的 scrollIntoView 曾在面板高度从 0 过渡时把首条顶到表头下面。 */
  const searchFirst = await cdp.eval(`(async function(){
    var s = document.getElementById('search');
    s.focus(); s.value = '装箱'; s.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(function(r){ setTimeout(r, 900); });
    var head = document.querySelector('#search-results .sr-head');
    var first = document.querySelector('#search-results .sr-item');
    if (!head || !first) return { found: false };
    var h = head.getBoundingClientRect(), f = first.getBoundingClientRect();
    var scrollTop = document.getElementById('search-results').scrollTop;
    s.value = ''; s.dispatchEvent(new Event('input', { bubbles: true }));
    s.blur();
    return { found: true, headBottom: Math.round(h.bottom), firstTop: Math.round(f.top), scrollTop: scrollTop };
  })()`);
  if (!searchFirst.found) console.log("  · 搜索无结果，跳过首条遮挡检查");
  else if (searchFirst.firstTop >= searchFirst.headBottom - 1)
    ok("搜索首条完整露在表头下方（表头底 " + searchFirst.headBottom + " ≤ 首条顶 " + searchFirst.firstTop + "）");
  else fail("搜索首条被 sticky 表头盖住：" + JSON.stringify(searchFirst));

  /* 9) 复习会话（评审 F1/F2/F3/F8）：键盘不再被吞、背景 inert、答案用阅读排版、自评可撤销 */
  await cdp.send("Page.navigate", { url: BASE + "/?view=review" });
  await sleep(1800);
  const session = await cdp.eval(`(async function(){
    var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
    var out = {};
    // 造两条待复习（临时 profile，不影响真实数据）
    var idx = await (await fetch('/api/index')).json();
    var mds = idx.files.filter(function (f) { return f.type === 'md' && f.headings && f.headings.length > 3; });
    mds.sort(function (a, b) { return b.headings.length - a.headings.length; });
    var md = mds[0];
    var leaves = window.leafHeadings(md.headings).filter(function (h) { return /\\d+\\.\\d+\\.\\d+/.test(h.number || ""); }).slice(0, 2);
    if (leaves.length < 2) return Object.assign(out, { skip: true });
    leaves.forEach(function (h, i) { window.setMark(md.path, h.anchor, i === 0 ? 'review' : 'weak'); });
    window.showReview();
    await wait(300);
    out.triage = (document.querySelector('.review-triage') || {}).textContent || '';
    out.cta = (document.querySelector('[data-session-start]') || {}).textContent || '';
    var start = document.querySelector('[data-session-start]');
    if (!start) return Object.assign(out, { skip: true });
    start.focus(); start.click();
    await wait(400);
    var overlay = document.getElementById('session-overlay');
    var shell = document.querySelector('.app-shell');
    out.open = !overlay.classList.contains('hidden');
    out.inert = !!shell.inert;
    out.step = document.getElementById('session-step').textContent;
    out.total = document.getElementById('session-total').textContent;
    out.focusOnTitle = !!document.activeElement && document.activeElement.id === 'session-title';
    // Tab 不应被吞
    var tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    document.activeElement.dispatchEvent(tab);
    out.tabNotSwallowed = !tab.defaultPrevented;
    // 焦点在关闭按钮上按 Enter：不应被会话吞掉（浏览器默认行为会激活按钮），也不应揭示答案
    var closeBtn = document.getElementById('session-close');
    closeBtn.focus();
    var enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    closeBtn.dispatchEvent(enter);
    out.enterNotSwallowed = !enter.defaultPrevented;
    out.notRevealed = !document.querySelector('#session-answer');
    closeBtn.click();                       // 模拟浏览器默认行为：激活按钮 → 关闭
    await wait(250);
    out.enterOnCloseCloses = overlay.classList.contains('hidden');
    out.inertAfterClose = !shell.inert;
    out.focusReturned = !!document.activeElement && document.activeElement.hasAttribute('data-session-start');
    // 再开一轮：看答案的排版与自评按钮的后果文案
    start = document.querySelector('[data-session-start]');
    start.click();
    await wait(300);
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    await wait(1000);
    var doc = document.querySelector('#session-answer .doc');
    out.answerEmpty = !!document.querySelector('#session-answer .session-empty');
    out.answerDoc = !!doc;
    out.answerFont = doc ? getComputedStyle(doc.querySelector('p, li') || doc).fontSize : '';
    out.rateLabels = Array.prototype.map.call(document.querySelectorAll('[data-session-rate]'), function (b) { return b.textContent; }).join(' | ');
    // 自评一次再撤销：标记回到原值（按 3 = 已掌握，与当前状态不同，撤销才有意义）
    var cur = window.sessionState && window.sessionState.queue[window.sessionState.idx];
    var before = cur ? window.getMark(cur.path, cur.anchor) : "";
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: '3', bubbles: true, cancelable: true }));
    await wait(250);
    out.afterRate = cur ? window.getMark(cur.path, cur.anchor) : "";
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', bubbles: true, cancelable: true }));
    await wait(250);
    out.afterUndo = cur ? window.getMark(cur.path, cur.anchor) : "";
    out.before = before;
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await wait(250);
    out.closed = overlay.classList.contains('hidden');
    // 清理：把造出来的标记清掉
    leaves.forEach(function (h) { window.setMark(md.path, h.anchor, ''); });
    return out;
  })()`);
  if (session.skip) console.log("  · 复习页没有可用的开始按钮，跳过会话检查");
  else {
    if (session.open && session.inert && session.inertAfterClose) ok("会话打开时背景 inert、关闭后还原（" + session.step + " · " + session.total + "）");
    else fail("会话背景 inert 异常：" + JSON.stringify(session));
    if (session.tabNotSwallowed) ok("会话不再吞掉 Tab");
    else fail("会话仍然吞掉 Tab");
    if (session.enterNotSwallowed && session.notRevealed && session.enterOnCloseCloses) ok("焦点在「结束本轮」上按 Enter 不被吞、不揭示答案，按钮照常关闭会话");
    else fail("Enter 在关闭按钮上行为异常：" + JSON.stringify(session));
    if (session.focusReturned) ok("关闭会话后焦点回到「开始复习」");
    else fail("关闭会话后焦点未归还");
    if (session.answerDoc && parseFloat(session.answerFont) >= 16) ok("闪卡答案使用阅读排版（" + session.answerFont + "）");
    else if (session.answerEmpty) console.log("  · 这一节没有正文，跳过答案排版检查");
    else fail("闪卡答案未包 .doc：" + JSON.stringify(session));
    if (/明天/.test(session.rateLabels) && /天后/.test(session.rateLabels)) ok("自评按钮写明下次间隔（" + session.rateLabels + "）");
    else fail("自评按钮未写明后果：" + session.rateLabels);
    if (session.afterRate === "done" && session.afterUndo === session.before && session.before !== "done") ok("自评可撤销（" + session.before + " → done → " + session.afterUndo + "）");
    else fail("撤销未还原标记：" + JSON.stringify(session));
    if (/逾期/.test(session.triage) && /本轮/.test(session.triage) && /本轮/.test(session.cta)) ok("复习页有分诊行与本轮张数（" + session.triage + "）");
    else fail("复习页分诊缺失：" + JSON.stringify(session));
  }

  /* 10) 主题：未手动选择时跟随系统，并持续监听系统变化（评审 F7） */
  await cdp.eval("try { localStorage.removeItem('mdviewer:theme'); } catch (e) {}");
  await cdp.send("Emulation.setEmulatedMedia", { media: "screen", features: [{ name: "prefers-color-scheme", value: "light" }] });
  await cdp.send("Page.navigate", { url: BASE + "/" });
  await sleep(1800);
  const themeFollow = await cdp.eval(`(function(){
    var stored = null; try { stored = localStorage.getItem('mdviewer:theme'); } catch (e) {}
    return { first: document.documentElement.getAttribute('data-theme'), stored: stored };
  })()`);
  await cdp.send("Emulation.setEmulatedMedia", { media: "screen", features: [{ name: "prefers-color-scheme", value: "dark" }] });
  await sleep(400);
  const themeAfter = await cdp.eval("document.documentElement.getAttribute('data-theme')");
  await cdp.send("Emulation.setEmulatedMedia", { media: "screen", features: [] });
  if (themeFollow.first === "light" && themeFollow.stored === null && themeAfter === "dark")
    ok("未手动选择主题时跟随系统：浅色加载 → 系统转深色后自动跟随（且不落盘）");
  else fail("主题未跟随系统：" + JSON.stringify({ first: themeFollow.first, stored: themeFollow.stored, after: themeAfter }));

  /* 11) 首页两块并排面板的标题必须对齐（评审 F5：曾经第二块多吃 26px 纵向间距） */
  const panelTops = await cdp.eval(`(function(){
    var hs = Array.prototype.map.call(document.querySelectorAll('.home-grid > .workbench-panel h2'), function (h) { return Math.round(h.getBoundingClientRect().top); });
    return hs;
  })()`);
  if (panelTops.length === 2 && panelTops[0] === panelTops[1]) ok("首页两块面板标题对齐（y=" + panelTops[0] + "）");
  else fail("首页两块面板标题错位：" + JSON.stringify(panelTops));

  /* 12) skip link：必须是 body 的第一个可聚焦元素 */
  const skip = await cdp.eval(`(function(){
    var a = document.querySelector('.skip-link');
    return a ? { href: a.getAttribute('href'), first: document.body.firstElementChild === a } : null;
  })()`);
  if (skip && skip.first && skip.href === "#main") ok("skip link 位于 body 首位（跳到正文）");
  else fail("skip link 缺失或位置不对：" + JSON.stringify(skip));

  /* 12b) Alt+1/2/3 切工作台（视图切换走 View Transitions，要等一帧） */
  const altSwitch = await cdp.eval(`(async function(){
    var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
    var fire = function (key) { window.dispatchEvent(new KeyboardEvent('keydown', { key: key, altKey: true, bubbles: true, cancelable: true })); };
    fire('3'); await wait(200);
    var review = !document.getElementById('review-page').classList.contains('hidden');
    fire('1'); await wait(200);
    var home = !document.getElementById('home-page').classList.contains('hidden');
    return { review: review, home: home };
  })()`);
  if (altSwitch.review && altSwitch.home) ok("Alt+3 / Alt+1 切换复习 / 首页");
  else fail("工作台快捷键未生效：" + JSON.stringify(altSwitch));

  /* 13) 正文滚动揭示：下方块初始隐藏，滚动后回落为可见（一次性，不回收） */
  // 上面的会话 / 主题检查把页面留在了首页与复习页，这里回到长文档再测
  await cdp.send("Page.navigate", { url: BASE + "/?path=" + encodeURIComponent(opened.path) });
  await sleep(2000);
  const reveal = await cdp.eval(`(async function(){
    var main = document.getElementById('main');
    var armed = !!document.querySelector('#content.sr-armed');
    var hiddenCount = function () {
      return Array.prototype.filter.call(document.querySelectorAll('#content .sr'), function (e) {
        return parseFloat(getComputedStyle(e).opacity) < 0.5;
      }).length;
    };
    var total = document.querySelectorAll('#content .sr').length;
    main.scrollTop = 0;
    await new Promise(function(r){ setTimeout(r, 150); });
    var before = hiddenCount();
    // 模拟人看书的分段滚动：一次性跳到底会让中间的元素被"跳过"（IO 判定为未相交，不会揭示）
    for (var i = 0; i < 8; i++) {
      main.scrollTop = main.scrollTop + 340;
      await new Promise(function(r){ setTimeout(r, 130); });
    }
    await new Promise(function(r){ setTimeout(r, 700); });
    var after = hiddenCount();
    return { total: total, armed: armed, before: before, after: after };
  })()`);
  if (reveal.total === 0) fail("正文没有打上 .sr 标记（IntersectionObserver 未启用？）");
  else if (reveal.armed && reveal.before > 0 && reveal.after < reveal.before) {
    ok("滚动揭示生效：" + reveal.total + " 个块中，滚动前隐藏 " + reveal.before + " → 滚动后隐藏 " + reveal.after);
  } else fail("滚动揭示未生效：" + JSON.stringify(reveal));

  /* 14) 顶栏聚拢：离开顶部时 body.scrolled 挂上，回到顶部收回 */
  const lift = await cdp.eval(`(async function(){
    var main = document.getElementById('main');
    main.scrollTop = 500;
    await new Promise(function(r){ setTimeout(r, 260); });
    var up = document.body.classList.contains('scrolled');
    main.scrollTop = 0;
    await new Promise(function(r){ setTimeout(r, 260); });
    return { up: up, down: document.body.classList.contains('scrolled') };
  })()`);
  if (lift.up && !lift.down) ok("顶栏随滚动聚拢，回到顶部收回");
  else fail("顶栏聚拢状态异常：" + JSON.stringify(lift));

  /* 15) 主题涟漪揭示：真的生成了 ::view-transition-new(root) 动画，且类名用完即清 */
  const ripple = await cdp.eval(`(async function(){
    var root = document.documentElement;
    if (typeof document.startViewTransition !== 'function') return { support: false };
    var before = root.getAttribute('data-theme');
    var tb0 = document.getElementById('mobile-more-btn'); if (tb0) tb0.click();
    var ti0 = document.querySelector('[data-mobile-action="theme"]'); if (ti0) ti0.click();
    var marked = false, pseudo = 0, after = before;
    for (var i = 0; i < 60; i++) {
      if (root.classList.contains('theme-revealing')) marked = true;
      pseudo = Math.max(pseudo, document.getAnimations().filter(function(a){
        return a.effect && a.effect.pseudoElement === '::view-transition-new(root)';
      }).length);
      after = root.getAttribute('data-theme');
      if (after !== before && pseudo > 0) break;
      await new Promise(function(r){ requestAnimationFrame(r); });
    }
    for (var j = 0; j < 80 && root.classList.contains('theme-revealing'); j++) {
      await new Promise(function(r){ requestAnimationFrame(r); });
    }
    var cleaned = !root.classList.contains('theme-revealing');
    var tb2 = document.getElementById('mobile-more-btn'); if (tb2) tb2.click();
    var ti2 = document.querySelector('[data-mobile-action="theme"]'); if (ti2) ti2.click();       // 还原主题
    await new Promise(function(r){ setTimeout(r, 800); });
    return { support: true, marked: marked, pseudo: pseudo, changed: after !== before,
             cleaned: cleaned, back: root.getAttribute('data-theme') === before };
  })()`);
  if (!ripple.support) console.log("  · 浏览器不支持 View Transitions，跳过涟漪揭示检查");
  else if (ripple.marked && ripple.pseudo > 0 && ripple.changed && ripple.cleaned && ripple.back) {
    ok("主题涟漪揭示：生成 ::view-transition-new(root) 动画、主题切换成功、类名已回收");
  } else fail("主题涟漪揭示异常：" + JSON.stringify(ripple));

  /* 16) 页签切换不再做几何插值：工作台页面各自独立 view-transition-name。
   *     过渡里不允许出现宽/高发生变化的 ::view-transition-group(*)
   *     （那就是「从右上角弹出」的根因）。
   *     同时核对「动效可见性」：总位移要够看，且新页显形时位移不能已经走完——
   *     早期位移与淡入共用一条曲线，位移最大那刻 opacity 才 0.04，肉眼等于没动。 */
  await cdp.send("Page.navigate", { url: BASE + "/" });
  await sleep(1800);
  const geom = await cdp.eval(`(async function(){
    if (typeof document.startViewTransition !== 'function') return { support: false };
    var morphs = [], total = 0, residual = null, opaqueAt = null, settleAt = null;
    var orig = document.startViewTransition.bind(document);
    document.startViewTransition = function (cb) {
      var t = orig(cb);
      var start = performance.now();
      (function poll(){
        document.getAnimations().forEach(function (a) {
          var e = a.effect, pe = e && e.pseudoElement;
          if (!pe || pe.indexOf('view-transition-group') < 0) return;
          var kf = e.getKeyframes ? e.getKeyframes() : [];
          if (kf.length < 2) return;
          var first = kf[0], last = kf[kf.length - 1];
          if ((first.width && last.width && first.width !== last.width) ||
              (first.height && last.height && first.height !== last.height)) {
            morphs.push(pe + ' w=' + first.width + '→' + last.width + ' h=' + first.height + '→' + last.height);
          }
        });
        if (performance.now() - start < 600) requestAnimationFrame(poll);
      })();
      return t;
    };
    var review = document.getElementById('nav-review');
    var home = document.getElementById('nav-home');
    var grab = function(){
      return document.getAnimations().filter(function(a){
        var pe = a.effect && a.effect.pseudoElement;
        return pe && (pe === '::view-transition-new(vhome)' || pe === '::view-transition-new(vreview)' ||
                      pe === '::view-transition-old(vhome)' || pe === '::view-transition-old(vreview)');
      });
    };
    var ty = function(s){ var m = /matrix\\(([^)]+)\\)/.exec(s || '');
      if (!m) return 0; var p = m[1].split(','); return Math.abs(parseFloat(p[p.length - 1])) || 0; };
    var measure = function(){
      var list = grab();
      if (!list.length) return;
      list.forEach(function(a){ try { a.pause(); a.currentTime = 0; } catch (e) {} });
      var pseudo = '::view-transition-new(vreview)';
      if (!document.getElementById('review-page') || document.getElementById('review-page').classList.contains('hidden')) {
        pseudo = '::view-transition-new(vhome)';
      }
      var cs0 = getComputedStyle(document.documentElement, pseudo);
      total = Math.max(total, ty(cs0.transform));
      for (var t = 0; t <= 420; t += 10) {
        list.forEach(function(a){ try { a.currentTime = t; } catch (e) {} });
        var cs = getComputedStyle(document.documentElement, pseudo);
        if (settleAt === null && t >= 40 && ty(cs.transform) < 0.6) settleAt = t;
        if (opaqueAt === null && parseFloat(cs.opacity) >= 0.95) {
          opaqueAt = t;
          residual = Math.round(ty(cs.transform) * 10) / 10;
        }
      }
      list.forEach(function(a){ try { a.finish(); } catch (e) {} });
    };
    if (review) { review.click(); await new Promise(function (r) { setTimeout(r, 80); }); measure(); }
    await new Promise(function (r) { setTimeout(r, 700); });
    if (home) { home.click(); await new Promise(function (r) { setTimeout(r, 80); }); measure(); }
    await new Promise(function (r) { setTimeout(r, 700); });
    document.startViewTransition = orig;
    return { support: true, morphs: morphs, total: Math.round(total * 10) / 10,
             residual: residual, opaqueAt: opaqueAt, settleAt: settleAt };
  })()`);
  if (!geom.support) console.log("  · 浏览器不支持 View Transitions，跳过页签几何与幅度检查");
  else {
    if (geom.morphs.length === 0) ok("页签切换无形变：没有宽高插值的 view-transition-group");
    else fail("页签切换仍在插值宽高：" + geom.morphs.join(" | "));
    const totalOk = geom.total >= 20;
    const visibleOk = geom.residual !== null && geom.residual >= 12 && geom.settleAt >= 220;
    if (totalOk && visibleOk) {
      ok("页签切换动效可见：总位移 " + geom.total + "px，新页完全显形时（t=" + geom.opaqueAt +
        "ms）仍剩 " + geom.residual + "px 在继续上浮，t=" + geom.settleAt + "ms 才落定");
    } else {
      fail("页签切换动效不明显（总位移过小，或位移在淡入完成前就走完，" +
        "或交叉淡入太久把位移糊掉了）：" + JSON.stringify(geom));
    }
  }

  /* 16b) 笔记页(pane)从左侧滑入：方向必须横向、距离克制、且在不透明状态下完成位移 */
  await cdp.send("Page.navigate", { url: BASE + "/" });
  await sleep(1800);
  const slide = await cdp.eval(`(async function(){
    if (typeof document.startViewTransition !== 'function') return { support: false };
    var orig = document.startViewTransition.bind(document);
    var dist = 0, residual = null, opaqueAt = null, settleAt = null, dir = null;
    var skeletonAtSnapshot = null, contentLenAtSnapshot = 0, h1AtSnapshot = null;
    document.startViewTransition = function (cb) {
      var t = orig(cb);
      Promise.resolve(t && t.ready).then(function () {
        /* 截图快照已成：此刻 #content 若还是骨架屏，说明「滑入的是空壳、正文后来才啪地出现」——
           用户看到的就是"没有缓动"。这是本轮真正的病灶，必须一起断言。 */
        var c = document.getElementById('content');
        skeletonAtSnapshot = !!(c && c.querySelector('.sk-bar'));
        contentLenAtSnapshot = c ? c.innerHTML.length : 0;
        var h1 = c && c.querySelector('h1');
        h1AtSnapshot = h1 ? h1.textContent.trim() : null;
        var list = document.getAnimations().filter(function (a) {
          var pe = a.effect && a.effect.pseudoElement;
          return pe === '::view-transition-new(pane)';
        });
        if (!list.length) return;
        list.forEach(function (a) { try { a.pause(); a.currentTime = 0; } catch (e) {} });
        var read = function (t2) {
          list.forEach(function (a) { try { a.currentTime = t2; } catch (e) {} });
          var cs = getComputedStyle(document.documentElement, '::view-transition-new(pane)');
          var m = /matrix\\(([^)]+)\\)/.exec(cs.transform || '');
          var x = 0, y = 0;
          if (m) { var p = m[1].split(','); x = parseFloat(p[4]) || 0; y = parseFloat(p[5]) || 0; }
          return { x: x, y: y, op: parseFloat(cs.opacity) };
        };
        var s0 = read(0);
        dist = Math.abs(s0.x);
        dir = Math.abs(s0.x) > Math.abs(s0.y) + 1 && s0.x < 0 ? 'left' : (s0.x < 0 ? 'left' : 'other');
        for (var time = 0; time <= 420; time += 10) {
          var s = read(time);
          if (settleAt === null && time >= 40 && Math.abs(s.x) < 0.6) settleAt = time;
          if (opaqueAt === null && s.op >= 0.95) {
            opaqueAt = time;
            residual = Math.round(Math.abs(s.x) * 10) / 10;
          }
        }
        list.forEach(function (a) { try { a.finish(); } catch (e) {} });
      });
      return t;
    };
    var item = document.querySelector('#file-list .file-item');
    if (item) item.click();
    await new Promise(function (r) { setTimeout(r, 900); });
    document.startViewTransition = orig;
    return { support: true, dist: Math.round(dist * 10) / 10, dir: dir, residual: residual,
             opaqueAt: opaqueAt, settleAt: settleAt,
             skeletonAtSnapshot: skeletonAtSnapshot, contentLenAtSnapshot: contentLenAtSnapshot,
             h1AtSnapshot: h1AtSnapshot };
  })()`);
  if (!slide.support) console.log("  · 浏览器不支持 View Transitions，跳过笔记页滑入检查");
  else {
    const shapeOk = slide.dir === 'left' && slide.dist >= 12 && slide.dist <= 40 &&
      slide.residual !== null && slide.residual >= 8 && slide.settleAt >= 200;
    const contentOk = slide.skeletonAtSnapshot === false && slide.contentLenAtSnapshot > 2000 &&
      !!slide.h1AtSnapshot;
    if (shapeOk && contentOk) {
      ok("笔记页从左滑入：位移 " + slide.dist + "px（克制）、新页显形时（t=" + slide.opaqueAt +
        "ms）仍剩 " + slide.residual + "px 在滑动，t=" + slide.settleAt + "ms 落定");
      ok("笔记页滑入的是真实正文：快照里没有骨架屏（h1=「" + slide.h1AtSnapshot +
        "」，正文 " + slide.contentLenAtSnapshot + " 字符）");
    } else if (!shapeOk) {
      fail("笔记页滑入不符合预期（应为左→右、距离 12~40px、且位移在淡入后继续）：" + JSON.stringify(slide));
    } else {
      fail("笔记页滑入的是空壳（正文在过渡后才渲染，观感等于没有缓动）：" + JSON.stringify(slide));
    }
  }

  /* 17) 三层降级：系统开启「减少动态效果」时不隐藏正文，且主题退回同步切换 */
  await cdp.send("Emulation.setEmulatedMedia", { media: "screen", features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await cdp.send("Page.navigate", { url: BASE + "/?path=" + encodeURIComponent(opened.path) });
  await sleep(2000);
  const reduced = await cdp.eval(`(async function(){
    var root = document.documentElement;
    var srOn = root.classList.contains('sr-on');
    var el = document.querySelector('#content .sr');
    var op = el ? parseFloat(getComputedStyle(el).opacity) : 1;
    var before = root.getAttribute('data-theme');
    var tb3 = document.getElementById('mobile-more-btn'); if (tb3) tb3.click();
    var ti3 = document.querySelector('[data-mobile-action="theme"]'); if (ti3) ti3.click();
    var after = root.getAttribute('data-theme');     // 降级路径同步切换，这里必须已经变了
    var tb4 = document.getElementById('mobile-more-btn'); if (tb4) tb4.click();
    var ti4 = document.querySelector('[data-mobile-action="theme"]'); if (ti4) ti4.click(); // 还原
    return { srOn: srOn, opacity: op, syncTheme: before !== after };
  })()`);
  await cdp.send("Emulation.setEmulatedMedia", { media: "screen", features: [] });
  if (!reduced.srOn && reduced.opacity === 1) ok("减少动态效果下不打 sr-on，正文保持全可见");
  else fail("减少动态效果下正文被隐藏或仍启用揭示：" + JSON.stringify(reduced));
  if (reduced.syncTheme) ok("减少动态效果下主题同步切换（不再等 View Transition）");
  else fail("减少动态效果下主题未同步切换");

  /* 18) 悬停触发的微动：「更多」按钮图标上移 1px。
   *     （CTA 光扫 / 极光描边已在 EDITION 层删除，旧的对应断言一并移除。） */
  await cdp.send("Page.navigate", { url: BASE + "/" });
  await sleep(2200);
  const box = await cdp.eval(`(function(){
    var rail = document.getElementById('mobile-more-btn');
    var boxOf = function (el) { if (!el) return null; var r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width }; };
    return { rail: boxOf(rail) };
  })()`);

  if (box.rail) {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.rail.x, y: box.rail.y, button: "none" });
    const icon = await cdp.eval(`(async function(){
      await new Promise(function(r){ setTimeout(r, 260); });
      var svg = document.querySelector('#mobile-more-btn svg');
      var t = svg ? getComputedStyle(svg).transform : "none";
      return { hovered: !!document.querySelector('#mobile-more-btn:hover'), transform: t };
    })()`);
    if (icon.hovered && icon.transform !== "none" && icon.transform !== "")
      ok("「更多」按钮悬停微动生效（图标 transform=" + icon.transform + "）");
    else fail("「更多」按钮悬停无微动：" + JSON.stringify(icon));
  }

  /* 19) 文件列表行尾的复习进度环：数量合理、data-pct 与内联 --pct 一致、conic + 遮罩真的生效 */
  const rings = await cdp.eval(`(function(){
    var list = document.getElementById('file-list');
    if (!list) return { skip: true };
    var els = Array.prototype.slice.call(list.querySelectorAll('.file-ring'));
    var mismatch = 0, withPct = 0, styled = 0;
    els.forEach(function (el) {
      var v = parseFloat(el.style.getPropertyValue('--pct'));
      if (v > 0) withPct++;
      if (el.dataset.pct !== String(Math.round(v))) mismatch++;
      var bg = getComputedStyle(el).backgroundImage;
      if (/conic-gradient/.test(bg)) styled++;
    });
    var items = list.querySelectorAll('.file-item').length;
    return { count: els.length, items: items, withPct: withPct, mismatch: mismatch, styled: styled };
  })()`);
  if (rings.skip) console.log("  · 无文件列表，跳过进度环检查");
  else if (rings.count > 0 && rings.count <= rings.items && rings.mismatch === 0 && rings.styled === rings.count) {
    ok("文件行尾进度环 " + rings.count + "/" + rings.items + " 行，data-pct 与 --pct 全部一致，conic 环生效（有进度 " + rings.withPct + "）");
  } else fail("文件行尾进度环异常：" + JSON.stringify(rings));

  console.log(failures ? `\n共 ${failures} 项失败` : "\n全部通过 ✔");
  finish(failures ? 1 : 0);
})().catch((e) => {
  console.error("验证脚本异常: " + e.message);
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 50).unref();
});
