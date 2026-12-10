// データモデル（仕様書 4章）。座標は 0〜1 の正規化座標（ページ左上原点）。
export interface DocRecord {
  id: string;
  name: string;
  addedAt: number;
  lastOpenedAt: number | null;
  lastStudiedAt: number | null; // 並べ替え「最終学習日」用（仕様書への追加提案 C-13）
  pageCount: number;
  pdfBlobKey: string;
  size: number;
  hash: string; // SHA-256（重複検出用）
}

export interface RectMask {
  id: string;
  docId: string;
  page: number; // 1始まり
  kind: 'rect';
  x: number;
  y: number;
  w: number;
  h: number;
  createdAt: number;
  memo?: string;
  /** 自動作成したマスクの印（まとめて削除用） */
  auto?: boolean;
  /** 改行をまたぐ語句を複数の四角で隠すときの組（学習では組ごとに表示・評価） */
  group?: string;
}
// 将来 kind: 'text' を追加できるよう判別共用体にしておく
export type Mask = RectMask;

/** ts-fsrs のカード（FSRS-6）。保存時はそのまま構造化複製する */
export interface StoredCard {
  stability: number;
  difficulty: number;
  dueAt: Date;
  lastReviewAt: Date | null;
  state: number;
  scheduleStatus: string;
  cardId: string;
  reps: number;
  lapses: number;
  scheduledDays: number;
  learningStep: number;
  [k: string]: unknown;
}

export interface ReviewRecord {
  maskId: string;
  docId: string;
  card: StoredCard;
}

export interface ReviewLogRecord {
  id: string;
  maskId: string;
  docId: string;
  rating: number;
  reviewedAt: number;
  elapsedDays: number;
  revlog: Record<string, unknown>; // ts-fsrs の revlog をそのまま保持（取り消し・将来の最適化用）
}
