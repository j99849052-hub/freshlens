import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { AnnotationCache, type CacheClock } from './cache.ts';

/**
 * 带落盘的标注缓存：重启后仍能复用已验证的判定，减少重复检索与模型调用。
 * 写入采用 100ms 合并 + 临时文件重命名，避免长页面逐句写盘。
 */
export class FileAnnotationCache<T> extends AnnotationCache<T> {
  private readonly filePath: string;
  private saveTimer?: ReturnType<typeof setTimeout>;

  constructor(filePath: string, ttlMs?: number, now?: CacheClock) {
    super(ttlMs, now);
    this.filePath = filePath;
    this.load();
  }

  override set(key: string, value: T, ttlMs?: number): void {
    super.set(key, value, ttlMs);
    this.scheduleSave();
  }

  override invalidate(key: string): boolean {
    const removed = super.invalidate(key);
    if (removed) this.scheduleSave();
    return removed;
  }

  override invalidatePage(pageId: string): number {
    const removed = super.invalidatePage(pageId);
    if (removed > 0) this.scheduleSave();
    return removed;
  }

  /** 立即写盘；测试和进程退出前可调用。 */
  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    this.persist();
  }

  private load(): void {
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as Array<
        [string, { value: T; expiresAt: number }]
      >;
      if (!Array.isArray(raw)) return;
      for (const [key, entry] of raw) {
        if (typeof key === 'string' && entry && entry.expiresAt > this.now()) {
          this.entries.set(key, { value: entry.value, expiresAt: entry.expiresAt });
        }
      }
    } catch {
      // 文件不存在或损坏时从空缓存开始，不影响主流程。
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      this.persist();
    }, 100);
    this.saveTimer.unref?.();
  }

  private persist(): void {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const temporary = `${this.filePath}.tmp`;
      writeFileSync(temporary, JSON.stringify([...this.entries.entries()]), 'utf8');
      renameSync(temporary, this.filePath);
    } catch {
      // 磁盘不可写时退化为内存缓存。
    }
  }
}
