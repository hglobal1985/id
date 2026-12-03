import { sitePage } from "./layout";

// Minimal server-rendered pages for sign-in. Member-facing text uses only the H-Global1985 brand
// and never names the partner system. Full UI comes in a later PR.

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] as string);
}

export const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' https: data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

export function messagePage(title: string, message: string, link?: { href: string; label: string }): string {
  // 現行設計（與會員中心首頁同一套外觀；杜杜龍 2026-12-03：不再使用舊的深紫色訊息頁）。
  return sitePage({
    title,
    nav: { signedIn: false },
    body: `<section class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${link ? `<p><a class="button primary" href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a></p>` : ""}</section>`,
  });
}
