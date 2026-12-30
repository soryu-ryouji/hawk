// 仅缓存 LAN 桌面端的公开列表，不保存访问凭证、锁票据或带解锁票据取得的结果。
const prefix = 'hawk:metadata:v1:';
const ttl = 30_000;
const maxChars = 1_500_000;
let scope = '';
let enabled = false;
let generation = 0;
let lockFree = false;

export function setMetadataEnabled(value: boolean) {
  enabled = value;
  generation++;
}
export function switchMetadataScope(value: string) {
  scope = value;
  enabled = false;
  lockFree = false;
  generation++;
}
export function setLockFree(value: boolean) {
  lockFree = value;
  if (!value) void clearMetadataCache();
}
function entries() {
  return Object.keys(localStorage).filter((k) => k.startsWith(prefix));
}
export async function clearMetadataCache(all = false) {
  generation++;
  if (!scope && !all) return;
  try {
    for (const key of entries()) if (all || key.startsWith(prefix + scope + ':')) localStorage.removeItem(key);
  } catch {
    /* 关闭持久化时始终走远端 */
  }
}
export function cacheableMetadata(method: string, path: string) {
  return method === 'GET'
    ? /^\/api\/v1\/(?:(?:folder|category|tag)\/list|item\/detail|library\/counts)$/.test(path)
    : method === 'POST' && ['/api/v1/item/list', '/api/v1/item/skeleton'].includes(path);
}
export async function digest(value: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
export async function metadataEntry(request: string) {
  if (!scope || !enabled || !lockFree) return;
  const epoch = generation;
  try {
    const key = prefix + scope + ':' + (await digest(request));
    if (generation !== epoch) return;
    const raw = localStorage.getItem(key);
    if (raw) {
      const age = Date.now() - Number(raw.slice(0, 13));
      if (age >= 0 && age < ttl) return { data: JSON.parse(raw.slice(13)) };
      localStorage.removeItem(key);
    }
    return {
      save(data: unknown) {
        if (generation !== epoch) return;
        try {
          const value = Date.now() + JSON.stringify(data);
          if (value.length > maxChars) return;
          const records = entries()
            .map((k) => ({ k, v: localStorage.getItem(k) ?? '' }))
            .sort((a, b) => Number(a.v.slice(0, 13)) - Number(b.v.slice(0, 13)));
          let size = records.reduce((n, record) => n + record.v.length, value.length);
          for (const { k, v } of records) {
            if (size <= maxChars && Date.now() - Number(v.slice(0, 13)) < ttl) break;
            localStorage.removeItem(k);
            size -= v.length;
          }
          localStorage.setItem(key, value);
        } catch {
          /* 达到配额也不影响当前请求 */
        }
      },
    };
  } catch {
    return;
  }
}
