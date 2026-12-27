(function () {
  'use strict';

  const { Constants, UrlUtils, DB } = globalThis.FBEFM;
  const { CATEGORIES, CATEGORY_MAP, REACTION_CATEGORIES, PROFILE_STATUS, JOB_STATUS, MSG } = Constants;

  const state = {
    scan: null,
    profiles: [],
    job: null,
    settings: null,
    selectedCategories: new Set(CATEGORIES.map((c) => c.id)),
    inspectCategory: 'all',
    statusFilter: 'sent',
    searchQuery: '',
    isScanning: false,
    activeScanId: null,
    logVisible: false,
    scansHistory: [],
    requestHistory: []
  };

  const $ = (id) => document.getElementById(id);

  const el = {
    globalStatusPill: $('globalStatusPill'),
    globalStatusText: $('globalStatusText'),
    navTabs: document.querySelectorAll('.tab'),
    views: document.querySelectorAll('.view'),

    categoryGrid: $('categoryGrid'),
    selectAllBtn: $('selectAllBtn'),
    selectReactionsBtn: $('selectReactionsBtn'),
    clearSelectionBtn: $('clearSelectionBtn'),

    postUrlInput: $('postUrlInput'),
    clearUrlBtn: $('clearUrlBtn'),
    scanSendBtn: $('scanSendBtn'),
    scanSendBtnLabel: $('scanSendBtnLabel'),
    scanPostBtn: $('scanPostBtn'),
    scanPostBtnLabel: $('scanPostBtnLabel'),
    scanProgressBar: $('scanProgressBar'),
    scanProgressText: $('scanProgressText'),
    finishPartialScanBtn: $('finishPartialScanBtn'),
    cancelScanBtn: $('cancelScanBtn'),
    alertBanner: $('alertBanner'),
    alertMessage: $('alertMessage'),
    dismissAlertBtn: $('dismissAlertBtn'),
    sendOnlyRow: $('sendOnlyRow'),
    selectionSummary: $('selectionSummary'),
    sendRequestsBtn: $('sendRequestsBtn'),
    sendRequestsBtnLabel: $('sendRequestsBtnLabel'),

    jobPanel: $('jobPanel'),
    jobSent: $('jobSent'),
    jobFailed: $('jobFailed'),
    jobRemaining: $('jobRemaining'),
    pauseJobBtn: $('pauseJobBtn'),
    resumeJobBtn: $('resumeJobBtn'),
    retryFailedBtn: $('retryFailedBtn'),
    stopJobBtn: $('stopJobBtn'),
    openPostTabBtn: $('openPostTabBtn'),
    toggleLogBtn: $('toggleLogBtn'),
    barSent: $('barSent'),
    barSkipped: $('barSkipped'),
    barFailed: $('barFailed'),
    jobStopBanner: $('jobStopBanner'),
    jobLogBox: $('jobLogBox'),

    listHeading: $('listHeading'),
    listCountBadge: $('listCountBadge'),
    categoryFilterSelect: $('categoryFilterSelect'),
    statusFilterSelect: $('statusFilterSelect'),
    searchInput: $('searchInput'),
    exportCsvBtn: $('exportCsvBtn'),
    profilesTableBody: $('profilesTableBody'),

    scansHistoryBody: $('scansHistoryBody'),
    requestHistoryBody: $('requestHistoryBody'),
    historySearchInput: $('historySearchInput'),
    clearHistoryBtn: $('clearHistoryBtn'),

    settingsForm: $('settingsForm'),
    setDelaySeconds: $('setDelaySeconds'),
    setMaxPerSession: $('setMaxPerSession'),
    setMaxScrollRounds: $('setMaxScrollRounds'),
    setMaxCommentExpands: $('setMaxCommentExpands'),
    setMaxConsecFailures: $('setMaxConsecFailures'),
    setFocusTabDuringScan: $('setFocusTabDuringScan'),
    setFocusTabDuringSending: $('setFocusTabDuringSending'),
    setCheckHovercard: $('setCheckHovercard'),
    setExcludePreviouslySent: $('setExcludePreviouslySent'),
    setKeepPostTabOpen: $('setKeepPostTabOpen'),
    settingsSavedMsg: $('settingsSavedMsg'),
    resetAllDataBtn: $('resetAllDataBtn')
  };

  function sendRuntime(msg) {
    return chrome.runtime.sendMessage(msg);
  }

  function showAlert(msg, tone = 'error') {
    el.alertBanner.hidden = false;
    el.alertBanner.className = 'alert' + (tone === 'warn' ? ' warn' : tone === 'info' ? ' info' : '');
    el.alertMessage.textContent = msg;
  }

  function hideAlert() {
    el.alertBanner.hidden = true;
  }

  function setStatus(mode, text) {
    el.globalStatusPill.className = `pill pill-${mode}`;
    el.globalStatusText.textContent = text;
  }

  function getInitials(name) {
    const p = (name || '?').trim().split(/\s+/).filter(Boolean);
    if (!p.length) return '?';
    return p.length === 1 ? p[0].slice(0, 2).toUpperCase() : (p[0][0] + p[p.length - 1][0]).toUpperCase();
  }

  async function persistCategories() {
    if (state.settings) {
      state.settings.scanCategories = Array.from(state.selectedCategories);
      await DB.saveSettings(state.settings);
    }
  }

  function getCategoryCount(catId) {
    let sent = 0, eligible = 0;
    for (const p of state.profiles) {
      if (p.category !== catId) continue;
      if (p.status === PROFILE_STATUS.SENT) sent++;
      else if (p.status === PROFILE_STATUS.ELIGIBLE) eligible++;
    }
    return { sent, eligible };
  }

  function getEligibleQueueCount() {
    const seen = new Set();
    for (const p of state.profiles) {
      if (state.selectedCategories.has(p.category) && p.status === PROFILE_STATUS.ELIGIBLE) {
        seen.add(p.canonicalId);
      }
    }
    const maxCap = (state.settings && state.settings.maxPerSession) || 40;
    return { unique: seen.size, capped: Math.min(seen.size, maxCap) };
  }

  function populateCategorySelect() {
    el.categoryFilterSelect.innerHTML = '<option value="all">All</option>';
    for (const c of CATEGORIES) {
      const o = document.createElement('option');
      o.value = c.id;
      o.textContent = `${c.symbol} ${c.label}`;
      el.categoryFilterSelect.appendChild(o);
    }
  }

  function renderChips(liveCounts) {
    el.categoryGrid.innerHTML = '';
    for (const cat of CATEGORIES) {
      const selected = state.selectedCategories.has(cat.id);
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip' + (selected ? ' selected' : '');
      chip.style.setProperty('--cat-color', cat.color);
      chip.style.setProperty('--cat-bg', cat.bg);
      chip.disabled = state.isScanning;

      const sym = document.createElement('span');
      sym.textContent = cat.symbol;
      const lbl = document.createElement('span');
      lbl.textContent = cat.label;
      chip.append(sym, lbl);

      const c = state.isScanning && liveCounts
        ? (liveCounts[cat.id] || 0)
        : (state.job && state.job.mode === 'scan_and_send' ? getCategoryCount(cat.id).sent : getCategoryCount(cat.id).eligible);
      if (c > 0) {
        const num = document.createElement('span');
        num.className = 'chip-count';
        num.textContent = String(c);
        chip.appendChild(num);
      }

      chip.addEventListener('click', async () => {
        if (state.selectedCategories.has(cat.id)) state.selectedCategories.delete(cat.id);
        else state.selectedCategories.add(cat.id);
        renderChips();
        renderControls();
        await persistCategories();
      });

      el.categoryGrid.appendChild(chip);
    }
  }

  function renderControls() {
    const job = state.job;
    const isRunning = job && job.status === JOB_STATUS.RUNNING;
    const isPaused = job && job.status === JOB_STATUS.PAUSED;
    const n = state.selectedCategories.size;

    el.scanSendBtn.disabled = state.isScanning || Boolean(isRunning) || n === 0;
    el.scanPostBtn.disabled = state.isScanning || Boolean(isRunning) || n === 0;
    el.scanSendBtnLabel.textContent = isRunning ? 'Running…' : 'Start';
    el.scanPostBtnLabel.textContent = state.isScanning ? 'Scanning…' : 'Scan Only';

    const q = getEligibleQueueCount();
    const isScanSend = job && job.mode === 'scan_and_send';
    el.sendOnlyRow.hidden = !(state.scan && q.unique > 0 && !isRunning && !isScanSend);
    if (!el.sendOnlyRow.hidden) {
      el.selectionSummary.textContent = `${q.unique} eligible`;
      el.sendRequestsBtn.disabled = q.unique === 0;
      el.sendRequestsBtnLabel.textContent = `Send (${q.capped})`;
    }

    if (state.isScanning) setStatus('scanning', 'Scanning');
    else if (isRunning) setStatus('running', `Sending ${job.sentCount}/${job.totalCount}`);
    else if (job && job.status === JOB_STATUS.STOPPED_RESTRICTION) setStatus('restriction', 'Restricted');
    else if (isPaused) setStatus('paused', 'Paused');
    else setStatus('idle', 'Ready');
  }

  function renderJobPanel() {
    const job = state.job;
    if (!job) {
      el.jobPanel.hidden = true;
      return;
    }
    el.jobPanel.hidden = false;

    const isRunning = job.status === JOB_STATUS.RUNNING;
    const isPaused = job.status === JOB_STATUS.PAUSED;
    const total = Math.max(1, job.totalCount || 0);

    el.jobSent.textContent = String(job.sentCount || 0);
    el.jobFailed.textContent = String(job.failedCount || 0);
    el.jobRemaining.textContent = String(job.remainingCount || 0);

    el.barSent.style.width = `${((job.sentCount || 0) / total) * 100}%`;
    el.barSkipped.style.width = `${((job.skippedCount || 0) / total) * 100}%`;
    el.barFailed.style.width = `${((job.failedCount || 0) / total) * 100}%`;

    el.pauseJobBtn.hidden = !isRunning;
    el.stopJobBtn.hidden = !(isRunning || isPaused);
    el.resumeJobBtn.hidden = !(!isRunning && job.remainingCount > 0 && job.status !== JOB_STATUS.COMPLETED && job.mode !== 'scan_and_send');
    el.retryFailedBtn.hidden = !(!isRunning && job.failedCount > 0 && job.mode !== 'scan_and_send');

    if (job.status === JOB_STATUS.STOPPED_RESTRICTION) {
      el.jobStopBanner.hidden = false;
      el.jobStopBanner.className = 'stop-note';
      el.jobStopBanner.textContent = `Stopped: ${job.stopReason}`;
    } else if (job.status === JOB_STATUS.STOPPED_ERRORS) {
      el.jobStopBanner.hidden = false;
      el.jobStopBanner.className = 'stop-note';
      el.jobStopBanner.textContent = job.stopReason || 'Stopped due to error.';
    } else if (isPaused) {
      el.jobStopBanner.hidden = false;
      el.jobStopBanner.className = 'stop-note warn';
      el.jobStopBanner.textContent = 'Paused — progress saved.';
    } else if (job.status === JOB_STATUS.COMPLETED) {
      el.jobStopBanner.hidden = false;
      el.jobStopBanner.className = 'stop-note ok';
      el.jobStopBanner.textContent = job.stopReason
        ? `Done — ${job.sentCount} sent, ${job.failedCount} failed. (${job.stopReason})`
        : `Done — ${job.sentCount} sent, ${job.failedCount} failed.`;
    } else {
      el.jobStopBanner.hidden = true;
    }

    el.jobLogBox.hidden = !state.logVisible;
    el.toggleLogBtn.textContent = state.logVisible ? 'Hide' : 'Log';
    el.jobLogBox.innerHTML = '';
    for (const entry of (job.logs || []).slice(0, 40)) {
      const row = document.createElement('div');
      row.className = `log-row ${entry.level || 'info'}`;
      const t = document.createElement('span');
      t.className = 'log-time';
      t.textContent = new Date(entry.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const m = document.createElement('span');
      m.className = 'log-msg';
      m.textContent = entry.text;
      row.append(t, m);
      el.jobLogBox.appendChild(row);
    }
  }

  function getFilteredProfiles() {
    const q = state.searchQuery.trim().toLowerCase();
    return state.profiles.filter((p) => {
      if (state.inspectCategory !== 'all' && p.category !== state.inspectCategory) return false;
      if (state.statusFilter !== 'all' && p.status !== state.statusFilter) return false;
      if (q && !`${p.name} ${p.profileUrl}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }

  function renderTable() {
    const rows = getFilteredProfiles();
    const titles = { sent: 'Sent Requests', failed: 'Failed', eligible: 'Eligible', all: 'Profiles' };
    el.listHeading.textContent = titles[state.statusFilter] || 'Profiles';
    el.listCountBadge.textContent = String(rows.length);
    el.profilesTableBody.innerHTML = '';

    if (!rows.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 3;
      td.className = 'empty';
      td.textContent = state.job && state.job.status === JOB_STATUS.RUNNING
        ? 'Waiting for requests…'
        : 'No profiles yet.';
      tr.appendChild(td);
      el.profilesTableBody.appendChild(tr);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const p of rows.slice(0, 400)) {
      const tr = document.createElement('tr');
      const cm = CATEGORY_MAP[p.category] || { symbol: '', label: p.category, color: '#6b7280', bg: '#f3f4f6' };

      const td1 = document.createElement('td');
      const wrap = document.createElement('div');
      wrap.className = 'prof';
      const av = document.createElement('div');
      av.className = 'avatar';
      if (p.avatarUrl) {
        const img = document.createElement('img');
        img.src = p.avatarUrl;
        img.alt = '';
        img.loading = 'lazy';
        img.referrerPolicy = 'no-referrer';
        img.addEventListener('error', () => { img.remove(); av.textContent = getInitials(p.name); });
        av.appendChild(img);
      } else {
        av.textContent = getInitials(p.name);
      }
      const nameEl = p.profileUrl ? document.createElement('a') : document.createElement('span');
      if (p.profileUrl) { nameEl.href = p.profileUrl; nameEl.target = '_blank'; nameEl.rel = 'noopener noreferrer'; }
      nameEl.className = 'prof-name';
      nameEl.textContent = p.name;
      wrap.append(av, nameEl);
      td1.appendChild(wrap);

      const td2 = document.createElement('td');
      const cb = document.createElement('span');
      cb.className = 'badge';
      cb.style.background = cm.bg;
      cb.style.color = cm.color;
      cb.textContent = `${cm.symbol} ${cm.label}`;
      td2.appendChild(cb);

      const td3 = document.createElement('td');
      const sb = document.createElement('span');
      sb.className = 'badge ' + (p.status === 'sent' ? 'badge-sent' : p.status === 'failed' ? 'badge-failed' : p.status === 'eligible' ? 'badge-eligible' : 'badge-neutral');
      sb.textContent = p.status === 'sent' ? 'Sent' : p.status === 'failed' ? 'Failed' : p.status === 'eligible' ? 'Eligible' : 'Skipped';
      td3.title = p.statusMessage || '';
      td3.appendChild(sb);

      tr.append(td1, td2, td3);
      frag.appendChild(tr);
    }
    el.profilesTableBody.appendChild(frag);
  }

  function renderHistory() {
    el.scansHistoryBody.innerHTML = '';
    if (!state.scansHistory.length) {
      el.scansHistoryBody.innerHTML = '<tr><td colspan="4" class="empty">No saved scans.</td></tr>';
    } else {
      for (const s of state.scansHistory) {
        const tr = document.createElement('tr');
        const td1 = document.createElement('td');
        const a = document.createElement('a');
        a.className = 'prof-name';
        a.href = s.normalizedUrl || s.postUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = (s.postTitle || s.normalizedUrl || s.postUrl).slice(0, 56);
        td1.appendChild(a);
        const td2 = document.createElement('td');
        td2.textContent = String(s.uniqueEligibleTotal || 0);
        const td3 = document.createElement('td');
        td3.textContent = UrlUtils.formatRelativeTime(s.scannedAt);
        const td4 = document.createElement('td');
        const loadBtn = document.createElement('button');
        loadBtn.className = 'btn btn-secondary btn-sm';
        loadBtn.textContent = 'Load';
        loadBtn.addEventListener('click', () => loadScanById(s.id, true));
        const delBtn = document.createElement('button');
        delBtn.className = 'link danger';
        delBtn.style.marginLeft = '8px';
        delBtn.textContent = 'Del';
        delBtn.addEventListener('click', async () => {
          if (!confirm('Delete this scan?')) return;
          await DB.deleteScan(s.id);
          if (state.scan && state.scan.id === s.id) { state.scan = null; state.profiles = []; state.job = null; renderAll(); }
          await refreshHistory();
        });
        td4.append(loadBtn, delBtn);
        tr.append(td1, td2, td3, td4);
        el.scansHistoryBody.appendChild(tr);
      }
    }

    const q = (el.historySearchInput.value || '').trim().toLowerCase();
    const list = state.requestHistory.filter((h) => !q || `${h.name} ${h.status} ${h.category}`.toLowerCase().includes(q));
    el.requestHistoryBody.innerHTML = '';
    if (!list.length) {
      el.requestHistoryBody.innerHTML = '<tr><td colspan="4" class="empty">No history yet.</td></tr>';
    } else {
      for (const h of list.slice(0, 200)) {
        const tr = document.createElement('tr');
        const td1 = document.createElement('td');
        if (h.profileUrl) {
          const a = document.createElement('a');
          a.className = 'prof-name';
          a.href = h.profileUrl;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.textContent = h.name || h.canonicalId;
          td1.appendChild(a);
        } else td1.textContent = h.name || h.canonicalId;
        const td2 = document.createElement('td');
        const cm = CATEGORY_MAP[h.category];
        td2.textContent = cm ? `${cm.symbol} ${cm.label}` : (h.category || '—');
        const td3 = document.createElement('td');
        const b = document.createElement('span');
        b.className = 'badge ' + (h.status === 'sent' ? 'badge-sent' : 'badge-neutral');
        b.textContent = h.status.replace(/_/g, ' ');
        td3.appendChild(b);
        const td4 = document.createElement('td');
        td4.textContent = UrlUtils.formatRelativeTime(h.updatedAt);
        tr.append(td1, td2, td3, td4);
        el.requestHistoryBody.appendChild(tr);
      }
    }
  }

  function renderSettings() {
    if (!state.settings) return;
    el.setDelaySeconds.value = state.settings.delaySeconds;
    el.setMaxPerSession.value = state.settings.maxPerSession;
    el.setMaxScrollRounds.value = state.settings.maxScrollRounds;
    el.setMaxCommentExpands.value = state.settings.maxCommentExpands;
    el.setMaxConsecFailures.value = state.settings.maxConsecutiveFailures;
    el.setFocusTabDuringScan.checked = state.settings.focusTabDuringScan !== false;
    el.setFocusTabDuringSending.checked = state.settings.focusTabDuringSending !== false;
    el.setCheckHovercard.checked = Boolean(state.settings.checkHovercard);
    el.setExcludePreviouslySent.checked = Boolean(state.settings.excludePreviouslySent);
    el.setKeepPostTabOpen.checked = Boolean(state.settings.keepPostTabOpen);
  }

  function renderAll(liveCounts) {
    renderChips(liveCounts);
    renderControls();
    renderJobPanel();
    renderTable();
  }

  function upsertProfileInMemory(record) {
    if (!record || !record.key) return;
    const idx = state.profiles.findIndex((p) => p.key === record.key);
    if (idx >= 0) state.profiles[idx] = record;
    else state.profiles.unshift(record);
  }

  async function loadScanById(scanId, goDash) {
    const scan = await DB.getScan(scanId);
    if (!scan) return;
    state.scan = scan;
    state.profiles = await DB.getProfilesByScan(scanId);
    state.job = await DB.getLatestJobForScan(scanId);
    if (Array.isArray(scan.scannedCategories) && scan.scannedCategories.length) {
      state.selectedCategories = new Set(scan.scannedCategories);
    }
    renderAll();
    if (goDash) switchView('dashboard');
  }

  async function refreshHistory() {
    state.scansHistory = await DB.listScans(30);
    state.requestHistory = await DB.listHistory(500);
    renderHistory();
  }

  function switchView(name) {
    el.navTabs.forEach((b) => b.classList.toggle('active', b.dataset.view === name));
    el.views.forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
    if (name === 'history') refreshHistory();
    if (name === 'settings') renderSettings();
  }

  async function startScanAndSend() {
    const rawUrl = el.postUrlInput.value.trim();
    if (rawUrl) {
      const check = UrlUtils.parseFacebookPostUrl(rawUrl);
      if (!check.valid) { showAlert(check.error, 'warn'); el.postUrlInput.focus(); return; }
    }
    const scanCats = Array.from(state.selectedCategories);
    if (!scanCats.length) { showAlert('Select at least one reaction.', 'warn'); return; }

    hideAlert();
    const res = await sendRuntime({ type: MSG.START_SCAN_AND_SEND, url: rawUrl, scanCategories: scanCats });
    if (!res || !res.ok) { showAlert((res && res.error) || 'Could not start.', 'warn'); return; }
    state.scan = res.scan;
    state.job = res.job;
    state.profiles = [];
    state.statusFilter = 'sent';
    el.statusFilterSelect.value = 'sent';
    state.logVisible = false;
    renderAll();
  }

  async function startScanOnly() {
    const rawUrl = el.postUrlInput.value.trim();
    if (rawUrl) {
      const check = UrlUtils.parseFacebookPostUrl(rawUrl);
      if (!check.valid) { showAlert(check.error, 'warn'); el.postUrlInput.focus(); return; }
    }
    const scanCats = Array.from(state.selectedCategories);
    if (!scanCats.length) { showAlert('Select at least one reaction.', 'warn'); return; }

    hideAlert();
    state.isScanning = true;
    state.activeScanId = null;
    state.statusFilter = 'eligible';
    el.statusFilterSelect.value = 'eligible';
    el.scanProgressBar.hidden = false;
    el.scanProgressText.textContent = 'Opening post…';
    renderAll({});

    const res = await sendRuntime({ type: MSG.START_SCAN, url: rawUrl, scanCategories: scanCats });
    if (!res || !res.ok) {
      state.isScanning = false;
      state.activeScanId = null;
      el.scanProgressBar.hidden = true;
      showAlert((res && res.error) || 'Scan stopped.', res && res.errorType === 'cancelled' ? 'info' : 'error');
      renderAll();
    }
  }

  function bindEvents() {
    el.navTabs.forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));

    el.selectAllBtn.addEventListener('click', async () => {
      state.selectedCategories = new Set(CATEGORIES.map((c) => c.id));
      renderChips(); renderControls(); await persistCategories();
    });
    el.selectReactionsBtn.addEventListener('click', async () => {
      state.selectedCategories = new Set(REACTION_CATEGORIES);
      renderChips(); renderControls(); await persistCategories();
    });
    el.clearSelectionBtn.addEventListener('click', async () => {
      state.selectedCategories.clear();
      renderChips(); renderControls(); await persistCategories();
    });

    el.postUrlInput.addEventListener('input', () => { el.clearUrlBtn.hidden = !el.postUrlInput.value; });
    el.postUrlInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !state.isScanning) { e.preventDefault(); startScanAndSend(); }
    });
    el.clearUrlBtn.addEventListener('click', () => { el.postUrlInput.value = ''; el.clearUrlBtn.hidden = true; el.postUrlInput.focus(); });

    el.scanSendBtn.addEventListener('click', startScanAndSend);
    el.scanPostBtn.addEventListener('click', startScanOnly);
    el.finishPartialScanBtn.addEventListener('click', () => sendRuntime({ type: MSG.FINISH_SCAN_PARTIAL }));
    el.cancelScanBtn.addEventListener('click', () => {
      state.isScanning = false; state.activeScanId = null; el.scanProgressBar.hidden = true;
      renderAll(); sendRuntime({ type: MSG.CANCEL_SCAN });
    });
    el.dismissAlertBtn.addEventListener('click', hideAlert);

    el.sendRequestsBtn.addEventListener('click', async () => {
      if (!state.scan) return;
      hideAlert();
      const res = await sendRuntime({ type: MSG.START_JOB, payload: { scanId: state.scan.id, selectedCategories: Array.from(state.selectedCategories) } });
      if (!res || !res.ok) { showAlert((res && res.error) || 'Could not start.', 'warn'); return; }
      state.job = res.job; state.statusFilter = 'sent'; el.statusFilterSelect.value = 'sent';
      renderAll();
    });

    el.pauseJobBtn.addEventListener('click', () => sendRuntime({ type: MSG.PAUSE_JOB }));
    el.resumeJobBtn.addEventListener('click', async () => {
      if (!state.job) return;
      const res = await sendRuntime({ type: MSG.RESUME_JOB, jobId: state.job.id });
      if (!res || !res.ok) showAlert((res && res.error) || 'Error', 'warn');
    });
    el.retryFailedBtn.addEventListener('click', async () => {
      if (!state.job) return;
      const res = await sendRuntime({ type: MSG.RETRY_FAILED_JOB, jobId: state.job.id });
      if (!res || !res.ok) showAlert((res && res.error) || 'Error', 'warn');
    });
    el.stopJobBtn.addEventListener('click', () => {
      const savedSent = state.job ? (state.job.sentCount || 0) : 0;
      sendRuntime({ type: MSG.STOP_JOB });
      state.isScanning = false; state.activeScanId = null;
      state.scan = null; state.profiles = []; state.job = null;
      state.inspectCategory = 'all'; el.categoryFilterSelect.value = 'all';
      el.postUrlInput.value = ''; el.clearUrlBtn.hidden = true; el.scanProgressBar.hidden = true;
      renderAll();
      if (savedSent > 0) showAlert(`Stopped — ${savedSent} saved in History.`, 'info');
      el.postUrlInput.focus();
    });
    el.openPostTabBtn.addEventListener('click', () => {
      sendRuntime({ type: MSG.FOCUS_POST_TAB, url: (state.scan && state.scan.normalizedUrl) || el.postUrlInput.value.trim() });
    });
    el.toggleLogBtn.addEventListener('click', () => {
      state.logVisible = !state.logVisible;
      el.jobLogBox.hidden = !state.logVisible;
      el.toggleLogBtn.textContent = state.logVisible ? 'Hide' : 'Log';
    });

    el.categoryFilterSelect.addEventListener('change', () => { state.inspectCategory = el.categoryFilterSelect.value; renderTable(); });
    el.statusFilterSelect.addEventListener('change', () => { state.statusFilter = el.statusFilterSelect.value; renderTable(); });
    el.searchInput.addEventListener('input', () => { state.searchQuery = el.searchInput.value; renderTable(); });
    el.exportCsvBtn.addEventListener('click', () => {
      const rows = getFilteredProfiles();
      if (!rows.length) return;
      const lines = ['Name,Profile URL,Category,Status'];
      for (const p of rows) lines.push([p.name, p.profileUrl, p.category, p.status].map(UrlUtils.escapeCsv).join(','));
      const url = URL.createObjectURL(new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8' }));
      const a = document.createElement('a'); a.href = url; a.download = `fb-requests-${Date.now()}.csv`; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });

    el.historySearchInput.addEventListener('input', renderHistory);
    el.clearHistoryBtn.addEventListener('click', async () => {
      if (!confirm('Clear request history?')) return;
      await DB.clearHistory(); await refreshHistory();
    });

    el.settingsForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      state.settings = await DB.saveSettings({
        delaySeconds: Math.max(1.5, Math.min(60, Number(el.setDelaySeconds.value) || 2.5)),
        maxPerSession: Math.max(1, Math.min(500, Number(el.setMaxPerSession.value) || 40)),
        maxScrollRounds: Math.max(10, Math.min(1000, Number(el.setMaxScrollRounds.value) || 250)),
        maxCommentExpands: Math.max(0, Math.min(200, Number(el.setMaxCommentExpands.value) || 40)),
        maxConsecutiveFailures: Math.max(1, Math.min(10, Number(el.setMaxConsecFailures.value) || 2)),
        focusTabDuringScan: el.setFocusTabDuringScan.checked,
        focusTabDuringSending: el.setFocusTabDuringSending.checked,
        scanCategories: Array.from(state.selectedCategories),
        checkHovercard: el.setCheckHovercard.checked,
        excludePreviouslySent: el.setExcludePreviouslySent.checked,
        keepPostTabOpen: el.setKeepPostTabOpen.checked
      });
      renderSettings();
      el.settingsSavedMsg.hidden = false;
      setTimeout(() => { el.settingsSavedMsg.hidden = true; }, 2000);
    });

    el.resetAllDataBtn.addEventListener('click', async () => {
      if (!confirm('Delete ALL saved data?')) return;
      await DB.clearAllData();
      state.scan = null; state.profiles = []; state.job = null; el.postUrlInput.value = '';
      renderAll(); await refreshHistory();
    });

    chrome.runtime.onMessage.addListener((msg) => {
      if (!msg || !msg.type) return;
      if (msg.type === MSG.SCAN_PROGRESS) {
        if (!state.isScanning) return;
        if (msg.scanId && state.activeScanId && msg.scanId !== state.activeScanId) return;
        if (msg.scanId && !state.activeScanId) state.activeScanId = msg.scanId;
        el.scanProgressBar.hidden = false;
        el.scanProgressText.textContent = msg.message || 'Scanning…';
        renderChips(msg.counts || {});
      } else if (msg.type === MSG.SCAN_COMPLETE) {
        state.isScanning = false; state.activeScanId = null; el.scanProgressBar.hidden = true;
        state.scan = msg.scan; state.profiles = msg.profiles || []; state.job = null;
        if (Array.isArray(msg.scan.scannedCategories) && msg.scan.scannedCategories.length) {
          state.selectedCategories = new Set(msg.scan.scannedCategories);
        }
        hideAlert(); renderAll();
      } else if (msg.type === MSG.SCAN_ERROR) {
        state.isScanning = false; state.activeScanId = null; el.scanProgressBar.hidden = true;
        showAlert(msg.message || 'Scan stopped.', msg.errorType === 'cancelled' ? 'info' : 'error');
        renderAll();
      } else if (msg.type === MSG.JOB_UPDATED && msg.job) {
        if (!state.job && msg.job.status === JOB_STATUS.STOPPED_USER) return;
        const switchedScan = !state.scan || state.scan.id !== msg.job.scanId;
        state.job = msg.job;
        if (msg.scan) state.scan = msg.scan;

        // Instant zero-lag profile row update (no IndexedDB read race!)
        if (msg.profileUpdate) {
          if (switchedScan) state.profiles = [];
          upsertProfileInMemory(msg.profileUpdate);
          renderAll(msg.counts || undefined);
        } else if (msg.refreshProfiles && state.scan && msg.job.scanId === state.scan.id) {
          DB.getProfilesByScan(state.scan.id).then((fresh) => {
            state.profiles = fresh;
            renderAll(msg.counts || undefined);
          });
        } else {
          renderChips(msg.counts || undefined);
          renderControls();
          renderJobPanel();
          if (switchedScan) {
            DB.getProfilesByScan(msg.job.scanId).then((fresh) => {
              state.profiles = fresh;
              renderTable();
            });
          }
        }
      }
    });
  }

  async function init() {
    populateCategorySelect();
    bindEvents();

    state.settings = await DB.getSettings();
    if (Array.isArray(state.settings.scanCategories)) {
      const valid = new Set(CATEGORIES.map((c) => c.id));
      state.selectedCategories = new Set(state.settings.scanCategories.filter((c) => valid.has(c)));
    }
    renderSettings();

    const latestJob = await DB.getLatestJob();
    if (latestJob && latestJob.status === JOB_STATUS.RUNNING && latestJob.scanId) {
      await loadScanById(latestJob.scanId, false);
    } else {
      const latestScan = await DB.getLatestScan();
      if (latestScan) await loadScanById(latestScan.id, false);
      else renderAll();
    }

    try {
      const rt = await sendRuntime({ type: MSG.GET_RUNTIME_STATE });
      const actuallyScanning = Boolean(rt && rt.ok && rt.runtime && rt.runtime.isScanning);
      const actuallyRunningJob = Boolean(rt && rt.ok && rt.runtime && rt.runtime.jobLoopRunning);

      if (state.job && state.job.status === JOB_STATUS.RUNNING && !actuallyRunningJob) {
        state.job.status = JOB_STATUS.PAUSED;
        state.job.stopReason = 'Previous task paused — click Stop to start fresh.';
        state.job.updatedAt = Date.now();
        await DB.saveJob(state.job).catch(() => {});
        renderAll();
      }
      if (actuallyScanning) {
        state.isScanning = true;
        state.activeScanId = rt.runtime.activeScanId || null;
        el.scanProgressBar.hidden = false;
        el.scanProgressText.textContent = rt.runtime.scanMessage || 'Scanning…';
        renderAll(rt.runtime.scanCounts);
      } else {
        state.isScanning = false;
        state.activeScanId = null;
        el.scanProgressBar.hidden = true;
        el.postUrlInput.value = '';
        el.clearUrlBtn.hidden = true;
        renderControls();
      }
    } catch (_) { /* ignore */ }
  }

  init().catch((err) => showAlert(err && err.message ? err.message : 'Init error.'));
})();
