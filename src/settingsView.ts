import { h, toast, pickFile, fmtDate } from './ui';
import { settings, updateSettings, defaultSettings, type Settings } from './settings';
import { exportAll, importZip } from './backup';
import { kvGet, kvSet } from './db';
import { parseTermList } from './auto';

export function mountSettings(root: HTMLElement) {
  const persistEl = h('span', {}, '確認中…');
  const usageEl = h('span', {}, '');
  const exportEl = h('span', {}, '');
  const termsEl = h('span', {}, '');

  const num = (key: keyof Settings, min: number, max: number, step: number) => {
    const input = h('input', { type: 'number', min, max, step, value: String(settings()[key]) });
    input.addEventListener('change', async () => {
      const v = Number(input.value);
      if (!Number.isFinite(v) || v < min || v > max) {
        input.value = String(settings()[key]);
        return toast(`${min}〜${max}で入力してください`);
      }
      await updateSettings({ [key]: v } as Partial<Settings>);
      toast('保存しました');
    });
    return input;
  };
  const check = (key: keyof Settings) => {
    const input = h('input', { type: 'checkbox', checked: Boolean(settings()[key]) });
    input.addEventListener('change', () => updateSettings({ [key]: input.checked } as Partial<Settings>));
    return input;
  };
  const colorMode = h('select', {},
    h('option', { value: 'days' }, '期限までの日数で判定'),
    h('option', { value: 'retrievability' }, '想起確率で判定'),
  );
  colorMode.value = settings().colorMode;
  colorMode.addEventListener('change', () => updateSettings({ colorMode: colorMode.value as Settings['colorMode'] }));

  const touchDraw = h('select', {},
    h('option', { value: 'longpress' }, '少し止めてから動かす（すぐ動かすとスクロール）'),
    h('option', { value: 'immediate' }, 'すぐ描く（スクロールは2本指）'),
  );
  touchDraw.value = settings().touchDraw;
  touchDraw.addEventListener('change', () => updateSettings({ touchDraw: touchDraw.value as Settings['touchDraw'] }));

  const row = (label: string, control: Node, note?: string) =>
    h('label', { class: 'row' }, h('div', {}, h('div', {}, label), note ? h('div', { class: 'note' }, note) : null), control);

  root.replaceChildren(
    h('header', { class: 'bar' },
      h('button', { class: 'icon', onclick: () => (location.hash = ''), 'aria-label': '本棚へ' }, '‹'),
      h('h1', {}, '設定'),
    ),
    h('div', { class: 'settings' },
      h('h2', {}, 'バックアップ'),
      h('div', { class: 'row' }, h('div', {}, '最終書き出し'), exportEl),
      h('div', { class: 'btns' },
        h('button', {
          class: 'primary',
          onclick: async () => {
            try {
              toast('書き出し中…');
              if (await exportAll()) toast('書き出しました');
              refresh();
            } catch (e) {
              console.error(e);
              toast('書き出しに失敗しました');
            }
          },
        }, '書き出し（ZIP）'),
        h('button', {
          onclick: async () => {
            const [f] = await pickFile('.zip,application/zip');
            if (!f) return;
            try {
              await importZip(f);
            } catch (e) {
              console.error(e);
              toast(`読み込みに失敗しました：${(e as Error).message}`, undefined, 6000);
            }
          },
        }, '読み込み'),
      ),
      h('p', { class: 'note' }, 'iPadではブラウザのデータが消える可能性があります。定期的に書き出して「ファイル」アプリ等に保存してください。'),

      h('h2', {}, '自動マスク用の語句リスト'),
      h('div', { class: 'row' }, h('div', {}, '読み込み済み'), termsEl),
      h('div', { class: 'btns' },
        h('button', {
          onclick: async () => {
            const [f] = await pickFile('.txt,text/plain');
            if (!f) return;
            const terms = parseTermList(await f.text());
            if (!terms.length) return toast('語句が見つかりませんでした（1行に1語句のテキストファイル）');
            await kvSet('terms', { name: f.name, terms, loadedAt: Date.now() });
            toast(`${terms.length}語を読み込みました`);
            refresh();
          },
        }, '語句リストを読み込む（.txt）'),
        h('button', {
          onclick: async () => { await kvSet('terms', null); toast('語句リストを削除しました'); refresh(); },
        }, '削除'),
      ),
      h('p', { class: 'note' }, '1行に1語句のテキストファイル。# で始まる行は無視します。リストはこの端末内にだけ保存されます。'),

      h('h2', {}, 'マスク作成'),
      row('指で描く方法', touchDraw),
      row('止める時間（ミリ秒）', num('longPressMs', 150, 1000, 50), '「少し止めてから動かす」のとき。短いほど早く描画に切り替わります。'),
      row('ペンのみで描く', check('penOnly'), 'Apple Pencil使用時に推奨。指はスクロール・ズーム専用になり、手のひらでマスクが作られません。'),

      h('h2', {}, '学習（仮の設定：仕様確定後に見直し）'),
      row('目標保持率', num('desiredRetention', 0.7, 0.99, 0.01), `既定 ${defaultSettings.desiredRetention}`),
      row('分単位の再出題（短期ステップ）', check('enableShortTerm'), 'オフ：×でも次回は1日後。オン：数分後に再出題。'),
      row('期限前のマスクを薄く表示', check('hideNotDue')),
      row('色分けの判定', colorMode),
      row('黄色にする期限までの日数', num('yellowDays', 0, 30, 1), '「期限までの日数」判定のとき'),
      row('緑の下限（想起確率）', num('greenR', 0.5, 0.99, 0.01), '「想起確率」判定のとき'),
      row('黄の下限（想起確率）', num('yellowR', 0.3, 0.99, 0.01), '「想起確率」判定のとき'),

      h('h2', {}, '端末内の保存'),
      h('div', { class: 'row' }, h('div', {}, '永続化（消えにくくする設定）'), persistEl),
      h('div', { class: 'row' }, h('div', {}, '使用容量'), usageEl),
      h('p', { class: 'note' }, 'データはこの端末のブラウザ内にのみ保存され、外部には送信されません。'),
      h('p', { class: 'note' }, `バージョン ${__APP_VERSION__}`),
    ),
  );

  async function refresh() {
    const t = await kvGet<number>('lastExportAt');
    exportEl.textContent = t ? fmtDate(t) : 'なし';
    const tl = await kvGet<{ name: string; terms: string[] } | null>('terms');
    termsEl.textContent = tl ? `${tl.terms.length}語（${tl.name}）` : 'なし';
    if (navigator.storage?.persisted) {
      persistEl.textContent = (await navigator.storage.persisted()) ? '有効' : '未許可（ホーム画面から開くと許可されやすくなります）';
    } else persistEl.textContent = '非対応';
    if (navigator.storage?.estimate) {
      const e = await navigator.storage.estimate();
      usageEl.textContent = `${((e.usage ?? 0) / 1048576).toFixed(1)} MB`;
    }
  }
  refresh();
  return () => {};
}
