import { kvGet, kvSet } from './db';

/**
 * 設定。B項目（色分け・×の後の扱い等）は未確定のため、仮の値を既定値にし、ここで切り替えられるようにしている。
 */
export interface Settings {
  /** 目標保持率（仕様 5.4 / 6章） */
  desiredRetention: number;
  /** 分単位の再出題（短期ステップ）。仮決定：使わない（B-6） */
  enableShortTerm: boolean;
  /** 色分けの判定方式。仮決定：'days'（期限日数基準, B-5）。'retrievability' は仕様v0.1の想起確率基準 */
  colorMode: 'days' | 'retrievability';
  /** 'days'：期限まで何日以内を黄にするか */
  yellowDays: number;
  /** 'retrievability'：緑・黄の下限 */
  greenR: number;
  yellowR: number;
  /** 作成モードでペンだけで描く（指はスクロール/ズーム）。Pencilありの場合の手のひら対策 */
  penOnly: boolean;
  /** 作成モードで指で描く方法：'longpress'＝少し止めてから動かすと描画（すぐ動かせばスクロール）／'immediate'＝1本指は常に描画・2本指でスクロール */
  touchDraw: 'longpress' | 'immediate';
  /** 長押しと判定するまでの時間（ミリ秒） */
  longPressMs: number;
  /** 学習モードで期限前のマスクを薄く表示する（仮決定 B-7） */
  hideNotDue: boolean;
}

export const defaultSettings: Settings = {
  desiredRetention: 0.9,
  enableShortTerm: false,
  colorMode: 'days',
  yellowDays: 1,
  greenR: 0.9,
  yellowR: 0.8,
  penOnly: false,
  touchDraw: 'longpress',
  longPressMs: 300,
  hideNotDue: false,
};

let current: Settings = { ...defaultSettings };
const listeners = new Set<() => void>();

export async function loadSettings() {
  const s = await kvGet<Partial<Settings>>('settings');
  current = { ...defaultSettings, ...(s ?? {}) };
  return current;
}
export const settings = () => current;
export async function updateSettings(patch: Partial<Settings>) {
  current = { ...current, ...patch };
  await kvSet('settings', current);
  listeners.forEach((f) => f());
}
export function onSettingsChange(f: () => void) {
  listeners.add(f);
  return () => listeners.delete(f);
}
