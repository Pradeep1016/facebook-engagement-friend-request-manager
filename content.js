(function () {
  'use strict';

  if (window.__FB_AUTO_ADD__) return;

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

    clickedSet.add(btn);
    lastClickAt = Date.now();
    clickButton(btn);
    state.clicked++;
    state.status = `Clicked ${state.clicked} button${state.clicked === 1 ? '' : 's'}`;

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
