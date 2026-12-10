# PDF復習ノート（v1 たたき台）

iPad（Safari / ホーム画面に追加したPWA）向け。PDFの一部を四角で隠し、FSRSで復習間隔を決めて思い出す練習をするアプリ。
データは端末内（IndexedDB）のみ。アカウント・サーバー・外部送信なし。

## 使い方（開発）
```
npm install
npm run dev      # 開発サーバー
npm run build    # dist/ に出力（GitHub Pages 等にそのまま置ける。相対パス出力）
npm run preview  # ビルド結果の確認
```
※ iPad 実機で試すには HTTPS 配信が必要（Service Worker・crypto.subtle が HTTPS 必須のため）。

## 構成
- Vite + TypeScript（UIフレームワークなし）
- pdfjs-dist（legacy ビルド）… 文字マップ等は `public/pdfjs/` に同梱してオフライン対応
- ts-fsrs v6（FSRS-6 / 短期ステップなし＝日単位）
- idb（IndexedDB）、fflate（ZIP書き出し）、vite-plugin-pwa（Service Worker）

| ファイル | 内容 |
|---|---|
| src/viewer.ts | ビューア。独自パン/ズーム、遅延描画、作成モード・学習モード、Pointer Events |
| src/shelf.ts | 本棚 |
| src/srs.ts | FSRS ラッパー、色分け、間隔表示 |
| src/settings.ts / settingsView.ts | 設定（未確定のB項目は設定で切替可） |
| src/backup.ts | 書き出し/読み込み（ZIP = data.json + pdfs/） |
| src/db.ts / types.ts | IndexedDB とデータモデル |

## 操作
- 作成モード：1本指／ペン／マウスのドラッグで四角マスク。2本指でスクロール・ピンチズーム。
  マスクをタップで選択 → 角ドラッグでサイズ変更、中ドラッグで移動、「削除」で削除。
  「ペンのみ」ON：ペンだけで描画し、指はスクロール専用（手のひら対策）。
- 学習モード：1本指でスクロール。マスクをタップ → 中身表示 → ○△×（各ボタンに次回間隔）。
  評価直後は「取り消し」可。「復習対象のみ」で期限到来・未学習以外を薄く表示。

## 仮決定（仕様未確定、設定で変更可）
- 色分け：期限までの日数で判定（青=未学習／赤=期限到来／黄=1日以内／緑=それ以外）
- ×の後：分単位の再出題なし（日単位）
- 答え表示後「閉じる（評価しない）」あり、直前1回の取り消しあり
- 読み込み時の重複：PDF単位で上書き/スキップ
