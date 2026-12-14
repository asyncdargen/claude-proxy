#!/usr/bin/env bash
# Claude Desktop → claude-proxy: points Desktop's third-party inference ("Claude-3p") at this
# proxy's gateway by writing the applied config profile, keeping a timestamped backup.
# Usage: curl -fsSL <origin>/api/install-desktop.sh | bash -s -- <cxp_token> [base_url]
# Quit Claude Desktop first. Needs python3. The config mirrors frontend/src/claudeDesktop.ts.
set -eu
TOKEN="${1:-}"
BASE="${2:-__BASE__}"
if [ -z "$TOKEN" ]; then
  echo "Usage: curl -fsSL .../api/install-desktop.sh | bash -s -- <cxp_token>" >&2
  exit 1
fi
case "$(uname -s)" in
  Darwin) DIR="$HOME/Library/Application Support/Claude-3p/configLibrary" ;;
  *) DIR="${XDG_CONFIG_HOME:-$HOME/.config}/Claude-3p/configLibrary" ;;
esac
command -v python3 >/dev/null 2>&1 || { echo "python3 is required. Install it, or use the JSON from the Proxy Tokens page." >&2; exit 1; }
if [ ! -f "$DIR/_meta.json" ]; then
  echo "No $DIR/_meta.json — Claude Desktop has no third-party config library yet." >&2
  echo "Open Claude Desktop once: Help > Troubleshooting > Enable Developer Mode, then Developer > Configure Third-Party Inference. Close the app and run this again." >&2
  exit 1
fi
TOKEN="$TOKEN" BASE="$BASE" DIR="$DIR" python3 - <<'PY'
import json, os, shutil, sys, time
from urllib.parse import urlparse
d = os.environ['DIR']
base = os.environ['BASE'].rstrip('/')
if base.endswith('/v1'):
    base = base[:-3]  # Desktop appends /v1 itself
with open(os.path.join(d, '_meta.json')) as f:
    applied = json.load(f).get('appliedId')
if not applied:
    sys.exit('No appliedId in _meta.json. Open Configure Third-Party Inference in Claude Desktop once, then run this again.')
cfg = {
    'inferenceProvider': 'gateway',
    'inferenceCredentialKind': 'static',
    'inferenceGatewayBaseUrl': base,
    'inferenceGatewayApiKey': os.environ['TOKEN'],
    'inferenceGatewayAuthScheme': 'bearer',
    'isClaudeCodeForDesktopEnabled': True,
    'toolSearchEnabled': True,
    'deploymentDisplayName': (urlparse(base).netloc or 'claude-proxy') + ' Gateway',
    'disableEssentialTelemetry': True,
    'disableNonessentialTelemetry': True,
    'disableNonessentialServices': True,
    'modelCatalogEnabled': False,
    'disableAutoUpdates': True,
    'disableFeatureDiscovery': True,
    'dictationEnabled': False,
    'coworkEgressAllowedHosts': ['*'],
}
path = os.path.join(d, applied + '.json')
if os.path.exists(path):
    backup = path + '.bak-' + time.strftime('%Y%m%d-%H%M%S')
    shutil.copy2(path, backup)
    print('Backed up ' + backup)
with open(path, 'w') as f:
    json.dump(cfg, f, indent=2)
print('Wrote ' + path + ' - start Claude Desktop.')
PY
