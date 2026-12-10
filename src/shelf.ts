import { h, toast, choose, confirmDanger, promptText, pickFile, fmtDate } from './ui';
import { listDocs, allMasks, allReviews, addDoc, findDocByHash, deleteDoc, putDoc, sha256, uid, kvGet } from './db';
import { openPdf, PasswordException } from './pdf';
import { isDue } from './srs';
import type { DocRecord } from './types';

type SortKey = 'addedAt' | 'name' | 'lastStudiedAt';

export async function addPdfFiles(files: File[]) {
  for (const file of files) {
    try {
      const buf = await file.arrayBuffer();
      const hash = await sha256(buf);
      const dup = await findDocByHash(hash);
      if (dup) {
        const c = await choose('同じPDFがあります', `「${dup.name}」と同じ内容です。別の本として追加しますか？`, [
          { value: 'add', label: '追加する' },
        ]);
        if (c !== 'add') continue;
      }
      let pageCount = 0;
      try {
        const task = openPdf(new Uint8Array(buf.slice(0)));
        pageCount = (await task.promise).numPages;
        await task.destroy();
      } catch (e) {
        if (e instanceof PasswordException) toast(`「${file.name}」はパスワード付きのため開けません`);
        else toast(`「${file.name}」を開けませんでした`);
        console.error(e);
        continue;
      }
      const id = uid();
      const doc: DocRecord = {
        id,
        name: file.name.replace(/\.pdf$/i, ''),
        addedAt: Date.now(),
        lastOpenedAt: null,
        lastStudiedAt: null,
        pageCount,
        pdfBlobKey: id,
        size: file.size,
        hash,
      };
      await addDoc(doc, new Blob([buf], { type: 'application/pdf' }));
      toast(`「${doc.name}」を追加しました（${pageCount}ページ）`);
    } catch (e) {
      console.error(e);
      toast(`「${file.name}」の追加に失敗しました`);
    }
  }
}

export function mountShelf(root: HTMLElement) {
  let query = '';
  let sort: SortKey = (localStorage.getItem('shelfSort') as SortKey) || 'addedAt';
  const listEl = h('div', { class: 'shelf-list' });
  const backupEl = h('div', { class: 'backup-note' });

  const search = h('input', {
    type: 'search',
    placeholder: '検索',
    oninput: (e: Event) => {
      query = (e.target as HTMLInputElement).value;
      render();
    },
  });
  const sortSel = h('select', {
    onchange: (e: Event) => {
      sort = (e.target as HTMLSelectElement).value as SortKey;
      localStorage.setItem('shelfSort', sort);
      render();
    },
  },
    h('option', { value: 'addedAt' }, '追加日'),
    h('option', { value: 'name' }, '名前'),
    h('option', { value: 'lastStudiedAt' }, '最終学習日'),
  );
  sortSel.value = sort;

  root.replaceChildren(
    h('header', { class: 'bar' },
      h('h1', {}, '本棚'),
      h('div', { class: 'spacer' }),
      h('button', { class: 'icon', onclick: () => (location.hash = '#/settings'), 'aria-label': '設定' }, '⚙︎'),
    ),
    h('div', { class: 'shelf-tools' },
      search,
      sortSel,
      h('button', {
        class: 'primary',
        onclick: async () => {
          const files = await pickFile('application/pdf,.pdf', true);
          if (files.length) {
            await addPdfFiles(files);
            render();
          }
        },
      }, '＋ PDFを追加'),
    ),
    backupEl,
    listEl,
  );

  async function render() {
    const [docs, masks, reviews, lastExport] = await Promise.all([
      listDocs(), allMasks(), allReviews(), kvGet<number>('lastExportAt'),
    ]);
    const now = new Date();
    const revMap = new Map(reviews.map((r) => [r.maskId, r]));
    const stats = new Map<string, { total: number; due: number; fresh: number }>();
    for (const m of masks) {
      const s = stats.get(m.docId) ?? { total: 0, due: 0, fresh: 0 };
      const r = revMap.get(m.id);
      s.total++;
      if (!r || r.card.state === 0) s.fresh++;
      else if (isDue(r, now)) s.due++;
      stats.set(m.docId, s);
    }

    // バックアップ案内（仕様 5.1）
    const days = lastExport ? Math.floor((Date.now() - lastExport) / 86400000) : null;
    backupEl.className = 'backup-note' + (days === null || days >= 7 ? ' warn' : '');
    backupEl.textContent =
      days === null
        ? 'まだ書き出し（バックアップ）をしていません。設定から書き出せます。'
        : `最終書き出し：${fmtDate(lastExport)}（${days}日前）`;
    backupEl.onclick = () => (location.hash = '#/settings');

    const q = query.trim().toLowerCase();
    const list = docs
      .filter((d) => !q || d.name.toLowerCase().includes(q))
      .sort((a, b) =>
        sort === 'name'
          ? a.name.localeCompare(b.name, 'ja')
          : sort === 'addedAt'
            ? b.addedAt - a.addedAt
            : (b.lastStudiedAt ?? 0) - (a.lastStudiedAt ?? 0),
      );

    if (!docs.length) {
      listEl.replaceChildren(h('p', { class: 'empty' }, '「＋ PDFを追加」から教材PDFを取り込んでください。'));
      return;
    }
    listEl.replaceChildren(
      ...list.map((d) => {
        const s = stats.get(d.id) ?? { total: 0, due: 0, fresh: 0 };
        return h('div', { class: 'shelf-item', onclick: () => (location.hash = `#/doc/${d.id}`) },
          h('div', { class: 'shelf-main' },
            h('div', { class: 'shelf-name' }, d.name),
            h('div', { class: 'shelf-meta' },
              `${d.pageCount}ページ ・ 追加 ${fmtDate(d.addedAt)} ・ 最終学習 ${fmtDate(d.lastStudiedAt)}`),
          ),
          h('div', { class: 'shelf-counts' },
            h('span', { class: 'count due', title: '期限到来' }, `復習 ${s.due}`),
            h('span', { class: 'count new', title: '未学習' }, `未学習 ${s.fresh}`),
            h('span', { class: 'count', title: 'マスク数' }, `全 ${s.total}`),
          ),
          h('button', {
            class: 'icon',
            'aria-label': 'メニュー',
            onclick: (e: Event) => {
              e.stopPropagation();
              menu(d);
            },
          }, '⋯'),
        );
      }),
    );
  }

  async function menu(d: DocRecord) {
    const c = await choose(d.name, '', [
      { value: 'rename', label: '名前を変更' },
      { value: 'delete', label: '削除', kind: 'danger' },
    ]);
    if (c === 'rename') {
      const name = await promptText('名前を変更', d.name);
      if (name) {
        await putDoc({ ...d, name });
        render();
      }
    } else if (c === 'delete') {
      if (await confirmDanger('削除しますか？', `「${d.name}」と、そのマスク・学習記録をすべて削除します。元に戻せません。`)) {
        await deleteDoc(d.id);
        toast('削除しました');
        render();
      }
    }
  }

  render();
  return () => {};
}
