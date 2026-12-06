import type { ClueSignal } from './types.ts';

const STRONG_PATTERN =
  /(已失效|失效了|已经失效|链接失效|404|打不开|下架|停售|停产|过期|已经没了|取消了|不再有效|已关闭)/;
const MODERATE_PATTERN =
  /(更新了|更新为|改成了|改成|现在改|调整为|调价|价格变了|涨到|降到|换成|变更|新版本|已生效|涨价|降价)/;
const WEAK_PATTERN = /(纠正|勘误|有误|写错|错了吧|应该是)/;
const NOISE_PATTERN =
  /^(哈+|赞+|顶|前排|沙发|666+|mark|马克|收藏|路过|插眼|\+1)[!！。.\s]*$/i;

/** 识别可操作修正线索；纯情绪/无信息量内容返回 null */
export function detectSignal(text: string): ClueSignal | null {
  const normalized = text.trim();
  if (normalized.length === 0) return null;
  if (NOISE_PATTERN.test(normalized)) return null;

  if (STRONG_PATTERN.test(normalized)) {
    return { strength: 'strong', weight: 0.9, category: 'invalid' };
  }
  if (MODERATE_PATTERN.test(normalized)) {
    return { strength: 'moderate', weight: 0.7, category: 'updated' };
  }
  if (WEAK_PATTERN.test(normalized)) {
    return { strength: 'weak', weight: 0.5, category: 'correction' };
  }
  return null;
}

export function normalizeClueText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}
