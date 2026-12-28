import { describeProgress, type SaveProgress } from './save-progress';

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
    card.dataset.stage = task.stage;
    if (title.textContent !== view.title) title.textContent = view.title;
    amount.textContent = view.percent === undefined ? '' : view.percent + '%';
    detail.textContent = view.detail;
    detail.title = view.detail;
    bar.hidden = task.stage === 'done' || task.stage === 'error';
    bar.setAttribute('aria-label', view.title);
    if (view.percent === undefined) bar.removeAttribute('value');
    else bar.value = view.percent;
  }
  return { card, update };
}
