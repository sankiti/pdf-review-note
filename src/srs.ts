import { DefaultScheduler, Rating } from 'ts-fsrs';
import { settings, onSettingsChange } from './settings';
import type { StoredCard, ReviewRecord } from './types';

/**
 * FSRS ラッパー。
 * ts-fsrs v6 の既定モデル FSRS-7 は短期ステップを切っても秒〜時間単位の間隔を出すため、
 * 日単位で運用できる FSRS-6 を使う（パラメータは既定値、仕様 6章）。
 */
type Scheduler = Awaited<ReturnType<typeof makeScheduler>>;
const makeScheduler = () =>
  DefaultScheduler({
    version: 'FSRS-6',
    desiredRetention: settings().desiredRetention,
    enableShortTerm: settings().enableShortTerm,
    enableFuzz: false,
  });

let sched: Scheduler | null = null;
export async function initSrs() {
  sched = await makeScheduler();
  onSettingsChange(async () => {
    sched = await makeScheduler();
  });
}
const S = () => {
  if (!sched) throw new Error('SRS not initialized');
  return sched;
};

/** ○△× と FSRS の対応（仕様 6章）：○=Good, △=Hard, ×=Again */
export const GRADES = [
  { key: 'good', label: '○', grade: Rating.Good },
  { key: 'hard', label: '△', grade: Rating.Hard },
  { key: 'again', label: '×', grade: Rating.Again },
] as const;
export type GradeValue = (typeof GRADES)[number]['grade'];

export function newCard(now = new Date()): StoredCard {
  return S().newCard({ now }) as unknown as StoredCard;
}

/** 各評価を押した場合の次回期限 */
export function previewDue(card: StoredCard, now = new Date()): Record<number, Date> {
  const out: Record<number, Date> = {};
  for (const p of S().preview({ card: card as never, now })) out[p.grade] = p.card.dueAt as Date;
  return out;
}

export function review(card: StoredCard, grade: GradeValue, now = new Date()) {
  const r = S().review({ card: card as never, grade, now });
  return { card: r.card as unknown as StoredCard, revlog: r.revlog as unknown as Record<string, unknown> };
}

/** 想起確率（0〜1）。未学習は null */
export function retrievability(card: StoredCard, now = new Date()): number | null {
  if (!card.lastReviewAt || card.state === 0) return null;
  const s = S();
  const elapsed = s.chrono.difference(card.lastReviewAt, now);
  return s.model.forgettingCurve(card as never, elapsed);
}

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
/** 期限までの日数（カレンダー日。0以下＝今日が期限 or 超過） */
export function daysUntilDue(card: StoredCard, now = new Date()) {
  return Math.round((startOfDay(card.dueAt) - startOfDay(now)) / 86400000);
}

/** 期限到来か（今日中が期限のものを含む）。未学習は含めない（提案 C-14） */
export function isDue(r: ReviewRecord | undefined, now = new Date()) {
  if (!r || r.card.state === 0) return false;
  return daysUntilDue(r.card, now) <= 0;
}

export type MaskColor = 'new' | 'good' | 'soon' | 'due';
/** 色分け（仕様 5.3）。判定方式は設定で切替（B-5 未確定） */
export function colorOf(r: ReviewRecord | undefined, now = new Date()): MaskColor {
  if (!r || r.card.state === 0) return 'new';
  const st = settings();
  if (st.colorMode === 'retrievability') {
    const R = retrievability(r.card, now) ?? 1;
    return R >= st.greenR ? 'good' : R >= st.yellowR ? 'soon' : 'due';
  }
  const d = daysUntilDue(r.card, now);
  return d <= 0 ? 'due' : d <= st.yellowDays ? 'soon' : 'good';
}

/** 次回までの間隔の表示（例：3日、10分） */
export function intervalLabel(due: Date, now = new Date()) {
  const ms = due.getTime() - now.getTime();
  const min = ms / 60000;
  if (min < 60) return `${Math.max(1, Math.round(min))}分`;
  if (min < 60 * 24) return `${Math.round(min / 60)}時間`;
  const days = Math.round(ms / 86400000);
  if (days < 60) return `${days}日`;
  if (days < 365) return `${Math.round(days / 30)}か月`;
  return `${(days / 365).toFixed(1)}年`;
}
