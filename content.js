(function () {
  'use strict';

  if (window.__FB_AUTO_ADD__) return;

  const RESTRICTION_PATTERNS = [
    /\b(action blocked|you(?:'|’)re temporarily blocked|you(?:'|’)ve been temporarily blocked|temporarily blocked)\b/i,
    /\byou can(?:'|’)t use this feature right now\b/i,
    /\bwe limit how often you can\b/i,
    /\b(?:can(?:'|’)t send(?: this)?(?: friend)? request|couldn(?:'|’)t send friend request|can(?:'|’)t add friend right now|unable to send friend request|too many friend requests)\b/i,
    /\b(?:may not know this person|only send friend requests to people you know|do you know this person personally|send requests to people you know)\b/i,
    /\byour account (?:is|has been) restricted\b/i,
    /\b(?:help us confirm (?:it(?:'|’)s|that it is) you|confirm you(?:'|’)re human|security check|verify your identity|suspicious activity)\b/i,
    /\b(?:slow down|you(?:'|’)re going too fast|please wait before trying again|try again later)\b/i,
    /\byou must log in to continue\b/i
  ];

  const RESTRICTED_URL_RE = /\/(?:checkpoint|login(?:\.php)?|recover|disabled|suspended)\b/i;
  const ADD_FRIEND_RE = /\b(?:add friend|add as friend|send friend request)\b/i;
  const NOT_ADD_RE = /\b(?:cancel|remove|confirm|delete|unfriend|follow|following|message)\b/i;

  const state = {
    running: false,
    clicked: 0,
    delayMs: 2000,
    status: 'Idle',
    stoppedByRestriction: false
  };

  let timerId = null;
  let observer = null;
  let clickedSet = new WeakSet();
  let lastClickAt = 0;

  function norm(s) {
    return (s || '').replace(/\s+/g, ' ').trim();
  }

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function isInViewport(el) {
    const r = el.getBoundingClientRect();
    const vh = window.innerHeight || document.documentElement.clientHeight;
    const vw = window.innerWidth || document.documentElement.clientWidth;
    return r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
  }

  function detectRestriction(baselineAlerts) {
    if (RESTRICTED_URL_RE.test(location.pathname)) {
      return 'Stopped: redirected to login or checkpoint page.';
    }

    const captchas = document.querySelectorAll('iframe[src*="captcha" i], iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="arkose" i]');
    for (const f of captchas) {
      if (isVisible(f)) return 'Stopped: security verification / CAPTCHA detected.';
    }

    const nodes = document.querySelectorAll('[role="alertdialog"], [role="alert"], [aria-live="assertive"], [role="dialog"]');
    for (const n of nodes) {
      if (!isVisible(n)) continue;
      // Skip post viewer modal with comment box so post text never causes false stops
      if (n.querySelector('[contenteditable="true"][role="textbox"], [aria-label*="Write a comment" i]')) continue;
      const txt = norm(n.textContent || '');
      if (!txt || txt.length < 10) continue;
      // Skip large list dialogs (reactions / shares)
      if (n.getAttribute('role') === 'dialog' && txt.length > 450 && n.querySelectorAll('a[href*="/profile.php"], a[href*="/user/"]').length >= 2) {
        continue;
      }
      const sig = txt.slice(0, 260);
      if (baselineAlerts && baselineAlerts.has(sig)) continue;
      for (const rx of RESTRICTION_PATTERNS) {
        if (rx.test(txt)) {
          return 'Stopped: Facebook restriction or refusal detected.';
        }
      }
    }
    return null;
  }

  function snapshotAlerts() {
    const set = new Set();
    const nodes = document.querySelectorAll('[role="alertdialog"], [role="alert"], [aria-live="assertive"], [role="dialog"]');
    for (const n of nodes) {
      if (!isVisible(n)) continue;
      const t = norm(n.textContent || '');
      if (t) set.add(t.slice(0, 260));
    }
    return set;
  }

  function getSearchRoot() {
    // If a popup list dialog (reactions, shares, etc.) or hovercard is open, prefer it first
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(isVisible);
    for (let i = dialogs.length - 1; i >= 0; i--) {
      const d = dialogs[i];
      const hasAdd = Array.from(d.querySelectorAll('[role="button"], button')).some(isAddFriendButton);
      if (hasAdd) return d;
    }
    return document;
  }

  function isAddFriendButton(btn) {
    if (!btn || clickedSet.has(btn)) return false;
    if (btn.getAttribute('aria-hidden') === 'true') return false;
    if (btn.getAttribute('aria-disabled') === 'true' || btn.disabled) return false;
    const aria = norm(btn.getAttribute('aria-label') || '');
    const txt = norm(btn.textContent || '');
    if (NOT_ADD_RE.test(aria) || NOT_ADD_RE.test(txt)) return false;
    if (!ADD_FRIEND_RE.test(aria) && !ADD_FRIEND_RE.test(txt)) return false;
    return isVisible(btn);
  }

  function findVisibleAddFriendButton() {
    const root = getSearchRoot();
    const buttons = root.querySelectorAll('[role="button"], button');
    let firstVisible = null;
    for (let i = 0; i < buttons.length; i++) {
      const raw = buttons[i];
      const btn = raw.closest('[role="button"], button') || raw;
      if (!isAddFriendButton(btn)) continue;
      if (isInViewport(btn)) return btn;
      if (!firstVisible) firstVisible = btn;
    }
    return null;
  }

  function clickButton(el) {
    const r = el.getBoundingClientRect();
    const cx = r.left + Math.max(1, r.width / 2);
    const cy = r.top + Math.max(1, r.height / 2);
    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: cx,
      clientY: cy,
      button: 0
    };
    try {
      if (typeof PointerEvent !== 'undefined') {
        el.dispatchEvent(new PointerEvent('pointerover', Object.assign({}, base, { buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true })));
        el.dispatchEvent(new PointerEvent('pointerdown', Object.assign({}, base, { buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true })));
      }
      el.dispatchEvent(new MouseEvent('mousedown', Object.assign({}, base, { buttons: 1 })));
      if (typeof el.focus === 'function') {
        try { el.focus({ preventScroll: true }); } catch (_) { el.focus(); }
      }
      if (typeof PointerEvent !== 'undefined') {
        el.dispatchEvent(new PointerEvent('pointerup', Object.assign({}, base, { buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true })));
      }
      el.dispatchEvent(new MouseEvent('mouseup', Object.assign({}, base, { buttons: 0 })));
      el.click();
    } catch (_) {
      el.click();
    }
  }

  function stopWithReason(reason, isRestriction) {
    state.running = false;
    state.status = reason;
    state.stoppedByRestriction = Boolean(isRestriction);
    if (timerId) {
      clearTimeout(timerId);
      timerId = null;
    }
    if (observer) {
      observer.disconnect();
      observer = null;
    }
  }

  function scheduleNext(ms) {
    if (!state.running) return;
    if (timerId) clearTimeout(timerId);
    timerId = setTimeout(tick, ms);
  }

  function tick() {
    if (!state.running) return;

    const preRest = detectRestriction(null);
    if (preRest) {
      stopWithReason(preRest, true);
      return;
    }

    const now = Date.now();
    const waitLeft = state.delayMs - (now - lastClickAt);
    if (waitLeft > 0) {
      scheduleNext(waitLeft);
      return;
    }

    const btn = findVisibleAddFriendButton();
    if (!btn) {
      state.status = 'Watching for Add Friend button…';
      scheduleNext(300);
      return;
    }

    const baseline = snapshotAlerts();
    clickedSet.add(btn);
    lastClickAt = Date.now();
    clickButton(btn);
    state.clicked++;
    state.status = `Clicked ${state.clicked} button${state.clicked === 1 ? '' : 's'}`;

    // Check shortly after click for any Facebook restriction/refusal dialog
    setTimeout(() => {
      if (!state.running) return;
      const postRest = detectRestriction(baseline);
      if (postRest) {
        stopWithReason(postRest, true);
      }
    }, 500);

    scheduleNext(state.delayMs);
  }

  function start(delaySeconds) {
    const ms = Math.max(1500, Math.round((Number(delaySeconds) || 2) * 1000));
    state.delayMs = ms;
    state.running = true;
    state.stoppedByRestriction = false;
    state.status = 'Watching for Add Friend button…';

    if (!observer) {
      observer = new MutationObserver(() => {
        if (!state.running) return;
        const rest = detectRestriction(null);
        if (rest) {
          stopWithReason(rest, true);
          return;
        }
        if (Date.now() - lastClickAt >= state.delayMs) {
          scheduleNext(80);
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }

    scheduleNext(50);
    return getStatus();
  }

  function stop() {
    stopWithReason('Stopped', false);
    return getStatus();
  }

  function reset() {
    stop();
    state.clicked = 0;
    state.status = 'Idle';
    clickedSet = new WeakSet();
    lastClickAt = 0;
    return getStatus();
  }

  function getStatus() {
    return Object.assign({}, state);
  }

  window.__FB_AUTO_ADD__ = { start, stop, reset, getStatus };
})();
