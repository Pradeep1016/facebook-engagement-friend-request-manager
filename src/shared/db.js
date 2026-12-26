(function (root) {
  'use strict';

  const ns = (root.FBEFM = root.FBEFM || {});
  const { DB_NAME, DB_VERSION, DEFAULT_SETTINGS } = ns.Constants;

  let _dbPromise = null;

  function open() {
    if (_dbPromise) return _dbPromise;
    _dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);

      req.onupgradeneeded = (event) => {
        const db = event.target.result;

        if (!db.objectStoreNames.contains('scans')) {
          const scans = db.createObjectStore('scans', { keyPath: 'id' });
          scans.createIndex('scannedAt', 'scannedAt', { unique: false });
          scans.createIndex('postKey', 'postKey', { unique: false });
        }

        if (!db.objectStoreNames.contains('profiles')) {
          const profiles = db.createObjectStore('profiles', { keyPath: 'key' });
          profiles.createIndex('scanId', 'scanId', { unique: false });
          profiles.createIndex('canonicalId', 'canonicalId', { unique: false });
          profiles.createIndex('category', 'category', { unique: false });
          profiles.createIndex('scanId_category', ['scanId', 'category'], { unique: false });
        }

        if (!db.objectStoreNames.contains('history')) {
          const history = db.createObjectStore('history', { keyPath: 'canonicalId' });
          history.createIndex('status', 'status', { unique: false });
          history.createIndex('updatedAt', 'updatedAt', { unique: false });
        }

        if (!db.objectStoreNames.contains('jobs')) {
          const jobs = db.createObjectStore('jobs', { keyPath: 'id' });
          jobs.createIndex('scanId', 'scanId', { unique: false });
          jobs.createIndex('updatedAt', 'updatedAt', { unique: false });
          jobs.createIndex('status', 'status', { unique: false });
        }

        if (!db.objectStoreNames.contains('settings')) {
          db.createObjectStore('settings', { keyPath: 'key' });
        }
      };

      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          _dbPromise = null;
        };
        resolve(db);
      };

      req.onerror = () => {
        _dbPromise = null;
        reject(req.error || new Error('Failed to open IndexedDB.'));
      };
    });
    return _dbPromise;
  }

  function reqToPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function txDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted.'));
    });
  }

  // --- Scans ---
  async function saveScan(scan) {
    const db = await open();
    const tx = db.transaction('scans', 'readwrite');
    tx.objectStore('scans').put(scan);
    await txDone(tx);
    return scan;
  }

  async function getScan(id) {
    const db = await open();
    const tx = db.transaction('scans', 'readonly');
    return reqToPromise(tx.objectStore('scans').get(id));
  }

  async function listScans(limit = 25) {
    const db = await open();
    const tx = db.transaction('scans', 'readonly');
    const idx = tx.objectStore('scans').index('scannedAt');
    return new Promise((resolve, reject) => {
      const results = [];
      const cursorReq = idx.openCursor(null, 'prev');
      cursorReq.onsuccess = (e) => {
        const cursor = e.target.result;
        if (cursor && results.length < limit) {
          results.push(cursor.value);
          cursor.continue();
        } else {
          resolve(results);
        }
      };
      cursorReq.onerror = () => reject(cursorReq.error);
    });
  }

  async function getLatestScan() {
    const list = await listScans(1);
    return list[0] || null;
  }

  async function deleteScan(scanId) {
    const db = await open();
    const tx = db.transaction(['scans', 'profiles', 'jobs'], 'readwrite');
    tx.objectStore('scans').delete(scanId);

    const profIdx = tx.objectStore('profiles').index('scanId');
    await new Promise((resolve, reject) => {
      const cur = profIdx.openCursor(IDBKeyRange.only(scanId));
      cur.onsuccess = (e) => {
        const c = e.target.result;
        if (c) {
          c.delete();
          c.continue();
        } else {
          resolve();
        }
      };
      cur.onerror = () => reject(cur.error);
    });

    const jobIdx = tx.objectStore('jobs').index('scanId');
    await new Promise((resolve, reject) => {
      const cur = jobIdx.openCursor(IDBKeyRange.only(scanId));
      cur.onsuccess = (e) => {
        const c = e.target.result;
        if (c) {
          c.delete();
          c.continue();
        } else {
          resolve();
        }
      };
      cur.onerror = () => reject(cur.error);
    });

    await txDone(tx);
  }

  // --- Profiles ---
  async function saveProfilesBatch(profiles) {
    if (!profiles || !profiles.length) return;
    const db = await open();
    const tx = db.transaction('profiles', 'readwrite');
    const store = tx.objectStore('profiles');
    for (const p of profiles) {
      store.put(p);
    }
    await txDone(tx);
  }

  async function getProfilesByScan(scanId) {
    const db = await open();
    const tx = db.transaction('profiles', 'readonly');
    const idx = tx.objectStore('profiles').index('scanId');
    return reqToPromise(idx.getAll(IDBKeyRange.only(scanId)));
  }

  async function updateProfile(profile) {
    const db = await open();
    const tx = db.transaction('profiles', 'readwrite');
    tx.objectStore('profiles').put(profile);
    await txDone(tx);
    return profile;
  }

  async function updateProfilesByCanonicalId(scanId, canonicalId, patch) {
    const db = await open();
    const tx = db.transaction('profiles', 'readwrite');
    const store = tx.objectStore('profiles');
    const idx = store.index('scanId');
    const updated = [];
    await new Promise((resolve, reject) => {
      const cur = idx.openCursor(IDBKeyRange.only(scanId));
      cur.onsuccess = (e) => {
        const c = e.target.result;
        if (c) {
          if (c.value.canonicalId === canonicalId) {
            const next = Object.assign({}, c.value, patch);
            c.update(next);
            updated.push(next);
          }
          c.continue();
        } else {
          resolve();
        }
      };
      cur.onerror = () => reject(cur.error);
    });
    await txDone(tx);
    return updated;
  }

  // --- History (cross-scan tracking) ---
  async function upsertHistoryItem(item) {
    const db = await open();
    const tx = db.transaction('history', 'readwrite');
    tx.objectStore('history').put(item);
    await txDone(tx);
    return item;
  }

  async function getHistoryItem(canonicalId) {
    const db = await open();
    const tx = db.transaction('history', 'readonly');
    return reqToPromise(tx.objectStore('history').get(canonicalId));
  }

  async function getHistoryMap() {
    const db = await open();
    const tx = db.transaction('history', 'readonly');
    const all = await reqToPromise(tx.objectStore('history').getAll());
    const map = {};
    for (const item of all) {
      map[item.canonicalId] = item;
    }
    return map;
  }

  async function listHistory(limit = 500) {
    const db = await open();
    const tx = db.transaction('history', 'readonly');
    const idx = tx.objectStore('history').index('updatedAt');
    return new Promise((resolve, reject) => {
      const results = [];
      const cur = idx.openCursor(null, 'prev');
      cur.onsuccess = (e) => {
        const c = e.target.result;
        if (c && results.length < limit) {
          results.push(c.value);
          c.continue();
        } else {
          resolve(results);
        }
      };
      cur.onerror = () => reject(cur.error);
    });
  }

  async function clearHistory() {
    const db = await open();
    const tx = db.transaction('history', 'readwrite');
    tx.objectStore('history').clear();
    await txDone(tx);
  }

  // --- Jobs ---
  async function saveJob(job) {
    const db = await open();
    const tx = db.transaction('jobs', 'readwrite');
    tx.objectStore('jobs').put(job);
    await txDone(tx);
    return job;
  }

  async function getJob(id) {
    const db = await open();
    const tx = db.transaction('jobs', 'readonly');
    return reqToPromise(tx.objectStore('jobs').get(id));
  }

  async function listJobs(limit = 20) {
    const db = await open();
    const tx = db.transaction('jobs', 'readonly');
    const idx = tx.objectStore('jobs').index('updatedAt');
    return new Promise((resolve, reject) => {
      const results = [];
      const cur = idx.openCursor(null, 'prev');
      cur.onsuccess = (e) => {
        const c = e.target.result;
        if (c && results.length < limit) {
          results.push(c.value);
          c.continue();
        } else {
          resolve(results);
        }
      };
      cur.onerror = () => reject(cur.error);
    });
  }

  async function getLatestJob() {
    const list = await listJobs(1);
    return list[0] || null;
  }

  async function getLatestJobForScan(scanId) {
    const db = await open();
    const tx = db.transaction('jobs', 'readonly');
    const idx = tx.objectStore('jobs').index('scanId');
    const jobs = await reqToPromise(idx.getAll(IDBKeyRange.only(scanId)));
    if (!jobs || !jobs.length) return null;
    jobs.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return jobs[0];
  }

  // --- Settings ---
  async function getSettings() {
    const db = await open();
    const tx = db.transaction('settings', 'readonly');
    const row = await reqToPromise(tx.objectStore('settings').get('app_settings'));
    const stored = row ? row.value : null;
    const merged = Object.assign({}, DEFAULT_SETTINGS, stored || {});
    // One-time seamless upgrade for users who had the old conservative default (25 scroll rounds)
    if (stored && !stored._scrollDefaultV2 && stored.maxScrollRounds === 25) {
      merged.maxScrollRounds = DEFAULT_SETTINGS.maxScrollRounds;
      merged._scrollDefaultV2 = true;
      await saveSettings(merged);
    }
    return merged;
  }

  async function saveSettings(settings) {
    const merged = Object.assign({}, DEFAULT_SETTINGS, settings, { _scrollDefaultV2: true });
    const db = await open();
    const tx = db.transaction('settings', 'readwrite');
    tx.objectStore('settings').put({ key: 'app_settings', value: merged, updatedAt: Date.now() });
    await txDone(tx);
    return merged;
  }

  async function clearAllData() {
    const db = await open();
    const tx = db.transaction(['scans', 'profiles', 'history', 'jobs'], 'readwrite');
    tx.objectStore('scans').clear();
    tx.objectStore('profiles').clear();
    tx.objectStore('history').clear();
    tx.objectStore('jobs').clear();
    await txDone(tx);
  }

  ns.DB = {
    open,
    saveScan,
    getScan,
    listScans,
    getLatestScan,
    deleteScan,
    saveProfilesBatch,
    getProfilesByScan,
    updateProfile,
    updateProfilesByCanonicalId,
    upsertHistoryItem,
    getHistoryItem,
    getHistoryMap,
    listHistory,
    clearHistory,
    saveJob,
    getJob,
    listJobs,
    getLatestJob,
    getLatestJobForScan,
    getSettings,
    saveSettings,
    clearAllData
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
