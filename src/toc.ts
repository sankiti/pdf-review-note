import type { PDFDoc } from './pdf';
import { kvGet, kvSet } from './db';

/*
 * 目次（ジャンプ先一覧）を作る。
 * 1. PDFにしおり（アウトライン）があればそれを使う。
 * 2. なければ、先頭ページから「１－２ 事業年度 ……… ４」形式の行を読み取り、
 *    本文中で同じ見出しが出てくるPDFページを探して対応づける。
 */
export interface TocEntry {
  title: string;
  page: number | null; // PDFのページ番号（1始まり）。見つからなければ null
  level: number;
}
/** ページ上のタップ領域（正規化座標）→ 移動先ページ */
export interface PageLink {
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
  target: number;
}
export interface TocData {
  entries: TocEntry[];
  links: PageLink[]; // 目次ページの各行
}
interface Line {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

const z2h = (s: string) =>
  s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[－ー―‐−—–ｰ\u0335\u0336\u2500\u2501]/g, '-')
    .replace(/[‥⋯∙•・．…·]/g, '·')
    .replace(/(\d)\s*-\s*(\d)/g, '$1-$2')
    .replace(/\s+/g, ' ')
    .trim();
type VP = { convertToViewportPoint(x: number, y: number): number[] };
/** PDF座標の矩形を画面座標の [x0,y0,x1,y1] に（回転も考慮） */
function toViewRect(vp: VP, r: number[]) {
  const a = vp.convertToViewportPoint(r[0], r[1]);
  const b = vp.convertToViewportPoint(r[2], r[3]);
  return [a[0], a[1], b[0], b[1]];
}
const compact = (s: string) => z2h(s).replace(/\s/g, '');

/** ページの文字を行ごとにまとめる（位置は正規化座標） */
async function pageLines(pdf: PDFDoc, n: number): Promise<Line[]> {
  const page = await pdf.getPage(n);
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const rows: { y: number; x: number; x2: number; s: string; r: number[] }[] = [];
  for (const it of tc.items) {
    if (!('str' in it) || !it.str.trim()) continue;
    const [x, y] = [it.transform[4], it.transform[5]];
    const hh = it.height || Math.abs(it.transform[3]);
    const r = toViewRect(vp, [x, y, x + it.width, y + hh]);
    rows.push({ y: Math.round(y), x, x2: x + it.width, s: it.str, r: [Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])] });
  }
  rows.sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: Line[] = [];
  let curY = NaN;
  let cur: typeof rows = [];
  const flush = () => {
    if (cur.length) {
      cur.sort((a, b) => a.x - b.x);
      const x0 = Math.min(...cur.map((c) => c.r[0])), y0 = Math.min(...cur.map((c) => c.r[1]));
      const x1 = Math.max(...cur.map((c) => c.r[2])), y1 = Math.max(...cur.map((c) => c.r[3]));
      const x = Math.max(0, x0 / vp.width), y = Math.max(0, y0 / vp.height);
      // 離れた文字のあいだには空白を入れる（2段組の区切りを残すため）
      const text = cur.map((r, i) => (i > 0 && r.x - cur[i - 1].x2 > 2 ? ' ' : '') + r.s).join('');
      lines.push({ text, x, y, w: Math.min(1 - x, (x1 - x0) / vp.width), h: Math.min(1 - y, (y1 - y0) / vp.height) });
    }
    cur = [];
  };
  for (const r of rows) {
    if (Number.isNaN(curY) || Math.abs(r.y - curY) > 3) {
      flush();
      curY = r.y;
    }
    cur.push(r);
  }
  flush();
  // 同じ高さに2項目並ぶ（2段組の目次）場合は、2つ目の「1-2」から先を別の行に分ける
  const out: Line[] = [];
  for (const l of lines) {
    const t = z2h(l.text);
    const ms = [...t.matchAll(/(?:^|\s)(\d+-\d+)\s*\S/g)];
    if (ms.length < 2 || !TOC_LINE_G.test(t)) { out.push(l); continue; }
    // 文字位置の比率で横幅を按分（近似）
    const starts = ms.map((m) => (m.index ?? 0) + (m[0].startsWith(' ') ? 1 : 0));
    starts.forEach((st, i) => {
      const en = i + 1 < starts.length ? starts[i + 1] : t.length;
      out.push({ text: t.slice(st, en).trim(), x: l.x + (l.w * st) / t.length, y: l.y, w: (l.w * (en - st)) / t.length, h: l.h });
    });
  }
  return out;
}

const TOC_LINE = /^(\d+-\d+)\s*(.+?)[\s·\.]{2,}(\d+)$/;
const TOC_LINE_G = /(\d+-\d+)\s*(.+?)[\s·\.]{2,}(\d+)\s+\d+-\d+/;

/** 診断用：ページから読み取った行（正規化後） */
export async function debugLines(pdf: PDFDoc, n: number) {
  return (await pageLines(pdf, n)).map((l) => z2h(l.text));
}

async function fromOutline(pdf: PDFDoc): Promise<TocEntry[] | null> {
  const outline = await pdf.getOutline();
  if (!outline?.length) return null;
  const out: TocEntry[] = [];
  const walk = async (items: typeof outline, level: number) => {
    for (const it of items) {
      let page: number | null = null;
      try {
        const dest = typeof it.dest === 'string' ? await pdf.getDestination(it.dest) : it.dest;
        if (dest?.[0]) page = (await pdf.getPageIndex(dest[0] as never)) + 1;
      } catch {
        page = null;
      }
      out.push({ title: it.title, page, level });
      if (it.items?.length) await walk(it.items, level + 1);
    }
  };
  await walk(outline, 0);
  return out;
}

/**
 * 目次の印刷ページ番号 → PDFのページ番号 を決める。
 * 1) PDFにページラベル（印刷ページ番号）があればそれを使う
 * 2) なければ、見出し（行頭が「1-2 事業年度」）があるページを、印刷ページ＋ずれの付近から探す。
 *    テーマ扉のような「見出しが3つ以上並ぶページ」は見出しページとみなさない。
 */
async function resolvePages(
  pdf: PDFDoc,
  entries: { code: string; title: string; printed: number }[],
  lastToc: number,
  onProgress?: (msg: string) => void,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const labels = await pdf.getPageLabels().catch(() => null);
  if (labels?.length) {
    const byLabel = new Map<string, number>();
    labels.forEach((l, i) => {
      const k = z2h(l ?? '').replace(/[^0-9]/g, '');
      if (k && !byLabel.has(k) && i + 1 > lastToc) byLabel.set(k, i + 1);
    });
    for (const e of entries) {
      const p = byLabel.get(String(e.printed));
      if (p) out.set(e.code, p);
    }
    if (out.size >= entries.length * 0.8) return out;
    out.clear();
  }

  const cache = new Map<number, string[]>();
  const codesRe = /^(\d+-\d+)/;
  const lineOf = async (n: number) => {
    if (!cache.has(n)) cache.set(n, (await pageLines(pdf, n)).map((l) => compact(l.text)));
    return cache.get(n)!;
  };
  const isHeadingPage = async (n: number, e: { code: string; title: string }) => {
    if (n < 1 || n > pdf.numPages) return false;
    const lines = await lineOf(n);
    const code = compact(e.code);
    const tp = compact(e.title).slice(0, 3);
    // 見出しの番号と題名が同じ行、または番号の行の前後に題名の行がある
    const ok = lines.some((l, i) => l.startsWith(code + tp) || (l.startsWith(code) && (lines[i + 1]?.startsWith(tp) || lines[i - 1]?.startsWith(tp) || l.includes(tp))));
    if (!ok) return false;
    const codes = new Set(lines.map((l) => l.match(codesRe)?.[1]).filter(Boolean));
    return codes.size < 3;
  };
  // ずれ（PDFページ − 印刷ページ）を最初の数項目から求める
  let offset: number | null = null;
  for (const e of entries.slice(0, 5)) {
    for (let n = lastToc + 1; n <= Math.min(pdf.numPages, lastToc + e.printed + 40); n++) {
      if (await isHeadingPage(n, e)) { offset = n - e.printed; break; }
    }
    if (offset !== null) break;
  }
  // 見出しで見つからなければ、ページ下の「－1－」のような印刷ページ番号から求める
  if (offset === null) {
    for (let n = lastToc + 1; n <= Math.min(pdf.numPages, lastToc + 60) && offset === null; n++) {
      for (const l of await lineOf(n)) {
        const m = l.match(/(?:^|[^\d])-(\d+)-(?:[^\d]|$)/);
        if (m) { offset = n - Number(m[1]); break; }
      }
    }
  }
  if (offset === null) return out;
  let i = 0;
  for (const e of entries) {
    if (++i % 10 === 0) onProgress?.(`目次を作成中… ${i}/${entries.length}`);
    const guess: number = e.printed + (offset as number);
    let hit: number | null = null;
    for (const d of [0, 1, -1, 2, -2, 3, -3]) {
      if (await isHeadingPage(guess + d, e)) { hit = guess + d; break; }
    }
    if (hit !== null) offset = hit - e.printed; // 途中でずれが変わる場合に追従
    out.set(e.code, hit ?? guess);
  }
  return out;
}

async function fromText(pdf: PDFDoc, onProgress?: (msg: string) => void): Promise<TocData> {
  // 目次は先頭付近にある前提（最大20ページ）
  const head = Math.min(pdf.numPages, 20);
  const entries: { code: string; title: string; printed: number; tocPage: number; line: Line }[] = [];
  for (let n = 1; n <= head; n++) {
    const lines = await pageLines(pdf, n);
    for (let i = 0; i < lines.length; i++) {
      let line = lines[i];
      let t = z2h(line.text);
      // 「6-7 有価証券の…」と「…… 62」が別の行として読まれる場合は1行にまとめる
      for (let k = 0; k < 2 && /^\d+-\d+\s*\S/.test(t) && !TOC_LINE.test(t) && lines[i + 1]; k++) {
        const next = lines[i + 1];
        const nt = z2h(next.text);
        if (/^[\s·\.]*\d+$/.test(nt) || /^[\s·\.]{2,}[\s·\.\d]*$/.test(nt)) {
          const x0 = Math.min(line.x, next.x), y0 = Math.min(line.y, next.y);
          const x1 = Math.max(line.x + line.w, next.x + next.w), y1 = Math.max(line.y + line.h, next.y + next.h);
          line = { text: `${t} ${nt}`, x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
          t = z2h(line.text);
          i++;
        } else break;
      }
      const m = t.match(TOC_LINE);
      if (m) entries.push({ code: m[1], title: m[2].trim(), printed: Number(m[3]), tocPage: n, line });
    }
  }
  if (!entries.length) return { entries: [], links: [] };
  // 2段組の目次は左の段→右の段の順に並べる
  entries.sort((a, b) => a.tocPage - b.tocPage || Number(a.line.x >= 0.45) - Number(b.line.x >= 0.45) || a.line.y - b.line.y);
  const lastToc = Math.max(...entries.map((e) => e.tocPage));

  const pageOf = await resolvePages(pdf, entries, lastToc, onProgress);
  const out: TocData = { entries: [], links: [] };
  for (const e of entries) {
    let page = pageOf.get(e.code) ?? null;
    if (page !== null && (page < 1 || page > pdf.numPages)) page = null;
    out.entries.push({ title: `${e.code} ${e.title}`, page, level: 0 });
    if (page !== null) out.links.push({ page: e.tocPage, x: e.line.x, y: e.line.y, w: e.line.w, h: e.line.h, target: page });
  }
  return out;
}

export async function buildToc(pdf: PDFDoc, docId: string, onProgress?: (msg: string) => void): Promise<TocData> {
  const cached = await kvGet<TocData>(`toc6:${docId}`);
  if (cached) return cached;
  const outline = await fromOutline(pdf);
  const toc = outline ? { entries: outline, links: [] } : await fromText(pdf, onProgress);
  await kvSet(`toc6:${docId}`, toc);
  return toc;
}

/** PDF内に元からあるリンク（ページ内リンク）を読む */
export async function nativeLinks(pdf: PDFDoc, n: number): Promise<PageLink[]> {
  const page = await pdf.getPage(n);
  const vp = page.getViewport({ scale: 1 });
  const out: PageLink[] = [];
  for (const a of await page.getAnnotations()) {
    if (a.subtype !== 'Link' || !a.dest) continue;
    try {
      const dest = typeof a.dest === 'string' ? await pdf.getDestination(a.dest) : a.dest;
      if (!dest?.[0]) continue;
      const target = typeof dest[0] === 'number' ? dest[0] + 1 : (await pdf.getPageIndex(dest[0])) + 1;
      const r = toViewRect(vp, a.rect);
      const x0 = Math.min(r[0], r[2]), y0 = Math.min(r[1], r[3]);
      out.push({ page: n, x: x0 / vp.width, y: y0 / vp.height, w: Math.abs(r[2] - r[0]) / vp.width, h: Math.abs(r[3] - r[1]) / vp.height, target });
    } catch {
      /* 解決できないリンクは無視 */
    }
  }
  return out;
}
