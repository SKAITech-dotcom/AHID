import { supabase } from './supabaseClient.js';
import { checkAgentAccessServer, fetchAgentTransactions } from './agentAccessCheck.js';
import { fetchStandardBundleCatalog } from './bundleCatalogClient.js';
import { recordQrScan } from './qrConfig.js';

recordQrScan({ scanType: 'admin_system' }).catch(() => {});
/* ==========================================================================
   SKAITECH MASTER APPLICATION SCRIPT
   ========================================================================== */

/* ==========================================================================
   ORDER STATUS MODEL

   Every service (airtime, utility, data) reports its status in its own
   vocabulary: 'delivered', 'paid', 'successful', 'Processing', 'FAILED'... The
   dashboard therefore maps all of them onto ONE canonical state before it
   counts, filters or renders anything, so a row can never silently fall
   outside every filter and vanish from the summary totals.
   ========================================================================== */
const ORDER_STATUS = Object.freeze({
    PENDING: 'pending',
    PROCESSING: 'processing',
    COMPLETED: 'completed',
    FAILED: 'failed',
    CANCELLED: 'cancelled'
});

const ORDER_STATUS_LABELS = {
    [ORDER_STATUS.PENDING]: 'Pending',
    [ORDER_STATUS.PROCESSING]: 'Processing',
    [ORDER_STATUS.COMPLETED]: 'Completed',
    [ORDER_STATUS.FAILED]: 'Failed',
    [ORDER_STATUS.CANCELLED]: 'Cancelled'
};

function normalizeOrderStatus(rawStatus) {
    const value = String(rawStatus ?? '').trim().toLowerCase();
    if (!value) return ORDER_STATUS.PENDING;
    if (['successful', 'success', 'completed', 'complete', 'delivered', 'fulfilled', 'paid', 'approved'].includes(value)) {
        return ORDER_STATUS.COMPLETED;
    }
    if (['cancelled', 'canceled', 'void', 'voided'].includes(value)) return ORDER_STATUS.CANCELLED;
    if (['failed', 'failure', 'fail', 'rejected', 'expired', 'declined', 'error'].includes(value)) {
        return ORDER_STATUS.FAILED;
    }
    if (['processing', 'in_progress', 'inprogress', 'accepted', 'dispatched', 'pending_provider'].includes(value)) {
        return ORDER_STATUS.PROCESSING;
    }
    return ORDER_STATUS.PENDING;
}

function formatDataVolume(volumeInMB) {
    const mb = Number(volumeInMB);
    if (!Number.isFinite(mb) || mb <= 0) return 'Data bundle';
    if (mb >= 1024) {
        const gb = mb / 1024;
        return `${Number.isInteger(gb) ? gb : gb.toFixed(1)}GB`;
    }
    return `${mb}MB`;
}

function volumeFromBundleLabel(value) {
    const match = String(value || '').match(/(\d+(?:\.\d+)?)\s*(GB|MB)/i);
    if (!match) return 0;
    const amount = Number(match[1]);
    return match[2].toUpperCase() === 'GB' ? Math.round(amount * 1024) : Math.round(amount);
}

const SERVICE_LABELS = {
    airtime: 'Airtime',
    utility: 'Utility',
    data: 'Data Bundle'
};

function serviceLabel(type) {
    return SERVICE_LABELS[type] || 'Other';
}

function safeProviderStatus(value, fallback = 'UNKNOWN') {
    const text = value === null || value === undefined ? '' : String(value).trim();
    return text || fallback;
}

function fiveCharacterOrderCode(value) {
    const text = String(value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    return /^[A-Z0-9]{5}$/.test(text) ? text : text.slice(-5) || '-----';
}

function escapeOrderCell(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// --- COOKIE FALLBACK HELPERS ---
function setCookie(name, value, days = 7) {
  const expires = new Date(Date.now() + days * 864e5).toUTCString();
  document.cookie = name + '=' + encodeURIComponent(value) + '; expires=' + expires + '; path=/';
}

function getCookie(name) {
  return document.cookie.split('; ').reduce((r, v) => {
    const parts = v.split('=');
    return parts[0] === name ? decodeURIComponent(parts[1]) : r;
  }, '');
}

function generateAgentCode() {
  const token = globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  return `SKAI-${token}`;
}

function normalizeGhanaPhone(value) {
  const raw = String(value ?? '').trim();
  if (!raw || !/^[+()\d\s.-]+$/.test(raw)) return '';
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10 && digits.startsWith('0')) return digits;
  if (digits.length === 12 && digits.startsWith('233')) return `0${digits.slice(3)}`;
  return '';
}

function isValidGhanaPhone(value) {
  return /^0\d{9}$/.test(normalizeGhanaPhone(value));
}

async function ensureAgentProfile(userId, agentName, agentCode, phone = '') {
  try {
    // profiles is read-only to browsers on purpose: its wallet_balance column
    // is a mirror of wallets.balance and must never be client-writable. Agent
    // identity (name/code/phone) is therefore written only to `agents`; a
    // database trigger mirrors those to `profiles`.

    // Check if user is an admin to avoid demoting
    let role = 'agent';
    try {
      const { data: existingAgent } = await supabase
        .from('agents')
        .select('role')
        .eq('id', userId)
        .single();
      if (existingAgent?.role === 'admin') {
        role = 'admin';
      }
    } catch (_) {}

    const agentResult = await supabase.from('agents').upsert({
      id: userId,
      full_name: agentName,
      agent_code: agentCode,
      phone,
      role: role
    }, { onConflict: 'id' });

    // Create the wallet row only if it does not exist yet. Never write a
    // balance here: upserting would overwrite a real balance with 0.00 on
    // every page load. Balances are server-only (see the RLS policies).
    const walletResult = await supabase.from('wallets').upsert({
      id: userId,
      balance: 0.00
    }, { onConflict: 'id', ignoreDuplicates: true });

    // Also update auth user metadata with role and code
    try {
      await supabase.auth.updateUser({
        data: { role, full_name: agentName, agent_code: agentCode }
      });
    } catch (_) {}

    return {
      profileError: null,
      agentError: agentResult.error,
      walletError: walletResult.error
    };
  } catch (err) {
    console.error('ensureAgentProfile error:', err);
    return { profileError: err, agentError: err, walletError: err };
  }
}

function ensureLocalWebServer() {
  if (window.location.protocol === 'file:') {
    throw new Error('Please open this app through a local web server URL such as http://localhost:8000 before ordering data.');
  }
}

async function getValidAgentSession() {
  const { data: { session }, error } = await supabase.auth.getSession();
  if (error) throw error;
  if (!session?.access_token) {
    throw new Error('Your session has expired. Please sign in again.');
  }
  return session;
}

// --- AUTHENTICATION & REGISTRATION LOGIC ---
// Only accept same-site HTML targets. Protected-page guards save this value
// before sending an unauthenticated agent to login, including query strings.
function safeAuthReturnTarget(value) {
  if (!value) return '';
  try {
    const target = new URL(value, window.location.origin);
    if (target.origin !== window.location.origin) return '';
    const page = target.pathname.split('/').filter(Boolean).pop() || '';
    if (!/^[a-zA-Z0-9_-]+\.html$/i.test(page) || page.toLowerCase() === 'login.html') return '';
    return `${page}${target.search}${target.hash}`;
  } catch (_) {
    return '';
  }
}

function rememberAuthReturnTarget() {
  const current = new URL(window.location.href);
  const page = current.pathname.split('/').filter(Boolean).pop() || 'index.html';
  const target = safeAuthReturnTarget(`${page}${current.search}${current.hash}`);
  if (target) {
    try { sessionStorage.setItem('skaitech_return_url', target); } catch (_) { /* continue to login even if storage is unavailable */ }
  }
}

function postAuthRedirect() {
  const queryRedirect = safeAuthReturnTarget(new URLSearchParams(window.location.search).get('redirect'));
  let savedValue = '';
  try {
    savedValue = sessionStorage.getItem('skaitech_return_url') || '';
    sessionStorage.removeItem('skaitech_return_url');
  } catch (_) { /* use the safe default when session storage is unavailable */ }
  const storedRedirect = safeAuthReturnTarget(savedValue);
  return queryRedirect || storedRedirect || 'dashboard.html';
}

function pendingReferralIdentifier() {
  const queryIdentifier = new URLSearchParams(window.location.search).get('ref')
    || new URLSearchParams(window.location.search).get('referral')
    || '';
  const identifier = String(queryIdentifier || '').trim().slice(0, 80);
  try {
    if (identifier) localStorage.setItem('skaitech_referral_identifier', identifier);
    return identifier
      || localStorage.getItem('skaitech_referral_identifier')
      || localStorage.getItem('skaitech_referral_code')
      || '';
  } catch (_) {
    return identifier;
  }
}

async function recordReferralAfterAuth(user) {
  const referralIdentifier = pendingReferralIdentifier();
  if (!referralIdentifier || !user?.id) return;
  try {
    const { data, error } = await supabase.functions.invoke('manage-agent-referrals', {
      body: { action: 'record', referralSlug: referralIdentifier, referralCode: referralIdentifier },
    });
    if (error) throw error;
    if (data?.recorded || ['already_attributed', 'self_referral', 'referrer_not_found'].includes(data?.reason)) {
      try {
        localStorage.removeItem('skaitech_referral_identifier');
        localStorage.removeItem('skaitech_referral_code');
      } catch (_) {}
    }
  } catch (error) {
    // Referral attribution must never prevent sign-in or account creation. The
    // code remains in local storage so the next authenticated visit can retry.
    console.warn('Referral attribution deferred:', error);
  }
}

async function handleLogin(event) {
  if (event) event.preventDefault();
  const identifierInput = document.getElementById('loginEmail') || document.getElementById('regName');
  const passwordInput = document.getElementById('passwordInput') || document.getElementById('loginPassword');

  const identifier = identifierInput ? identifierInput.value.trim().toLowerCase() : '';
  const password = passwordInput ? passwordInput.value : '';

  if (!identifier || !password) {
    alert('Please enter your email/phone and password.');
    return;
  }

  if (!identifier.includes('@')) {
    alert('Please sign in with the email address on your account.');
    return;
  }

  try {
    const { data, error } = await supabase.auth.signInWithPassword({
      email: identifier,
      password: password
    });

    if (error || !data?.user) {
      const authMessage = error?.message?.toLowerCase() || '';
      if (error?.code === 'email_not_confirmed' || authMessage.includes('email not confirmed')) {
        alert('Your email is not confirmed. Check your inbox or spam folder for the confirmation link. Please do not repeatedly request new links because Supabase limits email delivery.');
        return;
      }
      if (authMessage.includes('rate limit') || authMessage.includes('email rate')) {
        alert('Email delivery is temporarily rate-limited. Wait a few minutes before trying again, or disable email confirmation in Supabase while testing.');
        return;
      }
      alert(error?.message || 'Unable to sign in. Please check your details.');
      return;
    }

    const { data: profile } = await supabase
      .from('profiles')
      .select('full_name, agent_code, phone')
      .eq('id', data.user.id)
      .single();

    const { data: agentRow } = await supabase
      .from('agents')
      .select('id, role, status, is_active')
      .eq('id', data.user.id)
      .single();

    const agentName = profile?.full_name || data.user.user_metadata?.full_name || data.user.email?.split('@')[0] || 'Agent';
    const agentCode = profile?.agent_code || data.user.user_metadata?.agent_code || '';

    const effectiveAgentCode = agentCode || generateAgentCode();

    const isPrimaryOwner = (data.user.email || '').toLowerCase() === 'seidumobiriahidu@gmail.com';
    const verifiedRoles = ['agent', 'admin', 'super_admin'];
    const effectiveRole = isPrimaryOwner
      ? 'super_admin'
      : (verifiedRoles.includes(agentRow?.role) ? agentRow.role : null);

    if (!isPrimaryOwner && agentRow && (agentRow.status !== 'active' || agentRow.is_active === false)) {
      await supabase.auth.signOut();
      alert('Your agent account is suspended or cancelled. Contact the administrator to reactivate it.');
      return;
    }

    if (isPrimaryOwner && agentRow?.role !== 'super_admin') {
      try {
        await supabase.from('agents').upsert({
          id: data.user.id,
          full_name: agentName,
          role: 'super_admin'
        }, { onConflict: 'id' });
      } catch (_) {}
    } else if (!effectiveRole) {
      alert('Your account is not provisioned as a verified Skaitech Agent. Please contact support.');
      return;
    }

    localStorage.setItem('currentAgentName', agentName);
    localStorage.setItem('agent_name', agentName);
    localStorage.setItem('currentAgentCode', effectiveAgentCode);
    localStorage.setItem('agent_role', effectiveRole);
    await recordReferralAfterAuth(data.user);

    const explicitRedirect = safeAuthReturnTarget(new URLSearchParams(window.location.search).get('redirect'));
    const dest = explicitRedirect || (isPrimaryOwner || effectiveRole === 'super_admin' || effectiveRole === 'admin' ? 'admin.html' : postAuthRedirect());
    window.location.href = dest;
  } catch (err) {
    console.error('Supabase sign-in failed:', err);
    if (err instanceof TypeError && err.message.toLowerCase().includes('fetch')) {
      alert('Connection failed. Open this site through the local server URL, not by double-clicking the HTML file, then try again.');
      return;
    }
    alert('Unable to sign in right now. Please try again.');
  }
}

async function handleRegistration(event) {
  if (event) event.preventDefault();

  const fullNameInput = document.getElementById('regName');
  const phoneInput = document.getElementById('regPhone');
  const emailInput = document.getElementById('regEmail');
  const passwordInput = document.getElementById('regPassword');

  const agentName = fullNameInput && fullNameInput.value.trim() !== '' 
    ? fullNameInput.value.trim() 
    : 'Agent';
  const phone = normalizeGhanaPhone(phoneInput ? phoneInput.value : '');
  const email = emailInput ? emailInput.value.trim().toLowerCase() : '';
  const password = passwordInput ? passwordInput.value : '';

  if (!isValidGhanaPhone(phone)) {
    if (phoneInput) {
      phoneInput.setCustomValidity('Enter a valid Ghanaian phone number, such as 0241234567 or +233241234567.');
      phoneInput.reportValidity();
    } else {
      alert('Enter a valid Ghanaian phone number, such as 0241234567 or +233241234567.');
    }
    return;
  }
  if (phoneInput) {
    phoneInput.value = phone;
    phoneInput.setCustomValidity('');
  }

  if (!email || !email.includes('@')) {
    alert('Please enter a valid email address.');
    return;
  }
  if (password.length < 6) {
    alert('Password must be at least 6 characters.');
    return;
  }

  const generatedCode = generateAgentCode();
  const referralIdentifier = pendingReferralIdentifier();

  try {
      const { data, error } = await supabase.auth.signUp({
        email: email,
        password: password,
        options: {
          data: {
            full_name: agentName,
            phone: phone,
            agent_code: generatedCode,
            role: 'agent',
            referred_by_agent_slug: referralIdentifier || null,
            referred_by_agent_code: referralIdentifier || null,
          }
        }
      });

      if (error || !data?.user) {
        const authMessage = error?.message?.toLowerCase() || '';
        if (authMessage.includes('signups not allowed') || authMessage.includes('signup is disabled')) {
          alert('New accounts are disabled in Supabase. In Supabase Dashboard, open Authentication > Settings and enable Allow new users to sign up, then try again.');
          return;
        }
        if (authMessage.includes('rate limit') || authMessage.includes('email rate')) {
          alert('Email delivery is temporarily rate-limited. Wait a few minutes before creating another account, or disable email confirmation in Supabase while testing.');
          return;
        }
        alert(error?.message || 'Unable to create your account.');
        return;
      }

      if (!data.session) {
        alert('Account created. Check your email to confirm your account, then sign in.');
        window.location.href = 'login.html';
        return;
      }

      const setupErrors = await ensureAgentProfile(data.user.id, agentName, generatedCode, phone);
      if (setupErrors.profileError || setupErrors.agentError || setupErrors.walletError) {
        console.warn('Profile/wallet setup was blocked; continuing with the authenticated session:', setupErrors);
      }
      await recordReferralAfterAuth(data.user);
  } catch (err) {
    console.error('Supabase sign-up failed:', err);
    alert('Unable to create your account right now. Please try again.');
    return;
  }

  try {
    localStorage.setItem('currentAgentName', agentName);
    localStorage.setItem('agent_name', agentName);
    localStorage.setItem('currentAgentCode', generatedCode);
    if (!localStorage.getItem('agent_wallet_balance')) {
      localStorage.setItem('agent_wallet_balance', '0');
    }
  } catch (e) {
    setCookie('currentAgentName', agentName);
    setCookie('currentAgentCode', generatedCode);
  }

  window.location.href = postAuthRedirect();
}

 window.switchTab = function(tab) {
  const loginForm = document.getElementById('loginForm');
  const registerForm = document.getElementById('registerForm');
  const loginTab = document.getElementById('loginTab');
  const registerTab = document.getElementById('registerTab');

  if (!loginForm || !registerForm) return;

  if (tab === 'register') {
    loginForm.classList.add('hidden-form');
    registerForm.classList.remove('hidden-form');
    if (loginTab) loginTab.classList.remove('active');
    if (registerTab) registerTab.classList.add('active');
  } else {
    registerForm.classList.add('hidden-form');
    loginForm.classList.remove('hidden-form');
    if (registerTab) registerTab.classList.remove('active');
    if (loginTab) loginTab.classList.add('active');
  }
}

// --- DASHBOARD DISPLAY LOGIC ---
function loadDashboardAgentInfo() {
  const agentNameElement = document.getElementById('displayAgentName');
  const agentCodeElement = document.getElementById('displayAgentCode');
  const avatarElement = document.getElementById('userAvatarInitials');

  if (agentNameElement && agentCodeElement) {
    let storedName = '';
    let storedCode = '';

    try {
      storedName = localStorage.getItem('currentAgentName') || localStorage.getItem('agent_name');
      storedCode = localStorage.getItem('currentAgentCode');
    } catch (e) {
      storedName = getCookie('currentAgentName');
      storedCode = getCookie('currentAgentCode');
    }

    if (!storedName) storedName = getCookie('currentAgentName') || 'Valued Agent';
    if (!storedCode) {
      storedCode = getCookie('currentAgentCode') || generateAgentCode();
      try { localStorage.setItem('currentAgentCode', storedCode); } catch (e) { setCookie('currentAgentCode', storedCode); }
    }

    // Update greeting and agent code
    agentNameElement.textContent = storedName;
    const adminBanner = document.getElementById('adminPortalBanner');
    if (adminBanner) {
      const userRole = (localStorage.getItem('agent_role') || '').toLowerCase();
      if (['admin', 'super_admin'].includes(userRole)) {
        adminBanner.style.display = 'flex';
      }
    }
   agentCodeElement.textContent = `AGENT CODE: ${storedCode}`;

    // Extract first letter of first name and first letter of second name
    if (avatarElement && storedName) {
      const nameParts = storedName.trim().split(/\s+/);
      let initials = '';

      if (nameParts.length >= 2) {
        initials = nameParts[0].charAt(0) + nameParts[1].charAt(0);
      } else if (nameParts.length === 1 && nameParts[0].length > 0) {
        initials = nameParts[0].slice(0, 2);
      } else {
        initials = 'AG';
      }

      avatarElement.textContent = initials.toUpperCase();
    }
  }
}


// --- NAVIGATION & UI INTERACTION LOGIC ---
 function toggleDrawer() {
  const drawer = document.getElementById('sideDrawer');
  const overlay = document.getElementById('sidebarOverlay');

  if (drawer) {
    drawer.classList.toggle('active');
  }
  if (overlay) {
    overlay.classList.toggle('active');
  }
}



 // NETWORK BUNDLE PRICING DATA & LOGOS
let activeNetworkKey = 'MTN';
let catalogRefreshInFlight = null;

const networkPackages = {
  'MTN': {
    label: 'MTN',
    themeClass: 'theme-mtn',
    logoUrl: 'img/mtn-logo.png',
    packages: [
      { size: '1 GB', price: 4.30 },
      { size: '2 GB', price: 8.80 },
      { size: '3 GB', price: 13.20 },
      { size: '4 GB', price: 17.60 },
      { size: '5 GB', price: 22.00 },
      { size: '6 GB', price: 26.10 },
      { size: '8 GB', price: 34.80 },
      { size: '10 GB', price: 42.00 },
      { size: '15 GB', price: 63.00 },
      { size: '20 GB', price: 84.00 },
      { size: '25 GB', price: 103.75 },
      { size: '30 GB', price: 121.50 },
      { size: '40 GB', price: 160.00 },
      { size: '50 GB', price: 200.00 }
    ]
  },
  'Telecel': {
    label: 'TELECEL',
    themeClass: 'theme-telecel',
    logoUrl: 'img/telecel-logo.png',
    packages: [
      { size: '5 GB', price: 21.00 },
      { size: '10 GB', price: 40.00 },
      { size: '15 GB', price: 60.00 },
      { size: '20 GB', price: 78.00 },
      { size: '30 GB', price: 114.00 },
      { size: '40 GB', price: 151.00 },
      { size: '50 GB', price: 185.00 }
    ]
  },
  'AirtelTigo': {
    label: 'AIRTELTIGO',
    themeClass: 'theme-airteltigo',
    logoUrl: 'img/airtel-logo.png',
    packages: [
      { size: '1 GB', price: 4.20 },
      { size: '2 GB', price: 8.39 },
      { size: '3 GB', price: 12.58 },
      { size: '4 GB', price: 16.78 },
      { size: '5 GB', price: 20.97 },
      { size: '6 GB', price: 25.17 },
      { size: '7 GB', price: 29.36 },
      { size: '8 GB', price: 33.56 },
      { size: '10 GB', price: 40.84 },
      { size: '15 GB BigTime', price: 60.71 }
    ]
  }
};

/**
 * Dynamically builds package cards with network logos and theme styles
 */
function selectNetwork(netKey) {
  const container = document.getElementById('bundlesContainer');
  if (!container) return;

  activeNetworkKey = networkPackages[netKey] ? netKey : 'MTN';
  const data = networkPackages[activeNetworkKey];

  const outOfStockBanner = data.outOfStock
    ? `<div style="grid-column: 1 / -1; background: #fee2e2; border: 1px solid #f87171; color: #991b1b; padding: 12px; border-radius: 8px; font-weight: 700; text-align: center; margin-bottom: 12px;"><i class="fa-solid fa-triangle-exclamation"></i> Telecel Data Bundles are currently Out of Stock.</div>`
    : '';

  container.innerHTML = outOfStockBanner + data.packages.map(pkg => `
    <div class="package-card ${data.themeClass || ''}" style="${data.outOfStock ? 'opacity: 0.85;' : ''}">
      <div class="card-logo-wrapper">
        <img src="${data.logoUrl}" alt="${data.label}" class="card-network-logo" />
        <span class="status-dot" style="${data.outOfStock ? 'background: #ef4444;' : ''}"></span>
      </div>
      <span class="card-net-label">${data.label}</span>
      <div class="card-data-size">
        <i class="fa-solid fa-wifi text-sky-500 text-base"></i> ${pkg.size}
      </div>
      <div class="card-price-tag">GHS ${pkg.price.toFixed(2)}</div>
      <span class="card-pay-type">One-time payment</span>
${data.outOfStock ? `
      <button class="btn-add-cart" disabled style="background: #9ca3af; color: #fff; cursor: not-allowed; opacity: 0.8;" onclick="alert('Telecel data bundle is currently out of stock.'); return false;">
        <i class="fa-solid fa-ban"></i> Out of Stock
      </button>
      ` : `
      <button class="btn-add-cart" onclick="openBuyModal('${data.label}', '${pkg.size}', ${pkg.price}, ${Number(pkg.volumeMb || 0)})" style="background: linear-gradient(135deg, #2563eb, #1e40af); color: #fff; cursor: pointer;">
        <i class="fa-solid fa-cart-plus"></i> Add to Cart
      </button>
      `}
    </div>
  `).join('');
}  

/** Keep the dashboard's Standard Data cards in sync with the live admin catalog. */
async function loadStandardBundleCatalog() {
  const groups = await fetchStandardBundleCatalog();

  const keys = { mtn: 'MTN', telecel: 'Telecel', airteltigo: 'AirtelTigo' };
  for (const group of groups) {
    const key = keys[String(group.network || '').toLowerCase()];
    if (!key || !networkPackages[key]) continue;
    const packages = (Array.isArray(group.bundles) ? group.bundles : []).map((bundle) => ({
      size: String(bundle.title),
      price: Number(bundle.price),
      volumeMb: Number(bundle.volumeMb),
    })).filter((bundle) => Number.isFinite(bundle.price) && Number.isFinite(bundle.volumeMb));
    // Keep the existing dashboard cards visible while an administrator has
    // not yet completed a provider catalog sync. Checkout still fails closed
    // in purchase-agent-data if no active provider-confirmed row exists.
    if (packages.length) networkPackages[key].packages = packages;
  }
}

async function refreshStandardBundleCatalog() {
  if (catalogRefreshInFlight) return catalogRefreshInFlight;
  catalogRefreshInFlight = loadStandardBundleCatalog()
    .then(() => selectNetwork(activeNetworkKey))
    .catch((error) => console.warn('Live Standard Data catalog refresh failed:', error))
    .finally(() => {
      catalogRefreshInFlight = null;
    });
  return catalogRefreshInFlight;
}



let currentOrder = null;

function openBuyModal(network, size, price, volumeMb = 0) {
    currentOrder = { network, size, price: parseFloat(price), volumeMb: Number(volumeMb) || 0 };
    const modal = document.getElementById('buyModal');
    const title = document.getElementById('modalTitle');
    const details = document.getElementById('modalPackageDetails');
    const phoneInput = document.getElementById('recipientPhone');
    if (title) title.innerText = `Buy ${network} Bundle`;
    if (details) details.innerText = `Package: ${size} - GHS ${parseFloat(price).toFixed(2)}`;
    if (phoneInput) phoneInput.value = '';
    if (modal) modal.style.display = 'flex';
}

function closeBuyModal() {
    currentOrder = null;
    document.getElementById('buyModal').style.display = 'none';
}

async function processPurchase() {
    const phoneInput = document.getElementById('recipientPhone');
    const phone = phoneInput ? phoneInput.value.trim() : '';

    if (!phone || phone.length < 10) {
        alert("Please enter a valid 10-digit phone number.");
        return;
    }

    if (!currentOrder || typeof currentOrder.price === 'undefined') {
        alert("No active order found!");
        return;
    }

    try {
      ensureLocalWebServer();
    } catch (serverError) {
      alert(serverError.message);
      return;
    }

    const networkMap = { MTN: 'mtn', TELECEL: 'telecel', AIRTELTIGO: 'airteltigo' };
    const networkType = networkMap[String(currentOrder.network || '').toUpperCase()];
    const volumeInMB = currentOrder.volumeMb || Number.parseFloat(currentOrder.size) * 1024;
    const button = document.querySelector('#buyModal .btn-confirm');

    if (!networkType || !Number.isFinite(volumeInMB)) {
      alert('This bundle is not configured correctly.');
      return;
    }

    const networkPrefixes = { mtn: ['024', '025', '053', '054', '055', '059'], telecel: ['020', '050'], airteltigo: ['026', '027', '056', '057'] };
    if (networkPrefixes[networkType] && !networkPrefixes[networkType].includes(phone.slice(0, 3))) {
      const label = networkType === 'airteltigo' ? 'AT' : networkType.toUpperCase();
      alert(`This number is not an ${label} number. Enter a valid ${label} number for the selected network.`);
      return;
    }

    if (button) {
      button.disabled = true;
      button.textContent = 'Processing secure order...';
    }

    try {
      const session = await getValidAgentSession();
      const { data, error } = await supabase.functions.invoke('purchase-agent-data', {
        // The backend resolves the current bundle price from bundle_catalog;
        // amount is intentionally not sent as an authority.
        body: { phone, networkType, volumeInMB },
        headers: { Authorization: `Bearer ${session.access_token}` }
      });
      if (error) {
        // Supabase wraps every non-2xx function response in a generic
        // FunctionsHttpError. Its response body contains the safe message the
        // function returned (for example, a provider price or order failure).
        let responseMessage = data?.error;
        const response = error?.context;
        if (!responseMessage && response instanceof Response) {
          const errorBody = await response.clone().json().catch(() => null);
          if (errorBody && typeof errorBody.error === 'string') responseMessage = errorBody.error;
        }

        const message = responseMessage
          || (typeof error?.message === 'string' ? error.message : '')
          || 'Unable to complete the data order.';
        if (/failed to fetch|unexpected.*fetch/i.test(message)) {
          throw new Error('The ordering service is unavailable. Check your internet connection and try again.');
        }
        throw new Error(message);
      }
      if (!data?.success) throw new Error(data?.error || 'The data order was not completed.');

      const rawStatus = String(data.status || '').toLowerCase();
      const rawProviderStatus = String(data.providerStatus || '').toLowerCase();
      const providerStillProcessing = data.pending === true
        || ['pending', 'processing', 'queued', 'accepted'].includes(rawStatus)
        || ['pending', 'processing', 'queued', 'accepted'].includes(rawProviderStatus);
      const newOrder = {
        id: data.orderReference,
        shortId: data.shortCode || '',
        type: 'data',
        network: currentOrder.network,
        phone,
        package: currentOrder.size,
        price: Number(data.amount ?? currentOrder.price).toFixed(2),
        // The provider only reserves the order at this point; the real status
        // comes from sync-agent-data-order, so never assume it is delivered.
        status: providerStillProcessing ? ORDER_STATUS.PROCESSING : (data.status || ORDER_STATUS.PROCESSING),
        providerStatus: data.providerStatus || data.status || ORDER_STATUS.PROCESSING,
        providerRef: data.providerReference || '',
        repeatKind: 'data',
        repeatPhone: phone,
        repeatNetwork: networkType,
        repeatVolumeMb: Number(currentOrder.volumeMb || volumeInMB),
        detailPhone: phone,
        date: new Date().toLocaleDateString()
      };
      const existingOrders = JSON.parse(localStorage.getItem('skaitechOrders')) || [];
      existingOrders.unshift(newOrder);
      localStorage.setItem('skaitechOrders', JSON.stringify(existingOrders));

      if (normalizeOrderStatus(newOrder.status) === ORDER_STATUS.COMPLETED) {
        alert(`Order completed successfully!\nNetwork: ${newOrder.network}\nSize: ${newOrder.package}\nPhone: ${phone}`);
      } else {
        const code = newOrder.shortId ? ` (code ${newOrder.shortId})` : '';
        alert(`Order submitted!\nNetwork: ${newOrder.network}\nSize: ${newOrder.package}\nPhone: ${phone}${code}\n\nThe bundle is being delivered. Track it under Orders.`);
      }
      closeBuyModal();
      if (document.getElementById('ordersTableBody')) loadStoredOrders();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to complete the data order. Your wallet was not charged if the provider failed.';
      alert(message);
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = 'Confirm & Buy';
      }
    }
}
// Run when page loads
document.addEventListener('DOMContentLoaded', async () => {
  loadDashboardAgentInfo();
  // Keep the dashboard's Standard Data cards aligned with admin price/stock changes.
  try {
    await loadStandardBundleCatalog();
  } catch (error) {
    console.warn('Standard Data catalog could not be loaded:', error);
  }
  selectNetwork('MTN');

  // Keep dashboard cards aligned with admin price edits while the page stays
  // open, including when the browser tab becomes visible again.
  const refreshWhenVisible = () => {
    if (!document.hidden) refreshStandardBundleCatalog();
  };
  document.addEventListener('visibilitychange', refreshWhenVisible);
  window.addEventListener('focus', refreshWhenVisible);
  window.setInterval(refreshWhenVisible, 30000);
});
// REALTIME ORDER SEARCH FILTER

//  // REALTIME ORDER SEARCH FILTER
let currentFilter = 'all';
let currentServiceTab = 'all';
let currentPage = 1;
let ordersPerPage = 10;

// SET ACTIVE FILTER PILL
function setFilter(status, element) {
    currentFilter = status;
    currentPage = 1;

    // Update pill active classes
    const buttons = document.querySelectorAll('#statusPills .pill-btn');
    buttons.forEach(btn => btn.classList.remove('active'));
    if (element) element.classList.add('active');

    filterOrders();
}

// SET ACTIVE SERVICE TYPE TAB (airtime / data / utility / all)
function setServiceTab(tab, element) {
    currentServiceTab = tab;
    currentPage = 1;

    const buttons = document.querySelectorAll('#serviceTabs .pill-btn');
    buttons.forEach(btn => btn.classList.remove('active'));
    if (element) element.classList.add('active');

    filterOrders();
}

/**
 * Every order the page knows about, cached so that searching and filtering
 * re-paginate over the full list instead of only the rows that happen to be on
 * the current page.
 */
let allOrders = [];
let selectedOrderForDetails = null;

function currentSearchTerm() {
  const searchInput = document.getElementById('orderSearch');
  return searchInput ? searchInput.value.trim().toLowerCase() : '';
}

// FILTER, PAGINATE AND RENDER ORDERS BY STATUS, SERVICE TYPE & SEARCH TEXT
function filterOrders() {
  const tableBody = document.getElementById('ordersTableBody');
  if (!tableBody) return;

  const searchText = currentSearchTerm();

  const filteredOrders = allOrders.filter(order => {
    const type = order.type || 'data';
    if (currentServiceTab !== 'all' && type !== currentServiceTab) return false;
    if (currentFilter !== 'all' && normalizeOrderStatus(order.status) !== normalizeOrderStatus(currentFilter)) {
      return false;
    }
    if (!searchText) return true;
    // Search across the fields an agent would actually recall an order by,
    // including both the 5-character code and the long tracking reference.
    return [order.shortId, order.id, order.network, order.phone, order.package, order.providerRef, order.providerStatus, order.date]
      .some(field => String(field || '').toLowerCase().includes(searchText));
  });

  // Summary totals always describe every order, not just the filtered page.
  updateTransactionSummary(allOrders);

  tableBody.innerHTML = '';

  const startIndex = (currentPage - 1) * ordersPerPage;
  const paginatedOrders = filteredOrders.slice(startIndex, startIndex + Number(ordersPerPage));

  paginatedOrders.forEach(order => {
    const status = normalizeOrderStatus(order.status);
    const label = ORDER_STATUS_LABELS[status];
    const type = order.type || 'data';
    const row = document.createElement('tr');
    row.setAttribute('data-status', status);
    row.setAttribute('data-service', type);
    // Orders show their short 5-character code; the long reference stays in the
    // row (and in the search index) so it can still be tracked.
    const orderId = fiveCharacterOrderCode(order.shortId || order.id);
    // The network belongs with the package details; the Service column names
    // the product instead of repeating the network in the service label.
    const details = [order.network, order.package].filter(Boolean).join(' · ');
    row.innerHTML = `
        <td class="cell-id">#${escapeOrderCell(orderId)}</td>
        <td>${escapeOrderCell(serviceLabel(type))}</td>
        <td>${escapeOrderCell(order.phone || '-')}</td>
        <td>${escapeOrderCell(details || '-')}</td>
        <td><span class="status-badge badge-${status}">${label}</span></td>
        <td class="cell-date">${escapeOrderCell(order.date || '')}</td>
    `;
    row.style.cursor = 'pointer';
    row.title = 'Tap to view order details';
    row.addEventListener('click', () => openOrderDetails(order));
    tableBody.appendChild(row);
  });

  // Toggle between Empty State message and Data Table display
  const emptyState = document.getElementById('emptyState');
  const table = document.getElementById('ordersTable');
  const emptyTitle = document.querySelector('#emptyState h3');
  const emptyText = document.querySelector('#emptyState p');
  if (emptyText) {
    emptyText.textContent = currentServiceTab === 'airtime'
      ? "You haven't placed any airtime purchases yet, or try searching with a different reference or phone number."
      : currentServiceTab === 'utility'
      ? "You haven't settled any utility bills yet, or try searching with a different reference or phone number."
      : currentServiceTab === 'data'
      ? "You haven't purchased any data bundles yet, or try searching with a different reference or phone number."
      : "You haven't placed any orders yet, or try searching with a different phone number.";
  }
  if (emptyTitle) {
    emptyTitle.textContent = searchText ? 'No matching orders' : 'No orders found';
  }

  if (paginatedOrders.length === 0) {
    if (emptyState) emptyState.style.display = 'block';
    if (table) table.style.display = 'none';
  } else {
    if (emptyState) emptyState.style.display = 'none';
    if (table) table.style.display = 'table';
  }

  const countDisplay = document.getElementById('ordersCountText');
  if (countDisplay) {
    countDisplay.textContent = `${filteredOrders.length} order${filteredOrders.length === 1 ? '' : 's'} found`;
  }

  updatePaginationUI(filteredOrders.length);
}
// LOAD AND DISPLAY ORDERS WITH STATUS ACTIONS
// RENDER TABLE (AUTOMATIC DISPLAY - NO DROPDOWN)
function openOrderDetails(order) {
    selectedOrderForDetails = order || null;
    const modal = document.getElementById('orderDetailsModal');
    const body = document.getElementById('orderDetailsBody');
    const subtitle = document.getElementById('orderDetailsSubtitle');
    const repeatButton = document.getElementById('repeatOrderButton');
    const hint = document.getElementById('repeatOrderHint');
    const editor = document.getElementById('repeatOrderEditor');
    const reportButton = document.getElementById('reportOrderButton');
    if (!modal || !body || !order) return;

    const orderCode = fiveCharacterOrderCode(order.shortId || order.id);
    const recipient = order.detailPhone || order.repeatPhone || order.phone || '—';
    const providerStatus = safeProviderStatus(order.providerStatus, 'UNKNOWN');
    const detailRows = [
        ['Order ID', `#${orderCode}`],
        ['Service', serviceLabel(order.type)],
        ['Network / details', [order.network, order.package].filter(Boolean).join(' · ') || '—'],
        ['Recipient', recipient],
        ['Status', ORDER_STATUS_LABELS[normalizeOrderStatus(order.status)]],
        ['System status', ORDER_STATUS_LABELS[normalizeOrderStatus(order.systemStatus || order.status)] || order.systemStatus || order.status || '—'],
        ['Provider status', providerStatus],
        ['Provider reference', order.providerRef || 'Not assigned yet'],
        ['Date', order.date || '—'],
    ];
    if (order.manualStatusNote) detailRows.push(['Admin note', order.manualStatusNote]);
    body.innerHTML = detailRows.map(([label, value]) => `<div><small style="display:block;color:#64748b;font-size:.72rem;margin-bottom:3px;">${escapeOrderCell(label)}</small><strong>${escapeOrderCell(value)}</strong></div>`).join('');
    if (subtitle) subtitle.textContent = 'Live status is checked from the provider before this view is refreshed.';

    const repeatKind = order.repeatKind || order.type;
    const canRepeat = repeatKind === 'data'
        ? Boolean(order.repeatPhone) && Number(order.repeatVolumeMb) > 0 && Boolean(order.repeatNetwork)
        : repeatKind === 'airtime'
          ? Boolean(order.repeatPhone) && Number(order.repeatAmount) > 0 && Boolean(order.repeatNetwork)
          : repeatKind === 'utility'
            ? Boolean(order.repeatAccountNumber) && Boolean(order.repeatBillType) && Number(order.repeatAmount) > 0 && Boolean(order.repeatCustomerPhone)
            : false;
    if (repeatButton) repeatButton.style.display = canRepeat ? 'inline-flex' : 'none';
    if (hint) hint.textContent = canRepeat
        ? 'Repeat uses the saved order details. Your wallet is checked and charged by the same protected purchase path before provider delivery starts.'
        : 'Repeat is unavailable because this older order is missing the details required for a safe duplicate.';
    if (editor) {
        const network = String(order.repeatNetwork || '').toLowerCase();
        const networkOptions = ['mtn', 'telecel', 'at', 'airteltigo'].map((value) => `<option value="${value}" ${network === value ? 'selected' : ''}>${value === 'at' || value === 'airteltigo' ? 'AirtelTigo' : value.toUpperCase()}</option>`).join('');
        if (repeatKind === 'data') {
            editor.innerHTML = `<label>Recipient phone<input id="repeatEditPhone" value="${escapeOrderCell(order.repeatPhone || '')}" inputmode="numeric"></label><label>Network<select id="repeatEditNetwork">${networkOptions}</select></label><label>Bundle size (MB)<input id="repeatEditVolume" type="number" min="1" step="1" value="${Number(order.repeatVolumeMb || 0)}"></label>`;
        } else if (repeatKind === 'airtime') {
            editor.innerHTML = `<label>Recipient phone<input id="repeatEditPhone" value="${escapeOrderCell(order.repeatPhone || '')}" inputmode="numeric"></label><label>Network<select id="repeatEditNetwork">${networkOptions}</select></label><label>Amount (GHS)<input id="repeatEditAmount" type="number" min="0.01" step="0.01" value="${Number(order.repeatAmount || 0).toFixed(2)}"></label>`;
        } else if (repeatKind === 'utility') {
            editor.innerHTML = `<label>Customer phone<input id="repeatEditPhone" value="${escapeOrderCell(order.repeatCustomerPhone || '')}" inputmode="numeric"></label><label>Account number<input id="repeatEditAccount" value="${escapeOrderCell(order.repeatAccountNumber || '')}"></label><label>Amount (GHS)<input id="repeatEditAmount" type="number" min="0.01" step="0.01" value="${Number(order.repeatAmount || 0).toFixed(2)}"></label>`;
        } else {
            editor.innerHTML = '<p style="margin:0;color:#64748b;font-size:.82rem;">This older order has no editable purchase details.</p>';
        }
    }
    if (reportButton) reportButton.style.display = order.sourceOrderId ? 'inline-flex' : 'none';
    modal.style.display = 'flex';
}

function closeOrderDetails() {
    const modal = document.getElementById('orderDetailsModal');
    if (modal) modal.style.display = 'none';
    selectedOrderForDetails = null;
}

async function repeatSelectedOrder() {
    const order = selectedOrderForDetails;
    const repeatKind = order?.repeatKind || order?.type;
    if (!order || !['data', 'airtime', 'utility'].includes(repeatKind)) return;
    const phone = String(document.getElementById('repeatEditPhone')?.value || order.repeatPhone || order.repeatCustomerPhone || '').replace(/[\s()-]/g, '');
    const networkType = String(document.getElementById('repeatEditNetwork')?.value || order.repeatNetwork || '').toLowerCase();
    const editedVolume = Number(document.getElementById('repeatEditVolume')?.value || order.repeatVolumeMb);
    const editedAmount = Number(document.getElementById('repeatEditAmount')?.value || order.repeatAmount);
    const editedAccount = String(document.getElementById('repeatEditAccount')?.value || order.repeatAccountNumber || '').trim();
    const prefixes = { mtn: ['024', '025', '053', '054', '055', '059'], telecel: ['020', '050'], at: ['026', '027', '056', '057'], airteltigo: ['026', '027', '056', '057'] };
    if (repeatKind !== 'utility') {
        if (!/^0\d{9}$/.test(phone)) return alert('The saved recipient number is not valid. Open a new order instead.');
        if (prefixes[networkType] && !prefixes[networkType].includes(phone.slice(0, 3))) {
            const label = networkType === 'airteltigo' ? 'AT' : networkType.toUpperCase();
            return alert(`This number is not an ${label} number. Enter a valid ${label} number for the selected network.`);
        }
    }
    if (repeatKind === 'data' && (!Number.isInteger(editedVolume) || editedVolume <= 0)) return alert('Enter a valid bundle size.');
    if (repeatKind === 'utility' && (!editedAccount || !order.repeatBillType || !/^0\d{9}$/.test(phone))) {
        return alert('The saved utility account details are incomplete. Open a new utility order instead.');
    }
    if (repeatKind !== 'data' && (!Number.isFinite(editedAmount) || editedAmount <= 0)) return alert('Enter a valid order amount.');

    const button = document.getElementById('repeatOrderButton');
    if (button) {
        button.disabled = true;
        button.textContent = 'Checking wallet…';
    }
    try {
        const session = await getValidAgentSession();
        let functionName = '';
        let body = {};
        let successMessage = '';
        if (repeatKind === 'data') {
            functionName = 'purchase-agent-data';
            body = { phone, networkType, volumeInMB: editedVolume };
            successMessage = 'Data order submitted';
        } else if (repeatKind === 'airtime') {
            functionName = 'create-airtime-payment';
            body = {
                phone,
                network: networkType,
                amount: editedAmount,
                paymentMethod: 'wallet',
                clientRequestId: `REPEAT-AIR-${crypto.randomUUID()}`,
            };
            successMessage = 'Airtime order submitted';
        } else {
            functionName = 'create-utility-bill-payment';
            body = {
                billType: String(order.repeatBillType),
                accountNumber: editedAccount,
                meterType: order.repeatMeterType || null,
                packageName: order.repeatPackageName || null,
                customerPhone: phone,
                amount: editedAmount,
            };
            successMessage = 'Utility order submitted';
        }
        const { data, error } = await supabase.functions.invoke(functionName, {
            body,
            headers: { Authorization: `Bearer ${session.access_token}` },
        });
        if (error || !data?.success) {
            let message = data?.error || error?.message || 'Unable to repeat this order.';
            if (error?.context instanceof Response) {
                const body = await error.context.clone().json().catch(() => null);
                message = body?.error || message;
            }
            throw new Error(message);
        }
        closeOrderDetails();
        alert(`${successMessage}. It is ${String(data.status || data.airtimeStatus || 'processing').toLowerCase()} until the provider confirms delivery. Order code: ${data.shortCode || data.orderCode || data.reference || 'pending'}.`);
        await loadStoredOrders();
    } catch (error) {
        alert(error instanceof Error ? error.message : 'Unable to repeat this order.');
    } finally {
        if (button) {
            button.disabled = false;
            button.textContent = 'Repeat this order';
        }
    }
}

async function reportSelectedOrder() {
    const order = selectedOrderForDetails;
    if (!order?.sourceOrderId || !order.sourceOrderType) return;
    const reason = window.prompt('Briefly describe the problem with this order:')?.trim();
    if (!reason) return;
    const details = window.prompt('Optional additional details:')?.trim() || '';
    try {
        const session = await getValidAgentSession();
        const { data, error } = await supabase.functions.invoke('report-agent-order', {
            body: { orderType: order.sourceOrderType, orderId: order.sourceOrderId, reason, details },
            headers: { Authorization: `Bearer ${session.access_token}` },
        });
        if (error || !data?.success) {
            let message = data?.error || error?.message || 'Unable to report this order.';
            if (error?.context instanceof Response) {
                const responseBody = await error.context.clone().json().catch(() => null);
                message = responseBody?.error || message;
            }
            throw new Error(message);
        }
        alert(data.alreadyReported ? 'This order is already reported and visible to the administrator.' : 'Order reported to the administrator.');
    } catch (error) {
        alert(error instanceof Error ? error.message : 'Unable to report this order.');
    }
}

function maskPhoneDisplay(phone) {
    const clean = String(phone || '').replace(/\D/g, '');
    if (!clean) return phone || '-';
    if (clean.length <= 6) return clean.length <= 2 ? clean : clean.slice(0, 1) + '*'.repeat(clean.length - 2) + clean.slice(-1);
    return clean.slice(0, 3) + '*'.repeat(clean.length - 7) + clean.slice(-4);
}

function updateTransactionSummary(orders) {
    const airtimeCount = orders.filter(o => o.type === 'airtime').length;
    const utilityCount = orders.filter(o => o.type === 'utility').length;
    const dataCount = orders.filter(o => o.type === 'data').length;

    // Count against the canonical state, not the raw provider wording, so a new
    // status string can never leave an order uncounted.
    const tally = orders.reduce((acc, order) => {
        acc[normalizeOrderStatus(order.status)] += 1;
        return acc;
    }, { pending: 0, processing: 0, completed: 0, failed: 0, cancelled: 0 });

    const setStat = (id, value) => {
        const el = document.getElementById(id);
        if (el) el.textContent = value;
    };

    setStat('statAirtime', airtimeCount);
    setStat('statUtility', utilityCount);
    setStat('statData', dataCount);
    setStat('statCompleted', tally.completed);
    setStat('statFailed', tally.failed + tally.cancelled);
    setStat('statPending', tally.pending + tally.processing);
}

/**
 * Asks the backend to check any data bundle orders that are still in flight
 * against the provider. Data is delivered asynchronously, so this is what moves
 * an order from Processing to Completed (or refunds it when it fails) instead of
 * guessing. Failures are non-fatal: the page still renders from the database.
 */
async function syncAgentDataOrders() {
    try {
        const session = await getValidAgentSession();
        if (!session) return;
        const { error } = await supabase.functions.invoke('sync-agent-data-order', {
            body: {},
            headers: { Authorization: `Bearer ${session.access_token}` }
        });
        if (error) console.warn('Data order sync did not complete:', error.message || error);
    } catch (error) {
        console.warn('Data order sync could not run:', error);
    }
}

async function fetchAllRows(queryFactory, pageSize = 1000) {
    const rows = [];
    for (let from = 0; ; from += pageSize) {
        const { data, error } = await queryFactory(from, from + pageSize - 1);
        if (error) throw error;
        rows.push(...(data || []));
        if (!data || data.length < pageSize) return rows;
    }
}

let ordersLoadInProgress = false;

async function loadStoredOrders() {
  if (ordersLoadInProgress) return;
  ordersLoadInProgress = true;
  try {
    await loadStoredOrdersInternal();
  } finally {
    ordersLoadInProgress = false;
  }
}

async function loadStoredOrdersInternal() {
    const tableBody = document.getElementById('ordersTableBody');
    if (!tableBody) return;

    const refreshBtn = document.getElementById('refreshOrdersBtn');
    if (refreshBtn) {
        refreshBtn.disabled = true;
        refreshBtn.innerHTML = '<i class="fa-solid fa-arrows-rotate fa-spin"></i> Syncing with provider...';
    }

    let savedOrders = JSON.parse(localStorage.getItem('skaitechOrders')) || [];
    try {
        const { data: { user } } = await supabase.auth.getUser();
        if (user) {
            // Reconcile in-flight data orders before reading them, so the table
            // shows the provider's real outcome rather than a stale snapshot.
            await syncAgentDataOrders();

            // Server-scoped transactions (airtime + utility) from the agent-transactions edge function.
            const txData = await fetchAgentTransactions();

            // Data bundle orders remain scoped via RLS to the authenticated agent.
            // Read every page so history remains complete after the first 1,000
            // rows instead of silently disappearing from the UI.
            const dataOrders = await fetchAllRows((from, to) => supabase
                .from('agent_data_orders')
                .select('id, provider_reference, short_code, provider_order_id, provider_status, provider_state, network_type, phone, volume_mb, amount, status, admin_status, admin_status_note, provider_response, created_at')
                .eq('agent_id', user.id)
                .order('created_at', { ascending: false })
                .range(from, to));

            // Public checkout orders are also Standard Data Bundle orders.
            const publicDataOrders = await fetchAllRows((from, to) => supabase
                .from('public_data_orders')
                .select('id, payment_reference, short_code, provider_reference, provider_status, provider_state, network_type, customer_name, customer_phone, volume_mb, sale_amount, status, admin_status, admin_status_note, provider_response, created_at')
                .eq('agent_id', user.id)
                .neq('status', 'pending_payment')
                .order('created_at', { ascending: false })
                .range(from, to));

            // Legacy wallet-page orders are stored separately from provider
            // orders. Include them so an order never vanishes just because it
            // was placed from agentWallet.html.
            let legacyWalletOrders = [];
            try {
                legacyWalletOrders = await fetchAllRows((from, to) => supabase
                    .from('orders')
                    .select('id, reference, short_code, network, bundle_size, recipient_phone, amount, status, admin_status, admin_status_note, created_at')
                    .eq('agent_id', user.id)
                    .order('created_at', { ascending: false })
                    .range(from, to));
            } catch (legacyError) {
                console.warn('Legacy wallet orders could not be read:', legacyError.message || legacyError);
            }

            const remoteOrders = [];
            if (txData?.airtime) {
                txData.airtime.forEach(o => {
                    remoteOrders.push({
                        id: o.reference || o.id.slice(0, 8),
                        sourceOrderId: o.id,
                        sourceOrderType: 'airtime_orders',
                        shortId: o.shortCode || '',
                        type: 'airtime',
                        network: o.networkLabel,
                        phone: o.phoneMasked,
                        package: `Airtime (GHS ${Number(o.amount).toFixed(2)})`,
                        status: o.statusLabel,
                        providerStatus: o.providerStatus || o.statusLabel,
                        providerRef: o.providerReference || '',
                        repeatKind: 'airtime',
                        repeatPhone: o.phone,
                        repeatNetwork: String(o.network || '').toLowerCase(),
                        repeatAmount: Number(o.amount),
                        detailPhone: o.phone,
                        date: new Date(o.createdAt).toLocaleDateString(),
                        rawDate: o.createdAt
                    });
                });
            }
            if (txData?.utility) {
                txData.utility.forEach(o => {
                    remoteOrders.push({
                        id: o.reference || o.id.slice(0, 8),
                        sourceOrderId: o.id,
                        sourceOrderType: 'utility_orders',
                        shortId: o.shortCode || '',
                        type: 'utility',
                        network: o.billLabel,
                        phone: o.phoneMasked,
                        package: `${o.packageName || o.billLabel} (GHS ${Number(o.amount).toFixed(2)}) • Acct ${o.accountMasked}`,
                        status: o.statusLabel,
                        providerStatus: o.providerStatus || o.statusLabel,
                        providerRef: o.providerReference || '',
                        repeatKind: 'utility',
                        repeatAccountNumber: o.accountNumber,
                        repeatBillType: o.billType,
                        repeatMeterType: o.meterType || null,
                        repeatPackageName: o.packageName || null,
                        repeatCustomerPhone: o.customerPhone || o.phone,
                        repeatAmount: Number(o.amount),
                        detailPhone: o.phoneMasked || o.phone,
                        date: new Date(o.createdAt).toLocaleDateString(),
                        rawDate: o.createdAt
                    });
                });
            }
            if (dataOrders) {
                dataOrders.forEach(o => {
                    remoteOrders.push({
                        id: o.provider_reference || o.id.slice(0, 8),
                        sourceOrderId: o.id,
                        sourceOrderType: 'agent_data_orders',
                        shortId: o.short_code || '',
                        type: 'data',
                        network: (o.network_type || '').toUpperCase(),
                        phone: maskPhoneDisplay(o.phone),
                        package: `${formatDataVolume(o.volume_mb)} (GHS ${Number(o.amount).toFixed(2)})`,
                        systemStatus: o.status,
                        manualStatus: o.admin_status || '',
                        manualStatusNote: o.admin_status_note || '',
                        status: o.admin_status || o.status,
                        providerStatus: o.provider_status || o.provider_response?.lastProviderStatus || o.provider_response?.providerStatus || 'UNKNOWN',
                        providerRef: o.provider_order_id || o.provider_reference || '',
                        repeatKind: 'data',
                        repeatPhone: o.phone,
                        repeatNetwork: o.network_type,
                        repeatVolumeMb: Number(o.volume_mb),
                        detailPhone: o.phone,
                        date: new Date(o.created_at).toLocaleDateString(),
                        rawDate: o.created_at
                    });
                });
            }
            if (legacyWalletOrders) {
                legacyWalletOrders.forEach(o => {
                    remoteOrders.push({
                        id: o.reference || o.id.slice(0, 8),
                        sourceOrderId: o.id,
                        sourceOrderType: 'orders',
                        shortId: o.short_code || '',
                        type: 'data',
                        network: (o.network || '').toUpperCase(),
                        phone: maskPhoneDisplay(o.recipient_phone),
                        package: `${o.bundle_size || 'Data bundle'} (GHS ${Number(o.amount).toFixed(2)})`,
                        systemStatus: o.status || ORDER_STATUS.PROCESSING,
                        manualStatus: o.admin_status || '',
                        manualStatusNote: o.admin_status_note || '',
                        status: o.admin_status || o.status || ORDER_STATUS.PROCESSING,
                        providerStatus: o.status || 'UNKNOWN',
                        providerRef: '',
                        repeatKind: 'data',
                        repeatPhone: o.recipient_phone,
                        repeatNetwork: String(o.network || '').toLowerCase(),
                        repeatVolumeMb: volumeFromBundleLabel(o.bundle_size),
                        detailPhone: o.recipient_phone,
                        date: new Date(o.created_at).toLocaleDateString(),
                        rawDate: o.created_at
                    });
                });
            }
            if (publicDataOrders) {
                publicDataOrders.forEach(o => {
                    remoteOrders.push({
                        id: o.payment_reference || o.id.slice(0, 8),
                        sourceOrderId: o.id,
                        sourceOrderType: 'public_data_orders',
                        shortId: o.short_code || '',
                        type: 'data',
                        network: (o.network_type || '').toUpperCase(),
                        phone: maskPhoneDisplay(o.customer_phone),
                        package: `${formatDataVolume(o.volume_mb)} (GHS ${Number(o.sale_amount).toFixed(2)})`,
                        systemStatus: o.status,
                        manualStatus: o.admin_status || '',
                        manualStatusNote: o.admin_status_note || '',
                        status: o.admin_status || o.status,
                        providerStatus: o.provider_status || o.provider_response?.lastProviderStatus || o.provider_response?.providerStatus || 'UNKNOWN',
                        providerRef: o.provider_reference || '',
                        repeatKind: 'data',
                        repeatPhone: o.customer_phone,
                        repeatNetwork: o.network_type,
                        repeatVolumeMb: Number(o.volume_mb),
                        detailPhone: o.customer_phone,
                        date: new Date(o.created_at).toLocaleDateString(),
                        rawDate: o.created_at
                    });
                });
            }
            if (remoteOrders.length > 0) {
                // Sort all orders chronologically descending
                remoteOrders.sort((a, b) => new Date(b.rawDate || 0).getTime() - new Date(a.rawDate || 0).getTime());
                const existingIds = new Set(remoteOrders.map(r => String(r.id).toUpperCase()));
                savedOrders = [...remoteOrders, ...savedOrders.filter(s => !existingIds.has(String(s.id).toUpperCase()))];
                try {
                    localStorage.setItem('skaitechOrders', JSON.stringify(savedOrders));
                } catch (_) {}
            }
        }
    } catch (e) {
        console.warn('Could not load remote agent orders:', e);
    } finally {
        if (refreshBtn) {
            refreshBtn.disabled = false;
            refreshBtn.innerHTML = '<i class="fa-solid fa-arrows-rotate"></i> Refresh Live Status';
        }
    }

    try {
        const localAirtime = JSON.parse(localStorage.getItem('skaitech_airtime_orders') || '[]');
        const existingIds = new Set(savedOrders.map(s => String(s.id).toUpperCase()));
        localAirtime.forEach(o => {
            const rawRef = o.reference || o.orderId || o.shortCode;
            if (rawRef && !existingIds.has(String(rawRef).toUpperCase())) {
                const code5 = o.shortCode || o.orderId || (o.reference && o.reference.length === 5 ? o.reference : o.reference?.slice(-5)?.toUpperCase()) || 'AIRTM';
                savedOrders.push({
                    id: code5,
                    shortId: code5,
                    type: 'airtime',
                    network: (o.network || 'AIRTIME').toUpperCase(),
                    phone: maskPhoneDisplay(o.phone),
                    package: `Airtime (GHS ${Number(o.amount).toFixed(2)})`,
                    status: o.airtimeStatus || 'pending',
                    providerRef: '',
                    date: o.createdAt ? new Date(o.createdAt).toLocaleDateString() : 'Recent'
                });
            }
        });
    } catch {
        // Ignore local cache read error
    }

    // Cache the full list; filterOrders() owns filtering, pagination and
    // rendering so the search box and the filter pills behave consistently.
    allOrders = savedOrders;
    currentPage = 1;
    filterOrders();
}

// RUN ON PAGE LOAD
document.addEventListener('DOMContentLoaded', () => {
  loadStoredOrders();
  if (document.getElementById('ordersTableBody')) {
    window.setInterval(() => {
      if (!document.hidden) loadStoredOrders();
    }, 20000);
  }
});

function updatePaginationUI(totalOrders) {
  const totalPages = Math.ceil(totalOrders / ordersPerPage) || 1;
  const pageIndicator = document.getElementById('pageIndicator');
  const prevBtn = document.getElementById('prevBtn');
  const nextBtn = document.getElementById('nextBtn');

  if (pageIndicator) pageIndicator.innerText = `Page ${currentPage} of ${totalPages}`;
  if (prevBtn) prevBtn.disabled = currentPage === 1;
  if (nextBtn) nextBtn.disabled = currentPage >= totalPages;
}

function changePage(direction) {
  currentPage += direction;
  filterOrders();
}

function changePageSize(newSize) {
    ordersPerPage = Number(newSize);
    currentPage = 1;
    filterOrders();
}

function handleReportMessage(event) {
    event.preventDefault();
    const name = document.getElementById('msgName').value;
    const email = document.getElementById('msgEmail').value;
    const subject = document.getElementById('msgSubject').value;
    const message = document.getElementById('msgContent').value;

    const mailSubject = `[Help Desk] ${subject} - ${name}`;
    const mailBody = `Name: ${name}\nEmail: ${email}\nSubject: ${subject}\n\nMessage:\n${message}`;
    const mailtoLink = `mailto:skaitechgh360@gmail.com?subject=${encodeURIComponent(mailSubject)}&body=${encodeURIComponent(mailBody)}`;

    window.location.href = mailtoLink;
    document.getElementById('reportMessageForm').reset();
}
function toggleFaq(button) {
    const item = button.parentElement;
    const isActive = item.classList.contains('active');

    // Close all FAQ items first
    document.querySelectorAll('.faq-item').forEach(el => {
        el.classList.remove('active');
    });

    // If it wasn't active before, open it now
    if (!isActive) {
        item.classList.add('active');
    }
}

const menuToggleBtn = document.getElementById('menuToggleBtn');
const dropdownMenu = document.getElementById('dropdownMenu');

if (menuToggleBtn && dropdownMenu) {
    menuToggleBtn.addEventListener('click', () => {
        if (dropdownMenu.style.display === 'none' || dropdownMenu.style.display === '') {
            dropdownMenu.style.display = 'block';
        } else {
            dropdownMenu.style.display = 'none';
        }
    });
}

// function toggleMenu() {
//     const dropdown = document.getElementById('dropdownMenu');
//     const symbol = document.getElementById('menuIconSymbol');


function toggleMenu() {
    const dropdown = document.getElementById('dropdownMenu');
    const overlay = document.getElementById('menuOverlay');
    const symbol = document.getElementById('menuIconSymbol');

    if (dropdown) {
        dropdown.classList.toggle('active');
    }
    if (overlay) {
        overlay.classList.toggle('active');
    }
    if (symbol && dropdown) {
        symbol.innerHTML = dropdown.classList.contains('active') ? '&times;' : '&#8801;';
    }
}

function openForgotModal(event) {
    event.preventDefault();
    document.getElementById('forgotPasswordModal').style.display = 'flex';
}

function closeForgotModal() {
    document.getElementById('forgotPasswordModal').style.display = 'none';
}

async function submitPasswordReset() {
    const input = document.getElementById('resetEmailOrPhone');
    const email = String(input?.value || '').trim().toLowerCase();

    if (!email || !/^\S+@\S+\.\S+$/.test(email)) {
        alert('Enter the email address registered to your account.');
        return;
    }

    const button = document.querySelector('#forgotPasswordModal button[onclick="submitPasswordReset()"]');
    if (button) {
        button.disabled = true;
        button.textContent = 'Sending…';
    }
    try {
        const redirectTo = new URL('login.html?recovery=true', window.location.origin).href;
        const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo });
        if (error) throw error;
        input.value = '';
        closeForgotModal();
        alert('If that email is registered, a password reset link has been sent. Check your inbox and spam folder.');
    } catch (error) {
        console.error('Password reset request failed:', error);
        alert(error?.message || 'Could not send a reset link. Please try again later.');
    } finally {
        if (button) {
            button.disabled = false;
            button.textContent = 'Send Reset Link';
        }
    }
}

async function handlePasswordRecovery(event) {
    event.preventDefault();
    const password = document.getElementById('newAccountPassword')?.value || '';
    const confirmation = document.getElementById('confirmAccountPassword')?.value || '';
    if (password.length < 6) {
        alert('Use a password with at least 6 characters.');
        return;
    }
    if (password !== confirmation) {
        alert('The passwords do not match.');
        return;
    }

    try {
        const { data: { session }, error: sessionError } = await supabase.auth.getSession();
        if (sessionError || !session) throw new Error('This reset link is invalid or expired. Request a new one.');
        const { error } = await supabase.auth.updateUser({ password });
        if (error) throw error;
        await supabase.auth.signOut();
        alert('Your password has been updated. Sign in with your new password.');
        window.location.replace('login.html');
    } catch (error) {
        console.error('Password update failed:', error);
        alert(error?.message || 'Could not update your password. Request a new reset link and try again.');
    }
}

function togglePasswordVisibility(inputId = 'passwordInput', iconId = 'eyeIcon', toggleButton = null) {
    const passwordInput = document.getElementById(inputId);
    const eyeIcon = document.getElementById(iconId);
    if (!passwordInput || !eyeIcon) return;

    if (passwordInput.type === 'password') {
        passwordInput.type = 'text';
        eyeIcon.classList.remove('fa-eye');
        eyeIcon.classList.add('fa-eye-slash'); // Changes to a slashed eye when visible
        toggleButton?.setAttribute('aria-label', 'Hide password');
        toggleButton?.setAttribute('title', 'Hide password');
    } else {
        passwordInput.type = 'password';
        eyeIcon.classList.remove('fa-eye-slash');
        eyeIcon.classList.add('fa-eye');
        toggleButton?.setAttribute('aria-label', 'Show password');
        toggleButton?.setAttribute('title', 'Show password');
    }
}

// Low balance check guard function for orders placed from dashboard
function checkOrderBalanceBeforeAction(orderPrice) {
    let balance = parseFloat(localStorage.getItem('agent_wallet_balance')) || 0;
    if (balance < orderPrice) {
        alert(`⚠️ Warning: Your account balance (GHS ${balance.toFixed(2)}) is too low for this transaction! Please fund your wallet.`);
        window.location.href = 'agentWallet.html';
        return false;
    }
    return true;
}

// Populate popup balance on load
document.addEventListener('DOMContentLoaded', () => {
    const popupBal = document.getElementById('popupBalanceVal');
    if (popupBal) {
        const bal = parseFloat(localStorage.getItem('agent_wallet_balance')) || 0;
        popupBal.innerText = `GHS ${bal.toFixed(2)}`;
    }
});
/* ---- AGENT-ONLY SERVICE GATING (server-verified, redirects to auth) ---- */
// Builds the agent sign-in URL with a return target.
function agentLoginUrl(redirectPath) {
    const params = new URLSearchParams();
    params.set('action', 'agent');
    params.set('notice', 'agent');
    if (redirectPath) params.set('redirect', redirectPath);
    return `login.html?${params.toString()}`;
}

// Builds the Sign In / Register URL with an agent prompt and a return target.
function agentActionLoginUrl(redirectPath) {
    const params = new URLSearchParams();
    params.set('action', 'agent');
    params.set('notice', 'agent');
    params.set('register', 'true');
    if (redirectPath) params.set('redirect', redirectPath);
    return `login.html?${params.toString()}`;
}

// Sends visitors who are not verified agents to the Sign In / Sign Up page
// with a prompt to create an agent account.
function redirectToAgentAuth(redirectPath) {
    window.location.href = agentActionLoginUrl(redirectPath);
    return false;
}

function redirectToAgentLogin(redirectPath) {
    window.location.href = agentLoginUrl(redirectPath);
    return false;
}

async function handleUtilityClick(event, service = 'ecg') {
    if (event) event.preventDefault();
    const target = `utilityBills.html?service=${encodeURIComponent(service)}`;

    try {
        const { isAgent } = await checkAgentAccessServer();
        if (isAgent) {
            window.location.href = target;
            return false;
        }
    } catch (err) {
        console.warn('Error checking agent authorization for utility service:', err);
    }

    return redirectToAgentAuth(target);
}

function openAgentModal() {
    const modal = document.getElementById('agentGateModal');
    if (modal) {
        modal.classList.add('active');
    } else {
        if (confirm('Skaitech Utility Bill payments (ECG Prepaid, Ghana Water, and TV Subscriptions) require a verified Agent account.\n\nWould you like to register as an Agent now?')) {
            window.location.href = 'login.html?register=true';
        }
    }
}

function closeAgentModal() {
    const modal = document.getElementById('agentGateModal');
    if (modal) modal.classList.remove('active');
}

/* ---- PUBLIC AIRTIME NAVIGATION ---- */
async function handleAirtimeClick(networkKey, event) {
    if (event) event.preventDefault();
    const target = networkKey ? `airtime.html?network=${encodeURIComponent(networkKey)}` : 'airtime.html';
    // Airtime is available to guests through the phone-only Skaipay checkout;
    // authenticated agents still enter the same page and keep their wallet
    // payment path there.
    window.location.href = target;
    return false;
}

function openAirtimeAgentModal() {
    const modal = document.getElementById('airtimeAgentGateModal');
    if (modal) {
        modal.classList.add('active');
        return;
    }
    if (confirm('Agent Registration Required\n\nOnly registered agents can purchase airtime. Please register as an agent to continue.')) {
        window.location.href = 'login.html?register=true';
    } else {
        return false;
    }
}

function closeAirtimeAgentModal() {
    const modal = document.getElementById('airtimeAgentGateModal');
    if (modal) modal.classList.remove('active');
}

// Global Window Bindings for HTML Inline Event Handlers
window.toggleDrawer = toggleDrawer;
window.selectNetwork = selectNetwork;
window.openBuyModal = openBuyModal;
window.closeBuyModal = closeBuyModal;
window.processPurchase = processPurchase;
window.setFilter = setFilter;
window.setServiceTab = setServiceTab;
window.filterOrders = filterOrders;
window.openOrderDetails = openOrderDetails;
window.closeOrderDetails = closeOrderDetails;
window.repeatSelectedOrder = repeatSelectedOrder;
window.reportSelectedOrder = reportSelectedOrder;
window.changePage = changePage;
window.changePageSize = changePageSize;
window.openForgotModal = openForgotModal;
window.closeForgotModal = closeForgotModal;
window.submitPasswordReset = submitPasswordReset;
window.handlePasswordRecovery = handlePasswordRecovery;
window.togglePasswordVisibility = togglePasswordVisibility;
window.handleRegistration = handleRegistration;
window.handleLogin = handleLogin;
window.switchTab = switchTab;
window.toggleFaq = toggleFaq;
window.toggleMenu = toggleMenu;
window.handleReportMessage = handleReportMessage;
window.loadStoredOrders = loadStoredOrders;
window.loadDashboardAgentInfo = loadDashboardAgentInfo;
window.loadUserData = loadUserData;
window.handleUtilityClick = handleUtilityClick;
window.openAgentModal = openAgentModal;
window.closeAgentModal = closeAgentModal;
window.handleAirtimeClick = handleAirtimeClick;
window.redirectToAgentLogin = redirectToAgentLogin;
window.openAirtimeAgentModal = openAirtimeAgentModal;
window.closeAirtimeAgentModal = closeAirtimeAgentModal;

async function loadUserData() {
  const currentPath = window.location.pathname.toLowerCase();

  const isLoginPage = currentPath.endsWith('login.html');
  const isPublicPage = isLoginPage ||
    currentPath.endsWith('index.html') ||
    currentPath.endsWith('ourhelpdesk.html') ||
    currentPath.endsWith('nonagentbuyers.html') ||
    currentPath.endsWith('nonagenttrachorder.html') ||
    currentPath.endsWith('resultschecker.html') ||
    currentPath.endsWith('utilitybills.html') ||
    currentPath.endsWith('nonagentdashboard.html') ||
    currentPath.endsWith('afa.html') ||
    currentPath === '/' ||
    currentPath.endsWith('/');

  const isProtectedAgentPage = currentPath.endsWith('dashboard.html') ||
    currentPath.endsWith('orders.html') ||
    currentPath.endsWith('agentWallet.html') ||
    currentPath.endsWith('deposit.html') ||
    currentPath.endsWith('store.html') ||
    currentPath.endsWith('store-pricing.html') ||
    currentPath.endsWith('referrals.html') ||
    currentPath.endsWith('agentafa.html');

  // An existing authenticated user should not see the sign-in form again.
  // Return them to the requested page, or to the agent home dashboard.
  if (isLoginPage) {
    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const isPasswordRecovery = new URLSearchParams(window.location.search).get('recovery') === 'true' ||
      hashParams.get('type') === 'recovery';
    if (isPasswordRecovery) return;
    try {
      const { data: { user }, error } = await supabase.auth.getUser();
      if (!error && user) {
        window.location.replace(postAuthRedirect());
        return;
      }
    } catch (authErr) {
      console.warn('Could not restore the saved login session:', authErr);
    }
    return;
  }

  // Public pages remain accessible while the agent session stays active.
  if (isPublicPage && !isProtectedAgentPage) {
    return;
  }

  try {
    let userName = localStorage.getItem('currentAgentName') || localStorage.getItem('agent_name') || 'Valued Agent';
    let agentCode = localStorage.getItem('currentAgentCode') || generateAgentCode();
    let walletBalance = parseFloat(localStorage.getItem('agent_wallet_balance')) || 0.00;

    // 1. Try to get Supabase session
    try {
      const { data: { user }, error: userError } = await supabase.auth.getUser();

      if (user && !userError) {
        // Enforce verified agent role for protected agent pages
        const isPrimaryOwner = (user.email || '').toLowerCase() === 'seidumobiriahidu@gmail.com';
        let { data: agentData, error: agentError } = await supabase
          .from('agents')
          .select('id, role, full_name, agent_code, status, is_active')
          .eq('id', user.id)
          .single();

        const isInactiveAgent = !isPrimaryOwner && agentData && (agentData.status !== 'active' || agentData.is_active === false);
        if (isProtectedAgentPage && (agentError || !agentData || !['agent', 'admin', 'super_admin'].includes(agentData.role) || isInactiveAgent)) {
          console.warn('Unauthorized access attempt to agent portal:', user.id);
          localStorage.removeItem('currentAgentCode');
          localStorage.removeItem('agent_wallet_balance');
          await supabase.auth.signOut();
          alert(isInactiveAgent
            ? 'Your agent account is suspended or cancelled. Contact the administrator to reactivate it.'
            : 'Access Denied: This portal requires a verified Skaitech Agent account.');
          window.location.href = 'index.html';
          return;
        }

        const { data: profileData, error: profileError } = await supabase
          .from('profiles')
          .select('full_name, agent_code')
          .eq('id', user.id)
          .single();

        if (profileData && !profileError) {
          if (profileData.full_name) userName = profileData.full_name;
          if (profileData.agent_code) agentCode = profileData.agent_code;
        } else if (agentData) {
          if (agentData.full_name) userName = agentData.full_name;
          if (agentData.agent_code) agentCode = agentData.agent_code;
        }

        const { data: walletData, error: walletError } = await supabase
          .from('wallets')
          .select('balance')
          .eq('id', user.id)
          .single();

        if (walletData && !walletError && walletData.balance !== null && walletData.balance !== undefined) {
          walletBalance = parseFloat(walletData.balance);
        }
      } else if (isProtectedAgentPage) {
        rememberAuthReturnTarget();
        window.location.href = 'login.html';
        return;
      }
    } catch (authErr) {
      console.error('Supabase auth check failed:', authErr);
      if (isProtectedAgentPage) {
        rememberAuthReturnTarget();
        window.location.href = 'login.html';
        return;
      }
    }

    // Cache latest values
    localStorage.setItem('currentAgentName', userName);
    localStorage.setItem('agent_name', userName);
    localStorage.setItem('currentAgentCode', agentCode);
    localStorage.setItem('agent_wallet_balance', walletBalance);

    // Update UI elements across various dashboard pages
    const nameElement = document.getElementById('displayAgentName') || document.getElementById('userName');
    const codeElement = document.getElementById('displayAgentCode') || document.getElementById('agentCode');
    const avatarElement = document.getElementById('userAvatarInitials') || document.getElementById('walletAgentInitials');
    const popupBalElement = document.getElementById('popupBalanceVal');
    const balanceElement = document.getElementById('agentWalletBalance') || document.getElementById('walletPageBalance') || document.getElementById('walletHeaderDisplay') || document.getElementById('cashoutWalletBalDisplay');

    if (nameElement) nameElement.innerText = userName;
    if (codeElement) {
      codeElement.innerText = codeElement.id === 'displayAgentCode' ? `AGENT CODE: ${agentCode}` : agentCode;
    }
    if (popupBalElement) popupBalElement.innerText = `GHS ${walletBalance.toFixed(2)}`;
    if (balanceElement) {
      if (balanceElement.id === 'walletHeaderDisplay') {
        balanceElement.innerText = `Wallet Balance: GHS ${walletBalance.toFixed(2)}`;
      } else {
        balanceElement.innerText = `GHS ${walletBalance.toFixed(2)}`;
      }
    }

    if (avatarElement && userName) {
      const parts = userName.trim().split(/\s+/);
      let initials = 'AG';
      if (parts.length >= 2) {
        initials = parts[0][0] + parts[1][0];
      } else if (parts.length === 1 && parts[0].length > 0) {
        initials = parts[0].slice(0, 2);
      }
      avatarElement.innerText = initials.toUpperCase();
    }
  } catch (err) {
    console.error('Unexpected error in loadUserData:', err);
  }
}

// Execute on DOM load
document.addEventListener('DOMContentLoaded', loadUserData);
