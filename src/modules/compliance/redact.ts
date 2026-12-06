/** 敏感信息脱敏：最小化采集，避免把个人隐私写入线索库 */

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const ID_CARD = /(?<!\d)\d{17}[\dXx](?!\d)/g;
const BANK_CARD = /(?<!\d)\d{16,19}(?!\d)/g;
const PHONE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;

export function redactSensitive(text: string): string {
  return text
    .replace(EMAIL, '***@***.***')
    .replace(ID_CARD, (match) => `${match.slice(0, 3)}${'*'.repeat(match.length - 7)}${match.slice(-4)}`)
    .replace(BANK_CARD, (match) => `${'*'.repeat(match.length - 4)}${match.slice(-4)}`)
    .replace(PHONE, (match) => `${match.slice(0, 3)}****${match.slice(-4)}`);
}

/** 是否包含手机号、邮箱、身份证或银行卡号；含个人信息的句子不联网检索 */
export function hasSensitiveInfo(text: string): boolean {
  return /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/.test(text) ||
    /(?<!\d)1[3-9]\d{9}(?!\d)/.test(text) ||
    /(?<!\d)\d{17}[\dXx](?!\d)/.test(text) ||
    /(?<!\d)\d{16,19}(?!\d)/.test(text);
}

/** 证据快照只保留摘要，不转存原文全文（版权与隐私约束） */
export function summarizeSnapshot(text: string, maxChars = 160): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars)}…`;
}
