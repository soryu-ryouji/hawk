import { browser } from 'wxt/browser';
import { currentTarget } from '../../lib/api';
import { dragEnabled, quickSave } from '../../lib/preferences';
import { POPUP_PROGRESS, type SaveProgress } from '../../lib/save-progress';
import { progressCard, trackProgress } from '../../lib/progress-view';

const status = document.querySelector<HTMLElement>('#status')!;
const error = document.querySelector<HTMLElement>('#error')!;
const check = document.querySelector<HTMLButtonElement>('#check')!;
const collect = document.querySelector<HTMLButtonElement>('#collect')!;
let targetId = '';

const tasks = document.querySelector<HTMLElement>('#tasks')!;
const count = document.querySelector<HTMLElement>('#task-count')!;
const list = document.querySelector<HTMLElement>('#progress')!;
const cards = new Map<string, ReturnType<typeof taskCard>>();
const progress = browser.runtime.connect({ name: POPUP_PROGRESS });

function updateCount() {
  tasks.hidden = list.childElementCount === 0;
  count.textContent = String(list.childElementCount);
}

function taskCard(id: string) {
  const { card, update } = progressCard();
  card.setAttribute('role', 'listitem');
  const footer = document.createElement('div');
  footer.className = 'task-footer';
  footer.innerHTML = `
    <div class="task-info"><span class="source"></span><span class="destination"></span></div>
    <div class="actions"><button type="button"></button><button type="button" data-action="cancel"></button></div>`;
  card.append(footer);
  const source = footer.querySelector<HTMLElement>('.source')!;
  const destination = footer.querySelector<HTMLElement>('.destination')!;
  const actions = footer.querySelector<HTMLElement>('.actions')!;
  const primary = actions.querySelector('button')!;
  const cancel = actions.querySelector<HTMLButtonElement>('[data-action="cancel"]')!;
  primary.onclick = () => progress.postMessage({ id, action: primary.dataset.action });
  cancel.onclick = () => progress.postMessage({ id, action: 'cancel' });

  const tracker = trackProgress((task) => {
    update(task);
    source.textContent = source.title = task.sourceLabel ?? '';
    destination.textContent = destination.title = task.destination ? '保存到 ' + task.destination : '';
    // 复用按钮，进度更新时保留键盘焦点。入库后不能再中断桌面端写入。
    if (task.stage === 'paused') {
      primary.dataset.action = 'resume';
      primary.textContent = '继续';
    } else if (task.stage === 'error' && task.canRetry !== false) {
      primary.dataset.action = 'retry';
      primary.textContent = '重试';
    } else if (['prepare', 'download', 'convert', 'retrying'].includes(task.stage)) {
      primary.dataset.action = 'pause';
      primary.textContent = '暂停';
    } else {
      actions.remove();
      return;
    }
    cancel.textContent = task.stage === 'error' ? '移除' : '取消';
    if (!actions.parentNode) footer.append(actions);
  });
  return { card, ...tracker };
}

progress.onMessage.addListener((task: SaveProgress) => {
  let view = cards.get(task.id);
  if (!view) {
    view = taskCard(task.id);
    cards.set(task.id, view);
    list.prepend(view.card);
    updateCount();
  }
  view.update(task);
  if (task.stage === 'done' || task.stage === 'cancelled' || (task.stage === 'error' && task.canRetry === false)) {
    cards.delete(task.id);
    const { card } = view;
    list.append(card);
    setTimeout(() => {
      card.remove();
      updateCount();
    }, task.stage === 'error' ? 5000 : 1600);
  }
});
progress.onDisconnect.addListener(() => {
  void browser.runtime.lastError;
  for (const view of cards.values()) view.stop();
  cards.clear();
  list.replaceChildren();
  updateCount();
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
