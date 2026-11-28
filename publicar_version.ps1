# =========================================================================
# FAMIFINANZAS - Cambiar la versión en TODOS los archivos de una vez
# Uso (PowerShell, en la carpeta del proyecto):
#     .\publicar_version.ps1 3.12.1
# Actualiza: version.json, sw.js (nombre de la caché), index.html (?v= de los
# archivos, FAMI_VERSION, insignia y texto de "Versión instalada").
# Después: revisar pruebas.html, hacer commit y subir a GitHub.
# =========================================================================
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^\d+\.\d+\.\d+$')]
    [string]$Version
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$utf8 = New-Object System.Text.UTF8Encoding($false)

function Read-Texto($rel) { [System.IO.File]::ReadAllText((Join-Path $root $rel), $utf8) }
function Write-Texto($rel, $txt) { [System.IO.File]::WriteAllText((Join-Path $root $rel), $txt, $utf8) }

$actual = ((Read-Texto 'version.json') | ConvertFrom-Json).version
if (-not $actual) { throw 'No se pudo leer la version actual de version.json' }
if ($actual -eq $Version) { Write-Host "La version ya es $Version. Nada que cambiar."; exit 0 }
$viejo = [regex]::Escape($actual)

Write-Texto 'version.json' ('{ "version": "' + $Version + '" }' + "`n")

$sw = Read-Texto 'sw.js'
$sw = $sw -replace "famifinanzas-v$viejo", "famifinanzas-v$Version"
Write-Texto 'sw.js' $sw

$html = Read-Texto 'index.html'
$html = $html -replace "\?v=$viejo", "?v=$Version"
$html = $html -replace "FAMI_VERSION = '$viejo'", "FAMI_VERSION = '$Version'"
$html = $html -replace ">v$viejo<", ">v$Version<"
$html = $html -replace "instalada: $viejo", "instalada: $Version"
Write-Texto 'index.html' $html

$restos = (Select-String -Path (Join-Path $root 'index.html'), (Join-Path $root 'sw.js') -Pattern $actual -SimpleMatch)
if ($restos) {
    Write-Warning "Quedaron referencias a $actual :"
    $restos | ForEach-Object { Write-Warning ("  " + $_.Filename + ":" + $_.LineNumber + "  " + $_.Line.Trim()) }
} else {
    Write-Host "Version cambiada de $actual a $Version en version.json, sw.js e index.html."
}
