(function (root) {
  'use strict';

  const ns = (root.FBEFM = root.FBEFM || {});

  const FB_HOSTS = new Set([
    'facebook.com',
    'www.facebook.com',
    'web.facebook.com',
    'm.facebook.com',
    'mbasic.facebook.com',
    'touch.facebook.com'
  ]);

  const NON_USER_PATH_PREFIXES = new Set([
    'groups', 'pages', 'events', 'watch', 'reel', 'reels', 'photo', 'photos',
    'video', 'videos', 'marketplace', 'hashtag', 'search', 'help', 'policies',
    'privacy', 'terms', 'settings', 'notifications', 'messages', 'friends',
    'bookmarks', 'gaming', 'saved', 'memories', 'ads', 'business', 'plugins',
    'sharer', 'sharer.php', 'login', 'login.php', 'recover', 'checkpoint',
    'story.php', 'permalink.php', 'share', 'l.php', 'ajax', 'api', 'dialog',
    'home.php', 'index.php', 'feed', 'stories', 'live', 'fundraisers', 'weather',
    'offers', 'jobs', 'places', 'local', 'community', 'notes', 'about', 'legal',
    'communitystandards', 'support', 'payments', 'billing', 'ad_center',
    'professional_dashboard', 'meta', 'reg', 'r.php', 'public', 'profile',
    'directory', 'browse', 'discover', 'trending', 'shows', 'movies', 'music',
    'books', 'sports', 'news', 'covid', 'campus', 'dating', 'avatar', 'emoji',
    'stickers', 'media', 'flx', 'nt', 'ufi', 'comment', 'comments', 'reactions',
    'shares', 'logout.php', 'zero', 'lite', 'free', 'fb', 'favicon.ico',
    'manifest.json', 'sitemap', 'robots.txt', 'me'
  ]);

  const TRACKING_PARAMS = new Set([
    '__cft__', '__tn__', 'fref', 'ref', 'refid', 'ref_type', 'mibextid',
    'comment_id', 'reply_comment_id', 'notif_id', 'notif_t', 'acontext',
    'paipv', 'eav', 'rdid', 'share_url', 'locale', 'sfnsn', 'hc_ref', 'hc_location',
    'eid', 'dti', 'extragetparams', 'source', 's', 'tracking', 'fbclid',
    '__xts__', 'set', 'type', 'theater', 'ifg', 'sk', 'entry_point', 'av'
  ]);

  const UNIDENTIFIED_NAME_PATTERNS = [
    /^facebook user$/i,
    /^anonymous participant$/i,
    /^anonymous member$/i,
    /^unknown(?: user)?$/i,
    /^deleted(?: user| account)?$/i,
    /^unavailable$/i,
    /^\d+\s*[smhdwy]$/i,
    /^[\d.,kmKM+\s]+$/,
    /^[·•\-–—|.,:;!?]+$/
  ];

  const RESTRICTED_URL_REGEX = /\/(?:checkpoint|login(?:\.php)?|recover|disabled|suspended|security\/twofactor)\b/i;

  function isFacebookHost(hostname) {
    if (!hostname) return false;
    const h = hostname.toLowerCase();
    return FB_HOSTS.has(h) || h.endsWith('.facebook.com') || h === 'fb.watch';
  }

  function toDesktopOrigin(urlObj) {
    const h = urlObj.hostname.toLowerCase();
    if (h === 'web.facebook.com') return 'https://web.facebook.com';
    return 'https://www.facebook.com';
  }

  function cleanQueryParams(urlObj, keepKeys) {
    const kept = new URLSearchParams();
    for (const [k, v] of urlObj.searchParams.entries()) {
      if (keepKeys) {
        if (keepKeys.has(k)) kept.set(k, v);
        continue;
      }
      const lower = k.toLowerCase();
      if (TRACKING_PARAMS.has(lower) || lower.startsWith('__cft__') || lower.startsWith('__xts__') || lower.startsWith('utm_')) {
        continue;
      }
      kept.set(k, v);
    }
    return kept;
  }

  function parseFacebookPostUrl(input) {
    const raw = (input || '').trim();
    if (!raw) {
      return { valid: false, error: 'Please paste a Facebook post URL.' };
    }

    let candidate = raw;
    if (!/^https?:\/\//i.test(candidate)) {
      if (/^(?:www\.|web\.|m\.)?facebook\.com\//i.test(candidate)) {
        candidate = 'https://' + candidate;
      } else {
        return { valid: false, error: 'Enter a valid Facebook post URL (starting with https://www.facebook.com/...).' };
      }
    }

    let parsed;
    try {
      parsed = new URL(candidate);
    } catch (_) {
      return { valid: false, error: 'The URL format is invalid.' };
    }

    if (!isFacebookHost(parsed.hostname)) {
      return { valid: false, error: 'Only Facebook URLs (facebook.com) are supported.' };
    }

    const origin = toDesktopOrigin(parsed);
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    const lowerPath = pathname.toLowerCase();

    if (lowerPath === '/' || lowerPath === '/home.php' || lowerPath === '/index.php') {
      return { valid: false, error: 'Please paste a direct link to a specific Facebook post, not the homepage.' };
    }

    if (RESTRICTED_URL_REGEX.test(lowerPath)) {
      return { valid: false, error: 'That URL points to a Facebook login, recovery, or checkpoint page.' };
    }

    let postType = 'post';
    let postKey = '';
    let desktopUrl = '';

    let m;
    if ((m = pathname.match(/^\/groups\/([^/]+)\/(?:posts|permalink)\/([^/?#]+)/i))) {
      postType = 'group_post';
      postKey = `group:${m[1]}:${m[2]}`;
      desktopUrl = `${origin}/groups/${m[1]}/posts/${m[2]}/`;
    } else if ((m = pathname.match(/^\/groups\/([^/]+)$/i)) && parsed.searchParams.get('multi_permalinks')) {
      const mp = parsed.searchParams.get('multi_permalinks');
      postType = 'group_post';
      postKey = `group:${m[1]}:${mp}`;
      desktopUrl = `${origin}/groups/${m[1]}/posts/${mp}/`;
    } else if (lowerPath === '/' && (parsed.searchParams.get('story_fbid') || parsed.searchParams.get('fbid'))) {
      const fbid = parsed.searchParams.get('story_fbid') || parsed.searchParams.get('fbid');
      const ownerId = parsed.searchParams.get('id');
      postType = 'permalink';
      postKey = `story:${ownerId || 'u'}:${fbid}`;
      const q = new URLSearchParams();
      q.set('story_fbid', fbid);
      if (ownerId) q.set('id', ownerId);
      desktopUrl = `${origin}/permalink.php?${q.toString()}`;
    } else if ((m = pathname.match(/^\/([^/]+)\/posts\/([^/?#]+)/i))) {
      postType = 'post';
      postKey = `post:${m[1].toLowerCase()}:${m[2]}`;
      desktopUrl = `${origin}/${m[1]}/posts/${m[2]}`;
    } else if ((m = pathname.match(/^\/posts\/([^/?#]+)/i))) {
      postType = 'post';
      postKey = `post:${m[1]}`;
      desktopUrl = `${origin}/posts/${m[1]}`;
    } else if (lowerPath === '/permalink.php' || lowerPath === '/story.php') {
      const fbid = parsed.searchParams.get('story_fbid') || parsed.searchParams.get('fbid');
      const ownerId = parsed.searchParams.get('id');
      if (!fbid) {
        return { valid: false, error: 'This permalink URL is missing the post ID (story_fbid).' };
      }
      postType = 'permalink';
      postKey = `story:${ownerId || 'u'}:${fbid}`;
      const q = new URLSearchParams();
      q.set('story_fbid', fbid);
      if (ownerId) q.set('id', ownerId);
      desktopUrl = `${origin}/permalink.php?${q.toString()}`;
    } else if (lowerPath === '/photo' || lowerPath === '/photo.php') {
      const fbid = parsed.searchParams.get('fbid');
      if (!fbid) {
        return { valid: false, error: 'This photo URL is missing its fbid parameter.' };
      }
      postType = 'photo';
      postKey = `photo:${fbid}`;
      const q = new URLSearchParams();
      q.set('fbid', fbid);
      const setParam = parsed.searchParams.get('set');
      if (setParam) q.set('set', setParam);
      desktopUrl = `${origin}/photo/?${q.toString()}`;
    } else if (lowerPath === '/watch' || lowerPath === '/watch/') {
      const v = parsed.searchParams.get('v');
      if (!v) {
        return { valid: false, error: 'This Watch URL is missing its video ID (?v=...).' };
      }
      postType = 'video';
      postKey = `video:${v}`;
      desktopUrl = `${origin}/watch/?v=${encodeURIComponent(v)}`;
    } else if ((m = pathname.match(/^\/([^/]+)\/videos\/(?:[^/]+\/)?(\d+)/i))) {
      postType = 'video';
      postKey = `video:${m[2]}`;
      desktopUrl = `${origin}/${m[1]}/videos/${m[2]}/`;
    } else if ((m = pathname.match(/^\/reel\/([^/?#]+)/i))) {
      postType = 'reel';
      postKey = `reel:${m[1]}`;
      desktopUrl = `${origin}/reel/${m[1]}/`;
    } else if ((m = pathname.match(/^\/share\/(?:(p|v|r)\/)?([^/?#]+)/i))) {
      postType = 'share_link';
      postKey = `share:${m[1] || 'x'}:${m[2]}`;
      desktopUrl = `${origin}${pathname}/`;
    } else if (/\/(?:photos|videos)\//i.test(lowerPath)) {
      const cleaned = cleanQueryParams(parsed);
      const qs = cleaned.toString();
      postType = 'media';
      postKey = `media:${lowerPath}${qs ? '?' + qs : ''}`;
      desktopUrl = `${origin}${pathname}${qs ? '?' + qs : ''}`;
    } else {
      return {
        valid: false,
        error: 'This URL does not look like a specific Facebook post, photo, video, reel, or share link.'
      };
    }

    return {
      valid: true,
      originalUrl: raw,
      normalizedUrl: desktopUrl,
      desktopUrl,
      postKey,
      postType
    };
  }

  function canonicalizeProfileUrl(rawHref, baseOrigin) {
    if (!rawHref || typeof rawHref !== 'string') {
      return { isValidUser: false, rejectReason: 'invalid_url', rawUrl: rawHref || '' };
    }
    const trimmed = rawHref.trim();
    if (!trimmed || trimmed === '#' || /^javascript:/i.test(trimmed) || /^mailto:/i.test(trimmed)) {
      return { isValidUser: false, rejectReason: 'invalid_url', rawUrl: trimmed };
    }

    let url;
    try {
      url = new URL(trimmed, baseOrigin || 'https://www.facebook.com');
    } catch (_) {
      return { isValidUser: false, rejectReason: 'invalid_url', rawUrl: trimmed };
    }

    if (!isFacebookHost(url.hostname)) {
      return { isValidUser: false, rejectReason: 'non_user_entity', rawUrl: trimmed };
    }

    const origin = 'https://www.facebook.com';
    const rawPath = url.pathname.replace(/\/+$/, '') || '/';
    const lowerPath = rawPath.toLowerCase();

    if (lowerPath === '/' || RESTRICTED_URL_REGEX.test(lowerPath)) {
      return { isValidUser: false, rejectReason: 'non_user_entity', rawUrl: trimmed };
    }

    // Group member profile link: /groups/{groupId}/user/{userId}
    const groupUserMatch = rawPath.match(/^\/groups\/[^/]+\/user\/(\d+)$/i);
    if (groupUserMatch) {
      const numericId = groupUserMatch[1];
      return {
        isValidUser: true,
        canonicalId: `id:${numericId}`,
        numericId,
        username: null,
        profileUrl: `${origin}/profile.php?id=${numericId}`,
        rawUrl: trimmed
      };
    }

    // Numeric profile.php?id=123456
    if (lowerPath === '/profile.php') {
      const id = url.searchParams.get('id');
      if (id && /^\d{5,25}$/.test(id)) {
        return {
          isValidUser: true,
          canonicalId: `id:${id}`,
          numericId: id,
          username: null,
          profileUrl: `${origin}/profile.php?id=${id}`,
          rawUrl: trimmed
        };
      }
      return { isValidUser: false, rejectReason: 'invalid_url', rawUrl: trimmed };
    }

    // /people/Full-Name/10001234567890
    const peopleMatch = rawPath.match(/^\/people\/[^/]+\/(\d{5,25})$/i);
    if (peopleMatch) {
      const numericId = peopleMatch[1];
      return {
        isValidUser: true,
        canonicalId: `id:${numericId}`,
        numericId,
        username: null,
        profileUrl: `${origin}/profile.php?id=${numericId}`,
        rawUrl: trimmed
      };
    }

    // /pages/Name/12345 -> explicitly a Page
    if (lowerPath.startsWith('/pages/')) {
      return { isValidUser: false, rejectReason: 'non_user_entity', rawUrl: trimmed };
    }

    const segments = rawPath.split('/').filter(Boolean);
    if (segments.length !== 1) {
      return { isValidUser: false, rejectReason: 'non_user_entity', rawUrl: trimmed };
    }

    const slug = segments[0];
    const lowerSlug = slug.toLowerCase();

    if (NON_USER_PATH_PREFIXES.has(lowerSlug)) {
      return { isValidUser: false, rejectReason: 'non_user_entity', rawUrl: trimmed };
    }

    // Pure numeric slug /100012345678
    if (/^\d{5,25}$/.test(slug)) {
      return {
        isValidUser: true,
        canonicalId: `id:${slug}`,
        numericId: slug,
        username: null,
        profileUrl: `${origin}/profile.php?id=${slug}`,
        rawUrl: trimmed
      };
    }

    // Standard Facebook username: letters, digits, dots, underscores, 3..64 chars
    if (/^[a-zA-Z0-9._]{3,64}$/.test(slug) && !/\.php$/i.test(slug)) {
      return {
        isValidUser: true,
        canonicalId: `u:${lowerSlug}`,
        numericId: null,
        username: slug,
        profileUrl: `${origin}/${slug}`,
        rawUrl: trimmed
      };
    }

    return { isValidUser: false, rejectReason: 'invalid_url', rawUrl: trimmed };
  }

  function cleanDisplayName(raw) {
    if (!raw || typeof raw !== 'string') return '';
    let s = raw.replace(/\s+/g, ' ').trim();
    // Strip common inline suffixes Facebook injects into aria-labels or link text
    s = s.replace(/\s*(?:·|•)\s*(?:follow|following|friends?|author|top fan|admin|moderator|verified).*$/i, '').trim();
    s = s.replace(/\s*\b(?:verified account|is verified)\b\s*/gi, ' ').trim();
    return s.replace(/\s+/g, ' ').trim();
  }

  function isUnidentifiedName(name) {
    const cleaned = cleanDisplayName(name);
    if (!cleaned || cleaned.length < 2) return true;
    for (const pat of UNIDENTIFIED_NAME_PATTERNS) {
      if (pat.test(cleaned)) return true;
    }
    return false;
  }

  function isRestrictedUrl(url) {
    if (!url || typeof url !== 'string') return false;
    try {
      const u = new URL(url);
      return RESTRICTED_URL_REGEX.test(u.pathname);
    } catch (_) {
      return RESTRICTED_URL_REGEX.test(url);
    }
  }

  function isSamePostTab(tabUrl, targetNormalizedUrl, targetPostKey) {
    if (!tabUrl) return false;
    const parsed = parseFacebookPostUrl(tabUrl);
    if (!parsed.valid) return false;
    if (targetPostKey && parsed.postKey === targetPostKey) return true;
    if (targetNormalizedUrl && parsed.normalizedUrl.toLowerCase() === targetNormalizedUrl.toLowerCase()) return true;
    // Never fuzzy-match share links to unrelated tabs — always open the exact shared link!
    if ((targetPostKey || '').startsWith('share:') || parsed.postKey.startsWith('share:')) {
      return false;
    }
    // Also match numeric post IDs across permalink / posts forms
    const targetIds = (targetPostKey || '').match(/\d{8,}/g) || [];
    const tabIds = (parsed.postKey || '').match(/\d{8,}/g) || [];
    if (targetIds.length && tabIds.length) {
      const tLast = targetIds[targetIds.length - 1];
      if (tabIds.includes(tLast)) return true;
    }
    return false;
  }

  function escapeCsv(value) {
    const s = value == null ? '' : String(value);
    if (/[",\n\r]/.test(s)) {
      return '"' + s.replace(/"/g, '""') + '"';
    }
    return s;
  }

  function formatTimestamp(ts) {
    if (!ts) return '—';
    try {
      return new Date(ts).toLocaleString([], {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      });
    } catch (_) {
      return String(ts);
    }
  }

  function formatRelativeTime(ts) {
    if (!ts) return '—';
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return `${diffSec}s ago`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    return `${Math.floor(diffHr / 24)}d ago`;
  }

  function makeId(prefix) {
    return `${prefix || 'id'}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }

  ns.UrlUtils = {
    isFacebookHost,
    parseFacebookPostUrl,
    canonicalizeProfileUrl,
    cleanDisplayName,
    isUnidentifiedName,
    isRestrictedUrl,
    isSamePostTab,
    escapeCsv,
    formatTimestamp,
    formatRelativeTime,
    makeId
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
