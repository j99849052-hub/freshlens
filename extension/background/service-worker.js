/* 时效镜 FreshLens 后台服务：负责与本地 API 通信 */
(function () {
  'use strict';

  var API_BASE = 'http://localhost:8787';

  /** 允许用户在 popup 中改本地服务地址/端口；默认保持 localhost:8787。 */
  function resolveApiBase() {
    return new Promise(function (resolve) {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
        resolve(API_BASE);
        return;
      }
      chrome.storage.local.get({ apiBase: API_BASE }, function (settings) {
        var value = settings && typeof settings.apiBase === 'string'
          ? settings.apiBase.trim().replace(/\/$/, '')
          : '';
        resolve(/^https?:\/\/[^/]+$/.test(value) ? value : API_BASE);
      });
    });
  }

  async function annotate(payload, fetchImpl) {
    var request = fetchImpl || fetch;
    var base = await resolveApiBase();
    var response = await request(base + '/api/annotate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      throw new Error('标注接口返回 ' + response.status);
    }
    return response.json();
  }

  async function sendFeedback(payload, fetchImpl) {
    var request = fetchImpl || fetch;
    var base = await resolveApiBase();
    var response = await request(base + '/api/feedback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      throw new Error('反馈接口返回 ' + response.status);
    }
    return response.json();
  }

  globalThis.FreshLensSW = {
    API_BASE: API_BASE,
    resolveApiBase: resolveApiBase,
    annotate: annotate,
    sendFeedback: sendFeedback,
  };

  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
      if (!message || !message.type) return undefined;

      if (message.type === 'freshlens:analyze') {
        annotate(message.payload)
          .then(function (data) {
            sendResponse({ ok: true, data: data });
          })
          .catch(function (error) {
            sendResponse({ ok: false, error: String(error && error.message ? error.message : error) });
          });
        return true;
      }

      if (message.type === 'freshlens:feedback') {
        sendFeedback(message.payload)
          .then(function (data) {
            sendResponse({ ok: true, data: data });
          })
          .catch(function (error) {
            sendResponse({ ok: false, error: String(error && error.message ? error.message : error) });
          });
        return true;
      }

      return undefined;
    });
  }
})();
