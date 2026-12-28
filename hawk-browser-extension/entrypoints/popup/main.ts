import { browser } from 'wxt/browser';
import { currentTarget } from '../../lib/api';
import { dragEnabled, quickSave } from '../../lib/preferences';
import { POPUP_PROGRESS, type SaveProgress } from '../../lib/save-progress';
import { progressCard } from '../../lib/progress-view';

const status = document.querySelector<HTMLElement>('#status')!;
const error = document.querySelector<HTMLElement>('#error')!;
const check = document.querySelector<HTMLButtonElement>('#check')!;
const collect = document.querySelector<HTMLButtonElement>('#collect')!;
let targetId = '';

const list = document.querySelector<HTMLElement>('#progress')!;
const cards = new Map<string, ReturnType<typeof progressCard>>();
const progress = browser.runtime.connect({ name: POPUP_PROGRESS });
progress.onMessage.addListener((task: SaveProgress) => {
  let view = cards.get(task.id);
  if (!view) {
    view = progressCard();
    cards.set(task.id, view);
    list.append(view.card);
  }
  view.update(task);
  if (task.stage === 'done' || task.stage === 'error') {
    cards.delete(task.id);
    const { card } = view;
    setTimeout(() => card.remove(), task.stage === 'error' ? 5000 : 1600);
  }
});
progress.onDisconnect.addListener(() => {
  cards.clear();
  list.replaceChildren();
});

for (const [id, item] of [
  ['drag', dragEnabled],
  ['quick', quickSave],
] as const) {
  const control = document.querySelector<HTMLInputElement>('#' + id)!;
  control.disabled = true;
  void item.getValue().then((value) => {
    control.checked = value;
    control.disabled = false;
  });
  control.addEventListener('change', () => void item.setValue(control.checked));
}

async function sendToPage(message: { type: 'hawk:page-ready' } | { type: 'hawk:collect-page'; targetId: string }) {
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab?.id !== undefined && (await browser.tabs.sendMessage(tab.id, message, { frameId: 0 })) === true) return true;
  } catch {
    // 安装前打开的标签页或受浏览器限制的页面没有内容脚本。
  }
  error.hidden = false;
  error.textContent = '当前页面未加载 hawk。请刷新网页，并确认扩展有权访问此网站。';
  return false;
}

async function refreshStatus() {
  check.disabled = collect.disabled = true;
  error.hidden = true;
  status.dataset.kind = 'wait';
  status.textContent = '检查连接中…';
  const ready = sendToPage({ type: 'hawk:page-ready' });
  try {
    const target = await currentTarget();
    targetId = target.target_id;
    status.textContent = '保存到 ' + target.label;
    status.dataset.kind = 'ok';
    collect.disabled = !(await ready);
  } catch (e) {
    status.textContent = e instanceof Error ? e.message : String(e);
    status.dataset.kind = 'err';
  } finally {
    check.disabled = false;
  }
}

collect.addEventListener('click', async () => {
  collect.disabled = true;
  if (await sendToPage({ type: 'hawk:collect-page', targetId })) window.close();
});
check.addEventListener('click', refreshStatus);
void refreshStatus();
