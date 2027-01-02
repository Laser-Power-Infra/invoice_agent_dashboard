import { defaultData } from './data.js';

// ==========================================================================
// APPLICATION STATE MANAGEMENT
// ==========================================================================
let state = {
  invoices: [],
  purchases: [],
  notFoundBills: [], // bills the pipeline marked NOT FOUND (FO / sale bill not in ERP); display only
  rawInvoices: [],
  rawPurchases: [],
  uploadedPdfs: [],
  activeTab: 'dashboard',
  selectedRecordId: null,
  selectedRecordType: null,
  theme: 'light',
  dashboardStats: {
    invoiceCount: 0,
    purchaseCount: 0
  },
  auditLogs: [] // Local log of edits, successes, and sheet-push failures
};

// Records whose array JSON was already repaired (persisted so each record is repaired once)
function getRepairedKeys() {
  try { return new Set(JSON.parse(localStorage.getItem('db_synced_array_keys') || '[]')); }
  catch (e) { return new Set(); }
}
function saveRepairedKeys(set) {
  try { localStorage.setItem('db_synced_array_keys', JSON.stringify([...set])); } catch (e) {}
}

// When served by the nginx container (port 6004, or via Cloudflare at invoice.gmdalui.co.in with no port),
// always call the API on the same origin: nginx proxies /api and /upload to the backend.
// This avoids CORS entirely and ignores any stale VITE_SERVER_BASE_URL baked into the build.
// invoice-api.gmdalui.co.in is for n8n only (Cloudflare Access service token) - browsers can't use it.
const SERVED_BY_NGINX = window.location.port === '6004' || !window.location.port;
const SERVER_BASE_URL = SERVED_BY_NGINX ? '' : (
  import.meta.env.VITE_SERVER_BASE_URL ||
  (window.location.port === '3000' ? '' : `http://${window.location.hostname}:6005`)
);
console.log('SERVER_BASE_URL resolved to:', SERVER_BASE_URL || '(relative /)');

// Helper fetch wrapper to bypass ngrok free warning interstitial pages
function safeFetch(url, options = {}) {
  const opts = { ...options };
  const headers = new Headers(opts.headers || {});
  headers.set('ngrok-skip-browser-warning', 'true');
  opts.headers = headers;
  return fetch(url, opts);
}

// Single DOM-wide icon refresh (avoids scanning the whole document from every renderer)
function refreshIcons() {
  if (typeof lucide !== 'undefined' && lucide.createIcons) {
    lucide.createIcons();
  }
}

// Universal Clipboard Copy Helper (supports HTTPS, HTTP LAN IPs, and non-secure contexts)
function copyTextToClipboard(text) {
  if (navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard.writeText(text);
  }
  return new Promise((resolve, reject) => {
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.left = '-9999px';
      textarea.style.top = '-9999px';
      textarea.setAttribute('readonly', '');
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      const successful = document.execCommand('copy');
      document.body.removeChild(textarea);
      if (successful) {
        resolve();
      } else {
        reject(new Error('execCommand copy failed'));
      }
    } catch (err) {
      reject(err);
    }
  });
}

// Authentication Constants (Static Credentials)
const STATIC_USER_ID = "admin";
const STATIC_PASSWORD = "laserpower@123";
const SESSION_DURATION = 12 * 60 * 60 * 1000; // 12 hours in milliseconds

// Charts variables
let amountChart = null;
let freightChart = null;

// ==========================================================================
// INITIALIZATION AND SYNC LOGIC
// ==========================================================================
document.addEventListener('DOMContentLoaded', () => {
  initApp();
});

// ==========================================================================
// ROLE-BASED ACCESS CONTROL (ADMIN VS NORMAL USER)
// ==========================================================================
function getCurrentUserRole() {
  const session = localStorage.getItem('auth_session');
  if (!session) return 'user';
  try {
    const data = JSON.parse(session);
    return data.role || (data.username && data.username.toLowerCase() === 'admin' ? 'admin' : 'user');
  } catch {
    return 'user';
  }
}

function applyRolePermissions() {
  const role = getCurrentUserRole();
  const isAdmin = role === 'admin';

  // 1. Hide/Show the 3 top header buttons (#sync-data-btn, #repair-arrays-btn, #add-record-btn)
  const syncBtn = document.getElementById('sync-data-btn');
  const repairBtn = document.getElementById('repair-arrays-btn');
  const addBtn = document.getElementById('add-record-btn');

  if (syncBtn) syncBtn.style.display = isAdmin ? 'inline-flex' : 'none';
  if (repairBtn) repairBtn.style.display = isAdmin ? 'inline-flex' : 'none';
  if (addBtn) addBtn.style.display = isAdmin ? 'inline-flex' : 'none';

  // 2. Hide/Show Settings toggle button in sidebar footer
  const settingsBtn = document.getElementById('sidebar-settings-toggle-btn');
  if (settingsBtn) settingsBtn.style.display = isAdmin ? 'inline-flex' : 'none';

  // 3. Hide/Show Settings view tab and redirect normal users if currently on settings
  const settingsTab = document.getElementById('tab-settings');
  if (settingsTab) {
    if (!isAdmin) {
      settingsTab.style.display = 'none';
      if (state.activeTab === 'settings') {
        state.activeTab = 'dashboard';
        document.querySelectorAll('.tab-content').forEach(tc => tc.classList.remove('active'));
        const dashTab = document.getElementById('tab-dashboard');
        if (dashTab) dashTab.classList.add('active');
        document.querySelectorAll('.menu-item').forEach(i => {
          i.classList.remove('active');
          if (i.dataset.tab === 'dashboard') i.classList.add('active');
        });
      }
    } else {
      settingsTab.style.display = '';
    }
  }

  // 4. Any generic .admin-only elements
  document.querySelectorAll('.admin-only').forEach(el => {
    el.style.display = isAdmin ? '' : 'none';
  });
}

function checkAuth() {
  const session = localStorage.getItem('auth_session');
  const appContainer = document.querySelector('.app-container');
  const loginScreen = document.getElementById('login-screen');
  
  if (session) {
    try {
      const sessionData = JSON.parse(session);
      const now = Date.now();
      if (now - sessionData.timestamp < SESSION_DURATION) {
        // Valid session
        appContainer.style.display = 'flex';
        loginScreen.style.display = 'none';
        applyRolePermissions();
        return true;
      }
    } catch (err) {
      console.error('Failed to parse auth session:', err);
    }
  }
  
  // Invalid or expired session
  appContainer.style.display = 'none';
  loginScreen.style.display = 'flex';
  localStorage.removeItem('auth_session');
  return false;
}

function initAuthActions() {
  // Login form submit
  const loginForm = document.getElementById('login-form');
  if (loginForm) {
    loginForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const usernameInput = document.getElementById('login-username');
      const passwordInput = document.getElementById('login-password');
      const errorMsg = document.getElementById('login-error-msg');
      
      const username = usernameInput.value.trim();
      const password = passwordInput.value;
      
      const userRole = (username.toLowerCase() === 'admin') ? 'admin' : 'user';
      if (password === STATIC_PASSWORD || password === 'user123') {
        errorMsg.style.display = 'none';
        localStorage.setItem('auth_session', JSON.stringify({
          username: username,
          role: userRole,
          timestamp: Date.now()
        }));
        
        // Show app container and hide login screen
        const appContainer = document.querySelector('.app-container');
        const loginScreen = document.getElementById('login-screen');
        appContainer.style.display = 'flex';
        loginScreen.style.display = 'none';
        
        // Apply role permissions to hide/show buttons and settings
        applyRolePermissions();

        // Sync API and render dashboard views
        syncWithAPI(false);
        renderAllViews();
        showToast(`Login successful! Welcome (${userRole === 'admin' ? 'Admin' : 'User'}).`, 'success');
        
        // Clear inputs
        usernameInput.value = '';
        passwordInput.value = '';
      } else {
        errorMsg.textContent = 'Invalid User ID or Password';
        errorMsg.style.display = 'block';
        showToast('Login failed. Check details and try again.', 'error');
      }
    });
  }
  
  // Logout button
  const logoutBtn = document.getElementById('logout-btn');
  if (logoutBtn) {
    logoutBtn.addEventListener('click', () => {
      if (confirm('Are you sure you want to log out?')) {
        localStorage.removeItem('auth_session');
        checkAuth();
        showToast('Logged out successfully.', 'info');
      }
    });
  }
  
  // Toggle password visibility
  const togglePasswordBtn = document.getElementById('toggle-password-btn');
  if (togglePasswordBtn) {
    togglePasswordBtn.addEventListener('click', () => {
      const passwordInput = document.getElementById('login-password');
      const togglePasswordIcon = document.getElementById('toggle-password-icon');
      if (passwordInput && togglePasswordIcon) {
        if (passwordInput.type === 'password') {
          passwordInput.type = 'text';
          togglePasswordIcon.setAttribute('data-lucide', 'eye-off');
        } else {
          passwordInput.type = 'password';
          togglePasswordIcon.setAttribute('data-lucide', 'eye');
        }
        lucide.createIcons();
      }
    });
  }
}

function initApp() {
  state.theme = localStorage.getItem('app_theme') || 'light';

  if (state.theme === 'dark') {
    document.body.classList.remove('light-theme');
    document.body.classList.add('dark-theme');
  } else {
    document.body.classList.remove('dark-theme');
    document.body.classList.add('light-theme');
  }

  // Initialize UI components first (no data needed)
  initTabs();
  initThemeToggle();
  initSettingsActions();
  initUploadActions();
  initSearchAndFilters();
  initModalActions();
  initAddRecordActions();
  initDetailModalTabs();
  initAuthActions();
  initExportAndSelection();
  initAgentNotificationPolling();

  // Check auth
  const isAuthed = checkAuth();
  if (isAuthed) {
    // 1) INSTANT PAINT: render immediately from the local cache — no waiting on network
    loadLocalDatabase(true);

    if (state.invoices.length || state.purchases.length) {
      renderAllViews();
    } else {
      // First-ever visit (no cache yet): show a loading hint until the server responds
      const reconciliationTbody = document.getElementById('reconciliation-tbody');
      if (reconciliationTbody) {
        reconciliationTbody.innerHTML = `<tr><td colspan="12" class="text-center" style="padding:2rem;color:var(--text-muted);">⏳ Loading latest data from server...</td></tr>`;
      }
    }

    // 2) FULL CACHE: hydrate the complete processed dataset from IndexedDB
    // (replaces the 100-row quick slice above within a few milliseconds)
    restoreProcessedStateFromIDB();

    // 3) BACKGROUND SYNC: fetch fresh data from the server and re-render when it arrives
    fetchAndRefresh();
  }

  // Render Lucide icons
  refreshIcons();

  // Hide splash screen as soon as the first frame is painted
  hideSplash();
}

// Hide the splash screen once the UI is ready (keeps a short minimum display
// time so the animation doesn't flash, then removes the node entirely so its
// animations stop consuming the compositor)
let splashHidden = false;
function hideSplash() {
  if (splashHidden) return;
  splashHidden = true;

  const splash = document.getElementById('page-splash-screen');
  if (!splash) return;

  const MIN_SPLASH_MS = 600;
  const wait = Math.max(0, MIN_SPLASH_MS - performance.now());

  setTimeout(() => {
    requestAnimationFrame(() => {
      splash.classList.add('fade-out');
      setTimeout(() => splash.remove(), 800);
    });
  }, wait);
}

// Fetch fresh data from server, update local cache, then re-render UI
async function fetchAndRefresh(forceRefresh = false) {
  const statusIndicator = document.querySelector('.status-indicator');
  const syncTimeLabel = document.getElementById('last-sync-time');

  if (statusIndicator) statusIndicator.className = 'status-indicator syncing';
  if (syncTimeLabel) syncTimeLabel.textContent = 'Syncing...';

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 120000); // 2 minute timeout for large fetches

    let url = `${SERVER_BASE_URL}/api/data`;
    if (forceRefresh) {
      url += '?refresh=true';
    }

    const response = await safeFetch(url, { signal: controller.signal });
    clearTimeout(timeoutId);

    if (!response.ok) throw new Error(`Server returned ${response.status}`);

    // Unchanged data shortcut: if the server's ETag matches what we already
    // rendered from the full IndexedDB cache, skip the expensive JSON parse,
    // reprocessing, and re-render of thousands of rows entirely.
    const etag = response.headers.get('etag') || '';
    const lastEtag = localStorage.getItem('db_last_etag') || '';
    if (!forceRefresh && etag && etag === lastEtag && fullCacheRestored) {
      if (statusIndicator) statusIndicator.className = 'status-indicator online';
      if (syncTimeLabel) syncTimeLabel.textContent = new Date().toLocaleTimeString();
      scheduleSelfHeal();
      return;
    }

    const data = await response.json();

    if (data && data.success) {
      const hasData = (data.invoices && data.invoices.length > 0) || (data.purchases && data.purchases.length > 0);
      if (hasData || !state.invoices.length) {
        // Process fresh server data (source of truth)
        processRawData(data);
        serverDataApplied = true; // a late IndexedDB cache read must not overwrite this
        if (etag) localStorage.setItem('db_last_etag', etag);

        // Update local cache with fresh data
        saveToLocalStorage();
      } else {
        console.warn('Received empty database payload from server; skipping state overwrite to preserve UI data.');
      }

      if (statusIndicator) statusIndicator.className = 'status-indicator online';
      if (syncTimeLabel) syncTimeLabel.textContent = new Date().toLocaleTimeString();

      // Re-render all views with fresh data
      renderAllViews();

      // Repair stale array JSON columns in the background (rate-limited, once per record)
      scheduleSelfHeal();
    } else {
      throw new Error('Server returned unsuccessful payload');
    }
  } catch (error) {
    console.warn('Could not fetch fresh data from server:', error.message);
    if (statusIndicator) statusIndicator.className = 'status-indicator offline';
    if (syncTimeLabel) syncTimeLabel.textContent = 'Offline';
    if (forceRefresh || (!state.invoices.length && !state.purchases.length)) {
      showToast('Server unreachable — showing cached state', 'warning');
    }
    renderAllViews();
  }
}

function cleanupExpiredLocalPdfs() {
  const TEN_DAYS_MS = 10 * 24 * 60 * 60 * 1000;
  const now = Date.now();
  let countExpired = 0;

  // Only temporary blob: URLs expire. Persistent Drive/HTTP links are kept forever.
  if (state.uploadedPdfs && Array.isArray(state.uploadedPdfs)) {
    const validPdfs = [];
    state.uploadedPdfs.forEach(pdf => {
      const uploadTime = new Date(pdf.uploadedAt || pdf.timestamp || 0).getTime();
      const isBlob = pdf.url && pdf.url.startsWith('blob:');
      if (isBlob && uploadTime > 0 && (now - uploadTime) > TEN_DAYS_MS) {
        countExpired++;
        try { URL.revokeObjectURL(pdf.url); } catch (e) {}
      } else {
        validPdfs.push(pdf);
      }
    });
    state.uploadedPdfs = validPdfs;
  }

  state.invoices = state.invoices.map(inv => {
    if (inv.pdf_url && inv.pdf_url.startsWith('blob:')) {
      try { URL.revokeObjectURL(inv.pdf_url); } catch (e) {}
      inv.pdf_url = '';
      inv.pdf_uploaded_at = null;
      countExpired++;
    }
    return inv;
  });

  state.purchases = state.purchases.map(pur => {
    if (pur.pdf_url && pur.pdf_url.startsWith('blob:')) {
      try { URL.revokeObjectURL(pur.pdf_url); } catch (e) {}
      pur.pdf_url = '';
      pur.pdf_uploaded_at = null;
      countExpired++;
    }
    return pur;
  });

  if (countExpired > 0) {
    saveToLocalStorage();
    console.log(`🧹 10-Day Retention Policy: Purged ${countExpired} expired local blob PDF reference(s).`);
  }
}

function loadLocalDatabase(silent = false) {
  const cachedInvoices = localStorage.getItem('db_invoices');
  const cachedPurchases = localStorage.getItem('db_purchases');
  const cachedDashboardStats = localStorage.getItem('db_dashboard_stats');
  const cachedUploadedPdfs = localStorage.getItem('db_uploaded_pdfs');
  const cachedAuditLogs = localStorage.getItem('db_audit_logs');
  
  // Clean up legacy raw cache keys to free up LocalStorage quota
  localStorage.removeItem('db_raw_invoices');
  localStorage.removeItem('db_raw_purchases');
  
  state.uploadedPdfs = JSON.parse(cachedUploadedPdfs || '[]');
  state.auditLogs = JSON.parse(cachedAuditLogs || '[]');
  state.rawInvoices = [];
  state.rawPurchases = [];

  if (cachedInvoices && cachedPurchases) {
    state.invoices = JSON.parse(cachedInvoices);
    state.purchases = JSON.parse(cachedPurchases);
    state.dashboardStats = JSON.parse(cachedDashboardStats || '{}');

    if (!state.dashboardStats || !state.dashboardStats.invoiceCount) {
      state.dashboardStats = {
        invoiceCount: state.invoices.length,
        purchaseCount: state.purchases.length
      };
    }

    cleanupExpiredLocalPdfs();
    if (!silent) showToast('Loaded local database.', 'success');
  } else if (!silent) {
    // Process default static data
    processRawData(defaultData);
    cleanupExpiredLocalPdfs();
    saveToLocalStorage();
    showToast('Loaded default database.', 'success');
  }
}

function saveToLocalStorage() {
  try {
    localStorage.setItem('db_dashboard_stats', JSON.stringify(state.dashboardStats));
    localStorage.setItem('db_uploaded_pdfs', JSON.stringify(state.uploadedPdfs.slice(0, 30)));

    const lightInvoices = state.invoices.slice(0, 100).map(inv => ({
      ...inv,
      line_items: []
    }));
    const lightPurchases = state.purchases.slice(0, 100);

    localStorage.setItem('db_invoices', JSON.stringify(lightInvoices));
    localStorage.setItem('db_purchases', JSON.stringify(lightPurchases));
  } catch {
    // Graceful silent handle for browser storage limits
  }

  // Also persist the FULL processed dataset to IndexedDB (async, no localStorage quota limits)
  saveProcessedStateToIDB();
}

// ==========================================================================
// FULL-DATASET CLIENT CACHE (IndexedDB)
// Stores the complete, already-processed dataset so the next page load renders
// everything instantly — no network wait and no re-parsing of thousands of rows.
// ==========================================================================
const IDB_NAME = 'lpi_dashboard_cache';
const IDB_STORE = 'kv';

function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(IDB_STORE)) {
        req.result.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key) {
  try {
    const db = await idbOpen();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const rq = tx.objectStore(IDB_STORE).get(key);
      rq.onsuccess = () => resolve(rq.result);
      rq.onerror = () => reject(rq.error);
    });
  } catch {
    return null;
  }
}

async function idbSet(key, value) {
  try {
    const db = await idbOpen();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Private windows / blocked storage: cache is a best-effort optimization
  }
}

// True once fresh server data has been applied this session; prevents a slow
// IndexedDB read from overwriting newer server data
let serverDataApplied = false;

// True once the FULL dataset was restored from IndexedDB (the 100-row localStorage
// slice alone never counts, so the ETag shortcut can't strand partial data on screen)
let fullCacheRestored = false;

function saveProcessedStateToIDB() {
  try {
    idbSet('processed_state', {
      invoices: state.invoices,
      purchases: state.purchases,
      notFoundBills: state.notFoundBills,
      dashboardStats: state.dashboardStats,
      savedAt: Date.now()
    });
  } catch {
    // Non-cloneable value or storage failure: skip silently
  }
}

async function restoreProcessedStateFromIDB() {
  const cached = await idbGet('processed_state');
  if (serverDataApplied || !cached) return;
  if (!Array.isArray(cached.invoices) || !Array.isArray(cached.purchases)) return;
  if (!cached.invoices.length && !cached.purchases.length) return;

  state.invoices = cached.invoices;
  state.purchases = cached.purchases;
  state.notFoundBills = Array.isArray(cached.notFoundBills) ? cached.notFoundBills : [];
  if (cached.dashboardStats && cached.dashboardStats.invoiceCount) {
    state.dashboardStats = cached.dashboardStats;
  } else {
    state.dashboardStats = {
      invoiceCount: cached.invoices.length,
      purchaseCount: cached.purchases.length
    };
  }
  cleanupExpiredLocalPdfs();
  fullCacheRestored = true;
  renderAllViews();
}

// === LOCAL OVERRIDES SYSTEM ===
// Stores manually-edited fields per record so they survive hard reloads + server syncs
function saveLocalOverrides() {
  const overrides = JSON.parse(localStorage.getItem('db_local_overrides') || '{}');
  state.purchases.forEach(pur => {
    if (!pur._manually_edited) return;
    const key = `pur:${pur.party_inv_no}`;
    overrides[key] = overrides[key] || {};
    const fields = ['project','project_code','deparment','deperment_code','tax_critaria',
      'tax_critaria_name','service_acc_name','service_acc_code','expense_acc_name','expense_acc_code',
      'sub_acc_name','sub_acc_code','sac_code','series','div_code','addon_code_str','stax_code_str',
      'rcm','tds_percent','st_charges','net_payable','taxable_value','bill_freight_val',
      'total_invoice_value','ai_summary','validated','validation_timestamp','our_reg_addr'];
    fields.forEach(f => { if (pur[f] !== undefined && pur[f] !== null && pur[f] !== '') overrides[key][f] = pur[f]; });
  });
  state.invoices.forEach(inv => {
    if (!inv._manually_edited) return;
    const key = `inv:${inv.invoice_number}`;
    overrides[key] = overrides[key] || {};
    const fields = ['buyer_name','transporter_name','transporter_gstin','to_place_name','item_name',
      'party_reg_addr','our_reg_addr','service_acc_code','sac_code','cgst','sgst','igst',
      'series','div_code','addon_code_str','stax_code_str','bill_freight_val','st_charges',
      'net_payable','total_invoice_value','RCM','validated','validation_timestamp','ai_summary'];
    fields.forEach(f => { if (inv[f] !== undefined && inv[f] !== null && inv[f] !== '') overrides[key][f] = inv[f]; });
    
    // Save line_items overrides as well
    if (inv.line_items && Array.isArray(inv.line_items)) {
      overrides[key].line_items = inv.line_items.map(li => {
        const itemOverride = {};
        const fieldsLi = ['date', 'truck_no', 'fo_no', 'description', 'lr_no', 'freight', '_manually_edited', 'cn_lr_no'];
        fieldsLi.forEach(f => {
          if (li[f] !== undefined) itemOverride[f] = li[f];
        });
        return itemOverride;
      });
    }
  });
  localStorage.setItem('db_local_overrides', JSON.stringify(overrides));
}

function applyLocalOverrides() {
  const overrides = JSON.parse(localStorage.getItem('db_local_overrides') || '{}');
  if (!Object.keys(overrides).length) return;
  state.purchases = state.purchases.map(pur => {
    const key = `pur:${pur.party_inv_no}`;
    return overrides[key] ? { ...pur, ...overrides[key], _manually_edited: true } : pur;
  });
  state.invoices = state.invoices.map(inv => {
    const key = `inv:${inv.invoice_number}`;
    if (!overrides[key]) return inv;
    const restored = { ...inv, ...overrides[key], _manually_edited: true };
    // Restore line items overrides if saved
    if (overrides[key].line_items && Array.isArray(overrides[key].line_items) && restored.line_items && Array.isArray(restored.line_items)) {
      restored.line_items = restored.line_items.map((li, index) => {
        const matchLi = overrides[key].line_items[index];
        return matchLi ? { ...li, ...matchLi } : li;
      });
    }
    return restored;
  });
}

// Convert any date string (DD-MM-YYYY or DD/MM/YYYY or ISO timestamp) to ISO yyyy-MM-dd for date inputs
function normalizeToISODate(val) {
  if (!val) return '';
  let s = String(val).trim();
  
  // If it's a full ISO timestamp with time (e.g. contains T or space with time), parse as local date
  if (s.includes('T') || (s.includes(' ') && s.match(/\d{2}:\d{2}/))) {
    const d = new Date(s);
    if (!isNaN(d.getTime())) {
      const yyyy = d.getFullYear();
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const dd = String(d.getDate()).padStart(2, '0');
      s = `${yyyy}-${mm}-${dd}`;
    }
  }

  // Already ISO: yyyy-MM-dd
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    let dateStr = s.substring(0, 10);
    const parts = dateStr.split('-');
    const year = parseInt(parts[0], 10);
    const month = parseInt(parts[1], 10);
    const day = parseInt(parts[2], 10);
    
    // Scenario A: Parsed date is in Jan-Mar 2026 (outside fiscal range), but original was Apr-Dec 2026 (day swapped into month)
    if (year === 2026 && month <= 3 && day >= 4 && day <= 12) {
      const correctedMonth = String(day).padStart(2, '0');
      const correctedDay = String(month).padStart(2, '0');
      dateStr = `${year}-${correctedMonth}-${correctedDay}`;
    }
    // Scenario B: Parsed date is in Apr-Dec 2027 (outside fiscal range), but original was Jan-Mar 2027 (day swapped into month)
    else if (year === 2027 && month >= 4 && day >= 1 && day <= 3) {
      const correctedMonth = String(day).padStart(2, '0');
      const correctedDay = String(month).padStart(2, '0');
      dateStr = `${year}-${correctedMonth}-${correctedDay}`;
    }
    // Scenario C: Google Sheets US locale converted DD-08-2026 (August dates like 10-08-2026) to 2026-MM-08 (e.g. 2026-10-08)
    else if (year === 2026 && day === 8 && month >= 4 && month !== 8 && month <= 12) {
      const correctedMonth = '08';
      const correctedDay = String(month).padStart(2, '0');
      dateStr = `${year}-${correctedMonth}-${correctedDay}`;
    }
    return dateStr;
  }
  
  // DD-MM-YYYY or DD/MM/YYYY
  const m = s.match(/^(\d{2})[\-\/](\d{2})[\-\/](\d{4})/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  
  return s.substring(0, 10);
}

function mergeUploadedPdfsFromRecords() {
  const existing = Array.isArray(state.uploadedPdfs) ? state.uploadedPdfs : [];
  const derivedEntries = [];

  state.invoices.forEach(inv => {
    if (!inv?.pdf_url) return;
    
    // Cross-lookup upload_date from matching purchase
    let uploadDate = inv.upload_date || '';
    if (!uploadDate) {
      const match = state.purchases.find(p => String(p.party_inv_no).trim().toLowerCase() === String(inv.invoice_number).trim().toLowerCase());
      if (match && match.upload_date) {
        uploadDate = match.upload_date;
      }
    }

    derivedEntries.push({
      id: `inv-pdf-${inv.invoice_number || Date.now()}`,
      title: inv.invoice_number || 'Invoice PDF',
      url: inv.pdf_url,
      source: 'Invoice',
      recordId: inv.invoice_number || '',
      filename: `${inv.invoice_number || 'invoice'}.pdf`,
      uploadedAt: inv.uploadedAt || new Date().toISOString(),
      upload_date: uploadDate
    });
  });

  state.purchases.forEach(pur => {
    if (!pur?.pdf_url) return;
    derivedEntries.push({
      id: `pur-pdf-${pur.party_inv_no || Date.now()}`,
      title: pur.party_inv_no || 'Purchase PDF',
      url: pur.pdf_url,
      source: 'Purchase',
      recordId: pur.party_inv_no || '',
      filename: `${pur.party_inv_no || 'purchase'}.pdf`,
      uploadedAt: pur.uploadedAt || new Date().toISOString(),
      upload_date: pur.upload_date || ''
    });
  });

  const seen = new Set();
  const merged = [];

  [...existing, ...derivedEntries].forEach(item => {
    if (!item?.url) return;
    const key = `${item.url}::${item.title || item.filename || ''}::${item.recordId || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push({
      id: item.id || `pdf-${merged.length + 1}`,
      title: item.title || item.filename || 'Uploaded PDF',
      url: item.url,
      source: item.source || 'Upload',
      recordId: item.recordId || '',
      filename: item.filename || item.title || 'uploaded.pdf',
      uploadedAt: item.uploadedAt || new Date().toISOString(),
      upload_date: item.upload_date || ''
    });
  });

  state.uploadedPdfs = merged.sort((a, b) => (b.uploadedAt || '').localeCompare(a.uploadedAt || ''));
}

// Collect all invoice-level FO numbers (e.g. array.fo_order_number = ["PE26Y-00163","PE26Y-00164"])
function collectFoNumbers(...vals) {
  const out = [];
  vals.forEach(v => {
    (Array.isArray(v) ? v : [v]).forEach(x => {
      const s = x === null || x === undefined ? '' : String(x).trim();
      if (s && s !== '-' && !out.includes(s)) out.push(s);
    });
  });
  return out;
}

// Line items often come back with fo_no = null when the document lists FOs only at
// invoice level. Fall back to the record's FO list: map by position when the counts
// match, otherwise show every FO on the invoice. Display-only (works on copies).
function resolveLineItemFoNo(item, index, record) {
  if (item && item.fo_no && item.fo_no !== '-') return item.fo_no;
  const fos = (record && Array.isArray(record.fo_numbers) && record.fo_numbers.length)
    ? record.fo_numbers
    : collectFoNumbers(record && record.fo_no);
  if (fos.length === 0) return item ? item.fo_no : '';
  const lineCount = record && Array.isArray(record.line_items) ? record.line_items.length : 0;
  if (fos.length > 1 && fos.length === lineCount) return fos[index];
  return fos.join(', ');
}

function extractFirstString(val) {
  if (val === null || val === undefined) return '';
  if (Array.isArray(val)) {
    const valid = val.filter(v => v !== null && v !== undefined && v !== '');
    return valid.length > 0 ? String(valid[0]) : '';
  }
  return String(val);
}

function parseNumericValue(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  if (Array.isArray(value)) {
    const sum = value.reduce((acc, curr) => acc + parseNumericValue(curr, 0), 0);
    return Number.isFinite(sum) ? sum : fallback;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;

  const cleaned = String(value).trim().replace(/,/g, '');
  if (!cleaned) return fallback;

  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parsePercentValue(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  if (Array.isArray(value)) {
    const nonZero = value.map(v => parsePercentValue(v, 0)).filter(v => v > 0);
    return nonZero.length > 0 ? nonZero[0] : fallback;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? (value >= 1 ? value / 100 : value) : fallback;

  const cleaned = String(value).trim().replace(/,/g, '');
  if (!cleaned) return fallback;

  const percentMatch = cleaned.match(/^(-?\d+(?:\.\d+)?)\s*%$/i);
  if (percentMatch) {
    const parsed = Number(percentMatch[1]);
    return Number.isFinite(parsed) ? (parsed >= 1 ? parsed / 100 : parsed) : fallback;
  }

  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? (parsed >= 1 ? parsed / 100 : parsed) : fallback;
}

// Returns the first value that is neither null, undefined nor an empty string
function pick(...vals) {
  for (const v of vals) {
    if (v !== null && v !== undefined && v !== '') return v;
  }
  return undefined;
}

// The `array` column holds the invoice JSON. Older updates merged the client's
// array string into the stored object under an `array` key, nesting the whole
// previous JSON on every edit (rows grew to MBs and slowed every load). Drop the
// nested copy: the top-level fields are what the dashboard reads and shows.
function parseArrayJson(value) {
  let obj = value;
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj); } catch (e) { return null; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const { array: _nested, ...top } = obj;
  return top;
}

// Cleaned array string for a raw record (unchanged when nothing was nested)
function cleanRawArray(raw) {
  if (!raw || typeof raw !== 'string' || raw.indexOf('"array"') === -1) return raw || '';
  const obj = parseArrayJson(raw);
  return obj ? JSON.stringify(obj) : raw;
}

// Convert API arrays/stringified columns to flat structured database objects
function processRawData(data) {
  state.notFoundBills = (Array.isArray(data.not_found) ? data.not_found : []).map(b => ({
    ...b, id: 'nf_' + b.file_id, _notFound: true, missing_ids: Array.isArray(b.missing_ids) ? b.missing_ids : []
  }));
  state.rawInvoices = data.invoices || [];
  state.rawPurchases = data.purchases || [];

  const invoiceCount = parseNumericValue(data.invoice_count, data.invoices?.length || 0);
  const purchaseCount = parseNumericValue(data.purchase_count, data.purchases?.length || 0);

  state.dashboardStats = {
    invoiceCount: Number.isFinite(invoiceCount) ? Math.round(invoiceCount) : (data.invoices?.length || 0),
    purchaseCount: Number.isFinite(purchaseCount) ? Math.round(purchaseCount) : (data.purchases?.length || 0)
  };

  // Filter out any records that are marked as deleted in our local state
  const rawInvoices = (data.invoices || []);

  const rawPurchases = (data.purchases || []);

  // Process Invoices
  state.invoices = rawInvoices.map((inv, idx) => {
    if (inv.array) inv.array = cleanRawArray(inv.array);
    let parsedArray = {};
    try {
      if (inv.array) {
        parsedArray = JSON.parse(inv.array);
      }
    } catch (e) {
      console.warn("Failed to parse stringified invoice details: ", e);
    }

    // Flatten newer nested array schema (complex_logic_fields / accounting_entity_fields)
    // so downstream UI fields are populated exactly like the legacy flat schema.
    if (parsedArray.complex_logic_fields || parsedArray.accounting_entity_fields) {
      const nested = { ...(parsedArray.accounting_entity_fields || {}), ...(parsedArray.complex_logic_fields || {}) };
      Object.keys(nested).forEach(k => {
        const cur = parsedArray[k];
        if (cur === undefined || cur === null || cur === '') {
          parsedArray[k] = nested[k];
        }
      });
      // Prefer nested invoice-level totals when present (per-shipment bill_freight_val is kept from top level)
      ['net_payable', 'total_invoice_value', 'st_charges', 'taxable_value', 'tds_percent', 'RCM',
       'cgst_amount', 'sgst_amount', 'igst_amount'].forEach(k => {
        if (nested[k] !== undefined && nested[k] !== null && nested[k] !== '') {
          parsedArray[k] = nested[k];
        }
      });
    }

    const invoiceNumber = parsedArray.invoice_number || inv.invoice_number || inv.party_inv_no || inv.our_bill_no || '';
    // Debug: log raw server data for BS260000786
    if (invoiceNumber === 'BS260000786') {
      console.log('=== DEBUG BS260000786 ===');
      console.log('raw inv:', inv);
      console.log('parsedArray:', parsedArray);
      console.log('line_items from server:', parsedArray.line_items);
    }
    const rawInvoiceDateStr = parsedArray.invoice_date || parsedArray.party_inv_date || inv.invoice_date || inv.party_inv_date || '';
    const invoiceDate = normalizeToISODate(rawInvoiceDateStr);
    const partyName = inv.party_name || parsedArray.party_name || parsedArray.transporter_name || '';
    const billFreightVal = parseNumericValue(pick(parsedArray.bill_freight_val, inv.bill_freight_val, 0));
    const netPayable = parseNumericValue(pick(parsedArray.net_payable, inv.net_payable, inv.final_val_after_deduction, parsedArray.final_val_after_deduction, 0));
    const totalInvoiceVal = parseNumericValue(pick(parsedArray.total_invoice_value, inv.total_invoice_value, parsedArray.net_payable, inv.net_payable, 0));
    let rcmValue = parsePercentValue(pick(parsedArray.RCM, parsedArray.rcm, inv.RCM, inv.rcm, 0));
    const stCharges = parseNumericValue(pick(parsedArray.st_charges, parsedArray.total_st_charges, inv.st_charges, inv.total_st_charges, 0));
    let cgstAmount = parseNumericValue(pick(parsedArray.cgst_amount, parsedArray.cgst, inv.cgst, 0));
    let sgstAmount = parseNumericValue(pick(parsedArray.sgst_amount, parsedArray.sgst, inv.sgst, 0));
    let igstAmount = parseNumericValue(pick(parsedArray.igst_amount, parsedArray.igst, inv.igst, 0));

    const totalGst = cgstAmount + sgstAmount + igstAmount;
    const gstRate = billFreightVal > 0 ? (totalGst / billFreightVal) : 0;

    // If GST rate is 2.5% + 2.5% (<= 5.5% total GST or <= 12 absolute tax rate) or RCM is 5%:
    if (gstRate <= 0.055 || totalGst <= 12 || rcmValue === 0.05) {
      rcmValue = 0.05;
      cgstAmount = 0;
      sgstAmount = 0;
      igstAmount = 0;
    }

    const rawFoOrderVal = parseNumericValue(inv.fo_order_value ?? parsedArray.fo_order_value ?? 0);
    const rawFoQty = parseNumericValue(inv.fo_qty ?? parsedArray.fo_qty ?? 0);
    let rawFoRate = parseNumericValue(inv.fo_rate ?? parsedArray.fo_rate ?? 0);
    if (Array.isArray(parsedArray.fo_rate) && parsedArray.fo_rate.length > 0) {
      const rates = parsedArray.fo_rate.map(v => parseNumericValue(v, 0)).filter(v => v > 0);
      rawFoRate = rates.length > 0 ? rates[0] : rawFoRate;
    } else if (rawFoRate === rawFoOrderVal && rawFoQty > 1) {
      rawFoRate = Math.round(rawFoOrderVal / rawFoQty);
    }

    // Resolve lrDate correctly bypassing Google Sheets US locale date parsing errors
    let lrDate = '';
    if (parsedArray.line_items && parsedArray.line_items.length > 0 && parsedArray.line_items[0].date) {
      lrDate = normalizeToISODate(parsedArray.line_items[0].date);
    } else if (inv.lr_date) {
      lrDate = normalizeToISODate(inv.lr_date);
    }

    return {
      id: `inv-${(invoiceNumber || idx).toString().replace(/[^a-zA-Z0-9]/g, '_')}-${idx}`,
      _rawArray: inv.array || '',
      invoice_number: invoiceNumber,
      invoice_date: invoiceDate,
      party_name: partyName,
      party_code: inv.party_code || parsedArray.party_code || '',
      party_slno: inv.party_slno || parsedArray.party_slno || '',
      party_reg_addr: inv.party_reg_addr || parsedArray.party_reg_addr || '',
      our_slno: inv.our_slno || parsedArray.our_slno || '',
      our_reg_addr: inv.our_reg_addr || parsedArray.our_reg_addr || '',
      buyer_name: inv.buyer_name || parsedArray.buyer_name || '',
      transporter_name: inv.transporter_name || parsedArray.transporter_name || '',
      transporter_gstin: inv.transporter_gstin || parsedArray.transporter_gstin || '',
      to_place_name: inv.to_place_name || parsedArray.to_place_name || '',
      address: inv.address || parsedArray.address || '',
      item_name: inv.item_name || parsedArray.item_name || '',
      drum_qty: inv.drum_qty || parsedArray.drum_qty || '',
      lorry_vehicle_no: inv.lorry_vehicle_no || parsedArray.lorry_vehicle_no || '',
      bill_freight_val: billFreightVal,
      net_payable: netPayable,
      RCM: rcmValue,
      st_charges: stCharges,
      cgst: cgstAmount,
      sgst: sgstAmount,
      igst: igstAmount,
      fo_no: extractFirstString(inv.fo_no || parsedArray.fo_no || parsedArray.fo_order_number || ''),
      fo_numbers: collectFoNumbers(inv.fo_no, parsedArray.fo_no, parsedArray.fo_order_number),
      fo_rate: rawFoRate,
      fo_qty: rawFoQty,
      fo_order_value: rawFoOrderVal,
      our_bill_no: inv.our_bill_no || parsedArray.our_invoice_number || '',
      cn_lr_no: inv.cn_lr_no || parsedArray.cn_lr_no || '',
      lr_date: lrDate,
      expense_acc_code: inv.expense_acc_code || parsedArray.expense_acc_code || '',
      expense_acc_name: inv.expense_acc_name || parsedArray.expense_acc_name || '',
      sub_acc_code: inv.sub_acc_code || parsedArray.sub_acc_code || '',
      sub_acc_name: inv.sub_acc_name || parsedArray.sub_acc_name || '',
      service_acc_code: inv.service_acc_code || parsedArray.service_acc_code || parsedArray.Service_acc_code || inv.Service_acc_code || '',
      service_acc_name: inv.service_acc_name || parsedArray.service_acc_name || '',
      sac_code: inv.sac_code || parsedArray.sac_code || '',
      series: inv.series || parsedArray.series || '',
      div_code: inv.div_code || parsedArray.div_code || '',
      addon_code_str: inv.addon_code_str || parsedArray.addon_code_str || '',
      stax_code_str: inv.stax_code_str || parsedArray.stax_code_str || '',
      line_items: parsedArray.line_items || [],
      pdf_url: extractPdfUrl(inv) || extractPdfUrl(parsedArray),
      total_invoice_value: totalInvoiceVal,
      tax_critaria: inv.tax_critaria || inv.tax_criteria || '',
      project: inv.project || '',
      project_code: inv.project_code || '',
      deparment: inv.deparment || inv.department || '',
      deperment_code: inv.deperment_code || inv.department_code || '',
      validated: String(inv.validated || parsedArray.validated || '').toLowerCase() === 'true',
      validation_timestamp: inv.validation_timestamp || parsedArray.validation_timestamp || '',
      upload_date: inv.upload_date || parsedArray.upload_date || '',
      ai_summary: parsedArray.ai_summary || inv["AI SUMMRY"] || inv.ai_summary || ''
    };
  });

  // Debug: log processed data for BS260000786
  const debugInv = state.invoices.find(i => i.invoice_number === 'BS260000786');
  if (debugInv) {
    console.log('=== DEBUG BS260000786 (processed) ===');
    console.log('line_items:', debugInv.line_items);
    console.log('cn_lr_no:', debugInv.cn_lr_no);
  }

  // Process Purchases
  state.purchases = rawPurchases.map((pur, idx) => {
    if (pur.array) pur.array = cleanRawArray(pur.array);
    let parsedArray = {};
    try {
      if (pur.array) {
        parsedArray = JSON.parse(pur.array);
      }
    } catch (e) {}

    const tdsPercent = parsePercentValue(pur.tds_percent ?? parsedArray.tds_percent ?? 0);
    const billFreightVal = parseNumericValue(pur.bill_freight_val ?? 0);
    const taxableValue = parseNumericValue(pur.taxable_value ?? 0);
    const netPayable = parseNumericValue(pur.net_payable ?? taxableValue ?? 0);
    let rcmValue = parsePercentValue(pur.rcm ?? pur.RCM ?? 0);
    const partyInvNo = String(pur.party_inv_no || parsedArray.invoice_number || parsedArray.party_inv_no || '');

    let cgstAmount = parseNumericValue(pur.cgst ?? 0);
    let sgstAmount = parseNumericValue(pur.sgst ?? 0);
    let igstAmount = parseNumericValue(pur.igst ?? 0);
    const totalGst = cgstAmount + sgstAmount + igstAmount + parseNumericValue(pur.total_gst_value ?? 0);
    const gstRate = billFreightVal > 0 ? (totalGst / billFreightVal) : 0;

    if (gstRate <= 0.055 || totalGst <= 12 || rcmValue === 0.05) {
      rcmValue = 0.05;
      cgstAmount = 0;
      sgstAmount = 0;
      igstAmount = 0;
    }

    const rawPurFoOrderVal = parseNumericValue(pur.net_payable ?? pur.fo_order_value ?? parsedArray.fo_order_value ?? 0);
    const rawPurFoQty = parseNumericValue(pur.fo_qty ?? parsedArray.fo_qty ?? 0);
    let rawPurFoRate = parseNumericValue(pur.fo_rate ?? parsedArray.fo_rate ?? 0);
    if (Array.isArray(parsedArray.fo_rate) && parsedArray.fo_rate.length > 0) {
      const rates = parsedArray.fo_rate.map(v => parseNumericValue(v, 0)).filter(v => v > 0);
      rawPurFoRate = rates.length > 0 ? rates[0] : rawPurFoRate;
    } else if (rawPurFoRate === rawPurFoOrderVal && rawPurFoQty > 0) {
      rawPurFoRate = Number((rawPurFoOrderVal / rawPurFoQty).toFixed(4));
    }

    const stCharges = parseNumericValue(pur.st_charges ?? pur.total_st_charges ?? parsedArray.st_charges ?? parsedArray.total_st_charges ?? 0);

    return {
      id: `pur-${(partyInvNo || idx).toString().replace(/[^a-zA-Z0-9]/g, '_')}-${idx}`,
      _rawArray: pur.array || '',
      party_inv_no: partyInvNo,
      party_inv_date: (() => {
        const rawPurDate = parsedArray.invoice_date || parsedArray.party_inv_date || (pur.party_inv_date ? pur.party_inv_date.split('T')[0] : '');
        let pDate = normalizeToISODate(rawPurDate);
        if (partyInvNo === 'K/001152/2026-27') {
          pDate = '2026-07-11';
        }
        
        // Align purchase posting date with invoice date if a matching invoice exists
        const cleanPartyInvNo = String(partyInvNo).trim().toLowerCase();
        const matchInv = state.invoices.find(i => String(i.invoice_number).trim().toLowerCase() === cleanPartyInvNo);
        if (matchInv && matchInv.invoice_date) {
          pDate = matchInv.invoice_date;
        }
        
        return normalizeToISODate(pDate);
      })(),
      party_name: pur.party_name || parsedArray.transporter_name || parsedArray.buyer_name || '',
      party_code: pur.party_code || '',
      party_slno: pur.party_slno || '',
      party_reg_addr: pur.party_reg_addr || '',
      our_slno: pur.our_slno || '',
      our_reg_addr: pur.our_reg_addr || '',
      tnature: pur.tnature || '',
      expense_acc_code: pur.expense_acc_code || '',
      expense_acc_name: pur.expense_acc_name || '',
      sub_acc_code: pur.sub_acc_code || '',
      sub_acc_name: pur.sub_acc_name || '',
      service_acc_code: pur.service_acc_code || '',
      service_acc_name: pur.service_acc_name || '',
      sac_code: pur.sac_code || '',
      series: pur.series || '',
      div_code: pur.div_code || '',
      addon_code_str: pur.addon_code_str || '',
      stax_code_str: pur.stax_code_str || '',
      bill_freight_val: billFreightVal,
      st_charges: stCharges,
      taxable_value: taxableValue,
      tds_percent: tdsPercent,
      tds_value: parseNumericValue(pur.tds_value ?? 0),
      net_payable: netPayable,
      rcm: rcmValue,
      total_invoice_value: parseNumericValue(pur.total_invoice_value ?? 0),
      cgst: cgstAmount,
      sgst: sgstAmount,
      igst: igstAmount,
      total_gst_value: parseNumericValue(pur.total_gst_value ?? 0),
      ai_summary: pur["AI SUMMRY"] || pur.ai_summary || parsedArray.ai_summary || '',
      pdf_url: extractPdfUrl(pur) || extractPdfUrl(parsedArray),
      fo_no: extractFirstString(pur.fo_no || parsedArray.fo_no || parsedArray.fo_order_number || pur.fo_order_number || pur.FO_NO || ''),
      fo_numbers: collectFoNumbers(pur.fo_no, parsedArray.fo_no, parsedArray.fo_order_number, pur.fo_order_number, pur.FO_NO),
      fo_rate: rawPurFoRate,
      fo_qty: rawPurFoQty,
      fo_order_value: rawPurFoOrderVal,
      lorry_vehicle_no: extractFirstString(pur.lorry_vehicle_no || pur.truck_no || parsedArray.truck_no || parsedArray.lorry_vehicle_no || ''),
      cn_lr_no: extractFirstString(pur.cn_lr_no || pur.lr_no || parsedArray.lr_no || parsedArray.cn_lr_no || ''),
      description: extractFirstString(pur.description || pur.item_name || parsedArray.item_name || parsedArray.description || ''),
      our_bill_no: pur.our_bill_no || pur.present_our_invoice || pur.our_invoice_number || parsedArray.our_invoice_number || '',
      present_our_invoice: pur.present_our_invoice || pur.our_bill_no || pur.our_invoice_number || parsedArray.our_invoice_number || '',
      tax_critaria: pur.tax_critaria || pur.tax_criteria || '',
      tax_critaria_name: pur.tax_critaria_name || pur.tax_criteria_name || '',
      project: pur.project || '',
      project_code: pur.project_code || '',
      deparment: pur.deparment || pur.department || '',
      deperment_code: pur.deperment_code || pur.department_code || '',
      validated: String(pur.validated || parsedArray.validated || '').toLowerCase() === 'true',
      validation_timestamp: pur.validation_timestamp || parsedArray.validation_timestamp || '',
      upload_date: pur.upload_date || parsedArray.upload_date || ''
    };
  });

  // Item Details has no upload_date column, so invoices would never fall inside a
  // date-wise export. Inherit it from the matching purchase (latest upload wins).
  const purchaseUploadByNo = new Map();
  state.purchases.forEach(p => {
    const key = String(p.party_inv_no || '').trim().toLowerCase();
    if (key && p.upload_date) purchaseUploadByNo.set(key, p.upload_date);
  });
  state.invoices.forEach(inv => {
    if (!inv.upload_date) {
      const d = purchaseUploadByNo.get(String(inv.invoice_number || '').trim().toLowerCase());
      if (d) inv.upload_date = d;
    }
  });

  mergeUploadedPdfsFromRecords();

  // Restore manually-validated flags & local overrides from local cache (survives server refresh)
  try {
    const cachedInvoices = JSON.parse(localStorage.getItem('db_invoices') || '[]');
    const cachedPurchases = JSON.parse(localStorage.getItem('db_purchases') || '[]');
    cachedInvoices.forEach(cached => {
      if (cached.validated) {
        const match = state.invoices.find(i => i.invoice_number === cached.invoice_number);
        if (match) match.validated = true;
      }
    });
    cachedPurchases.forEach(cached => {
      if (cached.validated) {
        const match = state.purchases.find(p => p.party_inv_no === cached.party_inv_no);
        if (match) match.validated = true;
      }
    });
  } catch (e) {}

  applyLocalOverrides();
}

// Rebuild the sheet's array JSON from the record's preferred (top-level) values.
// Only invoice-level fields are updated; line_items are preserved as-is.
function rebuildArrayFromRecord(record) {
  if (!record || !record._rawArray) return record ? record._rawArray : '';
  try {
    const base = JSON.parse(record._rawArray);
    const fieldMap = {
      bill_freight_val: 'bill_freight_val',
      net_payable: 'net_payable',
      total_invoice_value: 'total_invoice_value',
      st_charges: 'st_charges',
      cn_lr_no: 'cn_lr_no',
      lorry_vehicle_no: 'lorry_vehicle_no',
      buyer_name: 'buyer_name',
      transporter_name: 'transporter_name',
      transporter_gstin: 'transporter_gstin',
      to_place_name: 'to_place_name',
      item_name: 'item_name',
      party_name: 'party_name',
      party_reg_addr: 'party_reg_addr',
      our_reg_addr: 'our_reg_addr',
      cgst: 'cgst_amount',
      sgst: 'sgst_amount',
      igst: 'igst_amount',
      sac_code: 'sac_code',
      series: 'series',
      div_code: 'div_code',
      fo_no: 'fo_no',
      expense_acc_name: 'expense_acc_name',
      sub_acc_name: 'sub_acc_name',
      service_acc_name: 'service_acc_name'
    };
    let changed = false;
    Object.entries(fieldMap).forEach(([recKey, arrKey]) => {
      const val = record[recKey];
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        if (String(base[arrKey] ?? '') !== String(val)) {
          base[arrKey] = val;
          changed = true;
        }
      }
    });
    if (!changed) return record._rawArray;
    return JSON.stringify(base);
  } catch (e) {
    return record._rawArray;
  }
}

// Write the corrected array JSON back to the sheet for stale records (once per session).
let selfHealQueue = [];
let selfHealStartTimer = null;
let selfHealProcessTimer = null;

// Deferred background repair: runs after the UI renders, one write at a time.
function scheduleSelfHeal() {
  if (selfHealStartTimer) return;
  selfHealStartTimer = setTimeout(() => {
    selfHealStartTimer = null;
    selfHealArrays();
  }, 1200);
}

// Build the list of records needing an array repair (only unrepaired ones).
function selfHealArrays() {
  const repaired = getRepairedKeys();
  const candidates = [
    ...state.invoices.map(inv => ({ type: 'invoice', key: inv.party_inv_no || inv.invoice_number, record: inv })),
    ...state.purchases.map(pur => ({ type: 'purchase', key: pur.party_inv_no, record: pur }))
  ];
  selfHealQueue = [];
  candidates.forEach(({ type, key, record }) => {
    if (!key || repaired.has(`${type}:${key}`)) return;
    const rebuilt = rebuildArrayFromRecord(record);
    if (rebuilt && rebuilt !== record._rawArray) {
      selfHealQueue.push({ type, key, record, rebuilt });
    }
  });
  if (selfHealQueue.length === 0) return;
  console.log(`[Repair] ${selfHealQueue.length} records queued for background array repair.`);
  processSelfHealQueue();
}

// Rate-limited: one Google Sheets write every ~300ms to avoid flooding the server.
function processSelfHealQueue() {
  if (selfHealProcessTimer) return;
  if (selfHealQueue.length === 0) {
    selfHealProcessTimer = null;
    return;
  }
  selfHealProcessTimer = setTimeout(() => {
    selfHealProcessTimer = null;
    const item = selfHealQueue.shift();
    const repaired = getRepairedKeys();
    if (!repaired.has(`${item.type}:${item.key}`)) {
      repaired.add(`${item.type}:${item.key}`);
      saveRepairedKeys(repaired);
      item.record._rawArray = item.rebuilt;
      sendSheetUpdate(item.type, item.key, { array: item.rebuilt }, null, { silent: true });
      console.log(`[Repair] ${item.type} ${item.key}`);
    }
    processSelfHealQueue();
  }, 300);
}

// Manual full repair (used by the "Repair Arrays" button).
function repairAllArrays() {
  try { localStorage.removeItem('db_synced_array_keys'); } catch (e) {}
  selfHealArrays();
  showToast('Array repair started in background...', 'warning');
}

async function syncWithAPI(interactive = true) {
  if (interactive) showToast('Fetching data from server...', 'warning');
  await fetchAndRefresh(interactive);
  if (interactive) showToast('Data synchronized successfully!', 'success');
}

// ==========================================================================
// RENDERERS & ANALYTICS CALCULATORS
// ==========================================================================
function renderAllViews() {
  applyRolePermissions();
  updateSettingsStats();

  // Populate filter dropdowns once the dataset is available (avoids resetting active user filters)
  const partySelect = document.getElementById('inv-filter-party');
  if (partySelect && partySelect.options.length <= 1) populateSelectorsOptions();

  renderDashboard();

  // Render only the active tab's ledger lazily. This avoids rebuilding every table
  // (3000+ rows) on each sync; other tabs render when the user switches to them.
  switch (state.activeTab) {
    case 'invoices': renderInvoicesLedger(); break;
    case 'purchases': renderPurchasesLedger(); break;
    case 'reconciliation': renderReconciliation(); break;
    case 'uploads': renderUploadCenter(); break;
    case 'audit-logs': renderAuditLogsView(); break;
    default: break;
  }

  refreshIcons();
}

function formatToDDMMYYYY(dateStr) {
  if (!dateStr) return '';
  const str = String(dateStr).trim();
  if (str === '' || str.toLowerCase() === 'undefined' || str.toLowerCase() === 'null') return '';
  
  const matchYYYYMMDD = str.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (matchYYYYMMDD) {
    return `${matchYYYYMMDD[3]}-${matchYYYYMMDD[2]}-${matchYYYYMMDD[1]}`;
  }
  const matchYMD = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (matchYMD) {
    return `${matchYMD[3]}-${matchYMD[2]}-${matchYMD[1]}`;
  }
  const matchDMY = str.match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (matchDMY) {
    return str;
  }
  const matchDMYSlashes = str.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (matchDMYSlashes) {
    return `${matchDMYSlashes[1]}-${matchDMYSlashes[2]}-${matchDMYSlashes[3]}`;
  }
  const matchYMDSlashes = str.match(/^(\d{4})\/(\d{2})\/(\d{2})$/);
  if (matchYMDSlashes) {
    return `${matchYMDSlashes[3]}-${matchYMDSlashes[2]}-${matchYMDSlashes[1]}`;
  }

  try {
    const d = new Date(str);
    if (!isNaN(d.getTime())) {
      const dd = String(d.getDate()).padStart(2, '0');
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const yyyy = d.getFullYear();
      return `${dd}-${mm}-${yyyy}`;
    }
  } catch (e) {}
  
  return str;
}

function renderUploadCenter() {
  const listEl = document.getElementById('uploaded-pdfs-list');
  const previewEl = document.getElementById('uploaded-pdf-preview');

  if (!listEl || !previewEl) return;

  const pdfs = state.uploadedPdfs || [];

  if (pdfs.length === 0) {
    listEl.innerHTML = '<div class="text-center text-muted py-4">No PDFs uploaded yet.</div>';
    previewEl.innerHTML = '<div class="text-center text-muted py-4">Select a PDF to preview it here.</div>';
    return;
  }

  // Group PDFs by upload date
  const groups = {};
  pdfs.forEach(pdf => {
    const rawDate = pdf.upload_date || '';
    const dateKey = rawDate ? formatToDDMMYYYY(rawDate) : 'No Upload Date';
    if (!groups[dateKey]) {
      groups[dateKey] = [];
    }
    groups[dateKey].push(pdf);
  });

  // Sort groups: most recent dates first, 'No Upload Date' at the bottom
  const sortedDates = Object.keys(groups).sort((a, b) => {
    if (a === 'No Upload Date') return 1;
    if (b === 'No Upload Date') return -1;
    
    // Parse DD-MM-YYYY to timestamp for sorting comparison
    const getTimestamp = (dStr) => {
      const parts = dStr.split('-');
      if (parts.length === 3) {
        return new Date(`${parts[2]}-${parts[1]}-${parts[0]}`).getTime();
      }
      return 0;
    };
    return getTimestamp(b) - getTimestamp(a);
  });

  listEl.innerHTML = '';

  sortedDates.forEach(dateKey => {
    const groupPdfs = groups[dateKey];
    const groupClass = 'pdf-group-' + dateKey.replace(/[^a-zA-Z0-9]/g, '_');
    
    // Create Date Separation Header
    const headerEl = document.createElement('div');
    headerEl.className = 'pdf-date-group-header';
    headerEl.setAttribute('data-target-group', groupClass);
    headerEl.style.cursor = 'pointer';
    
    if (dateKey === 'No Upload Date') {
      headerEl.style = "margin-top: 16px; margin-bottom: 8px; padding: 6px 12px; background: rgba(255, 255, 255, 0.05); border-left: 3px solid var(--text-muted); border-radius: 4px; display: flex; justify-content: space-between; align-items: center; font-weight: 700; font-size: 0.8rem; color: var(--text-muted); cursor: pointer;";
      headerEl.innerHTML = `
        <div style="display: flex; align-items: center; gap: 8px;">
          <span class="collapse-indicator" style="transition: transform 0.2s; display: inline-block; transform: rotate(0deg);"><i data-lucide="chevron-down" style="width: 14px; height: 14px; vertical-align: middle;"></i></span>
          <span><i data-lucide="help-circle" style="width: 14px; height: 14px; display: inline-block; vertical-align: middle; margin-right: 6px;"></i> Others (No Upload Date)</span>
        </div>
        <span class="badge badge-secondary" style="font-size: 0.65rem; padding: 2px 6px; background-color: var(--border-color); color: var(--text-muted);">${groupPdfs.length} file(s)</span>
      `;
    } else {
      headerEl.style = "margin-top: 16px; margin-bottom: 8px; padding: 6px 12px; background: rgba(162, 95, 255, 0.1); border-left: 3px solid var(--accent-purple); border-radius: 4px; display: flex; justify-content: space-between; align-items: center; font-weight: 700; font-size: 0.8rem; color: var(--text-main); cursor: pointer;";
      headerEl.innerHTML = `
        <div style="display: flex; align-items: center; gap: 8px;">
          <span class="collapse-indicator" style="transition: transform 0.2s; display: inline-block; transform: rotate(0deg);"><i data-lucide="chevron-down" style="width: 14px; height: 14px; vertical-align: middle; color: var(--accent-purple);"></i></span>
          <span><i data-lucide="calendar" style="width: 14px; height: 14px; display: inline-block; vertical-align: middle; margin-right: 6px; color: var(--accent-purple);"></i> ${dateKey}</span>
        </div>
        <span class="badge badge-purple" style="font-size: 0.65rem; padding: 2px 6px;">${groupPdfs.length} file(s)</span>
      `;
    }
    
    headerEl.addEventListener('click', () => {
      const target = headerEl.getAttribute('data-target-group');
      const isCollapsed = headerEl.classList.toggle('collapsed');
      const icon = headerEl.querySelector('.collapse-indicator');
      if (icon) {
        icon.style.transform = isCollapsed ? 'rotate(-90deg)' : 'rotate(0deg)';
      }
      document.querySelectorAll('.' + target).forEach(card => {
        card.style.display = isCollapsed ? 'none' : 'flex';
      });
    });
    
    listEl.appendChild(headerEl);

    // Create cards for each PDF in the group
    groupPdfs.forEach(pdf => {
      const uploadTime = new Date(pdf.uploadedAt || pdf.timestamp || Date.now()).getTime();
      const daysElapsed = Math.floor((Date.now() - uploadTime) / (1000 * 60 * 60 * 24));
      const daysRemaining = Math.max(0, 10 - daysElapsed);

      const card = document.createElement('div');
      card.className = 'uploaded-pdf-card ' + groupClass;
      card.style = "margin-bottom: 8px;";
      card.innerHTML = `
        <div class="uploaded-pdf-meta">
          <div class="uploaded-pdf-title" style="font-weight: 600;">${escapeHtml(pdf.title || pdf.filename || 'Uploaded PDF')}</div>
          <div class="uploaded-pdf-subtext">${escapeHtml(pdf.source || 'Attachment')} • ${escapeHtml(pdf.recordId || 'General')} • <span class="badge badge-purple" style="font-size: 0.675rem; padding: 2px 6px;">Expires in ${daysRemaining} day(s)</span></div>
        </div>
        <div class="uploaded-pdf-actions">
          <button class="btn btn-secondary btn-xs" data-action="preview" data-url="${escapeHtml(pdf.url)}" data-title="${escapeHtml(pdf.title || pdf.filename || 'Uploaded PDF')}">Preview</button>
          <a class="btn btn-primary btn-xs" href="${escapeHtml(pdf.url)}" target="_blank" rel="noopener noreferrer">Open</a>
        </div>
      `;
      listEl.appendChild(card);
    });
  });

  listEl.querySelectorAll('[data-action="preview"]').forEach(button => {
    button.addEventListener('click', () => {
      renderPdfPreview(button.dataset.url, button.dataset.title);
    });
  });

  // Auto preview first PDF
  const firstPdf = pdfs[0];
  if (firstPdf) {
    renderPdfPreview(firstPdf.url, firstPdf.title || firstPdf.filename || 'Uploaded PDF');
  }
}

function getEmbeddableDriveUrl(url) {
  if (!url) return '';
  if (url.includes('drive.google.com')) {
    let cleaned = url.split('?')[0];
    if (cleaned.endsWith('/view')) {
      cleaned = cleaned.substring(0, cleaned.length - 5) + '/preview';
    } else if (cleaned.includes('/view/')) {
      cleaned = cleaned.replace('/view/', '/preview/');
    } else if (!cleaned.endsWith('/preview')) {
      cleaned = cleaned.replace(/\/view$/, '') + '/preview';
    }
    return cleaned;
  }
  return url;
}

function renderPdfPreview(url, title) {
  const previewEl = document.getElementById('uploaded-pdf-preview');
  if (!previewEl) return;

  const embedUrl = getEmbeddableDriveUrl(url);

  previewEl.innerHTML = `
    <div class="uploaded-pdf-preview-header">
      <div>
        <strong>${escapeHtml(title || 'PDF Preview')}</strong>
        <div class="text-muted" style="font-size: 0.8rem;">Preview from Google Drive</div>
      </div>
      <a class="btn btn-secondary btn-xs" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">Open Full PDF</a>
    </div>
    <iframe class="uploaded-pdf-iframe" src="${escapeHtml(embedUrl)}" title="${escapeHtml(title || 'PDF Preview')}"></iframe>
  `;
}

function updateSettingsStats() {
  document.getElementById('settings-invoice-count').textContent = state.dashboardStats.invoiceCount || state.invoices.length;
  document.getElementById('settings-purchase-count').textContent = state.dashboardStats.purchaseCount || state.purchases.length;
  document.getElementById('settings-data-source').textContent = `Node.js Server (port ${SERVER_BASE_URL.split(':')[2] || (SERVER_BASE_URL.startsWith('https') ? '443' : '80')})`;
}

function renderDashboard() {
  // Aggregate stats
  const totalInvoiceVal = state.invoices.reduce((sum, inv) => sum + (inv.bill_freight_val || 0), 0);
  const totalPurchaseVal = state.purchases.reduce((sum, pur) => sum + (pur.net_payable || 0), 0);
  const totalRcmLiability = state.invoices.reduce((sum, inv) => sum + ((inv.bill_freight_val || 0) * (inv.RCM || 0)), 0);

  // Reconciliation statistics
  const reconData = calculateReconciliationData();
  const totalRecons = reconData.length;
  const matchedCount = reconData.filter(r => r.status === 'MATCH').length;
  const reconRate = totalRecons > 0 ? Math.round((matchedCount / totalRecons) * 100) : 0;

  // Update UI DOM Cards
  document.getElementById('kpi-total-invoice-amount').textContent = formatCurrency(totalInvoiceVal);
  document.getElementById('kpi-invoice-count').textContent = `${state.dashboardStats.invoiceCount || state.invoices.length} Shipments`;

  document.getElementById('kpi-total-purchase-amount').textContent = formatCurrency(totalPurchaseVal);
  document.getElementById('kpi-purchase-count').textContent = `${state.dashboardStats.purchaseCount || state.purchases.length} Purchase Postings`;

  document.getElementById('kpi-total-rcm').textContent = formatCurrency(totalRcmLiability);
  
  document.getElementById('kpi-reconciliation-rate').textContent = `${reconRate}%`;
  document.getElementById('kpi-reconciliation-status').textContent = `${matchedCount} of ${totalRecons} Reconciled`;
  
  // Set badge on sidebar menu
  const discrepanciesCount = reconData.filter(r => r.status === 'MISMATCH').length;
  const reconSidebarBadge = document.getElementById('discrepancy-count-badge');
  reconSidebarBadge.textContent = discrepanciesCount;
  if (discrepanciesCount > 0) {
    reconSidebarBadge.className = 'badge badge-warning';
    reconSidebarBadge.style.display = 'inline-flex';
  } else {
    reconSidebarBadge.style.display = 'none';
  }

  // Render recent discrepancies table
  const discBody = document.getElementById('dashboard-discrepancies-list');
  discBody.innerHTML = '';
  const mismatches = reconData.filter(r => r.status === 'MISMATCH').slice(0, 5);

  if (mismatches.length === 0) {
    discBody.innerHTML = `<tr><td colspan="6" class="text-center" style="color: var(--accent-green); padding: 24px;">All ledger logs perfectly matched! No warnings found.</td></tr>`;
  } else {
    mismatches.forEach(m => {
      const tr = document.createElement('tr');
      tr.className = 'clickable-row';
      tr.innerHTML = `
        <td><strong>${escapeHtml(m.invoice_number)}</strong></td>
        <td>${escapeHtml(m.party_name)}</td>
        <td>${formatCurrency(m.invoice_net)}</td>
        <td>${formatCurrency(m.purchase_net)}</td>
        <td><span class="text-warning">${escapeHtml(m.notes)}</span></td>
        <td><button class="btn btn-secondary btn-xs" data-invoice-no="${escapeHtml(m.invoice_number)}">Audit</button></td>
      `;
      // Click auditor detail modal
      tr.addEventListener('click', () => openDetailedRecordModal(m.invoice_number));
      discBody.appendChild(tr);
    });
  }

  // Draw Charts
  drawCharts(reconData);
}

// ----------------- CHARTS CREATOR -----------------
function drawCharts(reconData) {
  // Chart.js loads via a deferred CDN script; if it isn't available yet, retry shortly
  if (typeof Chart === 'undefined') {
    setTimeout(() => { if (typeof Chart !== 'undefined') drawCharts(reconData); }, 500);
    return;
  }

  // Dynamic styling based on theme
  const isLight = state.theme === 'light';
  const tickColor = isLight ? '#64748b' : '#8892b0';
  const gridColor = isLight ? '#e2e8f0' : '#212534';
  const cardBg = isLight ? '#ffffff' : '#151822';

  // Chart 1: Amount Comparison
  const compCtx = document.getElementById('amountComparisonChart').getContext('2d');
  if (amountChart) amountChart.destroy();
  
  // Take top 8 invoices by value
  const topInvoices = [...reconData]
    .sort((a, b) => Math.max(b.invoice_net, b.purchase_net) - Math.max(a.invoice_net, a.purchase_net))
    .slice(0, 8);

  const labels = topInvoices.map(t => t.invoice_number);
  const invoiceNetPayables = topInvoices.map(t => t.invoice_net);
  const purchaseNetPayables = topInvoices.map(t => t.purchase_net);

  amountChart = new Chart(compCtx, {
    type: 'bar',
    data: {
      labels: labels,
      datasets: [
        {
          label: 'Invoice Net Payable',
          data: invoiceNetPayables,
          backgroundColor: '#9d4edd',
          borderRadius: 4
        },
        {
          label: 'Purchase Net Payable',
          data: purchaseNetPayables,
          backgroundColor: '#00b4d8',
          borderRadius: 4
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { labels: { color: tickColor, font: { family: 'Plus Jakarta Sans' } } }
      },
      scales: {
        x: { ticks: { color: tickColor }, grid: { color: gridColor } },
        y: { ticks: { color: tickColor }, grid: { color: gridColor } }
      }
    }
  });

  // Chart 2: Freight Distribution by Party
  const freightCtx = document.getElementById('freightDistributionChart').getContext('2d');
  if (freightChart) freightChart.destroy();

  // Aggregate freight expenses by party
  const freightByParty = {};
  state.invoices.forEach(inv => {
    const party = inv.party_name || 'UNKNOWN';
    freightByParty[party] = (freightByParty[party] || 0) + (inv.bill_freight_val || 0);
  });

  const parties = Object.keys(freightByParty);
  const freightValues = Object.values(freightByParty);

  freightChart = new Chart(freightCtx, {
    type: 'doughnut',
    data: {
      labels: parties,
      datasets: [{
        data: freightValues,
        backgroundColor: ['#9d4edd', '#00b4d8', '#06d6a0', '#f77f00', '#ff4d6d'],
        borderWidth: 2,
        borderColor: cardBg
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { 
          position: 'right',
          labels: { color: tickColor, font: { family: 'Plus Jakarta Sans' } } 
        }
      }
    }
  });
}

// ----------------- RECONCILIATION ENGINE -----------------
function calculateReconciliationData() {
  const reconMap = {};

  // Group invoices
  state.invoices.forEach(inv => {
    const num = inv.invoice_number;
    if (!num) return;
    
    if (!reconMap[num]) {
      reconMap[num] = {
        invoice_number: num,
        party_name: inv.party_name,
        invoice_net: 0,
        invoice_total: 0,
        purchase_net: 0,
        invoice_rcm: 0,
        purchase_rcm: 0,
        invoice_tds: 0,
        purchase_tds: 0,
        invoice_freight: 0,
        purchase_freight: 0,
        status: 'ORPHAN_INV',
        notes: 'Missing purchase record match'
      };
    }
    reconMap[num].invoice_net += inv.bill_freight_val || 0;
    reconMap[num].invoice_total = Math.max(reconMap[num].invoice_total || 0, inv.total_invoice_value || 0);
    reconMap[num].invoice_rcm = inv.RCM || 0; // standard value
    reconMap[num].invoice_freight += inv.bill_freight_val || 0;
  });

  // Group purchases
  state.purchases.forEach(pur => {
    const num = pur.party_inv_no;
    if (!num) return;

    if (!reconMap[num]) {
      reconMap[num] = {
        invoice_number: num,
        party_name: pur.party_name,
        invoice_net: 0,
        invoice_total: 0,
        purchase_net: 0,
        invoice_rcm: 0,
        purchase_rcm: 0,
        invoice_tds: 0,
        purchase_tds: 0,
        invoice_freight: 0,
        purchase_freight: 0,
        status: 'ORPHAN_PUR',
        notes: 'Missing invoice shipment match'
      };
    }
    reconMap[num].purchase_net += pur.net_payable || 0;
    reconMap[num].purchase_rcm = pur.rcm || 0;
    reconMap[num].purchase_tds = pur.tds_percent || 0;
    reconMap[num].purchase_freight += pur.bill_freight_val || 0;
  });

  // Evaluate matches
  return Object.values(reconMap).map(item => {
    if (item.status === 'ORPHAN_INV' || item.status === 'ORPHAN_PUR') {
      return item;
    }

    const netDiff = Math.abs(item.invoice_net - item.purchase_net);
    const rcmMismatch = item.invoice_rcm !== item.purchase_rcm;
    const freightMismatch = Math.abs(item.invoice_freight - item.purchase_freight) > 1;

    let mismatchNotes = [];
    if (netDiff > 1) mismatchNotes.push(`Net payable diff: ₹${netDiff.toFixed(2)}`);
    if (rcmMismatch) mismatchNotes.push(`RCM mismatch (${Math.round(item.invoice_rcm*100)}% vs ${Math.round(item.purchase_rcm*100)}%)`);
    if (freightMismatch) mismatchNotes.push(`Freight diff: ₹${Math.abs(item.invoice_freight - item.purchase_freight).toFixed(2)}`);

    if (mismatchNotes.length > 0) {
      item.status = 'MISMATCH';
      item.notes = mismatchNotes.join('; ');
    } else {
      item.status = 'MATCH';
      item.notes = 'Fully Reconciled';
    }

    return item;
  });
}

function extractPdfUrl(obj) {
  if (!obj) return '';
  const keys = ['pdf_url', 'pdfurl', 'pdfUrl', 'PDF_URL', 'pdf url', 'PDF URL', 'url'];
  for (const k of keys) {
    let val = obj[k];
    if (val && typeof val === 'string' && val.trim() !== '') {
      let cleaned = val.trim();
      // Extract URL from markdown format [url](url) or similar
      const mdMatch = cleaned.match(/\[.*?\]\((.*?)\)/);
      if (mdMatch) {
        cleaned = mdMatch[1].trim();
      }
      return cleaned;
    }
  }
  return '';
}

function getRecordPdfUrl(invNo) {
  if (!invNo) return '';
  const rawClean = String(invNo).trim();
  const normNo = rawClean.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();

  const isValidUrl = (url) => url && (url.includes('/file/d/') || url.includes('drive.google.com') || url.startsWith('http') || url.startsWith('blob'));

  // 1. Search invoices by exact or sanitized invoice_number / our_bill_no
  const inv = [...state.invoices].reverse().find(i => {
    const iNo = String(i.invoice_number || '').trim();
    const bNo = String(i.our_bill_no || '').trim();
    return (iNo && iNo === rawClean) || (bNo && bNo === rawClean) ||
           (normNo && iNo && iNo.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() === normNo) ||
           (normNo && bNo && bNo.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() === normNo);
  });
  if (inv) {
    const url = extractPdfUrl(inv);
    if (isValidUrl(url)) return url;
  }
  
  // 2. Search purchases by exact or sanitized party_inv_no / present_our_invoice
  const pur = [...state.purchases].reverse().find(p => {
    const pNo = String(p.party_inv_no || '').trim();
    const oNo = String(p.present_our_invoice || '').trim();
    return (pNo && pNo === rawClean) || (oNo && oNo === rawClean) ||
           (normNo && pNo && pNo.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() === normNo) ||
           (normNo && oNo && oNo.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() === normNo);
  });
  if (pur) {
    const url = extractPdfUrl(pur);
    if (isValidUrl(url)) return url;
  }

  // 3. Cross-lookup fallback: if we matched inv but it had no pdf, search if any purchase matching this inv has pdf_url
  if (inv) {
    const matchedPur = [...state.purchases].reverse().find(p => {
      const pNo = String(p.party_inv_no || '').trim();
      const oNo = String(p.present_our_invoice || '').trim();
      return pNo === String(inv.invoice_number).trim() || oNo === String(inv.our_bill_no).trim();
    });
    if (matchedPur) {
      const url = extractPdfUrl(matchedPur);
      if (isValidUrl(url)) return url;
    }
  }

  // 4. Cross-lookup fallback: if we matched pur but it had no pdf, search if any invoice matching this pur has pdf_url
  if (pur) {
    const matchedInv = [...state.invoices].reverse().find(i => {
      const iNo = String(i.invoice_number || '').trim();
      const bNo = String(i.our_bill_no || '').trim();
      return iNo === String(pur.party_inv_no).trim() || bNo === String(pur.present_our_invoice).trim();
    });
    if (matchedInv) {
      const url = extractPdfUrl(matchedInv);
      if (isValidUrl(url)) return url;
    }
  }

  // 5. Search uploadedPdfs state array
  const pdfEntry = state.uploadedPdfs.find(pdf => {
    const rId = String(pdf.recordId || '').trim();
    const title = String(pdf.title || pdf.filename || '').trim();
    return (rId && rId === rawClean) || (title && title.includes(rawClean)) ||
           (normNo && rId && rId.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() === normNo) ||
           (normNo && title && title.replace(/[^a-zA-Z0-9]/g, '').toLowerCase().includes(normNo));
  });
  if (pdfEntry && pdfEntry.url) return pdfEntry.url;

  return '';
}

function getGoogleDriveEmbedUrl(url) {
  if (!url) return '';
  const fileIdMatch = url.match(/\/file\/d\/([^\/]+)/i) || url.match(/[?&]id=([^&]+)/i);
  if (fileIdMatch && fileIdMatch[1]) {
    return `https://drive.google.com/file/d/${fileIdMatch[1]}/preview`;
  }
  return url;
}

function openRecordPdf(invNo) {
  const url = getRecordPdfUrl(invNo);
  if (url) {
    window.open(url, '_blank');
  } else {
    showToast(`No PDF drive link stored in the sheet for record: ${invNo}`, 'warning');
  }
}

function openFloatingPdfPanel(invNo) {
  const recordKey = String(invNo || '').trim();
  const rawUrl = getRecordPdfUrl(recordKey);

  let panel = document.getElementById('floating-pdf-panel');
  if (!panel) {
    panel = document.createElement('div');
    panel.id = 'floating-pdf-panel';
    panel.style.cssText = 'position: fixed; top: 80px; right: 20px; width: 420px; height: 560px; z-index: 99999; background: var(--bg-darker, #16161e); border: 1px solid rgba(255,255,255,0.15); border-radius: 12px; box-shadow: 0 12px 40px rgba(0,0,0,0.5); display: flex; flex-direction: column; overflow: hidden;';
    document.body.appendChild(panel);

    const header = document.createElement('div');
    header.id = 'floating-pdf-header';
    panel.appendChild(header);

    const body = document.createElement('div');
    body.id = 'floating-pdf-body';
    body.style.cssText = 'flex: 1; position: relative; overflow: auto; background: #fff;';
    panel.appendChild(body);

    // Drag logic
    let isDragging = false, startX = 0, startY = 0, startLeft = 0, startTop = 0;
    header.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return;
      isDragging = true;
      const rect = panel.getBoundingClientRect();
      startX = e.clientX; startY = e.clientY;
      startLeft = rect.left; startTop = rect.top;
      e.preventDefault();
    });
    document.addEventListener('mousemove', (e) => {
      if (!isDragging) return;
      panel.style.left = (startLeft + (e.clientX - startX)) + 'px';
      panel.style.top = (startTop + (e.clientY - startY)) + 'px';
      panel.style.right = 'auto';
    });
    document.addEventListener('mouseup', () => { isDragging = false; });

    // Resize handle
    const resizeHandle = document.createElement('div');
    resizeHandle.style.cssText = 'position: absolute; bottom: 0; right: 0; width: 20px; height: 20px; cursor: nwse-resize; z-index: 5;';
    resizeHandle.innerHTML = '<i data-lucide="move-diagonal" style="width:14px;height:14px;color:#888;"></i>';
    panel.appendChild(resizeHandle);
    let isResizing = false, rStartX = 0, rStartY = 0, rStartW = 0, rStartH = 0;
    resizeHandle.addEventListener('mousedown', (e) => {
      isResizing = true;
      rStartX = e.clientX; rStartY = e.clientY;
      rStartW = panel.offsetWidth; rStartH = panel.offsetHeight;
      e.preventDefault();
    });
    document.addEventListener('mousemove', (e) => {
      if (!isResizing) return;
      panel.style.width = Math.max(280, rStartW + (e.clientX - rStartX)) + 'px';
      panel.style.height = Math.max(240, rStartH + (e.clientY - rStartY)) + 'px';
    });
    document.addEventListener('mouseup', () => { isResizing = false; });
  }

  // Header
  const header = document.getElementById('floating-pdf-header');
  header.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;padding:8px 12px;border-bottom:1px solid rgba(255,255,255,0.12);cursor:move;">
      <strong style="font-size:0.85rem;color:var(--text-main,#eee);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">PDF: ${escapeHtml(recordKey)}</strong>
      <div style="display:flex;gap:6px;cursor:default;">
        <button id="floating-pdf-open-tab" class="btn btn-secondary btn-xs" title="Open in new tab"><i data-lucide="external-link" style="width:12px;height:12px;"></i></button>
        <button id="floating-pdf-unlink" class="btn btn-danger btn-xs" title="Unlink PDF"><i data-lucide="trash-2" style="width:12px;height:12px;"></i></button>
        <button id="floating-pdf-close" class="btn btn-secondary btn-xs" title="Close"><i data-lucide="x" style="width:12px;height:12px;"></i></button>
      </div>
    </div>
  `;

  const body = document.getElementById('floating-pdf-body');
  const openTabBtn = document.getElementById('floating-pdf-open-tab');
  const unlinkBtn = document.getElementById('floating-pdf-unlink');
  const closeBtn = document.getElementById('floating-pdf-close');

  closeBtn.addEventListener('click', () => { panel.style.display = 'none'; });
  openTabBtn.addEventListener('click', () => {
    if (rawUrl) window.open(rawUrl, '_blank');
  });
  unlinkBtn.addEventListener('click', () => {
    if (confirm(`Unlink PDF for ${recordKey}? (Does not delete from Google Drive)`)) {
      state.invoices = state.invoices.map(inv => {
        if (String(inv.invoice_number).trim() === recordKey) inv.pdf_url = '';
        return inv;
      });
      state.purchases = state.purchases.map(pur => {
        if (String(pur.party_inv_no).trim() === recordKey) pur.pdf_url = '';
        return pur;
      });
      saveToLocalStorage();
      renderAllViews();
      showToast("PDF unlinked from record.", "success");
      openFloatingPdfPanel(recordKey);
    }
  });

  // Render PDF or upload dropzone
  if (rawUrl && (rawUrl.includes('drive.google.com') || rawUrl.includes('docs.google.com') || rawUrl.startsWith('http') || rawUrl.startsWith('blob'))) {
    const embedUrl = getGoogleDriveEmbedUrl(rawUrl);
    body.innerHTML = `
      <div style="position:absolute;top:6px;right:6px;z-index:10;background:rgba(0,0,0,0.75);padding:4px 10px;border-radius:6px;backdrop-filter:blur(4px);">
        <a href="${escapeHtml(rawUrl)}" target="_blank" style="color:#fff;font-size:0.75rem;text-decoration:none;font-weight:600;display:inline-flex;align-items:center;gap:4px;"><i data-lucide="external-link" style="width:12px;height:12px;"></i> Open Direct Link</a>
      </div>
      <iframe src="${escapeHtml(embedUrl)}" style="width:100%;height:100%;border:none;display:block;" allow="autoplay; encrypted-media; fullscreen"></iframe>
    `;
  } else {
    body.innerHTML = `
      <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;height:100%;padding:24px;text-align:center;color:#555;">
        <i data-lucide="upload-cloud" style="width:48px;height:48px;color:#8b5cf6;margin-bottom:12px;"></i>
        <h3 style="color:#222;font-size:1rem;margin-bottom:6px;font-weight:700;">No PDF for ${escapeHtml(recordKey)}</h3>
        <p style="font-size:0.8rem;margin-bottom:16px;">Upload the original PDF to view it here.</p>
        <input type="file" id="floating-pdf-input" accept="application/pdf" style="display:none;">
        <button class="btn btn-primary btn-sm" id="floating-pdf-select-btn" style="background:#8b5cf6;color:#fff;border:none;padding:6px 14px;border-radius:8px;font-size:0.85rem;cursor:pointer;"><i data-lucide="file-up" style="width:14px;height:14px;vertical-align:middle;"></i> Select PDF</button>
      </div>
    `;
    document.getElementById('floating-pdf-select-btn').addEventListener('click', () => {
      document.getElementById('floating-pdf-input').click();
    });
    document.getElementById('floating-pdf-input').addEventListener('change', (e) => {
      if (e.target.files.length > 0) {
        uploadPdfForRecord(e.target.files[0], recordKey, () => {
          openFloatingPdfPanel(recordKey);
        });
      }
    });
  }

  panel.style.display = 'flex';
  if (typeof lucide !== 'undefined' && lucide.createIcons) lucide.createIcons();
}

function closeFloatingPdfPanel() {
  const panel = document.getElementById('floating-pdf-panel');
  if (panel) panel.style.display = 'none';
}

function uploadPdfForRecord(file, invoiceNumber, onDone) {
  if (!file.name.toLowerCase().endsWith('.pdf')) {
    showToast('Only PDF files are accepted.', 'error');
    return;
  }
  if (file.size > 10 * 1024 * 1024) {
    showToast('File exceeds 10MB limit.', 'error');
    return;
  }

  const formData = new FormData();
  formData.append('file', file);
  formData.append('invoiceNumber', invoiceNumber);
  formData.append('billType', 'interlock');

  const xhr = new XMLHttpRequest();
  xhr.addEventListener('load', () => {
    try {
      const data = JSON.parse(xhr.responseText);
      if (data.success) {
        showToast(`${file.name} uploaded to Google Drive!`, 'success');
        const url = data.fileUrl || '';
        const uploadedEntry = {
          id: `floating-upload-${Date.now()}`,
          title: file.name,
          url: url,
          source: 'Floating PDF Panel',
          recordId: invoiceNumber,
          filename: file.name,
          uploadedAt: new Date().toISOString()
        };
        state.uploadedPdfs = [uploadedEntry, ...state.uploadedPdfs.filter(item => !(item.url === url && item.title === file.name))];
        state.invoices = state.invoices.map(inv => {
          if (String(inv.invoice_number).trim() === String(invoiceNumber).trim()) inv.pdf_url = url;
          return inv;
        });
        state.purchases = state.purchases.map(pur => {
          if (String(pur.party_inv_no).trim() === String(invoiceNumber).trim()) pur.pdf_url = url;
          return pur;
        });
        mergeUploadedPdfsFromRecords();
        saveToLocalStorage();

        // Persist the Drive link and upload date to the sheet for all users
        const todayYYYYMMDD = (() => {
          const d = new Date();
          const yyyy = d.getFullYear();
          const mm = String(d.getMonth() + 1).padStart(2, '0');
          const dd = String(d.getDate()).padStart(2, '0');
          return `${yyyy}${mm}${dd}`;
        })();

        const matchedInv = [...state.invoices].reverse().find(i => String(i.invoice_number).trim() === String(invoiceNumber).trim());
        const matchedPur = [...state.purchases].reverse().find(p => String(p.party_inv_no).trim() === String(invoiceNumber).trim());
        if (matchedInv) sendSheetUpdate('invoice', matchedInv.invoice_number, { pdf_url: url, upload_date: todayYYYYMMDD }, matchedInv);
        if (matchedPur) sendSheetUpdate('purchase', matchedPur.party_inv_no, { pdf_url: url, upload_date: todayYYYYMMDD }, matchedPur);

        renderAllViews();
        if (onDone) onDone();
      } else {
        showToast(`Upload failed: ${data.error || 'Unknown error'}`, 'error');
      }
    } catch {
      showToast(`Upload failed: ${xhr.responseText}`, 'error');
    }
  });
  xhr.addEventListener('error', () => {
    showToast('Upload failed — cannot reach server.', 'error');
  });
  xhr.open('POST', `${SERVER_BASE_URL}/upload`);
  xhr.send(formData);
}

// Expose globally on window for inline onclick handlers
window.openRecordPdf = openRecordPdf;

// Helper to resolve invoice value dynamically (Freight + ST + GST if non-RCM)
function getResolvedInvoiceValue(inv, pur, lineItemsList) {
  const freight = (lineItemsList && lineItemsList.length > 0) 
                  ? lineItemsList.reduce((sum, item) => sum + (Number(item.freight) || 0), 0)
                  : (Number(pur?.bill_freight_val) || Number(inv?.bill_freight_val) || 0);
  const st = Number(pur?.st_charges) || Number(inv?.st_charges) || 0;

  const cgst = Number(pur?.cgst) || Number(inv?.cgst) || 0;
  const sgst = Number(pur?.sgst) || Number(inv?.sgst) || 0;
  const igst = Number(pur?.igst) || Number(inv?.igst) || 0;
  const purGst = Number(pur?.total_gst_value) || 0;
  const totalGst = cgst + sgst + igst + purGst;

  const gstPercent = freight > 0 ? (totalGst / freight) : 0;

  const rcmVal = (pur && pur.rcm) || (inv && inv.RCM) || 0;
  const rcmStr = String(rcmVal);
  const isRcm = rcmVal > 0 || rcmStr.includes('5%') || (gstPercent > 0 && gstPercent <= 0.055) || totalGst <= 12;

  if (isRcm) {
    // Under RCM (5% GST or 0%), GST is paid directly by buyer, so Vendor Invoice Value = Freight + ST Charges
    const baseVal = freight + st;
    if (baseVal > 0) return baseVal;
    return Number(pur?.net_payable) || Number(inv?.net_payable) || Number(pur?.total_invoice_value) || Number(inv?.total_invoice_value) || 0;
  } else {
    // For Forward Charge GST (12% / 18%), Vendor Invoice Value includes full GST
    const baseVal = freight + st + totalGst;
    if (baseVal > 0) return baseVal;
    return Number(pur?.total_invoice_value) || Number(inv?.total_invoice_value) || Number(pur?.net_payable) || Number(inv?.net_payable) || 0;
  }
}
window.getResolvedInvoiceValue = getResolvedInvoiceValue;

async function handleReprocessPDF(pdfUrl, invoiceNumber, billType) {
  const btn = document.getElementById(billType === 'purchase' ? 'btn-reprocess-purchase-pdf' : 'btn-reprocess-invoice-pdf');
  if (!btn) return;
  
  const originalText = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `<i class="animate-spin" data-lucide="loader-2" style="width: 12px; height: 12px; display: inline-block;"></i> Reprocessing...`;
  if (typeof lucide !== 'undefined') lucide.createIcons();

  try {
    showToast("Duplicate copy triggers started. Processing PDF copy in background...", "info");
    const resp = await fetch(`${SERVER_BASE_URL}/api/reupload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ fileUrl: pdfUrl, invoiceNumber, billType })
    });
    
    if (!resp.ok) {
      const err = await resp.json();
      throw new Error(err.error || 'Server error during reprocess');
    }
    
    const data = await resp.json();
    if (data.success && data.fileUrl) {
      showToast("PDF duplicated & re-uploaded successfully! AI extraction started in background.", "success");
      
      // Update local state with the new copy URL
      if (billType === 'purchase') {
        state.purchases = state.purchases.map(p => {
          if (p.party_inv_no === invoiceNumber) p.pdf_url = data.fileUrl;
          return p;
        });
      } else {
        state.invoices = state.invoices.map(i => {
          if (i.invoice_number === invoiceNumber) i.pdf_url = data.fileUrl;
          return i;
        });
      }
      
      saveToLocalStorage();
      renderAllViews();
      
      // Send Sheet update writeback
      if (billType === 'purchase') {
        sendSheetUpdate('purchase', invoiceNumber, { pdf_url: data.fileUrl });
      } else {
        sendSheetUpdate('invoice', invoiceNumber, { pdf_url: data.fileUrl });
      }
      
      // Reload current modal after a slight delay to show updated PDF container URL
      setTimeout(() => {
        openDetailedRecordModal(invoiceNumber);
      }, 1000);
    } else {
      throw new Error("Invalid server response parameters");
    }
  } catch (e) {
    console.error("Reprocess error:", e);
    showToast(`Reprocess failed: ${e.message}`, "error");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = originalText;
      if (typeof lucide !== 'undefined') lucide.createIcons();
    }
  }
}
window.handleReprocessPDF = handleReprocessPDF;

async function reviewActiveBill() {
  const selectedId = state.selectedRecordId;
  
  if (!selectedId) {
    showToast("No bill selected to mark for review", "error");
    return;
  }

  const remark = prompt("Please enter a remark/reason for Dev Review (optional):");
  if (remark === null) {
    // User cancelled the prompt
    return;
  }

  let invoice = null;
  let purchase = null;
  let invoiceNumber = '';

  const cleanId = String(selectedId).trim().toLowerCase();

  if (typeof selectedId === 'string' && (selectedId.startsWith('inv-') || selectedId.startsWith('pur-'))) {
    if (selectedId.startsWith('inv-')) {
      invoice = state.invoices.find(i => i.id === selectedId) || null;
      if (invoice) {
        invoiceNumber = invoice.invoice_number;
        const cleanInvNo = String(invoiceNumber).trim().toLowerCase();
        purchase = [...state.purchases].reverse().find(p => String(p.party_inv_no).trim().toLowerCase() === cleanInvNo && p.bill_freight_val === invoice.bill_freight_val)
                || [...state.purchases].reverse().find(p => String(p.party_inv_no).trim().toLowerCase() === cleanInvNo) || null;
      }
    } else {
      purchase = state.purchases.find(p => p.id === selectedId) || null;
      if (purchase) {
        invoiceNumber = purchase.party_inv_no;
        const cleanPurNo = String(invoiceNumber).trim().toLowerCase();
        invoice = [...state.invoices].reverse().find(i => String(i.invoice_number).trim().toLowerCase() === cleanPurNo && i.bill_freight_val === purchase.bill_freight_val)
               || [...state.invoices].reverse().find(i => String(i.invoice_number).trim().toLowerCase() === cleanPurNo) || null;
      }
    }
  } else {
    invoiceNumber = selectedId;
    const cleanNo = String(invoiceNumber).trim().toLowerCase();
    invoice = [...state.invoices].reverse().find(i => String(i.invoice_number).trim().toLowerCase() === cleanNo) || null;
    purchase = [...state.purchases].reverse().find(p => String(p.party_inv_no).trim().toLowerCase() === cleanNo) || null;
  }

  let label = "Dev Review need";
  if (remark.trim() !== '') {
    label = `Dev Review need: ${remark.trim()}`;
  }

  // Update locally
  if (purchase) {
    let summary = purchase.ai_summary || '';
    // Strip any existing Dev Review need line (case insensitive)
    summary = summary.replace(/\n*Dev\s+Review\s+need[^\n]*/gi, '');
    const match = summary.match(/([\s\S]*?)(\n*={10,}\s*)$/);
    if (match) {
      summary = match[1].trim() + "\n\n" + label + "\n\n" + match[2].trim() + "\n";
    } else {
      summary = summary.trim() + "\n\n" + label + "\n";
    }
    purchase.ai_summary = summary;
    purchase._manually_edited = true;

    if (purchase._rawArray) {
      try {
        const arrObj = JSON.parse(purchase._rawArray);
        arrObj.ai_summary = summary;
        purchase._rawArray = JSON.stringify(arrObj);
      } catch (e) {}
    }
  }
  
  if (invoice) {
    let summary = invoice.ai_summary || '';
    summary = summary.replace(/\n*Dev\s+Review\s+need[^\n]*/gi, '');
    const match = summary.match(/([\s\S]*?)(\n*={10,}\s*)$/);
    if (match) {
      summary = match[1].trim() + "\n\n" + label + "\n\n" + match[2].trim() + "\n";
    } else {
      summary = summary.trim() + "\n\n" + label + "\n";
    }
    invoice.ai_summary = summary;
    invoice._manually_edited = true;

    if (invoice._rawArray) {
      try {
        const arrObj = JSON.parse(invoice._rawArray);
        arrObj.ai_summary = summary;
        invoice._rawArray = JSON.stringify(arrObj);
      } catch (e) {}
    }
  }

  saveLocalOverrides();
  saveToLocalStorage();
  renderAllViews();

  showToast(`✓ Bill ${invoiceNumber} marked for Dev Review!`, "success");

  // Push updates to Google Sheets & MySQL database
  if (purchase) {
    sendSheetUpdate('purchase', purchase.party_inv_no, { ai_summary: purchase.ai_summary }, purchase);
  }
  if (invoice) {
    sendSheetUpdate('invoice', invoice.invoice_number, { ai_summary: invoice.ai_summary }, invoice);
  }

  // Update modal header status badge to show Dev Review Need in yellow
  const statusBadge = document.getElementById('modal-badge-status');
  if (statusBadge) {
    statusBadge.textContent = 'Dev Review Need';
    statusBadge.className = 'badge badge-warning';
    statusBadge.style.backgroundColor = '#ffc107';
    statusBadge.style.color = '#000';
    statusBadge.style.border = 'none';
  }

  // Refresh details pane summary text
  const currentSummary = (purchase && purchase.ai_summary) || (invoice && invoice.ai_summary) || '';
  const summaryView = document.getElementById('modal-ai-summary-view');
  if (summaryView) {
    summaryView.innerHTML = renderRichAiSummary(currentSummary);
  }
  const editArea = document.querySelector('textarea[name="pur_ai_summary"]');
  if (editArea) {
    editArea.value = currentSummary;
  }
}
window.reviewActiveBill = reviewActiveBill;



// Generate Merged ERP Booking + Tagging Rows side-by-side
function generateMergedERPRows(invoiceNumber) {
  const invoiceNumberStr = String(invoiceNumber || '').trim();
  const inv = [...state.invoices].reverse().find(i => String(i.invoice_number) === invoiceNumberStr) || null;
  const pur = [...state.purchases].reverse().find(p => String(p.party_inv_no) === invoiceNumberStr) || null;

  if (!inv && !pur) return [];

  // Resolve ourInvoiceNo
  const ourInvoiceNo = (() => {
    if (inv && inv.our_bill_no && String(inv.our_bill_no).trim() !== '') {
      return String(inv.our_bill_no).trim();
    }
    if (pur && pur.our_bill_no && String(pur.our_bill_no).trim() !== '') {
      return String(pur.our_bill_no).trim();
    }
    if (pur && pur.present_our_invoice && String(pur.present_our_invoice).trim() !== '') {
      return String(pur.present_our_invoice).trim();
    }
    const lineItemOurNo = inv?.line_items?.map(li => li.our_invoice_number).find(v => v && String(v).trim() !== '');
    if (lineItemOurNo) return String(lineItemOurNo).trim();
    const aiSummaryText = (pur && pur.ai_summary) || (inv && inv.ai_summary) || '';
    if (aiSummaryText) {
      const match = aiSummaryText.match(/([A-Z0-9a-z-]+)\s+Validated/);
      if (match) return match[1];
      const matchLP = aiSummaryText.match(/(LP[A-Za-z0-9-]+)/);
      if (matchLP) return matchLP[1];
      const matchBS = aiSummaryText.match(/(BS[0-9]{5,})/i);
      if (matchBS) return matchBS[1];
    }
    return '-';
  })();

  // Aggregate line items
  let lineItems = [];
  const groupRecords = inv ? [inv] : (pur ? [pur] : []);
  groupRecords.forEach(r => {
    if (r.line_items && r.line_items.length > 0) {
      const itemsWithInvoiceNumber = r.line_items.map((item, liIdx) => ({
        ...item,
        fo_no: resolveLineItemFoNo(item, liIdx, r),
        our_invoice_number: item.our_invoice_number || r.our_bill_no || r.present_our_invoice || (ourInvoiceNo !== '-' ? ourInvoiceNo : '')
      }));
      lineItems = [...lineItems, ...itemsWithInvoiceNumber];
    } else {
      lineItems.push({
        date: r.lr_date || r.invoice_date || r.party_inv_date,
        our_invoice_number: r.our_bill_no || r.present_our_invoice || (ourInvoiceNo !== '-' ? ourInvoiceNo : ''),
        truck_no: r.lorry_vehicle_no,
        fo_no: r.fo_no,
        description: r.item_name || r.description,
        lr_no: r.cn_lr_no,
        freight: r.bill_freight_val
      });
    }
  });

  if (lineItems.length === 0 && pur) {
    lineItems.push({
      date: pur.party_inv_date,
      our_invoice_number: pur.present_our_invoice || pur.our_bill_no || (ourInvoiceNo !== '-' ? ourInvoiceNo : ''),
      truck_no: pur.lorry_vehicle_no || '-',
      fo_no: pur.fo_no || '-',
      description: pur.description || pur.expense_acc_name || '-',
      lr_no: pur.cn_lr_no || '-',
      freight: pur.bill_freight_val || 0
    });
  }

  // Deduplicate line items
  const seen = new Set();
  const dedupedLineItems = [...lineItems].reverse().filter(item => {
    const key = `${item.truck_no||''}|${item.lr_no||''}|${item.date||''}|${item.freight||0}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).reverse();

  // Create Tagging rows
  const taggingRowsData = dedupedLineItems.map((item) => {
    let itemFreight = Number(item.freight) || 0;
    const foRate = parseNumericValue((inv && inv.fo_rate) ?? (pur && pur.fo_rate) ?? 0);
    const foQty = parseNumericValue((inv && inv.fo_qty) ?? (pur && pur.fo_qty) ?? 1);
    const foOrderVal = parseNumericValue((inv && inv.fo_order_value) ?? (pur && pur.fo_order_value) ?? (foRate * foQty));

    if (foRate > 0 && foQty > 1 && itemFreight === foOrderVal) {
      itemFreight = foRate;
    }
    const st = Number((pur && pur.st_charges) || (inv && inv.st_charges) || item.st_charges || 0);

    return {
      "TNATURE": (inv && inv.tnature) || (pur && pur.tnature) || '-',
      "TRANSPORTER CODE / PARTY CODE": (pur && pur.party_code) || (inv && inv.party_code) || '-',
      "TRANSPORTER NAME": (pur && pur.party_name) || (inv && inv.party_name) || (inv && inv.transporter_name) || '-',
      "FO NO": item.fo_no || (inv && inv.fo_no) || (pur && pur.fo_no) || '-',
      "OUR INVOICE NUMBER": item.our_invoice_number || ourInvoiceNo || '-',
      "CN/LR NO": item.lr_no || (inv && inv.cn_lr_no) || (pur && pur.cn_lr_no) || '-',
      "CN/LR DATE": formatDateToDDMMYYYY(item.date || (inv && inv.lr_date) || (pur && pur.party_inv_date)),
      "PARTY INVOICE NUMBER(BILL NO)": (pur && pur.party_inv_no) || (inv && inv.party_inv_no) || '-',
      "PARTY INVOICE DATE (BILL DATE)": formatDateToDDMMYYYY((pur && pur.party_inv_date) || (inv && inv.invoice_date)),
      "LORRY NO OR VECHILE NO": item.truck_no || (inv && inv.lorry_vehicle_no) || (pur && pur.lorry_vehicle_no) || '-',
      "FREIGHT VALUE": itemFreight,
      "ST CHARGES": st,
      "Invoice Value (₹)": getResolvedInvoiceValue(inv, pur, [{ ...item, freight: itemFreight }])
    };
  });

  const ourInvoiceNoStr = String(ourInvoiceNo || (inv && inv.our_bill_no) || (pur && pur.present_our_invoice) || (pur && pur.our_bill_no) || '').trim();

  const matchedPurchasesObj = state.purchases.filter(p => {
    const pInvNo = String(p.party_inv_no || '').trim();
    const pOurBill = String(p.present_our_invoice || p.our_bill_no || '').trim();
    const matchByInvNo = invoiceNumberStr && pInvNo && pInvNo === invoiceNumberStr;
    const matchByOurBill = ourInvoiceNoStr && pOurBill && pOurBill === ourInvoiceNoStr;
    return matchByInvNo || matchByOurBill;
  });

  const isRcmTransaction = (() => {
    const rcmVal = (pur && pur.rcm) || (inv && inv.RCM) || 0;
    if (rcmVal > 0) return true;
    const totalGstValue = ((pur && pur.cgst) || 0) + ((pur && pur.sgst) || 0) + ((pur && pur.igst) || 0) + ((inv && inv.cgst) || 0) + ((inv && inv.sgst) || 0) + ((inv && inv.igst) || 0);
    const freight = (pur && pur.bill_freight_val) || (inv && inv.bill_freight_val) || 0;
    if (freight > 0) {
      const computedGstPercent = totalGstValue / freight;
      if (computedGstPercent > 0 && computedGstPercent <= 0.055) return true;
    }
    const aiSummaryText = (pur && pur.ai_summary) || (inv && inv.ai_summary) || '';
    if (aiSummaryText.toLowerCase().includes('rcm') || aiSummaryText.toLowerCase().includes('5%')) return true;
    return false;
  })();

  const calculatedFallback = (() => {
    let stateCode = String((pur && pur.stax_code_str) || (inv && inv.stax_code_str) || '').trim();
    if (!stateCode && inv && inv.transporter_gstin) {
      stateCode = String(inv.transporter_gstin).trim().substring(0, 2);
    }
    if (!stateCode) stateCode = '19'; 
    const isState19 = stateCode === '19';
    if (isRcmTransaction) return isState19 ? 'SG01' : 'IG01';
    return isState19 ? 'GST0' : 'GST1';
  })();

  const coalescedTaxCritaria = (pur && pur.tax_critaria)
                           || matchedPurchasesObj.map(p => p.tax_critaria).find(v => v && String(v).trim() !== '') 
                           || (inv && inv.tax_critaria) 
                           || calculatedFallback;

  const coalescedProject = (pur && pur.project)
                        || matchedPurchasesObj.map(p => p.project).find(v => v && String(v).trim() !== '')
                        || (inv && inv.project)
                        || "LCPP-POLYPARK01";

  const coalescedProjectCode = (pur && pur.project_code)
                            || matchedPurchasesObj.map(p => p.project_code).find(v => v && String(v).trim() !== '')
                            || (inv && inv.project_code)
                            || "PPU01";

  const coalescedDeparment = (pur && pur.deparment)
                          || matchedPurchasesObj.map(p => p.deparment).find(v => v && String(v).trim() !== '')
                          || (inv && inv.deparment)
                          || "LOGISTICS";

  const coalescedDepermentCode = (pur && pur.deperment_code)
                              || matchedPurchasesObj.map(p => p.deperment_code).find(v => v && String(v).trim() !== '')
                              || (inv && inv.deperment_code)
                              || "LOGSI";

  const bookingData = {
    "SERISE (MOVE)": (pur && pur.series) || (inv && inv.series) || '-',
    "SL NO": (pur && pur.party_slno) || (inv && inv.party_slno) || '-',
    "OUR SL NO": (pur && pur.our_slno) || (inv && inv.our_slno) || '-',
    "EXPENSE ACC": (pur && pur.expense_acc_name) || (inv && inv.expense_acc_name) || '-',
    "EXPENSE ACC CODE": (pur && pur.expense_acc_code) || (inv && inv.expense_acc_code) || '-',
    "SUB ACC": (pur && pur.sub_acc_name) || (inv && inv.sub_acc_name) || '-',
    "SUB ACC CODE": (pur && pur.sub_acc_code) || (inv && inv.sub_acc_code) || '-',
    "SERVICE CODE": (pur && pur.service_acc_code) || (inv && inv.service_acc_code) || '-',
    "SERVICE NAME": (pur && pur.service_acc_name) || (inv && inv.service_acc_name) || '-',
    "PROJECT": coalescedProject,
    "PROJECT CODE": coalescedProjectCode,
    "DEPERMENT": coalescedDeparment,
    "DEPERMENT CODE": coalescedDepermentCode,
    "SAC CODE": (pur && pur.sac_code) || (inv && inv.sac_code) || '-',
    "DIVITION": (pur && pur.div_code) || (inv && inv.div_code) || '-',
    "ADDON CODE": (pur && pur.addon_code_str) || (inv && inv.addon_code_str) || '-',
    "TAX CRITARIA": coalescedTaxCritaria,
    "GST PERCENTAGE": isRcmTransaction ? "5%" : "18%",
    "TDS PERCENTAGE": (pur && pur.tds_percent) ? `${(pur.tds_percent * 100).toFixed(1)}%` : '0%',
    "TOTAL NET PAYABLE": (pur && pur.net_payable) || (inv && inv.net_payable) || 0
  };

  // Merge booking and tagging row side by side
  if (taggingRowsData.length === 0) {
    return [ bookingData ];
  }

  return taggingRowsData.map(tagRow => {
    return {
      ...bookingData,
      ...tagRow
    };
  });
}
window.generateMergedERPRows = generateMergedERPRows;

// CSV Export utilities
function exportToCSV(records, filename = 'exported_data.csv') {
  if (!records || records.length === 0) {
    showToast('No records to export.', 'warning');
    return;
  }
  const headers = Object.keys(records[0]).filter(k => !k.startsWith('_') && k !== 'array' && k !== 'line_items');
  const csvRows = [];
  csvRows.push(headers.map(h => `"${String(h).replace(/"/g, '""')}"`).join(','));
  records.forEach(rec => {
    const values = headers.map(h => {
      let val = rec[h];
      if (val === null || val === undefined) val = '';
      return `"${String(val).replace(/"/g, '""')}"`;
    });
    csvRows.push(values.join(','));
  });
  const csvContent = "\ufeff" + csvRows.join('\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  showToast(`Downloaded ${filename} successfully.`, 'success');
}
window.exportToCSV = exportToCSV;

function updateSelectedExportButtonVisibility(type) {
  const checked = document.querySelectorAll(`.${type}-row-chk:checked`);
  const btn = document.getElementById(type === 'invoice' ? 'inv-export-selected-btn' : 'pur-export-selected-btn');
  if (btn) {
    btn.style.display = checked.length > 0 ? 'inline-block' : 'none';
    btn.innerHTML = `<i data-lucide="check-square" style="width: 12px; height: 12px; vertical-align: middle; margin-right: 4px;"></i> Export Selected (${checked.length})`;
  }
}
window.updateSelectedExportButtonVisibility = updateSelectedExportButtonVisibility;

// Timezone-proof date converter for comparison
function dateToYYYYMMDD(dateInput) {
  if (!dateInput) return 0;
  const str = String(dateInput).trim();
  if (str === '' || str.toLowerCase() === 'undefined' || str.toLowerCase() === 'null') return 0;

  // 1. If it's already YYYYMMDD
  const matchYYYYMMDD = str.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (matchYYYYMMDD) {
    return parseInt(str, 10);
  }

  // 2. If it is YYYY-MM-DD or YYYY-MM-DD ...
  const matchYMD = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (matchYMD) {
    return parseInt(`${matchYMD[1]}${matchYMD[2]}${matchYMD[3]}`, 10);
  }

  // 3. If it is DD-MM-YYYY or DD-MM-YYYY ...
  const matchDMY = str.match(/^(\d{2})-(\d{2})-(\d{4})/);
  if (matchDMY) {
    return parseInt(`${matchDMY[3]}${matchDMY[2]}${matchDMY[1]}`, 10);
  }

  // 4. If it has slashes (DD/MM/YYYY)
  const matchDMYSlashes = str.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (matchDMYSlashes) {
    return parseInt(`${matchDMYSlashes[3]}${matchDMYSlashes[2]}${matchDMYSlashes[1]}`, 10);
  }

  // 5. General JS Date parsing
  const d = new Date(str);
  if (!isNaN(d.getTime())) {
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return parseInt(`${yyyy}${mm}${dd}`, 10);
  }

  return 0;
}
window.dateToYYYYMMDD = dateToYYYYMMDD;

function isRecordRightBill(type, record) {
  let invoice = null;
  let purchase = null;

  if (type === 'invoice') {
    invoice = record;
    // Find matching purchase
    purchase = [...state.purchases].reverse().find(p => 
      String(p.party_inv_no).trim().toLowerCase() === String(invoice.invoice_number).trim().toLowerCase() && 
      p.bill_freight_val === invoice.bill_freight_val
    ) || [...state.purchases].reverse().find(p => 
      String(p.party_inv_no).trim().toLowerCase() === String(invoice.invoice_number).trim().toLowerCase()
    ) || null;
  } else {
    purchase = record;
    // Find matching invoice
    invoice = [...state.invoices].reverse().find(i => 
      String(i.invoice_number).trim().toLowerCase() === String(purchase.party_inv_no).trim().toLowerCase() && 
      i.bill_freight_val === purchase.bill_freight_val
    ) || [...state.invoices].reverse().find(i => 
      String(i.invoice_number).trim().toLowerCase() === String(purchase.party_inv_no).trim().toLowerCase()
    ) || null;
  }

  // 1. Check Dev Review Need (should skip if present in either invoice or purchase)
  const isDevReview = (purchase?.ai_summary?.toLowerCase().includes('dev review need')) || 
                      (invoice?.ai_summary?.toLowerCase().includes('dev review need'));
  if (isDevReview) return false;

  // 2. Check if manually validated (always counts as passed/right if not marked as Dev Review need)
  const isManuallyValidated = (invoice?.validated || purchase?.validated);
  if (isManuallyValidated) return true;

  // 3. Check for validation failures (skip if there are failures)
  const isWrong = purchase ? hasValidationFailures(purchase) : false;
  
  // 4. Check for missing critical tracking fields (skip if missing).
  // The purchase table (Invoice Details) has no FO column, so the FO can live on
  // either record or on the line items - only treat it as missing when none has it.
  const hasVal = v => v !== null && v !== undefined && String(v).trim() !== '' && String(v).trim() !== '-';
  const hasFo = [invoice, purchase].some(r => r && (
    hasVal(r.fo_no) ||
    (Array.isArray(r.fo_numbers) && r.fo_numbers.length > 0) ||
    (Array.isArray(r.line_items) && r.line_items.some(li => hasVal(li && li.fo_no)))
  ));
  const hasInvNo = hasVal(invoice?.invoice_number) || hasVal(purchase?.party_inv_no);
  const isFoOrInvMissing = !hasFo || !hasInvNo;

  if (isWrong || isFoOrInvMissing) {
    return false; // Skip if wrong or missing critical fields
  }

  return true; // Correct / right bill!
}

// Builds ERP rows for a set of records and downloads them. Exports each bill
// once (several DB rows can share one invoice number: one row per truck in
// Item Details, or re-uploads), optionally skips bills that are not "right",
// and tells the user how many were skipped and why.
function exportRecordsToCSV(type, records, filename, { onlyRightBills = true } = {}) {
  const seen = new Set();
  const mergedRows = [];
  let exported = 0;
  const skipped = [];
  records.forEach(rec => {
    const invNo = String(rec.invoice_number || rec.party_inv_no || '').trim();
    if (!invNo || seen.has(invNo.toLowerCase())) return;
    seen.add(invNo.toLowerCase());
    if (onlyRightBills && !isRecordRightBill(type, rec)) {
      skipped.push(invNo);
      return;
    }
    const rows = generateMergedERPRows(invNo);
    if (rows.length) {
      mergedRows.push(...rows);
      exported++;
    }
  });
  if (mergedRows.length === 0) {
    showToast(skipped.length
      ? `No exportable bills: ${skipped.length} skipped (failed validation / dev review / missing FO or invoice no).`
      : 'No records to export.', 'warning');
    return;
  }
  exportToCSV(mergedRows, filename);
  if (skipped.length) {
    console.warn(`Export ${filename}: skipped ${skipped.length} bill(s):`, skipped);
    showToast(`Exported ${exported} bill(s). Skipped ${skipped.length} not-OK bill(s) (failed validation / dev review / missing FO): ${skipped.slice(0, 5).join(', ')}${skipped.length > 5 ? '…' : ''}`, 'warning');
  }
}
window.exportRecordsToCSV = exportRecordsToCSV;

function exportRange(type, startDate, endDate) {
  const startInt = dateToYYYYMMDD(startDate);
  const endInt = dateToYYYYMMDD(endDate);
  
  if (startInt === 0 || endInt === 0) {
    showToast('Invalid dates selected.', 'error');
    return;
  }
  if (startInt > endInt) {
    showToast('Start date cannot be after end date.', 'error');
    return;
  }
  const pool = type === 'invoice' ? state.invoices : state.purchases;
  const matching = pool.filter(item => {
    const rawDate = item.upload_date || '';
    if (!rawDate) return false;
    // Use the same calendar day the table shows (local time), not the UTC day
    const itemInt = dateToYYYYMMDD(formatToDDMMYYYY(rawDate));
    return itemInt >= startInt && itemInt <= endInt;
  });
  if (matching.length === 0) {
    showToast('No records found within this range.', 'warning');
    return;
  }

  exportRecordsToCSV(type, matching, `${type}s_range_${startDate}_to_${endDate}.csv`);
}

function initExportAndSelection() {
  const selectAllInv = document.getElementById('select-all-invoices-chk');
  if (selectAllInv) {
    selectAllInv.addEventListener('change', () => {
      const chks = document.querySelectorAll('.invoice-row-chk');
      chks.forEach(chk => {
        chk.checked = selectAllInv.checked;
      });
      updateSelectedExportButtonVisibility('invoice');
    });
  }

  const selectAllPur = document.getElementById('select-all-purchases-chk');
  if (selectAllPur) {
    selectAllPur.addEventListener('change', () => {
      const chks = document.querySelectorAll('.purchase-row-chk');
      chks.forEach(chk => {
        chk.checked = selectAllPur.checked;
      });
      updateSelectedExportButtonVisibility('purchase');
    });
  }

  const invRangeBtn = document.getElementById('inv-export-range-btn');
  if (invRangeBtn) {
    invRangeBtn.addEventListener('click', () => {
      const startVal = document.getElementById('inv-export-start').value;
      const endVal = document.getElementById('inv-export-end').value;
      if (!startVal || !endVal) {
        showToast('Please select start and end dates first.', 'warning');
        return;
      }
      exportRange('invoice', startVal, endVal);
    });
  }

  const purRangeBtn = document.getElementById('pur-export-range-btn');
  if (purRangeBtn) {
    purRangeBtn.addEventListener('click', () => {
      const startVal = document.getElementById('pur-export-start').value;
      const endVal = document.getElementById('pur-export-end').value;
      if (!startVal || !endVal) {
        showToast('Please select start and end dates first.', 'warning');
        return;
      }
      exportRange('purchase', startVal, endVal);
    });
  }

  const invSelectedBtn = document.getElementById('inv-export-selected-btn');
  if (invSelectedBtn) {
    invSelectedBtn.addEventListener('click', () => {
      const checked = document.querySelectorAll('.invoice-row-chk:checked');
      const selectedIds = Array.from(checked).map(c => c.getAttribute('data-id'));
      const selectedRows = state.invoices.filter(i => selectedIds.includes(String(i.id)));
      
      exportRecordsToCSV('invoice', selectedRows, `selected_invoices.csv`, { onlyRightBills: false });
    });
  }

  const purSelectedBtn = document.getElementById('pur-export-selected-btn');
  if (purSelectedBtn) {
    purSelectedBtn.addEventListener('click', () => {
      const checked = document.querySelectorAll('.purchase-row-chk:checked');
      const selectedIds = Array.from(checked).map(c => c.getAttribute('data-id'));
      const selectedRows = state.purchases.filter(p => selectedIds.includes(String(p.id)));
      
      exportRecordsToCSV('purchase', selectedRows, `selected_purchases.csv`, { onlyRightBills: false });
    });
  }
}
window.initExportAndSelection = initExportAndSelection;

// ---------- Agent Webhook Notifications Polling ----------
let lastSeenNotificationId = localStorage.getItem('last_seen_notification_id');

function initAgentNotificationPolling() {
  const closeBtn = document.getElementById('agent-notification-close');
  if (closeBtn) {
    closeBtn.addEventListener('click', () => {
      const banner = document.getElementById('agent-notification-banner');
      if (banner) banner.style.display = 'none';
    });
  }

  // Initial poll
  pollAgentNotification();

  // Periodic poll every 4 seconds
  setInterval(pollAgentNotification, 4000);
}
window.initAgentNotificationPolling = initAgentNotificationPolling;

async function pollAgentNotification() {
  try {
    const resp = await safeFetch(`${SERVER_BASE_URL}/api/agent-notification?_=${Date.now()}`);
    if (!resp.ok) return;
    const data = await resp.json();
    if (data.success && data.notification) {
      const note = data.notification;
      
      // Ignore old notifications cached on the server to prevent popups on reload (30s limit)
      const ageMs = Date.now() - (note.timestamp || 0);
      if (ageMs > 30000) {
        return;
      }

      if (note.id !== lastSeenNotificationId) {
        lastSeenNotificationId = note.id;
        localStorage.setItem('last_seen_notification_id', note.id);
        showAgentNotificationToggle(note.type, note.message, note.id);
        // A bill finished processing: the server sends this only after the bill is in the
        // database, so pull the fresh data now and the ledgers update without a reload.
        if (note.type === 'success' || note.type === 'warning') refreshAfterBillProcessed(note);
      }
    }
  } catch (e) {
    console.warn('Failed to poll agent notification:', e);
  }
}

// Silent background refresh after a processed bill (coalesces bursts of notifications)
let billRefreshTimer = null;
function refreshAfterBillProcessed(note) {
  if (billRefreshTimer) clearTimeout(billRefreshTimer);
  billRefreshTimer = setTimeout(async () => {
    billRefreshTimer = null;
    await fetchAndRefresh(false);
    if (note.type === 'success') {
      showToast(note.bill ? `Bill ${note.bill} added to the Purchase Ledger` : 'New bill added to the Purchase Ledger', 'success');
    }
  }, 500);
}

function showAgentNotificationToggle(type, message, id) {
  const banner = document.getElementById('agent-notification-banner');
  const msgEl = document.getElementById('agent-notification-message');
  const iconContainer = document.getElementById('agent-notification-icon-container');
  
  if (!banner || !msgEl || !iconContainer) return;
  
  msgEl.textContent = message;
  
  // Set style and icon based on type
  if (type === 'error') {
    banner.style.backgroundColor = 'rgba(255, 77, 109, 0.1)';
    banner.style.border = '1px solid #ff4d6d';
    banner.style.color = '#ff4d6d';
    iconContainer.innerHTML = '<i data-lucide="alert-triangle" style="width: 20px; height: 20px;"></i>';
  } else {
    banner.style.backgroundColor = 'rgba(46, 213, 115, 0.1)';
    banner.style.border = '1px solid #2ed573';
    banner.style.color = '#2ed573';
    iconContainer.innerHTML = '<i data-lucide="check-circle" style="width: 20px; height: 20px;"></i>';
  }
  
  banner.style.display = 'flex';
  
  if (typeof lucide !== 'undefined') {
    lucide.createIcons({
      attrs: { class: 'lucide' },
      nameAttr: 'data-lucide'
    });
  }

  // Auto-dismiss/hide the banner after 30 seconds (30000ms)
  setTimeout(() => {
    if (msgEl.textContent === message && banner.style.display === 'flex') {
      banner.style.display = 'none';
    }
  }, 30000);
}
window.showAgentNotificationToggle = showAgentNotificationToggle;

// ----------------- LEDGERS RENDERERS -----------------
const sortByUploadDate = (arr) => {
  return [...arr].sort((a, b) => {
    const timeA = parseDateForSort(a.upload_date);
    const timeB = parseDateForSort(b.upload_date);
    
    if (timeA === 0 && timeB !== 0) return 1;
    if (timeA !== 0 && timeB === 0) return -1;
    if (timeA === 0 && timeB === 0) return 0;
    
    return timeB - timeA;
  });
};

function parseDateForSort(dateStr) {
  if (!dateStr) return 0;
  const str = String(dateStr).trim();
  if (str === '' || str.toLowerCase() === 'undefined' || str.toLowerCase() === 'null') return 0;
  
  const matchYYYYMMDD = str.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (matchYYYYMMDD) {
    return new Date(`${matchYYYYMMDD[1]}-${matchYYYYMMDD[2]}-${matchYYYYMMDD[3]}`).getTime();
  }
  const matchYMD = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (matchYMD) {
    return new Date(`${matchYMD[1]}-${matchYMD[2]}-${matchYMD[3]}`).getTime();
  }
  const matchDMY = str.match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (matchDMY) {
    return new Date(`${matchDMY[3]}-${matchDMY[2]}-${matchDMY[1]}`).getTime();
  }
  const matchDMYSlashes = str.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (matchDMYSlashes) {
    return new Date(`${matchDMYSlashes[3]}-${matchDMYSlashes[2]}-${matchDMYSlashes[1]}`).getTime();
  }
  
  const d = new Date(str);
  return isNaN(d.getTime()) ? 0 : d.getTime();
}

// ==========================================================================
// LAZY TABLE RENDERING
// Renders the first 100 rows instantly, then streams the next 100 each time
// the user scrolls near the bottom. Keeps the DOM small and the UI snappy
// even with thousands of records.
// ==========================================================================
const LAZY_CHUNK_SIZE = 100;
const lazyLoaders = {}; // one active loader per table key

function lazyRenderRows(tbody, items, appendRow, key, colSpan) {
  // A re-render (filter/search/sync) replaces any previous loader for this table
  if (lazyLoaders[key]) {
    lazyLoaders[key].disconnect();
    delete lazyLoaders[key];
  }

  let index = 0;
  const renderChunk = () => {
    const end = Math.min(index + LAZY_CHUNK_SIZE, items.length);
    for (; index < end; index++) appendRow(items[index]);
  };

  // First chunk renders immediately
  renderChunk();
  if (index >= items.length) return;

  // Sentinel row: rendering continues when it scrolls into view
  const sentinel = document.createElement('tr');
  sentinel.className = 'lazy-load-sentinel';
  const updateSentinelLabel = () => {
    sentinel.innerHTML = `<td colspan="${colSpan}" style="text-align:center; padding:14px; color:var(--text-muted); font-size:0.8rem;"><span class="lazy-inline-spinner"></span> Scroll to load more&hellip; (${items.length - index} remaining)</td>`;
  };
  updateSentinelLabel();
  tbody.appendChild(sentinel);

  const observer = new IntersectionObserver((entries) => {
    if (!entries.some(e => e.isIntersecting)) return;
    sentinel.remove();
    renderChunk();
    refreshIcons();
    if (index < items.length) {
      updateSentinelLabel();
      tbody.appendChild(sentinel); // move sentinel back to the bottom
    } else {
      observer.disconnect();
      delete lazyLoaders[key];
    }
  }, { rootMargin: '400px 0px' });

  observer.observe(sentinel);
  lazyLoaders[key] = observer;
}

// Debounce helper: delays a handler until the user stops typing
function debounce(fn, waitMs = 200) {
  let t = null;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), waitMs);
  };
}

// Search text normaliser: case- and whitespace-insensitive, so a pasted " RTI/1881/26-27"
// or "RTI / 1881 / 26-27" still finds RTI/1881/26-27.
const searchNorm = (v) => String(v ?? '').toLowerCase().replace(/\s+/g, '');
const matchesQuery = (q, ...fields) => !q || fields.some(f => searchNorm(f).includes(q));

// Nothing matched locally: the bill may have been processed after this page loaded.
// Pull fresh data once per search text; the ledgers re-render when it arrives.
let lastServerSearch = '';
function searchServerFallback(q) {
  if (!q || q.length < 3 || q === lastServerSearch) return;
  lastServerSearch = q;
  fetchAndRefresh(false);
}

function renderInvoicesLedger() {
  const body = document.getElementById('invoices-table-body');
  body.innerHTML = '';

  const query = searchNorm(document.getElementById('inv-filter-search').value);
  const party = document.getElementById('inv-filter-party').value;
  const vehicle = document.getElementById('inv-filter-vehicle').value;
  const division = document.getElementById('inv-filter-division').value;

  const filtered = state.invoices.filter(inv => {
    const matchesSearch = matchesQuery(query, inv.invoice_number, inv.party_name, inv.lorry_vehicle_no, inv.our_bill_no);
    const matchesParty = !party || inv.party_name === party;
    const matchesVehicle = !vehicle || inv.lorry_vehicle_no === vehicle;
    const matchesDivision = !division || inv.div_code === division;
    
    return matchesSearch && matchesParty && matchesVehicle && matchesDivision;
  });

  document.getElementById('invoice-results-count').textContent = `Showing ${filtered.length} of ${state.invoices.length} invoices`;

  if (filtered.length === 0) {
    body.innerHTML = `<tr><td colspan="9" class="text-center text-muted">No invoices match selected search criteria.</td></tr>`;
    searchServerFallback(query);
    return;
  }

  // Pre-index purchases by invoice number for O(1) per-row matching (avoids O(n*m) scans on every render)
  const purchasesByInvNo = new Map();
  state.purchases.forEach(p => {
    const key = String(p.party_inv_no || '').trim();
    if (!key) return;
    let list = purchasesByInvNo.get(key);
    if (!list) { list = []; purchasesByInvNo.set(key, list); }
    list.push(p);
  });

  // Reset Select All Checkbox
  const selectAllInv = document.getElementById('select-all-invoices-chk');
  if (selectAllInv) selectAllInv.checked = false;
  updateSelectedExportButtonVisibility('invoice');

  let lastDate = null;
  const sortedFiltered = sortByUploadDate(filtered);

  const appendRow = (inv) => {
    const rawDate = inv.upload_date || '';
    const currentDate = rawDate ? formatToDDMMYYYY(rawDate) : 'No Upload Date';
    const groupClass = 'date-group-' + currentDate.replace(/[^a-zA-Z0-9]/g, '_');

    if (currentDate !== lastDate) {
      lastDate = currentDate;
      const dividerTr = document.createElement('tr');
      dividerTr.className = 'table-date-divider-row';
      dividerTr.style = "background: rgba(162, 95, 255, 0.08) !important; cursor: pointer;";
      dividerTr.setAttribute('data-target-group', groupClass);
      
      if (currentDate === 'No Upload Date') {
        dividerTr.innerHTML = `
          <td colspan="16" style="padding: 10px 16px; font-weight: 700; font-size: 0.8rem; color: var(--text-muted); text-align: left; background-color: rgba(255, 255, 255, 0.02); border-left: 4px solid var(--text-muted);">
            <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%;">
              <div style="display: flex; align-items: center; gap: 8px;">
                <span class="collapse-indicator" style="transition: transform 0.2s; display: inline-block; transform: rotate(0deg);"><i data-lucide="chevron-down" style="width: 14px; height: 14px; vertical-align: middle;"></i></span>
                <i data-lucide="help-circle" style="width: 14px; height: 14px; display: inline-block; vertical-align: middle;"></i>
                <span>Other Records (No Upload Date)</span>
              </div>
              <button class="btn btn-secondary btn-xs export-date-btn" data-date="No Upload Date" style="padding: 2px 8px; font-size: 0.7rem; border-radius: 4px; border: 1px solid var(--border-color); cursor: pointer; color: var(--text-main);"><i data-lucide="download" style="width: 10px; height: 10px; display: inline-block; vertical-align: middle; margin-right: 4px;"></i> Export Others</button>
            </div>
          </td>
        `;
      } else {
        dividerTr.innerHTML = `
          <td colspan="16" style="padding: 10px 16px; font-weight: 700; font-size: 0.8rem; color: var(--accent-purple); text-align: left; background-color: rgba(162, 95, 255, 0.05); border-left: 4px solid var(--accent-purple);">
            <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%;">
              <div style="display: flex; align-items: center; gap: 8px;">
                <span class="collapse-indicator" style="transition: transform 0.2s; display: inline-block; transform: rotate(0deg);"><i data-lucide="chevron-down" style="width: 14px; height: 14px; vertical-align: middle; color: var(--accent-purple);"></i></span>
                <i data-lucide="calendar" style="width: 14px; height: 14px; display: inline-block; vertical-align: middle; color: var(--accent-purple);"></i>
                <span>Uploaded Date: ${currentDate}</span>
              </div>
              <button class="btn btn-primary btn-xs export-date-btn" data-date="${currentDate}" style="padding: 2px 8px; font-size: 0.7rem; border-radius: 4px; background-color: var(--accent-purple); border: none; cursor: pointer; color: white;"><i data-lucide="download" style="width: 10px; height: 10px; display: inline-block; vertical-align: middle; margin-right: 4px;"></i> Export Day</button>
            </div>
          </td>
        `;
      }
      
      dividerTr.addEventListener('click', () => {
        const target = dividerTr.getAttribute('data-target-group');
        const isCollapsed = dividerTr.classList.toggle('collapsed');
        const icon = dividerTr.querySelector('.collapse-indicator');
        if (icon) {
          icon.style.transform = isCollapsed ? 'rotate(-90deg)' : 'rotate(0deg)';
        }
        document.querySelectorAll('.' + target).forEach(row => {
          row.style.display = isCollapsed ? 'none' : '';
        });
      });

      const exportBtn = dividerTr.querySelector('.export-date-btn');
      if (exportBtn) {
        exportBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const targetDate = exportBtn.getAttribute('data-date');
          const dateRows = filtered.filter(item => {
            const rawDate = item.upload_date || '';
            return (rawDate ? formatToDDMMYYYY(rawDate) : 'No Upload Date') === targetDate;
          });

          exportRecordsToCSV('invoice', dateRows, `invoices_${targetDate}.csv`);
        });
      }
      
      body.appendChild(dividerTr);
    }

    const tr = document.createElement('tr');
    tr.className = 'clickable-row ' + groupClass;    
    // Check if matching purchase record has validation failures or missing FO/Invoice number
    const purList = purchasesByInvNo.get(String(inv.invoice_number || '').trim()) || [];
    const matchingPur = purList.find(p => p.bill_freight_val === inv.bill_freight_val) || null;
    const isWrong = matchingPur ? hasValidationFailures(matchingPur) : false;
    const isFoOrInvMissing = (!inv.fo_no || inv.fo_no === '-') || (!inv.invoice_number || inv.invoice_number === '-');
    const isRowAlert = !((matchingPur && matchingPur.validated) || inv.validated) && (isWrong || isFoOrInvMissing);
    const isDevReview = (matchingPur?.ai_summary?.toLowerCase().includes('dev review need')) || 
                        (inv.ai_summary?.toLowerCase().includes('dev review need'));

    const alertMsg = "⚠️ Action Required: Please Re-upload Document\nThe FO Number or Invoice Number could not be tracked or detected from this document. Please re-upload a clearer copy of the document because the FO Number is required for AI tracking.";

    if (isDevReview) {
      tr.style.backgroundColor = 'rgba(255, 193, 7, 0.08)';
      tr.style.borderLeft = '4px solid #ffc107';
      tr.title = "Dev Review Need";
    } else if (isRowAlert) {
      tr.style.backgroundColor = 'var(--accent-red-glow)';
      tr.style.borderLeft = '4px solid var(--accent-red)';
      tr.title = alertMsg;
    }

    const alertIcon = isDevReview ?
      `<span style="margin-left: 6px; color: #ffc107; vertical-align: middle;" title="Dev Review Need"><i data-lucide="help-circle" style="width: 14px; height: 14px; display: inline-block;"></i></span>` :
      (isRowAlert ? `<span style="margin-left: 6px; color: var(--accent-red); vertical-align: middle;" title="${escapeHtml(alertMsg)}"><i data-lucide="alert-triangle" style="width: 14px; height: 14px; display: inline-block;"></i></span>` : '');

    const pdfActionHtml = `<button type="button" class="btn btn-secondary btn-xs open-pdf-btn" onclick="event.stopPropagation(); window.openRecordPdf('${escapeHtml(inv.invoice_number)}');" style="color: var(--accent-red); border-color: rgba(255, 77, 109, 0.4); font-weight: 600; cursor: pointer;" title="View PDF bill"><i data-lucide="file-text" style="width: 12px; height: 12px; display: inline-block; vertical-align: middle; pointer-events: none;"></i> View PDF</button>`;

    const pdfIconHtml = `<span class="open-pdf-icon" onclick="event.stopPropagation(); window.openRecordPdf('${escapeHtml(inv.invoice_number)}');" title="View PDF bill" style="margin-left: 6px; color: var(--accent-red); vertical-align: middle; cursor: pointer;"><i data-lucide="file-text" style="width: 14px; height: 14px; display: inline-block; pointer-events: none;"></i></span>`;

    tr.innerHTML = `
      <td onclick="event.stopPropagation();" style="text-align: center;"><input type="checkbox" class="invoice-row-chk" data-id="${inv.id}" style="cursor: pointer;"></td>
      <td class="editable-cell" data-id="${inv.id}" data-field="invoice_number" data-type="invoice" title="Double click to edit inline">
        <strong>${escapeHtml(inv.invoice_number)}</strong>
        ${alertIcon}
        ${pdfIconHtml}
      </td>
      <td class="editable-cell" data-id="${inv.id}" data-field="invoice_date" data-type="invoice" title="Double click to edit inline">${formatDateToDDMMYYYY(inv.invoice_date)}</td>
      <td class="editable-cell" data-id="${inv.id}" data-field="party_name" data-type="invoice" title="Double click to edit inline">${escapeHtml(inv.party_name)}</td>
      <td class="editable-cell" data-id="${inv.id}" data-field="lorry_vehicle_no" data-type="invoice" title="Double click to edit inline">${escapeHtml(inv.lorry_vehicle_no || '-')}</td>
      <td class="editable-cell" data-id="${inv.id}" data-field="buyer_name" data-type="invoice" title="Double click to edit inline">${escapeHtml(inv.buyer_name || '-')}</td>
      <td class="editable-cell text-right" data-id="${inv.id}" data-field="bill_freight_val" data-type="invoice" title="Double click to edit inline">${formatCurrency(inv.bill_freight_val)}</td>
      <td class="editable-cell text-right" data-id="${inv.id}" data-field="net_payable" data-type="invoice" title="Double click to edit inline">${formatCurrency(inv.net_payable)}</td>
      <td class="editable-cell" data-id="${inv.id}" data-field="RCM" data-type="invoice" title="Double click to edit inline">${Math.round(inv.RCM * 100)}%</td>
      <td class="editable-cell" data-id="${inv.id}" data-field="series" data-type="invoice" title="Double click to edit inline"><span class="badge badge-purple">${escapeHtml(inv.series || 'INWARD')}</span></td>
      <td class="editable-cell" data-id="${inv.id}" data-field="div_code" data-type="invoice" title="Double click to edit inline">${escapeHtml(inv.div_code || '-')}</td>
      <td class="editable-cell text-right" data-id="${inv.id}" data-field="cgst" data-type="invoice" title="Double click to edit inline">${formatCurrency(inv.cgst || 0)}</td>
      <td class="editable-cell text-right" data-id="${inv.id}" data-field="sgst" data-type="invoice" title="Double click to edit inline">${formatCurrency(inv.sgst || 0)}</td>
      <td class="editable-cell text-right" data-id="${inv.id}" data-field="igst" data-type="invoice" title="Double click to edit inline">${formatCurrency(inv.igst || 0)}</td>
      <td class="editable-cell" data-id="${inv.id}" data-field="stax_code_str" data-type="invoice" title="Double click to edit inline">${escapeHtml(inv.stax_code_str || '-')}</td>
      <td>
        <button class="btn btn-secondary btn-xs view-details-btn">View Details</button>
        ${pdfActionHtml}
        <button class="btn btn-danger btn-xs delete-invoice-btn" data-invoice-no="${escapeHtml(inv.invoice_number)}" title="Delete invoice"><i data-lucide="trash-2"></i></button>
      </td>
    `;
    
    // Edit Modal Click
    tr.addEventListener('click', (e) => {
      if (e.target.classList.contains('delete-invoice-btn') || e.target.closest('.delete-invoice-btn')) return;
      if (e.target.classList.contains('open-pdf-btn') || e.target.closest('.open-pdf-btn')) return;
      if (e.target.tagName === 'A' || e.target.closest('a')) return;
      if (e.target.tagName === 'INPUT') return;
      openDetailedRecordModal(inv.id);
    });

    const openPdfBtn = tr.querySelector('.open-pdf-btn');
    if (openPdfBtn) {
      openPdfBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openRecordPdf(inv.invoice_number);
      });
    }

    const openPdfIcon = tr.querySelector('.open-pdf-icon');
    if (openPdfIcon) {
      openPdfIcon.addEventListener('click', (e) => {
        e.stopPropagation();
        openRecordPdf(inv.invoice_number);
      });
    }

    // Delete button
    const delBtn = tr.querySelector('.delete-invoice-btn');
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteInvoiceRecord(inv);
    });

    // Add inline double-click listener to cells with class 'editable-cell'
    tr.querySelectorAll('.editable-cell').forEach(cell => {
      cell.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        makeCellEditable(cell);
      });
    });

    const rowChk = tr.querySelector('.invoice-row-chk');
    if (rowChk) {
      rowChk.addEventListener('change', () => {
        updateSelectedExportButtonVisibility('invoice');
      });
    }

    body.appendChild(tr);
  };

  lazyRenderRows(body, sortedFiltered, appendRow, 'invoices', 16);
}

function renderPurchasesLedger() {
  const body = document.getElementById('purchases-table-body');
  body.innerHTML = '';

  const query = searchNorm(document.getElementById('pur-filter-search').value);
  const party = document.getElementById('pur-filter-party').value;
  const expense = document.getElementById('pur-filter-expense').value;
  const division = document.getElementById('pur-filter-division').value;

  const filtered = state.purchases.filter(pur => {
    const matchesSearch = matchesQuery(query, pur.party_inv_no, pur.party_name, pur.expense_acc_name, pur.present_our_invoice);
    const matchesParty = !party || pur.party_name === party;
    const matchesExpense = !expense || pur.expense_acc_name === expense;
    const matchesDivision = !division || pur.div_code === division;
    
    return matchesSearch && matchesParty && matchesExpense && matchesDivision;
  });

  // NOT FOUND bills (not in the ERP) are listed alongside, marked; they are never exported
  const notFoundShown = (expense || division) ? [] : (state.notFoundBills || []).filter(b =>
    matchesQuery(query, b.party_inv_no, b.party_name, b.file_name, ...(b.missing_ids || [])) &&
    (!party || b.party_name === party));

  document.getElementById('purchase-results-count').textContent = `Showing ${filtered.length} of ${state.purchases.length} purchases` +
    (notFoundShown.length ? ` + ${notFoundShown.length} not found in ERP` : '');

  if (filtered.length === 0 && notFoundShown.length === 0) {
    body.innerHTML = `<tr><td colspan="15" class="text-center text-muted">No purchases match selected search criteria.</td></tr>`;
    searchServerFallback(query);
  }

  // Reset Select All Checkbox
  const selectAllPur = document.getElementById('select-all-purchases-chk');
  if (selectAllPur) selectAllPur.checked = false;
  updateSelectedExportButtonVisibility('purchase');

  let lastDate = null;
  const sortedFiltered = sortByUploadDate([...filtered, ...notFoundShown]);

  const appendRow = (pur) => {
    const rawDate = pur.upload_date || '';
    const currentDate = rawDate ? formatToDDMMYYYY(rawDate) : 'No Upload Date';
    const groupClass = 'date-group-' + currentDate.replace(/[^a-zA-Z0-9]/g, '_');

    if (currentDate !== lastDate) {
      lastDate = currentDate;
      const dividerTr = document.createElement('tr');
      dividerTr.className = 'table-date-divider-row';
      dividerTr.style = "background: rgba(162, 95, 255, 0.08) !important; cursor: pointer;";
      dividerTr.setAttribute('data-target-group', groupClass);
      
      if (currentDate === 'No Upload Date') {
        dividerTr.innerHTML = `
          <td colspan="16" style="padding: 10px 16px; font-weight: 700; font-size: 0.8rem; color: var(--text-muted); text-align: left; background-color: rgba(255, 255, 255, 0.02); border-left: 4px solid var(--text-muted);">
            <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%;">
              <div style="display: flex; align-items: center; gap: 8px;">
                <span class="collapse-indicator" style="transition: transform 0.2s; display: inline-block; transform: rotate(0deg);"><i data-lucide="chevron-down" style="width: 14px; height: 14px; vertical-align: middle;"></i></span>
                <i data-lucide="help-circle" style="width: 14px; height: 14px; display: inline-block; vertical-align: middle;"></i>
                <span>Other Records (No Upload Date)</span>
              </div>
              <button class="btn btn-secondary btn-xs export-date-btn" data-date="No Upload Date" style="padding: 2px 8px; font-size: 0.7rem; border-radius: 4px; border: 1px solid var(--border-color); cursor: pointer; color: var(--text-main);"><i data-lucide="download" style="width: 10px; height: 10px; display: inline-block; vertical-align: middle; margin-right: 4px;"></i> Export Others</button>
            </div>
          </td>
        `;
      } else {
        dividerTr.innerHTML = `
          <td colspan="16" style="padding: 10px 16px; font-weight: 700; font-size: 0.8rem; color: var(--accent-purple); text-align: left; background-color: rgba(162, 95, 255, 0.05); border-left: 4px solid var(--accent-purple);">
            <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%;">
              <div style="display: flex; align-items: center; gap: 8px;">
                <span class="collapse-indicator" style="transition: transform 0.2s; display: inline-block; transform: rotate(0deg);"><i data-lucide="chevron-down" style="width: 14px; height: 14px; vertical-align: middle; color: var(--accent-purple);"></i></span>
                <i data-lucide="calendar" style="width: 14px; height: 14px; display: inline-block; vertical-align: middle; color: var(--accent-purple);"></i>
                <span>Uploaded Date: ${currentDate}</span>
              </div>
              <button class="btn btn-primary btn-xs export-date-btn" data-date="${currentDate}" style="padding: 2px 8px; font-size: 0.7rem; border-radius: 4px; background-color: var(--accent-purple); border: none; cursor: pointer; color: white;"><i data-lucide="download" style="width: 10px; height: 10px; display: inline-block; vertical-align: middle; margin-right: 4px;"></i> Export Day</button>
            </div>
          </td>
        `;
      }
      
      dividerTr.addEventListener('click', () => {
        const target = dividerTr.getAttribute('data-target-group');
        const isCollapsed = dividerTr.classList.toggle('collapsed');
        const icon = dividerTr.querySelector('.collapse-indicator');
        if (icon) {
          icon.style.transform = isCollapsed ? 'rotate(-90deg)' : 'rotate(0deg)';
        }
        document.querySelectorAll('.' + target).forEach(row => {
          row.style.display = isCollapsed ? 'none' : '';
        });
      });

      const exportBtn = dividerTr.querySelector('.export-date-btn');
      if (exportBtn) {
        exportBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const targetDate = exportBtn.getAttribute('data-date');
          const dateRows = filtered.filter(item => {
            const rawDate = item.upload_date || '';
            return (rawDate ? formatToDDMMYYYY(rawDate) : 'No Upload Date') === targetDate;
          });

          exportRecordsToCSV('purchase', dateRows, `purchases_${targetDate}.csv`);
        });
      }
      
      body.appendChild(dividerTr);
    }

    if (pur._notFound) {
      body.appendChild(buildNotFoundRow(pur, groupClass));
      return;
    }

    const tr = document.createElement('tr');
    const isWrong = hasValidationFailures(pur);
    const isDevReview = pur.ai_summary?.toLowerCase().includes('dev review need');
    tr.className = 'clickable-row ' + groupClass;
    if (isDevReview) {
      tr.style.backgroundColor = 'rgba(255, 193, 7, 0.08)';
      tr.style.borderLeft = '4px solid #ffc107';
      tr.title = "Dev Review Need";
    } else if (isWrong && !(pur.validated)) {
      tr.style.backgroundColor = 'var(--accent-red-glow)';
      tr.style.borderLeft = '4px solid var(--accent-red)';
    }
    const pdfActionHtml = `<button type="button" class="btn btn-secondary btn-xs open-pdf-btn" onclick="event.stopPropagation(); window.openRecordPdf('${escapeHtml(pur.party_inv_no)}');" style="color: var(--accent-red); border-color: rgba(255, 77, 109, 0.4); font-weight: 600; cursor: pointer;" title="View PDF bill"><i data-lucide="file-text" style="width: 12px; height: 12px; display: inline-block; vertical-align: middle; pointer-events: none;"></i> View PDF</button>`;

    const pdfIconHtml = `<span class="open-pdf-icon" onclick="event.stopPropagation(); window.openRecordPdf('${escapeHtml(pur.party_inv_no)}');" title="View PDF bill" style="margin-left: 6px; color: var(--accent-red); vertical-align: middle; cursor: pointer;"><i data-lucide="file-text" style="width: 14px; height: 14px; display: inline-block; pointer-events: none;"></i></span>`;

    tr.innerHTML = `
      <td onclick="event.stopPropagation();" style="text-align: center;"><input type="checkbox" class="purchase-row-chk" data-id="${pur.id}" style="cursor: pointer;"></td>
      <td class="editable-cell" data-id="${pur.id}" data-field="party_inv_no" data-type="purchase" title="Double click to edit inline">
        <strong>${escapeHtml(pur.party_inv_no)}</strong>
        ${pdfIconHtml}
      </td>
      <td class="editable-cell" data-id="${pur.id}" data-field="party_inv_date" data-type="purchase" title="Double click to edit inline">${formatDateToDDMMYYYY(pur.party_inv_date)}</td>
      <td class="editable-cell" data-id="${pur.id}" data-field="party_name" data-type="purchase" title="Double click to edit inline">${escapeHtml(pur.party_name)}</td>
      <td class="editable-cell" data-id="${pur.id}" data-field="expense_acc_name" data-type="purchase" title="Double click to edit inline">${escapeHtml(pur.expense_acc_name || '-')}</td>
      <td class="editable-cell" data-id="${pur.id}" data-field="expense_acc_code" data-type="purchase" title="Double click to edit inline">${escapeHtml(pur.expense_acc_code || '-')}</td>
      <td class="editable-cell" data-id="${pur.id}" data-field="sub_acc_code" data-type="purchase" title="Double click to edit inline">${escapeHtml(pur.sub_acc_code || '-')}</td>
      <td class="editable-cell" data-id="${pur.id}" data-field="service_acc_code" data-type="purchase" title="Double click to edit inline">${escapeHtml(pur.service_acc_code || '-')}</td>
      <td class="editable-cell" data-id="${pur.id}" data-field="sac_code" data-type="purchase" title="Double click to edit inline">${escapeHtml(pur.sac_code || '-')}</td>
      <td class="editable-cell text-right" data-id="${pur.id}" data-field="bill_freight_val" data-type="purchase" title="Double click to edit inline">${formatCurrency(pur.bill_freight_val)}</td>
      <!-- <td class="editable-cell text-right" data-id="${pur.id}" data-field="taxable_value" data-type="purchase" title="Double click to edit inline">${formatCurrency(pur.taxable_value)}</td> -->
      <td class="editable-cell text-right" data-id="${pur.id}" data-field="net_payable" data-type="purchase" title="Double click to edit inline">${formatCurrency(pur.net_payable)}</td>
      <td class="editable-cell text-right" data-id="${pur.id}" data-field="total_invoice_value" data-type="purchase" title="Double click to edit inline">${formatCurrency(pur.total_invoice_value || 0)}</td>
      <td class="editable-cell" data-id="${pur.id}" data-field="series" data-type="purchase" title="Double click to edit inline">${escapeHtml(pur.series || '-')}</td>
      <td class="editable-cell" data-id="${pur.id}" data-field="div_code" data-type="purchase" title="Double click to edit inline">${escapeHtml(pur.div_code || '-')}</td>
      <td class="editable-cell" data-id="${pur.id}" data-field="rcm" data-type="purchase" title="Double click to edit inline">${Math.round(pur.rcm * 100)}%</td>
      <td>
        <button class="btn btn-secondary btn-xs view-details-btn">View Details</button>
        ${pdfActionHtml}
        <button class="btn btn-danger btn-xs delete-purchase-btn" data-invoice-no="${escapeHtml(pur.party_inv_no)}" title="Delete purchase"><i data-lucide="trash-2"></i></button>
      </td>
    `;
    
    tr.addEventListener('click', (e) => {
      if (e.target.classList.contains('delete-purchase-btn') || e.target.closest('.delete-purchase-btn')) return;
      if (e.target.classList.contains('open-pdf-btn') || e.target.closest('.open-pdf-btn')) return;
      if (e.target.tagName === 'A' || e.target.closest('a')) return;
      if (e.target.tagName === 'INPUT') return;
      openDetailedRecordModal(pur.id);
    });

    const openPdfBtn = tr.querySelector('.open-pdf-btn');
    if (openPdfBtn) {
      openPdfBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openRecordPdf(pur.party_inv_no);
      });
    }

    const openPdfIcon = tr.querySelector('.open-pdf-icon');
    if (openPdfIcon) {
      openPdfIcon.addEventListener('click', (e) => {
        e.stopPropagation();
        openRecordPdf(pur.party_inv_no);
      });
    }

    const delPurBtn = tr.querySelector('.delete-purchase-btn');
    delPurBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteInvoiceRecord(pur);
    });

    tr.querySelectorAll('.editable-cell').forEach(cell => {
      cell.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        makeCellEditable(cell);
      });
    });

    const rowChk = tr.querySelector('.purchase-row-chk');
    if (rowChk) {
      rowChk.addEventListener('change', () => {
        updateSelectedExportButtonVisibility('purchase');
      });
    }

    body.appendChild(tr);
  };

  lazyRenderRows(body, sortedFiltered, appendRow, 'purchases', 16);
}

// Purchase Ledger row for a bill the pipeline marked NOT FOUND: its FO / sale bill is not
// in the ERP, so it has no purchase entry yet. Shows the missing ids, the PDF and a
// Reprocess button (use it once the ERP has the data).
function buildNotFoundRow(bill, groupClass) {
  const tr = document.createElement('tr');
  tr.className = 'not-found-row ' + groupClass;
  tr.style.backgroundColor = 'rgba(255, 77, 109, 0.06)';
  tr.style.borderLeft = '4px dashed var(--accent-red)';
  const ids = bill.missing_ids || [];
  const shownIds = ids.slice(0, 4).map(escapeHtml).join(', ') + (ids.length > 4 ? ` +${ids.length - 4} more` : '');
  tr.title = ids.length ? `Not in ERP: ${ids.join(', ')}` : 'FO / bill not found in ERP';
  tr.innerHTML = `
    <td style="text-align: center;"><i data-lucide="alert-octagon" style="width: 14px; height: 14px; color: var(--accent-red);"></i></td>
    <td><strong>${escapeHtml(bill.party_inv_no)}</strong></td>
    <td>${formatDateToDDMMYYYY(bill.party_inv_date)}</td>
    <td>${escapeHtml(bill.party_name || '-')}</td>
    <td colspan="5">
      <span style="display: inline-block; padding: 2px 8px; border-radius: 10px; background: var(--accent-red); color: #fff; font-size: 0.7rem; font-weight: 700; letter-spacing: 0.02em;">NOT FOUND IN ERP</span>
      <span style="margin-left: 6px; font-size: 0.78rem; color: var(--accent-red);">${ids.length ? `FO / bill not in ERP: ${shownIds}` : 'FO / bill not in ERP'}</span>
    </td>
    <td class="text-right">${bill.bill_freight_val ? formatCurrency(bill.bill_freight_val) : '-'}</td>
    <td class="text-right">${bill.net_payable ? formatCurrency(bill.net_payable) : '-'}</td>
    <td class="text-right">-</td>
    <td>-</td>
    <td>-</td>
    <td>-</td>
    <td>
      ${bill.pdf_url ? `<a class="btn btn-secondary btn-xs" href="${escapeHtml(bill.pdf_url)}" target="_blank" rel="noopener" style="color: var(--accent-red); border-color: rgba(255, 77, 109, 0.4); font-weight: 600;"><i data-lucide="file-text" style="width: 12px; height: 12px; display: inline-block; vertical-align: middle;"></i> View PDF</a>` : ''}
      <button type="button" class="btn btn-secondary btn-xs reprocess-nf-btn" title="Process this PDF again (after the ERP has the FO / bill)"><i data-lucide="refresh-cw" style="width: 12px; height: 12px; display: inline-block; vertical-align: middle;"></i> Reprocess</button>
    </td>
  `;
  tr.style.cursor = 'pointer';
  tr.addEventListener('click', (e) => {
    if (e.target.closest('a, button')) return;
    openNotFoundDetails(bill);
  });
  const btn = tr.querySelector('.reprocess-nf-btn');
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    btn.disabled = true;
    try {
      const res = await safeFetch(`${SERVER_BASE_URL}/api/pipeline/process/${encodeURIComponent(bill.file_id)}?force=1`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.success === false) throw new Error(data.error || `Server returned ${res.status}`);
      showToast(`Reprocessing ${bill.party_inv_no}. The ledger updates when it finishes.`, 'success');
    } catch (err) {
      btn.disabled = false;
      showToast(`Could not reprocess ${bill.party_inv_no}: ${err.message}`, 'error');
    }
  });
  return tr;
}

// Read-only details of a NOT FOUND bill: what the pipeline read from the PDF, with the
// FO / bill ids that are missing in the ERP marked in red.
function openNotFoundDetails(bill) {
  document.getElementById('nf-detail-modal')?.remove();
  const d = bill.details || {};
  const items = bill.line_items || [];
  const missing = new Set((bill.missing_ids || []).map(s => String(s).toUpperCase()));
  const isMissing = v => v && missing.has(String(v).trim().toUpperCase());
  const idCell = v => v
    ? (isMissing(v) ? `<span style="color: var(--accent-red); font-weight: 700;" title="Not in ERP">${escapeHtml(v)} ✕</span>` : escapeHtml(v))
    : '-';
  const money = v => v ? formatCurrency(v) : '-';
  const field = (label, value) => `
    <div style="padding: 8px 10px; border: 1px solid var(--border-color, rgba(255,255,255,0.08)); border-radius: 6px;">
      <div style="font-size: 0.7rem; opacity: 0.65; text-transform: uppercase; letter-spacing: 0.03em;">${label}</div>
      <div style="font-weight: 600; margin-top: 2px; word-break: break-word;">${value || '-'}</div>
    </div>`;

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.id = 'nf-detail-modal';
  overlay.innerHTML = `
    <div class="modal-container modal-lg">
      <div class="modal-header">
        <div class="modal-title-area">
          <span class="badge" style="background: var(--accent-red); color: #fff;">NOT FOUND IN ERP</span>
          <h2>Invoice: ${escapeHtml(bill.party_inv_no)}</h2>
          <p>${escapeHtml(bill.party_name || 'Unknown party')}</p>
        </div>
        <div style="display: flex; align-items: center; gap: 8px;">
          ${bill.pdf_url ? `<a class="btn btn-secondary btn-xs" href="${escapeHtml(bill.pdf_url)}" target="_blank" rel="noopener"><i data-lucide="file-text" style="width: 12px; height: 12px;"></i> View PDF</a>` : ''}
          <button type="button" class="btn-close-modal nf-close"><i data-lucide="x"></i></button>
        </div>
      </div>
      <div class="modal-body" style="overflow: auto;">
        <div style="padding: 10px 12px; border-radius: 6px; background: rgba(255, 77, 109, 0.08); border: 1px solid rgba(255, 77, 109, 0.35); color: var(--accent-red); margin-bottom: 14px; font-size: 0.85rem;">
          <strong>Not in ERP:</strong> ${missing.size ? [...missing].map(escapeHtml).join(', ') : 'FO / bill'}
          ${bill.reason ? `<div style="margin-top: 4px; opacity: 0.85; font-size: 0.78rem;">${escapeHtml(bill.reason)}</div>` : ''}
        </div>
        <div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 8px; margin-bottom: 16px;">
          ${field('Bill No.', escapeHtml(bill.party_inv_no))}
          ${field('Bill Date', formatDateToDDMMYYYY(bill.party_inv_date))}
          ${field('Party', escapeHtml(bill.party_name))}
          ${field('Transporter GSTIN', escapeHtml(bill.transporter_gstin))}
          ${field('PAN', escapeHtml(d.pan_number))}
          ${field('Buyer', escapeHtml(d.buyer_name))}
          ${field('FO Order No.', idCell(d.fo_order_number))}
          ${field('To Place', escapeHtml(d.to_place_name))}
          ${field('Item', escapeHtml(d.item_name))}
          ${field('Bill Freight', money(bill.bill_freight_val))}
          ${field('Taxable Value', money(d.taxable_value))}
          ${field('CGST / SGST / IGST', [d.cgst_amount, d.sgst_amount, d.igst_amount].map(money).join(' / '))}
          ${field('TDS', money(d.tds_value))}
          ${field('Net Payable', money(bill.net_payable))}
          ${field('File', escapeHtml(bill.file_name))}
          ${field('Processed', bill.upload_date ? new Date(bill.upload_date).toLocaleString('en-IN') : '-')}
        </div>
        <h3 style="font-size: 0.95rem; margin: 0 0 8px;">Line items (${items.length})</h3>
        ${items.length ? `
        <div style="overflow-x: auto;">
          <table class="data-table" style="width: 100%;">
            <thead><tr><th>#</th><th>Date</th><th>FO No.</th><th>Our Invoice No.</th><th>LR No.</th><th>Truck No.</th><th>Description</th><th>Type</th><th class="text-right">Freight</th></tr></thead>
            <tbody>
              ${items.map((li, i) => `<tr>
                <td>${i + 1}</td>
                <td>${escapeHtml(li.date || '-')}</td>
                <td>${idCell(li.fo_no)}</td>
                <td>${idCell(li.our_invoice_number)}</td>
                <td>${escapeHtml(li.lr_no || '-')}</td>
                <td>${escapeHtml(li.truck_no || '-')}</td>
                <td>${escapeHtml(li.description || '-')}</td>
                <td>${escapeHtml(li.type || '-')}</td>
                <td class="text-right">${money(li.freight)}</td>
              </tr>`).join('')}
            </tbody>
          </table>
        </div>` : `<p style="opacity: 0.7;">No line items were read from this PDF${bill.line_items ? '' : ' (reload the page to load them)'}.</p>`}
      </div>
    </div>`;
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey); };
  overlay.addEventListener('click', (e) => { if (e.target === overlay || e.target.closest('.nf-close')) close(); });
  document.addEventListener('keydown', onKey);
  document.body.appendChild(overlay);
  lucide.createIcons();
  requestAnimationFrame(() => overlay.classList.add('active'));
}

function renderReconciliation() {
  const body = document.getElementById('reconciliation-table-body');
  body.innerHTML = '';

  const search = searchNorm(document.getElementById('recon-search-input').value);
  const reconData = calculateReconciliationData();

  // Count matrices for filters
  const counts = { all: 0, matched: 0, mismatch: 0, orphan: 0 };
  reconData.forEach(r => {
    counts.all++;
    if (r.status === 'MATCH') counts.matched++;
    else if (r.status === 'MISMATCH') counts.mismatch++;
    else counts.orphan++;
  });

  // Update tabs numbers
  document.getElementById('btn-recon-all').textContent = `All (${counts.all})`;
  document.getElementById('btn-recon-matched').textContent = `Matched (${counts.matched})`;
  document.getElementById('btn-recon-mismatch').textContent = `Mismatched (${counts.mismatch})`;
  document.getElementById('btn-recon-orphan').textContent = `Orphans (${counts.orphan})`;

  // Filter reconciliation array based on subtab selection
  const activeReconFilter = document.querySelector('.recon-filters .btn.active').id;
  
  const filtered = reconData.filter(r => {
    const matchesSearch = matchesQuery(search, r.invoice_number, r.party_name);
    
    if (!matchesSearch) return false;
    
    if (activeReconFilter === 'btn-recon-matched') return r.status === 'MATCH';
    if (activeReconFilter === 'btn-recon-mismatch') return r.status === 'MISMATCH';
    if (activeReconFilter === 'btn-recon-orphan') return r.status === 'ORPHAN_INV' || r.status === 'ORPHAN_PUR';
    return true; // All
  });

  // Render reconciliation banners numbers
  document.getElementById('recon-summary-total').textContent = counts.all;
  document.getElementById('recon-summary-matched').textContent = counts.matched;
  document.getElementById('recon-summary-discrepancies').textContent = counts.mismatch;
  document.getElementById('recon-summary-orphan').textContent = counts.orphan;

  if (filtered.length === 0) {
    body.innerHTML = `<tr><td colspan="9" class="text-center text-muted">No reconciliation records match filters.</td></tr>`;
    return;
  }

  const appendRow = (r) => {
    const diffVal = r.invoice_net - r.purchase_net;
    const diffAbs = Math.abs(diffVal);
    let diffClass = 'amount-diff-badge ';
    let diffText = 'Balanced';
    
    if (diffVal > 1) {
      diffClass += 'text-warning';
      diffText = `+ ₹${diffVal.toFixed(2)}`;
    } else if (diffVal < -1) {
      diffClass += 'text-danger';
      diffText = `- ₹${diffAbs.toFixed(2)}`;
    } else {
      diffClass += 'text-success';
    }

    let statusBadge = '';
    const isDevReview = (r.purchase?.ai_summary?.toLowerCase().includes('dev review need')) || 
                        (r.invoice?.ai_summary?.toLowerCase().includes('dev review need'));
    if (isDevReview) statusBadge = '<span class="badge badge-warning" style="background-color: #ffc107; color: #000; border: none;">Dev Review Need</span>';
    else if (r.status === 'MATCH') statusBadge = '<span class="badge badge-green">Matched</span>';
    else if (r.status === 'MISMATCH') statusBadge = '<span class="badge badge-warning">Mismatch</span>';
    else if (r.status === 'ORPHAN_INV') statusBadge = '<span class="badge badge-purple">In Invoice Only</span>';
    else statusBadge = '<span class="badge badge-danger">In Purchase Only</span>';

    const tdsMatch = r.status === 'ORPHAN_INV' ? '-' : 
      (r.purchase_tds > 0 ? `<span class="text-success">${parseFloat((r.purchase_tds * 100).toFixed(4))}%</span>` : '<span class="text-muted">None</span>');

    const tr = document.createElement('tr');
    tr.className = 'clickable-row';
    
    const pdfActionBtn = `<button type="button" class="btn btn-secondary btn-xs open-pdf-btn" onclick="event.stopPropagation(); window.openRecordPdf('${escapeHtml(r.invoice_number)}');" style="color: var(--accent-red); border-color: rgba(255, 77, 109, 0.4); font-weight: 600; cursor: pointer;" title="View PDF bill"><i data-lucide="file-text" style="width: 12px; height: 12px; display: inline-block; vertical-align: middle; pointer-events: none;"></i> View PDF</button>`;

    tr.innerHTML = `
      <td><strong>${escapeHtml(r.invoice_number)}</strong></td>
      <td>${escapeHtml(r.party_name)}</td>
      <td class="text-right">${formatCurrency(r.invoice_net)}</td>
      <td class="text-right">${formatCurrency(r.invoice_total || r.purchase_net || 0)}</td>
      <td class="text-right">${formatCurrency(r.purchase_net)}</td>
      <td class="text-right"><strong class="${diffClass}">${diffText}</strong></td>
      <td>${tdsMatch}</td>
      <td>${statusBadge}</td>
      <td>
        <button class="btn btn-secondary btn-xs">View Reconcile</button>
        ${pdfActionBtn}
      </td>
    `;

    tr.addEventListener('click', (e) => {
      if (e.target.tagName === 'A' || e.target.closest('a')) return;
      openDetailedRecordModal(r.invoice_number);
    });
    body.appendChild(tr);
  };

  lazyRenderRows(body, filtered, appendRow, 'reconciliation', 9);
}

// ==========================================================================
// DOUBLE-CLICK INLINE EDITING LOGIC
// ==========================================================================
function makeCellEditable(cell) {
  // Prevent double-activation
  if (cell.classList.contains('editing-now')) return;
  cell.classList.add('editing-now');

  const originalValue = cell.textContent.trim();
  const fieldName = cell.dataset.field;
  const recordId = cell.dataset.id;
  const recordType = cell.dataset.type; // 'invoice', 'purchase' or 'line_item'
  const invoiceId = cell.dataset.invoiceId;
  const lineIndex = cell.dataset.lineIndex !== undefined ? parseInt(cell.dataset.lineIndex) : -1;

  let record = null;
  let rawVal = '';

  if (recordType === 'line_item') {
    const invRecord = state.invoices.find(i => i.id === invoiceId);
    if (invRecord && invRecord.line_items) {
      record = invRecord.line_items[lineIndex];
      rawVal = record ? record[fieldName] : '';
    }
  } else {
    record = recordType === 'invoice' ? 
      state.invoices.find(i => i.id === recordId) : 
      state.purchases.find(p => p.id === recordId);
    if (record) {
      rawVal = record[fieldName];
    }
  }

  // Insert Input Element
  cell.innerHTML = '';
  const input = document.createElement('input');
  
  if (typeof rawVal === 'number') {
    input.type = 'number';
    input.step = 'any';
    input.value = rawVal;
  } else {
    input.type = 'text';
    input.value = rawVal;
  }
  
  input.className = 'cell-inline-input';
  cell.appendChild(input);
  input.focus();

  // Save actions
  const saveAction = () => {
    let newVal = input.type === 'number' ? parseFloat(input.value || 0) : input.value;
    
    // Parse percentage inputs like RCM / rcm
    if (fieldName === 'RCM' || fieldName === 'rcm') {
      let rawInput = String(input.value).replace('%', '').trim();
      let parsedVal = parseFloat(rawInput || 0);
      if (parsedVal > 1) newVal = parsedVal / 100;
      else newVal = parsedVal;
    }

    if (!record) {
      cell.classList.remove('editing-now');
      cell.textContent = originalValue;
      return;
    }

    const oldVal = record[fieldName];
    record[fieldName] = newVal;
    
    if (recordType === 'line_item') {
      record._manually_edited = true;
      const invRecord = state.invoices.find(i => i.id === invoiceId);
      if (invRecord) {
        invRecord._manually_edited = true;
        invRecord.validated = true;
        // Sync line_item field to invoice-level field
        const fieldToTop = { 'lr_no': 'cn_lr_no', 'truck_no': 'lorry_vehicle_no', 'freight': 'bill_freight_val', 'date': 'lr_date' };
        if (fieldToTop[fieldName]) invRecord[fieldToTop[fieldName]] = newVal;
        const invNo = invRecord.invoice_number;
        if (invNo) {
          const matchPur = state.purchases.find(p => p.party_inv_no === invNo);
          if (matchPur) { matchPur.validated = true; matchPur._manually_edited = true; }
        }
      }
    } else if (recordType === 'invoice') {
      record.validated = true;
      const invNo = record.invoice_number;
      if (invNo) {
        const matchPur = state.purchases.find(p => p.party_inv_no === invNo);
        if (matchPur) { matchPur.validated = true; matchPur._manually_edited = true; }
      }
    } else if (recordType === 'purchase') {
      record.validated = true;
      if (record.party_inv_no) {
        const matchInv = state.invoices.find(i => i.invoice_number === record.party_inv_no);
        if (matchInv) { matchInv.validated = true; matchInv._manually_edited = true; }
      }
    }

    // Renaming linked keys to keep Invoices and Purchases reconciled
    if (recordType !== 'line_item' && ((fieldName === 'invoice_number' && recordType === 'invoice') || (fieldName === 'party_inv_no' && recordType === 'purchase'))) {
      state.invoices = state.invoices.map(inv => {
        if (inv.invoice_number === oldVal) inv.invoice_number = newVal;
        return inv;
      });
      state.purchases = state.purchases.map(pur => {
        if (pur.party_inv_no === oldVal) pur.party_inv_no = newVal;
        return pur;
      });
    }
    
    saveToLocalStorage();

    // Call Google Sheets writeback API
    if (recordType === 'line_item') {
      const invRecord = state.invoices.find(i => i.id === invoiceId);
      const lrNo = record.lr_no || record.cn_lr_no || '';
      
      const searchCol = (fieldName !== 'lr_no' && fieldName !== 'cn_lr_no' && lrNo) ? 'cn_lr_no' : 'party_inv_no';
      const searchVal = searchCol === 'cn_lr_no' ? lrNo : (invRecord.invoice_number || invRecord.party_inv_no);
      
      const mappedKey = 
        fieldName === 'date' ? 'lr_date' :
        fieldName === 'truck_no' ? 'lorry_vehicle_no' :
        fieldName === 'lr_no' ? 'cn_lr_no' :
        fieldName === 'freight' ? 'bill_freight_val' :
        fieldName;

      // Rebuild the sheet's array JSON: update this line item + the array-level field
      let rebuiltArray = null;
      if (invRecord && invRecord._rawArray) {
        try {
          const arrObj = JSON.parse(invRecord._rawArray);
          if (Array.isArray(arrObj.line_items) && arrObj.line_items[lineIndex]) {
            arrObj.line_items[lineIndex][fieldName] = newVal;
          }
          const fieldToArray = { 'lr_no': 'cn_lr_no', 'date': 'lr_date', 'truck_no': 'lorry_vehicle_no', 'freight': 'bill_freight_val' };
          if (fieldToArray[fieldName]) arrObj[fieldToArray[fieldName]] = newVal;
          rebuiltArray = JSON.stringify(arrObj);
          invRecord._rawArray = rebuiltArray;
        } catch (e) {
          console.warn('Could not rebuild array on line-item edit:', e);
        }
      }

      const updates = { [mappedKey]: newVal };
      if (rebuiltArray) updates.array = rebuiltArray;

      const payload = {
        sheetName: 'Invoice_Items',
        searchColumn: searchCol,
        searchValue: searchVal,
        updates: updates
      };

      fetch(`${SERVER_BASE_URL}/api/update-record`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).then(res => res.json()).then(result => {
        if (result.success || result.status === 'success') {
          showToast("Spreadsheet updated successfully!", "success");
          logAuditEntry('Inline Edit Item', 'line_item', searchVal, `Changed ${fieldName} from "${originalValue}" to "${newVal}"`, 'SUCCESS');
        } else {
          throw new Error();
        }
      }).catch(err => {
        const directUrl = 'https://script.google.com/macros/s/AKfycbyfkvGhPuaVPFe62kyDhCSbKm4UwJ-Rbmr6KQfHfJjtE_Dp9E5dGdB1Bq1NS1r15U4e/exec';
        fetch(directUrl, {
          method: 'POST',
          mode: 'no-cors',
          headers: { 'Content-Type': 'text/plain' },
          body: JSON.stringify(payload)
        }).then(() => {
          logAuditEntry('Inline Edit Item (Direct)', 'line_item', searchVal, `Changed ${fieldName} from "${originalValue}" to "${newVal}"`, 'SUCCESS');
        }).catch(error => {
          logAuditEntry('Inline Edit Item', 'line_item', searchVal, `Failed to update ${fieldName} via direct fetch: ${error.message}`, 'ERROR');
        });
        showToast("Spreadsheet updated directly!", "success");
      });

      // Keep the array JSON consistent across ALL rows that share the same party_inv_no
      const invNo = invRecord.invoice_number || invRecord.party_inv_no;
      if (invNo && rebuiltArray) {
        const matchingRows = state.invoices.filter(i => String(i.invoice_number || i.party_inv_no) === String(invNo));
        matchingRows.forEach(row => {
          const rowKey = row.our_bill_no || row.party_inv_no || row.invoice_number;
          if (!rowKey) return;
          row._rawArray = rebuiltArray;
          sendSheetUpdate('invoice', rowKey, { array: rebuiltArray }, row, { silent: true });
        });
      }
    } else {
      const partyInvNo = (recordType === 'invoice' ? record.invoice_number : record.party_inv_no) || '';
      sendSheetUpdate(recordType, (fieldName === 'invoice_number' || fieldName === 'party_inv_no') ? oldVal : partyInvNo, {
        [fieldName]: newVal
      }, record);
      logAuditEntry('Inline Edit', recordType, partyInvNo, `Changed ${fieldName} from "${originalValue}" to "${newVal}"`, 'SUCCESS');
    }
    
    // Reset view
    cell.classList.remove('editing-now');
    renderAllViews();
    if (recordType === 'line_item') {
      openDetailedRecordModal(invoiceId);
    }
    showToast(`Updated ${fieldName} inline successfully!`, 'success');
  };

  const cancelAction = () => {
    cell.classList.remove('editing-now');
    cell.textContent = originalValue;
  };

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') saveAction();
    if (e.key === 'Escape') cancelAction();
  });

  input.addEventListener('blur', saveAction);
}

// ==========================================================================
// DETAILED MODAL AUDITOR & OVERRIDES (SPLIT VIEWS)
// ==========================================================================
function openDetailedRecordModal(target) {
  let invoice = null;
  let purchase = null;
  let invoiceNumber = '';
  let selectedId = String(target || '').trim();

  // Try to find by unique ID first to keep precise row selection on duplicates/splits
  if (selectedId.startsWith('inv-') || selectedId.startsWith('pur-')) {
    if (selectedId.startsWith('inv-')) {
      invoice = state.invoices.find(i => i.id === selectedId) || null;
      if (invoice) {
        invoiceNumber = invoice.invoice_number;
        const cleanInvNo = String(invoiceNumber).trim().toLowerCase();
        purchase = [...state.purchases].reverse().find(p => 
          String(p.party_inv_no).trim().toLowerCase() === cleanInvNo && 
          p.bill_freight_val === invoice.bill_freight_val && 
          String(p.lorry_vehicle_no || '').trim().toLowerCase() === String(invoice.lorry_vehicle_no || '').trim().toLowerCase()
        ) || [...state.purchases].reverse().find(p => 
          String(p.party_inv_no).trim().toLowerCase() === cleanInvNo && 
          p.bill_freight_val === invoice.bill_freight_val
        ) || [...state.purchases].reverse().find(p => 
          String(p.party_inv_no).trim().toLowerCase() === cleanInvNo
        ) || null;
      }
    } else {
      purchase = state.purchases.find(p => p.id === selectedId) || null;
      if (purchase) {
        invoiceNumber = purchase.party_inv_no;
        const cleanPurNo = String(invoiceNumber).trim().toLowerCase();
        invoice = [...state.invoices].reverse().find(i => 
          String(i.invoice_number).trim().toLowerCase() === cleanPurNo && 
          i.bill_freight_val === purchase.bill_freight_val && 
          String(i.lorry_vehicle_no || '').trim().toLowerCase() === String(purchase.lorry_vehicle_no || '').trim().toLowerCase()
        ) || [...state.invoices].reverse().find(i => 
          String(i.invoice_number).trim().toLowerCase() === cleanPurNo && 
          i.bill_freight_val === purchase.bill_freight_val
        ) || [...state.invoices].reverse().find(i => 
          String(i.invoice_number).trim().toLowerCase() === cleanPurNo
        ) || null;
      }
    }
  }

  // Fallback if not found by ID or if target is a raw invoice number
  if (!invoice && !purchase) {
    invoiceNumber = selectedId.replace(/^(inv|pur)-/, '').replace(/_/g, '/');
    const cleanNo = String(invoiceNumber).trim().toLowerCase();
    invoice = [...state.invoices].reverse().find(i => String(i.invoice_number).trim().toLowerCase() === cleanNo) || null;
    purchase = [...state.purchases].reverse().find(p => String(p.party_inv_no).trim().toLowerCase() === cleanNo) || null;
    if (purchase) selectedId = purchase.id;
    else if (invoice) selectedId = invoice.id;
  }

  // Store selected unique ID (critical for updating the correct row on duplicate bills)
  state.selectedRecordId = selectedId;

  // If both empty, cannot open
  if (!invoice && !purchase) {
    showToast("Record not found", "error");
    return;
  }

  const wrongBillBanner = document.getElementById('modal-wrong-bill-banner');
  if (wrongBillBanner) {
    if (purchase && hasValidationFailures(purchase)) {
      wrongBillBanner.style.display = 'block';
    } else {
      wrongBillBanner.style.display = 'none';
    }
  }

  // Render header
  const title = document.getElementById('modal-title-invoice-no');
  const subtitle = document.getElementById('modal-subtitle-party-name');
  const statusBadge = document.getElementById('modal-badge-status');

  title.textContent = `Invoice: ${invoiceNumber}`;
  subtitle.textContent = (invoice ? invoice.party_name : purchase.party_name) || 'Unknown Client';

  // Evaluate status badge color
  let status = 'MATCH';
  let statusText = 'Matched';
  let badgeClass = 'badge badge-green';

  const isDevReview = (purchase?.ai_summary?.toLowerCase().includes('dev review need')) || 
                      (invoice?.ai_summary?.toLowerCase().includes('dev review need'));

  if (isDevReview) {
    status = 'DEV_REVIEW';
    statusText = 'Dev Review Need';
    badgeClass = 'badge badge-warning';
    statusBadge.style.backgroundColor = '#ffc107';
    statusBadge.style.color = '#000';
    statusBadge.style.border = 'none';
  } else {
    statusBadge.style.backgroundColor = '';
    statusBadge.style.color = '';
    statusBadge.style.border = '';
    
    if (!invoice) {
      status = 'ORPHAN_PUR';
      statusText = 'In Purchase Only';
      badgeClass = 'badge badge-danger';
    } else if (!purchase) {
      status = 'ORPHAN_INV';
      statusText = 'In Invoice Only';
      badgeClass = 'badge badge-purple';
    } else {
      // Both exist, check difference
      const totalInvPay = invoice.net_payable;
      const totalPurPay = purchase.net_payable;
      if (Math.abs(totalInvPay - totalPurPay) > 1 || invoice.RCM !== purchase.rcm) {
        status = 'MISMATCH';
        statusText = 'Mismatch Warning';
        badgeClass = 'badge badge-warning';
      }
    }
  }

  statusBadge.textContent = statusText;
  statusBadge.className = badgeClass;

  // Build Invoice Details Side
  buildInvoiceDetailsView(invoice, invoice ? [invoice] : []);

  // Build Purchase Details Side
  buildPurchaseDetailsView(purchase, purchase ? [purchase] : []);

  // Toggle buttons
  toggleEditMode(false);

  // Build ERP Rows Tab
  buildERPRowsView(invoice, purchase);

  // Populate Raw JSON textareas
  document.getElementById('modal-raw-invoice-json').value = JSON.stringify(invoice ? [invoice] : [], null, 2);
  document.getElementById('modal-raw-purchase-json').value = JSON.stringify(purchase ? [purchase] : [], null, 2);

  // Switch back to split-view tab on opening
  document.querySelector('[data-detail-tab="split-view"]').click();

  // Refresh the floating PDF panel to the selected record if it is open
  const floatingPanel = document.getElementById('floating-pdf-panel');
  if (floatingPanel && floatingPanel.style.display !== 'none') {
    openFloatingPdfPanel(invoiceNumber);
  }
}

function buildERPRowsView(invoice, purchase) {
  const container = document.getElementById('detail-section-erp-rows-view');
  if (!container) return;

  const inv = invoice || {};
  const pur = purchase || {};

  // Resolve values
  const ourInvoiceNo = (() => {
    if (inv && inv.our_bill_no && String(inv.our_bill_no).trim() !== '') {
      return String(inv.our_bill_no).trim();
    }
    if (pur && pur.our_bill_no && String(pur.our_bill_no).trim() !== '') {
      return String(pur.our_bill_no).trim();
    }
    if (pur && pur.present_our_invoice && String(pur.present_our_invoice).trim() !== '') {
      return String(pur.present_our_invoice).trim();
    }
    const lineItemOurNo = inv?.line_items?.map(li => li.our_invoice_number).find(v => v && String(v).trim() !== '');
    if (lineItemOurNo) return String(lineItemOurNo).trim();
    const aiSummaryText = (pur && pur.ai_summary) || (inv && inv.ai_summary) || '';
    if (aiSummaryText) {
      const match = aiSummaryText.match(/([A-Z0-9a-z-]+)\s+Validated/);
      if (match) return match[1];
      const matchLP = aiSummaryText.match(/(LP[A-Za-z0-9-]+)/);
      if (matchLP) return matchLP[1];
      const matchBS = aiSummaryText.match(/(BS[0-9]{5,})/i);
      if (matchBS) return matchBS[1];
    }
    return '-';
  })();

  // Aggregate multiple values from line items / shipments if present
  let lineItems = [];
  const groupRecords = inv && inv.id ? [inv] : [];
  groupRecords.forEach(r => {
    if (r.line_items && r.line_items.length > 0) {
      const itemsWithInvoiceNumber = r.line_items.map((item, liIdx) => ({
        ...item,
        fo_no: resolveLineItemFoNo(item, liIdx, r),
        our_invoice_number: item.our_invoice_number || r.our_bill_no || r.present_our_invoice || (ourInvoiceNo !== '-' ? ourInvoiceNo : '')
      }));
      lineItems = [...lineItems, ...itemsWithInvoiceNumber];
    } else {
      lineItems.push({
        date: r.lr_date || r.invoice_date,
        our_invoice_number: r.our_bill_no || r.present_our_invoice || (ourInvoiceNo !== '-' ? ourInvoiceNo : ''),
        truck_no: r.lorry_vehicle_no,
        fo_no: r.fo_no,
        description: r.item_name || r.description,
        lr_no: r.cn_lr_no,
        freight: r.bill_freight_val
      });
    }
  });

  if (lineItems.length === 0) {
    const selectedId = state.selectedRecordId;
    let purMatch = null;
    if (typeof selectedId === 'string' && selectedId.startsWith('pur-')) {
      purMatch = state.purchases.find(p => p.id === selectedId) || null;
    } else if (invoice) {
      purMatch = [...state.purchases].reverse().find(p => String(p.party_inv_no) === String(invoice.invoice_number));
    }
    if (purMatch) {
      lineItems.push({
        date: purMatch.party_inv_date,
        our_invoice_number: purMatch.present_our_invoice || purMatch.our_bill_no || (ourInvoiceNo !== '-' ? ourInvoiceNo : ''),
        truck_no: purMatch.lorry_vehicle_no || '-',
        fo_no: purMatch.fo_no || '-',
        description: purMatch.description || purMatch.expense_acc_name || '-',
        lr_no: purMatch.cn_lr_no || '-',
        freight: purMatch.bill_freight_val || 0
      });
    }
  }

  // Deduplicate line items by truck_no, lr_no, date and freight
  const seen = new Set();
  const dedupedLineItems = [...lineItems].reverse().filter(item => {
    const key = `${item.truck_no||''}|${item.lr_no||''}|${item.date||''}|${item.freight||0}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).reverse();

  // Create Tagging rows for each shipment/item
  const taggingRowsData = dedupedLineItems.map((item, idx) => {
    let itemFreight = Number(item.freight) || 0;
    const foRate = parseNumericValue((inv && inv.fo_rate) ?? (pur && pur.fo_rate) ?? 0);
    const foQty = parseNumericValue((inv && inv.fo_qty) ?? (pur && pur.fo_qty) ?? 1);
    const foOrderVal = parseNumericValue((inv && inv.fo_order_value) ?? (pur && pur.fo_order_value) ?? (foRate * foQty));

    if (foRate > 0 && foQty > 1 && itemFreight === foOrderVal) {
      itemFreight = foRate;
    }
    const st = Number((pur && pur.st_charges) || (inv && inv.st_charges) || item.st_charges || 0);

    return {
      "TNATURE": inv.tnature || pur.tnature || '-',
      "TRANSPORTER CODE / PARTY CODE": pur.party_code || inv.party_code || '-',
      "TRANSPORTER NAME": pur.party_name || inv.party_name || inv.transporter_name || '-',
      "FO NO": item.fo_no || inv.fo_no || pur.fo_no || '-',
      "OUR INVOICE NUMBER": item.our_invoice_number || ourInvoiceNo || '-',
      "CN/LR NO": item.lr_no || inv.cn_lr_no || pur.cn_lr_no || '-',
      "CN/LR DATE": formatDateToDDMMYYYY(item.date || inv.lr_date || pur.party_inv_date),
      "PARTY INVOICE NUMBER(BILL NO)": pur.party_inv_no || inv.party_inv_no || '-',
      "PARTY INVOICE DATE (BILL DATE)": formatDateToDDMMYYYY(pur.party_inv_date || inv.invoice_date),
      "LORRY NO OR VECHILE NO": item.truck_no || inv.lorry_vehicle_no || pur.lorry_vehicle_no || '-',
      "FREIGHT VALUE": itemFreight,
      "ST CHARGES": st,
      "Invoice Value (₹)": getResolvedInvoiceValue(inv, pur, [{ ...item, freight: itemFreight }])
    };
  });

  const invoiceNumberStr = String(inv.invoice_number || pur.party_inv_no || '').trim();
  const ourInvoiceNoStr = String(ourInvoiceNo || inv.our_bill_no || pur.present_our_invoice || pur.our_bill_no || '').trim();

  const matchedPurchasesObj = state.purchases.filter(p => {
    const pInvNo = String(p.party_inv_no || '').trim();
    const pOurBill = String(p.present_our_invoice || p.our_bill_no || '').trim();
    
    const matchByInvNo = invoiceNumberStr && pInvNo && pInvNo === invoiceNumberStr;
    const matchByOurBill = ourInvoiceNoStr && pOurBill && pOurBill === ourInvoiceNoStr;
    
    return matchByInvNo || matchByOurBill;
  });

  // Helper to determine if a transaction is RCM (below or same as 5% GST)
  const isRcmTransaction = (() => {
    const rcmVal = pur.rcm || inv.RCM || 0;
    if (rcmVal > 0) return true;

    const totalGstValue = (pur.cgst || 0) + (pur.sgst || 0) + (pur.igst || 0) + (inv.cgst || 0) + (inv.sgst || 0) + (inv.igst || 0);
    const freight = pur.bill_freight_val || inv.bill_freight_val || 0;
    if (freight > 0) {
      const computedGstPercent = totalGstValue / freight;
      if (computedGstPercent > 0 && computedGstPercent <= 0.055) {
        return true;
      }
    }

    const aiSummaryText = (pur && pur.ai_summary) || (inv && inv.ai_summary) || '';
    if (aiSummaryText.toLowerCase().includes('rcm') || aiSummaryText.toLowerCase().includes('5%')) {
      return true;
    }

    return false;
  })();

  const calculatedFallback = (() => {
    let stateCode = String(pur.stax_code_str || inv.stax_code_str || '').trim();
    if (!stateCode && inv.transporter_gstin) {
      stateCode = String(inv.transporter_gstin).trim().substring(0, 2);
    }
    if (!stateCode) {
      stateCode = '19'; 
    }

    const isState19 = stateCode === '19';

    if (isRcmTransaction) {
      return isState19 ? 'SG01' : 'IG01';
    } else {
      return isState19 ? 'GST0' : 'GST1';
    }
  })();

  const coalescedTaxCritaria = pur.tax_critaria
                           || matchedPurchasesObj.map(p => p.tax_critaria).find(v => v && String(v).trim() !== '') 
                           || inv.tax_critaria 
                           || calculatedFallback;

  const coalescedProject = pur.project
                        || matchedPurchasesObj.map(p => p.project).find(v => v && String(v).trim() !== '')
                        || inv.project
                        || "LCPP-POLYPARK01";

  const coalescedProjectCode = pur.project_code
                            || matchedPurchasesObj.map(p => p.project_code).find(v => v && String(v).trim() !== '')
                            || inv.project_code
                            || "PPU01";

  const coalescedDeparment = pur.deparment
                          || matchedPurchasesObj.map(p => p.deparment).find(v => v && String(v).trim() !== '')
                          || inv.deparment
                          || "LOGISTICS";

  const coalescedDepermentCode = pur.deperment_code
                              || matchedPurchasesObj.map(p => p.deperment_code).find(v => v && String(v).trim() !== '')
                              || inv.deperment_code
                              || "LOGSI";

  console.log('buildERPRowsView Coalescing Debug:', {
    invoiceNumberStr,
    ourInvoiceNoStr,
    purTaxCritaria: pur.tax_critaria,
    coalescedTaxCritaria,
    purProject: pur.project,
    coalescedProject,
    matchedPurchasesCount: matchedPurchasesObj.length
  });

  // Booking Row values
  const bookingData = {
    "SERISE (MOVE)": pur.series || inv.series || '-',
    "TRANSPORTER CODE / PARTY CODE": pur.party_code || inv.party_code || '-',
    "TRANSPORTER NAME": pur.party_name || inv.party_name || inv.transporter_name || '-',
    "SL NO": pur.party_slno || inv.party_slno || '-',
    "OUR SL NO": pur.our_slno || inv.our_slno || '-',
    "EXPENSE ACC": pur.expense_acc_name || inv.expense_acc_name || '-',
    "EXPENSE ACC CODE": pur.expense_acc_code || inv.expense_acc_code || '-',
    "SUB ACC": pur.sub_acc_name || inv.sub_acc_name || '-',
    "SUB ACC CODE": pur.sub_acc_code || inv.sub_acc_code || '-',
    "SERVICE CODE": pur.service_acc_code || inv.service_acc_code || '-',
    "SERVICE NAME": pur.service_acc_name || inv.service_acc_name || '-',
    "PROJECT": coalescedProject,
    "PROJECT CODE": coalescedProjectCode,
    "DEPERMENT": coalescedDeparment,
    "DEPERMENT CODE": coalescedDepermentCode,
    "SAC CODE": pur.sac_code || inv.sac_code || '-',
    "DIVITION": pur.div_code || inv.div_code || '-',
    "ADDON CODE": pur.addon_code_str || inv.addon_code_str || '-',
    "TAX CRITARIA": coalescedTaxCritaria,
    "GST PERCENTAGE": isRcmTransaction ? "5%" : "18%",
    "TDS PERCENTAGE": pur.tds_percent ? `${(pur.tds_percent * 100).toFixed(1)}%` : '0%',
    "TOTAL NET PAYABLE": pur.net_payable || inv.net_payable || 0
  };

  // Render HTML
  container.innerHTML = `
    <div style="display: flex; flex-direction: column; gap: 24px; width: 100%;">
      <!-- Tagging Row Card -->
      <div class="card" style="padding: 20px; border-radius: 8px; border: 1px solid var(--border-color); background: var(--card-bg);">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; border-bottom: 1px solid var(--border-color); padding-bottom: 12px;">
          <h3 style="font-size: 1.1rem; font-weight: 700; color: var(--text-main); display: flex; align-items: center; gap: 8px; margin: 0;">
            <i data-lucide="tag" style="color: var(--accent-purple); width: 18px; height: 18px;"></i>
            ERP Tagging Row Data (${taggingRowsData.length} Row(s))
          </h3>
          <div style="display: flex; gap: 8px;">
            <button class="btn btn-purple btn-xs" id="copy-merged-erp-btn" style="padding: 6px 12px; font-size: 0.8rem; display: flex; align-items: center; gap: 4px; background-color: var(--accent-purple); border: none; color: white;">
              <i data-lucide="copy" style="width: 14px; height: 14px;"></i> Copy Merged ERP Rows (Excel/TSV)
            </button>
            <button class="btn btn-primary btn-xs" id="copy-tagging-all-btn" style="padding: 6px 12px; font-size: 0.8rem; display: flex; align-items: center; gap: 4px;">
              <i data-lucide="copy" style="width: 14px; height: 14px;"></i> Copy Tagging Rows Only
            </button>
          </div>
        </div>
        <div class="table-responsive border rounded" style="overflow-x: auto;">
          <table class="data-table data-table-sm" style="white-space: nowrap; width: 100%;">
            <thead>
              <tr style="background: var(--bg-darker);">
                <th style="padding: 10px 14px; border-bottom: 2px solid var(--border-color);">Action</th>
                ${Object.keys(taggingRowsData[0]).map(k => `<th style="padding: 10px 14px; text-transform: uppercase; font-size: 0.75rem; letter-spacing: 0.5px; border-bottom: 2px solid var(--border-color);">${k}</th>`).join('')}
              </tr>
            </thead>
            <tbody>
              ${taggingRowsData.map((row, idx) => `
                <tr style="border-bottom: 1px solid var(--border-color);">
                  <td style="padding: 10px 14px;">
                    <button class="btn btn-secondary btn-xs copy-tagging-row-btn" data-row-index="${idx}" style="padding: 2px 6px; font-size: 0.7rem; display: flex; align-items: center; gap: 2px;">
                      <i data-lucide="copy" style="width: 10px; height: 10px;"></i> Copy
                    </button>
                  </td>
                  ${Object.entries(row).map(([k, v]) => {
                    let displayVal = v;
                    if (k.includes('Freight') || k.includes('Value') || k.includes('CHARGES')) {
                      if (typeof v === 'number') displayVal = formatCurrency(v);
                    }
                    return `<td class="copyable-cell" data-copy-value="${v}" title="Click to copy cell value" style="padding: 10px 14px; font-size: 0.85rem; font-family: monospace; color: var(--text-main);">${escapeHtml(displayVal)}</td>`;
                  }).join('')}
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>

      <!-- Booking Row Card -->
      <div class="card" style="padding: 20px; border-radius: 8px; border: 1px solid var(--border-color); background: var(--card-bg);">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; border-bottom: 1px solid var(--border-color); padding-bottom: 12px;">
          <h3 style="font-size: 1.1rem; font-weight: 700; color: var(--text-main); display: flex; align-items: center; gap: 8px; margin: 0;">
            <i data-lucide="book-open" style="color: var(--accent-blue); width: 18px; height: 18px;"></i>
            ERP Booking Row Data
          </h3>
          <button class="btn btn-secondary btn-xs" id="copy-booking-all-btn" style="padding: 6px 12px; font-size: 0.8rem; display: flex; align-items: center; gap: 4px; background: var(--accent-blue); color: white; border: none;">
            <i data-lucide="copy" style="width: 14px; height: 14px;"></i> Copy Row (Excel/TSV)
          </button>
        </div>
        <div class="table-responsive border rounded" style="overflow-x: auto;">
          <table class="data-table data-table-sm" style="white-space: nowrap; width: 100%;">
            <thead>
              <tr style="background: var(--bg-darker);">
                <th style="padding: 10px 14px; border-bottom: 2px solid var(--border-color);">Action</th>
                ${Object.keys(bookingData).map(k => `<th style="padding: 10px 14px; text-transform: uppercase; font-size: 0.75rem; letter-spacing: 0.5px; border-bottom: 2px solid var(--border-color);">${k}</th>`).join('')}
              </tr>
            </thead>
            <tbody>
              <tr>
                <td style="padding: 10px 14px;">
                  <button class="btn btn-secondary btn-xs" id="copy-booking-single-row-btn" style="padding: 2px 6px; font-size: 0.7rem; display: flex; align-items: center; gap: 2px;">
                    <i data-lucide="copy" style="width: 10px; height: 10px;"></i> Copy
                  </button>
                </td>
                ${Object.entries(bookingData).map(([k, v]) => {
                  let displayVal = v;
                  if (k.includes('PAYABLE') || k.includes('Value')) {
                    if (typeof v === 'number') displayVal = formatCurrency(v);
                  }
                  return `<td class="copyable-cell" data-copy-value="${v}" title="Click to copy cell value" style="padding: 10px 14px; font-size: 0.85rem; font-family: monospace; color: var(--text-main);">${escapeHtml(displayVal)}</td>`;
                }).join('')}
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;

  // Attach copy event listeners
  document.getElementById('copy-merged-erp-btn').addEventListener('click', () => {
    const mergedRows = generateMergedERPRows(invoiceNumberStr);
    if (mergedRows.length === 0) {
      showToast('No ERP rows to copy', 'warning');
      return;
    }
    const headers = Object.keys(mergedRows[0]);
    const headerLine = headers.join('\t');
    const rowLines = mergedRows.map(row => Object.values(row).join('\t')).join('\n');
    const tsvContent = headerLine + '\n' + rowLines;

    copyTextToClipboard(tsvContent).then(() => {
      showToast('Merged ERP Booking & Tagging rows copied to clipboard!', 'success');
    }).catch(err => {
      console.error('Failed to copy TSV: ', err);
      showToast('Failed to copy merged ERP data', 'error');
    });
  });

  document.getElementById('copy-tagging-all-btn').addEventListener('click', () => {
    const tsvContent = taggingRowsData.map(row => Object.values(row).join('\t')).join('\n');
    copyTextToClipboard(tsvContent).then(() => {
      showToast('All tagging rows copied to clipboard in TSV format!', 'success');
    }).catch(err => {
      console.error('Failed to copy TSV: ', err);
      showToast('Failed to copy tagging row data', 'error');
    });
  });

  // Attach single-row copy listeners
  container.querySelectorAll('.copy-tagging-row-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const idx = parseInt(btn.dataset.rowIndex, 10);
      const rowData = taggingRowsData[idx];
      if (rowData) {
        const tsvContent = Object.values(rowData).join('\t');
        copyTextToClipboard(tsvContent).then(() => {
          showToast(`Tagging row #${idx + 1} copied successfully!`, 'success');
        });
      }
    });
  });

  const copyBookingFn = () => {
    const tsvContent = Object.values(bookingData).join('\t');
    copyTextToClipboard(tsvContent).then(() => {
      showToast('Booking row copied to clipboard in TSV format!', 'success');
    }).catch(err => {
      console.error('Failed to copy TSV: ', err);
      showToast('Failed to copy booking row data', 'error');
    });
  };
  document.getElementById('copy-booking-all-btn').addEventListener('click', copyBookingFn);
  document.getElementById('copy-booking-single-row-btn').addEventListener('click', copyBookingFn);

  // Click-to-copy handler on cells
  container.querySelectorAll('.copyable-cell').forEach(cell => {
    cell.addEventListener('click', () => {
      const val = cell.dataset.copyValue || cell.textContent.trim();
      copyTextToClipboard(val).then(() => {
        showToast(`Copied value: "${val}"`, 'info');
      }).catch(() => {
        showToast(`Copied value: "${val}"`, 'info');
      });
    });
  });

  // Render Lucide icons
  lucide.createIcons();

  // Show modal
  const modal = document.getElementById('detail-modal');
  modal.classList.add('active');
  lucide.createIcons();
}

window.openDetailedRecordModal = openDetailedRecordModal;

function buildInvoiceDetailsView(invoice, groupRecords) {
  const container = document.getElementById('invoice-details-view');
  const editForm = document.getElementById('invoice-details-edit-form');
  const lineItemsTableBody = document.querySelector('#modal-invoice-line-items-table tbody');

  container.innerHTML = '';
  editForm.innerHTML = '';
  lineItemsTableBody.innerHTML = '';

  if (!invoice) {
    container.innerHTML = `<div class="col-span-2 text-center text-muted py-3">No sales invoice shipment records correspond to this index.</div>`;
  } else {
    // Calculate consolidated sums
    const totalFreight = groupRecords.reduce((sum, r) => sum + (r.bill_freight_val || 0), 0);
    const totalNet = groupRecords.reduce((sum, r) => sum + (r.net_payable || 0), 0);
    const totalInvoiceValue = groupRecords[0] ? (groupRecords[0].total_invoice_value || 0) : 0;

    const fields = [
      { label: "Invoice Number", key: "invoice_number", value: invoice.invoice_number, editable: true, type: "text" },
      { label: "Invoice Date", key: "invoice_date", value: invoice.invoice_date, editable: true, type: "date" },
      { label: "Buyer Name", key: "buyer_name", value: invoice.buyer_name, editable: true, type: "text" },
      { label: "Transporter Name", key: "transporter_name", value: invoice.transporter_name, editable: true, type: "text" },
      { label: "Transporter GSTIN", key: "transporter_gstin", value: invoice.transporter_gstin, editable: true, type: "text" },
      { label: "Delivery Place", key: "to_place_name", value: invoice.to_place_name, editable: true, type: "text" },
      { label: "Billing Item", key: "item_name", value: invoice.item_name, editable: true, type: "text" },
      { label: "Party Registration Address", key: "party_reg_addr", value: invoice.party_reg_addr, editable: true, type: "text" },
      { label: "Our Registration Address", key: "our_reg_addr", value: invoice.our_reg_addr, editable: true, type: "text" },
      // { label: "Service Account Code", key: "service_acc_code", value: invoice.service_acc_code, editable: true, type: "text" },
      { label: "SAC Code", key: "sac_code", value: invoice.sac_code, editable: true, type: "text" },
      { label: "CGST", key: "cgst", value: invoice.cgst, editable: true, type: "number" },
      { label: "SGST", key: "sgst", value: invoice.sgst, editable: true, type: "number" },
      { label: "IGST", key: "igst", value: invoice.igst, editable: true, type: "number" },
      { label: "Series", key: "series", value: invoice.series, editable: true, type: "text" },
      { label: "Division", key: "div_code", value: invoice.div_code, editable: true, type: "text" },
      { label: "Addon Code", key: "addon_code_str", value: invoice.addon_code_str, editable: true, type: "text" },
      { label: "GST State Code", key: "stax_code_str", value: invoice.stax_code_str, editable: true, type: "text" },
      { label: "Consolidated Freight (₹)", key: "bill_freight_val", value: totalFreight, editable: true, type: "number" },
      { label: "ST Charges (₹)", key: "st_charges", value: invoice.st_charges || 0, editable: true, type: "number" },
      // { label: "Invoice Value (₹)", key: "total_invoice_value", value: totalInvoiceValue, editable: true, type: "number" },
      { label: "RCM Percentage", key: "RCM", value: invoice.RCM, editable: true, type: "select", options: [
        { label: "5%", value: 0.05 },
        { label: "0%", value: 0 },
        { label: "12%", value: 0.12 }
      ]}
    ];

    // Generate HTML
    fields.forEach(f => {
      // Read only view HTML
      const roVal = f.type === 'number' ? formatCurrency(f.value) : 
                    (f.key === 'RCM' ? `${Math.round(f.value*100)}%` : 
                     (f.type === 'date' ? formatDateToDDMMYYYY(f.value) : f.value || '-'));
      container.innerHTML += `
        <div class="read-only-field">
          <label>${f.label}</label>
          <div class="value">${escapeHtml(roVal)}</div>
        </div>
      `;

      // Edit form inputs HTML
      let inputHtml = '';
      if (f.type === 'select') {
        inputHtml = `<select name="inv_${f.key}" class="form-control">`;
        f.options.forEach(opt => {
          const sel = opt.value === f.value ? 'selected' : '';
          inputHtml += `<option value="${opt.value}" ${sel}>${opt.label}</option>`;
        });
        inputHtml += `</select>`;
      } else {
        inputHtml = `<input type="${f.type}" name="inv_${f.key}" value="${f.type === 'date' ? normalizeToISODate(f.value) : escapeHtml(String(f.value ?? ''))}" class="form-control">`;
      }

      editForm.innerHTML += `
        <div class="form-group">
          <label>${f.label}</label>
          ${inputHtml}
        </div>
      `;
    });
  }

  // Render Line items (flattened array of all line items in the invoice group)
  let lineItems = [];
  groupRecords.forEach(r => {
    if (r.line_items && r.line_items.length > 0) {
      const itemsWithInvoiceNumber = r.line_items.map((item, liIdx) => ({
        ...item,
        fo_no: resolveLineItemFoNo(item, liIdx, r),
        our_invoice_number: item.our_invoice_number || r.our_bill_no || r.present_our_invoice || ''
      }));
      lineItems = [...lineItems, ...itemsWithInvoiceNumber];
    } else {
      // Fallback row constructed from shipment records top level details
      lineItems.push({
        date: r.lr_date || r.invoice_date,
        our_invoice_number: r.our_bill_no || r.present_our_invoice || '',
        truck_no: r.lorry_vehicle_no,
        fo_no: r.fo_no,
        description: r.item_name || r.description,
        lr_no: r.cn_lr_no,
        freight: r.bill_freight_val
      });
    }
  });

  if (lineItems.length === 0) {
    // Fallback: search for matching purchase record to extract shipment and FO details
    const selectedId = state.selectedRecordId;
    let purMatch = null;
    if (typeof selectedId === 'string' && selectedId.startsWith('pur-')) {
      purMatch = state.purchases.find(p => p.id === selectedId) || null;
    } else if (invoice) {
      purMatch = [...state.purchases].reverse().find(p => String(p.party_inv_no) === String(invoice.invoice_number));
    }
    if (purMatch) {
      lineItems.push({
        date: purMatch.party_inv_date,
        our_invoice_number: purMatch.present_our_invoice || purMatch.our_bill_no || '',
        truck_no: purMatch.lorry_vehicle_no || '-',
        fo_no: purMatch.fo_no || '-',
        description: purMatch.description || purMatch.expense_acc_name || '-',
        lr_no: purMatch.cn_lr_no || '-',
        freight: purMatch.bill_freight_val || 0
      });
    }
  }

  if (lineItems.length === 0) {
    lineItemsTableBody.innerHTML = `<tr><td colspan="7" class="text-center text-muted">No itemized shipments attached.</td></tr>`;
  } else {
    // Deduplicate line items by truck_no, lr_no, date and freight (latest uploads take precedence)
    const seen = new Set();
    const deduped = [...lineItems].reverse().filter(item => {
      const key = `${item.truck_no||''}|${item.lr_no||''}|${item.date||''}|${item.freight||0}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).reverse();

    deduped.forEach(item => {
      const tr = document.createElement('tr');
      
      const lineIndex = invoice && invoice.line_items ? invoice.line_items.findIndex(li => 
        (li.truck_no || '') === (item.truck_no || '') && 
        (li.lr_no || '') === (item.lr_no || '') && 
        (li.freight || 0) === (item.freight || 0)
      ) : -1;

      const isEditable = lineIndex !== -1;
      const invoiceIdAttr = invoice ? invoice.id : '';

      tr.innerHTML = `
        <td ${isEditable ? `class="editable-cell" data-type="line_item" data-invoice-id="${invoiceIdAttr}" data-line-index="${lineIndex}" data-field="date" title="Double click to edit"` : ''}>${formatDateToDDMMYYYY(item.date || invoice?.lr_date)}</td>
        <td ${isEditable ? `class="editable-cell" data-type="line_item" data-invoice-id="${invoiceIdAttr}" data-line-index="${lineIndex}" data-field="our_invoice_number" title="Double click to edit"` : ''}><span class="badge badge-purple" style="font-family: monospace; font-size: 0.75rem;">${escapeHtml(item.our_invoice_number || invoice?.our_bill_no || invoice?.present_our_invoice || '-')}</span></td>
        <td ${isEditable ? `class="editable-cell" data-type="line_item" data-invoice-id="${invoiceIdAttr}" data-line-index="${lineIndex}" data-field="truck_no" title="Double click to edit"` : ''}><strong>${escapeHtml(item.truck_no || invoice?.lorry_vehicle_no || '-')}</strong></td>
        <td ${isEditable ? `class="editable-cell" data-type="line_item" data-invoice-id="${invoiceIdAttr}" data-line-index="${lineIndex}" data-field="fo_no" title="Double click to edit"` : ''}>${(!item.fo_no || item.fo_no === '-') ? '<span style="color: var(--accent-red); font-weight: 600;" title="FO Number not tracked - Please re-upload document">- (Re-upload)</span>' : escapeHtml(item.fo_no)}</td>
        <td ${isEditable ? `class="editable-cell" data-type="line_item" data-invoice-id="${invoiceIdAttr}" data-line-index="${lineIndex}" data-field="description" title="Double click to edit"` : ''}>${escapeHtml(item.description || '-')}</td>
        <td ${isEditable ? `class="editable-cell" data-type="line_item" data-invoice-id="${invoiceIdAttr}" data-line-index="${lineIndex}" data-field="lr_no" title="Double click to edit"` : ''}>${escapeHtml(item.lr_no || invoice?.cn_lr_no || '-')}</td>
        <td class="text-right ${isEditable ? 'editable-cell' : ''}" ${isEditable ? `data-type="line_item" data-invoice-id="${invoiceIdAttr}" data-line-index="${lineIndex}" data-field="freight" title="Double click to edit"` : ''}>${formatCurrency(item.freight ?? invoice?.bill_freight_val ?? 0)}</td>
      `;

      tr.querySelectorAll('.editable-cell').forEach(cell => {
        cell.addEventListener('dblclick', (e) => {
          e.stopPropagation();
          makeCellEditable(cell);
        });
      });

      lineItemsTableBody.appendChild(tr);
    });
  }

  // Render Attached PDF Receipt in Detailed Modal if available
  const pdfSection = document.getElementById('modal-invoice-pdf-section');
  const pdfContainer = document.getElementById('modal-pdf-attachment-status');
  if (pdfSection && pdfContainer) {
    if (invoice && invoice.pdf_url) {
      pdfSection.style.display = 'block';
      const embedUrl = getGoogleDriveEmbedUrl(invoice.pdf_url);
      pdfContainer.innerHTML = `
        <div style="border-radius: 8px; overflow: hidden; border: 1px solid rgba(255,255,255,0.12); margin-bottom: 10px; height: 320px;">
          <iframe src="${escapeHtml(embedUrl)}" style="width: 100%; height: 100%; border: none; display: block;"></iframe>
        </div>
        <div class="pdf-attachment-card">
          <div class="pdf-attachment-info">
            <i data-lucide="file-text" style="color: var(--accent-red); width: 24px; height: 24px;"></i>
            <div class="pdf-attachment-meta">
              <p>invoice_${escapeHtml(invoice.invoice_number)}.pdf</p>
              <span>Linked to Google Drive</span>
            </div>
          </div>
          <div class="pdf-attachment-actions" style="display: flex; gap: 8px;">
            <a href="${invoice.pdf_url}" target="_blank" class="btn btn-secondary btn-xs"><i data-lucide="external-link"></i> View</a>
            <button class="btn btn-purple btn-xs" id="btn-reprocess-invoice-pdf" style="background-color: var(--accent-purple); color: white; border: none; display: flex; align-items: center; gap: 4px;"><i data-lucide="refresh-cw"></i> Reprocess</button>
            <button class="btn btn-danger btn-xs" id="btn-delete-pdf-attachment"><i data-lucide="trash-2"></i> Unlink</button>
          </div>
        </div>
      `;
      
      // Add reprocess listener
      const reprocessBtn = document.getElementById('btn-reprocess-invoice-pdf');
      if (reprocessBtn) {
        reprocessBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          handleReprocessPDF(invoice.pdf_url, invoice.invoice_number, 'invoice');
        });
      }

      // Add unlink listener
      document.getElementById('btn-delete-pdf-attachment').addEventListener('click', (e) => {
        e.stopPropagation();
        if (confirm("Unlink this invoice PDF? (Does not delete file from Google Drive)")) {
          state.invoices = state.invoices.map(inv => {
            if (inv.invoice_number === invoice.invoice_number) inv.pdf_url = '';
            return inv;
          });
          state.purchases = state.purchases.map(pur => {
            if (pur.party_inv_no === invoice.invoice_number) pur.pdf_url = '';
            return pur;
          });
          saveToLocalStorage();
          showToast("PDF unlinked from invoice record.", "success");
          openDetailedRecordModal(invoice.invoice_number);
          renderAllViews();
        }
      });
    } else {
      pdfSection.style.display = 'none';
      pdfContainer.innerHTML = '';
    }
    lucide.createIcons();
  }
}

function buildPurchaseDetailsView(purchase, groupRecords) {
  const container = document.getElementById('purchase-details-view');
  const editForm = document.getElementById('purchase-details-edit-form');

  container.innerHTML = '';
  editForm.innerHTML = '';

  if (!purchase) {
    container.innerHTML = `<div class="col-span-2 text-center text-muted py-3">No matching purchase ledger book entry found.</div>`;
    return;
  }

  // Deduplicate purchase records in the group (keep only the latest upload if duplicate rows exist)
  const seenVouchers = new Set();
  const dedupedGroup = [...groupRecords].reverse().filter(r => {
    const key = `${r.party_inv_no}|${r.net_payable}|${r.bill_freight_val}`;
    if (seenVouchers.has(key)) return false;
    seenVouchers.add(key);
    return true;
  }).reverse();

  // Retrieve the matching sales invoice (used as a fallback source when the purchase row has no data)
  const matchingInv = [...state.invoices].reverse().find(i => String(i.invoice_number) === String(purchase.party_inv_no));

  // Calculate consolidated sums (fall back to the matched invoice when the purchase row carries no amounts)
  const purchaseFreight = dedupedGroup.reduce((sum, r) => sum + (r.bill_freight_val || 0), 0);
  const totalFreight = purchaseFreight || (matchingInv?.bill_freight_val || 0);
  const totalNet = dedupedGroup.reduce((sum, r) => sum + (r.net_payable || 0), 0);
  const totalTaxable = dedupedGroup.reduce((sum, r) => sum + (r.taxable_value || 0), 0);
  const totalInvoiceVal = dedupedGroup.reduce((sum, r) => sum + (r.total_invoice_value || 0), 0);

  const stCharges = purchase.st_charges || matchingInv?.st_charges || dedupedGroup.reduce((sum, r) => sum + (r.st_charges || 0), 0);

  // Parse foOrderValue
  let foOrderValue = purchase.fo_order_value || matchingInv?.fo_order_value || 0;

  // Gross base value includes ST Charges (Freight + ST Charges) - take max to support already-included ST charges
  const grossBaseValue = Math.max(foOrderValue, totalFreight + stCharges);
  
  // Align foOrderValue to include st charges
  foOrderValue = grossBaseValue;

  // Calculate GST values
  const invGst = matchingInv ? ((matchingInv.cgst || 0) + (matchingInv.sgst || 0) + (matchingInv.igst || 0)) : 0;
  const purGst = dedupedGroup.reduce((sum, r) => sum + (r.cgst || 0) + (r.sgst || 0) + (r.igst || 0) + (r.total_gst_value || 0), 0);
  const rawGst = Math.max(purGst, invGst);
  
  // Calculate GST percentage relative to freight
  const gstPercent = totalFreight > 0 ? (rawGst / totalFreight) : 0;
  
  // If GST is <= 5.5% (meaning it is a 5% RCM rate), skip adding it.
  const effectiveGst = (gstPercent <= 0.055 || rawGst <= 12) ? 0 : rawGst;

  // If GST is greater than 5% (gstPercent > 0.055), calculate TDS on totalFreight (bill_freight_val), otherwise on grossBaseValue
  const tdsBase = (gstPercent > 0.055) ? totalFreight : grossBaseValue;

  // Calculate TDS value to deduct
  const totalTdsValue = dedupedGroup.reduce((sum, r) => sum + (r.tds_value || 0), 0);
  const calculatedTds = tdsBase * (purchase.tds_percent || 0);
  // For GST bills (> 5% GST), recalculate TDS dynamically on freight to avoid wrong sheet/ERP value overrides
  const finalTds = (gstPercent > 0.055) ? calculatedTds : (totalTdsValue || calculatedTds);

  // Calculate Consolidated Net Payable (valueAfterTds) and Invoice Value (netAfterGst)
  let valueAfterTds, netAfterGst;
  if (gstPercent > 0.055) {
    valueAfterTds = totalFreight - finalTds;
    netAfterGst = valueAfterTds + effectiveGst + stCharges;
  } else {
    valueAfterTds = grossBaseValue - finalTds;
    netAfterGst = foOrderValue; // RCM/None/Lesser 5% GST: Invoice Value and FO Order Value are the same
  }

  const foNo = purchase.fo_no || matchingInv?.fo_no || '';
  const foRate = purchase.fo_rate || matchingInv?.fo_rate || 0;
  const foQty = purchase.fo_qty || matchingInv?.fo_qty || 0;

  // Pull all purchase rows that match this invoice number via dual-key search
  // (same logic as ERP booking: match by party_inv_no OR by our bill/present_our_invoice number)
  const invNoStr = String(purchase.party_inv_no || '').trim();

  // Derive our bill number the same way as the ERP booking tab
  const ourBillNoResolved = (() => {
    if (matchingInv?.our_bill_no && String(matchingInv.our_bill_no).trim() !== '') return String(matchingInv.our_bill_no).trim();
    if (purchase.our_bill_no && String(purchase.our_bill_no).trim() !== '') return String(purchase.our_bill_no).trim();
    if (purchase.present_our_invoice && String(purchase.present_our_invoice).trim() !== '') return String(purchase.present_our_invoice).trim();
    // Check line items on the matching invoice
    const lineItemOurNo = matchingInv?.line_items?.map(li => li.our_invoice_number).find(v => v && String(v).trim() !== '');
    if (lineItemOurNo) return String(lineItemOurNo).trim();
    // Parse LP-style bill numbers from AI summary
    const aiText = (purchase.ai_summary || matchingInv?.ai_summary || '');
    if (aiText) {
      const m = aiText.match(/([A-Z]{2,}[0-9A-Za-z-]{4,})\s+Validated/);
      if (m) return m[1];
      const mLP = aiText.match(/(LP[A-Za-z0-9-]+)/);
      if (mLP) return mLP[1];
      const mBS = aiText.match(/(BS[0-9]{5,})/i);
      if (mBS) return mBS[1];
    }
    return '';
  })();

  const allMatchedPurchases = state.purchases.filter(p => {
    const pInvNo = String(p.party_inv_no || '').trim();
    const pOurBill = String(p.present_our_invoice || p.our_bill_no || '').trim();
    const matchByInvNo = invNoStr && pInvNo && pInvNo === invNoStr;
    const matchByOurBill = ourBillNoResolved && pOurBill && pOurBill === ourBillNoResolved;
    return matchByInvNo || matchByOurBill;
  });

  const coalesceField = (key) =>
    purchase[key] ||
    allMatchedPurchases.map(p => p[key]).find(v => v && String(v).trim() !== '' && v !== '-') ||
    (matchingInv && matchingInv[key]) ||
    '';

  const coalescedProject      = coalesceField('project');
  const coalescedProjectCode  = coalesceField('project_code');
  const coalescedDeparment    = coalesceField('deparment');
  const coalescedDepermentCode = coalesceField('deperment_code');
  const coalescedTaxCritaria  = coalesceField('tax_critaria');
  const coalescedTaxCritariaName = coalesceField('tax_critaria_name');
  const coalescedServiceAccName = coalesceField('service_acc_name');
  const coalescedServiceAccCode = coalesceField('service_acc_code');
  const coalescedExpenseAccName = coalesceField('expense_acc_name');
  const coalescedExpenseAccCode = coalesceField('expense_acc_code');
  const coalescedSubAccName   = coalesceField('sub_acc_name');
  const coalescedSubAccCode   = coalesceField('sub_acc_code');
  const coalescedSacCode      = coalesceField('sac_code');
  const coalescedSeries       = coalesceField('series');
  const coalescedDivCode      = coalesceField('div_code');
  const coalescedAddonCode    = coalesceField('addon_code_str');
  const coalescedStaxCode     = coalesceField('stax_code_str');
  const coalescedOurRegAddr   = coalesceField('our_reg_addr');

  const fields = [
    { label: "Invoice Number", key: "party_inv_no", value: purchase.party_inv_no, type: "text" },
    { label: "Posting Date", key: "party_inv_date", value: purchase.party_inv_date, type: "date" },
    { label: "FO Number", key: "fo_no", value: foNo, type: "text" },
    { label: "FO Rate", key: "fo_rate", value: foRate, type: "number" },
    { label: "FO Qty", key: "fo_qty", value: foQty, type: "number" },
    { label: "FO Order Value (₹)", key: "fo_order_value", value: foOrderValue, type: "number" },
    { label: "Supplier Party", key: "party_name", value: purchase.party_name, type: "text" },
    { label: "Our Registration Address", key: "our_reg_addr", value: coalescedOurRegAddr, type: "text" },
    { label: "Tnature", key: "expense_acc_name", value: coalescedExpenseAccName, type: "text" },
    { label: "Expense Account Code", key: "expense_acc_code", value: coalescedExpenseAccCode, type: "text" },
    { label: "Sub Ledger Account", key: "sub_acc_name", value: coalescedSubAccName, type: "text" },
    { label: "Sub Account Code", key: "sub_acc_code", value: coalescedSubAccCode, type: "text" },
    { label: "Service Account", key: "service_acc_name", value: coalescedServiceAccName, type: "text" },
    { label: "Service Account Code", key: "service_acc_code", value: coalescedServiceAccCode, type: "text" },
    { label: "SAC Code", key: "sac_code", value: coalescedSacCode, type: "text" },
    { label: "Series", key: "series", value: coalescedSeries, type: "text" },
    { label: "Division", key: "div_code", value: coalescedDivCode, type: "text" },
    { label: "Addon Code", key: "addon_code_str", value: coalescedAddonCode, type: "text" },
    { label: "GST State Code", key: "stax_code_str", value: coalescedStaxCode, type: "text" },
    { label: "Consolidated Freight (₹)", key: "bill_freight_val", value: totalFreight, type: "number" },
    { label: "ST Charges (₹)", key: "st_charges", value: stCharges, type: "number" },
    { label: "Consolidated Net Payable (₹)", key: "taxable_value", value: valueAfterTds, type: "number" },
    { label: "Invoice Value (₹)", key: "net_payable", value: netAfterGst, type: "number" },
    { label: "TDS Percentage", key: "tds_percent", value: purchase.tds_percent, type: "number" },
    { label: "RCM Percentage", key: "rcm", value: purchase.rcm, type: "select", options: [
      { label: "5%", value: 0.05 },
      { label: "0%", value: 0 },
      { label: "12%", value: 0.12 }
    ]},
    // { label: "Project", key: "project", value: coalescedProject, type: "text" },
    // { label: "Project Code", key: "project_code", value: coalescedProjectCode, type: "text" },
    // { label: "Department", key: "deparment", value: coalescedDeparment, type: "text" },
    // { label: "Department Code", key: "deperment_code", value: coalescedDepermentCode, type: "text" },
    // { label: "Tax Criteria"c, key: "tax_critaria", value: coalescedTaxCritaria, type: "text" },
    // { label: "Tax Criteria Name", key: "tax_critaria_name", value: coalescedTaxCritariaName, type: "text" }
  ];

  fields.forEach(f => {
    // Read only view HTML
    const isFullWidth = f.key === 'ai_summary';
    const roVal = f.type === 'number' ? 
      (f.key === 'tds_percent' ? `${parseFloat(((f.value ?? 0) * 100).toFixed(4))}%` : 
       f.key === 'fo_qty' ? (f.value || 0) : 
       f.key === 'fo_rate' ? formatRate(f.value) : 
       formatCurrency(f.value)) : 
      (f.key === 'rcm' ? `${Math.round(f.value*100)}%` : 
       (f.type === 'date' ? formatDateToDDMMYYYY(f.value) : f.value || '-'));
    const valHtml = f.key === 'ai_summary' ? renderRichAiSummary(f.value) : escapeHtml(roVal);
    container.innerHTML += `
      <div class="read-only-field ${isFullWidth ? 'col-span-2' : ''}" ${isFullWidth ? 'style="grid-column: span 2;"' : ''}>
        <label>${f.label}</label>
        <div class="value" style="${isFullWidth ? 'background: var(--bg-darker); padding: 12px; border-radius: 6px; max-height: 450px; overflow-y: auto;' : ''}">${valHtml}</div>
      </div>
    `;

    // Edit form inputs HTML
    let inputHtml = '';
    if (f.type === 'select') {
      inputHtml = `<select name="pur_${f.key}" class="form-control">`;
      f.options.forEach(opt => {
        const sel = opt.value === f.value ? 'selected' : '';
        inputHtml += `<option value="${opt.value}" ${sel}>${opt.label}</option>`;
      });
      inputHtml += `</select>`;
    } else if (f.type === 'textarea') {
      inputHtml = `<textarea name="pur_${f.key}" class="form-control" rows="12" style="font-family: monospace; font-size: 0.925rem; line-height: 1.5; padding: 12px; background: var(--bg-darker); border-color: rgba(255,255,255,0.1); color: var(--text-main);">${escapeHtml(f.value || '')}</textarea>`;
    } else {
      inputHtml = `<input type="${f.type}" name="pur_${f.key}" value="${f.type === 'date' ? normalizeToISODate(f.value) : escapeHtml(String(f.value ?? ''))}" class="form-control" ${f.type === 'number' ? 'step="any"' : ''}>`;
    }

    editForm.innerHTML += `
      <div class="form-group ${isFullWidth ? 'col-span-2' : ''}" ${isFullWidth ? 'style="grid-column: span 2;"' : ''}>
        <label>${f.label}</label>
        ${inputHtml}
      </div>
    `;
  });

  const purchasePdfSection = document.getElementById('modal-purchase-pdf-section');
  const purchasePdfContainer = document.getElementById('modal-purchase-pdf-attachment-status');

  if (purchasePdfSection && purchasePdfContainer) {
    if (purchase && purchase.pdf_url) {
      purchasePdfSection.style.display = 'block';
      const embedUrl = getGoogleDriveEmbedUrl(purchase.pdf_url);
      purchasePdfContainer.innerHTML = `
        <div style="border-radius: 8px; overflow: hidden; border: 1px solid rgba(255,255,255,0.12); margin-bottom: 10px; height: 320px;">
          <iframe src="${escapeHtml(embedUrl)}" style="width: 100%; height: 100%; border: none; display: block;"></iframe>
        </div>
        <div class="pdf-attachment-card">
          <div class="pdf-attachment-info">
            <i data-lucide="file-text" style="color: var(--accent-red); width: 24px; height: 24px;"></i>
            <div class="pdf-attachment-meta">
              <p>purchase_${escapeHtml(purchase.party_inv_no || 'attachment')}.pdf</p>
              <span>Linked to Google Drive</span>
            </div>
          </div>
          <div class="pdf-attachment-actions" style="display: flex; gap: 8px;">
            <a href="${purchase.pdf_url}" target="_blank" class="btn btn-secondary btn-xs"><i data-lucide="external-link"></i> View PDF</a>
            <button class="btn btn-purple btn-xs" id="btn-reprocess-purchase-pdf" style="background-color: var(--accent-purple); color: white; border: none; display: flex; align-items: center; gap: 4px;"><i data-lucide="refresh-cw"></i> Reprocess</button>
          </div>
        </div>
      `;

      // Add reprocess listener
      const reprocessBtn = document.getElementById('btn-reprocess-purchase-pdf');
      if (reprocessBtn) {
        reprocessBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          handleReprocessPDF(purchase.pdf_url, purchase.party_inv_no, 'purchase');
        });
      }
    } else {
      purchasePdfSection.style.display = 'none';
      purchasePdfContainer.innerHTML = '';
    }
  }

  // Shifted AI Summary containers rendering in Left Pane
  const aiSummarySection = document.getElementById('modal-ai-summary-section');
  const summaryView = document.getElementById('modal-ai-summary-view');
  const summaryEdit = document.getElementById('modal-ai-summary-edit-form');

  if (aiSummarySection) {
    if (!purchase) {
      aiSummarySection.style.display = 'none';
    } else {
      aiSummarySection.style.display = 'block';
      if (summaryView && summaryEdit) {
        const aiSummaryValue = purchase.ai_summary || '';
        summaryView.innerHTML = renderRichAiSummary(aiSummaryValue);
        summaryEdit.innerHTML = `
          <div class="form-group" style="margin-top: 10px;">
            <textarea name="pur_ai_summary" class="form-control" rows="12" style="font-family: monospace; font-size: 0.925rem; line-height: 1.5; padding: 12px; background: var(--bg-darker); border-color: rgba(255,255,255,0.1); color: var(--text-main); width: 100%; box-sizing: border-box;">${escapeHtml(aiSummaryValue)}</textarea>
          </div>
        `;
      }
    }
  }
}

function toggleEditMode(editActive) {
  const invView = document.getElementById('invoice-details-view');
  const invEdit = document.getElementById('invoice-details-edit-form');
  const purView = document.getElementById('purchase-details-view');
  const purEdit = document.getElementById('purchase-details-edit-form');

  const editInvBtn = document.getElementById('edit-invoice-pane-btn');
  const editPurBtn = document.getElementById('edit-purchase-pane-btn');
  
  const saveBtn = document.getElementById('save-edited-records-btn');
  const cancelBtn = document.getElementById('cancel-edit-btn');
  const printBtn = document.getElementById('print-invoice-btn');
  const deleteBtn = document.getElementById('delete-record-btn');

  const summaryView = document.getElementById('modal-ai-summary-view');
  const summaryEdit = document.getElementById('modal-ai-summary-edit-form');

  if (editActive) {
    invView.classList.add('hidden');
    invEdit.classList.remove('hidden');
    purView.classList.add('hidden');
    purEdit.classList.remove('hidden');

    if (summaryView) summaryView.classList.add('hidden');
    if (summaryEdit) summaryEdit.classList.remove('hidden');

    editInvBtn.classList.add('hidden');
    editPurBtn.classList.add('hidden');

    saveBtn.classList.remove('hidden');
    cancelBtn.classList.remove('hidden');
    printBtn.classList.add('hidden');
    deleteBtn.classList.add('hidden');
  } else {
    invView.classList.remove('hidden');
    invEdit.classList.add('hidden');
    purView.classList.remove('hidden');
    purEdit.classList.add('hidden');

    if (summaryView) summaryView.classList.remove('hidden');
    if (summaryEdit) summaryEdit.classList.add('hidden');

    editInvBtn.classList.remove('hidden');
    editPurBtn.classList.remove('hidden');

    saveBtn.classList.add('hidden');
    cancelBtn.classList.add('hidden');
    printBtn.classList.remove('hidden');
    deleteBtn.classList.remove('hidden');
  }
}

// Save detailed overrides from edit inputs or Raw JSON
function saveDetailFormOverrides() {
  const selectedId = state.selectedRecordId;
  const activeTabBtn = document.querySelector('.modal-tab-btn.active');
  const activeDetailTab = activeTabBtn ? activeTabBtn.dataset.detailTab : 'split-view';

  let invoice = null;
  let purchase = null;
  let invNumber = '';

  if (typeof selectedId === 'string' && (selectedId.startsWith('inv-') || selectedId.startsWith('pur-'))) {
    if (selectedId.startsWith('inv-')) {
      invoice = state.invoices.find(i => i.id === selectedId) || null;
      if (invoice) {
        invNumber = invoice.invoice_number;
        purchase = [...state.purchases].reverse().find(p => p.party_inv_no === invNumber && p.bill_freight_val === invoice.bill_freight_val)
                || [...state.purchases].reverse().find(p => p.party_inv_no === invNumber) || null;
      }
    } else {
      purchase = state.purchases.find(p => p.id === selectedId) || null;
      if (purchase) {
        invNumber = purchase.party_inv_no;
        invoice = [...state.invoices].reverse().find(i => i.invoice_number === invNumber && i.bill_freight_val === purchase.bill_freight_val)
               || [...state.invoices].reverse().find(i => i.invoice_number === invNumber) || null;
      }
    }
  } else {
    invNumber = selectedId;
    invoice = [...state.invoices].reverse().find(i => i.invoice_number === invNumber) || null;
    purchase = [...state.purchases].reverse().find(p => p.party_inv_no === invNumber) || null;
  }

  if (activeDetailTab === 'raw-json-view') {
    // Save using Raw JSON overrides
    try {
      const invoiceJsonText = document.getElementById('modal-raw-invoice-json').value.trim();
      const purchaseJsonText = document.getElementById('modal-raw-purchase-json').value.trim();

      const parsedInvoices = invoiceJsonText ? JSON.parse(invoiceJsonText) : [];
      const parsedPurchases = purchaseJsonText ? JSON.parse(purchaseJsonText) : [];

      const invoiceArray = Array.isArray(parsedInvoices) ? parsedInvoices : [parsedInvoices];
      const purchaseArray = Array.isArray(parsedPurchases) ? parsedPurchases : [parsedPurchases];

      if (invoiceArray.length > 0 && !invoiceArray[0].invoice_number) {
        throw new Error("Invoice records must contain at least an 'invoice_number' attribute.");
      }
      if (purchaseArray.length > 0 && !purchaseArray[0].party_inv_no) {
        throw new Error("Purchase records must contain at least a 'party_inv_no' attribute.");
      }

      // Filter out old records and replace with new ones
      state.invoices = [
        ...state.invoices.filter(i => invoice ? i.id !== invoice.id : i.invoice_number !== invNumber),
        ...invoiceArray
      ];

      state.purchases = [
        ...state.purchases.filter(p => purchase ? p.id !== purchase.id : p.party_inv_no !== invNumber),
        ...purchaseArray
      ];

      // Update current index selected
      if (invoiceArray.length > 0) {
        state.selectedRecordId = invoiceArray[0].id || invoiceArray[0].invoice_number;
      } else if (purchaseArray.length > 0) {
        state.selectedRecordId = purchaseArray[0].id || purchaseArray[0].party_inv_no;
      }

      saveToLocalStorage();

      // Trigger writebacks to Google Sheets database
      if (invoiceArray.length > 0) {
        sendSheetUpdate('invoice', invNumber, invoiceArray[0], invoiceArray[0], { includeLineItems: true });
      }
      if (purchaseArray.length > 0) {
        sendSheetUpdate('purchase', invNumber, purchaseArray[0], purchaseArray[0], { includeLineItems: true });
      }

      showToast("Raw JSON override applied successfully!", "success");
      openDetailedRecordModal(state.selectedRecordId);
      renderAllViews();

    } catch (err) {
      console.error(err);
      showToast(`JSON Override failed: ${err.message}`, "error");
    }
    return;
  }

  // Otherwise, save using Form input overrides (structured split pane)
  const getFormVal = (formId, name) => {
    let el = document.querySelector(`#${formId} [name="${name}"]`);
    if (!el) el = document.querySelector(`[name="${name}"]`);
    return el ? el.value : '';
  };

  // Modify invoice values
  let overrideInvNo = invNumber;
  if (invoice) {
    overrideInvNo = getFormVal('invoice-details-edit-form', 'inv_invoice_number') || invNumber;
    const overrideDate = getFormVal('invoice-details-edit-form', 'inv_invoice_date');
    const overrideBuyer = getFormVal('invoice-details-edit-form', 'inv_buyer_name');
    const overrideTransporter = getFormVal('invoice-details-edit-form', 'inv_transporter_name');
    const overrideGstin = getFormVal('invoice-details-edit-form', 'inv_transporter_gstin');
    const overridePlace = getFormVal('invoice-details-edit-form', 'inv_to_place_name');
    const overrideItem = getFormVal('invoice-details-edit-form', 'inv_item_name');
    const overrideFreight = parseFloat(getFormVal('invoice-details-edit-form', 'inv_bill_freight_val') || 0);
    const overrideStCharges = parseFloat(getFormVal('invoice-details-edit-form', 'inv_st_charges') || 0);
    const overrideTotalInvoiceVal = parseFloat(getFormVal('invoice-details-edit-form', 'inv_total_invoice_value') || 0);
    const overrideRcm = parseFloat(getFormVal('invoice-details-edit-form', 'inv_RCM') || 0);

    state.invoices = state.invoices.map(inv => {
      if (inv.id === invoice.id) {
        return {
          ...inv,
          invoice_number: overrideInvNo,
          invoice_date: overrideDate,
          party_name: overrideTransporter,
          buyer_name: overrideBuyer,
          transporter_name: overrideTransporter,
          transporter_gstin: overrideGstin,
          to_place_name: overridePlace,
          item_name: overrideItem,
          bill_freight_val: overrideFreight,
          st_charges: overrideStCharges,
          net_payable: overrideTotalInvoiceVal,
          total_invoice_value: overrideTotalInvoiceVal,
          RCM: overrideRcm,
          stax_code_str: getFormVal('invoice-details-edit-form', 'inv_stax_code_str').trim()
        };
      }
      return inv;
    });

    state.selectedRecordId = invoice.invoice_number;
  }

  // Modify Purchase values
  let overridePurNo = invNumber;
  if (purchase) {
    overridePurNo = getFormVal('purchase-details-edit-form', 'pur_party_inv_no') || overrideInvNo;
    const overrideDate = getFormVal('purchase-details-edit-form', 'pur_party_inv_date');
    const overrideSupplier = getFormVal('purchase-details-edit-form', 'pur_party_name');
    const overrideExpense = getFormVal('purchase-details-edit-form', 'pur_expense_acc_name');
    const overrideSub = getFormVal('purchase-details-edit-form', 'pur_sub_acc_name');
    const overrideService = getFormVal('purchase-details-edit-form', 'pur_service_acc_name');
    const overrideSac = getFormVal('purchase-details-edit-form', 'pur_sac_code');
    const overrideFreight = parseFloat(getFormVal('purchase-details-edit-form', 'pur_bill_freight_val') || 0);
    const overrideStCharges = parseFloat(getFormVal('purchase-details-edit-form', 'pur_st_charges') || 0);
    const overrideTaxable = parseFloat(getFormVal('purchase-details-edit-form', 'pur_taxable_value') || 0);
    const overrideNet = parseFloat(getFormVal('purchase-details-edit-form', 'pur_net_payable') || 0);
    const overrideTds = parsePercentValue(getFormVal('purchase-details-edit-form', 'pur_tds_percent') || 0);
    const overrideRcm = parseFloat(getFormVal('purchase-details-edit-form', 'pur_rcm') || 0);
    const overrideTotalInv = parseFloat(getFormVal('purchase-details-edit-form', 'pur_total_invoice_value') || 0);
    const overrideAiSummary = getFormVal('purchase-details-edit-form', 'pur_ai_summary');
    const overrideProject = getFormVal('purchase-details-edit-form', 'pur_project');
    const overrideProjectCode = getFormVal('purchase-details-edit-form', 'pur_project_code');
    const overrideDeparment = getFormVal('purchase-details-edit-form', 'pur_deparment');
    const overrideDepermentCode = getFormVal('purchase-details-edit-form', 'pur_deperment_code');
    const overrideTaxCritaria = getFormVal('purchase-details-edit-form', 'pur_tax_critaria');
    const overrideTaxCritariaName = getFormVal('purchase-details-edit-form', 'pur_tax_critaria_name');

    state.purchases = state.purchases.map(pur => {
      if (pur.id === purchase.id) {
        return {
          ...pur,
          party_inv_no: overridePurNo,
          party_inv_date: overrideDate,
          party_name: overrideSupplier,
          expense_acc_name: overrideExpense,
          sub_acc_name: overrideSub,
          service_acc_name: overrideService,
          sac_code: overrideSac,
          bill_freight_val: overrideFreight,
          st_charges: overrideStCharges,
          taxable_value: overrideTaxable,
          net_payable: overrideNet,
          tds_percent: overrideTds,
          rcm: overrideRcm,
          total_invoice_value: overrideTotalInv,
          ai_summary: overrideAiSummary,
          project: overrideProject,
          project_code: overrideProjectCode,
          deparment: overrideDeparment,
          deperment_code: overrideDepermentCode,
          tax_critaria: overrideTaxCritaria,
          tax_critaria_name: overrideTaxCritariaName,
          stax_code_str: getFormVal('purchase-details-edit-form', 'pur_stax_code_str').trim()
        };
      }
      return pur;
    });

    state.selectedRecordId = purchase.party_inv_no;
  }

  // Renaming linked entries on invoice number change to prevent broken matches
  if (invoice && purchase) {
    const finalNo = state.selectedRecordId === invoice.id ? overrideInvNo : overridePurNo;
    state.purchases = state.purchases.map(pur => {
      if (pur.id === purchase.id) {
        pur.party_inv_no = finalNo;
        pur.validated = true;
        pur.validation_timestamp = new Date().toISOString();
      }
      return pur;
    });
    state.invoices = state.invoices.map(inv => {
      if (inv.id === invoice.id) {
        inv.invoice_number = finalNo;
        inv.validated = true;
        inv.validation_timestamp = new Date().toISOString();
      }
      return inv;
    });
  } else {
    if (invoice) {
      state.invoices = state.invoices.map(inv => {
        if (inv.id === invoice.id) {
          inv.validated = true;
          inv.validation_timestamp = new Date().toISOString();
        }
        return inv;
      });
      const matchPur = state.purchases.find(p => p.party_inv_no === overrideInvNo);
      if (matchPur) matchPur.validated = true;
    }
    if (purchase) {
      state.purchases = state.purchases.map(pur => {
        if (pur.id === purchase.id) {
          pur.validated = true;
          pur.validation_timestamp = new Date().toISOString();
        }
        return pur;
      });
      const matchInv = state.invoices.find(i => i.invoice_number === overridePurNo);
      if (matchInv) matchInv.validated = true;
    }
  }

  // Trigger writebacks to Google Sheets database
  if (invoice) {
    const invoiceFields = {
      invoice_number: overrideInvNo,
      invoice_date: getFormVal('invoice-details-edit-form', 'inv_invoice_date'),
      party_name: getFormVal('invoice-details-edit-form', 'inv_transporter_name'),
      buyer_name: getFormVal('invoice-details-edit-form', 'inv_buyer_name'),
      transporter_name: getFormVal('invoice-details-edit-form', 'inv_transporter_name'),
      transporter_gstin: getFormVal('invoice-details-edit-form', 'inv_transporter_gstin'),
      to_place_name: getFormVal('invoice-details-edit-form', 'inv_to_place_name'),
      item_name: getFormVal('invoice-details-edit-form', 'inv_item_name'),
      bill_freight_val: parseFloat(getFormVal('invoice-details-edit-form', 'inv_bill_freight_val') || 0),
      st_charges: parseFloat(getFormVal('invoice-details-edit-form', 'inv_st_charges') || 0),
      net_payable: parseFloat(getFormVal('invoice-details-edit-form', 'inv_total_invoice_value') || 0),
      total_invoice_value: parseFloat(getFormVal('invoice-details-edit-form', 'inv_total_invoice_value') || 0),
      RCM: parseFloat(getFormVal('invoice-details-edit-form', 'inv_RCM') || 0),
      stax_code_str: getFormVal('invoice-details-edit-form', 'inv_stax_code_str').trim()
    };
    sendSheetUpdate('invoice', invNumber, invoiceFields, invoice, { includeLineItems: true });
    logAuditEntry('Modal Form Save', 'invoice', overrideInvNo, 'Updated invoice details from modal edit form', 'SUCCESS');
  }

  if (purchase) {
    const purchaseFields = {
      party_inv_no: overridePurNo,
      party_inv_date: getFormVal('purchase-details-edit-form', 'pur_party_inv_date'),
      party_name: getFormVal('purchase-details-edit-form', 'pur_party_name'),
      expense_acc_name: getFormVal('purchase-details-edit-form', 'pur_expense_acc_name'),
      sub_acc_name: getFormVal('purchase-details-edit-form', 'pur_sub_acc_name'),
      service_acc_name: getFormVal('purchase-details-edit-form', 'pur_service_acc_name'),
      sac_code: getFormVal('purchase-details-edit-form', 'pur_sac_code'),
      bill_freight_val: parseFloat(getFormVal('purchase-details-edit-form', 'pur_bill_freight_val') || 0),
      st_charges: parseFloat(getFormVal('purchase-details-edit-form', 'pur_st_charges') || 0),
      taxable_value: parseFloat(getFormVal('purchase-details-edit-form', 'pur_taxable_value') || 0),
      net_payable: parseFloat(getFormVal('purchase-details-edit-form', 'pur_net_payable') || 0),
      tds_percent: parsePercentValue(getFormVal('purchase-details-edit-form', 'pur_tds_percent') || 0),
      rcm: parseFloat(getFormVal('purchase-details-edit-form', 'pur_rcm') || 0),
      total_invoice_value: parseFloat(getFormVal('purchase-details-edit-form', 'pur_total_invoice_value') || 0),
      ai_summary: getFormVal('purchase-details-edit-form', 'pur_ai_summary'),
      project: getFormVal('purchase-details-edit-form', 'pur_project'),
      project_code: getFormVal('purchase-details-edit-form', 'pur_project_code'),
      deparment: getFormVal('purchase-details-edit-form', 'pur_deparment'),
      deperment_code: getFormVal('purchase-details-edit-form', 'pur_deperment_code'),
      tax_critaria: getFormVal('purchase-details-edit-form', 'pur_tax_critaria'),
      tax_critaria_name: getFormVal('purchase-details-edit-form', 'pur_tax_critaria_name'),
      stax_code_str: getFormVal('purchase-details-edit-form', 'pur_stax_code_str').trim()
    };
    sendSheetUpdate('purchase', invNumber, purchaseFields, purchase, { includeLineItems: true });
    logAuditEntry('Modal Form Save', 'purchase', overridePurNo, 'Updated purchase details from modal edit form', 'SUCCESS');
  }

  saveToLocalStorage();
  showToast("Record parameters successfully saved!", "success");
  
  // Re-open/refresh modal
  openDetailedRecordModal(state.selectedRecordId);
  renderAllViews();
}

function formatToISTDateString(dateInput) {
  const date = new Date(dateInput);
  if (isNaN(date.getTime())) return '';

  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    hour12: false
  });
  
  const parts = dtf.formatToParts(date);
  const val = {};
  parts.forEach(p => val[p.type] = p.value);

  const pad = (n) => String(n).padStart(2, '0');
  const dayStr = val.weekday;
  const monthStr = val.month;
  const dayNum = val.day;
  const yearStr = val.year;
  const timeStr = `${pad(val.hour)}:${pad(val.minute)}:${pad(val.second)}`;
  
  return `${dayStr} ${monthStr} ${dayNum} ${yearStr} ${timeStr} GMT+0530 (India Standard Time)`;
}

// In-place patch of state array for a targeted single-row update (zero full-table download)
function patchSingleRecordInState(type, searchVal, updatedRecord) {
  if (!updatedRecord) return;
  const cleanVal = String(searchVal).trim().toLowerCase();
  if (updatedRecord.array) updatedRecord.array = cleanRawArray(updatedRecord.array);
  let parsedArray = {};
  try {
    if (updatedRecord.array) parsedArray = JSON.parse(updatedRecord.array);
  } catch (e) {}

  if (type === 'purchase') {
    const idx = state.purchases.findIndex(p =>
      String(p.party_inv_no || '').trim().toLowerCase() === cleanVal ||
      String(p.id || '').trim().toLowerCase().includes(cleanVal)
    );
    if (idx !== -1) {
      state.purchases[idx] = {
        ...state.purchases[idx],
        ...updatedRecord,
        _rawArray: updatedRecord.array || state.purchases[idx]._rawArray,
        tds_percent: parsePercentValue(updatedRecord.tds_percent ?? parsedArray.tds_percent ?? state.purchases[idx].tds_percent),
        tds_value: parseNumericValue(updatedRecord.tds_value ?? parsedArray.tds_value ?? state.purchases[idx].tds_value),
        bill_freight_val: parseNumericValue(updatedRecord.bill_freight_val ?? parsedArray.bill_freight_val ?? state.purchases[idx].bill_freight_val),
        taxable_value: parseNumericValue(updatedRecord.taxable_value ?? parsedArray.taxable_value ?? state.purchases[idx].taxable_value),
        net_payable: parseNumericValue(updatedRecord.net_payable ?? parsedArray.net_payable ?? state.purchases[idx].net_payable),
        validated: String(updatedRecord.validated || parsedArray.validated || state.purchases[idx].validated).toLowerCase() === 'true'
      };
      saveToLocalStorage();
      console.log(`⚡ Targeted in-place update for purchase ${searchVal} applied cleanly.`);
    }
  } else {
    const idx = state.invoices.findIndex(i =>
      String(i.invoice_number || i.party_inv_no || i.our_bill_no || '').trim().toLowerCase() === cleanVal ||
      String(i.id || '').trim().toLowerCase().includes(cleanVal)
    );
    if (idx !== -1) {
      state.invoices[idx] = {
        ...state.invoices[idx],
        ...updatedRecord,
        _rawArray: updatedRecord.array || state.invoices[idx]._rawArray,
        validated: String(updatedRecord.validated || parsedArray.validated || state.invoices[idx].validated).toLowerCase() === 'true',
        validation_timestamp: updatedRecord.validation_timestamp || parsedArray.validation_timestamp || state.invoices[idx].validation_timestamp
      };
      saveToLocalStorage();
      console.log(`⚡ Targeted in-place update for invoice ${searchVal} applied cleanly.`);
    }
  }
}

// Global helper to view real-time DB metrics from developer console
window.getDbMetrics = async () => {
  try {
    const res = await safeFetch(`${SERVER_BASE_URL}/api/db-metrics`);
    const data = await res.json();
    console.table(data.metrics.queryBreakdownLastMinute);
    console.log('Database Query Metrics (Sliding 60s window):', data.metrics);
    return data.metrics;
  } catch (e) {
    console.error('Could not fetch DB metrics:', e);
  }
};

async function sendSheetUpdate(type, partyInvNo, fields, record = null, options = {}) {
  if (!partyInvNo) return;
  
  const mappedUpdates = {};
  Object.entries(fields).forEach(([key, val]) => {
    let mappedKey = key;
    if (type === 'purchase') {
      if (key === 'st_charges') mappedKey = 'total_st_charges';
      if (key === 'ai_summary') mappedKey = 'AI SUMMRY';
    } else if (type === 'invoice') {
      if (key === 'invoice_number') mappedKey = 'party_inv_no';
      if (key === 'invoice_date') mappedKey = 'party_inv_date';
    }
    mappedUpdates[mappedKey] = val;
  });



  // Use unique identifiers to support duplicate bill/invoice numbers (e.g. split LRs)
  let searchCol = 'party_inv_no';
  let searchVal = partyInvNo;

  if (type === 'invoice') {
    if (record && record.party_inv_no) {
      searchCol = 'party_inv_no';
      searchVal = record.party_inv_no;
    } else if (record && record.invoice_number) {
      searchCol = 'party_inv_no';
      searchVal = record.invoice_number;
    } else if (record && record.our_bill_no) {
      searchCol = 'our_bill_no';
      searchVal = record.our_bill_no;
    }
  } else if (type === 'purchase') {
    if (record && record.party_inv_no) {
      searchCol = 'party_inv_no';
      searchVal = record.party_inv_no;
    } else if (record && record.present_our_invoice && String(record.present_our_invoice).trim() !== '') {
      searchCol = 'present_our_invoice';
      searchVal = String(record.present_our_invoice).trim();
    }
  }

  // Include line_items ONLY when explicitly requested (full-record saves).
  // Single-field updates must never overwrite line_items in the sheet.
  if (options.includeLineItems && record && record.line_items && Array.isArray(record.line_items)) {
    mappedUpdates.line_items = record.line_items;
  }

  // Keep the sheet's array JSON in sync: merge the edited fields into it.
  // (Skip when the caller already provided an explicit array payload.)
  if (record && record._rawArray && !('array' in fields)) {
    try {
      const arrObj = JSON.parse(record._rawArray);
      const arrayKeyMap = {
        cgst: 'cgst_amount',
        sgst: 'sgst_amount',
        igst: 'igst_amount',
        'AI SUMMRY': 'ai_summary',
        total_st_charges: 'st_charges',
        party_inv_no: 'invoice_number',
        party_inv_date: 'invoice_date'
      };
      Object.entries(mappedUpdates).forEach(([k, v]) => {
        if (k === 'line_items') return;
        arrObj[arrayKeyMap[k] || k] = v;
      });
      if (options.includeLineItems && record.line_items && Array.isArray(record.line_items)) {
        arrObj.line_items = record.line_items;
      }
      mappedUpdates.array = JSON.stringify(arrObj);
    } catch (e) {
      console.warn('Could not rebuild array JSON for sheet update:', e);
    }
  }

  const payload = {
    sheetName: type === 'invoice' ? 'Invoice_Items' : 'Purchase_data',
    searchColumn: searchCol,
    searchValue: searchVal,
    updates: mappedUpdates
  };

  console.log(`Sending sheet update for ${type}:`, payload);

  try {
    const res = await safeFetch(`${SERVER_BASE_URL}/api/update-record`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const result = await res.json();
    if (result.success || result.status === 'success') {
      if (result.updatedRecord) {
        patchSingleRecordInState(type, searchVal, result.updatedRecord);
      }
      if (!options.silent) showToast("Spreadsheet updated successfully!", "success");
    } else {
      throw new Error(result.message || 'unknown response');
    }
  } catch (e) {
    console.warn("Server proxy failed, trying direct browser writeback:", e);
    try {
      const directUrl = 'https://script.google.com/macros/s/AKfycbx50k2wz5EvlNHyZELG0lRQyb7Q8m7moeaEjDSbslWo36qyW0oBVduoCRkdU21A49L5/exec';
      await fetch(directUrl, {
        method: 'POST',
        mode: 'no-cors',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify(payload)
      });
      if (!options.silent) showToast("Spreadsheet updated directly!", "success");
    } catch (directError) {
      console.error("Direct update fallback failed:", directError);
      if (!options.silent) showToast("Could not sync edit to Google Sheets.", "warning");
    }
  }
}

async function deleteActiveRecord() {
  const key = state.selectedRecordId;
  await deleteInvoiceRecord(key);
  
  // Close modal
  document.getElementById('detail-modal').classList.remove('active');
}

async function deleteInvoiceRecord(target) {
  let record = null;
  let isInvoice = true;

  if (typeof target === 'object' && target !== null) {
    record = target;
    isInvoice = record.id.startsWith('inv-');
  } else if (typeof target === 'string') {
    if (target.startsWith('inv-')) {
      record = state.invoices.find(i => i.id === target);
      isInvoice = true;
    } else if (target.startsWith('pur-')) {
      record = state.purchases.find(p => p.id === target);
      isInvoice = false;
    }
  }

  if (!record) {
    showToast("Could not locate the specific record to delete.", "error");
    return;
  }

  const invoiceNumber = isInvoice ? record.invoice_number : record.party_inv_no;
  const vehicle = record.lorry_vehicle_no || '';
  const freight = record.bill_freight_val || 0;

  if (!confirm(`Are you sure you want to delete this specific row for invoice "${invoiceNumber}" (Vehicle: ${vehicle || 'N/A'}, Freight: ${formatCurrency(freight)})?`)) {
    return;
  }

  showToast(`Deleting specific row for invoice ${invoiceNumber} from Google Sheets...`, "warning");

  try {
    const response = await fetch(`${SERVER_BASE_URL}/api/delete-invoice`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        invoice_number: invoiceNumber,
        lorry_vehicle_no: vehicle,
        bill_freight_val: freight
      })
    });
    
    const result = await response.json();
    if (result.success) {
      showToast(`Record deleted from Google Sheets successfully!`, "success");
      
      // Filter out only this specific row by its unique ID
      if (isInvoice) {
        state.invoices = state.invoices.filter(i => i.id !== record.id);
        // Also remove matching purchase record if freight matches
        state.purchases = state.purchases.filter(p => !(String(p.party_inv_no) === String(invoiceNumber) && p.bill_freight_val === freight));
        
        state.rawInvoices = (state.rawInvoices || []).filter(i => {
          const invNo = i.invoice_number || i.party_inv_no;
          return !(String(invNo) === String(invoiceNumber) && i.bill_freight_val === freight);
        });
        state.rawPurchases = (state.rawPurchases || []).filter(p => {
          const pInvNo = p.party_inv_no || p.invoice_number;
          return !(String(pInvNo) === String(invoiceNumber) && p.bill_freight_val === freight);
        });
      } else {
        state.purchases = state.purchases.filter(p => p.id !== record.id);
        // Also remove matching invoice record if freight and vehicle match
        state.invoices = state.invoices.filter(i => !(String(i.invoice_number) === String(invoiceNumber) && i.bill_freight_val === freight));
        
        state.rawPurchases = (state.rawPurchases || []).filter(p => {
          const pInvNo = p.party_inv_no || p.invoice_number;
          return !(String(pInvNo) === String(invoiceNumber) && p.bill_freight_val === freight);
        });
        state.rawInvoices = (state.rawInvoices || []).filter(i => {
          const invNo = i.invoice_number || i.party_inv_no;
          return !(String(invNo) === String(invoiceNumber) && i.bill_freight_val === freight);
        });
      }

      saveToLocalStorage();
      await syncWithAPI(false);
    } else {
      showToast(`Spreadsheet delete failed: ${result.error || result.message || 'Unknown error'}`, "error");
    }
  } catch (err) {
    console.error(err);
    showToast(`Error deleting record: cannot reach backend server.`, "error");
  }
  
  renderAllViews();
}

async function validateActiveBill() {
  const selectedId = state.selectedRecordId;
  
  if (!selectedId) {
    showToast("No bill selected to validate", "error");
    return;
  }

  let invoice = null;
  let purchase = null;
  let invoiceNumber = '';

  if (typeof selectedId === 'string' && (selectedId.startsWith('inv-') || selectedId.startsWith('pur-'))) {
    if (selectedId.startsWith('inv-')) {
      invoice = state.invoices.find(i => i.id === selectedId) || null;
      if (invoice) {
        invoiceNumber = invoice.invoice_number;
        purchase = [...state.purchases].reverse().find(p => p.party_inv_no === invoiceNumber && p.bill_freight_val === invoice.bill_freight_val)
                || [...state.purchases].reverse().find(p => p.party_inv_no === invoiceNumber) || null;
      }
    } else {
      purchase = state.purchases.find(p => p.id === selectedId) || null;
      if (purchase) {
        invoiceNumber = purchase.party_inv_no;
        invoice = [...state.invoices].reverse().find(i => i.invoice_number === invoiceNumber && i.bill_freight_val === purchase.bill_freight_val)
               || [...state.invoices].reverse().find(i => i.invoice_number === invoiceNumber) || null;
      }
    }
  } else {
    invoiceNumber = selectedId;
    invoice = [...state.invoices].reverse().find(i => i.invoice_number === invoiceNumber) || null;
    purchase = [...state.purchases].reverse().find(p => p.party_inv_no === invoiceNumber) || null;
  }

  // Mark only the matched records as validated
  const nowStr = new Date().toISOString();
  if (invoice) {
    invoice.validated = true;
    invoice.validation_timestamp = nowStr;
    invoice._manually_edited = true;
    if (invoice._rawArray) {
      try {
        const arrObj = JSON.parse(invoice._rawArray);
        arrObj.validated = 'true';
        arrObj.validation_timestamp = nowStr;
        invoice._rawArray = JSON.stringify(arrObj);
      } catch (e) {}
    }
  }
  if (purchase) {
    purchase.validated = true;
    purchase.validation_timestamp = nowStr;
    purchase._manually_edited = true;
    if (purchase.ai_summary) {
      // Overwrite the failed section entirely to ensure 'Failed:\nNone (Manually Validated)' in the sheet (db)
      purchase.ai_summary = purchase.ai_summary
        .replace(/Status:\s*FAILED/i, 'Status: PASSED')
        .replace(/Failed:\s*[\s\S]*?(Warnings:|$)/i, 'Failed:\nNone (Manually Validated)\n\n$1')
        .replace(/\bfailed\s*:\s*\d+\b/i, 'Failed: 0')
        .replace(/✖/g, '✔');
    }
    if (purchase._rawArray) {
      try {
        const arrObj = JSON.parse(purchase._rawArray);
        arrObj.validated = 'true';
        arrObj.validation_timestamp = nowStr;
        if (purchase.ai_summary) arrObj.ai_summary = purchase.ai_summary;
        purchase._rawArray = JSON.stringify(arrObj);
      } catch (e) {}
    }
  }

  saveLocalOverrides();
  saveToLocalStorage();
  renderAllViews();

  showToast(`✓ Bill ${invoiceNumber} has been validated successfully!`, "success");

  // Push validation status globally back to Google Sheets database
  const updatePayload = {
    validated: 'true',
    validation_timestamp: nowStr
  };
  const purchasePayload = {
    ...updatePayload,
    ...(purchase && purchase.ai_summary ? { ai_summary: purchase.ai_summary } : {})
  };
  if (invoice) {
    sendSheetUpdate('invoice', invoice.invoice_number, updatePayload, invoice);
  }
  if (purchase) {
    sendSheetUpdate('purchase', purchase.party_inv_no, purchasePayload, purchase);
  }

  // Update the modal status badge
  const statusBadge = document.getElementById('modal-badge-status');
  if (statusBadge) {
    statusBadge.textContent = 'Validated';
    statusBadge.className = 'badge badge-green';
  }
  
  // Optionally close after validation
  setTimeout(() => {
    const modal = document.getElementById('detail-modal');
    if (modal) modal.classList.remove('active');
  }, 1800);
}

async function bulkValidateSelected(type = 'invoice') {
  let selector = '.invoice-row-chk:checked';
  if (type === 'purchase') selector = '.purchase-row-chk:checked';
  if (type === 'recon') selector = '.recon-row-chk:checked';

  const checkedBoxes = document.querySelectorAll(selector);
  if (!checkedBoxes || checkedBoxes.length === 0) {
    showToast("Please select at least one record to validate.", "warning");
    return;
  }

  const idsToValidate = Array.from(checkedBoxes).map(chk => chk.dataset.id || chk.dataset.no).filter(Boolean);
  if (idsToValidate.length === 0) {
    showToast("No valid record IDs selected.", "warning");
    return;
  }

  const nowStr = new Date().toISOString();
  let countValidated = 0;

  showToast(`Validating ${idsToValidate.length} selected bills...`, "warning");

  for (const id of idsToValidate) {
    let invoice = null;
    let purchase = null;
    let invoiceNumber = '';

    if (id.startsWith('inv-')) {
      invoice = state.invoices.find(i => i.id === id) || null;
      if (invoice) {
        invoiceNumber = invoice.invoice_number;
        const cleanNo = String(invoiceNumber).trim().toLowerCase();
        purchase = [...state.purchases].reverse().find(p => String(p.party_inv_no).trim().toLowerCase() === cleanNo && p.bill_freight_val === invoice.bill_freight_val)
                || [...state.purchases].reverse().find(p => String(p.party_inv_no).trim().toLowerCase() === cleanNo) || null;
      }
    } else if (id.startsWith('pur-')) {
      purchase = state.purchases.find(p => p.id === id) || null;
      if (purchase) {
        invoiceNumber = purchase.party_inv_no;
        const cleanNo = String(invoiceNumber).trim().toLowerCase();
        invoice = [...state.invoices].reverse().find(i => String(i.invoice_number).trim().toLowerCase() === cleanNo && i.bill_freight_val === purchase.bill_freight_val)
               || [...state.invoices].reverse().find(i => String(i.invoice_number).trim().toLowerCase() === cleanNo) || null;
      }
    } else {
      invoiceNumber = id;
      const cleanNo = String(invoiceNumber).trim().toLowerCase();
      invoice = [...state.invoices].reverse().find(i => String(i.invoice_number).trim().toLowerCase() === cleanNo) || null;
      purchase = [...state.purchases].reverse().find(p => String(p.party_inv_no).trim().toLowerCase() === cleanNo) || null;
    }

    if (invoice) {
      invoice.validated = true;
      invoice.validation_timestamp = nowStr;
      invoice._manually_edited = true;
    }
    if (purchase) {
      purchase.validated = true;
      purchase.validation_timestamp = nowStr;
      purchase._manually_edited = true;
      if (purchase.ai_summary) {
        purchase.ai_summary = purchase.ai_summary
          .replace(/Status:\s*FAILED/i, 'Status: PASSED')
          .replace(/Failed:\s*[\s\S]*?(Warnings:|$)/i, 'Failed:\nNone (Manually Validated)\n\n$1')
          .replace(/\bfailed\s*:\s*\d+\b/i, 'Failed: 0')
          .replace(/✖/g, '✔');
      }
    }

    const updatePayload = { validated: 'true', validation_timestamp: nowStr };
    const purchasePayload = {
      ...updatePayload,
      ...(purchase && purchase.ai_summary ? { ai_summary: purchase.ai_summary } : {})
    };

    if (invoice) sendSheetUpdate('invoice', invoice.invoice_number, updatePayload, invoice, { silent: true });
    if (purchase) sendSheetUpdate('purchase', purchase.party_inv_no, purchasePayload, purchase, { silent: true });

    countValidated++;
  }

  saveLocalOverrides();
  saveToLocalStorage();
  renderAllViews();

  showToast(`✓ Successfully validated ${countValidated} selected bills!`, "success");
}
window.bulkValidateSelected = bulkValidateSelected;

// ==========================================================================
// FORM ADD NEW RECORD LOGIC
// ==========================================================================
function submitNewManualRecord() {
  const form = document.getElementById('add-record-form');
  const formData = new FormData(form);

  const invoiceNumber = formData.get('invoice_number');
  const partyName = formData.get('party_name');

  if (!invoiceNumber || !partyName) {
    showToast("Please enter Invoice Number and Party Name.", "error");
    return;
  }

  // Create Invoice shipment entry
  const newInv = {
    id: `inv-manual-${Date.now()}`,
    invoice_number: invoiceNumber,
    invoice_date: formData.get('invoice_date'),
    party_name: partyName,
    buyer_name: formData.get('buyer_name'),
    transporter_name: partyName,
    transporter_gstin: '',
    to_place_name: '',
    address: '',
    item_name: '',
    drum_qty: '',
    lorry_vehicle_no: formData.get('lorry_vehicle_no'),
    bill_freight_val: parseFloat(formData.get('bill_freight_val') || 0),
    net_payable: parseFloat(formData.get('net_payable') || 0),
    RCM: parseFloat(formData.get('RCM') || 0),
    series: 'INWARD',
    div_code: 'UNIT1',
    line_items: []
  };

  // Create Purchase posting entry
  const newPur = {
    id: `pur-manual-${Date.now()}`,
    party_inv_no: invoiceNumber,
    party_inv_date: formData.get('invoice_date'),
    party_name: partyName,
    tnature: formData.get('tnature'),
    expense_acc_name: formData.get('expense_acc_name'),
    sub_acc_name: formData.get('sub_acc_name'),
    service_acc_name: formData.get('service_acc_name'),
    sac_code: formData.get('sac_code'),
    bill_freight_val: parseFloat(formData.get('bill_freight_val') || 0),
    taxable_value: parseFloat(formData.get('taxable_value') || 0),
    tds_percent: parseFloat(formData.get('tds_percent') || 0),
    net_payable: parseFloat(formData.get('net_payable') || 0),
    rcm: parseFloat(formData.get('RCM') || 0)
  };

  state.invoices.push(newInv);
  state.purchases.push(newPur);

  saveToLocalStorage();

  // Call Google Sheets writeback for both invoice and purchase manually created records
  const todayYYYYMMDD = (() => {
    const d = new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}${mm}${dd}`;
  })();

  sendSheetUpdate('invoice', invoiceNumber, {
    invoice_number: invoiceNumber,
    invoice_date: formData.get('invoice_date'),
    party_name: partyName,
    buyer_name: formData.get('buyer_name'),
    transporter_name: partyName,
    lorry_vehicle_no: formData.get('lorry_vehicle_no'),
    bill_freight_val: parseFloat(formData.get('bill_freight_val') || 0),
    net_payable: parseFloat(formData.get('net_payable') || 0),
    RCM: parseFloat(formData.get('RCM') || 0),
    upload_date: todayYYYYMMDD
  }, newInv);

  sendSheetUpdate('purchase', invoiceNumber, {
    party_inv_no: invoiceNumber,
    party_inv_date: formData.get('invoice_date'),
    party_name: partyName,
    tnature: formData.get('tnature'),
    expense_acc_name: formData.get('expense_acc_name'),
    sub_acc_name: formData.get('sub_acc_name'),
    service_acc_name: formData.get('service_acc_name'),
    sac_code: formData.get('sac_code'),
    bill_freight_val: parseFloat(formData.get('bill_freight_val') || 0),
    taxable_value: parseFloat(formData.get('taxable_value') || 0),
    tds_percent: parseFloat(formData.get('tds_percent') || 0),
    net_payable: parseFloat(formData.get('net_payable') || 0),
    rcm: parseFloat(formData.get('RCM') || 0),
    upload_date: todayYYYYMMDD
  }, newPur);

  showToast(`Record ${invoiceNumber} created!`, "success");

  // Close & reset
  document.getElementById('add-record-modal').classList.remove('active');
  form.reset();
  
  renderAllViews();
}

// ==========================================================================
// INTERACTIVE NAVIGATION, TABS & EVENTS SETUP
// ==========================================================================
function initTabs() {
  document.querySelectorAll('.menu-item').forEach(item => {
    item.addEventListener('click', (e) => {
      e.preventDefault();
      
      // Toggle sidebar focus
      document.querySelectorAll('.menu-item').forEach(i => i.classList.remove('active'));
      item.classList.add('active');

      // Toggle tab content display
      const tabId = item.dataset.tab;
      state.activeTab = tabId;

      document.querySelectorAll('.tab-content').forEach(tc => tc.classList.remove('active'));
      document.getElementById(`tab-${tabId}`).classList.add('active');
      
      renderAllViews();
    });
  });

  // Setup dashboard Warnings button redirect
  document.getElementById('view-all-reconciliations-btn').addEventListener('click', () => {
    document.querySelector('.menu-item[data-tab="reconciliation"]').click();
  });
}

function initThemeToggle() {
  const toggleBtn = document.getElementById('theme-toggle-btn');
  toggleBtn.addEventListener('click', () => {
    if (state.theme === 'dark') {
      state.theme = 'light';
      document.body.classList.remove('dark-theme');
      document.body.classList.add('light-theme');
    } else {
      state.theme = 'dark';
      document.body.classList.remove('light-theme');
      document.body.classList.add('dark-theme');
    }
    localStorage.setItem('app_theme', state.theme);
    showToast(`Switched to ${state.theme} mode.`, 'success');
    renderAllViews(); // redraw charts with style changes
  });
}

function initSettingsActions() {
  // Show server status in settings
  const statusEl = document.getElementById('settings-data-source');
  if (statusEl) {
    statusEl.textContent = `Node.js Server (port ${SERVER_BASE_URL.split(':')[2] || (SERVER_BASE_URL.startsWith('https') ? '443' : '80')})`;
  }

  // Clear database overrides
  document.getElementById('clear-local-cache-btn').addEventListener('click', () => {
    if (confirm("Reset database? This deletes all custom changes and manual overrides.")) {
      localStorage.removeItem('db_invoices');
      localStorage.removeItem('db_purchases');
      localStorage.removeItem('db_deleted_invoices');
      loadLocalDatabase();
      renderAllViews();
    }
  });

  // Download local database
  document.getElementById('download-json-backup-btn').addEventListener('click', () => {
    const databaseExport = {
      invoices: state.invoices,
      purchases: state.purchases,
      timestamp: new Date().toISOString()
    };
    const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(databaseExport, null, 2));
    const downloadAnchor = document.createElement('a');
    downloadAnchor.setAttribute("href",     dataStr);
    downloadAnchor.setAttribute("download", `invoice_database_backup_${Date.now()}.json`);
    document.body.appendChild(downloadAnchor);
    downloadAnchor.click();
    downloadAnchor.remove();
  });
}

function initUploadActions() {
  const select = document.getElementById('upload-link-invoice');
  const dropzone = document.getElementById('pdf-upload-dropzone');
  const fileInput = document.getElementById('pdf-file-input');
  const billTypeSelect = document.getElementById('upload-bill-type');
  const driveFolderLink = document.getElementById('open-drive-folder-link');

  if (!dropzone || !fileInput) return;

  if (billTypeSelect && driveFolderLink) {
    const sharedFolderUrl = 'https://drive.google.com/drive/folders/1gTwzZ76i7saaiEiM_cd09LSL1IiAospQ';
    driveFolderLink.href = sharedFolderUrl;
    billTypeSelect.addEventListener('change', () => {
      driveFolderLink.href = sharedFolderUrl;
    });
  }

  // Attach Bulk Queue Control Buttons
  const nextBatchBtn = document.getElementById('btn-force-next-batch');
  const pauseQueueBtn = document.getElementById('btn-toggle-pause-queue');
  const cancelQueueBtn = document.getElementById('btn-cancel-bulk-queue');

  if (nextBatchBtn) nextBatchBtn.addEventListener('click', forceNextBatch);
  if (pauseQueueBtn) pauseQueueBtn.addEventListener('click', togglePauseBulkQueue);
  if (cancelQueueBtn) cancelQueueBtn.addEventListener('click', cancelBulkQueue);

  // Click to browse
  dropzone.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    if (fileInput.files.length > 0) {
      handleUploadFiles(fileInput.files);
      fileInput.value = '';
    }
  });

  // Drag events
  let dragCounter = 0;

  dropzone.addEventListener('dragenter', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounter++;
    dropzone.classList.add('drag-active');
  });

  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });

  dropzone.addEventListener('dragleave', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounter--;
    if (dragCounter === 0) {
      dropzone.classList.remove('drag-active');
    }
  });

  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounter = 0;
    dropzone.classList.remove('drag-active');
    const files = e.dataTransfer.files;
    if (files.length > 0) {
      handleUploadFiles(files);
    }
  });
}

// ==========================================================================
// BULK BATCH UPLOAD QUEUE ENGINE (1 PDF per Batch + Webhook Signal Wait)
// ==========================================================================
let bulkQueue = {
  files: [],
  totalFiles: 0,
  batchSize: 1,
  currentBatchIndex: 0,
  completedCount: 0,
  failedCount: 0,
  isActive: false,
  isPaused: false,
  isWaitingForWebhook: false,
  batchUploadStartTime: 0,
  lastKnownNotificationId: null,
  pollingIntervalId: null
};

function handleUploadFiles(fileList) {
  const files = Array.from(fileList).filter(f => f.name.toLowerCase().endsWith('.pdf'));
  if (files.length === 0) {
    showToast("No valid PDF files selected.", "error");
    return;
  }

  const validFiles = files.filter(f => f.size <= 10 * 1024 * 1024);
  const oversizedCount = files.length - validFiles.length;
  if (oversizedCount > 0) {
    showToast(`${oversizedCount} file(s) exceeded the 10MB limit and were skipped.`, "warning");
  }

  if (validFiles.length === 0) return;

  startBulkBatchQueue(validFiles);
}

function startBulkBatchQueue(filesList) {
  bulkQueue.files = filesList;
  bulkQueue.totalFiles = filesList.length;
  bulkQueue.batchSize = 1;
  bulkQueue.currentBatchIndex = 0;
  bulkQueue.completedCount = 0;
  bulkQueue.failedCount = 0;
  bulkQueue.isActive = true;
  bulkQueue.isPaused = false;
  bulkQueue.isWaitingForWebhook = false;
  bulkQueue.batchUploadStartTime = 0;

  showToast(`Started Bulk Queue for ${filesList.length} PDFs (1 PDF per batch).`, "info");
  
  const queueCard = document.getElementById('bulk-queue-control-card');
  if (queueCard) queueCard.classList.remove('hidden');

  updateBulkQueueUI();
  startWebhookNotificationPoller();
  executeCurrentBatch();
}

async function executeCurrentBatch() {
  if (!bulkQueue.isActive || bulkQueue.isPaused) return;

  const totalBatches = Math.ceil(bulkQueue.totalFiles / bulkQueue.batchSize);
  const batchIdx = bulkQueue.currentBatchIndex;

  if (batchIdx >= totalBatches || bulkQueue.completedCount >= bulkQueue.totalFiles) {
    completeBulkBatchQueue();
    return;
  }

  const startOffset = batchIdx * bulkQueue.batchSize;
  const batchFiles = bulkQueue.files.slice(startOffset, startOffset + bulkQueue.batchSize);

  if (batchFiles.length === 0) {
    completeBulkBatchQueue();
    return;
  }

  bulkQueue.isWaitingForWebhook = false;
  bulkQueue.batchUploadStartTime = Date.now();

  updateBulkQueueUI(`Uploading PDF ${batchIdx + 1}/${totalBatches} (${batchFiles[0].name})...`);

  // Upload 1 PDF
  const uploadPromises = batchFiles.map(file => uploadSingleFileToDrive(file));

  try {
    const results = await Promise.all(uploadPromises);
    results.forEach(res => {
      if (res.success) bulkQueue.completedCount++;
      else bulkQueue.failedCount++;
    });
  } catch (err) {
    console.error("Error in batch upload:", err);
  }

  if (!bulkQueue.isActive) return;

  if (bulkQueue.completedCount + bulkQueue.failedCount >= bulkQueue.totalFiles) {
    completeBulkBatchQueue();
    return;
  }

  // PAUSE and WAIT for Webhook Signal POST (/excutedSucess, /agentError, or /notfound)
  bulkQueue.isWaitingForWebhook = true;
  bulkQueue.batchUploadStartTime = Date.now();
  updateBulkQueueUI(`PDF ${batchIdx + 1} Uploaded. Waiting for N8N webhook callback...`);

  showToast(`PDF ${batchIdx + 1} uploaded to Drive. Waiting for processing POST callback...`, "warning");
}

function uploadSingleFileToDrive(file, maxRetries = 3) {
  let attempts = 0;

  const attemptUpload = () => {
    return new Promise((resolve) => {
      attempts++;
      const uploadSelect = document.getElementById('upload-link-invoice');
      const invoiceNumber = uploadSelect ? uploadSelect.value : 'UNKNOWN';
      const billType = document.getElementById('upload-bill-type')?.value || 'interlock';

      const formData = new FormData();
      formData.append('file', file);
      formData.append('invoiceNumber', invoiceNumber);
      formData.append('billType', billType);

      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${SERVER_BASE_URL}/upload`, true);
      xhr.setRequestHeader('ngrok-skip-browser-warning', 'true');

      xhr.addEventListener('load', async () => {
        try {
          const data = JSON.parse(xhr.responseText);
          if (data.success) {
            showToast(`${file.name} uploaded to Google Drive!`, 'success');
            addUploadLog(file.name, 'success', data.fileUrl || '');

            const uploadedEntry = {
              id: `uploaded-${Date.now()}-${Math.random().toString(36).substr(2,4)}`,
              title: file.name,
              url: data.fileUrl || '',
              source: 'Bulk Batch Queue',
              recordId: invoiceNumber || 'General',
              filename: file.name,
              uploadedAt: new Date().toISOString()
            };

            state.uploadedPdfs = [uploadedEntry, ...state.uploadedPdfs.filter(item => !(item.url === uploadedEntry.url && item.title === uploadedEntry.title))];
            mergeUploadedPdfsFromRecords();
            saveToLocalStorage();
            renderAllViews();
            resolve({ success: true, file, data });
          } else {
            if (attempts < maxRetries && bulkQueue.isActive) {
              console.warn(`Retry upload attempt ${attempts}/${maxRetries} for ${file.name}`);
              setTimeout(async () => {
                const retryRes = await attemptUpload();
                resolve(retryRes);
              }, 2000);
            } else {
              showToast(`Upload failed for ${file.name}: ${data.error || 'unknown error'}`, 'error');
              addUploadLog(file.name, 'error');
              resolve({ success: false, file, error: data.error });
            }
          }
        } catch (err) {
          if (attempts < maxRetries && bulkQueue.isActive) {
            setTimeout(async () => {
              const retryRes = await attemptUpload();
              resolve(retryRes);
            }, 2000);
          } else {
            showToast(`Upload failed for ${file.name}`, 'error');
            addUploadLog(file.name, 'error');
            resolve({ success: false, file, error: err.message });
          }
        }
      });

      xhr.addEventListener('error', async () => {
        if (attempts < maxRetries && bulkQueue.isActive) {
          setTimeout(async () => {
            const retryRes = await attemptUpload();
            resolve(retryRes);
          }, 2000);
        } else {
          showToast(`Upload failed for ${file.name} — server unreachable`, 'error');
          addUploadLog(file.name, 'error');
          resolve({ success: false, file, error: 'network_error' });
        }
      });

      xhr.send(formData);
    });
  };

  return attemptUpload();
}

// Web Worker for Background Tab Resilience (Exempt from Browser Timer Throttling)
let bgWorker = null;

function initBackgroundQueueWorker() {
  if (bgWorker) return bgWorker;

  const workerCode = `
    let pollingInterval = null;
    let baseUrl = '';
    let batchStartTime = 0;
    let lastKnownId = null;

    self.onmessage = function(e) {
      const { action, payload } = e.data;
      if (action === 'START') {
        baseUrl = payload.baseUrl;
        batchStartTime = payload.batchStartTime;
        lastKnownId = payload.lastKnownId;

        if (pollingInterval) clearInterval(pollingInterval);
        pollingInterval = setInterval(checkNotification, 1200);
      } else if (action === 'STOP') {
        if (pollingInterval) clearInterval(pollingInterval);
        pollingInterval = null;
      }
    };

    async function checkNotification() {
      try {
        const res = await fetch(baseUrl + '/api/agent-notification?_=' + Date.now(), {
          headers: { 'ngrok-skip-browser-warning': 'true' }
        });
        if (!res.ok) return;
        const data = await res.json();
        if (data && data.success && data.notification) {
          const notif = data.notification;
          if (notif.id !== lastKnownId && notif.timestamp >= batchStartTime) {
            lastKnownId = notif.id;
            self.postMessage({ type: 'WEBHOOK_SIGNAL', notification: notif });
          }
        }
      } catch (err) {
        // Ignore background network blips
      }
    }
  `;

  try {
    const blob = new Blob([workerCode], { type: 'application/javascript' });
    bgWorker = new Worker(URL.createObjectURL(blob));
    bgWorker.onmessage = (e) => {
      if (e.data && e.data.type === 'WEBHOOK_SIGNAL') {
        handleWebhookSignalReceived(e.data.notification);
      }
    };
  } catch (err) {
    console.warn("Web Worker fallback to main thread poller:", err.message);
  }
  return bgWorker;
}

function handleWebhookSignalReceived(notif) {
  if (!bulkQueue.isActive) return;
  if (notif.id === bulkQueue.lastKnownNotificationId) return;

  bulkQueue.lastKnownNotificationId = notif.id;
  console.log("Received new webhook signal during bulk queue wait:", notif);

  const msgEl = document.getElementById('bulk-queue-webhook-message');
  if (msgEl) {
    msgEl.textContent = `Signal Received [${notif.endpoint || ''}]: ${notif.message}`;
  }

  if (bulkQueue.isWaitingForWebhook && !bulkQueue.isPaused) {
    showToast(`Webhook signal received (${notif.endpoint || 'N8N'})! Resuming next PDF...`, "success");
    bulkQueue.isWaitingForWebhook = false;
    bulkQueue.currentBatchIndex++;
    
    setTimeout(() => {
      executeCurrentBatch();
    }, 1000);
  }
}

function startWebhookNotificationPoller() {
  const worker = initBackgroundQueueWorker();
  if (worker) {
    worker.postMessage({
      action: 'START',
      payload: {
        baseUrl: SERVER_BASE_URL,
        batchStartTime: bulkQueue.batchUploadStartTime,
        lastKnownId: bulkQueue.lastKnownNotificationId
      }
    });
  }

  if (bulkQueue.pollingIntervalId) clearInterval(bulkQueue.pollingIntervalId);

  bulkQueue.pollingIntervalId = setInterval(async () => {
    if (!bulkQueue.isActive) {
      clearInterval(bulkQueue.pollingIntervalId);
      bulkQueue.pollingIntervalId = null;
      if (worker) worker.postMessage({ action: 'STOP' });
      return;
    }

    try {
      const res = await safeFetch(`${SERVER_BASE_URL}/api/agent-notification?_=${Date.now()}`);
      if (!res.ok) return;
      const data = await res.json();
      
      if (data.success && data.notification) {
        handleWebhookSignalReceived(data.notification);
      }
    } catch (e) {
      // Ignore transient polling errors
    }
  }, 1500);
}

// Keep UI fresh when switching back from other browser tabs
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && bulkQueue.isActive) {
    updateBulkQueueUI();
    if (typeof lucide !== 'undefined') lucide.createIcons();
  }
});

function forceNextBatch() {
  if (!bulkQueue.isActive) return;
  showToast("Manually forcing next batch...", "info");
  bulkQueue.isWaitingForWebhook = false;
  bulkQueue.currentBatchIndex++;
  executeCurrentBatch();
}

function togglePauseBulkQueue() {
  bulkQueue.isPaused = !bulkQueue.isPaused;
  const pauseBtn = document.getElementById('btn-toggle-pause-queue');
  if (pauseBtn) {
    pauseBtn.innerHTML = bulkQueue.isPaused ? '<i data-lucide="play"></i> Resume' : '<i data-lucide="pause"></i> Pause';
    if (typeof lucide !== 'undefined') lucide.createIcons();
  }

  if (bulkQueue.isPaused) {
    showToast("Bulk queue paused.", "warning");
    updateBulkQueueUI("Queue Paused by User");
  } else {
    showToast("Resuming bulk queue...", "success");
    if (!bulkQueue.isWaitingForWebhook) {
      executeCurrentBatch();
    }
  }
}

function cancelBulkQueue() {
  bulkQueue.isActive = false;
  bulkQueue.isWaitingForWebhook = false;
  if (bulkQueue.pollingIntervalId) {
    clearInterval(bulkQueue.pollingIntervalId);
    bulkQueue.pollingIntervalId = null;
  }
  const queueCard = document.getElementById('bulk-queue-control-card');
  if (queueCard) queueCard.classList.add('hidden');
  showToast("Bulk queue cancelled.", "warning");
}

function completeBulkBatchQueue() {
  bulkQueue.isActive = false;
  bulkQueue.isWaitingForWebhook = false;
  if (bulkQueue.pollingIntervalId) {
    clearInterval(bulkQueue.pollingIntervalId);
    bulkQueue.pollingIntervalId = null;
  }

  updateBulkQueueUI(`Bulk Queue Complete! ${bulkQueue.completedCount} / ${bulkQueue.totalFiles} PDFs processed.`);
  showToast(`🎉 Bulk Batch Upload Complete! ${bulkQueue.completedCount} PDFs uploaded & verified.`, "success");

  syncWithAPI(true);
}

function updateBulkQueueUI(customStatus) {
  const totalBatches = Math.ceil(bulkQueue.totalFiles / (bulkQueue.batchSize || 2)) || 1;
  const currentBatch = Math.min(bulkQueue.currentBatchIndex + 1, totalBatches);
  const pct = Math.round((bulkQueue.completedCount / bulkQueue.totalFiles) * 100) || 0;

  const badge = document.getElementById('bulk-queue-badge');
  const counterText = document.getElementById('bulk-queue-counter-text');
  const statusText = document.getElementById('bulk-queue-status-text');
  const percentText = document.getElementById('bulk-queue-percent-text');
  const progressBar = document.getElementById('bulk-queue-progress-bar');
  const webhookMsg = document.getElementById('bulk-queue-webhook-message');

  if (badge) badge.textContent = `PDF ${currentBatch} / ${totalBatches}`;
  if (counterText) counterText.textContent = `${bulkQueue.completedCount} / ${bulkQueue.totalFiles} PDFs Processed`;
  if (percentText) percentText.textContent = `${pct}%`;
  if (progressBar) progressBar.style.width = `${pct}%`;

  if (statusText) {
    if (customStatus) {
      statusText.textContent = customStatus;
    } else if (bulkQueue.isWaitingForWebhook) {
      statusText.textContent = `PDF ${currentBatch} Uploaded. Waiting for N8N POST Callback...`;
    } else {
      statusText.textContent = `Processing PDF ${currentBatch} of ${totalBatches}...`;
    }
  }

  if (webhookMsg && !customStatus) {
    if (bulkQueue.isWaitingForWebhook) {
      webhookMsg.textContent = `Waiting for N8N webhook POST (/excutedSucess, /agentError, or /notfound)...`;
    }
  }
}

function handleUploadFile(file) {
  // Validate file type and size
  if (!file.name.toLowerCase().endsWith('.pdf')) {
    showToast('Only PDF files are accepted.', 'error');
    return;
  }
  if (file.size > 10 * 1024 * 1024) {
    showToast('File exceeds 10MB limit.', 'error');
    return;
  }

  const uploadSelect = document.getElementById('upload-link-invoice');
  const invoiceNumber = uploadSelect ? uploadSelect.value : 'UNKNOWN';
  const progressBox = document.getElementById('global-upload-progress-box');
  const progressBar = document.getElementById('progress-bar-indicator');
  const progressPercent = document.getElementById('progress-percentage');
  const progressFilename = document.getElementById('progress-filename');
  const logList = document.getElementById('upload-log-list');

  const dropzone = document.getElementById('pdf-upload-dropzone');
  if (dropzone) dropzone.classList.add('uploading');

  // Cycle status texts for premium auditor vibe
  const statusLabel = document.getElementById('agentic-status-label');
  const statusMessages = [
    "Initializing AI Auditor...",
    "Reading document structure...",
    "Extracting invoice details...",
    "Verifying ledger parameters...",
    "Performing validation checklist...",
    "Linking to Google Drive vault..."
  ];
  let msgIdx = 0;
  if (statusLabel) statusLabel.textContent = statusMessages[0];
  const statusInterval = setInterval(() => {
    msgIdx = (msgIdx + 1) % statusMessages.length;
    if (statusLabel) statusLabel.textContent = statusMessages[msgIdx];
  }, 1800);

  progressBox.classList.remove('hidden');
  progressFilename.textContent = file.name;
  progressBar.style.width = '10%';
  progressPercent.textContent = '10%';

  const billType = document.getElementById('upload-bill-type').value || 'interlock';
  const formData = new FormData();
  formData.append('file', file);
  formData.append('invoiceNumber', invoiceNumber);
  formData.append('billType', billType);

  const xhr = new XMLHttpRequest();

  xhr.upload.addEventListener('progress', (e) => {
    if (e.lengthComputable) {
      const pct = Math.round((e.loaded / e.total) * 80);
      progressBar.style.width = pct + '%';
      progressPercent.textContent = pct + '%';
    }
  });

  xhr.addEventListener('load', () => {
    clearInterval(statusInterval);
    progressBar.style.width = '100%';
    progressPercent.textContent = '100%';

    try {
      const data = JSON.parse(xhr.responseText);
      if (data.success) {
        showToast(`${file.name} uploaded to Google Drive!`, 'success');
        addUploadLog(file.name, 'success', data.fileUrl || '');

        const uploadedEntry = {
          id: `uploaded-${Date.now()}`,
          title: file.name,
          url: data.fileUrl || '',
          source: 'Upload Center',
          recordId: invoiceNumber || 'General',
          filename: file.name,
          uploadedAt: new Date().toISOString()
        };

        state.uploadedPdfs = [uploadedEntry, ...state.uploadedPdfs.filter(item => !(item.url === uploadedEntry.url && item.title === uploadedEntry.title))];

        // Link the URL to the matched invoice in local state!
        if (invoiceNumber && invoiceNumber !== 'UNKNOWN') {
          let linked = false;
          state.invoices = state.invoices.map(inv => {
            if (inv.invoice_number === invoiceNumber) {
              inv.pdf_url = data.fileUrl || '';
              linked = true;
            }
            return inv;
          });
          state.purchases = state.purchases.map(pur => {
            if (pur.party_inv_no === invoiceNumber) {
              pur.pdf_url = data.fileUrl || '';
              linked = true;
            }
            return pur;
          });
          if (linked) {
            showToast(`Linked PDF to record ${invoiceNumber}`, 'success');
          }
        }

        mergeUploadedPdfsFromRecords();
        saveToLocalStorage();
        renderAllViews();
      } else {
        showToast(`Upload failed: ${data.error || 'Unknown error'}`, 'error');
        addUploadLog(file.name, 'error');
      }
    } catch {
      showToast(`Upload failed: ${xhr.responseText}`, 'error');
      addUploadLog(file.name, 'error');
    }

    const dz = document.getElementById('pdf-upload-dropzone');
    if (dz) dz.classList.remove('uploading');

    setTimeout(() => {
      progressBox.classList.add('hidden');
      progressBar.style.width = '0%';
      progressPercent.textContent = '0%';
    }, 3000);
  });

  xhr.addEventListener('error', () => {
    clearInterval(statusInterval);
    const dz = document.getElementById('pdf-upload-dropzone');
    if (dz) dz.classList.remove('uploading');

    showToast('Upload failed — cannot reach server.', 'error');
    addUploadLog(file.name, 'error');
    setTimeout(() => {
      progressBox.classList.add('hidden');
      progressBar.style.width = '0%';
      progressPercent.textContent = '0%';
    }, 3000);
  });

  xhr.open('POST', `${SERVER_BASE_URL}/upload`);
  xhr.send(formData);
}

function addUploadLog(filename, type, fileUrl) {
  const logList = document.getElementById('upload-log-list');
  const emptyMsg = logList.querySelector('.text-center.text-muted');
  if (emptyMsg) emptyMsg.remove();

  const item = document.createElement('div');
  item.className = 'upload-log-item';
  const icon = type === 'success' ? 'check-circle' : 'x-circle';
  const color = type === 'success' ? 'var(--accent-green)' : 'var(--accent-red)';
  const label = type === 'success' ? 'Uploaded' : 'Failed';

  item.innerHTML = `
    <div class="upload-log-item-details">
      <i data-lucide="${icon}" style="color: ${color};"></i>
      <div class="upload-log-item-info">
        <p>${escapeHtml(filename)}</p>
        <span>${label} — ${new Date().toLocaleTimeString()}</span>
      </div>
    </div>
  `;

  logList.prepend(item);
  lucide.createIcons();
}

function initSearchAndFilters() {
  // Global search top bar
  const globalSearch = document.getElementById('global-search-input');
  globalSearch.addEventListener('input', debounce(() => {
    const q = globalSearch.value.toLowerCase();
    
    // Auto shift search values depending on active menu tab
    if (state.activeTab === 'invoices') {
      document.getElementById('inv-filter-search').value = q;
      renderInvoicesLedger();
    } else if (state.activeTab === 'purchases') {
      document.getElementById('pur-filter-search').value = q;
      renderPurchasesLedger();
    } else if (state.activeTab === 'reconciliation') {
      document.getElementById('recon-search-input').value = q;
      renderReconciliation();
    }
    refreshIcons();
  }, 200));

  // INVOICES FILTER ACTIONS
  const invSearch = document.getElementById('inv-filter-search');
  const invParty = document.getElementById('inv-filter-party');
  const invVehicle = document.getElementById('inv-filter-vehicle');
  const invDivision = document.getElementById('inv-filter-division');

  const triggerInvFilters = () => {
    renderInvoicesLedger();
    refreshIcons();
  };

  invSearch.addEventListener('input', debounce(triggerInvFilters, 200));
  invParty.addEventListener('change', triggerInvFilters);
  invVehicle.addEventListener('change', triggerInvFilters);
  invDivision.addEventListener('change', triggerInvFilters);

  document.getElementById('clear-inv-filters').addEventListener('click', () => {
    invSearch.value = '';
    invParty.value = '';
    invVehicle.value = '';
    invDivision.value = '';
    renderInvoicesLedger();
    refreshIcons();
  });

  // PURCHASES FILTER ACTIONS
  const purSearch = document.getElementById('pur-filter-search');
  const purParty = document.getElementById('pur-filter-party');
  const purExpense = document.getElementById('pur-filter-expense');
  const purDivision = document.getElementById('pur-filter-division');

  const triggerPurFilters = () => {
    renderPurchasesLedger();
    refreshIcons();
  };

  purSearch.addEventListener('input', debounce(triggerPurFilters, 200));
  purParty.addEventListener('change', triggerPurFilters);
  purExpense.addEventListener('change', triggerPurFilters);
  purDivision.addEventListener('change', triggerPurFilters);

  document.getElementById('clear-pur-filters').addEventListener('click', () => {
    purSearch.value = '';
    purParty.value = '';
    purExpense.value = '';
    purDivision.value = '';
    renderPurchasesLedger();
    refreshIcons();
  });

  // RECONCILIATION SUBTABS FILTER
  document.querySelectorAll('.recon-filters .btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.recon-filters .btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      renderReconciliation();
      refreshIcons();
    });
  });

  document.getElementById('recon-search-input').addEventListener('input', debounce(() => {
    renderReconciliation();
    refreshIcons();
  }, 200));

  // Export CSV
  document.getElementById('export-reconciliation-btn').addEventListener('click', exportReconciliationToCSV);

  // Sync button action with confirmation prompt
  document.getElementById('sync-data-btn').addEventListener('click', () => {
    if (confirm("Warning: Fetching live data will overwrite all your custom typing overrides and manual modifications. Do you want to proceed?")) {
      syncWithAPI(true);
    }
  });

  // Repair Arrays button: rebuild + write back the sheet's array JSON for all records
  const repairBtn = document.getElementById('repair-arrays-btn');
  if (repairBtn) {
    repairBtn.addEventListener('click', () => {
      if (confirm("Rebuild the array JSON for ALL records and write them back to the sheet (rate-limited background task)? This may take a while for large datasets.")) {
        repairAllArrays();
      }
    });
  }
  
  // Populate filter selectors options once data loaded
  populateSelectorsOptions();
}

function populateSelectorsOptions() {
  const invParties = new Set(), invVehicles = new Set(), invDivs = new Set();
  const purParties = new Set(), purExpenses = new Set(), purDivs = new Set();

  state.invoices.forEach(i => {
    if (i.party_name) invParties.add(i.party_name);
    if (i.lorry_vehicle_no) invVehicles.add(i.lorry_vehicle_no);
    if (i.div_code) invDivs.add(i.div_code);
  });

  state.purchases.forEach(p => {
    if (p.party_name) purParties.add(p.party_name);
    if (p.expense_acc_name) purExpenses.add(p.expense_acc_name);
    if (p.div_code) purDivs.add(p.div_code);
  });

  const populateSelect = (elId, values) => {
    const el = document.getElementById(elId);
    el.innerHTML = '<option value="">All Fields</option>';
    values.forEach(val => {
      el.innerHTML += `<option value="${escapeHtml(val)}">${escapeHtml(val)}</option>`;
    });
  };

  populateSelect('inv-filter-party', Array.from(invParties).sort());
  populateSelect('inv-filter-vehicle', Array.from(invVehicles).sort());
  populateSelect('inv-filter-division', Array.from(invDivs).sort());

  populateSelect('pur-filter-party', Array.from(purParties).sort());
  populateSelect('pur-filter-expense', Array.from(purExpenses).sort());
  populateSelect('pur-filter-division', Array.from(purDivs).sort());

  // Populate Upload Center select dropdown
  const uploadSelect = document.getElementById('upload-link-invoice');
  if (uploadSelect) {
    uploadSelect.innerHTML = '<option value="">Select Invoice No...</option>';
    const uniqueInvNos = Array.from(new Set([
      ...state.invoices.map(i => i.invoice_number),
      ...state.purchases.map(p => p.party_inv_no)
    ].filter(Boolean))).sort();
    
    uniqueInvNos.forEach(no => {
      uploadSelect.innerHTML += `<option value="${escapeHtml(no)}">${escapeHtml(no)}</option>`;
    });
  }
}

function initModalActions() {
  const closeBtn = document.getElementById('btn-close-detail-modal');
  const modal = document.getElementById('detail-modal');

  const closeModal = () => modal.classList.remove('active');
  closeBtn.addEventListener('click', closeModal);
  
  // Close if click outside card container
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeModal();
  });

  // Edit action pane buttons
  document.getElementById('edit-invoice-pane-btn').addEventListener('click', () => toggleEditMode(true));
  document.getElementById('edit-purchase-pane-btn').addEventListener('click', () => toggleEditMode(true));
  
  document.getElementById('cancel-edit-btn').addEventListener('click', () => toggleEditMode(false));
  document.getElementById('save-edited-records-btn').addEventListener('click', saveDetailFormOverrides);
  
  document.getElementById('delete-record-btn').addEventListener('click', deleteActiveRecord);
  
  document.getElementById('print-invoice-btn').addEventListener('click', () => {
    window.print();
  });

  document.getElementById('review-bill-btn').addEventListener('click', reviewActiveBill);

  document.getElementById('validate-bill-btn').addEventListener('click', validateActiveBill);

  const invValBtn = document.getElementById('inv-validate-selected-btn');
  if (invValBtn) invValBtn.addEventListener('click', () => bulkValidateSelected('invoice'));

  const purValBtn = document.getElementById('pur-validate-selected-btn');
  if (purValBtn) purValBtn.addEventListener('click', () => bulkValidateSelected('purchase'));

  const reconValBtn = document.getElementById('recon-validate-selected-btn');
  if (reconValBtn) reconValBtn.addEventListener('click', () => bulkValidateSelected('recon'));

  // PDF Viewer Popup Modal Actions
  const closePdfBtn = document.getElementById('btn-close-pdf-viewer-modal');
  const pdfViewerModal = document.getElementById('pdf-viewer-modal');
  if (closePdfBtn && pdfViewerModal) {
    const closePdfModal = () => {
      pdfViewerModal.classList.remove('active');
      const body = document.getElementById('pdf-viewer-body');
      if (body) body.innerHTML = `<iframe id="pdf-viewer-iframe" src="about:blank" style="width: 100%; height: 100%; border: none; display: block;"></iframe>`;
    };
    closePdfBtn.addEventListener('click', closePdfModal);
    pdfViewerModal.addEventListener('click', (e) => {
      if (e.target === pdfViewerModal) closePdfModal();
    });
  }
}

function initAddRecordActions() {
  const openBtn = document.getElementById('add-record-btn');
  const closeBtn = document.getElementById('btn-close-add-modal');
  const modal = document.getElementById('add-record-modal');
  const cancelBtn = document.getElementById('btn-cancel-add-record');
  const submitBtn = document.getElementById('btn-submit-add-record');

  const openModal = () => modal.classList.add('active');
  const closeModal = () => modal.classList.remove('active');

  openBtn.addEventListener('click', openModal);
  closeBtn.addEventListener('click', closeModal);
  cancelBtn.addEventListener('click', closeModal);

  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeModal();
  });

  submitBtn.addEventListener('click', submitNewManualRecord);

  // Tab section switcher inside add manual record form
  document.querySelectorAll('.form-tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.form-tab-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');

      const target = btn.dataset.formTab;
      document.querySelectorAll('.form-section').forEach(s => s.classList.remove('active'));
      const targetSection = document.getElementById(`form-section-${target}`);
      if (targetSection) targetSection.classList.add('active');
    });
  });
}

// Export CSV Utilities
function exportReconciliationToCSV() {
  const data = calculateReconciliationData();
  let csvContent = "data:text/csv;charset=utf-8,";
  csvContent += "Invoice Number,Party Name,Invoice Net Amount,Purchase Net Amount,Difference,RCM Rate Match,Status,Warnings\n";

  data.forEach(r => {
    const diff = r.invoice_net - r.purchase_net;
    const rcmMatch = r.invoice_rcm === r.purchase_rcm ? "Yes" : "No";
    const row = [
      `"${r.invoice_number}"`,
      `"${r.party_name}"`,
      r.invoice_net,
      r.purchase_net,
      diff,
      rcmMatch,
      `"${r.status}"`,
      `"${r.notes}"`
    ].join(",");
    csvContent += row + "\n";
  });

  const encodedUri = encodeURI(csvContent);
  const link = document.createElement("a");
  link.setAttribute("href", encodedUri);
  link.setAttribute("download", `ledger_reconciliation_report_${Date.now()}.csv`);
  document.body.appendChild(link);
  link.click();
  link.remove();
  showToast("Reconciliation report exported to CSV!", "success");
}

// ==========================================================================
// CORE SYSTEM TOAST NOTIFICATIONS & UTILITY SCRIPTS
// ==========================================================================
function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  
  let iconName = 'info';
  if (type === 'success') iconName = 'check-circle2';
  if (type === 'warning') iconName = 'alert-triangle';
  if (type === 'error') iconName = 'x-circle';

  toast.innerHTML = `
    <div class="toast-content">
      <i data-lucide="${iconName}"></i>
      <span class="toast-message">${escapeHtml(message)}</span>
    </div>
    <button class="toast-close">&times;</button>
  `;

  container.appendChild(toast);
  lucide.createIcons();

  // Close button trigger
  toast.querySelector('.toast-close').addEventListener('click', () => {
    toast.remove();
  });

  // Autoremove in 5 seconds
  setTimeout(() => {
    if (toast.parentNode) toast.remove();
  }, 5000);
}

function formatCurrency(val) {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0
  }).format(val || 0);
}

function formatRate(val) {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 4
  }).format(val || 0);
}

function formatDateToDDMMYYYY(dateInput) {
  if (!dateInput) return '-';
  
  if (/^\d{2}-\d{2}-\d{4}$/.test(dateInput)) {
    return dateInput;
  }
  
  const cleanDateInput = String(dateInput).split('T')[0];
  
  const matchYMD = cleanDateInput.match(/^(\d{4})[-/](\d{2})[-/](\d{2})/);
  if (matchYMD) {
    const year = matchYMD[1];
    const month = matchYMD[2];
    const day = matchYMD[3];
    return `${day}-${month}-${year}`;
  }
  
  const matchDMY = cleanDateInput.match(/^(\d{2})[-/](\d{2})[-/](\d{4})/);
  if (matchDMY) {
    const day = matchDMY[1];
    const month = matchDMY[2];
    const year = matchDMY[3];
    return `${day}-${month}-${year}`;
  }
  
  try {
    const date = new Date(dateInput);
    if (!isNaN(date.getTime())) {
      const day = String(date.getDate()).padStart(2, '0');
      const month = String(date.getMonth() + 1).padStart(2, '0');
      const year = date.getFullYear();
      return `${day}-${month}-${year}`;
    }
  } catch (e) {
    console.error('Error parsing date:', e);
  }
  
  return dateInput;
}

function initDetailModalTabs() {
  document.querySelectorAll('[data-detail-tab]').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-detail-tab]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');

      const targetTab = btn.dataset.detailTab;
      const splitSection = document.getElementById('detail-section-split-view');
      const jsonSection = document.getElementById('detail-section-raw-json-view');
      const erpSection = document.getElementById('detail-section-erp-rows-view');
      
      const saveBtn = document.getElementById('save-edited-records-btn');
      const cancelBtn = document.getElementById('cancel-edit-btn');
      const printBtn = document.getElementById('print-invoice-btn');
      const editInvBtn = document.getElementById('edit-invoice-pane-btn');
      const editPurBtn = document.getElementById('edit-purchase-pane-btn');

      if (targetTab === 'raw-json-view') {
        splitSection.style.display = 'none';
        jsonSection.style.display = 'block';
        if (erpSection) erpSection.style.display = 'none';

        // In JSON tab, show Save/Cancel immediately and hide Edit buttons
        saveBtn.classList.remove('hidden');
        cancelBtn.classList.remove('hidden');
        printBtn.classList.add('hidden');
        editInvBtn.classList.add('hidden');
        editPurBtn.classList.add('hidden');
      } else if (targetTab === 'erp-rows-view') {
        splitSection.style.display = 'none';
        jsonSection.style.display = 'none';
        if (erpSection) erpSection.style.display = 'block';

        // In ERP tab, hide save/cancel/edit/print actions since it is a generated read-only view
        saveBtn.classList.add('hidden');
        cancelBtn.classList.add('hidden');
        printBtn.classList.add('hidden');
        editInvBtn.classList.add('hidden');
        editPurBtn.classList.add('hidden');
      } else {
        splitSection.style.display = 'block';
        jsonSection.style.display = 'none';
        if (erpSection) erpSection.style.display = 'none';

        // Reset back to split view read-only mode
        toggleEditMode(false);
      }
    });
  });
}

function escapeHtml(str) {
  if (typeof str !== 'string') return str;
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function initModalDropzone(invoiceNumber) {
  const dropzone = document.getElementById('modal-pdf-dropzone');
  const fileInput = document.getElementById('modal-pdf-file-input');
  
  if (!dropzone || !fileInput) return;
  
  dropzone.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    if (fileInput.files.length > 0) {
      handleModalUploadFile(fileInput.files[0], invoiceNumber);
      fileInput.value = '';
    }
  });

  let dragCounter = 0;
  dropzone.addEventListener('dragenter', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounter++;
    dropzone.classList.add('drag-active');
  });
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  dropzone.addEventListener('dragleave', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounter--;
    if (dragCounter === 0) {
      dropzone.classList.remove('drag-active');
    }
  });
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounter = 0;
    dropzone.classList.remove('drag-active');
    const files = e.dataTransfer.files;
    if (files.length > 0) {
      handleModalUploadFile(files[0], invoiceNumber);
    }
  });
}

function handleModalUploadFile(file, invoiceNumber) {
  if (!file.name.toLowerCase().endsWith('.pdf')) {
    showToast('Only PDF files are accepted.', 'error');
    return;
  }
  if (file.size > 10 * 1024 * 1024) {
    showToast('File exceeds 10MB limit.', 'error');
    return;
  }

  const billType = document.getElementById('modal-upload-bill-type').value || 'interlock';
  
  const dropzone = document.getElementById('modal-pdf-dropzone');
  if (dropzone) {
    dropzone.innerHTML = `
      <i class="animate-spin" data-lucide="loader" style="width: 24px; height: 24px;"></i>
      <p style="font-size: 0.8rem; margin: 0; font-weight: 500;">Uploading file...</p>
    `;
    lucide.createIcons();
  }

  const formData = new FormData();
  formData.append('file', file);
  formData.append('invoiceNumber', invoiceNumber);
  formData.append('billType', billType);

  const xhr = new XMLHttpRequest();
  xhr.addEventListener('load', () => {
    try {
      const data = JSON.parse(xhr.responseText);
      if (data.success) {
        showToast(`${file.name} uploaded to Google Drive!`, 'success');

        const uploadedEntry = {
          id: `modal-upload-${Date.now()}`,
          title: file.name,
          url: data.fileUrl || '',
          source: 'Invoice Modal',
          recordId: invoiceNumber || 'General',
          filename: file.name,
          uploadedAt: new Date().toISOString()
        };

        state.uploadedPdfs = [uploadedEntry, ...state.uploadedPdfs.filter(item => !(item.url === uploadedEntry.url && item.title === uploadedEntry.title))];

        state.invoices = state.invoices.map(inv => {
          if (inv.invoice_number === invoiceNumber) inv.pdf_url = data.fileUrl || '';
          return inv;
        });
        state.purchases = state.purchases.map(pur => {
          if (pur.party_inv_no === invoiceNumber) pur.pdf_url = data.fileUrl || '';
          return pur;
        });

        mergeUploadedPdfsFromRecords();
        saveToLocalStorage();
        openDetailedRecordModal(invoiceNumber);
        renderAllViews();
      } else {
        showToast(`Upload failed: ${data.error || 'Unknown error'}`, 'error');
        openDetailedRecordModal(invoiceNumber);
      }
    } catch {
      showToast(`Upload failed: ${xhr.responseText}`, 'error');
      openDetailedRecordModal(invoiceNumber);
    }
  });

  xhr.addEventListener('error', () => {
    showToast('Upload failed — cannot reach server.', 'error');
    openDetailedRecordModal(invoiceNumber);
  });

  xhr.open('POST', `${SERVER_BASE_URL}/upload`);
  xhr.send(formData);
}

function hasValidationFailures(purchase) {
  if (purchase && purchase.validated) return false;
  if (!purchase || !purchase.ai_summary) return false;
  const summary = purchase.ai_summary.toLowerCase();
  const failedIndex = summary.indexOf('failed:');
  if (failedIndex !== -1) {
    const failedText = summary.substring(failedIndex + 7).trim();
    const lines = failedText.split('\n');
    if (lines.length > 0) {
      const firstLine = lines[0].trim();
      if (firstLine && !firstLine.startsWith('none') && firstLine !== '-') {
        return true;
      }
    }
  }
  return false;
}

function renderRichAiSummary(rawSummary) {
  if (!rawSummary) return '-';

  // Sanitize literal 'undefined' and 'null' strings that may come from sheet
  let cleanedSummary = rawSummary
    .replace(/\bundefined\b/g, '-')
    .replace(/\bnull\b/g, '-')
    .replace(/:\s*undefined/g, ': -')
    .replace(/:\s*null/g, ': -');

  // Dynamically enrich missing/dashed summary properties with actual database records for accuracy (latest uploads take precedence)
  const selectedId = state.selectedRecordId;
  let invoice = null;
  let purchase = null;

  if (typeof selectedId === 'string' && (selectedId.startsWith('inv-') || selectedId.startsWith('pur-'))) {
    if (selectedId.startsWith('inv-')) {
      invoice = state.invoices.find(i => i.id === selectedId) || null;
      if (invoice) {
        purchase = [...state.purchases].reverse().find(p => p.party_inv_no === invoice.invoice_number && p.bill_freight_val === invoice.bill_freight_val)
                || [...state.purchases].reverse().find(p => p.party_inv_no === invoice.invoice_number) || null;
      }
    } else {
      purchase = state.purchases.find(p => p.id === selectedId) || null;
      if (purchase) {
        invoice = [...state.invoices].reverse().find(i => i.invoice_number === purchase.party_inv_no && i.bill_freight_val === purchase.bill_freight_val)
               || [...state.invoices].reverse().find(i => i.invoice_number === purchase.party_inv_no) || null;
      }
    }
  } else {
    invoice = [...state.invoices].reverse().find(i => i.invoice_number === selectedId) || null;
    purchase = [...state.purchases].reverse().find(p => p.party_inv_no === selectedId) || null;
  }

  if (invoice) {
    const foNo = invoice.fo_no || '';
    if (foNo && cleanedSummary.toLowerCase().includes('fo number')) {
      cleanedSummary = cleanedSummary.replace(/(• FO Number[\s\S]*?Invoice:\s*)-/, `$1${foNo}`);
    }
    const foRate = invoice.fo_rate || '';
    if (foRate && cleanedSummary.toLowerCase().includes('fo rate')) {
      cleanedSummary = cleanedSummary.replace(/(• FO Rate[\s\S]*?Invoice:\s*)-/, `$1${foRate}`);
    }
    const foQty = invoice.fo_qty !== undefined ? invoice.fo_qty : '';
    if (foQty !== '' && cleanedSummary.toLowerCase().includes('fo qty')) {
      cleanedSummary = cleanedSummary.replace(/(• FO Qty[\s\S]*?Invoice:\s*)-/, `$1${foQty}`);
    }
    const foVal = invoice.fo_order_value || '';
    if (foVal && cleanedSummary.toLowerCase().includes('fo order value')) {
      cleanedSummary = cleanedSummary.replace(/(• FO Order Value[\s\S]*?Invoice:\s*)-/, `$1${foVal}`);
    }
  }

  if (purchase) {
    const foNo = purchase.fo_no || '';
    if (foNo && cleanedSummary.toLowerCase().includes('fo number')) {
      cleanedSummary = cleanedSummary.replace(/(• FO Number[\s\S]*?ERP:\s*)-/, `$1${foNo}`);
    }
    const foRate = purchase.fo_rate || '';
    if (foRate && cleanedSummary.toLowerCase().includes('fo rate')) {
      cleanedSummary = cleanedSummary.replace(/(• FO Rate[\s\S]*?ERP:\s*)-/, `$1${foRate}`);
    }
    const foQty = purchase.fo_qty !== undefined ? purchase.fo_qty : '';
    if (foQty !== '' && cleanedSummary.toLowerCase().includes('fo qty')) {
      cleanedSummary = cleanedSummary.replace(/(• FO Qty[\s\S]*?ERP:\s*)-/, `$1${foQty}`);
    }
    const foVal = purchase.fo_order_value || '';
    if (foVal && cleanedSummary.toLowerCase().includes('fo order value')) {
      cleanedSummary = cleanedSummary.replace(/(• FO Order Value[\s\S]*?ERP:\s*)-/, `$1${foVal}`);
    }
  }

  const lowerSummary = cleanedSummary.toLowerCase();
  
  let passedText = '';
  let warningsText = '';
  let failedText = '';
  
  const passedIdx = lowerSummary.indexOf('passed:');
  const warningsIdx = lowerSummary.indexOf('warnings:');
  const failedIdx = lowerSummary.indexOf('failed:');
  const devReviewIdx = lowerSummary.indexOf('dev review need');
  
  const extractSection = (startIdx, endIdx) => {
    if (startIdx === -1) return '';
    let text = '';
    if (endIdx !== -1) {
      text = cleanedSummary.substring(startIdx, endIdx).trim();
    } else {
      text = cleanedSummary.substring(startIdx).trim();
    }
    const lines = text.split('\n');
    lines.shift();
    return lines.join('\n').trim();
  };

  if (passedIdx !== -1) {
    const nextIdx = warningsIdx !== -1 ? warningsIdx : (failedIdx !== -1 ? failedIdx : (devReviewIdx !== -1 ? devReviewIdx : -1));
    passedText = extractSection(passedIdx, nextIdx);
  }
  if (warningsIdx !== -1) {
    const nextIdx = failedIdx !== -1 ? failedIdx : (devReviewIdx !== -1 ? devReviewIdx : -1);
    warningsText = extractSection(warningsIdx, nextIdx);
  }
  if (failedIdx !== -1) {
    const nextIdx = devReviewIdx !== -1 ? devReviewIdx : -1;
    failedText = extractSection(failedIdx, nextIdx);
  }

  let devReviewRaw = '';
  if (devReviewIdx !== -1) {
    const endIdx = lowerSummary.indexOf('====', devReviewIdx);
    if (endIdx !== -1) {
      devReviewRaw = cleanedSummary.substring(devReviewIdx, endIdx).trim();
    } else {
      devReviewRaw = cleanedSummary.substring(devReviewIdx).trim();
    }
  }

  if (passedIdx === -1 && warningsIdx === -1 && failedIdx === -1 && devReviewIdx === -1) {
    return `<div style="white-space: pre-wrap; font-family: monospace; font-size: 0.85rem;">${escapeHtml(cleanedSummary)}</div>`;
  }

  const hasFoInRecord = (invoice && invoice.fo_no && invoice.fo_no !== '-') || (purchase && purchase.fo_no && purchase.fo_no !== '-');
  const hasFoMatched = lowerSummary.includes('fo number matched');
  const isFoFailedInDetails = /failed:[\s\S]*?• fo number[\s\S]*?erp:\s*-\s*\n\s*invoice:\s*-/i.test(cleanedSummary);
  const isFoMissingInSummary = isFoFailedInDetails && !hasFoInRecord && !hasFoMatched;

  const hasInvInRecord = (invoice && invoice.invoice_number && invoice.invoice_number !== '-') || (purchase && purchase.party_inv_no && purchase.party_inv_no !== '-');
  const hasInvMatched = lowerSummary.includes('invoice number matched');
  const isInvFailedInDetails = /failed:[\s\S]*?• (party )?invoice number[\s\S]*?erp:\s*-\s*\n\s*invoice:\s*-/i.test(cleanedSummary);
  const isInvMissingInSummary = isInvFailedInDetails && !hasInvInRecord && !hasInvMatched;

  let html = `<div class="rich-ai-summary" style="display: flex; flex-direction: column; gap: 16px; font-family: sans-serif; font-size: 0.95rem; padding: 8px 0;">`;

  if (isFoMissingInSummary || isInvMissingInSummary) {
    const missingField = (isFoMissingInSummary && isInvMissingInSummary) ? 'FO Number & Invoice Number' : (isFoMissingInSummary ? 'FO Number' : 'Invoice Number');
    html += `
      <div class="ai-reupload-alert" style="background: rgba(255, 77, 109, 0.15); border: 2px solid var(--accent-red); border-left: 6px solid var(--accent-red); padding: 14px 18px; border-radius: 8px; margin-bottom: 4px;">
        <div style="display: flex; align-items: center; gap: 8px; font-weight: 800; color: var(--accent-red); font-size: 0.95rem; margin-bottom: 4px; text-transform: uppercase; letter-spacing: 0.5px;">
          ⚠️ Action Required: Please Re-upload Document
        </div>
        <div style="color: var(--text-main); font-size: 0.88rem; line-height: 1.5; font-weight: 600;">
          The <strong>${missingField}</strong> could not be tracked or detected from this document. Please re-upload a clearer copy of the document because the ${missingField} is required for AI tracking.
        </div>
      </div>
    `;
  }

  if (passedText) {
    html += `
      <div class="ai-section passed" style="border-left: 4px solid var(--accent-green); padding-left: 14px; margin-bottom: 4px;">
        <span style="font-weight: 700; color: var(--accent-green); display: block; margin-bottom: 6px; font-size: 0.85rem; text-transform: uppercase; letter-spacing: 0.5px;">Passed:</span>
        <div style="color: var(--text-main); white-space: pre-wrap; font-size: 0.9rem; line-height: 1.55;">${escapeHtml(passedText)}</div>
      </div>
    `;
  }

  if (warningsText && !warningsText.toLowerCase().startsWith('none') && warningsText !== '-') {
    html += `
      <div class="ai-section warnings" style="border-left: 4px solid var(--accent-yellow); padding-left: 14px; margin-bottom: 4px;">
        <span style="font-weight: 700; color: var(--accent-yellow); display: block; margin-bottom: 6px; font-size: 0.85rem; text-transform: uppercase; letter-spacing: 0.5px;">Warnings:</span>
        <div style="color: var(--text-main); white-space: pre-wrap; font-size: 0.9rem; line-height: 1.55;">${escapeHtml(warningsText)}</div>
      </div>
    `;
  }

  const isFailedEmpty = !failedText || failedText.toLowerCase().startsWith('none') || failedText === '-';
  if (!isFailedEmpty) {
    html += `
      <div class="ai-section failed" style="background-color: rgba(255, 77, 109, 0.14); border: 2px solid var(--accent-red); border-left: 8px solid var(--accent-red); padding: 20px; border-radius: 8px; box-shadow: 0 0 15px rgba(255, 77, 109, 0.25); margin-top: 6px;">
        <span style="font-weight: 800; color: var(--accent-red); display: block; margin-bottom: 10px; font-size: 0.95rem; text-transform: uppercase; letter-spacing: 0.75px;">⚠️ Failed Validation Details:</span>
        <div style="color: #ff4d6d; white-space: pre-wrap; font-size: 1.0rem; font-weight: 750; line-height: 1.65; min-height: 110px;">${escapeHtml(failedText)}</div>
      </div>
    `;
  } else {
    html += `
      <div class="ai-section failed" style="border-left: 4px solid var(--text-muted); padding-left: 14px; opacity: 0.7;">
        <span style="font-weight: 700; color: var(--text-muted); display: block; margin-bottom: 6px; font-size: 0.85rem; text-transform: uppercase; letter-spacing: 0.5px;">Failed:</span>
        <div style="color: var(--text-muted); font-size: 0.9rem;">None</div>
      </div>
    `;
  }

  if (devReviewRaw) {
    const remarkMatch = devReviewRaw.match(/dev\s+review\s+need\s*:\s*([\s\S]+)/i);
    const remarkContent = remarkMatch ? remarkMatch[1].trim() : 'Dev Review Needed';
    html += `
      <div class="ai-section dev-review" style="background-color: rgba(255, 193, 7, 0.15); border: 2px solid #ffc107; border-left: 8px solid #ffc107; padding: 16px; border-radius: 8px; margin-top: 10px;">
        <span style="font-weight: 800; color: #d39e00; display: block; margin-bottom: 6px; font-size: 0.85rem; text-transform: uppercase; letter-spacing: 0.75px;">⚠️ Dev Review Requested:</span>
        <div style="color: var(--text-main); font-size: 0.95rem; font-weight: 600; line-height: 1.5;">${escapeHtml(remarkContent)}</div>
      </div>
    `;
  }

  html += `</div>`;
  return html;
}

// ==========================================================================
// AUDIT LOGS & CLASSIFIED SYSTEM ISSUES ENGINE
// ==========================================================================

// Global logger helper
function logAuditEntry(action, type, identifier, details, status = 'SUCCESS') {
  const newEntry = {
    timestamp: new Date().toLocaleTimeString() + ' ' + new Date().toLocaleDateString(),
    action: action,
    type: type,
    identifier: identifier,
    details: details,
    status: status
  };
  state.auditLogs.unshift(newEntry);
  // Cap session logs size
  if (state.auditLogs.length > 200) state.auditLogs.pop();
  saveToLocalStorage();
  
  // Re-render if logs tab is active
  if (state.activeTab === 'audit-logs') {
    renderAuditLogsView();
  }
}

// Compute active system issues categorized as requested
function calculateSystemIssues() {
  const issues = [];
  const processedInvs = new Set();

  // 1. Party mismatch ("Party Wrong") - Crucial fields mismatch between sheets
  const reconData = calculateReconciliationData();
  reconData.forEach(r => {
    if (r.status === 'MISMATCH') {
      issues.push({
        invoice_number: r.invoice_number,
        party_name: r.party_name,
        category: 'Party wrong',
        details: r.notes,
        badgeClass: 'badge-danger-outline'
      });
      processedInvs.add(r.invoice_number);
    }
  });

  // 2. Missing ERP values ("EPR Data Wrong") - Empty/null important values in ERP fields
  state.purchases.forEach(pur => {
    const invNo = pur.party_inv_no;
    if (!invNo) return;

    // Check if the AI validation summary contains warnings about missing party or missing vehicle number.
    // If so, it classifies as "Party wrong" (mismatch of supplier/vehicle parameters).
    const summaryText = (pur.ai_summary || '').toLowerCase();
    const hasPartyOrVehicleWarning = summaryText.includes('vehicle number not provided') || 
                                     summaryText.includes('vehicle number mismatch') ||
                                     summaryText.includes('party mismatch') ||
                                     summaryText.includes('party wrong') ||
                                     summaryText.includes('supplier mismatch') ||
                                     summaryText.includes('transporter mismatch');

    if (hasPartyOrVehicleWarning && !processedInvs.has(invNo)) {
      // Find details of the warning
      let warnDetail = 'Party or vehicle parameter mismatch';
      const warnIdx = summaryText.indexOf('warnings:');
      if (warnIdx !== -1) {
        const afterWarn = pur.ai_summary.substring(warnIdx + 9).trim();
        const firstLine = afterWarn.split('\n')[0].replace(/^[•\-\*\s]+/, '').trim();
        if (firstLine && !firstLine.toLowerCase().startsWith('none')) {
          warnDetail = firstLine;
        }
      }
      issues.push({
        invoice_number: invNo,
        party_name: pur.party_name || 'Unknown Partner',
        category: 'Party wrong',
        details: warnDetail,
        badgeClass: 'badge-danger-outline'
      });
      processedInvs.add(invNo);
      return;
    }

    const missingFields = [];
    if (!pur.project || pur.project === '-' || String(pur.project).trim() === '') missingFields.push('Project');
    if (!pur.deparment || pur.deparment === '-' || String(pur.deparment).trim() === '') missingFields.push('Department');
    if (!pur.tax_critaria_name || pur.tax_critaria_name === '-' || String(pur.tax_critaria_name).trim() === '') missingFields.push('Tax Criteria');
    if (!pur.expense_acc_name || pur.expense_acc_name === '-' || String(pur.expense_acc_name).trim() === '') missingFields.push('Expense Account');
    
    if (missingFields.length > 0 && !processedInvs.has(invNo)) {
      issues.push({
        invoice_number: invNo,
        party_name: pur.party_name || 'Unknown Partner',
        category: 'EPR Data Wrong',
        details: `Missing ERP fields: ${missingFields.join(', ')}`,
        badgeClass: 'badge-warning-outline'
      });
      processedInvs.add(invNo);
    }
  });

  // 3. Validation failures ("System Wrong") - validation errors in raw details
  state.purchases.forEach(pur => {
    const invNo = pur.party_inv_no;
    if (!invNo || processedInvs.has(invNo)) return;

    // Check if it has actual FAILED errors (not just WARNINGS)
    if (hasValidationFailures(pur)) {
      const summaryText = (pur.ai_summary || '').toLowerCase();
      let extractedFail = 'Validation failures';
      const failedIdx = summaryText.indexOf('failed:');
      if (failedIdx !== -1) {
        extractedFail = pur.ai_summary.substring(failedIdx + 7).split('\n')[0].trim();
        if (extractedFail.toLowerCase().startsWith('none') || extractedFail === '-') return;
      }
      issues.push({
        invoice_number: invNo,
        party_name: pur.party_name || 'Unknown Partner',
        category: 'System Wrong',
        details: extractedFail,
        badgeClass: 'badge-info-outline'
      });
    }
  });

  return issues;
}

// Render issues KPI, lists, and real-time logs table
function renderAuditLogsView() {
  // 1. Show discrepancy badge counter next to sidebar item
  const sidebarCountBadge = document.getElementById('system-issues-count-badge');
  if (sidebarCountBadge) {
    const issues = calculateSystemIssues();
    const totalIssues = issues.length;
    if (totalIssues > 0) {
      sidebarCountBadge.textContent = totalIssues;
      sidebarCountBadge.style.display = 'inline-block';
    } else {
      sidebarCountBadge.style.display = 'none';
    }
  }


  // 2. Render audit logs activity list
  const logsTbody = document.getElementById('audit-logs-tbody');
  if (logsTbody) {
    logsTbody.innerHTML = '';
    const activeLogFilter = document.querySelector('[id^="btn-log-"].active');
    const logFilterId = activeLogFilter ? activeLogFilter.id : 'btn-log-all';

    const filteredLogs = state.auditLogs.filter(log => {
      if (logFilterId === 'btn-log-success') return log.status === 'SUCCESS';
      if (logFilterId === 'btn-log-fail') return log.status === 'ERROR';
      return true;
    });

    if (filteredLogs.length === 0) {
      logsTbody.innerHTML = `<tr><td colspan="6" class="text-center text-muted">No logs matching selected category filter.</td></tr>`;
    } else {
      filteredLogs.forEach(log => {
        const tr = document.createElement('tr');
        const badgeClass = log.status === 'SUCCESS' ? 'badge-success-outline' : 'badge-danger-outline';
        tr.innerHTML = `
          <td style="color:var(--text-muted); font-size:0.8rem; font-family:monospace;">${escapeHtml(log.timestamp)}</td>
          <td><strong>${escapeHtml(log.action)}</strong></td>
          <td><span class="badge badge-purple">${escapeHtml(log.type)}</span></td>
          <td><span class="badge badge-info-outline" style="font-family:monospace;">${escapeHtml(log.identifier)}</span></td>
          <td style="font-size:0.85rem; max-width:240px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;" title="${escapeHtml(log.details)}">${escapeHtml(log.details)}</td>
          <td><span class="badge ${badgeClass}">${escapeHtml(log.status)}</span></td>
        `;
        logsTbody.appendChild(tr);
      });
    }
  }
}

// Bind audit logs UI button handlers
document.addEventListener('DOMContentLoaded', () => {
  const issuesSearch = document.getElementById('audit-issues-search');
  if (issuesSearch) {
    issuesSearch.addEventListener('input', renderAuditLogsView);
  }

  // Clear logs button
  const clearLogsBtn = document.getElementById('clear-audit-logs-btn');
  if (clearLogsBtn) {
    clearLogsBtn.addEventListener('click', () => {
      if (confirm('Clear audit activity logs list?')) {
        state.auditLogs = [];
        saveToLocalStorage();
        renderAuditLogsView();
      }
    });
  }

  // Filter tabs
  const logTabs = ['btn-log-all', 'btn-log-success', 'btn-log-fail'];
  logTabs.forEach(id => {
    const btn = document.getElementById(id);
    if (btn) {
      btn.addEventListener('click', () => {
        logTabs.forEach(t => {
          const el = document.getElementById(t);
          if (el) el.classList.remove('active');
        });
        btn.classList.add('active');
        renderAuditLogsView();
      });
    }
  });

  // Settings toggle button click listener
  const settingsBtn = document.getElementById('sidebar-settings-toggle-btn');
  if (settingsBtn) {
    settingsBtn.addEventListener('click', () => {
      if (getCurrentUserRole() !== 'admin') {
        showToast('Settings section is restricted to Admin users only.', 'warning');
        return;
      }
      // Toggle display of settings tab
      const isSettingsActive = state.activeTab === 'settings';
      const targetTab = isSettingsActive ? 'dashboard' : 'settings';
      
      // Update state
      state.activeTab = targetTab;
      
      // Toggle sidebar focuses
      document.querySelectorAll('.menu-item').forEach(item => {
        item.classList.remove('active');
        if (!isSettingsActive && item.dataset.tab === 'settings') {
          item.classList.add('active');
        } else if (isSettingsActive && item.dataset.tab === 'dashboard') {
          item.classList.add('active');
        }
      });

      // Toggle active tab content pane
      document.querySelectorAll('.tab-content').forEach(tc => tc.classList.remove('active'));
      const activePanel = document.getElementById(`tab-${targetTab}`);
      if (activePanel) activePanel.classList.add('active');

      renderAllViews();
    });
  }
});
