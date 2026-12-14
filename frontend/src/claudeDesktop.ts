// Claude Desktop's third-party inference ("Claude-3p") pointed at this proxy: the config it reads,
// where it keeps it per OS, and one paste-able script per platform that writes it. Pure — the
// guide dialog only renders what this returns, so all of it is unit-tested.
import type { Os } from './ui';

export const TOKEN_PLACEHOLDER = '<your-proxy-token>';

/** Desktop appends `/v1/...` itself: the gateway URL must end at `/gateway`, not `/gateway/v1`. */
export function desktopBaseUrl(base: string): string {
  return base.replace(/\/+$/, '').replace(/\/v1$/, '');
}

/** "proxy.example.com Gateway" — the name Desktop shows for the deployment. */
export function desktopDisplayName(base: string): string {
  let host = '';
  try { host = new URL(base).host; } catch { /* relative or blank base */ }
  return `${host || 'claude-proxy'} Gateway`;
}

export function desktopConfig(base: string, token: string) {
  return {
    inferenceProvider: 'gateway',
    inferenceCredentialKind: 'static',
    inferenceGatewayBaseUrl: desktopBaseUrl(base),
    inferenceGatewayApiKey: token,
    inferenceGatewayAuthScheme: 'bearer',
    isClaudeCodeForDesktopEnabled: true,
    toolSearchEnabled: true,
    deploymentDisplayName: desktopDisplayName(base),
    disableEssentialTelemetry: true,
    disableNonessentialTelemetry: true,
    disableNonessentialServices: true,
    modelCatalogEnabled: false,
    disableAutoUpdates: true,
    disableFeatureDiscovery: true,
    dictationEnabled: false,
    coworkEgressAllowedHosts: ['*'],
  };
}

export function desktopConfigJson(base: string, token: string): string {
  return JSON.stringify(desktopConfig(base, token), null, 2) + '\n';
}

/** The config library folder, as a person would type it on that OS. */
export const DESKTOP_CONFIG_DIR: Record<Os, string> = {
  mac: '~/Library/Application Support/Claude-3p/configLibrary/',
  windows: '%LOCALAPPDATA%\\Claude-3p\\configLibrary\\',
  linux: '~/.config/Claude-3p/configLibrary/',
};
export const DESKTOP_CONFIG_DIR_FALLBACK_WINDOWS = '%APPDATA%\\Claude-3p\\configLibrary\\';

const MISSING_META =
  'Claude Desktop has no third-party config library yet. Open Claude Desktop once: ' +
  'Help > Troubleshooting > Enable Developer Mode, then Developer > Configure Third-Party Inference. ' +
  'Close the app and run this again.';

/** POSIX single-quoted literal: the only thing that ends one is a quote, spelled '\''. */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
/** PowerShell single-quoted literal: a quote inside is doubled — typographic ones too, since
    PowerShell ends a single-quoted string on ‘ and ’ as well. */
export function psQuote(s: string): string {
  return `'${s.replace(/['‘’‚‛]/g, (q) => q + q)}'`;
}

// The whole config travels as one quoted literal in an env var, so the token is escaped exactly
// once by the shell's own rules; python only parses and re-writes it. The subshell keeps `exit`
// from closing the terminal the script was pasted into.
function unixScript(dirExpr: string, base: string, token: string): string {
  return [
    '(',
    `CFG=${shQuote(desktopConfigJson(base, token).trimEnd())}`,
    `DIR=${dirExpr}`,
    `command -v python3 >/dev/null 2>&1 || { echo "python3 is required. Install it, or paste the JSON into the config file by hand." >&2; exit 1; }`,
    `if [ ! -f "$DIR/_meta.json" ]; then echo "No $DIR/_meta.json. ${MISSING_META}" >&2; exit 1; fi`,
    `CFG="$CFG" DIR="$DIR" python3 - <<'PY'`,
    'import json, os, shutil, sys, time',
    "d = os.environ['DIR']",
    "with open(os.path.join(d, '_meta.json')) as f:",
    "    applied = json.load(f).get('appliedId')",
    'if not applied:',
    `    sys.exit('No appliedId in _meta.json. ${MISSING_META}')`,
    "path = os.path.join(d, applied + '.json')",
    'if os.path.exists(path):',
    "    backup = path + '.bak-' + time.strftime('%Y%m%d-%H%M%S')",
    '    shutil.copy2(path, backup)',
    "    print('Backed up ' + backup)",
    "with open(path, 'w') as f:",
    "    json.dump(json.loads(os.environ['CFG']), f, indent=2)",
    "print('Wrote ' + path + ' - start Claude Desktop.')",
    'PY',
    ')',
  ].join('\n');
}

function windowsScript(base: string, token: string): string {
  return [
    '& {',
    "  $ErrorActionPreference = 'Stop'",
    `  $cfg = ${psQuote(desktopConfigJson(base, token).trimEnd())}`,
    "  $dirs = @((Join-Path $env:LOCALAPPDATA 'Claude-3p\\configLibrary'), (Join-Path $env:APPDATA 'Claude-3p\\configLibrary'))",
    "  $dir = $dirs | Where-Object { Test-Path (Join-Path $_ '_meta.json') } | Select-Object -First 1",
    `  if (-not $dir) { throw "No _meta.json in $($dirs -join ' or '). ${MISSING_META}" }`,
    "  $applied = (Get-Content -Raw (Join-Path $dir '_meta.json') | ConvertFrom-Json).appliedId",
    `  if (-not $applied) { throw "No appliedId in _meta.json. ${MISSING_META}" }`,
    '  $null = $cfg | ConvertFrom-Json',
    '  $file = Join-Path $dir "$applied.json"',
    '  if (Test-Path $file) {',
    '    $backup = "$file.bak-$(Get-Date -Format yyyyMMdd-HHmmss)"',
    '    Copy-Item $file $backup',
    '    Write-Host "Backed up $backup"',
    '  }',
    // no BOM: Windows PowerShell's Set-Content -Encoding UTF8 would write one
    '  [IO.File]::WriteAllText($file, $cfg, (New-Object Text.UTF8Encoding $false))',
    '  Write-Host "Wrote $file - start Claude Desktop."',
    '}',
  ].join('\n');
}

/** One command that writes the config into the applied profile, backing the old one up first. */
export function desktopScript(os: Os, base: string, token: string): string {
  if (os === 'windows') return windowsScript(base, token);
  if (os === 'mac') return unixScript('"$HOME/Library/Application Support/Claude-3p/configLibrary"', base, token);
  return unixScript('"${XDG_CONFIG_HOME:-$HOME/.config}/Claude-3p/configLibrary"', base, token);
}

/**
 * The one-liner that fetches the server's own installer (`/api/install-desktop.{sh,ps1}`, same
 * config as above) — like the alias installer. The token goes in as an argument, never in a URL.
 */
export function desktopQuick(os: Os, base: string, token: string): string {
  const origin = base.replace(/\/+$/, '').replace(/\/v1$/, '').replace(/\/gateway$/, '');
  return os === 'windows'
    ? `& ([scriptblock]::Create((irm ${origin}/api/install-desktop.ps1))) -Token ${token}`
    : `curl -fsSL ${origin}/api/install-desktop.sh | bash -s -- ${token}`;
}
