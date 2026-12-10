// 小さなDOMヘルパーとダイアログ（ネイティブ alert/confirm は使わない）

type Attrs = Record<string, unknown> & { class?: string; style?: string };
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  ...children: (Node | string | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') {
      el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
    } else if (k === 'class') el.className = String(v);
    else if (k === 'style') el.setAttribute('style', String(v));
    else if (k in el && typeof v !== 'string') (el as unknown as Record<string, unknown>)[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

let toastTimer = 0;
export function toast(msg: string, action?: { label: string; run: () => void }, ms = 3500) {
  document.querySelector('.toast')?.remove();
  const el = h('div', { class: 'toast' }, h('span', {}, msg));
  if (action) {
    el.append(
      h('button', {
        class: 'toast-btn',
        onclick: () => {
          el.remove();
          action.run();
        },
      }, action.label),
    );
  }
  document.body.append(el);
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.remove(), ms);
}

export function modal(build: (close: (v: unknown) => void) => HTMLElement): Promise<unknown> {
  return new Promise((resolve) => {
    const back = h('div', { class: 'modal-back' });
    const close = (v: unknown) => {
      back.remove();
      resolve(v);
    };
    const box = build(close);
    box.classList.add('modal');
    back.append(box);
    back.addEventListener('pointerdown', (e) => {
      if (e.target === back) close(undefined);
    });
    document.body.append(back);
    (box.querySelector('input,button.primary') as HTMLElement | null)?.focus();
  });
}

/** 選択肢ダイアログ。キャンセル時は undefined */
export function choose<T extends string>(
  title: string,
  message: string,
  options: { value: T; label: string; kind?: 'primary' | 'danger' }[],
): Promise<T | undefined> {
  return modal((close) =>
    h('div', {},
      h('h3', {}, title),
      message ? h('p', {}, message) : null,
      h('div', { class: 'modal-actions' },
        h('button', { onclick: () => close(undefined) }, 'キャンセル'),
        ...options.map((o) => h('button', { class: o.kind ?? '', onclick: () => close(o.value) }, o.label)),
      ),
    ),
  ) as Promise<T | undefined>;
}

export async function confirmDanger(title: string, message: string, okLabel = '削除') {
  return (await choose(title, message, [{ value: 'ok', label: okLabel, kind: 'danger' }])) === 'ok';
}

export function promptText(title: string, initial = '', placeholder = ''): Promise<string | undefined> {
  return modal((close) => {
    const input = h('input', { type: 'text', value: initial, placeholder });
    const ok = () => close(input.value.trim() || undefined);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') ok();
    });
    return h('form', { onsubmit: (e: Event) => { e.preventDefault(); ok(); } },
      h('h3', {}, title),
      input,
      h('div', { class: 'modal-actions' },
        h('button', { type: 'button', onclick: () => close(undefined) }, 'キャンセル'),
        h('button', { type: 'submit', class: 'primary' }, 'OK'),
      ),
    );
  }) as Promise<string | undefined>;
}

export function pickFile(accept: string, multiple = false): Promise<File[]> {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept, multiple, style: 'display:none' });
    input.addEventListener('change', () => {
      resolve([...(input.files ?? [])]);
      input.remove();
    });
    document.body.append(input);
    input.click();
  });
}

export const fmtDate = (t: number | null | undefined) => {
  if (!t) return '—';
  const d = new Date(t);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
};
