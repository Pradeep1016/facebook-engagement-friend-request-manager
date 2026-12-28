(function () {
  'use strict';

  const countEl = document.getElementById('count');
  const delayInput = document.getElementById('delayInput');
  const toggleBtn = document.getElementById('toggleBtn');
  const statusEl = document.getElementById('status');

  let activeTabId = null;
  let running = false;
  let pollTimer = null;

  function isFacebookUrl(url) {
    return Boolean(url && /^https:\/\/(?:www\.|web\.|m\.)?facebook\.com\//i.test(url));
  }

  function render(st) {
    running = Boolean(st && st.running);
    countEl.textContent = String((st && st.clicked) || 0);
    statusEl.textContent = (st && st.status) || 'Idle';
    statusEl.className = 'status' + (st && st.stoppedByRestriction ? ' error' : '');
    toggleBtn.textContent = running ? 'Stop' : 'Start';
    toggleBtn.className = 'btn ' + (running ? 'stop' : 'start');
    delayInput.disabled = running;
  }

  async function ensureInjected(tabId) {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js']
    });
  }

  async function callApi(tabId, method, arg) {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      func: (m, a) => {
        if (!window.__FB_AUTO_ADD__) return null;
        return window.__FB_AUTO_ADD__[m](a);
      },
      args: [method, arg]
    });
    return res && res[0] ? res[0].result : null;
  }

  async function poll() {
    if (!activeTabId) return;
    try {
      const st = await callApi(activeTabId, 'getStatus', null);
      if (st) render(st);
    } catch (_) {
      // Tab navigated or closed
    }
  }

  async function init() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !isFacebookUrl(tab.url)) {
      toggleBtn.disabled = true;
      statusEl.textContent = 'Open a Facebook tab first.';
      return;
    }
    activeTabId = tab.id;
    try {
      const st = await callApi(activeTabId, 'getStatus', null);
      if (st) render(st);
    } catch (_) {
      // Not injected yet
    }
    pollTimer = setInterval(poll, 400);
  }

  toggleBtn.addEventListener('click', async () => {
    if (!activeTabId) return;
    toggleBtn.disabled = true;
    try {
      await ensureInjected(activeTabId);
      if (running) {
        const st = await callApi(activeTabId, 'stop', null);
        if (st) render(st);
      } else {
        const delay = Math.max(1.5, Math.min(30, Number(delayInput.value) || 2));
        delayInput.value = String(delay);
        const st = await callApi(activeTabId, 'start', delay);
        if (st) render(st);
      }
    } catch (err) {
      statusEl.textContent = err && err.message ? err.message : 'Failed on this tab.';
      statusEl.className = 'status error';
    } finally {
      toggleBtn.disabled = false;
    }
  });

  window.addEventListener('unload', () => {
    if (pollTimer) clearInterval(pollTimer);
  });

  init();
})();
