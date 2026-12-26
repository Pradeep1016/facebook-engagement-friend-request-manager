(function (root) {
  'use strict';

  const ns = (root.FBEFM = root.FBEFM || {});

  const CATEGORIES = [
    { id: 'like', label: 'Like', group: 'reaction', color: '#1877F2', bg: '#EBF4FF', border: '#BFDBFE', symbol: '👍' },
    { id: 'love', label: 'Love', group: 'reaction', color: '#E11D48', bg: '#FFF1F2', border: '#FECDD3', symbol: '❤️' },
    { id: 'care', label: 'Care', group: 'reaction', color: '#D97706', bg: '#FFFBEB', border: '#FDE68A', symbol: '🤗' },
    { id: 'haha', label: 'Haha', group: 'reaction', color: '#CA8A04', bg: '#FEFCE8', border: '#FEF08A', symbol: '😆' },
    { id: 'wow', label: 'Wow', group: 'reaction', color: '#B45309', bg: '#FFF7ED', border: '#FED7AA', symbol: '😮' },
    { id: 'sad', label: 'Sad', group: 'reaction', color: '#2563EB', bg: '#EFF6FF', border: '#BFDBFE', symbol: '😢' },
    { id: 'angry', label: 'Angry', group: 'reaction', color: '#DC2626', bg: '#FEF2F2', border: '#FECACA', symbol: '😡' },
    { id: 'share', label: 'Share', group: 'engagement', color: '#0D9488', bg: '#F0FDFA', border: '#99F6E4', symbol: '↗' },
    { id: 'comment', label: 'Comment', group: 'engagement', color: '#4F46E5', bg: '#EEF2FF', border: '#C7D2FE', symbol: '💬' }
  ];

  const CATEGORY_MAP = {};
  for (const cat of CATEGORIES) {
    CATEGORY_MAP[cat.id] = cat;
  }

  const REACTION_CATEGORIES = ['like', 'love', 'care', 'haha', 'wow', 'sad', 'angry'];

  const PROFILE_STATUS = {
    ELIGIBLE: 'eligible',
    SENT: 'sent',
    FAILED: 'failed',
    SKIPPED: 'skipped',
    EXCLUDED_DUPLICATE: 'excluded_duplicate',
    EXCLUDED_UNIDENTIFIED: 'excluded_unidentified',
    EXCLUDED_INELIGIBLE: 'excluded_ineligible'
  };

  const INELIGIBLE_REASONS = {
    self: 'Your own profile',
    already_friend: 'Already friends',
    request_pending: 'Friend request already sent',
    incoming_request: 'Incoming friend request (Confirm)',
    already_sent_history: 'Already sent in a previous session',
    non_user_entity: 'Page, group, or non-person link',
    unavailable: 'Unavailable or deactivated account',
    follow_only: 'Follow only (Add Friend unavailable)',
    no_add_button: 'No inline Add Friend button available on post',
    anonymous: 'Anonymous or unidentified user',
    invalid_url: 'Missing or invalid profile URL',
    duplicate_category: 'Duplicate entry in same category',
    duplicate_selected: 'Already counted in another selected category'
  };

  const JOB_STATUS = {
    IDLE: 'idle',
    RUNNING: 'running',
    PAUSED: 'paused',
    COMPLETED: 'completed',
    STOPPED_USER: 'stopped_user',
    STOPPED_RESTRICTION: 'stopped_restriction',
    STOPPED_ERRORS: 'stopped_errors',
    FAILED: 'failed'
  };

  const DEFAULT_SETTINGS = {
    delaySeconds: 2.5,
    maxPerSession: 40,
    maxScrollRounds: 250,
    maxCommentExpands: 40,
    focusTabDuringScan: true,
    focusTabDuringSending: true,
    scanCategories: ['like', 'love', 'care', 'haha', 'wow', 'sad', 'angry', 'share', 'comment'],
    checkHovercard: true,
    maxConsecutiveFailures: 2,
    excludePreviouslySent: true,
    keepPostTabOpen: true
  };

  const RESTRICTION_PATTERNS = [
    { code: 'action_blocked', label: 'Action blocked by Facebook', regex: /\b(action blocked|you(?:'|’)re temporarily blocked|you(?:'|’)ve been temporarily blocked|temporarily blocked from (?:using|performing|sending))/i },
    { code: 'feature_restricted', label: 'Feature temporarily restricted', regex: /\byou can(?:'|’)t use this feature right now\b/i },
    { code: 'rate_limit', label: 'Facebook rate limit reached', regex: /\bwe limit how often you can (?:post|comment|do other things|add friends|send)\b/i },
    { code: 'request_refused', label: 'Friend request refused by Facebook', regex: /\b(?:you can(?:'|’)t send (?:this )?friend request|can(?:'|’)t send request|couldn(?:'|’)t send friend request|can(?:'|’)t add friend right now|unable to send friend request|reached the (?:friend request|sending) limit|too many friend requests)\b/i },
    { code: 'know_person_warning', label: 'Facebook friend request warning', regex: /\b(?:only send friend requests to people you know|do you know this person personally|people you don(?:'|’)t know|may not know this person|send requests to people you know)\b/i },
    { code: 'account_restricted', label: 'Account restricted', regex: /\byour account (?:is|has been) restricted\b/i },
    { code: 'security_check', label: 'Security verification / checkpoint', regex: /\b(?:help us confirm (?:it(?:'|’)s|that it is) you|confirm you(?:'|’)re human|security check required|verify your identity|suspicious activity)\b/i },
    { code: 'slow_down', label: 'Facebook asked to slow down', regex: /\b(?:slow down|you(?:'|’)re going too fast|please wait before trying again|try again later)\b/i },
    { code: 'login_required', label: 'Facebook session logged out', regex: /\byou must log in to continue\b/i }
  ];

  const MSG = {
    // Dashboard/Popup -> Service Worker
    START_SCAN: 'FBEFM_START_SCAN',
    START_SCAN_AND_SEND: 'FBEFM_START_SCAN_AND_SEND',
    CANCEL_SCAN: 'FBEFM_CANCEL_SCAN',
    FINISH_SCAN_PARTIAL: 'FBEFM_FINISH_SCAN_PARTIAL',
    START_JOB: 'FBEFM_START_JOB',
    PAUSE_JOB: 'FBEFM_PAUSE_JOB',
    RESUME_JOB: 'FBEFM_RESUME_JOB',
    RETRY_FAILED_JOB: 'FBEFM_RETRY_FAILED_JOB',
    STOP_JOB: 'FBEFM_STOP_JOB',
    GET_RUNTIME_STATE: 'FBEFM_GET_RUNTIME_STATE',
    OPEN_DASHBOARD: 'FBEFM_OPEN_DASHBOARD',
    FOCUS_POST_TAB: 'FBEFM_FOCUS_POST_TAB',
    SETTINGS_UPDATED: 'FBEFM_SETTINGS_UPDATED',

    // Service Worker -> Content Script
    CS_PING: 'FBEFM_CS_PING',
    CS_CHECK_PAGE: 'FBEFM_CS_CHECK_PAGE',
    CS_SCAN_POST: 'FBEFM_CS_SCAN_POST',
    CS_SCAN_AND_SEND: 'FBEFM_CS_SCAN_AND_SEND',
    CS_JOB_CONTROL: 'FBEFM_CS_JOB_CONTROL',
    CS_CANCEL_SCAN: 'FBEFM_CS_CANCEL_SCAN',
    CS_FINISH_SCAN_PARTIAL: 'FBEFM_CS_FINISH_SCAN_PARTIAL',
    CS_PREPARE_SURFACE: 'FBEFM_CS_PREPARE_SURFACE',
    CS_SEND_FRIEND_REQUEST: 'FBEFM_CS_SEND_FRIEND_REQUEST',
    CS_CHECK_RESTRICTION: 'FBEFM_CS_CHECK_RESTRICTION',
    CS_CLOSE_DIALOGS: 'FBEFM_CS_CLOSE_DIALOGS',

    // Content Script -> Service Worker / Broadcast -> Dashboard
    SCAN_PROGRESS: 'FBEFM_SCAN_PROGRESS',
    SCAN_SEND_ITEM: 'FBEFM_SCAN_SEND_ITEM',
    SCAN_COMPLETE: 'FBEFM_SCAN_COMPLETE',
    SCAN_ERROR: 'FBEFM_SCAN_ERROR',
    JOB_UPDATED: 'FBEFM_JOB_UPDATED',
    STATE_UPDATED: 'FBEFM_STATE_UPDATED'
  };

  ns.Constants = {
    DB_NAME: 'FBEFM_DB',
    DB_VERSION: 1,
    CATEGORIES,
    CATEGORY_MAP,
    REACTION_CATEGORIES,
    PROFILE_STATUS,
    INELIGIBLE_REASONS,
    JOB_STATUS,
    DEFAULT_SETTINGS,
    RESTRICTION_PATTERNS,
    MSG
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
