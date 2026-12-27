(function () {
  'use strict';

  if (globalThis.__FBEFM_CS_LOADED__) return;
  globalThis.__FBEFM_CS_LOADED__ = true;

  const { Constants, UrlUtils } = globalThis.FBEFM;
  const { CATEGORIES, REACTION_CATEGORIES, RESTRICTION_PATTERNS, MSG } = Constants;

  let cancelScanFlag = false;
  let finishPartialFlag = false;
  let activeSurface = null; // { type: 'reaction'|'share'|'comment', category?: string }

  // ---------------------------------------------------------------------------
  // Utility Helpers
  // ---------------------------------------------------------------------------
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function normalizeText(str) {
    return (str || '').replace(/\s+/g, ' ').trim();
  }

  function getElLabel(el) {
    if (!el) return '';
    return normalizeText(el.getAttribute('aria-label') || el.textContent || '');
  }

  function safeClick(el, opts) {
    if (!el) return false;
    const skipScroll = Boolean(opts && opts.skipScroll);
    try {
      if (!skipScroll) {
        const r = el.getBoundingClientRect();
        const inView = r.top >= 0 && r.bottom <= window.innerHeight && r.left >= 0 && r.right <= window.innerWidth;
        if (!inView) {
          el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
        }
      }
    } catch (_) {
      // ignore
    }

    const rect = el.getBoundingClientRect();
    const cx = rect.left + Math.max(1, rect.width / 2);
    const cy = rect.top + Math.max(1, rect.height / 2);
    const common = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: cx,
      clientY: cy,
      screenX: cx + (window.screenX || 0),
      screenY: cy + (window.screenY || 0),
      button: 0
    };

    try {
      if (typeof PointerEvent !== 'undefined') {
        el.dispatchEvent(new PointerEvent('pointerover', Object.assign({}, common, { buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true })));
        el.dispatchEvent(new PointerEvent('pointerenter', Object.assign({}, common, { bubbles: false, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true })));
      }
      el.dispatchEvent(new MouseEvent('mouseover', Object.assign({}, common, { buttons: 0 })));
      el.dispatchEvent(new MouseEvent('mouseenter', Object.assign({}, common, { bubbles: false, buttons: 0 })));

      if (typeof PointerEvent !== 'undefined') {
        el.dispatchEvent(new PointerEvent('pointerdown', Object.assign({}, common, { buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true })));
      }
      el.dispatchEvent(new MouseEvent('mousedown', Object.assign({}, common, { buttons: 1 })));
      if (typeof el.focus === 'function') {
        try { el.focus({ preventScroll: true }); } catch (_) { el.focus(); }
      }
      if (typeof PointerEvent !== 'undefined') {
        el.dispatchEvent(new PointerEvent('pointerup', Object.assign({}, common, { buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true })));
      }
      el.dispatchEvent(new MouseEvent('mouseup', Object.assign({}, common, { buttons: 0 })));
      el.click();
      return true;
    } catch (_) {
      try {
        el.click();
        return true;
      } catch (__) {
        return false;
      }
    }
  }

  function pressEscape() {
    try {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));
      document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));
    } catch (_) {
      // ignore
    }
  }

  function triggerHover(el) {
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const opts = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: rect.left + Math.min(rect.width / 2, 20),
      clientY: rect.top + Math.min(rect.height / 2, 10)
    };
    try {
      el.dispatchEvent(new PointerEvent('pointerenter', opts));
      el.dispatchEvent(new PointerEvent('pointerover', opts));
      el.dispatchEvent(new MouseEvent('mouseenter', opts));
      el.dispatchEvent(new MouseEvent('mouseover', opts));
      el.dispatchEvent(new FocusEvent('focus', { bubbles: true }));
    } catch (_) {
      // ignore
    }
  }

  function clearHover(el) {
    if (!el) return;
    const opts = { bubbles: true, cancelable: true, view: window };
    try {
      el.dispatchEvent(new MouseEvent('mouseout', opts));
      el.dispatchEvent(new MouseEvent('mouseleave', opts));
      el.dispatchEvent(new PointerEvent('pointerout', opts));
      el.dispatchEvent(new PointerEvent('pointerleave', opts));
      el.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
    } catch (_) {
      // ignore
    }
  }

  function emitScanProgress(scanId, phase, message, counts, extra) {
    try {
      chrome.runtime.sendMessage({
        type: MSG.SCAN_PROGRESS,
        scanId,
        phase,
        message,
        counts: counts || null,
        extra: extra || null
      }).catch(() => {});
    } catch (_) {
      // ignore
    }
  }

  // ---------------------------------------------------------------------------
  // Self Identity & Health / Restriction Detection
  // ---------------------------------------------------------------------------
  function detectSelfIdentity() {
    const ids = new Set();
    try {
      const m = document.cookie.match(/(?:^|;\s*)c_user=(\d+)/);
      if (m && m[1]) ids.add(`id:${m[1]}`);
    } catch (_) {
      // HttpOnly or blocked cookie
    }

    const navSelectors = [
      'a[aria-label="Your profile" i]',
      'div[role="navigation"] a[href*="/profile.php"]',
      'div[role="banner"] a[href*="/me"]',
      'div[data-pagelet="LeftRail"] a[href*="/profile.php"]'
    ];
    for (const sel of navSelectors) {
      const els = document.querySelectorAll(sel);
      for (const el of els) {
        const href = el.getAttribute('href');
        const c = cachedCanonicalize(href);
        if (c.isValidUser) {
          ids.add(c.canonicalId);
        }
      }
    }
    return ids;
  }

  function snapshotAlertTexts() {
    const set = new Set();
    const nodes = document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="alert"], [aria-live="assertive"], [aria-live="polite"]');
    for (const n of nodes) {
      if (!isVisible(n)) continue;
      const t = normalizeText(n.textContent || '');
      if (t) set.add(t.slice(0, 260));
    }
    return set;
  }

  function matchRestrictionText(text) {
    if (!text) return null;
    for (const pat of RESTRICTION_PATTERNS) {
      const m = text.match(pat.regex);
      if (m) {
        return {
          code: pat.code,
          label: pat.label,
          snippet: text.slice(0, 220)
        };
      }
    }
    return null;
  }

  function checkCaptchaPresent() {
    const iframes = document.querySelectorAll('iframe[src*="captcha" i], iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="arkose" i], iframe[src*="challenge" i]');
    for (const f of iframes) {
      if (isVisible(f)) {
        return {
          code: 'captcha',
          label: 'CAPTCHA / verification challenge detected',
          snippet: 'Facebook displayed a security verification challenge. Stopping immediately.'
        };
      }
    }
    return null;
  }

  function checkRestrictionSignals(baselineSnapshots) {
    if (UrlUtils.isRestrictedUrl(location.href)) {
      return {
        restricted: true,
        code: /login/i.test(location.pathname) ? 'login_required' : 'checkpoint',
        label: /login/i.test(location.pathname)
          ? 'Redirected to Facebook login page'
          : 'Facebook checkpoint / security restriction detected',
        snippet: `Current page URL changed to ${location.pathname}`
      };
    }

    const captcha = checkCaptchaPresent();
    if (captcha) {
      return Object.assign({ restricted: true }, captcha);
    }

    // Check login inputs visible on full page
    const emailInput = document.querySelector('input[name="email"]');
    const passInput = document.querySelector('input[name="pass"]');
    if (emailInput && passInput && isVisible(emailInput) && isVisible(passInput)) {
      return {
        restricted: true,
        code: 'login_required',
        label: 'Not logged into Facebook',
        snippet: 'Facebook login form is displayed. Please sign in and retry.'
      };
    }

    // Check dialogs, alertdialogs, and live toast regions
    const nodes = document.querySelectorAll('[role="alertdialog"], [role="alert"], [aria-live="assertive"], [aria-live="polite"], [role="dialog"]');
    for (const n of nodes) {
      if (!isVisible(n)) continue;
      // Ignore the normal reaction/shares list dialog if it contains lots of user links
      const role = n.getAttribute('role');
      const rawText = normalizeText(n.textContent || '');
      if (!rawText || rawText.length < 10) continue;

      if (role === 'dialog') {
        const label = (n.getAttribute('aria-label') || '').toLowerCase();
        const hasTablist = Boolean(n.querySelector('[role="tablist"]'));
        const userLinks = n.querySelectorAll('a[href*="/profile.php"], a[href*="/user/"]').length;
        // Skip normal reaction/shares list dialogs AND post viewer modals (with comment textbox)
        if (n.querySelector('[contenteditable="true"][role="textbox"], [aria-label*="Write a comment" i]')) continue;
        if ((hasTablist || /reaction|people who shared|who reacted/i.test(label)) && userLinks >= 1) continue;
        if (userLinks >= 3 && rawText.length > 400) continue;
      }

      const key = rawText.slice(0, 260);
      if (baselineSnapshots && baselineSnapshots.has(key)) continue;

      const hit = matchRestrictionText(rawText);
      if (hit) {
        return Object.assign({ restricted: true }, hit);
      }
    }

    return { restricted: false };
  }

  function checkPageHealth() {
    const restriction = checkRestrictionSignals(null);
    if (restriction.restricted) {
      return { ok: false, errorType: 'restriction', restriction };
    }

    const mainText = normalizeText((document.querySelector('[role="main"]') || document.body).textContent || '').slice(0, 1200);
    if (/this content isn(?:'|’)t available right now|this page isn(?:'|’)t available|content not found/i.test(mainText)) {
      return {
        ok: false,
        errorType: 'unavailable',
        message: 'Facebook reports this post is unavailable, deleted, or restricted by privacy settings.'
      };
    }

    return { ok: true, url: location.href, title: document.title };
  }

  // ---------------------------------------------------------------------------
  // Post & Dialog Surface Finders
  // ---------------------------------------------------------------------------
  function isReactionListDialog(d) {
    if (!d || !isVisible(d)) return false;
    // A real post viewer modal has a comment box or reaction summary trigger; a reaction list dialog never does!
    if (d.querySelector('[contenteditable="true"][role="textbox"], [aria-label*="See who reacted" i], [aria-label*="Write a comment" i]')) {
      return false;
    }
    const label = (d.getAttribute('aria-label') || '').toLowerCase();
    if (/people who reacted|reactions?$/i.test(label.trim())) return true;
    const tablist = d.querySelector('[role="tablist"]');
    if (tablist) {
      const tabs = tablist.querySelectorAll('[role="tab"]');
      for (let i = 0; i < tabs.length; i++) {
        const det = detectReactionFromTab(tabs[i]);
        if (det) return true;
      }
    }
    return false;
  }

  function isShareListDialog(d) {
    if (!d || !isVisible(d)) return false;
    // Check the dialog's own aria-label and heading FIRST — Facebook's "People who shared this"
    // dialog embeds shared post previews that contain their OWN "See who reacted to this" buttons!
    const label = (d.getAttribute('aria-label') || '').toLowerCase();
    if (/people who shared|shared this|who shared/i.test(label)) return true;
    const headings = d.querySelectorAll('h1, h2, h3, [role="heading"]');
    for (let i = 0; i < headings.length; i++) {
      const hTxt = normalizeText(headings[i].textContent || '');
      if (/^(?:people who shared|shared this|who shared|\d[\d.,kmb]*\s+shares?)/i.test(hTxt)) return true;
    }
    return false;
  }

  function getPostContainer() {
    // 1. If a post modal / photo / reel viewer dialog is open (NOT a reactions/shares list dialog)
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(isVisible);
    for (let i = dialogs.length - 1; i >= 0; i--) {
      const d = dialogs[i];
      if (isReactionListDialog(d) || isShareListDialog(d)) continue;
      if (d.querySelector('[aria-label*="See who reacted" i], [aria-label*="Write a comment" i], [aria-label*="Like" i][role="button"]')) {
        return d;
      }
    }

    // 2. If on a feed/timeline/group page with multiple top-level posts, pick the post MOST visible in the viewport!
    const main = document.querySelector('[role="main"]') || document.body;
    const articles = Array.from(main.querySelectorAll('div[role="article"]')).filter((a) => {
      if (!isVisible(a)) return false;
      const aria = (a.getAttribute('aria-label') || '').toLowerCase();
      if (/\b(comment|reply)\b/.test(aria)) return false;
      // Ignore nested articles inside another post article
      if (a.parentElement && a.parentElement.closest('div[role="article"]')) return false;
      return true;
    });

    if (articles.length > 1) {
      let best = null;
      let bestVisibleHeight = 0;
      const vh = window.innerHeight || document.documentElement.clientHeight || 800;
      for (const art of articles) {
        const r = art.getBoundingClientRect();
        const visibleTop = Math.max(0, r.top);
        const visibleBottom = Math.min(vh, r.bottom);
        const overlap = Math.max(0, visibleBottom - visibleTop);
        if (overlap > bestVisibleHeight) {
          bestVisibleHeight = overlap;
          best = art;
        }
      }
      if (best && bestVisibleHeight > 80) {
        return best;
      }
    }

    if (main) return main;
    return document.body;
  }

  function getOpenListDialog(kind) {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(isVisible);
    for (let i = dialogs.length - 1; i >= 0; i--) {
      const d = dialogs[i];
      if (kind === 'reaction' && isReactionListDialog(d)) return d;
      if (kind === 'share' && isShareListDialog(d)) return d;
    }
    return null;
  }

  function closeOpenDialogs(limit = 3) {
    for (let i = 0; i < limit; i++) {
      const d = getOpenListDialog('reaction') || getOpenListDialog('share');
      if (!d) break;
      const closeBtn = d.querySelector('div[role="button"][aria-label="Close" i], button[aria-label="Close" i], [aria-label="Close dialog" i]');
      if (closeBtn && isVisible(closeBtn)) {
        safeClick(closeBtn);
      } else {
        pressEscape();
      }
    }
    activeSurface = null;
  }

  async function waitForDialog(kind, timeoutMs = 6000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const restriction = checkRestrictionSignals(null);
      if (restriction.restricted) return { restriction };
      const d = getOpenListDialog(kind);
      if (d) return { dialog: d };
      await sleep(180);
    }
    return { dialog: null };
  }

  async function closeDialogsAndWait() {
    for (let attempt = 0; attempt < 3; attempt++) {
      const d = getOpenListDialog('reaction') || getOpenListDialog('share');
      if (!d) break;
      // Double-safety: never close the main post modal!
      if (d.querySelector('[contenteditable="true"][role="textbox"], [aria-label*="See who reacted" i]')) break;
      const closeBtn = d.querySelector('div[role="button"][aria-label="Close" i], button[aria-label="Close" i], [aria-label="Close dialog" i]');
      if (closeBtn && isVisible(closeBtn)) {
        safeClick(closeBtn);
      } else {
        pressEscape();
      }
      await sleep(260);
    }
    activeSurface = null;
  }

  function getScrollableContainer(dialog, excludeSet) {
    if (!dialog) return null;
    const allEls = dialog.querySelectorAll('div, ul, section');
    let bestOverflow = null;
    let bestScore = -1;
    let fallbackOverflow = null;
    let fallbackLinks = -1;

    for (let i = 0; i < allEls.length; i++) {
      const el = allEls[i];
      if (excludeSet && excludeSet.has(el)) continue;
      if (el.clientHeight < 60 && el.scrollHeight < 80) continue;
      const canScrollNow = el.scrollHeight > el.clientHeight + 8;
      if (!canScrollNow && el.getElementsByTagName('a').length < 2) continue;

      const st = window.getComputedStyle(el);
      const oy = st.overflowY;
      if (oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') continue;

      const linkCount = el.getElementsByTagName('a').length;
      if (canScrollNow) {
        const score = (linkCount > 0 ? 1000000 : 0) + linkCount * 100 + (el.scrollHeight - el.clientHeight);
        if (score > bestScore) {
          bestScore = score;
          bestOverflow = el;
        }
      } else if (linkCount > fallbackLinks) {
        fallbackLinks = linkCount;
        fallbackOverflow = el;
      }
    }

    if (bestOverflow) return bestOverflow;
    if (fallbackOverflow) return fallbackOverflow;
    if ((!excludeSet || !excludeSet.has(dialog)) && dialog.scrollHeight > dialog.clientHeight + 12) return dialog;
    return null;
  }

  function triggerScrollBottom(dialog, scroller) {
    // 1. Scroll container directly to bottom
    if (scroller && scroller.isConnected) {
      scroller.scrollTop = scroller.scrollHeight;
      scroller.dispatchEvent(new Event('scroll', { bubbles: false }));
      try {
        scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 900, bubbles: true, cancelable: true }));
      } catch (_) {
        // ignore
      }
      // Also scroll a nested/parent scrollable wrapper if Facebook doubled them up
      const p = scroller.parentElement;
      if (p && dialog && dialog.contains(p) && p.scrollHeight > p.clientHeight + 12) {
        p.scrollTop = p.scrollHeight;
        p.dispatchEvent(new Event('scroll', { bubbles: false }));
      }
    }
    // 2. Also scroll sentinel / progressbar / last user row into view to fire IntersectionObserver!
    const spinner = dialog.querySelector('[role="progressbar"], [aria-busy="true"]');
    if (spinner && spinner.isConnected) {
      try { spinner.scrollIntoView({ behavior: 'instant', block: 'end' }); } catch (_) { /* ignore */ }
      return;
    }
    const links = dialog.getElementsByTagName('a');
    if (links.length > 0) {
      try { links[links.length - 1].scrollIntoView({ behavior: 'instant', block: 'end' }); } catch (_) { /* ignore */ }
    }
  }

  function hasLoadingIndicator(container) {
    if (!container) return false;
    const indicators = container.querySelectorAll('[role="progressbar"], [aria-busy="true"], [aria-label*="loading" i]');
    for (let i = 0; i < indicators.length; i++) {
      const el = indicators[i];
      if (el.offsetParent !== null || el.getBoundingClientRect().height > 0) return true;
    }
    return false;
  }

  function parseCompactCount(raw) {
    if (!raw) return 0;
    const txt = String(raw).replace(/,/g, '');
    const m = txt.match(/(\d+(?:\.\d+)?)\s*([kmb])?\b/i);
    if (!m) return 0;
    let num = parseFloat(m[1]);
    if (!isFinite(num)) return 0;
    const suffix = (m[2] || '').toLowerCase();
    if (suffix === 'k') num *= 1000;
    else if (suffix === 'm') num *= 1000000;
    else if (suffix === 'b') num *= 1000000000;
    return Math.round(num);
  }

  function waitForDialogUpdate(dialog, scroller, prevScrollHeight, prevLinkCount, baseTimeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let maxTimer = null;
      let observer = null;

      const done = (grew) => {
        if (settled) return;
        settled = true;
        if (observer) observer.disconnect();
        if (timer) clearTimeout(timer);
        if (maxTimer) clearTimeout(maxTimer);
        resolve(grew);
      };

      const checkGrowth = () => {
        const curH = scroller ? scroller.scrollHeight : 0;
        const curLinks = dialog ? dialog.getElementsByTagName('a').length : 0;
        if (curH > prevScrollHeight + 20 || curLinks > prevLinkCount) {
          // Brief micro-settle so React finishes mounting the batch (60ms for maximum speed)
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => done(true), 60);
          return true;
        }
        return false;
      };

      observer = new MutationObserver(() => {
        if (cancelScanFlag || finishPartialFlag) {
          done(false);
          return;
        }
        checkGrowth();
      });

      if (dialog) {
        observer.observe(dialog, { childList: true, subtree: true });
      }

      // Check immediately in case rows arrived synchronously
      if (!checkGrowth()) {
        timer = setTimeout(() => {
          // If Facebook is still showing a loading spinner, wait longer before concluding!
          if (hasLoadingIndicator(dialog)) {
            maxTimer = setTimeout(() => done(false), 3200);
          } else {
            done(false);
          }
        }, baseTimeoutMs);
      }

      // Hard safety ceiling so we never hang
      maxTimer = maxTimer || setTimeout(() => done(false), baseTimeoutMs + 3400);
    });
  }

  function isInsideCommentArticle(el) {
    const art = el && el.closest ? el.closest('div[role="article"]') : null;
    if (!art) return false;
    const aria = (art.getAttribute('aria-label') || '').toLowerCase();
    return /\b(comment|reply)\b/.test(aria);
  }

  function getNestingDepth(el, tagSelector) {
    let depth = 0;
    let cur = el && el.parentElement;
    while (cur) {
      if (cur.matches && cur.matches(tagSelector)) depth++;
      cur = cur.parentElement;
    }
    return depth;
  }

  function findReactionsTrigger(postEl) {
    if (!postEl) return null;

    const candidates = new Map(); // element -> { score, count, label }

    const addCandidate = (el, baseBonus) => {
      if (!el || !isVisible(el) || isInsideCommentArticle(el)) return;
      const target = el.getAttribute('role') === 'button' ? el : (el.querySelector('[role="button"]') || el);
      if (!target || !isVisible(target) || isInsideCommentArticle(target)) return;

      const aria = normalizeText(target.getAttribute('aria-label') || '');
      const txt = normalizeText(target.textContent || '');
      // SAFETY: NEVER click the post's own Like/React/Comment/Share action button!
      if (/^(?:like|love|care|haha|wow|sad|angry|unlike|remove like|remove reaction|react|comment|share|send)$/i.test(aria)) return;
      if (/^(?:like|comment|share|send)$/i.test(txt)) return;

      const parentTxt = normalizeText((target.parentElement && target.parentElement.textContent) || '').slice(0, 120);
      const count = Math.max(parseCompactCount(aria), parseCompactCount(txt), parseCompactCount(parentTxt));
      const articleDepth = getNestingDepth(target, 'div[role="article"]');
      // Light penalty for nested articles so a 10K+ quoted/shared post still beats a tiny outer wrapper!
      const depthPenalty = Math.max(0, articleDepth - 1) * 100;
      const score = count + baseBonus - depthPenalty;
      const prev = candidates.get(target);
      if (!prev || score > prev.score) {
        candidates.set(target, { score, count, label: aria || txt });
      }
    };

    // 1. Explicit "See who reacted to this" toolbar or button
    const ariaHits = postEl.querySelectorAll('[aria-label*="See who reacted" i], [aria-label*="reactions" i][role="button"]');
    for (const el of ariaHits) addCandidate(el, 200);

    // 2. Reaction summary chips with aria-label like "Like: 10K people", "Love: 3.3K people"
    const buttons = postEl.querySelectorAll('div[role="button"], span[role="button"]');
    for (const btn of buttons) {
      const aria = btn.getAttribute('aria-label') || '';
      const txt = normalizeText(btn.textContent || '');
      if (/^(?:like|love|care|haha|wow|sad|angry)\s*:\s*[\d.,kmb]+/i.test(aria.trim())) {
        addCandidate(btn, 180);
      } else if (/\byou and [\d.,kmb]+ others?\b/i.test(txt)) {
        addCandidate(btn, 150);
      } else if (/^\d[\d.,]*\s*[kmb]?$/i.test(txt)) {
        const parent = btn.parentElement;
        if (parent && parent.querySelector('img[height="18"], img[width="18"], img[src*="emoji"], svg[height="18"], svg[width="18"]')) {
          addCandidate(btn, 100);
        }
      } else if (/^[a-zA-Z\s.,]+\band\s+[\d.,kmb]+\s+others?$/i.test(txt)) {
        if (!/comment|share|send|like this|react to/i.test(aria)) {
          addCandidate(btn, 80);
        }
      }
    }

    // 3. Toolbar containing reaction summary
    const toolbars = postEl.querySelectorAll('[role="toolbar"]');
    for (const tb of toolbars) {
      const tbAria = (tb.getAttribute('aria-label') || '').toLowerCase();
      if (tbAria.includes('react')) addCandidate(tb, 160);
    }

    let best = null;
    let bestInfo = null;
    for (const [el, info] of candidates.entries()) {
      if (!bestInfo || info.score > bestInfo.score) {
        best = el;
        bestInfo = info;
      }
    }

    if (best) {
      console.info('[FBEFM trigger]', { chosen: bestInfo.label, count: bestInfo.count, candidates: candidates.size });
    }
    return best;
  }

  function findSharesTrigger(postEl) {
    const scope = postEl || document;
    const searchRoots = scope !== document ? [scope, document] : [document];

    for (const root of searchRoots) {
      let best = null;
      let bestCount = -1;
      const els = root.querySelectorAll('[role="button"], a[role="button"], a[href*="/shares/"]');
      for (const el of els) {
        if (!isVisible(el) || isInsideCommentArticle(el)) continue;
        const txt = normalizeText(el.textContent || '');
        const aria = normalizeText(el.getAttribute('aria-label') || '');
        // Never click the bare "Share" action button itself
        if (/^share$/i.test(txt) && (!aria || /^share$/i.test(aria) || /send this to friends/i.test(aria))) continue;
        const matches = /^\d[\d.,]*\s*[kmb]?\s+shares?$/i.test(txt) ||
          /\b\d[\d.,]*\s*[kmb]?\s+shares?\b/i.test(aria) ||
          /see who shared|people who shared/i.test(aria);
        if (!matches) continue;
        const c = Math.max(parseCompactCount(txt), parseCompactCount(aria));
        if (c > bestCount) {
          bestCount = c;
          best = el;
        }
      }
      if (best) return best;
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Action Button & Row Classification
  // ---------------------------------------------------------------------------
  function classifyButtonText(rawLabel) {
    const t = normalizeText(rawLabel || '').toLowerCase();
    if (!t) return null;
    if (/\bcancel(?: friend)? request\b|\brequest sent\b|\bfriend request sent\b|\bremove(?: friend)? request\b|\brequested\b/.test(t)) {
      return 'request_pending';
    }
    if (/\badd friend\b|\badd as friend\b|\bsend friend request\b/.test(t)) {
      return 'add_friend';
    }
    if (/^friends$|\bunfriend\b|\byou(?:'|’)re friends\b|\balready friends\b/.test(t)) {
      return 'already_friend';
    }
    if (/\bconfirm(?: friend request)?\b|\brespond to friend request\b|\baccept friend\b/.test(t)) {
      return 'incoming_request';
    }
    if (/^follow(?:ing)?$/.test(t) || (/\bfollow\b/.test(t) && !/\badd friend\b/.test(t))) {
      return 'follow_only';
    }
    if (/^message$/.test(t)) {
      return 'message_only';
    }
    return null;
  }

  function isRenderedBox(el, allowFading) {
    if (!el || !el.getBoundingClientRect) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (!allowFading && Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function findRowActionInfo(rowEl, allowFading, fastScan) {
    if (!rowEl) return { state: 'unknown', button: null, rawLabel: '' };
    const buttons = rowEl.querySelectorAll('[role="button"], button');
    let foundAdd = null;
    let foundPending = null;
    let foundFriends = null;
    let foundIncoming = null;
    let foundFollow = null;
    let foundMessage = null;

    for (let i = 0; i < buttons.length; i++) {
      const btn = buttons[i];
      if (fastScan) {
        if (btn.offsetParent === null && btn.getClientRects().length === 0) continue;
      } else {
        if (!isRenderedBox(btn, allowFading)) continue;
      }
      if (btn.getAttribute('aria-hidden') === 'true') continue;

      const aria = normalizeText(btn.getAttribute('aria-label') || '');
      const txt = normalizeText(btn.textContent || '');
      const cAria = classifyButtonText(aria);
      const cTxt = classifyButtonText(txt);
      const cls = cAria || cTxt;
      if (!cls) continue;

      const clickable = btn.closest('[role="button"], button') || btn;
      const info = { button: clickable, rawLabel: aria || txt };
      if (cls === 'request_pending') foundPending = foundPending || info;
      else if (cls === 'add_friend') foundAdd = foundAdd || info;
      else if (cls === 'already_friend') foundFriends = foundFriends || info;
      else if (cls === 'incoming_request') foundIncoming = foundIncoming || info;
      else if (cls === 'follow_only') foundFollow = foundFollow || info;
      else if (cls === 'message_only') foundMessage = foundMessage || info;
    }

    // Priority matters: pending/friends/incoming override stale states
    if (foundPending) return Object.assign({ state: 'request_pending' }, foundPending);
    if (foundIncoming) return Object.assign({ state: 'incoming_request' }, foundIncoming);
    if (foundFriends) return Object.assign({ state: 'already_friend' }, foundFriends);
    if (foundAdd) return Object.assign({ state: 'add_friend' }, foundAdd);
    if (foundFollow) return Object.assign({ state: 'follow_only' }, foundFollow);
    if (foundMessage) return Object.assign({ state: 'message_only' }, foundMessage);
    return { state: 'unknown', button: null, rawLabel: '' };
  }

  // Fast O(1) cache to eliminate hundreds of redundant `new URL()` calls per row
  const _canonCache = new Map();
  function cachedCanonicalize(href) {
    if (!href) return { isValidUser: false, rejectReason: 'invalid_url', rawUrl: '' };
    let hit = _canonCache.get(href);
    if (hit !== undefined) return hit;
    hit = UrlUtils.canonicalizeProfileUrl(href, location.origin);
    if (_canonCache.size < 10000) _canonCache.set(href, hit);
    return hit;
  }

  function findListRowForLink(linkEl, boundaryEl) {
    let curr = linkEl;
    let best = linkEl.parentElement;
    let bestWithAction = null;

    // Fast walk up (max 16 levels): stop immediately if parent contains >1 distinct user ID
    for (let depth = 0; depth < 16 && curr && curr !== boundaryEl; depth++) {
      const parent = curr.parentElement;
      if (!parent || parent === boundaryEl) break;

      const links = parent.getElementsByTagName('a');
      let firstId = null;
      let multiUser = false;
      for (let i = 0; i < links.length; i++) {
        const h = links[i].getAttribute('href');
        if (!h || h === '#') continue;
        const c = cachedCanonicalize(h);
        if (!c.isValidUser) continue;
        if (!firstId) {
          firstId = c.canonicalId;
        } else if (c.canonicalId !== firstId) {
          multiUser = true;
          break;
        }
      }
      if (multiUser) break;

      if (!bestWithAction) {
        const btns = parent.querySelectorAll('[role="button"], button');
        for (let b = 0; b < btns.length; b++) {
          const cls = classifyButtonText(btns[b].getAttribute('aria-label') || btns[b].textContent || '');
          if (cls) {
            bestWithAction = parent;
            break;
          }
        }
      }

      best = parent;
      curr = parent;
      if (bestWithAction) break;
    }
    return bestWithAction || best;
  }

  function findActionButtonByNameInDialog(dialog, userName, expectedState) {
    if (!dialog || !userName) return null;
    const targetLower = normalizeText(userName).toLowerCase();
    if (targetLower.length < 2) return null;
    const btns = dialog.querySelectorAll('div[role="button"], button, a[role="button"]');
    for (let i = 0; i < btns.length; i++) {
      const btn = btns[i];
      if (!isVisible(btn)) continue;
      const aria = normalizeText(btn.getAttribute('aria-label') || '');
      const txt = normalizeText(btn.textContent || '');
      const cls = classifyButtonText(aria) || classifyButtonText(txt);
      if (expectedState && cls !== expectedState) continue;
      if (!cls) continue;
      if (aria && aria.toLowerCase().includes(targetLower)) {
        return { state: cls, button: btn, rawLabel: aria || txt };
      }
    }
    return null;
  }

  function extractAvatarFromRow(rowEl) {
    if (!rowEl) return '';
    // SVG image (Facebook Comet commonly renders avatars inside <svg><image xlink:href="..."></image></svg>)
    const svgImg = rowEl.querySelector('svg image');
    if (svgImg) {
      const href = svgImg.getAttribute('xlink:href') || svgImg.getAttribute('href') || '';
      if (href && /^https?:\/\//i.test(href)) return href;
    }
    const imgs = rowEl.getElementsByTagName('img');
    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i];
      const src = img.getAttribute('src') || '';
      if (!/^https?:\/\//i.test(src)) continue;
      const wAttr = parseInt(img.getAttribute('width') || '0', 10);
      if (wAttr >= 24 || img.naturalWidth >= 24 || img.width >= 24) return src;
    }
    return '';
  }

  function detectReactionFromTab(tabEl) {
    if (!tabEl) return null;
    const candidates = [
      tabEl.getAttribute('aria-label') || '',
      tabEl.textContent || ''
    ];
    for (const img of tabEl.querySelectorAll('img[alt]')) {
      candidates.push(img.getAttribute('alt') || '');
    }
    for (const title of tabEl.querySelectorAll('svg title')) {
      candidates.push(title.textContent || '');
    }
    for (const raw of candidates) {
      const txt = normalizeText(raw).toLowerCase();
      if (!txt) continue;
      if (/\ball\b/.test(txt) && !/\b(like|love|care|haha|wow|sad|angry)\b/.test(txt)) return 'all';
      for (const cat of REACTION_CATEGORIES) {
        if (new RegExp(`\\b${cat}\\b`, 'i').test(txt)) return cat;
      }
    }

    // Fallback: inspect known reaction emoji image alt/src patterns if any
    const imgs = tabEl.querySelectorAll('img[src]');
    for (const img of imgs) {
      const alt = (img.getAttribute('alt') || '').trim();
      const mapEmoji = { '👍': 'like', '❤️': 'love', '❤': 'love', '🤗': 'care', '😆': 'haha', '😂': 'haha', '😮': 'wow', '😢': 'sad', '😡': 'angry', '😠': 'angry' };
      if (mapEmoji[alt]) return mapEmoji[alt];
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // High-Speed Extraction from Reaction / Share Dialogs (O(1) href skip,
  // virtualization-safe, minimal layout reflows)
  // ---------------------------------------------------------------------------
  function extractUsersFromDialog(dialog, category, surface, selfIds, seenKeys, seenHrefs) {
    const found = [];
    if (!dialog) return found;

    const tablist = dialog.querySelector('[role="tablist"]');
    const links = dialog.querySelectorAll('a[href]');
    const localRows = new Set();

    for (let i = 0; i < links.length; i++) {
      const a = links[i];
      if (tablist && tablist.contains(a)) continue;

      const href = a.getAttribute('href') || '';
      if (!href || href === '#') continue;

      // Fast O(1) skip for links already inspected on previous scroll rounds!
      // (Avoids getComputedStyle / getBoundingClientRect / canonicalize reflows!)
      const rawName = normalizeText(a.textContent || a.getAttribute('aria-label') || '');
      const hrefSig = `${href}::${rawName}`;
      if (seenHrefs && seenHrefs.has(hrefSig)) continue;

      // Cheap visibility guard without forcing getComputedStyle on every node
      if (a.offsetParent === null && a.getClientRects().length === 0) continue;

      if (seenHrefs) seenHrefs.add(hrefSig);

      const row = findListRowForLink(a, dialog);
      if (row && localRows.has(row)) continue;

      let chosenName = rawName;
      if (!chosenName && row) {
        const siblingLinks = row.querySelectorAll('a[href]');
        for (let j = 0; j < siblingLinks.length; j++) {
          const rt = normalizeText(siblingLinks[j].textContent || '');
          if (rt && rt.length >= 2) {
            chosenName = rt;
            break;
          }
        }
      }

      const cleanName = UrlUtils.cleanDisplayName(chosenName);
      const canon = cachedCanonicalize(href);

      if (!canon.isValidUser) {
        if (!cleanName || cleanName.length < 2 || /^(see all|more|close|learn more|cancel|ok)$/i.test(cleanName)) {
          continue;
        }
        const synthKey = `invalid:${category}:${cleanName.toLowerCase()}`;
        if (seenKeys.has(synthKey)) continue;
        seenKeys.add(synthKey);
        if (row) localRows.add(row);
        found.push({
          category,
          surface,
          name: cleanName,
          canonicalId: `unid:${category}:${Math.random().toString(36).slice(2, 9)}`,
          profileUrl: '',
          avatarUrl: extractAvatarFromRow(row),
          validUser: false,
          unidentified: true,
          actionState: 'unknown',
          reasonCode: canon.rejectReason || 'invalid_url',
          snippet: ''
        });
        continue;
      }

      if (UrlUtils.isUnidentifiedName(cleanName)) {
        const synthKey = `anon:${category}:${canon.canonicalId}`;
        if (seenKeys.has(synthKey)) continue;
        seenKeys.add(synthKey);
        if (row) localRows.add(row);
        found.push({
          category,
          surface,
          name: cleanName || 'Unidentified user',
          canonicalId: canon.canonicalId,
          profileUrl: canon.profileUrl,
          avatarUrl: extractAvatarFromRow(row),
          validUser: false,
          unidentified: true,
          actionState: 'unknown',
          reasonCode: 'anonymous',
          snippet: ''
        });
        continue;
      }

      const dedupKey = `${category}::${canon.canonicalId}`;
      // On virtualized or scrolled lists, skip exact already-collected canonical user
      // instead of fabricating duplicate counts when React re-renders the same user.
      if (seenKeys.has(dedupKey)) {
        if (row) localRows.add(row);
        continue;
      }
      seenKeys.add(dedupKey);
      if (row) localRows.add(row);

      const actionInfo = findRowActionInfo(row, false, true);
      const isSelf = selfIds && selfIds.has(canon.canonicalId);

      let snippet = '';
      if (row) {
        const rowTxt = normalizeText(row.textContent || '');
        const mut = rowTxt.match(/\b\d+\s+mutual friends?\b/i);
        if (mut) snippet = mut[0];
      }

      found.push({
        category,
        surface,
        name: cleanName,
        canonicalId: canon.canonicalId,
        profileUrl: canon.profileUrl,
        avatarUrl: extractAvatarFromRow(row),
        validUser: true,
        unidentified: false,
        isDuplicateInCategory: false,
        isSelf,
        actionState: actionInfo.state,
        actionLabel: actionInfo.rawLabel,
        snippet
      });
    }

    return found;
  }

  async function scrollAndCollectDialog(dialog, category, surface, selfIds, maxRounds, scanId, counts, targetCount, warnings) {
    const seenKeys = new Set();
    const seenHrefs = new Set();
    const allItems = [];
    let validCount = 0;
    let stopReason = 'done';

    // Wait for initial batch (fast 100ms polling, breaks immediately once rows appear!)
    for (let w = 0; w < 20; w++) {
      if (cancelScanFlag || finishPartialFlag) break;
      const linkCount = dialog.getElementsByTagName('a').length;
      const loading = hasLoadingIndicator(dialog);
      if (linkCount >= 4 && !loading) break;
      if (w >= 8 && linkCount > 0 && !loading) break;
      await sleep(100);
    }

    const initial = extractUsersFromDialog(dialog, category, surface, selfIds, seenKeys, seenHrefs);
    for (const item of initial) {
      allItems.push(item);
      if (item.validUser) validCount++;
    }
    if (counts) counts[category] = validCount;

    // Wait up to 2.5s more if no scrollable container exists yet (Facebook may still be hydrating rows)
    let scroller = getScrollableContainer(dialog);
    if (!scroller) {
      for (let w = 0; w < 10 && !scroller; w++) {
        if (cancelScanFlag || finishPartialFlag) break;
        await sleep(250);
        scroller = getScrollableContainer(dialog);
      }
    }

    let idleRounds = 0;
    let spinnerStuck = 0;
    let lastProgressTs = Date.now();
    let lastEmitTs = 0;
    let roundsRun = 0;
    const effectiveMaxRounds = Math.max(10, Number(maxRounds) || 250);
    const maxIdleAllowed = targetCount && validCount < targetCount * 0.85 ? 5 : 4;

    const emitNow = (force) => {
      const now = Date.now();
      if (!force && now - lastEmitTs < 300) return;
      lastEmitTs = now;
      const targetTxt = targetCount ? ` / ~${targetCount.toLocaleString()}` : '';
      emitScanProgress(
        scanId,
        `scan_${category}`,
        `Scanning ${category.toUpperCase()}: ${validCount.toLocaleString()}${targetTxt} loaded (round ${roundsRun})…`,
        counts
      );
    };

    emitNow(true);

    if (!scroller) {
      stopReason = 'no_scroller';
      // Still try one sentinel scroll-into-view in case the dialog scrolls externally
      triggerScrollBottom(dialog, null);
      await sleep(900);
      const retryBatch = extractUsersFromDialog(dialog, category, surface, selfIds, seenKeys, seenHrefs);
      for (const item of retryBatch) {
        allItems.push(item);
        if (item.validUser) validCount++;
      }
      if (counts) counts[category] = validCount;
      scroller = getScrollableContainer(dialog);
    }

    for (let round = 0; round < effectiveMaxRounds; round++) {
      if (cancelScanFlag) { stopReason = 'cancelled'; break; }
      if (finishPartialFlag) { stopReason = 'partial_stop'; break; }
      roundsRun = round + 1;

      if (round % 6 === 0) {
        const restriction = checkRestrictionSignals(null);
        if (restriction.restricted) {
          throw Object.assign(new Error(restriction.label), { restriction });
        }
      }

      if (!scroller || !scroller.isConnected) {
        scroller = getScrollableContainer(dialog);
      }

      const prevScrollHeight = scroller ? scroller.scrollHeight : 0;
      const prevLinkCount = dialog.getElementsByTagName('a').length;

      // Gentle nudge up + back down when stalled to re-fire IntersectionObserver
      if (scroller && idleRounds >= 2) {
        scroller.scrollTop = Math.max(0, scroller.scrollHeight - Math.max(300, scroller.clientHeight));
        scroller.dispatchEvent(new Event('scroll', { bubbles: false }));
        await sleep(140);
      }

      triggerScrollBottom(dialog, scroller);

      const baseWait = idleRounds === 0 ? 550 : 1100;
      await waitForDialogUpdate(dialog, scroller, prevScrollHeight, prevLinkCount, baseWait);

      const batch = extractUsersFromDialog(dialog, category, surface, selfIds, seenKeys, seenHrefs);
      if (batch.length > 0) {
        for (const item of batch) {
          allItems.push(item);
          if (item.validUser) validCount++;
        }
        if (counts) counts[category] = validCount;
        idleRounds = 0;
        spinnerStuck = 0;
        lastProgressTs = Date.now();
        emitNow(false);
      } else {
        const curH = scroller ? scroller.scrollHeight : 0;
        const curLinks = dialog.getElementsByTagName('a').length;
        const grew = curH > prevScrollHeight + 20 || curLinks > prevLinkCount;
        if (grew) {
          idleRounds = 0;
          spinnerStuck = 0;
          lastProgressTs = Date.now();
      } else if (Date.now() - lastProgressTs > 25000) {
        stopReason = 'idle_timeout';
        break;
      } else if (hasLoadingIndicator(dialog)) {
        spinnerStuck++;
        if (spinnerStuck >= 6) {
          stopReason = 'spinner_stuck';
          break;
        }
        await sleep(900);
      } else {
        idleRounds++;
      }

        if (idleRounds >= maxIdleAllowed) {
          stopReason = scroller ? 'end_of_list' : 'no_scroller';
          break;
        }
      }
      if (round === effectiveMaxRounds - 1) stopReason = 'max_rounds';
    }

    emitNow(true);

    const scrollerInfo = scroller
      ? `${scroller.tagName} (${scroller.scrollHeight}/${scroller.clientHeight})`
      : 'none';
    console.info('[FBEFM scan]', { category, validCount, targetCount, roundsRun, stopReason, scrollerInfo });

    if (warnings && (stopReason === 'no_scroller' || (targetCount && validCount < targetCount * 0.5) || (validCount <= 5 && targetCount > 10))) {
      warnings.push(
        `${category.toUpperCase()}: collected ${validCount.toLocaleString()}${targetCount ? ' of ~' + targetCount.toLocaleString() : ''} (rounds: ${roundsRun}, stop: ${stopReason}, scroller: ${scrollerInfo}).`
      );
    }

    if (scroller) {
      try { scroller.scrollTop = 0; } catch (_) { /* ignore */ }
    }

    return allItems;
  }

  // ---------------------------------------------------------------------------
  // Scanning Reaction Categories (Like, Love, Care, Haha, Wow, Sad, Angry)
  // ---------------------------------------------------------------------------
  async function findAvailableReactionTabs(dialog) {
    const map = {};
    const tablist = dialog.querySelector('[role="tablist"]') || dialog;
    const tabs = Array.from(tablist.querySelectorAll('[role="tab"], div[role="button"]')).filter(isVisible);

    let moreTab = null;
    for (const tab of tabs) {
      const lbl = normalizeText(tab.getAttribute('aria-label') || tab.textContent || '');
      if (/^more\b|\bmore reactions\b/i.test(lbl)) {
        moreTab = tab;
        continue;
      }
      const detected = detectReactionFromTab(tab);
      if (detected && detected !== 'all' && !map[detected]) {
        map[detected] = { el: tab, inMoreMenu: false };
      }
    }

    // Check overflow "More" menu if present so Care/Wow/Sad/Angry aren't missed
    if (moreTab) {
      safeClick(moreTab);
      await sleep(350);
      const menuItems = Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"], [role="menu"] [role="menuitemradio"], [role="listbox"] [role="option"]')).filter(isVisible);
      for (const item of menuItems) {
        const detected = detectReactionFromTab(item);
        if (detected && detected !== 'all' && !map[detected]) {
          map[detected] = { el: item, inMoreMenu: true, moreTab };
        }
      }
      pressEscape();
      await sleep(220);
    }

    return map;
  }

  async function scanReactions(postEl, selfIds, settings, scanId, counts, warnings, reportedCounts, selectedReactions) {
    const trigger = findReactionsTrigger(postEl);
    if (!trigger) {
      warnings.push('No reactions count button found on this post (it may have 0 reactions or uses a restricted layout).');
      return [];
    }

    emitScanProgress(scanId, 'open_reactions', 'Opening Facebook reactions dialog...', counts);
    safeClick(trigger);
    const { dialog, restriction } = await waitForDialog('reaction', 6500);
    if (restriction) throw Object.assign(new Error(restriction.label), { restriction });
    if (!dialog) {
      warnings.push('Could not open the reactions dialog. Make sure the post is accessible while logged in.');
      return [];
    }

    await sleep(450);
    const tabMap = await findAvailableReactionTabs(dialog);
    const results = [];

    const foundCats = Object.keys(tabMap);
    if (!foundCats.length) {
      warnings.push('Reactions dialog opened, but individual reaction tabs were not detected.');
      await closeDialogsAndWait();
      return results;
    }

    const catsToScan = selectedReactions && selectedReactions.length
      ? REACTION_CATEGORIES.filter((c) => selectedReactions.includes(c))
      : REACTION_CATEGORIES;

    for (const cat of catsToScan) {
      if (cancelScanFlag || finishPartialFlag) break;
      const entry = tabMap[cat];
      if (!entry) {
        counts[cat] = 0;
        warnings.push(`${cat.toUpperCase()} tab was not found in the reactions dialog (detected tabs: ${foundCats.join(', ') || 'none'}).`);
        continue;
      }

      emitScanProgress(scanId, `scan_${cat}`, `Opening ${cat.toUpperCase()} reaction tab...`, counts);

      let targetCount = 0;
      if (entry.inMoreMenu && entry.moreTab) {
        safeClick(entry.moreTab);
        await sleep(320);
        const menuItems = Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"], [role="menu"] [role="menuitemradio"], [role="listbox"] [role="option"]')).filter(isVisible);
        const target = menuItems.find((mi) => detectReactionFromTab(mi) === cat);
        if (!target) {
          pressEscape();
          continue;
        }
        targetCount = parseCompactCount(target.getAttribute('aria-label') || target.textContent || '');
        safeClick(target);
      } else {
        // Re-locate tab freshly in case React re-rendered tablist
        const freshMap = findAvailableReactionTabsNoMenu(dialog);
        const target = freshMap[cat] || entry.el;
        targetCount = parseCompactCount(target.getAttribute('aria-label') || target.textContent || '');
        safeClick(target);
        // Wait briefly for Facebook to mark the clicked tab selected (fast 80ms polling)
        for (let t = 0; t < 10; t++) {
          if (target.getAttribute('aria-selected') === 'true') break;
          await sleep(80);
        }
      }

      if (reportedCounts && targetCount > 0) reportedCounts[cat] = targetCount;

      await sleep(120);
      const items = await scrollAndCollectDialog(
        dialog,
        cat,
        'reaction',
        selfIds,
        settings.maxScrollRounds || 250,
        scanId,
        counts,
        targetCount,
        warnings
      );
      results.push(...items);
      counts[cat] = items.filter((x) => x.validUser && !x.isDuplicateInCategory).length;
      emitScanProgress(
        scanId,
        `done_${cat}`,
        `Collected ${counts[cat].toLocaleString()}${targetCount ? ' / ~' + targetCount.toLocaleString() : ''} user(s) in ${cat.toUpperCase()}.`,
        counts
      );
    }

    await closeDialogsAndWait();
    return results;
  }

  function findAvailableReactionTabsNoMenu(dialog) {
    const map = {};
    const tablist = dialog.querySelector('[role="tablist"]') || dialog;
    const tabs = Array.from(tablist.querySelectorAll('[role="tab"], div[role="button"]')).filter(isVisible);
    for (const tab of tabs) {
      const detected = detectReactionFromTab(tab);
      if (detected && detected !== 'all' && !map[detected]) {
        map[detected] = tab;
      }
    }
    return map;
  }

  // ---------------------------------------------------------------------------
  // Scanning Shares Category
  // ---------------------------------------------------------------------------
  async function scanShares(postEl, selfIds, settings, scanId, counts, warnings, reportedCounts) {
    const trigger = findSharesTrigger(postEl);
    if (!trigger) {
      warnings.push('No public shares list trigger found (post may have 0 shares or shares are private).');
      counts.share = 0;
      return [];
    }

    const targetCount = parseCompactCount(trigger.getAttribute('aria-label') || trigger.textContent || '');
    if (reportedCounts && targetCount > 0) reportedCounts.share = targetCount;

    emitScanProgress(scanId, 'open_shares', 'Opening Shares dialog...', counts);
    safeClick(trigger);
    const { dialog, restriction } = await waitForDialog('share', 6000);
    if (restriction) throw Object.assign(new Error(restriction.label), { restriction });
    if (!dialog) {
      warnings.push('Shares dialog did not open. Facebook may restrict viewing sharers on this post.');
      counts.share = 0;
      return [];
    }

    await sleep(450);
    const dialogTxt = normalizeText(dialog.textContent || '');
    if (/some posts may not be visible|privacy settings|can(?:'|’)t show all shares/i.test(dialogTxt)) {
      warnings.push('Some shares are hidden by Facebook privacy settings and cannot be listed.');
    }

    const items = await scrollAndCollectDialog(
      dialog,
      'share',
      'share',
      selfIds,
      settings.maxScrollRounds || 250,
      scanId,
      counts,
      targetCount,
      warnings
    );

    counts.share = items.filter((x) => x.validUser && !x.isDuplicateInCategory).length;
    await closeDialogsAndWait();
    return items;
  }

  // ---------------------------------------------------------------------------
  // Scanning Comments Category
  // ---------------------------------------------------------------------------
  async function trySwitchToAllComments(postEl) {
    const buttons = Array.from(postEl.querySelectorAll('div[role="button"], span[role="button"]')).filter(isVisible);
    const sortBtn = buttons.find((b) => /^(most relevant|top comments|newest)$/i.test(normalizeText(b.textContent || '')));
    if (!sortBtn) return false;
    safeClick(sortBtn);
    await sleep(350);
    const items = Array.from(document.querySelectorAll('[role="menuitem"], [role="menuitemradio"]')).filter(isVisible);
    const allOpt = items.find((i) => /^all comments\b/i.test(normalizeText(i.textContent || '')));
    if (allOpt) {
      safeClick(allOpt);
      await sleep(700);
      return true;
    }
    pressEscape();
    await sleep(150);
    return false;
  }

  function findCommentArticles(rootEl) {
    const scope = rootEl || document;
    let nodes = Array.from(scope.querySelectorAll('div[role="article"][aria-label*="comment" i], div[role="article"][aria-label*="reply" i]')).filter(isVisible);
    // On Reels/modals, comments can render in a side panel outside postEl
    if (!nodes.length && scope !== document) {
      nodes = Array.from(document.querySelectorAll('div[role="article"][aria-label*="comment" i], div[role="article"][aria-label*="reply" i]')).filter(isVisible);
    }
    if (!nodes.length) {
      nodes = Array.from(scope.querySelectorAll('div[role="article"]')).filter((a) => {
        if (!isVisible(a)) return false;
        // Never treat the main post article itself as a comment!
        if (a.querySelector('[aria-label*="See who reacted" i], [aria-label*="Write a comment" i]')) return false;
        return true;
      });
    }
    return nodes;
  }

  async function tryOpenCommentsDrawer(postEl) {
    // Already have comments visible? Don't click anything.
    if (findCommentArticles(postEl).length > 0) return false;
    const scope = postEl || document;
    const btns = Array.from(scope.querySelectorAll('[role="button"], button')).filter(isVisible);
    const commentBtn = btns.find((b) => {
      const aria = normalizeText(b.getAttribute('aria-label') || '');
      const txt = normalizeText(b.textContent || '');
      if (/^(?:comment|comments)$/i.test(aria) || /\b\d[\d.,kmb]*\s+comments?\b/i.test(aria) || /^\d[\d.,kmb]*\s+comments?$/i.test(txt)) {
        return !b.closest('[aria-label*="comment" i]');
      }
      return false;
    });
    if (!commentBtn) return false;
    safeClick(commentBtn);
    for (let i = 0; i < 12; i++) {
      await sleep(180);
      if (findCommentArticles(document).length > 0) return true;
    }
    return false;
  }

  async function expandComments(postEl, maxExpands, scanId, counts) {
    const expandRegex = /^(?:view|see)\s+(?:more|previous|\d[\d.,]*\s+more)\s+comments?$|^\d[\d.,]*\s+repl(?:y|ies)$|^view\s+(?:all\s+)?\d[\d.,]*\s+repl(?:y|ies)$/i;
    const clickedExpanders = new WeakSet();
    for (let i = 0; i < maxExpands; i++) {
      if (cancelScanFlag || finishPartialFlag || scanSendControl) break;
      const restriction = checkRestrictionSignals(null);
      if (restriction.restricted) throw Object.assign(new Error(restriction.label), { restriction });

      const scope = document.querySelector('[role="complementary"]') || postEl || document;
      const btns = Array.from(scope.querySelectorAll('div[role="button"], span[role="button"]')).filter((el) => {
        if (clickedExpanders.has(el) || !isVisible(el)) return false;
        const txt = normalizeText(el.textContent || '');
        return expandRegex.test(txt);
      });

      if (!btns.length) break;
      for (const b of btns.slice(0, 3)) {
        if (cancelScanFlag || finishPartialFlag || scanSendControl) break;
        clickedExpanders.add(b);
        safeClick(b);
        await sleep(320);
      }
      emitScanProgress(scanId, 'expand_comments', `Expanding comments (${i + 1}/${maxExpands})...`, counts);
    }
  }

  function extractComments(postEl, selfIds) {
    const results = [];
    const seenKeys = new Set();

    const commentNodes = findCommentArticles(postEl);

    for (const node of commentNodes) {
      const links = Array.from(node.querySelectorAll('a[href]')).filter(isVisible);
      let authorLink = null;
      let authorCanon = null;
      let authorName = '';

      for (const a of links) {
        const href = a.getAttribute('href') || '';
        const text = UrlUtils.cleanDisplayName(a.textContent || '');
        if (!text || text.length < 2) continue;
        // Skip timestamps ("2h", "3d", "Yesterday")
        if (/^\d+\s*[smhdwy]$|^just now$|^yesterday$/i.test(text)) continue;

        const c = cachedCanonicalize(href);
        if (c.isValidUser) {
          authorLink = a;
          authorCanon = c;
          authorName = text;
          break;
        }
      }

      if (!authorLink || !authorCanon) {
        // Check if anonymous / unidentified commenter
        const aria = normalizeText(node.getAttribute('aria-label') || '');
        const mAnon = aria.match(/(?:comment|reply)\s+by\s+([^,]+?)(?:\s+\d+\s|\s*$)/i);
        if (mAnon && UrlUtils.isUnidentifiedName(mAnon[1])) {
          const anonKey = `anon:comment:${mAnon[1].toLowerCase()}`;
          if (!seenKeys.has(anonKey)) {
            seenKeys.add(anonKey);
            results.push({
              category: 'comment',
              surface: 'comment',
              name: mAnon[1].trim(),
              canonicalId: `unid:comment:${Math.random().toString(36).slice(2, 9)}`,
              profileUrl: '',
              avatarUrl: extractAvatarFromRow(node),
              validUser: false,
              unidentified: true,
              actionState: 'unknown',
              reasonCode: 'anonymous',
              snippet: ''
            });
          }
        }
        continue;
      }

      const dedupKey = `comment::${authorCanon.canonicalId}`;
      const isDuplicateInCategory = seenKeys.has(dedupKey);
      seenKeys.add(dedupKey);

      const actionInfo = findRowActionInfo(node);
      const isSelf = selfIds && selfIds.has(authorCanon.canonicalId);

      // Optional brief comment snippet
      let snippet = '';
      const dirAuto = node.querySelector('div[dir="auto"]');
      if (dirAuto) {
        const txt = normalizeText(dirAuto.textContent || '');
        if (txt && txt.toLowerCase() !== authorName.toLowerCase()) {
          snippet = txt.slice(0, 90);
        }
      }

      results.push({
        category: 'comment',
        surface: 'comment',
        name: authorName,
        canonicalId: authorCanon.canonicalId,
        profileUrl: authorCanon.profileUrl,
        avatarUrl: extractAvatarFromRow(node),
        validUser: true,
        unidentified: false,
        isDuplicateInCategory,
        isSelf,
        actionState: actionInfo.state,
        actionLabel: actionInfo.rawLabel,
        snippet
      });
    }

    return results;
  }

  async function scanComments(postEl, selfIds, settings, scanId, counts, warnings) {
    emitScanProgress(scanId, 'scan_comment', 'Opening comments & expanding threads...', counts);
    await tryOpenCommentsDrawer(postEl);
    await trySwitchToAllComments(postEl);
    await expandComments(postEl, settings.maxCommentExpands || 40, scanId, counts);
    const items = extractComments(postEl, selfIds);
    counts.comment = items.filter((x) => x.validUser && !x.isDuplicateInCategory).length;
    if (counts.comment === 0) {
      warnings.push('No identifiable comment authors were found (post may have 0 comments or comments are turned off).');
    }
    emitScanProgress(scanId, 'done_comment', `Collected ${counts.comment} commenter(s).`, counts);
    return items;
  }

  // ---------------------------------------------------------------------------
  // Full Post Scan Orchestrator
  // ---------------------------------------------------------------------------
  async function runFullScan(payload) {
    const { scanId, settings, scanCategories } = payload;
    cancelScanFlag = false;
    finishPartialFlag = false;

    const health = checkPageHealth();
    if (!health.ok) {
      return health;
    }

    const enabledSet = new Set(
      Array.isArray(scanCategories) && scanCategories.length
        ? scanCategories
        : CATEGORIES.map((c) => c.id)
    );
    const selectedReactions = REACTION_CATEGORIES.filter((c) => enabledSet.has(c));
    const wantShares = enabledSet.has('share');
    const wantComments = enabledSet.has('comment');

    // Ensure only stale reaction/share list dialogs are closed — never the post modal!
    await sleep(150);
    if (getOpenListDialog('reaction') || getOpenListDialog('share')) {
      await closeDialogsAndWait();
    }

    const postEl = getPostContainer();
    const selfIds = detectSelfIdentity();
    const counts = {};
    const reportedCounts = {};
    for (const c of CATEGORIES) counts[c.id] = 0;
    const warnings = [];
    const allItems = [];

    try {
      // 1. Scan ONLY selected Reaction categories
      if (selectedReactions.length > 0) {
        const reactionItems = await scanReactions(postEl, selfIds, settings || {}, scanId, counts, warnings, reportedCounts, selectedReactions);
        allItems.push(...reactionItems);
      }

      if (cancelScanFlag) {
        return { ok: false, errorType: 'cancelled', message: 'Scan cancelled by user.' };
      }

      // 2. Scan Shares only if selected
      if (wantShares && !finishPartialFlag) {
        const shareItems = await scanShares(postEl, selfIds, settings || {}, scanId, counts, warnings, reportedCounts);
        allItems.push(...shareItems);
      }

      if (cancelScanFlag) {
        return { ok: false, errorType: 'cancelled', message: 'Scan cancelled by user.' };
      }

      // 3. Scan Comments only if selected
      if (wantComments && !finishPartialFlag) {
        const commentItems = await scanComments(postEl, selfIds, settings || {}, scanId, counts, warnings);
        allItems.push(...commentItems);
      }

      if (finishPartialFlag) {
        warnings.unshift('Scan stopped early by user — all profiles collected up to that point were saved.');
      }

      return {
        ok: true,
        partial: finishPartialFlag,
        scanId,
        resolvedUrl: location.href,
        postTitle: document.title || '',
        counts,
        reportedCounts,
        scannedCategories: Array.from(enabledSet),
        warnings,
        items: allItems,
        selfIds: Array.from(selfIds)
      };
    } catch (err) {
      await closeDialogsAndWait();
      if (err && err.restriction) {
        return { ok: false, errorType: 'restriction', restriction: err.restriction };
      }
      return {
        ok: false,
        errorType: 'error',
        message: err && err.message ? err.message : 'Unexpected error while scanning post.'
      };
    }
  }

  // ---------------------------------------------------------------------------
  // Friend Request Processing (NO profile visits!)
  // ---------------------------------------------------------------------------
  function findProfileLinkInContainer(container, canonicalId) {
    if (!container || !canonicalId) return null;
    const tablist = container.querySelector('[role="tablist"]');
    const links = container.querySelectorAll('a[href]');
    for (const a of links) {
      if (tablist && tablist.contains(a)) continue;
      if (!isVisible(a)) continue;
      const c = UrlUtils.canonicalizeProfileUrl(a.getAttribute('href'), location.origin);
      if (c.isValidUser && c.canonicalId === canonicalId) {
        return a;
      }
    }
    return null;
  }

  async function locateUserRowInDialog(dialog, canonicalId, maxScrollRounds = 120) {
    // 1. Fast check in current viewport/DOM first (no unnecessary reset to top!)
    let link = findProfileLinkInContainer(dialog, canonicalId);
    if (link) return { link, row: findListRowForLink(link, dialog) };

    let scroller = getScrollableContainer(dialog);
    if (!scroller) return null;

    const searchDown = async (rounds) => {
      let idle = 0;
      for (let i = 0; i < rounds; i++) {
        if (!scroller || !scroller.isConnected) {
          scroller = getScrollableContainer(dialog);
          if (!scroller) break;
        }
        const prevH = scroller.scrollHeight;
        const prevLinks = dialog.querySelectorAll('a[href]').length;
        const prevTop = scroller.scrollTop;

        scroller.scrollTop = scroller.scrollHeight;
        scroller.dispatchEvent(new Event('scroll', { bubbles: false }));
        await waitForDialogUpdate(dialog, scroller, prevH, prevLinks, 850);

        link = findProfileLinkInContainer(dialog, canonicalId);
        if (link) return { link, row: findListRowForLink(link, dialog) };

        const grew = scroller.scrollHeight > prevH + 20 || dialog.querySelectorAll('a[href]').length > prevLinks;
        if (!grew && scroller.scrollTop === prevTop) {
          if (hasLoadingIndicator(dialog)) {
            await sleep(900);
          } else {
            idle++;
            if (idle >= 3) break;
          }
        } else {
          idle = 0;
        }
      }
      return null;
    };

    const startTop = scroller.scrollTop;
    const foundBelow = await searchDown(Math.max(20, maxScrollRounds));
    if (foundBelow) return foundBelow;

    // 2. If we started mid-list and didn't find below, wrap back to top once
    if (startTop > 120 && scroller && scroller.isConnected) {
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event('scroll', { bubbles: false }));
      await sleep(250);
      link = findProfileLinkInContainer(dialog, canonicalId);
      if (link) return { link, row: findListRowForLink(link, dialog) };

      let wrapIdle = 0;
      while (scroller.scrollTop < startTop + 200) {
        const prevTop = scroller.scrollTop;
        scroller.scrollTop = prevTop + Math.max(400, Math.floor(scroller.clientHeight * 0.85));
        scroller.dispatchEvent(new Event('scroll', { bubbles: false }));
        await sleep(200);
        link = findProfileLinkInContainer(dialog, canonicalId);
        if (link) return { link, row: findListRowForLink(link, dialog) };
        if (scroller.scrollTop === prevTop) {
          wrapIdle++;
          if (wrapIdle >= 2) break;
        }
      }
    }

    return null;
  }

  async function ensureReactionSurface(category) {
    let dialog = getOpenListDialog('reaction');
    if (!dialog) {
      await closeDialogsAndWait();
      const trigger = findReactionsTrigger(getPostContainer());
      if (!trigger) return { error: 'Reactions dialog trigger not found on post.' };
      safeClick(trigger);
      const res = await waitForDialog('reaction', 6500);
      if (res.restriction) return { restriction: res.restriction };
      if (!res.dialog) return { error: 'Failed to open reactions dialog.' };
      dialog = res.dialog;
      await sleep(450);
    }

    if (activeSurface && activeSurface.type === 'reaction' && activeSurface.category === category) {
      return { dialog };
    }

    const tabMap = await findAvailableReactionTabs(dialog);
    const entry = tabMap[category];
    if (!entry) {
      return { error: `Reaction tab "${category}" is not available on this post.` };
    }

    if (entry.inMoreMenu && entry.moreTab) {
      safeClick(entry.moreTab);
      await sleep(300);
      const menuItems = Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"], [role="menu"] [role="menuitemradio"], [role="listbox"] [role="option"]')).filter(isVisible);
      const target = menuItems.find((mi) => detectReactionFromTab(mi) === category);
      if (!target) {
        pressEscape();
        return { error: `Reaction tab "${category}" could not be opened from More menu.` };
      }
      safeClick(target);
    } else {
      const fresh = await findAvailableReactionTabsNoMenu(dialog);
      safeClick(fresh[category] || entry.el);
    }
    await sleep(500);
    activeSurface = { type: 'reaction', category };
    return { dialog };
  }

  async function ensureShareSurface() {
    let dialog = getOpenListDialog('share');
    if (!dialog) {
      await closeDialogsAndWait();
      const trigger = findSharesTrigger(getPostContainer());
      if (!trigger) return { error: 'Shares dialog trigger not found on post.' };
      safeClick(trigger);
      const res = await waitForDialog('share', 6000);
      if (res.restriction) return { restriction: res.restriction };
      if (!res.dialog) return { error: 'Failed to open shares dialog.' };
      dialog = res.dialog;
      await sleep(450);
    }
    activeSurface = { type: 'share' };
    return { dialog };
  }

  async function clickAndVerifyAddFriend(buttonEl, containerEl, baselineSnapshots, userName, dialogForFallback, clickOpts) {
    // Capture compact diagnostic info about the exact target button before clicking
    const btnTag = buttonEl ? buttonEl.tagName : 'NONE';
    const btnAria = buttonEl ? normalizeText(buttonEl.getAttribute('aria-label') || '') : '';
    const btnText = buttonEl ? normalizeText(buttonEl.textContent || '') : '';
    let hitInfo = 'unknown';
    if (buttonEl && buttonEl.getBoundingClientRect) {
      const r = buttonEl.getBoundingClientRect();
      const topEl = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      hitInfo = !topEl ? 'offscreen' : (buttonEl === topEl || buttonEl.contains(topEl) ? 'direct' : `blocked_by_${topEl.tagName}`);
    }
    console.info('[FBEFM click]', { userName, btnTag, btnAria, btnText, hitInfo, skipScroll: Boolean(clickOpts && clickOpts.skipScroll) });

    safeClick(buttonEl, clickOpts);

    const start = Date.now();
    while (Date.now() - start < 6000) {
      if (scanSendControl === 'stop' || scanSendControl === 'pause') {
        return { outcome: 'skipped', reason: 'stopped', message: 'Stopped by user.' };
      }
      // Fast 80ms polling during the first 1.5s so normal confirmations return immediately
      const elapsed = Date.now() - start;
      await sleep(elapsed < 1500 ? 80 : 150);

      // Immediately check for Facebook restrictions, blocks, warnings, or refusal toasts
      const restriction = checkRestrictionSignals(baselineSnapshots);
      if (restriction.restricted) {
        return { outcome: 'restriction', restriction };
      }

      // Check updated button state inside the row/hovercard (allow fading animations!)
      if (containerEl && containerEl.isConnected) {
        const info = findRowActionInfo(containerEl, true);
        if (info.state === 'request_pending') {
          return { outcome: 'sent', message: 'Friend request sent and confirmed (state changed to Cancel request / Requested).' };
        }
        if (info.state === 'already_friend') {
          return { outcome: 'skipped', reason: 'already_friend', message: 'Already friends with this user.' };
        }
        // Extra check for compact text update inside hovercard
        if (clickOpts && clickOpts.isHovercard) {
          const hTxt = normalizeText(containerEl.textContent || '');
          if (/\bcancel(?: friend)? request\b|\brequest sent\b|\bfriend request sent\b|\brequested\b/i.test(hTxt)) {
            return { outcome: 'sent', message: 'Friend request sent and confirmed via hovercard.' };
          }
        }
      }

      // Fallback: check aria-label button directly in dialog by user name (handles React replacing the row DOM node!)
      if (dialogForFallback && userName) {
        const byName = findActionButtonByNameInDialog(dialogForFallback, userName, 'request_pending');
        if (byName) {
          return { outcome: 'sent', message: 'Friend request sent and confirmed (Cancel request detected).' };
        }
      }

      // If the original button itself updated text/aria-label
      if (buttonEl && buttonEl.isConnected) {
        const cls = classifyButtonText(buttonEl.getAttribute('aria-label') || buttonEl.textContent || '');
        if (cls === 'request_pending') {
          return { outcome: 'sent', message: 'Friend request sent and confirmed.' };
        }
      }
    }

    // Final check for restriction or delayed state change
    const finalRestriction = checkRestrictionSignals(baselineSnapshots);
    if (finalRestriction.restricted) {
      return { outcome: 'restriction', restriction: finalRestriction };
    }

    if (containerEl && containerEl.isConnected) {
      const info = findRowActionInfo(containerEl, true);
      if (info.state === 'request_pending') {
        return { outcome: 'sent', message: 'Friend request sent and confirmed.' };
      }
      if (info.state === 'add_friend') {
        return {
          outcome: 'failed',
          reason: 'unconfirmed_state',
          message: `Clicked ${btnTag} ("${btnAria || btnText}", hit: ${hitInfo}), but button stayed "Add friend".`
        };
      }
    }

    return {
      outcome: 'failed',
      reason: 'unconfirmed_state',
      message: `Clicked ${btnTag} ("${btnAria || btnText}", hit: ${hitInfo}), could not confirm state change.`
    };
  }

  function findHovercardPopover(beforePopovers, excludeDialog, canonicalId) {
    const candidates = document.querySelectorAll('[role="dialog"], [role="tooltip"], [data-pagelet*="Hovercard" i], [data-pagelet*="ContextualDialog" i]');
    // 1. Prefer newly mounted popovers that are NOT the main list/post dialog
    for (let i = candidates.length - 1; i >= 0; i--) {
      const d = candidates[i];
      if (d === excludeDialog || (excludeDialog && d.contains(excludeDialog))) continue;
      // Never mistake a post viewer modal (with comment box) for a hovercard
      if (d.querySelector('[contenteditable="true"][role="textbox"], [aria-label*="See who reacted" i]')) continue;
      if (!isRenderedBox(d, true)) continue;
      const isNew = !beforePopovers.has(d);
      const matchesUser = canonicalId ? Boolean(findProfileLinkInContainer(d, canonicalId)) : false;
      const hasAction = findRowActionInfo(d, true).state !== 'unknown';
      if (isNew && (matchesUser || hasAction)) return d;
      // Also catch reused hovercard portals that updated to this user
      const rect = d.getBoundingClientRect();
      if (matchesUser && rect.width > 120 && rect.width < 600 && rect.height < 520) return d;
    }

    // 2. Fallback: find any newly visible "Add friend" button outside the main list/post dialog
    const globalBtns = document.querySelectorAll('[role="button"], button');
    for (let i = globalBtns.length - 1; i >= 0; i--) {
      const b = globalBtns[i];
      if (excludeDialog && excludeDialog.contains(b)) continue;
      if (!isRenderedBox(b, true)) continue;
      const cls = classifyButtonText(b.getAttribute('aria-label') || b.textContent || '');
      if (cls === 'add_friend') {
        const host = b.closest('[role="dialog"], [role="tooltip"]') || (b.parentElement && b.parentElement.parentElement) || b.parentElement;
        if (host && host !== excludeDialog && !(excludeDialog && host.contains(excludeDialog))) {
          return host;
        }
      }
    }
    return null;
  }

  async function tryHovercardAddFriend(linkEl, canonicalId, baselineSnapshots, userName, activeListDialog) {
    const beforePopovers = new Set(Array.from(document.querySelectorAll('[role="dialog"], [role="tooltip"]')));
    triggerHover(linkEl);

    let hoverDialog = null;
    const waitStart = Date.now();
    while (Date.now() - waitStart < 1500) {
      await sleep(80);
      hoverDialog = findHovercardPopover(beforePopovers, activeListDialog, canonicalId);
      if (hoverDialog) break;
    }

    if (!hoverDialog) {
      clearHover(linkEl);
      return { outcome: 'no_button', reason: 'no_add_button', message: 'No inline Add Friend button or hovercard appeared on post.' };
    }

    // Fast poll while hovercard fades in (allowFading=true catches button immediately)
    let action = { state: 'unknown', button: null, rawLabel: '' };
    const btnWaitStart = Date.now();
    while (Date.now() - btnWaitStart < 950) {
      action = findRowActionInfo(hoverDialog, true);
      if (action.state !== 'unknown') break;
      await sleep(70);
      if (!hoverDialog.isConnected) {
        hoverDialog = findHovercardPopover(beforePopovers, activeListDialog, canonicalId);
        if (!hoverDialog) break;
      }
    }

    if (action.state === 'add_friend' && action.button) {
      await sleep(60);
      const fresh = findRowActionInfo(hoverDialog, true);
      const btnToClick = (fresh.state === 'add_friend' && fresh.button) ? fresh.button : action.button;
      // IMPORTANT: skipScroll: true so scrolling doesn't immediately dismiss the hovercard!
      const result = await clickAndVerifyAddFriend(
        btnToClick,
        hoverDialog,
        baselineSnapshots,
        userName,
        hoverDialog,
        { skipScroll: true, isHovercard: true }
      );
      if (result.outcome === 'sent') result.method = 'hovercard';
      clearHover(linkEl);
      await sleep(40);
      return result;
    }

    let result;
    if (action.state === 'request_pending') {
      result = { outcome: 'skipped', reason: 'request_pending', message: 'Friend request was already pending.' };
    } else if (action.state === 'already_friend') {
      result = { outcome: 'skipped', reason: 'already_friend', message: 'Already friends.' };
    } else if (action.state === 'incoming_request') {
      result = { outcome: 'skipped', reason: 'incoming_request', message: 'Incoming friend request awaiting confirmation.' };
    } else if (action.state === 'follow_only') {
      result = { outcome: 'skipped', reason: 'follow_only', message: 'User only offers Follow (Add Friend disabled).' };
    } else {
      result = { outcome: 'no_button', reason: 'no_add_button', message: 'Hovercard opened, but no Add Friend button was found inside it.' };
    }

    clearHover(linkEl);
    await sleep(40);
    return result;
  }

  async function processSingleFriendRequest(payload) {
    const { canonicalId, name, category, surface, checkHovercard, maxScrollRounds } = payload;

    const preRestriction = checkRestrictionSignals(null);
    if (preRestriction.restricted) {
      return { outcome: 'restriction', restriction: preRestriction };
    }

    const baselineSnapshots = snapshotAlertTexts();
    let located = null;
    let activeDialog = null;

    if (surface === 'reaction' && REACTION_CATEGORIES.includes(category)) {
      const surf = await ensureReactionSurface(category);
      if (surf.restriction) return { outcome: 'restriction', restriction: surf.restriction };
      if (surf.error) return { outcome: 'failed', reason: 'surface_error', message: surf.error };
      activeDialog = surf.dialog;
      located = await locateUserRowInDialog(surf.dialog, canonicalId, maxScrollRounds || 120);
    } else if (surface === 'share' || category === 'share') {
      const surf = await ensureShareSurface();
      if (surf.restriction) return { outcome: 'restriction', restriction: surf.restriction };
      if (surf.error) return { outcome: 'failed', reason: 'surface_error', message: surf.error };
      activeDialog = surf.dialog;
      located = await locateUserRowInDialog(surf.dialog, canonicalId, maxScrollRounds || 120);
    } else {
      // Comment author (on post page itself — no profile visit!)
      await closeDialogsAndWait();
      const postEl = getPostContainer();
      const link = findProfileLinkInContainer(postEl, canonicalId);
      if (link) {
        located = { link, row: findListRowForLink(link, postEl) };
      }
      activeSurface = { type: 'comment' };
    }

    // Fallback: locate inline button directly inside dialog by aria-label + user's exact name
    if ((!located || !located.link) && activeDialog && name) {
      const directPending = findActionButtonByNameInDialog(activeDialog, name, 'request_pending');
      if (directPending) {
        return { outcome: 'skipped', reason: 'request_pending', message: 'Friend request already sent/pending.' };
      }
      const directAdd = findActionButtonByNameInDialog(activeDialog, name, 'add_friend');
      if (directAdd && directAdd.button) {
        const res = await clickAndVerifyAddFriend(directAdd.button, activeDialog, baselineSnapshots, name, activeDialog);
        if (res.outcome === 'sent') res.method = `${surface || category}_aria`;
        return res;
      }
    }

    if (!located || !located.link) {
      return {
        outcome: 'failed',
        reason: 'row_not_found',
        message: `Could not locate ${name || 'user'} inside the ${category} list on the post page.`
      };
    }

    try {
      located.link.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
    } catch (_) {
      // ignore
    }
    await sleep(160);

    let action = findRowActionInfo(located.row);
    // Double-check by button aria-label containing user's exact name inside dialog
    if (action.state === 'unknown' && activeDialog && name) {
      const byName = findActionButtonByNameInDialog(activeDialog, name, null);
      if (byName) action = byName;
    }

    if (action.state === 'request_pending') {
      return { outcome: 'skipped', reason: 'request_pending', message: 'Friend request already sent/pending.' };
    }
    if (action.state === 'already_friend') {
      return { outcome: 'skipped', reason: 'already_friend', message: 'Already friends with this user.' };
    }
    if (action.state === 'incoming_request') {
      return { outcome: 'skipped', reason: 'incoming_request', message: 'Incoming friend request awaiting your confirmation.' };
    }
    if (action.state === 'follow_only' && !checkHovercard) {
      return { outcome: 'skipped', reason: 'follow_only', message: 'Follow only (no Add Friend button).' };
    }

    if (action.state === 'add_friend' && action.button) {
      const res = await clickAndVerifyAddFriend(action.button, located.row, baselineSnapshots, name, activeDialog);
      if (res.outcome === 'sent') res.method = `${surface || category}_inline`;
      return res;
    }

    // Optional on-page hovercard check (still zero profile visits!)
    if (checkHovercard) {
      return await tryHovercardAddFriend(located.link, canonicalId, baselineSnapshots, name, activeDialog);
    }

    return {
      outcome: 'no_button',
      reason: 'no_add_button',
      message: 'No inline Add Friend button available on post (no profile visit performed).'
    };
  }

  // ---------------------------------------------------------------------------
  // Single-Pass Scan & Send (Zero Re-Scrolling, Instant Restriction Stop)
  // ---------------------------------------------------------------------------
  let scanSendControl = null; // 'stop' | 'pause' | null

  function emitScanSendItem(scanId, jobId, item, counts, stats) {
    try {
      chrome.runtime.sendMessage({
        type: MSG.SCAN_SEND_ITEM,
        scanId,
        jobId,
        item,
        counts,
        stats
      }).catch(() => {});
    } catch (_) {
      // ignore
    }
  }

  async function waitDelayWithControl(totalMs) {
    const end = Date.now() + totalMs;
    while (Date.now() < end) {
      if (scanSendControl === 'stop' || scanSendControl === 'pause') return false;
      await sleep(Math.min(180, Math.max(25, end - Date.now())));
    }
    return true;
  }

  async function processSinglePassDialog(dialog, category, surface, ctx) {
    const {
      scanId, jobId, selfIds, historySet, seenGlobal, counts, stats,
      delayMs, maxPerSession, maxScrollRounds, maxConsecFail, checkHovercard
    } = ctx;

    const seenInTab = new Set();
    const seenHrefSigs = new Set();
    // Track whether this dialog renders inline "Add friend" buttons directly on rows.
    // Once confirmed (>=2 inline buttons seen), skip slow hovercards on non-button rows!
    let inlineAddButtonsSeen = 0;

    // Fast wait for initial rows
    for (let w = 0; w < 12; w++) {
      if (scanSendControl) break;
      const n = dialog.getElementsByTagName('a').length;
      if (n >= 4 && !hasLoadingIndicator(dialog)) break;
      if (w >= 6 && n > 0 && !hasLoadingIndicator(dialog)) break;
      await sleep(90);
    }

    let scroller = getScrollableContainer(dialog);
    const badScrollers = new Set();
    let idleRounds = 0;
    let spinnerStuck = 0;
    let lastProgressTs = Date.now();
    const maxRounds = Math.max(10, Number(maxScrollRounds) || 250);

    const processVisibleBatch = async () => {
      const tablist = dialog.querySelector('[role="tablist"]');
      // Snapshot links into a static array so live DOM updates during click/hover never shift indices
      const links = Array.from(dialog.getElementsByTagName('a'));
      let foundNew = 0;

      for (let i = 0; i < links.length; i++) {
        if (scanSendControl) return { foundNew, stopped: true };
        if (stats.sent >= maxPerSession) {
          ctx.stopReason = `Reached batch limit (${maxPerSession} sent).`;
          ctx.stopStatus = 'completed';
          return { foundNew, stopped: true };
        }

        const a = links[i];
        if (tablist && tablist.contains(a)) continue;
        const href = a.getAttribute('href') || '';
        if (!href || href === '#') continue;

        const rawName = normalizeText(a.textContent || a.getAttribute('aria-label') || '');
        const sig = `${href}::${rawName}`;
        if (seenHrefSigs.has(sig)) continue;
        if (a.offsetParent === null && a.getClientRects().length === 0) continue;
        seenHrefSigs.add(sig);

        const row = findListRowForLink(a, dialog);
        let chosenName = rawName;
        if (!chosenName && row) {
          const sibs = row.getElementsByTagName('a');
          for (let j = 0; j < sibs.length; j++) {
            const rt = normalizeText(sibs[j].textContent || '');
            if (rt && rt.length >= 2) { chosenName = rt; break; }
          }
        }

        const cleanName = UrlUtils.cleanDisplayName(chosenName);
        const canon = cachedCanonicalize(href);

        if (!canon.isValidUser) {
          if (!cleanName || cleanName.length < 2 || /^(see all|more|close|learn more|cancel|ok)$/i.test(cleanName)) continue;
          stats.unidentified++;
          foundNew++;
          continue;
        }

        if (UrlUtils.isUnidentifiedName(cleanName)) {
          stats.unidentified++;
          foundNew++;
          continue;
        }

        const tabKey = `${category}::${canon.canonicalId}`;
        if (seenInTab.has(tabKey)) continue;
        seenInTab.add(tabKey);
        foundNew++;

        const avatarUrl = extractAvatarFromRow(row);
        const baseItem = {
          category,
          surface,
          canonicalId: canon.canonicalId,
          name: cleanName,
          profileUrl: canon.profileUrl,
          avatarUrl,
          snippet: '',
          rawActionState: 'unknown',
          actionConfidence: 'confirmed'
        };

        // Already processed in another category during this same run
        if (seenGlobal.has(canon.canonicalId)) {
          stats.duplicates++;
          emitScanSendItem(scanId, jobId, Object.assign(baseItem, {
            outcome: 'duplicate',
            reasonCode: 'duplicate_selected',
            statusMessage: ''
          }), counts, stats);
          continue;
        }
        seenGlobal.add(canon.canonicalId);
        counts[category] = (counts[category] || 0) + 1;
        stats.scanned++;

        // Self check
        if (selfIds && selfIds.has(canon.canonicalId)) {
          stats.ineligible++;
          emitScanSendItem(scanId, jobId, Object.assign(baseItem, {
            outcome: 'ineligible',
            reasonCode: 'self',
            statusMessage: 'Your own profile'
          }), counts, stats);
          continue;
        }

        // Cross-scan history check
        if (historySet && historySet.has(canon.canonicalId)) {
          stats.ineligible++;
          emitScanSendItem(scanId, jobId, Object.assign(baseItem, {
            outcome: 'ineligible',
            reasonCode: 'already_sent_history',
            statusMessage: 'Already sent previously'
          }), counts, stats);
          continue;
        }

        // Fast visibility check avoids forced getComputedStyle reflows on every row!
        let action = findRowActionInfo(row, true, true);
        if (action.state === 'unknown' && cleanName) {
          const byName = findActionButtonByNameInDialog(dialog, cleanName, null);
          if (byName) action = byName;
        }
        baseItem.rawActionState = action.state;

        if (action.state === 'already_friend' || action.state === 'request_pending' || action.state === 'incoming_request' || (surface === 'reaction' && action.state === 'message_only')) {
          const rCode = action.state === 'message_only' ? 'already_friend' : action.state;
          stats.skipped++;
          emitScanSendItem(scanId, jobId, Object.assign(baseItem, {
            outcome: 'skipped',
            reasonCode: rCode,
            statusMessage: ''
          }), counts, stats);
          continue;
        }

        if (action.state === 'follow_only' && !checkHovercard) {
          stats.ineligible++;
          emitScanSendItem(scanId, jobId, Object.assign(baseItem, {
            outcome: 'ineligible',
            reasonCode: 'follow_only',
            statusMessage: 'Follow only'
          }), counts, stats);
          continue;
        }

        const willAttempt = (action.state === 'add_friend' && action.button) ||
          (checkHovercard && action.state === 'unknown' && (surface !== 'reaction' || inlineAddButtonsSeen < 2));

        if (!willAttempt) {
          // No "Add friend" option -> skip immediately in 0ms (no alert snapshot or reflow!)
          stats.skipped++;
          emitScanSendItem(scanId, jobId, Object.assign(baseItem, {
            outcome: 'skipped',
            reasonCode: 'no_add_button',
            statusMessage: ''
          }), counts, stats);
          continue;
        }

        // Pre-click restriction check (runs ONLY right before clicking/hovering)
        const preRest = checkRestrictionSignals(null);
        if (preRest.restricted) {
          ctx.restriction = preRest;
          ctx.stopStatus = 'restriction';
          ctx.stopReason = preRest.label;
          return { foundNew, stopped: true };
        }

        const baseline = snapshotAlertTexts();
        const cycleStart = Date.now();
        let res;

        // Strictly send ONLY to users who have an "Add friend" option (inline button OR on-page hovercard)!
        if (action.state === 'add_friend' && action.button) {
          inlineAddButtonsSeen++;
          res = await clickAndVerifyAddFriend(action.button, row, baseline, cleanName, dialog);
          if (res.outcome === 'sent') res.method = `${surface}_inline`;
        } else {
          try { a.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' }); } catch (_) { /* ignore */ }
          await sleep(35);
          res = await tryHovercardAddFriend(a, canon.canonicalId, baseline, cleanName, dialog);
        }

        if (res.outcome === 'restriction') {
          stats.failed++;
          ctx.restriction = res.restriction || { label: 'Facebook restricted further friend requests.' };
          ctx.stopStatus = 'restriction';
          ctx.stopReason = ctx.restriction.label;
          emitScanSendItem(scanId, jobId, Object.assign(baseItem, {
            outcome: 'failed',
            reasonCode: ctx.restriction.code || 'restriction',
            statusMessage: ctx.restriction.label
          }), counts, stats);
          return { foundNew, stopped: true };
        }

        if (res.outcome === 'sent') {
          stats.sent++;
          ctx.consecFail = 0;
          emitScanSendItem(scanId, jobId, Object.assign(baseItem, {
            outcome: 'sent',
            reasonCode: res.method || 'sent',
            statusMessage: 'Sent'
          }), counts, stats);

          if (stats.sent >= maxPerSession) {
            ctx.stopReason = `Reached batch limit (${maxPerSession} sent).`;
            ctx.stopStatus = 'completed';
            return { foundNew, stopped: true };
          }
          // True pacing interval: subtract confirmation time already elapsed so we don't double-wait
          const remainingDelay = Math.max(0, delayMs - (Date.now() - cycleStart));
          if (remainingDelay > 0) {
            const ok = await waitDelayWithControl(remainingDelay);
            if (!ok) return { foundNew, stopped: true };
          }
        } else if (res.outcome === 'skipped') {
          stats.skipped++;
          emitScanSendItem(scanId, jobId, Object.assign(baseItem, {
            outcome: 'skipped',
            reasonCode: res.reason || 'skipped',
            statusMessage: res.message || ''
          }), counts, stats);
        } else if (res.outcome === 'no_button') {
          // No Add Friend option -> skip silently instead of failing
          stats.skipped++;
          emitScanSendItem(scanId, jobId, Object.assign(baseItem, {
            outcome: 'skipped',
            reasonCode: 'no_add_button',
            statusMessage: ''
          }), counts, stats);
        } else {
          stats.failed++;
          ctx.consecFail++;
          emitScanSendItem(scanId, jobId, Object.assign(baseItem, {
            outcome: 'failed',
            reasonCode: res.reason || 'failed',
            statusMessage: res.message || 'Request failed'
          }), counts, stats);
          if (res.reason === 'unconfirmed_state' && ctx.consecFail >= maxConsecFail) {
            ctx.stopStatus = 'restriction';
            ctx.stopReason = `Stopped after ${ctx.consecFail} consecutive unconfirmed requests.`;
            return { foundNew, stopped: true };
          }
        }
      }

      return { foundNew, stopped: false };
    };

    for (let round = 0; round < maxRounds; round++) {
      if (scanSendControl) break;
      const step = await processVisibleBatch();
      if (step.stopped) break;

      if (!scroller || !scroller.isConnected) {
        scroller = getScrollableContainer(dialog);
      }
      let prevTop = scroller ? scroller.scrollTop : 0;
      const prevH = scroller ? scroller.scrollHeight : 0;
      const prevLinks = dialog.getElementsByTagName('a').length;

      if (scroller && idleRounds >= 1) {
        // Gentle up-then-down nudge to re-trigger Facebook's IntersectionObserver on 10K+ lists
        scroller.scrollTop = Math.max(0, scroller.scrollHeight - Math.max(320, scroller.clientHeight));
        scroller.dispatchEvent(new Event('scroll', { bubbles: false }));
        await sleep(160);
      }
      triggerScrollBottom(dialog, scroller);

      // If scrollTop refused to move AND no new rows yet, try an alternate scrollable container!
      if (scroller && scroller.scrollTop === prevTop && idleRounds >= 1) {
        badScrollers.add(scroller);
        const alt = getScrollableContainer(dialog, badScrollers);
        if (alt) {
          scroller = alt;
          triggerScrollBottom(dialog, scroller);
        }
      }

      // MutationObserver resolves immediately when rows arrive; spinner auto-extends wait
      await waitForDialogUpdate(dialog, scroller, prevH, prevLinks, idleRounds === 0 ? 550 : 1200);

      const curH = scroller ? scroller.scrollHeight : 0;
      const curLinks = dialog.getElementsByTagName('a').length;
      if (step.foundNew > 0 || curH > prevH + 20 || curLinks > prevLinks) {
        idleRounds = 0;
        spinnerStuck = 0;
        lastProgressTs = Date.now();
      } else if (Date.now() - lastProgressTs > 25000) {
        if (!ctx.stopReason) ctx.stopReason = `${category.toUpperCase()} list stopped loading more rows after 25s (scanned ${stats.scanned}).`;
        break;
      } else if (hasLoadingIndicator(dialog)) {
        spinnerStuck++;
        if (spinnerStuck >= 6) {
          if (!ctx.stopReason) ctx.stopReason = `${category.toUpperCase()} list spinner stalled (scanned ${stats.scanned}).`;
          break;
        }
        await sleep(900);
      } else {
        idleRounds++;
        if (idleRounds >= 8) {
          if (!ctx.stopReason) ctx.stopReason = `Reached end of ${category.toUpperCase()} list (scanned ${stats.scanned}).`;
          break;
        }
      }
      if (round === maxRounds - 1 && !ctx.stopReason) {
        ctx.stopReason = `Reached max scroll rounds (${maxRounds}) in ${category.toUpperCase()}.`;
      }
    }
  }

  async function processSinglePassComments(postEl, ctx) {
    const {
      scanId, jobId, selfIds, historySet, seenGlobal, counts, stats,
      delayMs, maxPerSession, maxCommentExpands, maxConsecFail, checkHovercard
    } = ctx;

    // On Reels / some posts, comments panel may need to be opened first
    await tryOpenCommentsDrawer(postEl);
    await trySwitchToAllComments(postEl);
    await expandComments(postEl, Math.min(25, Number(maxCommentExpands) || 20), scanId, counts);

    const nodes = findCommentArticles(postEl);
    if (!nodes.length) {
      return;
    }

    for (const node of nodes) {
      if (scanSendControl) break;
      if (stats.sent >= maxPerSession) {
        ctx.stopReason = `Reached batch limit (${maxPerSession} sent).`;
        ctx.stopStatus = 'completed';
        break;
      }

      const links = Array.from(node.querySelectorAll('a[href]')).filter(isVisible);
      let authorLink = null;
      let authorCanon = null;
      let authorName = '';
      for (const a of links) {
        const text = UrlUtils.cleanDisplayName(a.textContent || '');
        if (!text || text.length < 2 || /^\d+\s*[smhdwy]$|^just now$|^yesterday$/i.test(text)) continue;
        const c = cachedCanonicalize(a.getAttribute('href') || '');
        if (c.isValidUser) {
          authorLink = a;
          authorCanon = c;
          authorName = text;
          break;
        }
      }
      if (!authorLink || !authorCanon) continue;
      if (seenGlobal.has(authorCanon.canonicalId)) {
        stats.duplicates++;
        continue;
      }
      seenGlobal.add(authorCanon.canonicalId);
      counts.comment = (counts.comment || 0) + 1;
      stats.scanned++;

      const baseItem = {
        category: 'comment',
        surface: 'comment',
        canonicalId: authorCanon.canonicalId,
        name: authorName,
        profileUrl: authorCanon.profileUrl,
        avatarUrl: extractAvatarFromRow(node),
        snippet: '',
        rawActionState: 'unknown',
        actionConfidence: 'hovercard'
      };

      if (selfIds && selfIds.has(authorCanon.canonicalId)) {
        stats.ineligible++;
        emitScanSendItem(scanId, jobId, Object.assign(baseItem, { outcome: 'ineligible', reasonCode: 'self', statusMessage: 'Your own profile' }), counts, stats);
        continue;
      }
      if (historySet && historySet.has(authorCanon.canonicalId)) {
        stats.ineligible++;
        emitScanSendItem(scanId, jobId, Object.assign(baseItem, { outcome: 'ineligible', reasonCode: 'already_sent_history', statusMessage: 'Already sent previously' }), counts, stats);
        continue;
      }

      const preRest = checkRestrictionSignals(null);
      if (preRest.restricted) {
        ctx.restriction = preRest;
        ctx.stopStatus = 'restriction';
        ctx.stopReason = preRest.label;
        break;
      }

      const baseline = snapshotAlertTexts();
      const cycleStart = Date.now();
      let action = findRowActionInfo(node, true, false);
      let res;
      if (action.state === 'add_friend' && action.button) {
        res = await clickAndVerifyAddFriend(action.button, node, baseline, authorName, postEl);
      } else if (action.state === 'request_pending' || action.state === 'already_friend' || action.state === 'incoming_request') {
        res = { outcome: 'skipped', reason: action.state, message: '' };
      } else if (checkHovercard) {
        try { authorLink.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) { /* ignore */ }
        await sleep(80);
        // Trigger hover on both the anchor and inner span (Facebook React attaches listeners to inner text nodes!)
        const innerSpan = authorLink.querySelector('span, strong');
        if (innerSpan) triggerHover(innerSpan);
        // Pass postEl (if modal dialog) as excludeDialog so we NEVER confuse the post modal for a hovercard
        const excludeEl = postEl && postEl.getAttribute && postEl.getAttribute('role') === 'dialog' ? postEl : null;
        res = await tryHovercardAddFriend(authorLink, authorCanon.canonicalId, baseline, authorName, excludeEl);
        if (innerSpan) clearHover(innerSpan);
      } else {
        res = { outcome: 'no_button', reason: 'no_add_button', message: 'No inline Add Friend button' };
      }

      if (res.outcome === 'restriction') {
        stats.failed++;
        ctx.restriction = res.restriction || { label: 'Facebook restricted further friend requests.' };
        ctx.stopStatus = 'restriction';
        ctx.stopReason = ctx.restriction.label;
        emitScanSendItem(scanId, jobId, Object.assign(baseItem, { outcome: 'failed', reasonCode: ctx.restriction.code || 'restriction', statusMessage: ctx.restriction.label }), counts, stats);
        break;
      }
      if (res.outcome === 'sent') {
        stats.sent++;
        ctx.consecFail = 0;
        emitScanSendItem(scanId, jobId, Object.assign(baseItem, { outcome: 'sent', reasonCode: res.method || 'sent', statusMessage: 'Sent' }), counts, stats);
        if (stats.sent >= maxPerSession) {
          ctx.stopReason = `Reached batch limit (${maxPerSession} sent).`;
          ctx.stopStatus = 'completed';
          break;
        }
        const remainingDelay = Math.max(0, delayMs - (Date.now() - cycleStart));
        if (remainingDelay > 0 && !(await waitDelayWithControl(remainingDelay))) break;
      } else if (res.outcome === 'skipped' || res.outcome === 'no_button') {
        stats.skipped++;
        emitScanSendItem(scanId, jobId, Object.assign(baseItem, { outcome: 'skipped', reasonCode: res.reason || 'no_add_button', statusMessage: '' }), counts, stats);
      } else {
        stats.failed++;
        if (res.reason === 'unconfirmed_state') ctx.consecFail++;
        emitScanSendItem(scanId, jobId, Object.assign(baseItem, { outcome: 'failed', reasonCode: res.reason || 'failed', statusMessage: res.message || '' }), counts, stats);
        if (res.reason === 'unconfirmed_state' && ctx.consecFail >= maxConsecFail) {
          ctx.stopStatus = 'restriction';
          ctx.stopReason = `Stopped after ${ctx.consecFail} consecutive unconfirmed requests.`;
          break;
        }
      }
    }
  }

  async function runScanAndSend(payload) {
    const { scanId, jobId, settings, scanCategories, historyIds } = payload;
    scanSendControl = null;
    cancelScanFlag = false;
    finishPartialFlag = false;

    const health = checkPageHealth();
    if (!health.ok) return health;

    await sleep(150);
    await closeDialogsAndWait();

    const enabledSet = new Set(Array.isArray(scanCategories) && scanCategories.length ? scanCategories : CATEGORIES.map((c) => c.id));
    const selectedReactions = REACTION_CATEGORIES.filter((c) => enabledSet.has(c));
    const wantShares = enabledSet.has('share');
    const wantComments = enabledSet.has('comment');

    const postEl = getPostContainer();
    const selfIds = detectSelfIdentity();
    const counts = {};
    const reportedCounts = {};
    for (const c of CATEGORIES) counts[c.id] = 0;
    const warnings = [];
    const stats = { scanned: 0, sent: 0, failed: 0, skipped: 0, duplicates: 0, unidentified: 0, ineligible: 0 };

    const ctx = {
      scanId,
      jobId,
      selfIds,
      historySet: new Set(historyIds || []),
      seenGlobal: new Set(),
      counts,
      stats,
      delayMs: Math.max(1.5, Number(settings && settings.delaySeconds) || 2.5) * 1000,
      maxPerSession: Math.max(1, Number(settings && settings.maxPerSession) || 40),
      maxScrollRounds: Number(settings && settings.maxScrollRounds) || 250,
      maxCommentExpands: Number(settings && settings.maxCommentExpands) || 40,
      maxConsecFail: Math.max(1, Number(settings && settings.maxConsecutiveFailures) || 2),
      checkHovercard: Boolean(!settings || settings.checkHovercard !== false),
      consecFail: 0,
      restriction: null,
      stopStatus: 'completed',
      stopReason: ''
    };

    try {
      // 1. Single-pass Reactions (scan & click Add Friend right on each visible row!)
      if (selectedReactions.length > 0 && !scanSendControl && !ctx.restriction && stats.sent < ctx.maxPerSession) {
        const trigger = findReactionsTrigger(postEl);
        if (trigger) {
          safeClick(trigger);
          const { dialog, restriction } = await waitForDialog('reaction', 6500);
          if (restriction) {
            ctx.restriction = restriction;
            ctx.stopStatus = 'restriction';
            ctx.stopReason = restriction.label;
          } else if (dialog) {
            await sleep(250);
            const tabMap = await findAvailableReactionTabs(dialog);
            for (const cat of selectedReactions) {
              if (scanSendControl || ctx.restriction || stats.sent >= ctx.maxPerSession) break;
              const entry = tabMap[cat];
              if (!entry) {
                warnings.push(`${cat.toUpperCase()} tab not found on this post.`);
                continue;
              }
              if (entry.inMoreMenu && entry.moreTab) {
                safeClick(entry.moreTab);
                await sleep(250);
                const menuItems = Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"], [role="menu"] [role="menuitemradio"], [role="listbox"] [role="option"]')).filter(isVisible);
                const target = menuItems.find((mi) => detectReactionFromTab(mi) === cat);
                if (!target) { pressEscape(); continue; }
                const tc = parseCompactCount(target.getAttribute('aria-label') || target.textContent || '');
                if (tc > 0) reportedCounts[cat] = tc;
                safeClick(target);
              } else {
                const fresh = findAvailableReactionTabsNoMenu(dialog);
                const target = fresh[cat] || entry.el;
                const tc = parseCompactCount(target.getAttribute('aria-label') || target.textContent || '');
                if (tc > 0) reportedCounts[cat] = tc;
                safeClick(target);
                for (let t = 0; t < 10; t++) {
                  if (target.getAttribute('aria-selected') === 'true') break;
                  await sleep(80);
                }
              }
              await sleep(140);
              await processSinglePassDialog(dialog, cat, 'reaction', ctx);
            }
            await closeDialogsAndWait();
          } else {
            warnings.push('Could not open reactions dialog.');
          }
        } else {
          warnings.push('Could not find reactions button on this post.');
        }
      }

      // 2. Single-pass Shares
      if (wantShares && !scanSendControl && !ctx.restriction && stats.sent < ctx.maxPerSession) {
        const trigger = findSharesTrigger(postEl);
        if (trigger) {
          const tc = parseCompactCount(trigger.getAttribute('aria-label') || trigger.textContent || '');
          if (tc > 0) reportedCounts.share = tc;
          safeClick(trigger);
          const { dialog, restriction } = await waitForDialog('share', 6000);
          if (restriction) {
            ctx.restriction = restriction;
            ctx.stopStatus = 'restriction';
            ctx.stopReason = restriction.label;
          } else if (dialog) {
            await sleep(200);
            await processSinglePassDialog(dialog, 'share', 'share', ctx);
            await closeDialogsAndWait();
          }
        }
      }

      // 3. Single-pass Comments
      if (wantComments && !scanSendControl && !ctx.restriction && stats.sent < ctx.maxPerSession) {
        await processSinglePassComments(postEl, ctx);
      }

      if (scanSendControl === 'stop') {
        ctx.stopStatus = 'stopped_user';
        ctx.stopReason = 'Stopped by user. Progress saved.';
      } else if (scanSendControl === 'pause') {
        ctx.stopStatus = 'paused';
        ctx.stopReason = 'Paused by user. Progress saved.';
      }

      return {
        ok: true,
        resolvedUrl: location.href,
        postTitle: document.title || '',
        counts,
        reportedCounts,
        stats,
        warnings,
        stopStatus: ctx.stopStatus,
        stopReason: ctx.stopReason,
        restriction: ctx.restriction
      };
    } catch (err) {
      await closeDialogsAndWait();
      return {
        ok: false,
        errorType: 'error',
        message: err && err.message ? err.message : 'Scan & Send failed.',
        stats,
        counts
      };
    } finally {
      scanSendControl = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Message Listener
  // ---------------------------------------------------------------------------
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.type) return false;

    if (message.type === MSG.CS_PING) {
      sendResponse({ ok: true, url: location.href });
      return false;
    }

    if (message.type === MSG.CS_CHECK_PAGE) {
      sendResponse(checkPageHealth());
      return false;
    }

    if (message.type === MSG.CS_CHECK_RESTRICTION) {
      sendResponse(checkRestrictionSignals(null));
      return false;
    }

    if (message.type === MSG.CS_CANCEL_SCAN) {
      cancelScanFlag = true;
      scanSendControl = 'stop';
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === MSG.CS_JOB_CONTROL) {
      scanSendControl = message.action || 'stop';
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === MSG.CS_FINISH_SCAN_PARTIAL) {
      finishPartialFlag = true;
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === MSG.CS_CLOSE_DIALOGS) {
      closeDialogsAndWait().then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: true }));
      return true;
    }

    if (message.type === MSG.CS_SCAN_POST) {
      runFullScan(message.payload || {})
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, errorType: 'error', message: err && err.message ? err.message : 'Scan failed.' }));
      return true;
    }

    if (message.type === MSG.CS_SCAN_AND_SEND) {
      runScanAndSend(message.payload || {})
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, errorType: 'error', message: err && err.message ? err.message : 'Scan & Send failed.' }));
      return true;
    }

    if (message.type === MSG.CS_SEND_FRIEND_REQUEST) {
      processSingleFriendRequest(message.payload || {})
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ outcome: 'failed', reason: 'error', message: err && err.message ? err.message : 'Unexpected content script error.' }));
      return true;
    }

    return false;
  });
})();
