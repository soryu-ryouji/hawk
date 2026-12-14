import { ref } from 'vue';
import { defineStore } from 'pinia';
import type { components } from '@/shared/api/schema';
import { errorText } from '@/shared/lib/storeUtil';
import { shell } from '@/shared/lib/platform';

export type LanAccessKey = components['schemas']['LanAccessKeyDto'];
export type LanKeyInfo = components['schemas']['LanKeyInfo'];
type LanSettings = components['schemas']['LanSettingsDto'];
type LanUpdate = components['schemas']['PutLanBody'];

export const useLanSettingsStore = defineStore('lanSettings', () => {
  const loaded = ref(false);
  const loading = ref(false);
  const saving = ref(false);
  const error = ref<string | null>(null);
  const enabled = ref(false);
  const peerEnabled = ref(false);
  const port = ref<number>();
  const peerPort = ref<number>();
  const keys = ref<LanKeyInfo[]>([]);
  const activePort = ref<number>();
  const activePeerPort = ref<number>();
  const webError = ref<string | null>(null);
  const peerError = ref<string | null>(null);
  const targetLibraryId = ref('');

  // 这里只保存 daemon 已确认的值，端口的编辑草稿由输入框持有。
  function apply(dto: LanSettings): void {
    enabled.value = dto.enabled;
    peerEnabled.value = dto.peer_enabled;
    port.value = dto.port;
    peerPort.value = dto.peer_port;
    keys.value = dto.keys;
    activePort.value = dto.active_port;
    activePeerPort.value = dto.peer_active_port;
    webError.value = dto.error ?? null;
    peerError.value = dto.peer_error ?? null;
    targetLibraryId.value = dto.target_library_id;
  }

  // 三个设置面板会同时挂载，共享一次读取。切库或收到更新时作废旧请求。
  let pending: Promise<void> | null = null;

  let generation = 0;
  function invalidate() {
    generation++;
    pending = null;
    saving.value = false;
    enabled.value = peerEnabled.value = false;
    activePort.value = activePeerPort.value = undefined;
    port.value = peerPort.value = undefined;
    error.value = webError.value = peerError.value = null;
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
        apply(dto);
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
    const current = generation;
    error.value = null;
    try {
      const key = await shell.lanCreateKey(accessKey ? { label, access_key: accessKey } : { label });
      if (current !== generation) return null;
      const { access_key: _secret, ...info } = key;
      // 签发会同时广播 lan.access.changed，事件可能早于创建响应。
      keys.value = [info, ...keys.value.filter((entry) => entry.id !== info.id)];
      return key;
    } catch (e) {
      if (current === generation) error.value = '创建设备密钥失败：' + errorText(e);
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

  async function toggle(id: 'web' | 'peer', on: boolean) {
    if (!(await save(id === 'web' ? { enabled: on } : { peer_enabled: on }))) throw new Error(error.value ?? '无法切换局域网服务');
  }

  async function save(patch: Partial<LanUpdate>): Promise<boolean> {
    if (saving.value || !loaded.value || port.value === undefined || peerPort.value === undefined) return false;
    const body = { enabled: enabled.value, peer_enabled: peerEnabled.value, port: port.value, peer_port: peerPort.value, ...patch };
    if (body.port === body.peer_port) {
      error.value = '网站端口与直连端口不能相同';
      return false;
    }
    if (body.enabled === enabled.value && body.peer_enabled === peerEnabled.value && body.port === port.value && body.peer_port === peerPort.value) return true;

    const current = generation;
    saving.value = true;
    error.value = null;
    try {
      if (patch.enabled && !keys.value.length && !(await addDeviceKey('局域网访问'))) return false;
      if (generation !== current) return false;
      const dto = await shell.lanSaveSettings(body);
      if (generation !== current) return false;
      // 签发密钥引发的后台读取可能晚于保存响应，不能还原旧状态。
      pending = null;
      loading.value = false;
      apply(dto);
      return true;
    } catch (e) {
      if (generation === current) error.value = `应用失败：${errorText(e)}`;
      return false;
    } finally {
      if (generation === current) saving.value = false;
    }
  }

  return {
    loaded,
    loading,
    saving,
    error,
    enabled,
    peerEnabled,
    port,
    peerPort,
    keys,
    activePort,
    activePeerPort,
    webError,
    peerError,
    targetLibraryId,
    load,
    invalidate,
    addDeviceKey,
    removeDeviceKey,
    save,
    toggle,
  };
});
