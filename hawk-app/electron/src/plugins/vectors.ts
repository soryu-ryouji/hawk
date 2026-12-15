import { DatabaseSync } from 'node:sqlite';
import { Buffer } from 'node:buffer';
import { rerank, baseThresholds, textMatcher, type Candidate } from './relevance';

export interface SearchItem {
  id: string;
  path: string;
  search_text?: string;
}
function similarity(bytes: Uint8Array, query: Float32Array) {
  if (bytes.byteLength !== query.byteLength) return -1;
  const v = new Float32Array(bytes.buffer, bytes.byteOffset, query.length);
  let score = 0;
  for (let i = 0; i < v.length; i++) score += query[i] * v[i];
  return score;
}

export function unit(vector: Float32Array) {
  let sum = 0;
  for (const x of vector) sum += x * x;
  if (!Number.isFinite(sum) || sum <= 0) throw new Error('模型返回了无效特征');
  const norm = Math.sqrt(sum);
  return vector.map((x) => x / norm);
}

// 按内容 ID 保存，每份图片只编码一次，主库与缓存都不存用户的查询文本和参考图。
export class VectorIndex {
  private db: DatabaseSync;
  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec('CREATE TABLE IF NOT EXISTS vectors (id TEXT PRIMARY KEY, data BLOB NOT NULL) WITHOUT ROWID');
  }
  reconcile(visible: Set<string>) {
    const missing = new Set(visible);
    const remove = this.db.prepare('DELETE FROM vectors WHERE id=?');
    const stale: string[] = [];
    for (const row of this.db.prepare('SELECT id FROM vectors').iterate()) {
      const id = String(row.id);
      if (!missing.delete(id)) stale.push(id);
    }
    if (stale.length) {
      this.db.exec('BEGIN');
      try {
        for (const id of stale) remove.run(id);
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
    }
    return [...missing];
  }
  put(id: string, embedding: Float32Array) {
    this.db.prepare('INSERT OR REPLACE INTO vectors(id,data) VALUES (?,?)').run(id, Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength));
  }
  rank(items: SearchItem[], query: Float32Array, options: { text?: string; source?: string } = {}, thresholds = baseThresholds) {
    const matcher = options.text ? textMatcher(options.text) : undefined;
    const visible = new Map<string, Candidate>();
    for (const item of items) {
      if (item.id === options.source) continue;
      const match = matcher ? matcher(item.path + '\n' + (item.search_text ?? '')) : 0;
      const current = visible.get(item.id);
      if (current) current.match = Math.max(current.match, match);
      else visible.set(item.id, { id: item.id, visual: -1, match });
    }
    for (const row of this.db.prepare('SELECT id,data FROM vectors').iterate()) {
      const candidate = visible.get(String(row.id));
      if (!candidate) continue;
      candidate.visual = similarity(row.data as Uint8Array, query);
    }
    return rerank([...visible.values()], matcher ? 'text' : 'image', thresholds);
  }
  close() {
    this.db.close();
  }
}
