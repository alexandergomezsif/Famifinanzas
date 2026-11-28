/**
 * =========================================================================
 * FAMIFINANZAS - SINCRONIZACIÓN EN LA NUBE (Google Apps Script)
 * - Cada cambio local (integrantes, obligaciones, pagos, ahorro, configuración)
 *   se guarda primero en el dispositivo y luego se sube a Google Drive.
 * - Los comprobantes se suben como archivos a Drive y en el estado solo queda
 *   su referencia (libera el almacenamiento del navegador).
 * - Fusión a tres vías por registro: si dos dispositivos cambian cosas distintas,
 *   se conservan ambas; si cambian el mismo registro, gana la nube y se avisa.
 * - Sin conexión: los cambios quedan pendientes y se suben al volver la red.
 * =========================================================================
 */
(function () {
  'use strict';

  // Servicio de la familia (Apps Script). La URL sola no da acceso: cada dispositivo necesita aprobación por correo.
  const DEFAULT_URL = 'https://script.google.com/macros/s/AKfycbznX3gSg8c96KfhXjrLzoEeQbKORYw5G4QflXvWZzlRrQCHKocwwUWYflc5Jaworxoc/exec';
  const PENDING_KEY = 'famifinanzas_cloud_pending_v1';
  const SKIP_KEY = 'famifinanzas_cloud_skip_session';
  const CFG_KEY = 'famifinanzas_cloud_cfg_v1';
  const BASE_KEY = 'famifinanzas_cloud_base_v1';
  const LOCAL_ONLY_KEYS = ['currentTab', 'currentMonth'];
  const POLL_MS = 60000;
  const DEBOUNCE_MS = 1500;

  // ---------------------------------------------------------------
  // Utilidades puras (también usadas por las pruebas)
  // ---------------------------------------------------------------
  function stableStringify(v) {
    if (v === undefined) return undefined;
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(x => (x === undefined ? 'null' : stableStringify(x))).join(',') + ']';
    const keys = Object.keys(v).filter(k => v[k] !== undefined).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
  }

  function clone(v) {
    return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  }

  /** Parte del estado que se comparte entre dispositivos (sin pestaña, mes visible ni tema). */
  function toSynced(state) {
    const s = clone(state || {});
    LOCAL_ONLY_KEYS.forEach(k => delete s[k]);
    if (s.settings) delete s.settings.darkMode;
    return s;
  }

  function escapeHTML(str) {
    return String(str === undefined || str === null ? '' : str)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /**
   * Fusión a tres vías de listas con id.
   * Regla de conflicto: si un lado eliminó y el otro modificó, se conserva el modificado;
   * si ambos modificaron, gana la nube (remote).
   */
  function mergeList(base, local, remote, label, conflicts, entity) {
    const idx = arr => {
      const m = new Map();
      (Array.isArray(arr) ? arr : []).forEach(it => { if (it && it.id !== undefined) m.set(String(it.id), it); });
      return m;
    };
    const B = idx(base), L = idx(local), R = idx(remote);
    const order = [];
    const seen = new Set();
    (Array.isArray(remote) ? remote : []).forEach(it => { if (it && !seen.has(String(it.id))) { seen.add(String(it.id)); order.push(String(it.id)); } });
    (Array.isArray(local) ? local : []).forEach(it => { if (it && !seen.has(String(it.id))) { seen.add(String(it.id)); order.push(String(it.id)); } });

    const out = [];
    order.forEach(id => {
      const b = B.get(id), l = L.get(id), r = R.get(id);
      const bs = stableStringify(b), ls = stableStringify(l), rs = stableStringify(r);
      let pick;
      if (ls === rs) pick = l;
      else if (ls === bs) pick = r;
      else if (rs === bs) pick = l;
      else {
        if (l === undefined) pick = r;
        else if (r === undefined) pick = l;
        else pick = r;
        conflicts.push({ entity, id, name: label(l || r || b), local: l, remote: r });
      }
      if (pick !== undefined) out.push(pick);
    });
    return out;
  }

  function mergeValue(b, l, r, conflicts, entity) {
    const bs = stableStringify(b), ls = stableStringify(l), rs = stableStringify(r);
    if (ls === rs) return l;
    if (ls === bs) return r;
    if (rs === bs) return l;
    conflicts.push({ entity, id: entity, name: entity, local: l, remote: r });
    return r === undefined ? l : r;
  }

  /**
   * Compatibilidad con dispositivos que aún tienen una versión anterior (antes de 3.12):
   * esas versiones no conocen los gastos variables, los ingresos extra ni el historial de ingresos
   * y los omiten al guardar. Un dato AUSENTE se interpreta como "sin cambios" (no como borrado).
   */
  function fillLegacyGaps(base, side) {
    if (!side || typeof side !== 'object') return side;
    const out = Object.assign({}, side);
    ['expenses', 'extraIncome'].forEach(k => { if (out[k] === undefined && base[k] !== undefined) out[k] = base[k]; });
    if (Array.isArray(out.people) && Array.isArray(base.people)) {
      const bp = {};
      base.people.forEach(p => { if (p && p.id) bp[p.id] = p; });
      out.people = out.people.map(p => (p && p.incomeHistory === undefined && bp[p.id] && bp[p.id].incomeHistory !== undefined
        ? Object.assign({}, p, { incomeHistory: bp[p.id].incomeHistory }) : p));
    }
    return out;
  }

  function mergeStates(base, local, remote) {
    base = base || {};
    local = fillLegacyGaps(base, local || {});
    remote = fillLegacyGaps(base, remote || {});
    const conflicts = [];
    const out = {};
    const obLabel = o => (o && o.name) || (o && o.id) || '';

    // settings por clave
    const bS = base.settings || {}, lS = local.settings || {}, rS = remote.settings || {};
    const sKeys = new Set([...Object.keys(bS), ...Object.keys(lS), ...Object.keys(rS)]);
    const settings = {};
    sKeys.forEach(k => {
      const v = mergeValue(bS[k], lS[k], rS[k], conflicts, 'Configuración: ' + k);
      if (v !== undefined) settings[k] = v;
    });
    out.settings = settings;

    out.people = mergeList(base.people, local.people, remote.people, obLabel, conflicts, 'Integrante');
    out.obligations = mergeList(base.obligations, local.obligations, remote.obligations, obLabel, conflicts, 'Obligación');
    out.savingsPlans = mergeList(base.savingsPlans, local.savingsPlans, remote.savingsPlans, obLabel, conflicts, 'Meta de ahorro');

    const obNames = {};
    [...(remote.obligations || []), ...(local.obligations || [])].forEach(o => { if (o) obNames[o.id] = o.name; });
    const payLabel = p => (p && (obNames[p.obligationId] || p.obligationId)) || '';
    const bP = base.payments || {}, lP = local.payments || {}, rP = remote.payments || {};
    const months = new Set([...Object.keys(bP), ...Object.keys(lP), ...Object.keys(rP)]);
    const payments = {};
    [...months].sort().forEach(m => {
      if (lP[m] === undefined && rP[m] === undefined) return;
      payments[m] = mergeList(bP[m], lP[m], rP[m], payLabel, conflicts, 'Pago ' + m);
    });
    out.payments = payments;

    // Gastos variables e ingresos extra: por mes y por registro (igual que los pagos)
    const exLabel = x => (x && (x.description || x.id)) || '';
    [['expenses', 'Gasto'], ['extraIncome', 'Ingreso extra']].forEach(([key, label]) => {
      const b = base[key] || {}, l = local[key] || {}, r = remote[key] || {};
      const ms = new Set([...Object.keys(b), ...Object.keys(l), ...Object.keys(r)]);
      const merged = {};
      [...ms].sort().forEach(m => {
        if (l[m] === undefined && r[m] === undefined) return;
        const list = mergeList(b[m], l[m], r[m], exLabel, conflicts, label + ' ' + m);
        if (list.length) merged[m] = list;
      });
      out[key] = merged;
    });

    // Cualquier otra clave de primer nivel
    const handled = new Set(['settings', 'people', 'obligations', 'savingsPlans', 'payments', 'expenses', 'extraIncome']);
    const others = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]);
    others.forEach(k => {
      if (handled.has(k)) return;
      const v = mergeValue(base[k], local[k], remote[k], conflicts, k);
      if (v !== undefined) out[k] = v;
    });

    return { state: out, conflicts };
  }

  // ---------------------------------------------------------------
  // Servicio de sincronización
  // ---------------------------------------------------------------
  class CloudSync {
    constructor(app) {
      this.app = app;
      this.cfg = this.loadJSON(CFG_KEY) || null;
      this.status = this.isConfigured() ? 'pending' : 'off';
      this.message = '';
      this.busy = false;
      this.again = false;
      this.suppress = false;
      this.timer = null;
      this.poller = null;
      this.attachmentCache = new Map();
      this.lastError = '';
    }

    // ---------- persistencia local ----------
    loadJSON(key) {
      try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : null;
      } catch (e) {
        console.error('No se pudo leer ' + key, e);
        return null;
      }
    }

    saveJSON(key, val) {
      try {
        localStorage.setItem(key, JSON.stringify(val));
        return true;
      } catch (e) {
        console.error('No se pudo guardar ' + key, e);
        this.setStatus('error', 'El almacenamiento del navegador está lleno. Los comprobantes pendientes se liberarán al subir a la nube.');
        return false;
      }
    }

    isConfigured() {
      return !!(this.cfg && this.cfg.url && this.cfg.token);
    }

    getBase() {
      return this.loadJSON(BASE_KEY);
    }

    setBase(version, state) {
      this.saveJSON(BASE_KEY, { version, state: toSynced(state) });
    }

    deviceId() {
      // Identificador estable del dispositivo, exista o no la configuración de la nube
      let id = (this.cfg && this.cfg.deviceId) || localStorage.getItem('famifinanzas_device_id');
      if (!id) id = 'dev_' + Math.random().toString(36).slice(2, 10);
      try { localStorage.setItem('famifinanzas_device_id', id); } catch (e) { /* almacenamiento lleno */ }
      if (this.cfg && !this.cfg.deviceId) {
        this.cfg.deviceId = id;
        this.saveJSON(CFG_KEY, this.cfg);
      }
      return id;
    }

    deviceLabel() {
      const ua = navigator.userAgent || '';
      let kind = /Android/i.test(ua) ? 'Android' : /iPhone|iPad/i.test(ua) ? 'iOS' : /Windows/i.test(ua) ? 'Windows' : /Mac/i.test(ua) ? 'Mac' : 'Navegador';
      return kind + ' (' + this.deviceId() + ')';
    }

    // ---------- comunicación ----------
    async call(action, payload, timeoutMs) {
      if (!this.isConfigured()) throw new Error('La sincronización no está configurada.');
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs || 45000);
      let res;
      try {
        res = await fetch(this.cfg.url, {
          method: 'POST',
          redirect: 'follow',
          body: JSON.stringify(Object.assign({ action, token: this.cfg.token }, payload || {})),
          signal: ctrl.signal
        });
      } catch (e) {
        const err = new Error(e.name === 'AbortError' ? 'Tiempo de espera agotado con el servidor.' : 'Sin conexión con el servidor.');
        err.offline = true;
        throw err;
      } finally {
        clearTimeout(t);
      }
      let data;
      try {
        data = await res.json();
      } catch (e) {
        throw new Error('Respuesta no válida del servidor (HTTP ' + res.status + '). Verifique la URL de la implementación (/exec) y que el acceso sea "Cualquier usuario".');
      }
      if (!data.ok && !data.conflict) {
        const err = new Error(data.error || 'Error desconocido del servidor.');
        err.auth = data.auth === false;
        err.retry = !!data.retry;
        throw err;
      }
      return data;
    }

    /** Llamada sin sesión (solo para pedir acceso y consultar la solicitud). */
    async callPublic(action, payload) {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 45000);
      try {
        const res = await fetch(DEFAULT_URL, { method: 'POST', redirect: 'follow', body: JSON.stringify(Object.assign({ action }, payload || {})), signal: ctrl.signal });
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || 'Error del servidor.');
        return data;
      } catch (e) {
        if (e.name === 'AbortError' || e instanceof TypeError) throw new Error('Sin conexión con el servidor. Revise internet e intente de nuevo.');
        throw e;
      } finally {
        clearTimeout(t);
      }
    }

    // ---------- ingreso con correo ----------
    showGate(view, message) {
      const gate = document.getElementById('login-gate');
      if (!gate) return;
      gate.classList.add('active');
      gate.querySelectorAll('[data-gate-view]').forEach(el => { el.hidden = el.getAttribute('data-gate-view') !== view; });
      const msg = document.getElementById('gate-message');
      if (msg) msg.textContent = message || '';
      const pending = this.loadJSON(PENDING_KEY);
      const who = document.getElementById('gate-wait-text');
      if (who && pending) {
        who.textContent = pending.mode === 'propio'
          ? `Le enviamos un correo a ${pending.email}. Ábralo y pulse "Sí, soy yo". Esta pantalla seguirá sola.`
          : `Se envió la solicitud al administrador de la familia. Cuando la apruebe, esta pantalla entrará sola.`;
      }
      if (view === 'form') {
        const e = document.getElementById('gate-email');
        const n = document.getElementById('gate-name');
        const last = this.loadJSON(PENDING_KEY) || {};
        if (e && !e.value && last.email) e.value = last.email;
        if (n && !n.value && last.name) n.value = last.name;
      }
    }

    hideGate() {
      const gate = document.getElementById('login-gate');
      if (gate) gate.classList.remove('active');
    }

    async handleGateSubmit(e) {
      e.preventDefault();
      const email = (document.getElementById('gate-email').value || '').trim();
      const name = (document.getElementById('gate-name').value || '').trim();
      const btn = document.getElementById('gate-submit');
      if (btn) btn.disabled = true;
      try {
        const res = await this.callPublic('requestAccess', { email, name, device: this.deviceLabel() });
        this.saveJSON(PENDING_KEY, { email: email.toLowerCase(), name, requestId: res.requestId, deviceToken: res.deviceToken, mode: res.mode, at: Date.now() });
        this.showGate('wait');
        this.pollAccess();
      } catch (err) {
        this.showGate('form', err.message);
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    cancelPending() {
      clearTimeout(this.pollTimer);
      localStorage.removeItem(PENDING_KEY);
      this.showGate('form');
    }

    skipGate() {
      try { sessionStorage.setItem(SKIP_KEY, '1'); } catch (e) { /* sin sessionStorage */ }
      clearTimeout(this.pollTimer);
      this.hideGate();
    }

    async pollAccess() {
      clearTimeout(this.pollTimer);
      const pending = this.loadJSON(PENDING_KEY);
      if (!pending) return this.showGate('form');
      try {
        const res = await this.callPublic('checkAccess', { requestId: pending.requestId, deviceToken: pending.deviceToken });
        if (res.status === 'aprobado') return this.onApproved(pending);
        if (res.status !== 'pendiente') {
          localStorage.removeItem(PENDING_KEY);
          return this.showGate('form', 'La solicitud fue rechazada. Si cree que es un error, hable con el administrador.');
        }
      } catch (err) {
        console.warn('Consulta de acceso:', err.message);
      }
      this.pollTimer = setTimeout(() => this.pollAccess(), 4000);
    }

    onApproved(pending) {
      localStorage.removeItem(PENDING_KEY);
      localStorage.removeItem(BASE_KEY);
      this.cfg = Object.assign({}, this.cfg || {}, {
        url: DEFAULT_URL, token: pending.deviceToken, author: pending.name, email: pending.email, autoAdopt: true
      });
      this.saveJSON(CFG_KEY, this.cfg);
      this.hideGate();
      if (this.app.showToast) this.app.showToast('Acceso aprobado. Cargando los datos de la familia...', 'ok');
      this.fillSettingsForm();
      this.start();
    }

    /** La sesión dejó de ser válida (revocada o bloqueada): se vuelve a pedir el correo. */
    sessionRejected(message) {
      clearInterval(this.poller);
      this.poller = null;
      const email = this.cfg && this.cfg.email;
      const name = this.cfg && this.cfg.author;
      localStorage.removeItem(CFG_KEY);
      localStorage.removeItem(BASE_KEY);
      this.cfg = null;
      localStorage.removeItem(PENDING_KEY);
      this.setStatus('off', message);
      this.showGate('form', message);
      if (email) {
        const e = document.getElementById('gate-email');
        const n = document.getElementById('gate-name');
        if (e) e.value = email;
        if (n) n.value = name || '';
      }
    }

    // ---------- ciclo de vida ----------
    start() {
      this.renderStatus();
      if (!this.isConfigured()) {
        let skip = false;
        try { skip = sessionStorage.getItem(SKIP_KEY) === '1'; } catch (e) { /* sin sessionStorage */ }
        if (skip) return;
        if (this.loadJSON(PENDING_KEY) && this.loadJSON(PENDING_KEY).requestId) {
          this.showGate('wait');
          this.pollAccess();
        } else {
          this.showGate('form');
        }
        return;
      }
      this.sync();
      this.startPresence();
      if (!this.poller) {
        this.poller = setInterval(() => {
          if (document.visibilityState === 'visible' && navigator.onLine !== false) this.sync();
        }, POLL_MS);
      }
    }

    registerGlobalListeners() {
      document.addEventListener('click', ev => {
        const nav = ev.target.closest && ev.target.closest('.nav-item[data-tab="settings"]');
        if (nav) setTimeout(() => this.loadActivity(), 50);
        if (ev.target.closest && ev.target.closest('.nav-item')) {
          clearTimeout(this.presenceDebounce);
          this.presenceDebounce = setTimeout(() => this.heartbeat(), 1500);
        }
      });
      window.addEventListener('online', () => { if (this.isConfigured()) this.sync(); });
      window.addEventListener('offline', () => { if (this.isConfigured()) this.setStatus('offline', 'Sin conexión. Los cambios se guardan en este dispositivo y se subirán al volver la red.'); });
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && this.isConfigured()) this.sync();
      });
    }

    /** Llamado por FinanceApp.saveState() en cada cambio. */
    onLocalChange() {
      if (this.suppress || !this.isConfigured()) return;
      const base = this.getBase();
      if (base && stableStringify(toSynced(this.app.state)) === stableStringify(base.state)) return;
      this.setStatus('pending', 'Cambios pendientes por subir.');
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.sync(), DEBOUNCE_MS);
    }

    /** Guardado inmediato (botón Guardar). Devuelve {ok, version, message, offline}. */
    async saveNow() {
      clearTimeout(this.timer);
      const idle = () => new Promise(resolve => {
        const check = () => (this.busy ? setTimeout(check, 200) : resolve());
        check();
      });
      // Si otro dispositivo guardó al mismo tiempo, la fusión puede requerir una segunda pasada:
      // se repite hasta que no queden cambios pendientes (máximo 4 vueltas).
      for (let i = 0; i < 4; i++) {
        await idle();
        await this.sync();
        await new Promise(r => setTimeout(r, 350));
        await idle();
        if (this.status !== 'pending' || !this.hasPendingChanges()) break;
      }
      const base = this.getBase();
      if (this.status === 'ok' || (this.status === 'pending' && !this.hasPendingChanges())) return { ok: true, version: base ? base.version : 0 };
      if (this.status === 'offline') return { ok: false, offline: true, message: 'Sin conexión: quedó guardado en este dispositivo y se subirá al volver internet.' };
      return { ok: false, message: 'No se pudo guardar en la nube: ' + (this.lastError || this.message || 'error desconocido') };
    }

    // ---------- quién está en línea ----------
    currentSection() {
      const nombres = { dashboard: 'Panel', people: 'Personas', obligations: 'Obligaciones', payments: 'Pagos', stats: 'Asesor', savings: 'Ahorro', settings: 'Configuración' };
      return nombres[this.app.state.currentTab] || 'la app';
    }

    isEditing() {
      return !!document.querySelector('.modal-overlay.active');
    }

    async heartbeat(leaving) {
      if (!this.isConfigured()) return;
      try {
        const res = await this.call('presence', {
          deviceId: this.deviceId(), device: this.deviceLabel().split(' (')[0], section: this.currentSection(),
          editing: this.isEditing(), author: this.cfg.author || '', leaving: !!leaving
        }, 15000);
        this.online = res.online || [];
      } catch (e) {
        this.online = [];
      }
      this.renderPresence();
    }

    renderPresence() {
      const el = document.getElementById('presence-pill');
      if (!el) return;
      const otros = this.online || [];
      if (!this.isConfigured() || !otros.length) {
        el.hidden = true;
        return;
      }
      el.hidden = false;
      const editando = otros.filter(o => o.editing);
      const nombres = [...new Set(otros.map(o => o.name))];
      el.classList.toggle('presence-editing', editando.length > 0);
      el.querySelector('.presence-text').textContent = editando.length
        ? `${editando[0].name} está editando`
        : `En línea: ${nombres.join(', ')}`;
      el.title = otros.map(o => `${o.name}${o.device ? ' (' + o.device + ')' : ''}: ${o.editing ? 'editando en' : 'viendo'} ${o.section}`).join('\n');
      el.setAttribute('aria-label', el.title);
    }

    startPresence() {
      if (this.presenceTimer) return;
      const tick = () => { if (document.visibilityState === 'visible') this.heartbeat(); };
      tick();
      this.presenceTimer = setInterval(tick, 40000);
      window.addEventListener('pagehide', () => {
        if (!this.isConfigured()) return;
        try {
          navigator.sendBeacon(this.cfg.url, JSON.stringify({ action: 'presence', token: this.cfg.token, deviceId: this.deviceId(), leaving: true }));
        } catch (e) { /* sin sendBeacon */ }
      });
    }

    // ---------- historial de actividad ----------
    recordRemoteMeta(at, by) {
      if (!at || !this.cfg) return;
      this.cfg.lastChange = { at: String(at), by: String(by || '') };
      this.saveJSON(CFG_KEY, this.cfg);
      this.renderLastUpdate();
    }

    formatStamp(at) {
      const m = String(at || '').match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
      return m && this.app.formatDateTime ? this.app.formatDateTime(m[1], m[2]) : String(at || '');
    }

    renderLastUpdate() {
      const el = document.getElementById('dash-last-update');
      if (!el) return;
      const lc = this.cfg && this.cfg.lastChange;
      el.textContent = lc ? `Última modificación: ${this.formatStamp(lc.at)}${lc.by ? ' por ' + lc.by : ''}` : '';
      el.hidden = !lc;
    }

    describeFields(text) {
      const nombres = {
        status: 'estado', amount: 'monto', date: 'fecha', time: 'hora', paidBy: 'pagado por', attachment: 'comprobante',
        notes: 'notas', name: 'nombre', income: 'ingreso', color: 'color', category: 'categoría', type: 'tipo',
        responsible: 'responsable', debtDetails: 'datos de la deuda', finishedDate: 'fecha de finalización',
        finishedNotes: 'notas de finalización', paymentTiming: 'ciclo de cobro', schedule: 'cronograma', goal: 'meta',
        active: 'activa', householdName: 'nombre del hogar', currency: 'moneda', startMonth: 'mes de inicio',
        dueDay: 'día de pago', linkedPlanId: 'meta vinculada', incomeHistory: 'historial de ingreso', needsCategories: 'categorías de necesidad',
        description: 'descripción', shared: 'compartido', personId: 'integrante', amountEdited: 'monto ajustado'
      };
      return String(text || '').replace(/campos: (.+)$/, (m, lista) => 'cambió: ' + lista.split(', ').map(c => nombres[c] || c).join(', '));
    }

    async loadActivity() {
      const box = document.getElementById('activity-list');
      if (!box) return;
      if (!this.isConfigured()) {
        box.innerHTML = '<p class="muted-text">Ingrese con su correo para ver el historial de la familia.</p>';
        return;
      }
      box.innerHTML = '<p class="muted-text">Cargando historial...</p>';
      try {
        const res = await this.call('activity', { limit: 40 });
        this.recordRemoteMeta(res.updatedAt, res.updatedBy);
        if (!res.items || !res.items.length) {
          box.innerHTML = '<p class="muted-text">Aún no hay movimientos registrados.</p>';
          return;
        }
        const verbos = { CREAR: 'Creó', MODIFICAR: 'Modificó', ELIMINAR: 'Eliminó', ADJUNTO: 'Subió comprobante', ACCESO: 'Ingreso' };
        box.innerHTML = res.items.map(it => `
          <div class="activity-item activity-${escapeHTML(String(it.action).toLowerCase())}">
            <div class="activity-head">
              <strong>${escapeHTML(it.author || 'Sin nombre')}</strong>
              <span class="activity-verb">${escapeHTML(verbos[it.action] || it.action)} · ${escapeHTML(it.entity)}</span>
              <span class="activity-time">${escapeHTML(this.formatStamp(it.at))}</span>
            </div>
            <div class="activity-desc">${escapeHTML(this.describeFields(it.description))}</div>
          </div>`).join('');
      } catch (err) {
        box.innerHTML = '';
        const p = document.createElement('p');
        p.className = 'muted-text';
        p.textContent = 'No se pudo cargar el historial: ' + err.message;
        box.appendChild(p);
      }
    }

    hasPendingChanges() {
      const base = this.getBase();
      return !base || stableStringify(toSynced(this.app.state)) !== stableStringify(base.state);
    }

    // ---------- sincronización ----------
    async sync() {
      if (!this.isConfigured()) return;
      if (this.busy) { this.again = true; return; }
      this.busy = true;
      this.again = false;
      this.setStatus('syncing', 'Sincronizando...');
      try {
        await this.uploadPendingAttachments();
        await this.syncState();
        this.lastError = '';
        this.cfg.lastSync = new Date().toLocaleString('es-CO');
        this.saveJSON(CFG_KEY, this.cfg);
        this.setStatus(this.hasPendingChanges() ? 'pending' : 'ok', this.hasPendingChanges() ? 'Cambios pendientes por subir.' : 'Todo guardado en la nube.');
      } catch (e) {
        if (e.offline) console.warn('Sincronización pendiente:', e.message);
        else console.error('Sincronización:', e);
        this.lastError = e.message;
        if (e.auth && this.cfg && this.cfg.email) {
          this.busy = false;
          this.sessionRejected('Su acceso fue retirado o venció. Ingrese de nuevo con su correo.');
          return;
        }
        if (e.offline) this.setStatus('offline', e.message + ' Los cambios siguen guardados en este dispositivo.');
        else this.setStatus('error', e.message);
      } finally {
        this.busy = false;
        if (this.again) setTimeout(() => this.sync(), 300);
      }
    }

    async syncState() {
      let base = this.getBase();
      const localAtStart = toSynced(this.app.state);
      const localChanged = !base || stableStringify(localAtStart) !== stableStringify(base.state);

      if (!localChanged) {
        const res = await this.call('pull', { sinceVersion: base.version });
        this.recordRemoteMeta(res.updatedAt, res.updatedBy);
        if (res.version > base.version && res.state) {
          this.applyIncoming(localAtStart, res.state);
          this.setBase(res.version, res.state);
          // normalizar puede generar pagos del mes: si cambió algo, se sube en la siguiente vuelta
          if (this.hasPendingChanges()) this.again = true;
        }
        return;
      }

      // Primer enlace de este dispositivo con una nube que ya tiene datos
      if (!base) {
        const res = await this.call('pull', { sinceVersion: -1 });
        if (res.version > 0 && res.state && this.cfg.autoAdopt) {
          // Ingreso por correo: se usa la información de la familia. Lo que había en el dispositivo se guarda en Drive.
          const localPeople = (localAtStart.people || []).length;
          if (localPeople || Object.keys(localAtStart.payments || {}).length) {
            try {
              await this.call('backupDevice', { state: localAtStart, author: this.cfg.author || '' }, 60000);
            } catch (err) {
              console.warn('No se pudo respaldar el estado previo del dispositivo:', err.message);
            }
          }
          this.applyIncoming(localAtStart, res.state, true);
          this.setBase(res.version, res.state);
          delete this.cfg.autoAdopt;
          this.saveJSON(CFG_KEY, this.cfg);
          if (this.hasPendingChanges()) this.again = true;
          return;
        }
        if (res.version > 0 && res.state) {
          const useCloud = true === await this.app.confirmDialog(
            'La nube ya tiene datos de FAMIFINANZAS (versión ' + res.version + ', actualizada por ' + (res.updatedBy || 'otro dispositivo') + ').\n\n' +
            'Usar datos de la nube: se cargan los datos de la nube en este dispositivo (recomendado si es un dispositivo nuevo). Antes se descargará un respaldo JSON de lo que hay aquí.\n\n' +
            'Combinar: unir los datos de este dispositivo con los de la nube.',
            { title: 'La nube ya tiene datos', confirmText: 'Usar datos de la nube', cancelText: 'Combinar' }
          );
          if (useCloud) {
            try { this.app.exportBackup(); } catch (e) { console.error(e); }
            this.applyIncoming(localAtStart, res.state, true);
            this.setBase(res.version, res.state);
            if (this.hasPendingChanges()) this.again = true;
            return;
          }
          base = { version: res.version, state: {} };
          const merged = mergeStates({}, localAtStart, res.state);
          return this.pushLoop(localAtStart, merged.state, { version: res.version, state: res.state }, merged.conflicts);
        }
        base = { version: res.version || 0, state: {} };
        return this.pushLoop(localAtStart, localAtStart, base, []);
      }

      return this.pushLoop(localAtStart, localAtStart, base, []);
    }

    async pushLoop(localAtStart, toPush, base, conflicts) {
      let allConflicts = conflicts.slice();
      for (let attempt = 0; attempt < 4; attempt++) {
        const res = await this.call('push', {
          baseVersion: base.version,
          state: toPush,
          author: this.cfg.author || '',
          device: this.deviceLabel()
        }, 60000);
        if (res.ok) {
          this.recordRemoteMeta(res.updatedAt, this.cfg.author || '');
          if (stableStringify(toPush) !== stableStringify(localAtStart)) {
            this.applyIncoming(localAtStart, toPush);
          }
          this.setBase(res.version, toPush);
          if (Array.isArray(res.warnings) && res.warnings.length) console.warn('Avisos del servidor:', res.warnings);
          this.reportConflicts(allConflicts);
          if (this.hasPendingChanges()) this.again = true;
          return;
        }
        if (res.conflict) {
          const merged = mergeStates(base.state, toPush, res.state || {});
          allConflicts = allConflicts.concat(merged.conflicts);
          toPush = merged.state;
          base = { version: res.version, state: res.state || {} };
          continue;
        }
      }
      throw new Error('No se pudo guardar por cambios simultáneos repetidos. Se reintentará.');
    }

    /**
     * Aplica un estado recibido sin borrar lo que el usuario cambió mientras la red respondía:
     * fusiona (base = estado al iniciar, local = estado actual, remoto = recibido).
     */
    applyIncoming(localAtStart, incoming, replaceAll) {
      const current = toSynced(this.app.state);
      const finalState = replaceAll ? clone(incoming) : mergeStates(localAtStart, current, incoming).state;
      const full = Object.assign({}, finalState, {
        currentTab: this.app.state.currentTab,
        currentMonth: this.app.state.currentMonth,
        settings: Object.assign({}, finalState.settings || {}, { darkMode: !!(this.app.state.settings && this.app.state.settings.darkMode) })
      });
      this.suppress = true;
      try {
        this.app.state = this.app.normalizeAndMigrateState(full);
        this.app.ensurePaymentsForCurrentMonth(); // también guarda en localStorage
        this.app.saveState();
      } finally {
        this.suppress = false;
      }
      try {
        const nameEl = document.getElementById('app-family-name-display');
        if (nameEl && this.app.state.settings) nameEl.textContent = this.app.state.settings.householdName || '';
        this.app.renderCurrentMonthDisplay();
        this.app.render();
      } catch (e) {
        console.error('Error al refrescar la vista tras sincronizar:', e);
      }
    }

    reportConflicts(conflicts) {
      if (!conflicts || !conflicts.length) return;
      const lines = conflicts.slice(0, 8).map(c => '• ' + c.entity + ': ' + (c.name || c.id));
      try {
        const log = this.loadJSON('famifinanzas_cloud_conflicts_v1') || [];
        log.unshift({ at: new Date().toISOString(), conflicts });
        this.saveJSON('famifinanzas_cloud_conflicts_v1', log.slice(0, 20));
      } catch (e) { console.error(e); }
      this.app.alertDialog('Otro dispositivo modificó al mismo tiempo estos registros. Se conservó la versión guardada en la nube:\n\n' +
        lines.join('\n') + (conflicts.length > 8 ? '\n• ... y ' + (conflicts.length - 8) + ' más' : '') +
        '\n\nRevíselos y corrija si es necesario.', 'Cambios simultáneos');
    }

    // ---------- comprobantes ----------
    findPayment(paymentId) {
      const payments = this.app.state.payments || {};
      for (const m of Object.keys(payments)) {
        const list = payments[m] || [];
        const i = list.findIndex(p => p && p.id === paymentId);
        if (i !== -1) return { month: m, index: i, pay: list[i] };
      }
      return null;
    }

    async uploadPendingAttachments() {
      const pending = [];
      const payments = this.app.state.payments || {};
      Object.keys(payments).forEach(m => (payments[m] || []).forEach(p => {
        const a = p && p.attachment;
        if (a && a.data && !a.driveId) pending.push({ month: m, id: p.id, obligationId: p.obligationId, att: a, date: p.date, amount: p.amount, paidBy: p.paidBy });
      }));
      if (!pending.length) return;

      for (const item of pending) {
        const dataUrl = String(item.att.data);
        const comma = dataUrl.indexOf(',');
        const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
        const ob = (this.app.state.obligations || []).find(o => o.id === item.obligationId);
        this.setStatus('syncing', 'Subiendo comprobante ' + (item.att.name || '') + '...');
        const res = await this.call('uploadAttachment', {
          name: item.att.name || 'comprobante',
          type: item.att.type || 'application/octet-stream',
          data: b64,
          month: item.month,
          paymentId: item.id,
          obligationName: ob ? ob.name : '',
          payDate: item.date || '',
          amount: item.amount || 0,
          paidByName: ((this.app.state.people || []).find(x => x.id === item.paidBy) || {}).name || '',
          author: this.cfg.author || '',
          device: this.deviceLabel()
        }, 180000);

        const found = this.findPayment(item.id);
        if (!found || !found.pay.attachment || found.pay.attachment.data !== item.att.data) continue; // cambió mientras subía
        const newAtt = {
          name: item.att.name || res.name,
          type: item.att.type || 'application/octet-stream',
          size: res.size,
          driveId: res.fileId,
          url: res.url,
          uploadedAt: new Date().toISOString()
        };
        this.attachmentCache.set(res.fileId, dataUrl);
        const list = this.app.state.payments[found.month].slice();
        list[found.index] = Object.assign({}, found.pay, { attachment: newAtt });
        this.app.state.payments = Object.assign({}, this.app.state.payments, { [found.month]: list });
        this.suppress = true;
        try { this.app.saveState(); } finally { this.suppress = false; }
      }
    }

    /** Devuelve el comprobante como data URL (desde memoria, el estado o la nube). */
    async getAttachmentDataUrl(att) {
      if (!att) return null;
      if (att.data) return att.data;
      if (!att.driveId) return null;
      if (this.attachmentCache.has(att.driveId)) return this.attachmentCache.get(att.driveId);
      const res = await this.call('getAttachment', { fileId: att.driveId }, 120000);
      const url = 'data:' + (res.type || att.type || 'application/octet-stream') + ';base64,' + res.data;
      this.attachmentCache.set(att.driveId, url);
      return url;
    }

    // ---------- configuración desde la interfaz ----------
    async connect(url, token, author) {
      url = String(url || '').trim();
      token = String(token || '').trim();
      author = String(author || '').trim();
      if (!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(url)) {
        throw new Error('La URL debe ser la de la implementación web de Apps Script y terminar en /exec.');
      }
      if (token.length < 20) throw new Error('La clave de acceso parece incompleta.');
      if (!author) throw new Error('Indique quién usa este dispositivo (aparece en la bitácora).');

      const previous = this.cfg;
      this.cfg = Object.assign({}, previous || {}, { url, token, author });
      try {
        await this.call('ping', {});
      } catch (e) {
        this.cfg = previous;
        throw e;
      }
      if (previous && previous.url && previous.url !== url) localStorage.removeItem(BASE_KEY);
      this.saveJSON(CFG_KEY, this.cfg);
      this.start();
    }

    async disconnect() {
      if (!(await this.app.confirmDialog('¿Cerrar sesión en este dispositivo?\n\nLos datos quedan en este dispositivo y en la nube; solo se detiene la sincronización.', { title: 'Cerrar sesión', confirmText: 'Cerrar sesión' }))) return;
      clearInterval(this.poller);
      this.poller = null;
      localStorage.removeItem(CFG_KEY);
      localStorage.removeItem(BASE_KEY);
      this.cfg = null;
      this.setStatus('off', 'Sincronización desactivada.');
      this.fillSettingsForm();
      this.showGate('form');
    }

    // ---------- interfaz ----------
    setStatus(status, message) {
      this.status = status;
      this.message = message || '';
      this.renderStatus();
    }

    renderStatus() {
      const labels = {
        off: 'Nube: desactivada',
        ok: 'Nube: al día',
        pending: 'Nube: pendiente',
        syncing: 'Nube: sincronizando',
        offline: 'Nube: sin conexión',
        error: 'Nube: error'
      };
      // El botón Guardar de la barra superior muestra el estado con su color
      const btn = document.getElementById('topbar-save-btn');
      if (btn) {
        btn.classList.remove('cloud-off', 'cloud-ok', 'cloud-pending', 'cloud-syncing', 'cloud-offline', 'cloud-error');
        btn.classList.add('cloud-' + this.status);
        const tip = this.status === 'off'
          ? 'Guardar: descargar respaldo JSON (la nube no está configurada)'
          : 'Guardar en la nube. ' + (labels[this.status] || '') + (this.message ? ' — ' + this.message : '');
        btn.title = tip;
        btn.setAttribute('aria-label', tip);
        const lbl = btn.querySelector('.save-label');
        if (lbl) lbl.textContent = this.status === 'syncing' ? 'Guardando...' : 'Guardar';
      }
      const detail = document.getElementById('cloud-status-detail');
      if (detail) {
        const base = this.getBase();
        const parts = [
          '<strong>' + escapeHTML(labels[this.status] || '') + '</strong>',
          this.message ? escapeHTML(this.message) : '',
          this.isConfigured() ? 'Conectado como: ' + escapeHTML(this.cfg.author || '') + (this.cfg.email ? ' (' + escapeHTML(this.cfg.email) + ')' : ' (administrador)') : '',
          this.isConfigured() && base ? 'Versión en la nube: ' + escapeHTML(base.version) : '',
          this.cfg && this.cfg.lastSync ? 'Última sincronización: ' + escapeHTML(this.cfg.lastSync) : ''
        ].filter(Boolean);
        detail.innerHTML = parts.join('<br>');
      }
      const btnSync = document.getElementById('cloud-sync-now-btn');
      const btnOff = document.getElementById('cloud-disconnect-btn');
      if (btnSync) btnSync.disabled = !this.isConfigured() || this.status === 'syncing';
      if (btnOff) btnOff.disabled = !this.isConfigured();
    }

    fillSettingsForm() {
      const u = document.getElementById('cloud-url');
      const t = document.getElementById('cloud-token');
      const a = document.getElementById('cloud-author');
      const list = document.getElementById('cloud-author-options');
      if (u) u.value = (this.cfg && this.cfg.url) || DEFAULT_URL;
      if (t) t.value = (this.cfg && !this.cfg.email && this.cfg.token) || '';
      if (a) a.value = (this.cfg && this.cfg.author) || '';
      if (list) {
        list.innerHTML = (this.app.state.people || []).map(p => '<option value="' + escapeHTML(p.name) + '"></option>').join('');
      }
      this.renderStatus();
    }

    /** Sin uso en la interfaz (la conexión manual con clave se retiró); se conserva solo para soporte técnico. */
    async handleConnectForm(e) {
      e.preventDefault();
      const btn = document.getElementById('cloud-connect-btn');
      if (btn) btn.disabled = true;
      this.setStatus('syncing', 'Verificando conexión...');
      try {
        await this.connect(
          document.getElementById('cloud-url').value,
          document.getElementById('cloud-token').value,
          document.getElementById('cloud-author').value
        );
      } catch (err) {
        this.setStatus(this.isConfigured() ? 'error' : 'off', err.message);
        this.app.alertDialog('No se pudo conectar: ' + err.message);
      } finally {
        if (btn) btn.disabled = false;
      }
    }
  }

  // Exportar utilidades para pruebas
  window.FamiCloudUtils = { stableStringify, mergeStates, toSynced, fillLegacyGaps };

  if (window.app && typeof window.app.normalizeAndMigrateState === 'function') {
    const cloud = new CloudSync(window.app);
    window.FamiCloud = cloud;
    cloud.registerGlobalListeners();
    const boot = () => { cloud.fillSettingsForm(); cloud.renderLastUpdate(); cloud.start(); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
  }
})();
