// pdf.js の読み込み。iPadOS のバージョン未確定のため、互換性の高い legacy ビルドを使う（A-1 確定後に見直し）。
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

// 相対ベース('./')だとワーカー側で解決先がずれるため、絶対URLにしておく
const base = new URL(import.meta.env.BASE_URL, document.baseURI).href;

export type PDFDoc = pdfjs.PDFDocumentProxy;
export type PDFPage = pdfjs.PDFPageProxy;

export function openPdf(data: Uint8Array, password?: string) {
  return pdfjs.getDocument({
    data,
    password,
    // 日本語PDF（非埋め込みCIDフォント等）用。オフラインでも使えるよう同梱
    cMapUrl: `${base}pdfjs/cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${base}pdfjs/standard_fonts/`,
    wasmUrl: `${base}pdfjs/wasm/`,
    iccUrl: `${base}pdfjs/iccs/`,
  });
}

export const PasswordException = pdfjs.PasswordException;
