import { DomainError, invariant } from '../../core/errors.ts';
import { isSameArticle, publicWeChatArticleUrl, sourceSnapshotTitle } from '../../core/source-url.ts';
import { createClaim, createFeedback, type FactoryDeps } from '../../core/domain.ts';
import { venueHoursIn } from '../../core/venue-hours.ts';
import { prefixedId } from '../../core/id.ts';
import { LEVEL_META, type Claim, type Clue, type Evidence, type Feedback, type PageRef, type Verdict } from '../../core/types.ts';
import {
  aggregateClues,
  ClueCollector,
  normalizeClueText,
  type RawComment,
  type RawDanmaku,
} from '../clues/index.ts';
import { AI_DISCLAIMER, CompliancePolicy } from '../compliance/index.ts';
import { ExtractionEngine, fingerprintOf, splitParagraphs } from '../extraction/index.ts';
import { AnnotationCache, jaccardSimilarity, type DataStore } from '../storage/index.ts';
import { VerdictEngine } from '../verdict/index.ts';
import { ongoingDayRange } from '../verdict/checkers/search/day-range-update.ts';
import { compoundPriceDetails } from '../verdict/checkers/search/compound-details.ts';
import { extractVenue, productModels } from '../verdict/checkers/search/official.ts';
import type { CheckMeta } from '../verdict/index.ts';
import type {
  AnnotateRequest,
  AnnotateResponse,
  AnnotationItem,
  ClueIngestRequest,
  ClueIngestResponse,
  EvidenceSummary,
  FeedbackRequest,
  GrayReason,
  PreAnnotateRequest,
} from './types.ts';

/** 线索归属阈值：低于该分数不做归属，避免把无关线索挂到事实点上 */
const CLUE_ATTACH_THRESHOLD = 0.4;

/** 单次离线预标注的最大页面数 */
const MAX_PRE_ANNOTATE_PAGES = 20;

const RETRYABLE_VERDICT_TTL_MS = 30_000;
const ARCHIVE_MISS_TTL_MS = 5 * 60_000;
// 检索或证据规则变更后递增。旧结果在页面下次核验时重新计算。
const VERDICT_CACHE_REVISION = 28;
/** 分级 TTL：绿/灰判定变化概率低，缓存 24 小时；红/橙涉及过期风险，12 小时后自动重查 */
const STABLE_VERDICT_TTL_MS = 24 * 60 * 60_000;
const UNSTABLE_VERDICT_TTL_MS = 12 * 60 * 60_000;

function verdictTtlMs(level: Verdict['level']): number {
  return level === 'green' || level === 'gray' ? STABLE_VERDICT_TTL_MS : UNSTABLE_VERDICT_TTL_MS;
}
export { verdictTtlMs };

/** 各实体类型的线索关键词，用于把评论/弹幕归属到对应事实点 */
const ENTITY_KEYWORDS: Record<string, RegExp> = {
  link: /(链接|地址|网址|url|网页|下载)/i,
  price: /(价格|售价|价钱|涨|降|元|多少钱)/,
  version: /(版本|v\d|升级|更新到)/i,
  policy: /(政策|规定|法规|条例|办法|通知|细则)/,
  date: /(日期|截止|有效期|时间|什么时候)/,
  product: /(产品|商品|下架|停产|在售|缺货)/,
};

function productHeadings(request: AnnotateRequest): string[] {
  if (!request.paragraphHeadings) return [];
  const sections = new Map<string, Set<string>>();
  const headings = splitParagraphs(request.text).map((paragraph, index) => {
    const raw = request.paragraphHeadings?.[index];
    if (typeof raw !== 'string') return '';
    const heading = raw.replace(/^\s*\d+(?:[.．]\d+)*[.．]?\s+/, '').trim().slice(0, 100);
    if (!heading) return '';
    const models = sections.get(heading) ?? new Set<string>();
    for (const model of productModels(paragraph)) models.add(model);
    sections.set(heading, models);
    return heading;
  });
  return headings.map(heading => {
    const models = sections.get(heading);
    if (models?.size !== 1 || productModels(heading).length > 0) return heading;
    return `${heading} ${[...models][0]}`;
  });
}

const HEADING_HINT =
  /(广场|公园|景区|展馆|博物馆|美术馆|中心|商场|大厦|酒店|餐厅|市集|乐园|寺|山|湾|街|古镇|古村|古城|码头|机场|口岸|站|线|城|汇|里|坊|港|园|馆|厦|楼)/;
const HEADING_SKIP = /^(地址|交通|地铁|公交|展期|时间|门票|价格|电话|停车|开放时间|营业时间)[：:]/;

/**
 * 微信/通用网页没有 h1-h6 时，用前 3 段里的短行推断小节标题，
 * 让“展期：11月20日”这类短事实能带上“天河·天环广场”这样的对象。
 */
function inferHeadings(request: AnnotateRequest, provided: string[]): string[] {
  if (request.paragraphHeadings) return provided;
  const paragraphs = splitParagraphs(request.text);
  return paragraphs.map((_paragraph, index) => {
    for (let cursor = index - 1; cursor >= Math.max(0, index - 8); cursor -= 1) {
      const candidate = (paragraphs[cursor] ?? '').trim();
      const normalized = candidate.replace(/^[^\u4e00-\u9fa5A-Za-z0-9]+/, '').trim();
      if (!normalized || normalized.length > 40) continue;
      if (/[。！？；]/.test(normalized) || HEADING_SKIP.test(normalized)) continue;
      if (!HEADING_HINT.test(normalized)) continue;
      return normalized.replace(/\s+/g, ' ').slice(0, 40);
    }
    return '';
  });
}

function nearbyPriceLabel(paragraph: string, previous: string | undefined): string | undefined {
  if (!/^(?:\d+(?:\s*GB)?\s*\+\s*\d+\s*G(?:B)?\s*[:：]?\s*)?(?:日常价|活动价|直播价|到手价|参考价|预售价|售价|现价)\s*[:：]?\s*\d/i.test(paragraph)) {
    return undefined;
  }
  const label = previous?.match(/^([\p{L}\p{N}][\p{L}\p{N} .+()\-]{1,35})[:：]/u)?.[1]?.trim();
  return label && /\p{L}/u.test(label) && /\d/.test(label) ? label : undefined;
}

function focusedFactText(claim: Claim): string | undefined {
  if (claim.entityType !== 'schedule' && claim.entityType !== 'transit' && claim.entityType !== 'seasonal') {
    return undefined;
  }
  if (claim.entityType === 'schedule' && venueHoursIn(claim.text).length > 1) return undefined;
  const normalized = (text: string) => text.replace(/\s+/g, '');
  const clauses = claim.text.split(/[，（）]/).map(text => text.trim()).filter(Boolean);
  const fact = clauses.find(text => normalized(text).includes(normalized(claim.assertion)));
  if (!fact || clauses.length < 2) return undefined;
  const venue = extractVenue(claim.text);
  return venue && !extractVenue(fact) ? `${venue} ${fact}` : fact;
}

export interface CachedVerdict {
  revision?: number;
  verdictId: string;
  meta?: CheckMeta;
  /** 落盘缓存重启后，用完整判定与证据恢复内存仓储 */
  verdict?: Verdict;
  evidences?: Evidence[];
}

export interface AnnotationServiceOptions {
  store: DataStore;
  engine: VerdictEngine;
  extraction?: ExtractionEngine;
  cache?: AnnotationCache<CachedVerdict>;
  policy?: CompliancePolicy;
  deps?: FactoryDeps;
}

/** 限制并发的事实点核验，长页面不必逐句串行等待。 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index] as T);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * 标注服务：编排「提取 → 线索归属 → 判定 → 存储 → 缓存」。
 */
export class AnnotationService {
  private readonly store: DataStore;
  private readonly engine: VerdictEngine;
  private readonly extraction: ExtractionEngine;
  private readonly cache: AnnotationCache<CachedVerdict>;
  private readonly policy: CompliancePolicy;
  private readonly deps: FactoryDeps;
  private readonly clueCollector: ClueCollector;

  constructor(options: AnnotationServiceOptions) {
    this.store = options.store;
    this.engine = options.engine;
    this.extraction = options.extraction ?? new ExtractionEngine({ deps: options.deps });
    this.cache = options.cache ?? new AnnotationCache<CachedVerdict>();
    this.policy = options.policy ?? new CompliancePolicy();
    this.deps = options.deps ?? {};
    this.clueCollector = new ClueCollector(this.deps);
  }

  async annotate(request: AnnotateRequest): Promise<AnnotateResponse> {
    invariant(typeof request.url === 'string' && request.url.trim().length > 0, 'URL_REQUIRED', '必须提供页面 URL');
    invariant(
      typeof request.text === 'string' && request.text.trim().length > 0,
      'TEXT_REQUIRED',
      '必须提供页面正文',
    );

    this.policy.assertPageUrl(request.url);
    this.policy.assertRateLimit(request.url);
    this.policy.assertTextSize(request.text);
    const selectedText = request.selection === true ? request.text.trim() : undefined;
    invariant(selectedText === undefined || (selectedText.length >= 8 && selectedText.length <= 280),
      'INVALID_SELECTION', '请选择 8 到 280 个字核验');

    const page = this.resolvePage(request);
    const extracted = await this.extraction.extract({ pageId: page.id, text: request.text });
    const paragraphs = splitParagraphs(request.text);
    const headings = inferHeadings(request, productHeadings(request));
    const precedingParagraph = typeof request.previousParagraphInSection === 'string'
      ? request.previousParagraphInSection.slice(0, 640)
      : undefined;
    const headingByClaim = new Map<string, string>();
    const precedingByClaim = new Map<string, string>();
    const sourcesByClaim = new Map<string, string[]>();
    const extractedClaims = selectedText && extracted.claims.length === 0 ? [createClaim({
      pageId: page.id,
      anchor: { paragraphIndex: 0, sentenceIndex: 0, fingerprint: fingerprintOf('selection:' + selectedText) },
      text: selectedText,
      entityType: 'other',
      assertion: selectedText,
    }, this.deps)] : extracted.claims;
    const claims = extractedClaims.map((claim) => {
      const index = claim.anchor.paragraphIndex;
      const productPrice = claim.entityType === 'price' && /[0-9]/.test(claim.assertion) &&
        !/门票|票价|免票|入园|公园|展馆|停车/.test(claim.text);
      const previous = index === 0 ? precedingParagraph
        : headings[index] === headings[index - 1] ? paragraphs[index - 1] : undefined;
      const nearbyHeading = productPrice
        ? nearbyPriceLabel(paragraphs[index] ?? '', previous)
        : undefined;
      const heading = nearbyHeading || headings[index] || undefined;
      const paragraph = paragraphs[index] ?? '';
      const position = paragraph.indexOf(claim.text);
      const precedingText = [previous, position > 0 ? paragraph.slice(0, position) : '']
        .filter(Boolean).join('\n').slice(-640);
      const links = request.paragraphSources?.[index];
      const citedSources = Array.isArray(links) ? [...new Set(links.slice(0, 2).flatMap(link => {
        if (typeof link !== 'string' || link.length > 2048) return [];
        const url = URL.parse(link);
        if (!url || url.protocol !== 'https:' || url.username || url.password || url.port) return [];
        if (url.hostname === 'mp.weixin.qq.com') {
          const wechat = publicWeChatArticleUrl(url.href);
          return wechat ? [wechat.href] : [];
        }
        url.search = '';
        url.hash = '';
        return [url.href];
      }))] : [];
      const updateQuery = ongoingDayRange(claim.text, heading ?? request.title ?? '', precedingText)?.query;
      const useHeadingFingerprint = Boolean(heading) && (
        productPrice ||
        claim.entityType === 'date' ||
        claim.entityType === 'schedule' ||
        claim.entityType === 'seasonal' ||
        (claim.text.length < 30 && claim.entityType !== 'link')
      );
      if ((useHeadingFingerprint && heading) || updateQuery || citedSources.length > 0) {
        // 不同小节里相同的“11月20日—2027年1月10日”应分别缓存。
        const quotes = productPrice ? compoundPriceDetails(claim.text, heading)?.details : undefined;
        const key = [heading, claim.text, claim.entityType, claim.assertion, updateQuery, updateQuery ? request.publishedAt : undefined,
          citedSources, ...(quotes?.map(detail => detail.label) ?? [])];
        claim.anchor.fingerprint = fingerprintOf(JSON.stringify(key));
      }
      const stored = this.persistClaim(claim);
      if (heading) headingByClaim.set(stored.id, heading);
      if (precedingText) precedingByClaim.set(stored.id, precedingText);
      if (citedSources.length > 0) sourcesByClaim.set(stored.id, citedSources);
      return stored;
    });
    const sentenceCounts = new Map<string, number>();
    const sentenceKey = (claim: Claim) => `${claim.anchor.paragraphIndex}:${claim.anchor.sentenceIndex}`;
    for (const claim of claims) {
      const key = sentenceKey(claim);
      sentenceCounts.set(key, (sentenceCounts.get(key) ?? 0) + 1);
    }

    const comments: RawComment[] = (request.comments ?? []).map((comment) => ({
      ...comment,
      content: this.policy.sanitizeClue(comment.content),
    }));
    const danmakus: RawDanmaku[] = (request.danmakus ?? []).map((danmaku) => ({
      ...danmaku,
      content: this.policy.sanitizeClue(danmaku.content),
    }));
    const clues = this.attachClues(claims, comments, danmakus);

    const outcomes = await mapWithConcurrency(claims, 4, async (claim) => {
      const ownClues = clues.filter((clue) => clue.claimId === claim.id);
      const cacheKey = this.cache.keyFor(request.url, claim.anchor.fingerprint);
      let cached = this.cache.get(cacheKey);
      if (cached?.revision !== VERDICT_CACHE_REVISION) cached = undefined;
      const cachedSources = [...(cached?.evidences ?? []), ...(cached?.meta?.filtered ?? [])];
      if (cachedSources.some(source => source.sourceUrl && isSameArticle({
        url: source.sourceUrl, title: sourceSnapshotTitle(source.snapshot),
      }, request))) cached = undefined;
      const heading = headingByClaim.get(claim.id);
      // Prior versions could mark a dated report as current without checking for a policy update.
      const precedingText = precedingByClaim.get(claim.id);
      if (cached?.verdict?.level === 'green' && ongoingDayRange(claim.text, heading ?? request.title ?? '', precedingText)) {
        cached = undefined;
      }
      if (claim.entityType === 'version' && cached?.verdict?.level === 'red' &&
          /距今 \d+ 年；|原文所述 \d+ 年已过期；/.test(cached.verdict.reason)) {
        cached = undefined;
      }
      let verdict: Verdict | undefined = cached
        ? this.store.verdicts.findById(cached.verdictId)
        : undefined;
      // 后端重启后内存仓储为空，但落盘缓存仍保留完整判定时直接恢复。
      if (!verdict && cached?.verdict) {
        verdict = { ...cached.verdict, claimId: claim.id };
        this.store.verdicts.save(verdict, cached.evidences ?? []);
      }
      let meta = cached?.meta;
      const cachedHit = verdict !== undefined;

      if (!verdict) {
        const result = await this.engine.judge(claim, ownClues, {
          pageUrl: request.url,
          pageTitle: request.title,
          sectionHeading: heading,
          paragraphText: paragraphs[claim.anchor.paragraphIndex],
          precedingText,
          followingText: headings[claim.anchor.paragraphIndex] === headings[claim.anchor.paragraphIndex + 1]
            ? paragraphs[claim.anchor.paragraphIndex + 1]?.slice(0, 320) : undefined,
          citedSources: sourcesByClaim.get(claim.id),
          focusedText: (sentenceCounts.get(sentenceKey(claim)) ?? 0) > 1 ? focusedFactText(claim) : undefined,
          publishedAt: request.publishedAt,
        });
        this.store.verdicts.save(result.verdict, result.evidences);
        const ttl = result.meta?.searchUnavailable || result.meta?.sourceUnavailable
          ? RETRYABLE_VERDICT_TTL_MS
          : result.meta?.archiveChecked && result.evidences.length === 0
            ? ARCHIVE_MISS_TTL_MS : verdictTtlMs(result.verdict.level);
        this.cache.set(cacheKey, {
          revision: VERDICT_CACHE_REVISION,
          verdictId: result.verdict.id,
          meta: result.meta,
          verdict: result.verdict,
          evidences: result.evidences,
        }, ttl);
        verdict = result.verdict;
        meta = result.meta;
      }

      return { item: this.toItem(claim, verdict, ownClues, meta), cached: cachedHit };
    });

    const items = outcomes.map((outcome) => outcome.item);
    const cachedCount = outcomes.filter((outcome) => outcome.cached).length;
    const grayReasons: Record<GrayReason, number> = {
      'search-limited': 0, 'source-unavailable': 0, 'no-match': 0, 'needs-evidence': 0, privacy: 0, unresolved: 0,
    };
    for (const item of items) {
      if (item.grayReason) grayReasons[item.grayReason] += 1;
    }

    return {
      pageId: page.id,
      items,
      disclaimer: AI_DISCLAIMER,
      stats: {
        claims: items.length,
        red: items.filter((item) => item.level === 'red').length,
        orange: items.filter((item) => item.level === 'orange').length,
        green: items.filter((item) => item.level === 'green').length,
        gray: items.filter((item) => item.level === 'gray').length,
        grayReasons,
        cached: cachedCount,
      },
    };
  }

  getEvidence(verdictId: string): EvidenceSummary[] {
    const verdict = this.store.verdicts.findById(verdictId);
    if (!verdict) {
      throw new DomainError('VERDICT_NOT_FOUND', `判定不存在: ${verdictId}`);
    }
    return this.store.verdicts.listEvidenceByVerdict(verdictId).map((evidence) => ({
      id: evidence.id,
      sourceType: evidence.sourceType,
      sourceUrl: evidence.sourceUrl,
      snapshot: evidence.snapshot,
      diff: evidence.diff,
      capturedAt: evidence.capturedAt,
    }));
  }

  submitFeedback(request: FeedbackRequest): Feedback {
    invariant(
      typeof request.verdictId === 'string' && request.verdictId.trim().length > 0,
      'VERDICT_ID_REQUIRED',
      '必须提供 verdictId',
    );
    invariant(
      typeof request.correction === 'string' && request.correction.trim().length > 0,
      'CORRECTION_REQUIRED',
      '必须提供纠错内容',
    );

    const verdict = this.store.verdicts.findById(request.verdictId);
    if (!verdict) {
      throw new DomainError('VERDICT_NOT_FOUND', `判定不存在: ${request.verdictId}`);
    }

    const feedback = this.store.feedbacks.save(
      createFeedback(
        {
          verdictId: request.verdictId,
          correction: this.policy.sanitizeClue(request.correction),
          note: request.note === undefined ? undefined : this.policy.sanitizeClue(request.note),
        },
        this.deps,
      ),
    );

    // 用户反馈意味着原判定可能过期，立即失效缓存以便下次重新核验
    const claim = this.store.claims.findById(verdict.claimId);
    if (claim) {
      const page = this.store.pages.findById(claim.pageId);
      this.cache.invalidate(this.cache.keyFor(page?.url ?? claim.pageId, claim.anchor.fingerprint));
    }

    return feedback;
  }

  /** 线索接入：评论/弹幕只入库并聚合复查优先级，不改变任何判定颜色 */
  ingestClues(request: ClueIngestRequest): ClueIngestResponse {
    invariant(
      typeof request.claimId === 'string' && request.claimId.trim().length > 0,
      'CLAIM_ID_REQUIRED',
      '必须提供 claimId',
    );
    const claim = this.store.claims.findById(request.claimId);
    if (!claim) {
      throw new DomainError('CLAIM_NOT_FOUND', `事实点不存在: ${request.claimId}`);
    }

    const comments: RawComment[] = (request.comments ?? []).map((comment) => ({
      ...comment,
      content: this.policy.sanitizeClue(comment.content),
    }));
    const danmakus: RawDanmaku[] = (request.danmakus ?? []).map((danmaku) => ({
      ...danmaku,
      content: this.policy.sanitizeClue(danmaku.content),
    }));
    const collected = this.clueCollector.collect(claim.id, { comments, danmakus });

    const existing = new Set(
      this.store.clues
        .listByClaim(claim.id)
        .map((clue) => `${clue.source}:${normalizeClueText(clue.rawText)}`),
    );
    const fresh = collected.filter(
      (clue) => !existing.has(`${clue.source}:${normalizeClueText(clue.rawText)}`),
    );
    if (fresh.length > 0) this.store.clues.saveMany(fresh);

    return {
      claimId: claim.id,
      added: fresh.length,
      aggregates: aggregateClues(this.store.clues.listByClaim(claim.id)),
    };
  }

  /** 离线预标注：对高流量页面批量生成标注，降低实时请求延迟 */
  async preAnnotate(
    request: PreAnnotateRequest,
  ): Promise<{ results: AnnotateResponse[] }> {
    invariant(
      Array.isArray(request.pages) && request.pages.length > 0,
      'PAGES_REQUIRED',
      '必须提供待预标注页面',
    );
    invariant(
      request.pages.length <= MAX_PRE_ANNOTATE_PAGES,
      'PAGES_LIMIT_EXCEEDED',
      `单次预标注最多 ${MAX_PRE_ANNOTATE_PAGES} 个页面`,
    );

    const results: AnnotateResponse[] = [];
    for (const page of request.pages) {
      results.push(await this.annotate(page));
    }
    return { results };
  }

  private resolvePage(request: AnnotateRequest): PageRef {
    const existing = this.store.pages.findByUrl(request.url);
    if (existing) return existing;

    return this.store.pages.save({
      id: prefixedId('page', this.deps.id),
      url: request.url,
      platform: request.platform ?? 'generic',
      pageType: request.pageType ?? 'article',
    });
  }

  /** 同一页面同一指纹复用已有 claim，避免重复标注产生重复事实点 */
  private persistClaim(claim: Claim): Claim {
    const existing = this.store.claims.findByPageAndFingerprint(claim.pageId, claim.anchor.fingerprint);
    if (existing) return { ...existing, anchor: claim.anchor };
    return this.store.claims.save(claim);
  }

  private attachClues(
    claims: readonly Claim[],
    comments: readonly RawComment[],
    danmakus: readonly RawDanmaku[],
  ): Clue[] {
    if (claims.length === 0) return [];
    const clues: Clue[] = [];

    const bestClaim = (text: string): Claim | undefined => {
      let best: { claim: Claim; score: number } | undefined;
      for (const claim of claims) {
        const score = this.scoreClueForClaim(text, claim);
        if (score >= CLUE_ATTACH_THRESHOLD && (best === undefined || score > best.score)) {
          best = { claim, score };
        }
      }
      return best?.claim;
    };

    for (const comment of comments) {
      const claim = bestClaim(comment.content);
      if (!claim) continue;
      clues.push(...this.clueCollector.collectFromComments(claim.id, [comment]));
    }
    for (const danmaku of danmakus) {
      const claim = bestClaim(danmaku.content);
      if (!claim) continue;
      clues.push(...this.clueCollector.collectFromDanmaku(claim.id, [danmaku]));
    }

    if (clues.length > 0) this.store.clues.saveMany(clues);
    return clues;
  }

  /**
   * 线索归属打分：
   * 1) 线索直接包含断言内容 → 1；
   * 2) 命中该实体类型关键词 → 0.5 + 相似度 * 0.5；
   * 3) 否则仅按文本相似度。
   */
  private scoreClueForClaim(text: string, claim: Claim): number {
    if (claim.assertion.length > 0 && text.includes(claim.assertion)) return 1;
    const similarity = jaccardSimilarity(text, claim.text);
    const keyword = ENTITY_KEYWORDS[claim.entityType];
    if (keyword && keyword.test(text)) return 0.5 + similarity * 0.5;
    return similarity;
  }

  private toItem(
    claim: Claim,
    verdict: Verdict,
    clues: readonly Clue[],
    meta?: CheckMeta,
  ): AnnotationItem {
    const aggregates = aggregateClues(clues);
    const evidence = this.store.verdicts.listEvidenceByVerdict(verdict.id).map((item) => ({
      id: item.id,
      sourceType: item.sourceType,
      sourceUrl: item.sourceUrl,
      snapshot: item.snapshot,
      diff: item.diff,
      capturedAt: item.capturedAt,
    }));
    let grayReason: GrayReason | undefined;
    if (verdict.level === 'gray') {
      if (meta?.privacySkipped) grayReason = 'privacy';
      else if (meta?.searchUnavailable) grayReason = 'search-limited';
      else if (meta?.sourceUnavailable) grayReason = 'source-unavailable';
      else if (evidence.some(item => item.sourceUrl)) grayReason = 'needs-evidence';
      else grayReason = meta?.searchCompleted ? 'no-match' : 'unresolved';
    }

    return {
      claimId: claim.id,
      verdictId: verdict.id,
      anchor: claim.anchor,
      text: claim.text,
      entityType: claim.entityType,
      assertion: claim.assertion,
      level: verdict.level,
      confidence: verdict.confidence,
      reason: verdict.reason,
      grayReason,
      visible: LEVEL_META[verdict.level].defaultVisible,
      evidence,
      needsRecheck: aggregates.some((agg) => agg.action === 'recheck'),
      latestTimestampSec: aggregates[0]?.latestTimestampSec,
      searchQuery: meta?.query,
      manualQuery: meta?.webQuery,
      filteredSources: meta?.filtered?.map((source) => ({
        sourceType: source.sourceType,
        sourceUrl: source.sourceUrl,
        snapshot: source.snapshot,
      })),
      filteredSourceCount: meta?.filtered?.length,
    };
  }
}
