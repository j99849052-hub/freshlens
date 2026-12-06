import { DomainError } from '../../core/errors.ts';
import { FixedWindowRateLimiter, type RateLimitOptions } from './rate-limit.ts';
import { redactSensitive } from './redact.ts';

export const AI_DISCLAIMER = '标注由自动核验与 AI 生成，仅供参考，请以官方信息为准。';

export interface CompliancePolicyOptions {
  /** 单次请求页面正文上限（字符） */
  maxTextChars?: number;
  /** 单条线索文本上限（字符） */
  maxClueChars?: number;
  /** 限流配置；false 关闭 */
  rateLimit?: RateLimitOptions | false;
  /** 允许的页面协议 */
  allowedProtocols?: readonly string[];
}

/** 合规策略：协议白名单、正文大小、采集频率、敏感信息脱敏 */
export class CompliancePolicy {
  private readonly maxTextChars: number;
  private readonly maxClueChars: number;
  private readonly allowedProtocols: ReadonlySet<string>;
  private readonly limiter?: FixedWindowRateLimiter;

  constructor(options: CompliancePolicyOptions = {}) {
    this.maxTextChars = options.maxTextChars ?? 200_000;
    this.maxClueChars = options.maxClueChars ?? 2_000;
    this.allowedProtocols = new Set(options.allowedProtocols ?? ['http:', 'https:']);
    this.limiter =
      options.rateLimit === false
        ? undefined
        : new FixedWindowRateLimiter(options.rateLimit ?? { maxRequests: 120, windowMs: 60_000 });
  }

  assertPageUrl(url: string): void {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new DomainError('URL_INVALID', '页面 URL 不合法');
    }
    if (!this.allowedProtocols.has(parsed.protocol)) {
      throw new DomainError(
        'URL_PROTOCOL_BLOCKED',
        `不支持的页面协议: ${parsed.protocol}（仅允许 http/https）`,
      );
    }
  }

  assertTextSize(text: string): void {
    if (text.length > this.maxTextChars) {
      throw new DomainError(
        'TEXT_TOO_LARGE',
        `页面正文超过上限 ${this.maxTextChars} 字符，已拒绝采集`,
      );
    }
  }

  assertRateLimit(key: string): void {
    this.limiter?.assertAcquire(key);
  }

  sanitizeClue(text: string): string {
    return redactSensitive(text).slice(0, this.maxClueChars);
  }
}
