// =========================================================================
// Humidor Vault cloud layer: Supabase auth, database sync & photo storage.
// The app keeps working with one in-memory `state` object; saveState()
// mirrors it to Supabase (debounced, only changed rows are written).
// =========================================================================
(function () {
  const SUPABASE_URL = 'https://fltetxghyzgectpkeohy.supabase.co';
  // Publishable (anon) key: safe in the browser, access is enforced by row level security.
  const SUPABASE_ANON_KEY = 'sb_publishable_z394WucABvx7KQgOmEackw_MB__GhLo';
  const PHOTO_BUCKET = 'cigar-photos';

  const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  });

  const TABLES = {
    humidors: {
      table: 'hv_humidors',
      cols: ['id', 'name', 'type', 'targetRh', 'targetTemp', 'minRh', 'maxRh', 'minTemp', 'maxTemp',
        'currentRh', 'currentTemp', 'goveeSku', 'goveeDeviceId', 'lastUpdated', 'history', 'alarms'],
    },
    cigars: {
      table: 'hv_cigars',
      cols: ['id', 'humidorId', 'brand', 'name', 'manufacturer', 'origin', 'vitola', 'length', 'ringGauge',
        'strength', 'wrapper', 'binder', 'filler', 'quantity', 'retailPrice', 'pricePaid', 'dateAdded',
        'rating', 'isGrail', 'imageUrl', 'flavorTags', 'tastingNotes'],
    },
    smokeSessions: {
      table: 'hv_smoke_sessions',
      cols: ['id', 'cigarId', 'cigarLabel', 'date', 'locationName', 'lat', 'lng', 'rating', 'pairing', 'notes'],
    },
  };
  const DATE_COLS = new Set(['dateAdded', 'date']);
  const snake = k => k.replace(/[A-Z]/g, m => '_' + m.toLowerCase());
  const camel = k => k.replace(/_([a-z])/g, (_, c) => c.toUpperCase());

  let currentUser = null;
  let lastSynced = { humidors: new Map(), cigars: new Map(), smokeSessions: new Map() };
  let syncTimer = null;
  let syncing = false;
  let syncAgain = false;

  // ---------- row mapping ----------
  function toRow(kind, obj, index) {
    const row = { user_id: currentUser.id, sort_order: index };
    for (const c of TABLES[kind].cols) {
      let v = obj[c];
      if (v === undefined) v = null;
      if (DATE_COLS.has(c) && !v) v = null;
      if (typeof v === 'number' && !Number.isFinite(v)) v = null;
      if (c === 'quantity') v = Math.max(0, Math.round(Number(v) || 0));
      if (c === 'isGrail') v = Boolean(v);
      if (c === 'flavorTags') v = Array.isArray(v) ? v : [];
      if ((c === 'history' || c === 'alarms') && !Array.isArray(v)) v = [];
      row[snake(c)] = v;
    }
    return row;
  }

  function fromRow(kind, row) {
    const obj = {};
    for (const c of TABLES[kind].cols) {
      let v = row[snake(c)];
      if (v === null || v === undefined) {
        v = ['brand', 'name', 'imageUrl', 'tastingNotes', 'pairing', 'notes', 'wrapper', 'binder', 'filler',
          'manufacturer', 'origin', 'vitola', 'goveeSku', 'goveeDeviceId', 'locationName', 'cigarLabel'].includes(c) ? '' : null;
      }
      obj[c] = v;
    }
    // numeric columns come back as numbers already except numeric -> could be string in some drivers
    ['targetRh', 'targetTemp', 'minRh', 'maxRh', 'minTemp', 'maxTemp', 'currentRh', 'currentTemp', 'length',
      'ringGauge', 'retailPrice', 'pricePaid', 'rating', 'lat', 'lng'].forEach(k => {
      if (k in obj && obj[k] !== null) obj[k] = Number(obj[k]);
    });
    return obj;
  }

  // ---------- status pill ----------
  function setSyncStatus(kind, text) {
    const el = document.getElementById('cloudSyncPill');
    if (!el) return;
    const styles = {
      ok: 'border-emerald-700/50 text-emerald-300 bg-emerald-950/40',
      busy: 'border-gold/40 text-gold-light bg-gold/10',
      error: 'border-red-800/60 text-red-300 bg-red-950/40',
    };
    el.className = `inline-flex items-center gap-1.5 text-[11px] px-2.5 py-1 rounded-full border ${styles[kind] || styles.ok}`;
    el.textContent = text;
  }

  // ---------- photos ----------
  function dataUrlToBlob(dataUrl) {
    const [meta, b64] = dataUrl.split(',');
    const mime = (meta.match(/data:(.*?);/) || [])[1] || 'image/jpeg';
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mime });
  }

  async function uploadPendingPhotos() {
    let changed = false;
    for (const c of state.cigars) {
      if (typeof c.imageUrl === 'string' && c.imageUrl.startsWith('data:')) {
        const blob = dataUrlToBlob(c.imageUrl);
        const ext = blob.type === 'image/png' ? 'png' : blob.type === 'image/webp' ? 'webp' : 'jpg';
        const path = `${currentUser.id}/${c.id}-${Date.now()}.${ext}`;
        const { error } = await sb.storage.from(PHOTO_BUCKET).upload(path, blob, { contentType: blob.type, upsert: true });
        if (error) throw new Error('Photo upload failed: ' + error.message);
        c.imageUrl = sb.storage.from(PHOTO_BUCKET).getPublicUrl(path).data.publicUrl;
        changed = true;
      }
    }
    return changed;
  }

  // ---------- sync ----------
  async function syncNow() {
    if (!currentUser) return;
    if (syncing) { syncAgain = true; return; }
    syncing = true;
    setSyncStatus('busy', 'Saving…');
    try {
      const photosChanged = await uploadPendingPhotos();
      if (photosChanged) { cacheLocally(); renderAll(); }

      const plan = {};
      for (const kind of Object.keys(TABLES)) {
        const items = state[kind] || [];
        const rows = items.map((o, i) => toRow(kind, o, i));
        const upserts = [];
        const nextMap = new Map();
        rows.forEach(r => {
          const json = JSON.stringify(r);
          nextMap.set(r.id, json);
          if (lastSynced[kind].get(r.id) !== json) upserts.push(r);
        });
        const deletes = [...lastSynced[kind].keys()].filter(id => !nextMap.has(id));
        plan[kind] = { upserts, deletes, nextMap };
      }

      // Order matters for the cigar -> humidor foreign key.
      const del = async kind => {
        const ids = plan[kind].deletes;
        if (!ids.length) return;
        const { error } = await sb.from(TABLES[kind].table).delete().eq('user_id', currentUser.id).in('id', ids);
        if (error) throw error;
      };
      const up = async kind => {
        const rows = plan[kind].upserts;
        for (let i = 0; i < rows.length; i += 200) {
          const { error } = await sb.from(TABLES[kind].table).upsert(rows.slice(i, i + 200), { onConflict: 'user_id,id' });
          if (error) throw error;
        }
      };
      await del('smokeSessions');
      await del('cigars');
      await up('humidors');
      await up('cigars');
      await up('smokeSessions');
      await del('humidors');

      for (const kind of Object.keys(TABLES)) lastSynced[kind] = plan[kind].nextMap;
      setSyncStatus('ok', 'Saved to cloud');
    } catch (err) {
      console.error('Cloud sync failed', err);
      setSyncStatus('error', navigator.onLine ? 'Save failed – retrying' : 'Offline – will retry');
      clearTimeout(syncTimer);
      syncTimer = setTimeout(syncNow, 8000);
    } finally {
      syncing = false;
      if (syncAgain) { syncAgain = false; syncNow(); }
    }
  }

  function cacheKey() { return currentUser ? `humidor_vault_cache_${currentUser.id}` : null; }
  function cacheLocally() {
    try {
      const key = cacheKey();
      if (key) localStorage.setItem(key, JSON.stringify(state));
    } catch (_) { /* storage full or blocked: cloud copy is the source of truth */ }
  }

  window.saveState = function saveState() {
    cacheLocally();
    if (!currentUser) return;
    setSyncStatus('busy', 'Saving…');
    clearTimeout(syncTimer);
    syncTimer = setTimeout(syncNow, 600);
  };

  window.addEventListener('online', () => { if (currentUser) syncNow(); });
  window.addEventListener('beforeunload', e => {
    if (syncing || syncTimer) {
      // Best effort: kick off the pending write; warn only if a save is truly pending.
      if (syncTimer && !syncing) { clearTimeout(syncTimer); syncTimer = null; syncNow(); }
    }
  });

  async function loadFromCloud() {
    const [h, c, s] = await Promise.all([
      sb.from('hv_humidors').select('*').order('sort_order'),
      sb.from('hv_cigars').select('*').order('sort_order'),
      sb.from('hv_smoke_sessions').select('*').order('sort_order'),
    ]);
    const err = h.error || c.error || s.error;
    if (err) throw err;
    const loaded = {
      humidors: h.data.map(r => fromRow('humidors', r)),
      cigars: c.data.map(r => fromRow('cigars', r)),
      smokeSessions: s.data.map(r => fromRow('smokeSessions', r)),
    };
    lastSynced = { humidors: new Map(), cigars: new Map(), smokeSessions: new Map() };
    for (const kind of Object.keys(TABLES)) {
      loaded[kind].forEach((o, i) => lastSynced[kind].set(o.id, JSON.stringify(toRow(kind, o, i))));
    }
    return loaded;
  }

  // ---------- auth UI ----------
  function showAuth(show) {
    document.getElementById('authScreen').classList.toggle('hidden', !show);
    document.getElementById('appRoot').classList.toggle('hidden', show);
  }
  function authMsg(text, kind = 'info') {
    const el = document.getElementById('authMessage');
    el.textContent = text || '';
    el.className = 'text-xs min-h-[1rem] ' + (kind === 'error' ? 'text-red-300' : kind === 'success' ? 'text-emerald-300' : 'text-[#a79c90]');
  }
  let authMode = 'signin';
  window.setAuthMode = function (mode) {
    authMode = mode;
    document.getElementById('authTitle').textContent = mode === 'signup' ? 'Create your vault' : mode === 'reset' ? 'Reset password' : 'Sign in to your vault';
    document.getElementById('authPasswordWrap').classList.toggle('hidden', mode === 'reset');
    document.getElementById('authSubmitBtn').textContent = mode === 'signup' ? 'Create Account' : mode === 'reset' ? 'Email Reset Link' : 'Sign In';
    document.getElementById('authToggleSignup').classList.toggle('hidden', mode !== 'signin');
    document.getElementById('authToggleSignin').classList.toggle('hidden', mode === 'signin');
    document.getElementById('authForgot').classList.toggle('hidden', mode !== 'signin');
    document.getElementById('authPassword').autocomplete = mode === 'signup' ? 'new-password' : 'current-password';
    authMsg('');
  };

  window.submitAuth = async function (e) {
    e.preventDefault();
    const email = document.getElementById('authEmail').value.trim();
    const password = document.getElementById('authPassword').value;
    const btn = document.getElementById('authSubmitBtn');
    btn.disabled = true;
    authMsg('Working…');
    try {
      const redirectTo = window.location.origin + window.location.pathname;
      if (authMode === 'signup') {
        const { data, error } = await sb.auth.signUp({ email, password, options: { emailRedirectTo: redirectTo } });
        if (error) throw error;
        if (!data.session) authMsg('Check your email to confirm your account, then come back and sign in.', 'success');
      } else if (authMode === 'reset') {
        const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo });
        if (error) throw error;
        authMsg('If that email has an account, a reset link is on its way.', 'success');
      } else {
        const { error } = await sb.auth.signInWithPassword({ email, password });
        if (error) throw error;
      }
    } catch (err) {
      authMsg(err.message || 'Something went wrong.', 'error');
    } finally {
      btn.disabled = false;
    }
  };

  window.signOutVault = async function () {
    clearTimeout(syncTimer);
    if (syncTimer || syncing) await syncNow();
    await sb.auth.signOut();
  };

  window.getAuthToken = async function () {
    const { data } = await sb.auth.getSession();
    return data.session?.access_token || null;
  };

  // Calls one of our Netlify Functions with the user's session token.
  window.callFunction = async function (name, { method = 'POST', body } = {}) {
    const token = await window.getAuthToken();
    const res = await fetch(`/.netlify/functions/${name}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let json = {};
    try { json = await res.json(); } catch (_) { /* non-JSON error page */ }
    if (!res.ok) {
      const err = new Error(json.error || `Request failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return json;
  };

  // ---------- first run ----------
  window.startVaultEmpty = function () {
    state = {
      activeHumidorId: 'ALL',
      grailOnly: false,
      humidors: [makeBlankHumidor('My Humidor')],
      cigars: [],
      smokeSessions: [],
    };
    closeModal('firstRunModal');
    afterStateLoaded();
    saveState();
  };
  window.startVaultWithSamples = function () {
    state = getDefaultState();
    closeModal('firstRunModal');
    afterStateLoaded();
    saveState();
  };

  function afterStateLoaded() {
    state.humidors.forEach((h, i) => ensureHumidorClimateFields(h, i));
    if (!Array.isArray(state.smokeSessions)) state.smokeSessions = [];
    if (!state.activeHumidorId || (state.activeHumidorId !== 'ALL' && !state.humidors.some(h => h.id === state.activeHumidorId))) {
      state.activeHumidorId = 'ALL';
    }
    renderAll();
    initSmokeMap();
    setTimeout(() => { if (smokeMap) { smokeMap.invalidateSize(); fitSmokeMapBounds(); } }, 300);
    if (typeof onVaultReady === 'function') onVaultReady();
  }

  async function onSignedIn(user) {
    if (currentUser && currentUser.id === user.id) return;
    currentUser = user;
    document.getElementById('signedInEmail').textContent = user.email || '';
    showAuth(false);
    setSyncStatus('busy', 'Loading…');

    // Show cached copy instantly, then replace with the cloud copy.
    try {
      const cached = JSON.parse(localStorage.getItem(cacheKey()) || 'null');
      if (cached && Array.isArray(cached.humidors)) { state = cached; afterStateLoaded(); }
    } catch (_) { /* ignore */ }

    try {
      const loaded = await loadFromCloud();
      const prefs = { activeHumidorId: state?.activeHumidorId || 'ALL', grailOnly: Boolean(state?.grailOnly) };
      if (loaded.humidors.length === 0 && loaded.cigars.length === 0 && loaded.smokeSessions.length === 0) {
        state = { ...prefs, humidors: [], cigars: [], smokeSessions: [] };
        setSyncStatus('ok', 'Cloud ready');
        openModal('firstRunModal');
        return;
      }
      state = { ...prefs, ...loaded };
      cacheLocally();
      afterStateLoaded();
      setSyncStatus('ok', 'Synced');
    } catch (err) {
      console.error(err);
      setSyncStatus('error', 'Could not load cloud data');
      showToast('Could not load your vault from the cloud: ' + (err.message || err), 'error');
    }
  }

  function onSignedOut() {
    currentUser = null;
    lastSynced = { humidors: new Map(), cigars: new Map(), smokeSessions: new Map() };
    state = { activeHumidorId: 'ALL', grailOnly: false, humidors: [], cigars: [], smokeSessions: [] };
    window.setAuthMode('signin');
    showAuth(true);
  }

  window.initCloud = async function () {
    sb.auth.onAuthStateChange((event, session) => {
      if (event === 'PASSWORD_RECOVERY') {
        const pw = prompt('Enter a new password for your vault (at least 8 characters):');
        if (pw && pw.length >= 8) {
          sb.auth.updateUser({ password: pw }).then(({ error }) => showToast(error ? error.message : 'Password updated', error ? 'error' : 'success'));
        }
      }
      if (session?.user) setTimeout(() => onSignedIn(session.user), 0);
      else if (event === 'SIGNED_OUT') onSignedOut();
    });
    const { data } = await sb.auth.getSession();
    if (data.session?.user) onSignedIn(data.session.user);
    else { window.setAuthMode('signin'); showAuth(true); }
  };
})();
