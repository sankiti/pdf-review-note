import './style.css';
import { registerSW } from 'virtual:pwa-register';
import { loadSettings } from './settings';
import { initSrs } from './srs';
import { mountShelf } from './shelf';
import { mountViewer } from './viewer';
import { mountSettings } from './settingsView';
import { toast } from './ui';

const root = document.getElementById('app')!;
let cleanup: (() => void) | null = null;
let routeSeq = 0;

async function route() {
  const seq = ++routeSeq;
  cleanup?.();
  cleanup = null;
  const hash = location.hash;
  let c: () => void;
  const m = hash.match(/^#\/doc\/(.+)$/);
  if (m) c = await mountViewer(root, decodeURIComponent(m[1]));
  else if (hash === '#/settings') c = mountSettings(root);
  else c = mountShelf(root);
  // 読み込み中に画面が切り替わった場合は即片付け
  if (seq !== routeSeq) c();
  else cleanup = c;
}

async function start() {
  await loadSettings();
  await initSrs();
  // iOS のストレージ破棄対策（仕様 3章）
  try {
    await navigator.storage?.persist?.();
  } catch {
    /* 非対応 */
  }
  window.addEventListener('hashchange', route);
  await route();
  registerSW({
    immediate: true,
    onNeedRefresh() {},
    onOfflineReady() {
      toast('オフラインで使えるようになりました');
    },
  });
}

start().catch((e) => {
  console.error(e);
  root.textContent = `起動に失敗しました：${(e as Error).message}`;
});
