(function () {
  'use strict';

  const { Constants, UrlUtils, DB } = globalThis.FBEFM;
  const { JOB_STATUS, MSG } = Constants;

  const popStatus = document.getElementById('popStatus');
  const popEligible = document.getElementById('popEligible');
  const popSent = document.getElementById('popSent');
  const popFailed = document.getElementById('popFailed');
  const popRemaining = document.getElementById('popRemaining');
  const popUrlInput = document.getElementById('popUrlInput');
  const popScanBtn = document.getElementById('popScanBtn');
  const popOpenDashBtn = document.getElementById('popOpenDashBtn');
  const popHint = document.getElementById('popHint');

  async function init() {
    try {
      // Pre-fill input if current active tab is a Facebook post
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (activeTab && activeTab.url) {
        const parsed = UrlUtils.parseFacebookPostUrl(activeTab.url);
        if (parsed.valid) {
          popUrlInput.value = parsed.normalizedUrl;
        }
      }

      const latestScan = await DB.getLatestScan();
      const latestJob = await DB.getLatestJob();
      if (latestScan) {
        popEligible.textContent = String(latestScan.uniqueEligibleTotal || 0);
      }
      if (latestJob) {
        popSent.textContent = String(latestJob.sentCount || 0);
        popFailed.textContent = String(latestJob.failedCount || 0);
        popRemaining.textContent = String(latestJob.remainingCount || 0);
        if (latestJob.status === JOB_STATUS.RUNNING) popStatus.textContent = 'Processing friend requests…';
        else if (latestJob.status === JOB_STATUS.STOPPED_RESTRICTION) popStatus.textContent = 'Stopped — Restriction';
        else if (latestJob.status === JOB_STATUS.PAUSED) popStatus.textContent = 'Paused — progress saved';
        else if (latestJob.status === JOB_STATUS.COMPLETED) popStatus.textContent = 'Last batch complete';
      }
    } catch (_) {
      // ignore
    }
  }

  popOpenDashBtn.addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: MSG.OPEN_DASHBOARD });
    window.close();
  });

  popScanBtn.addEventListener('click', async () => {
    const raw = popUrlInput.value.trim();
    const parsed = UrlUtils.parseFacebookPostUrl(raw);
    if (!parsed.valid) {
      popHint.textContent = parsed.error;
      popHint.style.color = '#dc2626';
      return;
    }
    const q = `?postUrl=${encodeURIComponent(raw)}&autoScan=1`;
    const baseUrl = chrome.runtime.getURL('src/dashboard/dashboard.html');
    const existing = await chrome.tabs.query({ url: `${baseUrl}*` });
    if (existing && existing.length) {
      await chrome.tabs.update(existing[0].id, { url: `${baseUrl}${q}`, active: true });
    } else {
      await chrome.tabs.create({ url: `${baseUrl}${q}`, active: true });
    }
    window.close();
  });

  init();
})();
