importScripts(
  '../shared/constants.js',
  '../shared/url-utils.js',
  '../shared/db.js'
);

(function () {
  'use strict';

  const { Constants, UrlUtils, DB } = globalThis.FBEFM;
  const { CATEGORIES, PROFILE_STATUS, JOB_STATUS, MSG } = Constants;

  let runtime = {
    isScanning: false,
    activeScanId: null,
    scanStartedAt: 0,
    lastScanHeartbeatAt: 0,
    scanPhase: '',
    scanMessage: '',
    scanCounts: {},
    managedTabId: null,
    activeJobId: null,
    jobControl: null // 'pause' | 'stop' | null
  };

  function resetScanRuntime() {
    runtime.isScanning = false;
    runtime.activeScanId = null;
    runtime.scanStartedAt = 0;
    runtime.lastScanHeartbeatAt = 0;
    runtime.scanPhase = '';
    runtime.scanMessage = '';
  }

  function clearIfStaleScan() {
    if (!runtime.isScanning) return;
    const now = Date.now();
    const lastBeat = runtime.lastScanHeartbeatAt || runtime.scanStartedAt || 0;
    // If no heartbeat for 45s (e.g. tab navigated/hung/reloaded), never stay stuck in "Scanning…"
    if (lastBeat && now - lastBeat > 45000) {
      resetScanRuntime();
      setBadge('', '#1877F2');
    }
  }

  let jobLoopRunning = false;
  let activeScanSendJob = null; // In-memory reference for quiet streaming persistence
  let activeScanSendScan = null;
  let activeScanSendTabId = null;
  let lastQuietEmitTs = 0;

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function broadcast(payload) {
    try {
      chrome.runtime.sendMessage(payload).catch(() => {});
    } catch (_) {
      // No listener open (dashboard closed)
    }
  }

  function setBadge(text, color) {
    try {
      chrome.action.setBadgeText({ text: text ? String(text) : '' });
      if (color) chrome.action.setBadgeBackgroundColor({ color });
    } catch (_) {
      // ignore
    }
  }

  async function openOrFocusDashboard(extraQuery) {
    const baseUrl = chrome.runtime.getURL('src/dashboard/dashboard.html');
    const targetUrl = extraQuery ? `${baseUrl}${extraQuery}` : baseUrl;

    const tabs = await chrome.tabs.query({ url: `${baseUrl}*` });
    if (tabs && tabs.length) {
      const existing = tabs[0];
      await chrome.tabs.update(existing.id, { active: true });
      if (existing.windowId) {
        await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
      }
      if (extraQuery) {
        // Send message if popup wants dashboard to immediately start a scan
        return { tabId: existing.id, reused: true };
      }
      return { tabId: existing.id, reused: true };
    }

    const created = await chrome.tabs.create({ url: targetUrl, active: true });
    return { tabId: created.id, reused: false };
  }

  // ---------------------------------------------------------------------------
  // Managed Facebook Tab & Content Script Bridge
  // ---------------------------------------------------------------------------
  function isInjectableFacebookUrl(url) {
    if (!url || typeof url !== 'string') return false;
    if (!/^https?:\/\//i.test(url)) return false;
    try {
      return UrlUtils.isFacebookHost(new URL(url).hostname);
    } catch (_) {
      return false;
    }
  }

  function resolvePostTarget(scan) {
    const candidates = [scan.resolvedUrl, scan.normalizedUrl, scan.postUrl].filter(Boolean);
    for (const url of candidates) {
      const parsed = UrlUtils.parseFacebookPostUrl(url);
      if (parsed.valid && parsed.desktopUrl) {
        return parsed;
      }
    }
    // Fallback: if URL is still a valid https Facebook URL (e.g. unusual redirect), use it directly!
    for (const url of candidates) {
      if (isInjectableFacebookUrl(url)) {
        return {
          valid: true,
          originalUrl: url,
          normalizedUrl: url,
          desktopUrl: url,
          postKey: scan.postKey || url,
          postType: scan.postType || 'post'
        };
      }
    }
    return { valid: false, error: 'Saved scan does not contain a valid Facebook post URL. Please re-scan the post.' };
  }

  async function waitForTabComplete(tabId, timeoutMs = 45000) {
    const start = Date.now();
    let lastUrl = '';
    while (Date.now() - start < timeoutMs) {
      let tab;
      try {
        tab = await chrome.tabs.get(tabId);
      } catch (_) {
        throw new Error('The Facebook post tab was closed.');
      }
      lastUrl = tab.url || tab.pendingUrl || lastUrl;
      if (tab.url && UrlUtils.isRestrictedUrl(tab.url)) {
        return { tab, restricted: true };
      }
      if (tab.status === 'complete' && isInjectableFacebookUrl(tab.url)) {
        return { tab, restricted: false };
      }
      await sleep(250);
    }
    throw new Error(`Timed out opening Facebook post (${lastUrl || 'no URL loaded'}). Check your connection or open the link once manually.`);
  }

  async function ensureContentScript(tabId) {
    const tab = await chrome.tabs.get(tabId);
    if (!isInjectableFacebookUrl(tab.url)) {
      throw new Error(`Expected a Facebook tab, got "${tab.url || 'empty URL'}". Please re-scan the post.`);
    }

    try {
      const ping = await chrome.tabs.sendMessage(tabId, { type: MSG.CS_PING });
      if (ping && ping.ok) return true;
    } catch (_) {
      // Need to inject
    }

    await chrome.scripting.executeScript({
      target: { tabId },
      files: [
        'src/shared/constants.js',
        'src/shared/url-utils.js',
        'src/content/fb-content.js'
      ]
    });

    await sleep(250);
    const ping2 = await chrome.tabs.sendMessage(tabId, { type: MSG.CS_PING });
    return Boolean(ping2 && ping2.ok);
  }

  async function getOrOpenPostTab(parsedPost, openActive) {
    if (!parsedPost || !parsedPost.desktopUrl || !isInjectableFacebookUrl(parsedPost.desktopUrl)) {
      throw new Error(`Invalid Facebook post URL: "${(parsedPost && parsedPost.originalUrl) || ''}".`);
    }

    // 1. Check previously managed tab (must still be a valid Facebook tab!)
    if (runtime.managedTabId) {
      try {
        const existing = await chrome.tabs.get(runtime.managedTabId);
        if (existing && isInjectableFacebookUrl(existing.url) && UrlUtils.isSamePostTab(existing.url, parsedPost.normalizedUrl, parsedPost.postKey)) {
          if (openActive) await chrome.tabs.update(existing.id, { active: true }).catch(() => {});
          if (UrlUtils.isRestrictedUrl(existing.url)) {
            return { tab: existing, restricted: true };
          }
          await ensureContentScript(existing.id);
          return { tab: existing, restricted: false };
        }
      } catch (_) {
        runtime.managedTabId = null;
      }
    }

    // 2. Look across already-open Facebook tabs
    const fbTabs = await chrome.tabs.query({
      url: ['https://www.facebook.com/*', 'https://facebook.com/*', 'https://web.facebook.com/*', 'https://m.facebook.com/*']
    });
    for (const t of fbTabs) {
      if (isInjectableFacebookUrl(t.url) && UrlUtils.isSamePostTab(t.url, parsedPost.normalizedUrl, parsedPost.postKey)) {
        runtime.managedTabId = t.id;
        if (openActive) await chrome.tabs.update(t.id, { active: true }).catch(() => {});
        if (UrlUtils.isRestrictedUrl(t.url)) {
          return { tab: t, restricted: true };
        }
        await ensureContentScript(t.id);
        return { tab: t, restricted: false };
      }
    }

    // 3. Open the verified Facebook post URL directly (active immediately if requested!)
    const created = await chrome.tabs.create({ url: parsedPost.desktopUrl, active: Boolean(openActive) });
    runtime.managedTabId = created.id;
    const loaded = await waitForTabComplete(created.id, 45000);
    if (loaded.restricted) {
      return { tab: loaded.tab, restricted: true };
    }
    await sleep(500);
    await ensureContentScript(created.id);
    return { tab: loaded.tab, restricted: false };
  }

  async function sendToTab(tabId, message) {
    try {
      return await chrome.tabs.sendMessage(tabId, message);
    } catch (err) {
      // Try one re-injection if tab navigated internally
      await ensureContentScript(tabId);
      return await chrome.tabs.sendMessage(tabId, message);
    }
  }

  // ---------------------------------------------------------------------------
  // Scan Classification & IndexedDB Persistence
  // ---------------------------------------------------------------------------
  function classifyRawScanItems(scanId, rawItems, historyMap, settings, selfIds) {
    const selfSet = new Set(selfIds || []);
    const profiles = [];
    const seenByCat = new Set();

    const excludedStats = {
      duplicates: 0,
      unidentified: 0,
      ineligible: 0,
      alreadySentHistory: 0,
      self: 0,
      alreadyFriend: 0,
      requestPending: 0,
      incomingRequest: 0,
      followOnly: 0,
      nonUser: 0
    };

    const categoryCounts = {};
    for (const c of CATEGORIES) {
      categoryCounts[c.id] = {
        total: 0,
        eligible: 0,
        sent: 0,
        failed: 0,
        skipped: 0,
        excluded: 0
      };
    }

    const now = Date.now();

    for (let i = 0; i < rawItems.length; i++) {
      const item = rawItems[i];
      const cat = item.category;
      if (!categoryCounts[cat]) continue;

      let status = PROFILE_STATUS.ELIGIBLE;
      let reasonCode = null;
      let actionConfidence = 'confirmed'; // 'confirmed' | 'hovercard'

      if (!item.validUser || item.unidentified) {
        status = PROFILE_STATUS.EXCLUDED_UNIDENTIFIED;
        reasonCode = item.reasonCode || 'anonymous';
        excludedStats.unidentified++;
        if (reasonCode === 'non_user_entity') excludedStats.nonUser++;
      } else {
        const catKey = `${cat}::${item.canonicalId}`;
        if (item.isDuplicateInCategory || seenByCat.has(catKey)) {
          status = PROFILE_STATUS.EXCLUDED_DUPLICATE;
          reasonCode = 'duplicate_category';
          excludedStats.duplicates++;
        } else {
          seenByCat.add(catKey);
          const hist = historyMap[item.canonicalId];

          if (item.isSelf || selfSet.has(item.canonicalId)) {
            status = PROFILE_STATUS.EXCLUDED_INELIGIBLE;
            reasonCode = 'self';
            excludedStats.ineligible++;
            excludedStats.self++;
          } else if (item.actionState === 'already_friend') {
            status = PROFILE_STATUS.EXCLUDED_INELIGIBLE;
            reasonCode = 'already_friend';
            excludedStats.ineligible++;
            excludedStats.alreadyFriend++;
          } else if (item.actionState === 'request_pending') {
            status = PROFILE_STATUS.EXCLUDED_INELIGIBLE;
            reasonCode = 'request_pending';
            excludedStats.ineligible++;
            excludedStats.requestPending++;
          } else if (item.actionState === 'incoming_request') {
            status = PROFILE_STATUS.EXCLUDED_INELIGIBLE;
            reasonCode = 'incoming_request';
            excludedStats.ineligible++;
            excludedStats.incomingRequest++;
          } else if (item.actionState === 'follow_only' && !settings.checkHovercard) {
            status = PROFILE_STATUS.EXCLUDED_INELIGIBLE;
            reasonCode = 'follow_only';
            excludedStats.ineligible++;
            excludedStats.followOnly++;
          } else if (settings.excludePreviouslySent && hist && hist.status === 'sent') {
            status = PROFILE_STATUS.EXCLUDED_INELIGIBLE;
            reasonCode = 'already_sent_history';
            excludedStats.ineligible++;
            excludedStats.alreadySentHistory++;
          } else if (hist && (hist.status === 'already_friend' || hist.status === 'request_pending')) {
            status = PROFILE_STATUS.EXCLUDED_INELIGIBLE;
            reasonCode = hist.status;
            excludedStats.ineligible++;
            if (hist.status === 'already_friend') excludedStats.alreadyFriend++;
            else excludedStats.requestPending++;
          } else if (item.surface === 'reaction' && item.actionState === 'message_only') {
            // In Facebook's reaction dialog, "Message" without "Add friend" typically indicates already friend or requests disabled
            status = PROFILE_STATUS.EXCLUDED_INELIGIBLE;
            reasonCode = 'already_friend';
            excludedStats.ineligible++;
            excludedStats.alreadyFriend++;
          } else if (item.surface === 'reaction' && item.actionState === 'unknown') {
            // In reactions dialog, if no button at all is shown next to the user, they are usually ineligible unless hovercard has one
            if (settings.checkHovercard) {
              actionConfidence = 'hovercard';
            } else {
              status = PROFILE_STATUS.EXCLUDED_INELIGIBLE;
              reasonCode = 'no_add_button';
              excludedStats.ineligible++;
            }
          } else if (item.actionState === 'add_friend') {
            actionConfidence = 'confirmed';
          } else {
            // Comment or Share author where Facebook doesn't always show inline Add Friend
            actionConfidence = 'hovercard';
          }
        }
      }

      const key = status === PROFILE_STATUS.EXCLUDED_DUPLICATE
        ? `${scanId}::${cat}::${item.canonicalId}::dup${i}`
        : `${scanId}::${cat}::${item.canonicalId}`;

      const record = {
        key,
        scanId,
        category: cat,
        surface: item.surface || (cat === 'comment' ? 'comment' : cat === 'share' ? 'share' : 'reaction'),
        canonicalId: item.canonicalId,
        name: item.name,
        profileUrl: item.profileUrl || '',
        avatarUrl: item.avatarUrl || '',
        snippet: item.snippet || '',
        rawActionState: item.actionState || 'unknown',
        actionConfidence,
        status,
        reasonCode,
        statusMessage: '',
        orderIndex: i,
        updatedAt: now
      };

      profiles.push(record);

      categoryCounts[cat].total++;
      if (status === PROFILE_STATUS.ELIGIBLE) categoryCounts[cat].eligible++;
      else categoryCounts[cat].excluded++;
    }

    // Count unique eligible users across ALL 9 categories
    const uniqueEligibleIds = new Set();
    const uniqueValidIds = new Set();
    for (const p of profiles) {
      if (p.status === PROFILE_STATUS.ELIGIBLE) uniqueEligibleIds.add(p.canonicalId);
      if (p.status !== PROFILE_STATUS.EXCLUDED_UNIDENTIFIED && p.status !== PROFILE_STATUS.EXCLUDED_DUPLICATE) {
        uniqueValidIds.add(p.canonicalId);
      }
    }

    return {
      profiles,
      categoryCounts,
      excludedStats,
      uniqueEligibleTotal: uniqueEligibleIds.size,
      uniqueValidTotal: uniqueValidIds.size,
      crossCategoryDuplicates: Math.max(
        0,
        profiles.filter((p) => p.status === PROFILE_STATUS.ELIGIBLE).length - uniqueEligibleIds.size
      )
    };
  }

  async function findOpenFacebookTab() {
    const fbTabs = await chrome.tabs.query({
      url: ['https://www.facebook.com/*', 'https://facebook.com/*', 'https://web.facebook.com/*', 'https://m.facebook.com/*']
    });
    const valid = fbTabs.filter((t) => isInjectableFacebookUrl(t.url) && !UrlUtils.isRestrictedUrl(t.url));
    if (!valid.length) return null;
    // Prefer active tab, otherwise most recently accessed Facebook tab
    valid.sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      return (b.lastAccessed || 0) - (a.lastAccessed || 0);
    });
    return valid[0];
  }

  async function handleStartScanAndSend(rawUrl, requestedCategories) {
    clearIfStaleScan();
    if (runtime.isScanning || jobLoopRunning) {
      return { ok: false, error: 'A scan or send job is already running.' };
    }

    const trimmedUrl = (rawUrl || '').trim();
    let parsed = null;
    let preselectedTab = null;

    if (!trimmedUrl) {
      // No link pasted: operate directly on the currently open Facebook tab!
      preselectedTab = await findOpenFacebookTab();
      if (!preselectedTab) {
        return { ok: false, error: 'No open Facebook tab found. Open Facebook on the post you want, or paste a post link.' };
      }
      parsed = {
        valid: true,
        originalUrl: preselectedTab.url,
        normalizedUrl: preselectedTab.url,
        desktopUrl: preselectedTab.url,
        postKey: preselectedTab.url,
        postType: 'open_tab'
      };
    } else {
      parsed = UrlUtils.parseFacebookPostUrl(trimmedUrl);
      if (!parsed.valid) return { ok: false, error: parsed.error };
    }

    const settings = await DB.getSettings();
    const validCatIds = new Set(CATEGORIES.map((c) => c.id));
    const scanCategories = Array.isArray(requestedCategories) && requestedCategories.length
      ? requestedCategories.filter((c) => validCatIds.has(c))
      : CATEGORIES.map((c) => c.id);
    if (!scanCategories.length) {
      return { ok: false, error: 'Select at least one category.' };
    }

    const scanId = UrlUtils.makeId('scan');
    const jobId = UrlUtils.makeId('job');
    const now = Date.now();

    const scanDoc = {
      id: scanId,
      postUrl: parsed.originalUrl,
      normalizedUrl: parsed.normalizedUrl,
      resolvedUrl: parsed.desktopUrl,
      postKey: parsed.postKey,
      postType: parsed.postType,
      postTitle: '',
      scannedAt: now,
      status: 'running',
      rawTotal: 0,
      uniqueValidTotal: 0,
      uniqueEligibleTotal: 0,
      categoryCounts: {},
      reportedCounts: {},
      scannedCategories: scanCategories,
      excludedStats: {},
      warnings: []
    };

    const jobDoc = {
      id: jobId,
      scanId,
      postUrl: parsed.normalizedUrl,
      selectedCategories: scanCategories,
      mode: 'scan_and_send',
      status: JOB_STATUS.RUNNING,
      queue: [],
      currentIndex: 0,
      currentProfileName: '',
      sentCount: 0,
      failedCount: 0,
      skippedCount: 0,
      remainingCount: settings.maxPerSession || 40,
      totalCount: settings.maxPerSession || 40,
      scannedCount: 0,
      stopReason: '',
      restrictionCode: null,
      restrictionDetail: '',
      startedAt: now,
      updatedAt: now,
      finishedAt: null,
      logs: []
    };

    await DB.saveScan(scanDoc);
    await DB.saveJob(jobDoc);

    runtime.activeJobId = jobId;
    runtime.isScanning = false;
    runtime.jobControl = null;
    activeScanSendJob = jobDoc;
    activeScanSendScan = scanDoc;
    lastQuietEmitTs = 0;
    jobLoopRunning = true;

    setBadge('...', '#059669');
    broadcast({ type: MSG.JOB_UPDATED, job: jobDoc, scan: scanDoc, quiet: true });

    // Run async so UI updates immediately
    (async () => {
      let previousActiveTabId = null;
      try {
        const wantActive = settings.focusTabDuringSending !== false;
        if (wantActive) {
          try {
            const [cur] = await chrome.tabs.query({ active: true, currentWindow: true });
            if (cur) previousActiveTabId = cur.id;
          } catch (_) { /* ignore */ }
        }
        let tab;
        let restricted = false;
        if (preselectedTab) {
          tab = await chrome.tabs.get(preselectedTab.id);
          runtime.managedTabId = tab.id;
          if (UrlUtils.isRestrictedUrl(tab.url)) {
            restricted = true;
          } else {
            if (wantActive) await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
            await ensureContentScript(tab.id);
          }
        } else {
          const opened = await getOrOpenPostTab(parsed, wantActive);
          tab = opened.tab;
          restricted = opened.restricted;
        }
        if (tab && previousActiveTabId === tab.id) previousActiveTabId = null;
        if (restricted) {
          jobDoc.status = JOB_STATUS.STOPPED_RESTRICTION;
          jobDoc.stopReason = /login/i.test(tab.url || '')
            ? 'Please log in to Facebook first.'
            : 'Facebook checkpoint / security restriction detected.';
          jobDoc.finishedAt = Date.now();
          await DB.saveJob(jobDoc);
          setBadge('!', '#DC2626');
          broadcast({ type: MSG.JOB_UPDATED, job: jobDoc, scan: scanDoc, quiet: true });
          return;
        }

        activeScanSendTabId = tab.id;

        const histMap = settings.excludePreviouslySent ? await DB.getHistoryMap() : {};
        const historyIds = Object.keys(histMap).filter((id) => {
          const st = histMap[id] && histMap[id].status;
          return st === 'sent' || st === 'already_friend' || st === 'request_pending' || st === 'incoming_request';
        });

        const res = await sendToTab(tab.id, {
          type: MSG.CS_SCAN_AND_SEND,
          payload: { scanId, jobId, settings, scanCategories, historyIds }
        });

        // Ignore late response if user already stopped & started another job!
        if (runtime.activeJobId !== jobId) {
          return;
        }

        const finishTs = Date.now();
        if (!res || !res.ok) {
          jobDoc.status = res && res.errorType === 'restriction' ? JOB_STATUS.STOPPED_RESTRICTION : JOB_STATUS.STOPPED_ERRORS;
          jobDoc.stopReason = (res && res.message) || 'Scan & Send stopped unexpectedly.';
          jobDoc.finishedAt = finishTs;
          scanDoc.status = 'stopped';
        } else {
          scanDoc.resolvedUrl = res.resolvedUrl || scanDoc.resolvedUrl;
          scanDoc.postTitle = res.postTitle || scanDoc.postTitle;
          scanDoc.reportedCounts = res.reportedCounts || {};
          scanDoc.warnings = res.warnings || [];
          scanDoc.status = res.stopStatus === 'completed' ? 'completed' : 'partial';
          const st = res.stats || {};
          jobDoc.sentCount = st.sent || jobDoc.sentCount;
          jobDoc.failedCount = st.failed || jobDoc.failedCount;
          jobDoc.skippedCount = st.skipped || jobDoc.skippedCount;
          jobDoc.scannedCount = st.scanned || jobDoc.scannedCount;
          jobDoc.remainingCount = Math.max(0, jobDoc.totalCount - jobDoc.sentCount);

          if (res.stopStatus === 'restriction') {
            jobDoc.status = JOB_STATUS.STOPPED_RESTRICTION;
            jobDoc.restrictionCode = (res.restriction && res.restriction.code) || 'restriction';
            jobDoc.stopReason = res.stopReason || 'Facebook restricted further friend requests.';
            jobDoc.restrictionDetail = (res.restriction && res.restriction.snippet) || '';
            appendJobLog(jobDoc, 'restriction', jobDoc.stopReason);
          } else if (res.stopStatus === 'stopped_user') {
            jobDoc.status = JOB_STATUS.STOPPED_USER;
            jobDoc.stopReason = res.stopReason || 'Stopped by user.';
          } else if (res.stopStatus === 'paused') {
            jobDoc.status = JOB_STATUS.PAUSED;
            jobDoc.stopReason = res.stopReason || 'Paused by user.';
          } else {
            jobDoc.status = JOB_STATUS.COMPLETED;
            jobDoc.remainingCount = 0;
            jobDoc.stopReason = res.stopReason || `Finished (${jobDoc.sentCount} sent, ${jobDoc.failedCount} failed).`;
            appendJobLog(jobDoc, 'info', jobDoc.stopReason);
          }
          jobDoc.finishedAt = finishTs;
        }

        jobDoc.updatedAt = finishTs;
        scanDoc.scannedAt = finishTs;
        await DB.saveScan(scanDoc);
        await DB.saveJob(jobDoc);

        setBadge(jobDoc.status === JOB_STATUS.STOPPED_RESTRICTION ? '!' : '✓', jobDoc.status === JOB_STATUS.STOPPED_RESTRICTION ? '#DC2626' : '#059669');
        broadcast({ type: MSG.JOB_UPDATED, job: jobDoc, scan: scanDoc, quiet: true, refreshProfiles: true });
      } catch (err) {
        if (runtime.activeJobId !== jobId) return;
        jobDoc.status = JOB_STATUS.STOPPED_ERRORS;
        jobDoc.stopReason = err && err.message ? err.message : 'Scan & Send error.';
        jobDoc.finishedAt = Date.now();
        await DB.saveJob(jobDoc);
        setBadge('!', '#DC2626');
        broadcast({ type: MSG.JOB_UPDATED, job: jobDoc, scan: scanDoc, quiet: true });
      } finally {
        if (runtime.activeJobId === jobId) {
          if (previousActiveTabId) {
            chrome.tabs.update(previousActiveTabId, { active: true }).catch(() => {});
          }
          jobLoopRunning = false;
          activeScanSendJob = null;
          activeScanSendScan = null;
          activeScanSendTabId = null;
          runtime.jobControl = null;
        }
      }
    })();

    return { ok: true, job: jobDoc, scan: scanDoc };
  }

  async function handleScanSendItem(msg) {
    // Ignore late items if job was paused/stopped or superseded
    if (!activeScanSendJob || msg.jobId !== activeScanSendJob.id) return;
    if (activeScanSendJob.status === JOB_STATUS.PAUSED || activeScanSendJob.status === JOB_STATUS.STOPPED_USER) return;
    const item = msg.item;
    const now = Date.now();
    const scanId = activeScanSendJob.scanId;

    const isCritical = item && (item.outcome === 'sent' || item.outcome === 'failed');
    let savedProfileRecord = null;
    if (item && item.canonicalId && (isCritical || item.outcome === 'skipped')) {
      let status = PROFILE_STATUS.EXCLUDED_INELIGIBLE;
      if (item.outcome === 'sent') status = PROFILE_STATUS.SENT;
      else if (item.outcome === 'failed') status = PROFILE_STATUS.FAILED;
      else if (item.outcome === 'duplicate') status = PROFILE_STATUS.EXCLUDED_DUPLICATE;

      savedProfileRecord = {
        key: `${scanId}::${item.category}::${item.canonicalId}`,
        scanId,
        category: item.category,
        surface: item.surface || item.category,
        canonicalId: item.canonicalId,
        name: item.name,
        profileUrl: item.profileUrl || '',
        avatarUrl: item.avatarUrl || '',
        snippet: item.snippet || '',
        rawActionState: item.rawActionState || 'unknown',
        actionConfidence: item.actionConfidence || 'confirmed',
        status,
        reasonCode: item.reasonCode || null,
        statusMessage: item.statusMessage || '',
        updatedAt: now
      };

      // Save sent/failed immediately; fire-and-forget skipped rows so scrolling stays blazing fast
      const saveProf = DB.updateProfile(savedProfileRecord).catch(() => {});
      if (isCritical) await saveProf;

      if (item.outcome === 'sent' || (item.outcome === 'skipped' && (item.reasonCode === 'already_friend' || item.reasonCode === 'request_pending' || item.reasonCode === 'incoming_request'))) {
        DB.upsertHistoryItem({
          canonicalId: item.canonicalId,
          name: item.name,
          profileUrl: item.profileUrl || '',
          category: item.category,
          postUrl: activeScanSendJob.postUrl,
          status: item.outcome === 'sent' ? 'sent' : item.reasonCode,
          updatedAt: now
        }).catch(() => {});
      }
    }

    const st = msg.stats || {};
    activeScanSendJob.sentCount = st.sent || 0;
    activeScanSendJob.failedCount = st.failed || 0;
    activeScanSendJob.skippedCount = st.skipped || 0;
    activeScanSendJob.scannedCount = st.scanned || 0;
    activeScanSendJob.remainingCount = Math.max(0, activeScanSendJob.totalCount - activeScanSendJob.sentCount);
    activeScanSendJob.updatedAt = now;
    if (activeScanSendScan && msg.counts) {
      activeScanSendScan.rawTotal = st.scanned || 0;
      activeScanSendScan.uniqueEligibleTotal = st.sent || 0;
    }

    // Throttle IndexedDB job writes & UI broadcasts on non-critical skipped rows to stay fast
    if (isCritical || now - lastQuietEmitTs >= 350) {
      lastQuietEmitTs = now;
      if (isCritical) {
        await DB.saveJob(activeScanSendJob).catch(() => {});
      } else {
        DB.saveJob(activeScanSendJob).catch(() => {});
      }
      setBadge(`${activeScanSendJob.sentCount}/${activeScanSendJob.totalCount}`, '#059669');
      broadcast({
        type: MSG.JOB_UPDATED,
        job: activeScanSendJob,
        scan: activeScanSendScan,
        profileUpdate: isCritical ? savedProfileRecord : null,
        counts: msg.counts || null,
        quiet: true,
        refreshProfiles: false
      });
    }
  }

  async function handleStartScan(rawUrl, requestedCategories) {
    clearIfStaleScan();
    if (runtime.isScanning) {
      return { ok: false, error: 'A scan is already in progress. Click Cancel first to stop it.' };
    }
    if (jobLoopRunning) {
      return { ok: false, error: 'Please pause or stop friend request processing before starting a new scan.' };
    }

    const trimmedUrl = (rawUrl || '').trim();
    let parsed = null;
    let preselectedTab = null;

    if (!trimmedUrl) {
      preselectedTab = await findOpenFacebookTab();
      if (!preselectedTab) {
        return { ok: false, error: 'No open Facebook tab found. Open Facebook on the post you want, or paste a post link.' };
      }
      parsed = {
        valid: true,
        originalUrl: preselectedTab.url,
        normalizedUrl: preselectedTab.url,
        desktopUrl: preselectedTab.url,
        postKey: preselectedTab.url,
        postType: 'open_tab'
      };
    } else {
      parsed = UrlUtils.parseFacebookPostUrl(trimmedUrl);
      if (!parsed.valid) {
        return { ok: false, error: parsed.error };
      }
    }

    const settings = await DB.getSettings();
    const validCatIds = new Set(CATEGORIES.map((c) => c.id));
    const scanCategories = Array.isArray(requestedCategories) && requestedCategories.length
      ? requestedCategories.filter((c) => validCatIds.has(c))
      : Array.isArray(settings.scanCategories) && settings.scanCategories.length
        ? settings.scanCategories.filter((c) => validCatIds.has(c))
        : CATEGORIES.map((c) => c.id);

    if (!scanCategories.length) {
      return { ok: false, error: 'Select at least one category to scan.' };
    }

    const scanId = UrlUtils.makeId('scan');

    runtime.isScanning = true;
    runtime.activeScanId = scanId;
    runtime.scanStartedAt = Date.now();
    runtime.lastScanHeartbeatAt = Date.now();
    runtime.scanPhase = 'opening';
    runtime.scanMessage = 'Opening Facebook post…';
    runtime.scanCounts = {};
    for (const c of CATEGORIES) runtime.scanCounts[c.id] = 0;

    setBadge('...', '#1877F2');
    broadcast({
      type: MSG.SCAN_PROGRESS,
      scanId,
      phase: 'opening',
      message: runtime.scanMessage,
      counts: runtime.scanCounts
    });

    try {
      let tab;
      let restricted = false;
      if (preselectedTab) {
        tab = await chrome.tabs.get(preselectedTab.id);
        runtime.managedTabId = tab.id;
        if (UrlUtils.isRestrictedUrl(tab.url)) {
          restricted = true;
        } else {
          await ensureContentScript(tab.id);
        }
      } else {
        const opened = await getOrOpenPostTab(parsed, settings.focusTabDuringScan !== false);
        tab = opened.tab;
        restricted = opened.restricted;
      }
      if (restricted) {
        resetScanRuntime();
        setBadge('!', '#DC2626');
        const msg = /login/i.test(tab.url || '')
          ? 'Please log in to Facebook in Chrome, then retry scanning.'
          : 'Facebook redirected to a security check / checkpoint page. Complete it manually before continuing.';
        broadcast({ type: MSG.SCAN_ERROR, scanId, errorType: 'restriction', message: msg });
        return { ok: false, error: msg, errorType: 'restriction' };
      }

      // Briefly focus the Facebook tab during heavy scrolling so Chrome does NOT
      // throttle timers or IntersectionObservers, then switch right back to Dashboard!
      let previousActiveTabId = null;
      if (settings.focusTabDuringScan !== false) {
        try {
          const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (activeTab && activeTab.id !== tab.id) {
            previousActiveTabId = activeTab.id;
          }
          await chrome.tabs.update(tab.id, { active: true });
          await sleep(150);
        } catch (_) {
          previousActiveTabId = null;
        }
      }

      runtime.scanPhase = 'scanning';
      runtime.scanMessage = 'Scanning post reactions, shares, and comments...';
      broadcast({
        type: MSG.SCAN_PROGRESS,
        scanId,
        phase: 'scanning',
        message: runtime.scanMessage,
        counts: runtime.scanCounts
      });

      let scanRes;
      try {
        scanRes = await sendToTab(tab.id, {
          type: MSG.CS_SCAN_POST,
          payload: { scanId, settings, scanCategories }
        });
      } finally {
        if (previousActiveTabId) {
          chrome.tabs.update(previousActiveTabId, { active: true }).catch(() => {});
        }
      }

      if (!scanRes || !scanRes.ok) {
        const errorType = (scanRes && scanRes.errorType) || 'error';
        const message = scanRes && scanRes.restriction
          ? `${scanRes.restriction.label}${scanRes.restriction.snippet ? ': ' + scanRes.restriction.snippet : ''}`
          : (scanRes && scanRes.message) || 'Scan did not complete.';
        resetScanRuntime();
        setBadge(errorType === 'restriction' ? '!' : '', errorType === 'restriction' ? '#DC2626' : '#1877F2');
        broadcast({ type: MSG.SCAN_ERROR, scanId, errorType, message });
        return { ok: false, error: message, errorType };
      }

      // Ignore result if user already cancelled/started a different scan
      if (runtime.activeScanId !== scanId) {
        return { ok: false, error: 'Scan was superseded or cancelled.', errorType: 'cancelled' };
      }

      const historyMap = await DB.getHistoryMap();
      const classified = classifyRawScanItems(scanId, scanRes.items || [], historyMap, settings, scanRes.selfIds);

      const scanDoc = {
        id: scanId,
        postUrl: parsed.originalUrl,
        normalizedUrl: parsed.normalizedUrl,
        resolvedUrl: scanRes.resolvedUrl || parsed.desktopUrl,
        postKey: parsed.postKey,
        postType: parsed.postType,
        postTitle: scanRes.postTitle || '',
        scannedAt: Date.now(),
        status: scanRes.partial ? 'partial' : 'completed',
        rawTotal: (scanRes.items || []).length,
        uniqueValidTotal: classified.uniqueValidTotal,
        uniqueEligibleTotal: classified.uniqueEligibleTotal,
        crossCategoryDuplicates: classified.crossCategoryDuplicates,
        categoryCounts: classified.categoryCounts,
        reportedCounts: scanRes.reportedCounts || {},
        scannedCategories: scanCategories,
        excludedStats: classified.excludedStats,
        warnings: scanRes.warnings || [],
        tabId: tab.id
      };

      await DB.saveScan(scanDoc);
      await DB.saveProfilesBatch(classified.profiles);

      resetScanRuntime();
      setBadge(classified.uniqueEligibleTotal > 0 ? String(classified.uniqueEligibleTotal) : '', '#059669');

      broadcast({
        type: MSG.SCAN_COMPLETE,
        scan: scanDoc,
        profiles: classified.profiles
      });

      return { ok: true, scan: scanDoc, profiles: classified.profiles };
    } catch (err) {
      resetScanRuntime();
      setBadge('!', '#DC2626');
      const message = err && err.message ? err.message : 'Unexpected error while scanning.';
      broadcast({ type: MSG.SCAN_ERROR, scanId, errorType: 'error', message });
      return { ok: false, error: message };
    }
  }

  async function handleCancelScan() {
    const prevTab = runtime.managedTabId;
    const prevScan = runtime.activeScanId;
    // Immediately unblock UI even if the Facebook tab is closed or unresponsive!
    resetScanRuntime();
    setBadge('', '#1877F2');
    if (prevTab) {
      chrome.tabs.sendMessage(prevTab, { type: MSG.CS_CANCEL_SCAN }).catch(() => {});
    }
    if (prevScan) {
      broadcast({ type: MSG.SCAN_ERROR, scanId: prevScan, errorType: 'cancelled', message: 'Scan cancelled.' });
    }
    return { ok: true };
  }

  async function handleFinishScanPartial() {
    if (!runtime.isScanning || !runtime.managedTabId) {
      return { ok: true };
    }
    try {
      await chrome.tabs.sendMessage(runtime.managedTabId, { type: MSG.CS_FINISH_SCAN_PARTIAL });
    } catch (_) {
      // ignore
    }
    return { ok: true };
  }

  // ---------------------------------------------------------------------------
  // Automated Friend Request Queue Processing
  // ---------------------------------------------------------------------------
  function buildJobQueue(profiles, selectedCategories, maxPerSession) {
    const selectedSet = new Set(selectedCategories);
    const seenCanonical = new Set();
    const queue = [];

    // Prefer profiles with confirmed inline Add Friend buttons first, then hovercard
    // Group by surface/category so Facebook dialogs stay open across requests!
    const catOrder = {};
    CATEGORIES.forEach((c, idx) => { catOrder[c.id] = idx; });

    const candidates = profiles
      .filter((p) => selectedSet.has(p.category) && p.status === PROFILE_STATUS.ELIGIBLE)
      .sort((a, b) => {
        const confA = a.actionConfidence === 'confirmed' ? 0 : 1;
        const confB = b.actionConfidence === 'confirmed' ? 0 : 1;
        if (confA !== confB) return confA - confB;
        const catA = catOrder[a.category] ?? 99;
        const catB = catOrder[b.category] ?? 99;
        if (catA !== catB) return catA - catB;
        return (a.orderIndex || 0) - (b.orderIndex || 0);
      });

    for (const p of candidates) {
      if (seenCanonical.has(p.canonicalId)) continue;
      seenCanonical.add(p.canonicalId);
      queue.push({
        canonicalId: p.canonicalId,
        name: p.name,
        profileUrl: p.profileUrl,
        category: p.category,
        surface: p.surface,
        actionConfidence: p.actionConfidence,
        state: 'pending', // pending | sent | failed | skipped
        reasonCode: null,
        message: ''
      });
      if (maxPerSession && queue.length >= maxPerSession) break;
    }

    return queue;
  }

  function recomputeJobCounters(job) {
    let sent = 0;
    let failed = 0;
    let skipped = 0;
    let remaining = 0;
    for (const item of job.queue) {
      if (item.state === 'sent') sent++;
      else if (item.state === 'failed') failed++;
      else if (item.state === 'skipped') skipped++;
      else remaining++;
    }
    job.sentCount = sent;
    job.failedCount = failed;
    job.skippedCount = skipped;
    job.remainingCount = remaining;
    job.totalCount = job.queue.length;
    job.updatedAt = Date.now();
  }

  function appendJobLog(job, level, text, extra) {
    job.logs = job.logs || [];
    job.logs.unshift(Object.assign({
      ts: Date.now(),
      level, // info | success | warn | error | restriction
      text
    }, extra || {}));
    if (job.logs.length > 250) {
      job.logs.length = 250;
    }
  }

  async function interruptibleDelay(totalMs) {
    const end = Date.now() + totalMs;
    while (Date.now() < end) {
      if (runtime.jobControl === 'stop' || runtime.jobControl === 'pause') {
        return false;
      }
      await sleep(Math.min(200, Math.max(20, end - Date.now())));
    }
    return true;
  }

  async function handleStartJob(payload) {
    const { scanId, selectedCategories } = payload || {};
    if (runtime.isScanning) {
      return { ok: false, error: 'Wait for the current scan to finish first.' };
    }
    if (jobLoopRunning) {
      return { ok: false, error: 'A friend request batch is already running.' };
    }
    if (!scanId || !Array.isArray(selectedCategories) || !selectedCategories.length) {
      return { ok: false, error: 'Select at least one category with eligible profiles.' };
    }

    const scan = await DB.getScan(scanId);
    if (!scan) return { ok: false, error: 'Scan record not found in IndexedDB.' };

    const settings = await DB.getSettings();
    const profiles = await DB.getProfilesByScan(scanId);
    const queue = buildJobQueue(profiles, selectedCategories, settings.maxPerSession || 40);

    if (!queue.length) {
      return { ok: false, error: 'No eligible, unsent profiles remain in the selected categories.' };
    }

    const job = {
      id: UrlUtils.makeId('job'),
      scanId,
      postUrl: scan.normalizedUrl,
      selectedCategories: selectedCategories.slice(),
      status: JOB_STATUS.RUNNING,
      queue,
      currentIndex: 0,
      currentProfileName: '',
      sentCount: 0,
      failedCount: 0,
      skippedCount: 0,
      remainingCount: queue.length,
      totalCount: queue.length,
      consecutiveFailures: 0,
      stopReason: '',
      restrictionCode: null,
      restrictionDetail: '',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      finishedAt: null,
      logs: []
    };

    appendJobLog(job, 'info', `Started processing ${queue.length} unique eligible profile(s) from ${selectedCategories.length} selected category(ies).`);
    await DB.saveJob(job);

    runtime.activeJobId = job.id;
    runtime.jobControl = null;

    // Run asynchronously so UI gets immediate response
    runJobLoop(job, scan, settings).catch((err) => {
      console.error('Job loop fatal error:', err);
    });

    return { ok: true, job };
  }

  async function handleResumeJob(jobId) {
    if (runtime.isScanning) {
      return { ok: false, error: 'Wait for the current scan to finish first.' };
    }
    if (jobLoopRunning) {
      return { ok: false, error: 'A job is already running.' };
    }

    const job = jobId ? await DB.getJob(jobId) : await DB.getLatestJob();
    if (!job) return { ok: false, error: 'No saved job found to resume.' };
    if (job.remainingCount <= 0) return { ok: false, error: 'This job has no remaining profiles.' };

    const scan = await DB.getScan(job.scanId);
    if (!scan) return { ok: false, error: 'Associated scan not found.' };

    const settings = await DB.getSettings();
    job.status = JOB_STATUS.RUNNING;
    job.stopReason = '';
    job.restrictionCode = null;
    job.restrictionDetail = '';
    job.consecutiveFailures = 0;
    appendJobLog(job, 'info', `Resumed job with ${job.remainingCount} profile(s) remaining.`);
    await DB.saveJob(job);

    runtime.activeJobId = job.id;
    runtime.jobControl = null;

    runJobLoop(job, scan, settings).catch((err) => {
      console.error('Job resume fatal error:', err);
    });

    return { ok: true, job };
  }

  async function handleRetryFailed(jobId) {
    if (runtime.isScanning) {
      return { ok: false, error: 'Wait for the current scan to finish first.' };
    }
    if (jobLoopRunning) {
      return { ok: false, error: 'A job is already running.' };
    }

    const job = jobId ? await DB.getJob(jobId) : await DB.getLatestJob();
    if (!job) return { ok: false, error: 'No saved job found.' };

    let resetCount = 0;
    for (const item of job.queue) {
      if (item.state === 'failed') {
        item.state = 'pending';
        item.reasonCode = null;
        item.message = '';
        resetCount++;
      }
    }
    if (!resetCount) {
      return { ok: false, error: 'There are no failed entries to retry in this job.' };
    }

    const scan = await DB.getScan(job.scanId);
    if (!scan) return { ok: false, error: 'Associated scan not found.' };

    const settings = await DB.getSettings();
    job.status = JOB_STATUS.RUNNING;
    job.stopReason = '';
    job.restrictionCode = null;
    job.restrictionDetail = '';
    job.consecutiveFailures = 0;
    recomputeJobCounters(job);
    appendJobLog(job, 'info', `Retrying ${resetCount} failed profile(s).`);
    await DB.saveJob(job);

    runtime.activeJobId = job.id;
    runtime.jobControl = null;

    runJobLoop(job, scan, settings).catch((err) => {
      console.error('Job retry fatal error:', err);
    });

    return { ok: true, job };
  }

  async function runJobLoop(job, scan, settings) {
    jobLoopRunning = true;
    const parsed = resolvePostTarget(scan);
    let previousActiveTabId = null;

    try {
      if (!parsed.valid) {
        throw new Error(parsed.error || 'Invalid Facebook post URL on saved scan.');
      }
      const { tab, restricted } = await getOrOpenPostTab(parsed);
      if (restricted) {
        job.status = JOB_STATUS.STOPPED_RESTRICTION;
        job.restrictionCode = /login/i.test(tab.url || '') ? 'login_required' : 'checkpoint';
        job.stopReason = job.restrictionCode === 'login_required'
          ? 'Facebook session logged out. Stopped immediately.'
          : 'Facebook checkpoint / security restriction detected. Stopped immediately.';
        job.restrictionDetail = `Tab URL redirected to ${tab.url}`;
        job.finishedAt = Date.now();
        appendJobLog(job, 'restriction', job.stopReason);
        recomputeJobCounters(job);
        await DB.saveJob(job);
        setBadge('!', '#DC2626');
        broadcast({ type: MSG.JOB_UPDATED, job });
        return;
      }

      // Focus the Facebook post tab during sending so Chrome does NOT throttle
      // React click handlers, dialog scroll listeners, or hovercard rendering!
      if (settings.focusTabDuringSending !== false) {
        try {
          const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (activeTab && activeTab.id !== tab.id) {
            previousActiveTabId = activeTab.id;
          }
          await chrome.tabs.update(tab.id, { active: true });
          await sleep(250);
          appendJobLog(job, 'info', 'Focused Facebook post tab for automated sending (will return when finished).');
        } catch (_) {
          previousActiveTabId = null;
        }
      }

      const delayMs = Math.max(1.5, Number(settings.delaySeconds) || 2.5) * 1000;
      const maxConsecFail = Math.max(1, Number(settings.maxConsecutiveFailures) || 2);

      for (let i = 0; i < job.queue.length; i++) {
        const entry = job.queue[i];
        if (entry.state !== 'pending') continue;

        if (runtime.jobControl === 'stop') {
          job.status = JOB_STATUS.STOPPED_USER;
          job.stopReason = 'Stopped by user. Progress saved.';
          job.finishedAt = Date.now();
          appendJobLog(job, 'warn', job.stopReason);
          break;
        }
        if (runtime.jobControl === 'pause') {
          job.status = JOB_STATUS.PAUSED;
          job.stopReason = 'Paused by user. Progress saved.';
          appendJobLog(job, 'warn', job.stopReason);
          break;
        }

        // Verify tab is still alive & not restricted
        let currentTab;
        try {
          currentTab = await chrome.tabs.get(tab.id);
        } catch (_) {
          job.status = JOB_STATUS.STOPPED_ERRORS;
          job.stopReason = 'Facebook post tab was closed. Progress saved.';
          job.finishedAt = Date.now();
          appendJobLog(job, 'error', job.stopReason);
          break;
        }
        if (currentTab.url && UrlUtils.isRestrictedUrl(currentTab.url)) {
          job.status = JOB_STATUS.STOPPED_RESTRICTION;
          job.restrictionCode = 'checkpoint';
          job.stopReason = 'Facebook redirected to a login or checkpoint page. Stopped immediately.';
          job.restrictionDetail = currentTab.url;
          job.finishedAt = Date.now();
          appendJobLog(job, 'restriction', job.stopReason);
          break;
        }

        job.currentIndex = i;
        job.currentProfileName = entry.name;
        recomputeJobCounters(job);
        setBadge(`${job.sentCount}/${job.totalCount}`, '#1877F2');
        broadcast({ type: MSG.JOB_UPDATED, job });

        const res = await sendToTab(tab.id, {
          type: MSG.CS_SEND_FRIEND_REQUEST,
          payload: {
            canonicalId: entry.canonicalId,
            name: entry.name,
            category: entry.category,
            surface: entry.surface,
            checkHovercard: Boolean(settings.checkHovercard),
            maxScrollRounds: settings.maxScrollRounds || 250
          }
        });

        const outcome = res && res.outcome ? res.outcome : 'failed';
        const now = Date.now();

        if (outcome === 'restriction') {
          const rest = (res && res.restriction) || {};
          entry.state = 'failed';
          entry.reasonCode = rest.code || 'restriction';
          entry.message = rest.label || 'Facebook restricted further friend requests.';
          job.status = JOB_STATUS.STOPPED_RESTRICTION;
          job.restrictionCode = rest.code || 'restriction';
          job.stopReason = rest.label || 'Facebook blocked or refused further friend requests. Stopped immediately.';
          job.restrictionDetail = rest.snippet || '';
          job.finishedAt = now;

          await DB.updateProfilesByCanonicalId(job.scanId, entry.canonicalId, {
            status: PROFILE_STATUS.FAILED,
            reasonCode: entry.reasonCode,
            statusMessage: entry.message,
            updatedAt: now
          });

          appendJobLog(job, 'restriction', `STOPPED — ${job.stopReason}${job.restrictionDetail ? ' (' + job.restrictionDetail + ')' : ''}`, { name: entry.name });
          recomputeJobCounters(job);
          await DB.saveJob(job);
          setBadge('!', '#DC2626');
          broadcast({ type: MSG.JOB_UPDATED, job });
          return;
        }

        if (outcome === 'sent') {
          entry.state = 'sent';
          entry.reasonCode = res.method || 'sent';
          entry.message = res.message || 'Friend request sent.';
          job.consecutiveFailures = 0;

          await DB.updateProfilesByCanonicalId(job.scanId, entry.canonicalId, {
            status: PROFILE_STATUS.SENT,
            reasonCode: entry.reasonCode,
            statusMessage: entry.message,
            updatedAt: now
          });
          await DB.upsertHistoryItem({
            canonicalId: entry.canonicalId,
            name: entry.name,
            profileUrl: entry.profileUrl,
            category: entry.category,
            postUrl: job.postUrl,
            status: 'sent',
            method: entry.reasonCode,
            updatedAt: now
          });

          appendJobLog(job, 'success', `Sent request to ${entry.name} (${entry.category})`, { name: entry.name, category: entry.category });
        } else if (outcome === 'skipped') {
          entry.state = 'skipped';
          entry.reasonCode = res.reason || 'skipped';
          entry.message = res.message || 'Already ineligible.';

          await DB.updateProfilesByCanonicalId(job.scanId, entry.canonicalId, {
            status: PROFILE_STATUS.EXCLUDED_INELIGIBLE,
            reasonCode: entry.reasonCode,
            statusMessage: entry.message,
            updatedAt: now
          });
          if (res.reason === 'already_friend' || res.reason === 'request_pending' || res.reason === 'incoming_request') {
            await DB.upsertHistoryItem({
              canonicalId: entry.canonicalId,
              name: entry.name,
              profileUrl: entry.profileUrl,
              category: entry.category,
              postUrl: job.postUrl,
              status: res.reason,
              updatedAt: now
            });
          }

          appendJobLog(job, 'info', `Skipped ${entry.name}: ${entry.message}`, { name: entry.name, category: entry.category });
        } else if (outcome === 'no_button') {
          entry.state = 'failed';
          entry.reasonCode = 'no_add_button';
          entry.message = res.message || 'No inline Add Friend button available on post.';

          await DB.updateProfilesByCanonicalId(job.scanId, entry.canonicalId, {
            status: PROFILE_STATUS.FAILED,
            reasonCode: 'no_add_button',
            statusMessage: entry.message,
            updatedAt: now
          });

          appendJobLog(job, 'warn', `No inline button for ${entry.name} (${entry.category}) — no profile visit made.`, { name: entry.name, category: entry.category });
        } else {
          entry.state = 'failed';
          entry.reasonCode = (res && res.reason) || 'failed';
          entry.message = (res && res.message) || 'Friend request failed.';
          job.consecutiveFailures = (job.consecutiveFailures || 0) + 1;

          await DB.updateProfilesByCanonicalId(job.scanId, entry.canonicalId, {
            status: PROFILE_STATUS.FAILED,
            reasonCode: entry.reasonCode,
            statusMessage: entry.message,
            updatedAt: now
          });

          appendJobLog(job, 'error', `Failed for ${entry.name}: ${entry.message}`, { name: entry.name, category: entry.category });

          // Safety stop when Facebook silently refuses multiple consecutive attempts
          if (entry.reasonCode === 'unconfirmed_state' && job.consecutiveFailures >= maxConsecFail) {
            job.status = JOB_STATUS.STOPPED_RESTRICTION;
            job.restrictionCode = 'silent_refusal';
            job.stopReason = `Stopped automatically after ${job.consecutiveFailures} consecutive unconfirmed requests (possible Facebook refusal or limit).`;
            job.restrictionDetail = 'Check Facebook notifications/restrictions before resuming.';
            job.finishedAt = now;
            appendJobLog(job, 'restriction', job.stopReason);
            recomputeJobCounters(job);
            await DB.saveJob(job);
            setBadge('!', '#DC2626');
            broadcast({ type: MSG.JOB_UPDATED, job });
            return;
          }
        }

        recomputeJobCounters(job);
        await DB.saveJob(job);
        broadcast({ type: MSG.JOB_UPDATED, job });

        // Pace requests gently between real friend-request attempts
        if (job.remainingCount > 0) {
          const waitTime = outcome === 'sent' ? delayMs : 450;
          const keepGoing = await interruptibleDelay(waitTime);
          if (!keepGoing) {
            if (runtime.jobControl === 'stop') {
              job.status = JOB_STATUS.STOPPED_USER;
              job.stopReason = 'Stopped by user. Progress saved.';
              job.finishedAt = Date.now();
              appendJobLog(job, 'warn', job.stopReason);
            } else {
              job.status = JOB_STATUS.PAUSED;
              job.stopReason = 'Paused by user. Progress saved.';
              appendJobLog(job, 'warn', job.stopReason);
            }
            break;
          }
        }
      }

      if (job.status === JOB_STATUS.RUNNING) {
        job.status = JOB_STATUS.COMPLETED;
        job.currentProfileName = '';
        job.stopReason = `Finished processing all ${job.totalCount} queued profile(s).`;
        job.finishedAt = Date.now();
        appendJobLog(job, 'success', job.stopReason);
      }

      recomputeJobCounters(job);
      await DB.saveJob(job);

      if (job.status === JOB_STATUS.COMPLETED) {
        setBadge('✓', '#059669');
        try {
          await chrome.tabs.sendMessage(tab.id, { type: MSG.CS_CLOSE_DIALOGS });
        } catch (_) {
          // ignore
        }
      } else if (job.status === JOB_STATUS.PAUSED) {
        setBadge('||', '#D97706');
      } else {
        setBadge('', '#1877F2');
      }

      if (!settings.keepPostTabOpen && job.status === JOB_STATUS.COMPLETED && tab && tab.id) {
        chrome.tabs.remove(tab.id).catch(() => {});
        runtime.managedTabId = null;
      }

      broadcast({ type: MSG.JOB_UPDATED, job });
    } catch (err) {
      job.status = JOB_STATUS.STOPPED_ERRORS;
      job.stopReason = err && err.message ? err.message : 'Unexpected processing error.';
      job.finishedAt = Date.now();
      appendJobLog(job, 'error', job.stopReason);
      recomputeJobCounters(job);
      await DB.saveJob(job);
      setBadge('!', '#DC2626');
      broadcast({ type: MSG.JOB_UPDATED, job });
    } finally {
      if (previousActiveTabId) {
        chrome.tabs.update(previousActiveTabId, { active: true }).catch(() => {});
      }
      jobLoopRunning = false;
      runtime.jobControl = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Message Router
  // ---------------------------------------------------------------------------
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.type) return false;

    switch (message.type) {
      case MSG.SCAN_PROGRESS: {
        // Ignore stale progress messages from cancelled/finished scans
        if (!runtime.isScanning || (message.scanId && runtime.activeScanId && message.scanId !== runtime.activeScanId)) {
          return false;
        }
        runtime.lastScanHeartbeatAt = Date.now();
        runtime.scanPhase = message.phase || runtime.scanPhase;
        runtime.scanMessage = message.message || runtime.scanMessage;
        if (message.counts) runtime.scanCounts = message.counts;
        broadcast(message);
        return false;
      }

      case MSG.SCAN_SEND_ITEM:
        handleScanSendItem(message);
        return false;

      case MSG.START_SCAN:
        handleStartScan(message.url, message.scanCategories).then(sendResponse);
        return true;

      case MSG.START_SCAN_AND_SEND:
        handleStartScanAndSend(message.url, message.scanCategories).then(sendResponse);
        return true;

      case MSG.CANCEL_SCAN:
        handleCancelScan().then(sendResponse);
        return true;

      case MSG.FINISH_SCAN_PARTIAL:
        handleFinishScanPartial().then(sendResponse);
        return true;

      case MSG.START_JOB:
        handleStartJob(message.payload).then(sendResponse);
        return true;

      case MSG.PAUSE_JOB: {
        runtime.jobControl = 'pause';
        const pTab = activeScanSendTabId || runtime.managedTabId;
        if (pTab) {
          chrome.tabs.sendMessage(pTab, { type: MSG.CS_JOB_CONTROL, action: 'pause' }).catch(() => {});
        }
        if (activeScanSendJob) {
          activeScanSendJob.status = JOB_STATUS.PAUSED;
          activeScanSendJob.stopReason = 'Paused by user. Progress saved.';
          activeScanSendJob.updatedAt = Date.now();
          DB.saveJob(activeScanSendJob).catch(() => {});
          setBadge('||', '#D97706');
          broadcast({ type: MSG.JOB_UPDATED, job: activeScanSendJob, scan: activeScanSendScan, quiet: true });
        }
        sendResponse({ ok: true });
        return false;
      }

      case MSG.RESUME_JOB:
        handleResumeJob(message.jobId).then(sendResponse);
        return true;

      case MSG.RETRY_FAILED_JOB:
        handleRetryFailed(message.jobId).then(sendResponse);
        return true;

      case MSG.STOP_JOB: {
        runtime.jobControl = 'stop';
        const prevTab = activeScanSendTabId || runtime.managedTabId;
        if (prevTab) {
          chrome.tabs.sendMessage(prevTab, { type: MSG.CS_JOB_CONTROL, action: 'stop' }).catch(() => {});
        }
        // Immediately finalize & unlock so the user can paste a new link right away!
        const stoppedJob = activeScanSendJob;
        const stoppedScan = activeScanSendScan;
        const prevJobId = runtime.activeJobId;
        jobLoopRunning = false;
        activeScanSendJob = null;
        activeScanSendScan = null;
        activeScanSendTabId = null;
        runtime.managedTabId = null;
        runtime.activeJobId = null;
        resetScanRuntime();
        setBadge('', '#1877F2');

        if (stoppedJob) {
          stoppedJob.status = JOB_STATUS.STOPPED_USER;
          stoppedJob.stopReason = 'Stopped by user. Progress saved.';
          stoppedJob.finishedAt = Date.now();
          stoppedJob.updatedAt = Date.now();
          DB.saveJob(stoppedJob).catch(() => {});
          if (stoppedScan) {
            stoppedScan.status = 'partial';
            DB.saveScan(stoppedScan).catch(() => {});
          }
          broadcast({ type: MSG.JOB_UPDATED, job: stoppedJob, scan: stoppedScan, quiet: true });
        } else if (prevJobId) {
          DB.getJob(prevJobId).then((j) => {
            if (j && j.status === JOB_STATUS.RUNNING) {
              j.status = JOB_STATUS.STOPPED_USER;
              j.stopReason = 'Stopped by user. Progress saved.';
              j.finishedAt = Date.now();
              j.updatedAt = Date.now();
              DB.saveJob(j).then(() => broadcast({ type: MSG.JOB_UPDATED, job: j, quiet: true }));
            }
          }).catch(() => {});
        }
        sendResponse({ ok: true });
        return false;
      }

      case MSG.GET_RUNTIME_STATE:
        clearIfStaleScan();
        // If no loop is actually running in memory, recover any orphaned "running" job in IndexedDB
        if (!jobLoopRunning) {
          DB.getLatestJob().then((latest) => {
            if (latest && latest.status === JOB_STATUS.RUNNING) {
              latest.status = JOB_STATUS.PAUSED;
              latest.stopReason = 'Previous run paused/interrupted. Progress saved.';
              latest.updatedAt = Date.now();
              DB.saveJob(latest).catch(() => {});
            }
          }).catch(() => {});
        }
        sendResponse({
          ok: true,
          runtime: Object.assign({}, runtime, { jobLoopRunning })
        });
        return false;

      case MSG.OPEN_DASHBOARD:
        openOrFocusDashboard(message.query || '').then(sendResponse);
        return true;

      case MSG.FOCUS_POST_TAB:
        (async () => {
          if (runtime.managedTabId) {
            try {
              const t = await chrome.tabs.get(runtime.managedTabId);
              await chrome.tabs.update(t.id, { active: true });
              sendResponse({ ok: true });
              return;
            } catch (_) {
              runtime.managedTabId = null;
            }
          }
          if (message.url) {
            const created = await chrome.tabs.create({ url: message.url, active: true });
            runtime.managedTabId = created.id;
            sendResponse({ ok: true });
            return;
          }
          sendResponse({ ok: false, error: 'No Facebook post tab is currently open.' });
        })();
        return true;

      default:
        return false;
    }
  });

  // Open or focus the full dashboard directly on extension icon click (1-click access)
  chrome.action.onClicked.addListener(() => {
    openOrFocusDashboard('').catch(() => {});
  });

  // Clean up managed tab reference & reset stuck scan/job state when closed
  chrome.tabs.onRemoved.addListener((tabId) => {
    if (activeScanSendTabId === tabId) {
      const stoppedJob = activeScanSendJob;
      jobLoopRunning = false;
      activeScanSendJob = null;
      activeScanSendScan = null;
      activeScanSendTabId = null;
      runtime.activeJobId = null;
      if (stoppedJob) {
        stoppedJob.status = JOB_STATUS.STOPPED_USER;
        stoppedJob.stopReason = 'Facebook tab was closed. Progress saved.';
        stoppedJob.finishedAt = Date.now();
        DB.saveJob(stoppedJob).catch(() => {});
        broadcast({ type: MSG.JOB_UPDATED, job: stoppedJob, quiet: true });
      }
      setBadge('', '#1877F2');
    }
    if (runtime.managedTabId === tabId) {
      runtime.managedTabId = null;
      if (runtime.isScanning) {
        const oldId = runtime.activeScanId;
        resetScanRuntime();
        setBadge('', '#1877F2');
        broadcast({ type: MSG.SCAN_ERROR, scanId: oldId, errorType: 'cancelled', message: 'Facebook tab was closed.' });
      }
    }
  });

  // Recover stale running jobs on service worker startup
  chrome.runtime.onStartup.addListener(async () => {
    try {
      const latest = await DB.getLatestJob();
      if (latest && latest.status === JOB_STATUS.RUNNING) {
        latest.status = JOB_STATUS.PAUSED;
        latest.stopReason = 'Browser restarted while processing. Progress saved — click Resume to continue.';
        latest.updatedAt = Date.now();
        await DB.saveJob(latest);
        setBadge('||', '#D97706');
      }
    } catch (_) {
      // ignore
    }
  });
})();
