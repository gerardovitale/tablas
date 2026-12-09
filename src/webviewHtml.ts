import * as crypto from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';

/** `registerCustomEditorProvider` options every table viewer uses. */
export const CUSTOM_EDITOR_OPTIONS = {
  supportsMultipleEditorsPerDocument: false,
  webviewOptions: { retainContextWhenHidden: true },
};

/**
 * Prepares a viewer panel's webview: scripts on, local resources limited to `media/`, and the
 * shared HTML shell with a fresh CSP nonce.
 */
export function initWebview(webview: vscode.Webview, extensionPath: string, title: string): void {
  webview.options = {
    enableScripts: true,
    localResourceRoots: [vscode.Uri.file(path.join(extensionPath, 'media'))],
  };
  const nonce = crypto.randomBytes(16).toString('hex');
  webview.html = buildWebviewHtml(webview, extensionPath, nonce, title);
}

/** HTML shell shared by every table-viewer webview; `title` is the only per-format bit. */
export function buildWebviewHtml(
  webview: vscode.Webview,
  extensionPath: string,
  nonce: string,
  title: string
): string {
  const scriptUri = webview.asWebviewUri(
    vscode.Uri.file(path.join(extensionPath, 'media', 'webview.js'))
  );
  const styleUri = webview.asWebviewUri(
    vscode.Uri.file(path.join(extensionPath, 'media', 'styles.css'))
  );
  const csp = webview.cspSource;
  // VS Code's display language: the page's `lang`, which the Accounting format reads for its
  // separators. Only a plain language tag goes into the markup.
  const lang = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/.test(vscode.env.language) ? vscode.env.language : 'en';

  return /* html */ `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none';
             img-src ${csp} data:;
             style-src ${csp};
             script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${styleUri}">
  <title>${title}</title>
</head>
<body>
  <div id="app">
    <p class="message">Loading…</p>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}
