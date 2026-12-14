param(
  [Parameter(Mandatory = $true)][string]$Token,
  [string]$Base = "__BASE__"
)
# Claude Desktop -> claude-proxy: points Desktop's third-party inference ("Claude-3p") at this
# proxy's gateway by writing the applied config profile, keeping a timestamped backup.
# Usage: & ([scriptblock]::Create((irm <origin>/api/install-desktop.ps1))) -Token <cxp_token>
# Quit Claude Desktop first. The config mirrors frontend/src/claudeDesktop.ts.
$ErrorActionPreference = 'Stop'
$Base = $Base.TrimEnd('/')
if ($Base.EndsWith('/v1')) { $Base = $Base.Substring(0, $Base.Length - 3) }  # Desktop appends /v1 itself
$dirs = @((Join-Path $env:LOCALAPPDATA 'Claude-3p\configLibrary'), (Join-Path $env:APPDATA 'Claude-3p\configLibrary'))
$dir = $dirs | Where-Object { Test-Path (Join-Path $_ '_meta.json') } | Select-Object -First 1
if (-not $dir) {
  throw "No _meta.json in $($dirs -join ' or '). Open Claude Desktop once: Help > Troubleshooting > Enable Developer Mode, then Developer > Configure Third-Party Inference. Close the app and run this again."
}
$applied = (Get-Content -Raw (Join-Path $dir '_meta.json') | ConvertFrom-Json).appliedId
if (-not $applied) { throw 'No appliedId in _meta.json. Open Configure Third-Party Inference in Claude Desktop once, then run this again.' }
$hostName = try { ([Uri]$Base).Authority } catch { '' }
if (-not $hostName) { $hostName = 'claude-proxy' }
$cfg = [ordered]@{
  inferenceProvider             = 'gateway'
  inferenceCredentialKind       = 'static'
  inferenceGatewayBaseUrl       = $Base
  inferenceGatewayApiKey        = $Token
  inferenceGatewayAuthScheme    = 'bearer'
  isClaudeCodeForDesktopEnabled = $true
  toolSearchEnabled             = $true
  deploymentDisplayName         = "$hostName Gateway"
  disableEssentialTelemetry     = $true
  disableNonessentialTelemetry  = $true
  disableNonessentialServices   = $true
  modelCatalogEnabled           = $false
  disableAutoUpdates            = $true
  disableFeatureDiscovery       = $true
  dictationEnabled              = $false
  coworkEgressAllowedHosts      = @('*')
}
$file = Join-Path $dir "$applied.json"
if (Test-Path $file) {
  $backup = "$file.bak-$(Get-Date -Format yyyyMMdd-HHmmss)"
  Copy-Item $file $backup
  Write-Host "Backed up $backup"
}
# no BOM: Windows PowerShell's Set-Content -Encoding UTF8 would write one
[IO.File]::WriteAllText($file, ($cfg | ConvertTo-Json -Depth 4), (New-Object Text.UTF8Encoding $false))
Write-Host "Wrote $file - start Claude Desktop."
