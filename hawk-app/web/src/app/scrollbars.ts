const fades = new WeakMap<HTMLElement, Animation>();
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

export function showScrollbar({ target }: Event): void {
  if (!(target instanceof HTMLElement)) return;

  // 每个滚动区独立计时。连续滚动时只把现有动画拨回等待期。
  const fade = fades.get(target);
  if (fade && fade.playState === 'running') {
    fade.currentTime = 0;
    return;
  }

  const animation = target.animate(
    { '--scrollbar-opacity': ['1', '0'] },
    { delay: 800, duration: reducedMotion.matches ? 0 : 180, easing: 'ease-out', fill: 'backwards' },
  );
  fades.set(target, animation);
}
