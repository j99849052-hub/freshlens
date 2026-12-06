/* 时效镜 FreshLens 弹出面板 */
(function () {
  'use strict';

  var DEFAULTS = { enabled: true, showGreen: false, apiBase: 'http://127.0.0.1:8787' };

  function sendToActiveTab(message) {
    if (typeof chrome === 'undefined' || !chrome.tabs) return;
    chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
      var tab = tabs && tabs[0];
      if (!tab || typeof tab.id !== 'number') return;
      chrome.tabs.sendMessage(tab.id, message, function () {
        // 页面未注入内容脚本时会报错，忽略即可
        void chrome.runtime.lastError;
      });
    });
  }

  function persist(key, value) {
    if (typeof chrome === 'undefined' || !chrome.storage) return;
    chrome.storage.local.set({ [key]: value });
  }

  function describe(status) {
    if (!status) return { text: '请刷新页面后重试（内容脚本未响应）', cls: 'error' };
    var hidden = status.hiddenGreen > 0 ? `（另有 ${status.hiddenGreen} 条绿色标注已隐藏）` : '';
    var reasons = status.grayReasons || {};
    var labels = {
      'search-limited': '检索受限',
      'source-unavailable': '正文暂未读取',
      'no-match': '缺少来源',
      'needs-evidence': '资料待核对',
      privacy: '仅本机处理',
    };
    var gray = Object.keys(labels).filter(function (key) { return reasons[key] > 0; }).map(function (key) {
      return labels[key] + ' ' + reasons[key] + ' 条';
    });
    var breakdown = gray.length > 0 ? ' · ' + gray.join(' · ') : '';
    if (status.code === 'ok') {
      return { text: (status.message || `已标注 ${status.count} 处`) + hidden + breakdown, cls: 'ok' };
    }
    if (status.code === 'empty') {
      return { text: (status.message || '本页未发现可标注的时效信息') + hidden, cls: 'empty' };
    }
    if (status.code === 'error') return { text: status.message || '标注服务异常', cls: 'error' };
    if (status.code === 'disabled') return { text: '标注已关闭', cls: '' };
    return { text: (status.message || '正在分析页面…') + hidden + breakdown, cls: '' };
  }

  function refreshStatus() {
    var el = document.getElementById('status');
    if (typeof chrome === 'undefined' || !chrome.tabs) return;

    chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
      var tab = tabs && tabs[0];
      if (!tab || typeof tab.id !== 'number') return;
      chrome.tabs.sendMessage(tab.id, { type: 'freshlens:get-status' }, function (response) {
        if (chrome.runtime.lastError) {
          el.textContent = '请刷新页面后重试（内容脚本未响应）';
          el.className = 'status error';
          return;
        }
        var view = describe(response);
        el.textContent = view.text;
        el.className = 'status ' + view.cls;
      });
    });
  }

  function load() {
    if (typeof chrome === 'undefined' || !chrome.storage) return;
    chrome.storage.local.get(DEFAULTS, function (settings) {
      document.getElementById('enabled').checked = settings.enabled !== false;
      document.getElementById('showGreen').checked = settings.showGreen === true;
      document.getElementById('apiBase').value = settings.apiBase || DEFAULTS.apiBase;
    });
  }

  function save(key, value) {
    persist(key, value);
    if (key === 'enabled') sendToActiveTab({ type: 'freshlens:set-enabled', enabled: value });
    if (key === 'showGreen') sendToActiveTab({ type: 'freshlens:set-show-green', showGreen: value });
  }

  document.addEventListener('DOMContentLoaded', function () {
    load();
    refreshStatus();
    document.getElementById('enabled').addEventListener('change', function (event) {
      save('enabled', event.target.checked);
      refreshStatus();
    });
    document.getElementById('showGreen').addEventListener('change', function (event) {
      save('showGreen', event.target.checked);
      refreshStatus();
    });
    document.getElementById('apiBase').addEventListener('change', function (event) {
      var value = String(event.target.value || '').trim().replace(/\/$/, '');
      if (!/^https?:\/\/[^/]+$/.test(value)) {
        event.target.value = DEFAULTS.apiBase;
        return;
      }
      persist('apiBase', value);
    });
  });
})();
