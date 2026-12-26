<script setup lang="ts">
import { ref, useId, useTemplateRef, watch } from 'vue';
import { useEventListener } from '@vueuse/core';
import Icon from '@/shared/ui/Icon.vue';

const props = defineProps<{ name: string; value?: string; icon?: 'star' | 'size' | 'file'; color?: string }>();
const emit = defineEmits<{ open: []; clear: [] }>();
const id = useId();
const trigger = useTemplateRef('trigger');
const panel = useTemplateRef('panel');
const open = ref(false);

function close() {
  if (open.value) panel.value?.hidePopover();
}

function clear() {
  close();
  if (props.value) emit('clear');
}

// 原生 popover 处理同级互斥、外点和 Esc。只在打开时创建选项，避免常驻统计整个库。
function onToggle(event: Event) {
  open.value = (event as ToggleEvent).newState === 'open';
  if (open.value) {
    emit('open');
    // beforetoggle 触发时弹层还没进入顶层，读取到的宽度为零。
    requestAnimationFrame(position);
  }
}

function position() {
  if (!open.value) return;
  const anchor = trigger.value?.getBoundingClientRect();
  const el = panel.value;
  if (!el || !anchor) return;
  el.style.left = Math.max(6, Math.min(anchor.left, window.innerWidth - el.offsetWidth - 6)) + 'px';
  el.style.top = anchor.bottom + 4 + 'px';
  el.style.maxHeight = Math.max(0, window.innerHeight - anchor.bottom - 12) + 'px';
  el.querySelector<HTMLElement>('[aria-checked="true"]')?.scrollIntoView({ block: 'nearest' });
}

function step(event: KeyboardEvent) {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  const options = Array.from(panel.value?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:enabled') ?? []);
  if (!options.length) return;
  event.preventDefault();
  const current = options.indexOf(document.activeElement as HTMLButtonElement);
  const index = event.key === 'ArrowDown' ? current + 1 : current <= 0 ? options.length - 1 : current - 1;
  options[index % options.length].focus();
}

// 选中尺寸档位后标签会变宽，在窄屏上可能换到下一行。
watch(() => props.value, position, { flush: 'post' });
useEventListener(window, 'resize', position);
</script>

<template>
  <div class="filter-chip" :class="{ active: value, expanded: open }" @contextmenu.prevent="clear">
    <button ref="trigger" type="button" class="chip" :title="name + '筛选'" :aria-expanded="open" :popovertarget="id" @keydown="step">
      <Icon v-if="icon" :name="icon" :size="14" />
      <span v-else class="color" :style="{ background: color }" />
      <span class="label">{{ value ?? name }}</span>
      <Icon v-if="!value" class="arrow" name="chevronDown" :size="11" />
    </button>
    <button v-if="value" type="button" class="clear" :title="'清除' + name + '筛选'" @click="clear"><Icon name="close" :size="12" /></button>
    <div
      :id="id"
      ref="panel"
      popover="auto"
      class="filter-panel"
      :class="{ open }"
      :aria-label="name + '筛选'"
      @beforetoggle="onToggle"
      @keydown="step"
      @contextmenu.stop
    >
      <slot v-if="open" :close="close" />
    </div>
  </div>
</template>

<style scoped>
.filter-chip {
  display: flex;
  align-items: center;
  min-width: 0;
  max-width: 100%;
  border-radius: 5px;
  color: #c7c8cc;
}
.filter-chip.expanded {
  background: var(--selected);
}
.filter-chip.active {
  background: color-mix(in srgb, var(--accent) 15%, transparent);
  color: #79baff;
}
.chip,
.clear {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-width: 0;
  height: 26px;
  padding: 0 7px;
  border: none;
  background: transparent;
  font-size: 12px;
  color: inherit;
}
.label {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.arrow {
  opacity: 0.6;
}
.active .chip {
  padding-right: 3px;
}
.clear {
  flex: none;
  width: 22px;
  padding: 0;
}
.color {
  flex: none;
  width: 13px;
  height: 13px;
  border-radius: 50%;
  box-shadow: inset 0 0 0 1px #ffffff26;
  background: conic-gradient(#ff7474, #ffd585, #74d685, #59b4ff, #ad8bff, #ff7474);
}
@media (hover: hover) {
  .filter-chip:not(.active):hover,
  .active .chip:hover,
  .clear:hover {
    background: var(--hover);
    color: var(--fg-0);
  }
}
.filter-panel {
  position: fixed;
  inset: auto;
  margin: 0;
  padding: 4px;
  width: max-content;
  min-width: 164px;
  max-width: calc(100vw - 12px);
  overflow-y: auto;
  overscroll-behavior: contain;
  color: var(--fg-0);
  background: var(--bg-2);
  border: 1px solid var(--popup-border);
  border-radius: 9px;
  box-shadow: var(--popup-shadow);
}
@media (pointer: coarse) {
  .chip,
  .clear {
    height: 34px;
  }
  .clear {
    width: 28px;
  }
}
@container (max-width: 420px) {
  .arrow {
    display: none;
  }
  .chip {
    padding-inline: 5px;
    gap: 4px;
  }
}
</style>
