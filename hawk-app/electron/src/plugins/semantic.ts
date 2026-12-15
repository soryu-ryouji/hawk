import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { similarity, type SearchItem } from './vectors';

// 标签、分类、备注和路径段分别编码，避免随机文件名稀释描述，也能复用同一标签的向量。
function documents(items: SearchItem[]) {
  const result = new Map<string, { text: string; ids: Set<string> }>();
  for (const item of items) {
    const path = item.path.replace(/\.[^./\\]+$/, '').split(/[/\\]/);
    for (const field of [...(item.search_text ?? '').split('\n'), ...path]) {
      const text = field.trim().normalize('NFKC').slice(0, 1024);
      if (!/\p{L}/u.test(text) || /^[a-f0-9-]{24,}$/i.test(text)) continue;
      let doc = result.get(text);
      if (!doc) {
        doc = { text, ids: new Set() };
        result.set(text, doc);
      }
      doc.ids.add(item.id);
    }
  }
  const hashes = new Map<string, { text: string; ids: Set<string> }>();
  for (const doc of result.values()) hashes.set(createHash('sha256').update(doc.text).digest('hex'), doc);
  return hashes;
}

export class SemanticIndex {
  private db: DatabaseSync;
  constructor(
    file: string,
    private embed: (text: string) => Promise<Float32Array>,
  ) {
    this.db = new DatabaseSync(file);
    this.db.exec('CREATE TABLE IF NOT EXISTS phrases (hash TEXT PRIMARY KEY,data BLOB NOT NULL) WITHOUT ROWID');
  }

  private commit(batch: Map<string, Float32Array>, stale: string[] = []) {
    if (!stale.length && !batch.size) return;
    const remove = this.db.prepare('DELETE FROM phrases WHERE hash=?');
    const put = this.db.prepare('INSERT OR REPLACE INTO phrases VALUES(?,?)');
    this.db.exec('BEGIN');
    try {
      for (const hash of stale) remove.run(hash);
      for (const [key, vector] of batch) put.run(key, Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength));
      this.db.exec('COMMIT');
      batch.clear();
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  async sync(items: SearchItem[], progress: (done: number, total: number) => void) {
    const pending = documents(items);
    const total = pending.size;
    const stale: string[] = [];
    for (const { hash } of this.db.prepare('SELECT hash FROM phrases').iterate()) {
      if (!pending.delete(String(hash))) stale.push(String(hash));
    }
    const batch = new Map<string, Float32Array>();
    this.commit(batch, stale);
    let done = total - pending.size;
    progress(done, total);
    for (const [key, doc] of pending) {
      batch.set(key, await this.embed(doc.text));
      done++;
      if (batch.size >= 32 || done === total) {
        this.commit(batch);
        progress(done, total);
      }
    }
  }
  async scores(items: SearchItem[], query: string, syncRemaining?: () => void) {
    const vector = await this.embed(query);
    const scores = new Map<string, number>();
    // 始终以本次查询返回的字段为准，已移除的备注或范围外的路径即使仍在缓存也不能命中。
    const missing = documents(items);
    const score = (ids: Set<string>, data: Uint8Array) => {
      const value = similarity(data, vector);
      for (const id of ids) if (value > (scores.get(id) ?? 0)) scores.set(id, value);
    };
    for (const { hash, data } of this.db.prepare('SELECT hash,data FROM phrases').iterate()) {
      const doc = missing.get(String(hash));
      if (!doc) continue;
      score(doc.ids, data as Uint8Array);
      missing.delete(String(hash));
    }
    // 新写入的短语在查询时补算并缓存。留出固定时间，避免批量导入阻塞搜索。
    const deadline = performance.now() + 250;
    const fresh = new Map<string, Float32Array>();
    for (const [hash, { text, ids }] of missing) {
      if (performance.now() >= deadline) break;
      const embedding = await this.embed(text);
      fresh.set(hash, embedding);
      score(ids, new Uint8Array(embedding.buffer, embedding.byteOffset, embedding.byteLength));
    }
    const incomplete = fresh.size < missing.size;
    this.commit(fresh);
    if (incomplete) syncRemaining?.();
    return scores;
  }
  close() {
    this.db.close();
  }
}
