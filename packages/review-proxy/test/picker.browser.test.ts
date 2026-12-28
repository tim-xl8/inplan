// SPDX-License-Identifier: AGPL-3.0-or-later
//
// How the picker finds an element, says where it is and scrolls to it, in a real browser, as this is all layout: shadow
// roots, nested frames, scrollers, transforms, elements that are hidden or have no box. And the picker around a page, as
// RadioWright's viewer uses it ({ viewer: true }). These came with the code from RadioWright (packages/server/test/e2e/pick.test.ts).
// Needs Playwright with chromium, as e2e.test.ts does; skipped when it cannot be loaded.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pickerScript } from "../src/index";

type Page = import("playwright").Page;
type Browser = import("playwright").Browser;
type Target = { f?: string; tag: string; selector: string; text: string; box: { x: number; y: number; w: number; h: number }; vw: number; vh: number };
type Rect = { x: number; y: number; w: number; h: number; anchor: { x: number; y: number } };
/** What the script gives RadioWright's viewer. */
type Finder = {
  selectorFor(el: Element): string;
  buildTarget(el: Element, key: string, top: HTMLIFrameElement): Target;
  resolveTarget(doc: Document, t: Target, rewritten?: boolean): { how: "selector" | "text" | "none"; el: Element | null };
  preferred(el: Element, exact: boolean): Element;
  boxOf(el: Element, top: HTMLIFrameElement): Target["box"];
  visibleRect(el: Element, top: HTMLIFrameElement): Rect | null;
  scrollToCenter(el: Element, top: HTMLIFrameElement): void;
};

let chromium: { launch(o?: object): Promise<Browser> } | null = null;
try {
  chromium = (await import(/* @vite-ignore */ process.env.INPLAN_PLAYWRIGHT ?? "playwright")).chromium;
} catch {
  chromium = null;
}

const FIXTURE = `<!doctype html><html><body>
<div id="a:b"><span>special id</span></div>
<div id="1st">leading digit</div>
<p id="dup">first dup</p><p id="dup">second dup</p>
<button data-testid='say "hi"'>quoted</button>
<ul><li>One</li><li>Two</li><li>Three</li></ul>
<section><p>same text</p></section><section><p>same text</p></section>
<label for="x">Name <input id="x"></label>
<a href="#y"><b>bold link</b></a>
<p id="long">${'word '.repeat(60)}</p>
<p id="spaces">   </p>
<p id="uni">  café  日本語  </p>
<div id="host"></div>
<script>
  { // a block: setContent() reuses the window, so a top-level const would be declared twice
    const r = document.getElementById('host').attachShadow({ mode: 'open' });
    r.innerHTML = '<p class="in-shadow">shadow text</p>';
  }
</script>
</body></html>`;

describe.skipIf(!chromium)("finding an element of a page, in chromium", () => {
  let browser: Browser, page: Page;
  beforeAll(async () => {
    browser = await chromium!.launch();
    page = await browser.newPage();
  });
  // A fresh fixture for every test: a picker, a focused field, a scroll or a style one test leaves behind (also when it
  // fails half-way) cannot reach the next one.
  beforeEach(async () => {
    await page.setContent(FIXTURE);
    await page.addScriptTag({ content: pickerScript({ viewer: true }) + ";window.Pick = window.radiowrightComments;" });
  });
  afterAll(async () => { await browser?.close(); });

  type Run = (sel: string) => Promise<{ selector: string; text: string; same: boolean; how: string; tag: string }>;
  /** Build a target for the element `sel` finds (or the root with 'html'), and resolve it back. */
  const roundTrip: Run = sel => page.evaluate(s => {
    const P = (window as unknown as { Pick: Finder }).Pick;
    const el = s === 'html' ? document.documentElement : (document.querySelector(s) as Element);
    const top = { contentWindow: window } as unknown as HTMLIFrameElement;
    const t = P.buildTarget(el, '', top);
    const r = P.resolveTarget(document, t);
    return { selector: t.selector, text: t.text, same: r.el === el, how: r.how, tag: t.tag };
  }, sel);

  it('selectors match exactly the element, for awkward ids, quotes and repeated tags', async () => {
    for (const [sel, why] of [
      ['[id="a:b"] span', 'an id with a colon'], ['[id="1st"]', 'an id with a leading digit'], ['button', 'a data-testid with a quote'],
      ['li:nth-of-type(2)', 'same-tag siblings'], ['section:nth-of-type(2) p', 'the same text twice'],
    ] as const) {
      const r = await roundTrip(sel);
      expect(r.same, `${why}: ${r.selector} resolves to the element`).toBeTruthy();
      expect(r.how, why).toBe('selector');
    }
  });

  it('a duplicate id is not used as the selector, and the second one is still found', async () => {
    const r = await page.evaluate(() => {
      const P = (window as unknown as { Pick: Finder }).Pick;
      const el = document.querySelectorAll('#dup')[1]!;
      return { selector: P.selectorFor(el), same: document.querySelector(P.selectorFor(el)) === el };
    });
    expect(r.same, r.selector).toBeTruthy();
    expect(r.selector).not.toMatch(/^#dup$/);
  });

  it('the root and body get a selector that parses and matches (no empty selector)', async () => {
    for (const sel of ['html', 'body']) {
      const r = await roundTrip(sel);
      expect(r.selector.length > 0, sel).toBeTruthy();
      expect(r.same, `${sel}: ${r.selector}`).toBeTruthy();
    }
  });

  it('text is trimmed, whitespace-collapsed and cut at 120 characters, the same way on build and resolve', async () => {
    const long = await roundTrip('#long');
    expect(long.text.length).toBe(120);
    expect(long.how).toBe('selector');
    expect((await roundTrip('#uni')).text).toBe('café 日本語');
    const spaces = await roundTrip('#spaces');
    expect(spaces.text).toBe('');
    expect(spaces.same, 'an element with no text resolves by selector alone').toBeTruthy();
  });

  it('resolving: by text when the selector no longer matches, and none when neither does', async () => {
    const r = await page.evaluate(() => {
      const P = (window as unknown as { Pick: Finder }).Pick;
      const base = { tag: 'li', box: { x: 0, y: 0, w: 1, h: 1 }, vw: 1, vh: 1 };
      return {
        moved: P.resolveTarget(document, { ...base, selector: '#gone', text: 'Two' }).how,
        textOnlyIfUnique: P.resolveTarget(document, { ...base, tag: 'p', selector: '#gone', text: 'same text' }).how,
        gone: P.resolveTarget(document, { ...base, selector: '#gone', text: 'Nowhere' }).how,
        badSelector: P.resolveTarget(document, { ...base, selector: '>>>', text: 'Two' }).how,
      };
    });
    expect(r).toEqual({ moved: 'text', textOnlyIfUnique: 'none', gone: 'none', badSelector: 'text' });
  });

  it('preferred: the nearest button, link or label, unless the exact element is asked for', async () => {
    const r = await page.evaluate(() => {
      const P = (window as unknown as { Pick: Finder }).Pick;
      const b = document.querySelector('a b')!, input = document.querySelector('#x')!;
      return { link: P.preferred(b, false).localName, exact: P.preferred(b, true).localName, input: P.preferred(input, false).localName, plain: P.preferred(document.querySelector('#long')!, false).localName };
    });
    expect(r).toEqual({ link: 'a', exact: 'b', input: 'input', plain: 'p' });
  });

  it('an element inside an open shadow root is picked and found again through its host', async () => {
    const r = await page.evaluate(() => {
      const P = (window as unknown as { Pick: Finder }).Pick;
      const root = document.getElementById('host')!.shadowRoot!;
      const el = root.querySelector('.in-shadow')!;
      const top = { contentWindow: window } as unknown as HTMLIFrameElement;
      const t = P.buildTarget(el, '', top);
      const res = P.resolveTarget(document, t);
      return { sel: t.selector, same: res.el === el, how: res.how };
    });
    expect(r.sel, 'the host, then the selector inside its root').toMatch(/^#host >>> /);
    expect({ same: r.same, how: r.how }).toEqual({ same: true, how: 'selector' });
  });

  it('on a page written anew, an element found by its place has to say the same; one found by its own id has not, through shadow roots too', async () => {
    const r = await page.evaluate(() => {
      const P = (window as unknown as { Pick: Finder }).Pick, top = { contentWindow: window } as unknown as HTMLIFrameElement;
      const card = (id?: string) => {
        const e = document.createElement('x-card');
        if (id) e.id = id;
        e.attachShadow({ mode: 'open' }).innerHTML = '<p id="price">9</p>';
        document.body.append(e);
        return e.shadowRoot!.querySelector('p')!;
      };
      const li = document.querySelector('li')!, byPlace = [li, card()], byName = [document.querySelector<HTMLElement>('#uni')!, card('basic')];
      return [byPlace, byName].map(all => all.map(el => {
        const t = P.buildTarget(el, '', top);
        el.textContent = 'other words';
        return [P.resolveTarget(document, t, true).how, P.resolveTarget(document, t).how];
      }));
    });
    expect(r).toEqual([[['none', 'selector'], ['none', 'selector']], [['selector', 'selector'], ['selector', 'selector']]]);
  });

  it('shadow steps ignore separator text inside attributes and keep light-DOM text fallback', async () => {
    const r = await page.evaluate(() => {
      const P = (window as unknown as { Pick: Finder }).Pick;
      const top = { contentWindow: window } as unknown as HTMLIFrameElement;
      const add = (parent: DocumentFragment | HTMLElement, tag: string, id: string, text: string) => {
        const el = document.createElement(tag);
        el.dataset.testid = id;
        el.textContent = text;
        parent.append(el);
        return el;
      };
      const light = add(document.body, 'p', 'light " >>> label', 'unique light label');
      const host = add(document.body, 'div', 'outer >>> host', '');
      const innerHost = add(host.attachShadow({ mode: 'open' }), 'div', 'inner >>> host', '');
      const nested = add(innerHost.attachShadow({ mode: 'open' }), 'p', 'nested >>> label', 'unique nested label');
      const check = (el: Element) => {
        const target = P.buildTarget(el, '', top);
        const match = P.resolveTarget(document, target);
        el.removeAttribute('data-testid');
        const missing = P.resolveTarget(document, target);
        return { matched: match.el === el && match.how === 'selector', missing: missing.how };
      };
      return { light: check(light), nested: check(nested) };
    });
    expect(r).toEqual({ light: { matched: true, missing: 'text' }, nested: { matched: true, missing: 'none' } });
  });

  it('a changed label keeps the pin on its element; a moved element is found by its text; a bad tag is just dangling', async () => {
    const r = await page.evaluate(() => {
      const P = (window as unknown as { Pick: Finder }).Pick;
      const base = { tag: 'p', box: { x: 0, y: 0, w: 1, h: 1 }, vw: 1, vh: 1 };
      const original = document.querySelector<HTMLElement>('#long')!;
      const duplicate = document.createElement('p');
      duplicate.id = 'duplicate-label';
      duplicate.textContent = 'an older label';
      document.body.append(duplicate);
      const target = { ...base, selector: '#long', text: 'an older label' };
      const relabelled = P.resolveTarget(document, target);
      original.textContent = target.text;
      original.style.visibility = 'hidden';
      const hidden = P.resolveTarget(document, target);
      return {
        relabelled: relabelled.how + ':' + relabelled.el?.id,
        hidden: hidden.how + ':' + hidden.el?.id,
        moved: P.resolveTarget(document, { ...target, selector: '#gone' }).el?.id,
        badTag: P.resolveTarget(document, { ...base, tag: '!!', selector: '#gone', text: 'x' }).how,
      };
    });
    expect(r).toEqual({ relabelled: 'selector:long', hidden: 'selector:long', moved: 'duplicate-label', badTag: 'none' });
  });

  /** A picker over the fixture page, with its outline and the picks it made; `move`/`click` dispatch pointer events. */
  const PICKER = `(() => {
    const P = window.Pick;
    const stage = document.createElement('div');
    document.body.append(stage);
    const top = { contentWindow: window };
    const picks = [];
    let misses = 0;
    const picker = P.createPicker({
      into: stage, top, miss: () => misses++, takeFocus() {}, resolve: ts => ts.map(t => P.resolveTarget(document, t)),
      view: () => ({ x: 0, y: 0, k: 1, w: innerWidth, h: innerHeight }),
      post: m => { if (m.op === 'pick') picks.push(m.target.selector); },
    });
    const outline = picker.host.shadowRoot.querySelector('.outline');
    picker.set(true);
    picker.attach({ doc: document, key: '', nearest: n => n?.nodeType === Node.ELEMENT_NODE ? n : null });
    const fire = (el, type, altKey = false) => el.dispatchEvent(new MouseEvent(type, { bubbles: true, composed: true, altKey }));
    return { P, picker, picks, box: outline, get misses() { return misses; }, move: el => fire(el, 'mousemove'), click: (el, alt) => fire(el, 'click', alt), outline: () => outline.style.cssText, done: () => { picker.set(false); stage.remove(); } };
  })()`;

  it('a click without a mapped element reports a miss, and refresh hides a detached outline', async () => {
    const r = await page.evaluate(`(() => {
      const h = ${PICKER};
      const li = document.querySelector('li');
      const outline = h.box;
      h.move(li);
      const shown = !outline.hidden;
      li.remove();
      h.picker.refresh();
      const hidden = outline.hidden;
      h.click(document);
      h.done();
      return { shown, hidden, misses: h.misses, picks: h.picks };
    })()`);
    expect(r).toEqual({ shown: true, hidden: true, misses: 1, picks: [] });
  });

  it('the follow interval repositions the outline after layout changes without pointer movement', async () => {
    await page.evaluate(`(() => {
      const h = ${PICKER};
      window.__follow = h;
      const li = document.querySelector('li');
      h.move(li);
      window.__oldTop = h.box.style.top;
      li.style.transform = 'translateY(80px)';
    })()`);
    try {
      await page.waitForFunction(`(() => {
        const o = window.__follow.box;
        return !o.hidden && Math.abs(parseFloat(o.style.top) - parseFloat(window.__oldTop) - 80) < 1;
      })()`, undefined, { timeout: 3000 });
    } finally {
      await page.evaluate(`window.__follow.done()`);
    }
  });

  it('ArrowUp stops at the root: further presses change nothing, and one ArrowDown goes down one level', async () => {
    const r = await page.evaluate(`(() => {
      const h = ${PICKER};
      const li = document.querySelector('li:nth-of-type(1)');
      h.move(li);
      const at = [];
      let returned = true;
      for (let i = 0; i < 20; i++) { returned = h.picker.key('ArrowUp') && returned; at.push(h.outline()); }
      const pressesAfterRoot = at.slice(-5).every(x => x === at.at(-1));
      h.picker.key('ArrowDown');
      h.click(li); // the same element as the outline started on: the move is kept
      const out = { returned, pressesAfterRoot, picks: h.picks.slice(), sameOutlineAfterDown: h.outline() !== at.at(-1) };
      h.done();
      return out;
    })()`) as { returned: boolean; pressesAfterRoot: boolean; picks: string[]; sameOutlineAfterDown: boolean };
    expect(r.returned, 'ArrowUp reports it acted, even at the root').toBe(true);
    expect(r.pressesAfterRoot, 'the outline does not move once it is on the root').toBe(true);
    expect(r.sameOutlineAfterDown, 'one ArrowDown moves it straight away').toBe(true);
    expect(r.picks, 'one level below html (the root), not back on the li').toEqual(['body']);
  });

  it('ArrowUp climbs out of a shadow root to its host, and a custom button host is picked over its inner content', async () => {
    const r = await page.evaluate(`(() => {
      const h = ${PICKER};
      const host = document.getElementById('host');
      const inner = host.shadowRoot.querySelector('.in-shadow');
      h.move(inner);
      h.picker.key('ArrowUp'); // out of the root: to the host
      h.click(inner);
      const up = h.picks.at(-1);
      host.setAttribute('role', 'button');
      h.picker.set(true);
      const preferred = h.P.preferred(inner, false) === host;
      host.removeAttribute('role');
      h.done();
      return { up, preferred };
    })()`) as { up: string; preferred: boolean };
    expect(r.up).toBe('#host');
    expect(r.preferred).toBe(true);
  });

  it('slotted content picks the rendered control; Alt and arrows move between the content and control', async () => {
    const picks = await page.evaluate(`(() => {
      const h = ${PICKER};
      const outer = document.createElement('div');
      outer.innerHTML = '<span id="slotted">Click here</span>';
      document.body.append(outer);
      outer.attachShadow({ mode: 'open' }).innerHTML = '<button id="control"><slot></slot></button>';
      const el = outer.firstElementChild;
      h.move(el);
      h.click(el);
      h.picker.key('Alt');
      h.click(el, true);
      h.picker.key('ArrowUp');
      h.click(el, true);
      h.picker.key('ArrowDown');
      h.click(el, true);
      h.done();
      return h.picks;
    })()`) as string[];
    expect(picks[0]!).toMatch(/ >>> #control$/);
    expect(picks).toEqual([picks[0], '#slotted', picks[0], '#slotted']);
  });

  it('a click after the hovered element left the page picks what was clicked', async () => {
    const picks = await page.evaluate(`(() => {
      const h = ${PICKER};
      const ul = document.querySelector('ul');
      const stale = document.createElement('li'); stale.id = 'stale'; stale.textContent = 'stale'; ul.append(stale);
      h.move(stale); stale.remove();
      const fresh = document.createElement('li'); fresh.id = 'fresh'; fresh.textContent = 'fresh'; ul.append(fresh);
      h.click(fresh);
      fresh.remove(); h.done();
      return h.picks;
    })()`);
    expect(picks).toEqual(['#fresh']);
  });

  it('same-tag siblings at the top of a shadow root get distinct selectors', async () => {
    const r = await page.evaluate(`(() => {
      const h = document.createElement('div');
      document.body.append(h);
      const root = h.attachShadow({ mode: 'open' });
      root.innerHTML = '<p>same</p><p>same</p><p>same</p>';
      const top = { contentWindow: window };
      const ps = [...root.querySelectorAll('p')];
      const out = ps.map(p => { const t = Pick.buildTarget(p, '', top); return { sel: t.selector, ok: Pick.resolveTarget(document, t).el === p }; });
      h.remove();
      return out;
    })()`) as { sel: string; ok: boolean }[];
    expect(new Set(r.map(x => x.sel)).size, JSON.stringify(r)).toBe(3);
    expect(r.every(x => x.ok), 'each resolves back to its own element').toBeTruthy();
  });

  it('boxOf: a bordered, padded iframe does not shift the box of what is inside it', async () => {
    const r = await page.evaluate(`(async () => {
      const fr = document.createElement('iframe');
      fr.style.cssText = 'position:absolute;left:50px;top:60px;width:200px;height:100px;border:7px solid red;padding:5px;box-sizing:content-box';
      fr.srcdoc = '<body style="margin:0"><div id="in" style="position:absolute;left:10px;top:20px;width:30px;height:15px"></div></body>';
      document.body.append(fr);
      await new Promise(r => fr.addEventListener('load', r, { once: true }));
      const el = fr.contentDocument.getElementById('in');
      const top = { contentWindow: window };
      const box = Pick.boxOf(el, top);
      const real = el.getBoundingClientRect();
      const f = fr.getBoundingClientRect();
      fr.remove();
      return { box, expectedX: Math.round(f.left + 7 + 5 + real.left + scrollX), expectedY: Math.round(f.top + 7 + 5 + real.top + scrollY) };
    })()`) as { box: { x: number; y: number }; expectedX: number; expectedY: number };
    expect({ x: r.box.x, y: r.box.y }).toEqual({ x: r.expectedX, y: r.expectedY });
  });

  it('scrollToCenter scrolls the mirrored page and its scrollers, never the page around it', async () => {
    const r = await page.evaluate(`(async () => {
      const spacer = document.createElement('div'); spacer.style.height = '3000px'; document.body.append(spacer);
      const fr = document.createElement('iframe');
      fr.style.cssText = 'width:300px;height:200px';
      fr.srcdoc = '<body style="margin:0"><div style="height:1500px"></div><div id="box" style="height:150px;overflow:auto"><div style="height:600px"></div><p id="t">target</p></div><div style="height:1500px"></div></body>';
      document.body.append(fr);
      await new Promise(r => fr.addEventListener('load', r, { once: true }));
      window.scrollTo(0, 0);
      const el = fr.contentDocument.getElementById('t');
      Pick.scrollToCenter(el, fr);
      const out = { outer: window.scrollY, inner: fr.contentWindow.scrollY, box: fr.contentDocument.getElementById('box').scrollTop };
      fr.remove(); spacer.remove();
      return out;
    })()`) as { outer: number; inner: number; box: number };
    expect(r.outer, 'the framing page did not move').toBe(0);
    expect(r.inner > 1000, `the mirrored page scrolled (${r.inner})`).toBeTruthy();
    expect(r.box > 400, `the inner scroller scrolled (${r.box})`).toBeTruthy();
  });

  it('focus centers the target rather than its oversized nested iframe, even with smooth scrolling', async () => {
    const r = await page.evaluate(`(async () => {
      const outer = document.createElement('iframe');
      outer.style.cssText = 'width:400px;height:250px;border:0';
      const outerLoad = new Promise(r => outer.addEventListener('load', r, { once: true }));
      outer.srcdoc = '<html style="scroll-behavior:smooth"><body style="margin:0"><div style="height:500px;width:1200px"></div></body>';
      document.body.prepend(outer);
      await outerLoad;
      const inner = outer.contentDocument.createElement('iframe');
      inner.style.cssText = 'display:block;width:1000px;height:1000px;border:8px solid;transform:scale(.8);transform-origin:0 0';
      const innerLoad = new Promise(r => inner.addEventListener('load', r, { once: true }));
      inner.srcdoc = '<html style="scroll-behavior:smooth"><body style="margin:0"><div style="margin:880px 0 0 880px;width:100px;height:100px;overflow:hidden;scroll-behavior:smooth"><div style="height:250px"></div><div id="target" style="width:40px;height:40px">target</div><div style="height:100px"></div></div><div style="height:500px"></div></body>';
      outer.contentDocument.body.append(inner);
      await innerLoad;
      const el = inner.contentDocument.getElementById('target');
      Pick.scrollToCenter(el, outer);
      const rect = Pick.visibleRect(el, outer);
      return rect && [Math.round(rect.x + rect.w / 2), Math.round(rect.y + rect.h / 2)];
    })()`);
    expect(r).toEqual([200, 125]);
  });

  it('scrollToCenter skips unrelated overflow and document scrolling for a fixed subtree', async () => {
    const r = await page.evaluate(`(async () => {
      const fr = document.createElement('iframe');
      fr.style.cssText = 'width:400px;height:250px;border:0';
      fr.srcdoc = '<body style="margin:0"><div style="height:400px"></div>'
        + '<div id="block"><div id="unrelated" style="height:100px;overflow:auto"><div style="height:700px"></div>'
        + '<div style="position:fixed;top:100px;width:120px;height:100px;overflow:auto">'
        + '<div style="height:500px"></div><p id="target">target</p><div style="height:200px"></div></div>'
        + '</div></div><div style="height:1200px"></div></body>';
      document.body.prepend(fr);
      await new Promise(r => fr.addEventListener('load', r, { once: true }));
      const d = fr.contentDocument, win = fr.contentWindow;
      const target = d.getElementById('target'), unrelated = d.getElementById('unrelated');
      win.scrollTo(0, 120);
      unrelated.scrollTop = 60;
      Pick.scrollToCenter(target, fr);
      const out = { viewport: win.scrollY, unrelated: unrelated.scrollTop, inner: target.parentElement.scrollTop };
      d.getElementById('block').style.transform = 'translateX(0)';
      Pick.scrollToCenter(target, fr);
      return { ...out, contained: win.scrollY, unrelatedAfter: unrelated.scrollTop };
    })()`) as { viewport: number; unrelated: number; inner: number; contained: number; unrelatedAfter: number };
    expect(r.viewport, 'a viewport-fixed target cannot move with document scrolling').toBe(120);
    expect(r.unrelated).toBe(60);
    expect(r.inner > 400, 'a scroller inside the fixed subtree still moves the target').toBeTruthy();
    expect(r.contained > 400, 'a transformed containing block moves with document scrolling').toBeTruthy();
    expect(r.unrelatedAfter).toBe(60);
  });

  it('comment mode: typing into a field that has focus does not change it', async () => {
    await page.evaluate(`(() => {
      const h = ${PICKER};
      window.__h = h;
      h.picker.set(false);
      const i = document.getElementById('x'); i.value = ''; i.focus();
      h.picker.set(true);
    })()`);
    await page.keyboard.type('abc');
    const v = await page.evaluate(`(() => { const v = document.getElementById('x').value; window.__h.done(); return v; })()`);
    expect(v).toBe('');
  });

  it('visibleRect: nothing for hidden, closed-details, clipped or scrolled-away elements; the clipped part otherwise', async () => {
    const r = await page.evaluate(`(async () => {
      const top = { contentWindow: window };
      const add = html => { const d = document.createElement('div'); d.innerHTML = html; document.body.prepend(d); return d; };
      add('<p id="none" style="display:none">x</p><details><summary>s</summary><p id="closed">x</p></details>'
        + '<div style="width:100px;height:50px;overflow:hidden"><p id="half" style="margin:0;margin-left:60px;width:100px">half</p><p id="below" style="margin:0;margin-top:200px">gone</p></div>');
      const fr = document.createElement('iframe');
      fr.style.cssText = 'width:200px;height:100px;border:0';
      fr.srcdoc = '<body style="margin:0"><p id="top" style="margin:0">top</p><div style="height:2000px"></div><p id="deep">deep</p></body>';
      document.body.prepend(fr);
      await new Promise(r => fr.addEventListener('load', r, { once: true }));
      const v = id => Pick.visibleRect(document.getElementById(id), top);
      const half = v('half');
      return {
        none: v('none'), closed: v('closed'), below: v('below'),
        halfW: half && Math.round(half.w),
        inFrame: !!Pick.visibleRect(fr.contentDocument.getElementById('top'), top),
        scrolledAway: Pick.visibleRect(fr.contentDocument.getElementById('deep'), top),
      };
    })()`) as Record<string, unknown>;
    expect(r).toEqual({ none: null, closed: null, below: null, halfW: 40, inFrame: true, scrolledAway: null });
  });

  it('a display: contents control keeps its target and uses visible child and text geometry', async () => {
    const r = await page.evaluate(() => {
      const P = (window as unknown as { Pick: Finder }).Pick;
      const parent = document.createElement('div');
      parent.style.cssText = 'position:absolute;left:50px;top:40px;width:100px;height:70px;overflow:hidden';
      parent.innerHTML = '<div id="control" role="button" style="display:contents">Bare text<span id="wrapper" style="display:contents"><span id="child" style="display:block;width:140px;height:20px">Child</span></span><span style="display:none">Hidden</span></div>';
      document.body.append(parent);
      const control = parent.querySelector('#control')!, child = parent.querySelector('#child')!;
      const top = { contentWindow: window } as unknown as HTMLIFrameElement;
      const target = P.buildTarget(control, '', top);
      const region = P.visibleRect(control, top);
      const range = document.createRange();
      range.selectNodeContents(control.firstChild!);
      const text = range.getBoundingClientRect();
      (child as HTMLElement).style.display = 'none';
      const bare = P.visibleRect(control, top);
      parent.style.visibility = 'hidden';
      return {
        sameControl: P.preferred(child, false) === control && P.resolveTarget(document, target).el === control,
        targetWidth: target.box.w, regionWidth: region?.w, textWidth: text.width, bareWidth: bare?.w,
        hidden: P.visibleRect(control, top),
      };
    });
    expect(r.sameControl).toBe(true);
    expect(r.targetWidth).toBe(140);
    expect(r.regionWidth).toBe(100);
    expect(r.bareWidth).toBe(r.textWidth);
    expect(r.hidden).toBe(null);
  });

  it('boxless pins and focus reach a visible descendant of a visibility-hidden box', async () => {
    const r = await page.evaluate(() => {
      const P = (window as unknown as { Pick: Finder }).Pick;
      const scroller = document.createElement('div');
      scroller.style.cssText = 'position:absolute;top:100px;left:20px;width:180px;height:150px;overflow:hidden';
      scroller.innerHTML = '<div style="height:600px"></div><div id="wrapper" style="display:contents">'
        + '<div style="visibility:hidden"><div style="height:90px">Hidden</div><div id="visible" style="visibility:visible;height:20px;width:60px">Visible</div></div>'
        + '</div><div style="height:600px"></div>';
      document.body.append(scroller);
      const top = { contentWindow: window } as unknown as HTMLIFrameElement;
      const wrapper = scroller.querySelector('#wrapper')!, leaf = scroller.querySelector('#visible')!;
      P.scrollToCenter(wrapper, top);
      const visible = P.visibleRect(leaf, top);
      return { visible, wrapper: P.visibleRect(wrapper, top), scroll: scroller.scrollTop };
    });
    expect(r.scroll > 600).toBeTruthy();
    expect(r.visible).toEqual({ x: 20, y: 165, w: 60, h: 20, anchor: { x: 20, y: 165 } });
    expect(r.wrapper).toEqual(r.visible);
  });

  it('focus uses the first rendered fragment of a boxless target and ignores targets with no rendered content', async () => {
    const r = await page.evaluate(() => {
      const P = (window as unknown as { Pick: Finder }).Pick;
      const scroller = document.createElement('div');
      scroller.style.cssText = 'position:absolute;top:100px;left:20px;width:180px;height:150px;overflow:auto';
      scroller.innerHTML = '<div style="height:600px"></div>'
        + '<div id="content" style="display:contents"><span style="display:none">Hidden</span><span style="display:block;height:20px">child</span></div>'
        + '<div style="height:220px"></div><div id="text" style="display:contents">Bare text</div>'
        + '<div id="empty" style="display:contents"><span style="display:none">Hidden</span></div><div style="height:600px"></div>';
      document.body.append(scroller);
      const top = { contentWindow: window } as unknown as HTMLIFrameElement;
      const focus = (id: string) => {
        const el = scroller.querySelector(`#${id}`)!;
        P.scrollToCenter(el, top);
        const rect = P.visibleRect(el, top);
        const box = scroller.getBoundingClientRect();
        return { scroll: scroller.scrollTop, centered: !!rect && Math.abs(rect.y + rect.h / 2 - (box.top + box.height / 2)) <= 1 };
      };
      const child = focus('content');
      const text = focus('text');
      const empty = focus('empty');
      return { child, text, empty };
    });
    expect(r.child.scroll > 400 && r.child.centered).toBeTruthy();
    expect(r.text.scroll > r.child.scroll && r.text.centered).toBeTruthy();
    expect(r.empty).toEqual({ scroll: r.text.scroll, centered: false });
  });

  it('visibleRect clips a slotted element at the scroller in its rendered shadow tree', async () => {
    const r = await page.evaluate(() => {
      const P = (window as unknown as { Pick: Finder }).Pick;
      const host = document.createElement('div');
      host.style.cssText = 'position:absolute;inset:10px auto auto 10px';
      host.innerHTML = '<div style="width:160px;height:20px">slotted</div>';
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = '<div style="width:80px;overflow:hidden"><slot></slot></div>';
      document.body.append(host);
      const el = host.firstElementChild as HTMLElement;
      const top = { contentWindow: window } as unknown as HTMLIFrameElement;
      const partial = P.visibleRect(el, top);
      el.style.marginLeft = '90px';
      const hidden = P.visibleRect(el, top);
      return { width: partial?.w, hidden };
    });
    expect(r).toEqual({ width: 80, hidden: null });
  });

  it('a rotated, wrapped inline link anchors on its first clipped line rather than its union box', async () => {
    const r = await page.evaluate(() => {
      const P = (window as unknown as { Pick: Finder }).Pick;
      const outer = document.createElement('div');
      outer.style.cssText = 'position:absolute;left:260px;top:140px;width:100px;height:180px;overflow:hidden;line-height:24px;font:20px/24px monospace;text-align:right';
      outer.innerHTML = '<a href="#">A long link that wraps across several uneven lines</a>';
      document.body.append(outer);
      const el = outer.firstElementChild!;
      const first = el.getClientRects()[0]!;
      const lines = el.getClientRects().length;
      const shifted = first.left > el.getBoundingClientRect().left + 10;
      outer.style.transformOrigin = '0 0';
      outer.style.transform = 'rotate(30deg)';
      const dx = first.left - 260, dy = first.top - 140;
      const want = [260 + dx * Math.sqrt(3) / 2 - dy / 2, 140 + dx / 2 + dy * Math.sqrt(3) / 2].map(Math.round);
      const top = { contentWindow: window } as unknown as HTMLIFrameElement;
      const v = P.visibleRect(el, top);
      return { lines, shifted, want, anchor: v && [v.anchor.x, v.anchor.y].map(Math.round) };
    });
    expect(r.lines > 1 && r.shifted).toBeTruthy();
    expect(r.anchor).toEqual(r.want);
  });

  it('scaled and rotated ancestors clip in local coordinates and keep the pin on the visible corner', async () => {
    const r = await page.evaluate(() => {
      const P = (window as unknown as { Pick: Finder }).Pick;
      const outer = document.createElement('div');
      outer.style.cssText = 'position:absolute;left:200px;top:200px;transform-origin:0 0';
      outer.innerHTML = '<div style="width:100px;height:60px;border:10px solid;overflow:hidden">'
        + '<div style="width:100px;height:20px;margin-left:70px">target</div></div>';
      document.body.append(outer);
      const el = outer.firstElementChild!.firstElementChild!;
      const top = { contentWindow: window } as unknown as HTMLIFrameElement;
      outer.style.scale = '2';
      const scaled = P.visibleRect(el, top);
      outer.style.scale = 'none';
      outer.style.transform = 'rotate(45deg)';
      const rotated = P.visibleRect(el, top)!;
      (el as HTMLElement).style.marginLeft = '120px';
      const gone = P.visibleRect(el, top);
      (el as HTMLElement).style.marginLeft = '70px';
      outer.style.transform = 'none';
      outer.style.zoom = '1.25';
      (outer.firstElementChild as HTMLElement).style.zoom = '1.6';
      const zoomed = P.visibleRect(el, top);
      return { scaled, zoomed, rotated: [rotated.w, rotated.h, rotated.anchor.x, rotated.anchor.y].map(Math.round), gone };
    });
    expect(r.scaled).toEqual({ x: 360, y: 220, w: 60, h: 40, anchor: { x: 360, y: 220 } });
    expect(r.rotated).toEqual([35, 35, 249, 264]);
    expect(r.gone).toBe(null);
    expect(r.zoomed).toBeTruthy();
    expect([r.zoomed!.w, r.zoomed!.h]).toEqual([60, 40]);
    expect(r.zoomed!.anchor).toEqual({ x: r.zoomed!.x, y: r.zoomed!.y });
  });

  it('individual rotation composes with transforms and unsupported matrices keep finite geometry', async () => {
    const r = await page.evaluate(() => {
      const P = (window as unknown as { Pick: Finder }).Pick;
      const clip = document.createElement('div');
      clip.style.cssText = 'position:absolute;top:200px;left:300px;transform-origin:0 0;width:100px;height:80px;overflow:hidden;border:10px solid';
      clip.innerHTML = '<div style="width:150px;height:30px;margin-left:65px">target</div>';
      document.body.append(clip);
      const target = clip.firstElementChild!;
      const top = { contentWindow: window } as unknown as HTMLIFrameElement;
      const measure = (transform: string, rotate = 'none', perspective = 'none') => {
        Object.assign(clip.style, { transform, rotate, perspective });
        const v = P.visibleRect(target, top);
        return v ? [v.x, v.y, v.w, v.h, v.anchor.x, v.anchor.y] : null;
      };
      return {
        baseline: measure('rotate(45deg) scale(.5, 2)'),
        individual: ['.125turn', '0.7853981634rad', '50grad', 'z 45deg'].map(rotate => measure('scale(.5, 2)', rotate)),
        fallback: [measure('none', 'x 30deg'), measure('none', 'none', '100px'), measure('rotateY(30deg)'), measure('perspective(100px) rotateY(30deg)')],
        singular: measure('scale(0)'),
      };
    });
    expect(r.baseline).toBeTruthy();
    for (const v of r.individual) {
      expect(v).toBeTruthy();
      for (const [axis, value] of v!.entries()) expect(Math.abs(value - r.baseline![axis]!) <= 1).toBeTruthy();
    }
    for (const v of r.fallback) expect(v && v.every(Number.isFinite) && v[2]! > 0 && v[3]! > 0).toBeTruthy();
    expect(r.singular).toBe(null);
  });

  it('scrollToCenter converts scaled and rotated viewport deltas back to local scroll offsets', async () => {
    const r = await page.evaluate(() => {
      const P = (window as unknown as { Pick: Finder }).Pick;
      const outer = document.createElement('div');
      outer.style.cssText = 'position:absolute;top:200px;left:400px;transform-origin:0 0';
      outer.innerHTML = '<div style="width:180px;height:120px;overflow:auto;border:8px solid"><div style="width:900px;height:900px;padding:300px 0 0 400px;box-sizing:border-box"><div style="width:20px;height:20px">target</div></div></div>';
      document.body.append(outer);
      const scroller = outer.firstElementChild as HTMLElement;
      const target = scroller.firstElementChild!.firstElementChild!;
      const top = { contentWindow: window } as unknown as HTMLIFrameElement;
      const positions = [['scale(.5, .75)', '1'], ['rotate(60deg) scale(.5, 1.25)', '1'], ['none', '1.5']].map(([transform, zoom]) => {
        outer.style.transform = transform!;
        outer.style.zoom = zoom!;
        scroller.scrollTo(0, 0);
        P.scrollToCenter(target, top);
        return [scroller.scrollLeft, scroller.scrollTop];
      });
      return { positions, centered: [410 - scroller.clientWidth / 2, 310 - scroller.clientHeight / 2].map(Math.round) };
    });
    for (const position of r.positions) for (const axis of [0, 1]) {
      expect(Math.abs(position[axis]! - r.centered[axis]!) <= 1, `${position} should be near ${r.centered}`).toBeTruthy();
    }
  });

  it('visibleRect skips overflow below a fixed containing block, but clips at and above it', async () => {
    const r = await page.evaluate(() => {
      const P = (window as unknown as { Pick: Finder }).Pick;
      const outer = document.createElement('div');
      outer.style.cssText = 'position:absolute;top:20px;left:20px;width:90px;height:100px;overflow:hidden';
      outer.innerHTML = '<div style="width:100px;height:100px;overflow:hidden"><div style="width:10px;height:10px;overflow:hidden">'
        + '<div style="position:fixed;top:40px;left:80px;width:40px;height:20px"><div style="width:100%;height:100%">fixed</div></div></div></div>';
      document.body.append(outer);
      const block = outer.firstElementChild as HTMLElement;
      const fixed = block.firstElementChild!.firstElementChild!;
      const child = fixed.firstElementChild!;
      const top = { contentWindow: window } as unknown as HTMLIFrameElement;
      const widths = () => [P.visibleRect(fixed, top)?.w, P.visibleRect(child, top)?.w];
      const viewport = widths();
      block.style.transform = 'translateX(0)';
      return { viewport, contained: widths() };
    });
    expect(r).toEqual({ viewport: [40, 40], contained: [10, 10] });
  });

  it('container queries, clip paths and masks alone do not attach fixed targets to an overflow scroller', async () => {
    const r = await page.evaluate(() => {
      const P = (window as unknown as { Pick: Finder }).Pick;
      const scroller = document.createElement('div');
      const base = 'position:absolute;top:100px;left:20px;width:180px;height:80px;overflow:auto;';
      scroller.innerHTML = '<div style="height:800px"></div><div style="position:fixed;top:300px;left:40px;width:30px;height:20px">target</div>';
      document.body.append(scroller);
      const target = scroller.lastElementChild!;
      const top = { contentWindow: window } as unknown as HTMLIFrameElement;
      return ['container-type:size', 'container-type:inline-size', 'clip-path:inset(0)', 'mask-image:linear-gradient(black, black)'].map(style => {
        scroller.style.cssText = base + style;
        scroller.scrollTop = 40;
        const before = target.getBoundingClientRect().top;
        P.scrollToCenter(target, top);
        return [before, target.getBoundingClientRect().top, scroller.scrollTop];
      });
    });
    expect(r).toEqual(Array.from({ length: 4 }, () => [300, 300, 40]));
  });

  it('scrollToCenter scrolls body when body is the scroll container', async () => {
    const r = await page.evaluate(`(async () => {
      const fr = document.createElement('iframe');
      fr.style.cssText = 'width:300px;height:200px';
      fr.srcdoc = '<html style="height:100%;overflow:hidden"><body style="margin:0;height:100%;overflow:auto"><div style="height:3000px"></div><p id="t">t</p></body></html>';
      document.body.append(fr);
      await new Promise(r => fr.addEventListener('load', r, { once: true }));
      Pick.scrollToCenter(fr.contentDocument.getElementById('t'), fr);
      const rect = fr.contentDocument.getElementById('t').getBoundingClientRect();
      return { bodyTop: fr.contentDocument.body.scrollTop, inView: rect.top >= 0 && rect.bottom <= 200 };
    })()`) as { bodyTop: number; inView: boolean };
    expect(r.bodyTop > 2000, `body scrolled (${r.bodyTop})`).toBeTruthy();
    expect(r.inView).toBe(true);
  });

  it('a selector that now matches several elements counts only with its text, and frames: scale and hidden', async () => {
    const r = await page.evaluate(`(async () => {
      const base = { tag: 'li', box: { x: 0, y: 0, w: 1, h: 1 }, vw: 1, vh: 1 };
      const ul = document.querySelector('ul');
      // 'ul > li' was unique once; now it matches three: only the one with the stored text counts.
      const byText = Pick.resolveTarget(document, { ...base, selector: 'ul > li', text: 'Two' });
      const extra = document.createElement('li'); extra.textContent = 'Two'; ul.append(extra);
      const ambiguous = Pick.resolveTarget(document, { ...base, selector: 'ul > li', text: 'Two' }).how;
      extra.remove();
      const frame = async css => {
        const fr = document.createElement('iframe');
        fr.style.cssText = 'position:absolute;left:100px;top:100px;width:200px;height:100px;border:0;transform-origin:0 0;' + css;
        fr.srcdoc = '<body style="margin:0"><div id="in" style="position:absolute;left:40px;top:20px;width:30px;height:10px"></div></body>';
        document.body.append(fr);
        await new Promise(r => fr.addEventListener('load', r, { once: true }));
        return fr;
      };
      const top = { contentWindow: window };
      window.scrollTo(0, 0);
      const scaled = await frame('transform:scale(0.5)');
      const box = Pick.boxOf(scaled.contentDocument.getElementById('in'), top);
      scaled.remove();
      const hiddenFr = await frame('visibility:hidden');
      const hidden = Pick.visibleRect(hiddenFr.contentDocument.getElementById('in'), top);
      hiddenFr.remove();
      return { byText: byText.how + ':' + byText.el.textContent, ambiguous, box, hidden };
    })()`) as { byText: string; ambiguous: string; box: { x: number; y: number; w: number; h: number }; hidden: unknown };
    expect(r.byText).toBe('selector:Two');
    expect(r.ambiguous, 'two candidates with the same text: no guess').toBe('none');
    expect(r.box, 'inner coordinates are scaled with the frame').toEqual({ x: 120, y: 110, w: 15, h: 5 });
    expect(r.hidden, 'a visibility:hidden frame hides what is inside').toBe(null);
  });

  it('Alt updates the outline without pointer movement, and clicks honor their own modifier state', async () => {
    const r = await page.evaluate(`(() => {
      const h = ${PICKER};
      const b = document.querySelector('a b');
      b.style.fontSize = '24px'; b.parentElement.style.padding = '12px';
      h.move(b); // outlines the link (the nearest control)
      const control = h.outline();
      h.picker.key('Alt');
      const exact = h.outline();
      h.click(b, true);
      h.click(b); // Alt was released outside the viewer, so no keyup was received
      h.click(b, true); // Alt was pressed outside the viewer, so no keydown was received
      h.picker.altUp();
      const returned = h.outline() === control;
      h.done();
      return { changed: control !== exact, returned, picks: h.picks };
    })()`) as { changed: boolean; returned: boolean; picks: string[] };
    expect(r.changed, 'the outline moves on Alt down').toBe(true);
    expect(r.returned, 'the outline returns on Alt up').toBe(true);
    expect(r.picks.map(s => s.split(' > ').at(-1))).toEqual(['b', 'a', 'b']);
  });

  it('boxOf: page coordinates including scroll, independent of where the viewport is', async () => {
    const r = await page.evaluate(() => {
      const P = (window as unknown as { Pick: Finder }).Pick;
      document.body.style.height = '3000px';
      const top = { contentWindow: window } as unknown as HTMLIFrameElement;
      const el = document.querySelector('ul')!;
      window.scrollTo(0, 0);
      const before = P.boxOf(el, top);
      window.scrollTo(0, 200);
      const after = P.boxOf(el, top);
      return { before, after };
    });
    expect(r.after, 'scrolling does not move the element in page coordinates').toEqual(r.before);
    expect(r.before.w > 0 && r.before.h > 0).toBeTruthy();
  });
});
