// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The picker the review proxy injects into the reviewed page. Plain JavaScript on purpose: it is
// served as is (after the proxy fills in the config), so the app needs no build step for it.
//
// It speaks the same postMessage protocol as RadioWright's viewer bridge, so the renderer's
// createRadioWrightAdapter works against the proxy origin unchanged. Messages are `{ rw: 'comment', op }`:
//   host -> page   mode { on } | pins { pins: [{ id, n, target, active? }] } | focus { id }
//   page -> host   ready | pick { target } | states { states: { [id]: 'selector' | 'text' | 'none' } } | pin { id }
// The picker only talks to window.parent, only to the configured host origin (never '*'), and only
// believes messages that come from window.parent with exactly that origin. The logic is a port of
// RadioWright's pick.ts (selectorFor, buildTarget, resolveTarget) and bridge.ts.
//
// Everything it draws lives in a shadow root under <inplan-pins> on <html>, styled through
// adoptedStyleSheets, so a page's CSP (no inline styles) and its own CSS cannot break it and it
// does not change the element counts the selectors rely on.
(function (CFG) {
  'use strict';
  if (window.__inplanPicker || window.parent === window) return;
  var HOST = CFG.hostOrigin;
  if (typeof HOST !== 'string' || HOST === '*' || HOST === '') return;
  window.__inplanPicker = true;

  var MAX_TEXT = 120;
  var INTERACTIVE = 'button, a[href], [role="button"], [role="link"], select, label, summary, input, textarea';
  var esc = function (s) { return CSS.escape(s); };
  var norm = function (s) { return (s == null ? '' : String(s)).replace(/\s+/g, ' ').trim(); };
  var textOf = function (el) { return norm(el.innerText != null ? el.innerText : el.textContent).slice(0, MAX_TEXT); };

  // ---- targets (port of pick.ts) ----
  function selectorFor(el) {
    var doc = el.ownerDocument;
    var unique = function (sel) {
      try { return doc.querySelectorAll(sel).length === 1; } catch (e) { return false; }
    };
    var part = function (e) {
      var tag = e.localName;
      var sibs = e.parentElement ? Array.prototype.filter.call(e.parentElement.children, function (c) { return c.localName === tag; }) : [e];
      return sibs.length > 1 ? tag + ':nth-of-type(' + (sibs.indexOf(e) + 1) + ')' : tag;
    };
    var parts = [];
    for (var e = el; e && e.localName !== 'html'; e = e.parentElement) {
      var id = e.getAttribute('id');
      if (id && unique('#' + esc(id))) { parts.unshift('#' + esc(id)); break; }
      var tid = e.getAttribute('data-testid');
      var tsel = tid ? '[data-testid="' + tid.replace(/"/g, '\\"') + '"]' : '';
      if (tid && unique(tsel)) { parts.unshift(tsel); break; }
      parts.unshift(part(e));
      if (unique(parts.join(' > '))) break;
    }
    var sel = parts.join(' > ');
    if (doc.querySelector(sel) !== el) sel = 'html > ' + sel;
    return sel;
  }

  function boxOf(el) {
    var r = el.getBoundingClientRect();
    return { x: Math.round(r.left + window.scrollX), y: Math.round(r.top + window.scrollY), w: Math.round(r.width), h: Math.round(r.height) };
  }

  function buildTarget(el) {
    var t = {
      tag: el.localName,
      selector: selectorFor(el),
      text: textOf(el),
      box: boxOf(el),
      vw: window.innerWidth,
      vh: window.innerHeight
    };
    if (CFG.targetOrigin) t.url = CFG.targetOrigin + location.pathname + location.search;
    if (document.title) t.title = document.title.slice(0, 200);
    return t;
  }

  function resolveTarget(t) {
    try {
      var el = document.querySelector(t.selector);
      if (el && (!t.text || textOf(el) === t.text)) return { how: 'selector', el: el };
    } catch (e) { /* a selector from another page version may not parse */ }
    if (t.text) {
      var hits = Array.prototype.filter.call(document.querySelectorAll(t.tag), function (e) { return textOf(e) === t.text; });
      if (hits.length === 1) return { how: 'text', el: hits[0] };
    }
    return { how: 'none', el: null };
  }

  // ---- messaging ----
  function post(msg) {
    var m = { rw: 'comment' };
    for (var k in msg) m[k] = msg[k];
    window.parent.postMessage(m, HOST);
  }

  // ---- overlay ----
  var host = document.createElement('inplan-pins');
  var root = host.attachShadow({ mode: 'open' });
  var sheet = new CSSStyleSheet();
  sheet.replaceSync(
    ':host{all:initial}' +
    '.layer{position:absolute;left:0;top:0;width:0;height:0;overflow:visible;z-index:2147483647}' +
    '.outline{position:absolute;box-sizing:border-box;border:2px solid #2f6fed;background:rgba(47,111,237,.12);pointer-events:none}' +
    '.outline[hidden]{display:none}' +
    '.pin{position:absolute;box-sizing:border-box;width:20px;height:20px;padding:0;border:2px solid #fff;border-radius:50%;background:#2f6fed;color:#fff;font:600 11px/16px system-ui,sans-serif;text-align:center;cursor:pointer;box-shadow:0 1px 3px rgba(0,0,0,.4)}' +
    '.pin.active{background:#e5484d}'
  );
  root.adoptedStyleSheets = [sheet];
  var layer = document.createElement('div');
  layer.className = 'layer';
  var outline = document.createElement('div');
  outline.className = 'outline';
  outline.hidden = true;
  var pinLayer = document.createElement('div');
  layer.appendChild(outline);
  layer.appendChild(pinLayer);
  root.appendChild(layer);
  document.documentElement.appendChild(host);

  var on = false;
  var hovered = null;
  var up = 0;
  var pins = [];
  var last = '';
  var raf = 0;

  function current() {
    var el = hovered;
    for (var i = 0; el && i < up; i++) el = el.parentElement || el;
    return el;
  }
  function show(el) {
    var b = boxOf(el);
    outline.style.left = b.x + 'px';
    outline.style.top = b.y + 'px';
    outline.style.width = b.w + 'px';
    outline.style.height = b.h + 'px';
    outline.hidden = false;
  }
  function preferred(el, exact) {
    if (exact) return el;
    return el.closest(INTERACTIVE) || el;
  }
  function setMode(v) {
    on = v;
    hovered = null;
    up = 0;
    outline.hidden = true;
    document.documentElement.style.cursor = v ? 'crosshair' : '';
  }

  function draw() {
    raf = 0;
    var states = {};
    var perElement = new Map();
    pinLayer.textContent = '';
    pins.forEach(function (p) {
      var r = p.target ? resolveTarget(p.target) : { how: 'none', el: null };
      states[p.id] = r.how;
      if (!r.el) return;
      var b = boxOf(r.el);
      var slot = perElement.get(r.el) || 0;
      perElement.set(r.el, slot + 1);
      var badge = document.createElement('button');
      badge.type = 'button';
      badge.className = 'pin' + (p.active ? ' active' : '');
      badge.textContent = String(p.n);
      badge.setAttribute('aria-label', 'Comment ' + p.n);
      badge.style.left = (b.x - 10 + slot * 22) + 'px';
      badge.style.top = (b.y - 10) + 'px';
      badge.addEventListener('click', function (e) { e.stopPropagation(); post({ op: 'pin', id: p.id }); });
      pinLayer.appendChild(badge);
    });
    var json = JSON.stringify(states);
    if (json !== last) { last = json; post({ op: 'states', states: states }); }
  }
  function schedule() { if (!raf) raf = requestAnimationFrame(draw); }

  // ---- page events (capture, before the page's own handlers) ----
  function ours(e) { return e.composedPath().indexOf(host) !== -1; }
  function swallow(e) { e.preventDefault(); e.stopImmediatePropagation(); }
  function hit(e) {
    var n = e.composedPath()[0] || e.target;
    return n && n.nodeType === 1 ? n : (n && n.parentElement) || null;
  }
  document.addEventListener('mousemove', function (e) {
    if (!on || ours(e)) return;
    swallow(e);
    var h = hit(e);
    var el = h && preferred(h, e.altKey);
    if (el !== hovered) up = 0;
    hovered = el;
    if (el) show(current()); else outline.hidden = true;
  }, true);
  document.addEventListener('click', function (e) {
    if (!on || ours(e)) return;
    swallow(e);
    var h = hit(e);
    var el = h && (hovered ? current() : preferred(h, e.altKey));
    if (el) post({ op: 'pick', target: buildTarget(el) });
  }, true);
  document.addEventListener('keydown', function (e) {
    if (!on) return;
    if (e.key === 'Escape') {
      swallow(e);
      post({ op: 'cancel' });
      return;
    }
    if (hovered && (e.key === 'ArrowUp' || (e.key === 'ArrowDown' && up > 0))) {
      if (e.key === 'ArrowUp') up++; else up--;
      var el = current();
      if (el) show(el);
    }
    swallow(e);
  }, true);
  ['mousedown', 'mouseup', 'dblclick', 'contextmenu'].forEach(function (type) {
    document.addEventListener(type, function (e) { if (on && !ours(e)) swallow(e); }, true);
  });

  // ---- host messages ----
  window.addEventListener('message', function (e) {
    if (e.source !== window.parent || e.origin !== HOST) return;
    var m = e.data;
    if (!m || m.rw !== 'comment') return;
    if (m.op === 'mode') setMode(!!m.on);
    else if (m.op === 'pins' && Array.isArray(m.pins)) { pins = m.pins; last = ''; schedule(); }
    else if (m.op === 'focus' && typeof m.id === 'string') {
      var p = pins.filter(function (x) { return x.id === m.id; })[0];
      var el = p && p.target ? resolveTarget(p.target).el : null;
      if (el) { el.scrollIntoView({ block: 'center' }); schedule(); }
    }
  });

  // Pins follow the elements: layout and content changes (scrolling is free, they use page coordinates).
  window.addEventListener('resize', schedule);
  window.addEventListener('load', schedule);
  new MutationObserver(function (records) {
    for (var i = 0; i < records.length; i++) if (records[i].target !== host) { schedule(); return; }
  }).observe(document, { childList: true, subtree: true, attributes: true, characterData: true });
  setInterval(function () { if (pins.length) schedule(); }, 1000);

  post({ op: 'ready' });
})(__INPLAN_PICKER_CFG__);
