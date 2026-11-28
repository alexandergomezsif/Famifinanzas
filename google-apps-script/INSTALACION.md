# Sincronización en la nube con Google Apps Script — Instalación

Tiempo estimado: 10 minutos. Se hace **una sola vez**, con la cuenta de Google donde quedarán los datos.

## Qué se crea en su Google Drive

| Elemento | Contenido |
|---|---|
| Carpeta `FAMIFINANZAS/` | Todo lo de la aplicación |
| `famifinanzas_estado.json` | Estado completo y vigente (fuente de verdad), con número de versión |
| `Comprobantes/AAAA/MM - Mes/` | Un archivo por comprobante (foto o PDF), nombrado `AAAA-MM-DD OBLIGACIÓN $MONTO (Quién pagó)`. Si se corrige la fecha, el monto o quién pagó, el archivo se renombra solo. Para reordenar todo, ejecute `ordenarComprobantes` |
| `Historial/` | Copia del estado en cada guardado (se conservan las últimas 60) para recuperar versiones |
| Hoja `FAMIFINANZAS_DB` | Pestañas de consulta: `Control`, `Integrantes`, `Obligaciones`, `Pagos` (con enlace al comprobante), `Ahorro` y `Bitacora` (quién creó, modificó o eliminó qué y cuándo) |

Las pestañas de la hoja se reescriben en cada guardado: **son de consulta**. Los cambios se hacen en la aplicación; lo que se edite a mano en la hoja se pierde en el siguiente guardado.

## Paso 1. Crear el proyecto de Apps Script

1. Abra <https://script.google.com> con la cuenta que guardará los datos y pulse **Nuevo proyecto**.
2. Cambie el nombre a `FAMIFINANZAS Backend`.
3. Borre el contenido de `Código.gs` y pegue el contenido de `google-apps-script/Code.gs`.
4. En **Configuración del proyecto** (engranaje), active **Mostrar el archivo de manifiesto "appsscript.json"**. Vuelva al editor, abra `appsscript.json` y reemplácelo por el de esta carpeta (fija la zona horaria `America/Bogota`).
5. Guarde (Ctrl + S).

## Paso 2. Configurar (crea carpeta, hoja y clave)

1. En la barra superior seleccione la función `configurarFamifinanzas` y pulse **Ejecutar**.
2. Google pedirá permisos (Drive y Hojas de cálculo). Como el script es suyo y no está verificado por Google, aparecerá "Google no verificó esta app": pulse **Configuración avanzada → Ir a FAMIFINANZAS Backend** y **Permitir**.
3. Abra **Registro de ejecución**. Copie la línea `CLAVE DE ACCESO: ...`. Esa clave **no** está en el código ni en GitHub; guárdela como una contraseña.

Para verla de nuevo: ejecute `mostrarClave`. Para invalidarla (por ejemplo, si perdió un celular): ejecute `cambiarClave` y actualícela en los dispositivos.

## Paso 3. Publicar como aplicación web

1. **Implementar → Nueva implementación → tipo: Aplicación web**.
2. *Ejecutar como*: **Yo**. *Quién tiene acceso*: **Cualquier usuario**.
3. Pulse **Implementar** y copie la **URL de la aplicación web** (termina en `/exec`).

"Cualquier usuario" es necesario para que la aplicación (en GitHub Pages o abierta desde el PC) pueda llamar al servicio sin pantalla de inicio de sesión de Google. La protección es la clave de acceso: sin ella el servicio no entrega ni guarda datos.

**Si modifica `Code.gs` después:** Implementar → Gestionar implementaciones → editar (lápiz) → Versión: *Nueva versión* → Implementar. Así la URL no cambia.

## Paso 4. Conectar cada dispositivo

En FAMIFINANZAS: **Configuración → Sincronización en la Nube (Google Drive)**:

1. Pegue la URL `/exec` y la clave.
2. Escriba quién usa ese dispositivo (aparece en la bitácora).
3. Pulse **Conectar y probar**.

- **Primer dispositivo:** sube todos los datos actuales y los comprobantes existentes a Drive.
- **Dispositivos siguientes:** la app pregunta si usar los datos de la nube (recomendado; antes descarga un respaldo JSON de lo que había) o combinarlos.

El indicador **Nube** de la barra superior muestra: *al día*, *pendiente*, *sincronizando*, *sin conexión* o *error* (al pulsarlo abre la configuración).

## Ingreso de la familia con correo (sin URL ni clave)

La app ya trae integrada la dirección del servicio de la familia. Para entrar:

1. La persona abre el enlace de la app, escribe su nombre y correo y pulsa **Solicitar acceso**.
2. Al administrador (la cuenta de Google dueña del script) le llega un correo con el botón **Revisar y aprobar**. Ese botón abre una página donde se pulsa **Aprobar acceso**. Abrir el enlace no aprueba nada; hace falta pulsar el botón.
3. La pantalla de la persona entra sola y carga los datos de la familia. Lo que tuviera antes ese dispositivo se guarda como respaldo en `Historial/`.
4. Si después borra el caché o usa otro dispositivo con el **mismo correo**, el correo de confirmación le llega **a ella** ("Sí, soy yo"), sin molestar al administrador.

**Quitar el acceso:** en la hoja `FAMIFINANZAS_DB`, pestaña `Usuarios`, cambie el estado a `bloqueado` (o en `Accesos` ponga `revocado` en un dispositivo). El cambio aplica en máximo 5 minutos.

**Después de actualizar `Code.gs`:** ejecute de nuevo `configurarFamifinanzas` (crea las pestañas `Usuarios` y `Accesos` y pide el permiso para enviar correos) y publique una *Nueva versión* en la implementación existente para conservar la misma URL.

## Cómo funciona la sincronización

1. Cada cambio se guarda primero en el dispositivo (funciona sin internet) y a los 1,5 s se sube.
2. Los comprobantes se suben como archivos a Drive; en el estado solo queda su referencia. Esto también libera el almacenamiento del navegador, que antes guardaba las imágenes completas.
3. Cada dispositivo revisa la nube cada 60 s mientras la app está visible, al volver a la pestaña y al recuperar la conexión.
4. **Cambios simultáneos:** el servidor controla versiones. Si dos dispositivos guardan a la vez, se fusionan por registro (integrante, obligación, pago, meta). Si los dos modificaron **el mismo** registro, se conserva el de la nube y la app muestra un aviso con los registros afectados.

## Seguridad y límites

| Tema | Detalle |
|---|---|
| Dónde quedan los datos | En el Drive de la cuenta que instaló el script. Los archivos no se comparten públicamente. |
| Quién puede leer | Quien tenga la URL **y** la clave. No publique la clave en GitHub, chats ni capturas. |
| Clave en los dispositivos | Se guarda en el navegador de cada dispositivo conectado. Quien use ese navegador puede ver los datos. |
| Tamaño de comprobantes | Máximo 8 MB por archivo. Desde 3.12 las fotos se reducen en el dispositivo (máx. 1600 px, JPEG) antes de subirlas: suelen quedar en 200-400 KB. |
| Cuotas de Google | Apps Script tiene cuotas diarias de ejecución para cuentas gratuitas; para un hogar con pocos dispositivos el consumo esperado es bajo, pero los valores exactos deben verificarse en <https://developers.google.com/apps-script/guides/services/quotas>. |
| Comprobantes reemplazados | Si cambia el adjunto de un pago, el archivo anterior permanece en Drive (no se borra automáticamente). |

## Actualizar el backend a la versión 3.12 (una sola vez)

La versión 3.12 de la app agrega gastos variables, ingresos extra, día de pago de las obligaciones y recordatorios por correo. La app funciona sin actualizar el backend, pero para tener todo:

1. Abra el proyecto en <https://script.google.com>, reemplace el contenido de `Código.gs` por el de `google-apps-script/Code.gs` y guarde.
2. **Implementar → Gestionar implementaciones → editar (lápiz) → Versión: Nueva versión → Implementar** (la URL no cambia).
3. Opcional, recordatorios: seleccione la función `instalarRecordatorioDiario` y pulse **Ejecutar**. Google pedirá permiso para "ejecutar cuando usted no esté presente". Desde ese día, a las 7 a. m. (hora de Bogotá) llega un correo a los usuarios activos de la pestaña `Usuarios` **solo si** hay obligaciones con día de pago que vencen en los próximos 3 días o ya vencieron y no están marcadas como pagadas. Para apagarlo: ejecute `quitarRecordatorioDiario`.

Qué cambia en la hoja `FAMIFINANZAS_DB`: pestañas nuevas `Gastos` e `IngresosExtra` (se crean solas en el siguiente guardado) y dos columnas nuevas en `Obligaciones` (`Aplica desde` y `Día de pago`). La bitácora registra también los gastos e ingresos extra.

Protección durante la transición: si un celular sigue con la versión anterior de la app abierta, al guardar omite los datos nuevos. El backend 3.12 los conserva (los trata como "sin cambios") y la app 3.12 hace lo mismo al fusionar, así que no se pierden. Aun así, conviene que cada persona toque **Actualizar a la última versión** (Configuración) o la insignia de versión del encabezado.

## Recuperar una versión anterior

1. En Drive abra `FAMIFINANZAS/Historial/` y descargue el `estado_vNNNNNN_...json` deseado.
2. En la app: **Configuración → Subir Archivo .JSON**. La restauración se sincroniza a la nube como un cambio nuevo.

## Solución de problemas

| Mensaje | Causa probable |
|---|---|
| "Clave de acceso incorrecta" | Clave mal copiada o cambiada con `cambiarClave`. |
| "Respuesta no válida del servidor" | URL que no termina en `/exec`, o implementación con acceso distinto de "Cualquier usuario". |
| "El servidor no está configurado" | No se ejecutó `configurarFamifinanzas`. |
| Cambié `Code.gs` y no hay efecto | Falta publicar *Nueva versión* en la implementación existente. |
