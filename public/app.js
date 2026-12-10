// Fallinda Hotel Dashboard - Client-side Logic with Role-Based Access & Admin Tracing

const API_BASE = '/api';

let currentBookings = [];
let allBookings = null;
let bookingsLoadPromise = null;
let currentStats = null;
let currentUser = null;
let activeLoginRole = 'user'; // 'user' | 'admin'
let currentDashboard = 'all';
let lastObservedJakartaDate = '';
let editingSheetTimestamp = '';
let bookingsRetryTimer = null;
let lastBookingsLoadError = '';
let bookingsRetryAt = 0;

// DOM Elements - Bookings & Filters
const bookingsTableBody = document.getElementById('bookingsTableBody');
const tableScrollContainer = bookingsTableBody.closest('.overflow-x-auto');
const tableScrollDock = document.getElementById('tableScrollDock');
const tableScrollDockRail = document.getElementById('tableScrollDockRail');
const tableScrollDockSpacer = document.getElementById('tableScrollDockSpacer');
const searchInput = document.getElementById('searchInput');
const filterDateStart = document.getElementById('filterDateStart');
const filterDateEnd = document.getElementById('filterDateEnd');
const filterStatus = document.getElementById('filterStatus');
const filterRoomType = document.getElementById('filterRoomType');
const filterPayment = document.getElementById('filterPayment');
const btnResetFilters = document.getElementById('btnResetFilters');
const recordBadge = document.getElementById('recordBadge');
const btnDashboardAll = document.getElementById('btnDashboardAll');
const btnDashboardToday = document.getElementById('btnDashboardToday');
const allStatsSection = document.getElementById('allStatsSection');
const todayStatsSection = document.getElementById('todayStatsSection');
const todayDashboardDate = document.getElementById('todayDashboardDate');
const dateRangeFilters = document.getElementById('dateRangeFilters');
const bookingTableTitle = document.getElementById('bookingTableTitle');

function updateTableScrollDock() {
  const table = bookingsTableBody.closest('table');
  if (!table || table.scrollWidth <= tableScrollContainer.clientWidth + 1) {
    tableScrollDock.classList.add('hidden');
    return;
  }

  tableScrollDockSpacer.style.width = `${table.scrollWidth}px`;
  tableScrollDock.classList.remove('hidden');
  tableScrollDockRail.scrollLeft = tableScrollContainer.scrollLeft;
}

tableScrollContainer.addEventListener('scroll', () => {
  if (tableScrollDockRail.scrollLeft !== tableScrollContainer.scrollLeft) {
    tableScrollDockRail.scrollLeft = tableScrollContainer.scrollLeft;
  }
});

tableScrollDockRail.addEventListener('scroll', () => {
  if (tableScrollContainer.scrollLeft !== tableScrollDockRail.scrollLeft) {
    tableScrollContainer.scrollLeft = tableScrollDockRail.scrollLeft;
  }
});

window.addEventListener('resize', updateTableScrollDock);
if ('ResizeObserver' in window) {
  const tableResizeObserver = new ResizeObserver(updateTableScrollDock);
  tableResizeObserver.observe(tableScrollContainer);
  tableResizeObserver.observe(bookingsTableBody.closest('table'));
}

// Modal Elements - Bookings
const bookingModal = document.getElementById('bookingModal');
const bookingForm = document.getElementById('bookingForm');
const modalTitle = document.getElementById('modalTitle');
const btnOpenAddModal = document.getElementById('btnOpenAddModal');
const btnCloseModal = document.getElementById('btnCloseModal');
const btnCancelModal = document.getElementById('btnCancelModal');
const bookingIdInput = document.getElementById('bookingId');
const roomSelection = document.getElementById('formRoomSelection');
const roomNumberInput = document.getElementById('formRoomNo');
const roomTypeInput = document.getElementById('formRoomType');
const formDpAmount = document.getElementById('formDpAmount');
const formDpMethod = document.getElementById('formDpMethod');
const formCheckinPaid = document.getElementById('formCheckinPaid');
const formDpProof = document.getElementById('formDpProof');
const btnViewDpProof = document.getElementById('btnViewDpProof');

let roomCatalog = [];

async function loadRoomCatalog() {
  const res = await fetch(`${API_BASE}/rooms`);
  if (!res.ok) throw new Error('Daftar nomor dan tipe kamar gagal dimuat.');
  roomCatalog = await res.json();

  populateRoomOptions();
}

function normalizeRoomNumber(roomNo) {
  const value = String(roomNo || '').trim();
  const numericRoomNo = value.match(/\d+/);
  return numericRoomNo ? numericRoomNo[0] : value.toLowerCase();
}

function populateRoomOptions(currentRoomNo = '', currentRoomType = '', currentBookingId = '') {
  roomSelection.replaceChildren(new Option('Pilih nomor dan tipe kamar', ''));

  const today = getJakartaDate();
  const occupiedRoomNumbers = new Set(
    (allBookings || [])
      .filter(booking =>
        booking.id !== currentBookingId &&
        ['In-House', 'Confirmed'].includes(booking.foStatus) &&
        (!booking.departureDate || booking.departureDate >= today)
      )
      .map(booking => normalizeRoomNumber(booking.roomNo))
  );

  roomCatalog.forEach(room => {
    const roomNo = String(room.roomNo);
    const occupied = occupiedRoomNumbers.has(normalizeRoomNumber(roomNo));
    const option = new Option(
      `${roomNo} - ${room.roomType}${occupied ? ' (Sedang terisi)' : ''}`,
      roomNo
    );
    option.dataset.roomNo = String(room.roomNo);
    option.dataset.roomType = room.roomType;
    option.disabled = occupied;
    roomSelection.add(option);
  });

  const currentRoomKey = normalizeRoomNumber(currentRoomNo);
  const knownRoom = roomCatalog.find(room => normalizeRoomNumber(room.roomNo) === currentRoomKey);
  if (currentRoomNo && !knownRoom) {
    const option = new Option(
      `${currentRoomNo} - ${currentRoomType || 'Tipe tidak tersedia'} (data lama)`,
      `legacy:${currentRoomNo}`
    );
    option.dataset.roomNo = String(currentRoomNo);
    option.dataset.roomType = currentRoomType || '';
    roomSelection.add(option);
  }

  roomSelection.value = currentRoomNo && knownRoom
    ? String(knownRoom.roomNo)
    : currentRoomNo
      ? `legacy:${currentRoomNo}`
      : '';
  syncRoomFieldsFromSelection();
}

function syncRoomFieldsFromSelection() {
  const selectedOption = roomSelection.selectedOptions[0];
  roomNumberInput.value = selectedOption?.dataset.roomNo || '';
  roomTypeInput.value = selectedOption?.dataset.roomType || '';
  updateCalculatedPrice(true);
}

// ==================== TARIFF & PRICING LOGIC ====================
// Official Fallinda Hotel Room Rates:
// Weekdays (Minggu - Kamis) | Weekend (Jumat & Sabtu)
const ROOM_RATES = {
  'single': {
    name: 'Single',
    weekday: 200000,
    weekend: 220000
  },
  'superior': {
    name: 'Superior',
    weekday: 250000,
    weekend: 280000
  },
  'deluxe': {
    name: 'Deluxe',
    weekday: 280000,
    weekend: 300000
  },
  'deluxe balkon': {
    name: 'Deluxe Balkon',
    weekday: 300000,
    weekend: 350000
  }
};

function getRoomRateInfo(roomType, arrivalDateStr, departureDateStr) {
  if (!roomType || !arrivalDateStr) return null;
  const key = String(roomType).trim().toLowerCase();
  const rateConfig = ROOM_RATES[key];
  if (!rateConfig) return null;

  const [arrY, arrM, arrD] = arrivalDateStr.split('-').map(Number);
  const arrDate = new Date(arrY, arrM - 1, arrD);

  let depDate = null;
  if (departureDateStr) {
    const [depY, depM, depD] = departureDateStr.split('-').map(Number);
    depDate = new Date(depY, depM - 1, depD);
  }

  // If departure is missing or <= arrival, count as 1 night on arrival date
  let nights = 1;
  if (depDate && depDate > arrDate) {
    const diffTime = depDate.getTime() - arrDate.getTime();
    nights = Math.round(diffTime / (1000 * 60 * 60 * 24));
    if (nights < 1) nights = 1;
  }

  let totalPrice = 0;
  let weekdayNights = 0;
  let weekendNights = 0;
  const dayNamesIndo = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];

  let curr = new Date(arrDate);
  for (let i = 0; i < nights; i++) {
    const day = curr.getDay(); // 0: Minggu, 1: Senin, 2: Selasa, 3: Rabu, 4: Kamis, 5: Jumat, 6: Sabtu
    const isWeekend = (day === 5 || day === 6); // Jumat & Sabtu
    if (isWeekend) {
      weekendNights++;
      totalPrice += rateConfig.weekend;
    } else {
      weekdayNights++;
      totalPrice += rateConfig.weekday;
    }
    curr.setDate(curr.getDate() + 1);
  }

  const arrivalDayName = dayNamesIndo[arrDate.getDay()];
  const isArrivalWeekend = (arrDate.getDay() === 5 || arrDate.getDay() === 6);

  let description = '';
  if (nights === 1) {
    description = `${rateConfig.name} (${isArrivalWeekend ? 'Weekend - ' + arrivalDayName : 'Weekday - ' + arrivalDayName}): ${formatRupiah(totalPrice)}`;
  } else {
    const parts = [];
    if (weekdayNights > 0) parts.push(`${weekdayNights} malam Weekday (@${formatRupiah(rateConfig.weekday)})`);
    if (weekendNights > 0) parts.push(`${weekendNights} malam Weekend (@${formatRupiah(rateConfig.weekend)})`);
    description = `${nights} Malam: ${parts.join(' + ')}`;
  }

  return {
    roomType: rateConfig.name,
    totalPrice,
    nights,
    weekdayNights,
    weekendNights,
    rateWeekday: rateConfig.weekday,
    rateWeekend: rateConfig.weekend,
    isArrivalWeekend,
    arrivalDayName,
    description
  };
}

function updateCalculatedPrice(forceUpdate = true) {
  const roomType = document.getElementById('formRoomType')?.value || '';
  const arrivalDate = document.getElementById('formArrivalDate')?.value || '';
  const departureDate = document.getElementById('formDepartureDate')?.value || '';
  const priceInput = document.getElementById('formPrice');
  const badge = document.getElementById('priceRateBadge');

  if (!priceInput) return;

  if (!roomType || !arrivalDate) {
    if (badge) badge.innerHTML = '<span class="text-slate-400 italic">Pilih kamar dan tanggal untuk menghitung tarif otomatis</span>';
    return;
  }

  const rateInfo = getRoomRateInfo(roomType, arrivalDate, departureDate);
  if (!rateInfo) {
    if (badge) badge.innerHTML = '<span class="text-slate-400 italic">Tipe kamar tidak terdaftar dalam tabel tarif resmi</span>';
    return;
  }

  if (forceUpdate || !priceInput.value || Number(priceInput.value) === 0) {
    priceInput.value = rateInfo.totalPrice;
  }

  if (badge) {
    const currentPrice = Number(priceInput.value);
    const isStandard = currentPrice === rateInfo.totalPrice;
    badge.innerHTML = `
      <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full ${rateInfo.isArrivalWeekend ? 'bg-amber-100 text-amber-800 border border-amber-300' : 'bg-emerald-100 text-emerald-800 border border-emerald-300'} text-[10px] font-bold">
        ${rateInfo.isArrivalWeekend ? 'Weekend (Jum & Sab)' : 'Weekday (Min - Kam)'}: ${rateInfo.arrivalDayName}
      </span>
      <span class="font-medium text-slate-700">${rateInfo.description}</span>
      ${!isStandard ? `<button type="button" id="btnApplyStandardRate" class="text-blue-600 hover:text-blue-800 font-bold underline ml-1 text-[11px]">Terapkan tarif standar (${formatRupiah(rateInfo.totalPrice)})</button>` : ''}
    `;

    const btnApply = document.getElementById('btnApplyStandardRate');
    if (btnApply) {
      btnApply.addEventListener('click', () => {
        priceInput.value = rateInfo.totalPrice;
        updateCalculatedPrice(false);
      });
    }
  }
  renderPaymentSummary();
}

// Export & Print
const btnExportCsv = document.getElementById('btnExportCsv');
const btnPrintReport = document.getElementById('btnPrintReport');
const printArea = document.getElementById('printArea');
const reportRangeModal = document.getElementById('reportRangeModal');
const reportDateStart = document.getElementById('reportDateStart');
const reportDateEnd = document.getElementById('reportDateEnd');
const btnCloseReportRange = document.getElementById('btnCloseReportRange');
const btnCancelReportRange = document.getElementById('btnCancelReportRange');
const btnConfirmExportCsv = document.getElementById('btnConfirmExportCsv');
const btnConfirmPrintReport = document.getElementById('btnConfirmPrintReport');

// Live Clock Elements
const liveClock = document.getElementById('liveClock');
const liveDate = document.getElementById('liveDate');

// Auth & User Profile Elements
const loginOverlay = document.getElementById('loginOverlay');
const loginForm = document.getElementById('loginForm');
const registerForm = document.getElementById('registerForm');
const tabLoginUser = document.getElementById('tabLoginUser');
const tabLoginAdmin = document.getElementById('tabLoginAdmin');
const roleInfoBanner = document.getElementById('roleInfoBanner');
const roleInfoTitle = document.getElementById('roleInfoTitle');
const roleInfoDesc = document.getElementById('roleInfoDesc');
const loginUsernameLabel = document.getElementById('loginUsernameLabel');
const loginUsername = document.getElementById('loginUsername');
const loginPassword = document.getElementById('loginPassword');
const btnSubmitLogin = document.getElementById('btnSubmitLogin');
const btnSubmitLoginText = document.getElementById('btnSubmitLoginText');
const toggleLoginPassword = document.getElementById('toggleLoginPassword');
const userRegisterToggleContainer = document.getElementById('userRegisterToggleContainer');
const btnToggleRegister = document.getElementById('btnToggleRegister');
const quickCredentialHint = document.getElementById('quickCredentialHint');

// Header Profile Bar
const userProfileBar = document.getElementById('userProfileBar');
const userDisplayName = document.getElementById('userDisplayName');
const userRoleBadge = document.getElementById('userRoleBadge');
const userAvatar = document.getElementById('userAvatar');
const btnLogout = document.getElementById('btnLogout');
const btnOpenTracing = document.getElementById('btnOpenTracing');

// Admin Tracing Modal Elements
const adminTracingModal = document.getElementById('adminTracingModal');
const btnCloseTracingModal = document.getElementById('btnCloseTracingModal');
const tabTracingUsers = document.getElementById('tabTracingUsers');
const tabTracingLogs = document.getElementById('tabTracingLogs');
const panelTracingUsers = document.getElementById('panelTracingUsers');
const panelTracingLogs = document.getElementById('panelTracingLogs');
const usersTableBody = document.getElementById('usersTableBody');
const logsTableBody = document.getElementById('logsTableBody');
const btnRefreshLogs = document.getElementById('btnRefreshLogs');
const btnOpenAddUserForm = document.getElementById('btnOpenAddUserForm');
const addUserBox = document.getElementById('addUserBox');
const btnCancelAddUser = document.getElementById('btnCancelAddUser');
const adminUserForm = document.getElementById('adminUserForm');

// Helper: Fetch requests using the browser's HttpOnly session cookie.
async function authFetch(url, options = {}) {
  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers || {})
  };

  const res = await fetch(url, { ...options, headers });
  if (res.status === 401 && currentUser) {
    currentUser = null;
    allBookings = null;
    localStorage.removeItem('fallinda_user');
    applyUserSession();
  }
  return res;
}

// Format Currency
function formatRupiah(amount) {
  return new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0
  }).format(amount || 0);
}

// Format Phone for WhatsApp
function sanitizePhone(phone) {
  if (!phone) return '';
  let clean = phone.replace(/[^0-9]/g, '');
  if (clean.startsWith('0')) {
    clean = '62' + clean.slice(1);
  }
  return clean;
}

// Live Clock WIB
function updateClock() {
  const now = new Date();
  const optionsTime = { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: 'Asia/Jakarta' };
  const optionsDate = { weekday: 'long', year: 'numeric', month: 'short', day: 'numeric', timeZone: 'Asia/Jakarta' };

  if (liveClock) liveClock.textContent = `${now.toLocaleTimeString('id-ID', optionsTime)} WIB`;
  if (liveDate) liveDate.textContent = now.toLocaleDateString('id-ID', optionsDate);
}
setInterval(updateClock, 1000);
updateClock();

function getJakartaDate() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function updateDashboardMode() {
  const isTodayDashboard = currentDashboard === 'today';
  btnDashboardAll.setAttribute('aria-pressed', String(!isTodayDashboard));
  btnDashboardToday.setAttribute('aria-pressed', String(isTodayDashboard));
  btnDashboardAll.className = `px-4 py-2.5 text-xs font-bold rounded-xl transition ${
    isTodayDashboard
      ? 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100'
      : 'bg-blue-600 text-white shadow-sm'
  }`;
  btnDashboardToday.className = `px-4 py-2.5 text-xs font-bold rounded-xl transition ${
    isTodayDashboard
      ? 'bg-blue-600 text-white shadow-sm'
      : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100'
  }`;
  allStatsSection.classList.toggle('hidden', isTodayDashboard);
  todayStatsSection.classList.toggle('hidden', !isTodayDashboard);
  dateRangeFilters.classList.toggle('hidden', isTodayDashboard);
  bookingTableTitle.textContent = isTodayDashboard ? 'Kedatangan Hari Ini' : 'Inhouse Report Table';
  todayDashboardDate.textContent = new Date().toLocaleDateString('id-ID', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'Asia/Jakarta'
  }) + ' (WIB)';
}

function updateTodayStats(bookings) {
  const totalPax = bookings.reduce((total, booking) => total + (Number(booking.pax) || 1), 0);
  const totalPrice = bookings.reduce((total, booking) => total + (Number(booking.price) || 0), 0);
  document.getElementById('todayArrivalCount').textContent = bookings.length;
  document.getElementById('todayArrivalPax').textContent = totalPax;
  document.getElementById('todayArrivalRevenue').textContent = formatRupiah(totalPrice);
}

function updateTodayOccupancy(stats) {
  const occupancyRate = Number(stats.occupancyRate) || 0;
  document.getElementById('todayOccupancyRate').textContent = `${occupancyRate}%`;
  document.getElementById('todayOccupancyRooms').textContent =
    `${stats.inHouseCount || 0} dari ${stats.totalRoomsCapacity || 0} kamar terisi`;
  document.getElementById('todayOccupancyBar').style.width = `${occupancyRate}%`;
}

// Toast Notification
function showToast(message, type = 'success') {
  const toast = document.getElementById('toast');
  const toastMessage = document.getElementById('toastMessage');
  const toastIcon = document.getElementById('toastIcon');

  toastMessage.textContent = message;

  if (type === 'success') {
    toastIcon.className = 'text-emerald-400';
    toastIcon.innerHTML = `<i data-lucide="check-circle" class="w-5 h-5"></i>`;
  } else if (type === 'error') {
    toastIcon.className = 'text-red-400';
    toastIcon.innerHTML = `<i data-lucide="alert-circle" class="w-5 h-5"></i>`;
  } else {
    toastIcon.className = 'text-blue-400';
    toastIcon.innerHTML = `<i data-lucide="info" class="w-5 h-5"></i>`;
  }

  lucide.createIcons();

  toast.classList.remove('translate-y-24', 'opacity-0');
  toast.classList.add('translate-y-0', 'opacity-100');

  setTimeout(() => {
    toast.classList.remove('translate-y-0', 'opacity-100');
    toast.classList.add('translate-y-24', 'opacity-0');
  }, 3500);
}

// ==================== AUTH & SESSION MANAGEMENT ====================

function setLoginRoleTab(role) {
  activeLoginRole = role;
  loginForm.reset();
  registerForm.classList.add('hidden');
  loginForm.classList.remove('hidden');

  if (role === 'user') {
    tabLoginUser.className = 'py-2 text-xs font-bold rounded-lg transition text-white bg-blue-600 shadow-md';
    tabLoginAdmin.className = 'py-2 text-xs font-bold rounded-lg transition text-slate-400 hover:text-white';
    
    roleInfoBanner.className = 'p-3 mb-5 rounded-xl text-xs flex items-start gap-2.5 bg-blue-50 text-blue-800 border border-blue-200';
    roleInfoTitle.textContent = 'Akses User (Staff Front Office)';
    roleInfoDesc.textContent = 'Staff dapat melihat dan mengedit reservasi. Penghapusan data hanya dapat dilakukan admin.';
    
    loginUsernameLabel.textContent = 'Username / Nama Staff';
    loginUsername.placeholder = 'Masukkan username staf';
    btnSubmitLogin.className = 'w-full py-2.5 px-4 text-xs font-bold rounded-xl text-white bg-blue-600 hover:bg-blue-500 transition shadow-lg shadow-blue-600/30 flex items-center justify-center gap-2';
    btnSubmitLoginText.textContent = 'Masuk sebagai Staff';

    userRegisterToggleContainer.classList.add('hidden');
    quickCredentialHint.textContent = 'Akun staff dibuat dan dikelola oleh administrator.';
  } else {
    tabLoginAdmin.className = 'py-2 text-xs font-bold rounded-lg transition text-slate-950 bg-amber-400 font-black shadow-md';
    tabLoginUser.className = 'py-2 text-xs font-bold rounded-lg transition text-slate-400 hover:text-white';
    
    roleInfoBanner.className = 'p-3 mb-5 rounded-xl text-xs flex items-start gap-2.5 bg-amber-50 text-amber-900 border border-amber-200';
    roleInfoTitle.textContent = 'Akses Administrator (Full Access)';
    roleInfoDesc.textContent = 'Akses penuh reservasi, pengelolaan akun staff, dan log audit.';
    
    loginUsernameLabel.textContent = 'Username Administrator';
    loginUsername.placeholder = 'Masukkan username admin';
    loginUsername.value = '';
    loginPassword.value = '';
    btnSubmitLogin.className = 'w-full py-2.5 px-4 text-xs font-bold rounded-xl text-slate-950 bg-amber-400 hover:bg-amber-300 font-black transition shadow-lg shadow-amber-400/30 flex items-center justify-center gap-2';
    btnSubmitLoginText.textContent = 'Masuk sebagai Administrator';

    userRegisterToggleContainer.classList.add('hidden');

    quickCredentialHint.textContent = 'Gunakan kredensial administrator yang telah dikonfigurasi.';
  }
  lucide.createIcons();
}

// Toggle Register Form
btnToggleRegister.addEventListener('click', () => {
  if (registerForm.classList.contains('hidden')) {
    registerForm.classList.remove('hidden');
    loginForm.classList.add('hidden');
    btnToggleRegister.textContent = 'Sudah punya akun? Kembali ke form login';
  } else {
    registerForm.classList.add('hidden');
    loginForm.classList.remove('hidden');
    btnToggleRegister.textContent = 'Belum punya akun staff? Daftar Akun Baru';
  }
});

// Toggle Password Visibility
toggleLoginPassword.addEventListener('click', () => {
  const type = loginPassword.getAttribute('type') === 'password' ? 'text' : 'password';
  loginPassword.setAttribute('type', type);
});

// Handle Login Form Submit
loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = loginUsername.value.trim();
  const password = loginPassword.value;

  if (!username || !password) {
    showToast('Harap isi username dan password', 'error');
    return;
  }

  btnSubmitLogin.disabled = true;
  btnSubmitLogin.classList.add('opacity-70');

  try {
    const res = await fetch(`${API_BASE}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, role: activeLoginRole })
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Login gagal.');

    currentUser = data.user;
    localStorage.setItem('fallinda_user', JSON.stringify(currentUser));

    applyUserSession();
    showToast(`Selamat datang, ${currentUser.name}! (${currentUser.role === 'admin' ? 'Administrator' : 'Staff FO'})`, 'success');

    fetchBookings({ refresh: true });
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btnSubmitLogin.disabled = false;
    btnSubmitLogin.classList.remove('opacity-70');
  }
});

// Handle Register Form Submit (Self Registration for Staff)
registerForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = document.getElementById('regFullName').value.trim();
  const username = document.getElementById('regUsername').value.trim();
  const password = document.getElementById('regPassword').value;

  if (!name || !username || !password) {
    showToast('Semua kolom pendaftaran wajib diisi!', 'error');
    return;
  }

  try {
    const res = await fetch(`${API_BASE}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, username, password })
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Pendaftaran gagal.');

    currentUser = data.user;
    localStorage.setItem('fallinda_user', JSON.stringify(currentUser));

    applyUserSession();
    showToast(`Pendaftaran berhasil! Selamat datang, ${currentUser.name}.`, 'success');

    fetchBookings({ refresh: true });
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// Handle Logout
btnLogout.addEventListener('click', async () => {
  if (!confirm('Apakah Anda yakin ingin keluar dari sistem?')) return;

  try {
    await authFetch(`${API_BASE}/auth/logout`, { method: 'POST' });
  } catch (err) {
    console.warn('Logout log error:', err);
  }

  currentUser = null;
  localStorage.removeItem('fallinda_user');
  // Force overlay visible before calling applyUserSession
  loginOverlay.style.display = 'flex';
  applyUserSession();
  showToast('Anda telah berhasil keluar dari sistem.', 'info');
});

// Apply session and RBAC UI states
function applyUserSession() {
  if (!currentUser) {
    // Show login overlay (use display:flex so it's centered)
    loginOverlay.style.display = 'flex';
    userProfileBar.style.display = 'none';
    btnOpenTracing.style.display = 'none';
    setLoginRoleTab(activeLoginRole);
    return;
  }

  // Hide login overlay & show user header info
  loginOverlay.style.display = 'none';
  userProfileBar.style.display = 'flex';

  userDisplayName.textContent = currentUser.name || currentUser.username;
  userAvatar.textContent = (currentUser.name || currentUser.username).charAt(0).toUpperCase();

  if (currentUser.role === 'admin') {
    userRoleBadge.textContent = 'Admin (Full Access)';
    userRoleBadge.className = 'text-[10px] font-bold text-amber-400';
    userAvatar.className = 'w-8 h-8 rounded-lg bg-amber-500/20 text-amber-300 border border-amber-500/30 flex items-center justify-center font-bold text-xs uppercase';
    btnOpenTracing.style.display = 'inline-flex';
  } else {
    userRoleBadge.textContent = 'Staff User (View & Edit)';
    userRoleBadge.className = 'text-[10px] font-semibold text-blue-400';
    userAvatar.className = 'w-8 h-8 rounded-lg bg-blue-500/20 text-blue-300 border border-blue-500/30 flex items-center justify-center font-bold text-xs uppercase';
    btnOpenTracing.style.display = 'none';
  }

  // Refresh table to reflect action permissions (delete visibility)
  renderBookingsTable();
  lucide.createIcons();
}

// Tab Listeners on Login
tabLoginUser.addEventListener('click', () => setLoginRoleTab('user'));
tabLoginAdmin.addEventListener('click', () => setLoginRoleTab('admin'));

// ==================== ADMIN TRACING & USER MANAGEMENT ====================

// Open Tracing Modal
btnOpenTracing.addEventListener('click', () => {
  if (!currentUser || currentUser.role !== 'admin') {
    showToast('Akses ditolak: Hanya Admin yang dapat membuka panel tracing.', 'error');
    return;
  }
  adminTracingModal.classList.remove('hidden');
  loadAdminUsers();
  loadAdminLogs();
  lucide.createIcons();
});

// Close Tracing Modal
btnCloseTracingModal.addEventListener('click', () => {
  adminTracingModal.classList.add('hidden');
  addUserBox.classList.add('hidden');
});

// Tracing Tabs Switcher
tabTracingUsers.addEventListener('click', () => {
  tabTracingUsers.className = 'px-4 py-2.5 text-xs font-bold border-b-2 border-amber-600 text-amber-600 transition flex items-center gap-2';
  tabTracingLogs.className = 'px-4 py-2.5 text-xs font-semibold border-b-2 border-transparent text-slate-500 hover:text-slate-800 transition flex items-center gap-2';
  panelTracingUsers.classList.remove('hidden');
  panelTracingLogs.classList.add('hidden');
});

tabTracingLogs.addEventListener('click', () => {
  tabTracingLogs.className = 'px-4 py-2.5 text-xs font-bold border-b-2 border-amber-600 text-amber-600 transition flex items-center gap-2';
  tabTracingUsers.className = 'px-4 py-2.5 text-xs font-semibold border-b-2 border-transparent text-slate-500 hover:text-slate-800 transition flex items-center gap-2';
  panelTracingLogs.classList.remove('hidden');
  panelTracingUsers.classList.add('hidden');
  loadAdminLogs();
});

// Toggle Add User Box inside Admin Modal
btnOpenAddUserForm.addEventListener('click', () => {
  addUserBox.classList.toggle('hidden');
  adminUserForm.reset();
});

btnCancelAddUser.addEventListener('click', () => {
  addUserBox.classList.add('hidden');
});

// Refresh Logs Button
btnRefreshLogs.addEventListener('click', () => {
  loadAdminLogs();
  showToast('Log aktivitas berhasil diperbarui', 'info');
});

// Load staff accounts for admin management without exposing password hashes.
async function loadAdminUsers() {
  try {
    const res = await authFetch(`${API_BASE}/admin/users`);
    if (!res.ok) throw new Error('Gagal mengambil daftar user');
    const users = await res.json();

    if (!users || users.length === 0) {
      usersTableBody.innerHTML = `<tr><td colspan="6" class="text-center py-6 text-slate-400">Belum ada data user</td></tr>`;
      return;
    }

    usersTableBody.innerHTML = users.map((u, i) => {
      const isMainAdmin = u.role === 'admin';
      const roleBadge = u.role === 'admin' 
        ? `<span class="bg-amber-100 text-amber-800 font-bold px-2 py-0.5 rounded-full text-[10px] border border-amber-200">Admin</span>`
        : `<span class="bg-blue-100 text-blue-800 font-bold px-2 py-0.5 rounded-full text-[10px] border border-blue-200">User (Staff)</span>`;

      const lastLoginFormatted = u.lastLogin 
        ? new Date(u.lastLogin).toLocaleString('id-ID', { dateStyle: 'short', timeStyle: 'short' }) + ' WIB'
        : '<span class="italic text-slate-400">Belum login</span>';

      return `
        <tr class="hover:bg-slate-50 transition border-b border-slate-100">
          <td class="py-3 px-4 font-semibold text-slate-900">${u.name}</td>
          <td class="py-3 px-4 font-mono text-slate-700">${u.username}</td>
          
          <td class="py-3 px-4">
            <span class="text-slate-500 italic">Tidak ditampilkan</span>
          </td>

          <td class="py-3 px-4">${roleBadge}</td>
          <td class="py-3 px-4 text-slate-500 text-[11px]">${lastLoginFormatted}</td>

          <td class="py-3 px-4 text-center">
            ${isMainAdmin ? `
              <span class="text-[10px] text-slate-400 italic">Sistem Utama</span>
            ` : `
              <button onclick="handleDeleteUser('${u.id}', '${u.name}')" title="Hapus Akun User" class="p-1 rounded text-slate-400 hover:text-red-600 hover:bg-red-50 transition">
                <i data-lucide="trash-2" class="w-4 h-4"></i>
              </button>
            `}
          </td>
        </tr>
      `;
    }).join('');

    lucide.createIcons();
  } catch (err) {
    usersTableBody.innerHTML = `<tr><td colspan="6" class="text-center py-6 text-red-500">${err.message}</td></tr>`;
  }
}

// Admin Create/Update User
adminUserForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = document.getElementById('adminUserFullName').value.trim();
  const username = document.getElementById('adminUserUsername').value.trim();
  const password = document.getElementById('adminUserPassword').value.trim();

  try {
    const res = await authFetch(`${API_BASE}/admin/users`, {
      method: 'POST',
      body: JSON.stringify({ name, username, password, role: 'user' })
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Gagal menyimpan akun user');

    showToast(data.message || 'Akun staff berhasil disimpan!');
    adminUserForm.reset();
    addUserBox.classList.add('hidden');
    loadAdminUsers();
    loadAdminLogs();
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// Admin Delete User
window.handleDeleteUser = async function(id, name) {
  if (!confirm(`Yakin ingin menghapus akun staff "${name}"?`)) return;

  try {
    const res = await authFetch(`${API_BASE}/admin/users/${id}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Gagal menghapus user');

    showToast(data.message);
    loadAdminUsers();
    loadAdminLogs();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

// Load Audit Activity Logs for Admin Tracing
async function loadAdminLogs() {
  try {
    const res = await authFetch(`${API_BASE}/admin/logs`);
    if (!res.ok) throw new Error('Gagal memuat log audit');
    const logs = await res.json();

    if (!logs || logs.length === 0) {
      logsTableBody.innerHTML = `<tr><td colspan="5" class="text-center py-6 text-slate-400">Belum ada jejak audit aktivitas</td></tr>`;
      return;
    }

    logsTableBody.innerHTML = logs.map(l => {
      const timeStr = new Date(l.timestamp).toLocaleString('id-ID', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
      }) + ' WIB';

      let actionBadge = `<span class="bg-slate-100 text-slate-700 font-mono font-bold text-[10px] px-2 py-0.5 rounded border border-slate-200">${l.action}</span>`;
      if (l.action === 'LOGIN') {
        actionBadge = `<span class="bg-emerald-100 text-emerald-800 font-bold text-[10px] px-2 py-0.5 rounded-full border border-emerald-200">LOGIN</span>`;
      } else if (l.action === 'LOGOUT') {
        actionBadge = `<span class="bg-slate-100 text-slate-700 font-bold text-[10px] px-2 py-0.5 rounded-full border border-slate-300">LOGOUT</span>`;
      } else if (l.action === 'CREATE_BOOKING') {
        actionBadge = `<span class="bg-blue-100 text-blue-800 font-bold text-[10px] px-2 py-0.5 rounded-full border border-blue-200">+ CHECK-IN</span>`;
      } else if (l.action === 'EDIT_BOOKING') {
        actionBadge = `<span class="bg-amber-100 text-amber-800 font-bold text-[10px] px-2 py-0.5 rounded-full border border-amber-200">EDIT</span>`;
      } else if (l.action === 'CHECKOUT') {
        actionBadge = `<span class="bg-purple-100 text-purple-800 font-bold text-[10px] px-2 py-0.5 rounded-full border border-purple-200">CHECKOUT</span>`;
      } else if (l.action === 'DELETE_BOOKING' || l.action === 'USER_DELETE') {
        actionBadge = `<span class="bg-red-100 text-red-800 font-bold text-[10px] px-2 py-0.5 rounded-full border border-red-200">DELETE</span>`;
      }

      return `
        <tr class="hover:bg-slate-50 transition border-b border-slate-100">
          <td class="py-2.5 px-4 text-slate-500 whitespace-nowrap font-mono text-[11px]">${timeStr}</td>
          <td class="py-2.5 px-4 font-semibold text-slate-800 whitespace-nowrap">${l.name} <span class="text-slate-400 font-normal">(@${l.username})</span></td>
          <td class="py-2.5 px-4 uppercase text-[10px] font-bold ${l.role === 'admin' ? 'text-amber-600' : 'text-blue-600'}">${l.role}</td>
          <td class="py-2.5 px-4">${actionBadge}</td>
          <td class="py-2.5 px-4 text-slate-600 text-[11px]">${l.details}</td>
        </tr>
      `;
    }).join('');

    lucide.createIcons();
  } catch (err) {
    logsTableBody.innerHTML = `<tr><td colspan="5" class="text-center py-6 text-red-500">${err.message}</td></tr>`;
  }
}

// ==================== BOOKINGS & STATS LOGIC ====================

function fetchStats() {
  const bookings = allBookings || [];
  const inHouseBookings = bookings.filter(booking => booking.foStatus === 'In-House');
  const inHouseCount = inHouseBookings.length;
  const totalRoomsCapacity = 20;
  const occupancyRate = Math.min(100, Math.round((inHouseCount / totalRoomsCapacity) * 100));
  const totalRevenue = bookings.reduce((total, booking) =>
    booking.foStatus !== 'Cancelled' ? total + (Number(booking.price) || 0) : total, 0);
  const today = getJakartaDate();

  currentStats = {
    totalBookings: bookings.length,
    inHouseCount,
    totalInHouseGuests: inHouseBookings.reduce((total, booking) => total + (Number(booking.pax) || 1), 0),
    totalRoomsCapacity,
    occupancyRate,
    arrivalsToday: bookings.filter(booking => booking.arrivalDate === today).length,
    departuresToday: bookings.filter(booking => booking.departureDate === today).length,
    totalRevenueFormatted: formatRupiah(totalRevenue),
  };

  document.getElementById('statInHouseGuests').textContent = currentStats.totalInHouseGuests;
  document.getElementById('statInHouseRooms').textContent = `${inHouseCount} Kamar Terisi`;
  document.getElementById('statOccupancyRate').textContent = `${occupancyRate}%`;
  document.getElementById('statOccupancyBar').style.width = `${occupancyRate}%`;
  document.getElementById('statArrivalsToday').textContent = currentStats.arrivalsToday;
  document.getElementById('statDeparturesToday').textContent = currentStats.departuresToday;
  document.getElementById('statTotalRevenue').textContent = currentStats.totalRevenueFormatted;
  document.getElementById('statTotalTransactions').textContent = `${bookings.length} Transaksi`;
  updateTodayOccupancy(currentStats);
}

function showBookingsLoadError(message, retryAfter = 0) {
  if (bookingsRetryTimer) clearInterval(bookingsRetryTimer);
  const row = document.createElement('tr');
  const cell = document.createElement('td');
  cell.colSpan = 13;
  cell.className = 'py-8 text-center text-red-500';

  const messageElement = document.createElement('p');
  messageElement.textContent = `Gagal mengambil data: ${message}`;
  cell.append(messageElement);

  const retryButton = document.createElement('button');
  retryButton.type = 'button';
  retryButton.className = 'mt-3 rounded-lg bg-blue-600 px-4 py-2 text-xs font-bold text-white disabled:cursor-not-allowed disabled:opacity-50';
  retryButton.disabled = retryAfter > 0;
  retryButton.textContent = retryAfter > 0 ? `Coba lagi (${retryAfter} detik)` : 'Coba lagi';
  retryButton.addEventListener('click', () => fetchBookings({ refresh: true }));
  cell.append(retryButton);
  row.append(cell);
  bookingsTableBody.replaceChildren(row);

  if (retryAfter > 0) {
    let remaining = retryAfter;
    bookingsRetryTimer = setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        clearInterval(bookingsRetryTimer);
        bookingsRetryTimer = null;
        retryButton.disabled = false;
        retryButton.textContent = 'Coba lagi';
        return;
      }
      retryButton.textContent = `Coba lagi (${remaining} detik)`;
    }, 1000);
  }
}

// Load the full list once; search and filters run locally to avoid SheetDB request bursts.
async function fetchBookings({ refresh = false } = {}) {
  try {
    if (!refresh && allBookings === null && Date.now() < bookingsRetryAt) {
      showBookingsLoadError(lastBookingsLoadError, Math.ceil((bookingsRetryAt - Date.now()) / 1000));
      return false;
    }

    if (refresh || allBookings === null) {
      if (!bookingsLoadPromise) {
        bookingsLoadPromise = (async () => {
          const res = await authFetch(`${API_BASE}/bookings`);
          const result = await res.json().catch(() => ({}));
          if (!res.ok) {
            const error = new Error(result.error || 'Gagal memuat data reservasi');
            error.retryAfter = Number.parseInt(res.headers.get('Retry-After') || '0', 10) || 0;
            throw error;
          }
          if (!Array.isArray(result)) throw new Error('Format data reservasi dari server tidak valid.');
          allBookings = result;
          lastBookingsLoadError = '';
          bookingsRetryAt = 0;
          fetchStats();
        })().finally(() => {
          bookingsLoadPromise = null;
        });
      }
      await bookingsLoadPromise;
    }

    const query = searchInput.value.trim().toLowerCase();
    const today = getJakartaDate();
    const dateStart = currentDashboard === 'today' ? today : filterDateStart.value;
    const dateEnd = currentDashboard === 'today' ? today : filterDateEnd.value;
    currentBookings = allBookings.filter(booking => {
      const matchesSearch = !query || [
        booking.guestName, booking.roomNo, booking.phone, booking.email, booking.idNumber,
      ].some(value => String(value || '').toLowerCase().includes(query));
      return matchesSearch &&
        (filterStatus.value === 'all' || booking.foStatus === filterStatus.value) &&
        (filterRoomType.value === 'all' || booking.roomType === filterRoomType.value) &&
        (filterPayment.value === 'all' || booking.payment === filterPayment.value) &&
        (!dateStart || (booking.arrivalDate && booking.arrivalDate >= dateStart)) &&
        (!dateEnd || (booking.arrivalDate && booking.arrivalDate <= dateEnd));
    }).sort((a, b) => new Date(b.arrivalDate || 0) - new Date(a.arrivalDate || 0));

    const filteredRevenue = currentBookings.reduce((total, booking) =>
      booking.foStatus !== 'Cancelled' ? total + (Number(booking.price) || 0) : total, 0);
    document.getElementById('statTotalRevenue').textContent = formatRupiah(filteredRevenue);
    document.getElementById('statTotalTransactions').textContent = `${currentBookings.length} Transaksi`;
    if (currentDashboard === 'today') updateTodayStats(currentBookings);
    if (bookingsRetryTimer) {
      clearInterval(bookingsRetryTimer);
      bookingsRetryTimer = null;
    }
    renderBookingsTable();
    return true;
  } catch (err) {
    lastBookingsLoadError = err.message;
    bookingsRetryAt = err.retryAfter > 0 ? Date.now() + err.retryAfter * 1000 : 0;
    showBookingsLoadError(err.message, err.retryAfter);
    return false;
  }
}

// Render Bookings Table (Enforces RBAC: User can view & edit, only Admin can delete)
function renderBookingsTable() {
  recordBadge.textContent = `${currentBookings.length} Data`;

  if (currentBookings.length === 0) {
    bookingsTableBody.innerHTML = `
      <tr>
        <td colspan="13" class="py-12 text-center text-slate-400">
          <div class="flex flex-col items-center justify-center gap-1.5">
            <i data-lucide="inbox" class="w-8 h-8 text-slate-300"></i>
            <span class="font-medium text-slate-500">Tidak ada data reservasi ditemukan.</span>
            <span class="text-[11px] text-slate-400">Silakan sesuaikan filter atau tambahkan check-in baru.</span>
          </div>
        </td>
      </tr>
    `;
    lucide.createIcons();
    return;
  }

  const isAdmin = currentUser && currentUser.role === 'admin';

  const rowsHtml = currentBookings.map((b, index) => {
    // Status Badge
    let statusBadge = '';
    if (b.foStatus === 'In-House') {
      statusBadge = `<span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-300"><span class="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>In-House</span>`;
    } else if (b.foStatus === 'Confirmed') {
      statusBadge = `<span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-bold bg-blue-100 text-blue-800 border border-blue-300">Confirmed</span>`;
    } else if (b.foStatus === 'Checked Out') {
      statusBadge = `<span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-bold bg-slate-100 text-slate-600 border border-slate-300">Checked Out</span>`;
    } else {
      statusBadge = `<span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-bold bg-red-100 text-red-700 border border-red-300">${b.foStatus || '-'}</span>`;
    }

    // Payment Tag
    let paymentTag = '';
    if (b.payment === 'Cash') {
      paymentTag = `<span class="px-2 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">Cash</span>`;
    } else if (b.payment === 'Qris') {
      paymentTag = `<span class="px-2 py-0.5 rounded text-[10px] font-semibold bg-purple-50 text-purple-700 border border-purple-200">QRIS</span>`;
    } else if (b.payment === 'Transfer') {
      paymentTag = `<span class="px-2 py-0.5 rounded text-[10px] font-semibold bg-blue-50 text-blue-700 border border-blue-200">Transfer</span>`;
    } else {
      paymentTag = `<span class="px-2 py-0.5 rounded text-[10px] font-semibold bg-slate-100 text-slate-700">${b.payment || '-'}</span>`;
    }

    // WhatsApp Direct Link
    const waPhone = sanitizePhone(b.phone);
    const waLink = waPhone ? `
      <a href="https://wa.me/${waPhone}" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1 text-emerald-600 hover:text-emerald-700 font-medium text-xs hover:underline" title="Chat WhatsApp Tamu">
        <i data-lucide="message-circle" class="w-3.5 h-3.5 text-emerald-500"></i>
        <span>${b.phone}</span>
      </a>
    ` : `<span class="text-slate-400 italic text-[11px]">-</span>`;

    return `
      <tr class="hover:bg-slate-50/80 transition duration-150 border-b border-slate-100 text-slate-700">
        <!-- No -->
        <td class="py-3.5 px-4 text-center font-mono text-slate-400">
          ${index + 1}
        </td>

        <!-- Room No -->
        <td class="py-3.5 px-4 whitespace-nowrap">
          <span class="inline-flex items-center justify-center font-extrabold text-sm text-slate-900 bg-slate-100 border border-slate-200 rounded-lg px-2.5 py-1">
            ${b.roomNo || '-'}
          </span>
        </td>

        <!-- Room Type -->
        <td class="py-3.5 px-4 font-semibold text-slate-700 whitespace-nowrap">
          ${b.roomType || '-'}
        </td>

        <!-- Status -->
        <td class="py-3.5 px-4 whitespace-nowrap">
          ${statusBadge}
        </td>

        <!-- Arrival (Date only, time removed) -->
        <td class="py-3.5 px-4 text-slate-600 whitespace-nowrap">
          <div class="font-medium text-slate-800">${b.arrivalDate || '-'}</div>
        </td>

        <!-- Departure (Date only, time removed) -->
        <td class="py-3.5 px-4 text-slate-600 whitespace-nowrap">
          <div class="font-medium text-slate-800">${b.departureDate || '-'}</div>
        </td>

        <!-- Guest Name & ID -->
        <td class="py-3.5 px-4">
          <div class="font-bold text-slate-900 capitalize text-sm">${b.guestName || '-'}</div>
          <div class="text-[11px] text-slate-400 flex items-center gap-1.5">
            ${b.idType ? `<span class="uppercase font-semibold">${b.idType}:</span>` : ''}
            <span>${b.idNumber || ''}</span>
          </div>
        </td>

        <!-- Pax -->
        <td class="py-3.5 px-3 text-center">
          <span class="inline-flex items-center justify-center w-6 h-6 rounded-full bg-slate-100 text-slate-700 font-bold text-[11px]">
            ${b.pax || 1}
          </span>
        </td>

        <!-- Price -->
        <td class="py-3.5 px-4 text-right font-bold text-slate-900 whitespace-nowrap">
          ${formatRupiah(b.price)}
        </td>

        <!-- Payment -->
        <td class="py-3.5 px-4 whitespace-nowrap">
          ${paymentTag}
          <div class="mt-1 text-[10px] font-semibold ${b.balanceDue > 0 ? 'text-rose-600' : 'text-emerald-700'}">${b.paymentStatus || 'Belum Dibayar'}</div>
          <div class="text-[10px] text-slate-500">DP ${formatRupiah(b.dpAmount)} · Check-in ${formatRupiah(b.checkinPaid)}</div>
          <div class="text-[10px] text-slate-500">Sisa ${formatRupiah(b.balanceDue)}</div>
        </td>

        <!-- Contact / WA -->
        <td class="py-3.5 px-4 whitespace-nowrap">
          ${waLink}
        </td>

        <!-- Remark -->
        <td class="py-3.5 px-4 max-w-[180px]">
          <p class="truncate text-slate-500 text-[11px]" title="${b.remark || ''}">
            ${b.remark || '<span class="italic text-slate-300">-</span>'}
          </p>
        </td>

        <!-- Actions (Edit available to User & Admin; Delete available ONLY to Admin) -->
        <td class="py-3.5 px-4 text-center whitespace-nowrap">
          <div class="flex items-center justify-center gap-1.5">
            
            ${b.foStatus === 'In-House' ? `
              <button onclick="handleQuickCheckOut('${b.id}')" title="Check-Out Tamu" class="p-1.5 rounded-lg text-slate-600 hover:text-purple-600 hover:bg-purple-50 transition">
                <i data-lucide="log-out" class="w-4 h-4"></i>
              </button>
            ` : ''}

            <button onclick="openEditModal('${b.id}')" title="Edit Data Reservasi" class="p-1.5 rounded-lg text-slate-600 hover:text-blue-600 hover:bg-blue-50 transition">
              <i data-lucide="edit-3" class="w-4 h-4"></i>
            </button>

            ${isAdmin ? `
              <button onclick="handleDelete('${b.id}')" title="Hapus Data (Khusus Admin)" class="p-1.5 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 transition">
                <i data-lucide="trash-2" class="w-4 h-4"></i>
              </button>
            ` : `
              <span title="User tidak memiliki izin menghapus data (Khusus Admin)" class="p-1.5 text-slate-300 cursor-not-allowed">
                <i data-lucide="lock" class="w-3.5 h-3.5 opacity-40"></i>
              </span>
            `}

          </div>
        </td>
      </tr>
    `;
  }).join('');

  bookingsTableBody.innerHTML = rowsHtml;
  requestAnimationFrame(updateTableScrollDock);
  lucide.createIcons();
}

// Modal Handlers
function openAddModal() {
  bookingForm.reset();
  formDpAmount.value = '0';
  formCheckinPaid.value = '0';
  btnViewDpProof.classList.add('hidden');
  btnViewDpProof.dataset.proofId = '';
  setFormPayment('Cash');
  bookingIdInput.value = '';
  editingSheetTimestamp = '';
  modalTitle.textContent = 'Check-In / Reservasi Baru';
  populateRoomOptions();
  
  const today = new Date().toISOString().split('T')[0];
  const tomorrow = new Date(Date.now() + 86400000).toISOString().split('T')[0];
  document.getElementById('formArrivalDate').value = today;
  document.getElementById('formDepartureDate').value = tomorrow;
  document.getElementById('formFoStatus').value = 'In-House';

  updateCalculatedPrice(true);
  renderPaymentSummary();
  bookingModal.classList.remove('hidden');
}

function setFormPayment(payment) {
  const legacyOptions = document.querySelectorAll('#formPayment option[data-legacy-payment="true"]');
  legacyOptions.forEach(option => option.remove());

  const hasOption = Array.from(formPayment.options).some(option => option.value === payment);
  if (payment && !hasOption) {
    const option = document.createElement('option');
    option.value = payment;
    option.textContent = `${payment} (data lama)`;
    option.dataset.legacyPayment = 'true';
    formPayment.append(option);
  }
  formPayment.value = payment || 'Cash';
}

function renderPaymentSummary() {
  const total = Number(document.getElementById('formPrice').value) || 0;
  const dp = Number(formDpAmount.value) || 0;
  const paidAtCheckin = Number(formCheckinPaid.value) || 0;
  const balance = Math.max(0, total - dp - paidAtCheckin);
  const status = total <= 0
    ? 'Belum Dibayar'
    : balance === 0
      ? 'Lunas'
      : dp > 0
        ? 'DP Dibayar'
        : paidAtCheckin > 0
          ? 'Dibayar Sebagian'
          : 'Belum Dibayar';
  document.getElementById('paymentStatusSummary').textContent = status;
  document.getElementById('paymentBalanceSummary').textContent = formatRupiah(balance);
}

function readPaymentProof(file) {
  return new Promise((resolve, reject) => {
    const allowedTypes = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
    if (!allowedTypes.includes(file.type)) {
      reject(new Error('Bukti pembayaran harus berupa JPG, PNG, WEBP, atau PDF.'));
      return;
    }
    if (file.size > 2.8 * 1024 * 1024) {
      reject(new Error('Ukuran bukti pembayaran maksimal 2,8 MB.'));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('File bukti pembayaran gagal dibaca.'));
    reader.readAsDataURL(file);
  });
}

window.openPaymentProof = async function(proofId) {
  const proofWindow = window.open('about:blank', '_blank');
  try {
    const res = await authFetch(`${API_BASE}/payment-proofs/${encodeURIComponent(proofId)}`);
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      throw new Error(error.error || 'Bukti pembayaran tidak dapat dibuka.');
    }
    const proofUrl = URL.createObjectURL(await res.blob());
    if (proofWindow) {
      proofWindow.location = proofUrl;
      setTimeout(() => URL.revokeObjectURL(proofUrl), 60000);
    } else {
      URL.revokeObjectURL(proofUrl);
      throw new Error('Izinkan pop-up untuk melihat bukti pembayaran.');
    }
  } catch (err) {
    if (proofWindow) proofWindow.close();
    showToast(err.message, 'error');
  }
};

window.openEditModal = async function(id) {
  try {
    let b = currentBookings.find(booking => booking.id === id);
    if (!b) {
      const res = await authFetch(`${API_BASE}/bookings/${id}`);
      const error = res.ok ? null : await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(error.error || 'Data reservasi tidak dapat dimuat');
      b = await res.json();
    }

    bookingIdInput.value = b.id;
    editingSheetTimestamp = b._sheetTimestamp || '';
    modalTitle.textContent = `Edit Reservasi: ${b.guestName} (${b.roomNo})`;

    populateRoomOptions(b.roomNo || '', b.roomType || '', b.id);
    document.getElementById('formGuestName').value = b.guestName || '';
    document.getElementById('formPax').value = b.pax || 1;
    document.getElementById('formArrivalDate').value = b.arrivalDate || '';
    document.getElementById('formArrivalTime').value = b.arrivalTime || '14:00';
    document.getElementById('formDepartureDate').value = b.departureDate || '';
    document.getElementById('formDepartureTime').value = b.departureTime || '12:00';
    document.getElementById('formFoStatus').value = b.foStatus || 'In-House';
    document.getElementById('formPrice').value = b.price || 0;
    updateCalculatedPrice(false);
    setFormPayment(b.payment || 'Cash');
    document.getElementById('formPhone').value = b.phone || '';
    document.getElementById('formEmail').value = b.email || '';
    document.getElementById('formIdType').value = b.idType || 'KTP';
    document.getElementById('formIdNumber').value = b.idNumber || '';
    document.getElementById('formAddress').value = b.address || '';
    document.getElementById('formRemark').value = b.remark || '';
    formDpAmount.value = Number(b.dpAmount) || 0;
    formDpMethod.value = b.dpMethod || '';
    formCheckinPaid.value = Number(b.checkinPaid) || 0;
    formDpProof.value = '';
    btnViewDpProof.dataset.proofId = b.dpProofId || '';
    btnViewDpProof.classList.toggle('hidden', !b.dpProofId);
    renderPaymentSummary();

    bookingModal.classList.remove('hidden');
  } catch (err) {
    showToast(err.message, 'error');
  }
};

function closeModal() {
  bookingModal.classList.add('hidden');
}

// Form Submit: Save or Update Booking (Available for both User & Admin)
bookingForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const saveButton = document.getElementById('btnSaveBooking');
  if (saveButton.disabled) return;
  saveButton.disabled = true;

  const id = bookingIdInput.value;
  const payload = {
    _sheetTimestamp: editingSheetTimestamp,
    roomNo: document.getElementById('formRoomNo').value,
    roomType: document.getElementById('formRoomType').value,
    guestName: document.getElementById('formGuestName').value,
    pax: document.getElementById('formPax').value,
    arrivalDate: document.getElementById('formArrivalDate').value,
    arrivalTime: document.getElementById('formArrivalTime').value,
    departureDate: document.getElementById('formDepartureDate').value,
    departureTime: document.getElementById('formDepartureTime').value,
    foStatus: document.getElementById('formFoStatus').value,
    price: document.getElementById('formPrice').value,
    payment: document.getElementById('formPayment').value,
    dpAmount: formDpAmount.value,
    dpMethod: formDpMethod.value.trim(),
    checkinPaid: formCheckinPaid.value,
    phone: document.getElementById('formPhone').value,
    email: document.getElementById('formEmail').value,
    idType: document.getElementById('formIdType').value,
    idNumber: document.getElementById('formIdNumber').value,
    address: document.getElementById('formAddress').value,
    remark: document.getElementById('formRemark').value
  };

  try {
    const proofFile = formDpProof.files[0];
    if (proofFile) payload.dpProofUpload = await readPaymentProof(proofFile);
    let res;
    if (id) {
      // Update
      res = await authFetch(`${API_BASE}/bookings/${id}`, {
        method: 'PUT',
        body: JSON.stringify(payload)
      });
    } else {
      // Create
      res = await authFetch(`${API_BASE}/bookings`, {
        method: 'POST',
        body: JSON.stringify(payload)
      });
    }

    const resData = await res.json();
    if (!res.ok) throw new Error(resData.error || 'Terjadi kesalahan penyimpanan');

    closeModal();
    if (id) {
      const bookingIndex = allBookings.findIndex(booking => booking.id === id);
      if (bookingIndex !== -1) allBookings[bookingIndex] = resData.booking;
      fetchStats();
      fetchBookings();
    } else {
      const refreshed = await fetchBookings({ refresh: true });
      if (!refreshed) {
        showToast('Data tersimpan, tetapi daftar belum dapat dimuat. Tekan "Coba lagi" setelah pembatasan SheetDB berakhir.', 'error');
        return;
      }
    }
    showToast(resData.warning || (id ? 'Data reservasi berhasil diperbarui!' : 'Check-in baru berhasil ditambahkan!'));
  } catch (err) {
    showToast(err.message || 'Gagal menyimpan data', 'error');
  } finally {
    saveButton.disabled = false;
  }
});

roomSelection.addEventListener('change', syncRoomFieldsFromSelection);

// Quick Check-out handler (User & Admin)
window.handleQuickCheckOut = async function(id) {
  const b = currentBookings.find(item => item.id === id);
  const confirmMsg = `Konfirmasi Check-Out untuk tamu ${b ? b.guestName : ''} (Kamar ${b ? b.roomNo : ''})?`;
  
  if (!confirm(confirmMsg)) return;

  try {
    const res = await authFetch(`${API_BASE}/bookings/${id}/checkout`, {
      method: 'POST',
      body: JSON.stringify({ _sheetTimestamp: b?._sheetTimestamp, booking: b })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Gagal melakukan check-out');

    const bookingIndex = allBookings?.findIndex(booking => booking.id === id) ?? -1;
    if (bookingIndex !== -1) allBookings[bookingIndex] = data.booking;
    fetchStats();
    fetchBookings();
    showToast(data.warning || 'Tamu berhasil di-check-out');
  } catch (err) {
    showToast(err.message, 'error');
  }
};

// Delete handler: ONLY ADMIN CAN DELETE! USER CANNOT!
window.handleDelete = async function(id) {
  if (!currentUser || currentUser.role !== 'admin') {
    showToast('Akses Ditolak: User biasa tidak diizinkan menghapus data.', 'error');
    return;
  }

  if (!confirm('Yakin ingin menghapus data reservasi ini? Tindakan ini akan dicatat ke log audit.')) return;

  try {
    const booking = allBookings.find(item => item.id === id);
    const res = await authFetch(`${API_BASE}/bookings/${id}`, {
      method: 'DELETE',
      body: JSON.stringify({ _sheetTimestamp: booking?._sheetTimestamp, booking })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Gagal menghapus');

    allBookings = allBookings.filter(booking => booking.id !== id);
    fetchStats();
    fetchBookings();
    showToast('Data reservasi berhasil dihapus');
  } catch (err) {
    showToast(err.message, 'error');
  }
};

function openReportRangeModal() {
  const today = getJakartaDate();
  reportDateStart.value = currentDashboard === 'today' ? today : filterDateStart.value;
  reportDateEnd.value = currentDashboard === 'today' ? today : filterDateEnd.value;
  reportRangeModal.classList.remove('hidden');
  lucide.createIcons();
}

function closeReportRangeModal() {
  reportRangeModal.classList.add('hidden');
}

function getReportDateRange() {
  const dateStart = reportDateStart.value;
  const dateEnd = reportDateEnd.value;
  if (dateStart && dateEnd && dateStart > dateEnd) {
    showToast('Tanggal awal tidak boleh melewati tanggal akhir.', 'error');
    return null;
  }
  return { dateStart, dateEnd };
}

// Export CSV
btnExportCsv.addEventListener('click', openReportRangeModal);
btnConfirmExportCsv.addEventListener('click', () => {
  const range = getReportDateRange();
  if (!range) return;

  const params = new URLSearchParams();
  if (range.dateStart) params.set('dateStart', range.dateStart);
  if (range.dateEnd) params.set('dateEnd', range.dateEnd);
  authFetch(`${API_BASE}/export/csv?${params.toString()}`)
    .then(async res => {
      if (!res.ok) {
        const error = await res.json().catch(() => ({}));
        throw new Error(error.error || 'Gagal mengunduh laporan CSV.');
      }
      const blobUrl = URL.createObjectURL(await res.blob());
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = `Inhouse_Report_Fallinda_${range.dateStart || 'awal'}_${range.dateEnd || 'akhir'}.csv`;
      link.click();
      URL.revokeObjectURL(blobUrl);
      closeReportRangeModal();
    })
    .catch(err => showToast(err.message, 'error'));
});

async function printReport(bookings, range) {
  const now = new Date();
  const dateStr = now.toLocaleDateString('id-ID', { year: 'numeric', month: '2-digit', day: '2-digit' });
  const timeStr = `${now.getHours().toString().padStart(2, '0')}.${now.getMinutes().toString().padStart(2, '0')} WIB`;

  let tableRows = bookings.map((b, i) => `
    <tr>
      <td style="border:1px solid #ccc; padding:6px; text-align:center;">${i + 1}</td>
      <td style="border:1px solid #ccc; padding:6px; font-weight:bold;">${b.roomNo}</td>
      <td style="border:1px solid #ccc; padding:6px;">${b.roomType}</td>
      <td style="border:1px solid #ccc; padding:6px;">${b.arrivalDate || '-'}</td>
      <td style="border:1px solid #ccc; padding:6px;">${b.departureDate || '-'}</td>
      <td style="border:1px solid #ccc; padding:6px; font-weight:bold;">${b.guestName}</td>
      <td style="border:1px solid #ccc; padding:6px; text-align:center;">${b.pax}</td>
      <td style="border:1px solid #ccc; padding:6px; text-align:right;">${formatRupiah(b.price)}</td>
      <td style="border:1px solid #ccc; padding:6px;">${b.payment}</td>
      <td style="border:1px solid #ccc; padding:6px;">${b.phone || '-'}</td>
      <td style="border:1px solid #ccc; padding:6px;">${b.remark || '-'}</td>
    </tr>
  `).join('');

  printArea.innerHTML = `
    <div style="font-family: Arial, sans-serif; padding: 20px; color: #111;">
      <div style="border-bottom: 2px solid #333; padding-bottom: 8px; margin-bottom: 12px;">
        <h2 style="margin: 0; font-size: 18px; font-weight: bold; letter-spacing: 1px;">FALLINDA HOTEL</h2>
        <h3 style="margin: 3px 0 0; font-size: 14px; font-weight: normal; color: #444;">INHOUSE REPORTED</h3>
        <div style="margin-top: 6px; font-size: 11px; color: #666;">
          <span><strong>Date:</strong> ${dateStr}</span> &nbsp;|&nbsp; 
          <span><strong>Time:</strong> ${timeStr}</span> &nbsp;|&nbsp; 
          <span><strong>Periode Arrival:</strong> ${range.dateStart || 'Awal Data'} - ${range.dateEnd || 'Akhir Data'}</span> &nbsp;|&nbsp;
          <span><strong>Dicetak Oleh:</strong> ${currentUser ? currentUser.name : 'Front Office'} (${currentUser ? currentUser.role : 'Staff'})</span> &nbsp;|&nbsp;
          <span><strong>Total Reservasi:</strong> ${bookings.length} Tamu</span>
        </div>
      </div>

      <table style="width: 100%; border-collapse: collapse; font-size: 11px; margin-top: 10px;">
        <thead>
          <tr style="background-color: #f2f2f2; font-weight: bold; text-align: left;">
            <th style="border:1px solid #ccc; padding:6px; width:30px; text-align:center;">No</th>
            <th style="border:1px solid #ccc; padding:6px;">Room</th>
            <th style="border:1px solid #ccc; padding:6px;">Type</th>
            <th style="border:1px solid #ccc; padding:6px;">Arrival</th>
            <th style="border:1px solid #ccc; padding:6px;">Departure</th>
            <th style="border:1px solid #ccc; padding:6px;">Guest Name</th>
            <th style="border:1px solid #ccc; padding:6px; text-align:center;">Pax</th>
            <th style="border:1px solid #ccc; padding:6px; text-align:right;">Price</th>
            <th style="border:1px solid #ccc; padding:6px;">Payment</th>
            <th style="border:1px solid #ccc; padding:6px;">No HP / WA</th>
            <th style="border:1px solid #ccc; padding:6px;">Remark</th>
          </tr>
        </thead>
        <tbody>
          ${tableRows}
        </tbody>
      </table>
    </div>
  `;

  window.print();
}

// Print Report
btnPrintReport.addEventListener('click', openReportRangeModal);
btnConfirmPrintReport.addEventListener('click', async () => {
  const range = getReportDateRange();
  if (!range) return;

  btnConfirmPrintReport.disabled = true;
  try {
    if (!Array.isArray(allBookings)) throw new Error('Data reservasi belum dimuat. Muat ulang dashboard lalu coba lagi.');
    const data = allBookings.filter(booking =>
      (!range.dateStart || (booking.arrivalDate && booking.arrivalDate >= range.dateStart)) &&
      (!range.dateEnd || (booking.arrivalDate && booking.arrivalDate <= range.dateEnd))
    );

    closeReportRangeModal();
    printReport(data, range);
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btnConfirmPrintReport.disabled = false;
  }
});

btnCloseReportRange.addEventListener('click', closeReportRangeModal);
btnCancelReportRange.addEventListener('click', closeReportRangeModal);

// Event Listeners for search & filters
searchInput.addEventListener('input', () => {
  fetchBookings();
});

btnDashboardAll.addEventListener('click', () => {
  if (currentDashboard === 'all') return;
  currentDashboard = 'all';
  updateDashboardMode();
  fetchBookings();
});

btnDashboardToday.addEventListener('click', () => {
  if (currentDashboard === 'today') return;
  currentDashboard = 'today';
  updateDashboardMode();
  fetchBookings();
});

setInterval(() => {
  const today = getJakartaDate();
  if (today !== lastObservedJakartaDate) {
    lastObservedJakartaDate = today;
    updateDashboardMode();
    if (currentUser && currentDashboard === 'today') fetchBookings();
  }
}, 30000);

filterDateStart.addEventListener('change', fetchBookings);
filterDateEnd.addEventListener('change', fetchBookings);
filterStatus.addEventListener('change', fetchBookings);
filterRoomType.addEventListener('change', fetchBookings);
filterPayment.addEventListener('change', fetchBookings);

btnResetFilters.addEventListener('click', () => {
  searchInput.value = '';
  filterDateStart.value = '';
  filterDateEnd.value = '';
  filterStatus.value = 'all';
  filterRoomType.value = 'all';
  filterPayment.value = 'all';
  fetchBookings();
});

// Modal toggle
btnOpenAddModal.addEventListener('click', openAddModal);
btnCloseModal.addEventListener('click', closeModal);
btnCancelModal.addEventListener('click', closeModal);
btnViewDpProof.addEventListener('click', () => {
  if (btnViewDpProof.dataset.proofId) openPaymentProof(btnViewDpProof.dataset.proofId);
});
formDpAmount.addEventListener('input', renderPaymentSummary);
formCheckinPaid.addEventListener('input', renderPaymentSummary);

// Rate Calculation Listeners
const formArrivalDate = document.getElementById('formArrivalDate');
const formDepartureDate = document.getElementById('formDepartureDate');
const formPriceInput = document.getElementById('formPrice');

if (formArrivalDate) {
  formArrivalDate.addEventListener('change', () => updateCalculatedPrice(true));
}
if (formDepartureDate) {
  formDepartureDate.addEventListener('change', () => updateCalculatedPrice(true));
}
if (formPriceInput) {
  formPriceInput.addEventListener('input', () => {
    updateCalculatedPrice(false);
    renderPaymentSummary();
  });
}

// Collapsible Rate Table in Booking Modal
const btnToggleRateTable = document.getElementById('btnToggleRateTable');
const rateTableCard = document.getElementById('rateTableCard');
if (btnToggleRateTable && rateTableCard) {
  btnToggleRateTable.addEventListener('click', () => {
    rateTableCard.classList.toggle('hidden');
    lucide.createIcons();
  });
}

// Standalone Rate Modal
const rateModal = document.getElementById('rateModal');
const btnOpenRateModal = document.getElementById('btnOpenRateModal');
const btnCloseRateModal = document.getElementById('btnCloseRateModal');
const btnDismissRateModal = document.getElementById('btnDismissRateModal');

function openRateModal() {
  if (rateModal) {
    rateModal.classList.remove('hidden');
    lucide.createIcons();
  }
}
function closeRateModal() {
  if (rateModal) rateModal.classList.add('hidden');
}

if (btnOpenRateModal) btnOpenRateModal.addEventListener('click', openRateModal);
if (btnCloseRateModal) btnCloseRateModal.addEventListener('click', closeRateModal);
if (btnDismissRateModal) btnDismissRateModal.addEventListener('click', closeRateModal);

// Close modal on Escape key
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!bookingModal.classList.contains('hidden')) closeModal();
    if (!reportRangeModal.classList.contains('hidden')) closeReportRangeModal();
    if (rateModal && !rateModal.classList.contains('hidden')) closeRateModal();
    if (!adminTracingModal.classList.contains('hidden')) {
      adminTracingModal.classList.add('hidden');
    }
  }
});

// Initialize on page load
document.addEventListener('DOMContentLoaded', async () => {
  try {
    await loadRoomCatalog();
  } catch (err) {
    showToast(err.message, 'error');
  }

  // Check persisted session
  try {
    const saved = localStorage.getItem('fallinda_user');
    if (saved) {
      currentUser = JSON.parse(saved);
    }
  } catch (e) {
    currentUser = null;
    localStorage.removeItem('fallinda_user');
  }

  if (currentUser) {
    try {
      const res = await authFetch(`${API_BASE}/auth/session`);
      if (res.ok) {
        currentUser = await res.json();
        localStorage.setItem('fallinda_user', JSON.stringify(currentUser));
      }
    } catch (err) {
      console.error('Gagal memvalidasi sesi login:', err);
      currentUser = null;
      localStorage.removeItem('fallinda_user');
    }
  }

  applyUserSession();

  if (currentUser) {
    fetchBookings({ refresh: true });
  }

  lastObservedJakartaDate = getJakartaDate();
  updateDashboardMode();
  lucide.createIcons();
});
