import { describe, expect, it } from 'vitest';
import {
  DESKTOP_CONFIG_DIR, desktopBaseUrl, desktopConfig, desktopConfigJson, desktopDisplayName, desktopQuick, desktopScript, psQuote, shQuote,
} from '../src/claudeDesktop';

const BASE = 'https://proxy.example.com/gateway';

describe('Claude Desktop config', () => {
  it('has the gateway shape with the token and a base URL that stops at /gateway', () => {
    const c = desktopConfig(BASE, 'cxp_abc');
    expect(c).toMatchObject({
      inferenceProvider: 'gateway', inferenceCredentialKind: 'static',
      inferenceGatewayBaseUrl: BASE, inferenceGatewayApiKey: 'cxp_abc', inferenceGatewayAuthScheme: 'bearer',
      isClaudeCodeForDesktopEnabled: true, toolSearchEnabled: true,
      deploymentDisplayName: 'proxy.example.com Gateway',
      disableAutoUpdates: true, dictationEnabled: false, modelCatalogEnabled: false,
      coworkEgressAllowedHosts: ['*'],
    });
    expect(JSON.parse(desktopConfigJson(BASE, 'cxp_abc'))).toEqual(c);
  });

  it('never ends the base URL in /v1', () => {
    expect(desktopBaseUrl(BASE + '/v1')).toBe(BASE);
    expect(desktopBaseUrl(BASE + '/v1/')).toBe(BASE);
    expect(desktopBaseUrl(BASE + '/')).toBe(BASE);
    expect(desktopConfig(BASE + '/v1', 't').inferenceGatewayBaseUrl).toBe(BASE);
    expect(desktopDisplayName('not a url')).toBe('claude-proxy Gateway');
  });

  it('knows each platform\'s config library', () => {
    expect(DESKTOP_CONFIG_DIR.mac).toBe('~/Library/Application Support/Claude-3p/configLibrary/');
    expect(DESKTOP_CONFIG_DIR.windows).toBe('%LOCALAPPDATA%\\Claude-3p\\configLibrary\\');
    expect(DESKTOP_CONFIG_DIR.linux).toBe('~/.config/Claude-3p/configLibrary/');
    expect(desktopScript('mac', BASE, 't')).toContain('"$HOME/Library/Application Support/Claude-3p/configLibrary"');
    expect(desktopScript('linux', BASE, 't')).toContain('${XDG_CONFIG_HOME:-$HOME/.config}/Claude-3p/configLibrary');
    const ps = desktopScript('windows', BASE, 't');
    expect(ps).toContain("Join-Path $env:LOCALAPPDATA 'Claude-3p\\configLibrary'");
    expect(ps).toContain("Join-Path $env:APPDATA 'Claude-3p\\configLibrary'");
  });

  it('reads appliedId, backs up, and refuses to invent a missing _meta.json', () => {
    for (const os of ['mac', 'linux'] as const) {
      const s = desktopScript(os, BASE, 't');
      expect(s).toMatch(/if \[ ! -f "\$DIR\/_meta\.json" \]; then echo .*Enable Developer Mode.*exit 1; fi/);
      expect(s).toContain("get('appliedId')");
      expect(s).toContain(".bak-");
      expect(s).toContain('python3');
      // pasted into a live shell: `exit` must only leave the subshell
      expect(s.startsWith('(\n')).toBe(true);
      expect(s.endsWith('\n)')).toBe(true);
    }
    const ps = desktopScript('windows', BASE, 't');
    expect(ps).toMatch(/if \(-not \$dir\) \{ throw "No _meta\.json.*Enable Developer Mode/);
    expect(ps).toContain('ConvertFrom-Json).appliedId');
    expect(ps).toContain('Copy-Item $file $backup');
  });

  it('quotes a token with a quote in it for each shell', () => {
    expect(shQuote("a'b")).toBe(`'a'\\''b'`);
    expect(psQuote("a'b")).toBe(`'a''b'`);
    expect(psQuote('a’b')).toBe(`'a’’b'`);
    expect(desktopScript('mac', BASE, "x'y")).toContain(`"inferenceGatewayApiKey": "x'\\''y"`);
    expect(desktopScript('windows', BASE, "x'y")).toContain(`"inferenceGatewayApiKey": "x''y"`);
  });
});

describe('Claude Desktop quick install', () => {
  it('fetches the server installer from the origin with the token as an argument', () => {
    expect(desktopQuick('mac', BASE, 'cxp_abc'))
      .toBe('curl -fsSL https://proxy.example.com/api/install-desktop.sh | bash -s -- cxp_abc');
    expect(desktopQuick('linux', BASE + '/v1/', 'cxp_abc'))
      .toBe('curl -fsSL https://proxy.example.com/api/install-desktop.sh | bash -s -- cxp_abc');
    expect(desktopQuick('windows', BASE, 'cxp_abc'))
      .toBe('& ([scriptblock]::Create((irm https://proxy.example.com/api/install-desktop.ps1))) -Token cxp_abc');
  });
});
