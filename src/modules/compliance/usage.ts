export interface UsageSnapshot {
  /** 检索提供方调用次数（含缓存命中，用于粗略估算额度消耗） */
  searches: number;
  /** 语义模型调用次数 */
  llmCalls: number;
  startedAt: string;
}

/** 进程内用量统计：为额度/成本提示提供最基础的可见性。 */
export class UsageMeter {
  private searches = 0;
  private llmCalls = 0;
  private readonly startedAt = new Date().toISOString();

  recordSearch(count = 1): void {
    this.searches += count;
  }

  recordLlm(count = 1): void {
    this.llmCalls += count;
  }

  snapshot(): UsageSnapshot {
    return {
      searches: this.searches,
      llmCalls: this.llmCalls,
      startedAt: this.startedAt,
    };
  }
}
