import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import type { components } from '@/shared/api/schema';
import { errorText } from '@/shared/lib/storeUtil';
import { shell } from '@/shared/lib/platform';

export type LanAccessKey = components['schemas']['LanAccessKeyDto'];
export type LanKeyInfo = components['schemas']['LanKeyInfo'];
type LanSettings = components['schemas']['LanSettingsDto'];

export const useLanSettingsStore = defineStore('lanSettings', () => {
  const loaded = ref(false);
  const loading = ref(false);
  const saving = ref(false);
  const error = ref<string | null>(null);
  const enabled = ref(false);
  const port = ref('27372');
  const peerPort = ref('27375');
  const keys = ref<LanKeyInfo[]>([]);
  const active = ref(false);
  const peerActive = ref(false);
  const peerError = ref<string | null>(null);
  const targetLibraryId = ref('');

  const portValid = computed(() => validPort(port.value));
  const peerPortValid = computed(() => validPort(peerPort.value));
  const PORT_ERROR = '端口须为 1–65535 之间的数字';

  function validPort(value: string): boolean {
    return /^\d+$/.test(value.trim()) && Number(value) >= 1 && Number(value) <= 65535;
  }

  function apply(dto: LanSettings, keepForm = false): void {
    if (!keepForm) {
      enabled.value = dto.enabled;
      port.value = String(dto.port);
      peerPort.value = String(dto.peer_port);
    }
    keys.value = dto.keys;
    active.value = dto.active;
    peerActive.value = dto.peer_active;
    peerError.value = dto.peer_error ?? null;
    targetLibraryId.value = dto.target_library_id;
  }

  // 三个设置面板会同时挂载，共享一次读取。切库或收到更新时作废旧请求。
  let pending: Promise<void> | null = null;

  function invalidate() {
    pending = null;
    loaded.value = false;
    loading.value = false;
    keys.value = [];
    targetLibraryId.value = '';
  }

  function load(force = false): Promise<void> {
    if (!force) {
      if (pending) return pending;
      if (loaded.value) return Promise.resolve();
    }
    loading.value = true;
    error.value = null;
    const request = shell
      .lanGetSettings()
      .then((dto) => {
        if (pending !== request) return;
        // 密钥变更不覆盖用户正在编辑的网站开关和端口。
        apply(dto, loaded.value && dto.target_library_id === targetLibraryId.value);
        loaded.value = true;
      })
      .catch((e) => {
        if (pending === request) error.value = `读取设置失败：${errorText(e)}`;
      })
      .finally(() => {
        if (pending === request) {
          pending = null;
          loading.value = false;
        }
      });
    pending = request;
    return request;
  }

  /** 签发与配对共用同一个注册表。明文只交给弹窗，列表仅缓存元数据。 */
  async function addDeviceKey(label: string, accessKey = ''): Promise<LanAccessKey | null> {
    error.value = null;
    try {
      const key = await shell.lanCreateKey(accessKey ? { label, access_key: accessKey } : { label });
      const { access_key: _secret, ...info } = key;
      // 签发会同时广播 lan.access.changed，事件可能早于创建响应。
      keys.value = [info, ...keys.value.filter((entry) => entry.id !== info.id)];
      return key;
    } catch (e) {
      error.value = '创建设备密钥失败：' + errorText(e);
      return null;
    }
  }

  async function removeDeviceKey(id: string): Promise<boolean> {
    error.value = null;
    try {
      await shell.lanDeleteKey(id);
      keys.value = keys.value.filter((key) => key.id !== id);
      return true;
    } catch (e) {
      error.value = '删除设备密钥失败：' + errorText(e);
      return false;
    }
  }

  async function save(): Promise<boolean> {
    if (saving.value) {
      return false;
    }
    if (!portValid.value || !peerPortValid.value) {
      error.value = PORT_ERROR;
      return false;
    }
    if (port.value.trim() === peerPort.value.trim()) {
      error.value = '网站端口与 hawk-app 直连端口不能相同';
      return false;
    }
    saving.value = true;
    error.value = null;
    try {
      const body = { enabled: enabled.value, port: Number(port.value), peer_port: Number(peerPort.value) };
      if (body.enabled && keys.value.length === 0 && !(await addDeviceKey('局域网访问'))) {
        return false;
      }
      apply(await shell.lanSaveSettings(body));
      loaded.value = true;
      return true;
    } catch (e) {
      error.value = `应用失败：${errorText(e)}`;
      return false;
    } finally {
      saving.value = false;
    }
  }

  return {
    loaded,
    loading,
    saving,
    error,
    enabled,
    port,
    peerPort,
    keys,
    active,
    peerActive,
    peerError,
    targetLibraryId,
    portValid,
    peerPortValid,
    PORT_ERROR,
    load,
    invalidate,
    addDeviceKey,
    removeDeviceKey,
    save,
  };
});
