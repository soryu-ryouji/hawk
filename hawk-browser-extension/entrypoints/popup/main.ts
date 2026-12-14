import { currentTarget } from '../../lib/api';

const status = document.querySelector<HTMLElement>('#status')!;
const label = status.querySelector<HTMLElement>('.status-text')!;
const check = document.querySelector<HTMLButtonElement>('#check')!;

async function refreshStatus() {
  check.disabled = true;
  status.dataset.kind = 'wait';
  label.textContent = '检查连接中…';
  try {
    const target = await currentTarget();
    label.textContent = '已连接 · ' + target.label;
    status.dataset.kind = 'ok';
  } catch (error) {
    label.textContent = error instanceof Error ? error.message : String(error);
    status.dataset.kind = 'err';
  } finally {
    label.title = label.textContent ?? '';
    check.disabled = false;
  }
}

check.addEventListener('click', refreshStatus);
void refreshStatus();
