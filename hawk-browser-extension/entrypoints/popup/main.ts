import { browser } from 'wxt/browser';
import { currentTarget } from '../../lib/api';
import { dragEnabled, quickSave } from '../../lib/preferences';

const status = document.querySelector<HTMLElement>('#status')!;
const error = document.querySelector<HTMLElement>('#error')!;
const check = document.querySelector<HTMLButtonElement>('#check')!;
const collect = document.querySelector<HTMLButtonElement>('#collect')!;
let targetId = '';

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

async function refreshStatus() {
  check.disabled = collect.disabled = true;
  error.hidden = true;
  status.dataset.kind = 'wait';
  status.textContent = '检查连接中…';
  try {
    const target = await currentTarget();
    targetId = target.target_id;
    status.textContent = '保存到 ' + target.label;
    status.dataset.kind = 'ok';
    collect.disabled = false;
  } catch (e) {
    status.textContent = e instanceof Error ? e.message : String(e);
    status.dataset.kind = 'err';
  } finally {
    check.disabled = false;
  }
}

collect.addEventListener('click', async () => {
  collect.disabled = true;
  try {
    const [tab] = await browser.tabs.query({
      active: true,
      currentWindow: true,
    });
    if (tab?.id === undefined) throw new Error();
    await browser.tabs.sendMessage(tab.id, { type: 'hawk:collect-page', targetId }, { frameId: 0 });
    window.close();
  } catch {
    error.hidden = false;
    error.textContent = '请在普通网页中使用。刚安装扩展时，请先刷新网页。';
    collect.disabled = false;
  }
});
check.addEventListener('click', refreshStatus);
void refreshStatus();
