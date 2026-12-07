// /assets/common.js — helpers shared by the member pages (window.HG): DOM building, API calls, and the custom
// controls that replace native dropdowns and checkboxes (dropdown, checkbox, suggestions, multi-item input).
// textContent only (no innerHTML with data). Written without template literals so it can live in String.raw.
export const COMMON_JS = String.raw`
(function () {
  "use strict";
  var HG = (window.HG = {});
  var SVGNS = "http://www.w3.org/2000/svg";

  function el(tag, attrs, kids) {
    var e = document.createElement(tag);
    if (attrs) for (var k in attrs) {
      if (k === "text") e.textContent = attrs[k];
      else if (k === "class") e.className = attrs[k];
      else if (k.indexOf("on") === 0) e.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] !== null && attrs[k] !== undefined && attrs[k] !== false) e.setAttribute(k, attrs[k] === true ? "" : attrs[k]);
    }
    (kids || []).forEach(function (c) { if (c) e.appendChild(typeof c === "string" ? document.createTextNode(c) : c); });
    return e;
  }
  HG.el = el;

  function svg(inner, cls) {
    var s = document.createElementNS(SVGNS, "svg");
    s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("class", "ico" + (cls ? " " + cls : "")); s.setAttribute("aria-hidden", "true");
    s.innerHTML = inner; // fixed icon markup only, never member data
    return s;
  }
  var ICONS = {
    eye: '<path d="M1.5 12S5.5 5 12 5s10.5 7 10.5 7-4 7-10.5 7S1.5 12 1.5 12z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><circle cx="12" cy="12" r="3.2" fill="currentColor"/>',
    eyeoff: '<path d="M1.5 12S5.5 5 12 5s10.5 7 10.5 7-4 7-10.5 7S1.5 12 1.5 12z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><circle cx="12" cy="12" r="3.2" fill="currentColor"/><line x1="3" y1="3" x2="21" y2="21" stroke="#e5484d" stroke-width="2.8" stroke-linecap="round"/>',
    pencil: '<path d="M4 20h4L19 9l-4-4L4 16z M13.5 6.5l4 4" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>',
    floppy: '<path d="M5 3h11l3 3v15H5z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M8 3v6h8V3M8 21v-7h8v7" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>',
    share: '<circle cx="18" cy="5" r="2.6" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="6" cy="12" r="2.6" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="18" cy="19" r="2.6" fill="none" stroke="currentColor" stroke-width="2"/><path d="M8.3 10.8l7.4-4.4M8.3 13.2l7.4 4.4" stroke="currentColor" stroke-width="2"/>',
    plus: '<path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>',
    // The native share symbols: iPhone/iPad/Mac use the box with an up arrow, Android the three connected dots.
    shareios: '<path d="M12 15V3.5M8 7l4-4 4 4M7.5 10H6a1.5 1.5 0 0 0-1.5 1.5v8A1.5 1.5 0 0 0 6 21h12a1.5 1.5 0 0 0 1.5-1.5v-8A1.5 1.5 0 0 0 18 10h-1.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    shareandroid: '<path d="M8.6 10.9l6.8-4M8.6 13.1l6.8 4" stroke="currentColor" stroke-width="2"/><circle cx="18" cy="5.5" r="3" fill="currentColor"/><circle cx="6" cy="12" r="3" fill="currentColor"/><circle cx="18" cy="18.5" r="3" fill="currentColor"/>',
    tri: '<polygon points="12,3 22,21 2,21" fill="none" stroke="#e5303a" stroke-width="2.6" stroke-linejoin="round"/>'
  };
  HG.icon = function (name, cls) { return svg(ICONS[name], cls); };
  HG.isApple = function () { var ua = navigator.userAgent || ""; return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && (navigator.maxTouchPoints || 0) > 1); };
  /** The share symbol of the device: the Apple one on iPhone, iPad and Mac, otherwise the Android one. */
  HG.shareIcon = function (cls) { return svg(ICONS[HG.isApple() ? "shareios" : "shareandroid"], cls); };

  HG.api = function (method, path, body, raw) {
    var opt = { method: method, credentials: "same-origin", headers: {} };
    if (raw) { opt.headers["content-type"] = raw.type; opt.body = raw.data; }
    else if (body !== undefined) { opt.headers["content-type"] = "application/json"; opt.body = JSON.stringify(body); }
    return fetch(path, opt).then(function (r) {
      return r.text().then(function (t) {
        var j = null; try { j = t ? JSON.parse(t) : null; } catch (e) { j = null; }
        return { status: r.status, body: j };
      });
    });
  };
  HG.errText = function (res) {
    if (res.status === 413) return "圖片太大，請換一張小一點的";
    if (res.body && res.body.error) {
      var c = res.body.error.code;
      if (c === "reauth_required") return "為了確認是您本人，請先重新登入。";
      if (c === "rate_limited") {
        var d = res.body.error.details || {}, secs = Number(d.retry_after) || 0;
        // The member number may only be changed 3 times in 24 hours: say so, and when it can be changed again.
        if (d.field_key === "member_number") return "24 小時內最多修改 3 次會員編號" + (secs ? "，約 " + Math.max(1, Math.ceil(secs / 3600)) + " 小時後可再修改" : "") + "。";
        return "修改太頻繁，請稍後再試。";
      }
      if (c === "amway_disabled") return "請先取消勾選「非Amway會員」。";
      return res.body.error.message || "儲存失敗";
    }
    return "發生錯誤，請稍後再試";
  };
  HG.msg = function () { return el("div", { class: "msg" }); };
  HG.say = function (m, ok, text) { m.className = "msg " + (ok ? "ok" : "bad"); m.textContent = text; };

  var toastBox = null, toastTimer = null;
  HG.toast = function (text) {
    if (!toastBox) { toastBox = el("div", { class: "toast", role: "status", "aria-live": "polite", hidden: true }); document.body.appendChild(toastBox); }
    toastBox.textContent = text; toastBox.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { toastBox.hidden = true; }, 1800);
  };

  // One dialog shell for every confirmation: 取消, the Esc key or a tap outside closes it. Returns the function that closes it.
  function dialog(kids, buttons) {
    var back = el("div", { class: "dlg-back" });
    function close() { if (back.parentNode) back.parentNode.removeChild(back); document.removeEventListener("keydown", onKey); }
    function onKey(e) { if (e.key === "Escape") close(); }
    back.addEventListener("click", function (e) { if (e.target === back) close(); });
    document.addEventListener("keydown", onKey);
    back.appendChild(el("div", { class: "dlg", role: "dialog", "aria-modal": "true" }, kids.concat([el("div", { class: "inline" }, [el("button", { type: "button", text: "取消", onclick: close })].concat(buttons))])));
    document.body.appendChild(back);
    return close;
  }

  // 高度危險動作的確認（杜杜龍 2026-11-28，全生態系統規定）：跳出確認視窗，要手動輸入「ok」（不分大小寫）後「確定」鈕才能按。
  HG.confirmDanger = function (message, onOk, okLabel) {
    var input = el("input", { type: "text", placeholder: "ok", autocomplete: "off", autocapitalize: "none", "aria-label": "輸入 ok 確認" });
    var ok = el("button", { type: "button", class: "danger", text: okLabel || "確定", disabled: true }), close;
    input.addEventListener("input", function () { ok.disabled = input.value.trim().toLowerCase() !== "ok"; });
    input.addEventListener("keydown", function (e) { if (e.key === "Enter") e.preventDefault(); });
    ok.addEventListener("click", function () { if (input.value.trim().toLowerCase() !== "ok") return; close(); onOk(); });
    close = dialog([el("p", { class: "dlg-msg", text: message }), el("p", { class: "help", text: "這個動作很危險，請輸入 ok 才能按「確定」。" }), input], [ok]);
    input.focus();
  };

  // 一般確認（不是高度危險的動作）：同一種視窗，不必打字，取代瀏覽器內建的 confirm／prompt；onOk 在使用者按下確定的當下執行
  // （passkey 需要使用者親手點一下才能開始）。
  // opts.input 是字串時多一個輸入框（例如改名），按確定後把輸入的文字交給 onOk；空白不能確定。
  HG.ask = function (message, onOk, opts) {
    opts = opts || {};
    var input = typeof opts.input === "string" ? el("input", { type: "text", maxlength: opts.maxlength || 100, "aria-label": message }) : null, close;
    var ok = el("button", { type: "button", class: opts.danger ? "danger" : "primary", text: opts.ok || "確定" });
    ok.addEventListener("click", function () { var v = input ? input.value.trim() : ""; if (input && !v) return; close(); onOk(v); });
    if (input) { input.value = opts.input; input.addEventListener("keydown", function (e) { if (e.key === "Enter") e.preventDefault(); }); }
    close = dialog([el("p", { class: "dlg-msg", text: message })].concat(opts.note ? [el("p", { class: "help", text: opts.note })] : []).concat(input ? [input] : []), [ok]);
    (input || ok).focus();
  };

  HG.initials = function (name) {
    var t = (name || "").trim(); if (!t) return "H";
    var parts = t.split(/\s+/).filter(Boolean), ch = function (x) { return Array.from(x); };
    if (parts.length >= 2) return (ch(parts[0])[0] + ch(parts[parts.length - 1])[0]).toUpperCase();
    var a = ch(parts[0]); return (a.length >= 2 ? a[0] + a[1] : a[0]).toUpperCase();
  };
  // The name under a link icon sits in a box two lines high: a long name takes a smaller font to fit the box.
  HG.fitLabels = function (root) {
    function run() {
      Array.prototype.forEach.call(root.querySelectorAll(".soc-copy"), function (b) {
        b.style.fontSize = ""; var f = parseFloat(getComputedStyle(b).fontSize) || 11;
        while (b.scrollHeight > b.clientHeight + 1 && f > 6) { f -= 0.5; b.style.fontSize = f + "px"; }
      });
    }
    if (window.requestAnimationFrame) window.requestAnimationFrame(run); else run();
  };

  HG.fitTitles = function (root) {
  // The block title stays on one line: shrink the font until it fits the real width (the lt-N class is only the no-script fallback).
    function run() {
      Array.prototype.forEach.call(root.querySelectorAll(".life-title"), function (h) {
        h.className = "life-title"; h.style.fontSize = "";
        var f = parseFloat(getComputedStyle(h).fontSize) || 17.6;
        while (h.scrollWidth > h.clientWidth + 1 && f > 8) { f -= 0.5; h.style.fontSize = f + "px"; }
      });
    }
    if (window.requestAnimationFrame) window.requestAnimationFrame(run); else run();
    window.addEventListener("resize", run);
  };

  HG.bubble = function (size, url, name) {
    return url ? el("img", { class: "avatar " + size, src: url, alt: name || "" }) : el("span", { class: "avatar " + size, role: "img", "aria-label": name || "", text: HG.initials(name) });
  };

  // A desktop (mouse, keyboard) as opposed to a phone or tablet. On a desktop the Enter key is used to pick Chinese
  // characters in the input method, so no field reacts to Enter there (nothing is submitted or confirmed by it).
  HG.isDesktop = function () { return !!(window.matchMedia && window.matchMedia("(hover: hover) and (pointer: fine)").matches); };

  // Characters that confirm one item of a multi-item field (, ; : - # * / \ ' ， 、 。 spaces and dots; Apps use the same list).
  HG.SEP = /[\s,;:\-#*\/\\'’，、；：。.．]+/;

  // ---- checkbox: a button that looks like a checkbox as big as the text ----
  HG.checkbox = function (label, checked, onchange) {
    var b = el("button", { type: "button", class: "chk", role: "checkbox", "aria-checked": checked ? "true" : "false" }, [el("span", { class: "box" }), el("span", { text: label })]);
    b.addEventListener("click", function () {
      var next = b.getAttribute("aria-checked") !== "true";
      b.setAttribute("aria-checked", next ? "true" : "false");
      if (onchange) onchange(next);
    });
    b.setChecked = function (v) { b.setAttribute("aria-checked", v ? "true" : "false"); };
    return b;
  };

  // ---- dropdown: replaces <select>; options [{value,label}] ----
  HG.dropdown = function (o) {
    var cur = o.value === null || o.value === undefined ? "" : o.value;
    var wrap = el("div", { class: "dd" + (o.block ? " block" : "") });
    var btn = el("button", { type: "button", class: "dd-btn", "aria-haspopup": "listbox", "aria-expanded": "false" });
    var list = el("div", { class: "dd-list", role: "listbox", hidden: true });
    var search = o.searchable ? el("input", { type: "search", class: "dd-search", placeholder: "搜尋", "aria-label": "搜尋" }) : null;
    function labelOf(v) { var f = o.options.filter(function (x) { return x.value === v; })[0]; return f ? f.label : null; }
    function show() { btn.textContent = labelOf(cur) || o.placeholder || "（未選擇）"; }
    function fill(filter) {
      Array.prototype.slice.call(list.querySelectorAll("button")).forEach(function (b) { b.remove(); });
      var q = (filter || "").toLowerCase();
      o.options.forEach(function (opt) {
        if (q && opt.label.toLowerCase().indexOf(q) < 0 && String(opt.value).toLowerCase().indexOf(q) < 0) return;
        list.appendChild(el("button", { type: "button", role: "option", "aria-selected": opt.value === cur ? "true" : "false", text: opt.label, onclick: function () { pick(opt.value); } }));
      });
    }
    function onDoc(e) { if (!wrap.contains(e.target)) close(); }
    function open() { fill(""); if (search) search.value = ""; list.hidden = false; btn.setAttribute("aria-expanded", "true"); document.addEventListener("mousedown", onDoc); document.addEventListener("touchstart", onDoc); if (search) search.focus(); }
    function close() { list.hidden = true; btn.setAttribute("aria-expanded", "false"); document.removeEventListener("mousedown", onDoc); document.removeEventListener("touchstart", onDoc); }
    function pick(v) { cur = v; show(); close(); if (o.onchange) o.onchange(v); }
    btn.addEventListener("click", function () { if (list.hidden) open(); else close(); });
    wrap.addEventListener("keydown", function (e) {
      if (e.key === "Escape") { close(); btn.focus(); return; }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      var items = Array.prototype.slice.call(list.querySelectorAll("button")); if (!items.length) return;
      e.preventDefault();
      var i = items.indexOf(document.activeElement); i = e.key === "ArrowDown" ? Math.min(i + 1, items.length - 1) : Math.max(i - 1, 0); items[i].focus();
    });
    if (search) { list.appendChild(search); search.addEventListener("input", function () { fill(search.value); }); }
    wrap.appendChild(btn); wrap.appendChild(list); show();
    return { el: wrap, get: function () { return cur; }, set: function (v) { cur = v; show(); } };
  };

  // ---- suggestions under a text input; fetcher(q) -> Promise<string[]> (any typed character matches) ----
  HG.suggestBox = function (input, fetcher, onpick, opts) {
    opts = opts || {};
    var box = el("div", { class: "sg" }), list = el("div", { class: "sg-list", role: "listbox", hidden: true }), timer = null, idx = -1, seq = 0;
    function hide() { list.hidden = true; idx = -1; }
    function render(items) {
      list.textContent = "";
      if (!items.length) { hide(); return; }
      items.forEach(function (t) { list.appendChild(el("button", { type: "button", role: "option", text: t, onmousedown: function (e) { e.preventDefault(); }, onclick: function () { choose(t); } })); });
      list.hidden = false; idx = -1;
    }
    function choose(t) { hide(); if (onpick) onpick(t); else { input.value = t; input.focus(); } }
    function run() {
      var q = input.value.trim(); var my = ++seq;
      if (!q && !opts.openOnFocus) { hide(); return; }
      Promise.resolve(fetcher(q)).then(function (items) { if (my === seq) render(items || []); }, hide);
    }
    input.addEventListener("input", function () { clearTimeout(timer); timer = setTimeout(run, 150); });
    // The regional center list opens with the whole list as soon as the field is touched.
    if (opts.openOnFocus) { input.addEventListener("focus", run); input.addEventListener("click", run); }
    input.addEventListener("blur", function () { setTimeout(hide, 150); });
    input.addEventListener("keydown", function (e) {
      var items = Array.prototype.slice.call(list.querySelectorAll("button"));
      if (list.hidden || !items.length) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault(); idx = e.key === "ArrowDown" ? Math.min(idx + 1, items.length - 1) : Math.max(idx - 1, 0);
        items.forEach(function (b, i) { b.className = i === idx ? "cur" : ""; });
      } else if (e.key === "Enter") {
        // Desktop: Enter belongs to the input method and does nothing. Phones: Enter picks the highlighted suggestion.
        e.preventDefault();
        if (!HG.isDesktop() && !e.isComposing && idx >= 0) choose(items[idx].textContent);
      } else if (e.key === "Tab" && idx >= 0) { e.preventDefault(); choose(items[idx].textContent); }
      else if (e.key === "Escape") hide();
    });
    box.appendChild(input); box.appendChild(list);
    return box;
  };

  // ---- multi-item input (occupation, company, interests): chips; separators or Enter confirm one item ----
  HG.tags = function (o) {
    var items = (o.value || []).slice(), chips = el("span", { class: "chips-in" }), input = el("input", { type: "text", placeholder: o.placeholder || (HG.isDesktop() ? "輸入後用逗號、頓號或空格確認" : "輸入後按 Enter 或逗號確認"), "aria-label": o.label || "項目", maxlength: o.itemMax || 50 });
    var tg = el("div", { class: "tg" });
    function paint() {
      chips.textContent = "";
      items.forEach(function (t, i) {
        chips.appendChild(el("span", { class: "chip" }, [el("span", { text: t }), el("button", { type: "button", "aria-label": "移除 " + t, text: "×", onclick: function () { items.splice(i, 1); paint(); } })]));
      });
    }
    function add(t) {
      t = t.trim(); if (!t) return;
      var dupe = items.some(function (x) { return x.toLowerCase() === t.toLowerCase(); });
      if (!dupe && items.length < (o.max || 20)) items.push(t);
      paint();
    }
    function flush() { HG.SEP.test(input.value) ? input.value.split(HG.SEP).forEach(add) : add(input.value); input.value = ""; }
    var composing = false;
    function split() {
      if (composing || !HG.SEP.test(input.value)) return;
      var parts = input.value.split(HG.SEP), last = parts.pop(); parts.forEach(add); input.value = last;
    }
    input.addEventListener("compositionstart", function () { composing = true; });
    input.addEventListener("compositionend", function () { composing = false; split(); });
    input.addEventListener("input", split);
    input.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        // Desktop: nothing happens (the key picks characters in the input method). Phones: Enter confirms the item.
        e.preventDefault();
        if (!HG.isDesktop() && !e.isComposing) flush();
      } else if (e.key === "Backspace" && !input.value && items.length) { items.pop(); paint(); }
    });
    input.addEventListener("blur", function () { setTimeout(function () { if (input.value.trim()) flush(); }, 160); });
    paint();
    var field = input;
    if (o.fetcher) field = HG.suggestBox(input, function (q) { var last = q.split(HG.SEP).pop(); return last ? o.fetcher(last) : []; }, function (t) { input.value = ""; add(t); input.focus(); });
    tg.appendChild(chips); tg.appendChild(field);
    return { el: tg, get: function () { if (input.value.trim()) flush(); return items.slice(); } };
  };
})();
`;
