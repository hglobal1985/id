// /assets/me.js — the member's edit page (/my/edit). Built from the field definition APIs (no hard-coded fields,
// labels or options beyond the education rows). textContent only; member input never becomes HTML.
// Every field has a public/hidden switch and is always in editing state (no edit button); nothing is saved until the floating 儲存 button is pressed. The birthday draws its life number chart at once (a preview, not saved).
// Written without template literals so it can live in String.raw. Needs /assets/common.js (window.HG).
export const ME_JS = String.raw`
(function () {
  "use strict";
  var HG = window.HG, el = HG.el, api = HG.api, errText = HG.errText, say = HG.say;
  var root = document.getElementById("app");
  var S = {}, UI = { master: false, doctor: false };

  function msg() { return HG.msg(); }
  function card(title, kids, titleClass) { return el("section", { class: "card" }, [title ? el("h2", { text: title, class: titleClass || "" }) : null].concat(kids)); }
  function fold(title, kids) { return el("details", { class: "card fold" }, [el("summary", { text: title })].concat(kids)); }

  function load() {
    return Promise.all([
      api("GET", "/v1/profile/field-definitions"), api("GET", "/v1/me/profile"),
      api("GET", "/v1/amway/field-definitions"), api("GET", "/v1/me/amway"),
      api("GET", "/v1/me/spouse"), api("GET", "/v1/me/sessions"), api("GET", "/v1/me/social-links"), api("GET", "/v1/social/platforms"), api("GET", "/v1/me/search-indexing"),
      api("GET", "/v1/vocab/suggestions?pool=education_system&q="), api("GET", "/v1/vocab/suggestions?pool=education_center&q=")
    ]).then(function (r) {
      if (r[1].status === 401) { location.href = "/login?return_to=%2Fmy%2Fedit"; return; }
      S = { defs: r[0].body, profile: r[1].body, adefs: r[2].body, amway: r[3].body, spouse: r[4].body, devices: (r[5].body && r[5].body.sessions) || [], social: (r[6].body && r[6].body.links) || [], platforms: (r[7].body && r[7].body.platforms) || [], indexing: !!(r[8].body && r[8].body.allowed) };
      S.terms = { education_system: (r[9].body && r[9].body.suggestions) || [], education_center: (r[10].body && r[10].body.suggestions) || [] };
      S.def = {}; S.defs.fields.forEach(function (d) { S.def[d.key] = d; });
      render();
    });
  }

  // ---- shared bits ----
  function shownName() { var f = S.profile.fields.display_name; return (f && f.value) || ""; }
  function numbers() { return S.profile.fields.member_number.value || []; }
  function isAmway() { return !!S.amway.enabled; }
  // 安麗新朋友（杜杜龍 2026-12-14）：勾了以後只顯示、只要求少數欄位；四個欄位的「無」改成「不知道」。清單與用字都讀欄位定義（adefs.newcomer）。
  var UNKNOWN = "不知道";
  function isNewcomer() { var f = S.amway.fields.amway_newcomer; return isAmway() && !!f && f.value === true; }
  function newcomerKeys() { return (S.adefs.newcomer && S.adefs.newcomer.fields) || []; }
  function unknownKeys() { return (S.adefs.newcomer && S.adefs.newcomer.unknown_fields) || []; }
  function publicPath() { var u = S.profile.fields.member_number.public_url; try { return u ? new URL(u).pathname : "/"; } catch (e) { return "/"; } }
  function ownPage() { var u = S.profile.fields.member_number.public_url; try { return u ? "/my" + new URL(u).pathname : "/my"; } catch (e) { return "/my"; } }

  // Public / hidden switch for one or more visibility keys; saves at once.
  function eyeButton(keys, current) {
    var vis = current, b = el("button", { type: "button", class: "eye" });
    function paint() {
      b.textContent = ""; b.className = "eye " + (vis === "public" ? "pub" : "priv");
      b.appendChild(HG.icon(vis === "public" ? "eye" : "eyeoff")); b.appendChild(document.createTextNode(vis === "public" ? "公開" : "隱藏"));
      b.title = vis === "public" ? "目前公開，按一下改為隱藏（隱藏＝不在公開頁顯示，寰宇生態系內的服務仍可能使用）" : "目前隱藏（不在公開頁顯示，寰宇生態系內的服務仍可能使用），按一下改為公開";
    }
    b.addEventListener("click", function () {
      var next = vis === "public" ? "private" : "public", f = {};
      keys.forEach(function (k) { f[k] = next; });
      api("PUT", "/v1/me/profile/visibility", { fields: f }).then(function (r) {
        if (r.status !== 200) { HG.toast(errText(r)); return; }
        vis = next; paint(); HG.toast(next === "public" ? "已改為公開" : "已改為隱藏");
      });
    });
    paint();
    return b;
  }

  // One row: label, public/hidden switch and the editor, always open. A change only marks the row 「尚未儲存」; the floating 儲存
  // button saves every changed row (in page order, so the training system and center are in before the rank) and then goes back.
  // cfg: label, help, note, keys, vis, forced (always public), editor() -> {node, get(), typing?, watch?}, stored (the saved value, when
  // the editor starts with something else, e.g. the pre-filled e-mail), valid(val) -> bool, invalidText, save(val) -> Promise<res>,
  // after(val, res), onChange(val) (live reaction, nothing is saved), status() -> node under the editor, noEdit + display() (read-only), below()
  var ROWS = [];
  function liveRows() {
    ROWS = ROWS.filter(function (r) { return document.body.contains(r); });
    return ROWS.slice().sort(function (a, b) { return a.compareDocumentPosition(b) & 4 ? -1 : 1; });
  }
  function anyUnsaved() { return liveRows().some(function (r) { return r.touched && r.isDirty(); }); }
  function makeRow(cfg) {
    var row = el("div", { class: "row" }), valueBox = el("div"), m = msg(), tools = el("div", { class: "row-tools" });
    var saved = el("span", { class: "saved", "aria-live": "polite" }), statusBox = el("div"), ed = null, last = "", timer = null, fade = null;
    function key(v) { return JSON.stringify(v); }
    // The tag beside the title: 「必填」 while a required field is empty; 「審核通過」 while the value is the one a reviewer approved
    // (same look); nothing otherwise.
    var tag = el("span", { class: "req", hidden: true });
    // cfg.required is true/false or a function (evaluated now: the 「必填」 tag follows what is chosen on the page).
    function reqNow() { return typeof cfg.required === "function" ? !!cfg.required() : !!cfg.required; }
    function paintTag() {
      var v = ed ? ed.get() : null, empty = v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length), text = "";
      if (reqNow() && empty) text = "必填";
      else if (!empty && cfg.approvedFn && cfg.approvedFn(v)) text = "審核通過";
      tag.textContent = text; tag.hidden = !text;
    }
    function paintStatus() { statusBox.textContent = ""; if (cfg.status) { var n = cfg.status(); if (n) statusBox.appendChild(n); } paintTag(); }
    function mark(text, cls) { saved.textContent = text; saved.className = "saved" + (cls ? " " + cls : ""); clearTimeout(fade); if (cls === "ok") fade = setTimeout(function () { saved.textContent = ""; }, 2500); }
    function dirty() { return !!ed && key(ed.get()) !== last; }
    function isEmpty(v) { return v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length); }
    function touch() {
      clearTimeout(timer);
      timer = setTimeout(function () {
        row.touched = true;
        var v = ed.get();
        if (!isEmpty(v)) row.classList.remove("row-missing");
        paintTag();
        if (key(v) !== last) { mark("尚未儲存", "warn"); m.textContent = ""; } else if (saved.className.indexOf("warn") >= 0) mark("", "");
        if (cfg.onChange) cfg.onChange(v);
      }, 250);
    }
    // Saves this row when it changed. Resolves {ok, stay}: stay = something on the page needs a look before leaving.
    function commit() {
      clearTimeout(timer);
      if (!ed) return Promise.resolve({ ok: true });
      var v = ed.get();
      if (key(v) === last) return Promise.resolve({ ok: true });
      if (cfg.valid && !cfg.valid(v)) { say(m, false, cfg.invalidText || "內容還不完整"); return Promise.resolve({ ok: false }); }
      mark("儲存中…", ""); m.textContent = "";
      return Promise.resolve(cfg.save(v)).then(function (res) {
        if (res && res.status === 200) { last = key(v); mark("已儲存", "ok"); if (cfg.after) cfg.after(v, res); paintStatus(); return { ok: true, stay: !!res.stay }; }
        mark("尚未儲存", "warn"); say(m, false, res ? errText(res) : "儲存失敗"); return { ok: false };
      });
    }
    row.appendChild(el("div", { class: "row-head" }, [el("label", { text: cfg.label }), tag, saved, tools]));
    if (cfg.note) row.appendChild(el("div", {}, [el("span", { class: "note", text: cfg.note })]));
    if (cfg.help) row.appendChild(el("div", { class: "help", text: cfg.help }));
    if (cfg.forced) tools.appendChild(lockedPill());
    else if (cfg.keys) tools.appendChild(eyeButton(cfg.keys, cfg.vis));
    row.appendChild(valueBox);
    if (cfg.noEdit) valueBox.appendChild(cfg.display());
    else {
      ed = cfg.editor(); valueBox.appendChild(ed.node); last = key(cfg.stored !== undefined ? cfg.stored : ed.get());
      var watch = ed.watch === undefined ? valueBox : ed.watch;
      if (watch && window.MutationObserver) new MutationObserver(touch).observe(watch, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-checked", "disabled"] });
      if (ed.typing !== false) valueBox.addEventListener("input", touch);
      // Typing in a required box takes its orange mark away at once (rows with chips are checked when they change).
      if (ed.watch === undefined) valueBox.addEventListener("input", function () { if (row.classList.contains("row-missing") && !isEmpty(ed.get())) row.classList.remove("row-missing"); });
      valueBox.addEventListener("change", touch);
      valueBox.addEventListener("click", function (e) { if (e.target.closest && e.target.closest(".sg-list, .dd-list")) touch(); });
      valueBox.addEventListener("focusout", function () { setTimeout(touch, 180); });
      ROWS.push(row);
    }
    row.appendChild(statusBox); row.appendChild(m);
    if (cfg.below) row.appendChild(cfg.below());
    paintStatus();
    row.commit = commit; row.isDirty = dirty; row.refreshStatus = paintStatus; row.touched = false; row.ed = ed; row.value = function () { return ed ? ed.get() : null; };
    row.isRequired = function () { return !!ed && reqNow(); }; row.touch = touch; row.isEmpty = function () { return !!ed && isEmpty(ed.get()); };
    return row;
  }
  // The floating 儲存 button: saves every changed row, one after another, then returns to the member's own page.
  function saveAll(btn) {
    // Required fields first: if one is empty nothing is saved; the page jumps to the first empty one and marks every empty one.
    var missing = liveRows().filter(function (r) { return r.isRequired() && r.isEmpty(); });
    liveRows().forEach(function (r) { r.classList.remove("row-missing"); });
    if (missing.length) {
      missing.forEach(function (r) { r.classList.add("row-missing"); });
      var first = missing[0], box = first.querySelector("input, textarea, .dd-btn, button.chk");
      first.scrollIntoView({ block: "center", behavior: "smooth" });
      if (box && box.focus) setTimeout(function () { box.focus({ preventScroll: true }); }, 400);
      HG.toast("請先填寫必填欄位：" + missing.map(function (r) { return r.querySelector("label").textContent; }).join("、"));
      return;
    }
    var failed = null, stay = false;
    liveRows().forEach(function (r) { r.skip = false; });
    btn.disabled = true; btn.textContent = "儲存中…";
    function next() {
      var r = liveRows().filter(function (x) { return !x.skip && x.isDirty(); })[0];
      if (!r) return Promise.resolve();
      return r.commit().then(function (res) { if (!res.ok) { r.skip = true; failed = failed || r; } if (res.stay) stay = true; return next(); });
    }
    next().then(function () {
      btn.disabled = false; btn.textContent = "儲存";
      if (failed) { HG.toast("有欄位沒有儲存成功，請看欄位下方的原因"); failed.scrollIntoView({ block: "center", behavior: "smooth" }); return; }
      HG.toast("已儲存");
      if (!stay) setTimeout(function () { location.href = ownPage(); }, 700);
    });
  }
  window.addEventListener("beforeunload", function (e) { if (anyUnsaved()) { e.preventDefault(); e.returnValue = ""; } });

  function pid(e) { return e.number.indexOf(e.country) === 0 ? e.number : e.country + e.number; }
  // Fields that are always public look like the others (rounded box, eye, 公開) but have no switch.
  function lockedPill() { var b = el("span", { class: "eye pub locked", title: "這個欄位一律公開" }); b.appendChild(HG.icon("eye")); b.appendChild(document.createTextNode("公開")); return b; }
  function valueText(t) { return el("p", { class: "value" + (t ? "" : " empty"), text: t || "（未設定）" }); }
  function chipList(list) {
    if (!list || !list.length) return valueText("");
    return el("div", { class: "chips" }, list.map(function (t) { return el("span", { class: "chip", text: t }); }));
  }
  // couple = the field definition's couple_mode (上手白金、上手鑽石 force；會後會小組 optional；ADR 0054).
  function suggestFetcher(pool, couple) {
    return function (q) { return api("GET", "/v1/vocab/suggestions?pool=" + encodeURIComponent(pool) + "&q=" + encodeURIComponent(q) + (couple ? "&couple=" + couple : "")).then(function (r) { return (r.body && r.body.suggestions) || []; }); };
  }
  function countryFetcher(def) {
    return function (q) {
      var chars = Array.from(q.toLowerCase()).filter(function (c) { return c.trim(); });
      var scored = def.options.map(function (o) {
        var hay = (o.label + " " + o.value).toLowerCase(), s = 0, seen = {};
        chars.forEach(function (c) { if (!seen[c] && hay.indexOf(c) >= 0) { s++; seen[c] = 1; } });
        return { o: o, s: s };
      }).filter(function (x) { return x.s > 0; });
      scored.sort(function (a, b) { return b.s - a.s; });
      return scored.slice(0, 8).map(function (x) { return x.o.label; });
    };
  }

  // ---- profile field rows ----
  // A date as three separate drop-downs, year / month / day (no calendar); the month shows the number and the English short name.
  // Used by every date field (birthday, 加入日期). get() gives YYYY-MM-DD, null when nothing is chosen, or a partial value the server refuses.
  function dateParts(value) {
    var MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    function pad(n) { return n < 10 ? "0" + n : String(n); }
    var p = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || "") || [];
    var ys = [{ value: "", label: "年" }], ms = [{ value: "", label: "月" }], ds = [{ value: "", label: "日" }], i;
    for (i = new Date().getFullYear(); i >= 1900; i--) ys.push({ value: String(i), label: String(i) });
    MON.forEach(function (n, k) { ms.push({ value: pad(k + 1), label: (k + 1) + " " + n }); });
    for (i = 1; i <= 31; i++) ds.push({ value: pad(i), label: String(i) });
    var yy = HG.dropdown({ options: ys, value: p[1] || "", searchable: true, placeholder: "年" });
    var mm = HG.dropdown({ options: ms, value: p[2] || "", placeholder: "月" });
    var dd = HG.dropdown({ options: ds, value: p[3] || "", placeholder: "日" });
    return { node: el("div", { class: "dateparts" }, [yy.el, mm.el, dd.el]), get: function () {
      var a = yy.get(), b = mm.get(), c = dd.get();
      return !a && !b && !c ? null : (a || "") + "-" + (b || "") + "-" + (c || "");
    } };
  }
  function profileField(def) {
    var st = S.profile.fields[def.key] || { value: null, visibility: def.visibility.default };
    function display() {
      var v = S.profile.fields[def.key].value;
      if (def.type === "tags") return chipList(v);
      if (def.type === "select" && def.options) { var f = def.options.filter(function (o) { return o.value === v; })[0]; return valueText(f ? f.label : v); }
      if (def.type === "url" && v) return el("p", { class: "value" }, [el("a", { href: v, target: "_blank", rel: "noopener noreferrer", text: v })]);
      return valueText(v);
    }
    function editor() {
      var v = S.profile.fields[def.key].value, input, node;
      if (def.type === "tags") {
        var t = HG.tags({ value: v || [], max: def.max_items, itemMax: def.item_max_length, label: def.label, fetcher: def.suggest ? suggestFetcher(def.suggest) : null });
        // Only the chips are watched and typing does not save: leaving the box (or a separator) turns the text into a chip first.
        return { node: t.el, typing: false, watch: t.el.querySelector(".chips-in"), get: function () { var a = t.get(); return a.length ? a : null; } };
      }
      if (def.type === "select" && !def.ui) {
        // A long list (行業類別) can be searched; a saved value that is no longer on the list still shows.
        var opts = (def.options || []).slice();
        if (v && !opts.some(function (o) { return o.value === v; })) opts.push({ value: v, label: v });
        var dd = HG.dropdown({ options: [{ value: "", label: "（未選擇）" }].concat(opts), value: v || "", block: true, searchable: opts.length > 12 });
        return { node: dd.el, get: function () { return dd.get() || null; } };
      }
      if (def.type === "textarea") { input = el("textarea", { maxlength: def.max_length, "aria-label": def.label }); input.value = v || ""; return { node: input, get: function () { return input.value.trim() || null; } }; }
      if (def.type === "date") return dateParts(v);
      if (def.key === "motto") {
        // Two lines high; Enter does not start a new line (a motto is one line of text that wraps).
        input = el("textarea", { rows: "2", class: "motto-box", maxlength: def.max_length, "aria-label": def.label }); input.value = v || "";
        input.addEventListener("keydown", function (e) { if (e.key === "Enter") e.preventDefault(); });
        input.addEventListener("input", function () { if (/[\r\n]/.test(input.value)) input.value = input.value.replace(/[\r\n]+/g, " "); });
        var dice0 = el("button", { type: "button", class: "small", text: "🎲 隨機提案", onclick: function () {
          api("GET", "/v1/profile/suggestions/motto?current=" + encodeURIComponent(input.value)).then(function (r) { if (r.status === 200) { input.value = r.body.motto; input.focus(); input.dispatchEvent(new Event("input", { bubbles: true })); } });
        } });
        return { node: el("div", {}, [input, el("div", { class: "actions" }, [dice0])]), get: function () { return input.value.trim() || null; } };
      }
      var kind = { url: "url", email: "email", phone: "tel" }[def.type] || "text";
      input = el("input", { type: kind, maxlength: def.max_length, "aria-label": def.label });
      if (def.ui === "autocomplete") { var cur = (def.options.filter(function (o) { return o.value === v; })[0] || {}).label; input.value = cur || ""; node = HG.suggestBox(input, countryFetcher(def)); }
      else {
        // The contact e-mail starts with the member's own Google e-mail (it is saved with 儲存, the member can change it).
        input.value = v || (def.key === "contact_email" && S.profile.info ? S.profile.info.google_email || "" : "");
        node = def.suggest ? HG.suggestBox(input, suggestFetcher(def.suggest)) : input;
      }
      var kids = [node];
      if (def.key === "motto") {
        var dice = el("button", { type: "button", class: "small", text: "🎲 隨機提案", onclick: function () {
          api("GET", "/v1/profile/suggestions/motto?current=" + encodeURIComponent(input.value)).then(function (r) { if (r.status === 200) { input.value = r.body.motto; input.focus(); } });
        } });
        kids.push(el("div", { class: "actions" }, [dice]));
      }
      return { node: el("div", {}, kids), typing: !(def.suggest || def.ui), get: function () { return input.value.trim() || null; } };
    }
    function save(val) {
      return api("PUT", "/v1/me/profile/fields/" + encodeURIComponent(def.key), { value: val }).then(function (r) {
        if (r.status === 200) S.profile.fields[def.key].value = r.body.value;
        return r;
      });
    }
    // The date is saved as soon as year, month and day are all chosen (or all cleared); then the chart is drawn again at once.
    function valid(val) { return def.type !== "date" || val === null || /^\d{4}-\d{2}-\d{2}$/.test(val); }
    function after() {
      if (def.key === "birthday") refreshBirthday();
      else if (def.key === "display_name") { swap("avatar"); retitleLife(); }
    }
    function onChange(val) { if (def.key === "birthday") previewBirthday(val); }
    return makeRow({ label: def.label, required: !!def.required, help: def.help, keys: [def.key], vis: st.visibility, forced: def.visibility.configurable === false, display: display, editor: editor, stored: def.key === "contact_email" ? S.profile.fields[def.key].value : undefined, save: save, valid: valid, invalidText: "請把年、月、日都選好", after: after, onChange: onChange });
  }

  // ---- education: one line per level (school + department) ----
  var LEVELS = [
    { key: "university", label: "大學", school: "university", dept: "university_dept" },
    { key: "master", label: "碩士", school: "grad_school", dept: "grad_dept", after: "university" },
    { key: "doctor", label: "博士", school: "phd_school", dept: "phd_dept", after: "master" }
  ];
  function levelHas(l) { var f = S.profile.fields; return !!(f[l.school].value || f[l.dept].value); }
  function levelShown(l) { return l.key === "university" || levelHas(l) || UI[l.key]; }
  function eduRow(l) {
    var f = S.profile.fields, sd = S.def[l.school], dd = S.def[l.dept];
    var vis = f[l.school].visibility === "public" && f[l.dept].visibility === "public" ? "public" : "private";
    function display() {
      var s = f[l.school].value, d = f[l.dept].value;
      return valueText([s, d].filter(Boolean).join("\u3000"));
    }
    function editor() {
      var si = el("input", { type: "text", maxlength: sd.max_length, placeholder: "校名", "aria-label": l.label + "校名" });
      var di = el("input", { type: "text", maxlength: dd.max_length, placeholder: "系名", "aria-label": l.label + "系名" });
      si.value = f[l.school].value || ""; di.value = f[l.dept].value || "";
      var node = el("div", { class: "edu-line" }, [HG.suggestBox(si, suggestFetcher(sd.suggest)), el("div", { class: "gap" }), HG.suggestBox(di, suggestFetcher(dd.suggest))]);
      return { node: node, typing: false, get: function () { return { school: si.value.trim() || null, dept: di.value.trim() || null }; } };
    }
    function save(v) {
      return api("PUT", "/v1/me/profile/fields/" + l.school, { value: v.school }).then(function (r1) {
        if (r1.status !== 200) return r1;
        f[l.school].value = r1.body.value;
        return api("PUT", "/v1/me/profile/fields/" + l.dept, { value: v.dept }).then(function (r2) { if (r2.status === 200) f[l.dept].value = r2.body.value; return r2; });
      });
    }
    return makeRow({ label: l.label, keys: [l.school, l.dept], vis: vis, display: display, editor: editor, save: save });
  }
  function educationCard() {
    var kids = [];
    LEVELS.forEach(function (l, i) {
      if (levelShown(l)) kids.push(eduRow(l));
      var next = LEVELS[i + 1];
      if (next && levelShown(l) && !levelShown(next)) {
        kids.push(el("div", { class: "actions" }, [el("button", { type: "button", class: "small", onclick: function () { UI[next.key] = true; render(); } }, [HG.icon("plus"), document.createTextNode("新增" + next.label + "學歷")])]));
      }
    });
    return card("學歷", kids);
  }

  // ---- social links: icons under the name; the + adds one (LINE, IG, Facebook ... or a custom one) ----
  function smallImage(file, size, limit, done) {
    var img = new Image(), url = URL.createObjectURL(file);
    img.onload = function () {
      var side = Math.min(img.naturalWidth, img.naturalHeight), c = document.createElement("canvas"); c.width = size; c.height = size;
      c.getContext("2d").drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, size, size);
      URL.revokeObjectURL(url);
      var tries = [["image/png", undefined], ["image/webp", 0.8], ["image/jpeg", 0.7]];
      (function next(i) { c.toBlob(function (b) { if (b && (b.size <= limit || i === tries.length - 1)) done(b); else next(i + 1); }, tries[i][0], tries[i][1]); })(0);
    };
    img.onerror = function () { URL.revokeObjectURL(url); done(null); };
    img.src = url;
  }
  function socialBlock() {
    var box = el("div"), links = S.social, panel = null, draft = null;
    var total = links.length + 1, dense = total > 10;
    var row = el("div", { class: "socials" + (dense ? " dense" : "") });
    var plusTile = null;
    // Live preview: while the add form is open, the new link shows in its real place (before the + button) as it is typed.
    function setDraft(d) {
      if (!d) { if (draft) { draft.remove(); draft = null; } row.className = "socials" + (links.length + 1 > 10 ? " dense" : ""); return; }
      row.className = "socials" + (links.length + 2 > 10 ? " dense" : "");
      var tile = el("div", { class: "soc draft" }, [
        d.icon ? el("span", { class: "soc-link" }, [el("img", { class: "soc-ico", src: d.icon, alt: "" })]) : el("span", { class: "soc-link" }, [el("span", { class: "soc-ico soc-blank" })]),
        el("span", { class: "soc-tag soc-draft-name", text: d.name })]);
      if (draft) draft.replaceWith(tile); else row.insertBefore(tile, plusTile);
      draft = tile; HG.fitLabels(tile);
    }
    links.forEach(function (l) {
      var name = l.label || l.platform_name || "連結";
      // In edit mode the name under the icon opens this link for editing (copying is on the public page).
      var copy = el("button", { type: "button", class: "soc-copy", title: "點一下編輯這個連結", text: name, onclick: function () {
        if (panel) { panel.remove(); panel = null; setDraft(null); }
        panel = editPanel(l, function () { panel = null; }); box.appendChild(panel); panel.scrollIntoView({ block: "nearest" });
      } });
      row.appendChild(el("div", { class: "soc" }, [
        el("a", { class: "soc-link", href: l.url, target: "_blank", rel: "noopener noreferrer nofollow", title: name }, [el("img", { class: "soc-ico", src: l.icon_url, alt: name })]), copy,
        el("button", { type: "button", class: "soc-x", "aria-label": "移除 " + name, text: "×", onclick: function () {
          HG.ask("移除「" + name + "」？", function () {
            api("DELETE", "/v1/me/social-links/" + encodeURIComponent(l.id)).then(function (r) { if (r.status === 200) refreshSocial(); else HG.toast(errText(r)); });
          }, { ok: "移除", danger: true });
        } })]));
    });
    plusTile = el("div", { class: "soc" }, [el("button", { type: "button", class: "soc-plus", "aria-label": "新增連結", onclick: function () { if (panel) { panel.remove(); panel = null; setDraft(null); } else { panel = addPanel(function () { panel = null; setDraft(null); }, setDraft); box.appendChild(panel); } } }, [HG.icon("plus")]), el("span", { class: "soc-tag", text: "新增連結" })]);
    row.appendChild(plusTile);
    box.appendChild(row);
    HG.fitLabels(row);
    return box;
  }
  // Edit one link: the address and the shown name (the platform stays; remove and add again to change it).
  function editPanel(l, onClose) {
    var m = msg();
    var url = el("input", { type: "url", value: l.url, "aria-label": "網址" });
    var label = el("input", { type: "text", maxlength: 30, value: l.label || "", placeholder: "顯示名稱（不填就顯示：" + (l.platform_name || "平台名稱") + "）", "aria-label": "名稱" });
    var panel = el("div", { class: "soc-panel" }, [
      el("label", { text: "編輯連結：" + (l.platform_name || "") }), url, el("div", { class: "gap" }), label, el("div", { class: "actions" }, [
        el("button", { type: "button", class: "btn-save", text: "儲存", onclick: function () {
          api("PUT", "/v1/me/social-links/" + encodeURIComponent(l.id), { url: url.value.trim(), label: label.value.trim() }).then(function (r) {
            if (r.status !== 200) { say(m, false, errText(r)); return; }
            refreshSocial();
          });
        } }),
        el("button", { type: "button", text: "取消", onclick: function () { panel.remove(); onClose(); } }), m])
    ]);
    return panel;
  }
  function addPanel(onClose, onDraft) {
    var m = msg(), key = S.platforms.length ? S.platforms[0].key : "", iconBlob = null, ownIcon = null;
    var dd = HG.dropdown({ options: S.platforms.map(function (p) { return { value: p.key, label: p.name }; }), value: key, block: true, searchable: true, onchange: function (v) { key = v; paintCustom(); sync(); } });
    var url = el("input", { type: "url", placeholder: "貼上你的個人頁網址（https://…）", "aria-label": "網址" });
    var label = el("input", { type: "text", maxlength: 30, placeholder: "顯示名稱（選填，例如：健管、XS系列；不填就顯示平台名稱）", "aria-label": "名稱" });
    var file = el("input", { type: "file", accept: "image/*", hidden: true, "aria-label": "選擇圖示" });
    var preview = el("img", { class: "soc-preview", alt: "", hidden: true });
    var custom = el("div");
    function platform() { return S.platforms.filter(function (p) { return p.key === key; })[0] || null; }
    function sync() {
      var p = platform();
      var name = label.value.trim() || (p ? p.name : "") || "連結";
      onDraft({ icon: (isCustom() && ownIcon) || (p ? p.icon_url : ""), name: name });
    }
    label.addEventListener("input", sync);
    function isCustom() { return S.platforms.filter(function (p) { return p.key === key; }).map(function (p) { return p.custom; })[0] === true; }
    function paintCustom() {
      custom.textContent = "";
      if (!isCustom()) { iconBlob = null; ownIcon = null; return; }
      custom.appendChild(el("div", { class: "gap" }));
      custom.appendChild(el("div", { class: "inline" }, [el("button", { type: "button", class: "small", text: "上傳圖示（選填）", onclick: function () { file.click(); } }), preview, file]));
    }
    file.addEventListener("change", function () {
      var f = file.files && file.files[0]; if (!f) return;
      smallImage(f, 64, 16 * 1024, function (b) { if (!b) { say(m, false, "這個檔案無法讀取"); return; } iconBlob = b;
        // A data: address (the page's CSP allows images from data:, not from blob:).
        var reader = new FileReader(); reader.onload = function () { preview.src = reader.result; preview.hidden = false; ownIcon = reader.result; sync(); }; reader.readAsDataURL(b);
      });
    });
    paintCustom();
    sync();
    var panel = el("div", { class: "soc-panel" }, [
      el("label", { text: "選擇平台" }), dd.el, el("div", { class: "gap" }), url, el("div", { class: "gap" }), label, custom, el("div", { class: "actions" }, [
        el("button", { type: "button", class: "primary", text: "新增", onclick: function () {
          var body = { platform_key: key, url: url.value.trim() }; if (label.value.trim()) body.label = label.value.trim();
          api("POST", "/v1/me/social-links", body).then(function (r) {
            if (r.status !== 200) { say(m, false, errText(r)); return; }
            if (iconBlob && isCustom()) api("PUT", "/v1/me/social-links/" + encodeURIComponent(r.body.id) + "/icon", undefined, { type: iconBlob.type, data: iconBlob }).then(function () { refreshSocial(); });
            else refreshSocial();
          });
        } }),
        el("button", { type: "button", text: "取消", onclick: function () { panel.remove(); onClose(); } }), m])
    ]);
    return panel;
  }
  function refreshSocial() { return api("GET", "/v1/me/social-links").then(function (r) { if (r.status === 200) { S.social = r.body.links; swap("avatar"); } }); }

  // ---- avatar ----
  // After a picture is chosen the member frames it: drag to move, slide (or wheel) to zoom; the circle is what is kept.
  function cropDialog(file, done) {
    var V = 300, img = new Image(), url = URL.createObjectURL(file);
    img.onerror = function () { URL.revokeObjectURL(url); done(null, "這個檔案瀏覽器無法讀取（例如 HEIC 格式），請改選 JPEG、PNG 或 WebP 圖片"); };
    img.onload = function () {
      var w = img.naturalWidth, h = img.naturalHeight, base = V / Math.min(w, h), zoom = 1, cx = w / 2, cy = h / 2;
      var cv = el("canvas", { class: "crop-cv", width: V, height: V }), ctx = cv.getContext("2d");
      var range = el("input", { type: "range", class: "crop-zoom", min: "1", max: "4", step: "0.01", value: "1", "aria-label": "縮放" });
      function scale() { return base * zoom; }
      function clamp() { var half = V / scale() / 2; cx = Math.min(Math.max(cx, half), w - half); cy = Math.min(Math.max(cy, half), h - half); }
      function paint(c, size) { var sw = V / scale(); c.drawImage(img, cx - sw / 2, cy - sw / 2, sw, sw, 0, 0, size, size); }
      function draw() {
        clamp(); ctx.clearRect(0, 0, V, V); paint(ctx, V);
        ctx.save(); ctx.fillStyle = "rgba(0,0,0,.5)"; ctx.beginPath(); ctx.rect(0, 0, V, V); ctx.arc(V / 2, V / 2, V / 2 - 3, 0, Math.PI * 2, true); ctx.fill("evenodd"); ctx.restore();
        ctx.strokeStyle = "#fff"; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(V / 2, V / 2, V / 2 - 3, 0, Math.PI * 2); ctx.stroke();
      }
      var drag = null;
      cv.addEventListener("pointerdown", function (e) { drag = { x: e.clientX, y: e.clientY }; cv.setPointerCapture(e.pointerId); });
      cv.addEventListener("pointermove", function (e) {
        if (!drag) return; var r = cv.getBoundingClientRect(), f = V / r.width;
        cx -= (e.clientX - drag.x) * f / scale(); cy -= (e.clientY - drag.y) * f / scale(); drag = { x: e.clientX, y: e.clientY }; draw();
      });
      function end() { drag = null; }
      cv.addEventListener("pointerup", end); cv.addEventListener("pointercancel", end);
      cv.addEventListener("wheel", function (e) { e.preventDefault(); zoom = Math.min(4, Math.max(1, zoom - e.deltaY / 400)); range.value = String(zoom); draw(); }, { passive: false });
      range.addEventListener("input", function () { zoom = Number(range.value); draw(); });
      function close(blob, err) { URL.revokeObjectURL(url); back.remove(); done(blob, err); }
      var ok = el("button", { type: "button", class: "primary", text: "使用這張", onclick: function () {
        var out = document.createElement("canvas"); out.width = 256; out.height = 256; paint(out.getContext("2d"), 256);
        var q = 0.88; (function attempt() { out.toBlob(function (b) { if (b && b.size > 120 * 1024 && q > 0.4) { q -= 0.12; attempt(); } else close(b, b ? null : "圖片處理失敗，請換一張"); }, "image/jpeg", q); })();
      } });
      var back = el("div", { class: "crop-back", role: "dialog", "aria-modal": "true" }, [el("div", { class: "crop-box" }, [
        el("h2", { text: "調整頭像" }), cv, range, el("p", { class: "help", text: "拖曳移動位置，滑桿縮放；圓圈內是會顯示的範圍。" }),
        el("div", { class: "actions" }, [ok, el("button", { type: "button", text: "取消", onclick: function () { close(null, null); } })])
      ])]);
      document.body.appendChild(back); draw();
    };
    img.src = url;
  }
  function avatarBlock() {
    var p = S.profile, m = msg(), file = el("input", { type: "file", accept: "image/*", hidden: true, "aria-label": "選擇圖片" });
    function act(method, path) { return function () { api(method, path).then(function (r) { if (r.status === 200) load(); else say(m, false, errText(r)); }); }; }
    file.addEventListener("change", function () {
      var f = file.files && file.files[0]; file.value = ""; if (!f) return;
      cropDialog(f, function (blob, err) {
        if (!blob) { if (err) say(m, false, err); return; }
        say(m, true, "上傳中…");
        api("POST", "/v1/me/profile/avatar", undefined, { type: "image/jpeg", data: blob }).then(function (r) { if (r.status === 200) load(); else say(m, false, errText(r)); });
      });
    });
    // 會員編號新規則（杜杜龍 2026-12-15）：只有本人輸入過的編號才顯示；系統自動編號任何畫面都不顯示。
    var nums = numbers(), first = nums[0] && S.profile.fields.member_number.customized ? pid(nums[0]) : "";
    var KIND = { system: "系統", center: "中心", rank: "獎銜" };
    var badges = (p.badges || []).length ? el("span", { class: "badges" }, p.badges.map(function (b) { return el("span", { class: "rank k-" + b.kind + " rk" + b.size, title: KIND[b.kind] + "：" + b.text, text: b.text }); })) : null;
    // The name always stays on one line: a long name takes a smaller font step.
    var units = 0; Array.from(shownName() || "我的帳號").forEach(function (ch) { units += /[\u2e80-\u9fff\uac00-\ud7af\uff00-\uffef\u3000-\u303f]/.test(ch) ? 1 : 0.55; });
    var nm = units <= 6 ? 0 : units <= 8 ? 1 : units <= 10 ? 2 : 3;
    return el("section", { class: "card" }, [
      el("div", { class: "hero" }, [HG.bubble("lg", p.avatar.url, shownName()), el("div", { class: "hero-main" }, [el("div", { class: "nameline" }, [el("h1", { class: "nm nm-" + nm, text: shownName() || "我的帳號" }), badges]), first ? el("div", { class: "sub" }, [el("span", { class: "help", text: "會員編號" }), el("span", { class: "help", text: first })]) : null])]),
      // The three picture buttons sit in one full-width row under the picture.
      el("div", { class: "avbtns" }, [
        el("button", { type: "button", text: "上傳圖片", onclick: function () { file.click(); } }),
        el("button", { type: "button", text: "Google頭像", onclick: act("POST", "/v1/me/profile/avatar/google") }),
        el("button", { type: "button", text: "移除頭像", disabled: !p.avatar.url, onclick: act("DELETE", "/v1/me/profile/avatar") }), file
      ]),
      el("div", { class: "help" }, ["頭像一律公開。"]), m,
      socialBlock()
    ]);
  }

  // ---- member number (same logic as starry.phd: random, <country><0 + 6 digits>; Amway members may change it) ----
  function numberRow() {
    var f = S.profile.fields.member_number, def = S.def.member_number, canEdit = isAmway();
    // 會員編號必填、預設空白（杜杜龍 2026-12-03）：Amway 欄位顯示（沒勾「非Amway會員」）而且編號還是系統的隨機編號（customized 不是 true）時，欄位留空、一定要自己填。
    // 新規則（杜杜龍 2026-12-15）：安麗會員消費者可以勾「不知道編號」改用系統自動編號（不顯示、不用填）；安麗事業經營者沒有這個選項。
    var unknown = !!f.number_unknown;
    var mustFill = canEdit && f.customized === false && !unknown;
    canEdit = canEdit && !unknown;
    // The note comes from the server: it also knows whether the "recommended to change" reminder is already done for good.
    var note = unknown ? "" : canEdit ? f.note : (f.note || def.help_when_not_amway);
    function display() {
      var list = numbers();
      if (unknown) return el("span", { class: "help", text: "已勾選「不知道編號」：先用系統編號，知道編號後取消勾選再填寫。" });
      if (mustFill) return el("span", { class: "help", text: "尚未填寫" });
      return el("div", { class: "chips" }, list.map(function (e, i) { return el("span", { class: "badge num", text: pid(e) + (i === 0 ? "（預設）" : "") }); }));
    }
    var cands = el("div");
    function editor() {
      var list = el("div"), max = f.max_items || 1;
      // The box shows the digits only (the country is chosen in the list above it); a number that is not changed keeps its stored form.
      var plus = max > 1 ? el("button", { type: "button", class: "num-plus", "aria-label": "新增一組", title: "新增一組", onclick: function () {
        if (list.children.length < max) { addRow({ country: (numbers()[0] || {}).country || "TW", number: "" }); placePlus(); }
      } }, [HG.icon("plus")]) : null;
      function placePlus() {
        if (!plus) return;
        var last = list.lastElementChild; plus.hidden = list.children.length >= max;
        if (last) last.appendChild(plus);
      }
      function addRow(e) {
        var dd = HG.dropdown({ options: def.options, value: e.country, searchable: true });
        var shown = e.number.indexOf(e.country) === 0 ? e.number.slice(e.country.length) : e.number;
        var blank = mustFill && list.children.length === 0;
        var num = el("input", { type: "text", maxlength: 20, inputmode: "numeric", "aria-label": "會員編號", placeholder: "編號" }); num.value = blank ? "" : shown;
        var row = el("div", { class: "num-line" }, [dd.el, num, max > 1 ? el("button", { type: "button", class: "small", text: "移除", onclick: function () { row.remove(); placePlus(); } }) : null]);
        row.getValue = function () { return { country: dd.get(), number: blank ? num.value : (num.value === shown ? e.number : num.value) }; };
        list.appendChild(row);
      }
      numbers().forEach(addRow);
      placePlus();
      return { node: el("div", {}, [list]), typing: false, get: function () { var v = Array.prototype.map.call(list.children, function (r) { return r.getValue(); }); return mustFill && !String((v[0] || {}).number || "").trim() ? [] : v; } };
    }
    function save(v) {
      return api("PUT", "/v1/me/profile/fields/member_number", { value: v }).then(function (r) {
        cands.textContent = "";
        if (r.status !== 200) return r;
        S.profile.fields.member_number.value = r.body.value;
        var dups = r.body.duplicate_candidates || [];
        if (dups.length) {
          dups.forEach(function (c) {
            cands.appendChild(el("div", { class: "banner" }, [
              el("div", { class: "hero" }, [HG.bubble("md", c.avatar_url, c.display_name), el("p", { text: "此編號與「" + (c.display_name || "一位會員") + "」" + (c.rank ? "（" + c.rank + "）" : "") + "相同。是否與此會員綁定為夫妻？" })]),
              el("button", { type: "button", class: "primary", text: "綁定為夫妻", onclick: function () { api("POST", "/v1/me/spouse", { candidate_id: c.candidate_id }).then(function (b) { if (b.status === 200) load(); else HG.toast(errText(b)); }); } })]));
          });
          r.stay = true; // the member must see the spouse-binding question before leaving the page
        }
        return r;
      });
    }
    function valid(list) { return list.length > 0 && list.every(function (e) { return e.number.trim(); }); }
    function after() {
      api("GET", "/v1/me/profile").then(function (r) { if (r.status === 200) { S.profile = r.body; swap("avatar"); } });
    }
    var row = makeRow({ label: f.label, note: mustFill ? "" : note, required: function () { return mustFill; }, invalidText: "請填寫會員編號（必填）", forced: true, display: display, editor: editor, save: save, valid: valid, after: after, noEdit: !canEdit });
    row.appendChild(cands);
    if (isNewcomer()) row.appendChild(HG.checkbox("不知道編號", unknown, function (on) {
      api("PUT", "/v1/me/profile/fields/number_unknown", { value: on }).then(function (r) {
        if (r.status !== 200) HG.toast(errText(r));
        refreshAmway();
      });
    }));
    return row;
  }

  // ---- Amway block ----
  // What the training-system box holds right now (also before it is saved): "empty" | "other" (自訂系統) | "hglobal" | "plain".
  function sysKind() {
    var r = AROWS.education_system;
    if (r && r.ed) {
      if (r.ed.isOther && r.ed.isOther()) return "other";
      var v = r.value();
      if (v === null || v === undefined) return "empty";
      if (v === UNKNOWN) return "unknown";
      return (S.amway.hglobal_systems || []).some(function (t) { return t.trim().toLowerCase() === String(v).trim().toLowerCase(); }) ? "hglobal" : "plain";
    }
    var st = S.amway.fields.education_system || {}, sv = st.pending_value != null ? st.pending_value : st.value;
    return sv == null ? "empty" : sv === UNKNOWN ? "unknown" : (S.amway.hglobal ? "hglobal" : "plain");
  }
  function systemIsHglobal() { return sysKind() === "hglobal"; }
  // Required tags (same rule as amwayMissing in src/amway/fields.ts, which the server returns as "missing"): the rank and the system
  // are required while the Amway switch is on and still empty (無 counts as filled); the 自訂系統 box when 其他 is chosen; the center
  // only while the system is 寰宇. Any other system makes the center 無 automatically; no system yet: the center is not asked for.
  var REQ = {
    rank: function () { return true; },
    education_system: function () { return sysKind() !== "other"; },
    education_center: function () { return centerOpen(); },
    education_custom: function () { return sysKind() === "other"; },
    after_meeting_group: function () { return true; },
    // 安麗新朋友才必填的四個欄位。
    join_date: function () { return isNewcomer(); },
    upline_platinum: function () { return isNewcomer(); },
    upline_diamond: function () { return isNewcomer(); },
    app_referral: function () { return isNewcomer(); }
  };
  // 中心可以選：系統是寰宇，或系統是「不知道」（這時可以選中心清單或「不知道」）。
  function centerOpen() { var k = sysKind(); return k === "hglobal" || k === "unknown"; }
  // 會後會小組白金領導人 starts from the 上手白金 value and follows it while the member types there, until the member changes it by hand
  // (it follows only while its text is still exactly what was copied last). 無 / 不固定 are two exclusive ticks that switch the box off.
  function platinumNow() {
    var r = AROWS.upline_platinum;
    if (r && r.ed) return r.value() || "";
    var f = S.amway && S.amway.fields.upline_platinum;
    return f && typeof f.value === "string" ? f.value : "";
  }
  function syncMeeting() { var g = AROWS.after_meeting_group; if (g && g.ed && g.ed.follow) g.ed.follow(platinumNow()); }
  var noteEl = null, customInit = "";
  function liveMissing() {
    return Object.keys(AROWS).map(function (k) { return AROWS[k]; }).filter(function (r) { return r.inAmway && r.isRequired() && r.isEmpty(); })
      .sort(function (x, y) { return x.compareDocumentPosition(y) & 4 ? -1 : 1; })
      .map(function (r) { return r.querySelector("label").textContent; });
  }
  // After any change: the 必填 tags and the 「請填寫」 note follow what is on the screen.
  function paintAmwayState() {
    Object.keys(AROWS).forEach(function (k) { AROWS[k].refreshStatus(); });
    if (noteEl) { var miss = liveMissing(); noteEl.textContent = miss.length ? "請填寫：" + miss.join("、") + (isNewcomer() ? "（必填；不知道的話請勾選「不知道」）。" : "（必填；沒有的話請勾選「無」）。") : ""; noteEl.hidden = !miss.length; }
  }
  // A drop-down keeps the width it had before 無 was ticked (it must not shrink to the one word 無, nor change on untick).
  function lockWidth(ddEl) {
    if (ddEl.dataset.locked) return;
    var w = ddEl.getBoundingClientRect().width;
    if (w > 0) { ddEl.style.width = Math.ceil(w) + "px"; ddEl.dataset.locked = "1"; }
  }
  function fitDropdown(dd) { dd.el.style.flex = "0 0 auto"; dd.el.style.maxWidth = "calc(100% - 70px)"; return dd; }
  // The saved training system is not one of the listed words: it is a 自訂系統 (the 其他 choice).
  function customInitFor() {
    var st = S.amway.fields.education_system || {}, v = st.pending_value != null ? st.pending_value : st.value;
    return typeof v === "string" && v && v !== "無" && v !== UNKNOWN && (S.terms.education_system || []).indexOf(v) < 0 ? v : "";
  }
  function amwayFieldRow(d, override) {
    var st = S.amway.fields[d.key] || { value: null, pending_value: null, status: "not_required", visibility: "private" };
    var opts = d.options || [];
    function label(v) { var f = opts.filter(function (o) { return o.value === v; })[0]; return f ? f.label : v; }
    // The review state shown under the editor (updated after every save, without redrawing the editor).
    function status() {
      var cur = S.amway.fields[d.key] || st;
      if (cur.pending_value !== null && cur.pending_value !== undefined) return el("p", {}, [el("span", { class: "badge pending", text: d.status_labels.pending }), document.createTextNode(" " + (d.type === "select" ? label(cur.pending_value) : cur.pending_value))]);
      if (cur.status === "rejected") return el("span", { class: "badge rejected", text: d.status_labels.rejected });
      return null;
    }
    function editor() {
      var cur = override !== undefined ? override : (st.pending_value !== null && st.pending_value !== undefined ? st.pending_value : st.value);
      if (d.type === "select") {
        // 「無」 is a tick beside the drop-down (not an entry inside it): ticked = the value "none", the list is switched off.
        var hasNone = opts.some(function (o) { return o.value === "none"; }), noneOn = hasNone && cur === "none";
        var dd = fitDropdown(HG.dropdown({ options: [{ value: "", label: "（未選擇）" }].concat(opts.filter(function (o) { return o.value !== "none"; })), value: noneOn ? "" : (cur || "") }));
        if (!hasNone) return { node: dd.el, get: function () { return dd.get() || null; } };
        var ddBtn = dd.el.querySelector(".dd-btn"); if (noneOn) ddBtn.disabled = true;
        var noneTick = HG.checkbox("無", noneOn, function (on) { if (on) lockWidth(dd.el); noneOn = on; ddBtn.disabled = on; if (on) dd.set(""); });
        // The rank is always free to choose (it does not depend on the training system or the regional center).
        return { node: el("div", { class: "with-none" }, [dd.el, noneTick]), get: function () { return noneOn ? "none" : (dd.get() || null); } };
      }
      // 加入日期: the same three drop-downs as the birthday; all three must be chosen to save.
      if (d.type === "date") return dateParts(cur);
      // The regional center can only be chosen while the training system is 寰宇; otherwise it is saved as 無 and cannot be edited.
      if (d.key === "education_center" && !centerOpen()) {
        // Not 寰宇: nothing to choose. No system yet: asked to choose one first (the saved value stays); any other system: saved as 無.
        if (sysKind() === "empty") { var sv0 = st.pending_value != null ? st.pending_value : st.value; return { node: el("p", { class: "help", text: "請先選擇直銷商培訓系統" }), get: function () { return sv0 === undefined ? null : sv0; } }; }
        return { node: el("p", { class: "help", text: "無（只有直銷商培訓系統選寰宇時才能選地區教育中心）" }), get: function () { return "無"; } };
      }
      if (d.key === "after_meeting_group") {
        var SPECIAL = ["無", "不固定"], gmode = SPECIAL.indexOf(cur) >= 0 ? cur : null;
        var gin = el("input", { type: "text", maxlength: d.max_length, "aria-label": d.label });
        var seeded = platinumNow();
        // Never saved yet: start from the 上手白金 value (it becomes a change to save).
        gin.value = gmode ? "" : (cur === null || cur === undefined || cur === "" ? seeded : cur);
        var lastCopied = (cur === null || cur === undefined || cur === "" || cur === seeded) ? seeded : null;
        var gbox = HG.suggestBox(gin, suggestFetcher(d.suggest, d.couple_mode), undefined, { openOnFocus: true });
        var tickN, tickF;
        function setMode(next) {
          gmode = next; gin.disabled = !!next; tickN.setChecked(next === "無"); tickF.setChecked(next === "不固定");
          if (next) { gin.value = ""; lastCopied = null; }
          else { gin.value = platinumNow(); lastCopied = gin.value; }
        }
        tickN = HG.checkbox("無", gmode === "無", function (on) { setMode(on ? "無" : null); });
        tickF = HG.checkbox("不固定", gmode === "不固定", function (on) { setMode(on ? "不固定" : null); });
        if (gmode) gin.disabled = true;
        return { node: el("div", {}, [gbox, el("div", { class: "with-none" }, [tickN, tickF])]), typing: false,
          follow: function (v) {
            if (gmode || lastCopied === null || gin.value.trim() !== lastCopied.trim()) return;
            gin.value = v; lastCopied = v;
            var g = AROWS.after_meeting_group; if (g && g.touch) g.touch();
          },
          get: function () { return gmode || gin.value.trim() || null; } };
      }
      // 「無」的勾勾：安麗新朋友改成「不知道」，而且上手白金、上手鑽石也有；已經存成「不知道」的照樣顯示「不知道」。
      var newc = isNewcomer(), takesUnknown = unknownKeys().indexOf(d.key) >= 0;
      var noneWord = takesUnknown && (newc || cur === UNKNOWN) ? UNKNOWN : "無";
      if ((cur === "無" || cur === UNKNOWN) && cur !== noneWord) cur = "";
      var input = el("input", { type: "text", maxlength: d.max_length, "aria-label": d.label }); input.value = cur || "";
      if (d.key === "upline_platinum") input.addEventListener("input", syncMeeting);
      var typingSaves = !d.suggest;
      // Training system and regional center: a tick for 無 (none) next to the box; the field is required, 無 counts as filled in.
      var canNone = d.key === "education_system" || d.key === "education_center" || (takesUnknown && noneWord === UNKNOWN), none = canNone && cur === noneWord;
      if (none) { input.value = ""; input.disabled = true; }
      // Training system and regional center: a drop-down of the listed words with 「其他」; choosing 其他 opens a free text box.
      var terms = (S.terms && S.terms[d.key]) || [], listed = canNone && terms.length > 0 && (d.key === "education_system" || (d.key === "education_center" && centerOpen()));
      if (listed && d.key === "education_system") {
        // 其他 hides the regional center and opens the 自訂系統 box in its place (a row of its own); its text is this field's value.
        var OTHER_S = "__other", curS = none ? "" : (cur || ""), selS = !curS ? "" : (terms.indexOf(curS) >= 0 ? curS : OTHER_S);
        var optsS = [{ value: "", label: "（未選擇）" }].concat(terms.map(function (t) { return { value: t, label: t }; }), [{ value: OTHER_S, label: "其他" }]);
        var ddS = fitDropdown(HG.dropdown({ options: optsS, value: selS, searchable: terms.length > 12 }));
        var btnS = ddS.el.querySelector(".dd-btn"); if (none) btnS.disabled = true;
        var tickS = HG.checkbox(noneWord, none, function (on) { if (on) lockWidth(ddS.el); none = on; btnS.disabled = on; if (on) ddS.set(""); });
        return { node: el("div", { class: "with-none" }, [ddS.el, tickS]), isOther: function () { return !none && ddS.get() === OTHER_S; }, get: function () {
          if (none) return noneWord;
          var v = ddS.get();
          if (v === OTHER_S) { var u = AROWS.education_custom; return u ? u.value() : (customInit || null); }
          return v || null;
        } };
      }
      if (listed) {
        var OTHER = "__other", curText = none ? "" : (cur || ""), inList = curText && terms.indexOf(curText) >= 0;
        var selStart = !curText ? "" : (inList ? curText : OTHER);
        var topts = [{ value: "", label: "（未選擇）" }].concat(terms.map(function (t) { return { value: t, label: t }; }), [{ value: OTHER, label: "其他" }]);
        var other = el("input", { type: "text", maxlength: d.max_length, placeholder: "請輸入自訂內容", "aria-label": d.label + "（其他）" });
        other.value = selStart === OTHER ? curText : ""; other.hidden = selStart !== OTHER;
        var dd2 = fitDropdown(HG.dropdown({ options: topts, value: selStart, searchable: terms.length > 12, onchange: function (v) { other.hidden = v !== OTHER; if (v === OTHER) other.focus(); } }));
        var dbtn = dd2.el.querySelector(".dd-btn"); if (none) { dbtn.disabled = true; other.disabled = true; }
        var noneTick2 = HG.checkbox(noneWord, none, function (on) { if (on) lockWidth(dd2.el); none = on; dbtn.disabled = on; other.disabled = on; if (on) { dd2.set(""); other.hidden = true; other.value = ""; } });
        return { node: el("div", {}, [el("div", { class: "with-none" }, [dd2.el, noneTick2]), other]), get: function () {
          if (none) return noneWord;
          var v = dd2.get();
          return v === OTHER ? (other.value.trim() || null) : (v || null);
        } };
      }
      // The regional center offers its own related words only while the training system means H-Global1985.
      var useSuggest = d.suggest && (!d.suggest_when_hglobal || S.amway.hglobal);
      var field = useSuggest ? HG.suggestBox(input, suggestFetcher(d.suggest, d.couple_mode), undefined, { openOnFocus: d.key === "education_center" || d.key === "upline_platinum" || d.key === "upline_diamond" || d.key === "after_meeting_group" }) : input;
      if (!canNone) return { node: field, typing: typingSaves, get: function () { return input.value.trim() || null; } };
      var noneBox = HG.checkbox(noneWord, none, function (on) { none = on; input.disabled = on; if (on) input.value = ""; });
      return { node: el("div", { class: "with-none" }, [field, noneBox]), typing: false, get: function () { return none ? noneWord : (input.value.trim() || null); } };
    }
    function save(v) { return api("PUT", "/v1/me/amway/fields/" + d.key, { value: v }); }
    function after() { warn.hidden = true; refreshAmwayData(d.key); }
    // A field a reviewer already approved (the regional center and the rank): changing it sends it to review again.
    var warn = el("p", { class: "help warn-note", text: "變更已審核欄位，需重新等待人工審核", hidden: true });
    function reviewAgain(v) {
      var cur = S.amway.fields[d.key];
      if (d.key !== "education_center" && d.key !== "rank") return false;
      if (!cur || cur.status !== "approved" || cur.value === null || cur.value === undefined) return false;
      if (v === null || v === undefined || JSON.stringify(v) === JSON.stringify(cur.value)) return false;
      var ctr = AROWS.education_center, centerNow = ctr ? ctr.value() : null;
      if (!systemIsHglobal()) return false;                                   // only members of the training system 寰宇 are reviewed
      if (d.key === "education_center") return v !== "無";
      return !!centerNow && centerNow !== "無";                                // the rank is reviewed together with a real center
    }
    function onChange(v) { updateDeps(); warn.hidden = !reviewAgain(v); if (d.key === "upline_platinum") syncMeeting(); }
    // 審核通過 tag: the reviewer approved exactly this value (the center and the rank).
    function approvedFn(v) {
      var cur = S.amway.fields[d.key];
      return (d.key === "education_center" || d.key === "rank") && !!cur && cur.status === "approved" && cur.value !== null && JSON.stringify(v) === JSON.stringify(cur.value);
    }
    var r = makeRow({ label: d.label, required: REQ[d.key] || false, stored: (d.key === "education_center" || d.key === "after_meeting_group") ? (st.pending_value != null ? st.pending_value : (st.value != null ? st.value : null)) : undefined, keys: d.visibility && d.visibility.configurable === false && d.visibility.default === "private" ? undefined : [d.key], vis: st.visibility, forced: !!(d.visibility && d.visibility.configurable === false && d.visibility.default === "public"), editor: editor, status: status, save: save, after: after, onChange: onChange, approvedFn: approvedFn, below: function () { return warn; } });
    r.inAmway = true; AROWS[d.key] = r;
    return r;
  }
  // Replace one block in place (no page reload): used after the Amway switch and Amway field saves.
  var NODES = {}, MAKERS = {};
  function swap(key) {
    var old = NODES[key], make = MAKERS[key]; if (!old || !make) return;
    var neu = make(); if (!neu) return;
    old.replaceWith(neu); NODES[key] = neu;
  }
  function refreshAmway() {
    return Promise.all([api("GET", "/v1/me/amway"), api("GET", "/v1/me/profile")]).then(function (r) {
      if (r[0].status === 200 && r[1].status === 200) { S.amway = r[0].body; S.profile = r[1].body; swap("avatar"); swap("amway"); }
    });
  }
  // The regional center row has three looks: a drop-down of its list (system 寰宇), a note that it is 無 (any other system), and a note
  // asking for the system first. The 自訂系統 row (system 其他) takes the center's place; the center row stays, hidden, and still saves 無.
  var centerMode = null;
  function modeOfCenter() { var k = sysKind(); return k === "hglobal" ? "list" : k === "unknown" ? "list-unknown" : k === "empty" ? "empty" : "locked"; }
  function syncCenterMode() {
    var c = AROWS.education_center; if (!c || !c.ed) return;
    var want = modeOfCenter();
    if (centerMode === null) { centerMode = want; return; }
    if (want === centerMode) return;
    var cd = S.adefs.fields.filter(function (x) { return x.key === "education_center"; })[0];
    if (!cd) return;
    var hid = c.hidden;
    // Back to 寰宇: the center starts empty so the member chooses it; the other looks keep what they show.
    var neu = amwayFieldRow(cd, want === "list" || want === "list-unknown" ? null : undefined);
    neu.hidden = hid; c.replaceWith(neu); centerMode = want;
  }
  function syncSlot() {
    var custom = sysKind() === "other", c = AROWS.education_center, u = AROWS.education_custom;
    if (c) c.hidden = custom;
    if (!u) return;
    var was = u.hidden; u.hidden = !custom;
    if (custom && was) { var i = u.querySelector("input"); if (i) i.focus(); }
    if (!custom && !was) u.ed.clear();
  }
  function updateDeps() { syncCenterMode(); syncSlot(); syncReferral(); paintAmwayState(); }
  // 如何得知此 App？的補充說明（杜杜龍 2026-12-14）：只有選「朋友介紹」「Line群組」時出現，問句與關聯詞跟著選項；換成其他選項就清空。
  function referralNow() {
    var r = AROWS.app_referral;
    if (r && r.ed) return r.value();
    var f = S.amway.fields.app_referral; return f ? f.value : null;
  }
  function referralDetailOf(code) {
    var d = S.adefs.fields.filter(function (x) { return x.key === "app_referral_detail"; })[0];
    return ((d && d.detail_when) || []).filter(function (w) { return w.option === code; })[0] || null;
  }
  function syncReferral() {
    var r = AROWS.app_referral_detail; if (!r) return;
    var w = referralDetailOf(referralNow());
    if (w) { r.querySelector("label").textContent = w.label; r.hidden = false; }
    else { if (!r.hidden && r.ed) r.ed.clear(); r.hidden = true; }
  }
  function referralDetailRow(d) {
    var st = S.amway.fields[d.key] || { value: null };
    var input = el("input", { type: "text", maxlength: d.max_length || 50, "aria-label": d.label }); input.value = typeof st.value === "string" ? st.value : "";
    var box = HG.suggestBox(input, function (q) { var w = referralDetailOf(referralNow()); return w ? suggestFetcher(w.suggest)(q) : Promise.resolve([]); }, undefined, { openOnFocus: true });
    var r = makeRow({ label: d.label, required: false, editor: function () { return { node: box, typing: false, get: function () { return input.value.trim() || null; }, clear: function () { input.value = ""; } }; },
      save: function (v) { return api("PUT", "/v1/me/amway/fields/" + d.key, { value: v }); }, after: function () { refreshAmwayData(d.key); } });
    r.inAmway = true; AROWS[d.key] = r;
    return r;
  }
  // 安麗新朋友的勾勾：馬上存，欄位跟著換（只留新朋友要填的）。
  function setNewcomer(on) {
    api("PUT", "/v1/me/amway/fields/amway_newcomer", { value: on }).then(function (r) {
      if (r.status !== 200) HG.toast(errText(r));
      refreshAmway();
    });
  }
  // The 自訂系統 row: its text is saved as the training system's value (the system row reads it and saves it), so it saves nothing itself.
  function customRow() {
    var input = el("input", { type: "text", maxlength: 50, "aria-label": "自訂系統", placeholder: "請輸入自訂內容" });
    input.value = customInit || "";
    // 寰宇 center words typed as a custom system: a live reminder (never blocks typing; the server refuses the save). The words come from the field definition.
    var sd = S.adefs.fields.filter(function (x) { return x.key === "education_system"; })[0] || {};
    var cwords = sd.hglobal_center_words || [], ctpl = sd.hglobal_center_message || "";
    var warn = el("p", { class: "help warn-note", role: "alert", hidden: true });
    function paintWarn() {
      var t = input.value.toLowerCase(), w = cwords.filter(function (x) { return t.indexOf(x.toLowerCase()) >= 0; })[0];
      warn.textContent = w ? ctpl.replace("{word}", w) : ""; warn.hidden = !w;
    }
    input.addEventListener("input", paintWarn); paintWarn();
    var r = makeRow({ label: "自訂系統", required: REQ.education_custom, editor: function () { return { node: el("div", {}, [input, warn]), get: function () { return input.value.trim() || null; }, clear: function () { input.value = ""; paintWarn(); } }; },
      save: function () { return Promise.resolve({ status: 200 }); },
      onChange: function () { var sr = AROWS.education_system; if (sr) sr.touch(); updateDeps(); } });
    r.inAmway = true; AROWS.education_custom = r;
    return r;
  }
  // After one Amway field was saved: refresh the data and only the bits that depend on it (the editors stay as they are).
  var AROWS = {};
  function refreshAmwayData(savedKey) {
    return Promise.all([api("GET", "/v1/me/amway"), api("GET", "/v1/me/profile")]).then(function (r) {
      if (r[0].status !== 200 || r[1].status !== 200) return;
      S.amway = r[0].body; S.profile = r[1].body; swap("avatar");
      paintAmwayState();
    });
  }

  function setAmway(on) {
    S.amway.enabled = on; swap("amway");
    api("PUT", "/v1/me/amway/enabled", { enabled: on }).then(function (r) {
      if (r.status === 200) { if (r.body.member_number) S.profile.fields.member_number.value = r.body.member_number; refreshAmway(); }
      else { S.amway.enabled = !on; swap("amway"); HG.toast(errText(r)); }
    });
  }
  function amwayCard() {
    var m = msg();
    AROWS = {}; centerMode = null; customInit = customInitFor(); noteEl = null;
    // 「非Amway會員」勾勾（杜杜龍 2026-12-03，取代「我是Amway會員」）：預設不勾＝Amway 欄位（含會員編號）直接顯示；勾了＝非會員，這些欄位全部隱藏；隨時可改。
    var kids = [HG.checkbox(S.adefs.non_amway_label || "非安麗會員", !isAmway(), function (on) { setAmway(!on); }), el("p", { class: "help", text: "切換身分不會遺失你輸入過的會員編號，切回安麗會員時會自動恢復。" }), m];
    if (!isAmway()) kids.push(el("p", { class: "help", text: "已勾選：安麗相關欄位（會員編號、獎銜、系統、中心、上手…）已隱藏；取消勾選就會顯示。" }));
    if (isAmway()) {
      var newc = isNewcomer(), nd = S.adefs.fields.filter(function (x) { return x.key === "amway_newcomer"; })[0];
      if (nd) {
        kids.push(HG.checkbox(nd.label, newc, function (on) { setNewcomer(on); }));
        if (nd.help) kids.push(el("p", { class: "help", text: nd.help }));
      }
      noteEl = el("p", { id: "amway-missing", class: "help warn-note", hidden: true }); kids.push(noteEl);
      // The member number and the Amway fields in the order the administrator set.
      // 安麗新朋友：只留要填的欄位（獎銜、會後會等先藏起來，已經存的值都還在）；會員編號要填，或勾「不知道編號」（杜杜龍 2026-12-15）。
      var items = [{ order: S.def.member_number.order, make: numberRow }];
      var refOrder = 0;
      S.adefs.fields.forEach(function (d) {
        if (d.type === "boolean") return;
        if (d.key === "app_referral") refOrder = d.order;
        if (d.key === "app_referral_detail") return;
        if (newc && newcomerKeys().indexOf(d.key) < 0) return;
        items.push({ order: d.order, make: function () { return amwayFieldRow(d); } });
      });
      var dd = S.adefs.fields.filter(function (x) { return x.key === "app_referral_detail"; })[0];
      if (dd && refOrder) items.push({ order: refOrder + 0.1, make: function () { return referralDetailRow(dd); } });
      var cdef = S.adefs.fields.filter(function (x) { return x.key === "education_center"; })[0];
      if ((S.terms.education_system || []).length) items.push({ order: (cdef ? cdef.order : 30) + 0.5, make: customRow });
      items.sort(function (a, b) { return a.order - b.order; }).forEach(function (it) { kids.push(it.make()); });
      syncCenterMode(); syncSlot(); syncReferral(); paintAmwayState();
    }
    return el("section", { class: "card" }, kids);
  }

  function searchCard() {
    var m = msg();
    var box = HG.checkbox("是否同意讓搜尋引擎為你打知名度？", S.indexing, function (on) {
      S.indexing = on;
      api("PUT", "/v1/me/search-indexing", { allowed: on }).then(function (r) {
        if (r.status !== 200) { S.indexing = !on; swap("search"); HG.toast(errText(r)); }
      });
    });
    return el("section", { class: "card" }, [el("h2", { text: "搜尋引擎" }), box,
      el("p", { class: "help", text: "勾選後，Google 等搜尋引擎可以收錄您的公開頁（只有您設為公開的資料）。不勾選則不會被收錄。" }), m]);
  }

  // ---- life number chart (same drawing data as the starry.phd member center) ----
  // One SVG with fixed geometry (same as src/web/chart.ts): each number has its own 72x80 cell, so any number of circles
  // or a shape never moves anything. Outward from the middle: the shape (天賦數 = outlined triangles, one per occurrence; 加總命數 = small solid square) behind the white number, then the circles.
  var RING_COLOR = { black: "#0f172a", birthday: "#f5b400", zodiac: "#8b2fe0" }, TALENT_COLOR = "#7ccf1b", LIFE_COLOR = "#e5303a", LINE_COLOR = "#0ea5e9", SW = 1.5, RING_STEP = 4.5;
  var TRI = { apex: 14.25, base: 9.75, half: 15, cy: 1.44, inradius: 8.31 };
  function triangleAt(x, y, k) {
    var f = 1 + (k * RING_STEP) / TRI.inradius;
    function at(dx, dy) { return (x + dx * f).toFixed(1) + "," + (y + TRI.cy + (dy - TRI.cy) * f).toFixed(1); }
    return '<polygon points="' + at(0, -TRI.apex) + " " + at(-TRI.half, TRI.base) + " " + at(TRI.half, TRI.base) + '" fill="none" stroke="' + TALENT_COLOR + '" stroke-width="' + SW + '" stroke-linejoin="round"/>';
  }
  function centre(n) { return n === 0 ? { x: 252, y: 200 } : { x: 36 + 72 * Math.floor((n - 1) / 3), y: 40 + 80 * ((n - 1) % 3) }; }
  function chartCell(n, r) {
    var kinds = [], i, k;
    for (i = 0; i < r.black; i++) kinds.push("black");
    if (r.birthday) kinds.push("birthday");
    if (r.zodiac) kinds.push("zodiac");
    var marked = kinds.length > 0 || r.talent > 0 || !!r.life;
    // Circles, triangles and the square are independent thin outlines and may overlap each other.
    var c = centre(n), r0 = 15, step = kinds.length > 1 ? Math.min(RING_STEP, (34 - r0) / (kinds.length - 1)) : 0;
    // The lines end at the innermost circle: a background disc keeps them off the digit.
    var out = '<circle cx="' + c.x + '" cy="' + c.y + '" r="' + r0 + '" fill="#f6f8f4"/>';
    for (i = kinds.length - 1; i >= 0; i--) out += '<circle cx="' + c.x + '" cy="' + c.y + '" r="' + (r0 + i * step).toFixed(2) + '" fill="none" stroke="' + RING_COLOR[kinds[i]] + '" stroke-width="' + SW + '"/>';
    for (k = r.talent - 1; k >= 0; k--) out += triangleAt(c.x, c.y, k);
    if (r.life) out += '<rect x="' + (c.x - 14) + '" y="' + (c.y - 14) + '" width="28" height="28" rx="2" fill="none" stroke="' + LIFE_COLOR + '" stroke-width="' + SW + '" stroke-linejoin="round"/>';
    return out + '<text x="' + c.x + '" y="' + (c.y + 1) + '" dy=".35em" text-anchor="middle" font-size="26" fill="' + (marked ? "#0f172a" : "#c3cbbf") + '">' + n + "</text>";
  }
  function chartSvg(c) {
    var s = document.createElementNS("http://www.w3.org/2000/svg", "svg"), html = "";
    s.setAttribute("class", "ln-svg"); s.setAttribute("viewBox", "0 0 288 240"); s.setAttribute("role", "img"); s.setAttribute("aria-label", "彩色九宮格");
    function seg(l, extra) { var a = centre(l[0]), b = centre(l[l.length - 1]); return '<line x1="' + a.x + '" y1="' + a.y + '" x2="' + b.x + '" y2="' + b.y + '" stroke="' + LINE_COLOR + '" stroke-width="' + SW + '" stroke-linecap="round"' + extra + "/>"; }
    (c.sub_lines || []).forEach(function (l) { html += seg(l, ' stroke-dasharray="7 6"'); });
    (c.lines || []).forEach(function (l) { html += seg(l, ""); });
    for (var n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 0]) html += chartCell(n, c.rings[n]);
    s.innerHTML = html; return s;
  }
  var BLUE = 'stroke="#0ea5e9" stroke-width="2" stroke-linecap="round" fill="none"';
  var LINE_LEGEND = [
    { icon: '<line x1="2" y1="16" x2="22" y2="8" ' + BLUE + "/>", text: "主線：天賦、能力" },
    { icon: '<line x1="2" y1="16" x2="22" y2="8" ' + BLUE + ' stroke-dasharray="3.2 3.2"/>', text: "副線：人際互動、處事態度" },
    { icon: '<line x1="2" y1="12" x2="22" y2="12" ' + BLUE + "/>", text: "橫線：你如何與世界互動？" },
    { icon: '<line x1="12" y1="2" x2="12" y2="22" ' + BLUE + "/>", text: "直線：你如何運用自己的能力？" },
    { icon: '<line x1="3" y1="21" x2="21" y2="3" ' + BLUE + "/>", text: "斜線：你如何追求人生目標？" }
  ];
  function svgIcon(cls, html) {
    var s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    s.setAttribute("class", cls); s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("aria-hidden", "true"); s.innerHTML = html; return s;
  }
  // 「xxx的生命靈數（x年x月x日）」 is the block's title (the plain 生日與生命靈數 until a birthday is saved).
  function lifeTitle() {
    var f = S.profile.fields.birthday, m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(PREVIEW ? (PREVIEW.birthday || "") : ((f && f.value) || ""));
    return m ? (shownName() || "我") + "生命靈數 " + m[1] + "年" + Number(m[2]) + "月" + Number(m[3]) + "日" : "生日與生命靈數";
  }
  // The title stays on one line: the longer it is, the smaller the font (same steps as the public page).
  function titleClassOf(t) {
    var u = 0; Array.from(t).forEach(function (ch) { u += /[\u2e80-\u9fff\uac00-\ud7af\uff00-\uffef\u3000-\u303f]/.test(ch) ? 1 : 0.55; });
    return "life-title lt-" + (u <= 14.5 ? 0 : u <= 17 ? 1 : u <= 19.5 ? 2 : u <= 23 ? 3 : 4);
  }
  // The 生命靈數 chart inside the birthday block (one block for both).
  var PREVIEW = null, previewSeq = 0;
  function chartBody() {
    var c = PREVIEW ? PREVIEW.chart : S.profile.life_chart; if (!c) return null;
    function item(cls, label, value, badge) { return el("div", { class: "ln-item " + cls }, [el("span", { text: label }), el("span", { class: "ln-badge " + badge, text: String(value) })]); }
    function legend(cls, text) { return el("div", {}, [el("span", { class: "ln-dot " + cls }), el("span", { text: text })]); }
    return el("div", {}, [
      el("div", { class: "ln-card" }, [
        el("div", { class: "ln-head" }, [item("z", "星座：" + c.zodiac_name, c.zodiac_number, "ln-b-zodiac"), item("b", "生日數：", c.birthday_number, "ln-b-birthday"), item("t", "天賦數：", c.talent_numbers.length ? c.talent_numbers.join("、") : "—", "ln-b-talent"), item("l", "加總命數：", c.life_number, "ln-b-life")]),
        chartSvg(c),
        el("div", { class: "ln-legend" }, [
          legend("rg-black", "先天數生日數字"), legend("rg-birthday", "生日數"), legend("rg-zodiac", "星座數"), el("div", {}, [svgIcon("ln-dot-tri", '<polygon points="12,4 21,19 3,19" fill="none" stroke="#7ccf1b" stroke-width="1.8" stroke-linejoin="round"/>'), el("span", { text: "天賦數" })]),
          el("div", {}, [svgIcon("ln-dot-tri", '<rect x="5" y="5" width="14" height="14" rx="1.5" fill="none" stroke="#e5303a" stroke-width="1.8" stroke-linejoin="round"/>'), el("span", { text: "加總命數" })]),
          ].concat(LINE_LEGEND.map(function (l) { return el("div", {}, [svgIcon("ln-dot-tri", l.icon), el("span", { text: l.text })]); })))
      ])
    ]);
  }

  // ---- spouse, devices, deletion ----
  function spouseCard() {
    var s = S.spouse.spouse, m = msg();
    if (!s) return null;
    return card("夫妻綁定", [el("p", { text: "已與「" + (s.display_name || "會員") + "」綁定" + (s.rank ? "，共用獎銜：" + s.rank : "") + "。" }),
      el("button", { type: "button", class: "danger", text: "解除綁定", onclick: function () {
        HG.ask("確定要解除夫妻綁定嗎？", function () {
          api("DELETE", "/v1/me/spouse").then(function (r) { if (r.status === 200) load(); else say(m, false, errText(r)); });
        }, { ok: "解除綁定", danger: true });
      } }), m]);
  }
  function devicesCard() {
    var m = msg();
    var rows = S.devices.map(function (d) {
      return el("tr", {}, [el("td", { text: d.app_name }), el("td", { text: d.device_label || "—" }), el("td", { text: d.last_used_at.slice(0, 16).replace("T", " ") }),
        el("td", {}, [d.current ? el("span", { class: "badge", text: "此瀏覽器" }) : el("button", { type: "button", class: "small", text: "登出", onclick: function () {
          api("POST", "/v1/me/sessions/" + encodeURIComponent(d.id) + "/revoke").then(function (r) { if (r.status === 200) load(); else say(m, false, errText(r)); });
        } })])]);
    });
    return fold("登入紀錄", [
      el("div", { class: "tablewrap" }, [el("table", {}, [el("tr", {}, [el("th", { text: "App" }), el("th", { text: "裝置" }), el("th", { text: "最後使用" }), el("th")])].concat(rows))]),
      el("div", { class: "actions" }, [el("button", { type: "button", class: "danger", text: "登出所有裝置", onclick: function () {
        HG.ask("登出所有裝置？", function () {
          api("POST", "/v1/me/logout-all").then(function (r) { if (r.status === 200) location.href = "/"; else say(m, false, errText(r)); });
        }, { note: "會登出所有裝置與所有 App（包含這個瀏覽器）。", ok: "全部登出", danger: true });
      } }), m])
    ]);
  }
  function deletionCard() {
    var m = msg();
    var uuid = S.profile.member_id || "";
    return fold("刪除帳號", [
      el("div", { class: "uuidbox" }, [
        el("div", { class: "help", text: "會員唯一識別碼（永遠不會改變；客服與各 App 都以它辨識您，不是機密，但請不要隨意公開）" }),
        el("div", { class: "inline" }, [el("code", { class: "uuid", text: uuid }), el("button", { type: "button", class: "small", text: "複製", onclick: function () {
          if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(uuid).then(function () { HG.toast("已複製"); }, function () { HG.toast("請手動複製"); });
          else HG.toast("請手動複製");
        } })])
      ]),
      el("p", { class: "help", text: "按下後要輸入 ok 確認，確認後立即生效：您的資料會被移除、所有裝置登出，無法復原。" }),
      el("div", { class: "actions" }, [el("button", { type: "button", class: "danger", text: "刪除帳號", onclick: function () {
        HG.confirmDanger("確定要立即刪除帳號嗎？刪除後無法復原。", function () {
        api("POST", "/v1/me/delete-account").then(function (r) {
          if (r.status === 200) { location.href = "/"; return; }
          if (r.body && r.body.error && r.body.error.code === "reauth_required") { location.href = r.body.error.details.login_url; return; }
          say(m, false, errText(r));
        });
        });
      } })]), m]);
  }

  // The birthday was saved: read the profile again and draw the chart again (the date row itself is left alone).
  var CHART = null;
  function retitleLife() {
    if (!CHART || !CHART.card) return;
    var h = CHART.card.querySelector("h2"), t = lifeTitle(); if (!h) return;
    h.textContent = t; h.className = titleClassOf(t); HG.fitTitles(CHART.card);
  }
  // Live preview: as soon as year, month and day are all chosen the chart is drawn (nothing is saved until 儲存).
  function previewBirthday(val) {
    if (!CHART) return;
    var mine = ++previewSeq;
    function show(p) { PREVIEW = p; var ch = chartBody(); CHART.holder.textContent = ""; if (ch) CHART.holder.appendChild(ch); retitleLife(); }
    if (val === null || val === undefined) { show({ birthday: null, chart: null }); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) return;
    api("GET", "/v1/profile/life-chart?birthday=" + encodeURIComponent(val)).then(function (r) {
      if (mine !== previewSeq) return;
      if (r.status === 200) show({ birthday: val, chart: r.body.life_chart });
      else HG.toast(errText(r));
    });
  }
  function refreshBirthday() {
    return api("GET", "/v1/me/profile").then(function (r) {
      if (r.status !== 200 || !CHART) return;
      PREVIEW = null; S.profile = r.body;
      var ch = chartBody(); CHART.holder.textContent = ""; if (ch) CHART.holder.appendChild(ch);
      retitleLife();
    });
  }

  function render() {
    root.textContent = ""; ROWS = [];
    // Three floating buttons (same places on the view page): 分享公開頁, 儲存 (編輯 on the view page), 預覽.
    var pubUrl = S.profile.fields.member_number.public_url;
    var shareBtn = el("button", { type: "button", class: "wide", onclick: function () {
      if (!pubUrl) return;
      if (navigator.share) { navigator.share({ title: shownName() ? shownName() + "｜會員中心" : "會員中心", url: pubUrl }).catch(function () {}); return; }
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(pubUrl).then(function () { HG.toast("已複製連結"); }, function () { HG.toast("請手動複製網址"); });
      else HG.toast("請手動複製網址");
    } }, [HG.shareIcon(), "分享公開頁"]);
    var saveBtn = el("button", { type: "button", class: "btn-save", text: "儲存", onclick: function () { saveAll(saveBtn); } });
    root.appendChild(el("div", { class: "pagebar float" }, [shareBtn, saveBtn, el("a", { class: "button", href: publicPath(), text: "預覽" })]));
    function basicCard() { return card("基本資料", [el("p", { class: "help", text: "公開＝任何人都看得到；隱藏＝不在公開頁顯示（寰宇生態系內的服務仍可能使用）。" })].concat(S.defs.fields.filter(function (d) { return d.group === "basic"; }).sort(function (a, b) { return a.order - b.order; }).map(profileField))); }
    function contactCard() {
      var contact = S.defs.fields.filter(function (d) { return d.group === "contact"; }).sort(function (a, b) { return a.order - b.order; });
      return card("聯絡與地區", [el("p", { class: "help", text: "這個區塊預設全部隱藏，想公開哪一項請按該項的「隱藏」切換。" })].concat(contact.map(profileField)));
    }
    var makers = MAKERS = { avatar: avatarBlock, amway: amwayCard, basic: basicCard, education: educationCard, contact: contactCard, birthday: function () { var ch = chartBody(); var t = lifeTitle(); CHART = { holder: el("div", {}, ch ? [ch] : []) }; var c = card(t, [profileField(S.def.birthday), CHART.holder], titleClassOf(t)); CHART.card = c; return c; } };
    (S.defs.blocks || []).slice().sort(function (a, b) { return a.order - b.order; }).forEach(function (blk) {
      var make = makers[blk.key], node = make ? make() : null; if (node) { root.appendChild(node); NODES[blk.key] = node; }
    });
    var se = searchCard(); root.appendChild(se); NODES.search = se; MAKERS.search = searchCard;
    HG.fitTitles(root);
    var sp = spouseCard(); if (sp) root.appendChild(sp);
    root.appendChild(devicesCard());
    root.appendChild(deletionCard());
    root.appendChild(el("div", { class: "actions" }, [
      el("a", { class: "button", href: "/v1/me/export", download: "my-data.json", text: "下載我的資料" }),
      el("a", { class: "button", href: "/logout", text: "登出" })
    ]));
  }
  load();
})();
`;
