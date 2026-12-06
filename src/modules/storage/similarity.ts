/** 文本相似度：CJK 字符二元组 + 英文单词，Jaccard 相似度 */

const CJK = /[\u4e00-\u9fff]/;

export function tokenize(text: string): string[] {
  const normalized = text.toLowerCase().replace(/\s+/g, ' ').trim();
  const tokens = new Set<string>();

  for (const word of normalized.match(/[a-z0-9]+/g) ?? []) {
    tokens.add(word);
  }

  const chars = [...normalized].filter((ch) => CJK.test(ch));
  for (const ch of chars) {
    tokens.add(ch);
  }
  for (let i = 0; i < chars.length - 1; i += 1) {
    tokens.add(`${chars[i]}${chars[i + 1]}`);
  }

  return [...tokens];
}

export function jaccardSimilarity(a: string, b: string): number {
  const sa = new Set(tokenize(a));
  const sb = new Set(tokenize(b));
  if (sa.size === 0 && sb.size === 0) return 1;
  if (sa.size === 0 || sb.size === 0) return 0;

  let intersection = 0;
  for (const token of sa) {
    if (sb.has(token)) intersection += 1;
  }
  const union = sa.size + sb.size - intersection;
  return union === 0 ? 1 : intersection / union;
}

export interface SimilarCandidate {
  id: string;
  text: string;
}

export interface SimilarResult<T extends SimilarCandidate> {
  item: T;
  score: number;
}

export function findSimilar<T extends SimilarCandidate>(
  target: string,
  candidates: readonly T[],
  threshold = 0.6,
): SimilarResult<T>[] {
  return candidates
    .map((item) => ({ item, score: Number(jaccardSimilarity(target, item.text).toFixed(4)) }))
    .filter((entry) => entry.score >= threshold)
    .sort((a, b) => b.score - a.score);
}
