# 💰 FAMIFINANZAS - Gestión Financiera Familiar
> **Familia Gómez Rico**  
> *Desarrollado por Alex Gómez Avendaño*

Una aplicación web moderna, intuitiva, **que funciona sin conexión** y con **sincronización opcional en Google Drive**, diseñada para la administración mensual del presupuesto, control de aportes proporcionales entre integrantes, seguimiento de pagos con comprobantes y asesoría financiera inteligente basada en reglas económicas estándar (50/30/20, DTI y tasas de ahorro).

---

## 📁 Estructura del Proyecto

```text
Famifinanzas/
│
├── index.html               # Estructura principal y maquetación de vistas
├── css/style.css            # Estilos UI, modo oscuro/claro e impresión (@media print)
├── js/
│   ├── engines.js           # Motores de cálculo puros: amortización, ahorro, meses, liquidación, CSV
│   ├── app.js               # Lógica de la aplicación (pantallas, formularios, asesor, gráficos)
│   └── cloud-sync.js        # Sincronización con Google Drive (fusión por registro entre dispositivos)
├── google-apps-script/
│   ├── Code.gs              # Backend: estado versionado, comprobantes, hoja de consulta, bitácora y recordatorios
│   ├── appsscript.json      # Manifiesto (zona horaria America/Bogota)
│   └── INSTALACION.md       # Instalación y actualización del backend
├── pruebas.html             # Pruebas automáticas (solo en localhost)
├── pruebas-etapas.js        # Pruebas por etapa que carga pruebas.html
├── publicar_version.ps1     # Cambia el número de versión en todos los archivos a la vez
├── sw.js / manifest.json    # App instalable y funcionamiento sin conexión
├── version.json             # Versión publicada (la app avisa cuando hay una más nueva)
├── abrir_aplicacion.bat     # Lanzador para Windows
└── README.md
```

---

## ✨ Características Principales

1. **🔒 Funciona sin conexión + nube opcional:**
   - Sin configurar la nube, todos los datos residen en el navegador local (`LocalStorage`).
   - Con la nube configurada (ver `google-apps-script/INSTALACION.md`), cada cambio —integrantes, obligaciones, pagos, metas de ahorro y comprobantes— se sube automáticamente a Google Drive, con historial de versiones y bitácora en Google Sheets. Varios dispositivos comparten los mismos datos.
   - Se removieron opciones peligrosas de reseteo para garantizar la persistencia de datos.

2. **💾 Botón de Respaldo JSON Siempre Visible:**
   - Ubicado en la barra superior derecha (`Guardar JSON`), disponible permanentemente desde cualquier pestaña o módulo para descargar copias de seguridad inmediatas en 1 solo clic.

3. **👥 Aportes Proporcionales de Integrantes:**
   - Cálculo automático del porcentaje de participación económica de cada integrante sobre los gastos compartidos según sus ingresos mensuales.

4. **📑 Control de Obligaciones y Pagos Mensuales:**
   - Categorización en Gastos Habituales, Deudas y Ahorros.
   - Registro de estado de pago (*Pagado / Pendiente*), fecha, hora, pagador y adjuntos de comprobantes (fotos o PDFs).

5. **🧠 Asesor Financiero Inteligente:**
   - Evaluación en tiempo real de la **Regla 50/30/20** (Necesidades, Estilo de Vida, Ahorro/Deudas).
   - Cálculo de la relación **Deuda / Ingreso (DTI)** y **Tasa de Ahorro**.
   - Detección de puntos críticos, fortalezas y plan de acción paso a paso.

6. **🖨️ Generación de Informe Imprimible (PDF):**
   - En el módulo de Estadísticas, genere reportes ejecutivos listos para imprimir o guardar como PDF en hoja limpia.

7. **🧾 Gastos variables e ingresos extra (3.12):**
   - En *Pagos* se registran los gastos del día a día (mercado extra, droguería, salidas) con quién pagó y si es del hogar o personal.
   - En *Personas* se registran ingresos extra del mes (primas, bonos, ventas) sin cambiar el sueldo base ni el % de participación.
   - Los cambios de sueldo se guardan con el mes desde el que rigen: los meses anteriores no se reescriben.

8. **⚖️ ¿Quién le debe a quién? (3.12):**
   - Compara lo que cada integrante pagó ("Pagado por") con lo que le correspondía según su % de ingresos y dice quién le transfiere cuánto a quién.

9. **⏰ Día de pago y recordatorios (3.12):**
   - Cada obligación puede tener día de pago: el panel ordena por vencimiento, muestra "vence en N días / vence hoy / vencido" y un aviso arriba.
   - Con el backend 3.12 y `instalarRecordatorioDiario`, llega un correo diario solo cuando hay pagos por vencer.

10. **📊 Resumen anual y exportación a Excel (3.12):**
    - En *Estadísticas*: tabla por mes (ingresos, presupuesto, pagado, gastos variables, ahorro real, balance) y botón **Exportar a Excel (CSV)** con todos los movimientos del año.

11. **🎯 Metas de ahorro vinculadas (3.12):**
    - Una obligación de tipo ahorro puede vincularse a una meta: al marcar el pago, el monto se registra solo como ahorro real del mes.

---

## 🚀 Cómo Ejecutar la Aplicación

1. Haga doble clic en el archivo `abrir_aplicacion.bat` o abra directamente `index.html` en cualquier navegador web moderno (Google Chrome, Edge, Firefox, etc.).
2. Para guardar una copia de seguridad en cualquier momento, presione el botón verde **"Guardar"** en la barra superior (sin nube descarga el respaldo JSON).

## 🧪 Pruebas automáticas

```powershell
python -m http.server 8765
```

Luego abra <http://localhost:8765/pruebas.html>. Cargan la app con datos de prueba en un marco oculto y verifican cálculos, pagos, sincronización y pantallas (no tocan la nube). Por seguridad no se ejecutan en el sitio publicado.

## 🚢 Publicar una versión nueva

```powershell
.\publicar_version.ps1 3.12.1
```

Actualiza el número en `version.json`, `sw.js` e `index.html`. Después: correr las pruebas, hacer commit y subir a GitHub. Los dispositivos verán el aviso "Actualizar a la última versión".
