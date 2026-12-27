import { DEFAULT_CONFIG, FIREBASE_CONFIG } from './config.js';

const STORAGE_KEY_V2 = 'kwid_control_state_v2';
const LEGACY_STORAGE_KEY_V1 = 'kwid_control_state_v1';
const LOCAL_AUTH_KEY = 'kwid_control_local_auth_v1';
const SESSION_ROLE_KEY = 'kwid_control_session_role';
const THEME_KEY = 'kwid_control_theme';

const BILLABLE_STATUSES = new Set(['paid', 'partial', 'reported', 'pending']);
const CONFIRMED_STATUSES = new Set(['paid', 'partial']);
const DAY_NAMES = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
const STATUS_META = {
  paid: { label: 'Pagado', short: 'P' },
  partial: { label: 'Abono', short: 'A' },
  reported: { label: 'Por confirmar', short: 'R' },
  pending: { label: 'Pendiente', short: 'D' },
  pico_placa: { label: 'Pico y placa', short: 'PP' },
  workshop: { label: 'Taller', short: 'T' },
};
const PAID_BY_LABELS = {
  owner: 'Dueño',
  deduct: 'Descontar de liquidación',
  driver: 'Conductor',
};
const OWNER_SHIFT_OPTIONS = [
  ['paid', 'Pagado completo (confirmado)'],
  ['partial', 'Abono parcial (confirmado)'],
  ['reported', 'Reportado (por confirmar)'],
  ['pending', 'Pendiente / Debe'],
  ['pico_placa', 'Pico y placa (sin cobro)'],
  ['workshop', 'Taller / No rodado'],
];
const DRIVER_SHIFT_OPTIONS = [
  ['reported', 'Reportar pago / turno'],
  ['pending', 'Pendiente por pagar'],
  ['pico_placa', 'Pico y placa (sin cobro)'],
  ['workshop', 'Taller / No rodado'],
];

const currencyFmt = new Intl.NumberFormat('es-CO', {
  style: 'currency',
  currency: 'COP',
  maximumFractionDigits: 0,
});
const numberFmt = new Intl.NumberFormat('es-CO', { maximumFractionDigits: 1 });
const monthFmt = new Intl.DateTimeFormat('es-CO', { month: 'long', year: 'numeric' });

let state = loadLocalState();
let session = null; // { role: 'owner' | 'driver', mode: 'local' | 'firebase', email?: string, uid?: string }
let selectedLoginRole = 'owner';
let activeView = 'summary';
let activeProfitMode = 'profit';
let activeShiftFilter = 'all';
let activeOwnerSubtab = 'expense';
let activeDriverSubtab = 'shifts';
let currentFuelStart = 4;
let currentFuelEnd = 4;
let firebaseCtx = null;
let cloudUnsubscribes = [];

/** @returns {string} Fecha local YYYY-MM-DD sin desfase UTC. */
function getTodayIso() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/** @param {string} iso */
function parseLocalDate(iso) {
  const [y, m, d] = String(iso || getTodayIso()).split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

/** @param {number} value */
function formatCOP(value) {
  return currencyFmt.format(Math.round(Number(value) || 0));
}

/** @param {unknown} value */
function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function createId(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function toArray(mapObj) {
  if (!mapObj || typeof mapObj !== 'object') return [];
  return Object.values(mapObj).filter(Boolean);
}

function toKeyedMap(list) {
  const out = {};
  for (const item of list) {
    if (item?.id) out[item.id] = item;
  }
  return out;
}

/** @param {string} secret */
async function hashSecret(secret) {
  const text = String(secret);
  if (window.crypto?.subtle) {
    const data = new TextEncoder().encode(`kwid-control-v2:${text}`);
    const digest = await window.crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  // Fallback determinístico únicamente si se abre por IP LAN sin HTTPS
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `fnv_${(hash >>> 0).toString(16)}`;
}

function isFirebaseConfigured() {
  return Boolean(FIREBASE_CONFIG.apiKey && FIREBASE_CONFIG.databaseURL && FIREBASE_CONFIG.projectId);
}

function createInitialState() {
  return {
    config: structuredClone(DEFAULT_CONFIG),
    currentMonth: getTodayIso().slice(0, 7),
    shifts: [],
    ownerExpenses: [],
    driverExpenses: [],
    fuelLogs: [],
  };
}

function normalizeStateShape(raw) {
  const base = createInitialState();
  const legacyExpenses = Array.isArray(raw?.expenses) ? raw.expenses : [];
  const ownerExpenses = Array.isArray(raw?.ownerExpenses)
    ? raw.ownerExpenses
    : legacyExpenses.filter((e) => e.paidBy === 'owner');
  const driverExpenses = Array.isArray(raw?.driverExpenses)
    ? raw.driverExpenses
    : legacyExpenses
        .filter((e) => e.paidBy === 'deduct' || e.paidBy === 'driver')
        .map((e) => ({ ...e, isApproved: e.isApproved ?? true }));

  return {
    config: {
      vehicle: { ...base.config.vehicle, ...raw?.config?.vehicle },
      monthlyCosts: { ...base.config.monthlyCosts, ...raw?.config?.monthlyCosts },
      rates: Array.isArray(raw?.config?.rates) && raw.config.rates.length > 0
        ? raw.config.rates
        : base.config.rates,
      alerts: { ...base.config.alerts, ...raw?.config?.alerts },
    },
    currentMonth: raw?.currentMonth || base.currentMonth,
    shifts: Array.isArray(raw?.shifts) ? raw.shifts : [],
    ownerExpenses,
    driverExpenses,
    fuelLogs: Array.isArray(raw?.fuelLogs) ? raw.fuelLogs : [],
  };
}

function loadLocalState() {
  try {
    const v2 = localStorage.getItem(STORAGE_KEY_V2);
    if (v2) return normalizeStateShape(JSON.parse(v2));
    const v1 = localStorage.getItem(LEGACY_STORAGE_KEY_V1);
    if (v1) {
      const migrated = normalizeStateShape(JSON.parse(v1));
      localStorage.setItem(STORAGE_KEY_V2, JSON.stringify(migrated));
      return migrated;
    }
    return createInitialState();
  } catch {
    return createInitialState();
  }
}

function saveLocalState() {
  if (isFirebaseConfigured()) return;
  try {
    localStorage.setItem(STORAGE_KEY_V2, JSON.stringify(state));
  } catch {
    showToast('No se pudo guardar localmente. Revisa el espacio del navegador.');
  }
}

function loadLocalAuth() {
  try {
    const raw = localStorage.getItem(LOCAL_AUTH_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

let toastTimer = null;
function showToast(message) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 3200);
}

/** @param {string} dateStr */
function getRateForDate(dateStr) {
  const sorted = [...state.config.rates].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
  let matched = sorted[0]?.dailyRate ?? 60000;
  for (const entry of sorted) {
    if (entry.effectiveFrom <= dateStr) matched = Number(entry.dailyRate) || 0;
  }
  return matched;
}

function getMonthlyProvisionsTotal() {
  return Object.values(state.config.monthlyCosts).reduce((sum, n) => sum + (Number(n) || 0), 0);
}

function getLatestOdometer() {
  const all = [
    Number(state.config.vehicle.initialOdometer) || 0,
    ...state.shifts.map((s) => Number(s.odoEnd) || Number(s.odoStart) || 0),
    ...state.ownerExpenses.map((e) => Number(e.odometer) || 0),
    ...state.driverExpenses.map((e) => Number(e.odometer) || 0),
    ...state.fuelLogs.map((f) => Number(f.odometer) || 0),
  ];
  return Math.max(...all);
}

function calculateEfficiency(allLogs) {
  const full = [...allLogs]
    .filter((f) => f.isFullTank && Number(f.odometer) > 0 && Number(f.gallons) > 0)
    .sort((a, b) => Number(a.odometer) - Number(b.odometer));
  if (full.length < 2) return null;
  const distance = Number(full[full.length - 1].odometer) - Number(full[0].odometer);
  const gallons = full.slice(1).reduce((sum, f) => sum + (Number(f.gallons) || 0), 0);
  if (distance <= 0 || gallons <= 0) return null;
  return distance / gallons;
}

function calculateMonthMetrics(monthKey) {
  const shifts = state.shifts.filter((s) => s.date.startsWith(monthKey));
  const ownerExpenses = state.ownerExpenses.filter((e) => e.date.startsWith(monthKey));
  const driverExpenses = state.driverExpenses.filter((e) => e.date.startsWith(monthKey));
  const fuelLogs = state.fuelLogs.filter((f) => f.date.startsWith(monthKey));

  const expectedIncome = shifts.reduce(
    (sum, s) => sum + (BILLABLE_STATUSES.has(s.status) ? Number(s.expectedRate) || 0 : 0),
    0
  );
  const receivedIncome = shifts.reduce((sum, s) => sum + (Number(s.amountPaid) || 0), 0);
  const reportedPendingAmount = shifts.reduce((sum, s) => {
    const reported = Number(s.amountReported) || 0;
    const paid = Number(s.amountPaid) || 0;
    return reported > paid ? sum + (reported - paid) : sum;
  }, 0);

  const approvedDeductExpenses = driverExpenses
    .filter((e) => e.paidBy === 'deduct' && e.isApproved)
    .reduce((sum, e) => sum + (Number(e.amount) || 0), 0);

  const unapprovedDeductCount = driverExpenses.filter((e) => e.paidBy === 'deduct' && !e.isApproved).length;
  const reportedShiftsCount = shifts.filter((s) => s.status === 'reported').length;

  const driverOwnExpenses = driverExpenses
    .filter((e) => e.paidBy === 'driver')
    .reduce((sum, e) => sum + (Number(e.amount) || 0), 0);

  const directOwnerExpenses = ownerExpenses.reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
  const ownerCashExpenses = directOwnerExpenses + approvedDeductExpenses;

  const extraOwnerExpenses =
    ownerExpenses.filter((e) => !e.isProvisioned).reduce((sum, e) => sum + (Number(e.amount) || 0), 0) +
    driverExpenses
      .filter((e) => e.paidBy === 'deduct' && e.isApproved && !e.isProvisioned)
      .reduce((sum, e) => sum + (Number(e.amount) || 0), 0);

  const pendingBalance = Math.max(0, expectedIncome - receivedIncome - approvedDeductExpenses);
  const provisionsTotal = getMonthlyProvisionsTotal();
  const realProfit = receivedIncome - provisionsTotal - extraOwnerExpenses;
  const cashFlow = receivedIncome - ownerCashExpenses;

  const kmMonth = shifts.reduce((sum, s) => {
    const start = Number(s.odoStart) || 0;
    const end = Number(s.odoEnd) || 0;
    return end > start ? sum + (end - start) : sum;
  }, 0);

  const fuelDeltaBars = shifts.reduce((sum, s) => {
    if (s.fuelStart == null || s.fuelEnd == null) return sum;
    return sum + (Number(s.fuelEnd) - Number(s.fuelStart));
  }, 0);

  const valuePerBar =
    ((Number(state.config.vehicle.tankGallons) || 10) /
      (Number(state.config.vehicle.fuelSegments) || 8)) *
    (Number(state.config.vehicle.fuelPricePerGallon) || 0);

  return {
    shifts,
    ownerExpenses,
    driverExpenses,
    fuelLogs,
    expectedIncome,
    receivedIncome,
    reportedPendingAmount,
    approvedDeductExpenses,
    unapprovedDeductCount,
    reportedShiftsCount,
    pendingApprovalsCount: unapprovedDeductCount + reportedShiftsCount,
    driverOwnExpenses,
    directOwnerExpenses,
    ownerCashExpenses,
    extraOwnerExpenses,
    pendingBalance,
    provisionsTotal,
    realProfit,
    cashFlow,
    kmMonth,
    fuelDeltaBars,
    fuelDeltaValue: fuelDeltaBars * valuePerBar,
    avgEfficiency: calculateEfficiency(state.fuelLogs),
    billableDays: shifts.filter((s) => BILLABLE_STATUSES.has(s.status)).length,
    picoDays: shifts.filter((s) => s.status === 'pico_placa').length,
  };
}

function getVehicleAlerts() {
  const latestOdo = getLatestOdometer();
  const oilLeft = Number(state.config.alerts.nextOilOdometer) - latestOdo;
  const brakesLeft = Number(state.config.alerts.nextBrakesOdometer) - latestOdo;
  const daysLeft = (iso) => Math.ceil((parseLocalDate(iso) - parseLocalDate(getTodayIso())) / 86400000);
  const labels = {
    soatDueDate: 'SOAT',
    insuranceDueDate: 'Seguro todo riesgo',
    taxDueDate: 'Impuesto Antioquia',
    rtmDueDate: 'Técnico-mecánica (RTM)',
  };

  return [
    {
      label: `Aceite y filtros (odóm. ${numberFmt.format(latestOdo)} km)`,
      text: `${numberFmt.format(oilLeft)} km restantes`,
      pct: Math.max(0, Math.min(100, ((state.config.alerts.oilIntervalKm - oilLeft) / state.config.alerts.oilIntervalKm) * 100)),
      cls: oilLeft <= 500 ? 'progress__fill--pending' : oilLeft <= 1500 ? 'progress__fill--partial' : 'progress__fill--paid',
    },
    {
      label: 'Frenos y llantas',
      text: `${numberFmt.format(brakesLeft)} km restantes`,
      pct: Math.max(0, Math.min(100, ((state.config.alerts.brakesIntervalKm - brakesLeft) / state.config.alerts.brakesIntervalKm) * 100)),
      cls: brakesLeft <= 1000 ? 'progress__fill--pending' : brakesLeft <= 3000 ? 'progress__fill--partial' : 'progress__fill--paid',
    },
    ...['soatDueDate', 'insuranceDueDate', 'taxDueDate', 'rtmDueDate'].map((key) => {
      const left = daysLeft(state.config.alerts[key]);
      return {
        label: labels[key],
        text: `${left} días (${state.config.alerts[key]})`,
        pct: Math.max(0, Math.min(100, ((365 - left) / 365) * 100)),
        cls: left <= 20 ? 'progress__fill--pending' : left <= 45 ? 'progress__fill--partial' : 'progress__fill--paid',
      };
    }),
  ];
}

function renderAlertsHtml(alerts) {
  return alerts
    .map(
      (a) => `
      <div class="bar-row">
        <div class="bar-row__top">
          <span class="bar-row__label">${escapeHtml(a.label)}</span>
          <span class="num">${escapeHtml(a.text)}</span>
        </div>
        <div class="progress">
          <div class="progress__fill ${a.cls}" style="width: ${a.pct}%"></div>
        </div>
      </div>`
    )
    .join('');
}

function renderFuelGauge(containerId, labelId, warnId, value, onSelect) {
  const container = document.getElementById(containerId);
  const max = Number(state.config.vehicle.fuelSegments) || 8;
  container.innerHTML = '';
  for (let i = 1; i <= max; i += 1) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'fuel-gauge__seg';
    btn.textContent = String(i);
    if (i <= value) {
      btn.classList.add(value <= 2 ? 'fuel-gauge__seg--reserve' : 'fuel-gauge__seg--on');
    }
    btn.addEventListener('click', () => onSelect(i));
    container.appendChild(btn);
  }
  document.getElementById(labelId).textContent = `${value} / ${max}`;
  document.getElementById(warnId).hidden = value > 2;
}

function renderCalendar(gridId, metrics) {
  const [year, month] = state.currentMonth.split('-').map(Number);
  const firstDay = new Date(year, month - 1, 1);
  const totalDays = new Date(year, month, 0).getDate();
  const offset = (firstDay.getDay() + 6) % 7;
  const shiftMap = new Map(metrics.shifts.map((s) => [s.date, s]));
  const grid = document.getElementById(gridId);
  grid.innerHTML = '';

  for (let i = 0; i < offset; i += 1) {
    const empty = document.createElement('div');
    empty.className = 'cal-day cal-day--empty';
    grid.appendChild(empty);
  }

  for (let day = 1; day <= totalDays; day += 1) {
    const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const shift = shiftMap.get(iso);
    const isPicoDefault = new Date(year, month - 1, day).getDay() === Number(state.config.vehicle.picoYPlacaDay);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cal-day';
    let tag = isPicoDefault ? 'PP' : '·';
    if (shift) {
      btn.classList.add(`cal-day--${shift.status}`);
      tag = STATUS_META[shift.status]?.short ?? '·';
    } else if (isPicoDefault) {
      btn.classList.add('cal-day--pico_placa');
    }
    btn.innerHTML = `<span class="cal-day__num num">${day}</span><span class="cal-day__tag">${tag}</span>`;
    btn.setAttribute('aria-label', `${iso}: ${shift ? STATUS_META[shift.status]?.label : 'Sin registro'}`);
    btn.addEventListener('click', () => {
      if (session?.role === 'driver' && shift && CONFIRMED_STATUSES.has(shift.status)) {
        openShiftReadonlyDialog(shift);
      } else {
        openShiftDialog(shift ?? null, iso);
      }
    });
    grid.appendChild(btn);
  }
}

/* ==================== RENDER DUEÑO ==================== */
function renderOwnerSummary(metrics) {
  const banner = document.getElementById('owner-pending-banner');
  if (metrics.pendingApprovalsCount > 0) {
    const parts = [];
    if (metrics.reportedShiftsCount > 0) parts.push(`${metrics.reportedShiftsCount} turno(s) por confirmar`);
    if (metrics.unapprovedDeductCount > 0) parts.push(`${metrics.unapprovedDeductCount} adelanto(s) por aprobar`);
    document.getElementById('owner-pending-banner-text').textContent = `Pendiente de revisión: ${parts.join(' y ')}.`;
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }

  const isProfit = activeProfitMode === 'profit';
  const heroVal = isProfit ? metrics.realProfit : metrics.cashFlow;
  const margin = metrics.receivedIncome > 0 ? (heroVal / metrics.receivedIncome) * 100 : 0;

  document.getElementById('hero-eyebrow').textContent = isProfit
    ? 'Ganancia libre real del mes (utilidad)'
    : 'Flujo de caja neto del mes';
  document.getElementById('hero-profit').textContent = formatCOP(heroVal);
  document.getElementById('hero-explanation').textContent = isProfit
    ? 'Confirmado − costos fijos/provisiones − gastos no provisionados'
    : 'Confirmado − todos los gastos pagados por el dueño este mes';
  document.getElementById('hero-margin').textContent = `Margen ${numberFmt.format(margin)}%`;

  document.getElementById('kpi-received').textContent = formatCOP(metrics.receivedIncome);
  document.getElementById('kpi-expected').textContent = `Pactado: ${formatCOP(metrics.expectedIncome)}`;
  document.getElementById('kpi-pending').textContent = formatCOP(metrics.pendingBalance);
  document.getElementById('kpi-pending-hint').textContent =
    metrics.reportedPendingAmount > 0
      ? `Por confirmar: ${formatCOP(metrics.reportedPendingAmount)}`
      : metrics.approvedDeductExpenses > 0
        ? `Descontados ${formatCOP(metrics.approvedDeductExpenses)} aprobados`
        : 'Incluye abonos y turnos pendientes';
  document.getElementById('kpi-owner-expenses').textContent = formatCOP(metrics.ownerCashExpenses);
  document.getElementById('kpi-extra-expenses').textContent = `No provisionados: ${formatCOP(metrics.extraOwnerExpenses)}`;
  document.getElementById('kpi-provisions').textContent = formatCOP(metrics.provisionsTotal);

  const maxBar = Math.max(
    1,
    metrics.expectedIncome,
    metrics.receivedIncome,
    metrics.provisionsTotal + metrics.extraOwnerExpenses,
    Math.abs(heroVal)
  );
  const rows = [
    { label: 'Pactado del mes', value: metrics.expectedIncome, cls: 'progress__fill--pico' },
    { label: 'Confirmado recibido', value: metrics.receivedIncome, cls: 'progress__fill--paid' },
    { label: 'Provisiones mensuales', value: metrics.provisionsTotal, cls: 'progress__fill--partial' },
    { label: 'Gastos extra dueño', value: metrics.extraOwnerExpenses, cls: 'progress__fill--pending' },
    { label: isProfit ? 'Utilidad real' : 'Flujo neto', value: Math.max(0, heroVal), cls: '' },
  ];
  document.getElementById('breakdown-bars').innerHTML = rows
    .map(
      (r) => `
      <div class="bar-row">
        <div class="bar-row__top">
          <span class="bar-row__label">${escapeHtml(r.label)}</span>
          <span class="num">${escapeHtml(formatCOP(r.value))}</span>
        </div>
        <div class="progress">
          <div class="progress__fill ${r.cls}" style="width: ${Math.min(100, (r.value / maxBar) * 100)}%"></div>
        </div>
      </div>`
    )
    .join('');

  const { trialStartDate, trialDurationDays, targetDailyRate } = state.config.vehicle;
  const elapsed = Math.max(
    1,
    Math.floor((parseLocalDate(getTodayIso()) - parseLocalDate(trialStartDate)) / 86400000) + 1
  );
  const capped = Math.min(elapsed, Number(trialDurationDays) || 30);
  document.getElementById('trial-subtitle').textContent =
    `Hoy: ${formatCOP(getRateForDate(getTodayIso()))}/día · Meta: ${formatCOP(targetDailyRate)}/día`;
  document.getElementById('trial-days-label').textContent = `Día ${capped} de ${trialDurationDays}`;
  document.getElementById('trial-progress').style.width = `${Math.min(100, (capped / (trialDurationDays || 30)) * 100)}%`;

  document.getElementById('ops-km').textContent = `${numberFmt.format(metrics.kmMonth)} km`;
  document.getElementById('ops-mpg').textContent = metrics.avgEfficiency
    ? `${numberFmt.format(metrics.avgEfficiency)} km/gal`
    : '— km/gal';
  const sign = metrics.fuelDeltaBars > 0 ? '+' : '';
  document.getElementById('ops-fuel-diff').textContent =
    `Balance rayas: ${sign}${metrics.fuelDeltaBars} (${sign}${formatCOP(metrics.fuelDeltaValue)})`;
}

function renderOwnerShifts(metrics) {
  renderCalendar('calendar-grid-owner', metrics);
  const list = document.getElementById('shifts-list-owner');
  const filtered = [...metrics.shifts]
    .filter((s) => activeShiftFilter === 'all' || s.status === activeShiftFilter)
    .sort((a, b) => b.date.localeCompare(a.date));

  if (filtered.length === 0) {
    list.innerHTML = '<div class="empty-state">No hay turnos para este filtro en el mes seleccionado.</div>';
    return;
  }

  list.innerHTML = filtered
    .map((s) => {
      const km = Number(s.odoEnd) > Number(s.odoStart) ? `${numberFmt.format(s.odoEnd - s.odoStart)} km` : 'Km sin cerrar';
      const rayas = s.fuelStart != null && s.fuelEnd != null ? `${s.fuelStart}→${s.fuelEnd} rayas` : '';
      const reportedText = s.amountReported > 0 && s.amountReported !== s.amountPaid
        ? `Reportó ${formatCOP(s.amountReported)}`
        : '';
      const meta = [s.paymentMethod, km, rayas, reportedText, s.note].filter(Boolean).join(' · ');
      const showConfirm = s.status === 'reported';
      const confirmVal = Number(s.amountReported) > 0 ? Number(s.amountReported) : Number(s.expectedRate);
      return `
        <article class="record">
          <div class="record__main">
            <div class="record__title">
              <span class="num">${escapeHtml(s.date)}</span>
              <span class="badge badge--${escapeHtml(s.status)}">${escapeHtml(STATUS_META[s.status]?.label ?? s.status)}</span>
            </div>
            <div class="record__meta">${escapeHtml(meta)}</div>
          </div>
          <div class="record__right">
            <div class="record__amount num">
              <div>${escapeHtml(formatCOP(s.amountPaid))}</div>
              <div class="record__meta">de ${escapeHtml(formatCOP(s.expectedRate))}</div>
            </div>
            ${showConfirm ? `<button type="button" class="btn btn--primary btn--sm" data-confirm-shift="${escapeHtml(s.id)}">Confirmar ${escapeHtml(formatCOP(confirmVal))}</button>` : ''}
            <button type="button" class="btn btn--sm" data-edit-shift="${escapeHtml(s.id)}">Editar</button>
          </div>
        </article>`;
    })
    .join('');

  list.querySelectorAll('[data-edit-shift]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const found = state.shifts.find((s) => s.id === btn.dataset.editShift);
      if (found) openShiftDialog(found);
    });
  });
  list.querySelectorAll('[data-confirm-shift]').forEach((btn) => {
    btn.addEventListener('click', () => confirmShiftPayment(btn.dataset.confirmShift));
  });
}

function renderOwnerExpenses(metrics) {
  document.getElementById('expense-summary-strip').textContent =
    `Dueño: ${formatCOP(metrics.directOwnerExpenses)} · Descuentos aprobados: ${formatCOP(metrics.approvedDeductExpenses)} · Conductor: ${formatCOP(metrics.driverOwnExpenses)}`;

  const combined = [
    ...metrics.ownerExpenses.map((e) => ({ ...e, originCollection: 'ownerExpenses' })),
    ...metrics.driverExpenses.map((e) => ({ ...e, originCollection: 'driverExpenses' })),
  ].sort((a, b) => b.date.localeCompare(a.date));

  const list = document.getElementById('expenses-list-owner');
  if (combined.length === 0) {
    list.innerHTML = '<div class="empty-state">Aún no hay gastos registrados este mes.</div>';
  } else {
    list.innerHTML = combined
      .map((e) => {
        const needsApproval = e.originCollection === 'driverExpenses' && e.paidBy === 'deduct' && !e.isApproved;
        return `
          <article class="record">
            <div class="record__main">
              <div class="record__title">
                <span>${escapeHtml(e.category)}</span>
                <span class="badge badge--neutral">${escapeHtml(PAID_BY_LABELS[e.paidBy] ?? e.paidBy)}</span>
                ${needsApproval ? '<span class="badge badge--reported">Por aprobar</span>' : ''}
                ${e.paidBy === 'deduct' && e.isApproved ? '<span class="badge badge--paid">Aprobado</span>' : ''}
                ${e.isProvisioned ? '<span class="badge badge--paid">Provisionado</span>' : ''}
              </div>
              <div class="record__meta">${escapeHtml([e.date, e.odometer ? `${e.odometer} km` : '', e.note].filter(Boolean).join(' · '))}</div>
            </div>
            <div class="record__right">
              <div class="record__amount num">${escapeHtml(formatCOP(e.amount))}</div>
              ${needsApproval ? `<button type="button" class="btn btn--primary btn--sm" data-approve-expense="${escapeHtml(e.id)}">Aprobar</button>` : ''}
              <button type="button" class="btn btn--sm" data-edit-expense="${escapeHtml(e.id)}" data-origin="${escapeHtml(e.originCollection)}">Editar</button>
            </div>
          </article>`;
      })
      .join('');

    list.querySelectorAll('[data-edit-expense]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const col = btn.dataset.origin;
        const found = state[col].find((x) => x.id === btn.dataset.editExpense);
        if (found) openExpenseDialog(found, col);
      });
    });
    list.querySelectorAll('[data-approve-expense]').forEach((btn) => {
      btn.addEventListener('click', () => approveDriverExpense(btn.dataset.approveExpense));
    });
  }

  renderFuelList('fuel-list-owner', 'fuel-summary-strip-owner', metrics, true);
}

function renderFuelList(listId, stripId, metrics, isOwner) {
  const totalFuelCost = metrics.fuelLogs.reduce((sum, f) => sum + (Number(f.amount) || 0), 0);
  const totalGallons = metrics.fuelLogs.reduce((sum, f) => sum + (Number(f.gallons) || 0), 0);
  document.getElementById(stripId).textContent =
    `Total: ${formatCOP(totalFuelCost)} · ${numberFmt.format(totalGallons)} gal · Prom: ${metrics.avgEfficiency ? `${numberFmt.format(metrics.avgEfficiency)} km/gal` : '—'}`;

  const fuelList = document.getElementById(listId);
  const fuelSorted = [...metrics.fuelLogs].sort((a, b) => b.date.localeCompare(a.date));
  if (fuelSorted.length === 0) {
    fuelList.innerHTML = '<div class="empty-state">Registra al menos dos tanqueos llenos para ver el rendimiento real (km/gal).</div>';
    return;
  }

  fuelList.innerHTML = fuelSorted
    .map((f) => {
      const canEdit = isOwner || f.paidBy === 'driver';
      return `
        <article class="record">
          <div class="record__main">
            <div class="record__title">
              <span class="num">${escapeHtml(f.date)} · ${numberFmt.format(f.gallons)} gal</span>
              ${f.isFullTank ? '<span class="badge badge--paid">Tanque lleno</span>' : '<span class="badge badge--neutral">Parcial</span>'}
            </div>
            <div class="record__meta">${escapeHtml([`${f.odometer} km`, PAID_BY_LABELS[f.paidBy], f.note].filter(Boolean).join(' · '))}</div>
          </div>
          <div class="record__right">
            <div class="record__amount num">${escapeHtml(formatCOP(f.amount))}</div>
            ${canEdit ? `<button type="button" class="btn btn--sm" data-edit-fuel="${escapeHtml(f.id)}">Editar</button>` : '<span class="badge badge--neutral">Dueño</span>'}
          </div>
        </article>`;
    })
    .join('');

  fuelList.querySelectorAll('[data-edit-fuel]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const found = state.fuelLogs.find((x) => x.id === btn.dataset.editFuel);
      if (found) openFuelDialog(found);
    });
  });
}

function renderOwnerConfig() {
  const costsForm = document.getElementById('costs-form');
  for (const [key, val] of Object.entries(state.config.monthlyCosts)) {
    if (costsForm.elements[key]) costsForm.elements[key].value = val;
  }
  document.getElementById('config-total-label').textContent = `Total mensual: ${formatCOP(getMonthlyProvisionsTotal())}`;

  const alertsForm = document.getElementById('alerts-form');
  for (const [key, val] of Object.entries(state.config.alerts)) {
    if (alertsForm.elements[key]) alertsForm.elements[key].value = val;
  }
  document.getElementById('alerts-list-owner').innerHTML = renderAlertsHtml(getVehicleAlerts());

  const ratesList = document.getElementById('rates-list');
  const sortedRates = [...state.config.rates].sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom));
  ratesList.innerHTML = sortedRates
    .map(
      (r) => `
      <article class="record">
        <div class="record__main">
          <div class="record__title num">Desde ${escapeHtml(r.effectiveFrom)} · ${escapeHtml(formatCOP(r.dailyRate))}/día</div>
          <div class="record__meta">${escapeHtml(r.note || '')}</div>
        </div>
        ${sortedRates.length > 1 ? `<button type="button" class="btn btn--sm btn--danger" data-delete-rate="${escapeHtml(r.id)}">Quitar</button>` : ''}
      </article>`
    )
    .join('');
  ratesList.querySelectorAll('[data-delete-rate]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state.config.rates = state.config.rates.filter((r) => r.id !== btn.dataset.deleteRate);
      await deleteRecord('rates', btn.dataset.deleteRate);
      renderAll();
    });
  });

  const vForm = document.getElementById('vehicle-form');
  for (const [key, val] of Object.entries(state.config.vehicle)) {
    if (vForm.elements[key]) vForm.elements[key].value = val;
  }

  const isFb = isFirebaseConfigured();
  document.getElementById('pins-form').hidden = isFb;
  document.getElementById('firebase-role-info').hidden = !isFb;
  document.getElementById('access-mode-desc').textContent = isFb
    ? 'Firebase activo: la seguridad se controla por UID y reglas del servidor.'
    : 'Modo local activo: actualiza aquí los PINes de acceso.';
  if (isFb) {
    document.getElementById('info-owner-uid').textContent = FIREBASE_CONFIG.ownerUid || 'Configurar en config.js';
    document.getElementById('info-driver-uid').textContent = FIREBASE_CONFIG.driverUid || 'Configurar en config.js';
    document.getElementById('info-current-email').textContent = session?.email || '—';
  }
}

/* ==================== RENDER CONDUCTOR (SOLO INDISPENSABLE) ==================== */
function renderDriverHome(metrics) {
  document.getElementById('driver-hero-balance').textContent = formatCOP(metrics.pendingBalance);
  document.getElementById('driver-hero-reported').textContent =
    metrics.reportedPendingAmount > 0
      ? `Enviado por confirmar: ${formatCOP(metrics.reportedPendingAmount)}`
      : 'Sin pagos pendientes de confirmar';
  document.getElementById('driver-rate-today').textContent = `Tarifa hoy: ${formatCOP(getRateForDate(getTodayIso()))}`;

  document.getElementById('driver-kpi-paid').textContent = formatCOP(metrics.receivedIncome);
  document.getElementById('driver-kpi-expected').textContent = `Pactado: ${formatCOP(metrics.expectedIncome)}`;
  document.getElementById('driver-kpi-days').textContent = String(metrics.billableDays);
  document.getElementById('driver-kpi-pico').textContent = `Pico y placa: ${metrics.picoDays}`;

  const sign = metrics.fuelDeltaBars > 0 ? '+' : '';
  const barsEl = document.getElementById('driver-kpi-bars');
  barsEl.textContent = `${sign}${metrics.fuelDeltaBars} rayas`;
  barsEl.className = `kpi__value num ${metrics.fuelDeltaBars < 0 ? 'kpi__value--pending' : metrics.fuelDeltaBars > 0 ? 'kpi__value--paid' : ''}`;
  document.getElementById('driver-kpi-bars-value').textContent = `Dif. aprox: ${sign}${formatCOP(metrics.fuelDeltaValue)}`;
  document.getElementById('driver-kpi-mpg').textContent = metrics.avgEfficiency
    ? `${numberFmt.format(metrics.avgEfficiency)} km/gal`
    : '— km/gal';

  const v = state.config.vehicle;
  document.getElementById('driver-vehicle-info').innerHTML = `
    <div><span class="readonly-grid__label">Vehículo</span><strong>${escapeHtml(v.name)}</strong></div>
    <div><span class="readonly-grid__label">Placa</span><strong class="num">${escapeHtml(v.plate || 'Por definir')}</strong></div>
    <div><span class="readonly-grid__label">Pico y placa</span><strong>${escapeHtml(DAY_NAMES[v.picoYPlacaDay] ?? 'Jueves')}</strong></div>
    <div><span class="readonly-grid__label">Precio galón ref.</span><strong class="num">${escapeHtml(formatCOP(v.fuelPricePerGallon))}</strong></div>
  `;
  document.getElementById('driver-alerts-list').innerHTML = renderAlertsHtml(getVehicleAlerts());
}

function renderDriverRecords(metrics) {
  renderCalendar('calendar-grid-driver', metrics);
  const shiftsList = document.getElementById('shifts-list-driver');
  const sortedShifts = [...metrics.shifts].sort((a, b) => b.date.localeCompare(a.date));
  if (sortedShifts.length === 0) {
    shiftsList.innerHTML = '<div class="empty-state">Aún no has reportado turnos este mes.</div>';
  } else {
    shiftsList.innerHTML = sortedShifts
      .map((s) => {
        const locked = CONFIRMED_STATUSES.has(s.status);
        const km = Number(s.odoEnd) > Number(s.odoStart) ? `${numberFmt.format(s.odoEnd - s.odoStart)} km` : 'Km sin cerrar';
        const rayas = s.fuelStart != null && s.fuelEnd != null ? `${s.fuelStart}→${s.fuelEnd} rayas` : '';
        const meta = [s.paymentMethod, km, rayas, s.note].filter(Boolean).join(' · ');
        const displayAmt = locked ? s.amountPaid : s.amountReported || 0;
        const displayLabel = locked ? 'Confirmado' : 'Reportado';
        return `
          <article class="record">
            <div class="record__main">
              <div class="record__title">
                <span class="num">${escapeHtml(s.date)}</span>
                <span class="badge badge--${escapeHtml(s.status)}">${escapeHtml(STATUS_META[s.status]?.label ?? s.status)}</span>
              </div>
              <div class="record__meta">${escapeHtml(meta)}</div>
            </div>
            <div class="record__right">
              <div class="record__amount num">
                <div>${escapeHtml(formatCOP(displayAmt))}</div>
                <div class="record__meta">${escapeHtml(displayLabel)} · pactado ${escapeHtml(formatCOP(s.expectedRate))}</div>
              </div>
              <button type="button" class="btn btn--sm" data-driver-shift="${escapeHtml(s.id)}">${locked ? 'Ver' : 'Editar'}</button>
            </div>
          </article>`;
      })
      .join('');

    shiftsList.querySelectorAll('[data-driver-shift]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const found = state.shifts.find((s) => s.id === btn.dataset.driverShift);
        if (!found) return;
        if (CONFIRMED_STATUSES.has(found.status)) openShiftReadonlyDialog(found);
        else openShiftDialog(found);
      });
    });
  }

  renderFuelList('fuel-list-driver', 'fuel-summary-strip-driver', metrics, false);

  const expList = document.getElementById('expenses-list-driver');
  const sortedExp = [...metrics.driverExpenses].sort((a, b) => b.date.localeCompare(a.date));
  if (sortedExp.length === 0) {
    expList.innerHTML = '<div class="empty-state">Aún no has reportado gastos o adelantos este mes.</div>';
  } else {
    expList.innerHTML = sortedExp
      .map(
        (e) => `
        <article class="record">
          <div class="record__main">
            <div class="record__title">
              <span>${escapeHtml(e.category)}</span>
              <span class="badge badge--neutral">${escapeHtml(e.paidBy === 'deduct' ? 'Pedir descuento' : 'Gasto propio')}</span>
              ${e.paidBy === 'deduct' ? (e.isApproved ? '<span class="badge badge--paid">Aprobado</span>' : '<span class="badge badge--reported">Por aprobar</span>') : ''}
            </div>
            <div class="record__meta">${escapeHtml([e.date, e.odometer ? `${e.odometer} km` : '', e.note].filter(Boolean).join(' · '))}</div>
          </div>
          <div class="record__right">
            <div class="record__amount num">${escapeHtml(formatCOP(e.amount))}</div>
            ${!e.isApproved ? `<button type="button" class="btn btn--sm" data-driver-expense="${escapeHtml(e.id)}">Editar</button>` : '<span class="badge badge--neutral">Cerrado</span>'}
          </div>
        </article>`
      )
      .join('');

    expList.querySelectorAll('[data-driver-expense]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const found = state.driverExpenses.find((x) => x.id === btn.dataset.driverExpense);
        if (found && !found.isApproved) openExpenseDialog(found, 'driverExpenses');
      });
    });
  }
}

function clearPrivateOwnerDom() {
  document.getElementById('hero-profit').textContent = '$0';
  document.getElementById('kpi-received').textContent = '$0';
  document.getElementById('kpi-pending').textContent = '$0';
  document.getElementById('kpi-owner-expenses').textContent = '$0';
  document.getElementById('breakdown-bars').innerHTML = '';
  document.getElementById('expenses-list-owner').innerHTML = '';
  document.getElementById('rates-list').innerHTML = '';
}

function renderAll() {
  if (!session) return;
  const [y, m] = state.currentMonth.split('-').map(Number);
  const label = monthFmt.format(new Date(y, m - 1, 1));
  document.querySelectorAll('[data-month-label]').forEach((el) => {
    el.textContent = label;
  });
  document.getElementById('brand-subtitle').textContent =
    `${state.config.vehicle.name} · ${state.config.vehicle.plate || 'Medellín'}`;

  const metrics = calculateMonthMetrics(state.currentMonth);
  if (session.role === 'owner') {
    const hasDemo =
      state.shifts.some((s) => s.isDemo) ||
      state.ownerExpenses.some((e) => e.isDemo) ||
      state.driverExpenses.some((e) => e.isDemo) ||
      state.fuelLogs.some((f) => f.isDemo);
    document.getElementById('btn-demo').textContent = hasDemo ? 'Borrar demo' : 'Cargar demo';
    renderOwnerSummary(metrics);
    renderOwnerShifts(metrics);
    renderOwnerExpenses(metrics);
    renderOwnerConfig();
  } else {
    clearPrivateOwnerDom();
    renderDriverHome(metrics);
    renderDriverRecords(metrics);
  }
}

function applySessionUI() {
  const loggedIn = Boolean(session);
  document.body.classList.toggle('is-logged-out', !loggedIn);
  document.getElementById('auth-screen').hidden = loggedIn;
  document.getElementById('app-main').hidden = !loggedIn;
  document.getElementById('btn-logout').hidden = !loggedIn;
  document.getElementById('role-pill').hidden = !loggedIn;
  document.getElementById('sync-pill').hidden = !loggedIn;

  if (!loggedIn) {
    document.getElementById('nav-owner').hidden = true;
    document.getElementById('nav-driver').hidden = true;
    document.getElementById('btn-demo').hidden = true;
    clearPrivateOwnerDom();
    showAppropriateLoginForm();
    return;
  }

  const isOwner = session.role === 'owner';
  document.getElementById('role-pill').textContent = isOwner ? 'Dueño' : 'Conductor';
  document.getElementById('sync-pill').textContent = session.mode === 'firebase' ? 'Nube' : 'Local';
  document.getElementById('btn-demo').hidden = !isOwner;
  document.getElementById('nav-owner').hidden = !isOwner;
  document.getElementById('nav-driver').hidden = isOwner;

  activeView = isOwner ? 'summary' : 'driver-home';
  switchView(activeView);
  renderAll();
}

function switchView(viewName) {
  activeView = viewName;
  document.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.classList.toggle('nav__item--active', btn.dataset.nav === viewName);
  });
  document.querySelectorAll('[data-view]').forEach((sec) => {
    sec.classList.toggle('view--active', sec.dataset.view === viewName);
  });
}

function showAppropriateLoginForm() {
  const setupForm = document.getElementById('local-setup-form');
  const localForm = document.getElementById('local-login-form');
  const fbForm = document.getElementById('firebase-login-form');

  if (isFirebaseConfigured()) {
    setupForm.hidden = true;
    localForm.hidden = true;
    fbForm.hidden = false;
    return;
  }

  fbForm.hidden = true;
  const authData = loadLocalAuth();
  if (!authData?.ownerHash || !authData?.driverHash) {
    setupForm.hidden = false;
    localForm.hidden = true;
  } else {
    setupForm.hidden = true;
    localForm.hidden = false;
    updateLoginRoleButtons();
  }
}

function updateLoginRoleButtons() {
  document.querySelectorAll('[data-login-role]').forEach((btn) => {
    btn.classList.toggle('role-option--active', btn.dataset.loginRole === selectedLoginRole);
  });
  document.getElementById('local-pin-label').textContent =
    selectedLoginRole === 'owner' ? 'PIN de Dueño' : 'PIN de Conductor';
}

/* ==================== PERSISTENCIA LOCAL / FIREBASE ==================== */
async function saveRecord(collection, record) {
  saveLocalState();
  if (firebaseCtx && session?.mode === 'firebase') {
    const vid = FIREBASE_CONFIG.vehicleId || state.config.vehicle.id;
    const base = collection === 'ownerExpenses' ? `vehicles/${vid}/private` : `vehicles/${vid}/shared`;
    await firebaseCtx.dbMod.set(firebaseCtx.dbMod.ref(firebaseCtx.db, `${base}/${collection}/${record.id}`), record);
  }
}

async function deleteRecord(collection, id) {
  saveLocalState();
  if (firebaseCtx && session?.mode === 'firebase') {
    const vid = FIREBASE_CONFIG.vehicleId || state.config.vehicle.id;
    const base = collection === 'ownerExpenses' ? `vehicles/${vid}/private` : `vehicles/${vid}/shared`;
    await firebaseCtx.dbMod.remove(firebaseCtx.dbMod.ref(firebaseCtx.db, `${base}/${collection}/${id}`));
  }
}

async function saveConfigSection(section, data) {
  saveLocalState();
  if (firebaseCtx && session?.mode === 'firebase') {
    const vid = FIREBASE_CONFIG.vehicleId || state.config.vehicle.id;
    const path = section === 'monthlyCosts'
      ? `vehicles/${vid}/private/monthlyCosts`
      : `vehicles/${vid}/shared/${section}`;
    await firebaseCtx.dbMod.set(firebaseCtx.dbMod.ref(firebaseCtx.db, path), data);
  }
}

async function confirmShiftPayment(shiftId) {
  if (session?.role !== 'owner') return;
  const shift = state.shifts.find((s) => s.id === shiftId);
  if (!shift) return;
  const confirmed = Number(shift.amountReported) > 0 ? Number(shift.amountReported) : Number(shift.expectedRate);
  shift.amountPaid = confirmed;
  shift.status = confirmed >= Number(shift.expectedRate) ? 'paid' : 'partial';
  shift.confirmedAt = Date.now();
  await saveRecord('shifts', shift);
  renderAll();
  showToast(`Pago confirmado: ${formatCOP(confirmed)}.`);
}

async function approveDriverExpense(expenseId) {
  if (session?.role !== 'owner') return;
  const item = state.driverExpenses.find((e) => e.id === expenseId);
  if (!item) return;
  item.isApproved = true;
  await saveRecord('driverExpenses', item);
  renderAll();
  showToast('Descuento aprobado y aplicado al saldo.');
}

/* ==================== MODALES ==================== */
function openShiftReadonlyDialog(shift) {
  const km = Number(shift.odoEnd) > Number(shift.odoStart) ? `${numberFmt.format(shift.odoEnd - shift.odoStart)} km` : 'Sin cerrar';
  document.getElementById('shift-ro-content').innerHTML = `
    <div><span class="readonly-grid__label">Fecha</span><strong class="num">${escapeHtml(shift.date)}</strong></div>
    <div><span class="readonly-grid__label">Estado</span><strong>${escapeHtml(STATUS_META[shift.status]?.label ?? shift.status)}</strong></div>
    <div><span class="readonly-grid__label">Tarifa pactada</span><strong class="num">${escapeHtml(formatCOP(shift.expectedRate))}</strong></div>
    <div><span class="readonly-grid__label">Confirmado pagado</span><strong class="num">${escapeHtml(formatCOP(shift.amountPaid))}</strong></div>
    <div><span class="readonly-grid__label">Medio</span><strong>${escapeHtml(shift.paymentMethod)}</strong></div>
    <div><span class="readonly-grid__label">Km recorridos</span><strong class="num">${escapeHtml(km)}</strong></div>
    <div><span class="readonly-grid__label">Rayas gasolina</span><strong class="num">${escapeHtml(shift.fuelStart ?? '—')} → ${escapeHtml(shift.fuelEnd ?? '—')}</strong></div>
    <div><span class="readonly-grid__label">Nota</span><strong>${escapeHtml(shift.note || '—')}</strong></div>
  `;
  document.getElementById('shift-readonly-dialog').showModal();
}

function openShiftDialog(shift = null, defaultDate = getTodayIso()) {
  const isOwner = session?.role === 'owner';
  const form = document.getElementById('shift-form');
  form.reset();
  document.getElementById('shift-form-error').hidden = true;

  const statusSel = document.getElementById('shift-status-select');
  const opts = isOwner ? OWNER_SHIFT_OPTIONS : DRIVER_SHIFT_OPTIONS;
  statusSel.innerHTML = opts.map(([val, label]) => `<option value="${val}">${escapeHtml(label)}</option>`).join('');

  const date = shift?.date ?? defaultDate;
  const isPico = parseLocalDate(date).getDay() === Number(state.config.vehicle.picoYPlacaDay);
  const defaultStatus = isPico ? 'pico_placa' : isOwner ? 'paid' : 'reported';
  const statusVal = shift?.status && opts.some(([v]) => v === shift.status) ? shift.status : defaultStatus;
  const rate = shift?.expectedRate ?? (isPico ? 0 : getRateForDate(date));

  form.elements.id.value = shift?.id ?? '';
  form.elements.date.value = date;
  statusSel.value = statusVal;
  form.elements.expectedRate.value = rate;
  form.elements.expectedRate.readOnly = !isOwner;

  document.getElementById('shift-owner-paid-field').hidden = !isOwner;
  form.elements.amountPaid.value = shift?.amountPaid ?? (isOwner && statusVal === 'paid' ? rate : 0);
  form.elements.amountReported.value = shift?.amountReported ?? (!isOwner && statusVal === 'reported' ? rate : 0);
  form.elements.paymentMethod.value = shift?.paymentMethod ?? 'Nequi';
  form.elements.driverRevenue.value = shift?.driverRevenue ?? '';
  form.elements.odoStart.value = shift?.odoStart ?? getLatestOdometer();
  form.elements.odoEnd.value = shift?.odoEnd ?? '';
  form.elements.note.value = shift?.note ?? '';

  currentFuelStart = shift?.fuelStart ?? 4;
  currentFuelEnd = shift?.fuelEnd ?? 4;
  const updateGauges = () => {
    renderFuelGauge('fuel-start-gauge', 'fuel-start-label', 'fuel-start-warn', currentFuelStart, (val) => {
      currentFuelStart = val;
      updateGauges();
    });
    renderFuelGauge('fuel-end-gauge', 'fuel-end-label', 'fuel-end-warn', currentFuelEnd, (val) => {
      currentFuelEnd = val;
      updateGauges();
    });
  };
  updateGauges();

  document.getElementById('shift-dialog-title').textContent = shift
    ? (isOwner ? 'Editar turno' : 'Actualizar reporte')
    : (isOwner ? 'Registrar turno' : 'Reportar turno');
  document.getElementById('btn-delete-shift').hidden = !shift || !isOwner;
  document.getElementById('shift-dialog').showModal();
}

function openExpenseDialog(expense = null, originCollection = null) {
  const isOwner = session?.role === 'owner';
  const form = document.getElementById('expense-form');
  form.reset();

  const paidBySel = document.getElementById('expense-paidby-select');
  const options = isOwner
    ? [
        ['owner', 'Dueño (sale de mi bolsillo)'],
        ['deduct', 'Conductor adelantó (descontar de liquidación)'],
        ['driver', 'Conductor (gasto propio de él)'],
      ]
    : [
        ['driver', 'Gasto propio del conductor'],
        ['deduct', 'Adelanto (pedir descuento de liquidación)'],
      ];
  paidBySel.innerHTML = options.map(([val, label]) => `<option value="${val}">${escapeHtml(label)}</option>`).join('');

  form.elements.id.value = expense?.id ?? '';
  form.elements.originCollection.value = originCollection ?? (isOwner ? 'ownerExpenses' : 'driverExpenses');
  form.elements.date.value = expense?.date ?? getTodayIso();
  form.elements.category.value = expense?.category ?? 'Lavado y aseo';
  form.elements.amount.value = expense?.amount ?? '';
  form.elements.odometer.value = expense?.odometer ?? getLatestOdometer();
  paidBySel.value = expense?.paidBy ?? (isOwner ? 'owner' : 'driver');
  document.getElementById('expense-provision-row').hidden = !isOwner;
  form.elements.isProvisioned.checked = isOwner ? Boolean(expense?.isProvisioned) : false;
  form.elements.note.value = expense?.note ?? '';

  document.getElementById('expense-dialog-title').textContent = expense ? 'Editar gasto' : (isOwner ? 'Registrar gasto' : 'Reportar gasto');
  document.getElementById('btn-delete-expense').hidden = !expense || !isOwner;
  document.getElementById('expense-dialog').showModal();
}

function openFuelDialog(fuel = null) {
  const isOwner = session?.role === 'owner';
  const form = document.getElementById('fuel-form');
  form.reset();
  form.elements.id.value = fuel?.id ?? '';
  form.elements.date.value = fuel?.date ?? getTodayIso();
  form.elements.amount.value = fuel?.amount ?? '';
  form.elements.gallons.value = fuel?.gallons ?? '';
  form.elements.odometer.value = fuel?.odometer ?? getLatestOdometer();
  form.elements.paidBy.value = isOwner ? (fuel?.paidBy ?? 'driver') : 'driver';
  document.getElementById('fuel-paidby-field').hidden = !isOwner;
  form.elements.isFullTank.checked = Boolean(fuel?.isFullTank);
  form.elements.note.value = fuel?.note ?? '';
  document.getElementById('fuel-dialog-title').textContent = fuel ? 'Editar tanqueo' : 'Registrar tanqueo';
  document.getElementById('btn-delete-fuel').hidden = !fuel || !isOwner;
  document.getElementById('fuel-dialog').showModal();
}

function openWhatsappModal() {
  const metrics = calculateMonthMetrics(state.currentMonth);
  const [y, m] = state.currentMonth.split('-').map(Number);
  const monthName = monthFmt.format(new Date(y, m - 1, 1));
  const sign = metrics.fuelDeltaBars > 0 ? '+' : '';
  const text = [
    `Corte claro de ${monthName} — ${state.config.vehicle.name} (${state.config.vehicle.plate || 'Medellín'}):`,
    '',
    `• Días liquidables: ${metrics.billableDays}`,
    `• Pico y placa: ${metrics.picoDays}`,
    `• Total pactado: ${formatCOP(metrics.expectedIncome)}`,
    `• Confirmado pagado: ${formatCOP(metrics.receivedIncome)}`,
    metrics.reportedPendingAmount > 0 ? `• Reportado por confirmar: ${formatCOP(metrics.reportedPendingAmount)}` : null,
    metrics.approvedDeductExpenses > 0 ? `• Descuentos aprobados: ${formatCOP(metrics.approvedDeductExpenses)}` : null,
    `• Saldo pendiente: ${formatCOP(metrics.pendingBalance)}`,
    `• Balance rayas gasolina: ${sign}${metrics.fuelDeltaBars} rayas (${sign}${formatCOP(metrics.fuelDeltaValue)})`,
    '',
    'Cualquier duda la revisamos juntos. ¡Gracias!',
  ]
    .filter((line) => line !== null)
    .join('\n');

  document.getElementById('whatsapp-text').value = text;
  document.getElementById('link-open-whatsapp').href = `https://wa.me/?text=${encodeURIComponent(text)}`;
  document.getElementById('whatsapp-dialog').showModal();
}

async function toggleDemoData() {
  if (session?.role !== 'owner') return;
  const hasDemo =
    state.shifts.some((s) => s.isDemo) ||
    state.ownerExpenses.some((e) => e.isDemo) ||
    state.driverExpenses.some((e) => e.isDemo) ||
    state.fuelLogs.some((f) => f.isDemo);

  if (hasDemo) {
    state.shifts = state.shifts.filter((s) => !s.isDemo);
    state.ownerExpenses = state.ownerExpenses.filter((e) => !e.isDemo);
    state.driverExpenses = state.driverExpenses.filter((e) => !e.isDemo);
    state.fuelLogs = state.fuelLogs.filter((f) => !f.isDemo);
    saveLocalState();
    renderAll();
    showToast('Datos de ejemplo eliminados.');
    return;
  }

  const [y, m] = state.currentMonth.split('-').map(Number);
  const maxDay = Math.min(10, new Date(y, m, 0).getDate());
  let odo = Number(state.config.vehicle.initialOdometer) || 45000;
  for (let d = 1; d <= maxDay; d += 1) {
    const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const isPico = new Date(y, m - 1, d).getDay() === Number(state.config.vehicle.picoYPlacaDay);
    if (isPico) {
      state.shifts.push({
        id: createId('demo_s'), date: iso, status: 'pico_placa', expectedRate: 0, amountPaid: 0, amountReported: 0,
        paymentMethod: 'Nequi', odoStart: odo, odoEnd: odo, fuelStart: 5, fuelEnd: 5, note: 'Día sin cobro', isDemo: true,
      });
    } else {
      const km = 155 + (d % 4) * 12;
      const status = d === 6 ? 'partial' : d === 8 ? 'reported' : d === 9 ? 'pending' : 'paid';
      const paid = status === 'paid' ? 60000 : status === 'partial' ? 40000 : 0;
      const reported = status === 'reported' ? 60000 : paid;
      state.shifts.push({
        id: createId('demo_s'), date: iso, status, expectedRate: 60000, amountPaid: paid, amountReported: reported,
        paymentMethod: d % 2 === 0 ? 'Nequi' : 'Efectivo', odoStart: odo, odoEnd: odo + km,
        fuelStart: 5, fuelEnd: d === 6 ? 4 : 5, note: status === 'reported' ? 'Comprobante enviado' : 'Turno demo', isDemo: true,
      });
      odo += km;
    }
  }
  state.ownerExpenses.push(
    { id: createId('demo_oe'), date: `${state.currentMonth}-03`, category: 'Lavado y aseo', amount: 22000, odometer: odo - 300, paidBy: 'owner', isProvisioned: false, note: 'Lavado general', isDemo: true },
    { id: createId('demo_oe'), date: `${state.currentMonth}-08`, category: 'Aceite y filtros', amount: 145000, odometer: odo, paidBy: 'owner', isProvisioned: true, note: 'Cambio preventivo', isDemo: true }
  );
  state.driverExpenses.push(
    { id: createId('demo_de'), date: `${state.currentMonth}-07`, category: 'Comparendo / Pinchazo', amount: 15000, odometer: odo - 120, paidBy: 'deduct', isApproved: false, isProvisioned: false, note: 'Despinche adelantado', isDemo: true }
  );
  state.fuelLogs.push(
    { id: createId('demo_f'), date: `${state.currentMonth}-02`, amount: 113750, gallons: 7, odometer: odo - 540, paidBy: 'driver', isFullTank: true, note: 'Llenado base', isDemo: true },
    { id: createId('demo_f'), date: `${state.currentMonth}-07`, amount: 162510, gallons: 10, odometer: odo - 20, paidBy: 'driver', isFullTank: true, note: 'Consumo real ciudad', isDemo: true }
  );
  saveLocalState();
  renderAll();
  showToast('Demo cargado (incluye 1 turno y 1 adelanto por confirmar).');
}

function downloadBlob(content, filename, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

function exportCsv() {
  const header = ['Tipo', 'Fecha', 'Estado/Categoria', 'Pactado/Valor', 'Confirmado', 'Reportado', 'Medio/Quien', 'KmInicio', 'KmFin', 'Nota'];
  const rows = [
    ...state.shifts.map((s) => ['Turno', s.date, STATUS_META[s.status]?.label ?? s.status, s.expectedRate, s.amountPaid, s.amountReported ?? 0, s.paymentMethod, s.odoStart ?? '', s.odoEnd ?? '', s.note ?? '']),
    ...state.ownerExpenses.map((e) => ['Gasto Dueño', e.date, e.category, e.amount, '', '', 'Dueño', e.odometer ?? '', '', e.note ?? '']),
    ...state.driverExpenses.map((e) => ['Gasto Conductor', e.date, e.category, e.amount, e.isApproved ? 'Aprobado' : 'Pendiente', '', PAID_BY_LABELS[e.paidBy] ?? e.paidBy, e.odometer ?? '', '', e.note ?? '']),
    ...state.fuelLogs.map((f) => ['Gasolina', f.date, `${f.gallons} gal`, f.amount, '', '', PAID_BY_LABELS[f.paidBy] ?? f.paidBy, f.odometer ?? '', '', f.note ?? '']),
  ];
  const csv = [header, ...rows]
    .map((line) => line.map((cell) => `"${String(cell).replaceAll('"', '""')}"`).join(','))
    .join('\n');
  downloadBlob(`\uFEFF${csv}`, `kwid-control-${state.currentMonth}.csv`, 'text/csv;charset=utf-8;');
  showToast('CSV exportado.');
}

/* ==================== FIREBASE AUTH & SYNC POR ROL ==================== */
function clearCloudListeners() {
  for (const unsub of cloudUnsubscribes) unsub();
  cloudUnsubscribes = [];
}

async function initFirebaseIfNeeded() {
  if (!isFirebaseConfigured()) return false;
  if (firebaseCtx) return true;
  const v = FIREBASE_CONFIG.sdkVersion || '10.14.1';
  const [appMod, authMod, dbMod] = await Promise.all([
    import(`https://www.gstatic.com/firebasejs/${v}/firebase-app.js`),
    import(`https://www.gstatic.com/firebasejs/${v}/firebase-auth.js`),
    import(`https://www.gstatic.com/firebasejs/${v}/firebase-database.js`),
  ]);
  const app = appMod.initializeApp(FIREBASE_CONFIG);
  const auth = authMod.getAuth(app);
  const db = dbMod.getDatabase(app);
  firebaseCtx = { auth, db, authMod, dbMod };

  authMod.onAuthStateChanged(auth, async (user) => {
    clearCloudListeners();
    if (!user) {
      session = null;
      applySessionUI();
      return;
    }

    const vid = FIREBASE_CONFIG.vehicleId || 'kwid-2022';
    const rolesRef = dbMod.ref(db, `vehicles/${vid}/roles`);
    let roleData = (await dbMod.get(rolesRef)).val();

    if (!roleData && FIREBASE_CONFIG.ownerUid === user.uid) {
      roleData = { ownerUid: user.uid, driverUid: FIREBASE_CONFIG.driverUid || '' };
      await dbMod.set(rolesRef, roleData);
      await dbMod.set(dbMod.ref(db, `vehicles/${vid}/shared/profile`), state.config.vehicle);
      await dbMod.set(dbMod.ref(db, `vehicles/${vid}/shared/alerts`), state.config.alerts);
      await dbMod.set(dbMod.ref(db, `vehicles/${vid}/shared/rates`), toKeyedMap(state.config.rates));
      await dbMod.set(dbMod.ref(db, `vehicles/${vid}/private/monthlyCosts`), state.config.monthlyCosts);
    }

    let role = null;
    if (roleData?.ownerUid === user.uid) role = 'owner';
    else if (roleData?.driverUid === user.uid) role = 'driver';

    if (!role) {
      await authMod.signOut(auth);
      const errEl = document.getElementById('firebase-login-error');
      errEl.textContent = 'Tu cuenta no está autorizada para este vehículo.';
      errEl.hidden = false;
      return;
    }

    session = { role, mode: 'firebase', email: user.email, uid: user.uid };
    state = createInitialState();

    const sharedRef = dbMod.ref(db, `vehicles/${vid}/shared`);
    cloudUnsubscribes.push(
      dbMod.onValue(sharedRef, (snap) => {
        const s = snap.val() || {};
        if (s.profile) state.config.vehicle = { ...DEFAULT_CONFIG.vehicle, ...s.profile };
        if (s.alerts) state.config.alerts = { ...DEFAULT_CONFIG.alerts, ...s.alerts };
        if (s.rates) state.config.rates = toArray(s.rates);
        state.shifts = toArray(s.shifts);
        state.fuelLogs = toArray(s.fuelLogs);
        state.driverExpenses = toArray(s.driverExpenses);
        renderAll();
      })
    );

    if (role === 'owner') {
      const privateRef = dbMod.ref(db, `vehicles/${vid}/private`);
      cloudUnsubscribes.push(
        dbMod.onValue(privateRef, (snap) => {
          const p = snap.val() || {};
          if (p.monthlyCosts) state.config.monthlyCosts = { ...DEFAULT_CONFIG.monthlyCosts, ...p.monthlyCosts };
          state.ownerExpenses = toArray(p.ownerExpenses);
          renderAll();
        })
      );
    }

    applySessionUI();
  });

  return true;
}

/* ==================== EVENTOS ==================== */
function bindEvents() {
  // Tema claro/oscuro
  const savedTheme = localStorage.getItem(THEME_KEY) || 'light';
  document.documentElement.dataset.theme = savedTheme;
  const themeBtn = document.getElementById('btn-theme');
  themeBtn.textContent = savedTheme === 'dark' ? '☀️ Claro' : '🌙 Oscuro';
  themeBtn.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem(THEME_KEY, next);
    themeBtn.textContent = next === 'dark' ? '☀️ Claro' : '🌙 Oscuro';
  });

  // Selector de rol en login local
  document.querySelectorAll('[data-login-role]').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedLoginRole = btn.dataset.loginRole;
      document.getElementById('local-login-error').hidden = true;
      updateLoginRoleButtons();
    });
  });

  // Setup inicial de PINes locales
  document.getElementById('local-setup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('local-setup-error');
    const ownerPin = e.target.elements.ownerPin.value.trim();
    const driverPin = e.target.elements.driverPin.value.trim();
    if (ownerPin === driverPin) {
      errEl.textContent = 'Usa un PIN diferente para el Dueño y para el Conductor.';
      errEl.hidden = false;
      return;
    }
    errEl.hidden = true;
    const authData = {
      ownerHash: await hashSecret(ownerPin),
      driverHash: await hashSecret(driverPin),
    };
    localStorage.setItem(LOCAL_AUTH_KEY, JSON.stringify(authData));
    sessionStorage.setItem(SESSION_ROLE_KEY, 'owner');
    session = { role: 'owner', mode: 'local' };
    e.target.reset();
    applySessionUI();
    showToast('PINes configurados. Entraste como Dueño.');
  });

  // Login local
  document.getElementById('local-login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('local-login-error');
    const pin = e.target.elements.pin.value.trim();
    const authData = loadLocalAuth();
    const inputHash = await hashSecret(pin);
    const expected = selectedLoginRole === 'owner' ? authData?.ownerHash : authData?.driverHash;
    if (!expected || inputHash !== expected) {
      errEl.textContent = 'PIN incorrecto para el perfil seleccionado.';
      errEl.hidden = false;
      return;
    }
    errEl.hidden = true;
    e.target.reset();
    sessionStorage.setItem(SESSION_ROLE_KEY, selectedLoginRole);
    session = { role: selectedLoginRole, mode: 'local' };
    applySessionUI();
  });

  // Login Firebase
  document.getElementById('firebase-login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('firebase-login-error');
    errEl.hidden = true;
    try {
      await initFirebaseIfNeeded();
      await firebaseCtx.authMod.signInWithEmailAndPassword(
        firebaseCtx.auth,
        e.target.elements.email.value.trim(),
        e.target.elements.password.value
      );
      e.target.reset();
    } catch {
      errEl.textContent = 'Correo o contraseña inválidos, o revisa la configuración de Firebase.';
      errEl.hidden = false;
    }
  });

  // Cerrar sesión
  document.getElementById('btn-logout').addEventListener('click', async () => {
    if (session?.mode === 'firebase' && firebaseCtx) {
      await firebaseCtx.authMod.signOut(firebaseCtx.auth);
    } else {
      sessionStorage.removeItem(SESSION_ROLE_KEY);
      session = null;
      applySessionUI();
    }
  });

  // Navegación
  document.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.nav));
  });

  // Revisar reportes pendientes
  document.getElementById('btn-review-pending').addEventListener('click', () => {
    const metrics = calculateMonthMetrics(state.currentMonth);
    if (metrics.reportedShiftsCount > 0) {
      activeShiftFilter = 'reported';
      document.querySelectorAll('[data-shift-filter]').forEach((b) => {
        b.classList.toggle('chip--active', b.dataset.shiftFilter === 'reported');
      });
      switchView('shifts');
    } else {
      switchView('expenses');
    }
  });

  // Cambio de mes
  document.querySelectorAll('[data-month-step]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const [y, m] = state.currentMonth.split('-').map(Number);
      const next = new Date(y, m - 1 + Number(btn.dataset.monthStep), 1);
      state.currentMonth = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}`;
      renderAll();
    });
  });

  // Toggle Utilidad / Flujo
  document.querySelectorAll('[data-profit-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeProfitMode = btn.dataset.profitMode;
      document.querySelectorAll('[data-profit-mode]').forEach((b) => b.classList.toggle('segmented__btn--active', b === btn));
      renderAll();
    });
  });

  // Filtros de turnos dueño
  document.querySelectorAll('[data-shift-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeShiftFilter = btn.dataset.shiftFilter;
      document.querySelectorAll('[data-shift-filter]').forEach((b) => b.classList.toggle('chip--active', b === btn));
      renderAll();
    });
  });

  // Subtabs dueño
  document.querySelectorAll('[data-owner-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeOwnerSubtab = btn.dataset.ownerSubtab;
      document.querySelectorAll('[data-owner-subtab]').forEach((b) => b.classList.toggle('segmented__btn--active', b === btn));
      document.getElementById('owner-panel-expense').hidden = activeOwnerSubtab !== 'expense';
      document.getElementById('owner-panel-fuel').hidden = activeOwnerSubtab !== 'fuel';
    });
  });

  // Subtabs conductor
  document.querySelectorAll('[data-driver-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeDriverSubtab = btn.dataset.driverSubtab;
      document.querySelectorAll('[data-driver-subtab]').forEach((b) => b.classList.toggle('segmented__btn--active', b === btn));
      document.getElementById('driver-panel-shifts').classList.toggle('view--active', activeDriverSubtab === 'shifts');
      document.getElementById('driver-panel-shifts').hidden = activeDriverSubtab !== 'shifts';
      document.getElementById('driver-panel-fuel').hidden = activeDriverSubtab !== 'fuel';
      document.getElementById('driver-panel-expenses').hidden = activeDriverSubtab !== 'expenses';
    });
  });

  // Botones apertura modales
  document.getElementById('btn-demo').addEventListener('click', toggleDemoData);
  document.getElementById('btn-quick-shift').addEventListener('click', () => openShiftDialog());
  document.getElementById('btn-new-shift').addEventListener('click', () => openShiftDialog());
  document.getElementById('btn-new-expense').addEventListener('click', () => openExpenseDialog());
  document.getElementById('btn-new-fuel-owner').addEventListener('click', () => openFuelDialog());
  document.getElementById('btn-driver-quick-shift').addEventListener('click', () => openShiftDialog());
  document.getElementById('btn-driver-action-shift').addEventListener('click', () => openShiftDialog());
  document.getElementById('btn-driver-new-shift').addEventListener('click', () => openShiftDialog());
  document.getElementById('btn-driver-action-fuel').addEventListener('click', () => openFuelDialog());
  document.getElementById('btn-driver-new-fuel').addEventListener('click', () => openFuelDialog());
  document.getElementById('btn-driver-action-expense').addEventListener('click', () => openExpenseDialog());
  document.getElementById('btn-driver-new-expense').addEventListener('click', () => openExpenseDialog());
  document.querySelectorAll('[data-open-whatsapp]').forEach((btn) => btn.addEventListener('click', openWhatsappModal));

  // Cerrar modales
  document.querySelectorAll('[data-close-dialog]').forEach((btn) => {
    btn.addEventListener('click', () => document.getElementById(btn.dataset.closeDialog).close());
  });
  document.querySelectorAll('.modal').forEach((dialog) => {
    dialog.addEventListener('click', (e) => {
      if (e.target === dialog) dialog.close();
    });
  });

  // Autoajuste de campos al cambiar estado del turno
  const shiftForm = document.getElementById('shift-form');
  shiftForm.elements.status.addEventListener('change', (e) => {
    const status = e.target.value;
    const rate = getRateForDate(shiftForm.elements.date.value);
    if (status === 'pico_placa' || status === 'workshop') {
      shiftForm.elements.expectedRate.value = 0;
      shiftForm.elements.amountPaid.value = 0;
      shiftForm.elements.amountReported.value = 0;
    } else if (status === 'paid') {
      shiftForm.elements.expectedRate.value = rate;
      shiftForm.elements.amountPaid.value = rate;
    } else if (status === 'reported') {
      shiftForm.elements.expectedRate.value = rate;
      shiftForm.elements.amountReported.value = rate;
    } else if (status === 'pending') {
      shiftForm.elements.expectedRate.value = rate;
      shiftForm.elements.amountPaid.value = 0;
      shiftForm.elements.amountReported.value = 0;
    }
  });

  shiftForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const isOwner = session?.role === 'owner';
    const existingId = shiftForm.elements.id.value;
    const existing = existingId ? state.shifts.find((s) => s.id === existingId) : null;
    const date = shiftForm.elements.date.value;
    const errorEl = document.getElementById('shift-form-error');

    if (!isOwner && existing && CONFIRMED_STATUSES.has(existing.status)) {
      errorEl.textContent = 'Este turno ya fue confirmado por el dueño.';
      errorEl.hidden = false;
      return;
    }
    if (!existing && state.shifts.some((s) => s.date === date)) {
      errorEl.textContent = 'Ya existe un registro para esta fecha. Ábrelo desde el calendario para editarlo.';
      errorEl.hidden = false;
      return;
    }
    const odoStart = Number(shiftForm.elements.odoStart.value) || 0;
    const odoEnd = shiftForm.elements.odoEnd.value === '' ? null : Number(shiftForm.elements.odoEnd.value);
    if (odoEnd !== null && odoEnd < odoStart) {
      errorEl.textContent = 'El odómetro de llegada no puede ser menor al de salida.';
      errorEl.hidden = false;
      return;
    }
    errorEl.hidden = true;

    const status = shiftForm.elements.status.value;
    const safeStatus = !isOwner && CONFIRMED_STATUSES.has(status) ? 'reported' : status;
    const expectedRate = isOwner
      ? Number(shiftForm.elements.expectedRate.value) || 0
      : (safeStatus === 'pico_placa' || safeStatus === 'workshop' ? 0 : (existing?.expectedRate ?? getRateForDate(date)));

    const record = {
      id: existingId || createId('s'),
      date,
      status: safeStatus,
      expectedRate,
      amountPaid: isOwner ? Number(shiftForm.elements.amountPaid.value) || 0 : (existing?.amountPaid ?? 0),
      amountReported: Number(shiftForm.elements.amountReported.value) || 0,
      paymentMethod: shiftForm.elements.paymentMethod.value,
      driverRevenue: shiftForm.elements.driverRevenue.value ? Number(shiftForm.elements.driverRevenue.value) : null,
      odoStart,
      odoEnd,
      fuelStart: currentFuelStart,
      fuelEnd: currentFuelEnd,
      note: shiftForm.elements.note.value.trim(),
      submittedByRole: existing?.submittedByRole ?? session.role,
    };

    const idx = state.shifts.findIndex((s) => s.id === record.id);
    if (idx >= 0) state.shifts[idx] = record;
    else state.shifts.push(record);
    await saveRecord('shifts', record);
    renderAll();
    document.getElementById('shift-dialog').close();
    showToast(isOwner ? 'Turno guardado.' : 'Reporte enviado.');
  });

  document.getElementById('btn-delete-shift').addEventListener('click', async () => {
    if (session?.role !== 'owner') return;
    const id = shiftForm.elements.id.value;
    state.shifts = state.shifts.filter((s) => s.id !== id);
    await deleteRecord('shifts', id);
    renderAll();
    document.getElementById('shift-dialog').close();
    showToast('Turno eliminado.');
  });

  // Guardar gasto
  const expForm = document.getElementById('expense-form');
  expForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const isOwner = session?.role === 'owner';
    const existingId = expForm.elements.id.value;
    const originCol = expForm.elements.originCollection.value || (isOwner ? 'ownerExpenses' : 'driverExpenses');
    const paidBy = isOwner ? expForm.elements.paidBy.value : (expForm.elements.paidBy.value === 'deduct' ? 'deduct' : 'driver');
    const targetCol = paidBy === 'owner' ? 'ownerExpenses' : 'driverExpenses';

    const record = {
      id: existingId || createId(targetCol === 'ownerExpenses' ? 'oe' : 'de'),
      date: expForm.elements.date.value,
      category: expForm.elements.category.value,
      amount: Number(expForm.elements.amount.value) || 0,
      odometer: Number(expForm.elements.odometer.value) || 0,
      paidBy,
      isProvisioned: isOwner ? expForm.elements.isProvisioned.checked : false,
      isApproved: isOwner ? true : false,
      note: expForm.elements.note.value.trim(),
    };

    if (existingId && originCol !== targetCol) {
      state[originCol] = state[originCol].filter((x) => x.id !== existingId);
      await deleteRecord(originCol, existingId);
    }
    const idx = state[targetCol].findIndex((x) => x.id === record.id);
    if (idx >= 0) state[targetCol][idx] = record;
    else state[targetCol].push(record);
    await saveRecord(targetCol, record);
    renderAll();
    document.getElementById('expense-dialog').close();
    showToast(isOwner ? 'Gasto guardado.' : 'Gasto reportado.');
  });

  document.getElementById('btn-delete-expense').addEventListener('click', async () => {
    if (session?.role !== 'owner') return;
    const id = expForm.elements.id.value;
    const col = expForm.elements.originCollection.value || 'ownerExpenses';
    state[col] = state[col].filter((x) => x.id !== id);
    await deleteRecord(col, id);
    renderAll();
    document.getElementById('expense-dialog').close();
    showToast('Gasto eliminado.');
  });

  // Guardar gasolina
  const fuelForm = document.getElementById('fuel-form');
  fuelForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const isOwner = session?.role === 'owner';
    const existingId = fuelForm.elements.id.value;
    const existing = existingId ? state.fuelLogs.find((x) => x.id === existingId) : null;
    if (!isOwner && existing && existing.paidBy !== 'driver') return;

    const record = {
      id: existingId || createId('f'),
      date: fuelForm.elements.date.value,
      amount: Number(fuelForm.elements.amount.value) || 0,
      gallons: Number(fuelForm.elements.gallons.value) || 0,
      odometer: Number(fuelForm.elements.odometer.value) || 0,
      paidBy: isOwner ? fuelForm.elements.paidBy.value : 'driver',
      isFullTank: fuelForm.elements.isFullTank.checked,
      note: fuelForm.elements.note.value.trim(),
    };
    const idx = state.fuelLogs.findIndex((x) => x.id === record.id);
    if (idx >= 0) state.fuelLogs[idx] = record;
    else state.fuelLogs.push(record);
    await saveRecord('fuelLogs', record);
    renderAll();
    document.getElementById('fuel-dialog').close();
    showToast('Tanqueo guardado.');
  });

  document.getElementById('btn-delete-fuel').addEventListener('click', async () => {
    if (session?.role !== 'owner') return;
    const id = fuelForm.elements.id.value;
    state.fuelLogs = state.fuelLogs.filter((x) => x.id !== id);
    await deleteRecord('fuelLogs', id);
    renderAll();
    document.getElementById('fuel-dialog').close();
    showToast('Tanqueo eliminado.');
  });

  // Configuración (solo dueño)
  document.getElementById('costs-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (session?.role !== 'owner') return;
    for (const key of Object.keys(state.config.monthlyCosts)) {
      state.config.monthlyCosts[key] = Number(e.target.elements[key].value) || 0;
    }
    await saveConfigSection('monthlyCosts', state.config.monthlyCosts);
    renderAll();
    showToast('Costos mensuales actualizados.');
  });

  document.getElementById('alerts-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (session?.role !== 'owner') return;
    for (const key of ['nextOilOdometer', 'nextBrakesOdometer']) {
      state.config.alerts[key] = Number(e.target.elements[key].value) || 0;
    }
    for (const key of ['soatDueDate', 'insuranceDueDate', 'taxDueDate', 'rtmDueDate']) {
      state.config.alerts[key] = e.target.elements[key].value;
    }
    await saveConfigSection('alerts', state.config.alerts);
    renderAll();
    showToast('Alertas actualizadas.');
  });

  document.getElementById('rate-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (session?.role !== 'owner') return;
    const entry = {
      id: createId('rate'),
      effectiveFrom: e.target.elements.effectiveFrom.value,
      dailyRate: Number(e.target.elements.dailyRate.value) || 0,
      note: e.target.elements.note.value.trim(),
    };
    state.config.rates.push(entry);
    await saveRecord('rates', entry);
    e.target.reset();
    renderAll();
    showToast('Nueva tarifa agregada.');
  });

  document.getElementById('vehicle-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (session?.role !== 'owner') return;
    state.config.vehicle.name = e.target.elements.name.value.trim() || 'Renault Kwid 2022';
    state.config.vehicle.plate = e.target.elements.plate.value.trim().toUpperCase();
    state.config.vehicle.driverName = e.target.elements.driverName.value.trim();
    state.config.vehicle.initialOdometer = Number(e.target.elements.initialOdometer.value) || 0;
    state.config.vehicle.fuelPricePerGallon = Number(e.target.elements.fuelPricePerGallon.value) || 0;
    state.config.vehicle.picoYPlacaDay = Number(e.target.elements.picoYPlacaDay.value);
    state.config.vehicle.trialStartDate = e.target.elements.trialStartDate.value;
    state.config.vehicle.trialDurationDays = Number(e.target.elements.trialDurationDays.value) || 30;
    await saveConfigSection('profile', state.config.vehicle);
    renderAll();
    showToast('Datos del vehículo guardados.');
  });

  // Cambio de PINes locales (solo dueño)
  document.getElementById('pins-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('pins-form-error');
    const newOwnerPin = e.target.elements.newOwnerPin.value.trim();
    const newDriverPin = e.target.elements.newDriverPin.value.trim();
    const authData = loadLocalAuth() || {};
    if (!newOwnerPin && !newDriverPin) {
      errEl.textContent = 'Ingresa al menos un PIN nuevo para actualizar.';
      errEl.hidden = false;
      return;
    }
    const nextOwner = newOwnerPin ? await hashSecret(newOwnerPin) : authData.ownerHash;
    const nextDriver = newDriverPin ? await hashSecret(newDriverPin) : authData.driverHash;
    if (nextOwner === nextDriver) {
      errEl.textContent = 'El PIN de Dueño y el de Conductor deben ser distintos.';
      errEl.hidden = false;
      return;
    }
    errEl.hidden = true;
    localStorage.setItem(LOCAL_AUTH_KEY, JSON.stringify({ ownerHash: nextOwner, driverHash: nextDriver }));
    e.target.reset();
    showToast('PINes actualizados.');
  });

  // Exportar / Importar
  document.getElementById('btn-export-csv').addEventListener('click', exportCsv);
  document.getElementById('btn-export-json').addEventListener('click', () => {
    downloadBlob(JSON.stringify(state, null, 2), `kwid-control-backup-${getTodayIso()}.json`, 'application/json');
    showToast('Respaldo JSON descargado.');
  });
  document.getElementById('input-import-json').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (!parsed || !Array.isArray(parsed.shifts)) throw new Error('Formato inválido');
      state = normalizeStateShape(parsed);
      saveLocalState();
      renderAll();
      showToast('Respaldo importado.');
    } catch {
      showToast('El archivo JSON no tiene un formato válido.');
    }
    e.target.value = '';
  });

  // Copiar resumen WhatsApp
  document.getElementById('btn-copy-whatsapp').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(document.getElementById('whatsapp-text').value);
      showToast('Resumen copiado.');
    } catch {
      showToast('Selecciona el texto y cópialo manualmente.');
    }
  });
}

async function bootstrap() {
  bindEvents();
  if (isFirebaseConfigured()) {
    await initFirebaseIfNeeded();
    return;
  }
  const savedRole = sessionStorage.getItem(SESSION_ROLE_KEY);
  const authData = loadLocalAuth();
  if ((savedRole === 'owner' || savedRole === 'driver') && authData?.ownerHash && authData?.driverHash) {
    session = { role: savedRole, mode: 'local' };
  }
  applySessionUI();
}

bootstrap().catch(() => {
  showToast('Error iniciando la app. Seguimos en pantalla de acceso.');
  applySessionUI();
});
