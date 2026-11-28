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

  function mergeStates(base, local, remote) {
    base = base || {};
    local = local || {};
    remote = remote || {};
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

    // Cualquier otra clave de primer nivel
    const handled = new Set(['settings', 'people', 'obligations', 'savingsPlans', 'payments']);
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
      if (!this.cfg.deviceId) {
        this.cfg.deviceId = 'dev_' + Math.random().toString(36).slice(2, 10);
        this.saveJSON(CFG_KEY, this.cfg);
      }
      return this.cfg.deviceId;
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

    // ---------- ciclo de vida ----------
    start() {
      this.renderStatus();
      if (!this.isConfigured()) return;
      this.sync();
      if (!this.poller) {
        this.poller = setInterval(() => {
          if (document.visibilityState === 'visible' && navigator.onLine !== false) this.sync();
        }, POLL_MS);
      }
    }

    registerGlobalListeners() {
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
      if (this.busy) {
        await new Promise(resolve => {
          const check = () => (this.busy ? setTimeout(check, 200) : resolve());
          check();
        });
      }
      await this.sync();
      const base = this.getBase();
      if (this.status === 'ok') return { ok: true, version: base ? base.version : 0 };
      if (this.status === 'offline') return { ok: false, offline: true, message: 'Sin conexión: quedó guardado en este dispositivo y se subirá al volver internet.' };
      return { ok: false, message: 'No se pudo guardar en la nube: ' + (this.lastError || this.message || 'error desconocido') };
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
        if (res.version > 0 && res.state) {
          const useCloud = confirm(
            'La nube ya tiene datos de FAMIFINANZAS (versión ' + res.version + ', actualizada por ' + (res.updatedBy || 'otro dispositivo') + ').\n\n' +
            'Aceptar: usar los datos de la nube en este dispositivo (recomendado si es un dispositivo nuevo). Antes se descargará un respaldo JSON de lo que hay aquí.\n\n' +
            'Cancelar: combinar los datos de este dispositivo con los de la nube.'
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
      alert('Otro dispositivo modificó al mismo tiempo estos registros. Se conservó la versión guardada en la nube:\n\n' +
        lines.join('\n') + (conflicts.length > 8 ? '\n• ... y ' + (conflicts.length - 8) + ' más' : '') +
        '\n\nRevíselos y corrija si es necesario.');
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
        if (a && a.data && !a.driveId) pending.push({ month: m, id: p.id, obligationId: p.obligationId, att: a });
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

    disconnect() {
      if (!confirm('¿Desconectar este dispositivo de la nube?\n\nLos datos quedan en este dispositivo y en la nube; solo se detiene la sincronización.')) return;
      clearInterval(this.poller);
      this.poller = null;
      localStorage.removeItem(CFG_KEY);
      localStorage.removeItem(BASE_KEY);
      this.cfg = null;
      this.setStatus('off', 'Sincronización desactivada.');
      this.fillSettingsForm();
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
      if (u) u.value = (this.cfg && this.cfg.url) || '';
      if (t) t.value = (this.cfg && this.cfg.token) || '';
      if (a) a.value = (this.cfg && this.cfg.author) || '';
      if (list) {
        list.innerHTML = (this.app.state.people || []).map(p => '<option value="' + escapeHTML(p.name) + '"></option>').join('');
      }
      this.renderStatus();
    }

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
        alert('No se pudo conectar: ' + err.message);
      } finally {
        if (btn) btn.disabled = false;
      }
    }
  }

  // Exportar utilidades para pruebas
  window.FamiCloudUtils = { stableStringify, mergeStates, toSynced };

  if (window.app && typeof window.app.normalizeAndMigrateState === 'function') {
    const cloud = new CloudSync(window.app);
    window.FamiCloud = cloud;
    cloud.registerGlobalListeners();
    const boot = () => { cloud.fillSettingsForm(); cloud.start(); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
  }
})();
