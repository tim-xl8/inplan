// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The one picker for comments on a page. Plain JavaScript on purpose: it is served as is, with its config filled in, so
// nothing that serves it needs a build step. It runs in one of two places:
//
//   - In the page itself: the review proxy and AgentPool put it into an HTML page they show. It speaks to window.parent
//     only, and only with the configured host origin.
//   - Around the page ({ viewer: true }): RadioWright's viewer rebuilds a live page in frames that run no scripts, and
//     drives this from outside them. It is given `window.radiowrightComments` (see the end) and does the talking itself.
//
// Either way the messages are `{ rw: 'comment', op }`, and the renderer's adapters work with both:
//   host -> page   mode { on } | pins { pins: [{ id, n, target, active? }] } | focus { id } | labels { labels }, the words it draws
//                  in the user's language (picker.labels)
//   page -> host   ready | pick { target, thumb? } | states { states: { [id]: 'selector' | 'text' | 'none' } } | pin { id }
//                  | thumbs { thumbs: { [id]: data: address } }, small pictures of what the pins are on | cancel
// On an image, a graphic (svg, canvas) or a video a click picks the part circled at the pointer (target.part), and the
// label on it picks the whole. Alt picks the exact element there, as elsewhere.
//
// Everything it draws lives in a shadow root under <inplan-pins>, styled through adoptedStyleSheets, so a page's CSP (no
// inline styles) and its own CSS cannot break it. In a page that is a child of <html>, where it does not change the
// element counts the selectors rely on.
(function (CFG) {
  'use strict';

  // ---- finding an element, and where it is ----
  // Written for RadioWright's viewer. `top` is the frame of the topmost page, or for the page itself { contentWindow: window }.
  const MAX_TEXT = 120;
  const NAMED = /^(?:#[^\s>]+|\[data-testid="(?:[^"\\]|\\.)*"\])$/;
  const esc = (s) => CSS.escape(s);
  const norm = (s) => (s ?? '').replace(/\s+/g, ' ').trim();

  /** Separates the selector of a shadow host from the selector inside its shadow root. */
  const SHADOW = ' >>> ';

  /** Split shadow steps only at the top level, not inside a CSS string, escape, comment or function. */
  function selectorSteps(selector) {
    if (!selector.includes(SHADOW)) return [selector];
    const steps = [];
    let from = 0, quote = '', depth = 0;
    for (let i = 0; i < selector.length; i++) {
      const ch = selector[i];
      if (ch === '\\') { i++; continue; }
      if (quote) { if (ch === quote) quote = ''; continue; }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '/' && selector[i + 1] === '*') {
        const end = selector.indexOf('*/', i + 2);
        if (end < 0) break;
        i = end + 1;
        continue;
      }
      if (ch === '[' || ch === '(') depth++;
      else if (ch === ']' || ch === ')') depth--;
      else if (depth === 0 && selector.startsWith(SHADOW, i)) {
        steps.push(selector.slice(from, i));
        from = i + SHADOW.length;
        i = from - 1;
      }
    }
    steps.push(selector.slice(from));
    return steps;
  }

  /** `e` with its same-tag siblings. Works at the top of a shadow root too, where `parentElement` is null. */
  function part(e) {
    const tag = e.localName;
    const parent = e.parentNode;
    const sibs = parent ? [...parent.children].filter(c => c.localName === tag) : [e];
    return sibs.length > 1 ? `${tag}:nth-of-type(${sibs.indexOf(e) + 1})` : tag;
  }

  /** The full path from the scope's root: `html > body > div:nth-of-type(2) > …`. Always matches exactly `el`
   *  within its own tree, so it is the fallback when a shorter one does not. */
  function fullPath(el) {
    const parts = [];
    for (let e = el; e; e = e.parentElement) parts.unshift(part(e));
    return parts.join(' > ');
  }

  /** A short CSS selector that matches exactly `el` in its tree: a unique id or data-testid where one is near,
   *  else the shortest tail of the path that is unique, else the full path from the root. Verified before it is
   *  returned. An element inside an open shadow root gets the host's selector, then ` >>> `, then its selector
   *  within that root. */
  function selectorFor(el) {
    const scope = el.getRootNode();
    if (scope.nodeType === 11 && scope.host) {
      return `${selectorFor(scope.host)}${SHADOW}${selectorIn(el, scope)}`;
    }
    return selectorIn(el, scope);
  }

  function selectorIn(el, scope) {
    const unique = (sel) => {
      try { return scope.querySelectorAll(sel).length === 1; } catch { return false; }
    };
    const parts = [];
    for (let e = el; e && e.localName !== 'html'; e = e.parentElement) {
      const id = e.getAttribute('id');
      if (id && unique(`#${esc(id)}`)) { parts.unshift(`#${esc(id)}`); break; }
      const tid = e.getAttribute('data-testid');
      if (tid && unique(`[data-testid="${tid.replace(/"/g, '\\"')}"]`)) { parts.unshift(`[data-testid="${tid.replace(/"/g, '\\"')}"]`); break; }
      parts.unshift(part(e));
      if (unique(parts.join(' > '))) break; // short enough already
    }
    const short = parts.join(' > ');
    const matches = (sel) => { try { return !!sel && scope.querySelector(sel) === el && unique(sel); } catch { return false; } };
    // The root (html) and a tail that is not unique after all fall back to the full path, which is.
    return matches(short) ? short : fullPath(el);
  }

  /** Map child viewport points into the document around the frame, including the frame's border and padding. */
  function outOfFrame(points, fe) {
    const win = fe.ownerDocument.defaultView;
    if (!win) return points;
    const cs = win.getComputedStyle(fe);
    const ox = fe.clientLeft + (parseFloat(cs.paddingLeft) || 0), oy = fe.clientTop + (parseFloat(cs.paddingTop) || 0);
    const mapping = boxMatrix(fe, win);
    if (mapping) return points.map(({ x, y }) => mapping.transformPoint({ x: x + ox, y: y + oy }));
    const fr = fe.getBoundingClientRect();
    const kx = fe.offsetWidth ? fr.width / fe.offsetWidth : 1, ky = fe.offsetHeight ? fr.height / fe.offsetHeight : 1;
    return points.map(({ x, y }) => ({ x: fr.left + (ox + x) * kx, y: fr.top + (oy + y) * ky }));
  }

  /** The other way: a point of the document around a frame, in the frame's own viewport. */
  function intoFrame({ x, y }, fe) {
    const [o, right, down] = outOfFrame([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }], fe);
    const a = right.x - o.x, b = right.y - o.y, c = down.x - o.x, d = down.y - o.y, det = a * d - b * c;
    return det ? { x: (d * (x - o.x) - c * (y - o.y)) / det, y: (a * (y - o.y) - b * (x - o.x)) / det } : { x: NaN, y: NaN };
  }

  /** Where `el` is in the top frame's viewport, seen or not, adding the offsets of the iframes it sits in. */
  function placeOf(el, top) {
    let points = targetBounds(el);
    let win = el.ownerDocument.defaultView;
    while (win && win !== top.contentWindow && win.frameElement && win.frameElement !== top) {
      points = outOfFrame(points, win.frameElement);
      win = win.frameElement.ownerDocument.defaultView;
    }
    return bounds(points);
  }

  /** Box of `el` in the top frame's page coordinates (scroll included). */
  function boxOf(el, top) {
    const rect = placeOf(el, top);
    const sx = top.contentWindow?.scrollX ?? 0, sy = top.contentWindow?.scrollY ?? 0;
    return { x: Math.round(rect.x + sx), y: Math.round(rect.y + sy), w: Math.round(rect.w), h: Math.round(rect.h) };
  }

  /** Rendered ancestry differs from DOM ancestry when a light-DOM node is assigned to a shadow slot. */
  const layoutParent = (el) => el.assignedSlot ?? parentOf(el);

  const hasContentsDisplay = (el) => el.ownerDocument.defaultView?.getComputedStyle(el).display === 'contents';

  /** Arrow navigation skips boxless wrappers (including default slots), but keeps interactive controls. */
  function pickerParent(el) {
    let parent = layoutParent(el);
    while (parent && hasContentsDisplay(parent) && !parent.matches(INTERACTIVE)) {
      parent = layoutParent(parent);
    }
    return parent;
  }

  /** The nearest descendant boxes and text fragments of a boxless wrapper, in rendered order. */
  function* contentsBoxes(el) {
    const slot = el.localName === 'slot' && 'assignedNodes' in el ? el.assignedNodes() : [];
    const children = slot.length ? slot : (el.shadowRoot ?? el).childNodes;
    for (const child of children) {
      if (child.nodeType === 1) {
        const element = child;
        const st = element.ownerDocument.defaultView?.getComputedStyle(element);
        if (!st || st.display === 'none') continue;
        if (st.display === 'contents' || st.visibility !== 'visible') {
          // Visibility can be overridden by a descendant; display:none cannot.
          yield* contentsBoxes(element);
        } else yield element;
      } else if (child.nodeType === 3 && child.textContent?.trim()) yield child;
    }
  }

  function textRects(text) {
    const range = text.ownerDocument.createRange();
    range.selectNodeContents(text);
    return [...range.getClientRects()];
  }

  const corners = ({ x, y, w, h }) => [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }];
  function targetBounds(el) {
    const boxes = hasContentsDisplay(el) ? contentsBoxes(el) : [el];
    const points = [];
    for (const box of boxes) {
      const rects = box.nodeType === 3 ? textRects(box) : [box.getBoundingClientRect()];
      for (const r of rects) if (r.width || r.height) points.push(...corners({ x: r.left, y: r.top, w: r.width, h: r.height }));
    }
    return points.length ? points : [{ x: 0, y: 0 }];
  }
  function bounds(points) {
    let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity;
    for (const p of points) {
      x = Math.min(x, p.x); y = Math.min(y, p.y);
      right = Math.max(right, p.x); bottom = Math.max(bottom, p.y);
    }
    return { x, y, w: right - x, h: bottom - y };
  }

  /** The 2D linear transform from the element's local CSS pixels to its viewport. */
  function linearMatrix(el, win) {
    const zoom = el.currentCSSZoom;
    let matrix = new DOMMatrix();
    let fallbackZoom = 1;
    for (let c = el; c; c = layoutParent(c)) {
      const st = win.getComputedStyle(c);
      if (zoom === undefined) {
        const value = st.getPropertyValue('zoom');
        fallbackZoom *= (parseFloat(value) || 1) / (value.endsWith('%') ? 100 : 1);
      }
      if (st.display === 'contents') continue;
      if (st.perspective !== 'none') return null; // perspective is not an affine mapping
      const local = st.transform === 'none' ? new DOMMatrix() : new DOMMatrix(st.transform);
      if (!local.is2D) return null;
      // Translations only affect the origin. CSS applies the individual rotate and scale before `transform`.
      local.e = local.f = 0;
      const individual = new DOMMatrix();
      if (st.rotate && st.rotate !== 'none') {
        // Chromium serializes a planar computed rotation to degrees, and prefixes a non-planar rotation with its axis.
        const angle = Number(st.rotate.slice(0, -3));
        if (!st.rotate.endsWith('deg') || !Number.isFinite(angle)) return null;
        individual.rotateSelf(angle);
      }
      if (st.scale && st.scale !== 'none') {
        const [x, y = x] = st.scale.split(/\s+/).map(value => parseFloat(value) / (value.endsWith('%') ? 100 : 1));
        individual.scaleSelf(x, y);
      }
      matrix = individual.multiply(local).multiply(matrix);
    }
    matrix.scaleSelf(zoom ?? fallbackZoom);
    const det = matrix.a * matrix.d - matrix.b * matrix.c;
    return Number.isFinite(det) && det !== 0 ? matrix : null;
  }

  function positionedMatrix(matrix, width, height, viewport) {
    const local = bounds(corners({ x: 0, y: 0, w: width, h: height }).map(p => matrix.transformPoint(p)));
    return new DOMMatrix([matrix.a, matrix.b, matrix.c, matrix.d, viewport.left - local.x, viewport.top - local.y]);
  }

  /** Map a single HTML border box into viewport space. */
  function boxMatrix(el, win) {
    const { offsetWidth: width, offsetHeight: height } = el;
    const matrix = width && height ? linearMatrix(el, win) : null;
    return matrix ? positionedMatrix(matrix, width, height, el.getBoundingClientRect()) : null;
  }

  /** An inline element may have several separate boxes; its offset sizes measure their union, not any one box. */
  function inlinePolygons(el, win, rects) {
    const matrix = linearMatrix(el, win);
    // Recover an untransformed fragment's size from its transformed bounding dimensions.
    const a = Math.abs(matrix?.a ?? 0), b = Math.abs(matrix?.b ?? 0);
    const c = Math.abs(matrix?.c ?? 0), d = Math.abs(matrix?.d ?? 0);
    const det = a * d - b * c;
    // At angles such as 45 degrees, the bounding dimensions alone can't distinguish width from height.
    // Use the measured local height for a single line and keep separate bounding boxes otherwise.
    const lineHeight = rects.length === 1 ? el.offsetHeight : 0;
    return rects.filter(r => r.width > 0 && r.height > 0).map(r => {
      const height = Math.abs(det) > 1e-5 ? (a * r.height - b * r.width) / det : lineHeight;
      const width = Math.abs(det) > 1e-5 ? (d * r.width - c * r.height) / det : a ? (r.width - c * height) / a : 0;
      if (!matrix || !(width > 0 && height > 0)) return corners({ x: r.left, y: r.top, w: r.width, h: r.height });
      const mapping = positionedMatrix(matrix, width, height, r);
      return corners({ x: 0, y: 0, w: width, h: height }).map(p => mapping.transformPoint(p));
    });
  }

  /** Clip the polygon against one edge of a rectangle, keeping the intersection points. */
  function clipEdge(points, axis, edge, sign) {
    const result = [];
    for (let i = 0; i < points.length; i++) {
      const p = points[i] , q = points[(i + 1) % points.length];
      const a = (p[axis] - edge) * sign, b = (q[axis] - edge) * sign;
      if (a >= 0) result.push(p);
      if ((a >= 0) !== (b >= 0)) {
        const t = a / (a - b);
        result.push({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t });
      }
    }
    return result;
  }

  function clipBox(points, x, y, w, h, clipX = true, clipY = true) {
    if (clipX) points = clipEdge(clipEdge(points, 'x', x, 1), 'x', x + w, -1);
    if (clipY) points = clipEdge(clipEdge(points, 'y', y, 1), 'y', y + h, -1);
    return points;
  }

  // Chromium does not make container-type, clip-path or masks fixed containing blocks on their own.
  // A stacking context or paint effect is not sufficient; the fixed box must actually move with the ancestor.
  const fixedContainingBlockProperties = ['transform', 'translate', 'rotate', 'scale', 'perspective', 'filter', 'backdrop-filter'];
  function containsFixed(st) {
    if (st.display === 'contents') return false;
    return fixedContainingBlockProperties.some(p => { const value = st.getPropertyValue(p); return value && value !== 'none'; })
      || /\b(layout|paint|strict|content)\b/.test(st.contain)
      || st.contentVisibility === 'auto'
      || st.willChange.split(',').some(p => fixedContainingBlockProperties.includes(p.trim()));
  }

  /** Visit only ancestors that can clip or scroll this subtree. Return whether it is attached to document scrolling. */
  function visitScrollAncestors(node, win, visit) {
    const doc = node.ownerDocument;
    let fixed = win.getComputedStyle(node).position === 'fixed';
    for (let c = layoutParent(node); c && c !== doc.documentElement && c !== doc.scrollingElement; c = layoutParent(c)) {
      const st = win.getComputedStyle(c);
      // A fixed subtree bypasses overflow below its containing block (or all the way to the viewport).
      if (fixed && !containsFixed(st)) continue;
      if (st.display === 'contents') continue;
      fixed = st.position === 'fixed';
      if (visit(c, st) === false) return false;
    }
    return !fixed;
  }

  /** The part of `el` that can be seen, in the top frame's viewport coordinates: clipped by `overflow` ancestors, by
   *  each document's viewport and by the frames it sits in. Null when nothing of it is rendered or in view (a
   *  `display: none` element, closed `<details>` content, something scrolled or clipped away). */
  function visibleRect(el, top) {
    if (hasContentsDisplay(el)) {
      // Keep the wrapper's selector but draw over its rendered children, including bare text.
      return unionVisible(function* () {
        for (const child of contentsBoxes(el)) {
          if (child.nodeType === 1) yield visibleRect(child, top);
          else {
            const text = child;
            const parent = text.assignedSlot ?? text.parentElement ?? el;
            if (parent.ownerDocument.defaultView?.getComputedStyle(parent).visibility !== 'visible') continue;
            for (const r of textRects(text)) yield clipToViewport(corners({ x: r.left, y: r.top, w: r.width, h: r.height }), parent, top);
          }
        }
      }());
    }
    if (hidden(el)) return null;
    const r0 = el.getBoundingClientRect();
    const win0 = el.ownerDocument.defaultView;
    if (!win0) return null;
    const rects = [...el.getClientRects()];
    if (rects.length > 1 || win0.getComputedStyle(el).display === 'inline') {
      return unionVisible(inlinePolygons(el, win0, rects).map(points => clipToViewport(points, el, top)));
    }
    const matrix = boxMatrix(el, win0);
    const points = matrix
      ? corners({ x: 0, y: 0, w: el.offsetWidth, h: el.offsetHeight }).map(p => matrix.transformPoint(p))
      : corners({ x: r0.left, y: r0.top, w: Math.max(r0.width, 1), h: Math.max(r0.height, 1) });
    return clipToViewport(points, el, top);
  }

  function unionVisible(rects) {
    let anchor;
    const points = [];
    for (const rect of rects) {
      if (!rect) continue;
      points.push(...corners(rect));
      if (!anchor || rect.anchor.y < anchor.y || rect.anchor.y === anchor.y && rect.anchor.x < anchor.x) anchor = rect.anchor;
    }
    return anchor ? { ...bounds(points), anchor } : null;
  }

  function hidden(el) {
    if (!el.getClientRects().length) return true;
    const check = el.checkVisibility;
    return !!check && !check.call(el, { visibilityProperty: true });
  }

  function clipToViewport(points, node, top) {
    for (;;) {
      const win = node.ownerDocument.defaultView;
      if (!win) return null;
      visitScrollAncestors(node, win, (c, st) => {
        const clipX = st.overflowX !== 'visible', clipY = st.overflowY !== 'visible';
        if (!clipX && !clipY) return;
        const mapping = boxMatrix(c, win);
        if (mapping) {
          const inverse = mapping.inverse();
          points = clipBox(points.map(p => inverse.transformPoint(p)), c.clientLeft, c.clientTop, c.clientWidth, c.clientHeight, clipX, clipY)
            .map(p => mapping.transformPoint(p));
        } else {
          const b = c.getBoundingClientRect();
          points = clipBox(points, b.left, b.top, b.width, b.height, clipX, clipY);
        }
        return points.length > 0;
      });
      points = clipBox(points, 0, 0, win.innerWidth, win.innerHeight);
      if (!points.length) return null;
      const rect = bounds(points);
      if (rect.w < 1e-6 || rect.h < 1e-6) return null;
      const fe = win.frameElement;
      if (!fe || win === top.contentWindow) {
        // The bounding box's top-left can sit outside a rotated region. Keep the pin on the clipped polygon.
        const anchor = points.reduce((a, b) => b.y < a.y - 1e-6 || Math.abs(b.y - a.y) < 1e-6 && b.x < a.x ? b : a);
        return { ...rect, anchor: { x: anchor.x, y: anchor.y } };
      }
      if (hidden(fe)) return null; // the frame itself (or its ancestors) is hidden by the page around it
      points = outOfFrame(points, fe);
      node = fe;
    }
  }

  /** The `Target` for `el`: its tag, selector, trimmed text (at most 120 characters), box in the top frame's page
   *  coordinates and the top viewport size. `frameKey` is the mirrored document `el` is in; omitted when empty top. */
  function buildTarget(el, frameKey, top) {
    const vw = top.contentWindow?.innerWidth ?? 0, vh = top.contentWindow?.innerHeight ?? 0;
    return {
      ...(frameKey ? { f: frameKey } : {}),
      tag: el.localName,
      selector: selectorFor(el),
      text: norm(el.innerText ?? el.textContent).slice(0, MAX_TEXT),
      box: boxOf(el, top),
      vw, vh,
    };
  }

  const textOf = (e) => norm(e.innerText ?? e.textContent).slice(0, MAX_TEXT);

  /** The elements a selector names, following ` >>> ` through open shadow roots (each host step must be unique). */
  function queryAll(doc, steps) {
    try {
      let scope = doc;
      for (let i = 0; i < steps.length; i++) {
        if (i === steps.length - 1) return [...scope.querySelectorAll(steps[i])];
        const hosts = [...scope.querySelectorAll(steps[i])];
        if (hosts.length !== 1 || !hosts[0].shadowRoot) return [];
        scope = hosts[0].shadowRoot;
      }
    } catch { /* a selector from another page version may not parse */ }
    return [];
  }

  /** The one element a selector names now. A selector that was unique when picked can match several after the page
   *  changed: then only one of them with the stored text counts, else none. */
  function query(doc, steps, text) {
    const all = queryAll(doc, steps);
    if (all.length === 1) return all[0];
    const same = text ? all.filter(e => textOf(e) === text) : [];
    return same.length === 1 ? same[0] : null;
  }

  /** Find the element by selector first. Text can disambiguate selector matches or recover a missing target;
   *  it never overrides a unique selector just because the original element was relabeled or hidden.
   *  `rewritten`: the page may have been written anew since. Then a selector by position can land on another element, so
   *  the text has to match too. The element's own id or data-testid still names it whatever it says now, as a comment often
   *  asks for other words. */
  function resolveTarget(doc, t, rewritten = false) {
    const steps = selectorSteps(t.selector);
    const bySelector = query(doc, steps, t.text);
    if (bySelector && (!rewritten || !t.text || textOf(bySelector) === t.text || (steps.every(s => NAMED.test(s)) && bySelector.localName === t.tag))) return { how: 'selector', el: bySelector };
    // Text lookup covers the light DOM only; a target inside a shadow root is found by its selector or not at all.
    if (t.text && steps.length === 1) {
      try {
        const hits = [...doc.querySelectorAll(t.tag)].filter(e => textOf(e) === t.text);
        if (hits.length === 1) return { how: 'text', el: hits[0] };
      } catch { /* an invalid tag name */ }
    }
    return { how: 'none', el: null }; // dangling
  }

  const INTERACTIVE = 'button, a[href], [role="button"], [role="link"], select, label, summary, input, textarea';

  /** The parent of `el`, stepping from the top of an open shadow root to its host. */
  function parentOf(el) {
    if (el.parentElement) return el.parentElement;
    const root = el.getRootNode();
    return root.nodeType === 11 ? root.host ?? null : null;
  }

  const programmaticOverflow = new Set(['auto', 'scroll', 'overlay', 'hidden']);

  /** Center `el` in the mirrored page by scrolling only its own scroll containers and documents, up to and including
   *  the top frame's document. Unlike scrollIntoView, it never scrolls the viewer or the page that frames it. */
  function scrollToCenter(el, top) {
    // A representative rendered descendant supplies scroll ancestry for a boxless target.
    let node = el;
    let targetPoints = () => targetBounds(el);
    if (hasContentsDisplay(el)) {
      let found = false;
      for (const child of contentsBoxes(el)) {
        if (child.nodeType === 1) {
          const element = child;
          if (hidden(element)) continue;
          node = element;
          targetPoints = () => targetBounds(element);
        } else {
          const text = child;
          const parent = text.assignedSlot ?? text.parentElement ?? el;
          if (parent.ownerDocument.defaultView?.getComputedStyle(parent).visibility !== 'visible' || !textRects(text).some(r => r.width && r.height)) continue;
          node = parent;
          targetPoints = () => textRects(text).flatMap(r => corners({ x: r.left, y: r.top, w: r.width, h: r.height }));
        }
        found = true;
        break;
      }
      if (!found) return;
    }
    for (;;) {
      const win = node.ownerDocument.defaultView;
      if (!win) return;
      const scrollDocument = visitScrollAncestors(node, win, (c, st) => {
        const scrollX = programmaticOverflow.has(st.overflowX) && c.scrollWidth > c.clientWidth;
        const scrollY = programmaticOverflow.has(st.overflowY) && c.scrollHeight > c.clientHeight;
        if (!scrollX && !scrollY) return;
        const r = bounds(targetPoints()), cr = c.getBoundingClientRect();
        const center = { x: r.x + r.w / 2, y: r.y + r.h / 2 };
        const mapping = boxMatrix(c, win);
        const local = mapping ? mapping.inverse().transformPoint(center) : { x: center.x - cr.left, y: center.y - cr.top };
        // Outer scroll steps measure immediately after this one; don't inherit CSS smooth scrolling.
        c.scrollBy({
          left: scrollX ? local.x - c.clientLeft - c.clientWidth / 2 : 0,
          top: scrollY ? local.y - c.clientTop - c.clientHeight / 2 : 0,
          behavior: 'instant',
        });
      });
      if (scrollDocument) {
        const r = bounds(targetPoints());
        win.scrollBy({ left: r.x - (win.innerWidth - r.w) / 2, top: r.y - (win.innerHeight - r.h) / 2, behavior: 'instant' });
      }
      // Carry the actual target through the iframe, not its center: a frame can be larger than its parent viewport.
      const fe = win.frameElement;
      if (!fe || fe === top || win === top.contentWindow) return;
      const childPoints = targetPoints();
      const visible = clipBox(childPoints, 0, 0, win.innerWidth, win.innerHeight);
      targetPoints = () => outOfFrame(visible.length ? visible : childPoints, fe);
      node = fe;
    }
  }

  /** What a pointer over `el` should select: the nearest interactive ancestor (a button rather than the
   *  span inside it), unless the element itself is exact (Alt held). Arrow keys then move from here. */
  function preferred(el, exact) {
    if (exact) return el;
    for (let e = el; e; e = layoutParent(e)) if (e.matches(INTERACTIVE)) return e;
    return el;
  }

  /** What the page's own parts are called where they can be commented on in part. */
  const MEDIA = Object.assign(Object.create(null), { img: 'image', svg: 'graphic', canvas: 'graphic', video: 'video' });
  const WHOLE_LABEL = { image: 'wholeImage', graphic: 'wholeGraphic', video: 'wholeVideo' }; // by what MEDIA says it is
  const MEDIA_MIN = 64; // smaller ones are icons: picked like any element
  const DEFAULT_LABELS = { smaller: 'Smaller circle ([)', larger: 'Larger circle (])', wholeImage: 'Whole image', wholeGraphic: 'Whole graphic', wholeVideo: 'Whole video', pin: 'Comment {n}' };
  const SIZES = [16, 24, 36, 52, 76, 110, 160, 230], SIZE_KEY = 'inplan-circle'; // the circle's width on screen

  function mediaOf(el) {
    for (let s = el && el.closest('svg'); s; s = s.parentElement && s.parentElement.closest('svg')) el = s; // the outermost
    if (!el || !MEDIA[el.localName]) return null;
    const r = el.getBoundingClientRect();
    return r.width >= MEDIA_MIN && r.height >= MEDIA_MIN ? el : null;
  }
  /** What is under a point, also below a layer that says and does nothing (a player's overlay, a gradient). */
  function mediaAt(el, x, y, host) {
    const own = mediaOf(el);
    if (own) return own;
    for (const e of el.ownerDocument.elementsFromPoint(x, y)) {
      if (e === host) continue;
      const m = mediaOf(e);
      if (m) return m;
      // An icon that lies on it is its own.
      if (textOf(e) || e.closest(`${INTERACTIVE}, img, svg, canvas, video`) || e === e.ownerDocument.body) return null;
    }
    return null;
  }
  const round = n => Math.round(n * 1e4) / 1e4;
  const momentOf = video => Math.round(video.currentTime * 10) / 10;

  // ---- small pictures ----
  // What a target on an image, a graphic or a video shows, as a small PNG for the line that names it.
  const THUMB = 40;
  const STYLES = ['fill', 'fill-opacity', 'stroke', 'stroke-width', 'stroke-dasharray', 'stroke-linecap', 'stroke-linejoin', 'opacity', 'font-family', 'font-size', 'font-weight', 'text-anchor', 'dominant-baseline', 'visibility', 'display'];
  // Where the page's CSS puts it. Not of the graphic itself: its box has them already.
  const PLACED = ['transform', 'transform-origin', 'transform-box', 'clip-path', 'mask', 'd', 'x', 'y', 'width', 'height', 'cx', 'cy', 'r', 'rx', 'ry'];
  function svgImage(el, w, h) {
    const copy = el.cloneNode(true), from = [el, ...el.querySelectorAll('*')], to = [copy, ...copy.querySelectorAll('*')];
    if (from.length > 3000) return Promise.reject(new Error('too large'));
    from.forEach((e, i) => {
      const cs = getComputedStyle(e);
      let css = '';
      for (const p of i ? STYLES.concat(PLACED) : STYLES) { const v = cs.getPropertyValue(p); if (v) css += `${p}:${v};`; }
      to[i].setAttribute('style', css);
    });
    copy.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    copy.setAttribute('width', w);
    copy.setAttribute('height', h);
    const img = new Image();
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(copy));
    return img.decode().then(() => img);
  }
  /** Where the picture lies in the element's content, by object-fit and object-position: [left, top, width, height]. */
  function placed(el, w, h) {
    const bitmap = el.localName === 'canvas', cs = getComputedStyle(el), fit = cs.objectFit;
    const iw = el.naturalWidth || el.videoWidth || (bitmap && el.width) || 0, ih = el.naturalHeight || el.videoHeight || (bitmap && el.height) || 0;
    if (!iw || !ih || fit === 'fill') return [0, 0, w, h];
    const inside = Math.min(w / iw, h / ih), k = fit === 'cover' ? Math.max(w / iw, h / ih) : fit === 'none' ? 1 : fit === 'scale-down' ? Math.min(1, inside) : inside;
    const at = cs.objectPosition.split(' '), left = (v, free) => {
      const n = parseFloat(v);
      return isNaN(n) ? free / 2 : /%$/.test(v) ? free * n / 100 : n;
    };
    return [left(at[0], w - iw * k), left(at[1], h - ih * k), iw * k, ih * k];
  }
  /** The content of the element within its box: [left, top, width, height], as the page scales it. */
  function content(el, w, h) {
    const cs = getComputedStyle(el), kx = el.offsetWidth ? w / el.offsetWidth : 1, ky = el.offsetHeight ? h / el.offsetHeight : 1;
    const edge = side => (parseFloat(cs[`border${side}Width`]) || 0) + (parseFloat(cs[`padding${side}`]) || 0);
    const left = edge('Left') * kx, top = edge('Top') * ky;
    return [left, top, Math.max(1, w - left - edge('Right') * kx), Math.max(1, h - top - edge('Bottom') * ky)];
  }
  /** Resolves to null where there is none: the pixels cannot be read (another origin), or a video has not come. Always
   *  settles, as a pick waits for it. '' is a canvas with nothing on it yet, to be tried again. */
  function thumbOf(el, part) {
    const r = el.getBoundingClientRect(), w = r.width, h = r.height, side = Math.max(w, h);
    if (!w || !h || (el.localName === 'video' && el.readyState < 2)) return Promise.resolve(null);
    const p = part || { x: (w - side) / 2 / w, y: (h - side) / 2 / h, w: side / w, h: side / h };
    const late = new Promise((ok, no) => { setTimeout(() => no(new Error('took too long')), 2000); });
    const inner = content(el, w, h), svg = el.localName === 'svg';
    return Promise.race([Promise.resolve().then(() => svg ? svgImage(el, inner[2], inner[3]) : el), late]).then(img => {
      const c = document.createElement('canvas'), at = svg ? [0, 0, inner[2], inner[3]] : placed(el, inner[2], inner[3]);
      c.width = c.height = THUMB;
      const g = c.getContext('2d');
      g.scale(THUMB / (p.w * w), THUMB / (p.h * h));
      g.translate(-p.x * w, -p.y * h);
      g.beginPath();
      g.rect(inner[0], inner[1], inner[2], inner[3]); // what object-fit cuts off is not on the page
      g.clip();
      g.drawImage(img, inner[0] + at[0], inner[1] + at[1], at[2], at[3]);
      if (el.localName === 'canvas' && !g.getImageData(0, 0, THUMB, THUMB).data.some(Boolean)) return '';
      return c.toDataURL('image/png');
    }).catch(e => { console.debug('inplan: no picture for the comment', e); return null; });
  }

  // ---- the picker ----
  const CSS_TEXT =
    ':host{all:initial}' +
    '.layer{position:absolute;left:0;top:0;width:0;height:0;overflow:visible;z-index:2147483647}' +
    '.outline{position:absolute;box-sizing:border-box;border:2px solid #2f6fed;background:rgba(47,111,237,.12);pointer-events:none}' +
    // 24px is the smallest a target should be.
    '.pin{position:absolute;box-sizing:border-box;width:24px;height:24px;translate:-50% -50%;padding:0;border:2px solid #fff;border-radius:50%;background:#2f6fed;color:#fff;font:600 11px/20px system-ui,sans-serif;text-align:center;cursor:pointer;pointer-events:auto;box-shadow:0 1px 3px rgba(0,0,0,.4)}' +
    '.pin.active{background:#e5484d}.pin:focus-visible{outline:2px solid #2f6fed;outline-offset:2px}' +
    '.clip{position:absolute;overflow:hidden;pointer-events:none}' +
    '.circle{position:absolute;box-sizing:border-box;transform:translate(-50%,-50%);border:2px solid white;border-radius:50%;box-shadow:0 0 0 1px black,inset 0 0 0 1px black;pointer-events:none}' +
    '.circle.active{border-color:#e5484d}' +
    '.whole{position:absolute;display:flex;gap:2px;height:28px;box-sizing:border-box;padding:2px;border-radius:7px;background:#2f6fed;cursor:default;pointer-events:auto}' +
    '.whole button{display:inline-flex;align-items:center;justify-content:center;min-width:24px;height:24px;padding:0 8px;border:0;border-radius:5px;background:transparent;color:#fff;font:600 12px/1 system-ui,sans-serif;white-space:nowrap;cursor:pointer}' +
    '.whole button+button{padding:0}' +
    '.whole button:hover{background:rgba(255,255,255,.2)}.whole button:focus-visible{outline:2px solid #fff;outline-offset:-2px}' +
    '.whole button[aria-disabled=true]{opacity:.45;cursor:default}.whole i{border:2px solid currentColor;border-radius:50%}' +
    '[hidden]{display:none!important}';

  const PICKING_CSS = '*{cursor:crosshair!important}video::-webkit-media-controls{display:none!important}';

  /** A pin as the host sent it: anything malformed is dropped, so one bad entry cannot stop every other pin. */
  const isPin = p => !!p && typeof p.id === 'string' && typeof p.n === 'number' && !!p.target && typeof p.target === 'object'
    && typeof p.target.selector === 'string' && typeof p.target.tag === 'string' && typeof p.target.text === 'string';

  /**
   * `env`: where it draws and what it works on.
   *   into       the element <inplan-pins> is put into
   *   top        the topmost page's frame (see above)
   *   view()     where that page's viewport is in the drawing: { x, y, k, w, h }, k how much it is scaled, w and h the size
   *              of the part of the drawing that can be seen; that begins at { left, top }, or at 0, 0 without them
   *   post(msg)  tell the host
   *   resolve(targets) -> [{ how, el }], as resolveTarget finds them
   *   takeFocus() have the keyboard here
   * and optionally
   *   miss()     nothing to pick was clicked
   *   read(el, build) -> build(el), or of what stands for it (an edit shown over the page has copies)
   *   about(target)  add to a pick what the page knows of itself
   *   still      videos do not play here, so there is no moment to name, and no picture of it
   *   keys       a window around the pages that has keys for the picker too
   *   schedule() call refresh() soon
   *
   * attach(d) hooks a document of the page: { doc, key, nearest }, its frame key and how to find the element at or above
   * a node. Call it before the page's own handlers are added, so these run first and stop them.
   */
  function createPicker(env) {
    const top = env.top, make = name => document.createElement(name);
    const host = make('inplan-pins'), root = host.attachShadow({ mode: 'open' }), sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS_TEXT);
    root.adoptedStyleSheets = [sheet];
    const box = (className, into, tag = 'div') => { const e = make(tag); e.className = className; into.appendChild(e); return e; };
    const layer = box('layer', root), outline = box('outline', layer), clip = box('clip', layer), circle = box('circle', clip), pinLayer = box('pins', layer), whole = box('whole', layer);
    outline.hidden = clip.hidden = whole.hidden = true;
    env.into.appendChild(host);

    // The words on what it draws. The host sends its own in the user's language (`labels`); these are the fallback.
    const LABELS = Object.assign(Object.create(null), DEFAULT_LABELS);
    const named = (b, label) => { b.setAttribute('aria-label', label); b.title = label; };
    const chip = (label, act, dot) => {
      const b = make('button');
      b.type = 'button';
      if (dot) { const i = make('i'); i.style.width = i.style.height = `${dot}px`; b.appendChild(i); named(b, label); }
      // Not the page's: its handlers do not see these clicks.
      b.addEventListener('click', e => { e.stopPropagation(); if (b.getAttribute('aria-disabled') !== 'true') act(); });
      whole.appendChild(b);
      return b;
    };
    const wholeButton = chip('', () => { if (!media) return; const t = build(media); t.whole = true; pick(t, media); });
    const smaller = chip(LABELS.smaller, () => resize(-1, true), 6), larger = chip(LABELS.larger, () => resize(1, true), 14);

    let on = false;
    /** What is under the pointer (what the pick is about, before `up`), how many levels up from it, and the element there. */
    let hovered = null, up = 0, raw = null;
    /** The image, graphic or video there (hovered is it too). */
    let media = null;
    /** The document it is in, and in that where the circle is and where the mouse is: they differ while a size is set on the
     *  label. */
    let here = null, pointer = null, mouse = null;
    /** Alt is held: the exact element, not the control or the picture it is in. */
    let alt = false;
    /** A pick is on its way: its picture is being made. Turned off meanwhile, it is dropped (picks counts them). */
    let busy = false, picks = 0;
    let pins = [], last = '', raf = 0, follow = 0;
    /** A focus for a target that is not there yet: tried again at each draw, without asking for more of them. */
    let pendingFocus = null;
    const badges = new Map();
    /** The documents of the page: what attach was given, and the sheet for picking once it has had one (dress). */
    const docs = new Map();
    let size = 3;
    try { const kept = SIZES.indexOf(Number(localStorage.getItem(SIZE_KEY))); if (kept >= 0) size = kept; } catch { /* an opaque page has no storage */ }

    const circling = () => !!media && up === 0;
    const current = () => { let el = hovered; for (let i = 0; el && i < up; i++) el = pickerParent(el) ?? el; return el; };
    const place = (node, r, v = env.view()) => {
      node.style.left = `${v.x + r.x * v.k}px`;
      node.style.top = `${v.y + r.y * v.k}px`;
      node.style.width = `${r.w * v.k}px`;
      node.style.height = `${r.h * v.k}px`;
    };
    /** The circle of `part` of `el`, in `node`, which shows only what can be seen of the element: false when nothing can. */
    const placePart = (node, ring, el, part) => {
      const seen = visibleRect(el, top), v = env.view(), r = placeOf(el, top);
      node.hidden = !seen;
      if (!seen) return false;
      place(node, seen, v);
      ring.style.left = `${(r.x + (part.x + part.w / 2) * r.w - seen.x) * v.k}px`;
      ring.style.top = `${(r.y + (part.y + part.h / 2) * r.h - seen.y) * v.k}px`;
      ring.style.width = `${part.w * r.w * v.k}px`;
      ring.style.height = `${part.h * r.h * v.k}px`;
      return true;
    };
    // The square around the circle, in fractions of the element's box: they hold at any size of the page. It goes past an
    // edge there, so that its middle stays where the circle was.
    const partAt = (el, x, y) => {
      const r = el.getBoundingClientRect(), d = SIZES[size] / env.view().k;
      return { x: round((x - r.left - d / 2) / r.width), y: round((y - r.top - d / 2) / r.height), w: round(d / r.width), h: round(d / r.height) };
    };

    const build = el => {
      const make = e => buildTarget(e, here?.key ?? '', top);
      const t = env.read ? { ...env.read(el, make), box: boxOf(el, top) } : make(el); // the box is where the user sees it
      env.about?.(t);
      return t;
    };
    const buildPart = (el, x, y, inner) => {
      const t = build(el);
      t.part = partAt(el, x, y);
      if (el.localName === 'video' && !env.still && isFinite(el.currentTime)) t.at = momentOf(el);
      // The bar or the label of a graphic that is circled, by its own selector.
      if (inner && inner !== el && el.contains(inner)) { const { selector, text } = build(inner); t.on = { selector, text }; }
      return t;
    };

    /** Outline what can be seen of `el`: nothing when it is not rendered or not in view. */
    const show = el => {
      const seen = visibleRect(el, top);
      outline.hidden = !seen;
      if (seen) place(outline, seen);
    };
    // The circle at the pointer, and the label that picks the whole: on its top edge, or inside it at the top of the window.
    const showPart = () => {
      if (!on || busy || !circling() || !media.isConnected || !placePart(clip, circle, media, partAt(media, pointer?.x ?? 0, pointer?.y ?? 0))) {
        clip.hidden = whole.hidden = true;
        return;
      }
      clip.hidden = !pointer;
      whole.hidden = false;
      const label = LABELS[WHOLE_LABEL[MEDIA[media.localName]]];
      if (wholeButton.textContent !== label) wholeButton.textContent = label;
      const v = env.view(), r = placeOf(media, top), y = v.y + r.y * v.k, bottom = y + r.h * v.k, first = v.top ?? 0;
      whole.style.left = `${Math.max(v.x + r.x * v.k, v.left ?? 0)}px`;
      // Beside it where there is room: inside, what is under the label cannot be circled.
      whole.style.top = `${y - 28 >= first ? y - 28 : bottom + 28 <= first + v.h ? bottom : Math.max(y, first)}px`;
      smaller.setAttribute('aria-disabled', String(size === 0));
      larger.setAttribute('aria-disabled', String(size === SIZES.length - 1));
    };
    // middle: set on the label, where the pointer is not on the picture: the size shows in the middle of it.
    const resize = (step, middle) => {
      size = Math.max(0, Math.min(SIZES.length - 1, size + step));
      try { localStorage.setItem(SIZE_KEY, String(SIZES[size])); } catch { /* storage is optional */ }
      if (middle && media) { const r = media.getBoundingClientRect(); pointer = { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }
      showPart();
    };

    /** The outline and the circle go to `hit`, an element of the page (or null). */
    const hoverAt = hit => {
      raw = hit;
      // A scroll within a shadow root is not heard outside it.
      for (let r = hit?.getRootNode(); r?.host && r.host !== host; r = r.host.getRootNode()) if (!roots.has(r)) { roots.add(r); r.addEventListener('scroll', scrolled, true); }
      media = hit && !alt && mouse ? mediaAt(hit, mouse.x, mouse.y, host) : null;
      const el = media || (hit && preferred(hit, alt));
      if (el !== hovered) up = 0;
      hovered = el;
      if (el) show(current()); else outline.hidden = true;
      showPart();
    };
    const roots = new WeakSet(), scrolled = () => { again(); if (pins.length) schedule(); };
    const setAlt = v => { if (v === alt) return; alt = v; if (on && !busy && raw?.isConnected) hoverAt(raw); };
    /** Where the mouse is in the topmost page's viewport. */
    let spot = null;
    const moveTo = (d, e) => {
      here = d;
      mouse = { x: e.clientX, y: e.clientY };
      spot = mouse;
      for (let win = d.doc.defaultView; win && win !== top.contentWindow && win.frameElement && win.frameElement !== top; win = win.frameElement.ownerDocument.defaultView) [spot] = outOfFrame([spot], win.frameElement);
    };
    /** The page, or one around it, moved under a pointer that did not: what is there now, whatever document it is in. */
    const again = () => {
      if (!on || busy || !mouse || !spot) return;
      let doc = top.contentWindow?.document, at = spot, under = null;
      while (docs.has(doc)) {
        under = doc.elementFromPoint(at.x, at.y);
        for (let e = under; e?.shadowRoot && e !== host; ) {
          // Asked for one element the root names its host where words are slotted into it: the first that is its own.
          const root = e.shadowRoot, deeper = root.elementsFromPoint(at.x, at.y).find(x => x.getRootNode() === root);
          if (!deeper) break;
          under = e = deeper;
        }
        if (!docs.has(under?.contentDocument)) break;
        at = intoFrame(at, under);
        doc = under.contentDocument;
      }
      if (!under || under === host || !docs.has(doc)) return;
      here = docs.get(doc).d;
      pointer = mouse = at;
      hoverAt(here.nearest(under));
    };

    /** What a page looks like while picking: the pointer says so, and videos are without a browser's own controls. Those
     *  take a press for themselves, and where they cannot be used (no scripts, no file) nobody hears of it. */
    const dress = doc => {
      const sheets = doc.adoptedStyleSheets ?? [], mine = docs.get(doc).sheet;
      if (on === sheets.includes(mine)) return;
      if (!on) { doc.adoptedStyleSheets = sheets.filter(s => s !== mine); return; }
      const sheet = mine ?? new doc.defaultView.CSSStyleSheet();
      if (!mine) { sheet.replaceSync(PICKING_CSS); docs.get(doc).sheet = sheet; }
      doc.adoptedStyleSheets = [...sheets, sheet];
    };
    function setMode(v) {
      if (!v) { picks++; busy = false; }
      on = v;
      hovered = raw = media = pointer = mouse = spot = null;
      up = 0;
      alt = false;
      outline.hidden = clip.hidden = whole.hidden = true;
      for (const doc of docs.keys()) if (doc.defaultView) dress(doc); else docs.delete(doc); // its page has gone
      // Animations, transitions and late fonts move elements without any event.
      clearInterval(follow);
      follow = v ? setInterval(refreshOutline, 300) : 0;
    }
    /** Put the outline back on its element after the page scrolled or changed; hide it when the element is gone. */
    function refreshOutline() {
      if (!on || busy) return;
      const el = hovered?.isConnected ? current() : null;
      if (el) show(el); else outline.hidden = true;
      showPart();
      for (const doc of docs.keys()) if (doc.defaultView) dress(doc); // the page may have set its own sheets anew
    }

    // Pictures by what they show, so the comment made of a pick has its own at once (a video has moved on by then).
    let thumbs = {}, sent = {};
    const thumbKey = t => [t.f, t.selector, t.part && [t.part.x, t.part.y, t.part.w, t.part.h].join(), t.at].join('|');
    /** Whether there is a picture to make: of a part or the whole, and not of a video that does not play here. */
    const pictured = (target, el) => !!(target.part || target.whole) && !!mediaOf(el) && !(env.still && el.localName === 'video');
    function pick(target, el) {
      if (!pictured(target, el)) { env.post({ op: 'pick', target }); return; }
      // Still picking while its picture is made, so nothing reaches the page; but one pick, and nothing more to see.
      const mine = ++picks;
      busy = true;
      outline.hidden = clip.hidden = whole.hidden = true;
      thumbOf(el, target.part).then(thumb => {
        if (mine !== picks) return;
        busy = false;
        if (thumb) thumbs[thumbKey(target)] = thumb;
        env.post(thumb ? { op: 'pick', target, thumb } : { op: 'pick', target });
      });
    }
    function sendThumb(p, el) {
      if (!pictured(p.target, el)) return;
      const key = thumbKey(p.target);
      if (sent[p.id] === key) return;
      if (!(key in thumbs)) {
        // A video at another moment and an image still loading are tried again at the next draw.
        if (el.localName === 'video' && (el.readyState < 2 || (p.target.at !== undefined && momentOf(el) !== p.target.at))) return;
        if (el.localName === 'img' && !el.complete) return;
        thumbs[key] = null;
        thumbOf(el, p.target.part).then(thumb => { if (thumb === '') delete thumbs[key]; else { thumbs[key] = thumb; schedule(); } });
      }
      if (!thumbs[key]) return;
      sent[p.id] = key;
      env.post({ op: 'thumbs', thumbs: { [p.id]: thumbs[key] } });
    }

    const focusElement = el => {
      pendingFocus = null;
      scrollToCenter(el, top); // never scrollIntoView: it would scroll the page around this one too
      schedule();
    };
    function draw() {
      const v = env.view(), states = {}, seen = new Set(), perElement = new Map(), visible = [], rings = [];
      if (pendingFocus && Date.now() >= pendingFocus.until) pendingFocus = null;
      let focusTarget = null;
      const found = env.resolve(pins.map(p => p.target));
      pins.forEach((p, n) => {
        const r = found[n];
        states[p.id] = r.how;
        if (!r.el) return; // dangling: no pin on the page
        if (p.id === pendingFocus?.id) focusTarget = r.el;
        sendThumb(p, r.el);
        // Found but not seen (not rendered, scrolled or clipped away): no pin, rather than one over other content.
        const at = visibleRect(r.el, top), part = p.target.part;
        if (!at) return;
        if (part) {
          const over = make('div'), ring = box(p.active ? 'circle active' : 'circle', over), b = placeOf(r.el, top);
          over.className = 'clip';
          placePart(over, ring, r.el, part);
          rings.push(over);
          // Its number is on its upper right, not over what is circled.
          const x = Math.max(at.x, Math.min(at.x + at.w, b.x + (part.x + part.w * 0.854) * b.w)), y = Math.max(at.y, Math.min(at.y + at.h, b.y + (part.y + part.h * 0.146) * b.h));
          visible.push({ p, el: p, x: v.x + x * v.k, y: v.y + y * v.k });
          perElement.set(p, 1);
          return;
        }
        visible.push({ p, el: r.el, x: v.x + at.anchor.x * v.k, y: v.y + at.anchor.y * v.k });
        perElement.set(r.el, (perElement.get(r.el) ?? 0) + 1);
      });
      for (const old of pinLayer.querySelectorAll('.clip')) old.remove();
      pinLayer.prepend(...rings);
      const nextSlot = new Map();
      // A 24px pin plus 4px for its focus ring on either side. Shift groups together rather than stacking them at the edge.
      const inset = 16, gap = 32, left = (v.left ?? 0) + inset, first = (v.top ?? 0) + inset;
      const right = Math.max(left, left + v.w - 2 * inset), bottom = Math.max(first, first + v.h - 2 * inset);
      const columns = Math.floor((right - left) / gap) + 1, rows = Math.floor((bottom - first) / gap) + 1;
      for (const { p, el, x, y } of visible) {
        const slot = nextSlot.get(el) ?? 0, count = perElement.get(el);
        nextSlot.set(el, slot + 1);
        const groupWidth = (Math.min(count, columns) - 1) * gap, groupHeight = (Math.min(Math.ceil(count / columns), rows) - 1) * gap;
        // Buttons are kept between draws: replacing one while it is pressed would lose the click.
        let badge = badges.get(p.id);
        if (!badge) {
          badge = make('button');
          badge.type = 'button';
          badge.dataset.id = p.id;
          badge.addEventListener('click', e => { e.stopPropagation(); env.post({ op: 'pin', id: p.id }); });
          badges.set(p.id, badge);
        }
        seen.add(p.id);
        badge.className = p.active ? 'pin active' : 'pin';
        badge.textContent = String(p.n);
        badge.setAttribute('aria-label', LABELS.pin.replace('{n}', p.n));
        badge.style.left = `${Math.max(left, Math.min(x, right - groupWidth)) + slot % columns * gap}px`;
        badge.style.top = `${Math.max(first, Math.min(y, bottom - groupHeight)) + Math.min(Math.floor(slot / columns), rows - 1) * gap}px`;
        if (badge.parentNode !== pinLayer) pinLayer.append(badge);
      }
      for (const [id, badge] of badges) if (!seen.has(id)) { badge.remove(); badges.delete(id); }
      if (focusTarget) focusElement(focusTarget);
      const json = JSON.stringify(states);
      if (json !== last) { last = json; env.post({ op: 'states', states }); }
    }
    function refresh() { refreshOutline(); draw(); }
    function schedule() {
      if (env.schedule) env.schedule();
      else if (!raf) raf = requestAnimationFrame(() => { raf = 0; refresh(); });
    }
    // Images, fonts and animations move elements without any message: follow them while there are pins.
    setInterval(() => { if (pins.length && !document.hidden) schedule(); }, 500);

    /** A key while picking. ArrowUp selects the parent of what is outlined, ArrowDown goes back down, [ and ] set the
     *  circle's size and Escape stops. Alt, with no pointer movement, goes to the exact element. True when it acted. */
    const key = k => {
      if (!on) return false;
      if (k === 'Escape') { env.post({ op: 'cancel' }); return true; }
      if (k === 'Alt') { setAlt(true); return true; }
      if (!hovered || busy) return false;
      if ((k === '[' || k === ']') && circling()) { resize(k === ']' ? 1 : -1); return true; }
      if (k === 'ArrowUp') { if (!pickerParent(current())) return true; up++; } else if (k === 'ArrowDown' && up > 0) up--; else return false;
      show(current());
      showPart();
      return true;
    };
    const ours = e => e.composedPath().includes(host);
    /** The label's buttons, and the pins. */
    const pressing = e => ours(e) && (e.key === 'Enter' || e.key === ' ' || e.key === 'Tab');
    if (env.keys) {
      env.keys.addEventListener('keydown', e => { if (on && !pressing(e) && key(e.key) && e.key !== 'Alt') e.preventDefault(); });
      env.keys.addEventListener('keyup', e => { if (e.key === 'Alt') setAlt(false); });
    }

    function attach(d) {
      const { doc } = d;
      docs.set(doc, { d, sheet: null });
      dress(doc);
      const listen = (type, fn) => doc.addEventListener(type, fn, true);
      const swallow = e => { e.preventDefault(); e.stopImmediatePropagation(); };
      const hitOf = e => d.nearest(e.composedPath()[0] ?? e.target);
      listen('mousemove', e => {
        if (!on) return;
        moveTo(d, e);
        if (ours(e)) return;
        swallow(e);
        if (busy) return;
        env.takeFocus(); // whoever has the page around this one may have taken the keyboard since
        alt = !!e.altKey;
        pointer = mouse;
        hoverAt(hitOf(e));
      });
      listen('mouseout', e => { if (!e.relatedTarget && here === d) mouse = null; });
      listen('click', e => {
        if (!on || ours(e)) return;
        swallow(e);
        if (busy) return;
        env.takeFocus();
        // A tap has no move before it, and a page that scrolled has something else under the pointer. The arrows' steps
        // are kept only for the same element with the same Alt.
        const hit = hitOf(e), exact = !!e.altKey;
        moveTo(d, e);
        pointer = mouse;
        if (hit !== raw || exact !== alt || (hovered && !hovered.isConnected)) { alt = exact; hoverAt(hit); }
        const el = hovered?.isConnected ? current() : null;
        if (!el) env.miss?.();
        else if (circling()) pick(buildPart(media, e.clientX, e.clientY, raw), media);
        else pick(build(el), el);
      });
      listen('keydown', e => { if (!on || pressing(e)) return; key(e.key); swallow(e); });
      listen('keyup', e => { if (on && e.key === 'Alt') setAlt(false); });
      // Nothing may act on the page while picking: typing into a field, IME, paste, drop, drag. pointerdown/up too: on
      // touch or pen a native control could react before the click is stopped. (Not touchstart: cancelling it would also
      // cancel the click that picks.)
      for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick', 'contextmenu', 'keyup', 'keypress', 'beforeinput', 'input',
        'compositionstart', 'paste', 'cut', 'drop', 'dragstart', 'dragover']) listen(type, e => { if (on && !ours(e)) swallow(e); });
      listen('scroll', scrolled);
      // An image that comes later, or a video that gets to the moment, has its picture then.
      for (const type of ['load', 'loadeddata', 'seeked', 'pause']) listen(type, () => { if (pins.length) schedule(); });
    }

    return {
      host,
      get active() { return on; },
      set: setMode,
      attach,
      key,
      altUp: () => setAlt(false),
      /** The words it draws, in the user's language: { smaller, larger, wholeImage, wholeGraphic, wholeVideo, pin ('... {n}') }.
       *  What is missing or is not a short text of its own stays as it was. */
      labels(next) {
        if (!next || typeof next !== 'object') return;
        for (const key of Object.keys(DEFAULT_LABELS)) {
          const text = next[key];
          if (typeof text === 'string' && text.trim() && text.length <= 80 && (key !== 'pin' || text.includes('{n}'))) LABELS[key] = text;
        }
        named(smaller, LABELS.smaller);
        named(larger, LABELS.larger);
        schedule(); // the pins have their names at the next draw, the label on a picture at its next look
      },
      /** The comments to show, the whole list. */
      pins(list) {
        pins = list.filter(isPin);
        last = '';
        sent = {};
        // A focus still waiting is kept only while its comment is in the new list.
        if (pendingFocus && !pins.some(p => p.id === pendingFocus.id)) pendingFocus = null;
        schedule();
      },
      focus(id) {
        const p = pins.find(x => x.id === id);
        if (!p) return;
        const el = env.resolve([p.target])[0].el;
        if (el) focusElement(el); else pendingFocus = { id, until: Date.now() + 10_000 };
      },
      /** Something moved or changed in the page: the outline and the pins follow, at once. */
      refresh,
      /** Another page is shown: the pins and the mode were for the last one. */
      reset() {
        const had = pins.length > 0;
        pins = [];
        last = '';
        sent = {};
        thumbs = {};
        pendingFocus = null;
        setMode(false);
        docs.clear();
        if (had) draw();
      },
    };
  }

  // ---- around the page: RadioWright's viewer ----
  // packages/viewer/src/comments.ts in RadioWright is this object's type; its viewer asks for `comments.js` before its own script.
  if (CFG.viewer) {
    window.radiowrightComments = { version: 1, createPicker, buildTarget, resolveTarget, parentOf, visibleRect, scrollToCenter, selectorFor, boxOf, preferred };
    return;
  }

  // ---- in the page ----
  if (window.__inplanPicker || window.parent === window) return;
  const HOST = CFG.hostOrigin;
  if (typeof HOST !== 'string' || HOST === '*' || HOST === '') return;
  window.__inplanPicker = true;

  const picker = createPicker({
    into: document.documentElement,
    top: { contentWindow: window },
    view: () => ({ x: window.scrollX, y: window.scrollY, k: 1, w: window.innerWidth, h: window.innerHeight, left: window.scrollX, top: window.scrollY }),
    post: msg => window.parent.postMessage({ rw: 'comment', ...msg }, HOST),
    // The file is written again between looks: a selector by position can land on another element.
    resolve: targets => targets.map(t => resolveTarget(document, t, true)),
    takeFocus: () => { if (!document.hasFocus()) window.focus(); },
    about: t => {
      if (CFG.targetOrigin) t.url = CFG.targetOrigin + location.pathname + location.search;
      if (document.title) t.title = document.title.slice(0, 200);
    },
  });
  picker.attach({ doc: document, key: '', nearest: n => (n && n.nodeType === 1 ? n : n?.parentElement) || null });
  // Only the parent, and only from the configured origin, is believed.
  window.addEventListener('message', e => {
    if (e.source !== window.parent || e.origin !== HOST) return;
    const m = e.data;
    if (!m || m.rw !== 'comment') return;
    if (m.op === 'mode') picker.set(!!m.on);
    else if (m.op === 'labels') picker.labels(m.labels);
    else if (m.op === 'pins' && Array.isArray(m.pins)) picker.pins(m.pins);
    else if (m.op === 'focus' && typeof m.id === 'string') picker.focus(m.id);
  });
  let raf = 0;
  const changed = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; picker.refresh(); }); };
  window.addEventListener('resize', changed);
  window.addEventListener('load', changed);
  new MutationObserver(records => { if (records.some(r => r.target !== picker.host)) changed(); })
    .observe(document, { childList: true, subtree: true, attributes: true, characterData: true });
  window.parent.postMessage({ rw: 'comment', op: 'ready' }, HOST);
})(__INPLAN_PICKER_CFG__);
