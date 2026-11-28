/* Pruebas por etapa (las carga pruebas.html). Cada etapa recibe utilidades { G, T, near, sleep, loadApp, fixture, today, prev }. */
window.runMore = async function (u) {
  const { G, T, near, sleep, loadApp, fixture, today, prev } = u;

  // ===================== ETAPA 2 =====================
  G('Etapa 2 · Cálculos por mes, 50/30/20, ahorro vinculado y comprobantes');
  let w = await loadApp(fixture());
  let app = w.app;
  const ob = id => app.state.obligations.find(o => o.id === id);
  const pays = m => app.state.payments[m] || [];

  // Historial de ingresos: subir el sueldo este mes no cambia los meses anteriores
  const incPrevBefore = app.getTotalIncome(prev(1));
  app.openPersonModal('p_a');
  w.document.getElementById('person-income').value = '5000000';
  w.document.getElementById('form-person').requestSubmit();
  await sleep(50);
  T('Cambio de sueldo rige desde este mes', app.getTotalIncome(today) === 7000000, app.getTotalIncome(today));
  T('El mes anterior conserva el ingreso que tenía', app.getTotalIncome(prev(1)) === incPrevBefore && incPrevBefore === 6000000, app.getTotalIncome(prev(1)));
  T('La participación del mes anterior usa sus ingresos (66,7%)', near(app.getPersonSharePercentage('p_a', prev(1)), 66.67, 0.05));

  // Presupuesto por mes: el ahorro (inicia este mes) no cuenta en el mes anterior
  const cPrev = app.calculateFinancialHealth(prev(1));
  const cNow = app.calculateFinancialHealth(today);
  T('El presupuesto del mes anterior no incluye obligaciones que empezaron después', cPrev.totalSavings === 0 && cNow.totalSavings === 300000, [cPrev.totalSavings, cNow.totalSavings]);

  // 50/30/20 configurable
  app.state.obligations.push({ id: 'ob_col', name: 'Colegio', category: 'Educación', type: 'expense', amount: 700000, responsible: 'shared', startMonth: today, status: 'active', paymentTiming: 'anticipado' });
  const needsWith = app.calculateFinancialHealth().needsRatio;
  app.toggleNeedCategory('Educación', false);
  const needsWithout = app.calculateFinancialHealth().needsRatio;
  T('"Educación" cuenta como necesidad por defecto', needsWith > needsWithout + 9, [needsWith, needsWithout]);
  T('Se puede cambiar qué categorías son necesidad y se guarda', !app.state.settings.needsCategories.includes('Educación'));
  app.toggleNeedCategory('Educación', true);

  // Ahorro vinculado a una meta
  ob('ob_aho').linkedPlanId = 'sp_1';
  const pAho = pays(today).find(p => p.obligationId === 'ob_aho');
  const row = () => app.state.savingsPlans[0].schedule.find(r => r.month === today);
  app.applyPaymentChange(today, pAho.id, { status: 'paid', date: FamiCore.todayDate(), paidBy: 'p_b' });
  T('Pagar el ahorro vinculado lo registra como ahorro real de la meta', row().real === 300000, row().real);
  app.applyPaymentChange(today, pAho.id, { status: 'pending', date: '' });
  T('Revertir el pago lo descuenta de la meta', row().real === 0, row().real);

  // Pagado real: solo pagos hechos
  const pCre = pays(today).find(p => p.obligationId === 'ob_cre');
  const realBefore = app.getMonthRealOutflow(today);
  app.applyPaymentChange(today, pCre.id, { status: 'paid', date: FamiCore.todayDate(), paidBy: 'p_a' });
  T('"Pagado real" suma solo los pagos realizados', app.getMonthRealOutflow(today) === realBefore + pCre.amount && realBefore === 0, [realBefore, app.getMonthRealOutflow(today)]);

  // Compresión de fotos
  const c = w.document.createElement('canvas'); c.width = 3200; c.height = 2400;
  const g = c.getContext('2d'); for (let i = 0; i < 400; i++) { g.fillStyle = `hsl(${i},70%,50%)`; g.fillRect(Math.random() * 3200, Math.random() * 2400, 300, 300); }
  const blob = await new Promise(r => c.toBlob(r, 'image/png'));
  const file = new w.File([blob], 'recibo.png', { type: 'image/png' });
  const dataUrl = await app.compressImage(file, 1600, 0.75);
  const im = new Image(); await new Promise(r => { im.onload = r; im.src = dataUrl; });
  T('Foto de 3200×2400 se reduce a 1600 px de lado mayor (JPEG)', im.naturalWidth === 1600 && im.naturalHeight === 1200 && dataUrl.startsWith('data:image/jpeg'), [im.naturalWidth, im.naturalHeight]);
  T(`Peso de la foto: ${Math.round(blob.size / 1024)} KB → ${Math.round(dataUrl.length * 0.75 / 1024)} KB`, dataUrl.length * 0.75 < blob.size);

  // Gráficas de estadísticas sin errores
  app.switchTab('stats');
  await sleep(100);
  T('Estadísticas y gráficas se dibujan sin errores', !(w.__errores || []).length && !!app.charts.monEvol, w.__errores);

  if (window.runEtapa3) await window.runEtapa3(u);
};

window.runEtapa3 = async function (u) {
  const { G, T, sleep, loadApp, fixture, today, prev } = u;
  G('Etapa 3 · Interfaz');

  // Instalación nueva: sin datos de ejemplo y con guía
  let w = await loadApp(null);
  let app = w.app;
  T('Dispositivo nuevo arranca vacío (sin pagos ni sueldos de ejemplo)', app.state.people.length === 0 && app.state.obligations.length === 0 && Object.keys(app.state.payments).length === 0);
  T('El panel muestra la guía de primer uso', !!w.document.querySelector('#dash-onboarding .onboarding-card'));
  T('Nombre del hogar por defecto es genérico', app.state.settings.householdName === 'Mi Familia');

  w = await loadApp(fixture());
  app = w.app;
  T('Con integrantes, obligaciones y un pago ya hecho, la guía no aparece', !w.document.querySelector('#dash-onboarding .onboarding-card'));

  // Selector de mes en el panel
  app.changeMonth(-1);
  T('Flecha del panel cambia el mes y la etiqueta', app.state.currentMonth === prev(1) && w.document.getElementById('dash-month-label').textContent === app.formatMonthDisplay(prev(1)));
  T('Botón "Hoy" aparece al ver otro mes', !w.document.querySelector('#view-dashboard .month-today-btn').hidden);
  app.goToToday();
  T('"Hoy" vuelve al mes actual y se oculta', app.state.currentMonth === today && w.document.querySelector('#view-dashboard .month-today-btn').hidden);

  // Ventanas propias en lugar de alert/confirm
  let nativo = 0;
  w.alert = () => { nativo++; }; w.confirm = () => { nativo++; return true; };
  delete app.confirmDialog; delete app.alertDialog; // usar las reales
  const pr = app.confirmDialog('¿Probar?', { title: 'Prueba' });
  await sleep(30);
  T('La confirmación propia aparece en pantalla', !!w.document.querySelector('.app-dialog'));
  w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  T('Esc cierra la confirmación y responde "cerrada" (null)', (await pr) === null && !w.document.querySelector('.app-dialog'));
  const pr2 = app.confirmDialog('¿Seguro?', { confirmText: 'Sí' });
  await sleep(30);
  w.document.querySelector('.app-dialog [data-r="true"]').click();
  T('Botón principal responde true', (await pr2) === true);

  // Esc cierra modales y el foco va al primer campo
  app.openPersonModal();
  await sleep(60);
  T('Al abrir un formulario el foco va al primer campo', w.document.activeElement && w.document.activeElement.id === 'person-name', w.document.activeElement && w.document.activeElement.id);
  w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  T('Esc cierra el formulario', !w.document.getElementById('modal-person').classList.contains('active'));

  // Marcar pagado sin confirmaciones nativas y con "Deshacer"
  app.confirmDialog = async () => true;
  const pArr = (app.state.payments[today] || []).find(p => p.obligationId === 'ob_cre');
  app.quickPay(pArr.id);
  await sleep(30);
  const undo = [...w.document.querySelectorAll('.toast-action')].find(b => b.textContent === 'Deshacer');
  T('Marcar pagado muestra aviso con "Deshacer"', !!undo);
  if (undo) undo.click();
  T('"Deshacer" devuelve el pago a pendiente', (app.state.payments[today] || []).find(p => p.id === pArr.id).status === 'pending');
  T('No se usó ningún alert/confirm del navegador', nativo === 0, nativo);

  // Textos sin nombres fijos de la familia
  const html = w.document.documentElement.outerHTML;
  T('La interfaz no trae nombres fijos de la familia', !/Familia Gómez Rico|Alex &amp; Karen|para Alex o Karen/.test(html));
  T('Sin errores de JavaScript', !(w.__errores || []).length, w.__errores);

  if (window.runEtapa4) await window.runEtapa4(u);
};

window.runEtapa4 = async function (u) {
  const { G, T, near, sleep, loadApp, fixture, today, prev } = u;
  G('Etapa 4 · Funciones nuevas');
  let w = await loadApp(fixture());
  let app = w.app;
  const $ = id => w.document.getElementById(id);

  // Gastos variables
  app.switchTab('payments');
  app.openExpenseModal();
  $('ex-description').value = 'Mercado extra';
  $('ex-amount').value = '120000';
  $('ex-category').value = 'Alimentación y Mercado';
  $('ex-paid-by').value = 'p_b';
  $('ex-shared').checked = true;
  $('form-expense').requestSubmit();
  await sleep(40);
  T('Se registra un gasto variable en el mes', (app.state.expenses[today] || []).length === 1 && app.state.expenses[today][0].amount === 120000);
  T('El gasto aparece en la lista de Pagos', /Mercado extra/.test($('expenses-list').textContent));
  const c = app.calculateFinancialHealth();
  T('El gasto variable entra en "Gastos totales" y reduce el disponible', c.variableExpenses === 120000 && c.totalExpenses === c.fixedExpenses + 120000);
  app.openExpenseModal();
  $('ex-description').value = 'Sin pagador'; $('ex-amount').value = '1000'; $('ex-paid-by').value = '';
  $('form-expense').requestSubmit(); await sleep(30);
  T('Con varios integrantes, el gasto exige indicar quién pagó', (app.state.expenses[today] || []).length === 1);
  app.closeModal('modal-expense');

  // Ingresos extra
  app.openExtraIncomeModal();
  $('xi-person').value = 'p_a'; $('xi-description').value = 'Prima'; $('xi-amount').value = '1000000';
  $('form-extra-income').requestSubmit(); await sleep(30);
  T('Ingreso extra suma al ingreso del mes', app.getTotalIncome() === 7000000, app.getTotalIncome());
  T('Ingreso extra no cambia el % de participación', near(app.getPersonSharePercentage('p_a'), 66.67, 0.05));
  T('Ingreso extra no afecta otros meses', app.getTotalIncome(prev(1)) === 6000000);

  // Liquidación: Ana paga arriendo (compartido 1.500.000), Beto pagó el mercado (120.000)
  const pArr = (app.state.payments[today] || []).find(p => p.obligationId === 'ob_arr');
  app.applyPaymentChange(today, pArr.id, { status: 'paid', date: FamiCore.todayDate(), paidBy: 'p_a' });
  const st = app.getSettlement();
  const ana = st.people.find(r => r.id === 'p_a'), beto = st.people.find(r => r.id === 'p_b');
  // Compartido total 1.620.000: Ana 2/3 = 1.080.000, Beto 1/3 = 540.000. Ana pagó 1.500.000 → +420.000
  T('Liquidación: a cada uno le corresponde su % (Ana 1.080.000 / Beto 540.000)', ana.share === 1080000 && beto.share === 540000, [ana.share, beto.share]);
  T('Liquidación: Beto le debe 420.000 a Ana', st.transfers.length === 1 && st.transfers[0].from === 'p_b' && st.transfers[0].amount === 420000, st.transfers);
  app.render();
  T('El panel muestra "quién le debe a quién"', /le debe/.test($('dash-settlement').textContent));
  const st2 = FamiCore.computeSettlement([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], [{ id: 'o', responsible: 'a' }],
    [{ obligationId: 'o', status: 'paid', amount: 100, paidBy: 'a' }], [], { a: 0.5, b: 0.5 });
  T('Obligación individual pagada por su responsable no genera deudas', st2.transfers.length === 0);

  // Vencimientos
  const obA = app.state.obligations.find(o => o.id === 'ob_aho');
  obA.dueDay = new Date().getDate(); // vence hoy
  app.render();
  T('Pendiente que vence hoy muestra etiqueta "Vence hoy"', /Vence hoy/.test($('dash-pending-list').textContent));
  T('El panel muestra el aviso de vencimientos', /Ahorro/.test($('dash-due-alert').textContent));
  T('daysUntilDue calcula días al vencimiento', FamiCore.daysUntilDue(20, '2026-11', new Date(2026, 10, 17)) === 3 && FamiCore.daysUntilDue(31, '2026-02', new Date(2026, 1, 28)) === 0);

  // Resumen anual y CSV
  app.switchTab('stats');
  await sleep(50);
  T('Resumen anual muestra los meses del año', $('annual-summary').querySelectorAll('tbody tr').length >= 1 && /Total/.test($('annual-summary').textContent));
  const rows = app.exportYearCSV(false);
  T('Exportación CSV incluye pagos, gastos variables e ingresos extra', rows.some(r => r[1] === 'Gasto variable') && rows.some(r => r[1] === 'Ingreso extra') && rows.some(r => r[4] === 'Pagado'));
  const csv = FamiCore.toCSV([['a;b', 'c"d'], ['x', 1]]);
  T('CSV con separador ; y comillas escapadas (abre bien en Excel en español)', csv === '﻿"a;b";"c""d"\r\nx;1', csv);

  // Sincronización: dos dispositivos agregan gastos a la vez → se conservan ambos
  const U = window.FamiCloudUtils;
  const base = { expenses: { [today]: [{ id: 'e1', amount: 1 }] } };
  const local = { expenses: { [today]: [{ id: 'e1', amount: 1 }, { id: 'e2', amount: 2 }] } };
  const remote = { expenses: { [today]: [{ id: 'e1', amount: 1 }, { id: 'e3', amount: 3 }] } };
  const m = U.mergeStates(base, local, remote);
  T('Nube: gastos agregados en dos dispositivos a la vez se conservan ambos', m.state.expenses[today].map(x => x.id).sort().join() === 'e1,e2,e3' && !m.conflicts.length);
  const m2 = U.mergeStates({ extraIncome: { [today]: [{ id: 'x', amount: 1 }] } }, { extraIncome: {} }, { extraIncome: { [today]: [{ id: 'x', amount: 1 }] } });
  T('Nube: borrar un ingreso extra en un dispositivo se respeta', !(m2.state.extraIncome[today] || []).length);

  // Backend Apps Script: sintaxis y cálculo de recordatorios (simulado en el navegador)
  const code = await (await fetch('google-apps-script/Code.gs?t=' + Date.now())).text();
  let fns = null;
  try {
    const Utilities = { formatDate: (dt, z, f) => f === 'yyyy-MM' ? `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}` : (f === 'd' ? String(dt.getDate()) : '') };
    fns = new Function('Utilities', code + '\n;return { pagosPorVencer_: pagosPorVencer_, aplanar_: aplanar_ };')(Utilities);
  } catch (e) { fns = { error: e.message }; }
  T('Code.gs no tiene errores de sintaxis', fns && !fns.error, fns && fns.error);
  if (fns && fns.pagosPorVencer_) {
    const stG = { obligations: [
      { id: 'a', name: 'Arriendo', amount: 1, dueDay: 20, startMonth: '2026-01' },
      { id: 'b', name: 'Luz', amount: 1, dueDay: 25, startMonth: '2026-01' },
      { id: 'c', name: 'Agua', amount: 1, dueDay: 18, startMonth: '2026-01' },
      { id: 'd', name: 'Gas', amount: 1, dueDay: 19, startMonth: '2026-01', status: 'finished' }],
      payments: { '2026-11': [{ obligationId: 'c', status: 'paid' }] } };
    const lst = fns.pagosPorVencer_(stG, new Date(2026, 10, 17));
    T('Recordatorio por correo: incluye lo que vence en ≤3 días y excluye pagado, finalizado y lejano', lst.map(x => x.nombre).join() === 'Arriendo', lst);
    const flat = fns.aplanar_({ expenses: { '2026-11': [{ id: 'e', description: 'x', amount: 5 }] }, extraIncome: { '2026-11': [{ id: 'i', description: 'y', amount: 6 }] } });
    T('Bitácora de la hoja registra gastos variables e ingresos extra', !!flat['gas:2026-11:e'] && !!flat['ing:2026-11:i']);
  }
  T('Sin errores de JavaScript', !(w.__errores || []).length, w.__errores);

  if (window.runEtapa5) await window.runEtapa5(u);
};

window.runEtapa5 = async function (u) {
  const { G, T, sleep, loadApp, fixture } = u;
  G('Etapa 5 · Técnico (versión, caché sin conexión, compatibilidad)');
  const get = async f => (await fetch(f + '?t=' + Date.now(), { cache: 'no-store' })).text();
  const ver = JSON.parse(await get('version.json')).version;
  const sw = await get('sw.js');
  const html = await get('index.html');
  T(`Versión ${ver} igual en version.json, sw.js e index.html`,
    sw.includes(`famifinanzas-v${ver}'`) && html.includes(`FAMI_VERSION = '${ver}'`) && html.includes(`>v${ver}<`) &&
    (html.match(/\?v=([\d.]+)/g) || []).every(x => x === '?v=' + ver), ver);
  T('La caché sin conexión incluye engines.js', sw.includes("'./js/engines.js'"));
  T('engines.js se carga antes que app.js', html.indexOf('js/engines.js') > 0 && html.indexOf('js/engines.js') < html.indexOf('js/app.js'));

  // Respaldo antiguo (v1-v3.3): alexAmount/karenAmount, sin savingsPlans, tema 'dark'
  const viejo = {
    settings: { householdName: 'Hogar', theme: 'dark' },
    people: [{ id: 'p_1', name: 'Uno', income: '3000000' }, { id: 'p_2', name: 'Dos', income: 1000000 }],
    obligations: [{ id: 'o1', name: 'Ahorro', amount: 100000, type: 'savings', responsible: 'shared' }],
    payments: {}
  };
  let w = await loadApp(viejo);
  let app = w.app;
  T('Respaldo antiguo: ingreso en texto se convierte a número', app.state.people[0].income === 3000000);
  T('Respaldo antiguo: se crea la meta de ahorro anual a partir de la obligación de ahorro', app.state.savingsPlans.length === 1 && app.state.savingsPlans[0].goal === 1200000);
  T('Respaldo antiguo: tema oscuro se respeta', app.state.settings.darkMode === true);
  T('Respaldo antiguo: estructura nueva completa (gastos, ingresos extra, categorías)', !!app.state.expenses && !!app.state.extraIncome && Array.isArray(app.state.settings.needsCategories));

  // Normalizar dos veces da lo mismo (no genera cambios falsos para la nube)
  const a = JSON.stringify(window.FamiCloudUtils.toSynced(app.state));
  const b = JSON.stringify(window.FamiCloudUtils.toSynced(app.normalizeAndMigrateState(JSON.parse(JSON.stringify(app.state)))));
  T('Normalizar es estable (no provoca subidas repetidas a la nube)', a === b);

  w = await loadApp(fixture());
  app = w.app;
  const s1 = JSON.stringify(window.FamiCloudUtils.toSynced(app.state));
  const s2 = JSON.stringify(window.FamiCloudUtils.toSynced(app.normalizeAndMigrateState(JSON.parse(s1))));
  T('Normalizar datos actuales también es estable', s1 === s2);

  // Recorrer todas las pestañas y abrir todos los formularios sin errores
  ['dashboard', 'people', 'obligations', 'payments', 'stats', 'savings', 'settings'].forEach(t => app.switchTab(t));
  app.openPersonModal('p_a'); app.closeModal('modal-person');
  app.openObligationModal('ob_cre'); app.closeModal('modal-obligation');
  app.openDebtAnalysisModal('ob_cre'); app.closeModal('modal-debt-analysis');
  app.openSavingsPlanModal('sp_1'); app.closeModal('modal-savings-plan');
  app.openExpenseModal(); app.closeModal('modal-expense');
  app.openExtraIncomeModal(); app.closeModal('modal-extra-income');
  await sleep(150);
  T('Todas las pestañas y formularios abren sin errores de JavaScript', !(w.__errores || []).length, w.__errores);

  // Transición: un dispositivo con versión anterior guarda sin conocer los datos nuevos
  const U = window.FamiCloudUtils;
  const baseN = { people: [{ id: 'a', name: 'A', income: 1, incomeHistory: [{ from: '2026-01', amount: 1 }] }], expenses: { '2026-11': [{ id: 'e', amount: 5 }] }, extraIncome: { '2026-11': [{ id: 'x', amount: 9 }] } };
  const viejoRemoto = { people: [{ id: 'a', name: 'A', income: 1 }] }; // la versión anterior omite lo nuevo
  const mm = U.mergeStates(baseN, JSON.parse(JSON.stringify(baseN)), viejoRemoto);
  T('Nube: un dispositivo con versión anterior NO borra gastos variables, ingresos extra ni historial de sueldo',
    mm.state.expenses['2026-11'].length === 1 && mm.state.extraIncome['2026-11'].length === 1 && !!mm.state.people[0].incomeHistory, mm.state);
  const code = await get('google-apps-script/Code.gs');
  let srv = null;
  try { srv = new Function(code + '\n;return conservarDatosNuevos_;')(); } catch (e) { srv = e.message; }
  if (typeof srv === 'function') {
    const nuevo = { people: [{ id: 'a', name: 'A2', income: 2 }] };
    srv(baseN, nuevo);
    T('Servidor: conserva los datos nuevos si los omite un dispositivo con versión anterior', !!nuevo.expenses && !!nuevo.extraIncome && !!nuevo.people[0].incomeHistory && nuevo.people[0].name === 'A2');
    const borrar = { people: [], expenses: {}, extraIncome: {} };
    srv(baseN, borrar);
    T('Servidor: un borrado real (lista vacía enviada por la versión nueva) sí se respeta', Object.keys(borrar.expenses).length === 0);
  } else {
    T('Servidor: conservarDatosNuevos_ disponible', false, srv);
  }
};
