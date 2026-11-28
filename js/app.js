/**
 * =========================================================================
 * FAMIFINANZAS - GESTIÓN FINANCIERA FAMILIAR & MOTOR MATEMÁTICO
 * Familia Gómez Rico - Desarrollado por Alex Gómez Avendaño
 * =========================================================================
 */

/**
 * CLASE PRINCIPAL DE LA APLICACIÓN
 */
class FinanceApp {
  constructor() {
    this.STORAGE_KEY = 'family_finance_data_v1';
    this.state = this.loadInitialState();
    // La app siempre abre en el mes actual (antes abría en el último mes consultado y los pagos
    // terminaban registrados en la hoja de un mes anterior).
    this.state.currentMonth = this.getTodayMonth();
    setTimeout(() => this.checkForUpdate(), 2500);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.checkForUpdate();
    });
    this.charts = {};
    this.tempAttachment = null;
    this.activeDebtSimulationId = null;
    this.activeDebtSimulatorValue = 20000;
    this.activeDebtScheduleView = 'accelerated';
    this._savingsCharts = {};

    this.init();
  }

  loadInitialState() {
    const saved = localStorage.getItem(this.STORAGE_KEY);
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        return this.normalizeAndMigrateState(parsed);
      } catch (e) {
        console.error('Error al recuperar datos locales:', e);
      }
    }

    return this.normalizeAndMigrateState(this.getDefaultInitialState());
  }

  /**
   * Estado inicial de un dispositivo nuevo: vacío. Antes traía datos de ejemplo (pagos, sueldos y nombres)
   * que se veían como reales y quedaban publicados en el código. La guía del panel ayuda a empezar.
   */
  getDefaultInitialState() {
    return {
      settings: { householdName: 'Mi Familia', currency: '$', darkMode: false },
      currentMonth: this.getSystemMonth(),
      currentTab: 'dashboard',
      people: [],
      obligations: [],
      payments: {},
      expenses: {},
      extraIncome: {},
      savingsPlans: []
    };
  }

  // Motor Centralizado de Normalización, Migración y Retrocompatibilidad
  normalizeAndMigrateState(rawState) {
    const raw = (rawState && typeof rawState === 'object') ? rawState : {};
    const today = this.getSystemMonth();
    const isMonth = m => FamiCore.isMonth(m);

    // 1. Configuración (tema oscuro, categorías que cuentan como "necesidad" en la regla 50/30/20)
    const incomingSettings = (raw.settings && typeof raw.settings === 'object') ? raw.settings : {};
    const isDarkMode = typeof incomingSettings.darkMode === 'boolean' ? incomingSettings.darkMode : incomingSettings.theme === 'dark';
    const settings = {
      householdName: 'Mi Familia',
      currency: '$',
      ...incomingSettings,
      darkMode: isDarkMode
    };
    if (!Array.isArray(settings.needsCategories)) settings.needsCategories = FamiCore.NEEDS_DEFAULT.slice();

    // 2. Integrantes (ids, ingresos, color seguro e historial de ingresos)
    const defaultColors = ['#4F46E5', '#10B981', '#F59E0B', '#EC4899', '#8B5CF6', '#06B6D4'];
    const people = (Array.isArray(raw.people) ? raw.people : []).filter(p => p && typeof p === 'object').map((p, idx) => {
      const out = {
        ...p,
        id: p.id || `p_${idx + 1}`,
        name: String(p.name || `Integrante ${idx + 1}`).trim(),
        income: typeof p.income === 'number' && !isNaN(p.income) ? p.income : (parseFloat(p.income) || 0),
        color: safeColor(p.color, defaultColors[idx % defaultColors.length])
      };
      if (Array.isArray(p.incomeHistory)) {
        out.incomeHistory = p.incomeHistory
          .filter(h => h && (isMonth(h.from) || h.from === '0000-00'))
          .map(h => ({ from: h.from, amount: parseFloat(h.amount) || 0 }))
          .sort((a, b) => (a.from < b.from ? -1 : 1));
        if (!out.incomeHistory.length) delete out.incomeHistory;
      }
      return out;
    });
    const personIds = new Set(people.map(p => p.id));

    // 3. Pagos por mes
    const payments = {};
    if (raw.payments && typeof raw.payments === 'object') {
      Object.keys(raw.payments).forEach(m => {
        if (Array.isArray(raw.payments[m])) payments[m] = raw.payments[m].filter(p => p && typeof p === 'object').map(p => ({ ...p }));
      });
    }

    // 4. Obligaciones (campos requeridos, responsable válido, deuda, mes de inicio y día de pago)
    const obligations = (Array.isArray(raw.obligations) ? raw.obligations : []).filter(o => o && typeof o === 'object').map((ob, idx) => {
      const item = { ...ob };
      if (!item.id) item.id = `ob_${idx + 1}`;
      if (!item.name) item.name = `Obligación ${idx + 1}`;
      if (!item.category) item.category = 'Varios';
      if (!['expense', 'debt', 'savings'].includes(item.type)) item.type = 'expense';
      item.amount = typeof item.amount === 'number' && !isNaN(item.amount) ? item.amount : (parseFloat(item.amount) || 0);
      if (!item.responsible || (item.responsible !== 'shared' && !personIds.has(item.responsible))) item.responsible = 'shared';
      if (item.status !== 'finished') item.status = 'active';
      if (item.paymentTiming !== 'vencido') item.paymentTiming = 'anticipado';
      if (!isMonth(item.startMonth)) item.startMonth = FamiCore.inferStartMonth(item.id, payments, today, item.paymentTiming);
      const due = parseInt(item.dueDay);
      if (due >= 1 && due <= 31) item.dueDay = due; else delete item.dueDay;
      if (item.type === 'debt') {
        const dd = (item.debtDetails && typeof item.debtDetails === 'object') ? item.debtDetails : {};
        item.debtDetails = {
          purpose: dd.purpose || item.name,
          principal: parseFloat(dd.principal) || item.amount,
          rate: parseFloat(dd.rate) || 0,
          rateType: ['EA', 'MV', 'NA'].includes(dd.rateType) ? dd.rateType : 'EA',
          term: parseInt(dd.term) || 12,
          paidTerms: Math.max(0, parseInt(dd.paidTerms) || 0)
        };
      } else {
        item.debtDetails = null;
      }
      if (item.type !== 'savings') delete item.linkedPlanId;
      return item;
    });

    // 5. Gastos variables e ingresos extra por mes
    const perMonthList = (src) => {
      const out = {};
      if (src && typeof src === 'object') {
        Object.keys(src).forEach(m => {
          if (isMonth(m) && Array.isArray(src[m])) {
            const list = src[m].filter(x => x && typeof x === 'object' && x.id).map(x => ({ ...x, amount: parseFloat(x.amount) || 0 }));
            if (list.length) out[m] = list;
          }
        });
      }
      return out;
    };
    const expenses = perMonthList(raw.expenses);
    const extraIncome = perMonthList(raw.extraIncome);

    // 6. Mes y pestaña visibles
    const currentMonth = isMonth(raw.currentMonth) ? raw.currentMonth : today;
    const currentTab = typeof raw.currentTab === 'string' ? raw.currentTab : 'dashboard';

    // 7. Metas de ahorro (retrocompatibilidad con respaldos antiguos)
    let savingsPlans = [];
    if (Array.isArray(raw.savingsPlans)) savingsPlans = raw.savingsPlans.filter(p => p && typeof p === 'object');
    else if (raw.savingsPlan && typeof raw.savingsPlan === 'object') savingsPlans = [raw.savingsPlan];

    // Respaldos v1 a v3.3 sin planes pero con obligaciones de ahorro: se sintetiza un plan anual por cada una
    if (savingsPlans.length === 0 && !Array.isArray(raw.savingsPlans)) {
      obligations.filter(ob => ob.type === 'savings').forEach((so, sIdx) => {
        const [curY] = currentMonth.split('-');
        const targetType = personIds.has(so.responsible) ? so.responsible : 'shared';
        const months = SavingsEngine.generateMonthRange(`${curY}-01`, `${curY}-12`);
        const planRes = SavingsEngine.generatePlan((so.amount || 0) * 12, months, 'uniform', 0, people, targetType);
        if (planRes.valid) {
          planRes.schedule.forEach(row => {
            const payItem = (payments[row.month] || []).find(p => p.obligationId === so.id && p.status === 'paid');
            if (payItem) { row.real = parseFloat(payItem.amount) || 0; row.realNotes = payItem.notes || ''; }
          });
        }
        savingsPlans.push({
          id: `sp_migrated_${so.id || sIdx}`, name: so.name || 'Meta de Ahorro Familiar', targetType,
          goal: (so.amount || 0) * 12, startMonth: `${curY}-01`, endMonth: `${curY}-12`, method: 'uniform',
          firstPayment: 0, active: sIdx === 0, schedule: planRes.valid ? planRes.schedule : []
        });
      });
    }

    savingsPlans = savingsPlans.map((plan, pIdx) => {
      const p = { ...plan };
      if (!p.id) p.id = `sp_${Date.now()}_${pIdx}`;
      if (!p.targetType || (p.targetType !== 'shared' && !personIds.has(p.targetType))) p.targetType = 'shared';
      if (!p.name) p.name = p.targetType === 'shared' ? 'Meta de Ahorro Familiar' : 'Meta de Ahorro Individual';
      const found = people.find(per => per.id === p.targetType);
      p.targetName = p.targetType === 'shared' ? 'Familiar (En Conjunto)' : (found ? found.name : 'Individual');
      p.goal = typeof p.goal === 'number' && !isNaN(p.goal) ? p.goal : (parseFloat(p.goal) || 0);
      const [curY] = currentMonth.split('-');
      if (!isMonth(p.startMonth)) p.startMonth = `${curY}-01`;
      if (!isMonth(p.endMonth)) p.endMonth = `${curY}-12`;
      if (!['uniform', 'arithmetic_inc', 'arithmetic_dec'].includes(p.method)) p.method = 'uniform';
      p.firstPayment = parseFloat(p.firstPayment) || 0;

      if (!Array.isArray(p.schedule) || p.schedule.length === 0) {
        const gen = (p.goal > 0 && p.startMonth <= p.endMonth)
          ? SavingsEngine.generatePlan(p.goal, SavingsEngine.generateMonthRange(p.startMonth, p.endMonth), p.method, p.firstPayment, people, p.targetType)
          : { valid: false };
        p.schedule = gen.valid ? gen.schedule : [];
      } else {
        p.schedule = p.schedule.filter(r => r && typeof r === 'object').map(row => {
          const planned = parseFloat(row.planned) || 0;
          let contributions = null;
          if (row.contributions && typeof row.contributions === 'object' && !Array.isArray(row.contributions)) {
            // Formato nuevo { idPersona: monto }: válido si corresponde exactamente a los integrantes actuales
            const keys = Object.keys(row.contributions);
            if (keys.length === people.length && keys.every(k => personIds.has(k))) {
              contributions = {};
              keys.forEach(k => { contributions[k] = parseFloat(row.contributions[k]) || 0; });
            }
          } else {
            // Formatos antiguos por posición: lista o alexAmount / karenAmount
            let arr = Array.isArray(row.contributions) ? row.contributions : null;
            if (!arr && (row.alexAmount !== undefined || row.karenAmount !== undefined)) arr = [parseFloat(row.alexAmount) || 0, parseFloat(row.karenAmount) || 0];
            if (arr && arr.length === people.length) {
              contributions = {};
              people.forEach((per, i) => { contributions[per.id] = parseFloat(arr[i]) || 0; });
            }
          }
          if (!contributions) contributions = SavingsEngine.splitContribution(planned, people, p.targetType);
          return {
            month: isMonth(row.month) ? row.month : currentMonth,
            planned,
            contributions,
            accumulated: parseFloat(row.accumulated) || 0,
            real: parseFloat(row.real) || 0,
            realNotes: row.realNotes || ''
          };
        });
      }
      p.active = Boolean(p.active);
      return p;
    });

    if (savingsPlans.length > 0) {
      const activeIdx = savingsPlans.findIndex(p => p.active);
      savingsPlans.forEach((p, i) => { p.active = (i === (activeIdx === -1 ? 0 : activeIdx)); });
    }
    // Vínculo obligación de ahorro -> meta: si la meta ya no existe, se quita
    const planIds = new Set(savingsPlans.map(p => p.id));
    obligations.forEach(o => { if (o.linkedPlanId && !planIds.has(o.linkedPlanId)) delete o.linkedPlanId; });

    return { settings, people, obligations, payments, expenses, extraIncome, savingsPlans, currentMonth, currentTab };
  }

  getSystemMonth() {
    const today = new Date();
    const y = today.getFullYear();
    const m = String(today.getMonth() + 1).padStart(2, '0');
    return `${y}-${m}`;
  }

  saveState() {
    try {
      localStorage.setItem(this.STORAGE_KEY, JSON.stringify(this.state));
    } catch (e) {
      console.error('Error al guardar datos:', e);
      this.alertDialog('Atención: El almacenamiento local está lleno. Libere espacio o descargue una copia de seguridad.' +
        (window.FamiCloud && window.FamiCloud.isConfigured() ? '\nSe intentará subir los comprobantes a la nube para liberar espacio.' : ''));
    }
    // Sincronización en la nube (js/cloud-sync.js). Se ejecuta aunque falle el guardado local.
    if (window.FamiCloud) window.FamiCloud.onLocalChange();
  }

  init() {
    this.applyTheme(this.state.settings.darkMode);
    this.setupEventListeners();
    this.setupKeyboard();
    this.ensurePaymentsForCurrentMonth();
    this.renderCurrentMonthDisplay();
    this.render();
  }

  applyTheme(isDark) {
    this.state.settings.darkMode = isDark;
    const body = document.body;
    const sunIcon = document.getElementById('theme-icon-sun');
    const moonIcon = document.getElementById('theme-icon-moon');

    if (isDark) {
      body.classList.add('dark-mode');
      if (sunIcon) sunIcon.classList.remove('hidden');
      if (moonIcon) moonIcon.classList.add('hidden');
    } else {
      body.classList.remove('dark-mode');
      if (sunIcon) sunIcon.classList.add('hidden');
      if (moonIcon) moonIcon.classList.remove('hidden');
    }
    this.saveState();
  }

  setupEventListeners() {
    // Theme Toggle
    const themeBtn = document.getElementById('theme-toggle-btn');
    if (themeBtn) {
      themeBtn.addEventListener('click', () => {
        this.applyTheme(!this.state.settings.darkMode);
        this.renderCharts();
      });
    }

    // Navigation Items
    document.querySelectorAll('.nav-item').forEach(item => {
      item.addEventListener('click', () => {
        const tab = item.getAttribute('data-tab');
        if (tab) this.switchTab(tab);
      });
    });

    // Month Selector in Payments
    const monthPicker = document.getElementById('payments-month-input');
    if (monthPicker) {
      monthPicker.value = this.state.currentMonth;
      monthPicker.addEventListener('change', (e) => {
        if (e.target.value) {
          this.state.currentMonth = e.target.value;
          this.ensurePaymentsForCurrentMonth();
          this.renderCurrentMonthDisplay();
          this.render();
        }
      });
    }

    // Filtros de Obligaciones
    document.getElementById('ob-filter-category')?.addEventListener('change', () => this.renderObligations());
    document.getElementById('ob-filter-responsible')?.addEventListener('change', () => this.renderObligations());

    // Filtros de Pagos
    document.getElementById('pay-filter-status')?.addEventListener('change', () => this.renderPayments());

    // Color picker sync
    const colorInput = document.getElementById('person-color');
    const colorVal = document.getElementById('person-color-val');
    if (colorInput && colorVal) {
      colorInput.addEventListener('input', (e) => {
        colorVal.textContent = e.target.value;
      });
    }
  }

  switchTab(tabId) {
    this.state.currentTab = tabId;
    const fab = document.querySelector('.fab');
    if (fab) {
      const fabLabel = tabId === 'people' ? 'Agregar integrante' : (tabId === 'payments' ? 'Agregar gasto variable' : 'Agregar obligación');
      fab.title = fabLabel;
      fab.setAttribute('aria-label', fabLabel);
      fab.style.display = (tabId === 'settings' || tabId === 'stats' || tabId === 'savings') ? 'none' : '';
    }

    document.querySelectorAll('.nav-item').forEach(item => {
      if (item.getAttribute('data-tab') === tabId) {
        item.classList.add('active');
      } else {
        item.classList.remove('active');
      }
    });

    document.querySelectorAll('.tab-view').forEach(view => {
      view.classList.remove('active');
    });
    const targetView = document.getElementById(`view-${tabId}`);
    if (targetView) targetView.classList.add('active');

    this.render();
  }

  handleFabClick() {
    switch (this.state.currentTab) {
      case 'people':
        this.openPersonModal();
        break;
      case 'payments':
        this.openExpenseModal();
        break;
      case 'obligations':
        this.openObligationModal();
        break;
      default:
        this.openObligationModal();
        break;
    }
  }

  changeMonth(direction) {
    const [year, month] = this.state.currentMonth.split('-').map(Number);
    const date = new Date(year, month - 1 + direction, 1);
    const newY = date.getFullYear();
    const newM = String(date.getMonth() + 1).padStart(2, '0');
    this.state.currentMonth = `${newY}-${newM}`;

    const monthPicker = document.getElementById('payments-month-input');
    if (monthPicker) monthPicker.value = this.state.currentMonth;

    this.ensurePaymentsForCurrentMonth();
    this.renderCurrentMonthDisplay();
    this.render();
  }

  /** Vuelve al mes actual. */
  goToToday() {
    this.state.currentMonth = this.getTodayMonth();
    this.ensurePaymentsForCurrentMonth();
    this.renderCurrentMonthDisplay();
    this.render();
  }

  renderCurrentMonthDisplay() {
    const formatted = this.formatMonthDisplay(this.state.currentMonth);
    const dashLbl = document.getElementById('dash-month-label');
    if (dashLbl) dashLbl.textContent = formatted;
    const isToday = this.state.currentMonth === this.getTodayMonth();
    document.querySelectorAll('.month-today-btn').forEach(b => { b.hidden = isToday; });
    const pill = document.getElementById('current-month-display');
    if (pill) {
      pill.classList.toggle('month-pill-other', !isToday);
      pill.title = isToday ? 'Mes actual' : 'Está viendo otro mes. Toque para volver al mes actual.';
    }
    const el = document.getElementById('current-month-display');
    if (el) el.textContent = formatted;
    const lbl = document.getElementById('payments-month-label');
    if (lbl) lbl.textContent = formatted;
    const picker = document.getElementById('payments-month-input');
    if (picker) picker.value = this.state.currentMonth;
  }

  formatMoney(val) {
    const num = Math.round(parseFloat(val) || 0);
    const curr = this.state.settings.currency || '$';
    return `${curr}${num.toLocaleString('es-CO', { maximumFractionDigits: 0 })}`;
  }

  /** "2026-11-05" + "14:30" -> "5 nov 2026, 2:30 p. m." */
  formatDateTime(date, time) {
    if (!date) return '';
    const [y, m, d] = String(date).split('-').map(Number);
    if (!y || !m || !d) return esc(date);
    const meses = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
    let out = `${d} ${meses[m - 1]} ${y}`;
    if (time && /^\d{1,2}:\d{2}/.test(time)) {
      let [h, min] = time.split(':').map(Number);
      const suf = h >= 12 ? 'p. m.' : 'a. m.';
      h = h % 12 || 12;
      out += `, ${h}:${String(min).padStart(2, '0')} ${suf}`;
    }
    return out;
  }

  /**
   * Descarga la última versión publicada: sube primero los cambios pendientes, borra la copia guardada
   * de la app (service worker y caché) y recarga. Los datos del navegador (localStorage) no se tocan.
   */
  async forceUpdate() {
    const btn = document.getElementById('app-update-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Actualizando...'; }
    try {
      if (window.FamiCloud && window.FamiCloud.isConfigured() && window.FamiCloud.hasPendingChanges()) {
        this.showToast('Guardando cambios pendientes antes de actualizar...', 'info');
        const r = await window.FamiCloud.saveNow();
        if (!r.ok && !(await this.confirmDialog('No se pudieron subir los cambios pendientes (' + r.message + ').\nQuedan guardados en este dispositivo. ¿Actualizar de todas formas?', { title: 'Actualizar', confirmText: 'Actualizar' }))) {
          if (btn) { btn.disabled = false; btn.textContent = 'Actualizar a la última versión'; }
          return;
        }
      }
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map(r => r.unregister()));
      }
      if (window.caches) {
        const keys = await caches.keys();
        await Promise.all(keys.map(k => caches.delete(k)));
      }
    } catch (e) {
      console.warn('Actualización: no se pudo limpiar la copia guardada', e);
    }
    const url = location.pathname + '?actualizado=' + Date.now() + location.hash;
    location.replace(url);
  }

  /** Al tocar la versión del encabezado: actualiza si hay versión nueva; si no, vuelve a revisar */
  onVersionBadgeClick() {
    if (this.updateAvailable) this.forceUpdate();
    else this.checkForUpdate().then(() => this.showToast(this.updateAvailable ? 'Hay una versión nueva disponible' : 'Tiene la última versión', 'info'));
  }

  /** Revisa si hay una versión publicada más nueva que la que está corriendo y muestra el aviso. */
  async checkForUpdate() {
    try {
      const res = await fetch('version.json?t=' + Date.now(), { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      const actual = window.FAMI_VERSION || '';
      const txt = document.getElementById('app-version-text');
      if (txt) txt.textContent = data.version && data.version !== actual
        ? `Versión instalada: ${actual} · Disponible: ${data.version}`
        : `Versión instalada: ${actual} (la más reciente)`;
      const banner = document.getElementById('update-banner');
      if (banner) banner.hidden = !(data.version && data.version !== actual);
      this.updateAvailable = !!(data.version && data.version !== actual);
      const badge = document.getElementById('app-version-badge');
      if (badge) {
        badge.textContent = this.updateAvailable ? `v${actual} · Actualizar a v${data.version}` : `v${actual} · Actualizada`;
        badge.classList.toggle('is-current', !this.updateAvailable);
        badge.classList.toggle('is-outdated', this.updateAvailable);
        badge.title = this.updateAvailable ? 'Hay una versión nueva: toque para actualizar' : 'Tiene la última versión';
      }
    } catch (e) { /* sin conexión: se revisa en la próxima apertura */ }
  }

  /** Nombre sin el parentesco entre paréntesis: "Alex (Esposo)" → "Alex" */
  shortName(name) {
    return String(name || '').replace(/\s*\([^)]*\)\s*/g, ' ').trim() || String(name || '');
  }

  /** Mes actual en formato AAAA-MM según la fecha local del dispositivo */
  getTodayMonth() {
    const t = new Date();
    return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}`;
  }

  /** true si el mes visible ya pasó (sus pendientes están vencidos) */
  isPastMonth(month) {
    const t = new Date();
    const actual = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}`;
    return String(month) < actual;
  }

  /** Muestra un aviso breve en pantalla. tipo: 'ok' | 'error' | 'info'. action opcional: { label, fn } (p. ej. "Deshacer"). */
  showToast(message, tipo = 'info', ms = 3500, action = null) {
    let box = document.getElementById('toast-container');
    if (!box) {
      box = document.createElement('div');
      box.id = 'toast-container';
      box.setAttribute('role', 'status');
      box.setAttribute('aria-live', 'polite');
      document.body.appendChild(box);
    }
    const t = document.createElement('div');
    t.className = `toast toast-${tipo}`;
    const txt = document.createElement('span');
    txt.textContent = message;
    t.appendChild(txt);
    const hide = () => { t.classList.add('toast-hide'); setTimeout(() => t.remove(), 400); };
    if (action && typeof action.fn === 'function') {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'toast-action';
      b.textContent = action.label || 'Aceptar';
      b.addEventListener('click', () => { hide(); action.fn(); });
      t.appendChild(b);
    }
    box.appendChild(t);
    setTimeout(hide, ms);
  }

  /**
   * Ventana de confirmación propia (reemplaza confirm/alert del navegador).
   * Devuelve una promesa: true = botón principal, false = botón secundario, null = cerrada con Esc o la X.
   * opts: { title, confirmText, cancelText, danger, alertOnly }
   */
  confirmDialog(message, opts = {}) {
    return new Promise(resolve => {
      const prevFocus = document.activeElement;
      const overlay = document.createElement('div');
      overlay.className = 'modal-overlay active app-dialog';
      overlay.setAttribute('role', 'alertdialog');
      overlay.setAttribute('aria-modal', 'true');
      overlay.innerHTML = `
        <div class="modal-card app-dialog-card">
          <div class="modal-header"><h3 class="app-dialog-title"></h3>
            <button type="button" class="icon-btn modal-close" aria-label="Cerrar" data-r="null">&times;</button></div>
          <div class="app-dialog-msg"></div>
          <div class="modal-footer">
            ${opts.alertOnly ? '' : '<button type="button" class="btn btn-secondary" data-r="false"></button>'}
            <button type="button" class="btn ${opts.danger ? 'btn-danger' : 'btn-primary'}" data-r="true"></button>
          </div>
        </div>`;
      overlay.querySelector('.app-dialog-title').textContent = opts.title || (opts.alertOnly ? 'Aviso' : 'Confirmar');
      overlay.querySelector('.app-dialog-msg').textContent = message;
      overlay.querySelector('[data-r="true"]').textContent = opts.confirmText || (opts.alertOnly ? 'Entendido' : 'Aceptar');
      const cancelBtn = overlay.querySelector('[data-r="false"]');
      if (cancelBtn) cancelBtn.textContent = opts.cancelText || 'Cancelar';
      const finish = (val) => {
        overlay.remove();
        if (prevFocus && prevFocus.focus) try { prevFocus.focus(); } catch (e) { /* elemento ya no existe */ }
        resolve(opts.alertOnly ? true : val);
      };
      overlay.addEventListener('click', ev => {
        const b = ev.target.closest('[data-r]');
        if (b) finish(b.dataset.r === 'true' ? true : b.dataset.r === 'false' ? false : null);
        else if (ev.target === overlay) finish(null);
      });
      overlay._dialogClose = () => finish(null);
      document.body.appendChild(overlay);
      overlay.querySelector('[data-r="true"]').focus();
    });
  }

  /** Aviso con un solo botón (reemplaza alert). */
  alertDialog(message, title = 'Aviso') {
    return this.confirmDialog(message, { title, alertOnly: true });
  }

  /** Abre una ventana modal y lleva el foco al primer campo (accesibilidad con teclado). */
  openModal(modalId) {
    const m = document.getElementById(modalId);
    if (!m) return;
    this._modalReturnFocus = document.activeElement;
    m.classList.add('active');
    m.setAttribute('role', 'dialog');
    m.setAttribute('aria-modal', 'true');
    setTimeout(() => {
      const first = m.querySelector('input:not([type=hidden]):not([disabled]), select, textarea, button:not(.modal-close)');
      if (first) try { first.focus({ preventScroll: true }); } catch (e) { first.focus(); }
    }, 30);
  }

  /** Esc cierra la ventana activa y Tab no se sale de ella. */
  setupKeyboard() {
    document.addEventListener('keydown', ev => {
      const actives = [...document.querySelectorAll('.modal-overlay.active')];
      const top = actives[actives.length - 1];
      if (!top) return;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        if (top._dialogClose) top._dialogClose();
        else this.closeModal(top.id);
      } else if (ev.key === 'Tab') {
        const f = [...top.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
          .filter(el => el.offsetParent !== null);
        if (!f.length) return;
        const first = f[0], last = f[f.length - 1];
        if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last.focus(); }
        else if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus(); }
        else if (!top.contains(document.activeElement)) { ev.preventDefault(); first.focus(); }
      }
    });
  }

  /**
   * Botón Guardar de la barra superior.
   * Con nube configurada: guarda en el dispositivo y sube de inmediato.
   * Sin nube: abre el centro de respaldos JSON (comportamiento anterior).
   */
  async handleSaveClick() {
    this.saveState();
    const cloud = window.FamiCloud;
    if (!cloud || !cloud.isConfigured()) {
      this.openBackupModal();
      return;
    }
    this.showToast('Guardando en la nube...', 'info', 2000);
    const res = await cloud.saveNow();
    if (res.ok) this.showToast('Guardado en la nube. Versión ' + res.version + '.', 'ok');
    else this.showToast(res.message, res.offline ? 'info' : 'error', 6000);
  }

  /** Marca un pago pendiente como pagado hoy reutilizando el formulario completo (misma lógica de guardado). */
  /**
   * "Marcar pagado" desde las listas: un solo toque, sin confirmaciones dobles.
   * Si la obligación es compartida y no se sabe quién pagó, abre el formulario para elegirlo
   * (se necesita para la liquidación de "quién le debe a quién").
   */
  quickPay(paymentId) {
    const month = this.state.currentMonth;
    const pay = (this.state.payments[month] || []).find(p => p.id === paymentId);
    if (!pay) return;
    const ob = this.state.obligations.find(o => o.id === pay.obligationId);
    const payer = pay.paidBy || (ob && ob.responsible !== 'shared' ? ob.responsible : '') || (this.state.people.length === 1 ? this.state.people[0].id : '');
    if (!payer) {
      this.openPaymentModal(paymentId);
      document.getElementById('pay-status').value = 'paid';
      this.showToast('Elija quién pagó y guarde.', 'info');
      document.getElementById('pay-paid-by')?.focus();
      return;
    }
    const now = new Date();
    const before = { ...pay };
    const res = this.applyPaymentChange(month, paymentId, {
      status: 'paid', date: FamiCore.todayDate(now), time: now.toTimeString().slice(0, 5), paidBy: payer
    });
    if (!res) return;
    this.saveState();
    this.render();
    this.showToast(`Pagado: ${ob ? ob.name : 'obligación'} por ${this.formatMoney(pay.amount)}.`, 'ok', 6000, {
      label: 'Deshacer',
      fn: () => {
        // Se revierte el pago: vuelve a pendiente (y se deshacen cuota de deuda y ahorro vinculado)
        const loc = res.month;
        this.applyPaymentChange(loc, paymentId, { status: 'pending', date: '', time: '', paidBy: before.paidBy || '' }, month);
        this.saveState();
        this.render();
      }
    });
  }

  // Cálculos Financieros Generales (siempre referidos a un mes: el visible si no se indica)

  /** Ingreso base de una persona en el mes (respeta su historial de cambios de ingreso). */
  getPersonIncome(person, month = this.state.currentMonth) {
    return FamiCore.incomeForMonth(person, month);
  }

  /** Ingresos extra del mes (primas, bonos, ventas...). */
  getExtraIncomeTotal(month = this.state.currentMonth) {
    return ((this.state.extraIncome || {})[month] || []).reduce((s, x) => s + (parseFloat(x.amount) || 0), 0);
  }

  /** Ingreso total del mes: ingresos base de cada integrante + ingresos extra. */
  getTotalIncome(month = this.state.currentMonth, includeExtra = true) {
    const base = this.state.people.reduce((acc, p) => acc + this.getPersonIncome(p, month), 0);
    return base + (includeExtra ? this.getExtraIncomeTotal(month) : 0);
  }

  /** % de participación de una persona (sobre ingresos base, sin extras) en el mes. */
  getPersonSharePercentage(personId, month = this.state.currentMonth) {
    return (FamiCore.ratiosForMonth(this.state.people, month)[personId] || 0) * 100;
  }

  /** Obligaciones que cuentan en el presupuesto de un mes (desde su inicio y hasta que finalizaron). */
  getActiveObligations(month = this.state.currentMonth) {
    return this.state.obligations.filter(ob => FamiCore.isObligationActiveInMonth(ob, month));
  }

  getMonthExpenses(month = this.state.currentMonth) {
    return (this.state.expenses || {})[month] || [];
  }

  isNeedCategory(category) {
    const needs = this.state.settings.needsCategories || FamiCore.NEEDS_DEFAULT;
    return needs.includes(category);
  }

  calculateFinancialHealth(month = this.state.currentMonth) {
    const totalIncome = this.getTotalIncome(month);
    const extraIncome = this.getExtraIncomeTotal(month);

    let fixedExpenses = 0;
    let totalSavings = 0;
    let totalDebts = 0;
    let needsExpenses = 0;
    let wantsExpenses = 0;

    let totalFinishedDebts = 0;
    let totalFinishedDebtAmount = 0;
    let monthlyCashflowLiberated = 0;
    const finishedDebtsList = [];

    // Deudas ya canceladas (para el reconocimiento del asesor)
    this.state.obligations.forEach(ob => {
      if (ob.status === 'finished' && ob.type === 'debt') {
        const amount = parseFloat(ob.amount) || 0;
        totalFinishedDebts++;
        const principal = ob.debtDetails?.principal || 0;
        totalFinishedDebtAmount += (principal > 0 ? principal : amount);
        monthlyCashflowLiberated += amount;
        finishedDebtsList.push(ob);
      }
    });

    // Presupuesto del mes: solo obligaciones vigentes en ese mes
    this.getActiveObligations(month).forEach(ob => {
      const amount = parseFloat(ob.amount) || 0;
      if (ob.type === 'savings') {
        totalSavings += amount;
      } else if (ob.type === 'debt') {
        totalDebts += amount;
      } else {
        fixedExpenses += amount;
        if (this.isNeedCategory(ob.category)) needsExpenses += amount; else wantsExpenses += amount;
      }
    });

    // Gastos variables del mes (mercado extra, gastos del día a día)
    let variableExpenses = 0;
    this.getMonthExpenses(month).forEach(ex => {
      const amount = parseFloat(ex.amount) || 0;
      variableExpenses += amount;
      if (this.isNeedCategory(ex.category)) needsExpenses += amount; else wantsExpenses += amount;
    });

    const totalExpenses = fixedExpenses + variableExpenses;
    const totalOutflow = totalExpenses + totalDebts + totalSavings;
    const remaining = totalIncome - totalOutflow;

    const pct = v => (totalIncome > 0 ? (v / totalIncome) * 100 : 0);
    const dtiRatio = pct(totalDebts);
    const savingsRatio = pct(totalSavings);
    const needsRatio = pct(needsExpenses);
    const wantsRatio = pct(wantsExpenses);
    const savingsAndDebtsRatio = pct(totalSavings + totalDebts);

    let statusText = 'Saludable';
    let statusClass = 'badge-paid';
    let statusDesc = 'Sus ingresos cubren cómodamente los gastos y metas de ahorro.';

    if (totalIncome === 0) {
      statusText = 'Sin Ingresos';
      statusClass = 'badge-pending';
      statusDesc = 'Registre los ingresos de los integrantes del hogar.';
    } else if (remaining < 0) {
      statusText = 'Déficit';
      statusClass = 'badge-expense';
      statusDesc = 'Los compromisos del mes superan los ingresos.';
    } else if (dtiRatio > 30) {
      statusText = 'Alerta de Deuda';
      statusClass = 'badge-pending';
      statusDesc = `Las deudas consumen el ${dtiRatio.toFixed(1)}% de los ingresos; lo prudente es máximo 30%.`;
    } else if (savingsRatio < 10) {
      statusText = 'Ajustado';
      statusClass = 'badge-pending';
      statusDesc = 'El margen de ahorro es inferior al 10% recomendado.';
    }

    return {
      month,
      totalIncome,
      extraIncome,
      fixedExpenses,
      variableExpenses,
      totalExpenses,
      totalSavings,
      totalDebts,
      totalOutflow,
      remaining,
      dtiRatio,
      savingsRatio,
      needsRatio,
      wantsRatio,
      savingsAndDebtsRatio,
      statusText,
      statusClass,
      statusDesc,
      totalFinishedDebts,
      totalFinishedDebtAmount,
      monthlyCashflowLiberated,
      finishedDebtsList
    };
  }

  generateFinancialDiagnosis(calcs) {
    let score = 100;
    const criticals = [];
    const strengths = [];
    const advice = [];
    const curr = this.state.settings.currency;

    if (calcs.totalIncome === 0) {
      return {
        score: 0,
        criticals: ['No se han registrado ingresos familiares.'],
        strengths: [],
        advice: [{ title: 'Registro Inicial', text: 'Ingrese los integrantes y sus sueldos mensuales para activar el análisis.' }]
      };
    }

    // 1. Evaluación de Flujo de Caja (Superávit / Déficit)
    if (calcs.remaining < 0) {
      score -= 35;
      criticals.push(`Déficit Presupuestal Mensual: Faltan ${this.formatMoney(Math.abs(calcs.remaining))} para cubrir los compromisos del mes.`);
      advice.push({
        title: 'Plan de Choque Inmediato',
        text: 'Ajuste los gastos de estilo de vida no esenciales (entretenimiento, compras discrecionales) hasta nivelar el flujo de caja positivo.'
      });
    } else if (calcs.remaining === 0) {
      score -= 15;
      criticals.push('Presupuesto al Límite: El hogar gasta exactamente el 100% de lo que ingresa sin colchón de imprevistos.');
      advice.push({
        title: 'Crear Colchón Operativo',
        text: 'Procure dejar un margen libre de al menos el 5% de los ingresos para imprevistos menores de liquidez diaria.'
      });
    } else {
      strengths.push(`Superávit Operativo Positivo: El hogar conserva un margen libre mensual de ${this.formatMoney(calcs.remaining)}.`);
    }

    // 2. Evaluación de Endeudamiento (DTI)
    if (calcs.dtiRatio > 35) {
      score -= 25;
      criticals.push(`Nivel de Endeudamiento Crítico (DTI: ${calcs.dtiRatio.toFixed(1)}%): Se encuentra por encima del umbral máximo de seguridad financiera (&le; 30%).`);
      advice.push({
        title: 'Estrategia de Desendeudamiento Acelerado',
        text: 'Utilice el simulador de amortización en el módulo de obligaciones para programar abonos extraordinarios a capital y reducir el plazo de sus créditos.'
      });
    } else if (calcs.dtiRatio > 30) {
      score -= 10;
      criticals.push(`Nivel de Deuda Elevado: El ${calcs.dtiRatio.toFixed(1)}% de los ingresos se destina a deudas. Mantener monitoreo estricto.`);
    } else if (calcs.dtiRatio > 0) {
      strengths.push(`Endeudamiento Saludable: Las deudas representan el ${calcs.dtiRatio.toFixed(1)}% de los ingresos, dentro del margen prudencial (&le; 30%).`);
    } else {
      strengths.push('Hogar Libre de Deudas Financieras: El 100% de los ingresos se destina al sustento, bienestar y capitalización.');
    }

    // Evaluación de Deudas Finalizadas (Elogio personalizado)
    if (calcs.totalFinishedDebts > 0) {
      score = Math.min(100, score + 10); // Bonus por desendeudamiento
      let praiseDetails = '';
      calcs.finishedDebtsList.forEach(ob => {
        let personPraise = 'la familia';
        if (ob.responsible !== 'shared') {
          const p = this.state.people.find(x => x.id === ob.responsible);
          if (p) personPraise = p.name;
        }
        praiseDetails += `<li>👏 <strong>${esc(ob.name)}:</strong> Felicidades a <strong>${esc(personPraise)}</strong> por cancelar esta deuda, liberando ${this.formatMoney(ob.amount)}/mes.</li>`;
      });
      
      strengths.push(`
        <strong>🏆 ¡Logro de Desendeudamiento!</strong> Han liquidado históricamente ${calcs.totalFinishedDebts} deudas por un valor estimado de ${this.formatMoney(calcs.totalFinishedDebtAmount)}, liberando un total de ${this.formatMoney(calcs.monthlyCashflowLiberated)} de flujo de caja mensual.
        <ul style="margin-top: 5px; list-style: none; padding-left: 0;">${praiseDetails}</ul>
      `);
    }

    // 3. Evaluación de Tasa de Ahorro e Inversión
    if (calcs.savingsRatio >= 20) {
      strengths.push(`Tasa de Ahorro Excelente: El hogar ahorra/invierte el ${calcs.savingsRatio.toFixed(1)}% de sus ingresos, cumpliendo la meta estándar de independencia financiera.`);
    } else if (calcs.savingsRatio >= 10) {
      strengths.push(`Hábito de Ahorro Positivo: El hogar destina el ${calcs.savingsRatio.toFixed(1)}% al ahorro.`);
      advice.push({
        title: 'Optimización de la Tasa de Ahorro',
        text: `Intente incrementar gradualmente su ahorro del ${calcs.savingsRatio.toFixed(1)}% al 20% destinando una porción de bonificaciones o reduciendo gastos hormiga.`
      });
    } else if (calcs.savingsRatio > 0) {
      score -= 10;
      criticals.push(`Ahorro Insuficiente: Solo se destina el ${calcs.savingsRatio.toFixed(1)}% al ahorro. Se recomienda como mínimo el 10% al 20%.`);
    } else {
      score -= 20;
      criticals.push('No hay asignación de ahorro o inversión mensual registrada.');
      advice.push({
        title: 'Regla "Páguese a Usted Primero"',
        text: `Reserve automáticamente al menos el 10% de los ingresos (${this.formatMoney(calcs.totalIncome * 0.1)}) al inicio de cada mes antes de ejecutar los demás gastos.`
      });
    }

    // 4. Diagnóstico Estructural Regla 50/30/20
    advice.push({
      title: 'Diagnóstico Estructural (Regla 50/30/20)',
      text: `Su distribución actual es: Necesidades Básicas ${calcs.needsRatio.toFixed(1)}% (meta: &le; 50%), Estilo de Vida ${calcs.wantsRatio.toFixed(1)}% (meta: &le; 30%), Ahorros/Deudas ${calcs.savingsAndDebtsRatio.toFixed(1)}% (meta: &ge; 20%).`
    });

    score = Math.max(10, Math.min(100, score));

    return {
      score,
      criticals,
      strengths,
      advice
    };
  }

  getTargetMonth(monthStr, timing) {
    if (timing === 'vencido') {
      const [year, month] = monthStr.split('-');
      let d = new Date(parseInt(year), parseInt(month) - 1, 1);
      d.setMonth(d.getMonth() - 1);
      const y = d.getFullYear();
      const m = (d.getMonth() + 1).toString().padStart(2, '0');
      return `${y}-${m}`;
    }
    return monthStr;
  }

  /**
   * Prepara la hoja de pagos del mes visible:
   * - crea el pendiente de cada obligación que aplica en ese mes (desde su mes de inicio, sin finalizar);
   * - quita pendientes que ya no aplican (obligación finalizada, eliminada o que aún no había empezado);
   * - mantiene el monto y el responsable de los pendientes automáticos al día con la obligación.
   * Solo guarda (y sube a la nube) si algo cambió: navegar por meses ya no genera cambios falsos.
   */
  ensurePaymentsForCurrentMonth() {
    const month = this.state.currentMonth;
    const original = this.state.payments[month];
    const before = JSON.stringify(original || null);
    let list = (original || []).map(p => ({ ...p }));
    const obById = {};
    this.state.obligations.forEach(o => { obById[o.id] = o; });

    list = list.filter(p => {
      if (p.status !== 'pending') return true; // los pagos realizados nunca se tocan
      const ob = obById[p.obligationId];
      if (!ob) return !FamiCore.isUntouchedPending(p);
      if (ob.status === 'finished') return false;
      const target = this.getTargetMonth(month, ob.paymentTiming);
      if (!FamiCore.isObligationActiveInMonth(ob, target)) return !FamiCore.isUntouchedPending(p);
      return true;
    });

    this.state.obligations.forEach(ob => {
      if (ob.status === 'finished') return;
      const targetMonth = this.getTargetMonth(month, ob.paymentTiming);
      if (!FamiCore.isObligationActiveInMonth(ob, targetMonth)) return;

      const targetPayments = targetMonth === month ? list : (this.state.payments[targetMonth] || []);
      if (targetPayments.some(p => p.obligationId === ob.id && p.status === 'paid')) {
        // La cuota de ese periodo ya está pagada: no hace falta un pendiente en el mes visible
        list = list.filter(p => !(p.obligationId === ob.id && p.status === 'pending'));
        return;
      }

      const existing = list.find(p => p.obligationId === ob.id);
      if (!existing) {
        list.push({
          // Id determinístico: dos dispositivos que abren el mismo mes generan el mismo registro pendiente
          id: `pay_${month}_${ob.id}`,
          obligationId: ob.id,
          status: 'pending',
          date: '',
          time: '',
          paidBy: ob.responsible === 'shared' ? '' : ob.responsible,
          amount: ob.amount,
          notes: '',
          attachment: null,
        });
      } else if (existing.status === 'pending' && !existing.amountEdited) {
        // Pendiente automático: refleja el monto y responsable vigentes de la obligación
        existing.amount = ob.amount;
        if (!existing.date) existing.paidBy = ob.responsible === 'shared' ? (existing.paidBy || '') : ob.responsible;
      }
    });

    if (list.length === 0 && !original) return;
    if (JSON.stringify(list) !== before) {
      this.state.payments[month] = list;
      this.saveState();
    }
  }

  // Renderizado Principal
  render() {
    if (!this.state.savingsPlans) this.state.savingsPlans = [];
    this.renderDashboard();
    this.renderPeople();
    this.renderObligations();
    this.renderPayments();
    this.renderAdvisorAndStats();
    this.renderSettings();
    this.renderSavings();
    this.renderExpenses();
    this.renderExtraIncome();
    this.renderSettlement();
    this.renderDueAlert();
    if (this.state.currentTab === 'stats') this.renderAnnualSummary();
  }

  /** Guía de primer uso: aparece hasta que el hogar tenga integrantes, obligaciones y un primer pago. */
  renderOnboarding() {
    const box = document.getElementById('dash-onboarding');
    if (!box) return;
    const hasPeople = this.state.people.length > 0;
    const hasObs = this.state.obligations.length > 0;
    const hasPay = Object.values(this.state.payments).flat().some(p => p && p.status === 'paid');
    if (hasPeople && hasObs && hasPay) { box.innerHTML = ''; return; }
    const step = (done, text, btn) => `<li class="${done ? 'done' : ''}">${text} ${!done && btn ? btn : ''}</li>`;
    const cloudOff = !(window.FamiCloud && window.FamiCloud.isConfigured());
    box.innerHTML = `
      <div class="content-card onboarding-card margin-bottom">
        <div class="card-header"><h3>👋 Bienvenido a FAMIFINANZAS</h3></div>
        <p class="card-text">Tres pasos para empezar${cloudOff ? '. Si su familia ya usa la app, ingrese con su correo para cargar sus datos' : ''}:</p>
        <ol class="onboarding-steps">
          ${step(hasPeople, 'Agregue los integrantes del hogar y su ingreso mensual.', `<button class="btn btn-primary btn-xs" onclick="app.switchTab('people'); app.openPersonModal()">Agregar integrante</button>`)}
          ${step(hasObs, 'Registre las obligaciones del mes (arriendo, servicios, créditos, ahorro).', `<button class="btn btn-primary btn-xs" onclick="app.switchTab('obligations'); app.openObligationModal()">Agregar obligación</button>`)}
          ${step(hasPay, 'Marque los pagos a medida que los haga (con comprobante si quiere).', '')}
        </ol>
        ${cloudOff ? `<p class="card-text" style="margin-top:0.75rem;"><button class="btn btn-secondary btn-xs" onclick="FamiCloud.showGate('form')">Ingresar con mi correo</button></p>` : ''}
      </div>`;
  }

  renderDashboard() {
    const calcs = this.calculateFinancialHealth();

    const elIncome = document.getElementById('dash-income');
    const elExpenses = document.getElementById('dash-expenses');
    const elRemaining = document.getElementById('dash-remaining');
    const elSavings = document.getElementById('dash-savings');
    const elDebts = document.getElementById('dash-debts');
    const elPill = document.getElementById('dash-status-pill');
    const elDesc = document.getElementById('dash-status-desc');

    if (elIncome) elIncome.textContent = this.formatMoney(calcs.totalIncome);
    if (elExpenses) elExpenses.textContent = this.formatMoney(calcs.totalExpenses);
    if (elRemaining) {
      elRemaining.textContent = this.formatMoney(calcs.remaining);
      elRemaining.style.color = calcs.remaining >= 0 ? 'var(--text-primary)' : 'var(--danger)';
    }
    if (elSavings) elSavings.textContent = this.formatMoney(calcs.totalSavings);
    if (elDebts) elDebts.textContent = this.formatMoney(calcs.totalDebts);
    const incSub = document.getElementById('dash-income-sub');
    if (incSub) incSub.textContent = calcs.extraIncome ? `Incluye extras: ${this.formatMoney(calcs.extraIncome)}` : '';
    const expSub = document.getElementById('dash-expenses-sub');
    if (expSub) expSub.textContent = calcs.variableExpenses ? `Fijos ${this.formatMoney(calcs.fixedExpenses)} + variables ${this.formatMoney(calcs.variableExpenses)}` : '';
    this.renderOnboarding();

    // Avance de pagos del mes (barra del resumen principal)
    const mesPagos = this.state.payments[this.state.currentMonth] || [];
    const totalMes = mesPagos.reduce((a, p) => a + (parseFloat(p.amount) || 0), 0);
    const pagadoMes = mesPagos.filter(p => p.status === 'paid').reduce((a, p) => a + (parseFloat(p.amount) || 0), 0);
    const pctPagado = totalMes > 0 ? Math.min(100, (pagadoMes / totalMes) * 100) : 0;
    const bar = document.getElementById('dash-paid-bar');
    const barText = document.getElementById('dash-paid-text');
    if (bar) bar.style.width = `${pctPagado.toFixed(1)}%`;
    if (barText) {
      const pendientes = mesPagos.filter(p => p.status !== 'paid').length;
      barText.textContent = mesPagos.length === 0 ? 'Sin obligaciones para este mes.' :
        `Pagado ${this.formatMoney(pagadoMes)} de ${this.formatMoney(totalMes)} (${Math.round(pctPagado)}%)` +
        (pendientes ? ` · ${pendientes} pendiente${pendientes === 1 ? '' : 's'}` : ' · todo pagado');
    }

    if (elPill) {
      elPill.textContent = calcs.statusText;
      elPill.className = `status-pill ${calcs.statusClass}`;
    }
    if (elDesc) elDesc.textContent = calcs.statusDesc;

    // Lista de Aportes Familiares
    const peopleList = document.getElementById('dash-people-list');
    if (peopleList) {
      if (this.state.people.length === 0) {
        peopleList.innerHTML = '<p class="muted-text">No hay integrantes registrados.</p>';
      } else {
        peopleList.innerHTML = this.state.people.map(p => {
          const share = this.getPersonSharePercentage(p.id);
          return `
            <div class="person-income-row">
              <div style="display: flex; align-items: center; gap: 0.6rem;">
                <span style="width: 12px; height: 12px; border-radius: 50%; background-color: ${safeColor(p.color)};"></span>
                <strong>${esc(p.name)}</strong>
              </div>
              <div style="text-align: right;">
                <div>${this.formatMoney(this.getPersonIncome(p))}</div>
                <div class="person-share">${share.toFixed(1)}% del ingreso total</div>
              </div>
            </div>
          `;
        }).join('');
      }
    }

    // Obligaciones Pendientes del Mes
    const pendingList = document.getElementById('dash-pending-list');
    if (pendingList) {
      const monthPayments = this.state.payments[this.state.currentMonth] || [];
      // Orden: primero lo que vence antes; sin día de pago, por monto
      const obOf = p => this.state.obligations.find(o => o.id === p.obligationId);
      const dueDays = p => { const d = this.dueInfo(p, obOf(p)); return d ? d.days : 999; };
      const pending = monthPayments.filter(p => p.status === 'pending')
        .sort((a, b) => (dueDays(a) - dueDays(b)) || ((parseFloat(b.amount) || 0) - (parseFloat(a.amount) || 0)));
      const overdue = this.isPastMonth(this.state.currentMonth);

      if (pending.length === 0) {
        pendingList.innerHTML = '<p class="muted-text">¡Excelente! Todas las obligaciones de este mes están pagadas.</p>';
      } else {
        pendingList.innerHTML = pending.map(pay => {
          const ob = this.state.obligations.find(o => o.id === pay.obligationId);
          if (!ob) return '';
          return `
            <div class="item-card item-row ${overdue ? 'item-overdue' : ''}">
              <div class="row-main">
                <div class="row-text">
                  <div class="row-title"><span class="item-title">${esc(ob.name)}</span><span class="item-badge ${overdue ? 'badge-overdue' : 'badge-pending'}">${overdue ? 'Vencido' : 'Pendiente'}</span></div>
                  <div class="row-sub">${esc(ob.category)} ${this.dueTagHtml(pay, ob)}</div>
                </div>
                <div class="item-amount">${this.formatMoney(pay.amount)}</div>
              </div>
              <div class="row-actions">
                <button class="btn btn-ghost btn-xs" onclick="app.openPaymentModal('${pay.id}')">Detalles</button>
                <button class="btn btn-success btn-xs" onclick="app.quickPay('${pay.id}')">Marcar pagado</button>
              </div>
            </div>
          `;
        }).join('');
      }
    }

    this.renderCharts();
  }

  /**
   * Resumen de una persona en el mes visible:
   * - totalOwed: lo que le corresponde (sus obligaciones + su % de las compartidas + gastos variables).
   * - totalPaid: lo que realmente pagó (pagos y gastos registrados a su nombre).
   */
  getPersonFinancialSummary(personId, month = this.state.currentMonth) {
    const person = this.state.people.find(p => p.id === personId);
    if (!person) return { totalOwed: 0, totalPaid: 0, obligations: [] };
    const ratio = FamiCore.ratiosForMonth(this.state.people, month)[personId] || 0;

    let totalOwed = 0;
    const obligations = [];
    this.getActiveObligations(month).forEach(ob => {
      const amount = parseFloat(ob.amount) || 0;
      const personAmount = ob.responsible === personId ? amount : (ob.responsible === 'shared' ? amount * ratio : 0);
      if (personAmount > 0) {
        totalOwed += personAmount;
        obligations.push({ name: ob.name, category: ob.category, amount: personAmount, id: ob.id });
      }
    });
    this.getMonthExpenses(month).forEach(ex => {
      const amount = parseFloat(ex.amount) || 0;
      if (ex.shared === false) { if (ex.paidBy === personId) totalOwed += amount; }
      else totalOwed += amount * ratio;
    });

    const settle = this.getSettlement(month);
    const mine = settle.people.find(r => r.id === personId);
    return { totalOwed, totalPaid: mine ? mine.paid : 0, obligations };
  }

  /** Liquidación del mes (quién le debe a quién), con base en los pagos realizados y gastos variables. */
  getSettlement(month = this.state.currentMonth) {
    return FamiCore.computeSettlement(this.state.people, this.state.obligations,
      this.state.payments[month] || [], this.getMonthExpenses(month), FamiCore.ratiosForMonth(this.state.people, month));
  }

  renderPeople() {
    const grid = document.getElementById('people-cards-grid');
    if (!grid) return;

    const curr = this.state.settings.currency;
    if (this.state.people.length === 0) {
      grid.innerHTML = '<p class="muted-text">No hay personas registradas. Haga clic en "Agregar Persona".</p>';
      return;
    }

    grid.innerHTML = this.state.people.map(p => {
      const share = this.getPersonSharePercentage(p.id);
      const summary = this.getPersonFinancialSummary(p.id);
      const balance = Math.max(0, summary.totalOwed - summary.totalPaid);
      const balanceColor = balance <= 0 ? '#22c55e' : '#f59e0b';
      const paidPct = summary.totalOwed > 0 ? Math.min(100, (summary.totalPaid / summary.totalOwed) * 100) : 0;

      const obRows = summary.obligations.length > 0
        ? summary.obligations.map(ob => `
            <div style="display:flex;justify-content:space-between;font-size:0.8rem;padding:0.2rem 0;border-bottom:1px solid rgba(255,255,255,0.06);">
              <span style="color:var(--text-muted)">${esc(ob.name)} <em style="font-size:0.72rem;">(${esc(ob.category)})</em></span>
              <span>${curr}${ob.amount.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</span>
            </div>`).join('')
        : `<div style="font-size:0.8rem;color:var(--text-muted)">Sin obligaciones asignadas este mes.</div>`;

      return `
        <div class="person-card">
          <div class="person-card-header">
            <div class="person-avatar" style="background-color:${safeColor(p.color)};">${esc(p.name.charAt(0).toUpperCase())}</div>
            <div class="person-meta">
              <h4>${esc(p.name)}</h4>
              <span class="person-share">Participación: ${share.toFixed(1)}% del ingreso familiar</span>
            </div>
          </div>

          <div class="person-income-row">
            <span>💰 Ingreso de ${esc(this.formatMonthDisplay(this.state.currentMonth))}:</span>
            <strong>${this.formatMoney(this.getPersonIncome(p))}</strong>
          </div>

          <div style="margin:0.75rem 0;padding:0.75rem;background:rgba(255,255,255,0.04);border-radius:8px;">
            <div style="display:flex;justify-content:space-between;margin-bottom:0.4rem;">
              <span style="font-size:0.82rem;color:var(--text-muted)">📋 Le corresponde este mes:</span>
              <strong>${curr}${summary.totalOwed.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</strong>
            </div>
            <div style="display:flex;justify-content:space-between;margin-bottom:0.4rem;">
              <span style="font-size:0.82rem;color:var(--text-muted)">✅ Ha pagado (a su nombre):</span>
              <strong style="color:#22c55e;">${curr}${summary.totalPaid.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</strong>
            </div>
            <div style="display:flex;justify-content:space-between;margin-bottom:0.6rem;">
              <span style="font-size:0.82rem;color:var(--text-muted)">⏳ Pendiente:</span>
              <strong style="color:${balanceColor};">${curr}${balance.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</strong>
            </div>
            <div style="background:rgba(255,255,255,0.1);border-radius:999px;height:6px;overflow:hidden;">
              <div style="width:${paidPct.toFixed(1)}%;background:#22c55e;height:100%;border-radius:999px;transition:width 0.4s;"></div>
            </div>
            <div style="font-size:0.72rem;color:var(--text-muted);text-align:right;margin-top:3px;">${paidPct.toFixed(0)}% cubierto este mes</div>
          </div>

          <details style="margin-bottom:0.75rem;">
            <summary style="font-size:0.82rem;cursor:pointer;color:var(--text-muted);user-select:none;padding:0.25rem 0;">
              📂 Desglose de obligaciones (${summary.obligations.length})
            </summary>
            <div style="margin-top:0.5rem;padding:0.5rem;background:rgba(0,0,0,0.15);border-radius:6px;">${obRows}</div>
          </details>

          <div class="person-actions">
            <button class="btn btn-secondary btn-sm" onclick="app.openPersonModal('${p.id}')">Editar</button>
            <button class="btn btn-danger btn-sm" onclick="app.deletePerson('${p.id}')">Eliminar</button>
          </div>
        </div>
      `;
    }).join('');

    this.updatePersonSelectOptions();
  }

  updatePersonSelectOptions() {
    const selects = [
      document.getElementById('ob-filter-responsible'),
      document.getElementById('ob-responsible'),
      document.getElementById('pay-paid-by'),
      document.getElementById('ex-paid-by'),
      document.getElementById('sp-target-type')
    ];

    selects.forEach(select => {
      if (!select) return;
      const isFilter = select.id === 'ob-filter-responsible';
      const isObligation = select.id === 'ob-responsible';
      const isPayment = select.id === 'pay-paid-by' || select.id === 'ex-paid-by';
      const isSavingsTarget = select.id === 'sp-target-type';

      const currentVal = select.value;
      let html = '';

      if (isFilter) {
        html += '<option value="all">Todos los responsables</option><option value="shared">Compartido (Proporcional)</option>';
      } else if (isObligation) {
        html += '<option value="shared">Compartido (Dividido por % de ingresos)</option>';
      } else if (isPayment) {
        html += '<option value="">-- Seleccionar Persona --</option>';
      } else if (isSavingsTarget) {
        html += '<option value="shared">👨‍👩‍👧 En Conjunto (Familiar - Aporte Proporcional)</option>';
      }

      this.state.people.forEach(p => {
        if (isSavingsTarget) {
          html += `<option value="${p.id}">👤 Individual - ${esc(p.name)}</option>`;
        } else {
          html += `<option value="${p.id}">${esc(p.name)}</option>`;
        }
      });

      select.innerHTML = html;
      if (currentVal) select.value = currentVal;
    });
  }

  // Render Obligaciones (Con botón interactivo para Deudas)
  renderObligations() {
    const grid = document.getElementById('obligations-cards-grid');
    if (!grid) return;

    const catFilter = document.getElementById('ob-filter-category')?.value || 'all';
    const respFilter = document.getElementById('ob-filter-responsible')?.value || 'all';
    const statusFilter = document.getElementById('ob-filter-status')?.value || 'active';
    const curr = this.state.settings.currency;

    let filtered = this.state.obligations.filter(ob => {
      if (catFilter !== 'all' && ob.category !== catFilter) return false;
      if (respFilter !== 'all' && ob.responsible !== respFilter) return false;
      
      const currentStatus = ob.status || 'active';
      if (statusFilter !== 'all' && currentStatus !== statusFilter) return false;
      
      return true;
    });

    if (filtered.length === 0) {
      grid.innerHTML = '<p class="muted-text">No se encontraron obligaciones que coincidan con los filtros.</p>';
      return;
    }

    grid.innerHTML = filtered.map(ob => {
      let respName = 'Compartido';
      let respBreakdown = '';
      if (ob.responsible !== 'shared') {
        const p = this.state.people.find(x => x.id === ob.responsible);
        respName = p ? p.name : 'No asignado';
      } else {
        const ratios = FamiCore.ratiosForMonth(this.state.people, this.state.currentMonth);
        if (this.state.people.length) {
          respBreakdown = this.state.people.map(p => {
            const part = (ratios[p.id] || 0) * ob.amount;
            return `${esc(this.shortName(p.name))} ${this.formatMoney(part)}`;
          }).join(' · ');
        }
      }

      const isFinished = ob.status === 'finished';
      const typeBadge = isFinished ? 'badge-paid' : (ob.type === 'savings' ? 'badge-savings' : (ob.type === 'debt' ? 'badge-debt' : 'badge-expense'));
      const typeLabel = isFinished ? 'Finalizada' : (ob.type === 'savings' ? 'Ahorro' : (ob.type === 'debt' ? 'Deuda' : 'Gasto'));

      let debtLine = '';
      let debtActionBtn = '';
      if (ob.type === 'debt') {
        const dt = ob.debtDetails || {};
        const parts = [dt.purpose || 'Crédito', dt.rate ? `${dt.rate}% ${dt.rateType || 'E.A.'}` : 'tasa sin registrar'];
        if (dt.term) parts.push(`${dt.term} cuotas`);
        debtLine = `<div class="row-sub row-debt">${esc(parts.join(' · '))}</div>`;
        debtActionBtn = `<button class="btn btn-ghost btn-xs" onclick="app.openDebtAnalysisModal('${ob.id}')" title="Tabla de amortización y simulador">Amortización</button>`;
      }

      const finishedLine = isFinished && ob.finishedDate ? `<div class="row-sub">Finalizada el ${esc(ob.finishedDate)}</div>` : '';

      return `
        <div class="item-card item-row ${isFinished ? 'item-card-finished' : ''}">
          <div class="row-main">
            <div class="row-text">
              <div class="row-title"><span class="item-title">${esc(ob.name)}</span><span class="item-badge ${typeBadge}">${typeLabel}</span></div>
              <div class="row-sub">${esc(ob.category)} · ${esc(respName)}</div>
              ${respBreakdown ? `<div class="row-sub row-split">${respBreakdown}</div>` : ''}
              ${debtLine}${finishedLine}
            </div>
            <div class="item-amount ${isFinished ? 'amount-finished' : ''}">${this.formatMoney(ob.amount)}</div>
          </div>
          <div class="row-actions">
            ${debtActionBtn}
            <button class="btn btn-ghost btn-xs" onclick="app.openObligationModal('${ob.id}')">Editar</button>
            <button class="btn btn-ghost btn-xs btn-ghost-danger" onclick="app.deleteObligation('${ob.id}')" aria-label="Eliminar ${esc(ob.name)}">Eliminar</button>
          </div>
        </div>
      `;
    }).join('');
  }

  // Render Pagos
  renderPayments() {
    const grid = document.getElementById('payments-cards-grid');
    if (!grid) return;

    const monthPayments = this.state.payments[this.state.currentMonth] || [];
    const statusFilter = document.getElementById('pay-filter-status')?.value || 'all';
    const curr = this.state.settings.currency;

    let filtered = monthPayments.filter(pay => {
      if (statusFilter !== 'all' && pay.status !== statusFilter) return false;
      return true;
    });

    if (filtered.length === 0) {
      grid.innerHTML = '<p class="muted-text">No hay registros de pago para este criterio en el mes seleccionado.</p>';
      return;
    }

    grid.innerHTML = filtered.map(pay => {
      const ob = this.state.obligations.find(o => o.id === pay.obligationId);
      if (!ob) return '';

      const isPaid = pay.status === 'paid';
      const isOverdue = !isPaid && this.isPastMonth(this.state.currentMonth);
      const statusBadge = isPaid ? 'badge-paid' : (isOverdue ? 'badge-overdue' : 'badge-pending');
      const statusLabel = isPaid ? 'Pagado' : (isOverdue ? 'Vencido' : 'Pendiente');

      let paidByName = '';
      if (pay.paidBy) {
        const p = this.state.people.find(x => x.id === pay.paidBy);
        paidByName = p ? this.shortName(p.name) : pay.paidBy;
      }
      const subParts = [esc(ob.category)];
      if (isPaid && pay.date) subParts.push(this.formatDateTime(pay.date, pay.time));
      if (isPaid && paidByName) subParts.push(esc(paidByName));

      return `
        <div class="item-card item-row ${isOverdue ? 'item-overdue' : ''}">
          <div class="row-main">
            <div class="row-text">
              <div class="row-title"><span class="item-title">${esc(ob.name)}</span><span class="item-badge ${statusBadge}">${statusLabel}</span></div>
              <div class="row-sub">${subParts.join(' · ')} ${this.dueTagHtml(pay, ob)}</div>
              ${pay.notes ? `<div class="row-sub row-note">${esc(pay.notes)}</div>` : ''}
            </div>
            <div class="item-amount">${this.formatMoney(pay.amount)}</div>
          </div>
          <div class="row-actions">
            ${pay.attachment ? `<button class="btn btn-ghost btn-xs" onclick="app.viewReceipt('${pay.id}')" title="${esc(pay.attachment.name || 'Comprobante')}">Comprobante</button>` : ''}
            ${isPaid
              ? `<button class="btn btn-ghost btn-xs" onclick="app.openPaymentModal('${pay.id}')">Modificar</button>`
              : `<button class="btn btn-ghost btn-xs" onclick="app.openPaymentModal('${pay.id}')">Detalles</button>
                 <button class="btn btn-success btn-xs" onclick="app.quickPay('${pay.id}')">Marcar pagado</button>`}
          </div>
        </div>
      `;
    }).join('');
  }

  // Render Asesor y Estadísticas
  renderAdvisorAndStats() {
    const calcs = this.calculateFinancialHealth();
    const diagnosis = this.generateFinancialDiagnosis(calcs);
    const curr = this.state.settings.currency;

    const scoreVal = document.getElementById('advisor-score-val');
    if (scoreVal) scoreVal.textContent = `${diagnosis.score}/100`;

    const ruleVal = document.getElementById('metric-rule-val');
    if (ruleVal) ruleVal.textContent = `${calcs.needsRatio.toFixed(0)}% / ${calcs.wantsRatio.toFixed(0)}% / ${calcs.savingsAndDebtsRatio.toFixed(0)}%`;

    const dtiVal = document.getElementById('metric-dti-val');
    if (dtiVal) {
      dtiVal.textContent = `${calcs.dtiRatio.toFixed(1)}%`;
      dtiVal.style.color = calcs.dtiRatio <= 30 ? 'var(--success)' : 'var(--danger)';
    }

    const savingsVal = document.getElementById('metric-savings-val');
    if (savingsVal) {
      savingsVal.textContent = `${calcs.savingsRatio.toFixed(1)}%`;
      savingsVal.style.color = calcs.savingsRatio >= 15 ? 'var(--success)' : (calcs.savingsRatio > 0 ? 'var(--warning)' : 'var(--danger)');
    }

    const surplusVal = document.getElementById('metric-surplus-val');
    if (surplusVal) {
      surplusVal.textContent = `${curr}${calcs.remaining.toLocaleString('es-CO', { maximumFractionDigits: 0 })}`;
      surplusVal.style.color = calcs.remaining >= 0 ? 'var(--success)' : 'var(--danger)';
    }

    // Listas de Puntos Críticos y Fortalezas
    const critList = document.getElementById('advisor-critical-list');
    if (critList) {
      if (diagnosis.criticals.length === 0) {
        critList.innerHTML = '<li>No se detectaron alertas críticas en este periodo. ¡Excelente administración!</li>';
      } else {
        critList.innerHTML = diagnosis.criticals.map(c => `<li>${c}</li>`).join('');
      }
    }

    const strList = document.getElementById('advisor-strength-list');
    if (strList) {
      if (diagnosis.strengths.length === 0) {
        strList.innerHTML = '<li>Monitoreando ingresos y distribución de gastos para determinar fortalezas.</li>';
      } else {
        strList.innerHTML = diagnosis.strengths.map(s => `<li>${s}</li>`).join('');
      }
    }

    // Consejos y Plan Estratégico
    const adviceList = document.getElementById('advisor-advice-list');
    if (adviceList) {
      adviceList.innerHTML = diagnosis.advice.map((adv, idx) => `
        <div class="advisor-tip-item">
          <div class="tip-number">${idx + 1}</div>
          <div class="tip-content">
            <strong>${adv.title}:</strong> ${adv.text}
          </div>
        </div>
      `).join('');
    }
  }

  // Render Configuración
  renderSettings() {
    const nameInput = document.getElementById('setting-household-name');
    const currInput = document.getElementById('setting-currency');
    const familyDisp = document.getElementById('app-family-name-display');
    const name = this.state.settings.householdName || 'Mi Familia';

    // No se sobrescribe el campo mientras alguien lo está editando
    if (nameInput && document.activeElement !== nameInput) nameInput.value = name;
    if (currInput && document.activeElement !== currInput) currInput.value = this.state.settings.currency || '$';
    if (familyDisp) familyDisp.textContent = name;

    document.querySelectorAll('.curr-sym').forEach(el => {
      el.textContent = this.state.settings.currency || '$';
    });

    const grid = document.getElementById('needs-categories-grid');
    if (grid) {
      const needs = this.state.settings.needsCategories || FamiCore.NEEDS_DEFAULT;
      const cats = FamiCore.CATEGORIES.filter(c => c !== 'Pago de Deuda' && c !== 'Ahorro e Inversión');
      grid.innerHTML = cats.map(c => `
        <label><input type="checkbox" value="${esc(c)}" ${needs.includes(c) ? 'checked' : ''} onchange="app.toggleNeedCategory(this.value, this.checked)"> ${esc(c)}</label>`).join('');
    }
  }

  /** Marca o desmarca una categoría como "necesidad" para la regla 50/30/20. */
  toggleNeedCategory(category, isNeed) {
    const set = new Set(this.state.settings.needsCategories || FamiCore.NEEDS_DEFAULT);
    if (isNeed) set.add(category); else set.delete(category);
    this.state.settings.needsCategories = FamiCore.CATEGORIES.filter(c => set.has(c));
    this.saveState();
    this.render();
  }


  // Gestión de Personas (CRUD)
  openPersonModal(id = null) {
    const modal = document.getElementById('modal-person');
    const title = document.getElementById('modal-person-title');
    const idInput = document.getElementById('person-id');
    const nameInput = document.getElementById('person-name');
    const incomeInput = document.getElementById('person-income');
    const colorInput = document.getElementById('person-color');
    const colorVal = document.getElementById('person-color-val');

    if (id) {
      const p = this.state.people.find(x => x.id === id);
      if (!p) return;
      title.textContent = 'Editar Integrante';
      idInput.value = p.id;
      nameInput.value = p.name;
      incomeInput.value = p.income;
      colorInput.value = p.color || '#4F46E5';
      colorVal.textContent = p.color || '#4F46E5';
    } else {
      title.textContent = 'Agregar Integrante';
      idInput.value = '';
      nameInput.value = '';
      incomeInput.value = '';
      colorInput.value = '#4F46E5';
      colorVal.textContent = '#4F46E5';
    }

    this.openModal(modal.id);
  }

  savePerson(e) {
    e.preventDefault();
    const id = document.getElementById('person-id').value;
    const name = document.getElementById('person-name').value.trim();
    const income = parseFloat(document.getElementById('person-income').value) || 0;
    const color = safeColor(document.getElementById('person-color').value);
    if (!name) return;

    const thisMonth = this.getSystemMonth();
    if (id) {
      const idx = this.state.people.findIndex(p => p.id === id);
      if (idx !== -1) {
        const prev = this.state.people[idx];
        const person = { ...prev, id, name, income, color };
        // Cambio de ingreso: se guarda desde qué mes rige, para no reescribir los meses anteriores
        if ((parseFloat(prev.income) || 0) !== income) {
          const hist = Array.isArray(prev.incomeHistory) && prev.incomeHistory.length
            ? prev.incomeHistory.slice()
            : [{ from: '0000-00', amount: parseFloat(prev.income) || 0 }];
          const filtered = hist.filter(h => h.from !== thisMonth);
          filtered.push({ from: thisMonth, amount: income });
          person.incomeHistory = filtered.sort((a, b) => (a.from < b.from ? -1 : 1));
        }
        this.state.people[idx] = person;
      }
    } else {
      const newId = 'p_' + Math.random().toString(36).substr(2, 9);
      this.state.people.push({ id: newId, name, income, color, incomeHistory: [{ from: thisMonth, amount: income }] });
    }

    // Recalcula repartos de metas compartidas con los integrantes actuales
    this.state = this.normalizeAndMigrateState(this.state);
    this.saveState();
    this.closeModal('modal-person');
    this.render();
  }

  async deletePerson(id) {
    const person = this.state.people.find(p => p.id === id);
    if (!person) return;
    const obs = this.state.obligations.filter(o => o.responsible === id).length;
    const plans = (this.state.savingsPlans || []).filter(p => p.targetType === id).length;
    const extra = [obs ? `• ${obs} obligación(es) a su cargo pasarán a "Compartido".` : '', plans ? `• ${plans} meta(s) individual(es) pasarán a ser familiares.` : '']
      .filter(Boolean).join('\n');
    const ok = await this.confirmDialog(`¿Eliminar a ${person.name}?\n\nSe recalcularán los aportes compartidos. Los pagos que ya registró se conservan.${extra ? '\n\n' + extra : ''}`,
      { title: 'Eliminar integrante', confirmText: 'Eliminar', danger: true });
    if (!ok) return;
    this.state.people = this.state.people.filter(p => p.id !== id);
    this.state.obligations.forEach(o => { if (o.responsible === id) o.responsible = 'shared'; });
    (this.state.savingsPlans || []).forEach(p => { if (p.targetType === id) p.targetType = 'shared'; });
    this.state = this.normalizeAndMigrateState(this.state);
    this.ensurePaymentsForCurrentMonth();
    this.saveState();
    this.render();
  }

  // =========================================================
  // GESTIÓN DE OBLIGACIONES & MOTOR CONDICIONAL DE DEUDA
  // =========================================================
  handleObligationTypeChange() {
    const type = document.getElementById('ob-type').value;
    const debtBox = document.getElementById('debt-specific-fields');
    const catSelect = document.getElementById('ob-category');

    if (type === 'debt') {
      debtBox.classList.remove('hidden');
      if (catSelect) catSelect.value = 'Pago de Deuda';
    } else {
      debtBox.classList.add('hidden');
    }
    if (type === 'savings' && catSelect && catSelect.value === 'Vivienda') catSelect.value = 'Ahorro e Inversión';
    const linkGroup = document.getElementById('ob-linked-plan-group');
    if (linkGroup) linkGroup.hidden = type !== 'savings';
  }

  autoCalculateDebtQuota() {
    const principal = parseFloat(document.getElementById('ob-debt-principal').value) || 0;
    const rate = parseFloat(document.getElementById('ob-debt-rate').value) || 0;
    const rateType = document.getElementById('ob-debt-rate-type').value || 'EA';
    const term = parseInt(document.getElementById('ob-debt-term').value) || 0;
    const hint = document.getElementById('debt-calc-hint');
    const curr = this.state.settings.currency;

    if (principal <= 0 || term <= 0) {
      if (hint) hint.textContent = 'Ingrese monto de capital y plazo en meses para calcular.';
      return;
    }

    const monthlyRate = FinancialEngine.convertRateToMonthly(rate, rateType);
    const pmt = FinancialEngine.calculateFrenchPMT(principal, monthlyRate, term);

    document.getElementById('ob-amount').value = pmt.toFixed(2);
    if (hint) {
      hint.textContent = `Cuota fija calculada: ${curr}${pmt.toLocaleString('es-CO', { maximumFractionDigits: 0 })} (Tasa mensual: ${(monthlyRate * 100).toFixed(2)}%)`;
      hint.style.color = 'var(--primary)';
    }
  }

  openObligationModal(id = null) {
    const $ = x => document.getElementById(x);
    const ob = id ? this.state.obligations.find(x => x.id === id) : null;
    if (id && !ob) return;
    this.updatePersonSelectOptions();
    this.fillLinkedPlanOptions();

    $('modal-obligation-title').textContent = ob ? 'Editar Obligación' : 'Agregar Obligación';
    $('ob-id').value = ob ? ob.id : '';
    $('ob-name').value = ob ? ob.name : '';
    $('ob-category').value = ob ? ob.category : 'Vivienda';
    $('ob-type').value = ob ? (ob.type || 'expense') : 'expense';
    $('ob-amount').value = ob ? ob.amount : '';
    $('ob-responsible').value = ob ? ob.responsible : 'shared';
    $('ob-status').value = ob ? (ob.status || 'active') : 'active';
    $('ob-payment-timing').value = ob ? (ob.paymentTiming || 'anticipado') : 'anticipado';
    $('ob-start-month').value = ob ? (ob.startMonth || '') : this.state.currentMonth;
    $('ob-due-day').value = ob && ob.dueDay ? ob.dueDay : '';
    $('ob-linked-plan').value = ob && ob.linkedPlanId ? ob.linkedPlanId : '';
    $('ob-finished-date').value = ob ? (ob.finishedDate || '') : '';
    $('ob-finished-notes').value = ob ? (ob.finishedNotes || '') : '';

    const dt = (ob && ob.debtDetails) || {};
    $('ob-debt-purpose').value = dt.purpose || (ob ? 'Libre Inversión / Personal' : 'Crédito Hipotecario / Vivienda');
    $('ob-debt-principal').value = ob ? (dt.principal || ob.amount) : '';
    $('ob-debt-rate').value = dt.rate || '';
    $('ob-debt-rate-type').value = dt.rateType || 'EA';
    $('ob-debt-term').value = dt.term || '';
    $('ob-debt-paid-terms').value = dt.paidTerms || 0;
    $('debt-calc-hint').textContent = ob ? 'Parámetros cargados.' : 'Ingrese capital, tasa y plazo para autocalcular.';

    this.handleObligationTypeChange();
    this.handleObligationStatusChange();

    const toggleBtn = $('ob-modal-toggle-btn');
    if (toggleBtn) {
      if (ob) {
        const isFinished = ob.status === 'finished';
        toggleBtn.style.display = 'inline-flex';
        toggleBtn.textContent = isFinished ? '↺ Reactivar' : '✓ Marcar Finalizada';
        toggleBtn.className = isFinished ? 'btn btn-sm btn-primary' : 'btn btn-sm btn-success';
        toggleBtn.dataset.obId = ob.id;
      } else {
        toggleBtn.style.display = 'none';
      }
    }
    this.openModal('modal-obligation');
  }

  /** Opciones del selector "Registrar el pago en la meta de ahorro" */
  fillLinkedPlanOptions() {
    const sel = document.getElementById('ob-linked-plan');
    if (!sel) return;
    sel.innerHTML = '<option value="">No vincular</option>' +
      (this.state.savingsPlans || []).map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  }

  handleObligationStatusChange() {
    const statusInput = document.getElementById('ob-status');
    const finishedFields = document.getElementById('finished-specific-fields');
    if (!statusInput || !finishedFields) return;
    finishedFields.classList.toggle('hidden', statusInput.value !== 'finished');
  }

  async toggleStatusFromModal() {
    const id = document.getElementById('ob-modal-toggle-btn')?.dataset.obId;
    if (!id) return;
    if (await this.toggleObligationStatus(id)) this.closeModal('modal-obligation');
  }

  saveObligation(e) {
    e.preventDefault();
    const $ = x => document.getElementById(x);
    const id = $('ob-id').value;
    const name = $('ob-name').value.trim();
    const type = $('ob-type').value;
    const amount = parseFloat($('ob-amount').value) || 0;
    if (!name || amount <= 0) return;

    let debtDetails = null;
    if (type === 'debt') {
      debtDetails = {
        purpose: $('ob-debt-purpose').value || 'Crédito',
        principal: parseFloat($('ob-debt-principal').value) || amount,
        rate: parseFloat($('ob-debt-rate').value) || 0,
        rateType: $('ob-debt-rate-type').value || 'EA',
        term: parseInt($('ob-debt-term').value) || 12,
        paidTerms: Math.max(0, parseInt($('ob-debt-paid-terms').value) || 0)
      };
    }
    const dueDay = parseInt($('ob-due-day').value);
    const startMonth = FamiCore.isMonth($('ob-start-month').value) ? $('ob-start-month').value : this.state.currentMonth;
    const existing = id ? this.state.obligations.find(o => o.id === id) : null;
    const timing = $('ob-payment-timing').value || 'anticipado';
    // Al pasar a "mes vencido", el primer cobro corresponde al mes anterior al de inicio
    let start = startMonth;
    const timingChanged = (existing ? existing.paymentTiming : 'anticipado') !== timing;
    if (timingChanged && timing === 'vencido' && start === (existing ? existing.startMonth : this.state.currentMonth) && start >= this.state.currentMonth) {
      start = FamiCore.addMonths(start, -1);
    }

    const obData = {
      ...(existing || {}),
      id: id || ('ob_' + Math.random().toString(36).substr(2, 9)),
      name,
      category: $('ob-category').value,
      type,
      amount,
      responsible: $('ob-responsible').value,
      status: $('ob-status').value || 'active',
      paymentTiming: timing, // antes se leía pero no se guardaba
      startMonth: start,
      finishedDate: $('ob-finished-date').value || '',
      finishedNotes: $('ob-finished-notes').value || '',
      debtDetails
    };
    if (dueDay >= 1 && dueDay <= 31) obData.dueDay = dueDay; else delete obData.dueDay;
    const linked = $('ob-linked-plan').value;
    if (type === 'savings' && linked) obData.linkedPlanId = linked; else delete obData.linkedPlanId;
    if (obData.status === 'finished' && !obData.finishedDate) obData.finishedDate = FamiCore.todayDate();

    if (existing) {
      this.state.obligations[this.state.obligations.indexOf(existing)] = obData;
    } else {
      this.state.obligations.push(obData);
    }

    this.ensurePaymentsForCurrentMonth(); // actualiza el pendiente del mes con el nuevo monto / responsable
    this.saveState();
    this.closeModal('modal-obligation');
    this.render();
  }

  /** Marca una obligación como finalizada o la reactiva. Devuelve true si se aplicó. */
  async toggleObligationStatus(id) {
    const ob = this.state.obligations.find(o => o.id === id);
    if (!ob) return false;
    const finishing = ob.status !== 'finished';
    const ok = await this.confirmDialog(finishing
      ? `¿Marcar "${ob.name}" como finalizada? Dejará de generar cobros mensuales y quedará en el historial.`
      : `¿Reactivar "${ob.name}"? Volverá a contar en el presupuesto mensual.`,
      { title: finishing ? 'Finalizar obligación' : 'Reactivar obligación', confirmText: finishing ? 'Finalizar' : 'Reactivar' });
    if (!ok) return false;
    ob.status = finishing ? 'finished' : 'active';
    if (finishing && !ob.finishedDate) ob.finishedDate = FamiCore.todayDate();
    if (!finishing) ob.finishedDate = '';
    this.ensurePaymentsForCurrentMonth();
    this.saveState();
    this.render();
    return true;
  }

  /**
   * Eliminar una obligación. Si tiene pagos registrados se recomienda finalizarla (conserva el historial);
   * si se elimina, se quitan sus pagos de TODOS los meses (antes solo del mes visible y quedaban huérfanos).
   */
  async deleteObligation(id) {
    const ob = this.state.obligations.find(o => o.id === id);
    if (!ob) return;
    const paidCount = Object.values(this.state.payments).flat().filter(p => p && p.obligationId === id && p.status === 'paid').length;
    if (paidCount > 0 && ob.status !== 'finished') {
      const finish = await this.confirmDialog(
        `"${ob.name}" tiene ${paidCount} pago(s) registrados.\n\nRecomendado: marcarla como finalizada para conservar el historial y los comprobantes.`,
        { title: 'Eliminar obligación', confirmText: 'Marcar finalizada', cancelText: 'Eliminar de todas formas' });
      if (finish === true) {
        ob.status = 'finished';
        ob.finishedDate = FamiCore.todayDate();
        this.ensurePaymentsForCurrentMonth();
        this.saveState();
        this.render();
        return;
      }
      if (finish === null) return; // cerró el diálogo
    }
    const ok = await this.confirmDialog(
      `¿Eliminar "${ob.name}"?${paidCount ? `\n\nSe borrarán también sus ${paidCount} pago(s) registrados de todos los meses.` : ''}`,
      { title: 'Eliminar obligación', confirmText: 'Eliminar', danger: true });
    if (!ok) return;
    this.state.obligations = this.state.obligations.filter(o => o.id !== id);
    Object.keys(this.state.payments).forEach(m => {
      this.state.payments[m] = (this.state.payments[m] || []).filter(p => p.obligationId !== id);
    });
    this.saveState();
    this.render();
  }

  // =========================================================
  // MODAL DE ANÁLISIS DE DEUDA, AMORTIZACIÓN Y SIMULADOR
  // =========================================================
  openDebtAnalysisModal(obligationId) {
    const ob = this.state.obligations.find(o => o.id === obligationId);
    if (!ob) return;

    this.activeDebtSimulationId = obligationId;
    this.activeDebtSimulatorValue = 20000;
    this.activeDebtScheduleView = 'accelerated';

    const modal = document.getElementById('modal-debt-analysis');
    const titleEl = document.getElementById('debt-analysis-title');
    const badgeEl = document.getElementById('debt-analysis-badge');
    const simInput = document.getElementById('sim-extra-payment-input');

    if (titleEl) titleEl.textContent = `${ob.name}`;
    if (badgeEl) badgeEl.textContent = ob.debtDetails?.purpose || 'Crédito Financiero';
    if (simInput) simInput.value = this.activeDebtSimulatorValue;

    this.renderDebtAnalysisDetails(ob);
    this.openModal(modal.id);
  }

  /**
   * Simulación de un crédito DESDE HOY: parte del saldo pendiente según las cuotas ya pagadas
   * (antes simulaba desde el capital inicial e inflaba los meses e intereses ahorrados).
   */
  getDebtSimulation(ob) {
    const dt = ob.debtDetails || { purpose: ob.name, principal: ob.amount * 12, rate: 0, rateType: 'EA', term: 12, paidTerms: 0 };
    const status = FinancialEngine.currentDebtStatus(dt);
    const monthlyRate = status.monthlyRate;
    const sim = FinancialEngine.simulateDebtAcceleration(status.balance, monthlyRate, Math.max(1, status.remainingTerms), this.activeDebtSimulatorValue, status.pmt);
    this._debtOffset = status.paidTerms;
    return { dt, monthlyRate, sim, status };
  }

  renderDebtAnalysisDetails(ob) {
    const curr = this.state.settings.currency;
    const { dt, monthlyRate, sim, status } = this.getDebtSimulation(ob);

    // Actualizar KPIs superiores
    const kpiPrincipal = document.getElementById('debt-kpi-principal');
    const kpiPurpose = document.getElementById('debt-kpi-purpose');
    const kpiRate = document.getElementById('debt-kpi-rate');
    const kpiRateMonthly = document.getElementById('debt-kpi-rate-monthly');
    const kpiQuota = document.getElementById('debt-kpi-quota');
    const kpiTerms = document.getElementById('debt-kpi-terms');
    const kpiInterest = document.getElementById('debt-kpi-interest');
    const kpiTotalCost = document.getElementById('debt-kpi-total-cost');

    if (kpiPrincipal) kpiPrincipal.textContent = `${curr}${dt.principal.toLocaleString('es-CO', { maximumFractionDigits: 0 })}`;
    if (kpiPurpose) kpiPurpose.textContent = `Saldo pendiente hoy: ${curr}${Math.round(status.balance).toLocaleString('es-CO')} · ${dt.purpose || 'Crédito'}`;
    if (kpiRate) kpiRate.textContent = `${dt.rate}% ${dt.rateType || 'E.A.'}`;
    if (kpiRateMonthly) kpiRateMonthly.textContent = `Equivalente: ${(monthlyRate * 100).toFixed(2)}% M.V.`;
    if (kpiQuota) kpiQuota.textContent = `${curr}${sim.base.originalPMT.toLocaleString('es-CO', { maximumFractionDigits: 0 })}`;
    if (kpiTerms) kpiTerms.textContent = `${status.paidTerms} de ${dt.term} cuotas pagadas · faltan ${status.remainingTerms}`;
    if (kpiInterest) kpiInterest.textContent = `${curr}${sim.base.totalInterestPaid.toLocaleString('es-CO', { maximumFractionDigits: 0 })}`;
    if (kpiTotalCost) kpiTotalCost.textContent = `Falta por pagar (capital + intereses): ${curr}${sim.base.totalAmountPaid.toLocaleString('es-CO', { maximumFractionDigits: 0 })}`;

    // Actualizar Banner de Resultados del Simulador
    const simMonthsText = document.getElementById('sim-months-saved-text');
    const simNewTermText = document.getElementById('sim-new-term-text');
    const simInterestSaved = document.getElementById('sim-interest-saved-val');
    const simRoiText = document.getElementById('sim-roi-text');

    if (simMonthsText) {
      if (sim.monthsSaved > 0) {
        simMonthsText.textContent = `¡Terminas ${sim.monthsSaved} meses antes!`;
      } else {
        simMonthsText.textContent = `Sin reducción de cuotas`;
      }
    }

    if (simNewTermText) {
      simNewTermText.textContent = `Pagas en ${sim.accelerated.totalPeriods} cuotas en lugar de ${sim.base.totalPeriods}`;
    }

    if (simInterestSaved) {
      simInterestSaved.textContent = `${curr}${sim.interestSaved.toLocaleString('es-CO', { maximumFractionDigits: 0 })}`;
    }

    if (simRoiText) {
      if (this.activeDebtSimulatorValue > 0 && sim.interestSaved > 0) {
        simRoiText.textContent = `Ahorro neto total no pagado al banco. ¡Excelente optimización!`;
      } else {
        simRoiText.textContent = `Aumente el abono extra para proyectar el ahorro.`;
      }
    }

    // Renderizar Gráfico de Amortización
    this.renderDebtAmortizationChart(sim);

    // Renderizar Tabla de Amortización
    this.renderDebtAmortizationTable(sim);
  }

  onDebtSimulatorInputChange(value) {
    this.activeDebtSimulatorValue = parseFloat(value) || 0;
    this.updatePresetActiveButton();
    const ob = this.state.obligations.find(o => o.id === this.activeDebtSimulationId);
    if (ob) this.renderDebtAnalysisDetails(ob);
  }

  setDebtSimulatorPreset(amount) {
    this.activeDebtSimulatorValue = amount;
    const input = document.getElementById('sim-extra-payment-input');
    if (input) input.value = amount;
    this.updatePresetActiveButton();
    const ob = this.state.obligations.find(o => o.id === this.activeDebtSimulationId);
    if (ob) this.renderDebtAnalysisDetails(ob);
  }

  updatePresetActiveButton() {
    document.querySelectorAll('.btn-preset').forEach(btn => {
      const match = btn.textContent.replace(/[^0-9]/g, '');
      if (parseInt(match) === this.activeDebtSimulatorValue) {
        btn.classList.add('active');
      } else {
        btn.classList.remove('active');
      }
    });
  }

  switchDebtScheduleView(viewType) {
    this.activeDebtScheduleView = viewType;
    const btnAcc = document.getElementById('tab-btn-accelerated');
    const btnNorm = document.getElementById('tab-btn-normal');

    if (viewType === 'accelerated') {
      btnAcc?.classList.add('active');
      btnNorm?.classList.remove('active');
    } else {
      btnNorm?.classList.add('active');
      btnAcc?.classList.remove('active');
    }

    const ob = this.state.obligations.find(o => o.id === this.activeDebtSimulationId);
    if (ob) this.renderDebtAnalysisDetails(ob);
  }

  renderDebtAmortizationTable(sim) {
    const tbody = document.getElementById('debt-amortization-tbody');
    if (!tbody) return;

    const curr = this.state.settings.currency;
    const activeSchedule = this.activeDebtScheduleView === 'accelerated' ? sim.accelerated.schedule : sim.base.schedule;

    if (!activeSchedule || activeSchedule.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" class="muted-text">No hay datos de amortización disponibles.</td></tr>';
      return;
    }

    tbody.innerHTML = activeSchedule.map(row => `
      <tr>
        <td><strong>Cuota ${row.period + (this._debtOffset || 0)}</strong></td>
        <td>${curr}${row.payment.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</td>
        <td><span style="color: var(--success); font-weight: 600;">+${curr}${row.capital.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</span></td>
        <td><span style="color: var(--danger);">${curr}${row.interest.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</span></td>
        <td><strong>${curr}${row.balance.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</strong></td>
      </tr>
    `).join('');
  }

  renderDebtAmortizationChart(sim) {
    const canvas = document.getElementById('debt-amortization-chart');
    if (!canvas) return;

    const ctx = canvas.getContext('2d');
    if (this.charts['debtAmortization']) {
      this.charts['debtAmortization'].destroy();
    }

    const maxPeriods = Math.max(sim.base.schedule.length, sim.accelerated.schedule.length);
    const labels = Array.from({ length: maxPeriods }, (_, i) => `Cuota ${i + 1 + (this._debtOffset || 0)}`);

    const baseData = labels.map((_, i) => {
      const row = sim.base.schedule[i];
      return row ? row.balance : 0;
    });

    const acceleratedData = labels.map((_, i) => {
      const row = sim.accelerated.schedule[i];
      return row ? row.balance : 0;
    });

    this.charts['debtAmortization'] = new Chart(ctx, {
      type: 'line',
      data: {
        labels,
        datasets: [
          {
            label: 'Plan Normal (Saldo)',
            data: baseData,
            borderColor: '#ef4444',
            backgroundColor: 'rgba(239, 68, 68, 0.08)',
            borderDash: [5, 5],
            tension: 0.2,
            fill: false
          },
          {
            label: 'Plan Acelerado (Saldo con Abono Extra)',
            data: acceleratedData,
            borderColor: '#10b981',
            backgroundColor: 'rgba(16, 185, 129, 0.15)',
            tension: 0.2,
            fill: true
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { position: 'top', labels: { boxWidth: 14 } }
        },
        scales: {
          y: {
            beginAtZero: true,
            ticks: {
              callback: (v) => `${this.state.settings.currency}${v.toLocaleString('es-CO', { maximumFractionDigits: 0 })}`
            }
          }
        }
      }
    });
  }

  printCurrentDebtReport() {
    const ob = this.state.obligations.find(o => o.id === this.activeDebtSimulationId);
    if (!ob) return;

    const curr = this.state.settings.currency;
    const { dt, monthlyRate, sim, status } = this.getDebtSimulation(ob);

    const famEl = document.getElementById('print-debt-family-name');
    if (famEl) famEl.textContent = this.state.settings.householdName || '';
    document.getElementById('print-debt-date').innerHTML = `<strong>Fecha de Informe:</strong> ${new Date().toLocaleDateString('es-ES')}`;
    document.getElementById('print-debt-name-title').textContent = `1. Resumen: ${ob.name} (${dt.purpose || 'Deuda'})`;

    const summaryTbody = document.getElementById('print-debt-summary-tbody');
    if (summaryTbody) {
      summaryTbody.innerHTML = `
        <tr><td><strong>Capital Inicial:</strong></td><td>${curr}${dt.principal.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</td><td><strong>Tasa de Interés:</strong></td><td>${dt.rate}% ${dt.rateType} (Tasa mes: ${(monthlyRate * 100).toFixed(2)}%)</td></tr>
        <tr><td><strong>Plazo / Cuotas pagadas:</strong></td><td>${dt.term} meses · ${status.paidTerms} pagadas (saldo hoy ${curr}${Math.round(status.balance).toLocaleString('es-CO')})</td><td><strong>Cuota Normal Fija:</strong></td><td>${curr}${sim.base.originalPMT.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</td></tr>
        <tr><td><strong>Intereses Pendientes (desde hoy):</strong></td><td>${curr}${sim.base.totalInterestPaid.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</td><td><strong>Falta por Pagar:</strong></td><td>${curr}${sim.base.totalAmountPaid.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</td></tr>
      `;
    }

    const stratBox = document.getElementById('print-debt-strategy-box');
    if (stratBox) {
      stratBox.innerHTML = `
        <h4>⚡ Plan de Pago Acelerado con Abono Extra de ${curr}${this.activeDebtSimulatorValue.toLocaleString('es-CO', { maximumFractionDigits: 0 })} / mes:</h4>
        <ul>
          <li><strong>Tiempo de Pago Reducido:</strong> Termina en <strong>${sim.accelerated.totalPeriods} meses</strong> en lugar de ${sim.base.totalPeriods} meses (Ahorro de ${sim.monthsSaved} meses).</li>
          <li><strong>Ahorro Total en Intereses:</strong> <strong>${curr}${sim.interestSaved.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</strong> que no se le pagarán a la entidad financiera.</li>
          <li><strong>Nuevo Desembolso Total:</strong> ${curr}${sim.accelerated.totalAmountPaid.toLocaleString('es-CO', { maximumFractionDigits: 0 })} en lugar de ${curr}${sim.base.totalAmountPaid.toLocaleString('es-CO', { maximumFractionDigits: 0 })}.</li>
        </ul>
      `;
    }

    const schedTbody = document.getElementById('print-debt-schedule-tbody');
    if (schedTbody) {
      schedTbody.innerHTML = sim.accelerated.schedule.map(row => `
        <tr>
          <td>Cuota ${row.period + (this._debtOffset || 0)}</td>
          <td>${curr}${row.payment.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</td>
          <td>${curr}${row.capital.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</td>
          <td>${curr}${row.interest.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</td>
          <td>${curr}${row.balance.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</td>
        </tr>
      `).join('');
    }

    const printElem = document.getElementById('printable-debt-report');
    if (printElem) {
      printElem.classList.add('print-active');
      window.print();
      setTimeout(() => printElem.classList.remove('print-active'), 800);
    }
  }

  // =========================================================
  // GESTIÓN DE PAGOS & COMPROBANTES
  // =========================================================
  openPaymentModal(paymentId) {
    const monthPayments = this.state.payments[this.state.currentMonth] || [];
    const pay = monthPayments.find(p => p.id === paymentId);
    if (!pay) return;

    const ob = this.state.obligations.find(o => o.id === pay.obligationId);
    if (!ob) return;

    this.updatePersonSelectOptions();

    document.getElementById('pay-id').value = pay.id;
    document.getElementById('pay-ob-name-display').textContent = `${ob.name} (${ob.category})`;
    document.getElementById('pay-status').value = pay.status || 'paid';
    
    const today = new Date();
    // Fecha LOCAL (toISOString usa UTC y en Colombia, después de las 7 p. m., da el día siguiente)
    const defaultDate = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    const defaultTime = today.toTimeString().split(' ')[0].substring(0, 5);

    document.getElementById('pay-date').value = pay.date || defaultDate;
    document.getElementById('pay-time').value = pay.time || defaultTime;
    document.getElementById('pay-paid-by').value = pay.paidBy || '';
    document.getElementById('pay-amount').value = pay.amount || ob.amount;
    document.getElementById('pay-notes').value = pay.notes || '';

    this.tempAttachment = pay.attachment || null;
    this.renderAttachmentPreview();

    this.openModal('modal-payment');
  }

  /**
   * Comprobante adjunto. Las fotos se reducen (máx. 1600 px, JPEG) antes de guardarlas: una foto de
   * celular de 4-8 MB queda en ~200-400 KB, cabe en el navegador y sube rápido a la nube.
   */
  async handleFileUpload(e) {
    const file = e.target.files[0];
    if (!file) return;
    const cloudOn = !!(window.FamiCloud && window.FamiCloud.isConfigured());
    const isImage = /^image\//.test(file.type) && file.type !== 'image/gif';

    if (file.size > 8 * 1024 * 1024 && !isImage) {
      this.alertDialog('El archivo supera 8 MB. Para PDF grandes, use una versión reducida o una foto del recibo.', 'Archivo muy grande');
      e.target.value = '';
      return;
    }
    let data;
    let name = file.name;
    let type = file.type;
    try {
      let reducida = null;
      if (isImage) {
        try { reducida = await this.compressImage(file, 1600, 0.75); }
        catch (errImg) { console.warn('No se pudo reducir la foto; se usa el archivo original', errImg); }
      }
      if (reducida) {
        data = reducida;
        type = 'image/jpeg';
        name = name.replace(/\.(png|heic|heif|webp|bmp|jpe?g)$/i, '') + '.jpg';
      } else if (file.size > 8 * 1024 * 1024) {
        this.alertDialog('El archivo supera 8 MB. Use una foto más liviana o un PDF reducido.', 'Archivo muy grande');
        e.target.value = '';
        return;
      } else {
        data = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(file); });
      }
    } catch (err) {
      console.error('Comprobante:', err);
      this.alertDialog('No se pudo leer el archivo. Intente con otra foto o un PDF.', 'Comprobante');
      return;
    }
    // Sin nube, el comprobante vive en el navegador (límite total ~5 MB)
    const kb = Math.round(data.length * 0.75 / 1024);
    if (!cloudOn && kb > 1500) {
      const ok = await this.confirmDialog(`El comprobante ocupa ${kb} KB y la nube no está conectada: el navegador tiene poco espacio (unos 5 MB en total).

¿Guardarlo de todas formas?`,
        { title: 'Comprobante grande', confirmText: 'Guardar' });
      if (!ok) { e.target.value = ''; return; }
    }
    this.tempAttachment = { name, type, data };
    this.renderAttachmentPreview();
    if (type === 'image/jpeg' && isImage && file.size > 0) this.showToast(`Foto optimizada: ${Math.round(file.size / 1024)} KB → ${kb} KB`, 'info', 3000);
  }

  /** Reduce una imagen con canvas y devuelve un data URL JPEG. */
  compressImage(file, maxSide, quality) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        try {
          const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
          const w = Math.max(1, Math.round(img.naturalWidth * scale));
          const h = Math.max(1, Math.round(img.naturalHeight * scale));
          const c = document.createElement('canvas');
          c.width = w; c.height = h;
          const ctx = c.getContext('2d');
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          URL.revokeObjectURL(url);
          resolve(c.toDataURL('image/jpeg', quality));
        } catch (err) { URL.revokeObjectURL(url); reject(err); }
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Formato de imagen no compatible')); };
      img.src = url;
    });
  }


  renderAttachmentPreview() {
    const container = document.getElementById('attachment-preview');
    if (!container) return;

    if (!this.tempAttachment) {
      container.innerHTML = '';
      return;
    }

    container.innerHTML = `
      <div class="attachment-preview-item">
        <span>${esc(this.tempAttachment.name)}</span>
        <button type="button" class="btn btn-danger btn-sm" onclick="app.removeAttachment()">Quitar</button>
      </div>
    `;
  }

  removeAttachment() {
    this.tempAttachment = null;
    this.renderAttachmentPreview();
    const fileInput = document.getElementById('pay-attachment-input');
    if (fileInput) fileInput.value = '';
  }

  /**
   * Aplica un cambio a un pago y sus efectos (único lugar donde se cambia el estado de un pago):
   * - Obligación "mes vencido": al pagarse, el registro pasa a la hoja del mes anterior.
   * - Deuda: al pagarse suma una cuota pagada; al revertirse la resta.
   * - Ahorro vinculado a una meta: el monto pagado se registra como ahorro real de ese mes.
   * - Pendiente con monto distinto al de la obligación: se marca para no sobrescribirlo.
   * Devuelve { month, payment } con la hoja donde quedó, o null si no se encontró.
   */
  applyPaymentChange(month, payId, updates, returnToMonth = null) {
    const list = this.state.payments[month] || [];
    const idx = list.findIndex(p => p.id === payId);
    if (idx === -1) return null;
    const old = list[idx];
    const ob = this.state.obligations.find(o => o.id === old.obligationId);
    const updated = { ...old, ...updates };
    if (updated.status !== 'paid') { updated.date = updated.date || ''; }
    if (updated.status === 'pending' && ob) {
      if ((parseFloat(updated.amount) || 0) !== (parseFloat(ob.amount) || 0)) updated.amountEdited = true;
      else delete updated.amountEdited;
    }

    let destMonth = month;
    if (updated.status === 'paid' && old.status !== 'paid' && ob && ob.paymentTiming === 'vencido') {
      destMonth = this.getTargetMonth(month, 'vencido');
    } else if (updated.status !== 'paid' && old.status === 'paid' && returnToMonth && returnToMonth !== month) {
      destMonth = returnToMonth;
    }

    if (destMonth !== month) {
      list.splice(idx, 1);
      if (!this.state.payments[destMonth]) this.state.payments[destMonth] = [];
      const dest = this.state.payments[destMonth];
      const dIdx = dest.findIndex(p => p.obligationId === updated.obligationId && (p.id === updated.id || p.status === 'pending'));
      if (dIdx !== -1) dest[dIdx] = updated; else dest.push(updated);
    } else {
      list[idx] = updated;
    }

    if (ob) {
      const wasPaid = old.status === 'paid';
      const isPaid = updated.status === 'paid';
      // Cuotas de deuda pagadas
      if (ob.type === 'debt' && ob.debtDetails && wasPaid !== isPaid) {
        const dd = ob.debtDetails;
        dd.paidTerms = Math.max(0, Math.min(dd.term || 9999, (parseInt(dd.paidTerms) || 0) + (isPaid ? 1 : -1)));
        if (isPaid && dd.term && dd.paidTerms >= dd.term && ob.status !== 'finished') {
          setTimeout(() => this.showToast(`"${ob.name}": se pagó la última cuota.`, 'ok', 9000, {
            label: 'Marcar finalizada', fn: () => this.toggleObligationStatus(ob.id)
          }), 300);
        }
      }
      // Ahorro vinculado a una meta
      if (ob.type === 'savings' && ob.linkedPlanId) {
        const delta = (isPaid ? (parseFloat(updated.amount) || 0) : 0) - (wasPaid ? (parseFloat(old.amount) || 0) : 0);
        const ledgerMonth = isPaid ? destMonth : month;
        const plan = (this.state.savingsPlans || []).find(p => p.id === ob.linkedPlanId);
        const row = plan && plan.schedule.find(r => r.month === ledgerMonth);
        if (row && delta) row.real = Math.max(0, (parseFloat(row.real) || 0) + delta);
      }
    }
    return { month: destMonth, payment: updated };
  }

  async savePayment(e) {
    e.preventDefault();
    const $ = x => document.getElementById(x);
    const payId = $('pay-id').value;
    const status = $('pay-status').value;
    const date = $('pay-date').value;
    const month = this.state.currentMonth;
    const pay = (this.state.payments[month] || []).find(p => p.id === payId);
    if (!pay) return;
    const ob = this.state.obligations.find(o => o.id === pay.obligationId);
    const isVencido = ob && ob.paymentTiming === 'vencido';

    if (status === 'paid' && !$('pay-paid-by').value && this.state.people.length > 1) {
      this.showToast('Indique quién pagó (se usa para calcular quién le debe a quién).', 'error', 5000);
      $('pay-paid-by').focus();
      return;
    }
    // Aviso: fecha de pago de un mes distinto a la hoja que se está registrando
    if (status === 'paid' && !isVencido && date && date.slice(0, 7) !== month && pay.status !== 'paid') {
      const ok = await this.confirmDialog(
        `La fecha del pago es de ${this.formatMonthDisplay(date.slice(0, 7))}, pero está registrándolo en la hoja de ${this.formatMonthDisplay(month)}.\n\n` +
        `Guárdelo así si es un pago atrasado de ese mes; si no, cancele y cambie de mes con las flechas.`,
        { title: 'Revisar el mes del pago', confirmText: `Guardar en ${this.formatMonthDisplay(month)}` });
      if (!ok) return;
    }

    this.applyPaymentChange(month, payId, {
      status,
      date: status === 'paid' ? date : '',
      time: status === 'paid' ? $('pay-time').value : '',
      paidBy: status === 'paid' ? $('pay-paid-by').value : (pay.paidBy || ''),
      amount: parseFloat($('pay-amount').value) || 0,
      notes: $('pay-notes').value.trim(),
      attachment: this.tempAttachment
    });

    this.saveState();
    this.closeModal('modal-payment');
    this.render();
  }

  async viewReceipt(paymentId) {
    const monthPayments = this.state.payments[this.state.currentMonth] || [];
    const pay = monthPayments.find(p => p.id === paymentId);
    if (!pay || !pay.attachment) return;

    const modal = document.getElementById('modal-receipt-view');
    const container = document.getElementById('receipt-viewer-content');
    const dlBtn = document.getElementById('receipt-download-btn');
    const att = pay.attachment;

    let dataUrl = att.data || null;
    if (!dataUrl && att.driveId) {
      container.innerHTML = `<p style="color: white;">Descargando comprobante desde la nube...</p>`;
      this.openModal(modal.id);
      try {
        if (!window.FamiCloud || !window.FamiCloud.isConfigured()) {
          throw new Error('Este comprobante está en la nube y este dispositivo no tiene la sincronización configurada.');
        }
        dataUrl = await window.FamiCloud.getAttachmentDataUrl(att);
      } catch (err) {
        console.error('Error al descargar comprobante:', err);
        container.innerHTML = '';
        const msg = document.createElement('p');
        msg.style.color = 'white';
        msg.textContent = 'No se pudo descargar el comprobante: ' + err.message;
        container.appendChild(msg);
        return;
      }
    }
    if (!dataUrl) return;

    const type = att.type || '';
    container.innerHTML = '';
    if (type.startsWith('image/')) {
      const img = document.createElement('img');
      img.src = dataUrl;
      img.alt = 'Comprobante de Pago';
      container.appendChild(img);
    } else if (type === 'application/pdf') {
      const frame = document.createElement('iframe');
      frame.src = dataUrl;
      container.appendChild(frame);
    } else {
      container.innerHTML = `<p style="color: white;">Vista previa no disponible para este formato.</p>`;
    }

    if (dlBtn) {
      dlBtn.href = dataUrl;
      dlBtn.download = att.name || 'comprobante';
    }

    this.openModal(modal.id);
  }

  // =========================================================
  // GENERACIÓN DE INFORME IMPRIMIBLE GENERAL (PDF)
  // =========================================================
  generatePrintReport() {
    const calcs = this.calculateFinancialHealth();
    const diagnosis = this.generateFinancialDiagnosis(calcs);
    const curr = this.state.settings.currency;
    const monthPayments = this.state.payments[this.state.currentMonth] || [];

    // Metadatos
    document.getElementById('print-family-name').textContent = this.state.settings.householdName || 'Mi Familia';
    document.getElementById('print-report-month').textContent = this.formatMonthDisplay(this.state.currentMonth);
    document.getElementById('print-report-date').textContent = new Date().toLocaleDateString('es-ES', { year: 'numeric', month: 'long', day: 'numeric' });

    // Tabla 1: Resumen
    const summaryTbody = document.getElementById('print-summary-tbody');
    summaryTbody.innerHTML = `
      <tr>
        <td><strong>Ingresos Totales del Hogar</strong></td>
        <td><strong>${curr}${calcs.totalIncome.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</strong></td>
        <td>100.0%</td>
        <td><span style="color: green;">Cobrado / Proyectado</span></td>
      </tr>
      <tr>
        <td>Gastos Habituales y Necesidades</td>
        <td>${curr}${calcs.totalExpenses.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</td>
        <td>${calcs.totalIncome > 0 ? ((calcs.totalExpenses / calcs.totalIncome) * 100).toFixed(1) : 0}%</td>
        <td>Presupuestado</td>
      </tr>
      <tr>
        <td>Pago de Deudas y Créditos</td>
        <td>${curr}${calcs.totalDebts.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</td>
        <td>${calcs.dtiRatio.toFixed(1)}%</td>
        <td>${calcs.dtiRatio > 30 ? 'Requiere Atención' : 'Adecuado'}</td>
      </tr>
      <tr>
        <td>Metas de Ahorro e Inversión</td>
        <td>${curr}${calcs.totalSavings.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</td>
        <td>${calcs.savingsRatio.toFixed(1)}%</td>
        <td>${calcs.savingsRatio >= 15 ? 'Excelente' : 'Por Mejorar'}</td>
      </tr>
      <tr style="background-color: #f8fafc; font-weight: bold;">
        <td>Superávit / Margen Libre Restante</td>
        <td style="color: ${calcs.remaining >= 0 ? 'green' : 'red'};">${curr}${calcs.remaining.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</td>
        <td>${calcs.totalIncome > 0 ? ((calcs.remaining / calcs.totalIncome) * 100).toFixed(1) : 0}%</td>
        <td>${calcs.statusText}</td>
      </tr>
    `;

    // Tabla 2: Personas
    const peopleTbody = document.getElementById('print-people-tbody');
    peopleTbody.innerHTML = this.state.people.map(p => {
      const share = this.getPersonSharePercentage(p.id);
      return `
        <tr>
          <td>${esc(p.name)}</td>
          <td>${this.formatMoney(this.getPersonIncome(p))}</td>
          <td>${share.toFixed(1)}%</td>
        </tr>
      `;
    }).join('');

    // Tabla 3: Obligaciones y Pagos
    const obTbody = document.getElementById('print-obligations-tbody');
    obTbody.innerHTML = this.state.obligations.map(ob => {
      const pay = monthPayments.find(p => p.obligationId === ob.id);
      const isPaid = pay && pay.status === 'paid';
      const typeLabel = ob.type === 'savings' ? 'Ahorro' : (ob.type === 'debt' ? 'Deuda' : 'Gasto');
      
      let respName = 'Compartido';
      if (ob.responsible !== 'shared') {
        const p = this.state.people.find(x => x.id === ob.responsible);
        respName = p ? p.name : ob.responsible;
      }

      return `
        <tr>
          <td>${esc(ob.name)}</td>
          <td>${esc(ob.category)}</td>
          <td>${typeLabel}</td>
          <td>${curr}${parseFloat(ob.amount).toLocaleString('es-CO', { maximumFractionDigits: 0 })}</td>
          <td>${esc(respName)}</td>
          <td style="font-weight: bold; color: ${isPaid ? 'green' : '#d97706'};">
            ${isPaid ? `Pagado (${pay.date || 'Sin fecha'})` : 'Pendiente'}
          </td>
        </tr>
      `;
    }).join('');

    // Asesor Financiero en PDF
    const advContent = document.getElementById('print-advisor-content');
    advContent.innerHTML = `
      <p><strong>Puntuación de Salud Financiera:</strong> ${diagnosis.score}/100 &bull; <strong>Diagnóstico:</strong> ${calcs.statusDesc}</p>
      <br>
      <h4>Fortalezas Detectadas:</h4>
      <ul>
        ${diagnosis.strengths.map(s => `<li>${s}</li>`).join('')}
      </ul>
      <h4>Puntos Críticos y Alertas:</h4>
      <ul>
        ${diagnosis.criticals.map(c => `<li>${c}</li>`).join('')}
      </ul>
      <h4>Plan Estratégico y Consejos:</h4>
      <ul>
        ${diagnosis.advice.map(a => `<li><strong>${a.title}:</strong> ${a.text}</li>`).join('')}
      </ul>
    `;

    const printElem = document.getElementById('printable-report');
    if (printElem) {
      printElem.classList.add('print-active');
      window.print();
      setTimeout(() => printElem.classList.remove('print-active'), 800);
    }
  }

  // Guardar Configuración General
  saveGeneralSettings(e) {
    e.preventDefault();
    const name = document.getElementById('setting-household-name').value.trim();
    const curr = document.getElementById('setting-currency').value.trim();

    if (name) this.state.settings.householdName = name;
    if (curr) this.state.settings.currency = curr;

    this.saveState();
    this.showToast('Configuración guardada.', 'ok');
    this.render();
  }

  // =========================================================
  // GESTIÓN DE RESPALDOS (JSON BACKUP, RESTORE & SHARE)
  // =========================================================
  openBackupModal() {
    const m = document.getElementById('modal-backup');
    if (m) this.openModal(m.id);
  }

  triggerImportFileInput() {
    const input = document.getElementById('import-file-input');
    if (input) {
      input.value = ''; // Reset para permitir seleccionar el mismo archivo
      input.click();
    }
  }

  // Descargar Copia JSON (Compatible con PC y Móviles)
  exportBackup() {
    try {
      const dataStr = JSON.stringify(this.state, null, 2);
      const blob = new Blob([dataStr], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const today = new Date().toISOString().split('T')[0];
      const fileName = `backup_famifinanzas_${today}.json`;
      
      const dlAnchorElem = document.createElement('a');
      dlAnchorElem.href = url;
      dlAnchorElem.download = fileName;
      document.body.appendChild(dlAnchorElem);
      dlAnchorElem.click();
      document.body.removeChild(dlAnchorElem);
      
      setTimeout(() => URL.revokeObjectURL(url), 1500);
    } catch (err) {
      console.error('Error al exportar JSON:', err);
      this.alertDialog('Hubo un inconveniente al generar la descarga. Intente la opción de copiar texto.');
    }
  }

  // Compartir Respaldo vía Web Share API (WhatsApp, Drive, Email en Celular)
  async shareBackup() {
    const dataStr = JSON.stringify(this.state, null, 2);
    const today = new Date().toISOString().split('T')[0];
    const fileName = `backup_famifinanzas_${today}.json`;

    if (navigator.share) {
      try {
        const file = new File([dataStr], fileName, { type: 'application/json' });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({
            title: 'Respaldo Famifinanzas',
            text: `Copia de seguridad Famifinanzas (${today})`,
            files: [file]
          });
          return;
        } else {
          await navigator.share({
            title: 'Respaldo Famifinanzas',
            text: dataStr
          });
          return;
        }
      } catch (err) {
        if (err.name !== 'AbortError') {
          console.log('Compartir no disponible o cancelado:', err);
          this.exportBackup();
        }
        return;
      }
    }
    // Si no está disponible Web Share, descargar normal
    this.exportBackup();
  }

  // Copiar todo el JSON al portapapeles
  copyBackupToClipboard() {
    try {
      const dataStr = JSON.stringify(this.state, null, 2);
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(dataStr).then(() => {
          this.alertDialog('¡Copia de seguridad copiada al portapapeles! Puedes pegarla en WhatsApp, un correo o tu bloc de notas.');
        }).catch(() => {
          this.fallbackCopyText(dataStr);
        });
      } else {
        this.fallbackCopyText(dataStr);
      }
    } catch (err) {
      this.alertDialog('No se pudo copiar automáticamente. Use la opción de descargar archivo JSON.');
    }
  }

  fallbackCopyText(text) {
    const textArea = document.createElement('textarea');
    textArea.value = text;
    textArea.style.position = 'fixed';
    textArea.style.left = '-9999px';
    document.body.appendChild(textArea);
    textArea.focus();
    textArea.select();
    try {
      document.execCommand('copy');
      this.alertDialog('¡Copia de seguridad copiada al portapapeles!');
    } catch (err) {
      this.alertDialog('No se pudo copiar automáticamente.');
    }
    document.body.removeChild(textArea);
  }

  // Restaurar Copia JSON desde Archivo Seleccionado
  importBackup(event) {
    const file = event.target.files && event.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const content = e.target.result;
        const imported = JSON.parse(content);
        this.applyImportedState(imported);
      } catch (err) {
        console.error('Error al leer JSON:', err);
        this.alertDialog('Error al leer el archivo JSON. Verifique que sea un archivo de respaldo válido.');
      }
    };
    reader.onerror = () => {
      this.alertDialog('Ocurrió un error al intentar abrir el archivo en su dispositivo.');
    };
    reader.readAsText(file, 'UTF-8');
  }

  // Restaurar Copia JSON pegando el texto directamente (desde el modal)
  importBackupFromText() {
    const textarea = document.getElementById('backup-paste-text');
    if (!textarea) return;
    const raw = textarea.value.trim();
    if (!raw) {
      this.alertDialog('Por favor pegue el texto del respaldo JSON en el cuadro antes de restaurar.');
      return;
    }

    try {
      const imported = JSON.parse(raw);
      this.applyImportedState(imported);
    } catch (err) {
      this.alertDialog('El texto pegado no es un JSON válido. Asegúrese de copiar todo el contenido completo.');
    }
  }

  // Restaurar Copia JSON pegando el texto directamente (desde la vista de ajustes)
  importBackupFromSettingsText() {
    const textarea = document.getElementById('settings-backup-paste-text');
    if (!textarea) return;
    const raw = textarea.value.trim();
    if (!raw) {
      this.alertDialog('Por favor pegue el texto del respaldo JSON en el cuadro antes de restaurar.');
      return;
    }

    try {
      const imported = JSON.parse(raw);
      this.applyImportedState(imported);
    } catch (err) {
      this.alertDialog('El texto pegado no es un JSON válido. Asegúrese de copiar todo el contenido completo.');
    }
  }

  // Validación y Aplicación de Estado Restaurado con Retrocompatibilidad Total
  async applyImportedState(imported) {
    if (!imported || typeof imported !== 'object') {
      this.alertDialog('El formato del archivo no es válido.');
      return;
    }

    if (!Array.isArray(imported.people) && !Array.isArray(imported.obligations)) {
      this.alertDialog('El archivo no contiene la estructura requerida de Famifinanzas (integrantes u obligaciones).');
      return;
    }

    // Normalizar y migrar el estado recibido con retrocompatibilidad automática
    const migrated = this.normalizeAndMigrateState(imported);
    migrated.currentMonth = this.getTodayMonth();

    const peopleCount = migrated.people.length;
    const obCount = migrated.obligations.length;
    const plansCount = migrated.savingsPlans.length;

    const confirmMsg = `¿Está seguro de restaurar este respaldo?\n\n` +
      `• Integrantes reconocidos: ${peopleCount}\n` +
      `• Obligaciones reconocidas: ${obCount}\n` +
      `• Metas de ahorro adaptadas: ${plansCount}\n\n` +
      `El sistema adaptará y migrará automáticamente todos los datos a la versión más reciente de Famifinanzas garantizando total compatibilidad.`;

    if (!(await this.confirmDialog(confirmMsg, { title: 'Restaurar respaldo', confirmText: 'Restaurar' }))) return;

    this.state = migrated;
    this.saveState();

    // Con la nube conectada: subir TODO (incluidos comprobantes) antes de recargar.
    // Así no se pierde nada aunque el respaldo no quepa en el almacenamiento del navegador.
    const cloud = window.FamiCloud;
    if (cloud && cloud.isConfigured()) {
      this.closeModal('modal-backup');
      this.showToast('Subiendo el respaldo a la nube (puede tardar si tiene comprobantes)...', 'info', 8000);
      const res = await cloud.saveNow();
      if (!res.ok) {
        this.alertDialog('El respaldo se cargó en pantalla, pero no se pudo subir a la nube: ' + res.message +
          '\n\nNo cierre ni recargue la aplicación; pulse Guardar cuando haya conexión.');
        this.render();
        return;
      }
      this.saveState();
      await this.alertDialog(`¡Respaldo restaurado y guardado en la nube (versión ${res.version})!\nSe cargaron ${peopleCount} integrantes, ${obCount} obligaciones y ${plansCount} metas de ahorro.`);
      location.reload();
      return;
    }

    await this.alertDialog(`¡Copia de seguridad restaurada y adaptada exitosamente!\nSe cargaron ${peopleCount} integrantes, ${obCount} obligaciones y ${plansCount} metas de ahorro.`);
    location.reload();
  }

  closeModal(modalId) {
    const m = document.getElementById(modalId);
    if (!m || !m.classList.contains('active')) return;
    m.classList.remove('active');
    const back = this._modalReturnFocus;
    this._modalReturnFocus = null;
    if (back && back.focus && document.body.contains(back)) try { back.focus({ preventScroll: true }); } catch (e) { /* sin foco */ }
  }

  formatMonthDisplay(monthStr) {
    if (!monthStr) return '';
    const [year, month] = monthStr.split('-');
    const meses = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
    return `${meses[Number(month) - 1] || ''} ${year}`;
  }

  // Gráficos Chart.js
  renderCharts() {
    const isDark = this.state.settings.darkMode;
    const textColor = isDark ? '#cbd5e1' : '#475569';
    const gridColor = isDark ? '#334155' : '#f1f5f9';

    Chart.defaults.color = textColor;
    Chart.defaults.borderColor = gridColor;

    this.renderDashDistributionChart();
    this.renderIncomeVsExpensesChart();
    this.renderExpensesByCategoryChart();
    this.renderSavingsVsDebtsChart();
    this.renderMonthlyEvolutionChart();
  }

  renderDashDistributionChart() {
    const canvas = document.getElementById('dash-chart');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');

    if (this.charts['dashDist']) this.charts['dashDist'].destroy();

    const calcs = this.calculateFinancialHealth();

    const distValues = [
      calcs.totalExpenses,
      calcs.totalDebts,
      calcs.totalSavings,
      Math.max(0, calcs.remaining)
    ];
    const distTotal = distValues.reduce((a, b) => a + b, 0) || 1;
    const distLabels = ['Gastos fijos', 'Deudas', 'Ahorro / metas', 'Margen libre']
      .map((l, i) => `${l}: ${this.formatMoney(distValues[i])} (${Math.round((distValues[i] / distTotal) * 100)}%)`);

    this.charts['dashDist'] = new Chart(ctx, {
      type: 'doughnut',
      data: {
        labels: distLabels,
        datasets: [{
          data: distValues,
          backgroundColor: ['#ef4444', '#f59e0b', '#4f46e5', '#10b981'],
          borderWidth: 0
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { position: 'bottom' }
        }
      }
    });
  }

  renderIncomeVsExpensesChart() {
    const canvas = document.getElementById('chart-income-vs-expenses');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');

    if (this.charts['incVsExp']) this.charts['incVsExp'].destroy();

    const calcs = this.calculateFinancialHealth();

    this.charts['incVsExp'] = new Chart(ctx, {
      type: 'bar',
      data: {
        labels: ['Ingresos Totales', 'Compromisos Totales', 'Superávit'],
        datasets: [{
          label: 'Monto ($)',
          data: [calcs.totalIncome, calcs.totalOutflow, Math.max(0, calcs.remaining)],
          backgroundColor: ['#10b981', '#ef4444', '#4f46e5'],
          borderRadius: 8
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: { y: { beginAtZero: true } }
      }
    });
  }

  renderExpensesByCategoryChart() {
    const canvas = document.getElementById('chart-expenses-by-category');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');

    if (this.charts['expByCat']) this.charts['expByCat'].destroy();

    const categories = {};
    this.getActiveObligations().forEach(ob => {
      const amt = parseFloat(ob.amount) || 0;
      categories[ob.category] = (categories[ob.category] || 0) + amt;
    });
    this.getMonthExpenses().forEach(ex => {
      const amt = parseFloat(ex.amount) || 0;
      const cat = ex.category || 'Varios';
      categories[cat] = (categories[cat] || 0) + amt;
    });

    const labels = Object.keys(categories);
    const data = Object.values(categories);

    this.charts['expByCat'] = new Chart(ctx, {
      type: 'pie',
      data: {
        labels,
        datasets: [{
          data,
          backgroundColor: [
            '#4f46e5', '#10b981', '#f59e0b', '#ef4444', '#0ea5e9',
            '#8b5cf6', '#ec4899', '#14b8a6', '#f97316', '#64748b'
          ],
          borderWidth: 0
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { position: 'right', labels: { boxWidth: 12 } } }
      }
    });
  }

  renderSavingsVsDebtsChart() {
    const canvas = document.getElementById('chart-savings-debts');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');

    if (this.charts['savDebts']) this.charts['savDebts'].destroy();

    const calcs = this.calculateFinancialHealth();

    this.charts['savDebts'] = new Chart(ctx, {
      type: 'doughnut',
      data: {
        labels: ['Metas de Ahorro e Inversión', 'Pago de Deudas'],
        datasets: [{
          data: [calcs.totalSavings, calcs.totalDebts],
          backgroundColor: ['#10b981', '#f59e0b'],
          borderWidth: 0
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { position: 'bottom' } }
      }
    });
  }

  /**
   * Evolución de los últimos 6 meses con datos de CADA mes:
   * ingresos (con su historial y extras), presupuesto vigente y lo realmente pagado (pagos + gastos variables).
   * Antes usaba el ingreso de hoy para todos los meses y sumaba pagos pendientes como si fueran salidas.
   */
  getMonthRealOutflow(month) {
    const paid = (this.state.payments[month] || []).filter(p => p.status === 'paid').reduce((a, p) => a + (parseFloat(p.amount) || 0), 0);
    const variable = this.getMonthExpenses(month).reduce((a, x) => a + (parseFloat(x.amount) || 0), 0);
    return paid + variable;
  }

  renderMonthlyEvolutionChart() {
    const canvas = document.getElementById('chart-monthly-evolution');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (this.charts['monEvol']) this.charts['monEvol'].destroy();

    const months = [];
    for (let i = 5; i >= 0; i--) months.push(FamiCore.addMonths(this.state.currentMonth, -i));
    const labels = months.map(m => this.formatMonthDisplay(m).replace(/^(\w{3})\w*/, '$1'));
    const incomeData = months.map(m => this.getTotalIncome(m));
    const budgetData = months.map(m => this.calculateFinancialHealth(m).totalOutflow);
    const realData = months.map(m => this.getMonthRealOutflow(m));

    this.charts['monEvol'] = new Chart(ctx, {
      type: 'line',
      data: {
        labels,
        datasets: [
          { label: 'Ingresos', data: incomeData, borderColor: '#10b981', backgroundColor: 'rgba(16, 185, 129, 0.1)', tension: 0.3, fill: true },
          { label: 'Presupuesto', data: budgetData, borderColor: '#f59e0b', borderDash: [6, 4], tension: 0.3, fill: false },
          { label: 'Pagado real', data: realData, borderColor: '#ef4444', backgroundColor: 'rgba(239, 68, 68, 0.1)', tension: 0.3, fill: true }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { position: 'top' }, tooltip: { callbacks: { label: c => `${c.dataset.label}: ${this.formatMoney(c.parsed.y)}` } } },
        scales: { y: { beginAtZero: true, ticks: { callback: v => this.formatMoney(v) } } }
      }
    });
  }

  // =========================================================
  // GASTOS VARIABLES DEL MES (mercado extra, gastos del día a día)
  // =========================================================
  openExpenseModal(id = null) {
    const $ = x => document.getElementById(x);
    const month = this.state.currentMonth;
    const ex = id ? this.getMonthExpenses(month).find(x => x.id === id) : null;
    this.updatePersonSelectOptions();
    const cat = $('ex-category');
    if (cat && !cat.options.length) cat.innerHTML = FamiCore.CATEGORIES.filter(c => c !== 'Pago de Deuda' && c !== 'Ahorro e Inversión').map(c => `<option>${esc(c)}</option>`).join('');
    $('modal-expense-title').textContent = ex ? 'Editar gasto variable' : 'Agregar gasto variable';
    $('ex-id').value = ex ? ex.id : '';
    const todayDate = FamiCore.todayDate();
    $('ex-date').value = ex ? ex.date : (todayDate.slice(0, 7) === month ? todayDate : `${month}-01`);
    $('ex-description').value = ex ? ex.description : '';
    $('ex-category').value = ex ? (ex.category || 'Varios') : 'Alimentación y Mercado';
    $('ex-amount').value = ex ? ex.amount : '';
    $('ex-paid-by').value = ex ? (ex.paidBy || '') : (this.state.people.length === 1 ? this.state.people[0].id : '');
    $('ex-shared').checked = ex ? ex.shared !== false : true;
    $('ex-delete-btn').hidden = !ex;
    this.openModal('modal-expense');
  }

  saveExpense(e) {
    e.preventDefault();
    const $ = x => document.getElementById(x);
    const month = this.state.currentMonth;
    const amount = parseFloat($('ex-amount').value) || 0;
    const description = $('ex-description').value.trim();
    const paidBy = $('ex-paid-by').value;
    if (!description || amount <= 0) return;
    if (!paidBy && this.state.people.length > 1) {
      this.showToast('Indique quién pagó el gasto.', 'error');
      $('ex-paid-by').focus();
      return;
    }
    const id = $('ex-id').value || ('ex_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
    let date = $('ex-date').value || `${month}-01`;
    if (date.slice(0, 7) !== month) date = `${month}-01`; // el gasto pertenece a la hoja del mes visible
    const item = { id, date, description, category: $('ex-category').value || 'Varios', amount, paidBy, shared: $('ex-shared').checked };
    if (!this.state.expenses) this.state.expenses = {};
    const list = (this.state.expenses[month] || []).filter(x => x.id !== id);
    list.push(item);
    list.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    this.state.expenses[month] = list;
    this.saveState();
    this.closeModal('modal-expense');
    this.render();
  }

  async deleteExpense(id = null) {
    const month = this.state.currentMonth;
    id = id || document.getElementById('ex-id').value;
    const ex = this.getMonthExpenses(month).find(x => x.id === id);
    if (!ex) return;
    if (!(await this.confirmDialog(`¿Eliminar el gasto "${ex.description}" por ${this.formatMoney(ex.amount)}?`, { title: 'Eliminar gasto', confirmText: 'Eliminar', danger: true }))) return;
    this.state.expenses[month] = this.getMonthExpenses(month).filter(x => x.id !== id);
    if (!this.state.expenses[month].length) delete this.state.expenses[month];
    this.saveState();
    this.closeModal('modal-expense');
    this.render();
  }

  renderExpenses() {
    const box = document.getElementById('expenses-list');
    if (!box) return;
    const list = this.getMonthExpenses();
    const label = document.getElementById('expenses-month-label');
    if (label) label.textContent = this.formatMonthDisplay(this.state.currentMonth);
    if (!list.length) {
      box.innerHTML = '<p class="muted-text">Sin gastos variables este mes. Registre aquí lo que no es una obligación fija: mercado extra, droguería, salidas, imprevistos.</p>';
      return;
    }
    const nameOf = id => { const p = this.state.people.find(x => x.id === id); return p ? this.shortName(p.name) : 'Sin pagador'; };
    const total = list.reduce((s, x) => s + (parseFloat(x.amount) || 0), 0);
    box.innerHTML = `<div class="mini-list">${list.map(x => `
      <div class="mini-item">
        <div><div class="mi-title">${esc(x.description)}</div>
          <div class="mi-sub">${esc(this.formatDateTime(x.date))} · ${esc(x.category || 'Varios')} · ${esc(nameOf(x.paidBy))}${x.shared === false ? ' · personal' : ''}</div></div>
        <div class="mi-amount">${this.formatMoney(x.amount)}</div>
        <button class="btn btn-ghost btn-xs" onclick="app.openExpenseModal('${esc(x.id)}')">Editar</button>
      </div>`).join('')}</div>
      <div class="mini-total"><span>Total gastos variables</span><span>${this.formatMoney(total)}</span></div>`;
  }

  // =========================================================
  // INGRESOS EXTRA DEL MES (primas, bonos, ventas)
  // =========================================================
  openExtraIncomeModal(id = null) {
    const $ = x => document.getElementById(x);
    const it = id ? ((this.state.extraIncome || {})[this.state.currentMonth] || []).find(x => x.id === id) : null;
    const sel = $('xi-person');
    sel.innerHTML = this.state.people.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    $('modal-extra-title').textContent = it ? 'Editar ingreso extra' : 'Agregar ingreso extra';
    $('xi-id').value = it ? it.id : '';
    $('xi-person').value = it ? it.personId : (this.state.people[0] || {}).id || '';
    $('xi-description').value = it ? it.description : '';
    $('xi-amount').value = it ? it.amount : '';
    $('xi-delete-btn').hidden = !it;
    this.openModal('modal-extra-income');
  }

  saveExtraIncome(e) {
    e.preventDefault();
    const $ = x => document.getElementById(x);
    const month = this.state.currentMonth;
    const amount = parseFloat($('xi-amount').value) || 0;
    const description = $('xi-description').value.trim();
    if (!description || amount <= 0) return;
    const id = $('xi-id').value || ('xi_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
    if (!this.state.extraIncome) this.state.extraIncome = {};
    const list = (this.state.extraIncome[month] || []).filter(x => x.id !== id);
    list.push({ id, personId: $('xi-person').value, description, amount });
    this.state.extraIncome[month] = list;
    this.saveState();
    this.closeModal('modal-extra-income');
    this.render();
  }

  async deleteExtraIncome() {
    const month = this.state.currentMonth;
    const id = document.getElementById('xi-id').value;
    const list = (this.state.extraIncome || {})[month] || [];
    const it = list.find(x => x.id === id);
    if (!it) return;
    if (!(await this.confirmDialog(`¿Eliminar el ingreso extra "${it.description}"?`, { title: 'Eliminar ingreso', confirmText: 'Eliminar', danger: true }))) return;
    this.state.extraIncome[month] = list.filter(x => x.id !== id);
    if (!this.state.extraIncome[month].length) delete this.state.extraIncome[month];
    this.saveState();
    this.closeModal('modal-extra-income');
    this.render();
  }

  renderExtraIncome() {
    const box = document.getElementById('extra-income-list');
    if (!box) return;
    const label = document.getElementById('extra-month-label');
    if (label) label.textContent = this.formatMonthDisplay(this.state.currentMonth);
    const list = (this.state.extraIncome || {})[this.state.currentMonth] || [];
    if (!list.length) {
      box.innerHTML = '<p class="muted-text">Sin ingresos extra este mes (primas, bonos, ventas, arriendos recibidos...). Se suman al ingreso del mes sin cambiar el sueldo base ni el % de participación.</p>';
      return;
    }
    const nameOf = id => { const p = this.state.people.find(x => x.id === id); return p ? p.name : '—'; };
    const total = list.reduce((s, x) => s + (parseFloat(x.amount) || 0), 0);
    box.innerHTML = `<div class="mini-list">${list.map(x => `
      <div class="mini-item">
        <div><div class="mi-title">${esc(x.description)}</div><div class="mi-sub">${esc(nameOf(x.personId))}</div></div>
        <div class="mi-amount">${this.formatMoney(x.amount)}</div>
        <button class="btn btn-ghost btn-xs" onclick="app.openExtraIncomeModal('${esc(x.id)}')">Editar</button>
      </div>`).join('')}</div>
      <div class="mini-total"><span>Total ingresos extra</span><span>${this.formatMoney(total)}</span></div>`;
  }

  // =========================================================
  // LIQUIDACIÓN: QUIÉN LE DEBE A QUIÉN
  // =========================================================
  renderSettlement() {
    const targets = [document.getElementById('dash-settlement'), document.getElementById('people-settlement')].filter(Boolean);
    if (!targets.length) return;
    let html;
    if (this.state.people.length < 2) {
      html = '<p class="muted-text">Se calcula cuando el hogar tiene dos o más integrantes.</p>';
    } else {
      const st = this.getSettlement();
      const anyPaid = st.people.some(r => r.paid > 0);
      if (!anyPaid) {
        html = '<p class="muted-text">Aún no hay pagos registrados este mes. A medida que marquen pagos (indicando quién pagó) aquí verán si alguien puso de más.</p>';
      } else {
        html = st.people.map(r => `
          <div class="settle-row">
            <span><strong>${esc(this.shortName(r.name))}</strong> <span class="muted-text">pagó ${this.formatMoney(r.paid)} · le correspondía ${this.formatMoney(r.share)}</span></span>
            <span class="${r.balance >= 0 ? 'settle-pos' : 'settle-neg'}">${r.balance >= 0 ? '+' : '−'}${this.formatMoney(Math.abs(r.balance))}</span>
          </div>`).join('') +
          (st.transfers.length
            ? st.transfers.map(t => `<div class="settle-transfer">${esc(this.shortName(t.fromName))} le debe ${this.formatMoney(t.amount)} a ${esc(this.shortName(t.toName))}</div>`).join('')
            : '<div class="settle-even">Están a paz y salvo: cada uno pagó lo que le correspondía.</div>');
      }
    }
    targets.forEach(t => { t.innerHTML = html; });
  }

  // =========================================================
  // VENCIMIENTOS (día de pago)
  // =========================================================
  /** Etiqueta de vencimiento para un pago pendiente del mes visible. */
  dueInfo(pay, ob) {
    if (!ob || !ob.dueDay || pay.status === 'paid') return null;
    const month = this.state.currentMonth;
    if (this.isPastMonth(month)) return { days: -99, cls: 'due-late', text: 'Vencido' };
    const days = FamiCore.daysUntilDue(ob.dueDay, month);
    if (days === null) return null;
    if (days < 0) return { days, cls: 'due-late', text: `Venció hace ${-days} día${days === -1 ? '' : 's'}` };
    if (days === 0) return { days, cls: 'due-late', text: 'Vence hoy' };
    if (days <= 3) return { days, cls: 'due-soon', text: `Vence en ${days} día${days === 1 ? '' : 's'}` };
    return { days, cls: 'due-ok', text: `Vence el ${ob.dueDay}` };
  }

  dueTagHtml(pay, ob) {
    const d = this.dueInfo(pay, ob);
    return d ? `<span class="due-tag ${d.cls}">${esc(d.text)}</span>` : '';
  }

  renderDueAlert() {
    const box = document.getElementById('dash-due-alert');
    if (!box) return;
    const month = this.state.currentMonth;
    if (month !== this.getTodayMonth()) { box.innerHTML = ''; return; }
    const items = (this.state.payments[month] || []).filter(p => p.status === 'pending').map(p => {
      const ob = this.state.obligations.find(o => o.id === p.obligationId);
      const d = this.dueInfo(p, ob);
      return d && d.days <= 3 ? { ob, d, p } : null;
    }).filter(Boolean).sort((a, b) => a.d.days - b.d.days);
    if (!items.length) { box.innerHTML = ''; return; }
    const late = items.some(x => x.d.days <= 0);
    const names = items.slice(0, 3).map(x => `${x.ob.name} (${x.d.text.toLowerCase()})`).join(', ');
    box.innerHTML = `<div class="due-alert ${late ? 'is-late' : ''}" role="alert">⏰ <span>${esc(names)}${items.length > 3 ? ` y ${items.length - 3} más` : ''}</span></div>`;
  }

  // =========================================================
  // RESUMEN ANUAL Y EXPORTACIÓN A EXCEL (CSV)
  // =========================================================
  getAnnualRows(year) {
    const rows = [];
    for (let m = 1; m <= 12; m++) {
      const month = `${year}-${String(m).padStart(2, '0')}`;
      const c = this.calculateFinancialHealth(month);
      const paid = (this.state.payments[month] || []).filter(p => p.status === 'paid').reduce((a, p) => a + (parseFloat(p.amount) || 0), 0);
      const saved = (this.state.savingsPlans || []).reduce((a, pl) => a + ((pl.schedule || []).find(r => r.month === month)?.real || 0), 0);
      rows.push({ month, income: c.totalIncome, budget: c.totalOutflow - c.variableExpenses, paid, variable: c.variableExpenses, saved, balance: c.totalIncome - paid - c.variableExpenses });
    }
    return rows;
  }

  renderAnnualSummary() {
    const box = document.getElementById('annual-summary');
    if (!box) return;
    const sel = document.getElementById('annual-year');
    const years = new Set([this.state.currentMonth.slice(0, 4), this.getTodayMonth().slice(0, 4)]);
    Object.keys(this.state.payments).concat(Object.keys(this.state.expenses || {})).forEach(m => years.add(m.slice(0, 4)));
    const list = [...years].filter(y => /^\d{4}$/.test(y)).sort().reverse();
    if (sel) {
      const cur = sel.value || this.state.currentMonth.slice(0, 4);
      sel.innerHTML = list.map(y => `<option ${y === cur ? 'selected' : ''}>${y}</option>`).join('');
    }
    const year = (sel && sel.value) || this.state.currentMonth.slice(0, 4);
    const today = this.getTodayMonth();
    // Desde el primer mes con información (no se listan meses anteriores a que el hogar empezara a registrar)
    const firsts = [...this.state.obligations.map(o => o.startMonth), ...Object.keys(this.state.payments).filter(m => (this.state.payments[m] || []).length),
      ...Object.keys(this.state.expenses || {}), ...Object.keys(this.state.extraIncome || {})].filter(FamiCore.isMonth).sort();
    const first = firsts[0] || today;
    const rows = this.getAnnualRows(year).filter(r => (r.month <= today && r.month >= first) || r.paid || r.variable);
    if (!rows.length) { box.innerHTML = '<p class="muted-text">Sin información registrada en ' + esc(year) + '.</p>'; return; }
    const sum = k => rows.reduce((a, r) => a + r[k], 0);
    const f = v => this.formatMoney(v);
    box.innerHTML = `
      <table class="annual-table">
        <thead><tr><th>Mes</th><th>Ingresos</th><th>Presupuesto fijo</th><th>Pagado</th><th>Gastos variables</th><th>Ahorro real</th><th>Balance</th></tr></thead>
        <tbody>${rows.map(r => `<tr class="${r.month === this.state.currentMonth ? 'is-current' : ''}"><td>${esc(this.formatMonthDisplay(r.month))}</td><td>${f(r.income)}</td><td>${f(r.budget)}</td><td>${f(r.paid)}</td><td>${f(r.variable)}</td><td>${f(r.saved)}</td><td class="${r.balance < 0 ? 'neg' : ''}">${f(r.balance)}</td></tr>`).join('')}</tbody>
        <tfoot><tr><td>Total ${esc(year)}</td><td>${f(sum('income'))}</td><td>${f(sum('budget'))}</td><td>${f(sum('paid'))}</td><td>${f(sum('variable'))}</td><td>${f(sum('saved'))}</td><td class="${sum('balance') < 0 ? 'neg' : ''}">${f(sum('balance'))}</td></tr></tfoot>
      </table>`;
  }

  /** Descarga un CSV (abre en Excel) con todos los movimientos del año: pagos, gastos variables e ingresos extra. */
  exportYearCSV(download = true) {
    const year = document.getElementById('annual-year')?.value || this.state.currentMonth.slice(0, 4);
    const person = id => (this.state.people.find(p => p.id === id) || {}).name || '';
    const obMap = {};
    this.state.obligations.forEach(o => { obMap[o.id] = o; });
    const rows = [['Mes', 'Tipo', 'Concepto', 'Categoría', 'Estado', 'Fecha', 'Quién', 'Monto', 'Notas']];
    const months = new Set([...Object.keys(this.state.payments), ...Object.keys(this.state.expenses || {}), ...Object.keys(this.state.extraIncome || {})]);
    [...months].filter(m => m.startsWith(year)).sort().forEach(m => {
      (this.state.payments[m] || []).forEach(p => {
        const o = obMap[p.obligationId] || {};
        rows.push([m, o.type === 'debt' ? 'Deuda' : o.type === 'savings' ? 'Ahorro' : 'Obligación', o.name || p.obligationId, o.category || '',
          p.status === 'paid' ? 'Pagado' : 'Pendiente', p.date || '', person(p.paidBy), Math.round(parseFloat(p.amount) || 0), p.notes || '']);
      });
      ((this.state.expenses || {})[m] || []).forEach(x => rows.push([m, 'Gasto variable', x.description, x.category || '', 'Pagado', x.date || '', person(x.paidBy), Math.round(x.amount), x.shared === false ? 'Personal' : 'Compartido']));
      ((this.state.extraIncome || {})[m] || []).forEach(x => rows.push([m, 'Ingreso extra', x.description, '', 'Recibido', '', person(x.personId), Math.round(x.amount), '']));
    });
    if (!download) return rows;
    const blob = new Blob([FamiCore.toCSV(rows)], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `famifinanzas_${year}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    this.showToast(`Exportado: ${rows.length - 1} movimientos de ${year}.`, 'ok');
    return rows;
  }

  // =========================================================
  // MÓDULO DE PLANEACIÓN DE AHORRO FAMILIAR E INDIVIDUAL
  // =========================================================

  openSavingsPlanModal(planId = null) {
    if (!this.state.savingsPlans) this.state.savingsPlans = [];

    // Poblar dinámicamente el selector de modalidad / responsable con los integrantes actuales
    const targetSelect = document.getElementById('sp-target-type');
    if (targetSelect) {
      let optionsHtml = '<option value="shared">👨‍👩‍👧 En Conjunto (Familiar - Aporte Proporcional)</option>';
      this.state.people.forEach(p => {
        optionsHtml += `<option value="${p.id}">👤 Individual - ${esc(p.name)}</option>`;
      });
      targetSelect.innerHTML = optionsHtml;
    }

    let plan = null;
    if (planId === 'new') {
      plan = null;
    } else if (typeof planId === 'string') {
      plan = this.state.savingsPlans.find(p => p.id === planId) || null;
    } else {
      plan = this.state.savingsPlans.find(p => p.active) || null;
    }

    const today = this.getSystemMonth();
    const [curY] = today.split('-');
    const yearEnd = `${curY}-12`;

    const targetType = plan ? (plan.targetType || 'shared') : 'shared';
    if (targetSelect) targetSelect.value = targetType;

    const idInput = document.getElementById('sp-plan-id');
    if (idInput) idInput.value = plan ? plan.id : '';

    const modalTitle = document.getElementById('sp-modal-title');
    if (modalTitle) modalTitle.textContent = plan ? '✏️ Editar Meta de Ahorro' : '🎯 Establecer Meta de Ahorro';

    const nameInput = document.getElementById('sp-name');
    if (nameInput) {
      if (plan) {
        nameInput.value = plan.name;
      } else {
        nameInput.value = targetType === 'shared' ? 'Meta de Ahorro Familiar' : 'Meta de Ahorro Individual';
      }
    }

    document.getElementById('sp-goal').value = plan ? plan.goal : '';
    document.getElementById('sp-start').value = plan ? plan.startMonth : today;
    document.getElementById('sp-end').value = plan ? plan.endMonth : yearEnd;
    document.getElementById('sp-method').value = plan ? plan.method : 'uniform';
    document.getElementById('sp-first-payment').value = plan ? (plan.firstPayment || '') : '';

    this.onSavingsMethodChange();
    this.previewSavingsPlan();

    this.openModal('modal-savings-plan');
  }

  onSavingsTargetTypeChange() {
    const targetType = document.getElementById('sp-target-type')?.value || 'shared';
    const nameInput = document.getElementById('sp-name');
    const planId = document.getElementById('sp-plan-id')?.value;

    // Si es un plan nuevo y el nombre es el sugerido por defecto, actualizar el texto sugerido
    if (!planId && nameInput) {
      if (targetType === 'shared') {
        nameInput.value = 'Meta de Ahorro Familiar';
      } else {
        const person = this.state.people.find(p => p.id === targetType);
        nameInput.value = `Meta de Ahorro - ${person ? person.name : 'Individual'}`;
      }
    }

    this.previewSavingsPlan();
  }

  onSavingsMethodChange() {
    const method = document.getElementById('sp-method')?.value;
    const group = document.getElementById('sp-first-payment-group');
    if (group) group.style.display = (method === 'uniform') ? 'none' : '';
    this.previewSavingsPlan();
  }

  previewSavingsPlan() {
    const goal = parseInt(document.getElementById('sp-goal')?.value) || 0;
    const start = document.getElementById('sp-start')?.value;
    const end = document.getElementById('sp-end')?.value;
    const method = document.getElementById('sp-method')?.value || 'uniform';
    const firstPayment = parseInt(document.getElementById('sp-first-payment')?.value) || 0;
    const targetType = document.getElementById('sp-target-type')?.value || 'shared';

    const msgEl = document.getElementById('sp-validation-msg');
    const previewArea = document.getElementById('sp-preview-area');

    if (!goal || !start || !end || start > end) {
      if (previewArea) previewArea.style.display = 'none';
      if (msgEl) msgEl.style.display = 'none';
      return;
    }

    const months = SavingsEngine.generateMonthRange(start, end);
    const result = SavingsEngine.generatePlan(goal, months, method, firstPayment, this.state.people, targetType);

    if (!result.valid) {
      if (msgEl) {
        msgEl.style.display = 'block';
        msgEl.style.background = 'var(--danger-bg)';
        msgEl.style.color = 'var(--danger)';
        msgEl.style.border = '1px solid var(--danger)';
        msgEl.textContent = '⚠️ ' + result.error;
      }
      if (previewArea) previewArea.style.display = 'none';
      return;
    }

    const targetPerson = this.state.people.find(p => p.id === targetType);
    if (msgEl) {
      msgEl.style.display = 'block';
      msgEl.style.background = 'var(--success-bg)';
      msgEl.style.color = 'var(--success)';
      msgEl.style.border = '1px solid var(--success)';
      if (targetType === 'shared') {
        msgEl.textContent = `✅ Plan Familiar viable: ${months.length} mes(es), cuota promedio $${SavingsEngine.formatCOP(goal / months.length)}/mes dividido proporcionalmente. Total exacto: $${SavingsEngine.formatCOP(goal)}.`;
      } else {
        msgEl.textContent = `✅ Plan Individual viable para ${targetPerson ? targetPerson.name : 'el integrante'}: ${months.length} mes(es), cuota promedio $${SavingsEngine.formatCOP(goal / months.length)}/mes (asumido al 100%). Total exacto: $${SavingsEngine.formatCOP(goal)}.`;
      }
    }

    const curr = this.state.settings.currency;
    const trHead = document.getElementById('sp-preview-tr-head');
    const tbody = document.getElementById('sp-preview-tbody');

    if (trHead) {
      if (targetType === 'shared') {
        trHead.innerHTML = `
          <th style="padding:0.4rem 0.6rem; text-align:left;">Mes</th>
          <th style="padding:0.4rem 0.6rem; text-align:right;">Cuota Total</th>
          ${this.state.people.map(p => `<th style="padding:0.4rem 0.6rem; text-align:right; color:${p.color};">${esc(p.name)}</th>`).join('')}
          <th style="padding:0.4rem 0.6rem; text-align:right;">Acumulado</th>
        `;
      } else {
        trHead.innerHTML = `
          <th style="padding:0.4rem 0.6rem; text-align:left;">Mes</th>
          <th style="padding:0.4rem 0.6rem; text-align:right;">Cuota Meta</th>
          <th style="padding:0.4rem 0.6rem; text-align:right; color:${targetPerson?.color || 'var(--primary)'};">Aporte Titular (${esc(targetPerson ? targetPerson.name : 'Individual')})</th>
          <th style="padding:0.4rem 0.6rem; text-align:right;">Acumulado</th>
        `;
      }
    }

    if (tbody) {
      tbody.innerHTML = result.schedule.map(row => {
        if (targetType === 'shared') {
          return `<tr style="border-bottom:1px solid var(--border-color);">
            <td style="padding:0.35rem 0.6rem;">${this.formatMonthDisplay(row.month)}</td>
            <td style="padding:0.35rem 0.6rem; text-align:right; font-weight:600;">${curr}${SavingsEngine.formatCOP(row.planned)}</td>
            ${this.state.people.map(per => `<td style="padding:0.35rem 0.6rem; text-align:right; color:${safeColor(per.color)};">${curr}${SavingsEngine.formatCOP((row.contributions || {})[per.id] || 0)}</td>`).join('')}
            <td style="padding:0.35rem 0.6rem; text-align:right; color:var(--text-muted);">${curr}${SavingsEngine.formatCOP(row.accumulated)}</td>
          </tr>`;
        } else {
          return `<tr style="border-bottom:1px solid var(--border-color);">
            <td style="padding:0.35rem 0.6rem;">${this.formatMonthDisplay(row.month)}</td>
            <td style="padding:0.35rem 0.6rem; text-align:right; font-weight:600;">${curr}${SavingsEngine.formatCOP(row.planned)}</td>
            <td style="padding:0.35rem 0.6rem; text-align:right; font-weight:600; color:${targetPerson?.color || 'var(--primary)'};">${curr}${SavingsEngine.formatCOP(row.planned)}</td>
            <td style="padding:0.35rem 0.6rem; text-align:right; color:var(--text-muted);">${curr}${SavingsEngine.formatCOP(row.accumulated)}</td>
          </tr>`;
        }
      }).join('');
    }

    if (previewArea) previewArea.style.display = 'block';
  }

  saveSavingsPlan(e) {
    e.preventDefault();
    const planId = document.getElementById('sp-plan-id')?.value;
    const targetType = document.getElementById('sp-target-type')?.value || 'shared';
    const goal = parseInt(document.getElementById('sp-goal').value) || 0;
    const start = document.getElementById('sp-start').value;
    const end = document.getElementById('sp-end').value;
    const method = document.getElementById('sp-method').value;
    const firstPayment = parseInt(document.getElementById('sp-first-payment').value) || 0;
    const name = document.getElementById('sp-name').value.trim() || (targetType === 'shared' ? 'Meta Familiar' : 'Meta Individual');

    if (!goal || !start || !end || start > end) { this.alertDialog('Completa todos los campos correctamente.'); return; }

    const months = SavingsEngine.generateMonthRange(start, end);
    const result = SavingsEngine.generatePlan(goal, months, method, firstPayment, this.state.people, targetType);
    if (!result.valid) { this.alertDialog(result.error); return; }

    if (!this.state.savingsPlans) this.state.savingsPlans = [];

    // Desactivar temporalmente todos los planes para dejar activo el actual
    this.state.savingsPlans.forEach(p => p.active = false);

    const existing = planId
      ? this.state.savingsPlans.find(p => p.id === planId)
      : this.state.savingsPlans.find(p => p.startMonth === start && p.endMonth === end && p.targetType === targetType);

    // Conservar datos reales ya registrados en meses coincidentes
    const existingRealData = {};
    if (existing) {
      existing.schedule.forEach(row => { existingRealData[row.month] = { real: row.real, realNotes: row.realNotes }; });
    }
    result.schedule.forEach(row => {
      if (existingRealData[row.month]) {
        row.real = existingRealData[row.month].real;
        row.realNotes = existingRealData[row.month].realNotes;
      }
    });

    const targetPerson = this.state.people.find(p => p.id === targetType);
    const targetName = targetType === 'shared' ? 'Familiar (En Conjunto)' : (targetPerson ? targetPerson.name : 'Individual');

    const plan = {
      id: existing ? existing.id : ('sp_' + Date.now()),
      name,
      targetType,
      targetName,
      goal,
      startMonth: start,
      endMonth: end,
      method,
      firstPayment,
      active: true,
      schedule: result.schedule
    };

    const idx = this.state.savingsPlans.findIndex(p => p.id === plan.id);
    if (idx !== -1) this.state.savingsPlans[idx] = plan;
    else this.state.savingsPlans.push(plan);

    this.saveState();
    this.closeModal('modal-savings-plan');
    this.render();
  }

  switchSavingsPlan(planId) {
    if (!this.state.savingsPlans) return;
    this.state.savingsPlans.forEach(p => {
      p.active = (p.id === planId);
    });
    this.saveState();
    this.renderSavings();
  }

  renderSavings() {
    const kpisEl = document.getElementById('savings-kpis');
    const planAreaEl = document.getElementById('savings-plan-area');
    const selectorBar = document.getElementById('savings-plan-selector-bar');
    if (!kpisEl || !planAreaEl) return;

    if (!this.state.savingsPlans) this.state.savingsPlans = [];

    // Renderizar barra de selector de metas (pestañas / pills)
    if (selectorBar) {
      if (this.state.savingsPlans.length > 0) {
        selectorBar.innerHTML = `
          <div class="savings-plan-nav">
            <span style="font-size:0.85rem; font-weight:600; color:var(--text-muted); margin-right:0.3rem;">🎯 Metas:</span>
            ${this.state.savingsPlans.map(p => {
              const isShared = !p.targetType || p.targetType === 'shared';
              const icon = isShared ? '👨‍👩‍👧' : '👤';
              const realSum = (p.schedule || []).reduce((s, r) => s + (r.real || 0), 0);
              const pPct = p.goal > 0 ? Math.min(100, (realSum / p.goal) * 100) : 0;
              return `
                <button class="savings-plan-pill ${p.active ? 'active' : ''}" onclick="app.switchSavingsPlan('${p.id}')" title="${esc(p.name)}">
                  <span>${icon}</span>
                  <span>${esc(p.name)}</span>
                  <span class="badge-pct">${pPct.toFixed(0)}%</span>
                </button>
              `;
            }).join('')}
            <button class="btn btn-secondary btn-sm" onclick="app.openSavingsPlanModal('new')" style="border-radius:var(--radius-full); margin-left:0.5rem;" title="Crear nueva meta familiar o individual">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
              Nueva Meta
            </button>
          </div>
        `;
      } else {
        selectorBar.innerHTML = '';
      }
    }

    let plan = this.state.savingsPlans.find(p => p.active);
    if (!plan && this.state.savingsPlans.length > 0) {
      plan = this.state.savingsPlans[0];
      plan.active = true;
    }

    const curr = this.state.settings.currency;

    if (!plan) {
      kpisEl.innerHTML = '';
      planAreaEl.innerHTML = `
        <div style="text-align:center; padding: 3.5rem 1rem; background: var(--bg-surface); border-radius: var(--radius-lg); border: 1.5px dashed var(--border-color);">
          <div style="font-size: 3rem; margin-bottom: 0.8rem;">🎯</div>
          <h3 style="margin-bottom: 0.4rem;">No hay metas de ahorro activas</h3>
          <p class="muted-text" style="margin-bottom: 1.5rem; max-width: 450px; margin-left: auto; margin-right: auto;">
            Establezca metas de ahorro en conjunto para la familia o metas individuales para cada integrante.
          </p>
          <button class="btn btn-primary" onclick="app.openSavingsPlanModal('new')">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
            Crear Primera Meta de Ahorro
          </button>
        </div>
      `;
      return;
    }

    const today = this.getSystemMonth();
    const totalReal = plan.schedule.reduce((s, r) => s + (r.real || 0), 0);
    const totalPlanned = plan.schedule.reduce((s, r) => s + r.planned, 0);
    const pct = totalPlanned > 0 ? Math.min(100, (totalReal / plan.goal) * 100) : 0;
    const monthsRemaining = plan.schedule.filter(r => r.month > today).length;
    const avgMonthly = plan.schedule.length > 0 ? (plan.goal / plan.schedule.length) : 0;
    const isShared = !plan.targetType || plan.targetType === 'shared';
    const targetPerson = !isShared ? this.state.people.find(p => p.id === plan.targetType) : null;

    let targetBadge = '';
    if (isShared) {
      targetBadge = `<span style="background:var(--primary-light); color:var(--primary); font-size:0.8rem; font-weight:600; padding:0.3rem 0.75rem; border-radius:var(--radius-full); border:1px solid rgba(79,70,229,0.3);">👨‍👩‍👧 Meta en Conjunto (Familiar)</span>`;
    } else {
      const color = targetPerson?.color || 'var(--success)';
      targetBadge = `<span style="background:${color}18; color:${color}; font-size:0.8rem; font-weight:600; padding:0.3rem 0.75rem; border-radius:var(--radius-full); border:1px solid ${color}40;">👤 Meta Individual: ${esc(targetPerson ? targetPerson.name : (plan.targetName || 'Individual'))}</span>`;
    }

    // Per-person participation cards
    let participationCards = '';
    if (isShared) {
      const ratios = SavingsEngine.calculateIncomeRatios(this.state.people);
      const personSummaries = this.state.people.map((p, i) => {
        const ratio = ratios[i] || 0;
        const totalContrib = plan.schedule.reduce((s, row) => s + ((row.contributions || {})[p.id] || 0), 0);
        const nextRow = plan.schedule.find(r => r.month >= today);
        const nextContrib = nextRow ? ((nextRow.contributions || {})[p.id] || 0) : 0;
        return { name: p.name, color: p.color, ratio, totalContrib, nextContrib };
      });

      participationCards = personSummaries.map(ps => `
        <div class="metric-card" style="border-left: 4px solid ${ps.color};">
          <div class="metric-icon" style="background:${ps.color}20;"><span style="font-size:1rem;">${esc(ps.name.charAt(0))}</span></div>
          <div class="metric-info">
            <span class="metric-label">👤 ${esc(ps.name)} (${(ps.ratio * 100).toFixed(1)}%)</span>
            <span class="metric-value" style="font-size:0.95rem;">${this.formatMoney(ps.nextContrib)}/mes</span>
            <span style="font-size:0.78rem; color:var(--text-muted);">Acumulado plan: ${this.formatMoney(ps.totalContrib)}</span>
          </div>
        </div>
      `).join('');
    } else {
      const pColor = targetPerson?.color || 'var(--primary)';
      const pName = targetPerson ? targetPerson.name : (plan.targetName || 'Integrante');
      const nextRow = plan.schedule.find(r => r.month >= today);
      const nextContrib = nextRow ? nextRow.planned : avgMonthly;
      participationCards = `
        <div class="metric-card" style="border-left: 4px solid ${pColor};">
          <div class="metric-icon" style="background:${pColor}20;"><span style="font-size:1.1rem;">👤</span></div>
          <div class="metric-info">
            <span class="metric-label">🎯 Titular Responsable</span>
            <span class="metric-value" style="font-size:0.95rem; color:${pColor};">${esc(pName)} (100%)</span>
            <span style="font-size:0.78rem; color:var(--text-muted);">Cuota actual: ${this.formatMoney(nextContrib)}/mes</span>
          </div>
        </div>
      `;
    }

    kpisEl.innerHTML = `
      <div class="metric-card card-savings">
        <div class="metric-icon"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg></div>
        <div class="metric-info"><span class="metric-label">🎯 Meta Total</span><span class="metric-value">${this.formatMoney(plan.goal)}</span></div>
      </div>
      <div class="metric-card card-income">
        <div class="metric-icon"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 6 13.5 15.5 8.5 10.5 1 18"/></svg></div>
        <div class="metric-info"><span class="metric-label">💰 Ahorrado (Real)</span><span class="metric-value">${this.formatMoney(totalReal)}</span></div>
      </div>
      <div class="metric-card card-remaining">
        <div class="metric-icon"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 18 13.5 8.5 8.5 13.5 1 6"/></svg></div>
        <div class="metric-info"><span class="metric-label">⏳ Falta por Ahorrar</span><span class="metric-value" style="color:${plan.goal - totalReal > 0 ? 'var(--warning)' : 'var(--success)'};">${this.formatMoney(Math.max(0, plan.goal - totalReal))}</span></div>
      </div>
      <div class="metric-card card-debt">
        <div class="metric-icon"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg></div>
        <div class="metric-info"><span class="metric-label">📅 Meses Restantes</span><span class="metric-value">${monthsRemaining}</span></div>
      </div>
      ${participationCards}
    `;

    // Table rows
    const tableRows = plan.schedule.map(row => {
      const realPaid = row.real || 0;
      const diff = realPaid - row.planned;
      const diffColor = diff >= 0 ? 'var(--success)' : 'var(--danger)';
      const isCurrentMonth = row.month === today;
      const isFuture = row.month > today;
      const realDisplay = realPaid > 0 ? `${curr}${SavingsEngine.formatCOP(realPaid)}` : (isFuture ? '<span style="color:var(--text-muted)">—</span>' : '<span style="color:var(--warning)">Pendiente</span>');
      const diffDisplay = realPaid > 0 ? `<span style="color:${diffColor};font-weight:600;">${diff >= 0 ? '+' : ''}${curr}${SavingsEngine.formatCOP(diff)}</span>` : '—';
      const actionBtn = !isFuture
        ? `<button class="btn btn-primary btn-sm" onclick="app.openRegisterSavingModal('${plan.id}','${row.month}',${row.planned})">✅ Registrar</button>`
        : '';

      if (isShared) {
        return `<tr style="background:${isCurrentMonth ? 'var(--primary-light)' : 'transparent'}; border-bottom:1px solid var(--border-color);">
          <td style="padding:0.5rem 0.75rem; font-weight:${isCurrentMonth ? '700' : '400'};">${this.formatMonthDisplay(row.month)}${isCurrentMonth ? ' ◀' : ''}</td>
          <td style="padding:0.5rem 0.75rem; text-align:right; font-weight:600;">${curr}${SavingsEngine.formatCOP(row.planned)}</td>
          ${this.state.people.map(per => `<td style="padding:0.5rem 0.75rem; text-align:right; color:${safeColor(per.color)};">${curr}${SavingsEngine.formatCOP((row.contributions || {})[per.id] || 0)}</td>`).join('')}
          <td style="padding:0.5rem 0.75rem; text-align:right;">${curr}${SavingsEngine.formatCOP(row.accumulated)}</td>
          <td style="padding:0.5rem 0.75rem; text-align:right;">${realDisplay}</td>
          <td style="padding:0.5rem 0.75rem; text-align:right;">${diffDisplay}</td>
          <td style="padding:0.5rem 0.75rem; text-align:right;">${actionBtn}</td>
        </tr>`;
      } else {
        const pColor = targetPerson?.color || 'var(--primary)';
        return `<tr style="background:${isCurrentMonth ? 'var(--primary-light)' : 'transparent'}; border-bottom:1px solid var(--border-color);">
          <td style="padding:0.5rem 0.75rem; font-weight:${isCurrentMonth ? '700' : '400'};">${this.formatMonthDisplay(row.month)}${isCurrentMonth ? ' ◀' : ''}</td>
          <td style="padding:0.5rem 0.75rem; text-align:right; font-weight:600;">${curr}${SavingsEngine.formatCOP(row.planned)}</td>
          <td style="padding:0.5rem 0.75rem; text-align:right; font-weight:600; color:${pColor};">${curr}${SavingsEngine.formatCOP(row.planned)}</td>
          <td style="padding:0.5rem 0.75rem; text-align:right;">${curr}${SavingsEngine.formatCOP(row.accumulated)}</td>
          <td style="padding:0.5rem 0.75rem; text-align:right;">${realDisplay}</td>
          <td style="padding:0.5rem 0.75rem; text-align:right;">${diffDisplay}</td>
          <td style="padding:0.5rem 0.75rem; text-align:right;">${actionBtn}</td>
        </tr>`;
      }
    }).join('');

    let tableHeaders = '';
    if (isShared) {
      tableHeaders = `
        <th style="padding:0.5rem 0.75rem;text-align:left;">Mes</th>
        <th style="padding:0.5rem 0.75rem;text-align:right;">Cuota Total</th>
        ${this.state.people.map(p => `<th style="padding:0.5rem 0.75rem; text-align:right; color:${p.color};">${esc(this.shortName(p.name))}</th>`).join('')}
        <th style="padding:0.5rem 0.75rem;text-align:right;">Acumulado Plan</th>
        <th style="padding:0.5rem 0.75rem;text-align:right;">Real</th>
        <th style="padding:0.5rem 0.75rem;text-align:right;">Diferencia</th>
        <th style="padding:0.5rem 0.75rem;text-align:right;">Acción</th>
      `;
    } else {
      const pColor = targetPerson?.color || 'var(--primary)';
      const pName = targetPerson ? targetPerson.name : (plan.targetName || 'Titular');
      tableHeaders = `
        <th style="padding:0.5rem 0.75rem;text-align:left;">Mes</th>
        <th style="padding:0.5rem 0.75rem;text-align:right;">Cuota Meta</th>
        <th style="padding:0.5rem 0.75rem;text-align:right; color:${pColor};">Aporte ${esc(this.shortName(pName))}</th>
        <th style="padding:0.5rem 0.75rem;text-align:right;">Acumulado Plan</th>
        <th style="padding:0.5rem 0.75rem;text-align:right;">Real</th>
        <th style="padding:0.5rem 0.75rem;text-align:right;">Diferencia</th>
        <th style="padding:0.5rem 0.75rem;text-align:right;">Acción</th>
      `;
    }

    // Compute progress bar
    const progBar = `
      <div style="background:var(--border-color);border-radius:999px;height:10px;overflow:hidden;margin-bottom:0.4rem;">
        <div style="width:${pct.toFixed(1)}%;background:linear-gradient(90deg,var(--success),var(--primary));height:100%;border-radius:999px;transition:width 0.5s;"></div>
      </div>
      <div style="display:flex;justify-content:space-between;font-size:0.8rem;color:var(--text-muted);">
        <span>${pct.toFixed(1)}% completado</span>
        <span>Promedio mensual: ${this.formatMoney(avgMonthly)}</span>
      </div>`;

    // Recommendations
    const recs = this.getSavingsRecommendations(plan, totalReal, today, monthsRemaining);

    planAreaEl.innerHTML = `
      <div style="margin-bottom:1.25rem;">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:0.5rem; margin-bottom:0.6rem;">
          <div style="display:flex; align-items:center; gap:0.75rem; flex-wrap:wrap;">
            <h3 style="margin:0; font-size:1.3rem;">${esc(plan.name)}</h3>
            ${targetBadge}
          </div>
          <div style="display:flex; gap:0.5rem;">
            <button class="btn btn-secondary btn-sm" onclick="app.openSavingsPlanModal('${plan.id}')">✏️ Editar Meta</button>
            <button class="btn btn-danger btn-sm" onclick="app.deleteSavingsPlan('${plan.id}')">🗑️ Eliminar</button>
          </div>
        </div>
        ${progBar}
      </div>

      ${recs.length ? `<div style="padding:0.75rem 1rem; border-radius:var(--radius-md); background:var(--info-bg); border:1px solid var(--info); color:var(--info); margin-bottom:1rem; font-size:0.875rem;">
        <strong>💡 Recomendaciones y Seguimiento:</strong>
        <ul style="margin:0.4rem 0 0 1rem;">${recs.map(r => `<li>${esc(r)}</li>`).join('')}</ul>
      </div>` : ''}

      <div class="savings-table-wrap">
        <table class="savings-table">
          <thead>
            <tr style="background:var(--bg-hover);color:var(--text-secondary);">
              ${tableHeaders}
            </tr>
          </thead>
          <tbody>${tableRows}</tbody>
        </table>
      </div>

      <div style="margin-top:1.5rem;">
        <h4 style="margin-bottom:1rem;">📊 Visualización de la Meta</h4>
        <div class="savings-charts-grid">
          <div style="background:var(--bg-surface);border-radius:var(--radius-md);padding:1rem;border:1px solid var(--border-color);">
            <h5 style="font-size:0.8rem;color:var(--text-muted);margin-bottom:0.5rem;">Ahorro Mensual (Planificado vs Real)</h5>
            <div style="height:160px;"><canvas id="savings-chart-monthly"></canvas></div>
          </div>
          <div style="background:var(--bg-surface);border-radius:var(--radius-md);padding:1rem;border:1px solid var(--border-color);">
            <h5 style="font-size:0.8rem;color:var(--text-muted);margin-bottom:0.5rem;">Acumulado hacia la Meta</h5>
            <div style="height:160px;"><canvas id="savings-chart-cumulative"></canvas></div>
          </div>
          <div style="background:var(--bg-surface);border-radius:var(--radius-md);padding:1rem;border:1px solid var(--border-color);">
            <h5 style="font-size:0.8rem;color:var(--text-muted);margin-bottom:0.5rem;">${isShared ? 'Participación por Persona' : 'Cumplimiento de la Meta'}</h5>
            <div style="height:160px;"><canvas id="savings-chart-share"></canvas></div>
          </div>
        </div>
      </div>
    `;

    // Render charts after DOM updates
    setTimeout(() => this.renderSavingsCharts(plan), 50);
  }

  renderSavingsCharts(plan) {
    if (typeof Chart === 'undefined') return;

    ['savings-chart-monthly','savings-chart-cumulative','savings-chart-share'].forEach(id => {
      if (this._savingsCharts[id]) { this._savingsCharts[id].destroy(); delete this._savingsCharts[id]; }
    });

    const labels = plan.schedule.map(r => this.formatMonthDisplay(r.month));

    // Chart 1: Monthly bar planned vs real
    const ctx1 = document.getElementById('savings-chart-monthly')?.getContext('2d');
    if (ctx1) {
      this._savingsCharts['savings-chart-monthly'] = new Chart(ctx1, {
        type: 'bar',
        data: {
          labels,
          datasets: [
            { label: 'Planificado', data: plan.schedule.map(r => r.planned), backgroundColor: 'rgba(79,70,229,0.6)' },
            { label: 'Real', data: plan.schedule.map(r => r.real || 0), backgroundColor: 'rgba(16,185,129,0.6)' }
          ]
        },
        options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'top', labels: { font: { size: 10 } } } }, scales: { y: { beginAtZero: true } } }
      });
    }

    // Chart 2: Cumulative line
    let cumPlan = 0, cumReal = 0;
    const cumPlanData = plan.schedule.map(r => { cumPlan += r.planned; return cumPlan; });
    const cumRealData = plan.schedule.map(r => { cumReal += (r.real || 0); return cumReal; });
    const ctx2 = document.getElementById('savings-chart-cumulative')?.getContext('2d');
    if (ctx2) {
      this._savingsCharts['savings-chart-cumulative'] = new Chart(ctx2, {
        type: 'line',
        data: {
          labels,
          datasets: [
            { label: 'Acum. Planificado', data: cumPlanData, borderColor: '#4f46e5', fill: false, tension: 0.3 },
            { label: 'Acum. Real', data: cumRealData, borderColor: '#10b981', fill: false, tension: 0.3 },
            { label: 'Meta', data: Array(labels.length).fill(plan.goal), borderColor: '#f59e0b', borderDash: [6,3], fill: false }
          ]
        },
        options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'top', labels: { font: { size: 10 } } } }, scales: { y: { beginAtZero: true } } }
      });
    }

    // Chart 3: Doughnut (Shared: Alex vs Karen; Individual: Real vs Restante)
    const ctx3 = document.getElementById('savings-chart-share')?.getContext('2d');
    if (ctx3) {
      const isShared = !plan.targetType || plan.targetType === 'shared';
      if (isShared && this.state.people.length > 0) {
        const totalByPerson = this.state.people.map((p, i) => plan.schedule.reduce((s, r) => s + ((r.contributions || {})[p.id] || 0), 0));
        this._savingsCharts['savings-chart-share'] = new Chart(ctx3, {
          type: 'doughnut',
          data: {
            labels: this.state.people.map(p => p.name),
            datasets: [{ data: totalByPerson, backgroundColor: this.state.people.map(p => p.color) }]
          },
          options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'right', labels: { font: { size: 10 } } } } }
        });
      } else {
        const totalReal = plan.schedule.reduce((s, r) => s + (r.real || 0), 0);
        const remaining = Math.max(0, plan.goal - totalReal);
        const targetPerson = this.state.people.find(p => p.id === plan.targetType);
        this._savingsCharts['savings-chart-share'] = new Chart(ctx3, {
          type: 'doughnut',
          data: {
            labels: ['Ahorrado Real', 'Falta por Ahorrar'],
            datasets: [{
              data: [totalReal, remaining],
              backgroundColor: ['#10b981', targetPerson?.color || '#4f46e5']
            }]
          },
          options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom', labels: { font: { size: 10 } } } } }
        });
      }
    }
  }

  getSavingsRecommendations(plan, totalReal, today, monthsRemaining) {
    const recs = [];
    const remaining = plan.goal - totalReal;
    const currentRow = plan.schedule.find(r => r.month === today);
    const isShared = !plan.targetType || plan.targetType === 'shared';
    const targetPerson = !isShared ? this.state.people.find(p => p.id === plan.targetType) : null;
    const titularName = targetPerson ? targetPerson.name : (plan.targetName || 'el titular');

    if (currentRow) {
      if (isShared) {
        recs.push(`Para este mes (${this.formatMonthDisplay(today)}), el hogar debe ahorrar ${this.formatMoney(currentRow.planned)} en conjunto.`);
        const ratios = SavingsEngine.calculateIncomeRatios(this.state.people);
        this.state.people.forEach((p, i) => {
          const contrib = (currentRow.contributions || {})[p.id] || 0;
          if (contrib > 0) recs.push(`${p.name} debe aportar ${this.formatMoney(contrib)} (${((ratios[i] || 0) * 100).toFixed(1)}% del ingreso familiar).`);
        });
      } else {
        recs.push(`Para este mes (${this.formatMonthDisplay(today)}), ${titularName} debe ahorrar ${this.formatMoney(currentRow.planned)} para su meta individual.`);
      }
    }

    if (totalReal > 0 && currentRow && currentRow.real > 0) {
      const diff = currentRow.real - currentRow.planned;
      if (diff < 0) recs.push(`Este mes están ${this.formatMoney(Math.abs(diff))} por debajo de la cuota. Ajusten en los próximos meses.`);
      else if (diff > 0) recs.push(`¡Excelente! Ahorraron ${this.formatMoney(diff)} extra este mes. ¡Van adelantados hacia la meta!`);
    }

    if (monthsRemaining > 0 && remaining > 0) {
      const neededPerMonth = remaining / monthsRemaining;
      if (isShared) {
        recs.push(`Para alcanzar la meta familiar a tiempo, deben ahorrar en promedio ${this.formatMoney(neededPerMonth)}/mes durante los ${monthsRemaining} meses restantes.`);
      } else {
        recs.push(`Para alcanzar la meta a tiempo, ${titularName} debe ahorrar en promedio ${this.formatMoney(neededPerMonth)}/mes durante los ${monthsRemaining} meses restantes.`);
      }
    }
    if (remaining <= 0) recs.push(`🏆 ¡Meta alcanzada! Se ha cumplido exitosamente el objetivo de ahorro de ${this.formatMoney(plan.goal)}.`);

    return recs;
  }

  openRegisterSavingModal(planId, month, planned) {
    const plan = (this.state.savingsPlans || []).find(p => p.id === planId);
    const row = plan?.schedule.find(r => r.month === month);
    document.getElementById('rsg-plan-id').value = planId;
    document.getElementById('rsg-month').value = month;
    document.getElementById('rsg-amount').value = row?.real || planned;
    document.getElementById('rsg-notes').value = row?.realNotes || '';
    document.getElementById('rsg-planned-display').textContent =
      `Mes: ${this.formatMonthDisplay(month)} | Planificado: ${this.formatMoney(planned)}`;
    this.openModal('modal-register-saving');
  }

  saveRealSaving() {
    const planId = document.getElementById('rsg-plan-id').value;
    const month = document.getElementById('rsg-month').value;
    const amount = parseInt(document.getElementById('rsg-amount').value) || 0;
    const notes = document.getElementById('rsg-notes').value.trim();

    const plan = (this.state.savingsPlans || []).find(p => p.id === planId);
    if (!plan) return;
    const row = plan.schedule.find(r => r.month === month);
    if (row) { row.real = amount; row.realNotes = notes; }

    this.saveState();
    this.closeModal('modal-register-saving');
    this.render();
  }

  async deleteSavingsPlan(planId) {
    if (!(await this.confirmDialog('¿Eliminar esta meta de ahorro? Se perderán todos sus datos y seguimiento.', { title: 'Eliminar meta', confirmText: 'Eliminar', danger: true }))) return;
    this.state.savingsPlans = (this.state.savingsPlans || []).filter(p => p.id !== planId);
    if (this.state.savingsPlans.length > 0 && !this.state.savingsPlans.some(p => p.active)) {
      this.state.savingsPlans[0].active = true;
    }
    this.saveState();
    this.render();
  }
}

// Instanciar la aplicación globalmente
const app = new FinanceApp();
window.app = app;
window.openBackupModal = () => app.openBackupModal();
window.closeModal = (id) => app.closeModal(id);
window.exportBackup = () => app.exportBackup();
window.shareBackup = () => app.shareBackup();
window.copyBackupToClipboard = () => app.copyBackupToClipboard();
window.importBackup = (e) => app.importBackup(e);
window.importBackupFromText = () => app.importBackupFromText();
window.importBackupFromSettingsText = () => app.importBackupFromSettingsText();

