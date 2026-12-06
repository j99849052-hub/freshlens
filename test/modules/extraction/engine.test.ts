import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ExtractionEngine, fingerprintOf } from '../../../src/modules/extraction/index.ts';
import type { ClaimEnhancer, ExtractedUnit } from '../../../src/modules/extraction/index.ts';

const SAMPLE = `本课程当前售价 199 元，有效期至 2026 年 12 月 31 日。
官方文档：https://example.com/docs/v2 。
从 v1.2.0 开始，接口改为 GET 请求。
新政策将于 2027 年 1 月 1 日生效。
这款产品已经停产。
我觉得这个课程体验挺不错的。`;

const noopEnhancer: ClaimEnhancer = {
  async enhance() {
    return [];
  },
};

describe('split utilities', () => {
  it('splits paragraphs by newlines', async () => {
    const { splitParagraphs } = await import('../../../src/modules/extraction/rules.ts');
    assert.deepEqual(splitParagraphs('a\n\nb\r\nc'), ['a', 'b', 'c']);
  });

  it('splits sentences keeping punctuation', async () => {
    const { splitSentences } = await import('../../../src/modules/extraction/rules.ts');
    assert.deepEqual(splitSentences('你好。世界！真的吗？'), ['你好。', '世界！', '真的吗？']);
  });
});

describe('fingerprint', () => {
  it('is deterministic and whitespace-insensitive', () => {
    assert.equal(fingerprintOf('价格  199 元'), fingerprintOf('价格 199 元'));
  });

  it('differs for different content', () => {
    assert.notEqual(fingerprintOf('价格 199 元'), fingerprintOf('价格 299 元'));
  });
});

describe('ExtractionEngine', () => {
  it('recognizes an included monthly running-time allowance without treating elapsed time as a quota', async () => {
    const engine = new ExtractionEngine();
    const result = await engine.extract({
      pageId: 'usage-allowance',
      text: 'GitHub Free 私有仓库每月包含 2000 分钟 GitHub Actions 运行时间。\n上个月这个任务实际用了 2000 分钟运行时间。',
    });
    assert.deepEqual(result.claims.map(claim => [claim.entityType, claim.assertion]), [['product', '运行时间']]);
  });
  it('extracts a two-part version next to a software name without treating an ordinary decimal as a version', async () => {
    const engine = new ExtractionEngine();
    const result = await engine.extract({
      pageId: 'page_1',
      text: '不知不觉中，Python 已经发布 Python 3.14 版本。\n这个参数是 3.14 左右。',
    });
    assert.deepEqual(result.claims.map(claim => [claim.entityType, claim.assertion]), [['version', '3.14']]);
  });

  it('uses a full event date when a year appears earlier in the sentence', async () => {
    const engine = new ExtractionEngine();
    const { claims } = await engine.extract({
      pageId: 'event-date',
      text: '2022年北京冬奥会于2022年2月4日开幕。\n文章发布于2022年2月4日。',
    });
    assert.deepEqual(claims.map(claim => [claim.entityType, claim.assertion]), [['date', '2022年2月4日']]);
  });

  it('keeps dated events in sentences with publication or source wording', async () => {
    const engine = new ExtractionEngine();
    const { claims } = await engine.extract({
      pageId: 'dated-source-attribution',
      text: [
        '市博物馆发布公告，展览于12月20日正式开放。',
        '据气象部门发布的通报，12月6日北京出现明显积雪。',
        '公告于12月2日发布。',
        '文章发布于2026年12月6日。',
        '发布于2026年12月6日 09:18・北京',
        '来源：市博物馆（2026年12月7日）',
        '本文发布于12月8日，欢迎关注。',
      ].join('\n'),
    });
    assert.deepEqual(claims.map(claim => [claim.entityType, claim.assertion]), [
      ['date', '12月20日'],
      ['date', '12月6日'],
      ['date', '12月2日'],
    ]);
  });

  it('does not turn a reporting month range into a calendar date', async () => {
    const engine = new ExtractionEngine();
    const { claims } = await engine.extract({
      pageId: 'reporting-period',
      text: '根据最新发布的数据，2026年1-2月，国内新能源汽车累计销量达102.3万辆。',
    });
    assert.deepEqual(claims.map(claim => [claim.entityType, claim.assertion]), [
      ['measurement', '销量 102.3万辆'],
    ]);
  });

  it('recognizes two-part releases regardless of product name', async () => {
    const engine = new ExtractionEngine();
    const { claims } = await engine.extract({
      pageId: 'named-release',
      text: 'Flask 3.0 于2023年9月30日正式发布。\n这款设备的屏幕尺寸为 6.1 英寸，将于2023年9月30日发布。',
    });
    assert.deepEqual(claims.map(claim => [claim.entityType, claim.assertion]), [
      ['version', '3.0'], ['date', '2023年9月30日'],
    ]);
  });

  it('extracts measured quantities with a named object and unit', async () => {
    const engine = new ExtractionEngine();
    const { claims } = await engine.extract({
      pageId: 'quantities',
      text: [
        '测试桥梁全长约55公里。',
        '在标准大气压下，水的沸点为100摄氏度。',
        '2024年中国新能源汽车产量为1288.8万辆。',
        '我们计划徒步55公里。',
        '今天推荐的线路长度为8公里。',
      ].join('\n'),
    });
    assert.deepEqual(claims.map(claim => [claim.entityType, claim.assertion]), [
      ['measurement', '55公里'], ['measurement', '100摄氏度'], ['measurement', '1288.8万辆'],
    ]);
  });

  it('extracts verifiable claims with anchors', async () => {
    const engine = new ExtractionEngine();
    const result = await engine.extract({ pageId: 'page_1', text: SAMPLE });

    const byType = new Map(result.claims.map((c) => [c.entityType, c]));
    assert.ok(byType.has('price'), '应识别价格');
    assert.ok(byType.has('link'), '应识别链接');
    assert.ok(byType.has('version'), '应识别版本');
    assert.ok(byType.has('policy'), '应识别政策');
    assert.ok(byType.has('product'), '应识别产品状态');

    const price = byType.get('price');
    assert.equal(price?.assertion, '199 元');
    assert.equal(price?.anchor.paragraphIndex, 0);
    // 该句同时含价格与有效期两条断言：指纹带类型区分，避免共用判定缓存
    assert.equal(
      price?.anchor.fingerprint,
      fingerprintOf('本课程当前售价 199 元，有效期至 2026 年 12 月 31 日。|price:199 元'),
    );
    const dateClaim = byType.get('date');
    assert.ok(dateClaim, '同句的有效期日期应独立成断言');
    assert.notEqual(dateClaim?.anchor.fingerprint, price?.anchor.fingerprint);

    const link = byType.get('link');
    assert.equal(link?.assertion, 'https://example.com/docs/v2');

    const version = byType.get('version');
    assert.equal(version?.assertion, 'v1.2.0');
  });

  it('marks opinions as non-verifiable', async () => {
    const engine = new ExtractionEngine();
    const result = await engine.extract({ pageId: 'page_1', text: SAMPLE });
    const opinions = result.units.filter((u) => u.kind === 'opinion');
    assert.equal(opinions.length, 1);
    assert.match(opinions[0]?.text ?? '', /我觉得/);
    assert.equal(result.stats.verifiable, result.claims.length);
  });

  it('skips author itinerary suggestions but keeps factual showtimes', async () => {
    const engine = new ExtractionEngine();
    const result = await engine.extract({
      pageId: 'page_travel_plan',
      text: '两天的最优组合：Day1 傍晚去人才公园看灯光秀。\n人才公园灯光秀每周五 20:00 开始。',
    });
    // 行程编排句不产出事实断言
    const itinerary = result.claims.filter((claim) => /最优组合|Day1/.test(claim.text));
    assert.equal(itinerary.length, 0, '行程建议句不应被核验');
    // 含客观时刻的灯光秀场次仍是可核验事实：场次排期 + 灯光秀事件各成断言
    const showtime = result.claims.filter((claim) => /灯光秀/.test(claim.text));
    assert.deepEqual(
      showtime.map((claim) => claim.entityType).sort(),
      ['schedule', 'seasonal'],
      '客观场次事实仍应核验',
    );
  });

  it('skips day-plan sentences without objective time figures', async () => {
    const engine = new ExtractionEngine();
    const result = await engine.extract({
      pageId: 'page_day_plan',
      text: 'Day2 访古——上午凤凰古城，中午沙井吃海鲜，下午清平古城，傍晚甘坑。',
    });
    assert.equal(result.claims.length, 0, '整日行程编排不应产出核验断言');
  });

  it('extracts multiple facts from a single sentence for separate verification', async () => {
    const engine = new ExtractionEngine();
    const result = await engine.extract({
      pageId: 'page_multi_fact',
      text: '深圳人才公园（后海站G口出，步行约1公里）：6:00-23:00，周五周六有灯光秀。',
    });
    const types = result.claims.map((claim) => claim.entityType).sort();
    assert.deepEqual(types, ['schedule', 'seasonal', 'transit'],
      '出口、开放时间、场次应各自成断言');
    // 同句多断言的指纹必须互不相同，否则判定缓存会互相串用
    const fingerprints = result.claims.map((claim) => claim.anchor.fingerprint);
    assert.equal(new Set(fingerprints).size, fingerprints.length);
    // 多条断言共享同一句锚点，渲染定位不受影响
    assert.equal(new Set(result.claims.map((claim) => claim.anchor.paragraphIndex)).size, 1);
  });

  it('keeps claims sorted by anchor order', async () => {
    const engine = new ExtractionEngine();
    const result = await engine.extract({ pageId: 'page_1', text: SAMPLE });
    const order = result.claims.map(
      (c) => c.anchor.paragraphIndex * 1000 + c.anchor.sentenceIndex,
    );
    const sorted = [...order].sort((a, b) => a - b);
    assert.deepEqual(order, sorted);
  });

  it('skips price-range and budget sentences but keeps concrete prices', async () => {
    const engine = new ExtractionEngine();
    const result = await engine.extract({
      pageId: 'page_price_range',
      text: '1000元-2000元的手机推荐。\n预算2000元以内怎么选？\n门票 50 元。',
    });
    const prices = result.claims.filter((claim) => claim.entityType === 'price');
    assert.equal(prices.length, 1, '价格区间与预算句不应标注，具体价格应标注');
    assert.equal(prices[0]?.assertion, '50 元');
  });

  it('filters sentences shorter than threshold', async () => {
    const engine = new ExtractionEngine({ minSentenceLength: 6 });
    const result = await engine.extract({ pageId: 'p', text: '199元。' });
    assert.equal(result.claims.length, 0);
  });

  it('adds LLM-only claims without overriding rule claims', async () => {
    const enhancer: ClaimEnhancer = {
      async enhance(sentences): Promise<ExtractedUnit[]> {
        const units: ExtractedUnit[] = sentences
          .filter((s) => s.sentence.includes('停产'))
          .map((s) => ({
            anchor: {
              paragraphIndex: s.paragraphIndex,
              sentenceIndex: s.sentenceIndex,
              fingerprint: fingerprintOf(s.sentence),
            },
            text: s.sentence,
            entityType: 'product',
            assertion: 'LLM 补充断言',
            kind: 'verifiable',
          }));
        units.push({
          anchor: { paragraphIndex: 99, sentenceIndex: 0, fingerprint: 'llm-only' },
          text: 'LLM 新发现的事实点',
          entityType: 'other',
          assertion: 'LLM 新发现',
          kind: 'verifiable',
        });
        return units;
      },
    };
    const engine = new ExtractionEngine({ enhancer });
    const result = await engine.extract({ pageId: 'p', text: SAMPLE });

    const productClaims = result.claims.filter((c) => c.entityType === 'product');
    assert.equal(productClaims.length, 1, '规则结果优先，不应被 LLM 重复覆盖');
    assert.equal(productClaims[0]?.assertion, '停产');
    assert.ok(result.claims.some((c) => c.anchor.fingerprint === 'llm-only'));
  });

  it('degrades to rule-only when enhancer throws', async () => {
    const enhancer: ClaimEnhancer = {
      async enhance() {
        throw new Error('LLM timeout');
      },
    };
    const engine = new ExtractionEngine({ enhancer });
    const result = await engine.extract({ pageId: 'p', text: SAMPLE });
    assert.ok(result.claims.length >= 5);
  });

  it('returns empty result for blank text', async () => {
    const engine = new ExtractionEngine({ enhancer: noopEnhancer });
    const result = await engine.extract({ pageId: 'p', text: '   \n  ' });
    assert.equal(result.claims.length, 0);
    assert.equal(result.stats.paragraphs, 0);
  });

  it('extracts schedule, free ticket, transit and parking claims without marking a pure venue list', async () => {
    const article = `时间：冬春季2024年11月至次年3月，每周五、周六晚上均有灯光秀，亮灯时间为19:00、20:00、21:00（时间以官方发布为准）。
最佳观赏点：人才公园内的无忧广场、星光桥、π桥
门票：免费免预约，直接前往
交通：地铁2号线/11号线后海站H出口步行1.2公里（北门）、地铁2号线登良站C出口步行1公里（西门）
停车场：人才公园停车场需提前预约，可在“美丽深圳”公众号预约。`;

    const engine = new ExtractionEngine();
    const result = await engine.extract({ pageId: 'page_pool', text: article });
    const types = result.claims.map((claim) => claim.entityType);

    assert.ok(types.includes('schedule'), '应识别活动时间');
    assert.ok(!types.includes('venue'), '纯观赏点列表不单独算时效事实');
    assert.ok(types.includes('price'), '应识别免费门票');
    assert.ok(types.includes('transit'), '应识别交通方式');
    assert.ok(types.includes('parking'), '应识别停车场');

    const price = result.claims.find((claim) => claim.entityType === 'price');
    assert.equal(price?.assertion, '免费');
  });

  it('does not mark Christmas narrative as a fact, but keeps a concrete seasonal event', async () => {
    const engine = new ExtractionEngine();
    const narrative = await engine.extract({
      pageId: 'page_xmas',
      text: '各大商场的圣诞氛围已经直接拉满，整理了这份圣诞打卡全攻略。',
    });
    assert.equal(narrative.claims.length, 0);

    const concrete = await engine.extract({
      pageId: 'page_xmas_fact',
      text: '圣诞市集将在12月20日开放。',
    });
    assert.ok(
      concrete.claims.some((claim) => claim.entityType === 'date' || claim.entityType === 'seasonal'),
      '含具体日期的圣诞活动应被识别',
    );
  });
});
