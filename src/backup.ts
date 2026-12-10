import { zip, unzip, strToU8, strFromU8, type Zippable } from 'fflate';
import { db, kvSet, findDocByHash, getDoc, deleteDoc } from './db';
import { choose, toast } from './ui';
import type { DocRecord, Mask, ReviewRecord, ReviewLogRecord } from './types';

/*
 * 書き出し / 読み込み（仕様 7章）
 * ZIP = data.json + pdfs/<pdfBlobKey>.pdf
 */
const FORMAT = 'pdf-review-note';
const VERSION = 1;

interface DataJson {
  format: string;
  version: number;
  exportedAt: string;
  documents: DocRecord[];
  masks: Mask[];
  reviews: ReviewRecord[];
  logs: ReviewLogRecord[];
}

const zipAsync = (files: Zippable) =>
  new Promise<Uint8Array>((res, rej) => zip(files, { level: 0 }, (e, d) => (e ? rej(e) : res(d))));
const unzipAsync = (data: Uint8Array) =>
  new Promise<Record<string, Uint8Array>>((res, rej) => unzip(data, (e, d) => (e ? rej(e) : res(d))));

export async function exportAll() {
  const d = await db();
  const [documents, masks, reviews, logs] = await Promise.all([
    d.getAll('documents'), d.getAll('masks'), d.getAll('reviews'), d.getAll('logs'),
  ]);
  const files: Zippable = {};
  for (const doc of documents) {
    const blob = await d.get('pdfs', doc.pdfBlobKey);
    if (blob) files[`pdfs/${doc.pdfBlobKey}.pdf`] = new Uint8Array(await blob.arrayBuffer());
  }
  const data: DataJson = { format: FORMAT, version: VERSION, exportedAt: new Date().toISOString(), documents, masks, reviews, logs };
  files['data.json'] = strToU8(JSON.stringify(data));
  const bytes = await zipAsync(files);
  const now = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  const name = `PDF復習ノート_${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}_${p(now.getHours())}${p(now.getMinutes())}.zip`;
  const file = new File([bytes as BlobPart], name, { type: 'application/zip' });

  // iPad：共有シート（「ファイルに保存」）。使えなければダウンロード
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
    } catch (e) {
      if ((e as Error).name === 'AbortError') return false;
      throw e;
    }
  } else {
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
  await kvSet('lastExportAt', Date.now());
  return true;
}

// JSON で文字列になった日時を Date に戻す
function reviveCard(r: ReviewRecord): ReviewRecord {
  const c = { ...r.card };
  c.dueAt = new Date(c.dueAt as unknown as string);
  c.lastReviewAt = c.lastReviewAt ? new Date(c.lastReviewAt as unknown as string) : null;
  return { ...r, card: c };
}
function reviveLog(l: ReviewLogRecord): ReviewLogRecord {
  const rv: Record<string, unknown> = { ...l.revlog };
  for (const k of ['dueAt', 'lastReviewAt', 'reviewTime']) if (typeof rv[k] === 'string') rv[k] = new Date(rv[k] as string);
  return { ...l, revlog: rv };
}

export async function importZip(file: File) {
  const entries = await unzipAsync(new Uint8Array(await file.arrayBuffer()));
  if (!entries['data.json']) throw new Error('data.json がありません');
  const data = JSON.parse(strFromU8(entries['data.json'])) as DataJson;
  if (data.format !== FORMAT) throw new Error('このアプリの書き出しファイルではありません');
  if (data.version > VERSION) throw new Error('新しい版のアプリで書き出されたファイルです');

  let added = 0, replaced = 0, skipped = 0;
  for (const doc of data.documents) {
    const pdf = entries[`pdfs/${doc.pdfBlobKey}.pdf`];
    if (!pdf) { skipped++; continue; }
    const existing = (await getDoc(doc.id)) ?? (await findDocByHash(doc.hash));
    if (existing) {
      // 重複：PDF単位で上書き / スキップ（提案 B-8）
      const c = await choose('同じPDFがあります', `「${doc.name}」は既にあります。どうしますか？\n上書きすると、この端末のマスク・学習記録は書き出しファイルの内容に置き換わります。`, [
        { value: 'skip', label: 'スキップ' },
        { value: 'replace', label: '上書き', kind: 'danger' },
      ]);
      if (c !== 'replace') { skipped++; continue; }
      await deleteDoc(existing.id);
      replaced++;
    } else added++;

    const d = await db();
    const tx = d.transaction(['documents', 'pdfs', 'masks', 'reviews', 'logs'], 'readwrite');
    const ops: Promise<unknown>[] = [
      tx.objectStore('pdfs').put(new Blob([pdf as BlobPart], { type: 'application/pdf' }), doc.pdfBlobKey),
      tx.objectStore('documents').put(doc),
    ];
    for (const m of data.masks.filter((x) => x.docId === doc.id)) ops.push(tx.objectStore('masks').put(m));
    for (const r of data.reviews.filter((x) => x.docId === doc.id)) ops.push(tx.objectStore('reviews').put(reviveCard(r)));
    for (const l of data.logs.filter((x) => x.docId === doc.id)) ops.push(tx.objectStore('logs').put(reviveLog(l)));
    await Promise.all([...ops, tx.done]);
  }
  toast(`読み込み完了：追加 ${added}・上書き ${replaced}・スキップ ${skipped}`, undefined, 5000);
}
