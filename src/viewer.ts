import { h, toast, promptText, modal, confirmDanger } from './ui';
import { autoMasks } from './auto';
import { getDoc, getPdfBlob, putDoc, masksOf, putMask, putMasks, deleteMask, deleteMasks, reviewsOf, saveReview, undoReview, uid, kvGet, kvSet } from './db';
import { openPdf, type PDFDoc } from './pdf';
import { settings, updateSettings } from './settings';
import { buildToc, debugLines, nativeLinks, type PageLink, type TocData } from './toc';
import { GRADES, colorOf, isDue, newCard, previewDue, review, intervalLabel, type GradeValue } from './srs';
import type { Mask, ReviewRecord } from './types';

/*
 * ビューア（仕様 5.2）
 * - 表示はページを縦に並べ、独自の平行移動＋拡大（transform）で動かす。
 *   描画（1本指/ペン）とスクロール・ズーム（2本指）を確実に分けるため、ブラウザ標準のスクロールは使わない。
 * - PDFは画面付近のページだけ描画し、離れたページのキャンバスは解放する（数百ページ対策）。
 */

const PAGE_GAP = 12; // ページ間の余白（content座標px）
const MARGIN = 8;
const MIN_SCALE = 0.5;
const MAX_SCALE = 6;
const MAX_CANVAS_PIXELS = 6_000_000; // iOSのキャンバス上限に余裕を持たせる
const TAP_SLOP = 10; // タップとみなす移動量（画面px）
const MIN_MASK_PX = 14; // これ未満のドラッグはマスクにしない（誤タップ対策 C-11）

type Mode = 'create' | 'study';

interface PageSlot {
  index: number; // 1始まり
  w: number; // PDFポイント
  h: number;
  top: number; // content座標
  height: number; // content座標
  el: HTMLDivElement;
  canvas: HTMLCanvasElement;
  maskLayer: HTMLDivElement;
  renderedScale: number; // 0 = 未描画
  linkLayer: HTMLDivElement;
  links: PageLink[];
  nativeLoaded: boolean;
  task: { cancel(): void } | null;
}

interface Pt {
  x: number;
  y: number;
  type: string;
  startX: number;
  startY: number;
  t0: number;
}

type Gesture =
  | { kind: 'none' }
  | { kind: 'press'; id: number; page: number; nx: number; ny: number; canDraw: boolean }
  | { kind: 'hold'; id: number; page: number; nx: number; ny: number; timer: number }
  | { kind: 'draw'; id: number; page: number; nx: number; ny: number; el: HTMLDivElement }
  | { kind: 'edit'; id: number; mask: Mask; handle: Handle; nx: number; ny: number; orig: Mask }
  | { kind: 'pan'; id: number; lastX: number; lastY: number; tapCandidate: boolean }
  | { kind: 'pinch'; ids: [number, number]; startDist: number; startScale: number; anchorX: number; anchorY: number; lastCx: number; lastCy: number };

type Handle = 'move' | 'nw' | 'ne' | 'sw' | 'se';

export async function mountViewer(root: HTMLElement, docId: string) {
  const doc = await getDoc(docId);
  if (!doc) {
    location.hash = '';
    return () => {};
  }
  const blob = await getPdfBlob(doc.pdfBlobKey);
  if (!blob) {
    toast('PDF本体が見つかりません');
    location.hash = '';
    return () => {};
  }

  let disposed = false;
  let mode: Mode = ((await kvGet<Mode>(`mode:${docId}`)) ?? 'create') as Mode;
  let dueOnly = false;
  let masks: Mask[] = await masksOf(docId);
  const reviews = new Map<string, ReviewRecord>((await reviewsOf(docId)).map((r) => [r.maskId, r]));
  let selectedId: string | null = null;
  let revealedId: string | null = null;
  let lastUndo: { items: { prev: ReviewRecord | null; maskId: string; logId: string }[] } | null = null;
  let curPage = 1;

  await putDoc({ ...doc, lastOpenedAt: Date.now() });

  // ---------- DOM ----------
  const modeBtns = {
    create: h('button', { onclick: () => setMode('create') }, '作成'),
    study: h('button', { onclick: () => setMode('study') }, '学習'),
  };
  const dueBtn = h('button', { class: 'toggle', onclick: () => { dueOnly = !dueOnly; refreshAllMasks(); syncToolbar(); } }, '復習対象のみ');
  const penBtn = h('button', {
    class: 'toggle',
    onclick: async () => { await updateSettings({ penOnly: !settings().penOnly }); syncToolbar(); },
  }, 'ペンのみ');
  const pageInd = h('button', { class: 'page-ind', onclick: jumpToPage }, '');
  const backBtn = h('button', { class: 'back-btn', style: 'display:none', onclick: goBack }, '↩︎ 戻る');
  const tocBtn = h('button', { onclick: openToc }, '目次');
  const autoBtn = h('button', { onclick: openAuto }, '自動');
  const content = h('div', { class: 'content' });
  const viewport = h('div', { class: 'viewport' }, content);
  const panel = h('div', { class: 'panel hidden' });
  const loading = h('div', { class: 'loading' }, '読み込み中…');

  root.replaceChildren(
    h('div', { class: 'viewer' },
      h('header', { class: 'bar' },
        h('button', { class: 'icon', onclick: () => (location.hash = ''), 'aria-label': '本棚へ' }, '‹'),
        h('div', { class: 'title' }, doc.name),
        h('div', { class: 'seg' }, modeBtns.create, modeBtns.study),
        penBtn,
        autoBtn,
        dueBtn,
        backBtn,
        tocBtn,
        pageInd,
      ),
      viewport,
      panel,
      loading,
    ),
  );

  // ---------- PDF ----------
  let pdf: PDFDoc;
  const loadingTask = openPdf(new Uint8Array(await blob.arrayBuffer()));
  try {
    pdf = await loadingTask.promise;
  } catch (e) {
    console.error(e);
    toast('PDFを開けませんでした');
    location.hash = '';
    return () => {};
  }
  if (disposed) return () => {};

  // ページサイズ（初回のみ全ページ取得してキャッシュ）
  let sizes = (await kvGet<[number, number][]>(`sizes:${docId}`)) ?? null;
  if (!sizes || sizes.length !== pdf.numPages) {
    sizes = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const p = await pdf.getPage(i);
      const v = p.getViewport({ scale: 1 });
      sizes.push([v.width, v.height]);
      if (i % 20 === 0) loading.textContent = `読み込み中… ${i}/${pdf.numPages}`;
    }
    await kvSet(`sizes:${docId}`, sizes);
  }
  loading.remove();

  // ---------- レイアウト ----------
  let vw = viewport.clientWidth;
  let vh = viewport.clientHeight;
  let baseW = 0; // scale=1 のときのページ幅（content px）
  let contentH = 0;
  const slots: PageSlot[] = sizes.map(([w, hgt], i) => {
    const canvas = h('canvas', { width: 0, height: 0 });
    const linkLayer = h('div', { class: 'link-layer' });
    const maskLayer = h('div', { class: 'mask-layer' });
    const el = h('div', { class: 'page' }, canvas, linkLayer, maskLayer);
    el.dataset.page = String(i + 1);
    content.append(el);
    return { index: i + 1, w, h: hgt, top: 0, height: 0, el, canvas, maskLayer, linkLayer, links: [], nativeLoaded: false, renderedScale: 0, task: null };
  });

  function layout() {
    vw = viewport.clientWidth;
    vh = viewport.clientHeight;
    baseW = Math.max(200, vw - MARGIN * 2);
    let y = MARGIN;
    for (const s of slots) {
      s.top = y;
      s.height = (baseW * s.h) / s.w;
      s.el.style.cssText = `top:${y}px;left:${MARGIN}px;width:${baseW}px;height:${s.height}px`;
      y += s.height + PAGE_GAP;
    }
    contentH = y - PAGE_GAP + MARGIN;
    content.style.width = `${baseW + MARGIN * 2}px`;
    content.style.height = `${contentH}px`;
  }

  // ---------- 変換（パン・ズーム） ----------
  let scale = 1;
  let tx = 0;
  let ty = 0;
  function clamp() {
    const cw = (baseW + MARGIN * 2) * scale;
    const ch = contentH * scale;
    tx = cw <= vw ? (vw - cw) / 2 : Math.min(0, Math.max(vw - cw, tx));
    ty = ch <= vh ? 0 : Math.min(0, Math.max(vh - ch, ty));
  }
  let rafPending = false;
  function applyTransform() {
    clamp();
    content.style.transform = `translate3d(${tx}px,${ty}px,0) scale(${scale})`;
    if (!rafPending) {
      rafPending = true;
      requestAnimationFrame(() => {
        rafPending = false;
        updateVisible();
      });
    }
  }
  function zoomAt(newScale: number, cx: number, cy: number) {
    newScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, newScale));
    // 画面上の (cx,cy) の下にある content 座標を固定したまま拡大
    const px = (cx - tx) / scale;
    const py = (cy - ty) / scale;
    scale = newScale;
    tx = cx - px * scale;
    ty = cy - py * scale;
    applyTransform();
    scheduleHiRes();
  }

  // 慣性スクロール
  let inertia = 0;
  function startInertia(vx: number, vy: number) {
    cancelAnimationFrame(inertia);
    let last = performance.now();
    const step = (now: number) => {
      const dt = Math.min(32, now - last);
      last = now;
      tx += vx * dt;
      ty += vy * dt;
      const decay = Math.pow(0.995, dt);
      vx *= decay;
      vy *= decay;
      applyTransform();
      if (Math.hypot(vx, vy) > 0.02) inertia = requestAnimationFrame(step);
    };
    inertia = requestAnimationFrame(step);
  }

  // ---------- 遅延描画 ----------
  let renderQueue: PageSlot[] = [];
  let rendering = false;
  let hiResTimer = 0;
  const targetScale = () => {
    // 拡大率は段階的に（再描画の回数を抑える）
    const steps = [1, 1.5, 2, 3, 4, 6];
    return steps.find((s) => s >= scale - 0.05) ?? 6;
  };
  function scheduleHiRes() {
    clearTimeout(hiResTimer);
    hiResTimer = window.setTimeout(updateVisible, 250);
  }
  function visibleRange(extraScreens: number) {
    const top = (-ty - vh * extraScreens) / scale;
    const bottom = (-ty + vh * (1 + extraScreens)) / scale;
    return slots.filter((s) => s.top + s.height >= top && s.top <= bottom);
  }
  function updateVisible() {
    if (disposed) return;
    const near = visibleRange(1);
    const keep = new Set(visibleRange(3));
    // 離れたページは解放
    for (const s of slots) {
      if (!keep.has(s) && s.renderedScale) {
        s.task?.cancel();
        s.task = null;
        s.canvas.width = s.canvas.height = 0;
        s.renderedScale = 0;
      }
    }
    const want = targetScale();
    renderQueue = near.filter((s) => s.renderedScale !== want);
    // 画面中央に近い順
    const mid = (-ty + vh / 2) / scale;
    renderQueue.sort((a, b) => Math.abs(a.top + a.height / 2 - mid) - Math.abs(b.top + b.height / 2 - mid));
    pumpRender();
    // ページ表示
    const cur = slots.find((s) => s.top + s.height >= mid) ?? slots[slots.length - 1];
    curPage = cur.index;
    pageInd.textContent = `${cur.index} / ${slots.length}`;
    savePos();
  }
  async function pumpRender() {
    if (rendering) return;
    rendering = true;
    while (renderQueue.length && !disposed) {
      const s = renderQueue.shift()!;
      const want = targetScale();
      if (s.renderedScale === want) continue;
      try {
        const page = await pdf.getPage(s.index);
        const dpr = window.devicePixelRatio || 1;
        let pxScale = ((baseW * want) / s.w) * dpr;
        const pixels = s.w * s.h * pxScale * pxScale;
        if (pixels > MAX_CANVAS_PIXELS) pxScale *= Math.sqrt(MAX_CANVAS_PIXELS / pixels);
        const viewportPdf = page.getViewport({ scale: pxScale });
        // 新しいキャンバスに描いてから差し替え（描画中のちらつき防止）
        const c = document.createElement('canvas');
        c.width = Math.floor(viewportPdf.width);
        c.height = Math.floor(viewportPdf.height);
        const task = page.render({ canvas: c, viewport: viewportPdf });
        s.task = task;
        await task.promise;
        s.task = null;
        if (disposed) break;
        c.className = s.canvas.className;
        s.canvas.replaceWith(c);
        s.canvas.width = s.canvas.height = 0;
        s.canvas = c;
        s.renderedScale = want;
        if (!s.nativeLoaded) {
          s.nativeLoaded = true;
          nativeLinks(pdf, s.index).then((ls) => addLinks(ls)).catch(() => {});
        }
      } catch (e) {
        if ((e as Error)?.name !== 'RenderingCancelledException') console.error(e);
      }
    }
    rendering = false;
  }

  // 前回位置の保存・復元
  let posTimer = 0;
  function savePos() {
    clearTimeout(posTimer);
    posTimer = window.setTimeout(() => {
      kvSet(`pos:${docId}`, { y: (-ty + 1) / scale / contentH, scale });
    }, 500);
  }

  function jumpToPage() {
    promptText(`ページへ移動（1〜${slots.length}）`, '').then((v) => {
      const n = Number(v);
      if (!n || n < 1 || n > slots.length) return;
      goPage(n);
    });
  }

  // ---------- ページ移動・戻る・目次 ----------
  const history: { ty: number; scale: number; tx: number }[] = [];
  function goPage(n: number) {
    history.push({ ty, scale, tx });
    if (history.length > 30) history.shift();
    backBtn.style.display = '';
    cancelAnimationFrame(inertia);
    ty = -slots[n - 1].top * scale + MARGIN;
    applyTransform();
  }
  function goBack() {
    const p = history.pop();
    if (p) {
      ({ ty, scale, tx } = p);
      applyTransform();
      scheduleHiRes();
    }
    if (!history.length) backBtn.style.display = 'none';
  }
  function addLinks(ls: PageLink[]) {
    for (const l of ls) {
      const s = slots[l.page - 1];
      if (!s || s.links.some((o) => Math.abs(o.x - l.x) < 0.005 && Math.abs(o.y - l.y) < 0.005)) continue;
      s.links.push(l);
      const el = h('div', { class: 'link' });
      placeMask(el, l);
      s.linkLayer.append(el);
    }
  }
  function linkAt(page: number, nx: number, ny: number) {
    const pad = 0.004;
    return slots[page - 1].links.find((l) => nx >= l.x - pad && nx <= l.x + l.w + pad && ny >= l.y - pad && ny <= l.y + l.h + pad) ?? null;
  }
  let tocData: TocData | null = null;
  let tocPromise: Promise<TocData> | null = null;
  function ensureToc() {
    if (!tocPromise) {
      tocPromise = buildToc(pdf, docId).then((t) => {
        tocData = t;
        addLinks(t.links);
        return t;
      });
    }
    return tocPromise;
  }
  async function openToc() {
    const back = h('div', { class: 'toc-back', onpointerdown: (e: Event) => { if (e.target === back) back.remove(); } });
    const list = h('div', { class: 'toc-list' }, h('p', { class: 'note' }, '目次を作成中…（初回のみ時間がかかります）'));
    const box = h('div', { class: 'toc-panel' },
      h('div', { class: 'toc-head' }, h('b', {}, '目次'), h('div', { class: 'spacer' }), h('button', { onclick: () => back.remove() }, '閉じる')),
      list,
    );
    back.append(box);
    document.body.append(back);
    const t = tocData ?? (await ensureToc());
    const mid = (-ty + vh / 2) / scale;
    const curPage = (slots.find((s) => s.top + s.height >= mid) ?? slots[0]).index;
    // 診断：今のページから読み取れた文字を表示（目次がうまく作れないときの確認用）
    const diag = h('button', {
      class: 'toc-diag',
      onclick: async () => {
        const lines = await debugLines(pdf, curPage);
        list.replaceChildren(h('pre', { class: 'diag' }, `${curPage}ページから読み取った文字（${lines.length}行）\n` + lines.slice(0, 40).join('\n')));
      },
    }, '読み取り確認（このページ）');
    if (!t.entries.length) {
      list.replaceChildren(h('p', { class: 'note' }, 'このPDFからは目次を読み取れませんでした。ページ番号ボタンから移動できます。'), diag);
      return;
    }
    let currentEl: HTMLElement | null = null;
    list.replaceChildren(
      ...t.entries.map((e, i) => {
        const next = t.entries.slice(i + 1).find((x) => x.page !== null);
        const el = h('button', {
          class: 'toc-item' + (e.page === null ? ' disabled' : ''),
          style: `padding-left:${12 + e.level * 16}px`,
          disabled: e.page === null,
          onclick: () => { back.remove(); if (e.page) goPage(e.page); },
        }, h('span', {}, e.title), h('span', { class: 'toc-page' }, e.page ? `p.${e.page}` : '—'));
        if (e.page !== null && e.page <= curPage && (!next || next.page! > curPage)) { el.classList.add('current'); currentEl = el; }
        return el;
      }),
    );
    list.append(diag);
    (currentEl as HTMLElement | null)?.scrollIntoView({ block: 'center' });
  }

  // ---------- 座標変換・当たり判定 ----------
  function toContent(clientX: number, clientY: number) {
    const r = viewport.getBoundingClientRect();
    return { x: (clientX - r.left - tx) / scale, y: (clientY - r.top - ty) / scale };
  }
  function pageAt(cx: number, cy: number): PageSlot | null {
    // 二分探索
    let lo = 0, hi = slots.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const s = slots[mid];
      if (cy < s.top) hi = mid - 1;
      else if (cy > s.top + s.height) lo = mid + 1;
      else return cx >= MARGIN && cx <= MARGIN + baseW ? s : null;
    }
    return null;
  }
  function norm(s: PageSlot, cx: number, cy: number) {
    return { nx: (cx - MARGIN) / baseW, ny: (cy - s.top) / s.height };
  }
  function maskAt(page: number, nx: number, ny: number): Mask | null {
    for (let i = masks.length - 1; i >= 0; i--) {
      const m = masks[i];
      if (m.page === page && nx >= m.x && nx <= m.x + m.w && ny >= m.y && ny <= m.y + m.h) return m;
    }
    return null;
  }
  /** 選択中マスクの角ハンドル／本体に当たっているか */
  function handleAt(m: Mask, cx: number, cy: number, pointerType: string): Handle | null {
    const s = slots[m.page - 1];
    const r = (pointerType === 'touch' ? 24 : 14) / scale; // 画面上の半径を content 座標に
    const x0 = MARGIN + m.x * baseW, x1 = MARGIN + (m.x + m.w) * baseW;
    const y0 = s.top + m.y * s.height, y1 = s.top + (m.y + m.h) * s.height;
    const near = (ax: number, ay: number) => Math.hypot(cx - ax, cy - ay) <= r;
    if (near(x0, y0)) return 'nw';
    if (near(x1, y0)) return 'ne';
    if (near(x0, y1)) return 'sw';
    if (near(x1, y1)) return 'se';
    if (cx >= x0 && cx <= x1 && cy >= y0 && cy <= y1) return 'move';
    return null;
  }

  // ---------- マスク描画 ----------
  const maskEls = new Map<string, HTMLDivElement>();
  function maskClass(m: Mask) {
    const r = reviews.get(m.id);
    const cls = ['mask', `c-${colorOf(r)}`];
    if (mode === 'create') cls.push('editing');
    if (m.id === selectedId && mode === 'create') cls.push('selected');
    if (mode === 'study' && revealedId && (m.id === revealedId || (m.group && m.group === masks.find((x) => x.id === revealedId)?.group))) cls.push('revealed');
    if (m.auto) cls.push('auto');
    if (mode === 'study') {
      const target = !r || r.card.state === 0 || isDue(r);
      if ((dueOnly || settings().hideNotDue) && !target) cls.push('dim');
    }
    return cls.join(' ');
  }
  function placeMask(el: HTMLDivElement, m: { x: number; y: number; w: number; h: number }) {
    el.style.left = `${m.x * 100}%`;
    el.style.top = `${m.y * 100}%`;
    el.style.width = `${m.w * 100}%`;
    el.style.height = `${m.h * 100}%`;
  }
  function renderMask(m: Mask) {
    let el = maskEls.get(m.id);
    if (!el) {
      el = h('div', {}, h('i', { class: 'hd nw' }), h('i', { class: 'hd ne' }), h('i', { class: 'hd sw' }), h('i', { class: 'hd se' }));
      maskEls.set(m.id, el);
      slots[m.page - 1].maskLayer.append(el);
    }
    el.className = maskClass(m);
    placeMask(el, m);
  }
  function refreshAllMasks() {
    for (const m of masks) renderMask(m);
  }
  function removeMaskEl(id: string) {
    maskEls.get(id)?.remove();
    maskEls.delete(id);
  }

  // ---------- モード・パネル ----------
  function syncToolbar() {
    modeBtns.create.classList.toggle('on', mode === 'create');
    modeBtns.study.classList.toggle('on', mode === 'study');
    penBtn.style.display = mode === 'create' ? '' : 'none';
    autoBtn.style.display = mode === 'create' ? '' : 'none';
    penBtn.classList.toggle('on', settings().penOnly);
    dueBtn.style.display = mode === 'study' ? '' : 'none';
    dueBtn.classList.toggle('on', dueOnly);
  }
  function setMode(m: Mode) {
    mode = m;
    kvSet(`mode:${docId}`, m);
    document.querySelector('.toast')?.remove();
    selectedId = null;
    revealedId = null;
    hidePanel();
    syncToolbar();
    refreshAllMasks();
  }
  function hidePanel() {
    panel.classList.add('hidden');
    panel.replaceChildren();
  }
  function showSelectPanel() {
    panel.classList.remove('hidden');
    panel.replaceChildren(
      h('span', { class: 'panel-label' }, '選択中：角をドラッグでサイズ変更、中をドラッグで移動'),
      h('div', { class: 'spacer' }),
      h('button', { onclick: () => select(null) }, '選択解除'),
      h('button', { class: 'danger', onclick: () => selectedId && removeMask(selectedId) }, '削除'),
    );
  }
  function select(id: string | null) {
    const prev = selectedId;
    selectedId = id;
    for (const mid of [prev, id]) {
      const m = mid && masks.find((x) => x.id === mid);
      if (m) renderMask(m);
    }
    if (id) showSelectPanel();
    else hidePanel();
  }
  async function removeMask(id: string) {
    const m = masks.find((x) => x.id === id);
    if (!m) return;
    masks = masks.filter((x) => x.id !== id);
    reviews.delete(id);
    removeMaskEl(id);
    select(null);
    await deleteMask(id);
    toast('マスクを削除しました', {
      label: '元に戻す',
      run: async () => {
        // 学習記録は戻らない（未学習として復元）
        masks.push(m);
        await putMask(m);
        renderMask(m);
      },
    });
  }

  function reveal(m: Mask | null) {
    const prev = revealedId;
    revealedId = m?.id ?? null;
    for (const mid of [prev, revealedId]) {
      const x = mid && masks.find((y) => y.id === mid);
      if (x) groupOf(x).forEach(renderMask);
    }
    if (!m) return hidePanel();
    const r = reviews.get(m.id);
    const card = r?.card ?? newCard();
    const now = new Date();
    const due = previewDue(card, now);
    panel.classList.remove('hidden');
    panel.replaceChildren(
      ...GRADES.map((g) =>
        h('button', { class: `grade ${g.key}`, onclick: () => rate(m, g.grade) },
          h('span', { class: 'g-label' }, g.label),
          h('span', { class: 'g-int' }, intervalLabel(due[g.grade], now)),
        ),
      ),
      h('button', { class: 'grade close', onclick: () => reveal(null) }, h('span', { class: 'g-label' }, '閉じる'), h('span', { class: 'g-int' }, '評価しない')),
    );
  }
  /** 改行をまたぐ語句は複数の四角を1組として扱う */
  function groupOf(m: Mask): Mask[] {
    return m.group ? masks.filter((x) => x.group === m.group) : [m];
  }
  async function rate(m: Mask, grade: GradeValue) {
    const now = new Date();
    const items: { prev: ReviewRecord | null; maskId: string; logId: string }[] = [];
    let nextDue = now;
    const group = groupOf(m);
    for (const x of group) {
      const prev = reviews.get(x.id) ?? null;
      const card = prev?.card ?? newCard();
      const res = review(card, grade, now);
      const rec: ReviewRecord = { maskId: x.id, docId, card: res.card };
      const logId = uid();
      const elapsedDays = card.lastReviewAt ? (now.getTime() - card.lastReviewAt.getTime()) / 86400000 : 0;
      reviews.set(x.id, rec);
      await saveReview(rec, { id: logId, maskId: x.id, docId, rating: grade, reviewedAt: now.getTime(), elapsedDays, revlog: res.revlog });
      items.push({ prev, maskId: x.id, logId });
      if (x.id === m.id) nextDue = res.card.dueAt;
    }
    const undo = { items };
    lastUndo = undo;
    const fresh = await getDoc(docId);
    if (fresh) putDoc({ ...fresh, lastStudiedAt: now.getTime() });
    revealedId = null;
    group.forEach(renderMask);
    hidePanel();
    toast(`次回：${intervalLabel(nextDue, now)}後`, {
      label: '取り消し',
      run: async () => {
        if (lastUndo !== undo) return;
        lastUndo = null;
        for (const u of undo.items) {
          await undoReview(u.prev, u.maskId, u.logId);
          if (u.prev) reviews.set(u.maskId, u.prev);
          else reviews.delete(u.maskId);
        }
        group.forEach(renderMask);
      },
    });
  }

  // ---------- 自動マスク ----------
  async function openAuto() {
    const tl = await kvGet<{ name: string; terms: string[] } | null>('terms');
    const autoCount = () => masks.filter((m) => m.auto).length;
    const last = (await kvGet<{ ratio: number; numbers: boolean; scope: string }>('autoOpts')) ?? { ratio: 20, numbers: true, scope: 'page' };
    type R = { scope: 'page' | 'all'; ratio: number; numbers: boolean } | 'delete' | undefined;
    const res = (await modal((close) => {
      const ratio = h('input', { type: 'number', min: '1', max: '100', step: '1', value: String(last.ratio), style: 'width:5em' }) as HTMLInputElement;
      const num = h('input', { type: 'checkbox' }) as HTMLInputElement;
      num.checked = last.numbers;
      const scopePage = h('input', { type: 'radio', name: 'scope' }) as HTMLInputElement;
      const scopeAll = h('input', { type: 'radio', name: 'scope' }) as HTMLInputElement;
      (last.scope === 'all' ? scopeAll : scopePage).checked = true;
      const run = () => {
        const r = Math.min(100, Math.max(1, Number(ratio.value) || 20));
        close({ scope: scopeAll.checked ? 'all' : 'page', ratio: r, numbers: num.checked });
      };
      const n = autoCount();
      return h('div', { class: 'auto-dlg' },
        h('h3', {}, '自動でマスクを作る'),
        h('p', {}, tl ? `語句リスト：${tl.terms.length}語（${tl.name}）` : '語句リストが未読み込みです（設定から読み込めます）。数字だけで作ります。'),
        h('label', {}, scopePage, ` このページ（${curPage}ページ）`),
        h('label', {}, scopeAll, ` 全ページ（${slots.length}ページ）`),
        h('label', {}, '候補のうち ', ratio, ' % をランダムに隠す'),
        h('label', {}, num, ' 数字（年・月・日・%・円など）も候補にする'),
        h('p', {}, '既にあるマスクと重なる所は作りません。'),
        h('div', { class: 'modal-actions' },
          n ? h('button', { class: 'danger', onclick: () => close('delete') }, `自動マスクを全削除（${n}）`) : null,
          h('button', { onclick: () => close(undefined) }, 'キャンセル'),
          h('button', { class: 'primary', onclick: run }, '作成'),
        ),
      );
    })) as R;
    if (!res) return;
    if (res === 'delete') {
      const ids = masks.filter((m) => m.auto).map((m) => m.id);
      if (!(await confirmDanger('自動マスクを全削除', `自動で作った${ids.length}個のマスクを、学習記録ごと削除します。手で作ったマスクは残ります。`))) return;
      await deleteMasks(ids);
      const set = new Set(ids);
      masks = masks.filter((m) => !set.has(m.id));
      ids.forEach((id) => { reviews.delete(id); removeMaskEl(id); });
      select(null);
      toast(`${ids.length}個削除しました`);
      return;
    }
    if (!tl && !res.numbers) return toast('語句リストも数字もないので、候補がありません');
    await kvSet('autoOpts', { ratio: res.ratio, numbers: res.numbers, scope: res.scope });
    const pages = res.scope === 'all' ? slots.map((s) => s.index) : [curPage];
    loading.textContent = '候補を探しています…';
    loading.classList.add('busy');
    root.querySelector('.viewer')?.append(loading);
    try {
      const out = await autoMasks(pdf, docId, {
        pages,
        ratio: res.ratio / 100,
        terms: tl?.terms ?? [],
        useNumbers: res.numbers,
        existing: masks,
        onProgress: (d, t) => { loading.textContent = `候補を探しています… ${d}/${t}ページ`; },
      });
      await putMasks(out.masks);
      masks.push(...out.masks);
      out.masks.forEach(renderMask);
      const made = new Set(out.masks.map((m) => m.group ?? m.id)).size;
      toast(`候補${out.candidates}件から${made}件を隠しました`, {
        label: '元に戻す',
        run: async () => {
          const ids = out.masks.map((m) => m.id);
          await deleteMasks(ids);
          const set = new Set(ids);
          masks = masks.filter((m) => !set.has(m.id));
          ids.forEach(removeMaskEl);
        },
      }, 8000);
    } catch (e) {
      console.error(e);
      toast('自動作成に失敗しました');
    } finally {
      loading.remove();
      loading.classList.remove('busy');
    }
  }

  // ---------- 入力（Pointer Events） ----------
  const pointers = new Map<number, Pt>();
  let g: Gesture = { kind: 'none' };
  let penActiveUntil = 0; // ペン使用中〜直後は指の入力を無視（手のひら対策）
  let lastMoves: { t: number; x: number; y: number }[] = [];

  const touchIds = () => [...pointers.entries()].filter(([, p]) => p.type === 'touch').map(([id]) => id);

  function startPinch() {
    const ids = touchIds().slice(0, 2) as [number, number];
    const a = pointers.get(ids[0])!, b = pointers.get(ids[1])!;
    const r = viewport.getBoundingClientRect();
    const cx = (a.x + b.x) / 2 - r.left, cy = (a.y + b.y) / 2 - r.top;
    g = {
      kind: 'pinch', ids,
      startDist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
      startScale: scale,
      anchorX: (cx - tx) / scale,
      anchorY: (cy - ty) / scale,
      lastCx: cx, lastCy: cy,
    };
  }

  function cancelDraw() {
    if (g.kind === 'hold') clearTimeout(g.timer);
    if (g.kind === 'draw') g.el.remove();
    if (g.kind === 'edit') {
      Object.assign(g.mask, g.orig);
      renderMask(g.mask);
    }
  }

  viewport.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch' && performance.now() < penActiveUntil) return; // 手のひら
    cancelAnimationFrame(inertia);
    viewport.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType, startX: e.clientX, startY: e.clientY, t0: performance.now() });
    if (e.pointerType === 'pen') penActiveUntil = Infinity;

    // 2本目の指 → ピンチ/2本指スクロールへ（描画中なら取り消し）
    if (e.pointerType === 'touch' && touchIds().length >= 2) {
      if (g.kind === 'draw' || g.kind === 'edit' || g.kind === 'hold') cancelDraw();
      if (g.kind !== 'pinch') startPinch();
      return;
    }
    if (g.kind !== 'none') return; // ペン描画中の別入力などは無視

    const c = toContent(e.clientX, e.clientY);
    const s = pageAt(c.x, c.y);
    const canDraw = e.pointerType === 'pen' || e.pointerType === 'mouse' || (e.pointerType === 'touch' && !settings().penOnly);

    if (mode === 'create' && canDraw) {
      // 選択中マスクの操作
      const sel = selectedId ? masks.find((m) => m.id === selectedId) : null;
      if (sel) {
        const hd = handleAt(sel, c.x, c.y, e.pointerType);
        if (hd) {
          const { nx, ny } = norm(slots[sel.page - 1], c.x, c.y);
          g = { kind: 'edit', id: e.pointerId, mask: sel, handle: hd, nx, ny, orig: { ...sel } };
          return;
        }
      }
      if (s) {
        const { nx, ny } = norm(s, c.x, c.y);
        if (e.pointerType === 'touch' && settings().touchDraw === 'longpress') {
          // 指：すぐ動かせばスクロール、少し止めてから動かすと描画
          const id = e.pointerId, page = s.index;
          const timer = window.setTimeout(() => {
            if (g.kind !== 'hold' || g.id !== id) return;
            const el = h('div', { class: 'mask drawing armed' });
            slots[page - 1].maskLayer.append(el);
            placeMask(el, { x: nx, y: ny, w: 0, h: 0 });
            g = { kind: 'draw', id, page, nx, ny, el };
          }, settings().longPressMs);
          g = { kind: 'hold', id, page, nx, ny, timer };
          lastMoves = [{ t: performance.now(), x: e.clientX, y: e.clientY }];
          return;
        }
        g = { kind: 'press', id: e.pointerId, page: s.index, nx, ny, canDraw: true };
        return;
      }
    }
    // パン（学習モード、ペン専用時の指、ページ外）
    g = { kind: 'pan', id: e.pointerId, lastX: e.clientX, lastY: e.clientY, tapCandidate: true };
    lastMoves = [{ t: performance.now(), x: e.clientX, y: e.clientY }];
  });

  viewport.addEventListener('pointermove', (e) => {
    const p = pointers.get(e.pointerId);
    if (!p) return;
    p.x = e.clientX;
    p.y = e.clientY;

    switch (g.kind) {
      case 'pinch': {
        if (!g.ids.includes(e.pointerId)) return;
        const a = pointers.get(g.ids[0]), b = pointers.get(g.ids[1]);
        if (!a || !b) return;
        const r = viewport.getBoundingClientRect();
        const cx = (a.x + b.x) / 2 - r.left, cy = (a.y + b.y) / 2 - r.top;
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, (g.startScale * dist) / g.startDist));
        // 2本指の中点に、開始時の content 点が来るように
        tx = cx - g.anchorX * scale;
        ty = cy - g.anchorY * scale;
        g.lastCx = cx;
        g.lastCy = cy;
        applyTransform();
        return;
      }
      case 'pan': {
        if (e.pointerId !== g.id) return;
        tx += e.clientX - g.lastX;
        ty += e.clientY - g.lastY;
        g.lastX = e.clientX;
        g.lastY = e.clientY;
        if (Math.hypot(e.clientX - p.startX, e.clientY - p.startY) > TAP_SLOP) g.tapCandidate = false;
        const now = performance.now();
        lastMoves.push({ t: now, x: e.clientX, y: e.clientY });
        while (lastMoves.length > 2 && now - lastMoves[0].t > 100) lastMoves.shift();
        applyTransform();
        return;
      }
      case 'hold': {
        if (e.pointerId !== g.id) return;
        if (Math.hypot(e.clientX - p.startX, e.clientY - p.startY) <= TAP_SLOP) return;
        // 止まらずに動いた → スクロール
        clearTimeout(g.timer);
        g = { kind: 'pan', id: g.id, lastX: p.startX, lastY: p.startY, tapCandidate: false };
        tx += e.clientX - g.lastX;
        ty += e.clientY - g.lastY;
        g.lastX = e.clientX;
        g.lastY = e.clientY;
        lastMoves.push({ t: performance.now(), x: e.clientX, y: e.clientY });
        applyTransform();
        return;
      }
      case 'press': {
        if (e.pointerId !== g.id) return;
        if (Math.hypot(e.clientX - p.startX, e.clientY - p.startY) <= (p.type === 'touch' ? TAP_SLOP : 4)) return;
        const el = h('div', { class: 'mask drawing' });
        slots[g.page - 1].maskLayer.append(el);
        g = { kind: 'draw', id: g.id, page: g.page, nx: g.nx, ny: g.ny, el };
        // fallthrough to draw update
        updateDraw(e.clientX, e.clientY);
        return;
      }
      case 'draw':
        if (e.pointerId === g.id) updateDraw(e.clientX, e.clientY);
        return;
      case 'edit': {
        if (e.pointerId !== g.id) return;
        const s = slots[g.mask.page - 1];
        const c = toContent(e.clientX, e.clientY);
        const { nx, ny } = norm(s, c.x, c.y);
        const dx = nx - g.nx, dy = ny - g.ny;
        const o = g.orig;
        const minW = MIN_MASK_PX / scale / baseW, minH = MIN_MASK_PX / scale / s.height;
        let { x, y, w, h: hh } = o;
        if (g.handle === 'move') {
          x = Math.min(1 - w, Math.max(0, o.x + dx));
          y = Math.min(1 - hh, Math.max(0, o.y + dy));
        } else {
          let x0 = o.x, y0 = o.y, x1 = o.x + o.w, y1 = o.y + o.h;
          if (g.handle.includes('w')) x0 = Math.min(x1 - minW, Math.max(0, o.x + dx));
          if (g.handle.includes('e')) x1 = Math.max(x0 + minW, Math.min(1, o.x + o.w + dx));
          if (g.handle.includes('n')) y0 = Math.min(y1 - minH, Math.max(0, o.y + dy));
          if (g.handle.includes('s')) y1 = Math.max(y0 + minH, Math.min(1, o.y + o.h + dy));
          x = x0; y = y0; w = x1 - x0; hh = y1 - y0;
        }
        Object.assign(g.mask, { x, y, w, h: hh });
        placeMask(maskEls.get(g.mask.id)!, g.mask);
        return;
      }
    }
  });

  function drawRect(page: number, ax: number, ay: number, clientX: number, clientY: number) {
    const s = slots[page - 1];
    const c = toContent(clientX, clientY);
    let { nx, ny } = norm(s, c.x, c.y);
    nx = Math.min(1, Math.max(0, nx));
    ny = Math.min(1, Math.max(0, ny));
    return { x: Math.min(ax, nx), y: Math.min(ay, ny), w: Math.abs(nx - ax), h: Math.abs(ny - ay), s };
  }
  function updateDraw(clientX: number, clientY: number) {
    if (g.kind !== 'draw') return;
    placeMask(g.el, drawRect(g.page, g.nx, g.ny, clientX, clientY));
  }

  async function onUp(e: PointerEvent) {
    const p = pointers.get(e.pointerId);
    if (!p) return;
    pointers.delete(e.pointerId);
    if (p.type === 'pen') penActiveUntil = performance.now() + 400;
    const cancelled = e.type === 'pointercancel';

    switch (g.kind) {
      case 'pinch': {
        if (!g.ids.includes(e.pointerId)) return;
        // 1本残ったら、その指でパン継続（学習モード時の自然な操作）
        const rest = touchIds();
        scheduleHiRes();
        if (rest.length >= 2) return startPinch();
        if (rest.length === 1) {
          const q = pointers.get(rest[0])!;
          g = { kind: 'pan', id: rest[0], lastX: q.x, lastY: q.y, tapCandidate: false };
          lastMoves = [];
        } else g = { kind: 'none' };
        return;
      }
      case 'pan': {
        if (e.pointerId !== g.id) return;
        const tap = g.tapCandidate && !cancelled && performance.now() - p.t0 < 500;
        g = { kind: 'none' };
        if (tap) return onTap(e.clientX, e.clientY);
        // 慣性
        if (lastMoves.length >= 2) {
          const a = lastMoves[0], b = lastMoves[lastMoves.length - 1];
          const dt = b.t - a.t;
          if (dt > 0 && performance.now() - b.t < 80) startInertia((b.x - a.x) / dt, (b.y - a.y) / dt);
        }
        return;
      }
      case 'hold': {
        if (e.pointerId !== g.id) return;
        clearTimeout(g.timer);
        g = { kind: 'none' };
        if (!cancelled) onTap(e.clientX, e.clientY);
        return;
      }
      case 'press': {
        if (e.pointerId !== g.id) return;
        g = { kind: 'none' };
        if (!cancelled) onTap(e.clientX, e.clientY);
        return;
      }
      case 'draw': {
        if (e.pointerId !== g.id) return;
        const d = g;
        g = { kind: 'none' };
        d.el.remove();
        if (cancelled) return;
        const r = drawRect(d.page, d.nx, d.ny, e.clientX, e.clientY);
        // 小さすぎるもの（誤タップ）はマスクにしない
        if (r.w * baseW * scale < MIN_MASK_PX || r.h * r.s.height * scale < MIN_MASK_PX) return;
        const m: Mask = { id: uid(), docId, page: d.page, kind: 'rect', x: r.x, y: r.y, w: r.w, h: r.h, createdAt: Date.now() };
        masks.push(m);
        renderMask(m);
        await putMask(m);
        return;
      }
      case 'edit': {
        if (e.pointerId !== g.id) return;
        const m = g.mask;
        if (cancelled) cancelDraw();
        g = { kind: 'none' };
        renderMask(m);
        if (!cancelled) await putMask(m);
        return;
      }
    }
  }
  viewport.addEventListener('pointerup', onUp);
  viewport.addEventListener('pointercancel', onUp);

  function onTap(clientX: number, clientY: number) {
    const c = toContent(clientX, clientY);
    const s = pageAt(c.x, c.y);
    const n = s ? norm(s, c.x, c.y) : null;
    const m = s && n ? maskAt(s.index, n.nx, n.ny) : null;
    // マスク以外の場所でリンク（目次の行など）をタップ → 移動
    const link = !m && s && n ? linkAt(s.index, n.nx, n.ny) : null;
    if (link && !(mode === 'create' && selectedId)) {
      reveal(null);
      goPage(link.target);
      return;
    }
    if (!m && !link && !tocData && s && s.index <= 20) toast('目次を読み込み中です。少し待ってからもう一度タップしてください');
    if (mode === 'create') {
      select(m && m.id !== selectedId ? m.id : m ? selectedId : null);
    } else {
      if (m && m.id !== revealedId) reveal(m);
      else if (!m) reveal(null);
    }
  }

  // マウス・トラックパッド（PCでの確認用）
  viewport.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) {
      const r = viewport.getBoundingClientRect();
      zoomAt(scale * Math.exp(-e.deltaY / 200), e.clientX - r.left, e.clientY - r.top);
    } else {
      tx -= e.deltaX;
      ty -= e.deltaY;
      applyTransform();
    }
  }, { passive: false });
  // Safari のページ拡大ジェスチャを抑止
  const stopGesture = (e: Event) => e.preventDefault();
  document.addEventListener('gesturestart', stopGesture);
  document.addEventListener('gesturechange', stopGesture);
  viewport.addEventListener('contextmenu', stopGesture);

  const onKey = (e: KeyboardEvent) => {
    if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId && mode === 'create') removeMask(selectedId);
    if (e.key === 'Escape') { select(null); reveal(null); }
  };
  document.addEventListener('keydown', onKey);

  const ro = new ResizeObserver(() => {
    // 回転・リサイズ時：表示中の位置を保ったまま再レイアウト
    const ratio = contentH ? (-ty + vh / 2) / scale / contentH : 0;
    layout();
    for (const s of slots) s.renderedScale = s.renderedScale ? -1 : 0;
    ty = -(ratio * contentH * scale - vh / 2);
    applyTransform();
  });

  // ---------- 開始 ----------
  layout();
  for (const m of masks) renderMask(m);
  const pos = await kvGet<{ y: number; scale: number }>(`pos:${docId}`);
  if (pos) {
    scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, pos.scale || 1));
    ty = -pos.y * contentH * scale;
  }
  syncToolbar();
  applyTransform();
  ro.observe(viewport);
  // 目次はバックグラウンドで作っておく（目次ページの行タップ用）
  setTimeout(() => { if (!disposed) ensureToc().catch((e) => console.error(e)); }, 1500);
  if (mode === 'create' && navigator.maxTouchPoints > 0 && settings().touchDraw === 'longpress' && !sessionStorage.getItem('hintShown')) {
    sessionStorage.setItem('hintShown', '1');
    toast('指で描くとき：少し止めてから動かすと四角を描けます（すぐ動かすとスクロール）', undefined, 5000);
  }

  return () => {
    disposed = true;
    ro.disconnect();
    cancelAnimationFrame(inertia);
    document.removeEventListener('gesturestart', stopGesture);
    document.removeEventListener('gesturechange', stopGesture);
    document.removeEventListener('keydown', onKey);
    for (const s of slots) {
      s.task?.cancel();
      s.canvas.width = s.canvas.height = 0;
    }
    loadingTask.destroy();
  };

}
