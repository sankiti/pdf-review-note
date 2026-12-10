import type { PDFDoc } from './pdf';
import type { Mask } from './types';
import { uid } from './db';

/*
 * マスクの自動作成
 * - 候補：語句リストに一致する語句 ＋ 数字（単位つき：２月、１年、12月31日、100分の20、20％ など）
 * - 候補の中から指定した割合をランダムに選んで隠す
 * - 改行をまたぐ語句は、行ごとの四角を「組」にする
 */

const z2h = (s: string) =>
  s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/[％]/g, '%');

/** 語句リスト（1行1語句、# で始まる行は無視）を読む */
export function parseTermList(text: string): string[] {
  const set = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const t = raw.trim();
    if (!t || t.startsWith('#')) continue;
    set.add(t);
  }
  // 長い語句を優先して一致させる
  return [...set].sort((a, b) => b.length - a.length);
}

// 単位つきの数字（条文番号や (1) ① などの番号は対象外）
const NUMBER_RE = /(?:平成|令和)?\d+(?:[,.]\d+)*(?:分の\d+|年|月|日|か月|ヶ月|箇月|%|円|万円|億円|倍|人|回|期)(?:\d+月)?(?:\d+日)?(?:以内|以上|以下|未満|超|以前|以後|前|後)?/g;
// 透かし・柱・ページ番号など、隠さない行
const SKIP_LINE = /会員番号|^\s*氏名|Copyright|ランク[ＡＢＣABC]|重要度/;

interface Glyph {
  ch: string;
  x0: number; // 正規化座標
  x1: number;
  y0: number;
  y1: number;
  line: number;
}

type VP = { width: number; height: number; convertToViewportPoint(x: number, y: number): number[] };

/** ページの文字を、位置つきで（読み順に）並べる */
async function pageGlyphs(pdf: PDFDoc, n: number): Promise<Glyph[]> {
  const page = await pdf.getPage(n);
  const vp = page.getViewport({ scale: 1 }) as unknown as VP;
  const tc = await page.getTextContent();
  const out: Glyph[] = [];
  let line = 0;
  let lastY = NaN, lastX = -Infinity;
  let lineText = '';
  const lineStart: number[] = [];
  for (const it of tc.items) {
    if (!('str' in it) || !it.str) continue;
    const [a, b, , d, e, f] = it.transform as number[];
    if (Math.abs(b) > 0.01) continue; // 縦書き・回転は対象外
    const hh = it.height || Math.abs(d);
    // 行の切り替え（高さが変わる、または左に戻る）
    if (Number.isNaN(lastY) || Math.abs(f - lastY) > hh * 0.5 || e < lastX - hh) {
      if (lineText && SKIP_LINE.test(lineText)) out.splice(lineStart[line] ?? out.length);
      line++;
      lineStart[line] = out.length;
      lineText = '';
    }
    lastY = f;
    lastX = e + it.width;
    lineText += it.str;
    const chars = [...it.str];
    // 半角は全角の半分の幅として、文字ごとの位置を見積もる
    const wt = chars.map((ch) => (/^[\x20-\x7e\uff61-\uff9f]$/.test(ch) ? 0.5 : 1));
    const unit = it.width / Math.max(0.5, wt.reduce((x, y) => x + y, 0));
    let acc = 0;
    chars.forEach((ch, i) => {
      const xa = e + acc * unit;
      acc += wt[i];
      const xb = e + acc * unit;
      const p0 = vp.convertToViewportPoint(xa, f - hh * 0.2);
      const p1 = vp.convertToViewportPoint(xb, f + hh * 0.95);
      out.push({
        ch,
        x0: Math.min(p0[0], p1[0]) / vp.width,
        x1: Math.max(p0[0], p1[0]) / vp.width,
        y0: Math.min(p0[1], p1[1]) / vp.height,
        y1: Math.max(p0[1], p1[1]) / vp.height,
        line,
      });
    });
    void a;
  }
  if (lineText && SKIP_LINE.test(lineText)) out.splice(lineStart[line] ?? out.length);
  return out;
}

interface Candidate {
  rects: { x: number; y: number; w: number; h: number }[];
}

/** 文字列（空白を除いたもの）から候補の範囲を探す */
function findCandidates(glyphs: Glyph[], terms: string[], useNumbers: boolean): Candidate[] {
  // 空白を除いて連結（改行をまたいで一致させる）
  const gs = glyphs.filter((g) => g.ch.trim());
  const text = z2h(gs.map((g) => g.ch).join(''));
  // 文字列の位置 → 文字（サロゲートペア対策）
  const g2 = gs.flatMap((g) => Array.from({ length: g.ch.length }, () => g));
  const used = new Uint8Array(text.length);
  const ranges: [number, number][] = [];
  const take = (s: number, e: number) => {
    for (let i = s; i < e; i++) if (used[i]) return;
    for (let i = s; i < e; i++) used[i] = 1;
    ranges.push([s, e]);
  };
  for (const t of terms) {
    const key = z2h(t.replace(/\s/g, ''));
    if (!key) continue;
    let i = text.indexOf(key);
    while (i >= 0) {
      take(i, i + key.length);
      i = text.indexOf(key, i + key.length);
    }
  }
  if (useNumbers) {
    for (const m of text.matchAll(NUMBER_RE)) {
      const s = m.index ?? 0;
      // 「法13①」「令８」のような条文番号の一部は除く
      if (/[法令条項号]$/.test(text.slice(Math.max(0, s - 1), s))) continue;
      take(s, s + m[0].length);
    }
  }
  return ranges.map(([s, e]) => {
    const byLine = new Map<number, Glyph[]>();
    for (let i = s; i < e; i++) {
      const g = g2[i];
      const arr = byLine.get(g.line) ?? [];
      if (arr[arr.length - 1] !== g) arr.push(g);
      byLine.set(g.line, arr);
    }
    const rects = [...byLine.values()].map((arr) => {
      const x0 = Math.min(...arr.map((g) => g.x0)), x1 = Math.max(...arr.map((g) => g.x1));
      const y0 = Math.min(...arr.map((g) => g.y0)), y1 = Math.max(...arr.map((g) => g.y1));
      const pad = 0.002;
      return { x: Math.max(0, x0 - pad), y: Math.max(0, y0 - pad), w: Math.min(1, x1 - x0 + pad * 2), h: Math.min(1, y1 - y0 + pad * 2) };
    });
    return { rects };
  });
}

const overlaps = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) => {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return ix * iy > 0.3 * Math.min(a.w * a.h, b.w * b.h);
};

function shuffle<T>(arr: T[]) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export interface AutoOptions {
  pages: number[];
  ratio: number; // 0〜1
  terms: string[];
  useNumbers: boolean;
  existing: Mask[];
  onProgress?: (done: number, total: number) => void;
}

/** 自動マスクを作る（保存は呼び出し側） */
export async function autoMasks(pdf: PDFDoc, docId: string, o: AutoOptions): Promise<{ masks: Mask[]; candidates: number }> {
  const out: Mask[] = [];
  let total = 0;
  let done = 0;
  for (const n of o.pages) {
    const glyphs = await pageGlyphs(pdf, n);
    const cands = findCandidates(glyphs, o.terms, o.useNumbers);
    total += cands.length;
    const k = Math.round(cands.length * o.ratio);
    const existing = o.existing.filter((m) => m.page === n);
    for (const c of shuffle(cands).slice(0, k)) {
      if (c.rects.some((r) => existing.some((m) => overlaps(r, m)))) continue;
      const group = c.rects.length > 1 ? uid() : undefined;
      for (const r of c.rects) {
        out.push({ id: uid(), docId, page: n, kind: 'rect', ...r, createdAt: Date.now(), auto: true, group });
      }
    }
    o.onProgress?.(++done, o.pages.length);
  }
  return { masks: out, candidates: total };
}
