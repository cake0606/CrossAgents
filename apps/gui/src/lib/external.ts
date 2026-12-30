type Open = (url: string) => Promise<unknown>;

// WKWebView/WebView2 need not create a new window for a target=_blank link.
// Hand the original URL to the shell, not a URL relative to tauri.localhost.
export function interceptExternal(event: MouseEvent, open: (url: string) => void) {
  if (event.defaultPrevented || event.button !== (event.type === "auxclick" ? 1 : 0)) return;
  const anchor = event.target instanceof Element ? event.target.closest("a[target='_blank'][href]") : null;
  if (!anchor || anchor.hasAttribute("download")) return;
  const href = anchor.getAttribute("href")!.trim();
  if (!href || href.startsWith("#")) return;
  event.preventDefault();
  open(href);
}

export async function launchExternal(url: string, open?: Open) {
  if (!/^https?:\/\//i.test(url)) throw new Error("只支持在浏览器中打开 HTTP 或 HTTPS 链接。");
  const parsed = new URL(url);
  if (parsed.username || parsed.password) throw new Error("无法打开含登录凭据的链接。");
  if (open) await open(url);
  else window.open(url, "_blank", "noopener,noreferrer");
}

export function openExternal(url: string) {
  void launchExternal(url, window.crossagents?.browser?.openExternal).catch(error => {
    window.dispatchEvent(new CustomEvent("crossagents:link-error", { detail: { url, error: error instanceof Error ? error.message : String(error) } }));
  });
}
