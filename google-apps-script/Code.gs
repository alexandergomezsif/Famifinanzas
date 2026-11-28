/**
 * =========================================================================
 * FAMIFINANZAS - BACKEND EN GOOGLE APPS SCRIPT
 * Almacenamiento online: estado en Google Drive (JSON versionado),
 * comprobantes en Google Drive y tablas de consulta + bitácora en Google Sheets.
 *
 * Instalación: ver google-apps-script/INSTALACION.md
 * Este archivo NO contiene claves. La clave se genera con configurarFamifinanzas()
 * y queda guardada en las Propiedades del script (no en el código).
 * =========================================================================
 */

var FAMI = {
  NOMBRE_CARPETA: 'FAMIFINANZAS',
  NOMBRE_ADJUNTOS: 'Adjuntos',
  NOMBRE_HISTORIAL: 'Historial',
  NOMBRE_ESTADO: 'famifinanzas_estado.json',
  NOMBRE_HOJA: 'FAMIFINANZAS_DB',
  MAX_HISTORIAL: 60,
  MAX_ADJUNTO_BYTES: 8 * 1024 * 1024,
  ZONA: 'America/Bogota'
};

// -------------------------------------------------------------------------
// 1. CONFIGURACIÓN (ejecutar manualmente desde el editor)
// -------------------------------------------------------------------------

/**
 * Crea (o reutiliza) la carpeta, la hoja de cálculo, el archivo de estado y la clave.
 * Es idempotente: ejecutarlo de nuevo no borra datos.
 */
function configurarFamifinanzas() {
  var props = PropertiesService.getScriptProperties();

  var carpeta = obtenerOCrearCarpeta_(props, 'FOLDER_ID', FAMI.NOMBRE_CARPETA, DriveApp.getRootFolder());
  obtenerOCrearCarpeta_(props, 'ATTACH_FOLDER_ID', FAMI.NOMBRE_ADJUNTOS, carpeta);
  obtenerOCrearCarpeta_(props, 'HISTORY_FOLDER_ID', FAMI.NOMBRE_HISTORIAL, carpeta);

  if (!archivoExiste_(props.getProperty('STATE_FILE_ID'))) {
    var archivo = carpeta.createFile(FAMI.NOMBRE_ESTADO, '', MimeType.PLAIN_TEXT);
    props.setProperty('STATE_FILE_ID', archivo.getId());
    props.setProperty('VERSION', '0');
  }

  if (!archivoExiste_(props.getProperty('SHEET_ID'))) {
    var ss = SpreadsheetApp.create(FAMI.NOMBRE_HOJA);
    DriveApp.getFileById(ss.getId()).moveTo(carpeta);
    props.setProperty('SHEET_ID', ss.getId());
  }
  prepararHojas_(SpreadsheetApp.openById(props.getProperty('SHEET_ID')));

  if (!props.getProperty('FAMI_TOKEN')) {
    props.setProperty('FAMI_TOKEN', generarClave_());
  }

  Logger.log('Configuración lista.');
  Logger.log('Carpeta en Drive: ' + carpeta.getUrl());
  Logger.log('Hoja de cálculo: ' + SpreadsheetApp.openById(props.getProperty('SHEET_ID')).getUrl());
  Logger.log('CLAVE DE ACCESO (cópiela en la app, Configuración > Sincronización en la nube): ' + props.getProperty('FAMI_TOKEN'));
}

/** Muestra la clave actual en el registro de ejecución. */
function mostrarClave() {
  Logger.log('CLAVE DE ACCESO: ' + PropertiesService.getScriptProperties().getProperty('FAMI_TOKEN'));
}

/** Genera una clave nueva. Los dispositivos con la clave anterior dejan de sincronizar. */
function cambiarClave() {
  var nueva = generarClave_();
  PropertiesService.getScriptProperties().setProperty('FAMI_TOKEN', nueva);
  Logger.log('CLAVE NUEVA: ' + nueva + '  (actualícela en cada dispositivo)');
}

// -------------------------------------------------------------------------
// 2. PUNTOS DE ENTRADA WEB
// -------------------------------------------------------------------------

/** GET no expone datos: solo confirma que el servicio está publicado. */
function doGet() {
  return responder_({ ok: true, servicio: 'FAMIFINANZAS', mensaje: 'Servicio activo. Use la aplicación para sincronizar.' });
}

/**
 * Todas las operaciones llegan por POST con cuerpo JSON (Content-Type text/plain,
 * para evitar la verificación previa CORS que Apps Script no responde).
 */
function doPost(e) {
  var req;
  try {
    req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return responder_({ ok: false, error: 'Solicitud con formato inválido.' });
  }

  try {
    var props = PropertiesService.getScriptProperties();
    var clave = props.getProperty('FAMI_TOKEN');
    if (!clave) {
      return responder_({ ok: false, error: 'El servidor no está configurado. Ejecute configurarFamifinanzas() en el editor de Apps Script.' });
    }
    if (!clavesIguales_(String(req.token || ''), clave)) {
      return responder_({ ok: false, error: 'Clave de acceso incorrecta.', auth: false });
    }

    switch (req.action) {
      case 'ping': return responder_(accionPing_(props));
      case 'pull': return responder_(accionPull_(props, req));
      case 'push': return responder_(accionPush_(props, req));
      case 'uploadAttachment': return responder_(accionSubirAdjunto_(props, req));
      case 'getAttachment': return responder_(accionLeerAdjunto_(props, req));
      default: return responder_({ ok: false, error: 'Acción no reconocida: ' + req.action });
    }
  } catch (err) {
    console.error(err && err.stack ? err.stack : err);
    return responder_({ ok: false, error: 'Error del servidor: ' + (err && err.message ? err.message : String(err)) });
  }
}

// -------------------------------------------------------------------------
// 3. ACCIONES
// -------------------------------------------------------------------------

function accionPing_(props) {
  return {
    ok: true,
    version: Number(props.getProperty('VERSION') || 0),
    updatedAt: props.getProperty('UPDATED_AT') || '',
    updatedBy: props.getProperty('UPDATED_BY') || '',
    serverTime: ahora_()
  };
}

/** Devuelve el estado solo si la versión del servidor es mayor que sinceVersion. */
function accionPull_(props, req) {
  var version = Number(props.getProperty('VERSION') || 0);
  var since = (req.sinceVersion === undefined || req.sinceVersion === null) ? -1 : Number(req.sinceVersion);
  var res = accionPing_(props);
  res.state = (version > since) ? leerEstado_(props) : null;
  return res;
}

/**
 * Guarda el estado completo con control optimista de versión.
 * Si baseVersion no coincide con la versión actual, responde conflict:true con el estado vigente
 * para que el cliente fusione y reintente.
 */
function accionPush_(props, req) {
  if (!req.state || typeof req.state !== 'object') {
    return { ok: false, error: 'No se recibió el estado a guardar.' };
  }
  validarEstado_(req.state);

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    return { ok: false, error: 'El servidor está ocupado guardando otro cambio. Se reintentará.', retry: true };
  }
  try {
    var version = Number(props.getProperty('VERSION') || 0);
    var base = Number(req.baseVersion || 0);
    if (base !== version) {
      return { ok: false, conflict: true, version: version, state: leerEstado_(props) };
    }

    var anterior = leerEstado_(props);
    var nuevaVersion = version + 1;
    var autor = texto_(req.author, 80) || 'Sin nombre';
    var dispositivo = texto_(req.device, 120);
    var marca = ahora_();
    var json = JSON.stringify(req.state);

    DriveApp.getFileById(props.getProperty('STATE_FILE_ID')).setContent(json);
    props.setProperties({
      VERSION: String(nuevaVersion),
      UPDATED_AT: marca,
      UPDATED_BY: autor
    });

    // Lo siguiente es secundario: si falla, el estado ya quedó guardado.
    var avisos = [];
    try { guardarHistorial_(props, json, nuevaVersion); } catch (err) { avisos.push('historial: ' + err.message); }
    try {
      var ss = SpreadsheetApp.openById(props.getProperty('SHEET_ID'));
      registrarBitacora_(ss, calcularCambios_(anterior, req.state), nuevaVersion, autor, dispositivo, marca);
      escribirTablas_(ss, req.state, nuevaVersion, autor, marca);
    } catch (err) { avisos.push('hoja de cálculo: ' + err.message); }

    return { ok: true, version: nuevaVersion, updatedAt: marca, warnings: avisos };
  } finally {
    lock.releaseLock();
  }
}

/** Guarda un comprobante en Adjuntos/AAAA-MM/ y devuelve su identificador. */
function accionSubirAdjunto_(props, req) {
  var datos = String(req.data || '');
  if (!datos) return { ok: false, error: 'El adjunto llegó vacío.' };
  var bytes = Utilities.base64Decode(datos);
  if (bytes.length > FAMI.MAX_ADJUNTO_BYTES) return { ok: false, error: 'El adjunto supera 8 MB.' };

  var mes = /^\d{4}-\d{2}$/.test(String(req.month || '')) ? req.month : Utilities.formatDate(new Date(), FAMI.ZONA, 'yyyy-MM');
  var raiz = DriveApp.getFolderById(props.getProperty('ATTACH_FOLDER_ID'));
  var carpetaMes = subcarpeta_(raiz, mes);

  var nombreOriginal = texto_(req.name, 150) || 'comprobante';
  var prefijo = Utilities.formatDate(new Date(), FAMI.ZONA, 'yyyyMMdd-HHmmss');
  var nombre = prefijo + '_' + limpiarNombre_(texto_(req.obligationName, 60)) + '_' + limpiarNombre_(nombreOriginal);
  var blob = Utilities.newBlob(bytes, texto_(req.type, 100) || 'application/octet-stream', nombre);
  var archivo = carpetaMes.createFile(blob);
  archivo.setDescription('FAMIFINANZAS | pago ' + texto_(req.paymentId, 60) + ' | ' + texto_(req.obligationName, 120) + ' | subido por ' + (texto_(req.author, 80) || 'Sin nombre'));

  try {
    var ss = SpreadsheetApp.openById(props.getProperty('SHEET_ID'));
    registrarBitacora_(ss, [{
      accion: 'ADJUNTO', entidad: 'Comprobante', id: archivo.getId(),
      descripcion: nombreOriginal + ' (' + Math.round(bytes.length / 1024) + ' KB) para "' + texto_(req.obligationName, 120) + '" de ' + mes
    }], Number(props.getProperty('VERSION') || 0), texto_(req.author, 80) || 'Sin nombre', texto_(req.device, 120), ahora_());
  } catch (err) { console.error(err); }

  return { ok: true, fileId: archivo.getId(), url: archivo.getUrl(), size: bytes.length, name: nombreOriginal };
}

/** Devuelve un comprobante en base64, solo si está dentro de la carpeta Adjuntos. */
function accionLeerAdjunto_(props, req) {
  var id = String(req.fileId || '');
  if (!/^[A-Za-z0-9_-]{10,}$/.test(id)) return { ok: false, error: 'Identificador de adjunto inválido.' };
  var archivo;
  try { archivo = DriveApp.getFileById(id); } catch (err) { return { ok: false, error: 'El adjunto no existe o fue eliminado.' }; }
  if (!estaDentroDe_(archivo, props.getProperty('ATTACH_FOLDER_ID'))) {
    return { ok: false, error: 'El archivo solicitado no pertenece a los adjuntos de FAMIFINANZAS.' };
  }
  var blob = archivo.getBlob();
  return { ok: true, name: archivo.getName(), type: blob.getContentType(), data: Utilities.base64Encode(blob.getBytes()) };
}

// -------------------------------------------------------------------------
// 4. ESTADO E HISTORIAL
// -------------------------------------------------------------------------

function leerEstado_(props) {
  var contenido = DriveApp.getFileById(props.getProperty('STATE_FILE_ID')).getBlob().getDataAsString('UTF-8');
  if (!contenido) return null;
  return JSON.parse(contenido);
}

function validarEstado_(st) {
  if (st.people && !Array.isArray(st.people)) throw new Error('people debe ser una lista.');
  if (st.obligations && !Array.isArray(st.obligations)) throw new Error('obligations debe ser una lista.');
  if (st.payments && typeof st.payments !== 'object') throw new Error('payments debe ser un objeto por mes.');
  var tam = JSON.stringify(st).length;
  if (tam > 20 * 1024 * 1024) throw new Error('El estado supera 20 MB; revise que los adjuntos no viajen dentro del estado.');
}

function guardarHistorial_(props, json, version) {
  var carpeta = DriveApp.getFolderById(props.getProperty('HISTORY_FOLDER_ID'));
  var nombre = 'estado_v' + ('000000' + version).slice(-6) + '_' + Utilities.formatDate(new Date(), FAMI.ZONA, 'yyyyMMdd-HHmmss') + '.json';
  carpeta.createFile(nombre, json, MimeType.PLAIN_TEXT);

  var archivos = [];
  var it = carpeta.getFiles();
  while (it.hasNext()) archivos.push(it.next());
  if (archivos.length > FAMI.MAX_HISTORIAL) {
    archivos.sort(function (a, b) { return a.getName() < b.getName() ? -1 : 1; });
    archivos.slice(0, archivos.length - FAMI.MAX_HISTORIAL).forEach(function (f) { f.setTrashed(true); });
  }
}

// -------------------------------------------------------------------------
// 5. BITÁCORA DE CAMBIOS
// -------------------------------------------------------------------------

/** Compara dos estados y describe qué se creó, modificó o eliminó. */
function calcularCambios_(antes, despues) {
  var a = aplanar_(antes || {});
  var d = aplanar_(despues || {});
  var cambios = [];
  Object.keys(d).forEach(function (k) {
    if (!a[k]) cambios.push({ accion: 'CREAR', entidad: d[k].entidad, id: d[k].id, descripcion: d[k].resumen });
    else if (a[k].json !== d[k].json) cambios.push({ accion: 'MODIFICAR', entidad: d[k].entidad, id: d[k].id, descripcion: describirCambio_(a[k], d[k]) });
  });
  Object.keys(a).forEach(function (k) {
    if (!d[k]) cambios.push({ accion: 'ELIMINAR', entidad: a[k].entidad, id: a[k].id, descripcion: a[k].resumen });
  });
  return cambios;
}

function aplanar_(st) {
  var out = {};
  var personas = {};
  (st.people || []).forEach(function (p) { personas[p.id] = p.name; });
  var obligaciones = {};
  (st.obligations || []).forEach(function (o) { obligaciones[o.id] = o.name; });

  (st.people || []).forEach(function (p) {
    out['per:' + p.id] = { entidad: 'Integrante', id: p.id, obj: p, json: JSON.stringify(p),
      resumen: p.name + ' | ingreso ' + moneda_(p.income) };
  });
  (st.obligations || []).forEach(function (o) {
    out['obl:' + o.id] = { entidad: 'Obligación', id: o.id, obj: o, json: JSON.stringify(o),
      resumen: o.name + ' | ' + (o.category || '') + ' | ' + moneda_(o.amount) };
  });
  Object.keys(st.payments || {}).forEach(function (mes) {
    (st.payments[mes] || []).forEach(function (p) {
      var adj = p.attachment ? ' | adjunto: ' + (p.attachment.name || 'archivo') : '';
      out['pay:' + mes + ':' + p.id] = { entidad: 'Pago ' + mes, id: p.id, obj: p, json: JSON.stringify(p),
        resumen: (obligaciones[p.obligationId] || p.obligationId) + ' | ' + (p.status === 'paid' ? 'Pagado' : 'Pendiente') +
          ' | ' + moneda_(p.amount) + (p.paidBy ? ' | por ' + (personas[p.paidBy] || p.paidBy) : '') + adj };
    });
  });
  (st.savingsPlans || []).forEach(function (s) {
    out['aho:' + s.id] = { entidad: 'Meta de ahorro', id: s.id, obj: s, json: JSON.stringify(s),
      resumen: (s.name || s.id) + ' | meta ' + moneda_(s.goal) };
  });
  if (st.settings) {
    out['cfg'] = { entidad: 'Configuración', id: 'settings', obj: st.settings, json: JSON.stringify(st.settings),
      resumen: 'Hogar: ' + (st.settings.householdName || '') };
  }
  return out;
}

function describirCambio_(a, d) {
  var campos = [];
  var claves = {};
  Object.keys(a.obj || {}).forEach(function (k) { claves[k] = true; });
  Object.keys(d.obj || {}).forEach(function (k) { claves[k] = true; });
  Object.keys(claves).forEach(function (k) {
    if (JSON.stringify((a.obj || {})[k]) !== JSON.stringify((d.obj || {})[k])) campos.push(k);
  });
  return d.resumen + ' | campos: ' + campos.join(', ');
}

function registrarBitacora_(ss, cambios, version, autor, dispositivo, marca) {
  if (!cambios || !cambios.length) return;
  var hoja = ss.getSheetByName('Bitacora');
  var filas = cambios.map(function (c) {
    return [marca, version, autor, dispositivo || '', c.accion, c.entidad, c.id, texto_(c.descripcion, 2000)];
  });
  hoja.getRange(hoja.getLastRow() + 1, 1, filas.length, filas[0].length).setValues(filas);
}

// -------------------------------------------------------------------------
// 6. TABLAS DE CONSULTA EN GOOGLE SHEETS (espejo del estado, solo lectura)
// -------------------------------------------------------------------------

var ENCABEZADOS = {
  Control: ['Dato', 'Valor'],
  Integrantes: ['ID', 'Nombre', 'Ingreso mensual', 'Color'],
  Obligaciones: ['ID', 'Nombre', 'Categoría', 'Tipo', 'Monto', 'Responsable', 'Estado', 'Momento de pago', 'Capital deuda', 'Tasa', 'Tipo de tasa', 'Plazo (meses)', 'Cuotas pagadas'],
  Pagos: ['Mes', 'ID pago', 'Obligación', 'Categoría', 'Estado', 'Fecha', 'Hora', 'Pagado por', 'Monto', 'Notas', 'Comprobante', 'Enlace comprobante'],
  Ahorro: ['ID', 'Meta', 'Destino', 'Valor meta', 'Mes inicio', 'Mes fin', 'Método', 'Activa', 'Total planificado', 'Total real'],
  Bitacora: ['Fecha y hora', 'Versión', 'Autor', 'Dispositivo', 'Acción', 'Entidad', 'ID', 'Descripción']
};

function prepararHojas_(ss) {
  Object.keys(ENCABEZADOS).forEach(function (nombre) {
    var hoja = ss.getSheetByName(nombre) || ss.insertSheet(nombre);
    var enc = ENCABEZADOS[nombre];
    hoja.getRange(1, 1, 1, enc.length).setValues([enc]).setFontWeight('bold').setBackground('#e0e7ff');
    hoja.setFrozenRows(1);
  });
  var inicial = ss.getSheetByName('Hoja 1') || ss.getSheetByName('Sheet1');
  if (inicial && ss.getSheets().length > 1) ss.deleteSheet(inicial);
}

function escribirTablas_(ss, st, version, autor, marca) {
  var personas = {};
  (st.people || []).forEach(function (p) { personas[p.id] = p.name; });
  var obligaciones = {};
  (st.obligations || []).forEach(function (o) { obligaciones[o.id] = o; });

  reemplazarTabla_(ss, 'Control', [
    ['Versión', version], ['Última actualización', marca], ['Actualizado por', autor],
    ['Hogar', (st.settings && st.settings.householdName) || ''], ['Moneda', (st.settings && st.settings.currency) || '']
  ]);

  reemplazarTabla_(ss, 'Integrantes', (st.people || []).map(function (p) {
    return [p.id, p.name, num_(p.income), p.color || ''];
  }));

  reemplazarTabla_(ss, 'Obligaciones', (st.obligations || []).map(function (o) {
    var dd = o.debtDetails || {};
    return [o.id, o.name, o.category || '', tipo_(o.type), num_(o.amount),
      o.responsible === 'shared' ? 'Compartido' : (personas[o.responsible] || o.responsible || ''),
      o.status === 'finished' ? 'Finalizada' : 'Activa', o.paymentTiming || 'anticipado',
      o.type === 'debt' ? num_(dd.principal) : '', o.type === 'debt' ? num_(dd.rate) : '',
      o.type === 'debt' ? (dd.rateType || '') : '', o.type === 'debt' ? num_(dd.term) : '',
      o.type === 'debt' ? num_(dd.paidTerms) : ''];
  }));

  var pagos = [];
  Object.keys(st.payments || {}).sort().forEach(function (mes) {
    (st.payments[mes] || []).forEach(function (p) {
      var o = obligaciones[p.obligationId] || {};
      var adj = p.attachment || null;
      pagos.push([mes, p.id, o.name || p.obligationId || '', o.category || '',
        p.status === 'paid' ? 'Pagado' : 'Pendiente', p.date || '', p.time || '',
        personas[p.paidBy] || p.paidBy || '', num_(p.amount), p.notes || '',
        adj ? (adj.name || 'archivo') : '', adj && adj.url ? adj.url : '']);
    });
  });
  reemplazarTabla_(ss, 'Pagos', pagos);

  reemplazarTabla_(ss, 'Ahorro', (st.savingsPlans || []).map(function (s) {
    var plan = 0, real = 0;
    (s.schedule || []).forEach(function (r) { plan += num_(r.planned); real += num_(r.real); });
    return [s.id, s.name || '', s.targetName || s.targetType || '', num_(s.goal), s.startMonth || '', s.endMonth || '',
      s.method || '', s.active ? 'Sí' : 'No', plan, real];
  }));
}

function reemplazarTabla_(ss, nombre, filas) {
  var hoja = ss.getSheetByName(nombre) || ss.insertSheet(nombre);
  var ancho = ENCABEZADOS[nombre].length;
  var ultima = hoja.getLastRow();
  if (ultima > 1) hoja.getRange(2, 1, ultima - 1, ancho).clearContent();
  if (filas.length) hoja.getRange(2, 1, filas.length, ancho).setValues(filas);
}

// -------------------------------------------------------------------------
// 7. UTILIDADES
// -------------------------------------------------------------------------

function responder_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function obtenerOCrearCarpeta_(props, clave, nombre, padre) {
  var id = props.getProperty(clave);
  if (id) {
    try { var f = DriveApp.getFolderById(id); if (!f.isTrashed()) return f; } catch (err) { /* se recrea abajo */ }
  }
  var existentes = padre.getFoldersByName(nombre);
  var carpeta = existentes.hasNext() ? existentes.next() : padre.createFolder(nombre);
  props.setProperty(clave, carpeta.getId());
  return carpeta;
}

function subcarpeta_(padre, nombre) {
  var it = padre.getFoldersByName(nombre);
  return it.hasNext() ? it.next() : padre.createFolder(nombre);
}

function archivoExiste_(id) {
  if (!id) return false;
  try { return !DriveApp.getFileById(id).isTrashed(); } catch (err) { return false; }
}

function estaDentroDe_(archivo, carpetaId) {
  var pendientes = [];
  var padres = archivo.getParents();
  while (padres.hasNext()) pendientes.push(padres.next());
  var vistos = 0;
  while (pendientes.length && vistos < 20) {
    var c = pendientes.shift();
    vistos++;
    if (c.getId() === carpetaId) return true;
    var sup = c.getParents();
    while (sup.hasNext()) pendientes.push(sup.next());
  }
  return false;
}

function generarClave_() {
  return (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
}

/** Comparación en tiempo constante para no filtrar la clave por tiempos de respuesta. */
function clavesIguales_(a, b) {
  if (a.length !== b.length) return false;
  var r = 0;
  for (var i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function ahora_() {
  return Utilities.formatDate(new Date(), FAMI.ZONA, "yyyy-MM-dd'T'HH:mm:ss");
}

function texto_(v, max) {
  if (v === undefined || v === null) return '';
  return String(v).slice(0, max || 500);
}

function limpiarNombre_(s) {
  return String(s || '').replace(/[\\\/:*?"<>|#%]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80) || 'archivo';
}

function num_(v) {
  var n = Number(v);
  return isNaN(n) ? 0 : n;
}

function moneda_(v) {
  return '$ ' + Math.round(num_(v)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

function tipo_(t) {
  return t === 'debt' ? 'Deuda' : (t === 'savings' ? 'Ahorro' : 'Gasto');
}
