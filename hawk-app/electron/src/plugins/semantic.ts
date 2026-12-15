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

  async sync(items: SearchItem[], progress: (done: number, total: number) => void) {
    const pending = documents(items);
    const total = pending.size;
    const stale: string[] = [];
    for (const { hash } of this.db.prepare('SELECT hash FROM phrases').iterate()) {
      if (!pending.delete(String(hash))) stale.push(String(hash));
    }
    const remove = this.db.prepare('DELETE FROM phrases WHERE hash=?');
    const put = this.db.prepare('INSERT OR REPLACE INTO phrases VALUES(?,?)');
    const batch = new Map<string, Float32Array>();
    const commit = () => {
      this.db.exec('BEGIN');
      try {
        for (const hash of stale) remove.run(hash);
        for (const [key, vector] of batch) put.run(key, Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength));
        this.db.exec('COMMIT');
        stale.length = 0;
        batch.clear();
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    };
    if (stale.length) commit();
    let done = total - pending.size;
    progress(done, total);
    for (const [key, doc] of pending) {
      batch.set(key, await this.embed(doc.text));
      done++;
      if (batch.size >= 32 || done === total) {
        commit();
        progress(done, total);
      }
    }
  }
  async scores(items: SearchItem[], query: string) {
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
    // 少量刚编辑的字段即时可查，首次大库建索引时不让前台查询等待整批计算。
    if (missing.size <= 8)
      for (const { text, ids } of missing.values()) {
        const embedding = await this.embed(text);
        score(ids, new Uint8Array(embedding.buffer, embedding.byteOffset, embedding.byteLength));
      }
    return scores;
  }
  close() {
    this.db.close();
  }
}
