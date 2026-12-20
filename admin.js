import { supabase, readFunctionError } from './supabaseClient.js';
import { requireAdminAccess, PRIMARY_SUPER_ADMIN_EMAIL } from './agentAuthGuard.js';
import { getAgentStoreUrl, getPlatformName, getSystemRootUrl } from './qrConfig.js';
import { copyText, downloadCanvas, printQrCanvas, renderHighResolutionQr, shareQr } from './qrFeature.js';

// Application State
let currentUser = null;
let currentAgent = null;
let isSuperAdmin = false;
let activeSection = 'data-module';
let activeDataSubTab = 'orders';
let currentDataCatalogFilter = 'standard';
let activeHistSubTab = 'tx';
let currentUtilityService = 'ecg_prepaid';
let currentUtilityCategoryFilter = 'all';

// Cached Datasets
let cachedDataOrders = [];
let cachedDataStockItems = [];
let cachedAirtimeOrders = [];
let cachedUtilityOrders = [];
let cachedNonAgentHistory = [];
let cachedWallets = [];
let cachedAdmins = [];
let cachedSystemControls = { services: [], bundles: [] };
let selectedWalletUser = null;
let activeSectionRefreshInProgress = false;
let adminNotifications = [];
let adminNotificationPoll = null;
let adminNotificationLoginNoticeShown = false;

// Constant Configurations
const TV_PACKAGES = {
  dstv: [
    { name: 'DStv Padi', price: 75 },
    { name: 'DStv Access', price: 110 },
    { name: 'DStv Family', price: 180 },
    { name: 'DStv Compact', price: 300 },
    { name: 'DStv Compact Plus', price: 450 },
    { name: 'DStv Premium', price: 680 },
    { name: 'Custom Top-Up Amount', price: 0 }
  ],
  gotv: [
    { name: 'GOtv Smallie', price: 30 },
    { name: 'GOtv Jinja', price: 50 },
    { name: 'GOtv Jolli', price: 80 },
    { name: 'GOtv Max', price: 125 },
    { name: 'GOtv Supa', price: 175 },
    { name: 'GOtv Supa Plus', price: 240 },
    { name: 'Custom Top-Up Amount', price: 0 }
  ],
  startimes: [
    { name: 'StarTimes Nova', price: 30 },
    { name: 'StarTimes Basic', price: 55 },
    { name: 'StarTimes Classic', price: 75 },
    { name: 'StarTimes Super', price: 110 },
    { name: 'Custom Top-Up Amount', price: 0 }
  ]
};

const PRICE_COMMISSION_SERVICES = [
  { key: 'ecg_prepaid', label: 'ECG Prepaid' },
  { key: 'ecg_postpaid', label: 'ECG Postpaid' },
  { key: 'ghana_water', label: 'Ghana Water' },
  { key: 'startimes', label: 'StarTimes' },
  { key: 'gotv', label: 'GOtv' },
  { key: 'dstv', label: 'DStv' },
  { key: 'mtn_airtime', label: 'MTN Airtime' },
  { key: 'telecel_airtime', label: 'Telecel Airtime' },
  { key: 'airteltigo_airtime', label: 'AirtelTigo Airtime' },
];

// Helpers
const money = (val) => `GHS ${Number(val || 0).toFixed(2)}`;
const escapeHtml = (str) =>
  String(str ?? '').replace(/[&<>'"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));

const UNKNOWN_STATUS_VALUES = new Set(['', 'unknown', 'n/a', 'na', 'null', 'undefined', 'not available', 'not_available']);

function statusLabelFromState(value) {
  const state = String(value || '').trim().toLowerCase().replace(/[-\s]+/g, '_');
  if (['successful', 'success', 'completed', 'delivered', 'approved'].includes(state)) return 'DELIVERED';
  if (['failed', 'failure', 'rejected', 'error'].includes(state)) return 'FAILED';
  if (['cancelled', 'canceled'].includes(state)) return 'CANCELLED';
  if (state === 'pending_payment') return 'AWAITING PAYMENT';
  if (['pending', 'processing', 'queued', 'submitted', 'accepted', 'initiated'].includes(state)) return 'PROCESSING';
  return '';
}

function resolveProviderStatus(providerStatus, providerState, providerResponse, internalStatus) {
  const response = providerResponse && typeof providerResponse === 'object' ? providerResponse : {};
  const hasLiveAnswer = [
    response.lastProviderStatus,
    response.lastProviderState,
    response.lastStatusCheckedAt,
    response.syncedAt,
    response.livePayload,
  ].some((value) => value !== null && value !== undefined && String(value).trim() !== '');
  const candidates = [
    response.lastProviderStatus,
    response.lastProviderState,
    providerStatus,
    providerState,
    response.providerStatus,
    response.status,
  ];
  for (const candidate of candidates) {
    const text = candidate === null || candidate === undefined ? '' : String(candidate).trim();
    const normalized = text.toLowerCase().replace(/[-\s]+/g, '_');
    if (!UNKNOWN_STATUS_VALUES.has(normalized)
      && (hasLiveAnswer || !['pending', 'processing', 'queued', 'submitted', 'accepted', 'initiated'].includes(normalized))) {
      return text;
    }
  }
  return hasLiveAnswer ? (statusLabelFromState(providerState) || 'PROVIDER STATUS UNAVAILABLE') : 'PROVIDER STATUS UNAVAILABLE';
}

function safeProviderStatus(value, fallback = 'PROVIDER STATUS UNAVAILABLE') {
  const text = value === null || value === undefined ? '' : String(value).trim();
  return UNKNOWN_STATUS_VALUES.has(text.toLowerCase()) ? fallback : text;
}

function actualPaymentAmount(order) {
  const gross = Number(order?.payment_gross_amount);
  if (Number.isFinite(gross) && gross > 0) return gross;

  const paystackGross = Number(order?.paystack_gross_amount);
  if (Number.isFinite(paystackGross) && paystackGross > 0) return paystackGross;

  const sale = Number(order?.sale_amount);
  const fee = Number(order?.payment_fee_amount ?? order?.payment_fee ?? 0);
  if (Number.isFinite(sale) && sale > 0) return sale + (Number.isFinite(fee) ? fee : 0);
  return Number(order?.amount || 0);
}

function fiveCharacterAdminOrderCode(value) {
  const text = String(value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  return /^[A-Z0-9]{5}$/.test(text) ? text : text.slice(-5) || '-----';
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

function showToast(message, type = 'success') {
  const toast = document.getElementById('toast');
  const icon = document.getElementById('toastIcon');
  const text = document.getElementById('toastMessage');
  if (!toast) return;

  toast.className = `${type} show`;
  icon.className = type === 'success' ? 'fa-solid fa-circle-check' : 'fa-solid fa-circle-exclamation';
  text.textContent = message;

  setTimeout(() => {
    toast.className = '';
  }, 4000);
}

function formatAdminNotificationDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Just now' : date.toLocaleString();
}

function adminNotificationIcon(kind) {
  return kind === 'success' ? 'fa-circle-check' : kind === 'error' ? 'fa-circle-exclamation' : kind === 'info' ? 'fa-circle-info' : 'fa-bell';
}

function renderAdminNotifications() {
  const list = document.getElementById('adminNotificationList');
  const badge = document.getElementById('adminNotificationBadge');
  if (!list || !badge) return;

  const unreadCount = adminNotifications.filter((notification) => !notification.read_at).length;
  badge.textContent = unreadCount > 99 ? '99+' : String(unreadCount);
  badge.hidden = unreadCount === 0;

  if (!adminNotifications.length) {
    list.innerHTML = '<div style="padding: 16px; color: var(--text-muted); font-size: 0.74rem;">No notifications yet.</div>';
    return;
  }

  list.innerHTML = adminNotifications.map((notification) => {
    const kind = String(notification.kind || 'info');
    const unreadClass = notification.read_at ? '' : ' unread';
    return `
      <button type="button" class="admin-notification-item${unreadClass}" data-admin-notification-id="${escapeHtml(notification.id)}">
        <span class="admin-notification-icon"><i class="fa-solid ${adminNotificationIcon(kind)}"></i></span>
        <span class="admin-notification-copy">
          <span class="admin-notification-title">${escapeHtml(notification.title || 'Notification')}</span>
          <span class="admin-notification-body">${escapeHtml(notification.body || '')}</span>
          <span class="admin-notification-time">${escapeHtml(formatAdminNotificationDate(notification.created_at))}</span>
        </span>
      </button>
    `;
  }).join('');
}

async function loadAdminNotifications({ showLoginNotice = false } = {}) {
  if (!currentUser) return;

  try {
    const { data, error } = await supabase
      .from('notifications')
      .select('id, title, body, kind, read_at, created_at, order_table, order_id')
      .eq('user_id', currentUser.id)
      .order('created_at', { ascending: false })
      .limit(30);
    if (error) throw error;

    adminNotifications = data || [];
    renderAdminNotifications();

    const unreadPayout = adminNotifications.find((notification) => (
      !notification.read_at && notification.order_table === 'agent_payouts'
    ));
    if (showLoginNotice && unreadPayout && !adminNotificationLoginNoticeShown) {
      adminNotificationLoginNoticeShown = true;
      showToast('New store commission withdrawal request. Open the bell to review it.', 'success');
    }
  } catch (error) {
    // Notifications are auxiliary UI. A missing/temporarily unavailable list
    // must not prevent the admin portal from loading its operational modules.
    console.warn('loadAdminNotifications error:', error);
  }
}

async function markAdminNotificationRead(notificationId) {
  if (!currentUser || !notificationId) return;
  const { error } = await supabase
    .from('notifications')
    .update({ read_at: new Date().toISOString() })
    .eq('id', notificationId)
    .eq('user_id', currentUser.id);
  if (error) throw error;
}

async function markAllAdminNotificationsRead() {
  if (!currentUser) return;
  const { error } = await supabase
    .from('notifications')
    .update({ read_at: new Date().toISOString() })
    .eq('user_id', currentUser.id)
    .is('read_at', null);
  if (error) throw error;
  await loadAdminNotifications();
}

function bindAdminNotificationControls() {
  const button = document.getElementById('adminNotificationBtn');
  const dropdown = document.getElementById('adminNotificationDropdown');
  const list = document.getElementById('adminNotificationList');
  const markAllButton = document.getElementById('adminMarkNotificationsRead');
  if (!button || !dropdown || !list || !markAllButton) return;

  button.addEventListener('click', (event) => {
    event.stopPropagation();
    const willOpen = dropdown.hidden;
    dropdown.hidden = !willOpen;
    button.setAttribute('aria-expanded', String(willOpen));
    if (willOpen) loadAdminNotifications();
  });

  markAllButton.addEventListener('click', async (event) => {
    event.stopPropagation();
    try {
      await markAllAdminNotificationsRead();
    } catch (error) {
      console.error('markAllAdminNotificationsRead error:', error);
      showToast('Notifications could not be marked as read.', 'error');
    }
  });

  list.addEventListener('click', async (event) => {
    const item = event.target.closest('[data-admin-notification-id]');
    if (!item) return;
    const notification = adminNotifications.find((row) => String(row.id) === String(item.dataset.adminNotificationId));
    try {
      if (notification && !notification.read_at) await markAdminNotificationRead(notification.id);
      dropdown.hidden = true;
      button.setAttribute('aria-expanded', 'false');
      if (notification?.order_table === 'agent_payouts') switchSection('payouts-module');
      await loadAdminNotifications();
    } catch (error) {
      console.error('admin notification click error:', error);
      showToast('Notification could not be opened.', 'error');
    }
  });

  document.addEventListener('click', (event) => {
    if (!event.target.closest('.admin-notification-wrap')) {
      dropdown.hidden = true;
      button.setAttribute('aria-expanded', 'false');
    }
  });
}

let systemQrState = null;

async function loadSystemQrStats() {
  const countEl = document.getElementById('systemQrScanCount');
  if (!countEl) return;
  const { count, error } = await supabase
    .from('qr_scans')
    .select('id', { count: 'exact', head: true })
    .eq('scan_type', 'admin_system');
  if (!error) countEl.textContent = `${Number(count || 0).toLocaleString()} system QR scans`;
}

async function openSystemQrModal() {
  const cleanUrl = getSystemRootUrl();
  const trackedUrl = getSystemRootUrl({ withTracking: true });
  const canvas = document.getElementById('systemQrCanvas');
  try {
    await renderHighResolutionQr(canvas, trackedUrl);
    systemQrState = { cleanUrl, trackedUrl };
    document.getElementById('systemQrPlatformName').textContent = getPlatformName();
    document.getElementById('systemQrUrl').textContent = cleanUrl;
    document.getElementById('systemQrModal')?.classList.add('open');
    await loadSystemQrStats();
  } catch (error) {
    showToast(error.message || 'Unable to create the system QR code.', 'error');
  }
}

function closeSystemQrModal() {
  document.getElementById('systemQrModal')?.classList.remove('open');
}

function saveSystemQr() {
  if (downloadCanvas(document.getElementById('systemQrCanvas'), 'system-qr-code.png')) {
    showToast('System QR code downloaded.', 'success');
  }
}

async function copySystemQrLink() {
  if (systemQrState && await copyText(systemQrState.cleanUrl)) showToast('System link copied.', 'success');
}

async function shareSystemQr() {
  if (!systemQrState) return;
  try {
    const result = await shareQr({ title: getPlatformName(), text: 'Visit the Skaitech platform:', url: systemQrState.cleanUrl });
    showToast(result === 'shared' ? 'System QR shared.' : 'System link copied.', 'success');
  } catch (_) { /* User cancelled native sharing. */ }
}

function printSystemQr() {
  if (!systemQrState) return;
  if (!printQrCanvas(document.getElementById('systemQrCanvas'), getPlatformName(), systemQrState.cleanUrl)) {
    showToast('Allow pop-ups to print the system QR code.', 'error');
  }
}

// -----------------------------------------------------------------------------
// INITIALIZATION & SECURITY CHECK
// -----------------------------------------------------------------------------
async function initAdminPortal() {
  try {
    const authData = await requireAdminAccess({ requireSuperAdmin: false, redirectOnFail: true });
    if (!authData) return;

    currentUser = authData.user;
    currentAgent = authData.agent;
    isSuperAdmin = authData.isSuperAdmin;
    bindAdminNotificationControls();
    await loadAdminNotifications({ showLoginNotice: true });

    // Render Admin Identity
    const avatarEl = document.getElementById('sidebarUserAvatar');
    const nameEl = document.getElementById('sidebarUserName');
    const roleEl = document.getElementById('sidebarUserRole');

    const displayName = currentAgent.full_name || currentUser.email.split('@')[0];
    nameEl.textContent = displayName;
    avatarEl.textContent = displayName.slice(0, 2).toUpperCase();

    if (isSuperAdmin) {
      roleEl.textContent = 'SUPER ADMIN';
      roleEl.className = 'user-role-badge role-super';
    } else {
      roleEl.textContent = 'ADMIN';
      roleEl.className = 'user-role-badge role-admin';
    }

    // Role-based visibility for Super Admin "Manage Admins" module
    const manageAdminsNavItem = document.getElementById('manageAdminsNavItem');
    const superAdminSectionLabel = document.getElementById('superAdminSectionLabel');
    if (!isSuperAdmin) {
      if (manageAdminsNavItem) manageAdminsNavItem.style.display = 'none';
      if (superAdminSectionLabel) superAdminSectionLabel.style.display = 'none';
    }

    // Bind Navigation Items
    document.querySelectorAll('.nav-item').forEach((item) => {
      item.addEventListener('click', () => {
        const target = item.dataset.section;
        if (target === 'admins-module' && !isSuperAdmin) {
          showToast('Super Admin access required for Admin Management.', 'error');
          return;
        }
        switchSection(target);
      });
    });

    // Initialize Utility service default
    selectUtilityService('ecg_prepaid');

    // Load the default operational view.
    await loadDataModuleData();
    loadSystemQrStats().catch((error) => console.warn('System QR analytics notice:', error));

    // Keep operational order statuses current while an admin is watching them.
    window.setInterval(() => {
      if (!document.hidden && ['data-module', 'airtime-module', 'utility-module'].includes(activeSection)) {
        refreshActiveSection();
      }
    }, 20000);

    if (adminNotificationPoll) window.clearInterval(adminNotificationPoll);
    adminNotificationPoll = window.setInterval(() => {
      if (!document.hidden) loadAdminNotifications();
    }, 30000);

    // Close sidebar on mobile clicking outside
    document.addEventListener('click', (e) => {
      const sidebar = document.getElementById('adminSidebar');
      const toggle = document.querySelector('.mobile-menu-toggle');
      if (window.innerWidth <= 900 && sidebar.classList.contains('open') && !sidebar.contains(e.target) && !toggle.contains(e.target)) {
        sidebar.classList.remove('open');
      }
    });

  } catch (err) {
    console.error('Admin Portal Initialization Error:', err);
    showToast('Failed to initialize Admin Portal: ' + (err.message || 'Check connection'), 'error');
  }
}

// Section Switching
function switchSection(sectionId) {
  activeSection = sectionId;

  // Update Nav
  document.querySelectorAll('.nav-item').forEach((el) => {
    el.classList.toggle('active', el.dataset.section === sectionId);
  });

  // Update Panels
  document.querySelectorAll('.admin-section').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `section-${sectionId}`);
  });

  // Update Topbar Title
  const heading = document.getElementById('pageHeading');
  const subheading = document.getElementById('pageSubheading');

  const titles = {
    'data-module': { title: 'Data Bundles', sub: 'Agent dashboard bundles with Swift / GrandTech fulfilment' },
    'reported-orders-module': { title: 'Reported Orders', sub: 'Review order issues reported by agents' },
    'system-control-module': { title: 'System Control', sub: 'Central service availability, data stock, and provider API routing' },
    'qr-code-module': { title: 'QR Code', sub: 'Whole-system QR code and scan analytics' },
    'airtime-module': { title: 'Airtime Dispatch Management', sub: 'Hubtel Commission Services [POS: 002040687] network top-up dispatch' },
    'utility-module': { title: 'Utility Bills & Subscriptions', sub: 'ECG Prepaid/Postpaid, Ghana Water (GWCL), DStv, GOtv, and StarTimes' },
    'pricing-control-module': { title: 'Prices & Commission Control', sub: 'Live Standard Data prices and airtime/utility commission sharing' },
    'non-agent-prices-module': { title: 'Non-Agent Prices', sub: 'Guest checkout prices and availability for public data buyers' },
    'non-agent-history-module': { title: 'Non-Agent History', sub: 'Guest data purchases, recipient numbers, and live provider delivery status' },
    'afa-module': { title: 'AFA Portal Management', sub: 'Track and manage nationwide Ghana Card (AFA) registration requests' },
    'checkers-module': { title: 'Results Checker Stock & Upload', sub: 'Bulk import BECE or shared WASSCE / NOV/DEC PINs and audit sales' },
    'agents-module': { title: 'Agent Directory & Access Control', sub: 'Inspect registered agents, manage privileges, and cancel/suspend accounts' },
    'notifications-module': { title: 'Agent Notifications', sub: 'Send targeted or platform-wide announcements that agents can dismiss' },
    'payouts-module': { title: 'Commission Withdrawals', sub: 'Review, disburse, or refund agent store commission withdrawal requests' },
    'referrals-module': { title: 'Agent Referrals', sub: 'Count qualified referrals and credit audited rewards to agent wallets' },
    'stores-module': { title: 'Agent Store Management', sub: 'Monitor agent storefronts, configure commissions, and review store orders' },
    'wallets-module': { title: 'User & Agent Wallets', sub: 'Inspect ledger balances, credit/debit funds manually, and audit histories' },
    'admins-module': { title: 'Admin User Management', sub: 'Super Admin Console: register, edit, and audit administrator accounts' },
  };

  const t = titles[sectionId] || titles['data-module'];
  heading.textContent = t.title;
  subheading.textContent = t.sub;

  // Load section-specific data
  refreshActiveSection();

  // Mobile sidebar auto-close
  if (window.innerWidth <= 900) {
    document.getElementById('adminSidebar').classList.remove('open');
  }
}

async function refreshActiveSection() {
  if (activeSectionRefreshInProgress) return;
  activeSectionRefreshInProgress = true;
  const icon = document.getElementById('refreshIcon');
  if (icon) icon.classList.add('fa-spin');

  try {
    if (activeSection === 'data-module') await loadDataModuleData();
    else if (activeSection === 'reported-orders-module') await loadReportedOrdersData();
    else if (activeSection === 'system-control-module') await loadSystemControlData();
    else if (activeSection === 'qr-code-module') await loadSystemQrStats();
    else if (activeSection === 'airtime-module') await loadAirtimeData();
    else if (activeSection === 'utility-module') await loadUtilityData();
    else if (activeSection === 'pricing-control-module') await loadPricingControlData();
    else if (activeSection === 'non-agent-prices-module') await loadNonAgentPricesData();
    else if (activeSection === 'non-agent-history-module') await loadNonAgentHistoryData();
    else if (activeSection === 'afa-module') await loadAfaData();
    else if (activeSection === 'checkers-module') await loadCheckerData();
    else if (activeSection === 'agents-module') await loadAgentsModuleData();
    else if (activeSection === 'notifications-module') await loadNotificationsModuleData();
    else if (activeSection === 'payouts-module') await loadPayoutsData();
    else if (activeSection === 'referrals-module') await loadReferralsData();
    else if (activeSection === 'stores-module') await loadStoresData();
    else if (activeSection === 'wallets-module') await loadWalletsData();
    else if (activeSection === 'admins-module' && isSuperAdmin) await loadAdminsData();
  } finally {
    if (icon) setTimeout(() => icon.classList.remove('fa-spin'), 400);
    activeSectionRefreshInProgress = false;
  }
}

// -----------------------------------------------------------------------------
// MODULE: REPORTED ORDERS
// -----------------------------------------------------------------------------
async function loadReportedOrdersData() {
  const tbody = document.getElementById('reportedOrdersTbody');
  if (!tbody) return;
  try {
    const [{ data: reports, error }, { data: agents }] = await Promise.all([
      supabase.from('order_reports').select('id, agent_id, order_type, order_id, reason, details, status, admin_note, reported_at, updated_at').order('reported_at', { ascending: false }),
      supabase.from('agents').select('id, full_name, agent_code, phone'),
    ]);
    if (error) throw error;
    const agentMap = new Map((agents || []).map((agent) => [agent.id, agent]));
    if (!reports?.length) {
      tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--text-muted);padding:16px;">No reported orders.</td></tr>';
      return;
    }
    tbody.innerHTML = reports.map((report) => {
      const agent = agentMap.get(report.agent_id) || {};
      const when = report.reported_at ? new Date(report.reported_at).toLocaleString() : '—';
      const agentLabel = `${agent.full_name || 'Agent'}${agent.agent_code ? ` (${agent.agent_code})` : ''}`;
      const status = String(report.status || 'open');
      return `<tr><td style="font-size:.74rem;color:var(--text-dim);">${escapeHtml(when)}</td><td><strong>${escapeHtml(agentLabel)}</strong><br><small>${escapeHtml(agent.phone || '')}</small></td><td><strong>${escapeHtml(report.order_type)}</strong><br><small>${escapeHtml(report.order_id)}</small></td><td style="max-width:260px;white-space:normal;"><strong>${escapeHtml(report.reason)}</strong>${report.details ? `<br><small>${escapeHtml(report.details)}</small>` : ''}</td><td><span class="badge badge-${status === 'resolved' ? 'success' : status === 'dismissed' ? 'failed' : 'pending'}">${escapeHtml(status.toUpperCase())}</span></td><td style="max-width:220px;white-space:normal;">${escapeHtml(report.admin_note || '—')}</td><td><button class="btn btn-secondary btn-sm" onclick="updateReportedOrder('${report.id}', '${escapeHtml(status)}')">Update</button></td></tr>`;
    }).join('');
  } catch (error) {
    console.error('loadReportedOrdersData error:', error);
    showToast('Failed to load reported orders: ' + (error.message || 'Check permissions'), 'error');
  }
}

async function updateReportedOrder(id, currentStatus) {
  const status = window.prompt('Status: open, reviewing, resolved, or dismissed', currentStatus)?.trim().toLowerCase();
  if (!['open', 'reviewing', 'resolved', 'dismissed'].includes(status)) return;
  const adminNote = window.prompt('Admin note (optional):')?.trim() || null;
  const { data: { user } } = await supabase.auth.getUser();
  const { error } = await supabase.from('order_reports').update({ status, admin_note: adminNote, updated_at: new Date().toISOString(), resolved_at: ['resolved', 'dismissed'].includes(status) ? new Date().toISOString() : null, resolved_by: ['resolved', 'dismissed'].includes(status) ? user?.id || null : null }).eq('id', id);
  if (error) return showToast('Report update failed: ' + error.message, 'error');
  showToast('Reported order updated.', 'success');
  await loadReportedOrdersData();
}

// -----------------------------------------------------------------------------
// SYSTEM CONTROL (SERVICE AVAILABILITY + DATA PROVIDER ROUTING)
// -----------------------------------------------------------------------------
async function loadSystemControlData() {
  const serviceBody = document.getElementById('systemServiceControlsTbody');
  const dataBody = document.getElementById('systemDataControlsTbody');
  if (!serviceBody || !dataBody) return;
  try {
    const { data, error } = await supabase.functions.invoke('admin-portal-api', {
      body: { section: 'system-control' },
    });
    if (error || !data?.success) throw new Error(data?.error || error?.message || 'Unable to load system controls.');
    cachedSystemControls = {
      services: Array.isArray(data.services) ? data.services : [],
      bundles: Array.isArray(data.bundles) ? data.bundles : [],
    };
    renderSystemServiceControls(cachedSystemControls.services);
    renderSystemDataControls(cachedSystemControls.bundles);
  } catch (error) {
    console.error('loadSystemControlData error:', error);
    serviceBody.innerHTML = `<tr><td colspan="5" style="text-align:center;color:#f87171;padding:16px;">Failed to load service controls: ${escapeHtml(error.message || 'Database error')}</td></tr>`;
    dataBody.innerHTML = `<tr><td colspan="8" style="text-align:center;color:#f87171;padding:16px;">Failed to load data controls: ${escapeHtml(error.message || 'Database error')}</td></tr>`;
    showToast(error.message || 'Unable to load system controls.', 'error');
  }
}

function renderSystemServiceControls(rows) {
  const tbody = document.getElementById('systemServiceControlsTbody');
  if (!tbody) return;
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;color:var(--text-muted);padding:16px;">No service controls configured.</td></tr>';
    return;
  }
  tbody.innerHTML = rows.map((row) => {
    const available = row.available !== false;
    return `<tr>
      <td><strong>${escapeHtml(row.label || row.serviceKey)}</strong><br><code style="font-size:.68rem;color:var(--text-dim);">${escapeHtml(row.serviceKey)}</code></td>
      <td><span class="badge ${available ? 'badge-success' : 'badge-failed'}">${available ? 'Available' : 'Out of Stock'}</span></td>
      <td style="max-width:300px;color:var(--text-muted);">${escapeHtml(row.unavailableReason || (available ? '—' : 'Service disabled by admin'))}</td>
      <td style="font-size:.75rem;color:var(--text-muted);">${row.updatedAt ? escapeHtml(new Date(row.updatedAt).toLocaleString()) : '—'}</td>
      <td><label class="switch"><input type="checkbox" ${available ? 'checked' : ''} onchange="toggleSystemService('${escapeHtml(row.serviceKey)}', this.checked)"><span class="slider"></span></label></td>
    </tr>`;
  }).join('');
}

function renderSystemDataControls(rows) {
  const tbody = document.getElementById('systemDataControlsTbody');
  if (!tbody) return;
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;color:var(--text-muted);padding:16px;">No data bundles configured.</td></tr>';
    return;
  }
  tbody.innerHTML = rows.map((row) => {
    const available = row.active === true;
    const providerUnavailable = /provider has no sellable|no longer confirmed sellable/i.test(String(row.inactiveReason || ''));
    const network = String(row.network || '').toLowerCase();
    const networkClass = network === 'mtn' ? 'badge-mtn' : network === 'telecel' ? 'badge-telecel' : 'badge-at';
    return `<tr>
      <td><span class="badge ${networkClass}">${escapeHtml(network.toUpperCase())}</span></td>
      <td><strong>${escapeHtml(row.title || row.bundleId)}</strong><br><small>${escapeHtml(formatVolumeInGb(`${row.volumeMb}MB`, row.volumeMb))}</small></td>
      <td>${money(row.price)}</td>
      <td><select class="form-select" style="min-width:125px;" onchange="saveSystemProviderRoute('${escapeHtml(row.bundleId)}', this.value)"><option value="swift" ${row.provider === 'swift' ? 'selected' : ''}>Swift API</option><option value="grandtech" ${row.provider === 'grandtech' ? 'selected' : ''}>GrandTech API</option></select></td>
      <td><select class="form-select" style="min-width:135px;" onchange="saveSystemPaymentRoute('${escapeHtml(row.bundleId)}', this.value)"><option value="skaipay" ${row.paymentProvider === 'skaipay' ? 'selected' : ''}>Skaipay</option><option value="paystack" ${row.paymentProvider === 'paystack' ? 'selected' : ''}>Paystack</option></select></td>
      <td><span class="badge ${available ? 'badge-success' : 'badge-failed'}">${available ? 'In Stock' : providerUnavailable ? 'Provider Unavailable' : 'Out of Stock'}</span></td>
      <td style="font-size:.75rem;color:var(--text-muted);">${row.updatedAt ? escapeHtml(new Date(row.updatedAt).toLocaleString()) : '—'}</td>
      <td><label class="switch"><input type="checkbox" ${available ? 'checked' : ''} onchange="toggleSystemBundleStock('${escapeHtml(row.bundleId)}', this.checked)"><span class="slider"></span></label></td>
    </tr>`;
  }).join('');
}

async function toggleSystemService(serviceKey, available) {
  let reason = '';
  if (!available) {
    reason = window.prompt('Reason shown as out of stock (optional):', 'Temporarily unavailable') ?? '';
  }
  try {
    const { data, error } = await supabase.functions.invoke('admin-portal-api', {
      body: { action: 'update-system-service-control', serviceKey, available, reason },
    });
    if (error || !data?.success) throw new Error(data?.error || error?.message || 'Could not update service availability.');
    showToast(`${data.service?.label || serviceKey} marked ${available ? 'available' : 'out of stock'}.`, 'success');
    await loadSystemControlData();
  } catch (error) {
    showToast(error.message || 'Could not update service availability.', 'error');
    await loadSystemControlData();
  }
}

async function saveSystemProviderRoute(bundleId, provider) {
  try {
    const { data, error } = await supabase.functions.invoke('admin-portal-api', {
      body: { action: 'update-data-provider-route', bundleId, provider },
    });
    if (error || !data?.success) throw new Error(data?.error || error?.message || 'Could not save provider API route.');
    showToast(`Provider route saved: ${provider === 'grandtech' ? 'GrandTech' : 'Swift'} API.`, 'success');
  } catch (error) {
    showToast(error.message || 'Could not save provider API route.', 'error');
    await loadSystemControlData();
  }
}

async function saveSystemPaymentRoute(bundleId, provider) {
  try {
    const { data, error } = await supabase.functions.invoke('admin-portal-api', {
      body: { action: 'update-customer-payment-route', bundleId, provider },
    });
    if (error || !data?.success) throw new Error(data?.error || error?.message || 'Could not save payment API route.');
    showToast(`Customer payment route saved: ${provider === 'paystack' ? 'Paystack' : 'Skaipay'}.`, 'success');
  } catch (error) {
    showToast(error.message || 'Could not save payment API route.', 'error');
    await loadSystemControlData();
  }
}

async function toggleSystemBundleStock(bundleId, isAvailable) {
  try {
    const { data, error } = await supabase.functions.invoke('admin-portal-api', {
      body: { action: 'toggle-data-stock', bundleId, isAvailable, catalogType: 'bundle_catalog' },
    });
    if (error || !data?.success) {
      const functionError = error ? await readFunctionError(error) : null;
      throw new Error(data?.error || functionError?.message || error?.message || 'Could not update bundle stock.');
    }
    showToast(`Bundle marked ${isAvailable ? 'in stock' : 'out of stock'}.`, 'success');
    await loadSystemControlData();
  } catch (error) {
    showToast(error.message || 'Could not update bundle stock.', 'error');
    await loadSystemControlData();
  }
}

// -----------------------------------------------------------------------------
// MODULE 2: DATA BUNDLES (LIVE DIRECT DB)
// -----------------------------------------------------------------------------
function switchDataSubTab(tab) {
  activeDataSubTab = tab;
  document.getElementById('dataSubTabOrders').style.display = tab === 'orders' ? 'block' : 'none';
  document.getElementById('dataSubTabStock').style.display = tab === 'stock' ? 'block' : 'none';

  document.querySelectorAll('#section-data-module .sub-tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.textContent.toLowerCase().includes(tab));
  });
}

function formatVolumeInGb(details, volumeMb) {
  const mb = Number(volumeMb);
  if (Number.isFinite(mb) && mb > 0) {
    if (mb >= 1024 && mb % 1024 === 0) return `${mb / 1024}GB`;
    if (mb >= 1024) return `${(mb / 1024).toFixed(1)}GB`;
    return `${mb}MB`;
  }
  if (details) {
    const str = String(details).trim();
    const gbMatch = str.match(/(\d+(?:\.\d+)?)\s*gb/i);
    if (gbMatch) return `${gbMatch[1]}GB`;
    const mbMatch = str.match(/(\d+)\s*mb/i);
    if (mbMatch) {
      const val = Number(mbMatch[1]);
      if (val >= 1024 && val % 1024 === 0) return `${val / 1024}GB`;
      if (val >= 1024) return `${(val / 1024).toFixed(1)}GB`;
      return `${val}MB`;
    }
    const numMatch = str.match(/_(\d+)gb/i);
    if (numMatch) return `${numMatch[1]}GB`;
    const numMbMatch = str.match(/_(\d+)(?:mb)?$/i);
    if (numMbMatch) {
      const val = Number(numMbMatch[1]);
      if (val >= 1024 && val % 1024 === 0) return `${val / 1024}GB`;
      if (val >= 1024) return `${(val / 1024).toFixed(1)}GB`;
      if (val > 0 && val <= 100) return `${val}GB`;
    }
  }
  return details || '1GB';
}

async function loadDataModuleData(options = {}) {
  const syncLive = options.syncLive !== false;
  try {
    const [agentOrders, publicOrders, legacyOrders, storeOrders, catalogRes, agentsRes] = await Promise.all([
      fetchAllRows((from, to) => supabase.from('agent_data_orders').select('id, agent_id, provider_reference, short_code, provider_name, provider_order_id, provider_status, provider_state, phone, network_type, volume_mb, amount, status, admin_status, admin_status_note, admin_status_updated_at, failure_reason, provider_response, created_at').order('created_at', { ascending: false }).range(from, to)),
      fetchAllRows((from, to) => supabase.from('public_data_orders').select('id, agent_id, payment_reference, short_code, provider_name, provider_reference, provider_status, provider_state, customer_phone, customer_name, network_type, volume_mb, sale_amount, payment_fee_amount, payment_gross_amount, paystack_fee_amount, paystack_gross_amount, status, admin_status, admin_status_note, admin_status_updated_at, manual_review_required, manual_review_reason, provider_response, created_at').order('created_at', { ascending: false }).range(from, to)),
      fetchAllRows((from, to) => supabase.from('orders').select('id, agent_id, reference, short_code, network, bundle_size, recipient_phone, amount, status, admin_status, admin_status_note, admin_status_updated_at, created_at').order('created_at', { ascending: false }).range(from, to)),
      fetchAllRows((from, to) => supabase.from('store_orders').select('id, agent_id, reference, short_code, provider, provider_reference, provider_status, provider_state, provider_response, recipient, customer_phone, network, product_label, platform_price, sale_amount, payment_fee, payment_fee_amount, payment_gross_amount, agent_earning, commission_credited, payment_status, fulfilment_status, admin_status, admin_status_note, admin_status_updated_at, manual_review_required, manual_review_reason, failure_reason, created_at').order('created_at', { ascending: false }).range(from, to)),
      supabase.from('bundle_catalog').select('bundle_id, network, title, volume_mb, price, provider_cost, active, inactive_reason, updated_at').order('network').order('volume_mb'),
      fetchAllRows((from, to) => supabase.from('agents').select('id, full_name, agent_code, phone').order('created_at', { ascending: false }).range(from, to)),
    ]);

    const agentsById = new Map((agentsRes || []).map((agent) => [String(agent.id), agent]));
    const agentLabel = (agentId, fallback = 'Guest buyer') => {
      const agent = agentsById.get(String(agentId || ''));
      return agent?.full_name || agent?.agent_code || fallback;
    };

    const agentOrderRows = (agentOrders || []).map((o) => {
      const resp = (o.provider_response && typeof o.provider_response === 'object') ? o.provider_response : {};
      const provider = String(o.provider_name || ((o.network_type === 'mtn' && o.volume_mb === 1024) || (o.network_type === 'telecel' && o.volume_mb === 5120) ? 'GrandTech' : 'Swift'));
      const isCancelled = o.status === 'cancelled' || resp.cancelled === true;
      const systemStatus = isCancelled ? 'cancelled' : (o.status || 'processing');
      const providerStatus = resolveProviderStatus(o.provider_status, o.provider_state, resp, systemStatus);
      const orderId = fiveCharacterAdminOrderCode(o.short_code || o.provider_reference || o.id);
      return {
        id: o.id,
        agentName: agentLabel(o.agent_id, 'Agent account'),
        paymentPhone: 'Wallet balance',
        orderId,
        kind: 'data',
        reference: o.provider_reference,
        shortCode: o.short_code || '',
        phone: o.phone,
        network: o.network_type,
        amount: Number(o.amount || 0),
        systemStatus,
        manualStatus: o.admin_status || '',
        manualStatusNote: o.admin_status_note || '',
        manualStatusUpdatedAt: o.admin_status_updated_at || '',
        status: o.admin_status || systemStatus,
        provider,
        providerStatus,
        providerReference: o.provider_order_id || o.provider_reference || '',
        isCancelled,
        failureReason: o.failure_reason,
        createdAt: o.created_at,
        type: 'Data Bundle (Agent Dashboard)',
        packageSize: formatVolumeInGb(`${o.volume_mb}MB`, o.volume_mb),
      };
    });

    const publicOrderRows = (publicOrders || []).map((o) => {
      const resp = (o.provider_response && typeof o.provider_response === 'object') ? o.provider_response : {};
      const provider = String(o.provider_name || resp.provider || 'Swift');
      const isCancelled = o.status === 'cancelled' || resp.cancelled === true;
      const systemStatus = isCancelled ? 'cancelled' : (o.status || 'pending_payment');
      const providerStatus = resolveProviderStatus(o.provider_status, o.provider_state, resp, systemStatus);
      const orderId = fiveCharacterAdminOrderCode(o.short_code || o.payment_reference || o.id);
      return {
        id: o.id,
        agentName: o.agent_id ? agentLabel(o.agent_id, 'Agent account') : 'Guest buyer',
        paymentPhone: o.customer_phone || 'Not recorded',
        orderId,
        kind: 'public_data',
        reference: o.payment_reference,
        shortCode: o.short_code || '',
        phone: o.customer_phone,
        network: o.network_type,
        amount: actualPaymentAmount(o),
        systemStatus,
        manualStatus: o.admin_status || '',
        manualStatusNote: o.admin_status_note || '',
        manualStatusUpdatedAt: o.admin_status_updated_at || '',
        status: o.admin_status || systemStatus,
        provider,
        providerStatus,
        providerReference: o.provider_reference || '',
        isCancelled,
        failureReason: '',
        createdAt: o.created_at,
        type: 'Data Bundle (Agent Dashboard, Public)',
        packageSize: formatVolumeInGb(`${o.volume_mb}MB`, o.volume_mb),
      };
    });

    const legacyOrderRows = (legacyOrders || []).map((o) => ({
      id: o.id,
      agentName: agentLabel(o.agent_id, 'Agent account'),
      paymentPhone: 'Wallet balance',
      orderId: fiveCharacterAdminOrderCode(o.short_code || o.reference || o.id),
      kind: 'legacy',
      reference: o.reference || o.id,
      shortCode: o.short_code || '',
      phone: o.recipient_phone,
      network: o.network,
      amount: Number(o.amount || 0),
      systemStatus: o.status || 'processing',
      manualStatus: o.admin_status || '',
      manualStatusNote: o.admin_status_note || '',
      manualStatusUpdatedAt: o.admin_status_updated_at || '',
      status: o.admin_status || o.status || 'processing',
      provider: 'Wallet order',
      providerStatus: resolveProviderStatus(o.status, o.status, {}, o.status),
      providerReference: '',
      isCancelled: false,
      failureReason: '',
      createdAt: o.created_at,
      type: 'Legacy Data Bundle',
      packageSize: o.bundle_size || 'Data bundle',
    }));

    const storeOrderRows = (storeOrders || []).map((o) => {
      const resp = (o.provider_response && typeof o.provider_response === 'object') ? o.provider_response : {};
      const systemStatus = o.fulfilment_status || (o.payment_status === 'paid' ? 'processing' : o.payment_status || 'pending');
      return {
        id: o.id,
        agentName: agentLabel(o.agent_id, 'Agent account'),
        paymentPhone: o.customer_phone || 'Not recorded',
        orderId: fiveCharacterAdminOrderCode(o.short_code || o.reference || o.id),
        kind: 'store_orders',
        reference: o.reference,
        shortCode: o.short_code || '',
        phone: o.recipient || o.customer_phone,
        network: o.network,
        amount: actualPaymentAmount(o),
        agentEarning: Number(o.agent_earning || 0),
        commissionCredited: o.commission_credited === true,
        systemStatus,
        manualStatus: o.admin_status || '',
        manualStatusNote: o.admin_status_note || '',
        manualStatusUpdatedAt: o.admin_status_updated_at || '',
        status: o.admin_status || systemStatus,
        provider: o.provider || 'Swift',
        providerStatus: resolveProviderStatus(o.provider_status, o.provider_state, resp, systemStatus),
        providerReference: o.provider_reference || '',
        isCancelled: systemStatus === 'cancelled',
        failureReason: o.failure_reason || '',
        createdAt: o.created_at,
        type: 'Data Bundle (Agent Wallet)',
        packageSize: o.product_label || 'Data bundle',
      };
    });

    cachedDataOrders = [...agentOrderRows, ...publicOrderRows, ...legacyOrderRows, ...storeOrderRows].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );

    renderDataOrders(cachedDataOrders);
    renderDataStock(catalogRes.data || []);

    // Refresh open orders from their assigned provider before the admin relies
    // on a stored "processing" label. Limit one tab refresh to 15 provider
    // calls so a large history cannot block the portal.
    if (syncLive) {
      const activeOrders = cachedDataOrders.filter((o) => {
        const status = String(o.systemStatus || o.status || '').toLowerCase();
        const providerStatus = String(o.providerStatus || '').toLowerCase();
        const staleTerminal = status === 'successful' && ['pending', 'processing', 'queued', 'submitted', 'accepted'].includes(providerStatus);
        return o.kind !== 'legacy'
          && Boolean(o.providerReference)
          && !['failed', 'cancelled'].includes(status)
          && (['pending', 'processing'].includes(status) || staleTerminal || status === 'successful');
      });
      if (activeOrders.length) {
        const changed = await syncActiveDataOrders(activeOrders);
        if (changed > 0) await loadDataModuleData({ syncLive: false });
      }
    }

  } catch (err) {
    console.error('loadDataModuleData error:', err);
    showToast('Failed to load data module: ' + err.message, 'error');
  }
}

function renderDataOrders(orders) {
  const tbody = document.getElementById('dataOrdersTbody');
  if (!tbody) return;

  if (!orders.length) {
    tbody.innerHTML = '<tr><td colspan="14" style="text-align: center; color: var(--text-muted); padding: 16px;">No data orders found.</td></tr>';
    return;
  }

  tbody.innerHTML = orders.map((o) => {
    const netClass = o.network === 'mtn' ? 'badge-mtn' : o.network === 'telecel' ? 'badge-telecel' : 'badge-at';
    const rawStatus = String(o.systemStatus || o.status || '').toLowerCase();
    const displayStatus = String(o.status || rawStatus).toLowerCase();
    const isCancelled = rawStatus === 'cancelled' || o.isCancelled;
    const isSuccess = ['success', 'successful', 'completed', 'delivered'].includes(rawStatus);
    const isFailed = rawStatus === 'failed';
    const isPending = !isSuccess && !isFailed && !isCancelled;
    const providerStatus = resolveProviderStatus(o?.providerStatus, o?.providerState, o?.providerResponse, o?.systemStatus || o?.status);
    const providerRaw = providerStatus.toLowerCase();
    const providerIsCancelled = ['cancelled', 'canceled'].includes(providerRaw);
    const providerIsSuccess = ['success', 'successful', 'completed', 'delivered', 'approved'].includes(providerRaw);
    const providerIsFailed = ['failed', 'rejected', 'error'].includes(providerRaw);

    let statusBadge = '';
    if (providerIsCancelled) {
      statusBadge = `<span class="badge badge-failed"><i class="fa-solid fa-ban"></i> Cancelled</span>`;
    } else if (providerIsSuccess) {
      statusBadge = `<span class="badge badge-success"><i class="fa-solid fa-check"></i> ${escapeHtml(providerStatus.toUpperCase())}</span>`;
    } else if (providerIsFailed) {
      statusBadge = `<span class="badge badge-failed"><i class="fa-solid fa-xmark"></i> ${escapeHtml(providerStatus.toUpperCase())}</span>`;
    } else {
      statusBadge = `<span class="badge badge-pending"><i class="fa-solid fa-clock"></i> ${escapeHtml(providerStatus.toUpperCase())}</span>`;
    }

    const displayIsCancelled = ['cancelled', 'canceled'].includes(displayStatus);
    const displayIsSuccess = ['success', 'successful', 'completed', 'delivered'].includes(displayStatus);
    const displayIsFailed = ['failed', 'rejected', 'error'].includes(displayStatus);
    const orderStatusLabel = displayIsCancelled ? 'Cancelled' : displayIsSuccess ? 'Completed' : displayIsFailed ? 'Failed' : displayStatus === 'pending_payment' ? 'Awaiting Payment' : 'Processing';
    const orderStatusClass = displayIsCancelled || displayIsFailed ? 'badge-failed' : displayIsSuccess ? 'badge-success' : 'badge-pending';
    const adminStatusNote = o.manualStatusNote ? `<div style="color: var(--text-dim); font-size: 0.7rem; margin-top: 4px;">${escapeHtml(o.manualStatusNote)}</div>` : '';
    const adminStatusBadge = o.manualStatus
      ? `<div style="margin-top: 4px;"><span class="badge badge-primary"><i class="fa-solid fa-user-shield"></i> Admin override</span>${adminStatusNote}</div>`
      : '';
    const commissionBadge = o.kind === 'store_orders'
      ? `<div style="margin-top:4px;"><span class="badge ${o.commissionCredited ? 'badge-success' : 'badge-pending'}"><i class="fa-solid fa-coins"></i> ${o.commissionCredited ? 'Agent credited' : 'Commission pending'}</span></div>`
      : '';

    const providerBadge = `<span class="badge ${String(o.provider || '').toLowerCase().includes('grand') ? 'badge-primary' : 'badge-network'}">${escapeHtml(o.provider || 'Swift')}</span>`;

    let actions = '';
    if (o.kind === 'legacy') {
      actions = '<span style="color: var(--text-dim); font-size: 0.75rem;">Recorded wallet order</span>';
    } else if (isCancelled) {
      actions = `<span class="badge badge-failed" style="opacity: 0.8;"><i class="fa-solid fa-ban"></i> Cancelled</span>`;
    } else if (isPending) {
      actions += `
        <div style="display: flex; gap: 4px;">
          <button class="btn btn-secondary btn-sm" onclick="syncOrderStatus('${o.kind}', '${o.id}')" title="Sync live status with provider">
            <i class="fa-solid fa-arrows-rotate"></i> Sync
          </button>
          <button class="btn btn-danger btn-sm" onclick="openCancelOrderModal('${o.kind}', '${o.id}', '${escapeHtml(o.reference)}', ${o.amount})" title="Cancel & Refund">
            <i class="fa-solid fa-ban"></i> Cancel
          </button>
        </div>
      `;
    } else if (isFailed) {
      actions = `
        <div style="display: flex; gap: 4px;">
          <button class="btn btn-secondary btn-sm" onclick="retryDataOrder('${o.id}', '${o.type}')"><i class="fa-solid fa-arrows-rotate"></i> Retry</button>
          <button class="btn btn-danger btn-sm" onclick="openCancelOrderModal('${o.kind}', '${o.id}', '${escapeHtml(o.reference)}', ${o.amount})" title="Cancel & Refund">
            <i class="fa-solid fa-ban"></i> Cancel
          </button>
        </div>
      `;
    } else {
      actions = `
        <button class="btn btn-secondary btn-sm" onclick="syncOrderStatus('${o.kind}', '${o.id}')" title="Re-check provider status">
          <i class="fa-solid fa-arrows-rotate"></i> Sync
        </button>
      `;
    }

    const eventButton = o.kind === 'legacy'
      ? ''
      : `<button class="btn btn-secondary btn-sm" onclick="openProviderStatusHistory('${o.kind}', '${o.id}')" title="View provider status events">
          <i class="fa-solid fa-list-check"></i> Events
        </button>`;
    const adminStatusButton = `<button class="btn btn-secondary btn-sm" onclick="openAdminStatusModal('${o.kind}', '${o.id}')" title="Set an admin status or refund a failed agent order">
        <i class="fa-solid fa-user-shield"></i> Admin Status
      </button>`;

    return `
    <tr>
        <td><label style="display:flex;align-items:center;justify-content:center;gap:4px;cursor:pointer;" title="Select this order for bulk override"><input type="checkbox" class="data-order-select" value="${escapeHtml(o.id)}" data-order-kind="${escapeHtml(o.kind)}" onchange="updateSelectedDataOrdersCount()" ${o.kind === 'legacy' ? 'disabled' : ''}><span style="font-size:.7rem;color:var(--text-muted);">Select</span></label></td>
        <td><strong style="color: var(--primary); font-family: monospace;">${escapeHtml(fiveCharacterAdminOrderCode(o.shortCode || o.orderId || o.reference))}</strong></td>
        <td><span class="badge badge-network">${escapeHtml(o.type || 'Data Order')}</span></td>
        <td style="white-space: nowrap;"><strong>${escapeHtml(o.agentName || 'Guest buyer')}</strong><br><small style="color: var(--text-dim);">Payment: ${escapeHtml(o.paymentPhone || 'Not recorded')}</small></td>
        <td>${escapeHtml(o.phone)}</td>
        <td><span class="badge ${netClass}">${escapeHtml((o.network || '').toUpperCase())}</span></td>
        <td><span class="badge badge-network" style="font-weight: 700;">${escapeHtml(o.packageSize)}</span></td>
        <td><strong>${money(o.amount)}</strong></td>
        <td>${providerBadge}</td>
        <td>${statusBadge}</td>
        <td><span class="badge ${orderStatusClass}">${orderStatusLabel}</span>${adminStatusBadge}${commissionBadge}</td>
        <td><code style="font-size: 0.72rem; word-break: break-all;">${escapeHtml(o.providerReference || '—')}</code></td>
        <td style="color: var(--text-dim); font-size: 0.74rem;">${new Date(o.createdAt).toLocaleString()}</td>
        <td><div style="display: flex; flex-wrap: wrap; gap: 4px; align-items: center;">${adminStatusButton}${eventButton}${actions}</div></td>
      </tr>
    `;
  }).join('');
}

function filterDataOrders() {
  const query = (document.getElementById('dataOrderSearch')?.value || '').toLowerCase();
  const net = document.getElementById('dataNetworkFilter')?.value || 'all';
  const stat = document.getElementById('dataStatusFilter')?.value || 'all';

  const filtered = cachedDataOrders.filter((o) => {
    const matchQ = String(o.phone || '').toLowerCase().includes(query) || String(o.reference || '').toLowerCase().includes(query);
    const matchNet = net === 'all' || (o.network || '').toLowerCase() === net.toLowerCase();
    const matchStat = stat === 'all' ||
      (stat === 'success' && (o.status === 'success' || o.status === 'successful' || o.status === 'completed' || o.status === 'delivered')) ||
      (stat === 'pending' && (o.status === 'pending' || o.status === 'processing')) ||
      (stat === 'failed' && o.status === 'failed') ||
      (stat === 'cancelled' && o.status === 'cancelled');

    return matchQ && matchNet && matchStat;
  });

  renderDataOrders(filtered);
}

function updateSelectedDataOrdersCount() {
  const selected = document.querySelectorAll('.data-order-select:checked').length;
  const label = document.getElementById('selectedDataOrdersCount');
  if (label) label.textContent = `${selected} selected`;
}

function toggleAllDataOrders(checked) {
  document.querySelectorAll('.data-order-select:not(:disabled)').forEach((input) => {
    input.checked = Boolean(checked);
  });
  updateSelectedDataOrdersCount();
}

async function bulkOverrideDataOrders() {
  const selected = [...document.querySelectorAll('.data-order-select:checked')]
    .map((input) => ({ orderId: input.value, orderType: input.dataset.orderKind }))
    .filter((item) => item.orderId && item.orderType);
  if (!selected.length) {
    showToast('Select at least one order first.', 'info');
    return;
  }

  const status = document.getElementById('bulkAdminStatusSelect')?.value || 'completed';
  const note = window.prompt('Admin note for the selected orders (optional):', '') || '';
  const label = status === 'live' ? 'clear the override on' : `set ${status} for`;
  if (!window.confirm(`Are you sure you want to ${label} ${selected.length} selected order${selected.length === 1 ? '' : 's'}?`)) return;

  try {
    const { data: { session } } = await supabase.auth.getSession();
    let succeeded = 0;
    const failures = [];
    for (const item of selected) {
      const res = await supabase.functions.invoke('admin-portal-api', {
        body: {
          action: 'set-admin-order-status',
          orderType: item.orderType,
          orderId: item.orderId,
          status,
          note,
        },
        headers: { Authorization: `Bearer ${session?.access_token || ''}` },
      });
      if (res.error || !res.data?.success) {
        failures.push(res.data?.error || res.error?.message || item.orderId);
      } else {
        succeeded += 1;
      }
    }
    showToast(`${succeeded} order${succeeded === 1 ? '' : 's'} updated${failures.length ? `; ${failures.length} failed` : ''}.`, failures.length ? 'error' : 'success');
    await loadDataModuleData({ syncLive: false });
  } catch (err) {
    console.error('bulkOverrideDataOrders error:', err);
    showToast('Bulk status update failed: ' + (err.message || err), 'error');
  } finally {
    const selectAll = document.getElementById('selectAllDataOrders');
    if (selectAll) selectAll.checked = false;
    updateSelectedDataOrdersCount();
  }
}

async function syncOrderStatus(orderType, orderId) {
  try {
    showToast('Querying live provider status (Swift / GrandTech / Hubtel)…', 'info');
    const { data: { session } } = await supabase.auth.getSession();
    const { data, error } = await supabase.functions.invoke('admin-portal-api', {
      body: { action: 'sync-order-status', orderType, orderId },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });

    if (error) throw error;
    if (!data?.success) throw new Error(data?.error || data?.message || 'Provider did not return a definitive status.');

    showToast(data?.message || 'Provider status updated.', 'success');
    await loadDataModuleData({ syncLive: false });
  } catch (err) {
    console.error('syncOrderStatus error:', err);
    showToast('Provider check failed: ' + err.message, 'error');
  }
}

async function syncActiveDataOrders(orders) {
  const { data: { session } } = await supabase.auth.getSession();
  let updatedCount = 0;

  // Keep the live checks concurrent in small batches so every active order is
  // reconciled without making the admin refresh wait on a single long chain.
  for (let offset = 0; offset < orders.length; offset += 4) {
    const batch = orders.slice(offset, offset + 4);
    const results = await Promise.all(batch.map(async (order) => {
      try {
        const { data, error } = await supabase.functions.invoke('admin-portal-api', {
          body: { action: 'sync-order-status', orderType: order.kind, orderId: order.id },
          headers: { Authorization: `Bearer ${session?.access_token}` },
        });
        return !error && data?.success;
      } catch (_) {
        return false;
      }
    }));
    updatedCount += results.filter(Boolean).length;
  }
  return updatedCount;
}

async function syncAllActiveDataOrders() {
  const pendingOrders = cachedDataOrders.filter(o => {
    const status = String(o.systemStatus || o.status || '').toLowerCase();
    const providerStatus = String(o.providerStatus || '').toLowerCase();
    return o.kind !== 'legacy' && Boolean(o.providerReference) && !['failed', 'cancelled'].includes(status) &&
      (status === 'pending' || status === 'processing' || status === 'successful' ||
        ['pending', 'processing', 'queued', 'submitted', 'accepted'].includes(providerStatus));
  });
  if (!pendingOrders.length) {
    showToast('No active pending/processing orders to sync.', 'info');
    return;
  }

  showToast(`Checking live provider status for ${pendingOrders.length} active orders…`, 'info');
  const updatedCount = await syncActiveDataOrders(pendingOrders);

  showToast(`Synchronized ${updatedCount} orders with live provider APIs (Swift, GrandTech).`, 'success');
  await loadDataModuleData({ syncLive: false });
}

function renderDataStock(standardCatalog) {
  const allItems = standardCatalog.map(c => ({
      id: c.bundle_id,
      title: c.title,
      network: c.network,
      volume: formatVolumeInGb(`${c.volume_mb}MB`, c.volume_mb),
      price: c.price,
      cost: c.provider_cost || '—',
      packageId: c.bundle_id,
      isAvailable: c.active,
      updatedAt: c.updated_at,
      catalogType: 'bundle_catalog',
      catalogGroup: 'standard',
      typeLabel: 'Data Bundle (Agent Dashboard)',
    }));

  cachedDataStockItems = allItems;
  renderDataStockRows(allItems);
}

function renderDataStockRows(items) {
  const section = document.getElementById('dataStandardCatalogSection');
  const tbody = document.getElementById('dataStandardStockTbody');
  if (!section || !tbody) return;
  const visible = items.filter((item) => item.catalogGroup === 'standard');
  section.style.display = '';

  if (!visible.length) {
    tbody.innerHTML = '<tr><td colspan="11" style="text-align: center; color: var(--text-muted); padding: 16px;">No catalog packages mapped.</td></tr>';
    return;
  }

  tbody.innerHTML = visible.map((item) => {
    const netClass = item.network === 'mtn' ? 'badge-mtn' : item.network === 'telecel' ? 'badge-telecel' : 'badge-at';
    const statusText = item.isAvailable
      ? '<span class="badge badge-success">In Stock</span>'
      : '<span class="badge badge-failed">Out of Stock</span>';

    return `
      <tr>
        <td><span class="badge badge-network">${item.typeLabel}</span></td>
        <td><span>${escapeHtml(item.title)}</span></td>
        <td><span class="badge ${netClass}">${escapeHtml((item.network || '').toUpperCase())}</span></td>
        <td>${escapeHtml(item.volume)}</td>
        <td id="bundlePrice-${item.id}"><strong>${money(item.price)}</strong></td>
        <td>${item.cost !== '—' ? money(item.cost) : '—'}</td>
        <td><code>${escapeHtml(item.packageId)}</code></td>
        <td id="stockStatus-${item.id}">${statusText}</td>
        <td style="font-size: 0.75rem; color: var(--text-muted);">${item.updatedAt ? new Date(item.updatedAt).toLocaleString() : '—'}</td>
        <td>
          <label class="switch">
            <input type="checkbox" ${item.isAvailable ? 'checked' : ''} onchange="toggleStockAvailability('${item.id}', this.checked, '${item.catalogType}')">
            <span class="slider"></span>
          </label>
        </td>
        <td>
          <button class="btn btn-secondary btn-sm" onclick="openEditBundlePriceModal('${item.id}', '${escapeHtml(item.title)}', '${item.network}', ${Number(item.price)}, '${item.catalogType}')">
            <i class="fa-solid fa-pen-to-square"></i> Change Price
          </button>
        </td>
      </tr>
    `;
  }).join('');
}

function filterDataCatalog(group) {
  currentDataCatalogFilter = group === 'standard' ? 'standard' : 'standard';
  document.querySelectorAll('[data-data-catalog-filter]').forEach((button) => {
    button.classList.toggle('active', button.dataset.dataCatalogFilter === currentDataCatalogFilter);
  });
  renderDataStockRows(cachedDataStockItems);
}

// -----------------------------------------------------------------------------
// PRICE & COMMISSION CONTROL (LIVE SUPABASE SOURCES)
// -----------------------------------------------------------------------------
async function loadPricingControlData() {
  try {
    const [catalogRes, commissionRes] = await Promise.all([
      supabase.from('bundle_catalog')
        .select('bundle_id, network, title, volume_mb, price, provider_cost, active, updated_at')
        .order('network').order('volume_mb'),
      supabase.from('service_commission_rates')
        .select('service, label, commission_percent, agent_share_percent, merchant_share_percent, hubtel_share_percent, updated_at')
        .order('service'),
    ]);
    if (catalogRes.error) throw catalogRes.error;
    if (commissionRes.error) throw commissionRes.error;

    renderPricingControlBundles(catalogRes.data || []);
    renderPricingControlCommissions(commissionRes.data || []);
  } catch (err) {
    console.error('loadPricingControlData error:', err);
    const bundleBody = document.getElementById('pricingControlBundlesTbody');
    const commissionBody = document.getElementById('pricingControlCommissionTbody');
    if (bundleBody) bundleBody.innerHTML = `<tr><td colspan="8" style="text-align:center;color:#f87171;padding:16px;">Failed to load prices: ${escapeHtml(err.message || 'Database error')}</td></tr>`;
    if (commissionBody) commissionBody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:#f87171;padding:16px;">Failed to load commission settings: ${escapeHtml(err.message || 'Database error')}</td></tr>`;
    showToast(`Price & Commission Control failed to load: ${err.message || 'Database error'}`, 'error');
  }
}

function renderPricingControlBundles(rows) {
  const tbody = document.getElementById('pricingControlBundlesTbody');
  if (!tbody) return;
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;color:var(--text-muted);padding:16px;">No Standard Data bundles configured.</td></tr>';
    return;
  }
  tbody.innerHTML = rows.map((row) => `
    <tr>
      <td>${escapeHtml(row.title || row.bundle_id)}</td>
      <td><span class="badge badge-network">${escapeHtml(String(row.network || '').toUpperCase())}</span></td>
      <td>${escapeHtml(formatVolumeInGb(`${row.volume_mb}MB`, row.volume_mb))}</td>
      <td><strong>${money(row.price)}</strong></td>
      <td>${money(row.provider_cost)}</td>
      <td>${row.active ? '<span class="badge badge-success">Active</span>' : '<span class="badge badge-failed">Inactive</span>'}</td>
      <td style="font-size:.75rem;color:var(--text-muted);">${row.updated_at ? new Date(row.updated_at).toLocaleString() : '—'}</td>
      <td><button class="btn btn-secondary btn-sm" onclick="openEditBundlePriceModal('${escapeHtml(row.bundle_id)}', '${escapeHtml(row.title || row.bundle_id)}', '${escapeHtml(row.network || '')}', ${Number(row.price || 0)}, 'bundle_catalog')"><i class="fa-solid fa-pen-to-square"></i> Change Price</button></td>
    </tr>
  `).join('');
}

function renderPricingControlCommissions(rows) {
  const tbody = document.getElementById('pricingControlCommissionTbody');
  if (!tbody) return;
  const byService = new Map((rows || []).map((row) => [String(row.service), row]));
  tbody.innerHTML = PRICE_COMMISSION_SERVICES.map((service) => {
    const row = byService.get(service.key) || {};
    const rate = Number(row.commission_percent || 0);
    const agentShare = Number(row.agent_share_percent ?? row.merchant_share_percent ?? 0);
    const platformShare = Math.max(0, 100 - agentShare);
    return `
      <tr>
        <td><strong>${escapeHtml(service.label)}</strong><br><code style="font-size:.68rem;color:var(--text-dim);">${escapeHtml(service.key)}</code></td>
        <td><input id="commissionRate-${service.key}" class="form-input" type="number" min="0" max="100" step="0.001" value="${rate.toFixed(3)}" style="max-width:130px;"></td>
        <td><input id="commissionAgentShare-${service.key}" class="form-input" type="number" min="0" max="100" step="1" value="${agentShare.toFixed(2)}" style="max-width:130px;"></td>
        <td><span id="commissionPlatformShare-${service.key}" style="font-weight:700;color:#34d399;">${platformShare.toFixed(2)}%</span></td>
        <td style="font-size:.75rem;color:var(--text-muted);">${row.updated_at ? new Date(row.updated_at).toLocaleString() : 'Not configured'}</td>
        <td><button class="btn btn-primary btn-sm" onclick="savePricingCommissionRow('${service.key}')"><i class="fa-solid fa-floppy-disk"></i> Save</button></td>
      </tr>
    `;
  }).join('');

  PRICE_COMMISSION_SERVICES.forEach((service) => {
    document.getElementById(`commissionAgentShare-${service.key}`)?.addEventListener('input', (event) => {
      const value = Math.min(Math.max(Number(event.target.value) || 0, 0), 100);
      const output = document.getElementById(`commissionPlatformShare-${service.key}`);
      if (output) output.textContent = `${(100 - value).toFixed(2)}%`;
    });
  });
}

// -----------------------------------------------------------------------------
// NON-AGENT DATA PRICES (PUBLIC CHECKOUT)
// -----------------------------------------------------------------------------
async function loadNonAgentPricesData() {
  const tbody = document.getElementById('nonAgentPricesTbody');
  if (!tbody) return;
  try {
    const { data, error } = await supabase.functions.invoke('admin-portal-api', {
      body: { section: 'non-agent-prices' },
    });
    if (error || !data?.success) throw new Error(data?.error || error?.message || 'Unable to load non-agent prices.');
    renderNonAgentPrices(data.bundles || []);
  } catch (error) {
    console.error('loadNonAgentPricesData error:', error);
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;color:#f87171;padding:16px;">Failed to load non-agent prices: ${escapeHtml(error.message || 'Database error')}</td></tr>`;
    showToast(error.message || 'Unable to load non-agent prices.', 'error');
  }
}

function renderNonAgentPrices(rows) {
  const tbody = document.getElementById('nonAgentPricesTbody');
  if (!tbody) return;
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--text-muted);padding:16px;">No Standard Data bundles configured.</td></tr>';
    return;
  }
  tbody.innerHTML = rows.map((row) => {
    const id = escapeHtml(row.bundleId);
    const override = row.priceOverride == null ? '' : Number(row.priceOverride).toFixed(2);
    return `<tr>
      <td>${escapeHtml(row.title || row.bundleId)}</td>
      <td><span class="badge badge-network">${escapeHtml(String(row.network || '').toUpperCase())}</span><br><small>${escapeHtml(formatVolumeInGb(`${row.volumeMb}MB`, row.volumeMb))}</small></td>
      <td>${money(row.agentPrice)}</td>
      <td><input id="nonAgentPrice-${id}" class="form-input" type="number" min="0.01" step="0.01" value="${override}" placeholder="Follows agent price" style="max-width:145px;"></td>
      <td><label class="switch"><input id="nonAgentActive-${id}" type="checkbox" ${row.active !== false ? 'checked' : ''}><span class="slider"></span></label></td>
      <td style="font-size:.75rem;color:var(--text-muted);">${row.updatedAt ? new Date(row.updatedAt).toLocaleString() : 'Follows agent catalog'}</td>
      <td><button class="btn btn-primary btn-sm" onclick="saveNonAgentPrice('${id}')"><i class="fa-solid fa-floppy-disk"></i> Save</button></td>
    </tr>`;
  }).join('');
}

async function saveNonAgentPrice(bundleId) {
  const input = document.getElementById(`nonAgentPrice-${bundleId}`);
  const activeInput = document.getElementById(`nonAgentActive-${bundleId}`);
  const raw = String(input?.value || '').trim();
  const priceOverride = raw === '' ? null : Number(raw);
  if (priceOverride !== null && (!Number.isFinite(priceOverride) || priceOverride <= 0)) {
    showToast('Enter a positive price or leave it blank to follow the agent price.', 'error');
    return;
  }
  try {
    const { data, error } = await supabase.functions.invoke('admin-portal-api', {
      body: { action: 'update-non-agent-price', bundleId, priceOverride, active: activeInput?.checked !== false },
    });
    if (error || !data?.success) throw new Error(data?.error || error?.message || 'Unable to save non-agent price.');
    showToast('Non-agent price saved. Guest checkout will use it immediately.', 'success');
    await loadNonAgentPricesData();
  } catch (error) {
    console.error('saveNonAgentPrice error:', error);
    showToast(error.message || 'Unable to save non-agent price.', 'error');
  }
}

// -----------------------------------------------------------------------------
// NON-AGENT ORDER HISTORY (GUEST DATA CHECKOUT)
// -----------------------------------------------------------------------------
async function loadNonAgentHistoryData() {
  const tbody = document.getElementById('nonAgentHistoryTbody');
  if (!tbody) return;
  try {
    const { data, error } = await supabase.functions.invoke('admin-public-data-history', { body: {} });
    if (error || !data?.success) throw new Error(data?.error || error?.message || 'Unable to load non-agent history.');
    cachedNonAgentHistory = Array.isArray(data.orders) ? data.orders : [];
    renderNonAgentHistory();
  } catch (error) {
    console.error('loadNonAgentHistoryData error:', error);
    tbody.innerHTML = `<tr><td colspan="10" style="text-align:center;color:#f87171;padding:16px;">Failed to load non-agent history: ${escapeHtml(error.message || 'Database error')}</td></tr>`;
    showToast(error.message || 'Unable to load non-agent history.', 'error');
  }
}

function filterNonAgentHistory() {
  renderNonAgentHistory();
}

function renderNonAgentHistory() {
  const tbody = document.getElementById('nonAgentHistoryTbody');
  if (!tbody) return;
  const search = String(document.getElementById('nonAgentHistorySearch')?.value || '').trim().toLowerCase();
  const statusFilter = String(document.getElementById('nonAgentHistoryStatus')?.value || 'all').toLowerCase();
  const rows = cachedNonAgentHistory.filter((row) => {
    const status = String(row.status || '').toLowerCase();
    const statusMatches = statusFilter === 'all'
      || (statusFilter === 'pending' ? ['pending_payment', 'pending', 'processing'].includes(status) : status === statusFilter);
    const searchMatches = !search || [row.orderCode, row.recipientPhone, row.network, row.providerOrderId]
      .some((value) => String(value || '').toLowerCase().includes(search));
    return statusMatches && searchMatches;
  });
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="10" style="text-align:center;color:var(--text-muted);padding:16px;">No non-agent orders match this filter.</td></tr>';
    return;
  }
  tbody.innerHTML = rows.map((row) => {
    const status = String(row.status || 'pending_payment').toLowerCase();
    const systemStatus = String(row.systemStatus || status).toLowerCase();
    const providerStatus = resolveProviderStatus(row.providerStatus, row.providerState, {}, status);
    const statusClass = ['successful', 'completed', 'delivered'].includes(status) ? 'badge-success'
      : ['failed', 'cancelled'].includes(status) ? 'badge-failed' : 'badge-pending';
    const providerClass = ['successful', 'completed', 'delivered', 'approved', 'success'].includes(String(row.providerState || providerStatus).toLowerCase())
      ? 'badge-success' : ['failed', 'cancelled', 'rejected'].includes(String(row.providerState || providerStatus).toLowerCase()) ? 'badge-failed' : 'badge-pending';
    return `<tr>
      <td><strong>${escapeHtml(fiveCharacterAdminOrderCode(row.orderCode))}</strong></td>
      <td>${escapeHtml(row.recipientPhone || '—')}</td>
      <td>${escapeHtml(String(row.network || '').toUpperCase())} · ${escapeHtml(formatVolumeInGb(`${row.volumeMb}MB`, row.volumeMb))}</td>
      <td>${money(row.amount)}</td>
      <td>${escapeHtml(String(row.provider || '—').toUpperCase())}</td>
      <td><code>${escapeHtml(row.providerOrderId || 'Pending provider ID')}</code></td>
      <td><span class="badge ${providerClass}">${escapeHtml(providerStatus.toUpperCase())}</span>${row.checkedAt ? `<br><small style="color:var(--text-muted);">${escapeHtml(new Date(row.checkedAt).toLocaleString())}</small>` : ''}</td>
      <td><span class="badge ${statusClass}">${escapeHtml(status.replaceAll('_', ' ').toUpperCase())}</span>${row.manualStatus ? `<br><small style="color:var(--text-muted);">System: ${escapeHtml(systemStatus.replaceAll('_', ' '))}</small>` : ''}${row.manualStatusNote ? `<br><small style="color:var(--text-muted);">${escapeHtml(row.manualStatusNote)}</small>` : ''}</td>
      <td style="font-size:.75rem;color:var(--text-muted);">${row.createdAt ? escapeHtml(new Date(row.createdAt).toLocaleString()) : '—'}</td>
      <td><button class="btn btn-secondary btn-sm" onclick="openAdminStatusModal('public_data', '${escapeHtml(row.id)}')"><i class="fa-solid fa-user-shield"></i> Admin Status</button></td>
    </tr>`;
  }).join('');
}

async function savePricingCommissionRow(serviceName) {
  const rateInput = document.getElementById(`commissionRate-${serviceName}`);
  const agentShareInput = document.getElementById(`commissionAgentShare-${serviceName}`);
  const commissionPercent = Number(rateInput?.value);
  const agentSharePercent = Number(agentShareInput?.value);
  if (!Number.isFinite(commissionPercent) || commissionPercent < 0 || commissionPercent > 100) {
    showToast('Commission rate must be between 0 and 100%.', 'error');
    return;
  }
  if (!Number.isFinite(agentSharePercent) || agentSharePercent < 0 || agentSharePercent > 100) {
    showToast('Agent share must be between 0 and 100%.', 'error');
    return;
  }

  try {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await supabase.functions.invoke('admin-portal-api', {
      body: {
        action: 'update-commission-rates',
        serviceName,
        commissionPercent,
        agentSharePercent,
        platformSharePercent: 100 - agentSharePercent,
      },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });
    if (res.error || !res.data?.success) throw new Error(res.error?.message || res.data?.error || 'Could not save commission settings.');
    showToast(`${serviceName} commission settings saved. Agent pages will use them on the next quote/order.`, 'success');
    await loadPricingControlData();
  } catch (err) {
    console.error('savePricingCommissionRow error:', err);
    showToast(err.message || 'Could not save commission settings.', 'error');
  }
}

async function toggleStockAvailability(bundleId, isAvailable, catalogType) {
  try {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await supabase.functions.invoke('admin-portal-api', {
      body: { action: 'toggle-data-stock', bundleId, isAvailable, catalogType },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });

    if (res.error || !res.data?.success) {
      throw new Error(res.error?.message || res.data?.error || 'Stock toggle failed');
    }

    const statusEl = document.getElementById(`stockStatus-${bundleId}`);
    if (statusEl) {
      statusEl.innerHTML = isAvailable
        ? '<span class="badge badge-success">In Stock</span>'
        : '<span class="badge badge-failed">Out of Stock</span>';
    }

    showToast(`Stock updated: Item marked ${isAvailable ? 'In Stock' : 'Out of Stock'}.`, 'success');
  } catch (err) {
    console.error('toggleStockAvailability error:', err);
    showToast(err.message, 'error');
  }
}

async function retryDataOrder(orderId, orderType) {
  try {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await supabase.functions.invoke('admin-portal-api', {
      body: { action: 'retry-data-order', orderId, orderType },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });

    if (res.error || !res.data?.success) {
      throw new Error(res.error?.message || res.data?.error || 'Retry failed');
    }

    showToast('Order successfully marked for redelivery.', 'success');
    loadDataModuleData();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// -----------------------------------------------------------------------------
// MODULE 3: AIRTIME DISPATCH (Hubtel 002040687)
// -----------------------------------------------------------------------------
async function loadAirtimeData() {
  try {
    const { data: airtimeOrders, error } = await supabase
      .from('airtime_orders')
      .select('id, payment_reference, short_code, recipient_phone, network, amount, fee_amount, gross_amount, payment_method, payment_status, airtime_status, provider_reference, failure_reason, customer_name, customer_email, created_at')
      .order('created_at', { ascending: false })
      .limit(100);

    if (error) throw error;

    cachedAirtimeOrders = airtimeOrders || [];
    renderAirtimeOrders(cachedAirtimeOrders);
  } catch (err) {
    console.error('loadAirtimeData error:', err);
    showToast(err.message, 'error');
  }
}

function renderAirtimeOrders(orders) {
  const tbody = document.getElementById('airtimeOrdersTbody');
  if (!tbody) return;

  if (!orders.length) {
    tbody.innerHTML = '<tr><td colspan="9" style="text-align: center; color: var(--text-muted); padding: 16px;">No airtime orders found.</td></tr>';
    return;
  }

  tbody.innerHTML = orders.map((o) => {
    const netClass = o.network === 'mtn' ? 'badge-mtn' : o.network === 'telecel' ? 'badge-telecel' : 'badge-at';
    const statusBadge = o.airtime_status === 'delivered'
      ? '<span class="badge badge-success">Delivered</span>'
      : o.airtime_status === 'failed'
      ? '<span class="badge badge-failed">Failed</span>'
      : '<span class="badge badge-pending">Processing</span>';

    const isPending = o.airtime_status === 'pending' || o.airtime_status === 'processing';
    const retryBtn = isPending
      ? `<div style="display: flex; gap: 4px;">
           <button class="btn btn-secondary btn-sm" onclick="retryAirtimeOrder('${o.id}')"><i class="fa-solid fa-arrows-rotate"></i> Retry</button>
           <button class="btn btn-danger btn-sm" onclick="openCancelOrderModal('airtime', '${o.id}', '${escapeHtml(o.payment_reference)}', ${o.amount})" title="Cancel & Refund"><i class="fa-solid fa-ban"></i> Cancel</button>
         </div>`
      : o.airtime_status === 'failed'
      ? `<button class="btn btn-secondary btn-sm" onclick="retryAirtimeOrder('${o.id}')"><i class="fa-solid fa-arrows-rotate"></i> Retry</button>`
      : '<span style="color: var(--text-dim); font-size: 0.75rem;">—</span>';

    const orderDisplayId = o.short_code ? '#' + o.short_code : escapeHtml(o.payment_reference);
    return `
      <tr>
        <td><strong style="color: var(--primary);">${orderDisplayId}</strong></td>
        <td>${escapeHtml(o.recipient_phone)}</td>
        <td><span class="badge ${netClass}">${escapeHtml((o.network || '').toUpperCase())}</span></td>
        <td><strong>${money(o.amount)}</strong></td>
        <td><span class="badge badge-network">${escapeHtml(o.payment_status || 'paid')}</span></td>
        <td>${statusBadge}</td>
        <td><code>${escapeHtml(o.provider_reference || '—')}</code></td>
        <td style="color: var(--text-dim); font-size: 0.74rem;">${new Date(o.created_at).toLocaleString()}</td>
        <td>${retryBtn}</td>
      </tr>
    `;
  }).join('');
}

async function handleAirtimeDispatch(event) {
  event.preventDefault();
  const btn = document.getElementById('btnDispatchAirtime');
  const network = document.getElementById('airtimeNetworkSelect').value;
  const phone = document.getElementById('airtimePhoneInput').value.trim();
  const amount = parseFloat(document.getElementById('airtimeAmountInput').value);

  if (!phone || isNaN(amount) || amount <= 0) {
    showToast('Please enter a valid phone and amount.', 'error');
    return;
  }

  btn.disabled = true;
  btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Dispatching via Hubtel…';

  try {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await supabase.functions.invoke('admin-portal-api', {
      body: { action: 'dispatch-airtime', network, phone, amount },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });

    if (res.error || !res.data?.success) {
      throw new Error(res.error?.message || res.data?.failureReason || res.data?.error || 'Airtime dispatch failed');
    }

    showToast(`Airtime of GHS ${amount.toFixed(2)} dispatched to ${phone}! Status: ${res.data.status}`, 'success');
    document.getElementById('airtimeDispatchForm').reset();
    await loadAirtimeData();
  } catch (err) {
    console.error('handleAirtimeDispatch error:', err);
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> Execute Airtime Dispatch';
  }
}

async function retryAirtimeOrder(orderId) {
  try {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await supabase.functions.invoke('admin-portal-api', {
      body: { action: 'retry-airtime-order', orderId },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });

    if (res.error || !res.data?.success) throw new Error(res.error?.message || 'Retry failed');
    showToast('Airtime dispatch retried!', 'success');
    loadAirtimeData();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// -----------------------------------------------------------------------------
// MODULE 4: UTILITY BILLS (ECG Prepaid/Postpaid, Water, DStv, GOtv, StarTimes)
// -----------------------------------------------------------------------------
function selectUtilityService(serviceKey) {
  currentUtilityService = serviceKey;

  // Update active pill
  document.querySelectorAll('.service-pill-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.service === serviceKey);
  });

  const accountLabel = document.getElementById('utilityAccountLabel');
  const accountInput = document.getElementById('utilityAccountInput');
  const tvPackageGroup = document.getElementById('utilityTvPackageGroup');
  const meterTypeGroup = document.getElementById('utilityMeterTypeGroup');
  const meterTypeSelect = document.getElementById('utilityMeterTypeSelect');
  const amountInput = document.getElementById('utilityAmountInput');
  const phoneInput = document.getElementById('utilityPhoneInput');
  const phoneLabel = document.getElementById('utilityPhoneLabel');
  const requiresPhone = ['ecg_prepaid', 'ecg_postpaid', 'ghana_water'].includes(serviceKey);
  if (phoneInput) {
    phoneInput.required = requiresPhone;
    phoneInput.placeholder = requiresPhone ? '024XXXXXXX (required)' : 'Optional';
  }
  if (phoneLabel) phoneLabel.textContent = requiresPhone ? 'Customer Contact Phone *' : 'Customer Contact Phone (optional)';

  // Configure UI based on selected service
  if (serviceKey === 'ecg_prepaid') {
    accountLabel.textContent = 'ECG Prepaid Meter Number';
    accountInput.placeholder = 'e.g. P12345678';
    meterTypeGroup.style.display = 'flex';
    meterTypeSelect.value = 'prepaid';
    tvPackageGroup.style.display = 'none';
  } else if (serviceKey === 'ecg_postpaid') {
    accountLabel.textContent = 'ECG Postpaid Account Number';
    accountInput.placeholder = 'e.g. 102938475';
    meterTypeGroup.style.display = 'flex';
    meterTypeSelect.value = 'postpaid';
    tvPackageGroup.style.display = 'none';
  } else if (serviceKey === 'ghana_water') {
    accountLabel.textContent = 'GWCL Customer Account Number';
    accountInput.placeholder = 'e.g. GW-84920492';
    meterTypeGroup.style.display = 'none';
    tvPackageGroup.style.display = 'none';
  } else if (['dstv', 'gotv', 'startimes'].includes(serviceKey)) {
    meterTypeGroup.style.display = 'none';
    tvPackageGroup.style.display = 'flex';

    if (serviceKey === 'dstv') {
      accountLabel.textContent = 'DStv Smartcard Number';
      accountInput.placeholder = 'e.g. 1029384756';
    } else if (serviceKey === 'gotv') {
      accountLabel.textContent = 'GOtv IUC / Decoder Number';
      accountInput.placeholder = 'e.g. 2019283746';
    } else {
      accountLabel.textContent = 'StarTimes Smartcard / e-Code';
      accountInput.placeholder = 'e.g. 01827364521';
    }

    // Populate TV Packages
    const select = document.getElementById('utilityTvPackageSelect');
    const packages = TV_PACKAGES[serviceKey] || [];
    select.innerHTML = packages.map((pkg, idx) =>
      `<option value="${escapeHtml(pkg.name)}" data-price="${pkg.price}">${escapeHtml(pkg.name)} ${pkg.price > 0 ? `(GHS ${pkg.price}.00)` : ''}</option>`
    ).join('');

    handleTvPackageChange();
  }
}

function handleTvPackageChange() {
  const select = document.getElementById('utilityTvPackageSelect');
  const selectedOpt = select.options[select.selectedIndex];
  if (!selectedOpt) return;

  const price = parseFloat(selectedOpt.getAttribute('data-price')) || 0;
  const amountInput = document.getElementById('utilityAmountInput');
  if (price > 0) {
    amountInput.value = price.toFixed(2);
  } else {
    amountInput.value = '';
    amountInput.placeholder = 'Enter custom amount';
  }
}

async function verifyUtilityAccount() {
  let account = document.getElementById('utilityAccountInput').value.trim();
  if (/^\+?233([A-Za-z].*)$/.test(account)) {
    account = account.replace(/^\+?233/, '');
    document.getElementById('utilityAccountInput').value = account;
  } else if (/^\+?233(\d{8,16})$/.test(account)) {
    account = account.replace(/^\+?233/, '');
    document.getElementById('utilityAccountInput').value = account;
  }
  if (!account) {
    showToast('Enter account or meter number to verify.', 'error');
    return;
  }

  const phone = document.getElementById('utilityPhoneInput')?.value?.trim() || '';
  const requiresPhone = ['ecg_prepaid', 'ecg_postpaid', 'ghana_water'].includes(currentUtilityService);
  if (requiresPhone && !/^0\d{9}$/.test(phone)) {
    showToast('Enter the Ghana phone number linked to this account before verifying.', 'error');
    return;
  }

  showToast('Verifying account with provider…', 'success');
  try {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await supabase.functions.invoke('admin-portal-api', {
      body: { action: 'verify-utility-account', accountNumber: account, service: currentUtilityService, phone, mobile: phone },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });

    if (res.error || !res.data?.success) throw new Error(res.data?.message || 'Account verification unconfirmed');
    document.getElementById('utilityCustomerNameInput').value = res.data.customerName || 'Verified Customer';
    showToast(`Account Verified: ${res.data.customerName}`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function handleUtilityDispatch(event) {
  event.preventDefault();
  const btn = document.getElementById('btnDispatchUtility');
  let accountNumber = document.getElementById('utilityAccountInput').value.trim();
  if (/^\+?233([A-Za-z].*)$/.test(accountNumber)) {
    accountNumber = accountNumber.replace(/^\+?233/, '');
    document.getElementById('utilityAccountInput').value = accountNumber;
  } else if (/^\+?233(\d{8,16})$/.test(accountNumber)) {
    accountNumber = accountNumber.replace(/^\+?233/, '');
    document.getElementById('utilityAccountInput').value = accountNumber;
  }
  const customerName = document.getElementById('utilityCustomerNameInput').value.trim();
  const meterType = document.getElementById('utilityMeterTypeSelect').value;
  const amount = parseFloat(document.getElementById('utilityAmountInput').value);
  const phoneInput = document.getElementById('utilityPhoneInput').value.trim();
  const requiresPhone = ['ecg_prepaid', 'ecg_postpaid', 'ghana_water'].includes(currentUtilityService);
  if (requiresPhone && !/^0\d{9}$/.test(phoneInput)) {
    showToast('Enter the Ghana phone number linked to this account.', 'error');
    return;
  }
  const phone = phoneInput || '0500000000';
  const packageName = ['dstv', 'gotv', 'startimes'].includes(currentUtilityService)
    ? document.getElementById('utilityTvPackageSelect').value
    : '';

  if (!accountNumber || isNaN(amount) || amount <= 0) {
    showToast('Please provide valid account number and amount.', 'error');
    return;
  }

  btn.disabled = true;
  btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Processing Payment…';

  try {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await supabase.functions.invoke('admin-portal-api', {
      body: {
        action: 'dispatch-utility',
        service: currentUtilityService,
        accountNumber,
        customerName,
        meterType,
        amount,
        packageName,
        phone
      },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });

    if (res.error || (!res.data?.success && !res.data?.pending)) throw new Error(res.error?.message || res.data?.message || 'Payment processing failed');

    const tokenMsg = res.data.token ? ` Token: ${res.data.token}` : '';
    const statusMessage = res.data.pending || res.data.status === 'processing'
      ? 'accepted and is processing'
      : 'successful';
    showToast(`Utility payment of GHS ${amount.toFixed(2)} ${statusMessage}.${tokenMsg}`, 'success');
    document.getElementById('utilityDispatchForm').reset();
    selectUtilityService(currentUtilityService);
    await loadUtilityData();
  } catch (err) {
    console.error('handleUtilityDispatch error:', err);
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<i class="fa-solid fa-bolt"></i> Process Payment';
  }
}

async function loadUtilityData() {
  try {
    const { data: { session } } = await supabase.auth.getSession();
    const result = await supabase.functions.invoke('admin-portal-api', {
      body: { section: 'utility-management' },
      headers: { Authorization: `Bearer ${session?.access_token || ''}` },
    });
    if (result.error || result.data?.error) throw new Error(result.data?.error || result.error?.message || 'Unable to load utility orders.');

    cachedUtilityOrders = result.data?.orders || [];
    renderUtilityOrders(cachedUtilityOrders);
  } catch (err) {
    console.error('loadUtilityData error:', err);
    showToast(err.message, 'error');
  }
}

function filterUtilityOrders(category) {
  currentUtilityCategoryFilter = category;
  document.querySelectorAll('#section-utility-module .sub-tabs .sub-tab-btn').forEach(btn => {
    btn.classList.toggle('active', btn.textContent.toLowerCase().includes(category) || (category === 'all' && btn.textContent.includes('All')));
  });

  if (category === 'all') {
    renderUtilityOrders(cachedUtilityOrders);
  } else {
    const filtered = cachedUtilityOrders.filter(o => (o.bill_category || '').toLowerCase() === category.toLowerCase());
    renderUtilityOrders(filtered);
  }
}

function renderUtilityOrders(orders) {
  const tbody = document.getElementById('utilityOrdersTbody');
  if (!tbody) return;

  if (!orders.length) {
    tbody.innerHTML = '<tr><td colspan="9" style="text-align: center; color: var(--text-muted); padding: 16px;">No utility orders recorded.</td></tr>';
    return;
  }

  tbody.innerHTML = orders.map((o) => {
    const statusBadge = o.status === 'completed'
      ? '<span class="badge badge-success">Completed</span>'
      : o.status === 'failed'
      ? '<span class="badge badge-failed">Failed</span>'
      : '<span class="badge badge-pending">Processing</span>';

    const tokenHtml = o.token_code
      ? `<strong style="letter-spacing: 0.5px; color: #34d399;">${escapeHtml(o.token_code)}</strong>
         <button class="btn btn-secondary btn-sm" style="margin-left: 4px; padding: 2px 5px;" onclick="copyToClipboard('${o.token_code}')"><i class="fa-regular fa-copy"></i></button>`
      : `<code>${escapeHtml(o.provider_reference || '—')}</code>`;

    const isPending = o.status === 'processing' || o.status === 'pending';
    const retryBtn = isPending
      ? `<div style="display: flex; gap: 4px;">
           <button class="btn btn-secondary btn-sm" onclick="retryUtilityOrder('${o.id}')"><i class="fa-solid fa-arrows-rotate"></i> Retry</button>
           <button class="btn btn-danger btn-sm" onclick="openCancelOrderModal('utility', '${o.id}', '${escapeHtml(o.payment_reference)}', ${o.amount})" title="Cancel & Refund"><i class="fa-solid fa-ban"></i> Cancel</button>
         </div>`
      : o.status === 'failed'
      ? `<button class="btn btn-secondary btn-sm" onclick="retryUtilityOrder('${o.id}')"><i class="fa-solid fa-arrows-rotate"></i> Retry</button>`
      : '<span style="color: var(--text-dim); font-size: 0.75rem;">—</span>';

    const serviceDisplay = o.bill_type === 'ecg'
      ? `ECG (${(o.meter_type || 'prepaid').toUpperCase()})`
      : o.bill_type === 'ghana_water'
      ? 'GWCL Water'
      : (o.bill_type || 'TV').toUpperCase();

    return `
      <tr>
        <td><span class="badge badge-network">${escapeHtml(serviceDisplay)}</span></td>
        <td><code>${escapeHtml(o.account_number)}</code></td>
        <td>${escapeHtml(o.customer_name || 'Customer')}</td>
        <td>${escapeHtml(o.package_name || o.meter_type || 'Standard')}</td>
        <td><strong>${money(o.amount)}</strong></td>
        <td>${statusBadge}</td>
        <td>${tokenHtml}</td>
        <td style="color: var(--text-dim); font-size: 0.74rem;">${new Date(o.created_at).toLocaleString()}</td>
        <td>${retryBtn}</td>
      </tr>
    `;
  }).join('');
}

async function retryUtilityOrder(orderId) {
  try {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await supabase.functions.invoke('admin-portal-api', {
      body: { action: 'retry-utility-order', orderId },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });

    if (res.error || (!res.data?.success && !res.data?.pending)) throw new Error(res.error?.message || res.data?.message || 'Retry failed');
    showToast(res.data?.pending || res.data?.status === 'processing' ? 'Utility payment is processing.' : 'Utility payment retried successfully!', 'success');
    loadUtilityData();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// -----------------------------------------------------------------------------
// MODULE 5: AGENT STORE MANAGEMENT (LIVE DIRECT DB)
// -----------------------------------------------------------------------------
async function loadStoresData() {
  try {
    const [storesRes, ordersRes] = await Promise.all([
      supabase.from('agent_stores').select('id, agent_id, slug, display_name, is_active, suspended_reason, created_at, agents(full_name, phone, agent_code)').order('created_at', { ascending: false }),
      supabase.from('store_orders').select('id, store_id, agent_id, reference, short_code, product_type, product_label, sale_amount, payment_fee, payment_fee_amount, payment_gross_amount, agent_earning, platform_revenue, commission_credited, payment_status, fulfilment_status, provider_status, provider_state, provider_response, admin_status, admin_status_note, last_status_checked_at, customer_name, customer_phone, created_at').order('created_at', { ascending: false })
    ]);

    const stores = storesRes.data || [];
    const ownersByStore = new Map(stores.map((store) => {
      const owner = Array.isArray(store.agents) ? store.agents[0] : store.agents;
      return [String(store.id), {
        name: owner?.full_name || 'Agent',
        code: owner?.agent_code || '',
      }];
    }));
    renderStoresList(stores);
    renderStoreOrders((ordersRes.data || []).map((order) => ({
       ...order,
       paymentAmount: actualPaymentAmount(order),
      agentOwner: ownersByStore.get(String(order.store_id)) || { name: 'Agent', code: '' },
    })));
  } catch (err) {
    console.error('loadStoresData error:', err);
    showToast(err.message, 'error');
  }
}

function renderStoresList(stores) {
  const tbody = document.getElementById('storesListTbody');
  if (!tbody) return;

  if (!stores.length) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align: center; color: var(--text-muted); padding: 16px;">No agent stores registered yet.</td></tr>';
    return;
  }

  tbody.innerHTML = stores.map((s) => {
    const owner = Array.isArray(s.agents) ? s.agents[0] : s.agents;
    const statusPill = s.is_active
      ? '<span class="badge badge-success">Open</span>'
      : '<span class="badge badge-failed">Paused</span>';

    const toggleBtn = s.is_active
      ? `<button class="btn btn-danger btn-sm" onclick="toggleStoreStatus('${s.id}', false)"><i class="fa-solid fa-pause"></i> Pause</button>`
      : `<button class="btn btn-primary btn-sm" onclick="toggleStoreStatus('${s.id}', true)"><i class="fa-solid fa-play"></i> Re-open</button>`;

    return `
      <tr>
        <td><span>${escapeHtml(s.display_name || 'Store')}</span></td>
        <td><a href="/store/${encodeURIComponent(s.slug)}" target="_blank" style="color: #60a5fa; text-decoration: none;">/${escapeHtml(s.slug)}</a></td>
        <td>${escapeHtml(owner?.full_name || 'Owner')}</td>
        <td><code>${escapeHtml(owner?.agent_code || '—')}</code></td>
        <td>${statusPill}</td>
        <td style="color: var(--text-dim); font-size: 0.74rem;">${new Date(s.created_at).toLocaleDateString()}</td>
        <td>
          <div style="display: flex; gap: 4px;">
            ${toggleBtn}
            <a href="${getAgentStoreUrl(s.slug)}" target="_blank" rel="noopener" class="btn btn-secondary btn-sm"><i class="fa-solid fa-eye"></i> View</a>
          </div>
        </td>
      </tr>
    `;
  }).join('');
}

async function toggleStoreStatus(storeId, isActive) {
  try {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await supabase.functions.invoke('admin-portal-api', {
      body: { action: 'toggle-store-status', storeId, isActive },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });

    if (res.error || !res.data?.success) {
      throw new Error(res.data?.error || res.error?.message || 'Failed to toggle store status');
    }
    showToast(`Store ${isActive ? 're-opened' : 'paused'} successfully!`, 'success');
    loadStoresData();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function renderStoreOrders(orders) {
  const tbody = document.getElementById('storeOrdersTbody');
  if (!tbody) return;

  if (!orders.length) {
    tbody.innerHTML = '<tr><td colspan="11" style="text-align: center; color: var(--text-muted); padding: 16px;">No store orders recorded yet.</td></tr>';
    return;
  }

  tbody.innerHTML = orders.map((o) => `
    <tr>
      <td>${escapeHtml(o.agentOwner?.name || 'Agent')}<br><span style="color: var(--text-dim); font-size: 0.74rem;">${escapeHtml(o.agentOwner?.code || '')}</span></td>
      <td><span>${escapeHtml(o.reference)}</span></td>
      <td>${escapeHtml(o.product_label || o.product_type)}</td>
      <td>${escapeHtml(o.customer_name || 'Customer')}</td>
      <td>${escapeHtml(o.customer_phone || 'Not recorded')}</td>
      <td><strong>${money(o.paymentAmount ?? actualPaymentAmount(o))}</strong></td>
      <td style="color: #34d399;">${money(o.agent_earning)}</td>
      <td style="color: #60a5fa;">${money(o.platform_revenue)}</td>
      <td><span class="badge ${o.payment_status === 'paid' ? 'badge-success' : 'badge-pending'}">${o.payment_status === 'paid' ? 'APPROVED' : 'UNAPPROVED'}</span></td>
      <td><span class="badge ${['successful', 'completed', 'delivered'].includes(String(o.admin_status || o.fulfilment_status).toLowerCase()) ? 'badge-success' : 'badge-pending'}">${escapeHtml(o.admin_status || o.fulfilment_status)}</span>${o.admin_status ? '<br><small style="color:var(--text-muted);">Admin override</small>' : ''}</td>
      <td><span class="badge ${['successful', 'completed', 'delivered'].includes(String(o.provider_state || '').toLowerCase()) ? 'badge-success' : 'badge-pending'}">${escapeHtml(resolveProviderStatus(o.provider_status, o.provider_state, o.provider_response, o.fulfilment_status))}</span><br><span class="badge ${o.commission_credited ? 'badge-success' : 'badge-pending'}"><i class="fa-solid fa-coins"></i> ${o.commission_credited ? 'Agent credited' : 'Commission pending'}</span></td>
      <td style="color: var(--text-dim); font-size: 0.74rem;">${new Date(o.created_at).toLocaleString()}</td>
    </tr>
  `).join('');
}

// -----------------------------------------------------------------------------
// MODULE 6: USER & AGENT WALLETS (LIVE DIRECT DB)
// -----------------------------------------------------------------------------
async function loadWalletsData() {
  try {
    const { data: lifetimeTotals, error: lifetimeTotalsError } = await supabase.rpc('get_admin_wallet_lifetime_totals');
    if (lifetimeTotalsError) throw lifetimeTotalsError;

    const [walletsRes, agentsRes, profilesRes, storeOrdersRes, publicOrdersRes] = await Promise.all([
      supabase.from('wallets').select('id, balance, sales, deposits, commission_balance, total_commission_earned, updated_at'),
      supabase.from('agents').select('id, full_name, phone, agent_code, role, created_at'),
      supabase.from('profiles').select('id, full_name, phone, agent_code'),
      supabase.from('store_orders').select('payment_status, sale_amount, payment_fee, payment_fee_amount, payment_gross_amount'),
      supabase.from('public_data_orders').select('status, sale_amount, payment_fee_amount, paystack_fee_amount, payment_gross_amount, paystack_gross_amount')
    ]);
    if (walletsRes.error) throw walletsRes.error;
    if (agentsRes.error) throw agentsRes.error;
    if (profilesRes.error) throw profilesRes.error;

    const paidAmount = (order) => actualPaymentAmount(order);
    const storePaidOrders = (storeOrdersRes.data || []).filter((order) => order.payment_status === 'paid');
    const publicPaidOrders = (publicOrdersRes.data || []).filter((order) => ['processing', 'successful'].includes(String(order.status || '').toLowerCase()));
    const storeOrderAmount = storePaidOrders.reduce((sum, order) => sum + paidAmount(order), 0);
    const publicOrderAmount = publicPaidOrders.reduce((sum, order) => sum + paidAmount(order), 0);

    const agentMap = new Map();
    for (const a of agentsRes.data || []) agentMap.set(a.id, a);

    const profileMap = new Map();
    for (const p of profilesRes.data || []) profileMap.set(p.id, p);

    cachedWallets = (walletsRes.data || []).map((w) => {
      const a = agentMap.get(w.id);
      const p = profileMap.get(w.id);
      return {
        id: w.id,
        fullName: a?.full_name || p?.full_name || 'Agent/User',
        phone: a?.phone || p?.phone || '',
        agentCode: a?.agent_code || p?.agent_code || '',
        role: a?.role || 'agent',
        balance: Number(w.balance || 0),
        sales: Number(w.sales || 0),
        deposits: Number(w.deposits || 0),
        commissionBalance: Number(w.commission_balance || 0),
        totalCommissionEarned: Number(w.total_commission_earned || 0),
        updatedAt: w.updated_at,
      };
    });

    const summaryFields = {
      walletsTotalBalance: Number(lifetimeTotals?.balance || 0),
      walletsTotalCommission: Number(lifetimeTotals?.commissionBalance || 0),
      walletsTotalDeposits: Number(lifetimeTotals?.deposits || 0),
      walletsTotalSales: Number(lifetimeTotals?.sales || 0),
      walletsTotalOrderAmount: Number(lifetimeTotals?.orderAmount ?? storeOrderAmount + publicOrderAmount),
      walletsTotalStoreOrders: Number(lifetimeTotals?.storeOrderAmount ?? storeOrderAmount),
      walletsTotalPublicOrders: Number(lifetimeTotals?.publicOrderAmount ?? publicOrderAmount),
    };
    Object.entries(summaryFields).forEach(([id, value]) => {
      const element = document.getElementById(id);
      if (element) element.textContent = money(value);
    });

    renderWallets(cachedWallets);
  } catch (err) {
    console.error('loadWalletsData error:', err);
    showToast(err.message, 'error');
  }
}

function renderWallets(wallets) {
  const tbody = document.getElementById('walletsListTbody');
  if (!tbody) return;

  if (!wallets.length) {
    tbody.innerHTML = '<tr><td colspan="9" style="text-align: center; color: var(--text-muted); padding: 16px;">No wallets found.</td></tr>';
    return;
  }

  tbody.innerHTML = wallets.map((w) => {
    const rolePill = w.role === 'super_admin'
      ? '<span class="badge" style="background: linear-gradient(135deg, #7c3aed, #2563eb); color: #fff;">Super Admin</span>'
      : w.role === 'admin'
      ? '<span class="badge badge-network" style="color: #60a5fa;">Admin</span>'
      : '<span class="badge badge-network">Agent</span>';

    return `
      <tr>
        <td><span>${escapeHtml(w.fullName)}</span></td>
        <td>${rolePill}</td>
        <td><code>${escapeHtml(w.agentCode || '—')}</code></td>
        <td>${escapeHtml(w.phone || '—')}</td>
        <td><strong style="color: #60a5fa;">${money(w.balance)}</strong></td>
        <td style="color: #34d399;">${money(w.commissionBalance)}</td>
        <td>${money(w.deposits)}</td>
        <td>${money(w.sales)}</td>
        <td>
          <div style="display: flex; gap: 4px;">
            <button class="btn btn-primary btn-sm" onclick="openWalletModal('${w.id}', '${escapeHtml(w.fullName)}', ${w.balance})">
              <i class="fa-solid fa-plus-minus"></i> Credit / Debit
            </button>
            <button class="btn btn-secondary btn-sm" onclick="openCommissionModal('${w.id}', '${escapeHtml(w.fullName)}', ${w.commissionBalance})" title="Adjust store commission wallet">
              <i class="fa-solid fa-coins"></i> Commission + / −
            </button>
            <button class="btn btn-danger btn-sm" onclick="openRefundModal('${w.id}', '${escapeHtml(w.fullName)}', ${w.balance})" title="Refund agent wallet">
              <i class="fa-solid fa-rotate-left"></i> Refund
            </button>
            <button class="btn btn-secondary btn-sm" onclick="openHistoryModal('${w.id}', '${escapeHtml(w.fullName)}')">
              <i class="fa-solid fa-clock-rotate-left"></i> History
            </button>
          </div>
        </td>
      </tr>
    `;
  }).join('');
}

function filterWallets() {
  const query = (document.getElementById('walletSearchInput')?.value || '').toLowerCase();
  const filtered = cachedWallets.filter(w =>
    String(w.fullName || '').toLowerCase().includes(query) ||
    String(w.phone || '').toLowerCase().includes(query) ||
    String(w.agentCode || '').toLowerCase().includes(query)
  );
  renderWallets(filtered);
}

function openWalletModal(userId, fullName, currentBal) {
  selectedWalletUser = { id: userId, name: fullName, balance: currentBal, target: 'main' };
  const title = document.getElementById('walletModalTitle');
  if (title) title.innerHTML = '<i class="fa-solid fa-money-bill-transfer"></i> Adjust Wallet Balance';
  document.getElementById('walletModalUserInfo').innerHTML = `
    <span>User:</span> <strong>${escapeHtml(fullName)}</strong> |
    <span>Current Balance:</span> <span style="color: #60a5fa; font-weight: 600;">${money(currentBal)}</span>
  `;
  document.getElementById('adjustAmountInput').value = '';
  document.getElementById('adjustReasonInput').value = '';
  document.getElementById('walletAdjustModal').classList.add('open');
}

function openCommissionModal(userId, fullName, currentCommission) {
  selectedWalletUser = { id: userId, name: fullName, balance: currentCommission, target: 'commission' };
  const title = document.getElementById('walletModalTitle');
  if (title) title.innerHTML = '<i class="fa-solid fa-coins"></i> Adjust Store Commission';
  document.getElementById('walletModalUserInfo').innerHTML = `
    <span>Agent:</span> <strong>${escapeHtml(fullName)}</strong> |
    <span>Commission Balance:</span> <span style="color: #34d399; font-weight: 600;">${money(currentCommission)}</span>
  `;
  document.getElementById('adjustAmountInput').value = '';
  document.getElementById('adjustReasonInput').value = '';
  document.getElementById('walletAdjustModal').classList.add('open');
}

function closeWalletModal() {
  document.getElementById('walletAdjustModal').classList.remove('open');
  selectedWalletUser = null;
}

async function submitWalletAdjustment() {
  if (!selectedWalletUser) return;
  const btn = document.getElementById('btnConfirmAdjust');
  const type = document.getElementById('adjustTypeSelect').value;
  const amount = parseFloat(document.getElementById('adjustAmountInput').value);
  const reason = document.getElementById('adjustReasonInput').value.trim();

  if (isNaN(amount) || amount <= 0 || !reason) {
    showToast('Please enter a valid amount and audit reason.', 'error');
    return;
  }

  btn.disabled = true;
  btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Processing…';

  try {
    const { data: { session } } = await supabase.auth.getSession();
    const isCommission = selectedWalletUser.target === 'commission';
    const res = await supabase.functions.invoke('admin-portal-api', {
      body: {
        action: isCommission ? 'adjust-commission-wallet' : 'adjust-wallet',
        userId: selectedWalletUser.id,
        amount,
        type,
        reason,
      },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });
    if (res.error || !res.data?.success) {
      throw new Error(res.data?.error || res.error?.message || 'Wallet adjustment failed.');
    }

    showToast(`${isCommission ? 'Commission wallet' : 'Wallet'} ${type === 'credit' ? 'credited' : 'debited'} with GHS ${amount.toFixed(2)} successfully!`, 'success');
    closeWalletModal();
    loadWalletsData();
  } catch (err) {
    console.error('submitWalletAdjustment error:', err);
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.innerHTML = 'Confirm Adjustment';
  }
}

let selectedRefundAgent = null;

function openRefundModal(agentId, fullName, currentBalance) {
  selectedRefundAgent = { id: agentId, name: fullName, balance: currentBalance };
  const info = document.getElementById('refundModalAgentInfo');
  if (info) {
    info.innerHTML = `<span>Agent:</span> <strong>${escapeHtml(fullName)}</strong> |
      <span>Current Balance:</span> <strong style="color: #60a5fa;">${money(currentBalance)}</strong>`;
  }
  document.getElementById('refundAmountInput').value = '';
  document.getElementById('refundReasonInput').value = '';
  document.getElementById('agentRefundModal').classList.add('open');
}

function closeRefundModal() {
  selectedRefundAgent = null;
  document.getElementById('agentRefundModal')?.classList.remove('open');
}

async function submitAgentRefund() {
  if (!selectedRefundAgent) return;
  const amount = Number(document.getElementById('refundAmountInput')?.value);
  const reason = document.getElementById('refundReasonInput')?.value.trim() || '';
  const btn = document.getElementById('btnConfirmRefund');

  if (!Number.isFinite(amount) || amount <= 0 || !reason) {
    showToast('Enter a positive refund amount and a clear reason.', 'error');
    return;
  }

  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Refunding…';
  }

  try {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await supabase.functions.invoke('admin-portal-api', {
      body: {
        action: 'refund-agent',
        agentId: selectedRefundAgent.id,
        amount,
        reason,
      },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });
    if (res.error || !res.data?.success) {
      throw new Error(res.data?.error || res.error?.message || 'Refund failed.');
    }

    showToast(`Refunded ${money(amount)} to ${selectedRefundAgent.name}.`, 'success');
    closeRefundModal();
    await loadWalletsData();
  } catch (err) {
    console.error('submitAgentRefund error:', err);
    showToast(err.message || 'Refund failed.', 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '<i class="fa-solid fa-rotate-left"></i> Confirm Refund';
    }
  }
}

async function openHistoryModal(userId, fullName) {
  document.getElementById('historyModalTitle').textContent = `Audit History: ${fullName}`;
  document.getElementById('walletHistoryModal').classList.add('open');
  switchHistTab('tx');

  const txTbody = document.getElementById('histTxTbody');
  const topupTbody = document.getElementById('histTopupTbody');
  const refundTbody = document.getElementById('histRefundTbody');
  txTbody.innerHTML = '<tr><td colspan="6" style="text-align: center; color: var(--text-muted); padding: 14px;">Loading ledger…</td></tr>';
  topupTbody.innerHTML = '<tr><td colspan="6" style="text-align: center; color: var(--text-muted); padding: 14px;">Loading deposits…</td></tr>';
  refundTbody.innerHTML = '<tr><td colspan="5" style="text-align: center; color: var(--text-muted); padding: 14px;">Loading refunds…</td></tr>';

  try {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await supabase.functions.invoke('admin-portal-api', {
      body: { action: 'wallet-history', userId },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });
    if (res.error || !res.data?.success) {
      throw new Error(res.data?.error || res.error?.message || 'Unable to load wallet history.');
    }

    const activities = Array.isArray(res.data.activities) ? res.data.activities : [];
    const topups = Array.isArray(res.data.topups) ? res.data.topups : [];
    const refunds = Array.isArray(res.data.refunds) ? res.data.refunds : [];

    if (!activities.length) {
      txTbody.innerHTML = '<tr><td colspan="6" style="text-align: center; color: var(--text-muted); padding: 14px;">No activities recorded for this agent.</td></tr>';
    } else {
      txTbody.innerHTML = activities.map(activity => `
        <tr>
          <td><span class="badge badge-network">${escapeHtml(activity.kind || 'activity')}</span></td>
          <td><code>${escapeHtml(activity.reference || '—')}</code></td>
          <td><strong>${money(activity.amount)}</strong></td>
          <td><span class="badge ${['successful', 'completed', 'delivered', 'paid', 'settled', 'refunded'].includes(String(activity.status || '').toLowerCase()) ? 'badge-success' : ['failed', 'cancelled'].includes(String(activity.status || '').toLowerCase()) ? 'badge-failed' : 'badge-pending'}">${escapeHtml(activity.status || 'recorded')}</span></td>
          <td>${escapeHtml([activity.title, activity.details].filter(Boolean).join(' • '))}</td>
          <td style="color: var(--text-dim); font-size: 0.74rem;">${activity.createdAt ? new Date(activity.createdAt).toLocaleString() : '—'}</td>
        </tr>
      `).join('');
    }

    if (!topups.length) {
      topupTbody.innerHTML = '<tr><td colspan="6" style="text-align: center; color: var(--text-muted); padding: 14px;">No deposit records.</td></tr>';
    } else {
      topupTbody.innerHTML = topups.map(tp => `
        <tr>
          <td><code>${escapeHtml(tp.payment_reference)}</code></td>
          <td><strong>${money(tp.amount)}</strong></td>
          <td><span class="badge badge-network">${escapeHtml(tp.provider)}</span></td>
          <td><span class="badge ${tp.status === 'paid' ? 'badge-success' : 'badge-pending'}">${escapeHtml(tp.status)}</span></td>
          <td style="color: var(--text-dim); font-size: 0.74rem;">${new Date(tp.created_at).toLocaleString()}</td>
          <td style="color: var(--text-dim); font-size: 0.74rem;">${tp.paid_at ? new Date(tp.paid_at).toLocaleString() : '—'}</td>
        </tr>
      `).join('');
    }

    if (!refunds.length) {
      refundTbody.innerHTML = '<tr><td colspan="6" style="text-align: center; color: var(--text-muted); padding: 14px;">No refunds recorded.</td></tr>';
    } else {
      refundTbody.innerHTML = refunds.map(refund => `
        <tr>
          <td><code>${escapeHtml(refund.reference)}</code></td>
          <td><strong style="color: #34d399;">${money(refund.amount)}</strong></td>
          <td>${escapeHtml(refund.reason)}<br><small style="color:var(--text-muted);">${escapeHtml(refund.order_type || 'manual')} · ${escapeHtml(refund.provider || '—')} · ${escapeHtml(refund.provider_order_id || refund.order_id || '—')}</small></td>
          <td><code>${escapeHtml(refund.admin_id || '—')}</code></td>
          <td style="color: var(--text-dim); font-size: 0.74rem;">${new Date(refund.created_at).toLocaleString()}</td>
        </tr>
      `).join('');
    }

  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function openProviderStatusHistory(orderType, orderId) {
  const modal = document.getElementById('providerStatusHistoryModal');
  const tbody = document.getElementById('providerStatusEventsTbody');
  if (!modal || !tbody) return;

  const order = cachedDataOrders.find((item) => item.kind === orderType && item.id === orderId);
  document.getElementById('providerStatusHistoryTitle').textContent =
    `Provider Events: ${order?.orderId || order?.reference || orderId}`;
  modal.classList.add('open');
  tbody.innerHTML = '<tr><td colspan="7" style="text-align: center; color: var(--text-muted); padding: 14px;">Loading provider events…</td></tr>';

  const dbOrderType = orderType === 'public_data'
      ? 'public_data_orders'
      : orderType === 'store_orders'
        ? 'store_orders'
        : 'agent_data_orders';

  try {
    const { data, error } = await supabase
      .from('provider_order_status_events')
      .select('provider, provider_status, internal_status, source, payload, created_at')
      .eq('order_type', dbOrderType)
      .eq('order_id', orderId)
      .order('created_at', { ascending: false });
    if (error) throw error;

    if (!data?.length) {
      tbody.innerHTML = '<tr><td colspan="7" style="text-align: center; color: var(--text-muted); padding: 14px;">No provider events recorded yet.</td></tr>';
      return;
    }

    tbody.innerHTML = data.map((event) => `
      <tr>
        <td><span class="badge badge-network">${escapeHtml(event.provider || 'Unknown')}</span></td>
        <td><strong>${escapeHtml(event.provider_status || '—')}</strong></td>
        <td>${escapeHtml(event.internal_status || '—')}</td>
        <td>${escapeHtml(event.source || '—')}</td>
        <td><code style="font-size: 0.7rem; word-break: break-all;">${escapeHtml(JSON.stringify(event.payload || {}))}</code></td>
        <td style="color: var(--text-dim); font-size: 0.74rem;">${new Date(event.created_at).toLocaleString()}</td>
        <td><span class="badge ${['success', 'successful', 'completed', 'delivered'].includes(String(event.internal_status || '').toLowerCase()) ? 'badge-success' : ['failed', 'cancelled'].includes(String(event.internal_status || '').toLowerCase()) ? 'badge-failed' : 'badge-pending'}">${escapeHtml(event.internal_status || 'recorded')}</span></td>
      </tr>
    `).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; color: #f87171; padding: 14px;">${escapeHtml(err.message || 'Unable to load provider events.')}</td></tr>`;
    showToast(err.message || 'Unable to load provider events.', 'error');
  }
}

function closeProviderStatusHistory() {
  document.getElementById('providerStatusHistoryModal')?.classList.remove('open');
}

function switchHistTab(tab) {
  activeHistSubTab = tab;
  document.getElementById('histViewTx').style.display = tab === 'tx' ? 'block' : 'none';
  document.getElementById('histViewTopup').style.display = tab === 'topup' ? 'block' : 'none';
  document.getElementById('histViewRefund').style.display = tab === 'refund' ? 'block' : 'none';
  document.getElementById('histTabTxBtn').classList.toggle('active', tab === 'tx');
  document.getElementById('histTabTopupBtn').classList.toggle('active', tab === 'topup');
  document.getElementById('histTabRefundBtn').classList.toggle('active', tab === 'refund');
}

function closeHistoryModal() {
  document.getElementById('walletHistoryModal').classList.remove('open');
}

// -----------------------------------------------------------------------------
// MODULE 7: MANAGE ADMINS (Super Admin Exclusive)
// -----------------------------------------------------------------------------
async function loadAdminsData() {
  if (!isSuperAdmin) return;
  try {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await supabase.functions.invoke('manage-admins', {
      body: {},
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });

    if (res.data?.admins) {
      cachedAdmins = res.data.admins;
      renderAdmins(cachedAdmins);
      return;
    }

    // Direct fallback from database
    const { data: adminAgents } = await supabase
      .from('agents')
      .select('id, full_name, role, phone, agent_code, created_at')
      .in('role', ['admin', 'super_admin'])
      .order('created_at', { ascending: false });

    cachedAdmins = (adminAgents || []).map(a => ({
      id: a.id,
      fullName: a.full_name || 'Admin',
      email: a.id === currentUser.id ? currentUser.email : `${(a.full_name || 'admin').toLowerCase().replace(/\s+/g, '')}@skaitech.com`,
      role: a.role,
      createdAt: a.created_at,
      isPrimaryOwner: (a.id === currentUser.id && currentUser.email?.toLowerCase() === PRIMARY_SUPER_ADMIN_EMAIL.toLowerCase())
    }));

    renderAdmins(cachedAdmins);
  } catch (err) {
    console.error('loadAdminsData error:', err);
    showToast(err.message, 'error');
  }
}

function renderAdmins(admins) {
  const tbody = document.getElementById('adminsListTbody');
  if (!tbody) return;

  if (!admins.length) {
    tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; color: var(--text-muted); padding: 16px;">No administrators found.</td></tr>';
    return;
  }

  tbody.innerHTML = admins.map((adm) => {
    const isOwner = adm.isPrimaryOwner || (adm.email && adm.email.toLowerCase() === PRIMARY_SUPER_ADMIN_EMAIL.toLowerCase());
    const roleBadge = isOwner || adm.role === 'super_admin'
      ? '<span class="badge" style="background: linear-gradient(135deg, #7c3aed, #2563eb); color: #fff;">SUPER ADMIN</span>'
      : '<span class="badge badge-network" style="color: #60a5fa;">ADMIN</span>';

    const actionsHtml = isOwner
      ? '<span style="color: #c084fc; font-weight: 500; font-size: 0.76rem;"><i class="fa-solid fa-lock"></i> Root Owner</span>'
      : `
        <div style="display: flex; gap: 4px;">
          <button class="btn btn-secondary btn-sm" onclick="promptChangeAdminRole('${adm.id}', '${adm.role}')">
            <i class="fa-solid fa-arrows-rotate"></i> Role
          </button>
          <button class="btn btn-secondary btn-sm" onclick="promptResetAdminPassword('${adm.id}', '${escapeHtml(adm.fullName)}')">
            <i class="fa-solid fa-key"></i> Password
          </button>
          <button class="btn btn-danger btn-sm" onclick="promptRevokeAdmin('${adm.id}', '${escapeHtml(adm.fullName)}')">
            <i class="fa-solid fa-user-xmark"></i> Revoke
          </button>
        </div>
      `;

    return `
      <tr>
        <td><span>${escapeHtml(adm.fullName)}</span></td>
        <td><code>${escapeHtml(adm.email)}</code></td>
        <td>${roleBadge}</td>
        <td style="color: var(--text-dim); font-size: 0.74rem;">${new Date(adm.createdAt).toLocaleDateString()}</td>
        <td style="color: var(--text-dim); font-size: 0.74rem;">${adm.lastSignInAt ? new Date(adm.lastSignInAt).toLocaleString() : 'Active'}</td>
        <td>${actionsHtml}</td>
      </tr>
    `;
  }).join('');
}

async function handleRegisterAdmin(event) {
  event.preventDefault();
  const btn = document.getElementById('btnRegisterAdmin');
  const fullName = document.getElementById('adminRegFullName').value.trim();
  const email = document.getElementById('adminRegEmail').value.trim();
  const password = document.getElementById('adminRegPassword').value;
  const role = document.getElementById('adminRegRole').value;

  if (!fullName || !email || !password || password.length < 6) {
    showToast('Please provide all fields with a password of at least 6 characters.', 'error');
    return;
  }

  btn.disabled = true;
  btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Registering Admin…';

  try {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await supabase.functions.invoke('manage-admins', {
      body: { action: 'register-admin', fullName, email, password, role },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });

    if (res.error || !res.data?.success) throw new Error(res.error?.message || res.data?.error || 'Failed to create admin');

    showToast(`Admin account for ${fullName} (${role}) registered successfully!`, 'success');
    document.getElementById('registerAdminForm').reset();
    await loadAdminsData();
  } catch (err) {
    console.error('handleRegisterAdmin error:', err);
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<i class="fa-solid fa-shield-plus"></i> Create Admin Account';
  }
}

async function promptChangeAdminRole(userId, currentRole) {
  const newRole = currentRole === 'super_admin' ? 'admin' : 'super_admin';
  if (!confirm(`Are you sure you want to change this administrator's role to ${newRole.toUpperCase()}?`)) return;

  try {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await supabase.functions.invoke('manage-admins', {
      body: { action: 'update-role', userId, role: newRole },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });

    if (res.error || !res.data?.success) throw new Error(res.error?.message || res.data?.error || 'Failed to change role');
    showToast(`Role updated to ${newRole.toUpperCase()}!`, 'success');
    loadAdminsData();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function promptResetAdminPassword(userId, fullName) {
  const newPassword = prompt(`Enter new password for ${fullName} (min. 6 characters):`);
  if (!newPassword) return;
  if (newPassword.length < 6) {
    showToast('Password must be at least 6 characters.', 'error');
    return;
  }

  try {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await supabase.functions.invoke('manage-admins', {
      body: { action: 'reset-password', userId, newPassword },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });

    if (res.error || !res.data?.success) throw new Error(res.error?.message || res.data?.error || 'Password reset failed');
    showToast(`Password for ${fullName} updated successfully!`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function promptRevokeAdmin(userId, fullName) {
  if (!confirm(`Are you sure you want to revoke admin privileges for ${fullName}? They will be demoted to a regular agent.`)) return;

  try {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await supabase.functions.invoke('manage-admins', {
      body: { action: 'revoke-admin', userId },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });

    if (res.error || !res.data?.success) throw new Error(res.error?.message || res.data?.error || 'Revocation failed');
    showToast(`Admin access revoked for ${fullName}.`, 'success');
    loadAdminsData();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// -----------------------------------------------------------------------------
// ORDER CANCELLATION (UNIVERSAL WITH WALLET REFUND)
// -----------------------------------------------------------------------------
let pendingCancelOrder = null;

function openCancelOrderModal(orderType, orderId, reference, amount) {
  pendingCancelOrder = { orderType, orderId, reference, amount };
  const detailsEl = document.getElementById('cancelOrderDetails');
  if (detailsEl) {
    detailsEl.innerHTML = `
      <div style="display: flex; justify-content: space-between; margin-bottom: 4px;">
        <span><strong>Service:</strong> ${escapeHtml(orderType.toUpperCase())}</span>
        <span><strong>Amount:</strong> ${money(amount)}</span>
      </div>
      <div><strong>Reference:</strong> <span style="font-family: monospace;">${escapeHtml(reference)}</span></div>
    `;
  }
  const reasonInput = document.getElementById('cancelOrderReasonInput');
  if (reasonInput) reasonInput.value = '';
  document.getElementById('cancelOrderModal')?.classList.add('open');
}

function closeCancelOrderModal() {
  pendingCancelOrder = null;
  document.getElementById('cancelOrderModal')?.classList.remove('open');
}

async function submitCancelOrder() {
  if (!pendingCancelOrder) return;
  const reason = document.getElementById('cancelOrderReasonInput')?.value.trim() || 'Cancelled by Super Admin';
  const btn = document.getElementById('btnConfirmCancelOrder');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Cancelling…';
  }

  try {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await supabase.functions.invoke('admin-portal-api', {
      body: {
        action: 'cancel-order',
        orderType: pendingCancelOrder.orderType,
        orderId: String(pendingCancelOrder.orderId),
        reason,
      },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });

    if (res.error || !res.data?.success) {
      throw new Error(res.data?.error || res.error?.message || 'Order cancellation failed.');
    }
    showToast(res.data?.message || 'Order cancelled successfully and wallet refund recorded.', 'success');
    closeCancelOrderModal();

    // Reload active section
    await refreshActiveSection();
  } catch (err) {
    console.error('submitCancelOrder error:', err);
    showToast('Failed to cancel order: ' + err.message, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '<i class="fa-solid fa-ban"></i> Cancel & Refund';
    }
  }
}

// -----------------------------------------------------------------------------
// ADMIN STATUS OVERRIDE (AGENT FAILURE ALSO REFUNDS THE WALLET)
// -----------------------------------------------------------------------------
let pendingAdminStatusOrder = null;

function openAdminStatusModal(orderType, orderId) {
  const order = cachedDataOrders.find((item) => item.kind === orderType && item.id === orderId)
    || (orderType === 'public_data' ? cachedNonAgentHistory.find((item) => item.id === orderId) : null);
  pendingAdminStatusOrder = { orderType, orderId, amount: Number(order?.amount || 0) };
  const detailsEl = document.getElementById('adminStatusOrderDetails');
  if (detailsEl) {
    detailsEl.innerHTML = `
      <div><strong>Order:</strong> <span style="font-family: monospace;">${escapeHtml(order?.orderId || order?.orderCode || order?.reference || orderId)}</span></div>
      <div style="margin-top: 4px;"><strong>System status:</strong> ${escapeHtml(order?.systemStatus || order?.status || 'Unknown')} · <strong>Provider:</strong> ${escapeHtml(order?.provider || 'Unknown')}</div>
      <div style="margin-top: 4px; color: var(--text-muted);">Provider status remains live. Marking an Agent Dashboard order failed also refunds its exact wallet debit.</div>
    `;
  }
  const select = document.getElementById('adminStatusSelect');
  if (select) select.value = order?.manualStatus || 'live';
  const note = document.getElementById('adminStatusNoteInput');
  if (note) note.value = order?.manualStatusNote || '';
  document.getElementById('adminStatusModal')?.classList.add('open');
}

function closeAdminStatusModal() {
  pendingAdminStatusOrder = null;
  document.getElementById('adminStatusModal')?.classList.remove('open');
}

async function submitAdminStatus() {
  if (!pendingAdminStatusOrder) return;
  const status = document.getElementById('adminStatusSelect')?.value || 'live';
  const note = document.getElementById('adminStatusNoteInput')?.value.trim() || '';
  if (status === 'failed' && pendingAdminStatusOrder.orderType === 'data') {
    const amount = money(pendingAdminStatusOrder.amount || 0);
    if (!window.confirm(`Mark this agent order failed and refund ${amount}? The refund is applied once using the original wallet debit.`)) return;
  }
  const btn = document.getElementById('btnSaveAdminStatus');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Saving…';
  }

  try {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await supabase.functions.invoke('admin-portal-api', {
      body: {
        action: 'set-admin-order-status',
        orderType: pendingAdminStatusOrder.orderType,
        orderId: pendingAdminStatusOrder.orderId,
        status,
        note,
      },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });
    if (res.error || !res.data?.success) {
      throw new Error(res.data?.error || res.error?.message || 'Admin status update failed.');
    }
    const refundAmount = Number(res.data?.settlement?.refundAmount || 0);
    const successMessage = status === 'failed' && pendingAdminStatusOrder.orderType === 'data'
      ? `Order marked failed. Agent refunded ${money(refundAmount || pendingAdminStatusOrder.amount || 0)}.`
      : status === 'live'
        ? 'Admin override cleared; live status is now displayed.'
        : 'Admin status saved. Live provider updates remain active.';
    showToast(successMessage, 'success');
    const refreshNonAgentHistory = pendingAdminStatusOrder.orderType === 'public_data';
    closeAdminStatusModal();
    await loadDataModuleData({ syncLive: false });
    if (refreshNonAgentHistory) await loadNonAgentHistoryData();
  } catch (err) {
    console.error('submitAdminStatus error:', err);
    showToast('Failed to save admin status: ' + err.message, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '<i class="fa-solid fa-check"></i> Save Admin Status';
    }
  }
}

// -----------------------------------------------------------------------------
// MODULE: AFA REGISTRATION & STATUS TRACKING
// -----------------------------------------------------------------------------
let cachedAfaRegistrations = [];

async function loadAfaData() {
  try {
    const { data: { session } } = await supabase.auth.getSession();
    const result = await supabase.functions.invoke('admin-portal-api', {
      body: { action: 'load-afa-registrations' },
      headers: { Authorization: `Bearer ${session?.access_token || ''}` },
    });
    if (result.error) throw result.error;
    if (result.data?.error) throw new Error(result.data.error);

    cachedAfaRegistrations = result.data?.registrations || [];
    const fee = Number(result.data?.fee) || 15.00;

    // Metrics
    const total = cachedAfaRegistrations.length;
    const pending = cachedAfaRegistrations.filter(r => r.status === 'Pending' || r.status === 'Processing').length;
    const completed = cachedAfaRegistrations.filter(r => r.status === 'Completed').length;

    document.getElementById('afaTotalCount').textContent = total;
    document.getElementById('afaPendingCount').textContent = pending;
    document.getElementById('afaCompletedCount').textContent = completed;
    document.getElementById('afaFeeDisplay').textContent = money(fee);

    renderAfaRegistrations(cachedAfaRegistrations);
  } catch (err) {
    console.error('loadAfaData error:', err);
    showToast('Failed to load AFA registrations: ' + err.message, 'error');
  }
}

function renderAfaRegistrations(records) {
  const tbody = document.getElementById('afaRegistrationsTbody');
  if (!tbody) return;

  if (!records.length) {
    tbody.innerHTML = '<tr><td colspan="11" style="text-align: center; color: var(--text-muted); padding: 16px;">No AFA records found.</td></tr>';
    return;
  }

  tbody.innerHTML = records.map((r) => {
    const isCompleted = r.status === 'Completed';
    const isCancelled = r.status === 'Cancelled';
    const isPending = !isCompleted && !isCancelled;

    let statusBadge = isCompleted
      ? '<span class="badge badge-success"><i class="fa-solid fa-check"></i> Completed</span>'
      : isCancelled
      ? '<span class="badge badge-failed"><i class="fa-solid fa-ban"></i> Cancelled</span>'
      : '<span class="badge badge-pending"><i class="fa-solid fa-clock"></i> ' + escapeHtml(r.status || 'Pending') + '</span>';

    const statusOptions = [
      ['Processing', 'Processing'],
      ['Completed', 'Successful'],
      ['Cancelled', 'Failed'],
    ].map(([value, label]) => `<option value="${value}"${r.status === value ? ' selected' : ''}>${label}</option>`).join('');
    let actions = `<select class="form-select" style="min-width:125px;" onchange="updateAfaStatus('${escapeHtml(r.id)}', this.value)" aria-label="Assign AFA status">${statusOptions}</select>`;
    if (isPending) {
      actions += `
        <div style="display: flex; gap: 4px;">
          <button class="btn btn-danger btn-sm" onclick="openCancelOrderModal('afa', '${r.id}', '${escapeHtml(r.reference)}', ${r.amount})" title="Cancel & Refund">
            <i class="fa-solid fa-ban"></i> Cancel
          </button>
        </div>
      `;
    } else {
      actions += '<span style="color: var(--text-dim); font-size: 0.75rem;">—</span>';
    }

    return `
      <tr>
        <td><span style="font-family: monospace; font-size: 0.75rem;">${escapeHtml(r.reference)}</span></td>
        <td><strong>${escapeHtml(r.full_name || '—')}</strong></td>
        <td>${escapeHtml(r.phone || '—')}</td>
        <td>${escapeHtml(r.town || '—')}</td>
        <td><span style="font-family: monospace;">${escapeHtml(r.id_number || '—')}</span></td>
        <td><strong>${money(r.amount || 0)}</strong></td>
        <td>${statusBadge}</td>
        <td><span class="badge badge-pending">${escapeHtml(r.provider_status || r.provider_response?.lastProviderStatus || 'WAITING')}</span></td>
        <td style="font-size: 0.75rem; color: var(--text-dim);">${escapeHtml(r.provider_reference || '—')}</td>
        <td style="color: var(--text-dim); font-size: 0.74rem;">${new Date(r.created_at).toLocaleDateString()}</td>
        <td>${actions}</td>
      </tr>
    `;
  }).join('');
}

async function updateAfaStatus(registrationId, status) {
  try {
    const { data: { session } } = await supabase.auth.getSession();
    const result = await supabase.functions.invoke('admin-portal-api', {
      body: { action: 'update-afa-status', registrationId, status },
      headers: { Authorization: `Bearer ${session?.access_token || ''}` },
    });
    if (result.error || result.data?.error) {
      const functionError = result.error ? await readFunctionError(result.error) : null;
      throw new Error(result.data?.error || functionError?.message || result.error?.message || 'Unable to update AFA status.');
    }
    showToast('AFA status saved and will appear in the agent portal.', 'success');
    await loadAfaData();
  } catch (error) {
    showToast(error.message || 'Unable to update AFA status.', 'error');
    await loadAfaData();
  }
}

function filterAfaRegistrations() {
  const query = (document.getElementById('afaSearchInput')?.value || '').toLowerCase();
  const stat = document.getElementById('afaStatusFilter')?.value || 'all';

  const filtered = cachedAfaRegistrations.filter((r) => {
    const matchQ = (r.full_name || '').toLowerCase().includes(query) ||
                   (r.phone || '').toLowerCase().includes(query) ||
                   (r.id_number || '').toLowerCase().includes(query) ||
                   (r.reference || '').toLowerCase().includes(query);
    const matchStat = stat === 'all' ||
      (stat === 'completed' && r.status === 'Completed') ||
      (stat === 'cancelled' && r.status === 'Cancelled') ||
      (stat === 'pending' && r.status !== 'Completed' && r.status !== 'Cancelled');

    return matchQ && matchStat;
  });

  renderAfaRegistrations(filtered);
}

function openEditAfaFeeModal() {
  const currentFee = parseFloat((document.getElementById('afaFeeDisplay')?.textContent || '15.00').replace(/[^0-9.]/g, '')) || 15.00;
  const input = document.getElementById('editAfaFeeInput');
  if (input) input.value = currentFee;
  document.getElementById('editAfaFeeModal')?.classList.add('open');
}

function closeEditAfaFeeModal() {
  document.getElementById('editAfaFeeModal')?.classList.remove('open');
}

async function submitEditAfaFee() {
  const fee = parseFloat(document.getElementById('editAfaFeeInput')?.value);
  if (!fee || fee <= 0) {
    showToast('Please enter a valid positive fee amount.', 'error');
    return;
  }

  try {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await supabase.functions.invoke('admin-portal-api', {
      body: { action: 'update-afa-fee', fee },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });

    if (res.error || !res.data?.success) {
      throw new Error(res.data?.error || res.error?.message || 'Failed to update AFA fee.');
    }
    const savedFee = Number(res.data.fee) || fee;
    showToast(`AFA fee updated to ${money(savedFee)} successfully.`, 'success');
    closeEditAfaFeeModal();
    document.getElementById('afaFeeDisplay').textContent = money(savedFee);
  } catch (err) {
    console.error('submitEditAfaFee error:', err);
    showToast('Failed to update AFA fee: ' + err.message, 'error');
  }
}

// -----------------------------------------------------------------------------
// MODULE: RESULTS CHECKER & PIN STOCK
// -----------------------------------------------------------------------------
let cachedCheckerPins = [];
let cachedCheckerOrders = [];
let activeCheckerSubTab = 'stock';

function normalizeCheckerExamType(value) {
  const normalized = String(value || '').trim().toUpperCase().replace(/\s+/g, '');
  return normalized === 'BECE' ? 'BECE' : ['WASSCE', 'NOV/DEC', 'NOVDEC', 'NOV-DEC'].includes(normalized) ? 'WASSCE' : normalized;
}

function checkerExamLabel(value) {
  return normalizeCheckerExamType(value) === 'WASSCE' ? 'WASSCE / NOV/DEC' : 'BECE';
}

function switchCheckerSubTab(tab) {
  activeCheckerSubTab = tab;
  document.getElementById('checkerSubTabStock').style.display = tab === 'stock' ? 'block' : 'none';
  document.getElementById('checkerSubTabOrders').style.display = tab === 'orders' ? 'block' : 'none';

  document.getElementById('checkerSubTabStockBtn')?.classList.toggle('active', tab === 'stock');
  document.getElementById('checkerSubTabOrdersBtn')?.classList.toggle('active', tab === 'orders');
}

async function loadCheckerData() {
  try {
    const { data: { session } } = await supabase.auth.getSession();
    const result = await supabase.functions.invoke('admin-portal-api', {
      body: { action: 'load-result-checkers' },
      headers: { Authorization: `Bearer ${session?.access_token || ''}` },
    });
    if (result.error) throw result.error;
    if (result.data?.error) throw new Error(result.data.error);

    cachedCheckerPins = result.data?.pins || [];
    cachedCheckerOrders = result.data?.orders || [];
    renderCheckerPrices(result.data?.checkerPrices || {});

    // Calculate stock counters
    let beceAvailable = 0;
    let wassceAvailable = 0;

    for (const pin of cachedCheckerPins) {
      if (pin.status === 'available') {
        if (normalizeCheckerExamType(pin.exam_type) === 'BECE') beceAvailable++;
        else if (normalizeCheckerExamType(pin.exam_type) === 'WASSCE') wassceAvailable++;
      }
    }

    document.getElementById('beceStockCount').textContent = beceAvailable;
    document.getElementById('wassceStockCount').textContent = wassceAvailable;

    renderCheckerPins(cachedCheckerPins);
    renderCheckerOrders(cachedCheckerOrders);
  } catch (err) {
    console.error('loadCheckerData error:', err);
    showToast('Failed to load checker stock: ' + err.message, 'error');
  }
}

function renderCheckerPrices(prices) {
  const bece = Number(prices?.BECE?.price);
  const wassce = Number(prices?.WASSCE?.price);
  const beceInput = document.getElementById('checkerBecePriceInput');
  const wassceInput = document.getElementById('checkerWasscePriceInput');
  if (beceInput && Number.isFinite(bece) && bece > 0) beceInput.value = bece.toFixed(2);
  if (wassceInput && Number.isFinite(wassce) && wassce > 0) wassceInput.value = wassce.toFixed(2);
}

async function saveCheckerPrices() {
  const bece = Number(document.getElementById('checkerBecePriceInput')?.value);
  const wassce = Number(document.getElementById('checkerWasscePriceInput')?.value);
  if (!Number.isFinite(bece) || bece <= 0 || !Number.isFinite(wassce) || wassce <= 0) {
    showToast('Enter positive BECE and WASSCE prices.', 'error');
    return;
  }

  const button = document.getElementById('saveCheckerPricesButton');
  const original = button?.innerHTML;
  if (button) {
    button.disabled = true;
    button.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Saving…';
  }
  try {
    const { data: { session } } = await supabase.auth.getSession();
    const result = await supabase.functions.invoke('admin-portal-api', {
      body: { action: 'update-result-checker-prices', prices: { BECE: bece, WASSCE: wassce } },
      headers: { Authorization: `Bearer ${session?.access_token || ''}` },
    });
    if (result.error || !result.data?.success) {
      throw new Error(result.data?.error || result.error?.message || 'Unable to save checker prices.');
    }
    renderCheckerPrices(Object.fromEntries((result.data.prices || []).map((row) => [
      row.service === 'result_checker_bece' ? 'BECE' : 'WASSCE', row,
    ])));
    showToast('Results checker prices updated. Agent checkout will use the new prices.', 'success');
  } catch (err) {
    console.error('saveCheckerPrices error:', err);
    showToast(err.message || 'Unable to save checker prices.', 'error');
  } finally {
    if (button) {
      button.disabled = false;
      button.innerHTML = original || '<i class="fa-solid fa-check"></i> Save Prices';
    }
  }
}

function renderCheckerPins(pins) {
  const tbody = document.getElementById('checkerPinsTbody');
  if (!tbody) return;

  if (!pins.length) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align: center; color: var(--text-muted); padding: 16px;">No checker PINs in database. Click "Upload Checkers" to import.</td></tr>';
    return;
  }

  tbody.innerHTML = pins.map((p) => {
    const isAvailable = p.status === 'available';
    const statusBadge = isAvailable
      ? '<span class="badge badge-success">Available</span>'
      : '<span class="badge badge-failed">Sold</span>';

    const maskedPin = `••••••••${(p.pin || '').slice(-4)}`;
    return `
      <tr>
        <td><span class="badge badge-primary">${escapeHtml(checkerExamLabel(p.exam_type))}</span></td>
        <td><span style="font-family: monospace;">${escapeHtml(p.serial || '—')}</span></td>
        <td>
          <span id="pin-val-${p.id}" style="font-family: monospace;">${maskedPin}</span>
          <button class="btn btn-secondary btn-sm" onclick="togglePinReveal('${p.id}', '${escapeHtml(p.pin)}')" style="padding: 1px 6px; font-size: 0.68rem; margin-left: 6px;">
            <i class="fa-solid fa-eye"></i>
          </button>
        </td>
        <td>${statusBadge}</td>
        <td style="color: var(--text-dim); font-size: 0.74rem;">${new Date(p.created_at).toLocaleDateString()}</td>
        <td style="color: var(--text-dim); font-size: 0.74rem;">${p.sold_at ? new Date(p.sold_at).toLocaleString() : '—'}</td>
        <td>
          ${isAvailable ? `<button class="btn btn-danger btn-sm" onclick="deleteCheckerPin('${p.id}')"><i class="fa-solid fa-trash"></i></button>` : '—'}
        </td>
      </tr>
    `;
  }).join('');
}

function togglePinReveal(pinId, fullPin) {
  const el = document.getElementById(`pin-val-${pinId}`);
  if (!el) return;
  if (el.dataset.revealed === 'true') {
    el.textContent = `••••••••${fullPin.slice(-4)}`;
    el.dataset.revealed = 'false';
  } else {
    el.textContent = fullPin;
    el.dataset.revealed = 'true';
  }
}

async function deleteCheckerPin(pinId) {
  if (!confirm('Are you sure you want to remove this available PIN from stock?')) return;
  try {
    const { data: { session } } = await supabase.auth.getSession();
    const result = await supabase.functions.invoke('admin-portal-api', {
      body: { action: 'delete-result-checker-pin', pinId },
      headers: { Authorization: `Bearer ${session?.access_token || ''}` },
    });
    if (result.error) throw result.error;
    if (result.data?.error) throw new Error(result.data.error);
    showToast('PIN removed from stock.', 'success');
    await loadCheckerData();
  } catch (err) {
    showToast('Failed to delete PIN: ' + err.message, 'error');
  }
}

function renderCheckerOrders(orders) {
  const tbody = document.getElementById('checkerOrdersTbody');
  if (!tbody) return;

  if (!orders.length) {
    tbody.innerHTML = '<tr><td colspan="10" style="text-align: center; color: var(--text-muted); padding: 16px;">No checker orders placed yet.</td></tr>';
    return;
  }

  tbody.innerHTML = orders.map((o) => {
    const isPaid = o.status === 'paid';
    const isFailed = o.status === 'failed';
    const statusBadge = isPaid
      ? '<span class="badge badge-success"><i class="fa-solid fa-check"></i> Paid</span>'
      : isFailed
      ? '<span class="badge badge-failed"><i class="fa-solid fa-xmark"></i> Failed</span>'
      : '<span class="badge badge-pending"><i class="fa-solid fa-clock"></i> Pending</span>';

    const actions = (!isPaid && !isFailed)
      ? `<button class="btn btn-danger btn-sm" onclick="openCancelOrderModal('results', '${o.id}', '${escapeHtml(o.payment_reference)}', ${o.amount})"><i class="fa-solid fa-ban"></i> Cancel</button>`
      : '<span style="color: var(--text-dim); font-size: 0.75rem;">—</span>';

    return `
      <tr>
        <td><span class="badge badge-primary">${escapeHtml(checkerExamLabel(o.exam_type))}</span></td>
        <td><strong>${o.quantity}</strong></td>
        <td><strong>${money(o.amount)}</strong></td>
        <td>${escapeHtml(o.recipient_phone || '—')}</td>
        <td>${escapeHtml(o.email || '—')}</td>
        <td><span style="font-family: monospace; font-size: 0.76rem;">${escapeHtml(o.payment_reference)}</span></td>
        <td>${statusBadge}</td>
        <td><span style="font-family: monospace; font-size: 0.75rem;">${escapeHtml(o.serial_pin || '—')}</span></td>
        <td style="color: var(--text-dim); font-size: 0.74rem;">${new Date(o.created_at).toLocaleString()}</td>
        <td>${actions}</td>
      </tr>
    `;
  }).join('');
}

function filterCheckerPins() {
  const exam = document.getElementById('checkerExamFilter')?.value || 'all';
  const stat = document.getElementById('checkerStatusFilter')?.value || 'all';

  const filtered = cachedCheckerPins.filter((p) => {
    const matchExam = exam === 'all' || normalizeCheckerExamType(p.exam_type) === normalizeCheckerExamType(exam);
    const matchStat = stat === 'all' || p.status === stat;
    return matchExam && matchStat;
  });

  renderCheckerPins(filtered);
}

function openUploadCheckerModal() {
  document.getElementById('uploadCheckerFeedback').style.display = 'none';
  document.getElementById('uploadCheckerPinsInput').value = '';
  document.getElementById('uploadCheckerFileInput').value = '';
  document.getElementById('uploadCheckerModal')?.classList.add('open');
}

function closeUploadCheckerModal() {
  document.getElementById('uploadCheckerModal')?.classList.remove('open');
}

function handleCheckerFileSelect(event) {
  const file = event.target.files?.[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = (e) => {
    const content = e.target?.result;
    if (typeof content === 'string') {
      const existing = document.getElementById('uploadCheckerPinsInput').value;
      document.getElementById('uploadCheckerPinsInput').value = (existing ? existing + '\n' : '') + content.trim();
    }
  };
  reader.readAsText(file);
}

async function submitCheckerPins() {
  const examType = document.getElementById('uploadCheckerExamType')?.value;
  const rawText = document.getElementById('uploadCheckerPinsInput')?.value.trim();

  if (!rawText) {
    showToast('Please paste PINs or upload a CSV/text file.', 'error');
    return;
  }

  const lines = rawText.split('\n').map(l => l.trim()).filter(Boolean);
  if (!lines.length) {
    showToast('No valid lines detected in PIN input.', 'error');
    return;
  }

  const btn = document.getElementById('btnSubmitCheckerUpload');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Importing PINs…';
  }

  try {
    const pins = lines.map(line => {
      const parts = line.split(/[,;\t]/).map(s => s.trim());
      return { pin: parts[0], serial: parts[1] || null };
    }).filter(p => p.pin);

    const { data: { session } } = await supabase.auth.getSession();
    const { data, error } = await supabase.functions.invoke('admin-portal-api', {
      body: { action: 'upload-result-checkers', examType, pins },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });

    if (error) throw error;
    if (data?.error) throw new Error(data.error);

    const feedback = document.getElementById('uploadCheckerFeedback');
    if (feedback) {
      feedback.style.display = 'block';
      feedback.style.background = 'rgba(16, 185, 129, 0.15)';
      feedback.style.color = '#10b981';
      feedback.innerHTML = `<strong>Success!</strong> Added ${data.added} new PINs for ${examType} (${data.skipped} skipped as duplicates).`;
    }

    showToast(`Imported ${data.added} ${data.examType || checkerExamLabel(examType)} PINs successfully!`, 'success');
    await loadCheckerData();
    setTimeout(() => closeUploadCheckerModal(), 1800);
  } catch (err) {
    console.error('submitCheckerPins error:', err);
    showToast('Upload failed: ' + err.message, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '<i class="fa-solid fa-upload"></i> Import PINs into Stock';
    }
  }
}

// -----------------------------------------------------------------------------
// MODULE: MANAGE AGENTS & CANCELLATION
// -----------------------------------------------------------------------------
let cachedAgentsList = [];
let pendingAgentAction = null;

async function loadAgentsModuleData() {
  try {
    const [agentsRes, storesRes, walletsRes] = await Promise.all([
      supabase.from('agents').select('*').order('created_at', { ascending: false }),
      supabase.from('agent_stores').select('id, agent_id, slug, is_active'),
      supabase.from('wallets').select('id, balance, commission_balance'),
    ]);

    if (agentsRes.error) throw agentsRes.error;

    const storesMap = new Map((storesRes.data || []).map(s => [s.agent_id, s]));
    const walletsMap = new Map((walletsRes.data || []).map(w => [w.id, w]));

    cachedAgentsList = (agentsRes.data || []).map(a => {
      const store = storesMap.get(a.id);
      const wallet = walletsMap.get(a.id);
      const isCancelled = a.status === 'cancelled' || a.is_active === false;
      const isSuspended = a.status === 'suspended';
      return {
        id: a.id,
        fullName: a.full_name || 'Agent',
        code: a.agent_code || '—',
        phone: a.phone || '—',
        role: a.role || 'agent',
        status: a.status || (isCancelled ? 'cancelled' : isSuspended ? 'suspended' : 'active'),
        hasStore: !!store,
        storeActive: store ? store.is_active !== false : false,
        storeSlug: store?.slug || '',
        balance: Number(wallet?.balance || 0),
        commissionBalance: Number(wallet?.commission_balance || 0),
        createdAt: a.created_at,
      };
    });

    // Counts
    const total = cachedAgentsList.length;
    const active = cachedAgentsList.filter(a => a.status === 'active').length;
    const cancelled = cachedAgentsList.filter(a => a.status !== 'active').length;

    document.getElementById('agentsTotalCount').textContent = total;
    document.getElementById('agentsActiveCount').textContent = active;
    document.getElementById('agentsCancelledCount').textContent = cancelled;

    renderAgentsDirectory(cachedAgentsList);
  } catch (err) {
    console.error('loadAgentsModuleData error:', err);
    showToast('Failed to load agent directory: ' + err.message, 'error');
  }
}

function renderAgentsDirectory(agents) {
  const tbody = document.getElementById('agentsDirectoryTbody');
  if (!tbody) return;

  if (!agents.length) {
    tbody.innerHTML = '<tr><td colspan="9" style="text-align: center; color: var(--text-muted); padding: 16px;">No registered agents found.</td></tr>';
    return;
  }

  tbody.innerHTML = agents.map((a) => {
    const isAct = a.status === 'active';
    const statusBadge = isAct
      ? '<span class="badge badge-success">Active</span>'
      : a.status === 'suspended'
      ? '<span class="badge badge-pending">Suspended</span>'
      : '<span class="badge badge-failed">Cancelled</span>';

    const storeBadge = a.hasStore
      ? (a.storeActive ? `<span class="badge badge-primary">${escapeHtml(a.storeSlug)}</span>` : '<span class="badge badge-failed">Paused</span>')
      : '<span style="color: var(--text-dim); font-size: 0.75rem;">None</span>';

    const actions = isAct
      ? `
        <div style="display: flex; gap: 4px;">
          <button class="btn btn-danger btn-sm" onclick="openManageAgentModal('${a.id}', '${escapeHtml(a.fullName)}', '${a.code}', 'cancelled')" title="Cancel Agent Privileges">
            <i class="fa-solid fa-user-slash"></i> Cancel
          </button>
          <button class="btn btn-secondary btn-sm" onclick="openManageAgentModal('${a.id}', '${escapeHtml(a.fullName)}', '${a.code}', 'suspended')" title="Suspend">
            <i class="fa-solid fa-pause"></i> Suspend
          </button>
        </div>
      `
      : `
        <button class="btn btn-primary btn-sm" onclick="openManageAgentModal('${a.id}', '${escapeHtml(a.fullName)}', '${a.code}', 'active')">
          <i class="fa-solid fa-user-check"></i> Reactivate
        </button>
      `;

    return `
      <tr>
        <td><strong>${escapeHtml(a.fullName)}</strong></td>
        <td><span style="font-family: monospace;">${escapeHtml(a.code)}</span></td>
        <td>${escapeHtml(a.phone)}</td>
        <td><span class="user-role-badge role-${a.role === 'super_admin' ? 'super' : 'admin'}">${escapeHtml(a.role)}</span></td>
        <td>${statusBadge}</td>
        <td>${storeBadge}</td>
        <td><strong>${money(a.balance)}</strong></td>
        <td style="color: var(--text-dim); font-size: 0.74rem;">${new Date(a.createdAt).toLocaleDateString()}</td>
        <td>${actions}</td>
      </tr>
    `;
  }).join('');
}

function filterAgentsList() {
  const query = (document.getElementById('agentSearchInput')?.value || '').toLowerCase();
  const stat = document.getElementById('agentStatusFilter')?.value || 'all';

  const filtered = cachedAgentsList.filter((a) => {
    const matchQ = a.fullName.toLowerCase().includes(query) ||
                   a.code.toLowerCase().includes(query) ||
                   a.phone.toLowerCase().includes(query);
    const matchStat = stat === 'all' || a.status === stat;
    return matchQ && matchStat;
  });

  renderAgentsDirectory(filtered);
}

function openManageAgentModal(agentId, name, code, defaultAction) {
  pendingAgentAction = { agentId, name, code };
  const title = defaultAction === 'active' ? 'Reactivate Agent Account' : defaultAction === 'suspended' ? 'Suspend Agent Account' : 'Cancel Agent Account';
  document.getElementById('manageAgentModalTitle').innerHTML = `<i class="fa-solid fa-user-gear"></i> ${title}`;

  const detailsEl = document.getElementById('manageAgentDetails');
  if (detailsEl) {
    detailsEl.innerHTML = `<strong>Agent:</strong> ${escapeHtml(name)} (${escapeHtml(code)})`;
  }

  const select = document.getElementById('manageAgentActionSelect');
  if (select) select.value = defaultAction;

  const btn = document.getElementById('btnConfirmManageAgent');
  if (btn) {
    btn.className = defaultAction === 'active' ? 'btn btn-primary' : 'btn btn-danger';
    btn.textContent = defaultAction === 'active' ? 'Reactivate Agent' : defaultAction === 'suspended' ? 'Suspend Agent' : 'Cancel Agent';
  }

  document.getElementById('manageAgentModal')?.classList.add('open');
}

function closeManageAgentModal() {
  pendingAgentAction = null;
  document.getElementById('manageAgentModal')?.classList.remove('open');
}

async function submitManageAgent() {
  if (!pendingAgentAction) return;
  const status = document.getElementById('manageAgentActionSelect')?.value || 'cancelled';
  const reason = document.getElementById('manageAgentReasonInput')?.value.trim() || `Administrative ${status}`;

  try {
    const { data, error } = await supabase.rpc('admin_manage_agent', {
      p_agent_id: pendingAgentAction.agentId,
      p_status: status,
      p_reason: reason
    });

    if (error) throw error;
    showToast(data?.message || `Agent ${status} successfully.`, 'success');
    closeManageAgentModal();
    await loadAgentsModuleData();
  } catch (err) {
    console.error('submitManageAgent error:', err);
    showToast('Failed to update agent: ' + err.message, 'error');
  }
}

// -----------------------------------------------------------------------------
// MODULE: AGENT NOTIFICATIONS
// -----------------------------------------------------------------------------
async function loadNotificationsModuleData() {
  try {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await supabase.functions.invoke('admin-portal-api', {
      body: { section: 'notifications' },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });

    if (res.error || !res.data?.success) {
      throw new Error(res.error?.message || res.data?.error || 'Failed to load notification data.');
    }

    renderNotificationRecipients(res.data.agents || []);
    renderAdminNotificationHistory(res.data.campaigns || []);
  } catch (err) {
    console.error('loadNotificationsModuleData error:', err);
    showToast('Failed to load notifications: ' + err.message, 'error');
  }
}

function renderNotificationRecipients(agents) {
  const select = document.getElementById('adminNotificationRecipient');
  if (!select) return;

  select.innerHTML = '<option value="all">All active agents</option>' + agents.map((agent) => {
    const label = `${agent.fullName || 'Agent'}${agent.agentCode ? ` (${agent.agentCode})` : ''}${agent.phone ? ` · ${agent.phone}` : ''}`;
    return `<option value="${escapeHtml(agent.id)}">${escapeHtml(label)}</option>`;
  }).join('');
}

function renderAdminNotificationHistory(campaigns) {
  const tbody = document.getElementById('adminNotificationsTbody');
  if (!tbody) return;

  if (!campaigns.length) {
    tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; color: var(--text-muted); padding: 16px;">No admin notifications sent yet.</td></tr>';
    return;
  }

  tbody.innerHTML = campaigns.map((campaign) => {
    const kind = String(campaign.kind || 'info');
    const unread = Number(campaign.unreadCount || 0);
    const createdAt = new Date(campaign.createdAt);
    const date = Number.isNaN(createdAt.getTime()) ? '—' : createdAt.toLocaleString();
    return `
      <tr>
        <td><strong>${escapeHtml(campaign.title || '')}</strong></td>
        <td style="max-width: 340px; white-space: normal;">${escapeHtml(campaign.body || '')}</td>
        <td><span class="badge badge-${kind === 'success' ? 'success' : kind === 'error' ? 'failed' : kind === 'warning' ? 'pending' : 'network'}">${escapeHtml(kind)}</span></td>
        <td>${Number(campaign.recipientCount || 0)}</td>
        <td>${unread}</td>
        <td style="color: var(--text-dim); font-size: 0.74rem;">${escapeHtml(date)}</td>
      </tr>
    `;
  }).join('');
}

async function sendAdminNotification(event) {
  event.preventDefault();
  const btn = document.getElementById('btnSendAdminNotification');
  const recipientId = document.getElementById('adminNotificationRecipient')?.value || 'all';
  const kind = document.getElementById('adminNotificationKind')?.value || 'info';
  const title = document.getElementById('adminNotificationTitle')?.value.trim() || '';
  const message = document.getElementById('adminNotificationMessage')?.value.trim() || '';

  if (!title || !message) {
    showToast('Enter both a notification title and message.', 'error');
    return;
  }

  btn.disabled = true;
  btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Sending…';

  try {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await supabase.functions.invoke('admin-portal-api', {
      body: { action: 'send-agent-notification', recipientId, title, message, kind },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });

    if (res.error || !res.data?.success) {
      throw new Error(res.error?.message || res.data?.error || 'Notification could not be sent.');
    }

    showToast(`Notification sent to ${res.data.recipientCount} agent${res.data.recipientCount === 1 ? '' : 's'}.`, 'success');
    document.getElementById('adminNotificationTitle').value = '';
    document.getElementById('adminNotificationMessage').value = '';
    await loadNotificationsModuleData();
  } catch (err) {
    console.error('sendAdminNotification error:', err);
    showToast(err.message || 'Notification could not be sent.', 'error');
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> Send Notification';
  }
}

// -----------------------------------------------------------------------------
// MODULE: AGENT REFERRALS
// -----------------------------------------------------------------------------
let cachedReferralAgents = [];

async function loadReferralsData() {
  const tbody = document.getElementById('adminReferralsTbody');
  if (!tbody) return;
  try {
    const { data, error } = await supabase.functions.invoke('manage-agent-referrals', {
      body: { action: 'admin-list' },
    });
    if (error || !data?.success) throw new Error(error?.message || data?.error || 'Unable to load referrals.');
    cachedReferralAgents = Array.isArray(data.agents) ? data.agents : [];
    if (!cachedReferralAgents.length) {
      tbody.innerHTML = '<tr><td colspan="9" style="text-align:center;color:var(--text-muted);padding:16px;">No agents found.</td></tr>';
      return;
    }
    tbody.innerHTML = cachedReferralAgents.map((agent) => {
      const qualified = Number(agent.referralCount || 0);
      const rewarded = Number(agent.rewardedReferralCount || 0);
      const agentName = escapeHtml(agent.full_name || 'Agent');
      const code = escapeHtml(agent.agent_code || '—');
      const referralSlug = escapeHtml(agent.referral_slug || '—');
      const referrals = Array.isArray(agent.referrals) ? agent.referrals : [];
      const detailRows = referrals.length ? referrals.map((referral) => {
        const referred = referral.referredAgent || {};
        const award = referral.award || null;
        const status = award?.status || 'Not rewarded';
        const awardAction = award
          ? (award.legacy
            ? '<span style="font-size:.76rem;color:var(--text-dim);">Legacy reward recorded</span>'
            : award.status === 'paid'
            ? `<span class="badge badge-success">Paid${award.paid_reference ? ` · ${escapeHtml(award.paid_reference)}` : ''}<br><small>${award.paid_at ? escapeHtml(new Date(award.paid_at).toLocaleString()) : ''}</small></span>`
            : `<button class="btn btn-secondary btn-sm" onclick="markReferralPaid('${award.id}')"><i class="fa-solid fa-check"></i> Mark as Paid</button>`)
          : `<button class="btn btn-primary btn-sm" onclick="awardSpecificReferral('${agent.id}', '${referral.id}')"><i class="fa-solid fa-gift"></i> Award</button>`;
        return `<tr class="referral-detail-row"><td colspan="9"><div class="referral-detail-card">
          <div><strong>${escapeHtml(referred.full_name || 'Referred account')}</strong><br><small>${escapeHtml(referred.phone || referred.agent_code || '—')}</small></div>
          <div><span class="badge badge-primary">${escapeHtml(referral.status || 'qualified')}</span><br><small>${escapeHtml(referral.source || 'signup')} · ${referral.created_at ? escapeHtml(new Date(referral.created_at).toLocaleString()) : '—'}</small></div>
          <div><strong>${award?.legacy ? 'Recorded' : award ? money(award.amount) : 'Not awarded'}</strong><br><small>${award ? `Audit: ${escapeHtml(award.audit_reference || '—')} · ${escapeHtml(status)}` : 'This referral is ready for an award.'}</small></div>
          <div>${awardAction}</div>
        </div></td></tr>`;
      }).join('') : `<tr class="referral-detail-row"><td colspan="9"><div class="referral-detail-card">No qualified referrals recorded for this agent.</div></td></tr>`;
      return `<tr id="referral-agent-${agent.id}">
        <td><strong>${agentName}</strong></td>
        <td><span style="font-family:monospace;">${code}</span></td>
        <td><span style="font-family:monospace;">${referralSlug}</span></td>
        <td>${escapeHtml(agent.phone || '—')}</td>
        <td><strong>${qualified}</strong></td>
        <td>${rewarded}</td>
        <td style="font-weight:700;">${money(agent.rewardTotal || 0)}<br><small>Available: ${money(agent.referralBalance || 0)}</small></td>
        <td style="font-size:.76rem;color:var(--text-dim);">${agent.lastReferralAt ? escapeHtml(new Date(agent.lastReferralAt).toLocaleString()) : '—'}</td>
        <td><button class="btn btn-secondary btn-sm" onclick="toggleReferralDetails('${agent.id}')"><i class="fa-solid fa-list"></i> View referrals</button></td>
      </tr>${detailRows}`;
    }).join('');
  } catch (err) {
    console.error('loadReferralsData error:', err);
    tbody.innerHTML = `<tr><td colspan="9" style="text-align:center;color:#ef4444;padding:16px;">${escapeHtml(err.message || 'Failed to load referrals.')}</td></tr>`;
  }
}

function toggleReferralDetails(agentId) {
  const rows = document.querySelectorAll(`.referral-detail-row`);
  const agentRow = document.getElementById(`referral-agent-${agentId}`);
  if (!agentRow) return;
  let show = true;
  const next = agentRow.nextElementSibling;
  if (next?.classList.contains('referral-detail-row')) show = window.getComputedStyle(next).display === 'none';
  rows.forEach((row) => { row.style.display = 'none'; });
  let cursor = agentRow.nextElementSibling;
  while (cursor?.classList.contains('referral-detail-row')) {
    cursor.style.display = show ? 'table-row' : 'none';
    cursor = cursor.nextElementSibling;
  }
}

async function awardSpecificReferral(agentId, referralId) {
  const amount = Number(window.prompt('Reward amount for this qualified referral (GHS):', '0'));
  if (!Number.isFinite(amount) || amount <= 0) return;
  const reason = window.prompt('Reward reason:', 'Qualified referral reward');
  if (!reason?.trim()) return;
  const auditReference = window.prompt('Audit reference (optional):', '') || '';
  try {
    const { data, error } = await supabase.functions.invoke('manage-agent-referrals', {
      body: { action: 'award-referral', agentId, referralId, amount, reason: reason.trim(), auditReference: auditReference.trim() },
    });
    if (error || !data?.success) throw new Error(error?.message || data?.error || 'Referral reward failed.');
    showToast(`Referral reward credited. Audit: ${data.data?.auditReference || 'created'}`, 'success');
    await loadReferralsData();
  } catch (err) {
    console.error('awardSpecificReferral error:', err);
    showToast(err.message || 'Referral reward failed.', 'error');
  }
}

async function markReferralPaid(awardId) {
  const paidReference = window.prompt('Payment/disbursement reference:', '') || '';
  if (!paidReference.trim()) return;
  const note = window.prompt('Admin payment note (optional):', '') || '';
  try {
    const { data, error } = await supabase.functions.invoke('manage-agent-referrals', {
      body: { action: 'mark-paid', awardId, paidReference: paidReference.trim(), note: note.trim() },
    });
    if (error || !data?.success) throw new Error(error?.message || data?.error || 'Unable to mark referral reward as paid.');
    showToast(`Referral reward marked paid. ${data.data?.paidReference || ''}`, 'success');
    await loadReferralsData();
  } catch (err) {
    console.error('markReferralPaid error:', err);
    showToast(err.message || 'Unable to mark referral reward as paid.', 'error');
  }
}

async function rewardReferralAgent(agentId, agentName, newReferralCount) {
  const amount = Number(window.prompt(`Reward ${agentName} for ${newReferralCount} new qualified referral${newReferralCount === 1 ? '' : 's'} (GHS):`, '0'));
  if (!Number.isFinite(amount) || amount <= 0) return;
  const reason = window.prompt('Reward reason:', `Referral reward for ${newReferralCount} qualified referral${newReferralCount === 1 ? '' : 's'}`);
  if (!reason?.trim()) return;
  try {
    const { data, error } = await supabase.functions.invoke('manage-agent-referrals', {
      body: { action: 'reward', agentId, amount, reason: reason.trim() },
    });
    if (error || !data?.success) throw new Error(error?.message || data?.error || 'Referral reward failed.');
    showToast(`Referral reward credited. Reference: ${data.data?.reference || 'created'}`, 'success');
    await loadReferralsData();
  } catch (err) {
    console.error('rewardReferralAgent error:', err);
    showToast(err.message || 'Referral reward failed.', 'error');
  }
}

// -----------------------------------------------------------------------------
// MODULE: COMMISSION WITHDRAWALS (STORE PAYOUTS)
// -----------------------------------------------------------------------------
let cachedPayoutsList = [];
let pendingPayoutDecision = null;

async function loadPayoutsData() {
  try {
    const { data: payouts, error } = await supabase
      .from('agent_payouts')
      .select('*, agents(full_name, agent_code)')
      .order('requested_at', { ascending: false })
      .limit(200);

    if (error) throw error;

    cachedPayoutsList = payouts || [];

    // Calculate totals
    let pendingCount = 0;
    let pendingTotal = 0;
    let paidTotal = 0;

    for (const p of cachedPayoutsList) {
      const amt = Number(p.amount || 0);
      if (['pending', 'requested', 'approved', 'processing'].includes(String(p.status || '').toLowerCase())) {
        pendingCount++;
        pendingTotal += amt;
      } else if (p.status === 'paid') {
        paidTotal += amt;
      }
    }

    document.getElementById('payoutsPendingCount').textContent = pendingCount;
    document.getElementById('payoutsPendingTotal').textContent = money(pendingTotal);
    document.getElementById('payoutsPaidTotal').textContent = money(paidTotal);

    renderPayoutsTable(cachedPayoutsList);
  } catch (err) {
    console.error('loadPayoutsData error:', err);
    showToast('Failed to load commission payouts: ' + err.message, 'error');
  }
}

function renderPayoutsTable(payouts) {
  const tbody = document.getElementById('payoutsTbody');
  if (!tbody) return;

  if (!payouts.length) {
    tbody.innerHTML = '<tr><td colspan="9" style="text-align: center; color: var(--text-muted); padding: 16px;">No commission withdrawal requests recorded.</td></tr>';
    return;
  }

  tbody.innerHTML = payouts.map((p) => {
    const owner = Array.isArray(p.agents) ? p.agents[0] : p.agents;
    const name = owner?.full_name || 'Agent';
    const code = owner?.agent_code || '—';

    const snap = (p.account_snapshot && typeof p.account_snapshot === 'object') ? p.account_snapshot : {};
    const accNumber = snap.account_number || '—';
    const accName = snap.account_name ? ` (${snap.account_name})` : '';
    const networkName = snap.network || snap.momo_network || '';
    const network = networkName ? `[${String(networkName).toUpperCase()}] ` : '';

    const isPending = ['pending', 'requested', 'approved', 'processing'].includes(String(p.status || '').toLowerCase());
    const isPaid = p.status === 'paid';
    const isRejected = p.status === 'rejected';

    let statusBadge = isPaid
      ? '<span class="badge badge-success"><i class="fa-solid fa-check"></i> Paid</span>'
      : isRejected
      ? '<span class="badge badge-failed"><i class="fa-solid fa-xmark"></i> Rejected</span>'
      : p.status === 'processing'
      ? '<span class="badge badge-network"><i class="fa-solid fa-spinner fa-spin"></i> Processing</span>'
      : p.status === 'requested' || p.status === 'approved'
      ? `<span class="badge badge-pending"><i class="fa-solid fa-clock"></i> ${escapeHtml(String(p.status).replace(/^./, (c) => c.toUpperCase()))}</span>`
      : '<span class="badge badge-pending"><i class="fa-solid fa-clock"></i> Pending</span>';

    let actions = '';
    if (isPending) {
      actions = `
        <div style="display: flex; gap: 4px;">
          <button class="btn btn-primary btn-sm" onclick="openPayoutModal('${p.id}', '${escapeHtml(name)}', ${p.amount}, 'paid')" title="Record manual payment and deduct commission">
            <i class="fa-solid fa-check"></i> Record Payment
          </button>
          <button class="btn btn-danger btn-sm" onclick="openPayoutModal('${p.id}', '${escapeHtml(name)}', ${p.amount}, 'rejected')" title="Reject & Refund Commission">
            <i class="fa-solid fa-ban"></i> Reject
          </button>
        </div>
      `;
    } else {
      actions = `<span style="color: var(--text-dim); font-size: 0.74rem;">${escapeHtml(p.admin_note || 'Finalized')}</span>`;
    }

    return `
      <tr>
        <td><strong>${escapeHtml(name)}</strong></td>
        <td><span style="font-family: monospace;">${escapeHtml(code)}</span></td>
        <td><strong style="color: #3b82f6;">${money(p.amount || 0)}</strong></td>
        <td><span class="badge badge-primary">${escapeHtml((p.method || 'momo').toUpperCase())}</span></td>
        <td><span>${network}${escapeHtml(accNumber)}${escapeHtml(accName)}</span></td>
        <td><span style="font-family: monospace; font-size: 0.75rem;">${escapeHtml(p.reference || '—')}</span>${p.disbursement_reference ? `<br><small style="color:var(--text-muted);">Paid: ${escapeHtml(p.disbursement_reference)}</small>` : ''}</td>
        <td style="color: var(--text-dim); font-size: 0.74rem;">${new Date(p.requested_at).toLocaleString()}</td>
        <td>${statusBadge}</td>
        <td>${actions}</td>
      </tr>
    `;
  }).join('');
}

function filterPayouts() {
  const stat = document.getElementById('payoutStatusFilter')?.value || 'all';

  const filtered = cachedPayoutsList.filter((p) => {
    return stat === 'all' || p.status === stat;
  });

  renderPayoutsTable(filtered);
}

function openPayoutModal(payoutId, name, amount, defaultDecision) {
  pendingPayoutDecision = { payoutId, name, amount };
  const detailsEl = document.getElementById('payoutModalDetails');
  if (detailsEl) {
    detailsEl.innerHTML = `
      <div><strong>Agent:</strong> ${escapeHtml(name)}</div>
      <div style="margin-top: 4px;"><strong>Withdrawal Amount:</strong> <span style="color: #3b82f6; font-weight: 600;">${money(amount)}</span></div>
    `;
  }

  const select = document.getElementById('payoutDecisionSelect');
  if (select) select.value = defaultDecision;

  handlePayoutDecisionChange();
  document.getElementById('payoutDecisionModal')?.classList.add('open');
}

function closePayoutModal() {
  pendingPayoutDecision = null;
  document.getElementById('payoutDecisionModal')?.classList.remove('open');
}

function handlePayoutDecisionChange() {
  const decision = document.getElementById('payoutDecisionSelect')?.value;
  const label = document.getElementById('payoutNoteLabel');
  const input = document.getElementById('payoutNoteInput');
  const btn = document.getElementById('btnConfirmPayout');

  if (decision === 'paid') {
    if (label) label.textContent = 'Hubtel / MoMo Disbursed Reference / Transaction ID';
    if (input) input.placeholder = 'e.g. Hubtel CS Ref: #2027124-91823';
    if (btn) {
      btn.className = 'btn btn-primary';
      btn.textContent = 'Record Payment & Deduct Commission';
    }
  } else if (decision === 'rejected') {
    if (label) label.textContent = 'Rejection Reason (Refunds commission to agent wallet)';
    if (input) input.placeholder = 'e.g. Invalid account details provided';
    if (btn) {
      btn.className = 'btn btn-danger';
      btn.textContent = 'Reject & Refund';
    }
  } else {
    if (label) label.textContent = 'Internal Progress Note';
    if (btn) {
      btn.className = 'btn btn-secondary';
      btn.textContent = 'Mark Processing';
    }
  }
}

async function submitPayoutDecision() {
  if (!pendingPayoutDecision) return;
  const decision = document.getElementById('payoutDecisionSelect')?.value || 'paid';
  const note = document.getElementById('payoutNoteInput')?.value.trim() || '';

  try {
    const { data, error } = await supabase.rpc('admin_decide_payout', {
      p_payout_id: pendingPayoutDecision.payoutId,
      p_decision: decision,
      p_note: note
    });

    if (error) throw error;
    showToast(data?.message || 'Payout updated successfully.', 'success');
    closePayoutModal();
    await loadPayoutsData();
  } catch (err) {
    console.error('submitPayoutDecision error:', err);
    showToast('Failed to update payout: ' + err.message, 'error');
  }
}

// -----------------------------------------------------------------------------
// UTILITIES
// -----------------------------------------------------------------------------
function toggleSidebar() {
  document.getElementById('adminSidebar').classList.toggle('open');
}

function copyToClipboard(text) {
  navigator.clipboard.writeText(text).then(() => {
    showToast('Token copied to clipboard!', 'success');
  }).catch(() => {
    prompt('Copy Token:', text);
  });
}

async function handleAdminLogout() {
  try {
    await supabase.auth.signOut();
    localStorage.clear();
    sessionStorage.clear();
  } catch (_) { /* ignore */ }
  window.location.href = 'login.html';
}

// Global Exports for HTML event bindings
window.toggleSidebar = toggleSidebar;
window.refreshActiveSection = refreshActiveSection;
window.loadSystemControlData = loadSystemControlData;
window.toggleSystemService = toggleSystemService;
window.saveSystemProviderRoute = saveSystemProviderRoute;
window.saveSystemPaymentRoute = saveSystemPaymentRoute;
window.toggleSystemBundleStock = toggleSystemBundleStock;
window.switchDataSubTab = switchDataSubTab;
window.filterDataCatalog = filterDataCatalog;
window.filterDataOrders = filterDataOrders;
window.toggleAllDataOrders = toggleAllDataOrders;
window.updateSelectedDataOrdersCount = updateSelectedDataOrdersCount;
window.bulkOverrideDataOrders = bulkOverrideDataOrders;
window.syncOrderStatus = syncOrderStatus;
window.syncAllActiveDataOrders = syncAllActiveDataOrders;
window.openCancelOrderModal = openCancelOrderModal;
window.closeCancelOrderModal = closeCancelOrderModal;
window.submitCancelOrder = submitCancelOrder;
window.openAdminStatusModal = openAdminStatusModal;
window.closeAdminStatusModal = closeAdminStatusModal;
window.submitAdminStatus = submitAdminStatus;
window.toggleStockAvailability = toggleStockAvailability;
window.retryDataOrder = retryDataOrder;
window.handleAirtimeDispatch = handleAirtimeDispatch;
window.retryAirtimeOrder = retryAirtimeOrder;
window.selectUtilityService = selectUtilityService;
window.handleTvPackageChange = handleTvPackageChange;
window.verifyUtilityAccount = verifyUtilityAccount;
window.handleUtilityDispatch = handleUtilityDispatch;
window.retryUtilityOrder = retryUtilityOrder;
window.filterUtilityOrders = filterUtilityOrders;
window.loadAfaData = loadAfaData;
window.updateAfaStatus = updateAfaStatus;
window.filterAfaRegistrations = filterAfaRegistrations;
window.openEditAfaFeeModal = openEditAfaFeeModal;
window.closeEditAfaFeeModal = closeEditAfaFeeModal;
window.submitEditAfaFee = submitEditAfaFee;
window.loadCheckerData = loadCheckerData;
window.saveCheckerPrices = saveCheckerPrices;
window.switchCheckerSubTab = switchCheckerSubTab;
window.filterCheckerPins = filterCheckerPins;
window.togglePinReveal = togglePinReveal;
window.deleteCheckerPin = deleteCheckerPin;
window.openUploadCheckerModal = openUploadCheckerModal;
window.closeUploadCheckerModal = closeUploadCheckerModal;
window.handleCheckerFileSelect = handleCheckerFileSelect;
window.submitCheckerPins = submitCheckerPins;
window.loadAgentsModuleData = loadAgentsModuleData;
window.filterAgentsList = filterAgentsList;
window.openManageAgentModal = openManageAgentModal;
window.closeManageAgentModal = closeManageAgentModal;
window.submitManageAgent = submitManageAgent;
window.loadNotificationsModuleData = loadNotificationsModuleData;
window.sendAdminNotification = sendAdminNotification;
window.loadPayoutsData = loadPayoutsData;
window.loadReferralsData = loadReferralsData;
window.loadReportedOrdersData = loadReportedOrdersData;
window.updateReportedOrder = updateReportedOrder;
window.rewardReferralAgent = rewardReferralAgent;
window.toggleReferralDetails = toggleReferralDetails;
window.awardSpecificReferral = awardSpecificReferral;
window.markReferralPaid = markReferralPaid;
window.filterPayouts = filterPayouts;
window.openPayoutModal = openPayoutModal;
window.closePayoutModal = closePayoutModal;
window.handlePayoutDecisionChange = handlePayoutDecisionChange;
window.submitPayoutDecision = submitPayoutDecision;
window.toggleStoreStatus = toggleStoreStatus;
window.loadPricingControlData = loadPricingControlData;
window.savePricingCommissionRow = savePricingCommissionRow;
window.loadNonAgentPricesData = loadNonAgentPricesData;
window.saveNonAgentPrice = saveNonAgentPrice;
window.loadNonAgentHistoryData = loadNonAgentHistoryData;
window.filterNonAgentHistory = filterNonAgentHistory;
window.filterWallets = filterWallets;
window.openWalletModal = openWalletModal;
window.openCommissionModal = openCommissionModal;
window.closeWalletModal = closeWalletModal;
window.submitWalletAdjustment = submitWalletAdjustment;
window.openRefundModal = openRefundModal;
window.closeRefundModal = closeRefundModal;
window.submitAgentRefund = submitAgentRefund;
window.openHistoryModal = openHistoryModal;
window.closeHistoryModal = closeHistoryModal;
window.switchHistTab = switchHistTab;
window.openProviderStatusHistory = openProviderStatusHistory;
window.closeProviderStatusHistory = closeProviderStatusHistory;
window.handleRegisterAdmin = handleRegisterAdmin;
window.promptChangeAdminRole = promptChangeAdminRole;
window.promptResetAdminPassword = promptResetAdminPassword;
window.promptRevokeAdmin = promptRevokeAdmin;
window.copyToClipboard = copyToClipboard;
window.handleAdminLogout = handleAdminLogout;
window.openSystemQrModal = openSystemQrModal;
window.closeSystemQrModal = closeSystemQrModal;
window.saveSystemQr = saveSystemQr;
window.copySystemQrLink = copySystemQrLink;
window.shareSystemQr = shareSystemQr;
window.printSystemQr = printSystemQr;

// Boot on DOM Ready
document.addEventListener('DOMContentLoaded', initAdminPortal);


function openEditBundlePriceModal(id, title, network, currentPrice, catalogType) {
  document.getElementById('editPriceBundleId').value = id;
  document.getElementById('editPriceCatalogType').value = catalogType;
  document.getElementById('editPriceBundleTitle').textContent = title;
  document.getElementById('editPriceNetwork').textContent = (network || '').toUpperCase();
  document.getElementById('editPriceCurrent').textContent = money(currentPrice);
  document.getElementById('editBundleNewPriceInput').value = Number(currentPrice).toFixed(2);

  const modal = document.getElementById('editBundlePriceModal');
  if (modal) {
    modal.classList.add('open');
    setTimeout(() => document.getElementById('editBundleNewPriceInput').focus(), 80);
  }
}

function closeEditBundlePriceModal() {
  const modal = document.getElementById('editBundlePriceModal');
  if (modal) modal.classList.remove('open');
}

async function submitEditBundlePrice() {
  const bundleId = document.getElementById('editPriceBundleId').value;
  const catalogType = document.getElementById('editPriceCatalogType').value;
  const newPrice = parseFloat(document.getElementById('editBundleNewPriceInput').value);
  const btn = document.getElementById('btnSaveBundlePrice');

  if (isNaN(newPrice) || newPrice <= 0) {
    showToast('Please enter a valid positive price.', 'error');
    return;
  }

  btn.disabled = true;
  btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Saving…';

  try {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await supabase.functions.invoke('admin-portal-api', {
      body: { action: 'update-bundle-price', bundleId, newPrice, catalogType },
      headers: { Authorization: `Bearer ${session?.access_token}` },
    });

    if (res.error || !res.data?.success) {
      throw new Error(res.data?.error || res.error?.message || 'Failed to update bundle price.');
    }

    // Update DOM price cell immediately
    const priceCell = document.getElementById(`bundlePrice-${bundleId}`);
    if (priceCell) {
      priceCell.innerHTML = `<strong>${money(newPrice)}</strong>`;
    }

    closeEditBundlePriceModal();
    showToast(`Price updated successfully to ${money(newPrice)}!`, 'success');

    if (activeSection === 'pricing-control-module') await loadPricingControlData();
    else await loadDataModuleData();
  } catch (err) {
    console.error('submitEditBundlePrice error:', err);
    showToast(err.message || 'Error updating price.', 'error');
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<i class="fa-solid fa-check"></i> Save New Price';
  }
}

window.openEditBundlePriceModal = openEditBundlePriceModal;
window.closeEditBundlePriceModal = closeEditBundlePriceModal;
window.submitEditBundlePrice = submitEditBundlePrice;
