import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { DocRecord, Mask, ReviewRecord, ReviewLogRecord } from './types';

interface Schema extends DBSchema {
  documents: { key: string; value: DocRecord; indexes: { hash: string } };
  pdfs: { key: string; value: Blob };
  masks: { key: string; value: Mask; indexes: { docId: string } };
  reviews: { key: string; value: ReviewRecord; indexes: { docId: string } };
  logs: { key: string; value: ReviewLogRecord; indexes: { maskId: string; docId: string } };
  kv: { key: string; value: unknown };
}

let dbp: Promise<IDBPDatabase<Schema>> | null = null;
export function db() {
  if (!dbp) {
    dbp = openDB<Schema>('pdf-review-note', 1, {
      upgrade(d) {
        const docs = d.createObjectStore('documents', { keyPath: 'id' });
        docs.createIndex('hash', 'hash');
        d.createObjectStore('pdfs');
        d.createObjectStore('masks', { keyPath: 'id' }).createIndex('docId', 'docId');
        d.createObjectStore('reviews', { keyPath: 'maskId' }).createIndex('docId', 'docId');
        const logs = d.createObjectStore('logs', { keyPath: 'id' });
        logs.createIndex('maskId', 'maskId');
        logs.createIndex('docId', 'docId');
        d.createObjectStore('kv');
      },
    });
  }
  return dbp;
}

export const uid = () => crypto.randomUUID();

export async function sha256(buf: ArrayBuffer): Promise<string> {
  const h = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function listDocs() {
  return (await db()).getAll('documents');
}
export async function getDoc(id: string) {
  return (await db()).get('documents', id);
}
export async function findDocByHash(hash: string) {
  return (await db()).getFromIndex('documents', 'hash', hash);
}
export async function putDoc(doc: DocRecord) {
  await (await db()).put('documents', doc);
}
export async function addDoc(doc: DocRecord, blob: Blob) {
  const tx = (await db()).transaction(['documents', 'pdfs'], 'readwrite');
  await Promise.all([tx.objectStore('pdfs').put(blob, doc.pdfBlobKey), tx.objectStore('documents').put(doc), tx.done]);
}
export async function getPdfBlob(key: string) {
  return (await db()).get('pdfs', key);
}

/** PDFを削除（マスク・学習記録も全削除） */
export async function deleteDoc(id: string) {
  const d = await db();
  const doc = await d.get('documents', id);
  if (!doc) return;
  const tx = d.transaction(['documents', 'pdfs', 'masks', 'reviews', 'logs'], 'readwrite');
  const delByIndex = async (store: 'masks' | 'reviews' | 'logs') => {
    const keys = await tx.objectStore(store).index('docId').getAllKeys(id);
    await Promise.all(keys.map((k) => tx.objectStore(store).delete(k)));
  };
  await Promise.all([
    delByIndex('masks'),
    delByIndex('reviews'),
    delByIndex('logs'),
    tx.objectStore('pdfs').delete(doc.pdfBlobKey),
    tx.objectStore('documents').delete(id),
  ]);
  await tx.done;
}

export async function masksOf(docId: string) {
  return (await db()).getAllFromIndex('masks', 'docId', docId);
}
export async function putMask(m: Mask) {
  await (await db()).put('masks', m);
}
export async function putMasks(ms: Mask[]) {
  const tx = (await db()).transaction('masks', 'readwrite');
  await Promise.all([...ms.map((m) => tx.store.put(m)), tx.done]);
}
/** 複数マスクを学習記録ごと削除 */
export async function deleteMasks(ids: string[]) {
  const tx = (await db()).transaction(['masks', 'reviews', 'logs'], 'readwrite');
  const ops: Promise<unknown>[] = [];
  for (const id of ids) {
    ops.push(tx.objectStore('masks').delete(id), tx.objectStore('reviews').delete(id));
    ops.push(tx.objectStore('logs').index('maskId').getAllKeys(id).then((ks) => Promise.all(ks.map((k) => tx.objectStore('logs').delete(k)))));
  }
  await Promise.all([...ops, tx.done]);
}
/** マスクを削除（その学習記録も削除。提案 C-12） */
export async function deleteMask(id: string) {
  const d = await db();
  const tx = d.transaction(['masks', 'reviews', 'logs'], 'readwrite');
  const logKeys = await tx.objectStore('logs').index('maskId').getAllKeys(id);
  await Promise.all([
    tx.objectStore('masks').delete(id),
    tx.objectStore('reviews').delete(id),
    ...logKeys.map((k) => tx.objectStore('logs').delete(k)),
  ]);
  await tx.done;
}

export async function reviewsOf(docId: string) {
  return (await db()).getAllFromIndex('reviews', 'docId', docId);
}
export async function allReviews() {
  return (await db()).getAll('reviews');
}
export async function allMasks() {
  return (await db()).getAll('masks');
}
export async function saveReview(r: ReviewRecord, log: ReviewLogRecord) {
  const tx = (await db()).transaction(['reviews', 'logs'], 'readwrite');
  await Promise.all([tx.objectStore('reviews').put(r), tx.objectStore('logs').put(log), tx.done]);
}
/** 直前の評価を取り消す：カードを戻し、ログを消す */
export async function undoReview(prev: ReviewRecord | null, maskId: string, logId: string) {
  const tx = (await db()).transaction(['reviews', 'logs'], 'readwrite');
  await Promise.all([
    prev ? tx.objectStore('reviews').put(prev) : tx.objectStore('reviews').delete(maskId),
    tx.objectStore('logs').delete(logId),
    tx.done,
  ]);
}

export async function kvGet<T>(key: string): Promise<T | undefined> {
  return (await db()).get('kv', key) as Promise<T | undefined>;
}
export async function kvSet(key: string, value: unknown) {
  await (await db()).put('kv', value, key);
}
