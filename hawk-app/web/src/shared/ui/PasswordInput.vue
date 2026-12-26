<script setup lang="ts">
import { ref, watch } from 'vue';
import { useEventListener } from '@vueuse/core';
import Icon from './Icon.vue';

defineOptions({ inheritAttrs: false });
const props = defineProps<{ label: string; busy: boolean }>();
const value = defineModel<string>({ required: true });
const input = ref<HTMLInputElement>();
const visible = ref(false);

function hide() {
  visible.value = false;
}

function onFocusOut(event: FocusEvent) {
  if (!(event.relatedTarget instanceof Node && (event.currentTarget as HTMLElement).contains(event.relatedTarget))) hide();
}

watch(() => props.busy, hide);
useEventListener(window, 'blur', hide);
defineExpose({
  focus(select = false) {
    input.value?.focus();
    if (select) input.value?.select();
  },
});
</script>

<template>
  <div class="password-input" @focusout="onFocusOut">
    <input
      ref="input"
      v-model="value"
      :type="visible ? 'text' : 'password'"
      :aria-label="label"
      :readonly="busy"
      autocapitalize="none"
      autocorrect="off"
      spellcheck="false"
      required
      v-bind="$attrs"
    />
    <button
      type="button"
      :title="visible ? '隐藏密码' : '显示密码'"
      :aria-label="(visible ? '隐藏' : '显示') + label"
      :disabled="busy"
      @mousedown.prevent="input?.focus()"
      @click="visible = !visible"
    >
      <Icon :name="visible ? 'eyeOff' : 'eye'" :size="16" />
    </button>
  </div>
</template>

<style scoped>
.password-input {
  position: relative;
  min-width: 0;
}

input {
  width: 100%;
  height: 38px;
  padding: 0 40px 0 11px;
  border-radius: 8px;
  background: var(--bg-0);
  color: var(--fg-0);
  font-size: 14px;
}

input:focus {
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 15%, transparent);
}

input[aria-invalid='true'] {
  border-color: var(--danger);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--danger) 12%, transparent);
}

input::-ms-reveal {
  display: none;
}

button {
  position: absolute;
  inset: 1px 1px 1px auto;
  display: grid;
  place-items: center;
  width: 36px;
  padding: 0;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--fg-1);
}

button:is(:hover, :focus-visible) {
  color: var(--fg-0);
}

@media (pointer: coarse) {
  input {
    height: 44px;
    font-size: 16px;
    padding-right: 46px;
  }

  button {
    width: 42px;
  }
}
</style>
