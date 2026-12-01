<script setup lang="ts">
// 连接密钥弹窗：创建态输入名称与密钥（可随机生成），确认后切换为二维码态；
// 从列表点二维码图标进入时直接显示二维码态。Esc/遮罩可关闭，底部确认按钮也关闭。
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { toDataURL } from 'qrcode';
import { useClipboard, useEventListener } from '@vueuse/core';
import { encodePairingPayload, lanPairingPayload } from '../pairing';
import { useLanSettingsStore, type LanAccessKey } from '../lanSettings';
import Icon from '@/shared/ui/Icon.vue';

const props = defineProps<{
  existing?: LanAccessKey | null;
  defaultName: string;
  urls: string[];
  libraryId: string;
}>();

const emit = defineEmits<{ close: [] }>();

const lan = useLanSettingsStore();
const result = ref<LanAccessKey | null>(props.existing ?? null);
const name = ref(props.defaultName);
const secret = ref('');
const busy = ref(false);
const error = ref('');
const qrDataUrl = ref('');
const qrError = ref('');
const copied = ref('');
const nameInput = ref<HTMLInputElement | null>(null);
const { copy } = useClipboard({ legacy: true });

// 只有按下与抬起都落在遮罩上才关闭：在输入框里选文本、拖到窗口外松手时
// 浏览器会把 click 目标归到共同祖先（遮罩），用 click.self 会误关弹窗。
let downOnMask = false;

function onMaskDown(e: PointerEvent): void {
  downOnMask = e.target === e.currentTarget;
}

function onMaskUp(e: PointerEvent): void {
  if (downOnMask && e.target === e.currentTarget) {
    emit('close');
  }
  downOnMask = false;
}

const secretValid = computed(() => secret.value.trim().length >= 12);
const canCreate = computed(() => name.value.trim().length > 0 && secretValid.value && !busy.value);

function randomSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return 'hk-' + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function generateSecret(): void {
  secret.value = randomSecret();
  error.value = '';
}

async function create(): Promise<void> {
  if (!canCreate.value) {
    return;
  }
  busy.value = true;
  error.value = '';
  try {
    const key = await lan.addDeviceKey(name.value.trim(), secret.value.trim());
    if (!key) {
      error.value = lan.error ?? '创建密钥失败';
      return;
    }
    result.value = key;
  } finally {
    busy.value = false;
  }
}

async function renderQr(): Promise<void> {
  const key = result.value;
  if (!key) {
    return;
  }
  qrDataUrl.value = '';
  qrError.value = '';
  if (!key.access_key) {
    qrError.value = '该密钥创建于旧版本，明文不可恢复；删除后重新创建即可显示二维码。';
    return;
  }
  if (props.urls.length === 0) {
    qrError.value = '未检测到局域网地址；请确认本机已连接网络。';
    return;
  }
  try {
    const payload = encodePairingPayload(lanPairingPayload(props.urls, key.access_key, props.libraryId));
    qrDataUrl.value = await toDataURL(payload, {
      width: 480,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#000000', light: '#ffffff' },
    });
  } catch (e) {
    qrError.value = e instanceof Error ? e.message : '二维码生成失败';
  }
}

async function copyKey(): Promise<void> {
  if (!result.value?.access_key) {
    return;
  }
  await copy(result.value.access_key);
  copied.value = '已复制';
  window.setTimeout(() => {
    if (copied.value === '已复制') {
      copied.value = '';
    }
  }, 1500);
}

watch([result, () => props.urls.join('|'), () => props.libraryId], () => void renderQr(), { immediate: true });

onMounted(async () => {
  document.body.classList.add('lan-key-open');
  if (!result.value) {
    await nextTick();
    nameInput.value?.focus();
    // 弹窗刚插入时按钮点击的焦点收尾可能晚于 onMounted，补一次延迟聚焦。
    window.setTimeout(() => {
      if (!result.value) {
        nameInput.value?.focus();
      }
    }, 50);
  }
});
onUnmounted(() => document.body.classList.remove('lan-key-open'));

useEventListener(
  window,
  'keydown',
  (e) => {
    if (e.key !== 'Escape') {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    emit('close');
  },
  { capture: true },
);
</script>

<template>
  <Teleport to="body">
    <div class="key-mask" @pointerdown="onMaskDown" @pointerup="onMaskUp">
      <div class="key-dialog" role="dialog" aria-modal="true" :aria-label="result ? '连接密钥' : '创建连接密钥'">
        <header class="key-head">
          <span class="key-title">{{ result ? '连接密钥' : '创建连接密钥' }}</span>
          <button class="icon-btn" title="关闭 (Esc)" @click="emit('close')">
            <Icon name="close" :size="14" />
          </button>
        </header>

        <div v-if="!result" class="key-body">
          <div class="key-field">
            <label class="key-label" for="lan-key-name">名称</label>
            <input
              id="lan-key-name"
              ref="nameInput"
              v-model="name"
              type="text"
              autocomplete="off"
              spellcheck="false"
              autofocus
              placeholder="例如：我的手机"
              @pointerdown.stop
            />
          </div>
          <div class="key-field">
            <label class="key-label" for="lan-key-secret">密钥</label>
            <div class="secret-row">
              <input id="lan-key-secret" v-model="secret" type="text" autocomplete="off" spellcheck="false" placeholder="至少 12 个字符" @pointerdown.stop />
              <button class="dice-btn" type="button" title="随机生成密钥" @click="generateSecret">
                <Icon name="dice" :size="16" />
              </button>
            </div>
          </div>
          <p class="key-hint">自定义密钥至少 12 个字符；点右侧筛子按钮随机生成。</p>
          <p v-if="error" class="key-error">{{ error }}</p>
        </div>

        <div v-else class="key-body qr-view">
          <div class="qr-name">{{ result.label }}</div>
          <div class="qr-card">
            <img v-if="qrDataUrl" :src="qrDataUrl" alt="连接密钥二维码" />
            <div v-else class="qr-placeholder">{{ qrError || '正在生成二维码…' }}</div>
          </div>
          <div class="secret-line">
            <code class="secret-value">{{ result.access_key || '明文不可恢复' }}</code>
            <button v-if="result.access_key" class="copy-btn" title="复制密钥" @click="copyKey">
              <Icon name="copy" :size="14" />
            </button>
          </div>
          <p class="key-hint">{{ urls.length > 0 ? '目标地址：' + urls.join(' / ') : '未检测到局域网地址' }}</p>
          <p v-if="copied" class="copied">{{ copied }}</p>
        </div>

        <footer class="key-actions">
          <template v-if="!result">
            <button @click="emit('close')">取消</button>
            <button class="primary" :disabled="!canCreate" @click="create">{{ busy ? '创建中…' : '确认' }}</button>
          </template>
          <button v-else class="primary" @click="emit('close')">确认</button>
        </footer>
      </div>
    </div>
  </Teleport>
</template>

<style src="./settings-shared.css"></style>

<style scoped>
.key-mask {
  position: fixed;
  inset: 0;
  z-index: 260;
  display: grid;
  place-items: center;
  padding: 16px;
  background: rgba(0, 0, 0, 0.56);
  -webkit-app-region: no-drag;
}
.key-dialog {
  width: min(400px, 100%);
  max-height: 86vh;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border);
  border-radius: 11px;
  background: var(--bg-1);
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.45);
  -webkit-app-region: no-drag;
}
.key-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--border);
}
.key-title {
  font-size: 14px;
  font-weight: 600;
}
.key-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  overflow-y: auto;
}
.key-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.key-label {
  color: var(--fg-1);
  font-size: 12px;
}
.key-field input {
  width: 100%;
  padding: 7px 9px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-2);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  cursor: text;
  pointer-events: auto;
  caret-color: var(--fg-0);
  -webkit-user-select: text;
  user-select: text;
  -webkit-app-region: no-drag;
}
.key-field input:focus {
  border-color: var(--accent);
  outline: 1px solid var(--accent);
  outline-offset: -1px;
}
.secret-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.secret-row input {
  flex: 1;
  min-width: 0;
}
.dice-btn,
.copy-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 30px;
  height: 30px;
  padding: 0;
  color: var(--fg-1);
}
.key-hint {
  margin: 0;
  color: var(--fg-1);
  font-size: 11px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.key-error {
  margin: 0;
  color: var(--danger);
  font-size: 12px;
}
.qr-view {
  align-items: center;
}
.qr-name {
  font-size: 14px;
  font-weight: 600;
  text-align: center;
  overflow-wrap: anywhere;
}
.qr-card {
  width: 220px;
  height: 220px;
  display: grid;
  place-items: center;
  border-radius: 8px;
  background: #fff;
  overflow: hidden;
}
.qr-card img {
  width: 100%;
  height: 100%;
  object-fit: contain;
}
.qr-placeholder {
  padding: 12px;
  color: var(--danger);
  font-size: 12px;
  line-height: 1.5;
  text-align: center;
}
.secret-line {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 7px 9px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-2);
}
.secret-value {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
}
.copied {
  margin: 0;
  color: var(--accent);
  font-size: 11px;
}
.key-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 14px;
  border-top: 1px solid var(--border);
}
.key-actions button {
  padding: 5px 12px;
  font-size: 12px;
}
.key-actions .primary {
  border-color: var(--accent);
  background: var(--accent);
  color: #fff;
}
.key-actions .primary:disabled {
  opacity: 0.5;
}
</style>
