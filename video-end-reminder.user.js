// ==UserScript==
// @name         通用视频结束提醒
// @namespace     https://github.com/ligeyao/video-end-reminder
// @version       2.0
// @description   全网站只读监听网页视频播放结束，以浮层、提示音和桌面通知提醒；不修改播放进度、不自动跳转、不上传任何数据。
// @match         *://*/*
// @exclude       *://chrome.google.com/webstore/*
// @exclude       *://microsoftedge.microsoft.com/addons/*
// @grant         none
// @run-at        document-end
// ==/UserScript==

(function () {
  'use strict';

  if (window.__videoEndReminder) return;
  window.__videoEndReminder = true;

  var STORE_KEY = 'videoEndReminderPrefsV2';
  var host = location.hostname || 'unknown';

  function loadPrefs() {
    var def = { enabled: true, sound: true, desktop: false, collapsed: false, disabledHosts: [] };
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (!raw) return def;
      var p = JSON.parse(raw);
      return {
        enabled: p.enabled !== false,
        sound: p.sound !== false,
        desktop: p.desktop === true,
        collapsed: p.collapsed === true,
        disabledHosts: Array.isArray(p.disabledHosts) ? p.disabledHosts : []
      };
    } catch (e) { return def; }
  }

  var cfg = loadPrefs();
  cfg.count = 0;
  cfg.history = [];

  function savePrefs() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({
        enabled: cfg.enabled,
        sound: cfg.sound,
        desktop: cfg.desktop,
        collapsed: cfg.collapsed,
        disabledHosts: cfg.disabledHosts
      }));
    } catch (e) {}
  }

  function siteEnabled() {
    return cfg.enabled && cfg.disabledHosts.indexOf(host) === -1;
  }

  var boundVideos = new WeakSet();
  var videoState = new WeakMap();
  var scanPending = false;
  var toastTimer = null;

  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function nowText() {
    var d = new Date();
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }
  function clip(s, max) {
    s = (s || '').replace(/\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max) + '…' : s;
  }

  function stateOf(video) {
    var st = videoState.get(video);
    if (!st) {
      st = { src: '', played: false, reminded: false, ended: false };
      videoState.set(video, st);
    }
    return st;
  }

  function guessTitle(video) {
    var direct = video.getAttribute('title') ||
      video.getAttribute('aria-label') ||
      video.getAttribute('data-title');
    if (direct) return clip(direct, 60);

    var node = video;
    for (var i = 0; i < 9 && node && node.parentElement; i++) {
      node = node.parentElement;
      var heads = node.querySelectorAll('h1,h2,h3,h4,[class*="title"],[class*="Title"],[class*="name"],[class*="Name"]');
      for (var j = 0; j < heads.length; j++) {
        var t = clip(heads[j].textContent, 60);
        if (t && t.length > 2) return t;
      }
    }
    var docTitle = (document.title || '').split(/[|｜\-–—_]/)[0].trim();
    return clip(docTitle, 60) || host;
  }

  function beep() {
    if (!cfg.sound) return;
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      var ctx = beep.ctx || (beep.ctx = new AC());
      if (ctx.state === 'suspended') ctx.resume();
      [0, 0.22].forEach(function (offset, idx) {
        var osc = ctx.createOscillator();
        var gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = idx === 0 ? 880 : 1175;
        var t0 = ctx.currentTime + offset;
        gain.gain.setValueAtTime(0.0001, t0);
        gain.gain.exponentialRampToValueAtTime(0.12, t0 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.18);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t0);
        osc.stop(t0 + 0.19);
      });
    } catch (e) {}
  }

  function desktopNotify(title, body) {
    if (!cfg.desktop) return;
    try {
      if (typeof Notification === 'undefined') return;
      if (Notification.permission !== 'granted') {
        cfg.desktop = false;
        savePrefs();
        render();
        return;
      }
      new Notification(title, { body: body });
    } catch (e) {}
  }

  function buildUI() {
    var style = document.createElement('style');
    style.textContent = [
      '#ver-box{position:fixed;right:16px;bottom:16px;z-index:2147483647;width:318px;',
      'font:13px/1.6 "SimSun","Times New Roman",serif;color:#000;background:#fff;',
      'border:1px solid #000;padding:10px 12px;box-sizing:border-box;}',
      '#ver-box *{box-sizing:border-box;color:#000;}',
      '#ver-title{font-weight:bold;font-size:14px;margin:0 0 6px 0;}',
      '#ver-status{margin:0 0 6px 0;font-size:12px;}',
      '#ver-history{font-size:12px;margin:0 0 8px 0;border-top:1px solid #000;padding-top:6px;}',
      '#ver-history div{margin:2px 0;word-break:break-all;}',
      '#ver-toast{display:none;border:1px solid #000;padding:8px 9px;margin:0 0 10px 0;background:#fff;}',
      '#ver-toast b{display:block;font-weight:bold;margin-bottom:2px;}',
      '#ver-btns{display:flex;flex-wrap:wrap;gap:6px;}',
      '#ver-box button{font:12px/1.4 "SimSun","Times New Roman",serif;background:#fff;',
      'border:1px solid #000;padding:3px 7px;cursor:pointer;}',
      '#ver-box button:hover{font-weight:bold;}',
      '#ver-body.collapsed #ver-status,#ver-body.collapsed #ver-history,',
      '#ver-body.collapsed #ver-btns{display:none;}'
    ].join('');
    document.documentElement.appendChild(style);

    var box = document.createElement('div');
    box.id = 'ver-box';

    var toast = document.createElement('div');
    toast.id = 'ver-toast';
    box.appendChild(toast);

    var body = document.createElement('div');
    body.id = 'ver-body';

    var title = document.createElement('div');
    title.id = 'ver-title';
    title.textContent = '视频结束提醒';
    body.appendChild(title);

    var status = document.createElement('div');
    status.id = 'ver-status';
    body.appendChild(status);

    var history = document.createElement('div');
    history.id = 'ver-history';
    body.appendChild(history);

    var btns = document.createElement('div');
    btns.id = 'ver-btns';
    body.appendChild(btns);

    function button(label, onClick) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.addEventListener('click', onClick);
      btns.appendChild(b);
      return b;
    }

    button('暂停/继续', function () {
      cfg.enabled = !cfg.enabled;
      savePrefs();
      render();
    });
    button('提示音', function () {
      cfg.sound = !cfg.sound;
      if (cfg.sound) beep();
      savePrefs();
      render();
    });
    button('桌面通知', function () {
      if (typeof Notification === 'undefined') {
        showToast('桌面通知不可用', '当前浏览器不支持通知，可继续使用提示音与浮层提醒');
        return;
      }
      if (Notification.permission === 'denied') {
        showToast('桌面通知被浏览器阻止', '点地址栏左侧小锁 → 站点设置 → 通知，改为「允许」后刷新页面');
        return;
      }
      if (Notification.permission === 'default') {
        Notification.requestPermission().then(function (p) {
          cfg.desktop = (p === 'granted');
          if (p !== 'granted') showToast('桌面通知未开启', '浏览器未授权通知，可稍后重新点击此按钮');
          savePrefs();
          render();
        });
        return;
      }
      cfg.desktop = !cfg.desktop;
      savePrefs();
      render();
    });
    button('本站开关', function () {
      var idx = cfg.disabledHosts.indexOf(host);
      if (idx === -1) cfg.disabledHosts.push(host);
      else cfg.disabledHosts.splice(idx, 1);
      savePrefs();
      render();
    });
    button('测试提醒', function () {
      remind('测试提醒', '提醒功能正常', nowText() + ' ｜ ' + host);
    });
    button('收起/展开', function () {
      cfg.collapsed = !cfg.collapsed;
      body.classList.toggle('collapsed', cfg.collapsed);
      savePrefs();
    });

    box.appendChild(body);
    document.documentElement.appendChild(box);
    return { box: box, toast: toast, status: status, history: history, body: body };
  }

  var ui = buildUI();

  function render() {
    ui.status.textContent = '状态：' + (siteEnabled() ? '监控中' : (cfg.enabled ? '本站已屏蔽' : '已暂停')) +
      ' ｜ 提示音：' + (cfg.sound ? '开' : '关') +
      ' ｜ 桌面通知：' + (cfg.desktop ? '开' : '关') +
      ' ｜ 本次提醒：' + cfg.count;
    ui.history.textContent = '';
    for (var i = 0; i < cfg.history.length; i++) {
      var line = document.createElement('div');
      line.textContent = cfg.history[i].time + ' ｜ ' + cfg.history[i].host + ' ｜ ' + cfg.history[i].title;
      ui.history.appendChild(line);
    }
    ui.body.classList.toggle('collapsed', cfg.collapsed);
  }

  function showToast(title, detail) {
    ui.toast.textContent = '';
    var b = document.createElement('b');
    b.textContent = title + '  ' + nowText();
    var d = document.createElement('div');
    d.textContent = detail;
    ui.toast.appendChild(b);
    ui.toast.appendChild(d);
    ui.toast.style.display = 'block';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      ui.toast.style.display = 'none';
    }, 8000);
  }

  function remind(reason, title, detail) {
    cfg.count += 1;
    cfg.history.unshift({ time: nowText(), host: host, title: title });
    if (cfg.history.length > 3) cfg.history.pop();
    render();
    showToast(reason + '：' + title, detail);
    beep();
    desktopNotify(reason + '：' + title, detail);
  }

  function onPlay(video) {
    var st = stateOf(video);
    var src = video.currentSrc || video.src || '';
    if (st.src !== src || (st.ended && video.currentTime < 5)) {
      st.reminded = false;
      st.ended = false;
      st.src = src;
    }
    st.played = true;
  }

  function markFinished(video, reason) {
    if (!siteEnabled()) return;
    var st = stateOf(video);
    if (!st.played || st.reminded) return;
    st.reminded = true;
    st.ended = true;
    remind(reason, guessTitle(video), nowText() + ' ｜ ' + host + '，可手动处理下一节');
  }

  function bindVideo(video) {
    if (!video || video.tagName !== 'VIDEO' || boundVideos.has(video)) return;
    boundVideos.add(video);

    video.addEventListener('play', function () { onPlay(video); }, true);
    video.addEventListener('playing', function () { onPlay(video); }, true);
    video.addEventListener('ended', function () {
      markFinished(video, '视频播放完毕');
    }, true);
    video.addEventListener('pause', function () {
      var d = video.duration;
      if (d > 0 && video.currentTime >= d - 0.5) markFinished(video, '视频播放完毕');
    }, true);
    video.addEventListener('timeupdate', function () {
      var d = video.duration;
      if (d > 0 && d - video.currentTime < 0.4) markFinished(video, '视频播放完毕');
    }, true);
  }

  function walk(root, depth) {
    if (!root || depth > 4) return;
    if (root.querySelectorAll) {
      var list = root.querySelectorAll('video');
      for (var i = 0; i < list.length; i++) bindVideo(list[i]);
      var nodes = root.querySelectorAll('*');
      var limit = Math.min(nodes.length, 2000);
      for (var j = 0; j < limit; j++) {
        if (nodes[j].shadowRoot) walk(nodes[j].shadowRoot, depth + 1);
      }
      var frames = root.querySelectorAll('iframe');
      for (var k = 0; k < frames.length; k++) {
        try {
          var doc = frames[k].contentDocument;
          if (doc) walk(doc, depth + 1);
        } catch (e) {}
      }
    }
  }

  function scanAll() {
    try { walk(document, 0); } catch (e) {}
  }

  function scheduleScan() {
    if (scanPending) return;
    scanPending = true;
    setTimeout(function () { scanPending = false; scanAll(); }, 400);
  }

  render();
  scanAll();

  var observer = new MutationObserver(scheduleScan);
  observer.observe(document.documentElement, { childList: true, subtree: true });

  setInterval(scanAll, 1500);
  window.addEventListener('load', scanAll, true);
})();
