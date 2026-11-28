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
  NOMBRE_COMPROBANTES: 'Comprobantes',
  NOMBRE_HISTORIAL: 'Historial',
  NOMBRE_ESTADO: 'famifinanzas_estado.json',
  NOMBRE_HOJA: 'FAMIFINANZAS_DB',
  MAX_HISTORIAL: 60,
  MAX_ADJUNTO_BYTES: 8 * 1024 * 1024,
  ZONA: 'America/Bogota',
  // Página de aprobación publicada junto a la app (evita el error de Google con varias cuentas abiertas)
  URL_APROBAR: 'https://alexandergomezsif.github.io/Famifinanzas/aprobar.html',
  MAX_SOLICITUDES_CORREO_10MIN: 3,
  MAX_SOLICITUDES_HORA: 20,
  CACHE_AUTH_SEG: 300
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
  obtenerOCrearCarpeta_(props, 'COMPROB_FOLDER_ID', FAMI.NOMBRE_COMPROBANTES, carpeta);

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

  // El dueño del script queda autorizado y recibe las solicitudes de acceso
  var dueno = correoDueno_();
  if (dueno) {
    props.setProperty('OWNER_EMAIL', dueno);
    autorizarUsuario_(SpreadsheetApp.openById(props.getProperty('SHEET_ID')), dueno, 'Administrador');
  }

  Logger.log('Configuración lista.');
  Logger.log('Carpeta en Drive: ' + carpeta.getUrl());
  Logger.log('Hoja de cálculo: ' + SpreadsheetApp.openById(props.getProperty('SHEET_ID')).getUrl());
  Logger.log('CLAVE DE ACCESO (cópiela en la app, Configuración > Sincronización en la nube): ' + props.getProperty('FAMI_TOKEN'));
  Logger.log('Las solicitudes de acceso por correo llegarán a: ' + (dueno || '(no se pudo leer el correo del dueño)'));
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

/**
 * GET no expone datos. Sin parámetros confirma que el servicio está publicado.
 * Con ?a=revisar&id=...&k=... muestra la página de aprobación enlazada desde el correo.
 * La aprobación exige pulsar un botón (los antivirus de correo que abren enlaces no aprueban nada).
 */
function doGet(e) {
  var p = (e && e.parameter) || {};
  if (p.a === 'revisar' && p.id && p.k) return paginaRevision_(p.id, p.k);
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
    // Acciones que no requieren sesión: pedir acceso y consultar el estado de la solicitud
    if (req.action === 'requestAccess') return responder_(accionSolicitarAcceso_(props, req));
    if (req.action === 'checkAccess') return responder_(accionEstadoSolicitud_(props, req));
    if (req.action === 'reviewRequest') return responder_(accionVerSolicitud_(req));
    if (req.action === 'resolveRequest') {
      try {
        return responder_({ ok: true, message: resolverSolicitud(String(req.id || ''), String(req.k || ''), String(req.decision || '')) });
      } catch (err) {
        return responder_({ ok: false, error: err.message });
      }
    }

    var sesion = autenticar_(props, String(req.token || ''), clave);
    if (!sesion) {
      return responder_({ ok: false, error: 'Acceso no autorizado o revocado. Vuelva a ingresar con su correo.', auth: false });
    }
    if (sesion.nombre) req.author = sesion.nombre;
    if (req.action === 'whoami') return responder_({ ok: true, email: sesion.email || '', name: sesion.nombre || '', master: !!sesion.master });

    switch (req.action) {
      case 'ping': return responder_(accionPing_(props));
      case 'pull': return responder_(accionPull_(props, req));
      case 'push': return responder_(accionPush_(props, req));
      case 'uploadAttachment': return responder_(accionSubirAdjunto_(props, req));
      case 'getAttachment': return responder_(accionLeerAdjunto_(props, req));
      case 'backupDevice': return responder_(accionRespaldoDispositivo_(props, req));
      case 'activity': return responder_(accionActividad_(props, req));
      case 'presence': return responder_(accionPresencia_(req, sesion));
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
    conservarDatosNuevos_(anterior, req.state);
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
    try { ordenarComprobantesCambiados_(props, anterior, req.state); } catch (err) { avisos.push('comprobantes: ' + err.message); }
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
  var carpetaMes = carpetaComprobantesMes_(props, mes);

  var nombreOriginal = texto_(req.name, 150) || 'comprobante';
  var nombre = nombreComprobante_({
    date: req.payDate, obligation: req.obligationName, amount: req.amount, paidBy: req.paidByName,
    originalName: nombreOriginal, type: req.type, month: mes
  });
  var blob = Utilities.newBlob(bytes, texto_(req.type, 100) || 'application/octet-stream', nombreUnico_(carpetaMes, nombre));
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
  if (!estaDentroDe_(archivo, props.getProperty('ATTACH_FOLDER_ID')) && !estaDentroDe_(archivo, props.getProperty('COMPROB_FOLDER_ID'))) {
    return { ok: false, error: 'El archivo solicitado no pertenece a los adjuntos de FAMIFINANZAS.' };
  }
  var blob = archivo.getBlob();
  return { ok: true, name: archivo.getName(), type: blob.getContentType(), data: Utilities.base64Encode(blob.getBytes()) };
}

// -------------------------------------------------------------------------
// 3B. ACCESO POR CORREO (solicitud -> aprobación del dueño -> token por dispositivo)
// -------------------------------------------------------------------------

/**
 * Registra una solicitud de acceso para este dispositivo.
 * - Correo nuevo: el dueño recibe un correo con botones Aprobar / Rechazar.
 * - Correo ya autorizado: la persona recibe un correo para confirmar el nuevo dispositivo.
 * Devuelve requestId y deviceToken; el token solo sirve cuando la solicitud queda aprobada.
 */
function accionSolicitarAcceso_(props, req) {
  var correo = String(req.email || '').trim().toLowerCase();
  var nombre = texto_(req.name, 60).trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(correo)) return { ok: false, error: 'Escriba un correo electrónico válido.' };
  if (!nombre) return { ok: false, error: 'Escriba su nombre.' };

  var cache = CacheService.getScriptCache();
  var kCorreo = 'sol_' + hash_(correo).slice(0, 20);
  var nCorreo = Number(cache.get(kCorreo) || 0);
  var nHora = Number(cache.get('sol_hora') || 0);
  if (nCorreo >= FAMI.MAX_SOLICITUDES_CORREO_10MIN) return { ok: false, error: 'Ya se enviaron varias solicitudes para este correo. Espere unos minutos y revise su bandeja.' };
  if (nHora >= FAMI.MAX_SOLICITUDES_HORA) return { ok: false, error: 'Hay demasiadas solicitudes en este momento. Intente en una hora.' };
  cache.put(kCorreo, String(nCorreo + 1), 600);
  cache.put('sol_hora', String(nHora + 1), 3600);

  var ss = SpreadsheetApp.openById(props.getProperty('SHEET_ID'));
  var usuario = buscarUsuario_(ss, correo);
  if (usuario && usuario.estado === 'bloqueado') return { ok: false, error: 'Este correo no tiene acceso. Hable con el administrador de la familia.' };

  var dueno = props.getProperty('OWNER_EMAIL') || correoDueno_();
  if (!dueno) return { ok: false, error: 'El servidor no tiene configurado el correo del administrador. Ejecute configurarFamifinanzas().' };

  var id = 'req_' + generarClave_().slice(0, 16);
  var deviceToken = generarClave_();
  var claveAprob = generarClave_().slice(0, 32);
  var tipo = usuario && usuario.estado === 'activo' ? 'propio' : 'dueno';
  var dispositivo = texto_(req.device, 120);

  var hoja = ss.getSheetByName('Accesos');
  hoja.appendRow([id, correo, nombre, dispositivo, 'pendiente', tipo, hash_(deviceToken), hash_(claveAprob), ahora_(), '', '']);

  var enlace = (FAMI.URL_APROBAR || (urlServicio_() + '?a=revisar')) + (FAMI.URL_APROBAR ? '?' : '&') +
    'id=' + encodeURIComponent(id) + '&k=' + encodeURIComponent(claveAprob);
  if (tipo === 'propio') {
    enviarCorreo_(correo, 'Confirme el ingreso a FAMIFINANZAS',
      '<p>Hola ' + escHtml_(nombre) + ',</p><p>Se pidió entrar a FAMIFINANZAS con su correo desde: <strong>' + escHtml_(dispositivo || 'un dispositivo') + '</strong>.</p>' +
      '<p>Si fue usted, confirme con el botón. Si no fue usted, ignore este correo.</p>', enlace, 'Confirmar ingreso');
  } else {
    enviarCorreo_(dueno, 'Solicitud de acceso a FAMIFINANZAS: ' + nombre,
      '<p><strong>' + escHtml_(nombre) + '</strong> (' + escHtml_(correo) + ') pidió acceso a las finanzas de la familia desde: <strong>' +
      escHtml_(dispositivo || 'un dispositivo') + '</strong>.</p><p>Si la conoce y debe tener acceso, apruebe la solicitud.</p>', enlace, 'Revisar y aprobar');
  }
  return { ok: true, requestId: id, deviceToken: deviceToken, mode: tipo };
}

/** Estado de una solicitud: pendiente | aprobado | rechazado | revocado. */
function accionEstadoSolicitud_(props, req) {
  var ss = SpreadsheetApp.openById(props.getProperty('SHEET_ID'));
  var fila = buscarSolicitud_(ss, String(req.requestId || ''));
  if (!fila || fila.hashToken !== hash_(String(req.deviceToken || ''))) return { ok: false, error: 'Solicitud no encontrada. Vuelva a pedir acceso.' };
  return { ok: true, status: fila.estado, name: fila.nombre, email: fila.correo };
}

/** Datos de una solicitud para la página de aprobación (exige la clave del enlace). */
function accionVerSolicitud_(req) {
  var ss = SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty('SHEET_ID'));
  var fila = buscarSolicitud_(ss, String(req.id || ''));
  if (!fila || fila.hashClave !== hash_(String(req.k || ''))) return { ok: false, error: 'Enlace no válido: la solicitud no existe o el enlace está incompleto.' };
  return { ok: true, name: fila.nombre, email: fila.correo, device: fila.dispositivo, status: fila.estado, kind: fila.tipo };
}

/** Página que abre el botón del correo: muestra la solicitud y pide pulsar Aprobar / Rechazar / Confirmar. */
function paginaRevision_(id, k) {
  var ss = SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty('SHEET_ID'));
  var fila = buscarSolicitud_(ss, id);
  var cuerpo;
  if (!fila || fila.hashClave !== hash_(k)) {
    cuerpo = '<h2>Enlace no válido</h2><p>La solicitud no existe o el enlace está incompleto.</p>';
  } else if (fila.estado !== 'pendiente') {
    cuerpo = '<h2>Solicitud ya resuelta</h2><p>Estado: <strong>' + escHtml_(fila.estado) + '</strong>.</p>';
  } else {
    var propio = fila.tipo === 'propio';
    cuerpo = '<h2>' + (propio ? 'Confirmar ingreso' : 'Solicitud de acceso') + '</h2>' +
      '<p><strong>' + escHtml_(fila.nombre) + '</strong><br>' + escHtml_(fila.correo) + '<br><small>' + escHtml_(fila.dispositivo) + '</small></p>' +
      '<div id="btns">' +
      '<button class="ok" onclick="resolver(\'aprobado\')">' + (propio ? 'Sí, soy yo' : 'Aprobar acceso') + '</button>' +
      '<button class="no" onclick="resolver(\'rechazado\')">' + (propio ? 'No fui yo' : 'Rechazar') + '</button></div>' +
      '<p id="msg"></p>' +
      '<script>function resolver(d){document.getElementById("btns").style.display="none";document.getElementById("msg").textContent="Procesando...";' +
      'google.script.run.withSuccessHandler(function(t){document.getElementById("msg").textContent=t;})' +
      '.withFailureHandler(function(e){document.getElementById("msg").textContent="Error: "+e.message;})' +
      '.resolverSolicitud(' + JSON.stringify(id) + ',' + JSON.stringify(k) + ',d);}</script>';
  }
  var html = '<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<style>body{font-family:Arial,sans-serif;max-width:460px;margin:40px auto;padding:0 20px;color:#0f172a}h2{color:#4f46e5}' +
    'button{font-size:16px;padding:12px 18px;border:0;border-radius:8px;margin:6px 6px 0 0;cursor:pointer;color:#fff}.ok{background:#059669}.no{background:#dc2626}</style>' +
    '</head><body><h1 style="font-size:20px">FAMIFINANZAS</h1>' + cuerpo + '</body></html>';
  return HtmlService.createHtmlOutput(html).setTitle('FAMIFINANZAS - Acceso');
}

/** Llamada desde la página de revisión (google.script.run). */
function resolverSolicitud(id, k, decision) {
  if (decision !== 'aprobado' && decision !== 'rechazado') throw new Error('Decisión no válida.');
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var ss = SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty('SHEET_ID'));
    var fila = buscarSolicitud_(ss, String(id));
    if (!fila || fila.hashClave !== hash_(String(k))) throw new Error('Enlace no válido.');
    if (fila.estado !== 'pendiente') return 'Esta solicitud ya estaba resuelta (' + fila.estado + ').';
    var hoja = ss.getSheetByName('Accesos');
    hoja.getRange(fila.fila, 5).setValue(decision);
    hoja.getRange(fila.fila, 10).setValue(ahora_());
    if (decision === 'aprobado') {
      autorizarUsuario_(ss, fila.correo, fila.nombre);
      registrarBitacora_(ss, [{ accion: 'ACCESO', entidad: 'Usuario', id: fila.correo,
        descripcion: fila.nombre + ' entró desde ' + (fila.dispositivo || 'un dispositivo') + (fila.tipo === 'propio' ? ' (confirmado por correo)' : ' (aprobado por el administrador)') }],
        Number(PropertiesService.getScriptProperties().getProperty('VERSION') || 0), fila.nombre, fila.dispositivo, ahora_());
      if (fila.tipo === 'dueno') {
        try {
          enviarCorreo_(fila.correo, 'Bienvenida a FAMIFINANZAS',
            '<p>Hola ' + escHtml_(fila.nombre) + ',</p><p>Su acceso fue aprobado. Vuelva a la aplicación: entrará automáticamente.</p>', '', '');
        } catch (err) { console.error(err); }
      }
      return fila.tipo === 'propio' ? 'Listo. Vuelva a la aplicación: ya puede entrar.' : 'Acceso aprobado para ' + fila.nombre + '. Ya puede entrar en su dispositivo.';
    }
    return 'Solicitud rechazada. Ese dispositivo no tendrá acceso.';
  } finally {
    lock.releaseLock();
  }
}

/** Valida el token: clave maestra o token de un dispositivo aprobado con usuario activo. */
function autenticar_(props, token, claveMaestra) {
  if (!token) return null;
  if (clavesIguales_(token, claveMaestra)) return { master: true, nombre: '' };
  var h = hash_(token);
  var cache = CacheService.getScriptCache();
  var enCache = cache.get('auth_' + h);
  if (enCache) return JSON.parse(enCache);
  var ss = SpreadsheetApp.openById(props.getProperty('SHEET_ID'));
  var hoja = ss.getSheetByName('Accesos');
  var n = hoja.getLastRow();
  if (n < 2) return null;
  var datos = hoja.getRange(2, 1, n - 1, 11).getValues();
  for (var i = 0; i < datos.length; i++) {
    if (datos[i][6] === h && datos[i][4] === 'aprobado') {
      var u = buscarUsuario_(ss, String(datos[i][1]));
      if (!u || u.estado !== 'activo') return null;
      hoja.getRange(i + 2, 11).setValue(ahora_());
      var sesion = { email: String(datos[i][1]), nombre: String(datos[i][2]) };
      cache.put('auth_' + h, JSON.stringify(sesion), FAMI.CACHE_AUTH_SEG);
      return sesion;
    }
  }
  return null;
}

function buscarSolicitud_(ss, id) {
  var hoja = ss.getSheetByName('Accesos');
  var n = hoja.getLastRow();
  if (n < 2 || !id) return null;
  var datos = hoja.getRange(2, 1, n - 1, 11).getValues();
  for (var i = datos.length - 1; i >= 0; i--) {
    if (datos[i][0] === id) {
      return { fila: i + 2, id: datos[i][0], correo: String(datos[i][1]), nombre: String(datos[i][2]), dispositivo: String(datos[i][3]),
        estado: String(datos[i][4]), tipo: String(datos[i][5]), hashToken: String(datos[i][6]), hashClave: String(datos[i][7]) };
    }
  }
  return null;
}

function buscarUsuario_(ss, correo) {
  var hoja = ss.getSheetByName('Usuarios');
  var n = hoja.getLastRow();
  if (n < 2) return null;
  var datos = hoja.getRange(2, 1, n - 1, 4).getValues();
  for (var i = 0; i < datos.length; i++) {
    if (String(datos[i][0]).trim().toLowerCase() === correo) {
      return { fila: i + 2, correo: correo, nombre: String(datos[i][1]), estado: String(datos[i][2]).trim().toLowerCase() || 'activo' };
    }
  }
  return null;
}

function autorizarUsuario_(ss, correo, nombre) {
  correo = String(correo).trim().toLowerCase();
  var u = buscarUsuario_(ss, correo);
  if (u) return;
  ss.getSheetByName('Usuarios').appendRow([correo, nombre || '', 'activo', ahora_()]);
}

function correoDueno_() {
  try { return String(Session.getEffectiveUser().getEmail() || '').toLowerCase(); } catch (err) { return ''; }
}

function urlServicio_() {
  return ScriptApp.getService().getUrl();
}

function enviarCorreo_(para, asunto, htmlIntro, enlace, textoBoton) {
  var boton = enlace
    ? '<p style="margin:24px 0"><a href="' + enlace + '" style="background:#4f46e5;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold">' + escHtml_(textoBoton) + '</a></p>'
    : '';
  MailApp.sendEmail({
    to: para,
    subject: asunto,
    name: 'FAMIFINANZAS',
    htmlBody: '<div style="font-family:Arial,sans-serif;font-size:15px;color:#0f172a">' + htmlIntro + boton +
      '<p style="color:#64748b;font-size:12px">Mensaje automático de FAMIFINANZAS.</p></div>'
  });
}

function hash_(texto) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(texto), Utilities.Charset.UTF_8);
  return bytes.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}

function escHtml_(s) {
  return String(s === undefined || s === null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * Presencia en línea: cada dispositivo abierto avisa cada ~40 s en qué sección está y si está editando.
 * Se guarda en la caché del script (no en hojas) y se descarta a los 90 s sin noticias.
 */
function accionPresencia_(req, sesion) {
  var cache = CacheService.getScriptCache();
  var lock = LockService.getScriptLock();
  var mapa = {};
  var ahora = Date.now();
  var clave = texto_(req.deviceId, 40) || 'sin-id';
  if (lock.tryLock(5000)) {
    try {
      try { mapa = JSON.parse(cache.get('presencia') || '{}'); } catch (err) { mapa = {}; }
      Object.keys(mapa).forEach(function (k) { if (ahora - mapa[k].t > 90000) delete mapa[k]; });
      if (req.leaving) {
        delete mapa[clave];
      } else {
        mapa[clave] = {
          n: texto_(sesion.nombre || req.author, 60) || 'Sin nombre',
          d: texto_(req.device, 60),
          s: texto_(req.section, 40),
          e: !!req.editing,
          t: ahora
        };
      }
      cache.put('presencia', JSON.stringify(mapa), 300);
    } finally {
      lock.releaseLock();
    }
  }
  var otros = Object.keys(mapa).filter(function (k) { return k !== clave; }).map(function (k) {
    var m = mapa[k];
    return { name: m.n, device: m.d, section: m.s, editing: m.e, secondsAgo: Math.round((ahora - m.t) / 1000) };
  });
  return { ok: true, online: otros };
}

/** Últimos movimientos de la bitácora (más recientes primero) para el historial dentro de la app. */
function accionActividad_(props, req) {
  var limite = Math.min(Math.max(Number(req.limit) || 40, 1), 200);
  var ss = SpreadsheetApp.openById(props.getProperty('SHEET_ID'));
  var hoja = ss.getSheetByName('Bitacora');
  var n = hoja.getLastRow();
  var items = [];
  if (n >= 2) {
    var desde = Math.max(2, n - limite + 1);
    var datos = hoja.getRange(desde, 1, n - desde + 1, 8).getValues();
    for (var i = datos.length - 1; i >= 0; i--) {
      var f = datos[i];
      items.push({
        at: f[0] instanceof Date ? Utilities.formatDate(f[0], FAMI.ZONA, "yyyy-MM-dd'T'HH:mm:ss") : String(f[0]),
        version: Number(f[1]) || 0, author: String(f[2]), device: String(f[3]),
        action: String(f[4]), entity: String(f[5]), description: String(f[7])
      });
    }
  }
  return {
    ok: true,
    version: Number(props.getProperty('VERSION') || 0),
    updatedAt: props.getProperty('UPDATED_AT') || '',
    updatedBy: props.getProperty('UPDATED_BY') || '',
    items: items
  };
}

/** Guarda en Drive una copia del estado que tenía un dispositivo antes de conectarse (no se pierde nada). */
function accionRespaldoDispositivo_(props, req) {
  if (!req.state || typeof req.state !== 'object') return { ok: false, error: 'No llegó el respaldo.' };
  var carpeta = DriveApp.getFolderById(props.getProperty('HISTORY_FOLDER_ID'));
  var nombre = 'respaldo_dispositivo_' + limpiarNombre_(texto_(req.author, 40)) + '_' + Utilities.formatDate(new Date(), FAMI.ZONA, 'yyyyMMdd-HHmmss') + '.json';
  carpeta.createFile(nombre, JSON.stringify(req.state), MimeType.PLAIN_TEXT);
  return { ok: true };
}

// -------------------------------------------------------------------------
// 3C. COMPROBANTES ORDENADOS: Comprobantes/AAAA/MM - Mes/AAAA-MM-DD OBLIGACION $MONTO (Quién).ext
// -------------------------------------------------------------------------

var MESES_ = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

function carpetaComprobantesMes_(props, mes) {
  var raizId = props.getProperty('COMPROB_FOLDER_ID');
  var raiz;
  try { raiz = DriveApp.getFolderById(raizId); } catch (err) { raiz = null; }
  if (!raiz || raiz.isTrashed()) {
    raiz = obtenerOCrearCarpeta_(props, 'COMPROB_FOLDER_ID', FAMI.NOMBRE_COMPROBANTES, DriveApp.getFolderById(props.getProperty('FOLDER_ID')));
  }
  var partes = String(mes).split('-');
  var anio = subcarpeta_(raiz, partes[0]);
  var m = Number(partes[1]) || 1;
  return subcarpeta_(anio, ('0' + m).slice(-2) + ' - ' + MESES_[m - 1]);
}

function nombreComprobante_(d) {
  var fecha = /^\d{4}-\d{2}-\d{2}$/.test(String(d.date || '')) ? d.date : (d.month ? d.month + '-00' : Utilities.formatDate(new Date(), FAMI.ZONA, 'yyyy-MM-dd'));
  var ext = extension_(d.originalName, d.type);
  var partes = [fecha, limpiarNombre_(texto_(d.obligation, 60) || 'Pago')];
  if (num_(d.amount) > 0) partes.push(moneda_(d.amount).replace('$ ', '$'));
  var nombre = partes.join(' ');
  var quien = String(d.paidBy || '').replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  if (quien) nombre += ' (' + limpiarNombre_(texto_(quien, 30)) + ')';
  return nombre + ext;
}

function extension_(nombre, tipo) {
  var m = String(nombre || '').match(/\.([A-Za-z0-9]{2,5})$/);
  if (m) return '.' + m[1].toLowerCase();
  var mapa = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/heic': '.heic', 'application/pdf': '.pdf' };
  return mapa[String(tipo || '').toLowerCase()] || '';
}

/** Evita nombres repetidos dentro de la carpeta: agrega (2), (3)... */
function nombreUnico_(carpeta, nombre, excluirId) {
  var punto = nombre.lastIndexOf('.');
  var base = punto > 0 ? nombre.slice(0, punto) : nombre;
  var ext = punto > 0 ? nombre.slice(punto) : '';
  var candidato = nombre;
  for (var i = 2; i < 50; i++) {
    var it = carpeta.getFilesByName(candidato);
    var ocupado = false;
    while (it.hasNext()) { var f = it.next(); if (!f.isTrashed() && f.getId() !== excluirId) { ocupado = true; break; } }
    if (!ocupado) return candidato;
    candidato = base + ' (' + i + ')' + ext;
  }
  return base + ' ' + Utilities.getUuid().slice(0, 6) + ext;
}

/**
 * Reordena TODOS los comprobantes referenciados por los pagos: los mueve a Comprobantes/AAAA/MM - Mes/
 * y les pone el nombre "AAAA-MM-DD OBLIGACION $MONTO (Quién)". No borra ni duplica archivos:
 * el identificador del archivo no cambia, así que la app y la hoja siguen funcionando.
 * Se puede ejecutar cuantas veces se quiera (por ejemplo, después de corregir montos o fechas).
 */
function ordenarComprobantes() {
  var props = PropertiesService.getScriptProperties();
  configurarCarpetaComprobantes_(props);
  var st = leerEstado_(props);
  if (!st) { Logger.log('No hay datos guardados todavía.'); return; }
  var personas = {};
  (st.people || []).forEach(function (p) { personas[p.id] = p.name; });
  var obligaciones = {};
  (st.obligations || []).forEach(function (o) { obligaciones[o.id] = o.name; });
  var movidos = 0, iguales = 0, errores = 0;
  Object.keys(st.payments || {}).sort().forEach(function (mes) {
    (st.payments[mes] || []).forEach(function (p) {
      var a = p.attachment;
      if (!a || !a.driveId) return;
      try {
        var archivo = DriveApp.getFileById(a.driveId);
        var carpeta = carpetaComprobantesMes_(props, mes);
        var nombre = nombreUnico_(carpeta, nombreComprobante_({
          date: p.date, obligation: obligaciones[p.obligationId] || '', amount: p.amount,
          paidBy: personas[p.paidBy] || '', originalName: a.name, type: a.type, month: mes
        }), archivo.getId());
        var yaEsta = false;
        var padres = archivo.getParents();
        while (padres.hasNext()) { if (padres.next().getId() === carpeta.getId()) yaEsta = true; }
        if (yaEsta && archivo.getName() === nombre) { iguales++; return; }
        if (!yaEsta) archivo.moveTo(carpeta);
        archivo.setName(nombre);
        archivo.setDescription('FAMIFINANZAS | ' + (obligaciones[p.obligationId] || '') + ' | mes ' + mes + ' | archivo original: ' + (a.name || ''));
        movidos++;
      } catch (err) {
        errores++;
        Logger.log('No se pudo ordenar el comprobante de ' + (obligaciones[p.obligationId] || p.id) + ' (' + mes + '): ' + err.message);
      }
    });
  });
  Logger.log('Comprobantes ordenados: ' + movidos + ' | ya estaban en orden: ' + iguales + ' | con error: ' + errores);
  return { movidos: movidos, iguales: iguales, errores: errores };
}

/** Tras cada guardado, renombra/mueve solo los comprobantes cuyo pago cambió (fecha, monto, quién o mes). */
function ordenarComprobantesCambiados_(props, antes, despues) {
  var previo = {};
  Object.keys((antes && antes.payments) || {}).forEach(function (mes) {
    (antes.payments[mes] || []).forEach(function (p) {
      if (p.attachment && p.attachment.driveId) previo[p.attachment.driveId] = mes + '|' + p.date + '|' + p.amount + '|' + p.paidBy + '|' + p.obligationId;
    });
  });
  var personas = {};
  (despues.people || []).forEach(function (p) { personas[p.id] = p.name; });
  var obligaciones = {};
  (despues.obligations || []).forEach(function (o) { obligaciones[o.id] = o.name; });
  var hechos = 0;
  Object.keys(despues.payments || {}).forEach(function (mes) {
    (despues.payments[mes] || []).forEach(function (p) {
      var a = p.attachment;
      if (!a || !a.driveId || hechos >= 20) return;
      var firma = mes + '|' + p.date + '|' + p.amount + '|' + p.paidBy + '|' + p.obligationId;
      if (previo[a.driveId] === firma) return;
      var archivo = DriveApp.getFileById(a.driveId);
      var carpeta = carpetaComprobantesMes_(props, mes);
      var nombre = nombreUnico_(carpeta, nombreComprobante_({
        date: p.date, obligation: obligaciones[p.obligationId] || '', amount: p.amount,
        paidBy: personas[p.paidBy] || '', originalName: a.name, type: a.type, month: mes
      }), archivo.getId());
      var yaEsta = false;
      var padres = archivo.getParents();
      while (padres.hasNext()) { if (padres.next().getId() === carpeta.getId()) yaEsta = true; }
      if (!yaEsta) archivo.moveTo(carpeta);
      if (archivo.getName() !== nombre) archivo.setName(nombre);
      hechos++;
    });
  });
}

function configurarCarpetaComprobantes_(props) {
  obtenerOCrearCarpeta_(props, 'COMPROB_FOLDER_ID', FAMI.NOMBRE_COMPROBANTES, DriveApp.getFolderById(props.getProperty('FOLDER_ID')));
}

// -------------------------------------------------------------------------
// 4. ESTADO E HISTORIAL
// -------------------------------------------------------------------------

function leerEstado_(props) {
  var contenido = DriveApp.getFileById(props.getProperty('STATE_FILE_ID')).getBlob().getDataAsString('UTF-8');
  if (!contenido) return null;
  return JSON.parse(contenido);
}

/**
 * Un dispositivo con una versión anterior de la app (antes de 3.12) no conoce los gastos variables,
 * los ingresos extra ni el historial de ingresos y los omite al guardar. Si faltan en lo recibido,
 * se conservan los que ya estaban guardados (ausente = sin cambios; las versiones nuevas siempre los envían).
 */
function conservarDatosNuevos_(anterior, nuevo) {
  if (!anterior || !nuevo) return;
  ['expenses', 'extraIncome'].forEach(function (k) {
    if (nuevo[k] === undefined && anterior[k] !== undefined) nuevo[k] = anterior[k];
  });
  if (Array.isArray(nuevo.people) && Array.isArray(anterior.people)) {
    var previos = {};
    anterior.people.forEach(function (p) { if (p && p.id) previos[p.id] = p; });
    nuevo.people.forEach(function (p) {
      if (p && p.incomeHistory === undefined && previos[p.id] && previos[p.id].incomeHistory !== undefined) p.incomeHistory = previos[p.id].incomeHistory;
    });
  }
}

function validarEstado_(st) {
  if (st.people && !Array.isArray(st.people)) throw new Error('people debe ser una lista.');
  if (st.expenses && typeof st.expenses !== 'object') throw new Error('expenses debe ser un objeto por mes.');
  if (st.extraIncome && typeof st.extraIncome !== 'object') throw new Error('extraIncome debe ser un objeto por mes.');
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
  Object.keys(st.expenses || {}).forEach(function (mes) {
    (st.expenses[mes] || []).forEach(function (x) {
      out['gas:' + mes + ':' + x.id] = { entidad: 'Gasto ' + mes, id: x.id, obj: x, json: JSON.stringify(x),
        resumen: (x.description || '') + ' | ' + moneda_(x.amount) + (x.paidBy ? ' | por ' + (personas[x.paidBy] || x.paidBy) : '') };
    });
  });
  Object.keys(st.extraIncome || {}).forEach(function (mes) {
    (st.extraIncome[mes] || []).forEach(function (x) {
      out['ing:' + mes + ':' + x.id] = { entidad: 'Ingreso extra ' + mes, id: x.id, obj: x, json: JSON.stringify(x),
        resumen: (x.description || '') + ' | ' + moneda_(x.amount) + ' | ' + (personas[x.personId] || x.personId || '') };
    });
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
  Obligaciones: ['ID', 'Nombre', 'Categoría', 'Tipo', 'Monto', 'Responsable', 'Estado', 'Momento de pago', 'Capital deuda', 'Tasa', 'Tipo de tasa', 'Plazo (meses)', 'Cuotas pagadas', 'Aplica desde', 'Día de pago'],
  Pagos: ['Mes', 'ID pago', 'Obligación', 'Categoría', 'Estado', 'Fecha', 'Hora', 'Pagado por', 'Monto', 'Notas', 'Comprobante', 'Enlace comprobante'],
  Ahorro: ['ID', 'Meta', 'Destino', 'Valor meta', 'Mes inicio', 'Mes fin', 'Método', 'Activa', 'Total planificado', 'Total real'],
  Gastos: ['Mes', 'ID', 'Fecha', 'Descripción', 'Categoría', 'Pagado por', 'Monto', 'Compartido'],
  IngresosExtra: ['Mes', 'ID', 'Integrante', 'Concepto', 'Monto'],
  Bitacora: ['Fecha y hora', 'Versión', 'Autor', 'Dispositivo', 'Acción', 'Entidad', 'ID', 'Descripción'],
  Usuarios: ['Correo', 'Nombre', 'Estado (activo / bloqueado)', 'Autorizado el'],
  Accesos: ['ID solicitud', 'Correo', 'Nombre', 'Dispositivo', 'Estado (pendiente / aprobado / rechazado / revocado)', 'Tipo', 'Token (huella)', 'Clave de aprobación (huella)', 'Solicitado', 'Resuelto', 'Último uso']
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
      o.type === 'debt' ? num_(dd.paidTerms) : '', o.startMonth || '', o.dueDay || ''];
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

  var gastos = [];
  Object.keys(st.expenses || {}).sort().forEach(function (mes) {
    (st.expenses[mes] || []).forEach(function (x) {
      gastos.push([mes, x.id, x.date || '', x.description || '', x.category || '', personas[x.paidBy] || x.paidBy || '', num_(x.amount), x.shared === false ? 'No' : 'Sí']);
    });
  });
  reemplazarTabla_(ss, 'Gastos', gastos);

  var extras = [];
  Object.keys(st.extraIncome || {}).sort().forEach(function (mes) {
    (st.extraIncome[mes] || []).forEach(function (x) {
      extras.push([mes, x.id, personas[x.personId] || x.personId || '', x.description || '', num_(x.amount)]);
    });
  });
  reemplazarTabla_(ss, 'IngresosExtra', extras);
}

function reemplazarTabla_(ss, nombre, filas) {
  var hoja = ss.getSheetByName(nombre);
  var ancho = ENCABEZADOS[nombre].length;
  if (!hoja) hoja = ss.insertSheet(nombre);
  // Encabezados siempre al día (pestañas nuevas o con columnas agregadas no necesitan reconfigurar)
  if (hoja.getRange(1, ancho).getValue() !== ENCABEZADOS[nombre][ancho - 1]) {
    hoja.getRange(1, 1, 1, ancho).setValues([ENCABEZADOS[nombre]]).setFontWeight('bold').setBackground('#e0e7ff');
    hoja.setFrozenRows(1);
  }
  var ultima = hoja.getLastRow();
  if (ultima > 1) hoja.getRange(2, 1, ultima - 1, ancho).clearContent();
  if (filas.length) hoja.getRange(2, 1, filas.length, ancho).setValues(filas);
}

// -------------------------------------------------------------------------
// 6B. RECORDATORIOS DE PAGO POR CORREO
// -------------------------------------------------------------------------

/**
 * Ejecutar UNA vez desde el editor: programa el envío diario (7 a. m., hora de Bogotá) de recordatorios.
 * Para quitarlo: ejecutar quitarRecordatorioDiario().
 */
function instalarRecordatorioDiario() {
  quitarRecordatorioDiario();
  ScriptApp.newTrigger('enviarRecordatoriosPagos').timeBased().everyDays(1).atHour(7).inTimezone(FAMI.ZONA).create();
  Logger.log('Recordatorio diario programado (7 a. m.). Solo se envía si hay pagos por vencer en 3 días o vencidos.');
}

function quitarRecordatorioDiario() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'enviarRecordatoriosPagos') ScriptApp.deleteTrigger(t);
  });
}

/** Obligaciones con día de pago que vencen en los próximos 3 días (o ya vencieron este mes) y no están pagadas. */
function pagosPorVencer_(st, hoy) {
  var mes = Utilities.formatDate(hoy, FAMI.ZONA, 'yyyy-MM');
  var dia = Number(Utilities.formatDate(hoy, FAMI.ZONA, 'd'));
  var partes = mes.split('-');
  var diasMes = new Date(Number(partes[0]), Number(partes[1]), 0).getDate();
  var mesAnterior = Utilities.formatDate(new Date(Number(partes[0]), Number(partes[1]) - 2, 15), FAMI.ZONA, 'yyyy-MM');
  var lista = [];
  (st.obligations || []).forEach(function (o) {
    var dueDay = Number(o.dueDay);
    if (!dueDay || o.status === 'finished') return;
    var periodo = o.paymentTiming === 'vencido' ? mesAnterior : mes;
    if (o.startMonth && periodo < o.startMonth) return;
    var pagado = ((st.payments && st.payments[periodo]) || []).some(function (p) { return p.obligationId === o.id && p.status === 'paid'; });
    if (pagado) return;
    var faltan = Math.min(dueDay, diasMes) - dia;
    if (faltan <= 3) lista.push({ nombre: o.name, monto: num_(o.amount), faltan: faltan, dia: Math.min(dueDay, diasMes) });
  });
  return lista.sort(function (a, b) { return a.faltan - b.faltan; });
}

/** Envía un correo con los pagos por vencer a los integrantes activos (pestaña Usuarios). Lo ejecuta el disparador diario. */
function enviarRecordatoriosPagos() {
  var props = PropertiesService.getScriptProperties();
  var st = leerEstado_(props);
  if (!st) return;
  var lista = pagosPorVencer_(st, new Date());
  if (!lista.length) return;

  var destinos = [];
  try {
    var hoja = SpreadsheetApp.openById(props.getProperty('SHEET_ID')).getSheetByName('Usuarios');
    var n = hoja.getLastRow();
    if (n > 1) hoja.getRange(2, 1, n - 1, 3).getValues().forEach(function (f) {
      var correo = String(f[0]).trim().toLowerCase();
      var estado = String(f[2]).trim().toLowerCase() || 'activo';
      if (correo && estado === 'activo' && destinos.indexOf(correo) === -1) destinos.push(correo);
    });
  } catch (err) { console.warn('Usuarios: ' + err.message); }
  if (!destinos.length && props.getProperty('OWNER_EMAIL')) destinos.push(props.getProperty('OWNER_EMAIL'));
  if (!destinos.length) return;

  var filas = lista.map(function (x) {
    var cuando = x.faltan < 0 ? 'venció hace ' + (-x.faltan) + ' día(s)' : (x.faltan === 0 ? 'vence HOY' : 'vence en ' + x.faltan + ' día(s) (día ' + x.dia + ')');
    return '<li><strong>' + escHtml_(x.nombre) + '</strong> · ' + moneda_(x.monto) + ' · ' + cuando + '</li>';
  }).join('');
  var vencidos = lista.filter(function (x) { return x.faltan <= 0; }).length;
  var asunto = 'FAMIFINANZAS: ' + lista.length + ' pago(s) por vencer' + (vencidos ? ' (' + vencidos + ' hoy o vencido)' : '');
  enviarCorreo_(destinos.join(','), asunto,
    '<p>Hola. Estos pagos del hogar aún no se han marcado como pagados:</p><ul>' + filas + '</ul>' +
    '<p>Cuando los paguen, márquenlos en la app para que dejen de aparecer.</p>',
    FAMI.URL_APROBAR.replace('aprobar.html', ''), 'Abrir FAMIFINANZAS');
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
