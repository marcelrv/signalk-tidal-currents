/**
 * Joins the server's data directory with a dataset file path (relative to it,
 * always `/`-separated). Uses the server's own separator: a Windows data dir
 * (backslashes, no forward slashes) gets a `\`-joined path, so what the user
 * copies pastes straight into that machine's file manager or shell.
 */
export function joinServerPath(dir: string, rel: string): string {
  const windows = dir.includes('\\') && !dir.includes('/');
  const sep = windows ? '\\' : '/';
  const base = dir.replace(/[\\/]+$/, '');
  const tail = rel.replace(/^[\\/]+/, '');
  return `${base}${sep}${windows ? tail.replace(/\//g, '\\') : tail}`;
}

/**
 * Copies text to the clipboard. `navigator.clipboard` only exists in a secure
 * context, and a Signal K server is usually reached over plain HTTP on a LAN
 * address, so fall back to the legacy `execCommand('copy')` on a hidden
 * textarea. Resolves to whether the copy succeeded.
 */
export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to the legacy path
    }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '0';
  ta.style.left = '0';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}
