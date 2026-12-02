// Shared menu building blocks. Nothing here knows about Trail Hub data.

const PATHS = {
  graph: '<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="8" r="2.5"/><circle cx="10" cy="18" r="2.5"/><path d="M8.4 6.5l7.1 1.1M6.8 8.4l2.4 7.2M16.6 10l-5 6"/>',
  memory: '<path d="M6 4h12v16l-6-4-6 4z"/>',
  brand: '<path d="M12 3a9 9 0 1 0 0 18c1.7 0 2-1.2 1.4-2.2-.8-1.4 0-2.8 1.6-2.8H18a3 3 0 0 0 3-3c0-5.5-4-10-9-10z"/><path d="M7.5 12h.01M9.5 7.5h.01M15 7.5h.01"/>',
  slides: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M12 16v4M8 20h8"/>',
  tools: '<path d="M14 6a4 4 0 0 0 5 5l-8.5 8.5a2.5 2.5 0 0 1-3.5-3.5L15.5 7.5"/>',
  device: '<rect x="4" y="5" width="16" height="11" rx="2"/><path d="M2 20h20"/>',
  ai: '<path d="M12 3l2 6 6 2-6 2-2 6-2-6-6-2 6-2z"/>',
  team: '<circle cx="9" cy="8" r="3"/><path d="M3 20c0-3.5 2.5-6 6-6s6 2.5 6 6M16 5.5a3 3 0 0 1 0 5M18 14.5c2 .8 3 2.8 3 5.5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  more: '<path d="M5 12h.01M12 12h.01M19 12h.01"/>',
  down: '<path d="M6 9l6 6 6-6"/>',
  search: '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/>',
  tv: '<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M8 3l4 3 4-3"/>',
  link: '<path d="M10 14a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-1 1M14 10a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l1-1"/>',
  play: '<path d="M7 5l12 7-12 7z"/>',
  save: '<path d="M5 12l5 5L20 7"/>',
  edit: '<path d="M4 20l1-4L16 5l3 3L8 19z"/>',
  sync: '<path d="M20 11a8 8 0 0 0-14-4L4 9M4 4v5h5M4 13a8 8 0 0 0 14 4l2-2M20 20v-5h-5"/>',
  export: '<path d="M12 15V4M8 8l4-4 4 4M5 14v6h14v-6"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M15 9V4H4v11h5"/>',
  up: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  lower: '<path d="M12 5v14M6 13l6 6 6-6"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
  pause: '<path d="M9 5v14M15 5v14"/>',
  exit: '<path d="M14 4h5v16h-5M10 8l-4 4 4 4M6 12h9"/>',
  repo: '<path d="M6 4h12v16H8a2 2 0 0 1-2-2zM6 16h12"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
};

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export const icon = (name) =>
  `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${PATHS[name] || ''}</svg>`;

/** Runs something from a menu and reports a failure as a message instead of dropping it. */
export async function runSafely(fn, onError) {
  try {
    await fn();
  } catch (err) {
    onError(err);
  }
}

let open = null;

export function closeMenu({ focus = false } = {}) {
  if (!open) return;
  const { pop, trigger, keep } = open;
  open = null;
  if (keep) pop.hidden = true;
  else pop.remove();
  trigger.setAttribute('aria-expanded', 'false');
  if (focus) trigger.focus();
}

function place(pop, trigger) {
  const r = trigger.getBoundingClientRect();
  const { offsetWidth: w, offsetHeight: h } = pop;
  const left = r.left + w > innerWidth - 8 ? r.right - w : r.left;
  const below = r.bottom + 6;
  const top = below + h > innerHeight - 8 ? r.top - h - 6 : below;
  pop.style.left = `${Math.max(8, left)}px`;
  pop.style.top = `${Math.max(8, top)}px`;
}

function show(pop, trigger, keep) {
  open = { pop, trigger, keep };
  trigger.setAttribute('aria-expanded', 'true');
  place(pop, trigger);
}

/** items: [{ label, icon, hint, dot, current, danger, run }, 'divider', { heading }] */
export function toggleMenu(trigger, items) {
  const same = open?.trigger === trigger;
  closeMenu();
  if (same) return;
  const pop = document.createElement('div');
  pop.className = 'menu-pop';
  pop.setAttribute('role', 'menu');
  for (const item of items) {
    if (item === 'divider' || item.heading) {
      const el = document.createElement('div');
      el.className = item.heading ? 'menu-heading' : 'menu-divider';
      if (item.heading) el.textContent = item.heading;
      else el.setAttribute('role', 'separator');
      pop.append(el);
      continue;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `menu-item${item.danger ? ' danger' : ''}${item.current ? ' current' : ''}`;
    btn.setAttribute('role', 'menuitem');
    if (item.current) btn.setAttribute('aria-current', 'true');
    btn.innerHTML = `${item.dot ? `<i class="project-dot" style="--project-hue:${Number(item.dot.hue)}"></i>` : icon(item.icon)}<span>${esc(item.label)}</span>${item.hint ? `<small>${esc(item.hint)}</small>` : ''}`;
    btn.addEventListener('click', () => {
      closeMenu({ focus: true });
      item.run();
    });
    pop.append(btn);
  }
  document.body.append(pop);
  show(pop, trigger, false);
  pop.querySelector('.menu-item')?.focus();
}

/** Opens a block that already exists in the page, such as a filter panel. */
export function togglePopover(trigger, pop) {
  const same = open?.trigger === trigger;
  closeMenu();
  if (same) return;
  pop.hidden = false;
  show(pop, trigger, true);
}

document.addEventListener('pointerdown', (e) => {
  if (open && !open.pop.contains(e.target) && !open.trigger.contains(e.target)) closeMenu();
});
window.addEventListener('resize', () => closeMenu());
document.addEventListener(
  'keydown',
  (e) => {
    if (!open) return;
    if (e.key === 'Escape') {
      e.stopImmediatePropagation();
      closeMenu({ focus: true });
    } else if (e.key === 'Tab' && !open.keep) {
      closeMenu();
    } else if (!open.keep && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
      e.preventDefault();
      const all = [...open.pop.querySelectorAll('.menu-item')];
      const at = all.indexOf(document.activeElement);
      const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 }[e.key];
      all[(to + all.length) % all.length]?.focus();
    }
  },
  true,
);

/** "Find anything": one searchable list of every page and action. */
export function initPalette({ box, input, list, getItems }) {
  let shown = [];
  let at = 0;
  let back = null;
  const close = () => {
    box.hidden = true;
    back?.focus?.();
  };
  const pick = (item) => {
    close();
    item?.run();
  };
  const mark = () => {
    [...list.children].forEach((el, i) => {
      el.classList.toggle('current', i === at);
      el.setAttribute('aria-selected', String(i === at));
    });
    const el = list.children[at];
    input.setAttribute('aria-activedescendant', shown.length ? el.id : '');
    el?.scrollIntoView({ block: 'nearest' });
  };
  const draw = () => {
    const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
    shown = getItems().filter((i) => words.every((w) => `${i.label} ${i.hint || ''}`.toLowerCase().includes(w)));
    at = 0;
    list.innerHTML = shown.length
      ? shown
          .map((i, n) => `<div class="menu-item${i.danger ? ' danger' : ''}" role="option" id="palette-${n}" data-n="${n}">${icon(i.icon)}<span>${esc(i.label)}</span><small>${esc(i.hint || '')}</small></div>`)
          .join('')
      : '<p class="muted menu-empty">Nothing matches. Try another word.</p>';
    if (shown.length) mark();
  };
  const show = () => {
    closeMenu();
    back = document.activeElement;
    box.hidden = false;
    input.value = '';
    draw();
    input.focus();
  };
  input.addEventListener('input', draw);
  list.addEventListener('click', (e) => {
    const el = e.target.closest('[data-n]');
    if (el) pick(shown[Number(el.dataset.n)]);
  });
  box.addEventListener('pointerdown', (e) => {
    if (e.target === box) close();
  });
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (shown.length) pick(shown[at]);
    } else if (shown.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      at = (at + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length;
      mark();
    } else if (e.key === 'Tab') {
      e.preventDefault();
    }
  });
  return show;
}
