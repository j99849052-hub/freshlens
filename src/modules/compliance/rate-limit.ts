import { DomainError } from '../../core/errors.ts';

export interface RateLimitOptions {
  maxRequests: number;
  windowMs: number;
  clock?: () => number;
}

interface Window {
  startedAt: number;
  count: number;
}

/** 固定窗口限流：控制对同一站点的核验/采集频率 */
export class FixedWindowRateLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly clock: () => number;
  private readonly windows = new Map<string, Window>();

  constructor(options: RateLimitOptions) {
    if (options.maxRequests <= 0 || options.windowMs <= 0) {
      throw new RangeError('限流参数必须为正数');
    }
    this.maxRequests = options.maxRequests;
    this.windowMs = options.windowMs;
    this.clock = options.clock ?? Date.now;
  }

  tryAcquire(key: string): boolean {
    const now = this.clock();
    const current = this.windows.get(key);
    if (!current || now - current.startedAt >= this.windowMs) {
      this.windows.set(key, { startedAt: now, count: 1 });
      return true;
    }
    if (current.count >= this.maxRequests) return false;
    current.count += 1;
    return true;
  }

  assertAcquire(key: string): void {
    if (!this.tryAcquire(key)) {
      throw new DomainError('RATE_LIMITED', '请求过于频繁，请稍后再试');
    }
  }
}
