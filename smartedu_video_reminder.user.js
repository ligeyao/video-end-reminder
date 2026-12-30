// ==UserScript==
// @name         视频播放结束提醒
// @namespace     https://smartedu.cn/local
// @version       1.0
// @description   只读监听页面视频播放结束及课程「已完成」标记变化，通过浮层、提示音与桌面通知提醒；不修改播放进度、不自动跳转、不提交任何数据。
// @match         https://*.smartedu.cn/*
// @grant         none
// @run-at        document-end
// ==/UserScript==

(function () {
  'use strict';

  if (window.__smarteduVideoReminder) return;
  window.__smarteduVideoReminder = true;

  var cfg = {
    enabled: true,
    sound: true,
    desktop: false,
    badge: true,
    count: 0,
    lastBadgeAt: 0,
    badgeTimes: []
  };

  var boundVideos = new WeakSet();
  var playedVideos = new WeakSet();
  var remindedVideos = new WeakSet();
  var seenBadges = new WeakSet();
  var activeVideo = null;
  var ready = false;

  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function nowText() {
    var d = new Date();
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }
  function clip(s, max) {
    s = (s || '').replace(/\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max) + '…' : s;
  }

  function guessTitle(video) {
    var direct = video.getAttribute('title') ||
      video.getAttribute('aria-label') ||
      video.getAttribute('data-title');
    if (direct) return clip(direct, 70);

    var node = video;
    for (var i = 0; i < 9 && node && node.parentElement; i++) {
      node = node.parentElement;
      var heads = node.querySelectorAll('h1,h2,h3,h4,[class*="title"],[class*="Title"],[class*="name"],[class*="Name"]');
      for (var j = 0; j < heads.length; j++) {
        var t = clip(heads[j].textContent, 70);
        if (t && t.length > 2) return t;
      }
    }
    return clip(document.title, 70) || '当前页面视频';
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
        render();
        return;
      }
      new Notification(title, { body: body });
    } catch (e) {}
  }

  function buildUI() {
    var style = document.createElement('style');
    style.textContent = [
      '#svr-box{position:fixed;right:16px;bottom:16px;z-index:2147483647;width:306px;',
      'font:13px/1.6 "SimSun","Times New Roman",serif;color:#000;background:#fff;',
      'border:1px solid #000;padding:10px 12px;box-sizing:border-box;}',
      '#svr-box *{box-sizing:border-box;color:#000;}',
      '#svr-title{font-weight:bold;font-size:14px;margin:0 0 6px 0;}',
      '#svr-status{margin:0 0 8px 0;font-size:12px;}',
      '#svr-toast{display:none;border:1px solid #000;padding:8px 9px;margin:0 0 10px 0;background:#fff;}',
      '#svr-toast b{display:block;font-weight:bold;margin-bottom:2px;}',
      '#svr-btns{display:flex;flex-wrap:wrap;gap:6px;}',
      '#svr-box button{font:12px/1.4 "SimSun","Times New Roman",serif;background:#fff;',
      'border:1px solid #000;padding:3px 7px;cursor:pointer;}',
      '#svr-box button:hover{font-weight:bold;}',
      '#svr-body.collapsed #svr-status,#svr-body.collapsed #svr-btns{display:none;}'
    ].join('');
    document.documentElement.appendChild(style);

    var box = document.createElement('div');
    box.id = 'svr-box';

    var toast = document.createElement('div');
    toast.id = 'svr-toast';
    box.appendChild(toast);

    var body = document.createElement('div');
    body.id = 'svr-body';

    var title = document.createElement('div');
    title.id = 'svr-title';
    title.textContent = '视频结束提醒';
    body.appendChild(title);

    var status = document.createElement('div');
    status.id = 'svr-status';
    body.appendChild(status);

    var btns = document.createElement('div');
    btns.id = 'svr-btns';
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
      render();
    });
    button('提示音', function () {
      cfg.sound = !cfg.sound;
      if (cfg.sound) beep();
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
          render();
        });
        return;
      }
      cfg.desktop = !cfg.desktop;
      render();
    });
    button('已完成标记', function () {
      cfg.badge = !cfg.badge;
      render();
    });
    button('测试提醒', function () {
      remind('测试提醒', '提醒功能正常', nowText());
    });
    button('收起/展开', function () {
      body.classList.toggle('collapsed');
    });

    box.appendChild(body);
    document.documentElement.appendChild(box);
    return { box: box, toast: toast, status: status };
  }

  var ui = buildUI();
  var toastTimer = null;

  function render() {
    ui.status.textContent = '监控：' + (cfg.enabled ? '开启' : '已暂停') +
      ' ｜ 提示音：' + (cfg.sound ? '开' : '关') +
      ' ｜ 桌面通知：' + (cfg.desktop ? '开' : '关') +
      ' ｜ 已完成标记：' + (cfg.badge ? '开' : '关') +
      ' ｜ 已提醒：' + cfg.count + ' 次';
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
    render();
    showToast(reason + '：' + title, detail);
    beep();
    desktopNotify(reason + '：' + title, detail);
  }

  function markFinished(video, reason) {
    if (!cfg.enabled) return;
    if (remindedVideos.has(video)) return;
    if (!playedVideos.has(video)) return;
    remindedVideos.add(video);
    remind(reason, guessTitle(video), '时间 ' + nowText() + '，可手动点击进入下一节');
  }

  function bindVideo(video) {
    if (!video || video.tagName !== 'VIDEO' || boundVideos.has(video)) return;
    boundVideos.add(video);

    video.addEventListener('play', function () {
      playedVideos.add(video);
      activeVideo = video;
    }, true);
    video.addEventListener('playing', function () {
      playedVideos.add(video);
      activeVideo = video;
    }, true);
    video.addEventListener('ended', function () {
      markFinished(video, '视频播放完毕');
    }, true);
    video.addEventListener('pause', function () {
      var d = video.duration;
      if (d > 0 && video.currentTime >= d - 0.5) {
        markFinished(video, '视频播放完毕');
      }
    }, true);
  }

  function scanVideos(root) {
    if (!root || !root.querySelectorAll) return;
    var list = root.querySelectorAll('video');
    for (var i = 0; i < list.length; i++) bindVideo(list[i]);
  }

  function walk(root, depth) {
    if (!root || depth > 4) return;
    scanVideos(root);
    if (root.querySelectorAll) {
      var nodes = root.querySelectorAll('*');
      for (var i = 0; i < nodes.length; i++) {
        if (nodes[i].shadowRoot) walk(nodes[i].shadowRoot, depth + 1);
      }
    }
    try {
      var frames = root.querySelectorAll ? root.querySelectorAll('iframe') : [];
      for (var j = 0; j < frames.length; j++) {
        try {
          var doc = frames[j].contentDocument;
          if (doc) walk(doc, depth + 1);
        } catch (e) {}
      }
    } catch (e) {}
  }

  function scanAll() {
    walk(document, 0);
  }

  function badgeTextOf(el) {
    if (!el || el.nodeType !== 1) return null;
    if (el.children.length === 0 && /已完成/.test(el.textContent || '')) return el;
    return null;
  }

  function markExistingBadges() {
    var all = document.querySelectorAll('*');
    for (var i = 0; i < all.length; i++) {
      var b = badgeTextOf(all[i]);
      if (b) seenBadges.add(b);
    }
  }

  function checkBadgeNode(node) {
    if (!cfg.badge || !cfg.enabled || !ready) return;
    if (node.nodeType === 3) node = node.parentElement;
    if (!node) return;
    var candidates = [];
    if (node.nodeType === 1) {
      candidates.push(node);
      if (node.querySelectorAll) {
        var inner = node.querySelectorAll('*');
        for (var i = 0; i < inner.length && i < 300; i++) candidates.push(inner[i]);
      }
    }
    for (var j = 0; j < candidates.length; j++) {
      var b = badgeTextOf(candidates[j]);
      if (!b || seenBadges.has(b)) continue;
      seenBadges.add(b);

      var now = Date.now();
      cfg.badgeTimes = cfg.badgeTimes.filter(function (t) { return now - t < 60000; });
      if (now - cfg.lastBadgeAt < 3000 || cfg.badgeTimes.length >= 3) continue;
      cfg.lastBadgeAt = now;
      cfg.badgeTimes.push(now);

      var label = clip(document.title, 70);
      var p = b.parentElement;
      for (var k = 0; k < 6 && p; k++) {
        var heads = p.querySelectorAll('h1,h2,h3,h4,[class*="title"],[class*="Title"],[class*="name"],[class*="Name"]');
        if (heads.length) {
          label = clip(heads[0].textContent, 70) || label;
          break;
        }
        p = p.parentElement;
      }
      remind('课程标记已完成', label, '时间 ' + nowText() + '，请核对并提交下一节');
    }
  }

  render();
  markExistingBadges();
  scanAll();

  var observer = new MutationObserver(function (records) {
    scanAll();
    for (var i = 0; i < records.length; i++) {
      var r = records[i];
      if (r.addedNodes) {
        for (var j = 0; j < r.addedNodes.length; j++) checkBadgeNode(r.addedNodes[j]);
      }
      if (r.type === 'characterData' || r.type === 'attributes') {
        checkBadgeNode(r.target);
      }
    }
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: false
  });

  setInterval(scanAll, 1500);
  window.addEventListener('load', scanAll, true);
  setTimeout(function () { ready = true; }, 2000);
})();
