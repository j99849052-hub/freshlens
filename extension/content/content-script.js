/* 时效镜 FreshLens 内容脚本（Chrome MV3 经典脚本，无构建依赖） */
(function () {
  'use strict';

  var LEVEL_CLASS = {
    red: 'fl-red',
    orange: 'fl-orange',
    green: 'fl-green',
    gray: 'fl-gray',
    none: 'fl-none',
  };

  var LEVEL_LABEL = {
    red: '已失效',
    orange: '部分失效',
    green: '仍有效',
    gray: '无法核验',
    none: '观点/经验',
  };

  var CONCLUSION = {
    red: '这句话所说的信息已经发生变化',
    orange: '这句话有部分信息已经变化',
    green: '这句话目前仍然有效',
    gray: '暂时无法确认这句话是否仍然有效',
  };

  var GRAY_CONCLUSION = {
    'search-limited': '在线检索暂受限',
    'source-unavailable': '部分检索页面暂时读不到正文',
    'no-match': '没有找到可核对的资料',
    'needs-evidence': '找到了相关信息，建议点开核对',
    privacy: '含个人信息，仅在本机处理',
  };

  var SOURCE_LABEL = {
    official: '官方来源',
    measurement: '实测结果',
    manual: '人工核对',
    comment: '评论线索',
    danmaku: '弹幕线索',
    search: '检索结果',
  };

  var FACT_LABEL = {
    link: '链接', date: '日期', schedule: '时间', price: '价格', transit: '交通', measurement: '数值',
    seasonal: '活动', parking: '停车', 'version': '版本', policy: '政策', product: '产品', venue: '地点',
  };
  var MARK_PRIORITY = { red: 0, orange: 1, gray: 2, green: 3 };

  var CONTENT_SELECTORS = {
    zhihu: ['.RichText', '.Post-RichText', 'article'],
    wechat: ['#js_content', '.rich_media_content', '.rich_media_area_primary'],
    generic: ['article', 'main'],
  };
  var ZHIHU_QUESTION_CONTENT = '.QuestionHeader-detail .RichText, .AnswerItem .RichContent-inner .RichText';
  var PAGE_CONTROL = 'button,input,textarea,select,label,summary,[role="button"],[role="link"],[role="textbox"],[contenteditable]:not([contenteditable="false"]),[onclick]';

  var state = {
    items: [],
    enabled: true,
    paused: false,
    showGreen: false,
  };

  var status = {
    code: 'idle',
    count: 0,
    message: '',
    hiddenGreen: 0,
  };

  var MAX_ANALYSIS_ATTEMPTS = 3;
  var MAX_OBSERVER_RUNS = 10;
  /** 分批渐进渲染：每批段落数。段落拆分与后端 splitParagraphs 保持一致，段落索引与整页请求相同 */
  var BATCH_PARAGRAPH_SIZE = 6;
  var analysis = { runs: 0, observer: null, observerRuns: 0, scheduled: null, renderedUrl: '', marks: [] };

  function setStatus(code, count, message, hiddenGreen) {
    status = {
      code: code,
      count: count || 0,
      message: message || '',
      hiddenGreen: hiddenGreen || 0,
    };
    return status;
  }

  function getStatus() {
    var reasons = Object.create(null);
    analysis.marks.forEach(function (entry) {
      if (!entry.mark.isConnected) return;
      entry.group.forEach(function (item) {
        if (item.level !== 'gray' || !item.grayReason) return;
        var reason = item.grayReason;
        reasons[reason] = (reasons[reason] || 0) + 1;
      });
    });
    return {
      code: status.code,
      count: status.count,
      message: status.message,
      hiddenGreen: status.hiddenGreen,
      grayReasons: reasons,
    };
  }

  function feedbackSender() {
    return function (verdictId, correction) {
      return new Promise(function (resolve, reject) {
        chrome.runtime.sendMessage({
          type: 'freshlens:feedback',
          payload: { verdictId: verdictId, correction: correction },
        }, function (reply) {
          if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
          else resolve(reply);
        });
      });
    };
  }

  function detectPlatform(url) {
    try {
      var host = new URL(url).hostname;
      if (/(^|\.)zhihu\.com$/.test(host)) return 'zhihu';
      if (host === 'mp.weixin.qq.com') return 'wechat';
    } catch (err) {
      /* 非法 URL 走通用适配 */
    }
    return 'generic';
  }

  function getContentRoot(doc, platform) {
    if (platform === 'zhihu') {
      var question = doc.querySelector('.QuestionPage');
      if (question && question.querySelector(ZHIHU_QUESTION_CONTENT)) return question;
    }
    var selectors = CONTENT_SELECTORS[platform] || [];
    for (var i = 0; i < selectors.length; i += 1) {
      var el = doc.querySelector(selectors[i]);
      if (el && (el.textContent || '').trim().length > 0) return el;
    }
    return doc.body;
  }

  /** 收集段落块；与后端“按行拆分段落”的规则保持一致 */
  function collectBlocks(root) {
    if (!root) return [];
    if (root.matches('.QuestionPage')) {
      return Array.from(root.querySelectorAll(ZHIHU_QUESTION_CONTENT)).filter(function (section) {
        return !section.parentElement.closest(ZHIHU_QUESTION_CONTENT) &&
          !section.closest('.Comments-container, .CommentsV2, [aria-hidden="true"]');
      }).flatMap(collectBlocks);
    }
    var candidates = Array.prototype.slice.call(root.querySelectorAll('p, li'));
    var blocks = candidates.filter(function (el) {
      return (el.textContent || '').trim().length >= 8 && !el.querySelector('p, li');
    });
    if (blocks.length > 0) return blocks;
    if ((root.textContent || '').trim().length > 0) return [root];
    return [];
  }

  function citedLinks(block) {
    var links = new Set();
    var labels = /原文|来源|参考资料|官方(?:公告|说明|通知|原文|报告)|数据出处/;
    Array.from(block.querySelectorAll('a[href]')).some(function (anchor) {
      var previous = anchor.previousSibling;
      var before = previous && previous.nodeType === 3 ? previous.textContent : '';
      if (!labels.test(anchor.textContent || '') && !/(?:来源|原文|参考资料|数据出处)\s*[:：]?\s*$/.test(before)) return false;
      var url = URL.parse(anchor.href);
      if (!url || url.protocol !== 'https:' || url.origin === location.origin || url.username || url.password || url.port) return false;
      if (url.hostname === 'mp.weixin.qq.com') {
        Array.from(url.searchParams.keys()).forEach(function (key) {
          if (!['__biz', 'mid', 'idx', 'sn', 'chksm'].includes(key)) url.searchParams.delete(key);
        });
      } else {
        url.search = '';
      }
      url.hash = '';
      links.add(url.href);
      return links.size === 2;
    });
    return Array.from(links);
  }

  function collectPageText(root, paragraphHeadings, paragraphSections, paragraphSources) {
    var blocks = collectBlocks(root);
    if ((paragraphHeadings || paragraphSources) && root && root !== document.body) {
      var headings = paragraphHeadings ? Array.from(root.querySelectorAll('h1,h2,h3,h4,h5,h6')) : [];
      var nextHeading = 0;
      var heading = '';
      var paragraphIndex = 0;
      var previousSection;
      blocks.forEach(function (block) {
        var section = block.closest(ZHIHU_QUESTION_CONTENT);
        var sources = paragraphSources ? citedLinks(block) : [];
        if (section !== previousSection) heading = '';
        while (nextHeading < headings.length &&
               (headings[nextHeading].compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING)) {
          var headingNode = headings[nextHeading];
          if (!section || section.contains(headingNode)) heading = (headingNode.textContent || '').trim().slice(0, 100);
          nextHeading += 1;
        }
        previousSection = section;
        (block.textContent || '').split(/\r?\n+/).forEach(function (line) {
          if (!line.trim()) return;
          if (heading && paragraphHeadings) paragraphHeadings[paragraphIndex] = heading;
          if (paragraphSections) paragraphSections[paragraphIndex] = section;
          if (sources.length > 0) paragraphSources[paragraphIndex] = sources;
          paragraphIndex += 1;
        });
      });
    }
    return blocks.map(function (el) { return (el.textContent || '').trim(); }).join('\n');
  }

  function splitSentences(paragraph) {
    var matches = paragraph.match(/[^。！？；!?;]+[。！？；!?;]?/g) || [];
    return matches
      .map(function (s) {
        return s.trim();
      })
      .filter(function (s) {
        return s.length > 0;
      });
  }

  /** 读取页面发布时间：meta、JSON-LD、常见日期元素，最后回退到可见日期文本 */
  function readPublishedDate() {
    var selectors = [
      'meta[property="article:published_time"]',
      'meta[itemprop="datePublished"]',
      'meta[name="publishdate"]',
      'meta[name="pubdate"]',
      'time[datetime]',
      '.article-date',
      '.publish-time',
      '.post-date',
      '.rich_media_meta_text',
      '#publish_time',
      '.date',
      '.time',
    ];
    for (var i = 0; i < selectors.length; i += 1) {
      var el = document.querySelector(selectors[i]);
      if (!el) continue;
      var value =
        el.getAttribute('content') || el.getAttribute('datetime') || el.textContent || '';
      if (/20\d{2}/.test(value)) return value.trim().slice(0, 40);
    }

    var scripts = document.querySelectorAll('script[type="application/ld+json"]');
    for (var j = 0; j < scripts.length; j += 1) {
      var raw = scripts[j].textContent || '';
      var match = /"date(?:Published|Created)"\s*:\s*"([^"]+)"/i.exec(raw);
      if (match && match[1] && /20\d{2}/.test(match[1])) return match[1];
    }
    return undefined;
  }

  function buildTextIndex(block) {
    var walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        var parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (parent.closest('mark.fl-mark, script, style, textarea')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    var nodes = [];
    var offsets = [];
    var text = '';
    var node = walker.nextNode();
    while (node) {
      nodes.push(node);
      offsets.push(text.length);
      text += node.nodeValue || '';
      node = walker.nextNode();
    }
    return { nodes: nodes, offsets: offsets, text: text };
  }

  function pointAt(textIndex, nodeIndex, absoluteOffset) {
    var node = textIndex.nodes[nodeIndex];
    return { node: node, offset: absoluteOffset - textIndex.offsets[nodeIndex] };
  }

  /**
   * 在段落内把某句话包裹成 <mark>，支持句子跨越多个文本节点（如被 <b>/<a> 拆开）。
   */
  function wrapSentence(block, sentence, level, dataset) {
    var target = String(sentence || '').trim();
    if (!target || block.closest(PAGE_CONTROL + ',a[href]')) return null;

    var index = buildTextIndex(block);
    var startOffset = index.text.indexOf(target);
    if (startOffset === -1) return null;

    var endOffset = startOffset + target.length;
    var startNodeIndex = -1;
    var endNodeIndex = -1;
    for (var i = 0; i < index.nodes.length; i += 1) {
      var nodeStart = index.offsets[i];
      var nodeEnd = nodeStart + (index.nodes[i].nodeValue || '').length;
      if (startNodeIndex === -1 && startOffset >= nodeStart && startOffset < nodeEnd) {
        startNodeIndex = i;
      }
      if (endOffset > nodeStart && endOffset <= nodeEnd) {
        endNodeIndex = i;
      }
    }
    if (startNodeIndex === -1 || endNodeIndex === -1) return null;

    var range = document.createRange();
    var start = pointAt(index, startNodeIndex, startOffset);
    var end = pointAt(index, endNodeIndex, endOffset);
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    if (start.node.parentElement.closest(PAGE_CONTROL + ',a[href]') ||
        end.node.parentElement.closest(PAGE_CONTROL + ',a[href]') ||
        Array.from(block.querySelectorAll(PAGE_CONTROL)).some(function (control) { return range.intersectsNode(control); })) return null;

    var mark = document.createElement('mark');
    mark.className = 'fl-mark ' + (LEVEL_CLASS[level] || 'fl-gray');
    Object.keys(dataset || {}).forEach(function (key) {
      mark.dataset[key] = String(dataset[key]);
    });
    mark.appendChild(range.extractContents());
    range.insertNode(mark);
    return mark;
  }

  var selectedMark = null;

  function selectMark(mark) {
    if (selectedMark) selectedMark.removeAttribute('aria-current');
    selectedMark = mark || null;
    if (selectedMark) selectedMark.setAttribute('aria-current', 'true');
  }

  function clearAnnotations(keepSelectionPanel) {
    selectMark(null);
    analysis.marks = [];
    var marks = Array.prototype.slice.call(document.querySelectorAll('mark.fl-mark'));
    marks.forEach(function (mark) {
      var parent = mark.parentNode;
      if (!parent) return;
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
      parent.removeChild(mark);
      parent.normalize();
    });

    var panel = document.getElementById('freshlens-panel');
    if (panel && !(keepSelectionPanel && panel.dataset.selection === 'true')) panel.classList.remove('fl-open');
    return marks.length;
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function ensurePanel() {
    var panel = document.getElementById('freshlens-panel');
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'freshlens-panel';
      panel.className = 'fl-panel';
      document.body.appendChild(panel);
    }
    return panel;
  }

  function splitSnapshot(snapshot) {
    var value = String(snapshot || '');
    var index = value.indexOf('｜');
    if (index === -1) return { title: '', snippet: value };
    return { title: value.slice(0, index), snippet: value.slice(index + 1) };
  }

  function hostOf(url) {
    try {
      return new URL(url).hostname.replace(/^www\./, '');
    } catch (err) {
      return '';
    }
  }

  function tagClassOf(sourceType) {
    if (sourceType === 'official') return 'fl-tag-official';
    if (sourceType === 'measurement') return 'fl-tag-measurement';
    return 'fl-tag-search';
  }

  function sourceCardHtml(source, index) {
    var parts = splitSnapshot(source.snapshot);
    var host = hostOf(source.sourceUrl || '');
    return (
      '<li class="fl-source' +
      (index >= 2 ? ' fl-hidden' : '') +
      '">' +
      '<div class="fl-source-top">' +
      '<span class="fl-tag ' +
      tagClassOf(source.sourceType) +
      '">' +
      escapeHtml(SOURCE_LABEL[source.sourceType] || source.sourceType) +
      '</span>' +
      (host ? '<span class="fl-domain">' + escapeHtml(host) + '</span>' : '') +
      '</div>' +
      (parts.title ? '<div class="fl-source-title">' + escapeHtml(parts.title) + '</div>' : '') +
      '<div class="fl-source-snippet">' + escapeHtml(parts.snippet) + '</div>' +
      (source.diff ? '<div class="fl-compare">' + escapeHtml(source.diff) + '</div>' : '') +
      (source.sourceUrl
        ? '<a class="fl-source-link" href="' +
          escapeHtml(source.sourceUrl) +
          '" target="_blank" rel="noreferrer">查看来源 →</a>'
        : '') +
      '</li>'
    );
  }

  /** 选出一条最值得放在顶部的关键证据；红色优先当年来源，其他颜色优先与原文事实重叠最多的来源 */
  function selectKeyEvidence(item) {
    var evidence = item.evidence || [];
    if (evidence.length === 0) return null;
    var currentYear = String(new Date().getFullYear());
    if (item.level === 'red') {
      var officialHit = evidence.filter(function (source) {
        return source.sourceType === 'official' && String(source.snapshot || '').indexOf(currentYear) !== -1;
      })[0];
      if (officialHit) return { source: officialHit, label: '官方最新信息' };
      var searchHit = evidence.filter(function (source) {
        return source.sourceType === 'search' && String(source.snapshot || '').indexOf(currentYear) !== -1;
      })[0];
      if (searchHit) return { source: searchHit, label: '最新相关信息（非官方）' };
      return null;
    }
    var ranked = evidence.every(function (source) { return Boolean(source.diff); }) ? evidence : evidence.slice().sort(function (a, b) {
      return sourceScore(b, item) - sourceScore(a, item);
    });
    return {
      source: ranked[0],
      label: item.level === 'green' ? '支持该结论的关键信息' : '来源信息（需核对）',
    };
  }

  /** 提取句子里的时间、价格、日期，用于和来源做直接对比 */
  function factsOf(text) {
    var normalized = String(text == null ? '' : text).replace(/\s+/g, '').replace(/：/g, ':');
    return {
      clocks: normalized.match(/\d{1,2}:\d{2}(?:[—\-~至到]\d{1,2}:\d{2})?|\d+小时/g) || [],
      prices: normalized.match(/免费|免票|¥\d+|\d+元/g) || [],
      dates: normalized.match(/(?:20\d{2}年)?\d{1,2}月\d{1,2}日/g) || [],
    };
  }

  function sourceScore(source, item) {
    var text = String(source.snapshot || '').replace(/\s+/g, '');
    var facts = factsOf(item.text);
    var score = source.sourceType === 'official' ? 2 : 0;
    facts.clocks.forEach(function (value) {
      if (text.indexOf(value) !== -1) score += 2;
    });
    facts.prices.forEach(function (value) {
      if (text.indexOf(value) !== -1) score += 2;
    });
    if (item.entityType === 'transit' && /地铁|出口|站/.test(text)) score += 2;
    if (item.entityType === 'schedule' && /开放|营业|时间|小时/.test(text)) score += 1;
    return score;
  }

  /** 直接把原文和来源的关键事实放在一起，指出一致或可能变化 */
  function comparisonHtml(item, selection) {
    if (!selection) return '';
    if (selection.source.diff) return '<div class="fl-compare">' + escapeHtml(selection.source.diff) + '</div>';
    var claim = factsOf(item.text);
    var source = factsOf(selection.source.snapshot);
    var notes = [];
    if (claim.clocks.length > 0 && source.clocks.length > 0) {
      var sameTime = claim.clocks.some(function (left) {
        return source.clocks.some(function (right) {
          return left.indexOf(right) !== -1 || right.indexOf(left) !== -1;
        });
      });
      notes.push(sameTime
        ? '来源时间与原文一致'
        : '来源时间：' + source.clocks.join('、') + '；原文：' + claim.clocks.join('、') + '，可能已变化');
    }
    if (claim.prices.length > 0 && source.prices.length > 0) {
      var samePrice = claim.prices.some(function (value) {
        return source.prices.indexOf(value) !== -1;
      });
      notes.push(samePrice
        ? '来源价格与原文一致'
        : '来源价格：' + source.prices.join('、') + '；原文：' + claim.prices.join('、') + '，可能已变化');
    }
    if (notes.length === 0) notes.push('来源没有直接提到原文的时间或价格，请点开核对');
    var warning = notes.some(function (note) {
      return /可能已变化|没有直接提到/.test(note);
    });
    return '<div class="fl-compare ' + (warning ? 'fl-compare-warn' : 'fl-compare-ok') + '">' +
      escapeHtml(notes.join('；')) +
      '</div>';
  }

  function originalHtml(item) {
    return (
      '<div class="fl-original">' +
      '<div class="fl-card-label">原文关键信息</div>' +
      '<div class="fl-original-text">' +
      highlightFacts(item.text) +
      '</div>' +
      '</div>'
    );
  }

  /** 把时间、年份、价格等关键数字标出来，方便一眼看到 */
  function highlightFacts(text) {
    return escapeHtml(text)
      .replace(/(\d{1,2}\s*[:：]\s*\d{2}\s*(?:[—\-~至]\s*\d{1,2}\s*[:：]\s*\d{2})?)/g, '<em>$1</em>')
      .replace(/(20\d{2}\s*年?)/g, '<em>$1</em>')
      .replace(/(免费|免预约|无需预约|¥\s?\d+|\d+\s*元)/g, '<em>$1</em>');
  }

  function eventSummary(text) {
    var action = /施工|封闭|停运|限流|管控|维修|临时管理|暂停开放|闭园|闭馆/;
    var source = String(text || '').split(/[。；\n]/);
    for (var i = 0; i < source.length; i += 1) {
      var clause = source[i].trim();
      if (action.test(clause) && /\d{1,2}\s*月\s*\d{1,2}\s*日|20\d{2}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}\s*[:：]\s*\d{2}/.test(clause)) {
        return clause;
      }
    }
    return '';
  }

  function keyInfoHtml(item, selection) {
    if (!selection) return '';
    var source = selection.source;
    var parts = splitSnapshot(source.snapshot);
    var host = hostOf(source.sourceUrl || '');
    var text = parts.snippet || parts.title;
    var event = eventSummary(text);
    return (
      '<div class="fl-keyinfo fl-keyinfo-' + item.level + '">' +
      '<div class="fl-keyinfo-label">' + escapeHtml(selection.label) + '</div>' +
      (event ? '<div class="fl-event">来源提及的安排 · ' + escapeHtml(event) + '</div>' : '') +
      '<div class="fl-keyinfo-text">' + highlightFacts(text) + '</div>' +
      '<div class="fl-keyinfo-meta">' +
      escapeHtml(parts.title || '') +
      (host ? ' · ' + escapeHtml(host) : '') +
      '</div>' +
      (source.sourceUrl
        ? '<a class="fl-keyinfo-link" href="' +
          escapeHtml(source.sourceUrl) +
          '" target="_blank" rel="noreferrer">查看来源 →</a>'
        : '') +
      '</div>'
    );
  }

  /** 手动搜索优先用不带 site: 的检索词，而不是最后一次重试的查询 */
  function manualQuery(item) {
    var query = String(item.manualQuery || item.searchQuery || '')
      .replace(/\bsite:[^\s]+/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!query) query = String(item.text || '').trim();
    return query.slice(0, 80);
  }

  function manualSearchHtml(item) {
    if (item.grayReason === 'privacy') return '';
    var text = manualQuery(item);
    if (!text) return '';
    var query = encodeURIComponent(text);
    return (
      '<div class="fl-manual">' +
      '<span>手动核对：</span>' +
      '<a href="https://www.bing.com/search?q=' +
      query +
      '" target="_blank" rel="noreferrer">必应</a>' +
      '<span>·</span>' +
      '<a href="https://www.zhihu.com/search?type=content&q=' +
      query +
      '" target="_blank" rel="noreferrer">知乎</a>' +
      '<span>·</span>' +
      '<a href="https://www.baidu.com/s?wd=' +
      query +
      '" target="_blank" rel="noreferrer">百度</a>' +
      '<span>·</span>' +
      '<a href="https://www.so.com/s?q=' +
      query +
      '" target="_blank" rel="noreferrer">360搜索</a>' +
      '</div>'
    );
  }

  function showPanel(item, options, mark, group) {
    var opts = options || {};
    var panel = ensurePanel();
    panel.dataset.selection = String(opts.selection === true);
    selectMark(mark);
    var evidence = item.evidence || [];
    var key = selectKeyEvidence(item);
    // 顶部已经展示的关键来源不再在列表里重复出现
    var listEvidence = key
      ? evidence.filter(function (source) {
          return source !== key.source;
        })
      : evidence;
    var cards = listEvidence.map(sourceCardHtml).join('');
    var more =
      listEvidence.length > 2
        ? '<button class="fl-more" type="button">展开全部 ' + listEvidence.length + ' 条来源</button>'
        : '';
    var sourcesBlock = listEvidence.length
      ? '<div class="fl-section">其他来源<span class="fl-count">' +
        listEvidence.length +
        '</span></div><ul class="fl-sources">' +
        cards +
        '</ul>' +
        more
      : '';
    var manual = manualSearchHtml(item);
    var hasAlternateSource = listEvidence.some(function (source) { return Boolean(source.sourceUrl); });
    var sourceActions = hasAlternateSource
      ? '<div class="fl-source-actions"><span class="fl-source-count">共找到 ' +
        evidence.filter(function (source) { return Boolean(source.sourceUrl); }).length +
        ' 条来源</span><button class="fl-source-fallback" type="button">查看其他来源</button></div>'
      : '';
    var factChooser = group && group.length > 1
      ? '<div class="fl-facts" role="group" aria-label="同句核验项">' +
        group.map(function (fact, index) {
          return '<button type="button" class="fl-fact" data-index="' + index +
            '" aria-pressed="' + (fact === item) + '">' + escapeHtml(FACT_LABEL[fact.entityType] || '事实') +
            (fact.assertion && fact.entityType !== 'link' ? ' · ' + escapeHtml(fact.assertion.slice(0, 32)) : '') +
            '</button>';
        }).join('') + '</div>'
      : '';
    var details = item.searchQuery
      ? '<details class="fl-details"><summary>核验详情</summary><div>检索词：<code>' +
        escapeHtml(item.searchQuery) +
        '</code></div></details>'
      : '';
    var hasEvidence = evidence.length > 0;
    var badgeLabel = item.level === 'gray' && hasEvidence
      ? '待核对'
      : (LEVEL_LABEL[item.level] || item.level);
    var conclusion = item.level === 'gray'
      ? (GRAY_CONCLUSION[item.grayReason] || (hasEvidence
        ? GRAY_CONCLUSION['needs-evidence'] : CONCLUSION.gray))
      : (CONCLUSION[item.level] || '暂时无法判断');

    panel.innerHTML =
      '<div class="fl-head">' +
      '<span class="fl-badge fl-' +
      item.level +
      '">' +
      escapeHtml(badgeLabel) +
      '</span>' +
      '<button class="fl-close" type="button" aria-label="关闭">×</button>' +
      '</div>' +
      '<div class="fl-body">' +
      factChooser +
      originalHtml(item) +
      '<p class="fl-conclusion fl-conclusion-' +
      item.level +
      '">' +
      escapeHtml(conclusion) +
      '</p>' +
      '<p class="fl-summary">' +
      escapeHtml(item.reason) +
      '</p>' +
      keyInfoHtml(item, key) +
      comparisonHtml(item, key) +
      sourcesBlock +
      sourceActions +
      manual +
      (item.needsRecheck
        ? '<p class="fl-recheck">评论区/弹幕提示可能有更新，已加入复查队列</p>'
        : '') +
      details +
      '<details class="fl-correction-box">' +
      '<summary>发现判断有误？提交纠错</summary>' +
      '<p class="fl-correction-help">提交后会记录在本机并清除这条缓存，下次刷新重新核验。</p>' +
      '<textarea class="fl-correction" placeholder="说明这条信息哪里不准确"></textarea>' +
      '<button class="fl-submit" type="button">提交纠错</button>' +
      '<p class="fl-submitted" role="status"></p>' +
      '</details>' +
      '</div>';

    panel.classList.add('fl-open');
    panel.scrollTop = 0;

    var close = panel.querySelector('.fl-close');
    if (close) {
      close.addEventListener('click', function () {
        panel.classList.remove('fl-open');
        selectMark(null);
      });
    }

    Array.prototype.forEach.call(panel.querySelectorAll('.fl-fact'), function (button) {
      button.addEventListener('click', function () {
        var index = Number(button.dataset.index);
        var selected = group && group[index];
        if (!selected || selected === item) return;
        showPanel(selected, opts, mark, group);
        panel.querySelectorAll('.fl-fact')[index].focus();
      });
    });

    var moreButton = panel.querySelector('.fl-more');
    if (moreButton) {
      moreButton.addEventListener('click', function () {
        Array.prototype.forEach.call(panel.querySelectorAll('.fl-source.fl-hidden'), function (el) {
          el.classList.remove('fl-hidden');
        });
        moreButton.remove();
      });
    }

    var fallbackButton = panel.querySelector('.fl-source-fallback');
    if (fallbackButton) {
      fallbackButton.addEventListener('click', function () {
        var link = panel.querySelector('.fl-source-link') || panel.querySelector('.fl-manual a');
        if (!link) return;
        if (moreButton && link.closest('.fl-source.fl-hidden')) moreButton.click();
        link.focus();
      });
    }

    var submit = panel.querySelector('.fl-submit');
    if (submit) {
      submit.addEventListener('click', async function () {
        var textarea = panel.querySelector('.fl-correction');
        var value = textarea ? String(textarea.value || '').trim() : '';
        if (!value || submit.disabled) return;
        var note = panel.querySelector('.fl-submitted');
        submit.disabled = true;
        textarea.readOnly = true;
        note.textContent = '正在提交…';
        try {
          if (typeof opts.onSubmitCorrection === 'function') opts.onSubmitCorrection(item, value);
          var send = opts.requestFeedback || feedbackSender();
          var reply = await send(item.verdictId, value);
          if (!reply || reply.ok !== true) throw new Error('Missing acknowledgement');
          textarea.value = '';
          note.textContent = '已收到纠错，下次刷新会重新核验。';
        } catch (_) {
          note.textContent = '提交失败，文字已保留。请确认本地服务已启动后再试。';
        } finally {
          submit.disabled = false;
          textarea.readOnly = false;
        }
      });
    }

    return panel;
  }

  function findBlock(blocks, item) {
    var anchor = item.anchor || {};
    var index = typeof anchor.paragraphIndex === 'number' ? anchor.paragraphIndex : -1;
    var sentence = String(item.text || '').trim();
    if (index >= 0 && index < blocks.length) {
      var text = (blocks[index].textContent || '').trim();
      if (sentence && text.indexOf(sentence) !== -1) return blocks[index];
    }
    for (var i = 0; i < blocks.length; i += 1) {
      if (sentence && (blocks[i].textContent || '').indexOf(sentence) !== -1) return blocks[i];
    }
    return null;
  }

  function shouldRender(item, options) {
    if (item.level === 'none') return false;
    if (item.level === 'green') return options.showGreen === true;
    return item.visible !== false;
  }

  function renderMark(blocks, group, options) {
    var item = group[0];
    var block = findBlock(blocks, item);
    if (!block) return null;
    var mark = wrapSentence(block, item.text, item.level, {
      verdictId: item.verdictId,
      claimId: item.claimId,
      level: item.level,
    });
    if (!mark) return null;
    mark.addEventListener('click', function (event) {
      if (event.target.closest && event.target.closest(PAGE_CONTROL + ',a[href]')) return;
      if (typeof options.onMarkClick === 'function') {
        options.onMarkClick(item, mark);
      } else {
        showPanel(item, options, mark, group);
      }
    });
    return mark;
  }

  /**
   * 渲染标注。返回成功标注数量。
   * options: { showGreen, onMarkClick(item, mark), onSubmitCorrection(item, text), requestFeedback(verdictId, text) }
   */
  function applyAnnotations(items, options) {
    var opts = options || {};
    var incoming = Array.isArray(items) ? items : [];
    if (!opts.append) clearAnnotations(true);
    state.items = opts.append ? state.items.concat(incoming) : incoming;
    state.showGreen = opts.showGreen === true;

    if (!isEnabled()) {
      setStatus('disabled', 0, '标注已关闭');
      return 0;
    }

    var platform = detectPlatform(location.href);
    var root = getContentRoot(document, platform);
    var blocks = collectBlocks(root);
    analysis.renderedUrl = location.href;

    var groups = new Map();
    incoming.forEach(function (item) {
      if (item.level === 'none') return;
      var anchor = item.anchor || {};
      var key = JSON.stringify([anchor.paragraphIndex, anchor.sentenceIndex, item.text]);
      var group = groups.get(key) || [];
      group.push(item);
      groups.set(key, group);
    });
    groups.forEach(function (group) {
      if (!group.some(function (item) { return shouldRender(item, opts); })) return;
      group.sort(function (a, b) {
        return Number(shouldRender(b, opts)) - Number(shouldRender(a, opts)) ||
          MARK_PRIORITY[a.level] - MARK_PRIORITY[b.level];
      });
      var mark = renderMark(blocks, group, opts);
      if (!mark) return;
      analysis.marks.push({ mark: mark, group: group });
    });
    var applied = analysis.marks.filter(function (entry) { return entry.mark.isConnected; }).length;

    var hiddenGreen = !state.showGreen
      ? state.items.filter(function (item) { return item.level === 'green'; }).length
      : 0;

    if (state.items.length === 0) {
      setStatus('empty', 0, '本页未识别到可核验的时效信息（多为观点或方案介绍）', hiddenGreen);
    } else if (hiddenGreen > 0 && !state.items.some(function (item) { return shouldRender(item, opts); })) {
      setStatus('hidden', 0, '绿色标注当前隐藏，可在扩展中开启显示', hiddenGreen);
    } else if (applied === 0) {
      setStatus('empty', 0, '识别到时效信息，但当前页面无法定位对应文字', hiddenGreen);
    } else {
      setStatus('ok', applied, '已标注 ' + applied + ' 处', hiddenGreen);
    }

    return applied;
  }

  function setEnabled(enabled) {
    state.enabled = enabled !== false;
    state.paused = false;
    return refreshEnabled();
  }

  function isEnabled() {
    return state.enabled && !state.paused;
  }

  function refreshEnabled() {
    if (!isEnabled()) {
      document.getElementById('freshlens-selection-review')?.remove();
      clearAnnotations();
      setStatus('disabled', 0, '标注已关闭');
    } else {
      applyAnnotations(state.items, { showGreen: state.showGreen, requestFeedback: feedbackSender() });
    }
    return isEnabled();
  }

  function requestAnalysis(attempt) {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.id) return;

    var pageUrl = location.href;
    var platform = detectPlatform(pageUrl);
    var root = getContentRoot(document, platform);
    var paragraphHeadings = platform === 'zhihu' ? {} : undefined;
    var paragraphSections = [];
    var paragraphSources = {};
    var text = collectPageText(root, paragraphHeadings, paragraphSections, paragraphSources);
    if (!text) {
      setStatus('empty', 0, '当前页面没有可读取的正文');
      return;
    }

    var run = ++analysis.runs;

    // 与后端 splitParagraphs 一致地拆段：保证每批的段落索引与整页请求完全对应
    var paragraphs = text
      .split(/\r?\n+/)
      .map(function (line) { return line.trim(); })
      .filter(function (line) { return line.length > 0; });
    if (paragraphs.length === 0) {
      setStatus('empty', 0, '当前页面没有可读取的正文');
      return;
    }

    var batches = [];
    for (var start = 0; start < paragraphs.length;) {
      var end = start + 1;
      while (end < paragraphs.length && end - start < BATCH_PARAGRAPH_SIZE &&
        paragraphSections[end] === paragraphSections[start]) end += 1;
      batches.push({
        offset: start,
        count: end - start,
        text: paragraphs.slice(start, end).join('\n'),
      });
      start = end;
    }

    setStatus('loading', 0, batches.length > 1
      ? '正在核验 1/' + batches.length + ' 批…'
      : '正在分析页面…');

    var publishedAt = readPublishedDate();
    var batchIndex = 0;

    /** 批内段落索引 → 全页段落索引，供后端小节标题推断使用 */
    function headingsForBatch(batch) {
      if (!paragraphHeadings) return undefined;
      var map = {};
      for (var i = 0; i < batch.count; i += 1) {
        var heading = paragraphHeadings[batch.offset + i];
        if (heading) map[i] = heading;
      }
      return map;
    }

    function sendBatch() {
      // SPA 导航后旧的分批链必须中止，避免把上一页的标注渲染到新页面
      if (location.href !== pageUrl || run !== analysis.runs) return;
      var batch = batches[batchIndex];
      var section = paragraphSections[batch.offset];
      var answer = section && section.closest('.AnswerItem');
      var answerDate = answer && answer.querySelector('meta[itemprop="datePublished"], time[datetime]');
      var batchSources = {};
      for (var i = 0; i < batch.count; i += 1) {
        if (paragraphSources[batch.offset + i]) batchSources[i] = paragraphSources[batch.offset + i];
      }
      var precedingInSection = batch.offset > 0 &&
        paragraphSections[batch.offset - 1] === section &&
        (!paragraphHeadings || paragraphHeadings[batch.offset - 1] === paragraphHeadings[batch.offset]);

      chrome.runtime.sendMessage(
        {
          type: 'freshlens:analyze',
          payload: {
            url: pageUrl,
            platform: platform,
            title: document.title,
            publishedAt: answer ? answerDate?.getAttribute('content') || answerDate?.getAttribute('datetime') || undefined : publishedAt,
            paragraphHeadings: headingsForBatch(batch),
            paragraphSources: Object.keys(batchSources).length ? batchSources : undefined,
            previousParagraphInSection: precedingInSection ? paragraphs[batch.offset - 1].slice(0, 640) : undefined,
            text: batch.text,
          },
        },
        function (response) {
          if (location.href !== pageUrl || run !== analysis.runs) return;
          if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) {
            setStatus('error', 0, '无法连接本地服务，请确认后端已启动（localhost:8787）');
            return;
          }
          if (!response || !response.ok || !response.data) {
            setStatus('error', 0, (response && response.error) || '标注服务返回异常');
            return;
          }

          // 批内段落索引换算回全页索引，与一次性整页请求的行为保持一致
          var items = (response.data.items || []).map(function (entry) {
            var copy = Object.assign({}, entry);
            if (copy.anchor && typeof copy.anchor.paragraphIndex === 'number') {
              copy.anchor = Object.assign({}, copy.anchor, {
                paragraphIndex: copy.anchor.paragraphIndex + batch.offset,
              });
            }
            return copy;
          });
          applyAnnotations(items, {
            append: batchIndex > 0,
            showGreen: state.showGreen,
            requestFeedback: feedbackSender(),
          });

          batchIndex += 1;
          if (batchIndex < batches.length) {
            if (isEnabled()) {
              var progress = getStatus();
              setStatus('loading', progress.count, '正在核验 ' + (batchIndex + 1) + '/' + batches.length + ' 批…', progress.hiddenGreen);
            }
            sendBatch();
            return;
          }

          // SPA 页面正文可能晚于 content script 渲染，未识别到时重试
          if (getStatus().code === 'empty' && attempt + 1 < MAX_ANALYSIS_ATTEMPTS) {
            setTimeout(function () {
              if (location.href === pageUrl && run === analysis.runs) requestAnalysis(attempt + 1);
            }, 2000);
          } else if (getStatus().code === 'empty') {
            watchForUpdates();
          }
        },
      );
    }

    sendBatch();
  }

  function startMarkRepair() {
    if (typeof MutationObserver === 'undefined') return;
    var repairTimer = null;

    function hasRemovedMarks() {
      return typeof document !== 'undefined' && isEnabled() && analysis.renderedUrl === location.href &&
        analysis.marks.some(function (entry) { return !entry.mark.isConnected; });
    }

    // 知乎/微信等页面可能整块摘掉正文再插入新节点。只恢复丢失的标记，保留已打开的浮窗。
    var observer = new MutationObserver(function () {
      if (repairTimer || !hasRemovedMarks()) return;
      repairTimer = setTimeout(function () {
        repairTimer = null;
        if (!hasRemovedMarks()) return;
        var platform = detectPlatform(location.href);
        var root = getContentRoot(document, platform);
        if (!root || root === document.body) return;
        var blocks = collectBlocks(root);
        var options = { requestFeedback: feedbackSender() };
        analysis.marks.forEach(function (entry) {
          if (entry.mark.isConnected) return;
          var mark = renderMark(blocks, entry.group, options);
          if (mark) {
            if (entry.mark === selectedMark) selectMark(mark);
            entry.mark = mark;
          }
        });
        var count = analysis.marks.filter(function (entry) { return entry.mark.isConnected; }).length;
        if (count > 0) setStatus('ok', count, '已标注 ' + count + ' 处');
      }, 100);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  /** 监听动态渲染的内容；仅在“当前无标注”时启用，避免反复请求 */
  function watchForUpdates() {
    if (analysis.observer || typeof MutationObserver === 'undefined') return;
    var root = getContentRoot(document, detectPlatform(location.href)) || document.body;
    if (!root) return;

    analysis.observer = new MutationObserver(function () {
      if (analysis.observerRuns >= MAX_OBSERVER_RUNS) {
        analysis.observer.disconnect();
        analysis.observer = null;
        return;
      }
      if (analysis.scheduled) return;
      analysis.scheduled = setTimeout(function () {
        analysis.scheduled = null;
        analysis.observerRuns += 1;
        requestAnalysis(MAX_ANALYSIS_ATTEMPTS - 1);
      }, 3000);
    });
    analysis.observer.observe(root, { childList: true, subtree: true });
  }

  function startSelectionReview() {
    var button = document.createElement('button');
    button.type = 'button';
    button.id = 'freshlens-selection-review';
    button.addEventListener('mousedown', function (event) { event.preventDefault(); });
    var selectedText = '';
    var publicationDate;
    var selectionUrl;
    var selectionSources = [];

    document.addEventListener('selectionchange', function () {
      if (button.disabled) return;
      var selection = window.getSelection();
      var text = selection ? selection.toString().trim() : '';
      var range = selection && selection.rangeCount > 0 && selection.getRangeAt(0);
      var node = range && range.commonAncestorContainer;
      var element = node && (node.nodeType === 1 ? node : node.parentElement);
      var platform = detectPlatform(location.href);
      var root = getContentRoot(document, platform);
      if (!isEnabled() || text.length < 8 || text.length > 280 || !element ||
          !root || !root.contains(element) || element.closest('input, textarea, [contenteditable], #freshlens-panel') ||
          (root.matches('.QuestionPage') && !element.closest(ZHIHU_QUESTION_CONTENT))) {
        button.remove();
        return;
      }
      selectedText = text;
      selectionUrl = location.href;
      var block = element.closest('p, li');
      selectionSources = block ? citedLinks(block) : [];
      var answer = element.closest('.AnswerItem');
      var date = answer && answer.querySelector('meta[itemprop="datePublished"], time[datetime]');
      publicationDate = answer ? date?.getAttribute('content') || date?.getAttribute('datetime') || undefined : readPublishedDate();
      button.textContent = '核验选中文字';
      if (!button.isConnected) document.body.appendChild(button);
    });

    button.addEventListener('click', function () {
      if (!isEnabled() || location.href !== selectionUrl || !selectedText || button.disabled) return;
      var pageUrl = selectionUrl;
      button.disabled = true;
      button.textContent = '正在核验…';
      chrome.runtime.sendMessage({
        type: 'freshlens:analyze',
        payload: {
          url: pageUrl,
          platform: detectPlatform(pageUrl),
          title: document.title,
          publishedAt: publicationDate,
          text: selectedText,
          selection: true,
          paragraphSources: selectionSources.length ? { 0: selectionSources } : undefined,
        },
      }, function (response) {
        var failed = chrome.runtime.lastError;
        button.disabled = false;
        if (!isEnabled() || location.href !== pageUrl || !button.isConnected) return;
        var items = !failed && response && response.ok && response.data && response.data.items;
        if (!items || items.length === 0) {
          button.textContent = '核验未完成，点击重试';
          return;
        }
        button.remove();
        showPanel(items[0], { selection: true, requestFeedback: feedbackSender() }, undefined, items);
      });
    });
  }

  function bootstrap() {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.id) return;

    chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
      if (!message || !message.type) return undefined;

      if (message.type === 'freshlens:get-status') {
        sendResponse(getStatus());
        return true;
      }
      if (message.type === 'freshlens:set-enabled') {
        setEnabled(message.enabled);
        sendResponse(getStatus());
        return true;
      }
      if (message.type === 'freshlens:set-show-green') {
        state.showGreen = message.showGreen === true;
        applyAnnotations(state.items, {
          showGreen: state.showGreen,
          requestFeedback: feedbackSender(),
        });
        sendResponse(getStatus());
        return true;
      }
      return undefined;
    });

    function start() {
      requestAnalysis(0);
      startSelectionReview();
      startMarkRepair();
      startNavigationWatcher();
    }

    if (!chrome.storage || !chrome.storage.local) {
      start();
      return;
    }
    chrome.storage.local.get({ enabled: true, showGreen: false }, function (settings) {
      if (settings) {
        state.enabled = settings.enabled !== false;
        state.showGreen = settings.showGreen === true;
      }
      start();
    });
  }

  /** 知乎等 SPA：URL 变化后需要重新分析，而不是停留在旧页面结果 */
  function startNavigationWatcher() {
    var currentUrl = location.href;

    function resetForNavigation() {
      currentUrl = location.href;
      analysis.observerRuns = 0;
      if (analysis.observer) {
        analysis.observer.disconnect();
        analysis.observer = null;
      }
      state.items = [];
      document.getElementById('freshlens-selection-review')?.remove();
      clearAnnotations();
      requestAnalysis(0);
    }

    setInterval(function () {
      if (location.href !== currentUrl) resetForNavigation();
    }, 1200);

    window.addEventListener('popstate', function () {
      if (location.href !== currentUrl) resetForNavigation();
    });
  }

  globalThis.FreshLens = {
    version: '0.8.18',
    LEVEL_CLASS: LEVEL_CLASS,
    LEVEL_LABEL: LEVEL_LABEL,
    detectPlatform: detectPlatform,
    getContentRoot: getContentRoot,
    collectBlocks: collectBlocks,
    collectPageText: collectPageText,
    splitSentences: splitSentences,
    readPublishedDate: readPublishedDate,
    wrapSentence: wrapSentence,
    applyAnnotations: applyAnnotations,
    clearAnnotations: clearAnnotations,
    showPanel: showPanel,
    setEnabled: setEnabled,
    getStatus: getStatus,
  };

  document.addEventListener('keydown', function (event) {
    if (!state.enabled || event.defaultPrevented || event.repeat || event.isComposing || event.code !== 'KeyF' ||
        !event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey) return;
    if (event.target.closest && event.target.closest('input,textarea,select,[role="textbox"],[contenteditable]:not([contenteditable="false"])')) return;
    event.preventDefault();
    state.paused = !state.paused;
    refreshEnabled();
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap);
  } else {
    bootstrap();
  }
})();
