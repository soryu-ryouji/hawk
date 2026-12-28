import { describeProgress, type SaveProgress } from './save-progress';

// 后台只在进入重试等待或重新连接时发送剩余时间。界面倒计时不改变任务状态。
export function trackProgress(render: (task: SaveProgress) => void) {
  let timer: number | undefined;
  function stop() {
    window.clearTimeout(timer);
  }
  function update(task: SaveProgress) {
    stop();
    render(task);
    if (task.stage !== 'retrying' || task.delayMs <= 0) return;
    const deadline = performance.now() + task.delayMs;
    timer = window.setTimeout(() => {
      update({ ...task, delayMs: Math.max(0, deadline - performance.now()) });
    }, task.delayMs % 1000 || 1000);
  }
  return { update, stop };
}

export function progressCard() {
  const card = document.createElement('div');
  card.className = 'hawk-progress';
  card.innerHTML = `
    <strong role="status"></strong><b></b>
    <progress max="100"></progress>
    <small></small>`;
  const title = card.querySelector('strong')!;
  const amount = card.querySelector('b')!;
  const bar = card.querySelector('progress')!;
  const detail = card.querySelector('small')!;

  function update(task: SaveProgress) {
    const view = describeProgress(task);
    card.dataset.id = task.id;
    card.dataset.stage = task.stage;
    if (title.textContent !== view.title) title.textContent = view.title;
    amount.textContent = view.percent === undefined ? '' : view.percent + '%';
    detail.textContent = view.detail;
    detail.title = view.detail;
    const waiting = task.stage === 'paused' || task.stage === 'retrying';
    bar.hidden = task.stage === 'done' || task.stage === 'error' || task.stage === 'cancelled' || (waiting && view.percent === undefined);
    bar.setAttribute('aria-label', view.title);
    if (view.percent === undefined) bar.removeAttribute('value');
    else bar.value = view.percent;
  }
  return { card, update };
}
