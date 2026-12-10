// pdf.js の文字マップ・標準フォント・wasm を public/pdfjs/ にコピーする（オフラインで日本語PDFを表示するため）
import { cpSync, mkdirSync } from 'node:fs';
const src = 'node_modules/pdfjs-dist';
const dst = 'public/pdfjs';
mkdirSync(dst, { recursive: true });
for (const dir of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
  cpSync(`${src}/${dir}`, `${dst}/${dir}`, { recursive: true });
}
console.log('pdf.js assets copied');
