import type {
  SemanticRelation,
  SemanticVerificationInput,
  SemanticVerifier,
  SemanticVerifierOptions,
  SemanticVerdict,
} from './types.ts';

export interface DeepSeekClientOptions {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface ChatResponse {
  choices?: Array<{ message?: { content?: string } }>;
}

/** DeepSeek OpenAI 兼容客户端：只返回文本，不做业务判断 */
export class DeepSeekClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: DeepSeekClientOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? 'https://api.deepseek.com').replace(/\/$/, '');
    this.model = options.model ?? 'deepseek-chat';
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async complete(system: string, user: string, maxTokens = 300): Promise<string | undefined> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: this.model,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
          temperature: 0,
          max_tokens: maxTokens,
          stream: false,
        }),
        signal: controller.signal,
      });

      if (!response.ok) return undefined;
      const payload = (await response.json().catch(() => null)) as ChatResponse | null;
      return payload?.choices?.[0]?.message?.content;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
}

const RELATIONS: ReadonlySet<string> = new Set<SemanticRelation>([
  'supports',
  'contradicts',
  'unrelated',
]);

/** 从长摘要中挑出与原文句子重合度最高的句子，避免关键信息被 400 字截断。 */
export function selectRelevantExcerpt(text: string, query: string, maxLength = 400): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLength) return trimmed;

  const queryChars = new Set([...query].filter((char) => /[\u4e00-\u9fff]/.test(char)));
  const parts = trimmed.split(/(?<=[。！？；\n])/).filter((part) => part.trim().length > 0);
  const relevant = parts.filter((part) => {
    let overlap = 0;
    for (const char of part) {
      if (queryChars.has(char)) overlap += 1;
    }
    return overlap >= 2;
  });

  const picked = (relevant.length > 0 ? relevant : parts).join('').trim();
  return (picked.length > 0 ? picked : trimmed).slice(0, maxLength);
}

/** 从模型输出中提取 JSON（兼容 ```json 代码块） */
export function parseSemanticJson(raw: string | undefined): SemanticVerdict | undefined {
  if (!raw) return undefined;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) return undefined;

  try {
    const parsed = JSON.parse(raw.slice(start, end + 1)) as Partial<SemanticVerdict>;
    if (typeof parsed.relation !== 'string' || !RELATIONS.has(parsed.relation)) return undefined;

    const confidence = Number(parsed.confidence);
    const reason = typeof parsed.reason === 'string' ? parsed.reason.trim().slice(0, 120) : '';
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1 || !reason) {
      return undefined;
    }

    return { relation: parsed.relation as SemanticRelation, confidence, reason };
  } catch {
    return undefined;
  }
}

const SYSTEM_PROMPT = `你是事实核验助手。只依据用户给出的「检索来源摘要」判断原文在“当前日期”是否仍然成立。
来源可能来自官方站点，也可能来自社区/媒体。社区来源需要更谨慎：多个独立来源一致时可以参考，但理由必须注明“非官方”。
只输出一个 JSON 对象，不要输出解释或 Markdown：
{"relation":"supports|contradicts|unrelated","confidence":0到1,"reason":"不超过60字的中文理由"}
判断规则：
- supports：来源明确支持原文的核心事实（时间、价格、政策、版本等一致）。
- contradicts：来源明确表明原文的核心事实已经变化或错误；旧来源不能用来否定当前信息。
- unrelated：来源没有直接回答原文，或信息不足。
- 不得使用来源之外的知识，不得猜测。`;

/** DeepSeek 语义核验：带缓存，失败或格式不符时返回 undefined，由调用方回退 */
export class DeepSeekSemanticVerifier implements SemanticVerifier {
  private readonly client: DeepSeekClient;
  private readonly maxSources: number;
  private readonly cache = new Map<string, { at: number; value: SemanticVerdict | undefined }>();

  constructor(client: DeepSeekClient, options: SemanticVerifierOptions = {}) {
    this.client = client;
    this.maxSources = options.maxSources ?? 3;
  }

  async verify(input: SemanticVerificationInput): Promise<SemanticVerdict | undefined> {
    if (input.sources.length === 0) return undefined;

    const sources = input.sources.slice(0, this.maxSources);
    const cacheKey = JSON.stringify([input.claimText, input.assertion, input.currentDate, sources]);
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.at < 30 * 60 * 1000) {
      return cached.value;
    }

    // 输入瘦身：只送「标题 + 相关段落 + 日期」，断言与句子重复时不单独发送，URL 不占 token
    const sourceQuery = `${input.claimText} ${input.assertion}`;
    const sourceText = sources
      .map((source, index) => {
        const date = source.publishedAt ? source.publishedAt.slice(0, 10) : '';
        return (
          `[${index + 1}] 标题：${source.title.slice(0, 80)}` +
          (date ? `\n日期：${date}` : '') +
          `\n摘要：${selectRelevantExcerpt(source.snippet, sourceQuery)}`
        );
      })
      .join('\n\n');

    const lines = [`当前日期：${input.currentDate}`, `原文句子：${input.claimText}`];
    const assertion = input.assertion.trim();
    if (assertion && !input.claimText.includes(assertion)) {
      lines.push(`原文断言：${assertion}`);
    }
    lines.push('', '检索来源摘要：', sourceText);
    const user = lines.join('\n');

    const raw = await this.client.complete(SYSTEM_PROMPT, user);
    const value = parseSemanticJson(raw);

    if (this.cache.size > 300) this.cache.clear();
    this.cache.set(cacheKey, { at: Date.now(), value });
    return value;
  }
}
