// The home screen: pages of apps, arranged by each person like on a phone. Swipe between pages; press and hold an
// app to move it or take it off. The arrangement is {pages: [[id, ...], ...], removed: [id, ...], fresh: [id, ...]}
// (see the home_screens table): `fresh` apps arrived since and haven't been opened.
export const PAGE = 20;
const HOLD = 450, HOLD_ARRANGING = 150, SLOP = 8, EDGE = 32, FLIP = 600;

// The kept arrangement, fitted to the apps there are now: gone ones out, new ones in the first free place at the end.
export function layoutOf(home, guis) {
  const known = new Set(guis.map((g) => g.id)), placed = new Set();
  const take = (ids) => (ids ?? []).filter((id) => known.has(id) && !placed.has(id) && placed.add(id));
  const pages = (home?.pages ?? []).map(take).filter((p) => p.length), removed = take(home?.removed);
  const fresh = (home?.fresh ?? []).filter((id) => known.has(id));
  for (const g of [...guis].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))) {
    if (placed.has(g.id)) continue;
    if (!pages.length || pages.at(-1).length >= PAGE) pages.push([]);
    pages.at(-1).push(g.id);
    if (home) fresh.push(g.id);
  }
  return { pages: pages.length ? pages : [[]], removed, fresh };
}

// Pages with the app at that place; a page that gets too full passes its last app on.
function withApp(pages, id, page, at) {
  const next = pages.map((p) => p.filter((x) => x !== id));
  next[page].splice(at, 0, id);
  for (let p = page; next[p]?.length > PAGE; p++) (next[p + 1] ??= []).unshift(next[p].pop());
  return next;
}

// Draws the home screen in `box`. `drawApp(id)` and `about(id)` give an app's icon with its name, and what it is, as HTML.
export function mountHome(box, { layout, page = 0, drawApp, nameOf, about, icon, onSave, onPage, onAll, onRemoved, onDone }) {
  let lay = layout, arranging = false, chosen = null, cols = 4, held = null, drag = null, touch = false, justLifted = false;
  box.classList.add('home');
  box.innerHTML = `
    <div class="home-pages"><div class="home-track"></div></div>
    <div class="home-foot">
      <div class="home-dots"></div>
      <div class="home-buttons"><button data-do="all">${icon('search')} All apps</button><button data-do="arrange">${icon('move')} Rearrange</button></div>
      <div class="home-about" hidden><div></div><button class="primary" data-do="done">Done</button></div>
    </div>`;
  const view = box.querySelector('.home-pages'), track = box.querySelector('.home-track'), dots = box.querySelector('.home-dots'), info = box.querySelector('.home-about');
  const cells = new Map();
  for (const id of lay.pages.flat()) {
    const el = document.createElement('div');
    el.className = 'home-app';
    el.dataset.id = id;
    el.innerHTML = `${drawApp(id)}<button class="home-x" hidden></button>`;
    el.lastChild.setAttribute('aria-label', `Remove ${nameOf(id)} from Home Screen`);
    el.lastChild.innerHTML = icon('minus');
    cells.set(id, el);
    track.append(el);
  }

  const drawDots = () => {
    const n = lay.pages.length;
    dots.innerHTML = n < 2 ? '' : `<button class="home-turn" data-page="${page - 1}" aria-label="Previous page" ${page ? '' : 'disabled'}>${icon('chevron-left')}</button>
      ${lay.pages.map((_, i) => `<button class="home-dot" data-page="${i}" aria-label="Page ${i + 1} of ${n}" ${i === page ? 'aria-current="true"' : ''}></button>`).join('')}
      <button class="home-turn" data-page="${page + 1}" aria-label="Next page" ${page < n - 1 ? '' : 'disabled'}>${icon('chevron-right')}</button>`;
  };
  // Everything sits in one wide track, each app at its place, so moving one slides the others aside.
  const place = () => {
    cols = view.clientWidth >= 600 ? 5 : 4;
    track.style.setProperty('--cols', cols);
    track.style.setProperty('--rows', Math.ceil(PAGE / cols));
    while (track.querySelectorAll('.home-page').length < lay.pages.length) track.prepend(Object.assign(document.createElement('div'), { className: 'home-page' }));
    while (track.querySelectorAll('.home-page').length > lay.pages.length) track.firstChild.remove();
    page = Math.min(page, lay.pages.length - 1);
    lay.pages.forEach((ids, p) => ids.forEach((id, i) => {
      const s = cells.get(id).style;
      s.setProperty('--p', p); s.setProperty('--c', i % cols); s.setProperty('--r', Math.floor(i / cols));
    }));
    drawDots();
  };
  const turnTo = (p, behavior = 'smooth') => view.scrollTo({ left: p * view.clientWidth, behavior });
  const inOrder = () => { const focused = document.activeElement; track.append(...lay.pages.flat().map((id) => cells.get(id))); if (track.contains(focused)) focused.focus({ preventScroll: true }); };
  const keep = () => { lay = { ...lay, pages: lay.pages.filter((p) => p.length) }; if (!lay.pages.length) lay.pages = [[]]; inOrder(); place(); onSave(lay); };

  const choose = (id) => {
    chosen = id;
    for (const [x, el] of cells) el.classList.toggle('chosen', x === id);
    info.firstChild.innerHTML = id ? about(id) : '<span class="muted">Drag apps to move them. Tap one to see what it is.</span>';
  };
  const arrange = (on, id = null) => {
    arranging = on;
    box.classList.toggle('arranging', on);
    info.hidden = !on;
    box.querySelector('.home-buttons').hidden = on;
    for (const el of cells.values()) el.lastChild.hidden = !on;
    choose(id);
    if (!on) onDone();
  };

  // ---------- moving ----------
  const lift = () => {
    const { el, x, y } = held, at = el.getBoundingClientRect(), id = el.dataset.id;
    held = null; justLifted = true;
    if (!arranging) arrange(true, id); else choose(id);
    drag = { id, el, x, y, dx: x - at.left, dy: y - at.top, page };
    el.classList.add('lifted');
    navigator.vibrate?.(10);
    follow();
  };
  const follow = () => {
    const r = view.getBoundingClientRect(), { el, x, y } = drag;
    el.style.left = `${view.scrollLeft + x - r.left - drag.dx}px`;
    el.style.top = `${view.scrollTop + y - r.top - drag.dy}px`;
  };
  const drop = () => {
    clearTimeout(drag.flip);
    drag.el.classList.remove('lifted');
    drag.el.style.left = drag.el.style.top = '';
    const moved = drag.moved;
    drag = null;
    if (moved) keep(); else place();
  };
  const flip = (by) => {
    drag.flip = null;
    const to = drag.page + by;
    if (to < 0 || (to === lay.pages.length && lay.pages.at(-1).every((id) => id === drag.id))) return;
    if (to === lay.pages.length) { lay.pages = [...lay.pages, []]; place(); }
    drag.page = to;
    turnTo(to);
    drag.settling = true; // places are worked out again once the page has turned
    setTimeout(() => { if (drag) { drag.settling = false; aim(); } }, 350);
  };
  const aim = () => {
    const r = view.getBoundingClientRect(), { x, y, id } = drag, side = x < r.left + EDGE ? -1 : x > r.right - EDGE ? 1 : 0;
    if (side !== drag.side) { clearTimeout(drag.flip); drag.flip = null; drag.side = side; }
    if (side && !drag.flip && !drag.settling) drag.flip = setTimeout(() => flip(side), FLIP);
    if (side || drag.settling) return;
    const others = lay.pages[drag.page].filter((one) => one !== id), row = track.querySelector('.home-app').offsetHeight;
    const c = Math.min(cols - 1, Math.max(0, Math.floor(((x - r.left) / r.width) * cols))), l = Math.max(0, Math.floor((y - r.top + view.scrollTop) / row));
    const to = Math.min(l * cols + c, others.length);
    if (lay.pages[drag.page][to] === id) return;
    lay = { ...lay, pages: withApp(lay.pages, id, drag.page, to) };
    drag.moved = true;
    place();
  };
  const down = (e) => {
    touch = e.pointerType !== 'mouse';
    justLifted = false;
    const el = e.target.closest('.home-app');
    if (!el || e.button || !e.isPrimary || drag || e.target.closest('.home-x')) return;
    held = { el, x: e.clientX, y: e.clientY, timer: setTimeout(lift, arranging ? HOLD_ARRANGING : HOLD) };
  };
  const move = (e) => {
    if (drag && e.isPrimary) { drag.x = e.clientX; drag.y = e.clientY; follow(); aim(); }
    else if (held && Math.hypot(e.clientX - held.x, e.clientY - held.y) > SLOP) {
      clearTimeout(held.timer);
      if (arranging && !touch) lift(); else held = null;
    }
  };
  const up = () => { if (held) { clearTimeout(held.timer); held = null; } if (drag) drop(); };
  const key = (e) => {
    if (e.key === 'Escape' && arranging) { up(); arrange(false); }
    const id = arranging && !drag && document.activeElement?.closest?.('.home-app')?.dataset.id, by = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -cols, ArrowDown: cols }[e.key];
    if (!id || !by) return;
    e.preventDefault();
    let p = lay.pages.findIndex((ids) => ids.includes(id)), to = lay.pages[p].indexOf(id) + by;
    if (to < 0) { if (!p) return; p -= 1; to = lay.pages[p].length; } else if (to >= lay.pages[p].length) { if (p === lay.pages.length - 1) return; p += 1; to = 0; }
    lay = { ...lay, pages: withApp(lay.pages, id, p, Math.min(to, PAGE - 1)) };
    keep();
    turnTo(lay.pages.findIndex((ids) => ids.includes(id)));
  };

  view.addEventListener('pointerdown', down);
  addEventListener('pointermove', move);
  addEventListener('pointerup', up);
  addEventListener('pointercancel', up);
  addEventListener('keydown', key);
  view.addEventListener('touchmove', (e) => { if (drag) e.preventDefault(); }, { passive: false }); // moving an app, not the page
  view.addEventListener('dragstart', (e) => e.preventDefault());
  view.addEventListener('contextmenu', (e) => { if (touch) e.preventDefault(); });
  view.addEventListener('scroll', () => {
    if (drag) follow();
    const now = Math.round(view.scrollLeft / view.clientWidth);
    if (now !== page && now < lay.pages.length) { page = now; drawDots(); onPage(page); }
  });
  view.addEventListener('click', (e) => {
    const el = e.target.closest('.home-app');
    if (!arranging && !justLifted) return;
    e.preventDefault();
    if (!el) { if (arranging) choose(null); return; }
    const id = el.dataset.id;
    if (!e.target.closest('.home-x')) return choose(id);
    el.remove();
    cells.delete(id);
    lay = { pages: lay.pages.map((p) => p.filter((x) => x !== id)), removed: [...lay.removed, id], fresh: lay.fresh.filter((x) => x !== id) };
    if (chosen === id) choose(null);
    keep();
    onRemoved(id);
  });
  box.querySelector('.home-foot').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b?.dataset.page) turnTo(Number(b.dataset.page));
    if (b?.dataset.do === 'all') onAll();
    if (b?.dataset.do === 'arrange') arrange(true);
    if (b?.dataset.do === 'done') arrange(false);
  });
  const sized = new ResizeObserver(() => { const at = page; place(); turnTo(at, 'instant'); });
  place();
  turnTo(page, 'instant');
  sized.observe(view);
  return {
    get arranging() { return arranging; },
    destroy() {
      if (held) clearTimeout(held.timer);
      if (drag) clearTimeout(drag.flip);
      held = drag = null;
      sized.disconnect();
      removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up); removeEventListener('keydown', key);
    },
  };
}
