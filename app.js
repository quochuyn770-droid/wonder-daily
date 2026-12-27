(() => {
  'use strict';

  // =========================================================================
  // CONSTANTS & CONFIG
  // =========================================================================
  const DATA_URL = './data/articles.json';
  const FALLBACK_DATA_URL = './data/sample_articles.json';
  const GIST_FILENAME = 'wonder-daily-state.json';
  const DECK_SIZE = 20;
  const EXPLORE_PAGE_SIZE = 18;
  const SYNC_DEBOUNCE_MS = 2500;

  const STORAGE_KEYS = {
    STATE: 'wonderDaily_state_v1',
    DECK: 'wonderDaily_dailyDeck_v1',
    SYNC: 'wonderDaily_syncConfig_v1',
    THEME: 'wonderDaily_theme',
    FONT: 'wonderDaily_font',
    TEXT_REVEAL: 'wonderDaily_textReveal'
  };

  const DEFAULT_FONT_PRESET = 'playfair';
  const FONT_PRESETS = [
    {
      id: 'playfair',
      index: 1,
      display: 'Playfair Display',
      body: 'Playfair Display',
      badge: 'Mặc định',
      spec: 'Playfair Display (400–700 · toàn trang)',
      sub: 'Áp dụng toàn trang · Cổ điển báo chí, đặt làm mặc định',
      hasItalic: true
    },
    {
      id: 'cormorant',
      index: 2,
      display: 'Cormorant Garamond',
      body: 'Cormorant Garamond',
      badge: 'Cỡ chữ +10%',
      spec: 'Cormorant Garamond (500–700 · +10% toàn trang)',
      sub: 'Áp dụng toàn trang · Nét thanh, tăng nhẹ cỡ chữ ~10%',
      hasItalic: true
    },
    {
      id: 'noto-serif',
      index: 3,
      display: 'Noto Serif Display',
      body: 'Noto Serif Display',
      badge: 'Đủ dấu Việt',
      spec: 'Noto Serif Display (400–700 · toàn trang)',
      sub: 'Áp dụng toàn trang · Tương phản sắc, đủ dấu tiếng Việt',
      hasItalic: true
    },
    {
      id: 'prata',
      index: 4,
      display: 'Prata',
      body: 'Prata',
      badge: 'Weight 400',
      spec: 'Prata (400 chuẩn · toàn trang)',
      sub: 'Áp dụng toàn trang · Giữ đúng font-weight 400 nguyên bản',
      hasItalic: false
    }
  ];

  const FONT_PRESET_MAP = Object.fromEntries(FONT_PRESETS.map((p) => [p.id, p]));

  const VIBES = [
    { id: 'all', label: 'Tất cả chủ đề', color: '#800020' },
    { id: 'everyday-wonder', label: 'Kỳ diệu đời thường', color: '#c45b3b' },
    { id: 'cosmos-nature', label: 'Vũ trụ & Tự nhiên', color: '#39899b' },
    { id: 'civilization-culture', label: 'Văn minh & Văn hóa', color: '#b5843c' },
    { id: 'quick-spark', label: 'Tia chớp thú vị', color: '#cf4c5c' },
    { id: 'deep-essays', label: 'Tiểu luận sâu sắc', color: '#a84472' },
    { id: 'deep-science', label: 'Khoa học chuyên sâu', color: '#3f967f' }
  ];

  const VIBE_MAP = Object.fromEntries(VIBES.map((v) => [v.id, v]));

  const VALID_ERAS = new Set(['recent', 'mid', 'classic']);

  const ERA_MODES = {
    balanced: { label: 'Cân bằng (30/35/35)', quotas: { recent: 6, mid: 7, classic: 7 } },
    classic: { label: 'Ưu tiên bài cũ (15/35/50)', quotas: { recent: 3, mid: 7, classic: 10 } },
    random: { label: '100% Ngẫu nhiên', quotas: null }
  };

  // =========================================================================
  // RUNTIME STATE
  // =========================================================================
  let articles = [];
  let articleById = new Map();
  let catalogMeta = { updatedAt: null, isFallback: false };

  let userState = loadUserState();
  let syncConfig = loadSyncConfig();
  let dailyDeckCache = loadDailyDeckCache();

  let ui = {
    tab: 'today',
    vibe: 'all',
    level: 'all',
    freeOnly: userState.prefs?.freeOnly !== false,
    search: '',
    eraMode: ERA_MODES[userState.prefs?.eraMode] ? userState.prefs.eraMode : 'balanced',
    exploreSort: 'newest',
    exploreShowRead: true,
    explorePage: 1,
    vocabSearch: '',
    geminiTargetId: null,
    vocabPreviewTarget: null,
    vocabModalArticle: null,
    font: DEFAULT_FONT_PRESET,
    textReveal: loadTextRevealPref(),
    compactBarVisible: false,
    compactDrawerOpen: false,
    fontMenuAnchorId: 'btn-font-switcher'
  };

  let syncTimer = null;
  let isSyncing = false;
  let pendingResync = false;
  let searchDebounceTimer = null;
  let vocabPopoverReqId = 0;
  let vocabPreviewAudio = null;
  let vocabPopoverAnchor = null;
  let vocabPopoverLiveEnDef = '';
  let cardRevealObserver = null;
  const revealedCardKeys = new Set();
  const reducedMotionMql = typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;

  // Playing-card deck deal & scroll-to-flip state (Today feed)
  const CARD_MIN_VISIBLE_RATIO = 0.9;
  const CARD_STOPPED_FLIP_DELAY_MS = 500;
  const CONTINUOUS_SCROLL_MIN_MS = 220;
  const CONTINUOUS_SCROLL_MIN_DIST = 220;
  const CONTINUOUS_SCROLL_MIN_RECENT = 55;
  const CONTINUOUS_SCROLL_IDLE_MS = 200;
  const PENDING_CARD_CONTINUE_SCROLL_PX = 70;
  let pendingDeckDeal = 'initial';
  let cardFlipObserver = null;
  let deckVisibilityListenersBound = false;
  let deckVisibilityRaf = false;
  const scrollTracker = {
    lastY: typeof window !== 'undefined' ? window.scrollY : 0,
    lastAt: 0,
    burstStartAt: 0,
    burstDist: 0,
    samples: [],
    isContinuous: false,
    idleTimer: null
  };
  const deckFlipState = {
    active: false,
    signature: null,
    isDealing: false,
    runId: 0,
    flippedIds: new Set(),
    pendingFlipTimers: new Map(),
    timers: [],
    rafs: []
  };

  function isReducedMotion() {
    return Boolean(reducedMotionMql && reducedMotionMql.matches);
  }

  function loadTextRevealPref() {
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.TEXT_REVEAL);
      if (saved === 'off' || saved === 'false') return false;
      return true;
    } catch {
      return true;
    }
  }

  function isTextRevealActive() {
    if (!ui.textReveal) return false;
    if (reducedMotionMql && reducedMotionMql.matches) return false;
    if (!('IntersectionObserver' in window)) return false;
    return true;
  }

  // =========================================================================
  // CRYPTO RANDOM & WEIGHTED SAMPLING
  // =========================================================================
  function cryptoRandomFloat() {
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
      const buf = new Uint32Array(1);
      window.crypto.getRandomValues(buf);
      return buf[0] / 4294967296;
    }
    return Math.random();
  }

  function cryptoRandomInt(max) {
    if (max <= 1) return 0;
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
      const limit = Math.floor(4294967296 / max) * max;
      const buf = new Uint32Array(1);
      let val = 0;
      do {
        window.crypto.getRandomValues(buf);
        val = buf[0];
      } while (val >= limit);
      return val % max;
    }
    return Math.floor(Math.random() * max);
  }

  function cryptoShuffle(list) {
    const arr = list.slice();
    for (let i = arr.length - 1; i > 0; i--) {
      const j = cryptoRandomInt(i + 1);
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
    return arr;
  }

  function getArticleWeight(article) {
    const vEntry = userState.taste.vibes[article.vibe];
    const sEntry = userState.taste.sources[article.source_id];
    const vibeBias = vEntry ? Number(vEntry.weight || 0) : 0;
    const sourceBias = sEntry ? Number(sEntry.weight || 0) : 0;
    const wonderBonus = ((Number(article.wonder_score) || 75) - 70) / 250; // subtle -0.1..+0.12
    const weight = 1 + vibeBias + sourceBias + wonderBonus;
    return Math.max(0.2, Math.min(2.8, weight));
  }

  function weightedPickOne(candidates) {
    if (!candidates.length) return null;
    if (candidates.length === 1) return candidates[0];
    let total = 0;
    const weights = new Array(candidates.length);
    for (let i = 0; i < candidates.length; i++) {
      const w = getArticleWeight(candidates[i]);
      weights[i] = w;
      total += w;
    }
    let r = cryptoRandomFloat() * total;
    for (let i = 0; i < candidates.length; i++) {
      r -= weights[i];
      if (r <= 0) return candidates[i];
    }
    return candidates[candidates.length - 1];
  }

  // =========================================================================
  // DATE & STREAK HELPERS (LOCAL TIME)
  // =========================================================================
  function getLocalDateKey(dateObj = new Date()) {
    const y = dateObj.getFullYear();
    const m = String(dateObj.getMonth() + 1).padStart(2, '0');
    const d = String(dateObj.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function shiftDateKey(dateKey, deltaDays) {
    const [y, m, d] = dateKey.split('-').map(Number);
    const dt = new Date(y, m - 1, d + deltaDays);
    return getLocalDateKey(dt);
  }

  function formatDisplayDate(isoOrDate) {
    if (!isoOrDate) return 'Không rõ';
    const dt = new Date(isoOrDate);
    if (Number.isNaN(dt.getTime())) return String(isoOrDate);
    return dt.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' });
  }

  function formatTimeHHMM(ts) {
    if (!ts) return '';
    const dt = new Date(ts);
    if (Number.isNaN(dt.getTime())) return '';
    return dt.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
  }

  function computeStreakFromDates(readDates, fallbackStreak) {
    const unique = Array.from(new Set((readDates || []).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))).sort();
    const today = getLocalDateKey();
    const yesterday = shiftDateKey(today, -1);

    let longest = 0;
    let run = 0;
    let prev = null;

    for (const d of unique) {
      if (prev && shiftDateKey(prev, 1) === d) {
        run += 1;
      } else {
        run = 1;
      }
      if (run > longest) longest = run;
      prev = d;
    }

    const lastDate = unique.length ? unique[unique.length - 1] : (fallbackStreak?.lastReadDate || null);
    let current = 0;

    if (unique.length) {
      if (lastDate === today || lastDate === yesterday) {
        current = 1;
        let cursor = lastDate;
        const dateSet = new Set(unique);
        while (dateSet.has(shiftDateKey(cursor, -1))) {
          cursor = shiftDateKey(cursor, -1);
          current += 1;
        }
      }
    } else if (fallbackStreak && (fallbackStreak.lastReadDate === today || fallbackStreak.lastReadDate === yesterday)) {
      current = Number(fallbackStreak.current) || 0;
    }

    return {
      current,
      longest: Math.max(longest, Number(fallbackStreak?.longest) || 0, current),
      lastReadDate: lastDate,
      readDates: unique
    };
  }

  function recordReadingActivityToday() {
    const today = getLocalDateKey();
    const set = new Set(userState.streak.readDates || []);
    set.add(today);
    userState.streak = computeStreakFromDates(Array.from(set), userState.streak);
  }

  // =========================================================================
  // STATE PERSISTENCE & LOSSLESS MERGE
  // =========================================================================
  function createDefaultUserState() {
    return {
      version: 1,
      updatedAt: 0,
      readIds: {},
      hiddenIds: {},
      bookmarks: {},
      likedIds: {},
      vocab: [],
      removed: {
        readIds: {},
        hiddenIds: {},
        bookmarks: {},
        likedIds: {},
        vocab: {}
      },
      taste: {
        vibes: {},
        sources: {}
      },
      streak: {
        current: 0,
        longest: 0,
        lastReadDate: null,
        readDates: []
      },
      prefs: {
        eraMode: 'balanced',
        freeOnly: true
      }
    };
  }

  function normalizeIdMap(input) {
    const out = {};
    if (!input) return out;
    if (Array.isArray(input)) {
      const now = Date.now();
      for (const id of input) {
        if (typeof id === 'string' && id) out[id] = now;
      }
      return out;
    }
    if (typeof input === 'object') {
      for (const [k, v] of Object.entries(input)) {
        if (!k) continue;
        out[k] = typeof v === 'number' && Number.isFinite(v) ? v : Date.now();
      }
    }
    return out;
  }

  function normalizeTasteMap(input) {
    const out = {};
    if (!input || typeof input !== 'object') return out;
    for (const [k, v] of Object.entries(input)) {
      if (!k) continue;
      if (typeof v === 'number') {
        out[k] = { weight: v, updatedAt: 0 };
      } else if (v && typeof v === 'object') {
        out[k] = {
          weight: Number(v.weight) || 0,
          updatedAt: Number(v.updatedAt) || 0
        };
      }
    }
    return out;
  }

  function normalizeVocabItem(item) {
    if (!item || typeof item !== 'object') return null;
    const term = String(item.term || '').trim();
    if (!term) return null;
    const createdAt = item.created_at || new Date().toISOString();
    const parsedCreated = Date.parse(createdAt);
    const updatedAt = Number(item.updatedAt) || (Number.isFinite(parsedCreated) ? parsedCreated : Date.now());
    return {
      id: String(item.id || `v_${updatedAt}_${cryptoRandomInt(1e6)}`),
      term,
      context: String(item.context || '').trim(),
      note: String(item.note || '').trim(),
      article_id: String(item.article_id || ''),
      article_title: String(item.article_title || ''),
      article_url: String(item.article_url || ''),
      created_at: createdAt,
      updatedAt
    };
  }

  function normalizeUserState(raw) {
    const base = createDefaultUserState();
    if (!raw || typeof raw !== 'object') return base;

    base.updatedAt = Number(raw.updatedAt) || 0;
    base.readIds = normalizeIdMap(raw.readIds);
    base.hiddenIds = normalizeIdMap(raw.hiddenIds);
    base.bookmarks = normalizeIdMap(raw.bookmarks);
    base.likedIds = normalizeIdMap(raw.likedIds);

    if (Array.isArray(raw.vocab)) {
      base.vocab = raw.vocab.map(normalizeVocabItem).filter(Boolean);
    }

    if (raw.removed && typeof raw.removed === 'object') {
      base.removed.readIds = normalizeIdMap(raw.removed.readIds);
      base.removed.hiddenIds = normalizeIdMap(raw.removed.hiddenIds);
      base.removed.bookmarks = normalizeIdMap(raw.removed.bookmarks);
      base.removed.likedIds = normalizeIdMap(raw.removed.likedIds);
      base.removed.vocab = normalizeIdMap(raw.removed.vocab);
    }

    if (raw.taste && typeof raw.taste === 'object') {
      base.taste.vibes = normalizeTasteMap(raw.taste.vibes);
      base.taste.sources = normalizeTasteMap(raw.taste.sources);
    }

    if (raw.streak && typeof raw.streak === 'object') {
      base.streak = computeStreakFromDates(raw.streak.readDates, raw.streak);
    }

    if (raw.prefs && typeof raw.prefs === 'object') {
      base.prefs.eraMode = ERA_MODES[raw.prefs.eraMode] ? raw.prefs.eraMode : 'balanced';
      base.prefs.freeOnly = raw.prefs.freeOnly !== false;
    }

    return base;
  }

  function mergeTimestampMaps(localMap, remoteMap, localRemoved, remoteRemoved, respectRemovals) {
    const mergedRemoved = {};
    if (respectRemovals) {
      for (const [k, ts] of Object.entries(localRemoved || {})) mergedRemoved[k] = ts;
      for (const [k, ts] of Object.entries(remoteRemoved || {})) {
        if (!mergedRemoved[k] || ts > mergedRemoved[k]) mergedRemoved[k] = ts;
      }
    }

    const merged = {};
    const allKeys = new Set([...Object.keys(localMap || {}), ...Object.keys(remoteMap || {})]);
    for (const k of allKeys) {
      const a = localMap?.[k] || 0;
      const b = remoteMap?.[k] || 0;
      const latest = Math.max(a, b);
      if (respectRemovals && mergedRemoved[k] && mergedRemoved[k] > latest) {
        continue;
      }
      merged[k] = latest;
    }
    return { merged, mergedRemoved };
  }

  function mergeVocabLists(localList, remoteList, localRemoved, remoteRemoved, respectRemovals) {
    const mergedRemoved = {};
    if (respectRemovals) {
      for (const [k, ts] of Object.entries(localRemoved || {})) mergedRemoved[k] = ts;
      for (const [k, ts] of Object.entries(remoteRemoved || {})) {
        if (!mergedRemoved[k] || ts > mergedRemoved[k]) mergedRemoved[k] = ts;
      }
    }

    const byKey = new Map();
    const byId = new Map();
    const combined = [...(localList || []), ...(remoteList || [])];

    for (const raw of combined) {
      const item = normalizeVocabItem(raw);
      if (!item) continue;
      const termKey = item.term.toLowerCase();

      if (respectRemovals) {
        const rmTs = Math.max(mergedRemoved[item.id] || 0, mergedRemoved[termKey] || 0);
        if (rmTs > item.updatedAt) continue;
      }

      const existing = byId.get(item.id) || byKey.get(termKey);
      if (!existing) {
        byId.set(item.id, item);
        byKey.set(termKey, item);
      } else if (item.updatedAt >= existing.updatedAt) {
        byId.delete(existing.id);
        byKey.delete(existing.term.toLowerCase());
        byId.set(item.id, item);
        byKey.set(termKey, item);
      }
    }

    return {
      merged: Array.from(new Set(byKey.values())).sort((a, b) => b.updatedAt - a.updatedAt),
      mergedRemoved
    };
  }

  function mergeTasteMaps(localTaste, remoteTaste) {
    const merged = {};
    const keys = new Set([...Object.keys(localTaste || {}), ...Object.keys(remoteTaste || {})]);
    for (const k of keys) {
      const a = localTaste?.[k];
      const b = remoteTaste?.[k];
      if (!a) {
        merged[k] = { ...b };
      } else if (!b) {
        merged[k] = { ...a };
      } else {
        merged[k] = (b.updatedAt || 0) > (a.updatedAt || 0) ? { ...b } : { ...a };
      }
    }
    return merged;
  }

  function mergeStates(localRaw, remoteRaw, options = { respectRemovals: true }) {
    const local = normalizeUserState(localRaw);
    const remote = normalizeUserState(remoteRaw);
    const respect = Boolean(options.respectRemovals);

    const readRes = mergeTimestampMaps(local.readIds, remote.readIds, local.removed.readIds, remote.removed.readIds, respect);
    const hiddenRes = mergeTimestampMaps(local.hiddenIds, remote.hiddenIds, local.removed.hiddenIds, remote.removed.hiddenIds, respect);
    const bmRes = mergeTimestampMaps(local.bookmarks, remote.bookmarks, local.removed.bookmarks, remote.removed.bookmarks, respect);
    const likeRes = mergeTimestampMaps(local.likedIds, remote.likedIds, local.removed.likedIds, remote.removed.likedIds, respect);
    const vocabRes = mergeVocabLists(local.vocab, remote.vocab, local.removed.vocab, remote.removed.vocab, respect);

    const mergedReadDates = Array.from(new Set([
      ...(local.streak.readDates || []),
      ...(remote.streak.readDates || [])
    ]));

    const latestLastRead = [local.streak.lastReadDate, remote.streak.lastReadDate]
      .filter(Boolean)
      .sort()
      .pop() || null;

    const mergedStreak = computeStreakFromDates(mergedReadDates, {
      current: Math.max(local.streak.current || 0, remote.streak.current || 0),
      longest: Math.max(local.streak.longest || 0, remote.streak.longest || 0),
      lastReadDate: latestLastRead
    });

    const newerPrefs = remote.updatedAt > local.updatedAt ? remote.prefs : local.prefs;

    return {
      version: 1,
      updatedAt: Math.max(local.updatedAt, remote.updatedAt, Date.now()),
      readIds: readRes.merged,
      hiddenIds: hiddenRes.merged,
      bookmarks: bmRes.merged,
      likedIds: likeRes.merged,
      vocab: vocabRes.merged,
      removed: {
        readIds: readRes.mergedRemoved,
        hiddenIds: hiddenRes.mergedRemoved,
        bookmarks: bmRes.mergedRemoved,
        likedIds: likeRes.mergedRemoved,
        vocab: vocabRes.mergedRemoved
      },
      taste: {
        vibes: mergeTasteMaps(local.taste.vibes, remote.taste.vibes),
        sources: mergeTasteMaps(local.taste.sources, remote.taste.sources)
      },
      streak: mergedStreak,
      prefs: {
        eraMode: ERA_MODES[newerPrefs.eraMode] ? newerPrefs.eraMode : 'balanced',
        freeOnly: newerPrefs.freeOnly !== false
      }
    };
  }

  function loadUserState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.STATE);
      if (!raw) return createDefaultUserState();
      return normalizeUserState(JSON.parse(raw));
    } catch {
      return createDefaultUserState();
    }
  }

  function saveUserState(triggerSync = true) {
    userState.updatedAt = Date.now();
    try {
      localStorage.setItem(STORAGE_KEYS.STATE, JSON.stringify(userState));
    } catch {
      // Ignore storage quota errors gracefully
    }
    if (triggerSync) scheduleAutoSync();
  }

  function loadSyncConfig() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.SYNC);
      if (!raw) return { token: '', gistId: '', lastSyncAt: null };
      const parsed = JSON.parse(raw);
      return {
        token: String(parsed.token || ''),
        gistId: String(parsed.gistId || ''),
        lastSyncAt: parsed.lastSyncAt || null
      };
    } catch {
      return { token: '', gistId: '', lastSyncAt: null };
    }
  }

  function saveSyncConfig() {
    try {
      localStorage.setItem(STORAGE_KEYS.SYNC, JSON.stringify(syncConfig));
    } catch {
      // Ignore
    }
  }

  function loadDailyDeckCache() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.DECK);
      if (!raw) return { date: getLocalDateKey(), decks: {} };
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.date !== getLocalDateKey() || typeof parsed.decks !== 'object') {
        return { date: getLocalDateKey(), decks: {} };
      }
      return parsed;
    } catch {
      return { date: getLocalDateKey(), decks: {} };
    }
  }

  function saveDailyDeckCache() {
    try {
      localStorage.setItem(STORAGE_KEYS.DECK, JSON.stringify(dailyDeckCache));
    } catch {
      // Ignore
    }
  }

  // =========================================================================
  // CATALOG LOADING & NORMALIZATION
  // =========================================================================
  function inferEra(publishedAt) {
    const year = extractYear(publishedAt);
    if (!year) return 'mid';
    const currentYear = new Date().getFullYear();
    const age = currentYear - year;
    if (age <= 1) return 'recent';
    if (age <= 4) return 'mid';
    return 'classic';
  }

  function extractYear(publishedAt) {
    if (!publishedAt) return null;
    const match = String(publishedAt).match(/\b(19|20)\d{2}\b/);
    return match ? Number(match[0]) : null;
  }

  function normalizeArticle(raw, idx) {
    if (!raw || typeof raw !== 'object') return null;
    const title = String(raw.title || '').trim();
    const url = safeHttpUrl(raw.url);
    if (!title || !url) return null;

    const id = String(raw.id || `art_${idx}_${url}`);
    const sourceId = String(raw.source_id || 'unknown');
    const sourceName = String(raw.source_name || sourceId);
    const vibe = VIBE_MAP[raw.vibe] ? raw.vibe : 'everyday-wonder';
    const level = ['B1-B2', 'B2-C1', 'C1-C2'].includes(raw.level) ? raw.level : 'B2-C1';
    const publishedAt = String(raw.published_at || '');
    const era = VALID_ERAS.has(raw.era) ? raw.era : inferEra(publishedAt);
    const summary = String(raw.summary || '').trim();
    const image = safeHttpUrl(raw.image);
    const rawVocab = Array.isArray(raw.vocab)
      ? raw.vocab.filter((v) => typeof v === 'string' && v.trim())
      : [];

    const articleObj = {
      id,
      title,
      url,
      summary,
      image,
      source_id: sourceId,
      source_name: sourceName,
      vibe,
      level,
      free: raw.free !== false,
      published_at: publishedAt,
      era,
      wonder_score: Number(raw.wonder_score) || 75,
      vocab: rawVocab,
      vocabPreview: [],
      _year: extractYear(publishedAt),
      _time: Date.parse(publishedAt) || 0,
      _search: ''
    };

    if (window.WonderVocabPreview && typeof window.WonderVocabPreview.extractArticleVocab === 'function') {
      articleObj.vocabPreview = window.WonderVocabPreview.extractArticleVocab(articleObj, 4);
    }

    const vocabSearchTerms = articleObj.vocabPreview.map((v) => v.term).join(' ');
    articleObj._search = `${title} ${summary} ${sourceName} ${sourceId} ${vocabSearchTerms}`.toLowerCase();

    return articleObj;
  }

  async function loadCatalog() {
    let payload = null;
    let usedFallback = false;

    try {
      const res = await fetch(DATA_URL, { cache: 'no-cache' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const list = Array.isArray(json) ? json : json?.articles;
      if (!Array.isArray(list) || !list.length) throw new Error('Empty articles');
      payload = json;
    } catch {
      usedFallback = true;
      try {
        const res = await fetch(FALLBACK_DATA_URL, { cache: 'no-cache' });
        if (res.ok) payload = await res.json();
      } catch {
        payload = { updated_at: null, articles: [] };
      }
    }

    const rawList = Array.isArray(payload) ? payload : (payload?.articles || []);
    articles = rawList.map(normalizeArticle).filter(Boolean);
    articleById = new Map(articles.map((a) => [a.id, a]));
    catalogMeta = {
      updatedAt: Array.isArray(payload) ? null : (payload?.updated_at || null),
      isFallback: usedFallback
    };
  }

  // =========================================================================
  // FILTERING & DAILY DECK ALGORITHM
  // =========================================================================
  function getFilteredArticles({ includeRead = true, includeHidden = false, ignoreSearch = false } = {}) {
    const q = ignoreSearch ? '' : ui.search.trim().toLowerCase();
    return articles.filter((a) => {
      if (!includeHidden && userState.hiddenIds[a.id]) return false;
      if (!includeRead && userState.readIds[a.id]) return false;
      if (ui.freeOnly && !a.free) return false;
      if (ui.vibe !== 'all' && a.vibe !== ui.vibe) return false;
      if (ui.level !== 'all' && a.level !== ui.level) return false;
      if (q && !a._search.includes(q)) return false;
      return true;
    });
  }

  function getDeckCacheKey() {
    return `${ui.eraMode}|${ui.vibe}|${ui.level}|${ui.freeOnly ? 'free' : 'all'}`;
  }

  function orderAvoidingConsecutiveSources(list, initialPrevSource = null) {
    const pool = cryptoShuffle(list);
    const result = [];
    while (pool.length) {
      const prevSource = result.length
        ? result[result.length - 1].source_id
        : initialPrevSource;
      const idx = prevSource
        ? pool.findIndex((a) => a.source_id !== prevSource)
        : 0;
      if (idx !== -1) {
        result.push(pool.splice(idx, 1)[0]);
      } else {
        const item = pool.shift();
        let inserted = false;
        for (let i = 0; i < result.length; i++) {
          const left = i > 0 ? result[i - 1].source_id : initialPrevSource;
          const right = result[i].source_id;
          if (left !== item.source_id && right !== item.source_id) {
            result.splice(i, 0, item);
            inserted = true;
            break;
          }
        }
        if (!inserted) result.push(item);
      }
    }
    return result;
  }

  function buildDailyDeck(eligiblePool, eraMode, existingArticles = []) {
    const modeConfig = ERA_MODES[eraMode] || ERA_MODES.balanced;
    const picked = [];
    const pickedIds = new Set(existingArticles.map((a) => a.id));
    const sourceCounts = new Map();
    const eraCounts = { recent: 0, mid: 0, classic: 0 };

    for (const a of existingArticles) {
      sourceCounts.set(a.source_id, (sourceCounts.get(a.source_id) || 0) + 1);
      if (eraCounts[a.era] !== undefined) eraCounts[a.era] += 1;
    }

    const targetAdd = Math.max(0, DECK_SIZE - existingArticles.length);
    if (targetAdd === 0) return existingArticles.map((a) => a.id);

    const pickFromPool = (pool, count, maxPerSource) => {
      let added = 0;
      while (added < count && picked.length < targetAdd) {
        const remaining = pool.filter((a) => {
          if (pickedIds.has(a.id)) return false;
          return (sourceCounts.get(a.source_id) || 0) < maxPerSource;
        });
        if (!remaining.length) break;
        const chosen = weightedPickOne(remaining);
        if (!chosen) break;
        picked.push(chosen);
        pickedIds.add(chosen.id);
        sourceCounts.set(chosen.source_id, (sourceCounts.get(chosen.source_id) || 0) + 1);
        if (eraCounts[chosen.era] !== undefined) eraCounts[chosen.era] += 1;
        added += 1;
      }
    };

    if (modeConfig.quotas) {
      // Pass 1: Fill remaining era quotas with unique sources (max 1 per source)
      const eraOrder = cryptoShuffle(['recent', 'mid', 'classic']);
      for (const era of eraOrder) {
        const quota = Math.max(0, (modeConfig.quotas[era] || 0) - (eraCounts[era] || 0));
        if (quota > 0) {
          const eraPool = eligiblePool.filter((a) => a.era === era);
          pickFromPool(eraPool, quota, 1);
        }
      }
      // Pass 2: Backfill any shortfall across all eras while keeping unique sources
      if (picked.length < targetAdd) {
        pickFromPool(eligiblePool, targetAdd - picked.length, 1);
      }
      // Pass 3: If distinct sources < DECK_SIZE, relax per-source cap gradually (2, 3, ...)
      for (let cap = 2; cap <= DECK_SIZE && picked.length < targetAdd; cap++) {
        const beforeCap = picked.length;
        for (const era of cryptoShuffle(['recent', 'mid', 'classic'])) {
          const quota = Math.max(0, (modeConfig.quotas[era] || 0) - (eraCounts[era] || 0));
          if (quota > 0) {
            const eraPool = eligiblePool.filter((a) => a.era === era);
            pickFromPool(eraPool, quota, cap);
          }
        }
        if (picked.length < targetAdd) {
          pickFromPool(eligiblePool, targetAdd - picked.length, cap);
        }
        if (picked.length === beforeCap) break;
      }
    } else {
      // 100% random mode: unique sources first, then gradually relax cap
      for (let cap = 1; cap <= DECK_SIZE && picked.length < targetAdd; cap++) {
        const beforeCap = picked.length;
        pickFromPool(eligiblePool, targetAdd - picked.length, cap);
        if (picked.length === beforeCap) break;
      }
    }

    const lastExistingSource = existingArticles.length
      ? existingArticles[existingArticles.length - 1].source_id
      : null;
    const orderedAdded = orderAvoidingConsecutiveSources(picked, lastExistingSource);

    return [
      ...existingArticles.map((a) => a.id),
      ...orderedAdded.map((a) => a.id)
    ];
  }

  function getOrCreateDailyDeck(forceReroll = false) {
    const today = getLocalDateKey();
    if (dailyDeckCache.date !== today) {
      dailyDeckCache = { date: today, decks: {} };
    }

    const key = getDeckCacheKey();
    const eligible = getFilteredArticles({ includeRead: false, includeHidden: false, ignoreSearch: true });

    let ids = !forceReroll && Array.isArray(dailyDeckCache.decks[key])
      ? dailyDeckCache.decks[key].filter((id) => articleById.has(id) && !userState.hiddenIds[id])
      : null;

    if (!ids || (ids.length === 0 && eligible.length > 0)) {
      ids = buildDailyDeck(eligible, ui.eraMode);
      dailyDeckCache.decks[key] = ids;
      saveDailyDeckCache();
    } else if (ids.length < DECK_SIZE) {
      const existingSet = new Set(ids);
      const hasMoreEligible = eligible.some((a) => !existingSet.has(a.id));
      if (hasMoreEligible) {
        const existingArticles = ids.map((id) => articleById.get(id)).filter(Boolean);
        ids = buildDailyDeck(eligible, ui.eraMode, existingArticles);
        dailyDeckCache.decks[key] = ids;
        saveDailyDeckCache();
      }
    }

    return ids.map((id) => articleById.get(id)).filter(Boolean);
  }

  function replaceHiddenInCurrentDeck(hiddenId) {
    const today = getLocalDateKey();
    if (dailyDeckCache.date !== today) return;
    const key = getDeckCacheKey();
    const currentIds = dailyDeckCache.decks[key];
    if (!Array.isArray(currentIds) || !currentIds.includes(hiddenId)) return;

    const remainingIds = currentIds.filter((id) => id !== hiddenId && !userState.hiddenIds[id]);
    const existingSet = new Set(remainingIds);
    const sourceCounts = new Map();
    for (const id of remainingIds) {
      const s = articleById.get(id)?.source_id;
      if (s) sourceCounts.set(s, (sourceCounts.get(s) || 0) + 1);
    }

    const eligible = getFilteredArticles({ includeRead: false, includeHidden: false, ignoreSearch: true })
      .filter((a) => !existingSet.has(a.id));

    let pool = [];
    if (eligible.length) {
      const minCount = Math.min(...eligible.map((a) => sourceCounts.get(a.source_id) || 0));
      pool = eligible.filter((a) => (sourceCounts.get(a.source_id) || 0) === minCount);
    }

    const replacement = weightedPickOne(pool.length ? pool : eligible);
    if (replacement) remainingIds.push(replacement.id);

    dailyDeckCache.decks[key] = remainingIds;
    saveDailyDeckCache();
  }

  // =========================================================================
  // USER ACTIONS (READ, BOOKMARK, TASTE, HIDE, VOCAB)
  // =========================================================================
  function adjustTasteWeight(bucket, key, delta, minVal, maxVal) {
    if (!key) return;
    const map = userState.taste[bucket];
    const current = map[key] ? Number(map[key].weight || 0) : 0;
    const next = Math.max(minVal, Math.min(maxVal, Math.round((current + delta) * 100) / 100));
    map[key] = { weight: next, updatedAt: Date.now() };
  }

  function toggleRead(articleId) {
    const now = Date.now();
    if (userState.readIds[articleId]) {
      delete userState.readIds[articleId];
      userState.removed.readIds[articleId] = now;
      showToast('Đã bỏ đánh dấu đã đọc');
    } else {
      userState.readIds[articleId] = now;
      delete userState.removed.readIds[articleId];
      recordReadingActivityToday();
      showToast('Đã đánh dấu đã đọc ✓');
    }
    saveUserState(true);
    renderAll();
  }

  function toggleBookmark(articleId) {
    const now = Date.now();
    if (userState.bookmarks[articleId]) {
      delete userState.bookmarks[articleId];
      userState.removed.bookmarks[articleId] = now;
      showToast('Đã xóa khỏi mục Đã lưu');
    } else {
      userState.bookmarks[articleId] = now;
      delete userState.removed.bookmarks[articleId];
      showToast('Đã lưu bài viết');
    }
    saveUserState(true);
    renderAll();
  }

  function toggleLike(articleId) {
    const article = articleById.get(articleId);
    if (!article) return;
    const now = Date.now();

    if (userState.likedIds[articleId]) {
      delete userState.likedIds[articleId];
      userState.removed.likedIds[articleId] = now;
      adjustTasteWeight('vibes', article.vibe, -0.15, -0.6, 1.2);
      adjustTasteWeight('sources', article.source_id, -0.25, -0.7, 1.5);
      showToast('Đã hoàn tác ưu tiên gu đọc');
    } else {
      userState.likedIds[articleId] = now;
      delete userState.removed.likedIds[articleId];
      adjustTasteWeight('vibes', article.vibe, 0.15, -0.6, 1.2);
      adjustTasteWeight('sources', article.source_id, 0.25, -0.7, 1.5);
      showToast(`Đã tăng nhẹ ưu tiên cho ${article.source_name}`);
    }
    saveUserState(true);
    renderAll();
  }

  function hideArticle(articleId) {
    const article = articleById.get(articleId);
    if (!article) return;
    const now = Date.now();
    const prevDeck = dailyDeckCache.decks[getDeckCacheKey()] ? dailyDeckCache.decks[getDeckCacheKey()].slice() : null;

    userState.hiddenIds[articleId] = now;
    delete userState.removed.hiddenIds[articleId];
    adjustTasteWeight('vibes', article.vibe, -0.08, -0.6, 1.2);
    adjustTasteWeight('sources', article.source_id, -0.2, -0.7, 1.5);

    replaceHiddenInCurrentDeck(articleId);
    saveUserState(true);
    renderAll();

    showToast('Đã ẩn bài viết này', {
      actionLabel: 'Hoàn tác',
      onAction: () => {
        delete userState.hiddenIds[articleId];
        userState.removed.hiddenIds[articleId] = Date.now();
        adjustTasteWeight('vibes', article.vibe, 0.08, -0.6, 1.2);
        adjustTasteWeight('sources', article.source_id, 0.2, -0.7, 1.5);
        if (prevDeck) {
          dailyDeckCache.decks[getDeckCacheKey()] = prevDeck;
          saveDailyDeckCache();
        }
        saveUserState(true);
        renderAll();
      }
    });
  }

  function deleteVocab(vocabId) {
    const idx = userState.vocab.findIndex((v) => v.id === vocabId);
    if (idx === -1) return;
    const removedItem = userState.vocab[idx];
    const now = Date.now();

    userState.vocab.splice(idx, 1);
    userState.removed.vocab[removedItem.id] = now;
    userState.removed.vocab[removedItem.term.toLowerCase()] = now;
    saveUserState(true);
    renderAll();

    showToast(`Đã xóa "${removedItem.term}"`, {
      actionLabel: 'Hoàn tác',
      onAction: () => {
        delete userState.removed.vocab[removedItem.id];
        delete userState.removed.vocab[removedItem.term.toLowerCase()];
        removedItem.updatedAt = Date.now();
        userState.vocab.unshift(removedItem);
        saveUserState(true);
        renderAll();
      }
    });
  }

  // =========================================================================
  // GEMINI 1-CLICK PROMPTS & CLIPBOARD
  // =========================================================================
  function buildGeminiPrompt(article, mode) {
    if (mode === 'vocab') {
      return [
        'Hãy đọc bài báo tiếng Anh sau và giúp mình học từ vựng & diễn đạt nâng cao:',
        `- Tiêu đề: ${article.title}`,
        `- Nguồn: ${article.source_name}`,
        `- Đường dẫn: ${article.url}`,
        '',
        'Yêu cầu:',
        '1. Trích xuất 8–12 từ vựng trình độ C1–C2, collocations và idioms đắt giá nhất trong bài.',
        '2. Với mỗi mục trình bày rõ: từ/cụm từ, loại từ & phiên âm, nghĩa tiếng Việt sát ngữ cảnh, và câu ngữ cảnh gốc trong bài.',
        '3. Kèm sẵn 2 link tra phát âm 1 chạm cho từng từ/cụm từ (dùng link search để không lỗi 404):',
        '   - Cambridge: https://dictionary.cambridge.org/search/direct/?datasetsearch=english&q=<tu_da_encode>',
        '   - Oxford Learner\'s: https://www.oxfordlearnersdictionaries.com/search/english/?q=<tu_da_encode>',
        '4. Chọn thêm 2–3 cấu trúc câu báo chí/học thuật hay để mình áp dụng khi viết và nói.'
      ].join('\n');
    }

    return [
      'Hãy đọc bài báo tiếng Anh sau và giải thích thật dễ hiểu, sâu sắc bằng tiếng Việt:',
      `- Tiêu đề: ${article.title}`,
      `- Nguồn: ${article.source_name}`,
      `- Đường dẫn: ${article.url}`,
      '',
      'Yêu cầu:',
      '1. Tóm tắt cốt lõi bài viết trong 3–5 ý sắc nét, làm nổi bật điểm thú vị khiến người đọc phải "ồ wow".',
      '2. Giải thích dễ hiểu các khái niệm khó (nếu có) bằng ví dụ gần gũi đời thường.',
      '3. Mở rộng thêm bối cảnh lịch sử/khoa học liên quan và 1–2 góc nhìn đáng suy ngẫm xoay quanh bài báo.'
    ].join('\n');
  }

  function fallbackCopyText(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }

  async function copyToClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return fallbackCopyText(text);
      }
    }
    return fallbackCopyText(text);
  }

  async function triggerGeminiPrompt(articleId, mode) {
    const article = articleById.get(articleId);
    closeGeminiMenu();
    if (!article) return;

    const prompt = buildGeminiPrompt(article, mode);
    await copyToClipboard(prompt);

    const win = window.open('https://gemini.google.com/app', '_blank', 'noopener,noreferrer');
    if (win) {
      showToast('Đã copy lệnh — chỉ cần dán vào Gemini');
    } else {
      showToast('Đã copy lệnh — chỉ cần dán vào Gemini', {
        actionLabel: 'Mở Gemini ↗',
        href: 'https://gemini.google.com/app'
      });
    }
  }

  // =========================================================================
  // VOCAB EXPORT (.TXT & .CSV WITH UTF-8 BOM)
  // =========================================================================
  function getDictUrls(term) {
    const q = encodeURIComponent(term.trim());
    return {
      cambridge: `https://dictionary.cambridge.org/search/direct/?datasetsearch=english&q=${q}`,
      oxford: `https://www.oxfordlearnersdictionaries.com/search/english/?q=${q}`
    };
  }

  function downloadBlob(content, filename, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportVocabTxt() {
    if (!userState.vocab.length) {
      showToast('Sổ từ vựng đang trống');
      return;
    }
    const lines = [
      `WONDER DAILY — SỔ TỪ VỰNG (${userState.vocab.length} mục)`,
      `Xuất ngày: ${getLocalDateKey()}`,
      '============================================================',
      ''
    ];
    for (const item of userState.vocab) {
      const dicts = getDictUrls(item.term);
      lines.push(`• ${item.term}`);
      if (item.note) lines.push(`  Nghĩa: ${item.note}`);
      if (item.context) lines.push(`  Ngữ cảnh: "${item.context}"`);
      if (item.article_title) lines.push(`  Bài báo: ${item.article_title} (${item.article_url})`);
      lines.push(`  Cambridge: ${dicts.cambridge}`);
      lines.push(`  Oxford: ${dicts.oxford}`);
      lines.push('');
    }
    downloadBlob(lines.join('\n'), `wonder-daily-vocab-${getLocalDateKey()}.txt`, 'text/plain;charset=utf-8');
    showToast('Đã xuất sổ từ vựng (.txt)');
  }

  function csvEscape(val) {
    const s = String(val ?? '');
    return `"${s.replace(/"/g, '""')}"`;
  }

  function exportVocabCsv() {
    if (!userState.vocab.length) {
      showToast('Sổ từ vựng đang trống');
      return;
    }
    const header = ['Term', 'Note', 'Context', 'Article Title', 'Article URL', 'Created At', 'Cambridge', 'Oxford'];
    const rows = [header.map(csvEscape).join(',')];

    for (const item of userState.vocab) {
      const dicts = getDictUrls(item.term);
      rows.push([
        item.term,
        item.note,
        item.context,
        item.article_title,
        item.article_url,
        item.created_at,
        dicts.cambridge,
        dicts.oxford
      ].map(csvEscape).join(','));
    }

    const csvWithBom = '\uFEFF' + rows.join('\r\n');
    downloadBlob(csvWithBom, `wonder-daily-vocab-${getLocalDateKey()}.csv`, 'text/csv;charset=utf-8');
    showToast('Đã xuất sổ từ vựng (.csv chuẩn UTF-8 Excel)');
  }

  // =========================================================================
  // GITHUB GIST SYNC & JSON BACKUP
  // =========================================================================
  function setSyncStatus(status, label, modalMessage = null, modalKind = '') {
    const dot = document.getElementById('sync-dot');
    const drawerDot = document.getElementById('drawer-sync-dot');
    const btn = document.getElementById('btn-open-sync');
    const drawerBtn = document.getElementById('btn-drawer-sync');
    if (dot) dot.dataset.status = status;
    if (drawerDot) drawerDot.dataset.status = status;
    if (label) {
      const statusText = `Cài đặt & Đồng bộ: ${label}`;
      if (btn) {
        btn.title = statusText;
        btn.setAttribute('aria-label', statusText);
      }
      if (drawerBtn) {
        drawerBtn.title = statusText;
        drawerBtn.setAttribute('aria-label', statusText);
      }
    }

    if (modalMessage !== null) {
      const box = document.getElementById('sync-modal-status');
      if (box) {
        box.textContent = modalMessage;
        box.classList.remove('is-ok', 'is-error');
        if (modalKind) box.classList.add(modalKind);
      }
    }
  }

  function refreshSyncStatusUi() {
    const disconnectBtn = document.getElementById('btn-disconnect-sync');
    const copyBtn = document.getElementById('btn-copy-gist-id');
    if (disconnectBtn) disconnectBtn.hidden = !(syncConfig.token && syncConfig.gistId);
    if (copyBtn) copyBtn.disabled = !syncConfig.gistId;

    if (!syncConfig.token || !syncConfig.gistId) {
      setSyncStatus('idle', 'Chưa đồng bộ', 'Chưa kết nối GitHub Gist.');
      return;
    }

    const timeText = syncConfig.lastSyncAt ? `lúc ${formatTimeHHMM(syncConfig.lastSyncAt)}` : 'sẵn sàng';
    setSyncStatus(
      'synced',
      syncConfig.lastSyncAt ? `Đã đồng bộ ${formatTimeHHMM(syncConfig.lastSyncAt)}` : 'Đã kết nối Gist',
      `Đã kết nối Gist (${syncConfig.gistId.slice(0, 10)}...) · Đồng bộ ${timeText}.`,
      'is-ok'
    );
  }

  async function githubGistRequest(endpoint, method, token, body = null) {
    const res = await fetch(`https://api.github.com${endpoint}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      body: body ? JSON.stringify(body) : undefined
    });

    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const errJson = await res.json();
        if (errJson?.message) detail = `${res.status}: ${errJson.message}`;
      } catch {
        // Ignore parse error
      }
      throw new Error(detail);
    }
    return res.json();
  }

  async function fetchRemoteGistState(token, gistId) {
    const gist = await githubGistRequest(`/gists/${encodeURIComponent(gistId)}`, 'GET', token);
    const file = gist?.files?.[GIST_FILENAME];
    if (!file) return null;

    let rawContent = file.content;
    if (file.truncated && file.raw_url) {
      const rawRes = await fetch(file.raw_url);
      if (rawRes.ok) rawContent = await rawRes.text();
    }
    if (!rawContent) return null;
    return JSON.parse(rawContent);
  }

  async function pushStateToGist(token, gistId, stateObj) {
    return githubGistRequest(`/gists/${encodeURIComponent(gistId)}`, 'PATCH', token, {
      files: {
        [GIST_FILENAME]: {
          content: JSON.stringify(stateObj, null, 2)
        }
      }
    });
  }

  async function createSecretGist(token, stateObj) {
    return githubGistRequest('/gists', 'POST', token, {
      description: 'Wonder Daily — Đồng bộ lịch sử đọc & sổ từ vựng',
      public: false,
      files: {
        [GIST_FILENAME]: {
          content: JSON.stringify(stateObj, null, 2)
        }
      }
    });
  }

  async function syncWithGist({ isManual = false, createIfMissing = false } = {}) {
    if (!syncConfig.token) return false;
    if (!syncConfig.gistId && !createIfMissing) return false;

    if (isSyncing) {
      pendingResync = true;
      return false;
    }

    isSyncing = true;
    setSyncStatus('syncing', 'Đang đồng bộ...', 'Đang đồng bộ dữ liệu với GitHub Gist...');

    try {
      if (!syncConfig.gistId && createIfMissing) {
        const created = await createSecretGist(syncConfig.token, userState);
        syncConfig.gistId = created.id;
        syncConfig.lastSyncAt = Date.now();
        saveSyncConfig();

        const gistInput = document.getElementById('gist-id-input');
        if (gistInput) gistInput.value = syncConfig.gistId;
        refreshSyncStatusUi();
        showToast('Đã tạo Secret Gist mới & đồng bộ thành công!');
        return true;
      }

      const remoteState = await fetchRemoteGistState(syncConfig.token, syncConfig.gistId);
      if (remoteState) {
        userState = mergeStates(userState, remoteState, { respectRemovals: true });
        ui.eraMode = ERA_MODES[userState.prefs.eraMode] ? userState.prefs.eraMode : ui.eraMode;
        ui.freeOnly = userState.prefs.freeOnly !== false;
        saveUserState(false);
      }

      await pushStateToGist(syncConfig.token, syncConfig.gistId, userState);
      syncConfig.lastSyncAt = Date.now();
      saveSyncConfig();
      refreshSyncStatusUi();
      renderAll();

      if (isManual) showToast('Đồng bộ GitHub Gist thành công ✓');
      return true;
    } catch (err) {
      const msg = String(err?.message || err);
      const hint = msg.startsWith('401')
        ? 'Token không hợp lệ hoặc thiếu quyền gist.'
        : msg.startsWith('404')
          ? 'Không tìm thấy Gist ID này (hãy kiểm tra lại ID hoặc bỏ trống để tạo mới).'
          : `Không thể đồng bộ (${msg}).`;
      setSyncStatus('error', 'Lỗi đồng bộ', hint, 'is-error');
      if (isManual) showToast(hint);
      return false;
    } finally {
      isSyncing = false;
      if (pendingResync) {
        pendingResync = false;
        scheduleAutoSync();
      }
    }
  }

  function scheduleAutoSync() {
    if (!syncConfig.token || !syncConfig.gistId) return;
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      syncTimer = null;
      syncWithGist({ isManual: false, createIfMissing: false });
    }, SYNC_DEBOUNCE_MS);
  }

  function exportJsonBackup() {
    const content = JSON.stringify(userState, null, 2);
    downloadBlob(content, `wonder-daily-backup-${getLocalDateKey()}.json`, 'application/json;charset=utf-8');
    showToast('Đã xuất file sao lưu (.json)');
  }

  function handleImportBackupFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result || '{}'));
        if (!parsed || typeof parsed !== 'object') throw new Error('Invalid JSON');
        userState = mergeStates(userState, parsed, { respectRemovals: false });
        saveUserState(true);
        renderAll();
        showToast('Đã nhập & gộp dữ liệu sao lưu an toàn ✓');
      } catch {
        showToast('File sao lưu không hợp lệ');
      }
    };
    reader.readAsText(file);
  }

  // =========================================================================
  // HTML HELPERS & RENDERING
  // =========================================================================
  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeHttpUrl(raw) {
    if (!raw || typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    try {
      const u = new URL(trimmed);
      return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : '';
    } catch {
      return '';
    }
  }

  function renderVibeChips() {
    const container = document.getElementById('vibe-chips');
    if (!container) return;
    container.innerHTML = VIBES.map((v) => {
      const active = ui.vibe === v.id ? 'is-active' : '';
      return `
        <button type="button" class="vibe-chip ${active}" data-vibe="${escapeHtml(v.id)}">
          <span class="vibe-dot" style="background:${escapeHtml(v.color)}" aria-hidden="true"></span>
          <span>${escapeHtml(v.label)}</span>
        </button>
      `;
    }).join('');
  }

  function renderHeaderStats() {
    const streak = computeStreakFromDates(userState.streak.readDates, userState.streak);
    userState.streak = streak;

    const streakEl = document.getElementById('stat-streak');
    const readEl = document.getElementById('stat-read-count');
    const updatedEl = document.getElementById('stat-updated');
    const hiddenLabel = document.getElementById('hidden-count-label');

    const streakText = `${streak.current} ngày`;
    const readText = `${Object.keys(userState.readIds).length} bài`;
    const dateStr = catalogMeta.updatedAt ? formatDisplayDate(catalogMeta.updatedAt) : 'Mới nhất';
    const suffix = catalogMeta.isFallback ? ' (dữ liệu mẫu)' : ` · ${articles.length} bài`;
    const updatedText = `${dateStr}${suffix}`;

    if (streakEl) streakEl.textContent = streakText;
    if (readEl) readEl.textContent = readText;
    if (updatedEl) updatedEl.textContent = updatedText;

    document.querySelectorAll('[data-stat="streak"]').forEach((el) => { el.textContent = streakText; });
    document.querySelectorAll('[data-stat="read-count"]').forEach((el) => { el.textContent = readText; });
    document.querySelectorAll('[data-stat="updated"]').forEach((el) => { el.textContent = updatedText; });

    if (hiddenLabel) hiddenLabel.textContent = String(Object.keys(userState.hiddenIds).length);

    // Tab badges
    const exploreCount = getFilteredArticles({ includeRead: ui.exploreShowRead, includeHidden: false }).length;
    const savedCount = Object.keys(userState.bookmarks).filter((id) => articleById.has(id)).length;
    const badgeExplore = document.getElementById('badge-explore');
    const badgeSaved = document.getElementById('badge-saved');
    const badgeVocab = document.getElementById('badge-vocab');

    if (badgeExplore) badgeExplore.textContent = String(exploreCount);
    if (badgeSaved) badgeSaved.textContent = String(savedCount);
    if (badgeVocab) badgeVocab.textContent = String(userState.vocab.length);

    document.querySelectorAll('[data-badge="explore"]').forEach((el) => { el.textContent = String(exploreCount); });
    document.querySelectorAll('[data-badge="saved"]').forEach((el) => { el.textContent = String(savedCount); });
    document.querySelectorAll('[data-badge="vocab"]').forEach((el) => { el.textContent = String(userState.vocab.length); });
  }

  function updateTodayBadge(count) {
    const str = String(count);
    const badgeToday = document.getElementById('badge-today');
    if (badgeToday) badgeToday.textContent = str;
    document.querySelectorAll('[data-badge="today"]').forEach((el) => { el.textContent = str; });
  }

  function wrapRevealWords(text, startDelayMs, stepMs, maxDelayMs) {
    const tokens = String(text ?? '').split(/(\s+)/);
    let wordIndex = 0;
    return tokens.map((token) => {
      if (!token) return '';
      if (/^\s+$/.test(token)) return token;
      const delay = Math.min(maxDelayMs, startDelayMs + wordIndex * stepMs);
      wordIndex += 1;
      return `<span class="reveal-word" style="--w-delay:${delay}ms">${escapeHtml(token)}</span>`;
    }).join('');
  }

  function resetCardRevealMemory() {
    revealedCardKeys.clear();
  }

  function ensureCardRevealObserver() {
    if (cardRevealObserver || !('IntersectionObserver' in window)) return cardRevealObserver;
    cardRevealObserver = new IntersectionObserver((entries, obs) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const card = entry.target;
        obs.unobserve(card);
        const key = card.dataset.revealKey;
        if (key) revealedCardKeys.add(key);
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            if (!card.isConnected) return;
            card.classList.add('is-revealed');
            setTimeout(() => {
              if (card.isConnected) {
                card.classList.remove('reveal-card', 'is-revealed');
              }
            }, 1550);
          });
        });
      }
    }, {
      rootMargin: '0px 0px -24px 0px',
      threshold: 0.06
    });
    return cardRevealObserver;
  }

  function observeRevealCards(container) {
    if (!container) return;
    if (!isTextRevealActive()) return;
    const obs = ensureCardRevealObserver();
    if (!obs) return;
    container.querySelectorAll('.article-card.reveal-card').forEach((card) => {
      obs.observe(card);
    });
  }

  // =========================================================================
  // PLAYING-CARD DECK STACK, DEAL & SCROLL-TO-FLIP (TODAY FEED)
  // =========================================================================
  function clearCardFlipTimer(card) {
    const entry = deckFlipState.pendingFlipTimers.get(card);
    if (entry !== undefined) {
      clearTimeout(entry.timerId);
      deckFlipState.pendingFlipTimers.delete(card);
    }
  }

  function clearAllPendingFlipTimers() {
    for (const entry of deckFlipState.pendingFlipTimers.values()) {
      clearTimeout(entry.timerId);
    }
    deckFlipState.pendingFlipTimers.clear();
  }

  function cancelDeckDealSequence() {
    deckFlipState.runId += 1;
    deckFlipState.isDealing = false;

    clearAllPendingFlipTimers();

    for (const id of deckFlipState.timers) clearTimeout(id);
    deckFlipState.timers.length = 0;

    for (const id of deckFlipState.rafs) cancelAnimationFrame(id);
    deckFlipState.rafs.length = 0;

    if (cardFlipObserver) {
      cardFlipObserver.disconnect();
      cardFlipObserver = null;
    }

    const grid = document.getElementById('today-grid');
    if (grid) {
      grid.classList.remove('is-deck-stage');
      grid.querySelectorAll('.article-card.is-playing-card').forEach((card) => {
        card.classList.remove('is-stacked', 'is-dealing');
        delete card.dataset.flipQueued;
        card.style.transition = '';
        card.style.transform = '';
        card.style.zIndex = '';
      });
    }
  }

  function scheduleDeckTimer(fn, delayMs) {
    const id = setTimeout(fn, delayMs);
    deckFlipState.timers.push(id);
    return id;
  }

  function scheduleDeckRaf(fn) {
    const id = requestAnimationFrame(fn);
    deckFlipState.rafs.push(id);
    return id;
  }

  function flipPlayingCard(card, runId) {
    if (runId !== deckFlipState.runId) return;
    if (!card || !card.isConnected) return;
    delete card.dataset.flipQueued;
    if (!card.classList.contains('is-face-down')) return;

    clearCardFlipTimer(card);

    const articleId = card.dataset.articleId;
    if (articleId) deckFlipState.flippedIds.add(articleId);

    card.classList.remove('is-face-down');
    card.classList.add('is-flipping');

    let settled = false;
    const settleCard = () => {
      if (settled) return;
      settled = true;
      if (!card.isConnected) return;
      card.classList.remove('is-flipping');
      card.classList.add('is-flipped');
    };

    const inner = card.querySelector('.card-flip-inner');
    if (inner) {
      inner.addEventListener('animationend', (ev) => {
        if (ev.target === inner) settleCard();
      }, { once: true });
    }
    scheduleDeckTimer(settleCard, 700);
  }

  function updateScrollActivity() {
    const now = performance.now();
    const currentY = window.scrollY;
    const dy = Math.abs(currentY - scrollTracker.lastY);
    scrollTracker.lastY = currentY;

    if (dy === 0) return;

    if (now - scrollTracker.lastAt > 240) {
      scrollTracker.burstStartAt = now;
      scrollTracker.burstDist = dy;
      scrollTracker.samples.length = 0;
    } else {
      scrollTracker.burstDist += dy;
    }

    scrollTracker.lastAt = now;
    scrollTracker.samples.push({ t: now, dy });
    const cutoff = now - 130;
    while (scrollTracker.samples.length && scrollTracker.samples[0].t < cutoff) {
      scrollTracker.samples.shift();
    }

    let recentDist = 0;
    for (let i = 0; i < scrollTracker.samples.length; i++) {
      recentDist += scrollTracker.samples[i].dy;
    }

    const burstDuration = now - scrollTracker.burstStartAt;
    scrollTracker.isContinuous = (
      burstDuration >= CONTINUOUS_SCROLL_MIN_MS &&
      scrollTracker.burstDist >= CONTINUOUS_SCROLL_MIN_DIST &&
      recentDist >= CONTINUOUS_SCROLL_MIN_RECENT
    );

    if (scrollTracker.idleTimer) clearTimeout(scrollTracker.idleTimer);
    scrollTracker.idleTimer = setTimeout(() => {
      scrollTracker.idleTimer = null;
      scrollTracker.isContinuous = false;
      scrollTracker.samples.length = 0;
    }, CONTINUOUS_SCROLL_IDLE_MS);
  }

  function getCardVisibleRatio(card) {
    if (!card || !card.isConnected) return 0;
    if (ui.compactDrawerOpen) return 0;
    if (document.querySelector('.modal-backdrop:not([hidden])')) return 0;

    const rect = card.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return 0;

    const compactBar = document.getElementById('compact-bar');
    const topBound = ui.compactBarVisible ? (compactBar?.offsetHeight || 52) : 0;
    const bottomBound = window.innerHeight;
    const rightBound = window.innerWidth;

    const visLeft = Math.max(0, rect.left);
    const visRight = Math.min(rightBound, rect.right);
    const visTop = Math.max(topBound, rect.top);
    const visBottom = Math.min(bottomBound, rect.bottom);

    const visW = Math.max(0, visRight - visLeft);
    const visH = Math.max(0, visBottom - visTop);
    const totalArea = rect.width * rect.height;
    if (totalArea <= 0) return 0;

    const availableHeight = Math.max(1, bottomBound - topBound);
    if (rect.height > availableHeight) {
      const widthRatio = visW / rect.width;
      const screenFillRatio = visH / availableHeight;
      return Math.min(widthRatio, screenFillRatio);
    }

    return (visW * visH) / totalArea;
  }

  function evaluateFullyVisibleCards() {
    if (!deckFlipState.active || ui.tab !== 'today') return;
    const grid = document.getElementById('today-grid');
    if (!grid) return;

    const runId = deckFlipState.runId;
    const currentY = window.scrollY;
    const continuous = scrollTracker.isContinuous;
    const readyCards = Array.from(
      grid.querySelectorAll('.article-card.is-playing-card.is-face-down:not(.is-stacked):not(.is-dealing)')
    );

    const toFlipNow = [];
    const toSchedule = [];

    for (const card of readyCards) {
      if (card.dataset.flipQueued === '1') continue;

      const qualified = getCardVisibleRatio(card) >= CARD_MIN_VISIBLE_RATIO - 0.001;
      const pending = deckFlipState.pendingFlipTimers.get(card);

      if (qualified) {
        if (continuous) {
          clearCardFlipTimer(card);
          toFlipNow.push(card);
        } else if (pending) {
          if (Math.abs(currentY - pending.startScrollY) >= PENDING_CARD_CONTINUE_SCROLL_PX) {
            clearCardFlipTimer(card);
            toFlipNow.push(card);
          }
        } else {
          toSchedule.push(card);
        }
      } else if (pending) {
        if (continuous || Math.abs(currentY - pending.startScrollY) >= PENDING_CARD_CONTINUE_SCROLL_PX) {
          clearCardFlipTimer(card);
          toFlipNow.push(card);
        } else {
          clearCardFlipTimer(card);
        }
      }
    }

    for (const card of Array.from(deckFlipState.pendingFlipTimers.keys())) {
      if (!card.isConnected || !card.classList.contains('is-face-down')) {
        clearCardFlipTimer(card);
      }
    }

    if (toFlipNow.length) {
      toFlipNow.sort((a, b) => Number(a.dataset.cardIndex || 0) - Number(b.dataset.cardIndex || 0));
      toFlipNow.forEach((card, idx) => {
        if (cardFlipObserver) cardFlipObserver.unobserve(card);
        if (idx === 0) {
          flipPlayingCard(card, runId);
        } else {
          card.dataset.flipQueued = '1';
          scheduleDeckTimer(() => flipPlayingCard(card, runId), idx * 45);
        }
      });
    }

    if (toSchedule.length) {
      toSchedule.sort((a, b) => Number(a.dataset.cardIndex || 0) - Number(b.dataset.cardIndex || 0));
      toSchedule.forEach((card, batchIdx) => {
        const delay = CARD_STOPPED_FLIP_DELAY_MS + batchIdx * 50;
        const startScrollY = currentY;
        const timerId = setTimeout(() => {
          deckFlipState.pendingFlipTimers.delete(card);
          if (runId !== deckFlipState.runId) return;
          if (!card.isConnected || !card.classList.contains('is-face-down')) return;
          if (card.classList.contains('is-stacked') || card.classList.contains('is-dealing')) return;
          if (getCardVisibleRatio(card) < CARD_MIN_VISIBLE_RATIO - 0.001) return;
          if (cardFlipObserver) cardFlipObserver.unobserve(card);
          flipPlayingCard(card, runId);
        }, delay);
        deckFlipState.pendingFlipTimers.set(card, { timerId, startScrollY });
      });
    }
  }

  function scheduleDeckVisibilityCheck() {
    if (deckVisibilityRaf) return;
    deckVisibilityRaf = true;
    requestAnimationFrame(() => {
      deckVisibilityRaf = false;
      evaluateFullyVisibleCards();
    });
  }

  function ensureDeckVisibilityListeners() {
    if (deckVisibilityListenersBound) return;
    deckVisibilityListenersBound = true;
    scrollTracker.lastY = window.scrollY;
    window.addEventListener('scroll', () => {
      updateScrollActivity();
      scheduleDeckVisibilityCheck();
    }, { passive: true });
    window.addEventListener('resize', scheduleDeckVisibilityCheck, { passive: true });
  }

  function ensureCardFlipObserver(runId) {
    if (cardFlipObserver) return cardFlipObserver;
    if (!('IntersectionObserver' in window)) return null;

    ensureDeckVisibilityListeners();
    cardFlipObserver = new IntersectionObserver((entries, obs) => {
      if (runId !== deckFlipState.runId) {
        obs.disconnect();
        return;
      }
      if (entries.length) scheduleDeckVisibilityCheck();
    }, {
      threshold: [0, 0.25, 0.5, 0.75, 0.9, 0.95, 1]
    });

    return cardFlipObserver;
  }

  function observePlayingCardFlips(grid, cards, runId) {
    if (!grid || runId !== deckFlipState.runId) return;
    ensureDeckVisibilityListeners();
    const obs = ensureCardFlipObserver(runId);
    cards.forEach((card) => {
      if (!card.isConnected || !card.classList.contains('is-face-down')) return;
      if (obs) obs.observe(card);
    });
    evaluateFullyVisibleCards();
  }

  function runDeckDealSequence(grid, mode) {
    if (!grid) return;
    const cards = Array.from(grid.querySelectorAll('.article-card.is-playing-card'));
    if (!cards.length) return;

    const runId = deckFlipState.runId;
    deckFlipState.isDealing = true;
    grid.classList.add('is-deck-stage');

    const gridRect = grid.getBoundingClientRect();
    const firstRect = cards[0].getBoundingClientRect();
    const originX = gridRect.left + gridRect.width / 2;
    const originY = firstRect.top + firstRect.height / 2;
    const isNarrow = window.innerWidth <= 640;
    const deckScale = isNarrow ? 0.92 : 0.88;
    const riffleSplitX = isNarrow ? 18 : 34;

    const metrics = cards.map((card, i) => {
      const rect = card.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const depth = Math.min(i, 19);
      const stackOffsetX = depth * 0.55;
      const stackOffsetY = depth * 1.35;
      const microRot = i === 0 ? -0.6 : (((i * 7) % 5) - 2) * 0.95;
      const dx = originX - cx + stackOffsetX;
      const dy = originY - cy + stackOffsetY;
      const scaleYRatio = rect.height > 0
        ? Math.max(0.86, Math.min(1.12, firstRect.height / rect.height))
        : 1;
      const isCenterSlot = Math.hypot(originX - cx, originY - cy) <= 44;

      return { card, i, dx, dy, microRot, scaleYRatio, isCenterSlot };
    });

    const stackTransform = (m, extraX = 0, extraY = 0, extraRot = 0, scaleMul = 1) =>
      `translate3d(${(m.dx + extraX).toFixed(1)}px, ${(m.dy + extraY).toFixed(1)}px, 0) rotate(${(m.microRot + extraRot).toFixed(2)}deg) scale(${(deckScale * scaleMul).toFixed(3)}, ${(deckScale * m.scaleYRatio * scaleMul).toFixed(3)})`;

    // Frame 1: Stack all 20 cards immediately at deck origin before first paint
    metrics.forEach((m) => {
      m.card.classList.add('is-stacked');
      m.card.style.transition = 'none';
      m.card.style.zIndex = String(40 - m.i);
      if (mode === 'initial') {
        m.card.style.transform = stackTransform(m, 0, -14, 0, 1.03);
      } else {
        m.card.style.transform = stackTransform(m);
      }
    });

    // Force style/layout flush so initial stacked position commits before transitions begin
    void grid.offsetHeight;

    const dealStartMs = mode === 'reroll' ? 430 : 380;

    scheduleDeckRaf(() => {
      if (runId !== deckFlipState.runId) return;

      if (mode === 'initial') {
        // Gentle settle of the stacked deck onto the feed
        metrics.forEach((m) => {
          m.card.style.transition = 'transform 260ms cubic-bezier(0.22, 1, 0.36, 1)';
          m.card.style.transform = stackTransform(m);
        });
      } else {
        // Crisp playing-card riffle cut before dealing on Reroll
        scheduleDeckTimer(() => {
          if (runId !== deckFlipState.runId) return;
          metrics.forEach((m) => {
            const dir = m.i % 2 === 0 ? -1 : 1;
            m.card.style.transition = 'transform 180ms cubic-bezier(0.3, 0.9, 0.4, 1)';
            m.card.style.transform = stackTransform(m, dir * riffleSplitX, -4, dir * 4.2, 1);
          });
        }, 30);

        scheduleDeckTimer(() => {
          if (runId !== deckFlipState.runId) return;
          metrics.forEach((m) => {
            m.card.style.transition = 'transform 170ms cubic-bezier(0.22, 1, 0.36, 1)';
            m.card.style.transform = stackTransform(m);
          });
        }, 230);
      }
    });

    // Deal cards evenly from top of stack into their feed slots
    const flightDurationMs = 500;
    const lastLaunchDelay = metrics.length > 6
      ? 290 + (metrics.length - 6) * 22
      : Math.max(0, metrics.length - 1) * 58;
    const deckClearMs = dealStartMs + lastLaunchDelay + 40;

    metrics.forEach((m) => {
      const launchDelay = m.i < 6 ? m.i * 58 : 290 + (m.i - 5) * 22;

      scheduleDeckTimer(() => {
        if (runId !== deckFlipState.runId || !m.card.isConnected) return;
        m.card.classList.remove('is-stacked');
        m.card.classList.add('is-dealing');
        if (m.isCenterSlot) {
          m.card.style.zIndex = '1';
        } else {
          m.card.style.zIndex = String(60 - m.i);
        }
        m.card.style.transition = `transform ${flightDurationMs}ms cubic-bezier(0.22, 1, 0.36, 1)`;
        m.card.style.transform = 'translate3d(0, 0, 0) rotate(0deg) scale(1)';
      }, dealStartMs + launchDelay);

      const landMs = Math.max(deckClearMs, dealStartMs + launchDelay + flightDurationMs + 20);
      scheduleDeckTimer(() => {
        if (runId !== deckFlipState.runId || !m.card.isConnected) return;
        m.card.classList.remove('is-dealing');
        m.card.style.transition = '';
        m.card.style.transform = '';
        m.card.style.zIndex = '';
        observePlayingCardFlips(grid, [m.card], runId);
      }, landMs);
    });

    const totalFinishMs = Math.max(deckClearMs, dealStartMs + lastLaunchDelay + flightDurationMs + 40);
    scheduleDeckTimer(() => {
      if (runId !== deckFlipState.runId) return;
      deckFlipState.isDealing = false;
      grid.classList.remove('is-deck-stage');
      evaluateFullyVisibleCards();
    }, totalFinishMs);
  }

  function syncTodayCardStatesInPlace(grid, deck) {
    if (!grid) return false;
    const domCards = grid.querySelectorAll('.article-card[data-article-id]');
    if (domCards.length !== deck.length) return false;

    for (let i = 0; i < deck.length; i++) {
      const card = domCards[i];
      const article = deck[i];
      if (!card || card.dataset.articleId !== article.id) return false;

      const isRead = Boolean(userState.readIds[article.id]);
      const isSaved = Boolean(userState.bookmarks[article.id]);
      const isLiked = Boolean(userState.likedIds[article.id]);

      card.classList.toggle('is-read', isRead);

      const badges = card.querySelector('.card-media-badges');
      if (badges) {
        let readPill = badges.querySelector('.media-pill-read');
        if (isRead && !readPill) {
          readPill = document.createElement('span');
          readPill.className = 'media-pill media-pill-read';
          readPill.textContent = '✓ Đã đọc';
          badges.insertBefore(readPill, badges.firstChild);
        } else if (!isRead && readPill) {
          readPill.remove();
        }
      }

      const readBtn = card.querySelector('[data-action="read"]');
      if (readBtn) {
        readBtn.classList.toggle('is-read-active', isRead);
        readBtn.textContent = isRead ? '✓ Đã đọc' : 'Đã đọc';
      }

      const saveBtn = card.querySelector('[data-action="save"]');
      if (saveBtn) {
        saveBtn.classList.toggle('is-active', isSaved);
        saveBtn.textContent = isSaved ? '★ Đã lưu' : '☆ Lưu';
      }

      const likeBtn = card.querySelector('[data-action="like"]');
      if (likeBtn) {
        likeBtn.classList.toggle('is-active', isLiked);
      }

      card.querySelectorAll('.vocab-chip[data-vocab-preview]').forEach((chip) => {
        const saved = Boolean(getSavedVocabByTerm(chip.dataset.vocabPreview));
        chip.classList.toggle('is-saved', saved);
        let mark = chip.querySelector('.vocab-chip-saved');
        if (saved && !mark) {
          mark = document.createElement('span');
          mark.className = 'vocab-chip-saved';
          mark.setAttribute('aria-label', 'Đã lưu trong sổ từ');
          mark.textContent = '✓';
          chip.appendChild(mark);
        } else if (!saved && mark) {
          mark.remove();
        }
      });
    }
    return true;
  }

  function getSavedVocabByTerm(term) {
    const key = String(term || '').trim().toLowerCase();
    if (!key) return null;
    return userState.vocab.find((v) => v.term.toLowerCase() === key) || null;
  }

  function getVocabLevelMeta(level) {
    if (level === 'C2') return { badge: 'C2', full: 'IELTS 8.0+ · C2', cls: 'level-c2' };
    if (level === 'C1') return { badge: 'C1', full: 'IELTS 7.0+ · C1', cls: 'level-c1' };
    if (level === 'B2') return { badge: 'B2', full: 'IELTS 6.5+ · B2', cls: 'level-b2' };
    return { badge: 'C1+', full: 'Từ học thuật nổi bật', cls: 'level-acad' };
  }

  function highlightTermInSentence(sentence, matchText, fallbackTerm) {
    const raw = String(sentence || '');
    if (!raw) return '';
    const target = String(matchText || fallbackTerm || '').trim();
    if (!target) return escapeHtml(raw);
    const escapedRe = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '[\\s-]+');
    const re = new RegExp(`\\b${escapedRe}\\b`, 'gi');
    let out = '';
    let lastIdx = 0;
    let m;
    while ((m = re.exec(raw)) !== null) {
      out += escapeHtml(raw.slice(lastIdx, m.index));
      out += `<mark class="vocab-ctx-mark">${escapeHtml(m[0])}</mark>`;
      lastIdx = m.index + m[0].length;
    }
    out += escapeHtml(raw.slice(lastIdx));
    return out;
  }

  function buildVocabPreviewNote(item, enDef = '') {
    const metaParts = [];
    if (item.level) metaParts.push(item.level === 'C1+' ? 'Academic' : `IELTS ${item.level}`);
    if (item.pos) metaParts.push(item.pos);
    const prefix = metaParts.length ? `[${metaParts.join(' · ')}] ` : '';
    const body = item.gloss || enDef || '';
    return `${prefix}${body}`.trim();
  }

  function renderCardVocabPreview(article) {
    const list = article.vocabPreview;
    if (!Array.isArray(list) || !list.length) return '';

    const chipsHtml = list.map((item) => {
      const saved = Boolean(getSavedVocabByTerm(item.term));
      const lvl = getVocabLevelMeta(item.level);
      const tooltip = item.gloss
        ? `${item.term} (${item.level}) — ${item.gloss}`
        : `${item.term} — Chạm để xem nghĩa & lưu vào sổ từ`;
      return `
        <button
          type="button"
          class="vocab-chip ${saved ? 'is-saved' : ''}"
          data-vocab-preview="${escapeHtml(item.term)}"
          data-id="${escapeHtml(article.id)}"
          title="${escapeHtml(tooltip)}"
        >
          <span class="vocab-chip-word">${escapeHtml(item.term)}</span>
          <span class="vocab-chip-level ${lvl.cls}">${escapeHtml(lvl.badge)}</span>
          ${saved ? '<span class="vocab-chip-saved" aria-label="Đã lưu trong sổ từ">✓</span>' : ''}
        </button>
      `;
    }).join('');

    return `
      <div class="card-vocab-preview" aria-label="Xem trước từ vựng nổi bật trong bài">
        <div class="card-vocab-head">
          <span class="card-vocab-label">✦ Từ vựng IELTS · Nổi bật</span>
          <span class="card-vocab-hint">Chạm để xem</span>
        </div>
        <div class="card-vocab-chips">${chipsHtml}</div>
      </div>
    `;
  }

  function renderArticleCard(article, options = {}) {
    const playingCard = Boolean(options.playingCard);
    const cardIndex = Number(options.cardIndex || 0);
    const startFaceDown = playingCard && Boolean(options.startFaceDown);

    const isRead = Boolean(userState.readIds[article.id]);
    const isSaved = Boolean(userState.bookmarks[article.id]);
    const isLiked = Boolean(userState.likedIds[article.id]);
    const vibeInfo = VIBE_MAP[article.vibe] || VIBE_MAP['everyday-wonder'];
    const yearPill = article._year
      ? `<span class="meta-pill era-${escapeHtml(article.era)}">${escapeHtml(String(article._year))}</span>`
      : '';
    const summaryText = article.summary || 'Mở bài gốc để khám phá chi tiết câu chuyện này.';

    const revealKey = `${ui.tab}:${article.id}`;
    const shouldReveal = !playingCard && isTextRevealActive() && !revealedCardKeys.has(revealKey);

    let titleHtml = escapeHtml(article.title);
    let summaryHtml = escapeHtml(summaryText);

    if (shouldReveal) {
      const titleWordCount = article.title.trim().split(/\s+/).filter(Boolean).length;
      titleHtml = wrapRevealWords(article.title, 40, 46, 760);
      const summaryStart = Math.min(340, 60 + titleWordCount * 26);
      summaryHtml = wrapRevealWords(summaryText, summaryStart, 42, 980);
    }

    const imgHtml = article.image
      ? `<img class="card-img" src="${escapeHtml(article.image)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">`
      : '';

    const paidPill = !article.free
      ? '<span class="meta-pill meta-pill-paid">Có giới hạn</span>'
      : '';

    const readOverlay = isRead
      ? '<span class="media-pill media-pill-read">✓ Đã đọc</span>'
      : '';

    const cardClasses = [
      'article-card',
      isRead ? 'is-read' : '',
      shouldReveal ? 'reveal-card' : '',
      playingCard ? 'is-playing-card' : '',
      playingCard ? (startFaceDown ? 'is-face-down' : 'is-flipped') : ''
    ].filter(Boolean).join(' ');

    const frontInnerHtml = `
        <div class="card-media">
          <div class="card-banner vibe-${escapeHtml(article.vibe)}" aria-hidden="true">
            <span class="banner-vibe">${escapeHtml(vibeInfo.label)}</span>
            <span class="banner-source">${escapeHtml(article.source_name)}</span>
          </div>
          ${imgHtml}
          <div class="card-media-badges">
            ${readOverlay}
            <span class="media-pill">${escapeHtml(article.level)}</span>
          </div>
        </div>

        <div class="card-body">
          <div class="card-meta-row">
            <span class="source-tag">${escapeHtml(article.source_name)}</span>
            ${yearPill}
            ${paidPill}
          </div>

          <h3 class="card-title">
            <a href="${escapeHtml(article.url)}" target="_blank" rel="noopener noreferrer">${titleHtml}</a>
          </h3>

          <p class="card-summary">${summaryHtml}</p>

          ${renderCardVocabPreview(article)}

          <div class="card-actions">
            <div class="card-actions-primary">
              <a class="btn btn-accent btn-read-link" href="${escapeHtml(article.url)}" target="_blank" rel="noopener noreferrer">
                Đọc bài ↗
              </a>
              <button type="button" class="act-btn ${isRead ? 'is-read-active' : ''}" data-action="read" data-id="${escapeHtml(article.id)}" title="Đánh dấu đã đọc">
                ${isRead ? '✓ Đã đọc' : 'Đã đọc'}
              </button>
              <button type="button" class="act-btn ${isSaved ? 'is-active' : ''}" data-action="save" data-id="${escapeHtml(article.id)}" title="Lưu đọc sau">
                ${isSaved ? '★ Đã lưu' : '☆ Lưu'}
              </button>
            </div>

            <div class="card-actions-secondary">
              <button type="button" class="act-btn" data-action="vocab" data-id="${escapeHtml(article.id)}">+ Lưu từ</button>
              <button type="button" class="act-btn act-btn-gemini" data-action="gemini" data-id="${escapeHtml(article.id)}">✦ Hỏi Gemini</button>
              <button type="button" class="act-btn ${isLiked ? 'is-active' : ''}" data-action="like" data-id="${escapeHtml(article.id)}" title="Tăng nhẹ xác suất nguồn &amp; chủ đề này">Hợp gu (+)</button>
              <button type="button" class="act-btn act-btn-hide" data-action="hide" data-id="${escapeHtml(article.id)}" title="Ẩn bài này và giảm nhẹ chủ đề/nguồn">Ẩn (-)</button>
            </div>
          </div>
        </div>
    `;

    const extraAttrs = [
      `data-article-id="${escapeHtml(article.id)}"`,
      shouldReveal ? `data-reveal-key="${escapeHtml(revealKey)}"` : '',
      playingCard ? `data-card-index="${cardIndex}"` : ''
    ].filter(Boolean).join(' ');

    if (!playingCard) {
      return `
      <article class="${cardClasses}" ${extraAttrs}>
        ${frontInnerHtml}
      </article>
      `;
    }

    const cardNum = String(cardIndex + 1).padStart(2, '0');
    return `
      <article class="${cardClasses}" ${extraAttrs}>
        <div class="card-flip-inner">
          <div class="card-face card-face-front">
            ${frontInnerHtml}
          </div>
          <div class="card-face card-face-back" aria-hidden="true">
            <div class="card-back-frame">
              <div class="card-back-corner card-back-corner-tl">
                <span class="card-back-num">${cardNum}</span>
                <span class="card-back-pip">✦</span>
              </div>
              <div class="card-back-center">
                <div class="card-back-medallion">
                  <img src="./wonder-logo.png" class="card-back-logo" alt="" decoding="async">
                  <span class="card-back-daily">DAILY</span>
                </div>
                <span class="card-back-ornament">✦ · ✦ · ✦</span>
              </div>
              <div class="card-back-corner card-back-corner-br">
                <span class="card-back-num">${cardNum}</span>
                <span class="card-back-pip">✦</span>
              </div>
              <div class="card-back-sheen"></div>
            </div>
          </div>
        </div>
      </article>
    `;
  }

  function renderTodayTab() {
    const grid = document.getElementById('today-grid');
    const metaEl = document.getElementById('today-meta');
    const noticeEl = document.getElementById('today-notice');
    if (!grid) return;

    const todayLabel = new Date().toLocaleDateString('vi-VN', {
      weekday: 'long',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric'
    });

    const query = ui.search.trim();
    if (query) {
      cancelDeckDealSequence();
      const matches = getFilteredArticles({ includeRead: true, includeHidden: false });
      const shown = matches.slice(0, DECK_SIZE);
      if (metaEl) metaEl.textContent = `Kết quả tìm kiếm cho "${query}" (${matches.length} bài)`;
      if (noticeEl) {
        noticeEl.hidden = false;
        noticeEl.innerHTML = `
          <span>Đang hiển thị kết quả tìm kiếm trong toàn kho bài. Xóa ô tìm kiếm để quay lại Thực đơn Hôm nay.</span>
          <button type="button" class="btn btn-ghost btn-sm" id="btn-reset-today-search">Về Thực đơn Hôm nay</button>
        `;
      }
      updateTodayBadge(shown.length);
      grid.innerHTML = shown.length
        ? shown.map((a) => renderArticleCard(a)).join('')
        : `<div class="empty-state"><h3>Không tìm thấy bài phù hợp</h3><p>Hãy thử từ khóa khác hoặc mở rộng bộ lọc phía trên.</p></div>`;
      observeRevealCards(grid);
      return;
    }

    const deck = getOrCreateDailyDeck(false);
    const readInDeck = deck.filter((a) => userState.readIds[a.id]).length;
    updateTodayBadge(deck.length);

    if (metaEl) {
      metaEl.textContent = `${todayLabel} · ${readInDeck}/${deck.length} bài đã đọc · Cố định trong ngày`;
    }

    const hasCustomFilter = ui.vibe !== 'all' || ui.level !== 'all' || !ui.freeOnly;
    if (noticeEl) {
      if (hasCustomFilter) {
        noticeEl.hidden = false;
        noticeEl.innerHTML = `
          <span>Đang bốc Thực đơn Hôm nay theo bộ lọc hiện tại.</span>
          <button type="button" class="btn btn-ghost btn-sm" id="btn-reset-filters">Đặt lại bộ lọc</button>
        `;
      } else {
        noticeEl.hidden = true;
      }
    }

    if (!deck.length) {
      cancelDeckDealSequence();
      deckFlipState.active = false;
      deckFlipState.signature = null;
      pendingDeckDeal = null;
      grid.innerHTML = `
        <div class="empty-state">
          <h3>Kho bài lọc hiện tại đã đọc hết hoặc đang trống</h3>
          <p>Bạn có thể mở rộng bộ lọc Chủ đề / Cấp độ, bật thêm nguồn mở rộng hoặc chuyển sang tab Khám phá kho.</p>
          <button type="button" class="btn btn-accent" id="btn-empty-reset">Đặt lại bộ lọc</button>
        </div>
      `;
      return;
    }

    const deckSig = `${getDeckCacheKey()}:${deck.map((a) => a.id).join(',')}`;
    const dealMode = pendingDeckDeal;
    pendingDeckDeal = null;

    if (dealMode && !isReducedMotion()) {
      cancelDeckDealSequence();
      deckFlipState.active = true;
      deckFlipState.signature = deckSig;
      deckFlipState.flippedIds.clear();

      grid.innerHTML = deck
        .map((a, idx) => renderArticleCard(a, { playingCard: true, cardIndex: idx, startFaceDown: true }))
        .join('');
      runDeckDealSequence(grid, dealMode);
      return;
    }

    if (dealMode && isReducedMotion()) {
      cancelDeckDealSequence();
      deckFlipState.active = false;
      deckFlipState.signature = deckSig;
      grid.innerHTML = deck.map((a) => renderArticleCard(a)).join('');
      return;
    }

    // Preserve active playing-card deck DOM in place when only item states changed (Read/Save/Like/Sync)
    if (deckFlipState.active && deckFlipState.signature === deckSig && syncTodayCardStatesInPlace(grid, deck)) {
      if (!deckFlipState.isDealing && !cardFlipObserver) {
        const faceDownCards = Array.from(grid.querySelectorAll('.article-card.is-playing-card.is-face-down'));
        if (faceDownCards.length) {
          observePlayingCardFlips(grid, faceDownCards, deckFlipState.runId);
        }
      }
      return;
    }

    // If playing-card mode is active (e.g. returned from another tab/search, or replaced a hidden card),
    // keep already-flipped cards open and let remaining face-down cards flip on scroll
    if (deckFlipState.active && !isReducedMotion()) {
      cancelDeckDealSequence();
      deckFlipState.signature = deckSig;
      grid.innerHTML = deck
        .map((a, idx) => renderArticleCard(a, {
          playingCard: true,
          cardIndex: idx,
          startFaceDown: !deckFlipState.flippedIds.has(a.id)
        }))
        .join('');
      const faceDownCards = Array.from(grid.querySelectorAll('.article-card.is-playing-card.is-face-down'));
      if (faceDownCards.length) {
        observePlayingCardFlips(grid, faceDownCards, deckFlipState.runId);
      }
      return;
    }

    cancelDeckDealSequence();
    deckFlipState.active = false;
    deckFlipState.signature = deckSig;
    grid.innerHTML = deck.map((a) => renderArticleCard(a)).join('');
    observeRevealCards(grid);
  }

  function renderExploreTab() {
    const grid = document.getElementById('explore-grid');
    const metaEl = document.getElementById('explore-meta');
    const pagEl = document.getElementById('explore-pagination');
    if (!grid) return;

    const list = getFilteredArticles({ includeRead: ui.exploreShowRead, includeHidden: false });

    list.sort((a, b) => {
      if (ui.exploreSort === 'wonder') {
        return (b.wonder_score - a.wonder_score) || (b._time - a._time);
      }
      if (ui.exploreSort === 'classic') {
        return (a._time || 9e15) - (b._time || 9e15);
      }
      return b._time - a._time;
    });

    const totalPages = Math.max(1, Math.ceil(list.length / EXPLORE_PAGE_SIZE));
    if (ui.explorePage > totalPages) ui.explorePage = totalPages;
    if (ui.explorePage < 1) ui.explorePage = 1;

    const start = (ui.explorePage - 1) * EXPLORE_PAGE_SIZE;
    const pageItems = list.slice(start, start + EXPLORE_PAGE_SIZE);

    if (metaEl) {
      metaEl.textContent = `${list.length} bài phù hợp · Trang ${ui.explorePage}/${totalPages}`;
    }

    if (!pageItems.length) {
      grid.innerHTML = `
        <div class="empty-state">
          <h3>Không có bài viết nào khớp bộ lọc</h3>
          <p>Thử bỏ bớt điều kiện lọc hoặc đổi từ khóa tìm kiếm.</p>
        </div>
      `;
      if (pagEl) pagEl.innerHTML = '';
      return;
    }

    grid.innerHTML = pageItems.map((a) => renderArticleCard(a)).join('');
    observeRevealCards(grid);
    renderPagination(pagEl, ui.explorePage, totalPages);
  }

  function renderPagination(container, current, total) {
    if (!container) return;
    if (total <= 1) {
      container.innerHTML = '';
      return;
    }

    const pages = new Set([1, total, current - 1, current, current + 1]);
    const sorted = Array.from(pages).filter((p) => p >= 1 && p <= total).sort((a, b) => a - b);

    let html = `<button type="button" class="page-btn" data-page="${current - 1}" ${current <= 1 ? 'disabled' : ''}>← Trước</button>`;
    let prev = 0;
    for (const p of sorted) {
      if (prev && p - prev > 1) html += '<span class="page-ellipsis">…</span>';
      html += `<button type="button" class="page-btn ${p === current ? 'is-active' : ''}" data-page="${p}">${p}</button>`;
      prev = p;
    }
    html += `<button type="button" class="page-btn" data-page="${current + 1}" ${current >= total ? 'disabled' : ''}>Sau →</button>`;
    container.innerHTML = html;
  }

  function renderSavedTab() {
    const grid = document.getElementById('saved-grid');
    const metaEl = document.getElementById('saved-meta');
    if (!grid) return;

    const savedArticles = getFilteredArticles({ includeRead: true, includeHidden: true })
      .filter((a) => Boolean(userState.bookmarks[a.id]))
      .sort((a, b) => (userState.bookmarks[b.id] || 0) - (userState.bookmarks[a.id] || 0));

    if (metaEl) metaEl.textContent = `${savedArticles.length} bài trong danh sách đọc sau`;

    if (!savedArticles.length) {
      const totalSaved = Object.keys(userState.bookmarks).length;
      grid.innerHTML = `
        <div class="empty-state">
          <h3>${totalSaved ? 'Không có bài đã lưu khớp bộ lọc' : 'Chưa có bài viết nào được lưu'}</h3>
          <p>${totalSaved ? 'Hãy xóa bớt bộ lọc phía trên để xem toàn bộ bài đã lưu.' : 'Bấm nút "☆ Lưu" trên bất kỳ thẻ bài nào để dành đọc sau.'}</p>
        </div>
      `;
      return;
    }

    grid.innerHTML = savedArticles.map((a) => renderArticleCard(a)).join('');
    observeRevealCards(grid);
  }

  function renderVocabTab() {
    const listEl = document.getElementById('vocab-list');
    const metaEl = document.getElementById('vocab-meta');
    if (!listEl) return;

    const q = ui.vocabSearch.trim().toLowerCase();
    const filtered = userState.vocab
      .filter((v) => {
        if (!q) return true;
        return `${v.term} ${v.note} ${v.context} ${v.article_title}`.toLowerCase().includes(q);
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);

    if (metaEl) {
      metaEl.textContent = q
        ? `${filtered.length}/${userState.vocab.length} mục khớp "${ui.vocabSearch.trim()}"`
        : `${userState.vocab.length} mục từ đã lưu`;
    }

    if (!filtered.length) {
      listEl.innerHTML = `
        <div class="empty-state">
          <h3>${userState.vocab.length ? 'Không tìm thấy từ phù hợp' : 'Sổ từ vựng đang trống'}</h3>
          <p>${userState.vocab.length ? 'Thử từ khóa tìm kiếm khác.' : 'Bấm "+ Lưu từ" trên thẻ bài báo hoặc "+ Thêm từ mới" để tích lũy từ vựng C1-C2.'}</p>
        </div>
      `;
      return;
    }

    listEl.innerHTML = filtered.map((item) => {
      const dicts = getDictUrls(item.term);
      const artUrl = safeHttpUrl(item.article_url);
      const sourceRow = item.article_title
        ? `<div class="vocab-source">
            <span>Nguồn bài:</span>
            ${artUrl
              ? `<a href="${escapeHtml(artUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.article_title)} ↗</a>`
              : `<span>${escapeHtml(item.article_title)}</span>`}
          </div>`
        : '';

      return `
        <article class="vocab-card" data-vocab-id="${escapeHtml(item.id)}">
          <div class="vocab-card-head">
            <h3 class="vocab-term">${escapeHtml(item.term)}</h3>
            <span class="vocab-date">${escapeHtml(formatDisplayDate(item.created_at))}</span>
          </div>

          ${item.note ? `<p class="vocab-note">${escapeHtml(item.note)}</p>` : ''}
          ${item.context ? `<blockquote class="vocab-context">${escapeHtml(item.context)}</blockquote>` : ''}
          ${sourceRow}

          <div class="vocab-links-row">
            <div class="dict-links">
              <a class="dict-link" href="${escapeHtml(dicts.cambridge)}" target="_blank" rel="noopener noreferrer">🔊 Cambridge ↗</a>
              <a class="dict-link" href="${escapeHtml(dicts.oxford)}" target="_blank" rel="noopener noreferrer">🔊 Oxford ↗</a>
            </div>
            <div class="vocab-card-actions">
              <button type="button" class="act-btn" data-vocab-action="edit" data-id="${escapeHtml(item.id)}">Sửa</button>
              <button type="button" class="act-btn act-btn-hide" data-vocab-action="delete" data-id="${escapeHtml(item.id)}">Xóa</button>
            </div>
          </div>
        </article>
      `;
    }).join('');
  }

  function renderAll() {
    // Sync filter controls to state
    const levelSel = document.getElementById('level-select');
    const freeToggle = document.getElementById('free-only-toggle');
    const eraSel = document.getElementById('era-mode-select');
    const clearSearchBtn = document.getElementById('btn-clear-search');
    const filterBar = document.getElementById('filter-bar');

    if (levelSel) levelSel.value = ui.level;
    if (freeToggle) freeToggle.checked = ui.freeOnly;
    if (eraSel) eraSel.value = ui.eraMode;
    if (clearSearchBtn) clearSearchBtn.hidden = !ui.search;
    if (filterBar) filterBar.hidden = ui.tab === 'vocab';

    // Tab panels visibility (sync both main header nav & compact drawer nav)
    document.querySelectorAll('.nav-tab[data-tab]').forEach((btn) => {
      const active = btn.dataset.tab === ui.tab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    });

    ['today', 'explore', 'saved', 'vocab'].forEach((name) => {
      const panel = document.getElementById(`panel-${name}`);
      if (panel) {
        const active = ui.tab === name;
        panel.hidden = !active;
        panel.classList.toggle('is-active', active);
      }
    });

    renderVibeChips();
    renderHeaderStats();

    if (ui.tab !== 'today' && (deckFlipState.isDealing || cardFlipObserver)) {
      cancelDeckDealSequence();
    }

    if (ui.tab === 'today') renderTodayTab();
    else if (ui.tab === 'explore') renderExploreTab();
    else if (ui.tab === 'saved') renderSavedTab();
    else if (ui.tab === 'vocab') renderVocabTab();

    if (ui.vocabPreviewTarget && (!vocabPopoverAnchor || !vocabPopoverAnchor.isConnected)) {
      closeVocabPreviewPopover();
    }
  }

  // =========================================================================
  // MODALS, POPOVER, THEME & TOAST
  // =========================================================================
  function openModal(modalId) {
    const el = document.getElementById(modalId);
    if (!el) return;
    el.hidden = false;
    document.body.style.overflow = 'hidden';
  }

  function closeModal(modalId) {
    const el = document.getElementById(modalId);
    if (!el) return;
    el.hidden = true;
    if (!document.querySelector('.modal-backdrop:not([hidden])')) {
      document.body.style.overflow = '';
      scheduleDeckVisibilityCheck();
    }
  }

  function openVocabModal({ article = null, existing = null, prefill = null } = {}) {
    ui.vocabModalArticle = article;
    const titleEl = document.getElementById('vocab-modal-title');
    const editIdEl = document.getElementById('vocab-edit-id');
    const refEl = document.getElementById('vocab-article-ref');
    const termEl = document.getElementById('vocab-term-input');
    const ctxEl = document.getElementById('vocab-context-input');
    const noteEl = document.getElementById('vocab-note-input');

    if (existing) {
      titleEl.textContent = 'Chỉnh sửa từ vựng';
      editIdEl.value = existing.id;
      termEl.value = existing.term;
      ctxEl.value = existing.context || '';
      noteEl.value = existing.note || '';
      if (existing.article_title) {
        refEl.hidden = false;
        refEl.innerHTML = `Bài báo: <strong>${escapeHtml(existing.article_title)}</strong>`;
      } else {
        refEl.hidden = true;
      }
    } else {
      titleEl.textContent = 'Lưu vào Sổ từ vựng';
      editIdEl.value = '';
      termEl.value = prefill?.term ? String(prefill.term) : '';
      ctxEl.value = prefill?.context ? String(prefill.context) : '';
      noteEl.value = prefill?.note ? String(prefill.note) : '';
      if (article) {
        refEl.hidden = false;
        refEl.innerHTML = `Từ bài: <strong>${escapeHtml(article.title)}</strong> (${escapeHtml(article.source_name)})`;
      } else {
        refEl.hidden = true;
      }
    }

    openModal('vocab-modal');
    setTimeout(() => termEl.focus(), 40);
  }

  function openSyncModal() {
    const tokenEl = document.getElementById('gist-token-input');
    const gistEl = document.getElementById('gist-id-input');
    if (tokenEl) tokenEl.value = syncConfig.token;
    if (gistEl) gistEl.value = syncConfig.gistId;
    refreshSyncStatusUi();
    openModal('sync-modal');
  }

  function openGeminiMenu(anchorBtn, articleId) {
    const menu = document.getElementById('gemini-menu');
    if (!menu) return;

    closeFontMenu();
    closeVocabPreviewPopover();

    if (!menu.hidden && ui.geminiTargetId === articleId) {
      closeGeminiMenu();
      return;
    }

    ui.geminiTargetId = articleId;
    menu.hidden = false;

    const rect = anchorBtn.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const margin = 12;

    let left = rect.left;
    if (left + menuRect.width > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - menuRect.width - margin);
    }

    let top = rect.bottom + 6;
    if (top + menuRect.height > window.innerHeight - margin) {
      top = Math.max(margin, rect.top - menuRect.height - 6);
    }

    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }

  function closeGeminiMenu() {
    const menu = document.getElementById('gemini-menu');
    if (menu) menu.hidden = true;
    ui.geminiTargetId = null;
  }

  function stopVocabPreviewAudio() {
    if (vocabPreviewAudio) {
      try {
        vocabPreviewAudio.pause();
      } catch {
        // Ignore audio pause errors
      }
      vocabPreviewAudio = null;
    }
  }

  function positionVocabPreviewPopover() {
    const popover = document.getElementById('vocab-preview-popover');
    if (!popover || popover.hidden || !vocabPopoverAnchor || !vocabPopoverAnchor.isConnected) return;

    const rect = vocabPopoverAnchor.getBoundingClientRect();
    const popRect = popover.getBoundingClientRect();
    const margin = 12;

    let left = rect.left;
    if (left + popRect.width > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - popRect.width - margin);
    }
    if (left < margin) left = margin;

    let top = rect.bottom + 8;
    if (top + popRect.height > window.innerHeight - margin) {
      const above = rect.top - popRect.height - 8;
      top = above >= margin ? above : Math.max(margin, window.innerHeight - popRect.height - margin);
    }

    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
  }

  function closeVocabPreviewPopover() {
    const popover = document.getElementById('vocab-preview-popover');
    if (popover) popover.hidden = true;
    if (vocabPopoverAnchor && vocabPopoverAnchor.isConnected) {
      vocabPopoverAnchor.classList.remove('is-open');
    }
    vocabPopoverAnchor = null;
    ui.vocabPreviewTarget = null;
    vocabPopoverLiveEnDef = '';
    vocabPopoverReqId += 1;
    stopVocabPreviewAudio();
  }

  function quickSavePreviewVocab(article, item) {
    const now = Date.now();
    const termKey = item.term.toLowerCase();
    delete userState.removed.vocab[termKey];

    const contextText = item.inCard ? item.context : '';
    const noteText = buildVocabPreviewNote(item, vocabPopoverLiveEnDef);
    const existing = getSavedVocabByTerm(item.term);
    let savedItem = existing;

    if (existing) {
      if (contextText && !existing.context) existing.context = contextText;
      if (noteText && !existing.note) existing.note = noteText;
      existing.updatedAt = now;
    } else {
      savedItem = {
        id: `v_${now}_${cryptoRandomInt(1e6)}`,
        term: item.term,
        context: contextText,
        note: noteText,
        article_id: article.id,
        article_title: article.title,
        article_url: article.url,
        created_at: new Date().toISOString(),
        updatedAt: now
      };
      userState.vocab.unshift(savedItem);
    }

    saveUserState(true);
    renderAll();

    showToast(`Đã lưu "${item.term}" vào Sổ từ vựng ✓`, {
      actionLabel: 'Chỉnh sửa',
      onAction: () => {
        const latest = userState.vocab.find((v) => v.id === savedItem.id);
        if (latest) openVocabModal({ existing: latest });
      }
    });
  }

  function openVocabPreviewPopover(anchorBtn, articleId, term) {
    const popover = document.getElementById('vocab-preview-popover');
    const article = articleById.get(articleId);
    if (!popover || !article) return;

    const item = (article.vocabPreview || []).find((v) => v.term === term);
    if (!item) return;

    closeGeminiMenu();
    closeFontMenu();

    if (
      !popover.hidden &&
      ui.vocabPreviewTarget &&
      ui.vocabPreviewTarget.articleId === articleId &&
      ui.vocabPreviewTarget.term === term
    ) {
      closeVocabPreviewPopover();
      return;
    }

    if (vocabPopoverAnchor && vocabPopoverAnchor.isConnected) {
      vocabPopoverAnchor.classList.remove('is-open');
    }

    stopVocabPreviewAudio();
    vocabPopoverAnchor = anchorBtn;
    anchorBtn.classList.add('is-open');
    ui.vocabPreviewTarget = { articleId, term };
    vocabPopoverLiveEnDef = '';

    const lvl = getVocabLevelMeta(item.level);
    const saved = getSavedVocabByTerm(item.term);
    const dicts = getDictUrls(item.term);
    const showSurface = item.surface && item.surface.toLowerCase() !== item.term.toLowerCase();

    const contextHtml = item.inCard && item.context
      ? `
        <div class="vp-context-wrap">
          <span class="vp-section-label">Ngữ cảnh trong bài</span>
          <blockquote class="vp-context">${highlightTermInSentence(item.context, item.matchText, item.term)}</blockquote>
        </div>
      `
      : `
        <p class="vp-source-note">Xuất hiện trong nội dung bài báo gốc.</p>
      `;

    const primarySaveHtml = saved
      ? `
        <button type="button" class="btn btn-ghost btn-sm vp-save-btn is-saved" data-vp-action="edit-existing">
          ✓ Đã lưu · Sửa ghi chú
        </button>
      `
      : `
        <button type="button" class="btn btn-accent btn-sm vp-save-btn" data-vp-action="quick-save">
          + Lưu vào sổ từ
        </button>
        <button type="button" class="btn btn-ghost btn-sm" data-vp-action="edit-save" title="Mở form chỉnh sửa trước khi lưu">
          ✎ Ghi chú
        </button>
      `;

    popover.innerHTML = `
      <div class="vp-top">
        <div class="vp-title-group">
          <div class="vp-word-row">
            <h4 class="vp-word">${escapeHtml(item.term)}</h4>
            <span class="vocab-chip-level ${lvl.cls} vp-level-pill">${escapeHtml(lvl.full)}</span>
          </div>
          <div class="vp-sub-meta">
            ${item.pos ? `<span class="vp-pos" id="vp-pos-pill">${escapeHtml(item.pos)}</span>` : '<span class="vp-pos" id="vp-pos-pill" hidden></span>'}
            ${showSurface ? `<span class="vp-surface">trong bài: <em>${escapeHtml(item.surface)}</em></span>` : ''}
          </div>
        </div>
        <button type="button" class="font-popover-close" data-vp-action="close" aria-label="Đóng xem trước từ vựng">×</button>
      </div>

      <div id="vp-phonetic-row" class="vp-phonetic-row" hidden>
        <span id="vp-phonetic-text" class="vp-phonetic"></span>
        <button type="button" id="vp-audio-btn" class="vp-audio-btn" data-vp-action="play-audio" hidden>
          🔊 Nghe
        </button>
      </div>

      <div class="vp-meaning-box">
        ${item.gloss
          ? `<p class="vp-gloss">${escapeHtml(item.gloss)}</p>`
          : `<p class="vp-gloss vp-gloss-pending" id="vp-gloss-fallback">${item.isPhrase ? 'Cụm từ học thuật đáng chú ý — xem thêm chi tiết tại Cambridge / Oxford.' : 'Đang tra nhanh định nghĩa...'}</p>`}
        <p class="vp-en-def" id="vp-en-def" hidden></p>
      </div>

      ${contextHtml}

      <div class="vp-actions-row">
        ${primarySaveHtml}
      </div>

      <div class="vp-dict-row">
        <a class="vp-dict-link" href="${escapeHtml(dicts.cambridge)}" target="_blank" rel="noopener noreferrer">🔊 Cambridge ↗</a>
        <a class="vp-dict-link" href="${escapeHtml(dicts.oxford)}" target="_blank" rel="noopener noreferrer">🔊 Oxford ↗</a>
      </div>
    `;

    popover.hidden = false;
    positionVocabPreviewPopover();

    // Enrich asynchronously with IPA phonetics, audio & concise English definition when online
    const reqId = ++vocabPopoverReqId;
    if (
      !item.isPhrase &&
      window.WonderVocabPreview &&
      typeof window.WonderVocabPreview.fetchDictionaryMeta === 'function'
    ) {
      window.WonderVocabPreview.fetchDictionaryMeta(item.term).then((meta) => {
        if (reqId !== vocabPopoverReqId || popover.hidden) return;
        const fallbackEl = document.getElementById('vp-gloss-fallback');

        if (!meta) {
          if (fallbackEl) {
            fallbackEl.textContent = 'Tra nghĩa chi tiết & ví dụ chuẩn tại Cambridge / Oxford bên dưới.';
          }
          return;
        }

        if (meta.phonetic || meta.audio) {
          const row = document.getElementById('vp-phonetic-row');
          const txt = document.getElementById('vp-phonetic-text');
          const audioBtn = document.getElementById('vp-audio-btn');
          if (row) row.hidden = false;
          if (txt && meta.phonetic) txt.textContent = meta.phonetic;
          if (audioBtn && meta.audio) {
            audioBtn.dataset.audioUrl = meta.audio;
            audioBtn.hidden = false;
          }
        }

        if (!item.pos && meta.enPos) {
          const posPill = document.getElementById('vp-pos-pill');
          if (posPill) {
            posPill.textContent = meta.enPos;
            posPill.hidden = false;
          }
        }

        if (meta.enDef) {
          vocabPopoverLiveEnDef = meta.enDef;
          const defEl = document.getElementById('vp-en-def');
          if (defEl) {
            defEl.textContent = meta.enDef;
            defEl.hidden = false;
          }
          if (fallbackEl) fallbackEl.hidden = true;
        } else if (fallbackEl) {
          fallbackEl.textContent = 'Tra nghĩa chi tiết & ví dụ chuẩn tại Cambridge / Oxford bên dưới.';
        }

        positionVocabPreviewPopover();
      });
    }
  }

  function renderFontOptions() {
    const listEl = document.getElementById('font-options-list');
    if (!listEl) return;

    if (!listEl.children.length) {
      listEl.innerHTML = FONT_PRESETS.map((preset) => `
        <button
          type="button"
          class="font-option"
          role="menuitemradio"
          aria-checked="false"
          data-font-id="${escapeHtml(preset.id)}"
          data-preview-font="${escapeHtml(preset.id)}"
        >
          <span class="font-option-row">
            <span class="font-option-title">${preset.index}. ${escapeHtml(preset.display)}</span>
            <span class="font-option-badge">${escapeHtml(preset.badge)}</span>
          </span>
          <span class="font-option-sub">${escapeHtml(preset.sub)}</span>
        </button>
      `).join('');
    }

    listEl.querySelectorAll('[data-font-id]').forEach((btn) => {
      const preset = FONT_PRESET_MAP[btn.dataset.fontId];
      if (!preset) return;
      const isActive = ui.font === preset.id;
      btn.classList.toggle('is-active', isActive);
      btn.setAttribute('aria-checked', String(isActive));
      const badgeEl = btn.querySelector('.font-option-badge');
      if (badgeEl) badgeEl.textContent = isActive ? '✓ Đang dùng' : preset.badge;
    });
  }

  function applyFontPreset(presetId, persist = true) {
    const preset = FONT_PRESET_MAP[presetId] || FONT_PRESET_MAP[DEFAULT_FONT_PRESET];
    ui.font = preset.id;
    document.documentElement.setAttribute('data-font', preset.id);

    if (persist) {
      try {
        localStorage.setItem(STORAGE_KEYS.FONT, preset.id);
      } catch {
        // Ignore storage errors
      }
    }

    const indexEl = document.getElementById('font-active-index');
    const metaEl = document.getElementById('font-specimen-meta');
    const italicEl = document.getElementById('font-specimen-italic');

    if (indexEl) indexEl.textContent = `${preset.index}/${FONT_PRESETS.length}`;
    if (metaEl) metaEl.textContent = preset.spec;
    if (italicEl) italicEl.hidden = !preset.hasItalic;

    renderFontOptions();
  }

  function positionFontMenu() {
    const anchor = document.getElementById(ui.fontMenuAnchorId) || document.getElementById('btn-font-switcher');
    const menu = document.getElementById('font-menu');
    if (!anchor || !menu || menu.hidden) return;

    const rect = anchor.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const margin = 12;

    let left = rect.right - menuRect.width;
    if (left < margin) left = margin;
    if (left + menuRect.width > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - menuRect.width - margin);
    }

    let top = rect.bottom + 8;
    if (top + menuRect.height > window.innerHeight - margin) {
      top = Math.max(margin, window.innerHeight - menuRect.height - margin);
    }

    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }

  function openFontMenu(anchorId = 'btn-font-switcher') {
    const btn = document.getElementById('btn-font-switcher');
    const menu = document.getElementById('font-menu');
    if (!menu) return;

    ui.fontMenuAnchorId = anchorId;
    closeGeminiMenu();
    closeVocabPreviewPopover();
    renderFontOptions();
    menu.hidden = false;
    if (btn && anchorId === 'btn-font-switcher') btn.setAttribute('aria-expanded', 'true');
    positionFontMenu();
  }

  function closeFontMenu() {
    const btn = document.getElementById('btn-font-switcher');
    const menu = document.getElementById('font-menu');
    if (menu) menu.hidden = true;
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function toggleFontMenu(anchorId = 'btn-font-switcher') {
    const menu = document.getElementById('font-menu');
    if (!menu) return;
    if (menu.hidden) openFontMenu(anchorId);
    else closeFontMenu();
  }

  function setCompactBarVisible(visible) {
    const bar = document.getElementById('compact-bar');
    if (!bar || ui.compactBarVisible === visible) return;
    ui.compactBarVisible = visible;
    bar.classList.toggle('is-visible', visible);
    bar.setAttribute('aria-hidden', String(!visible));

    const homeBtn = document.getElementById('btn-compact-home');
    const toggleBtn = document.getElementById('btn-compact-toggle');
    if (homeBtn) homeBtn.tabIndex = visible ? 0 : -1;
    if (toggleBtn) toggleBtn.tabIndex = visible ? 0 : -1;

    if (!visible && ui.compactDrawerOpen) {
      closeCompactDrawer();
    }
    scheduleDeckVisibilityCheck();
  }

  function openCompactDrawer() {
    const drawer = document.getElementById('compact-drawer');
    const backdrop = document.getElementById('compact-drawer-backdrop');
    const toggleBtn = document.getElementById('btn-compact-toggle');
    if (!drawer) return;

    closeGeminiMenu();
    closeFontMenu();
    closeVocabPreviewPopover();
    ui.compactDrawerOpen = true;
    clearAllPendingFlipTimers();
    drawer.classList.add('is-open');
    drawer.setAttribute('aria-hidden', 'false');
    if (backdrop) {
      backdrop.classList.add('is-open');
      backdrop.setAttribute('aria-hidden', 'false');
    }
    if (toggleBtn) {
      toggleBtn.setAttribute('aria-expanded', 'true');
      toggleBtn.setAttribute('aria-label', 'Thu gọn bảng điều khiển');
      toggleBtn.title = 'Thu gọn bảng điều khiển';
    }
  }

  function closeCompactDrawer() {
    const drawer = document.getElementById('compact-drawer');
    const backdrop = document.getElementById('compact-drawer-backdrop');
    const toggleBtn = document.getElementById('btn-compact-toggle');
    ui.compactDrawerOpen = false;
    if (drawer) {
      drawer.classList.remove('is-open');
      drawer.setAttribute('aria-hidden', 'true');
    }
    if (backdrop) {
      backdrop.classList.remove('is-open');
      backdrop.setAttribute('aria-hidden', 'true');
    }
    if (toggleBtn) {
      toggleBtn.setAttribute('aria-expanded', 'false');
      toggleBtn.setAttribute('aria-label', 'Mở bảng điều khiển');
      toggleBtn.title = 'Mở bảng điều khiển';
    }
    scheduleDeckVisibilityCheck();
  }

  function toggleCompactDrawer() {
    if (ui.compactDrawerOpen) closeCompactDrawer();
    else openCompactDrawer();
  }

  function setupCompactHeaderObserver() {
    const sentinel = document.getElementById('header-sentinel');
    if (sentinel && 'IntersectionObserver' in window) {
      const headerObs = new IntersectionObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        const scrolledPast = !entry.isIntersecting && entry.boundingClientRect.top < 0;
        setCompactBarVisible(scrolledPast);
      }, { threshold: 0 });
      headerObs.observe(sentinel);
      return;
    }

    let rafPending = false;
    window.addEventListener('scroll', () => {
      if (rafPending) return;
      rafPending = true;
      requestAnimationFrame(() => {
        rafPending = false;
        setCompactBarVisible(window.scrollY > 140);
      });
    }, { passive: true });
  }

  function applyTextRevealSetting(enabled, { persist = true, rerender = false } = {}) {
    ui.textReveal = Boolean(enabled);
    const fontToggle = document.getElementById('font-reveal-toggle');
    const drawerToggle = document.getElementById('drawer-reveal-toggle');
    if (fontToggle) fontToggle.checked = ui.textReveal;
    if (drawerToggle) drawerToggle.checked = ui.textReveal;

    if (persist) {
      try {
        localStorage.setItem(STORAGE_KEYS.TEXT_REVEAL, ui.textReveal ? 'on' : 'off');
      } catch {
        // Ignore storage errors
      }
    }

    if (!ui.textReveal && cardRevealObserver) {
      cardRevealObserver.disconnect();
      cardRevealObserver = null;
    }

    if (!ui.textReveal) {
      document.querySelectorAll('.article-card.has-flip-text-reveal').forEach((card) => {
        card.classList.remove('has-flip-text-reveal', 'is-text-revealed');
      });
    }

    if (rerender) {
      resetCardRevealMemory();
      renderAll();
    }
  }

  function showToast(message, options = {}) {
    const container = document.getElementById('toast-container');
    if (!container) return;

    const toast = document.createElement('div');
    toast.className = 'toast';

    const msgSpan = document.createElement('span');
    msgSpan.textContent = message;
    toast.appendChild(msgSpan);

    if (options.actionLabel && options.href) {
      const link = document.createElement('a');
      link.className = 'toast-action';
      link.href = options.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = options.actionLabel;
      toast.appendChild(link);
    } else if (options.actionLabel && typeof options.onAction === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-action';
      btn.textContent = options.actionLabel;
      btn.addEventListener('click', () => {
        options.onAction();
        toast.remove();
      });
      toast.appendChild(btn);
    }

    container.appendChild(toast);
    setTimeout(() => toast.remove(), options.actionLabel ? 5500 : 3200);
  }

  function applyTheme(theme) {
    const normalized = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', normalized);
    const iconChar = normalized === 'dark' ? '☀' : '☾';
    const icon = document.getElementById('theme-icon');
    const drawerIcon = document.getElementById('drawer-theme-icon');
    const drawerLabel = document.getElementById('drawer-theme-label');
    if (icon) icon.textContent = iconChar;
    if (drawerIcon) drawerIcon.textContent = iconChar;
    if (drawerLabel) drawerLabel.textContent = normalized === 'dark' ? 'Chế độ sáng' : 'Chế độ tối';
    try {
      localStorage.setItem(STORAGE_KEYS.THEME, normalized);
    } catch {
      // Ignore
    }
  }

  // =========================================================================
  // EVENT WIRING
  // =========================================================================
  function bindEvents() {
    // Graceful image error fallback -> remove broken <img> to reveal editorial vibe gradient banner
    document.addEventListener('error', (event) => {
      const target = event.target;
      if (target && target.tagName === 'IMG' && target.classList.contains('card-img')) {
        target.remove();
      }
    }, true);

    // Brand logo click -> reset filters & scroll to top
    document.getElementById('btn-brand-home')?.addEventListener('click', () => {
      ui.tab = 'today';
      ui.vibe = 'all';
      ui.level = 'all';
      ui.freeOnly = true;
      ui.search = '';
      ui.explorePage = 1;
      const searchEl = document.getElementById('search-input');
      if (searchEl) searchEl.value = '';
      userState.prefs.freeOnly = true;
      saveUserState(false);
      closeGeminiMenu();
      closeFontMenu();
      closeVocabPreviewPopover();
      closeCompactDrawer();
      resetCardRevealMemory();
      renderAll();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });

    // Compact header bar actions
    document.getElementById('btn-compact-home')?.addEventListener('click', () => {
      closeCompactDrawer();
      closeGeminiMenu();
      closeFontMenu();
      closeVocabPreviewPopover();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });

    document.getElementById('btn-compact-toggle')?.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleCompactDrawer();
    });

    document.getElementById('compact-drawer-backdrop')?.addEventListener('click', closeCompactDrawer);

    document.querySelector('.compact-nav')?.addEventListener('click', (e) => {
      const tabBtn = e.target.closest('.nav-tab[data-tab]');
      if (!tabBtn) return;
      const nextTab = tabBtn.dataset.tab;
      closeCompactDrawer();
      closeGeminiMenu();
      closeVocabPreviewPopover();
      if (ui.tab !== nextTab) {
        ui.tab = nextTab;
        resetCardRevealMemory();
        renderAll();
      }
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });

    document.getElementById('btn-drawer-font')?.addEventListener('click', (e) => {
      e.stopPropagation();
      closeCompactDrawer();
      openFontMenu('btn-compact-toggle');
    });

    document.getElementById('btn-drawer-sync')?.addEventListener('click', () => {
      closeCompactDrawer();
      openSyncModal();
    });

    document.getElementById('btn-drawer-theme')?.addEventListener('click', () => {
      const current = document.documentElement.getAttribute('data-theme');
      applyTheme(current === 'light' ? 'dark' : 'light');
    });

    // Editorial Reveal Mode toggles (sync between font menu & compact drawer)
    const handleRevealToggleChange = (e) => {
      const enabled = e.target.checked;
      applyTextRevealSetting(enabled, { persist: true, rerender: true });
      showToast(enabled ? 'Đã bật Hiệu ứng chữ' : 'Đã tắt Hiệu ứng chữ');
    };
    document.getElementById('font-reveal-toggle')?.addEventListener('change', handleRevealToggleChange);
    document.getElementById('drawer-reveal-toggle')?.addEventListener('change', handleRevealToggleChange);

    if (reducedMotionMql && typeof reducedMotionMql.addEventListener === 'function') {
      reducedMotionMql.addEventListener('change', () => {
        if (reducedMotionMql.matches) {
          cancelDeckDealSequence();
          deckFlipState.active = false;
          document.querySelectorAll('.article-card.reveal-card').forEach((card) => {
            card.classList.remove('reveal-card', 'is-revealed');
          });
          document.querySelectorAll('.article-card.is-playing-card.is-face-down, .article-card.is-playing-card.is-flipping').forEach((card) => {
            card.classList.remove('is-face-down', 'is-flipping', 'has-flip-text-reveal', 'is-text-revealed');
            card.classList.add('is-flipped');
          });
        }
      });
    }

    // Theme toggle
    document.getElementById('btn-theme-toggle')?.addEventListener('click', () => {
      const current = document.documentElement.getAttribute('data-theme');
      applyTheme(current === 'light' ? 'dark' : 'light');
    });

    // Font switcher menu
    document.getElementById('btn-font-switcher')?.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleFontMenu('btn-font-switcher');
    });

    document.getElementById('btn-close-font-menu')?.addEventListener('click', closeFontMenu);

    document.getElementById('font-options-list')?.addEventListener('click', (e) => {
      const opt = e.target.closest('[data-font-id]');
      if (!opt) return;
      e.stopPropagation();
      applyFontPreset(opt.dataset.fontId, true);
      positionFontMenu();
    });

    // Main Tabs
    document.querySelector('.main-nav')?.addEventListener('click', (e) => {
      const tabBtn = e.target.closest('.nav-tab');
      if (!tabBtn) return;
      ui.tab = tabBtn.dataset.tab;
      closeGeminiMenu();
      closeVocabPreviewPopover();
      resetCardRevealMemory();
      renderAll();
    });

    // Vibe chips
    document.getElementById('vibe-chips')?.addEventListener('click', (e) => {
      const chip = e.target.closest('.vibe-chip');
      if (!chip) return;
      ui.vibe = chip.dataset.vibe;
      ui.explorePage = 1;
      deckFlipState.active = false;
      resetCardRevealMemory();
      renderAll();
    });

    // Level select
    document.getElementById('level-select')?.addEventListener('change', (e) => {
      ui.level = e.target.value;
      ui.explorePage = 1;
      deckFlipState.active = false;
      resetCardRevealMemory();
      renderAll();
    });

    // Free-only switch
    document.getElementById('free-only-toggle')?.addEventListener('change', (e) => {
      ui.freeOnly = e.target.checked;
      userState.prefs.freeOnly = ui.freeOnly;
      ui.explorePage = 1;
      deckFlipState.active = false;
      saveUserState(true);
      resetCardRevealMemory();
      renderAll();
    });

    // Search input
    const searchInput = document.getElementById('search-input');
    searchInput?.addEventListener('input', (e) => {
      const value = e.target.value;
      if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
      searchDebounceTimer = setTimeout(() => {
        ui.search = value;
        ui.explorePage = 1;
        resetCardRevealMemory();
        renderAll();
      }, 140);
    });

    document.getElementById('btn-clear-search')?.addEventListener('click', () => {
      ui.search = '';
      if (searchInput) searchInput.value = '';
      ui.explorePage = 1;
      resetCardRevealMemory();
      renderAll();
    });

    // Today controls: Era mode + Reroll
    document.getElementById('era-mode-select')?.addEventListener('change', (e) => {
      ui.eraMode = ERA_MODES[e.target.value] ? e.target.value : 'balanced';
      userState.prefs.eraMode = ui.eraMode;
      deckFlipState.active = false;
      saveUserState(true);
      resetCardRevealMemory();
      renderAll();
    });

    document.getElementById('btn-reroll')?.addEventListener('click', (e) => {
      const btn = e.currentTarget;
      btn.classList.remove('is-rerolling');
      void btn.offsetWidth;
      btn.classList.add('is-rerolling');
      setTimeout(() => btn.classList.remove('is-rerolling'), 480);

      if (ui.search) {
        ui.search = '';
        if (searchInput) searchInput.value = '';
      }
      getOrCreateDailyDeck(true);
      closeVocabPreviewPopover();
      pendingDeckDeal = 'reroll';
      resetCardRevealMemory();
      renderAll();
      showToast('Đã xáo bài — Đang chia 20 lá bài mới!');
    });

    // Explore controls
    document.getElementById('explore-sort-select')?.addEventListener('change', (e) => {
      ui.exploreSort = e.target.value;
      ui.explorePage = 1;
      resetCardRevealMemory();
      renderExploreTab();
    });

    document.getElementById('show-read-toggle')?.addEventListener('change', (e) => {
      ui.exploreShowRead = e.target.checked;
      ui.explorePage = 1;
      resetCardRevealMemory();
      renderAll();
    });

    document.getElementById('explore-pagination')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.page-btn');
      if (!btn || btn.disabled) return;
      ui.explorePage = Number(btn.dataset.page) || 1;
      resetCardRevealMemory();
      renderExploreTab();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });

    // Delegated clicks inside main content (card actions + inline reset buttons + vocab actions)
    document.querySelector('.main-content')?.addEventListener('click', (e) => {
      const faceDownCard = e.target.closest('.article-card.is-playing-card.is-face-down');
      if (faceDownCard && !faceDownCard.classList.contains('is-stacked') && !faceDownCard.classList.contains('is-dealing')) {
        e.preventDefault();
        if (cardFlipObserver) cardFlipObserver.unobserve(faceDownCard);
        flipPlayingCard(faceDownCard, deckFlipState.runId);
        return;
      }

      if (e.target.closest('#btn-reset-today-search')) {
        ui.search = '';
        if (searchInput) searchInput.value = '';
        renderAll();
        return;
      }

      if (e.target.closest('#btn-reset-filters') || e.target.closest('#btn-empty-reset')) {
        ui.vibe = 'all';
        ui.level = 'all';
        ui.freeOnly = true;
        ui.search = '';
        if (searchInput) searchInput.value = '';
        userState.prefs.freeOnly = true;
        saveUserState(false);
        renderAll();
        return;
      }

      const vocabChip = e.target.closest('.vocab-chip[data-vocab-preview]');
      if (vocabChip) {
        e.stopPropagation();
        openVocabPreviewPopover(vocabChip, vocabChip.dataset.id, vocabChip.dataset.vocabPreview);
        return;
      }

      const cardBtn = e.target.closest('[data-action]');
      if (cardBtn) {
        const action = cardBtn.dataset.action;
        const id = cardBtn.dataset.id;
        if (action === 'read') toggleRead(id);
        else if (action === 'save') toggleBookmark(id);
        else if (action === 'like') toggleLike(id);
        else if (action === 'hide') hideArticle(id);
        else if (action === 'vocab') openVocabModal({ article: articleById.get(id) || null });
        else if (action === 'gemini') {
          e.stopPropagation();
          openGeminiMenu(cardBtn, id);
        }
        return;
      }

      const vocabBtn = e.target.closest('[data-vocab-action]');
      if (vocabBtn) {
        const action = vocabBtn.dataset.vocabAction;
        const id = vocabBtn.dataset.id;
        if (action === 'delete') {
          deleteVocab(id);
        } else if (action === 'edit') {
          const item = userState.vocab.find((v) => v.id === id);
          if (item) openVocabModal({ existing: item });
        }
      }
    });

    // Gemini popover item click
    document.getElementById('gemini-menu')?.addEventListener('click', (e) => {
      const item = e.target.closest('[data-gemini-mode]');
      if (!item || !ui.geminiTargetId) return;
      triggerGeminiPrompt(ui.geminiTargetId, item.dataset.geminiMode);
    });

    // Vocab preview popover actions
    document.getElementById('vocab-preview-popover')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-vp-action]');
      if (!btn) return;
      const action = btn.dataset.vpAction;

      if (action === 'close') {
        closeVocabPreviewPopover();
        return;
      }

      if (action === 'play-audio') {
        const audioUrl = btn.dataset.audioUrl;
        if (!audioUrl) return;
        stopVocabPreviewAudio();
        try {
          vocabPreviewAudio = new Audio(audioUrl);
          vocabPreviewAudio.play().catch(() => {
            showToast('Không thể phát âm thanh trên trình duyệt này');
          });
        } catch {
          showToast('Không thể phát âm thanh');
        }
        return;
      }

      const target = ui.vocabPreviewTarget;
      if (!target) return;
      const article = articleById.get(target.articleId);
      const item = article?.vocabPreview?.find((v) => v.term === target.term);
      if (!article || !item) return;

      if (action === 'quick-save') {
        quickSavePreviewVocab(article, item);
        closeVocabPreviewPopover();
      } else if (action === 'edit-save') {
        const prefill = {
          term: item.term,
          context: item.inCard ? item.context : '',
          note: buildVocabPreviewNote(item, vocabPopoverLiveEnDef)
        };
        closeVocabPreviewPopover();
        openVocabModal({ article, prefill });
      } else if (action === 'edit-existing') {
        const existing = getSavedVocabByTerm(item.term);
        closeVocabPreviewPopover();
        if (existing) openVocabModal({ existing });
      }
    });

    // Close popovers & drawer on outside click
    document.addEventListener('click', (e) => {
      const menu = document.getElementById('gemini-menu');
      if (menu && !menu.hidden && !menu.contains(e.target) && !e.target.closest('[data-action="gemini"]')) {
        closeGeminiMenu();
      }

      const vpPopover = document.getElementById('vocab-preview-popover');
      if (
        vpPopover &&
        !vpPopover.hidden &&
        !vpPopover.contains(e.target) &&
        !e.target.closest('.vocab-chip[data-vocab-preview]')
      ) {
        closeVocabPreviewPopover();
      }

      const fontMenu = document.getElementById('font-menu');
      if (
        fontMenu &&
        !fontMenu.hidden &&
        !fontMenu.contains(e.target) &&
        !e.target.closest('#btn-font-switcher') &&
        !e.target.closest('#btn-drawer-font')
      ) {
        closeFontMenu();
      }

      const drawer = document.getElementById('compact-drawer');
      if (
        ui.compactDrawerOpen &&
        drawer &&
        !drawer.contains(e.target) &&
        !e.target.closest('#btn-compact-toggle')
      ) {
        closeCompactDrawer();
      }
    });

    // Keyboard focus inside a face-down playing card flips it immediately
    document.getElementById('today-grid')?.addEventListener('focusin', (e) => {
      const faceDownCard = e.target.closest('.article-card.is-playing-card.is-face-down');
      if (faceDownCard && !deckFlipState.isDealing) {
        if (cardFlipObserver) cardFlipObserver.unobserve(faceDownCard);
        flipPlayingCard(faceDownCard, deckFlipState.runId);
      }
    });

    window.addEventListener('scroll', () => {
      if (ui.vocabPreviewTarget && vocabPopoverAnchor) {
        const r = vocabPopoverAnchor.getBoundingClientRect();
        if (r.bottom < 0 || r.top > window.innerHeight) {
          closeVocabPreviewPopover();
        } else {
          positionVocabPreviewPopover();
        }
      }
    }, { passive: true });

    window.addEventListener('resize', () => {
      closeGeminiMenu();
      closeFontMenu();
      closeVocabPreviewPopover();
      if (deckFlipState.isDealing) {
        const grid = document.getElementById('today-grid');
        cancelDeckDealSequence();
        if (grid && deckFlipState.active) {
          const faceDownCards = Array.from(grid.querySelectorAll('.article-card.is-playing-card.is-face-down'));
          if (faceDownCards.length) {
            observePlayingCardFlips(grid, faceDownCards, deckFlipState.runId);
          }
        }
      }
    });

    // Vocab toolbar actions
    document.getElementById('vocab-search-input')?.addEventListener('input', (e) => {
      ui.vocabSearch = e.target.value;
      renderVocabTab();
    });

    document.getElementById('btn-add-vocab-free')?.addEventListener('click', () => openVocabModal());
    document.getElementById('btn-export-txt')?.addEventListener('click', exportVocabTxt);
    document.getElementById('btn-export-csv')?.addEventListener('click', exportVocabCsv);

    // Vocab modal submit
    document.getElementById('vocab-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const editId = document.getElementById('vocab-edit-id').value.trim();
      const term = document.getElementById('vocab-term-input').value.trim();
      const context = document.getElementById('vocab-context-input').value.trim();
      const note = document.getElementById('vocab-note-input').value.trim();

      if (!term) return;
      const now = Date.now();

      if (editId) {
        const item = userState.vocab.find((v) => v.id === editId);
        if (item) {
          item.term = term;
          item.context = context;
          item.note = note;
          item.updatedAt = now;
        }
        showToast('Đã cập nhật từ vựng ✓');
      } else {
        const art = ui.vocabModalArticle;
        const termKey = term.toLowerCase();
        delete userState.removed.vocab[termKey];

        const existing = userState.vocab.find((v) => v.term.toLowerCase() === termKey);
        if (existing) {
          existing.term = term;
          if (context) existing.context = context;
          if (note) existing.note = note;
          if (art && !existing.article_id) {
            existing.article_id = art.id;
            existing.article_title = art.title;
            existing.article_url = art.url;
          }
          existing.updatedAt = now;
          showToast(`Đã cập nhật mục "${term}" trong Sổ từ vựng`);
        } else {
          userState.vocab.unshift({
            id: `v_${now}_${cryptoRandomInt(1e6)}`,
            term,
            context,
            note,
            article_id: art ? art.id : '',
            article_title: art ? art.title : '',
            article_url: art ? art.url : '',
            created_at: new Date().toISOString(),
            updatedAt: now
          });
          showToast(`Đã lưu "${term}" vào Sổ từ vựng ✓`);
        }
      }

      saveUserState(true);
      closeModal('vocab-modal');
      renderAll();
    });

    // Sync modal triggers
    document.getElementById('btn-open-sync')?.addEventListener('click', openSyncModal);

    document.getElementById('btn-toggle-token')?.addEventListener('click', (e) => {
      const input = document.getElementById('gist-token-input');
      if (!input) return;
      const isPass = input.type === 'password';
      input.type = isPass ? 'text' : 'password';
      e.target.textContent = isPass ? 'Ẩn' : 'Hiện';
    });

    document.getElementById('btn-copy-gist-id')?.addEventListener('click', async () => {
      const val = document.getElementById('gist-id-input')?.value.trim() || syncConfig.gistId;
      if (!val) {
        showToast('Chưa có Gist ID để copy');
        return;
      }
      await copyToClipboard(val);
      showToast('Đã copy Gist ID — dán sang thiết bị khác để đồng bộ');
    });

    document.getElementById('sync-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const token = document.getElementById('gist-token-input').value.trim();
      const gistId = document.getElementById('gist-id-input').value.trim();

      if (!token) {
        setSyncStatus('error', 'Thiếu Token', 'Vui lòng nhập GitHub Personal Access Token (quyền gist).', 'is-error');
        return;
      }

      syncConfig.token = token;
      syncConfig.gistId = gistId;
      saveSyncConfig();

      await syncWithGist({ isManual: true, createIfMissing: !gistId });
    });

    document.getElementById('btn-disconnect-sync')?.addEventListener('click', () => {
      syncConfig = { token: '', gistId: '', lastSyncAt: null };
      saveSyncConfig();
      const tokenEl = document.getElementById('gist-token-input');
      const gistEl = document.getElementById('gist-id-input');
      if (tokenEl) tokenEl.value = '';
      if (gistEl) gistEl.value = '';
      refreshSyncStatusUi();
      showToast('Đã ngắt kết nối GitHub Gist (dữ liệu cục bộ vẫn được giữ nguyên)');
    });

    // Backup & Maintenance buttons
    document.getElementById('btn-export-backup')?.addEventListener('click', exportJsonBackup);

    const fileInput = document.getElementById('import-backup-file');
    document.getElementById('btn-import-backup')?.addEventListener('click', () => fileInput?.click());
    fileInput?.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) handleImportBackupFile(file);
      e.target.value = '';
    });

    document.getElementById('btn-restore-hidden')?.addEventListener('click', () => {
      const count = Object.keys(userState.hiddenIds).length;
      if (!count) {
        showToast('Không có bài ẩn nào cần khôi phục');
        return;
      }
      const now = Date.now();
      for (const id of Object.keys(userState.hiddenIds)) {
        userState.removed.hiddenIds[id] = now;
      }
      userState.hiddenIds = {};
      saveUserState(true);
      renderAll();
      showToast(`Đã khôi phục ${count} bài viết đã ẩn`);
    });

    document.getElementById('btn-reset-taste')?.addEventListener('click', () => {
      userState.taste = { vibes: {}, sources: {} };
      userState.likedIds = {};
      saveUserState(true);
      renderAll();
      showToast('Đã đặt lại trọng số gu đọc về mặc định');
    });

    // Close modals via close buttons, backdrop click, or Escape key
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
    });

    document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) closeModal(backdrop.id);
      });
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeGeminiMenu();
        closeFontMenu();
        closeVocabPreviewPopover();
        closeCompactDrawer();
        closeModal('vocab-modal');
        closeModal('sync-modal');
      }
    });
  }

  // =========================================================================
  // SERVICE WORKER & BOOTSTRAP
  // =========================================================================
  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    if (window.location.protocol !== 'http:' && window.location.protocol !== 'https:') return;
    navigator.serviceWorker.register('./sw.js').catch(() => {
      // Ignore registration error in restricted contexts
    });
  }

  async function init() {
    applyTheme(document.documentElement.getAttribute('data-theme') || 'dark');
    applyFontPreset(document.documentElement.getAttribute('data-font') || DEFAULT_FONT_PRESET, false);
    applyTextRevealSetting(ui.textReveal, { persist: false, rerender: false });
    bindEvents();
    setupCompactHeaderObserver();
    refreshSyncStatusUi();

    await loadCatalog();
    renderAll();
    registerServiceWorker();

    // Auto pull & merge on startup if GitHub Gist sync is configured
    if (syncConfig.token && syncConfig.gistId) {
      syncWithGist({ isManual: false, createIfMissing: false });
    }
  }

  init();
})();
