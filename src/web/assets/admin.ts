// /assets/admin.js — staff back office (審核、會員、選項、合併頁、刪除申請、夫妻名單、人名簿、App、管理人員、稽核).
// Tabs appear only for the permissions the server reports; the server enforces every action anyway.
// textContent only; no template literals (lives in String.raw).
export const ADMIN_JS = String.raw`
(function () {
  "use strict";
  var root = document.getElementById("app");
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
  function api(method, path, body) {
    var opt = { method: method, credentials: "same-origin", headers: {} };
    if (body !== undefined) { opt.headers["content-type"] = "application/json"; opt.body = JSON.stringify(body); }
    return fetch(path, opt).then(function (r) { return r.text().then(function (t) { var j = null; try { j = t ? JSON.parse(t) : null; } catch (e) { j = null; } return { status: r.status, body: j }; }); });
  }
  function errText(r) {
    if (r.body && r.body.error) {
      if (r.body.error.code === "reauth_required") return "此操作需要重新登入（10 分鐘內）。";
      return r.body.error.message || "失敗";
    }
    return "發生錯誤";
  }
  var labels = {};
  function show(v, key) {
    if (v === null || v === undefined) return "—";
    var code = typeof v === "string" ? v : v.option;
    if (typeof v !== "string" && v.option === "other") return "其他：" + (v.custom_text || "");
    var l = key && labels[key] && labels[key][code];
    if (l) return l;
    if (typeof v === "string") return v;
    if (v.option) return v.option;
    return JSON.stringify(v);
  }
  var me = null, pane = el("div"), menuBtns = [], visible = [];
  var TABS = [
    ["", "總覽", overview], ["members.read", "會員", members],
    ["vocab.manage", "關聯詞", function () { vocab(); }], ["couples.manage", "夫妻名單", function () { couplesTab(); }], ["people.manage", "人名簿", function () { peopleTab(); }], ["layout.manage", "欄位順序", layoutTab], ["social.manage", "社群平台", socialAdmin], ["badges.manage", "獎銜徽章", function () { badgesAdmin(); }], ["apps.operate", "App", apps], ["apps.operate", "系統功能", ecoTab], ["super", "用量", function () { usageTab(); }, "usage"], ["staff.manage", "管理人員", staff], ["", "Passkey", passkeyTab], ["", "權限", permissionsTab], ["audit.read", "稽核", audit]
  ];
  function tab(i) {
    menuBtns.forEach(function (b, j) { b.className = j === i ? "on" : ""; });
    var box = document.getElementById("menu-toggle"); if (box) box.checked = false;
    pane.textContent = "";
    visible[i][2]();
  }
  // Staff may open the overview without any special permission; every other tab needs its permission.
  function isSuper() { return me.roles.some(function (x) { return x.role === "super_admin"; }); }
  function allowed(t) { return t[0] === "" || (t[0] === "super" ? isSuper() : me.permissions.indexOf(t[0]) >= 0); }
  function buildMenu() {
    var menu = document.getElementById("menu"); if (!menu) return;
    menu.textContent = "";
    visible = TABS.filter(allowed);
    // Every option is shown directly (nothing hidden under 更多); 會員中心 and 登出 are not in this menu.
    visible.forEach(function (t, i) {
      var b = el("button", { type: "button", text: t[1], onclick: function () { tab(i); } });
      menuBtns.push(b);
      menu.appendChild(b);
    });
  }
  // 權限: a dot chart of who may do what (the same table the server enforces).
  function permissionsTab() {
    api("GET", "/v1/admin/permissions").then(function (r) {
      if (r.status !== 200) { pane.appendChild(card("權限", [el("p", { class: "msg bad", text: errText(r) })])); return; }
      // 超級管理員 and 總部秘書 can do everything, so they are not columns; rows only they have are left out too.
      var b = r.body, cols = b.roles.filter(function (x) { return x.role !== "super_admin" && x.role !== "secretary"; });
      var feats = b.features.filter(function (f) { return f.diamond || cols.some(function (x) { return f.roles.indexOf(x.role) >= 0; }); });
      var head = el("tr", {}, [el("th", { text: "功能" })].concat(cols.map(function (x) { return el("th", { class: b.mine.indexOf(x.role) >= 0 ? "me" : "", text: x.label }); })).concat([el("th", { text: "鑽石級以上獎銜" })]));
      var rows = feats.map(function (f) {
        return el("tr", {}, [el("td", { text: f.label })].concat(cols.map(function (x) { return el("td", { class: f.roles.indexOf(x.role) >= 0 ? "y" : "", text: f.roles.indexOf(x.role) >= 0 ? "●" : "·" }); })).concat([el("td", { class: f.diamond ? "y" : "", text: f.diamond ? "●" : "·" })]));
      });
      pane.appendChild(card("權限", [
        el("p", { class: "help", text: "● 可以使用，· 不行。「鑽石級以上獎銜」是身分條件：本人已審核的獎銜達到鑽石級以上，不論職務都可查詢全部會員（只能查詢）。超級管理員與總部秘書擁有全部功能，不列在表內。這張表是各職務的預設權限；另外特別開給某個人的權限，請到「管理人員」查看與設定。標色的欄位是您自己的職務。" }),
        el("table", { class: "dots" }, [head].concat(rows))
      ]));
    });
  }
  function overview() {
    api("GET", "/v1/admin/overview").then(function (r) {
      if (r.status !== 200) { pane.appendChild(card("總覽", [el("p", { class: "msg bad", text: errText(r) })])); return; }
      var b = r.body;
      function stat(n, label, cls) { return el("div", { class: "stat" + (cls ? " " + cls : "") }, [el("b", { text: String(n) }), el("span", { text: label })]); }
      pane.appendChild(el("h1", { text: "總覽" }));
      pane.appendChild(el("p", { class: "help", text: "身分：" + me.roles.map(function (x) { return x.label; }).join("、") }));
      pane.appendChild(el("div", { class: "lights" }, b.lights.map(function (l) { return el("div", { class: "light " + l.color }, [el("i"), el("div", {}, [el("b", { text: l.label }), el("span", { text: l.text })])]); })));
      pane.appendChild(el("div", { class: "stats" }, [
        stat(b.members.total, "會員"), stat(b.members.new_7d, "近 7 天新會員"), stat(b.members.active_7d, "近 7 天登入"),
        stat(b.active_sessions, "App 目前登入數"), stat(b.pending_reviews, "待審核（到通知頁處理）", b.pending_reviews ? "warn" : ""),
        stat(b.apps.active + "／" + b.apps.total, "App 正常／全部", b.apps.killed ? "bad" : b.apps.paused ? "warn" : "")
      ]));
    });
  }
  function card(title, kids) { return el("section", { class: "card" }, [el("h2", { text: title })].concat(kids)); }
  function m() { return el("div", { class: "msg" }); }
  function say(box, ok, t) { box.className = "msg " + (ok ? "ok" : "bad"); box.textContent = t; }

  var STATUS = { active: "正常", disabled: "已停權" };
  function members() {
    var f = { q: "", system: "", center: "", rank: "", status: "", amway: "", country: "", offset: 0 };
    var out = el("div"), info = el("p", { class: "help" }), filt = el("div", { class: "filters" });
    var qi = el("input", { type: "text", placeholder: "會員編號、姓名或會員識別碼", maxlength: 100 });
    function pick(label, key, opts) {
      // The shared dropdown (never a native select): choosing a value only sets the filter; 查詢 runs it.
      var dd = HG.dropdown({ options: [{ value: "", label: label + "：全部" }].concat(opts), value: "", block: true, searchable: opts.length > 8, onchange: function (v) { f[key] = v; } });
      return dd.el;
    }
    function run() {
      f.q = qi.value.trim();
      var qs = Object.keys(f).filter(function (k) { return f[k] !== "" && f[k] !== 0; }).map(function (k) { return k + "=" + encodeURIComponent(f[k]); });
      api("GET", "/v1/admin/members" + (qs.length ? "?" + qs.join("&") : "")).then(function (r) {
        out.textContent = "";
        if (r.status !== 200) { out.appendChild(el("p", { class: "msg bad", text: errText(r) })); return; }
        var b = r.body;
        info.textContent = b.scope.length ? "您可以查詢：" + b.scope.join("、") + (b.can_manage ? "（可管理）" : "（只能查詢，不能修改）") : "您目前沒有可查詢的會員：請先在自己的基本資料填好「地區教育中心」。";
        if (!b.members.length) out.appendChild(el("p", { class: "help", text: "沒有符合的會員。" }));
        b.members.forEach(function (x) {
          var num = x.member_number ? (x.member_number.number.indexOf(x.member_number.country) === 0 ? x.member_number.number : x.member_number.country + x.member_number.number) : "";
          out.appendChild(el("div", { class: "row member-row" }, [
            HG.bubble("sm", x.avatar_url, x.display_name || "會員"),
            el("div", { class: "member-main" }, [
              el("button", { type: "button", class: "linklike", text: (x.display_name || "會員") + (num ? "（" + num + "）" : ""), onclick: function () { pane.textContent = ""; detail(x.member_id); } }),
              el("div", { class: "help", text: [x.system ? "系統：" + x.system : "", x.center ? "中心：" + x.center : "", x.rank ? "獎銜：" + x.rank : "", x.amway_newcomer ? "安麗新朋友" : "", x.app_referral ? "得知：" + x.app_referral + (x.app_referral_detail ? "（" + x.app_referral_detail + "）" : "") : "", x.status === "disabled" ? "已停權" : ""].filter(Boolean).join(" ") || "（尚未填寫系統、中心、獎銜）" })
            ])
          ]));
        });
        var from = b.total ? f.offset + 1 : 0, to = f.offset + b.members.length;
        out.appendChild(el("div", { class: "inline pair" }, [
          el("span", { class: "help", text: "第 " + from + "–" + to + " 位，共 " + b.total + " 位" }),
          el("button", { type: "button", class: "small", text: "上一頁", disabled: f.offset <= 0, onclick: function () { f.offset = Math.max(0, f.offset - 30); run(); } }),
          el("button", { type: "button", class: "small", text: "下一頁", disabled: to >= b.total, onclick: function () { f.offset += 30; run(); } })
        ]));
      });
    }
    api("GET", "/v1/admin/member-filters").then(function (r) {
      var c = r.status === 200 ? r.body : { systems: [], centers: [], ranks: [], countries: [] };
      var tw = function (a) { return a.map(function (v) { return { value: v, label: v }; }); };
      filt.appendChild(qi);
      filt.appendChild(pick("系統", "system", tw(c.systems)));
      filt.appendChild(pick("中心", "center", tw(c.centers)));
      filt.appendChild(pick("獎銜", "rank", c.ranks));
      filt.appendChild(pick("狀態", "status", [{ value: "active", label: "正常" }, { value: "disabled", label: "已停權" }]));
      filt.appendChild(pick("Amway", "amway", [{ value: "yes", label: "已勾選" }, { value: "no", label: "未勾選" }]));
      filt.appendChild(pick("國家", "country", tw(c.countries)));
      filt.appendChild(el("div", { class: "inline pair" }, [el("button", { class: "primary", text: "查詢", onclick: function () { f.offset = 0; run(); } }), el("button", { text: "清除", onclick: function () { pane.textContent = ""; members(); } })]));
    });
    pane.appendChild(card("查詢會員", [info, filt, out]));
    run();
  }
  function detail(id) {
    Promise.all([api("GET", "/v1/admin/members/" + id), api("GET", "/v1/amway/field-definitions")]).then(function (r) {
      if (r[0].status !== 200) { pane.appendChild(card("會員", [el("p", { class: "msg bad", text: errText(r[0]) }), el("button", { text: "← 回到列表", onclick: function () { pane.textContent = ""; members(); } })])); return; }
      var d = r[0].body, defs = r[1].body ? r[1].body.fields : [];
      var adjustable = ["education_system", "education_center", "rank"];
      function view(f) { var st = d.amway[f.key]; return f.label + "：" + show(st ? st.value : null, f.key) + (st && st.pending_value ? "（待審：" + show(st.pending_value, f.key) + "）" : ""); }
      // One 儲存 button for every adjustable field: only the fields that changed are sent.
      var edits = [];
      var rows = defs.filter(function (f) { return adjustable.indexOf(f.key) >= 0; }).map(function (f) {
        if (!d.can_manage) return el("div", { class: "row" }, [el("div", { text: view(f) })]);
        var st = d.amway[f.key], cur = st ? st.value : null, ctl, dd = null;
        if (f.type === "select") {
          dd = HG.dropdown({ options: [{ value: "", label: "（無）" }].concat(f.options || []), value: cur || "" });
          ctl = dd.el;
        } else {
          var inp = el("input", { type: "text", maxlength: f.max_length || 50 }); inp.value = cur || ""; ctl = inp;
          // Same related-words list the member sees (系統、中心): opens the whole list on touch, any typed character narrows it.
          if (f.suggest) ctl = HG.suggestBox(inp, function (q) { return api("GET", "/v1/vocab/suggestions?pool=" + encodeURIComponent(f.suggest) + "&q=" + encodeURIComponent(q) + (f.couple_mode ? "&couple=" + f.couple_mode : "")).then(function (r) { return (r.body && r.body.suggestions) || []; }); }, undefined, { openOnFocus: true });
          ctl.getValue = function () { return inp.value; };
        }
        var label = el("label", { text: view(f) });
        edits.push({ key: f.key, label: label, text: f.label, cur: String(cur || ""), current: function () { return String(dd ? dd.get() : ctl.getValue()).trim(); } });
        return el("div", { class: "row" }, [label, el("div", { class: "inline" }, [ctl])]);
      });
      var saveBox = m();
      function saveAll() {
        var todo = edits.filter(function (e) { return e.current() !== e.cur; });
        if (!todo.length) { say(saveBox, false, "沒有修改任何欄位"); return; }
        var chain = Promise.resolve(true);
        todo.forEach(function (e) {
          chain = chain.then(function (ok) {
            if (!ok) return false;
            var v = e.current();
            return api("PUT", "/v1/admin/members/" + id + "/amway/" + e.key, { value: v === "" ? null : v }).then(function (res) {
              if (res.status !== 200) { say(saveBox, false, e.text + "：" + errText(res)); return false; }
              e.cur = v; e.label.textContent = e.text + "：" + show(v === "" ? null : v, e.key);
              return true;
            });
          });
        });
        chain.then(function (ok) { if (ok) say(saveBox, true, "已儲存並通知會員"); });
      }
      if (d.can_manage && edits.length) rows.push(el("div", { class: "inline" }, [el("button", { type: "button", class: "btn-save", text: "儲存", onclick: saveAll }), saveBox]));
      var box2 = m(), kids = [
        el("div", { class: "hero" }, [HG.bubble("md", d.avatar_url, d.display_name || "會員")]),
        el("p", { class: "mono", text: d.member_id }),
        el("p", { text: "編號：" + d.member_numbers.map(function (n) { return n.number.indexOf(n.country) === 0 ? n.number : n.country + n.number; }).join("、") + " 狀態：" + (STATUS[d.status] || d.status) }),
        el("p", { text: "Amway：" + (d.amway_enabled ? "已勾選" : "未勾選") + (d.spouse ? "；夫妻：" + (d.spouse.display_name || "會員") : "") }),
        // 安麗新朋友與如何得知此 App（杜杜龍 2026-12-14）：只顯示，方便統計新朋友從哪裡來。
        el("p", { text: "安麗新朋友：" + (d.amway_enabled && d.amway.amway_newcomer && d.amway.amway_newcomer.value === true ? "是" : "否") + "；如何得知此 App：" + (function () {
          var r = d.amway.app_referral && d.amway.app_referral.value, t = d.amway.app_referral_detail && d.amway.app_referral_detail.value;
          return r ? show(r, "app_referral") + (t ? "（" + t + "）" : "") : "未填";
        })() })
      ].concat(rows);
      if (!d.can_manage) kids.push(el("p", { class: "help", text: "您的身分只能查詢，不能修改。" }));
      if (d.can_manage) {
        kids.push(el("div", { class: "actions" }, [
          el("button", { class: d.status === "active" ? "danger" : "primary", text: d.status === "active" ? "停權" : "解除停權", onclick: function () {
            HG.confirmDanger(d.status === "active" ? "確定要停權這位會員嗎？會立刻在所有裝置登出，且無法再登入。" : "確定要解除停權嗎？", function () {
            api("POST", "/v1/admin/members/" + id + "/status", { status: d.status === "active" ? "disabled" : "active" }).then(function (res) { if (res.status === 200) { pane.textContent = ""; detail(id); } else say(box2, false, errText(res)); });
            });
          } }),
          el("button", { class: "danger", text: "刪除會員", onclick: function () {
            HG.confirmDanger("確定要刪除這位會員嗎？帳號會立即匿名化並關閉，無法復原。", function () {
            api("POST", "/v1/admin/members/" + id + "/delete").then(function (res) {
              if (res.status === 200) { pane.textContent = ""; members(); return; }
              if (res.body && res.body.error && res.body.error.code === "reauth_required") { location.href = "/login?return_to=%2Fadmin"; return; }
              say(box2, false, errText(res));
            });
            });
          } }), box2]));
      }
      kids.push(el("div", { class: "actions" }, [el("button", { text: "← 回到列表", onclick: function () { pane.textContent = ""; members(); } })]));
      pane.appendChild(card(d.display_name || "會員", kids));
    });
  }

  // 詞庫：each suggestion vocabulary is curated on its own (edit, merge, delete); members' saved values follow.
  // 夫妻名單（杜杜龍 2026-12-11，ADR 0054–0056）：綁定、修改、連結會員、解除。名字欄一打字就列出已註冊會員、
  // 夫妻名單上的未註冊者、各 App 的未註冊人名（例如行動大學的上台者）；選會員＝連到他的帳號。
  var rankLabels = null, rankOptions = [];
  // 獎銜與職稱的英文簡稱（杜杜龍 2026-12-11，和中央 src/amway/rank-short.ts 同一份規則）：只用在顯示。
  function shortRank(t) { return String(t || "").replace(/全球獎銜/g, "GAR ").replace(/執行專才鑽石/g, "EDC").replace(/創辦人/g, "F.").replace(/\s+/g, " ").trim(); }
  function rankLabelsReady() {
    if (rankLabels) return Promise.resolve(rankLabels);
    return api("GET", "/v1/amway/field-definitions").then(function (r) {
      rankLabels = {}; rankOptions = [];
      ((r.body && r.body.fields) || []).forEach(function (f) { if (f.key === "rank") (f.options || []).forEach(function (o) { var t = o.short_label || o.label; rankLabels[o.value] = t; if (o.value !== "none") rankOptions.push({ value: o.value, label: t }); }); });
      return rankLabels;
    });
  }
  // 會員／未註冊的小圖示（杜杜龍 2026-12-11）：會員＝實心綠色人像加勾；未註冊＝灰色空心人像。
  function personIcon(member) {
    var ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("class", "pi " + (member ? "pi-mem" : "pi-guest")); svg.setAttribute("aria-hidden", "true");
    function add(tag, at) { var n = document.createElementNS(ns, tag); for (var k in at) n.setAttribute(k, at[k]); svg.appendChild(n); }
    add("circle", { cx: "10", cy: "8", r: "4" });
    add("path", { d: "M2.5 20.5c0-4.1 3.4-7 7.5-7s7.5 2.9 7.5 7" });
    if (member) add("path", { d: "M16 9.5l2.2 2.2L22.5 7.4", class: "pi-check" });
    return svg;
  }
  function personLine(p, withRank) {
    return el("div", { class: "cp-person" }, [personIcon(!!p.member_id), el("span", { class: "cp-name", text: p.name + (withRank && p.rank_label ? "（" + (p.rank_label_short || p.rank_label) + "）" : "") }), el("span", { class: "cp-tag " + (p.member_id ? "mem" : "guest"), text: p.member_id ? "會員" : (p.person_id ? "人名簿" : "未註冊") }), p.short && p.short !== p.name ? el("span", { class: "help", text: "顯示為「" + p.short + "」" }) : null]);
  }
  // One name field with person suggestions. o.get() = {name, member_id}; o.exclude() = the other field's person (not offered).
  function personField(label, init, opts) {
    opts = opts || {};
    var cur = { name: init.name || "", member_id: init.member_id || null, person_id: init.person_id || null };
    var input = el("input", { type: "text", maxlength: 50, value: cur.name, placeholder: "輸入名字，會列出會員和未註冊的人", "aria-label": label });
    var list = el("div", { class: "sg-list", role: "listbox", hidden: true }), wrap = el("div", { class: "sg" }, [input, list]);
    var picked = el("div", { class: "help" }), seq = 0, timer = null;
    function paintPicked() {
      picked.textContent = "";
      if (cur.member_id) picked.appendChild(el("div", { class: "cp-person" }, [personIcon(true), el("span", { class: "cp-tag mem", text: "會員" }), el("span", { text: "已連到會員帳號" + (cur.note ? "：" + cur.note : "") })]));
      else if (cur.person_id) picked.appendChild(el("div", { class: "cp-person" }, [personIcon(false), el("span", { class: "cp-tag guest", text: "人名簿" }), el("span", { text: "已連到人名簿上的人" + (cur.note ? "：" + cur.note : "") })]));
      else if (cur.name) picked.appendChild(el("div", { class: "cp-person" }, [personIcon(false), el("span", { class: "cp-tag guest", text: "未註冊" }), el("span", { text: "只存名字" })]));
    }
    function meta(p) {
      var bits = [p.kind === "member" ? "會員" : (p.source_label + "｜未註冊")];
      if (p.rank_label) bits.push(p.rank_label_short || p.rank_label);
      if (p.center) bits.push(p.center);
      if (p.note) bits.push(p.note);
      return bits.join("｜");
    }
    function render(items) {
      list.textContent = "";
      var ex = opts.exclude ? opts.exclude() : null;
      items = items.filter(function (p) { return !ex || !((p.member_id && p.member_id === ex.member_id) || (!p.member_id && !ex.member_id && p.name === ex.name)); });
      if (!items.length) { list.hidden = true; return; }
      items.forEach(function (p) {
        var taken = p.couple && (!opts.selfCouple || p.couple.couple_id !== opts.selfCouple);
        list.appendChild(el("button", { type: "button", role: "option", class: "pp" + (taken ? " taken" : ""), onmousedown: function (e) { e.preventDefault(); }, onclick: function () {
          if (taken) { HG.ask("「" + p.name + "」已經和別人綁定為「" + p.couple.display + "」，一個人只能在一對夫妻裡。要改的話請先到那一對解除。", function () {}, { ok: "知道了" }); return; }
          cur = { name: p.name, member_id: p.member_id, person_id: p.member_id ? null : (p.person_id || null), note: p.member_id || p.person_id ? [p.rank_label_short || p.rank_label, p.center].filter(Boolean).join("｜") : "" };
          input.value = p.name; list.hidden = true; paintPicked(); if (opts.onchange) opts.onchange();
        } }, [HG.bubble("sm", p.avatar_url, p.name), el("span", { class: "pp-main" }, [el("span", { class: "cp-person" }, [personIcon(!!p.member_id), el("b", { text: p.name })]), el("span", { class: "pp-meta", text: taken ? "已和「" + p.couple.display + "」綁定" : meta(p) })])]));
      });
      list.hidden = false;
    }
    function run() {
      var my = ++seq;
      api("GET", "/v1/admin/couples/people?q=" + encodeURIComponent(input.value.trim())).then(function (r) { if (my === seq) render((r.body && r.body.items) || []); });
    }
    if (opts.locked) { input.disabled = true; }
    else {
      input.addEventListener("input", function () {
        // Typing again drops the link to a member account: only a picked suggestion links one.
        if (cur.member_id && !opts.keepMember) cur = { name: input.value, member_id: null, person_id: null };
        else { cur.name = input.value; cur.person_id = null; }
        paintPicked(); if (opts.onchange) opts.onchange();
        clearTimeout(timer); timer = setTimeout(run, 200);
      });
      input.addEventListener("focus", run);
      input.addEventListener("blur", function () { setTimeout(function () { list.hidden = true; }, 150); });
      input.addEventListener("keydown", function (e) { if (e.key === "Enter") e.preventDefault(); if (e.key === "Escape") list.hidden = true; });
    }
    paintPicked();
    // 這個人的顯示名稱（杜杜龍 2026-12-11）：兩人各自可改，系統用 & 相連；不填就用名字。
    var shortIn = el("input", { type: "text", maxlength: 50, value: init.short || "", placeholder: "不填就用名字", "aria-label": label + "的顯示名稱" });
    shortIn.addEventListener("input", function () { if (opts.onchange) opts.onchange(); });
    shortIn.addEventListener("keydown", function (e) { if (e.key === "Enter") e.preventDefault(); });
    return { node: el("div", { class: "row" }, [el("label", { text: label }), wrap, picked].concat(opts.locked ? [el("div", { class: "help", text: "已註冊會員的名字由會員本人在會員中心修改；顯示名稱可以在這裡改。" })] : []).concat([el("label", { class: "cp-sub", text: "顯示名稱（可不填）" }), shortIn])), get: function () { return { name: input.value.trim(), member_id: cur.member_id, person_id: cur.person_id, short: shortIn.value.trim() }; } };
  }

  function couplesTab(q) {
    pane.textContent = "";
    var search = el("input", { type: "search", placeholder: "搜尋名字或顯示名稱", value: q || "", "aria-label": "搜尋夫妻" });
    var list = el("div"), box = m(), more = el("div", { class: "inline" }), cursor = null;
    function row(x) {
      var other = x.first === "a" ? "b" : "a";
      return el("div", { class: "row cp-row" }, [
        el("div", { class: "cp-title", text: x.label || x.display }),
        personLine(x[x.first], x.rank_mode === "separate"), personLine(x[other], x.rank_mode === "separate"),
        x.rank_mode === "separate"
          ? el("div", { class: "cp-rank", text: "獎銜：各自維持" })
          : el("div", { class: "cp-rank" + (x.rank ? "" : " none"), text: "共同獎銜：" + (x.rank ? (rankLabels[x.rank] || x.rank) : "未設定") }),
        x.source === "member_number" ? el("div", { class: "help", text: "相同會員編號綁定" }) : null,
        el("div", { class: "cp-tools" }, [
          el("button", { type: "button", class: "btn-edit", text: "編輯", onclick: function () { editCouple(x); } }),
          el("button", { type: "button", class: "danger", text: "解除", onclick: function () { unbind(x); } })
        ])
      ]);
    }
    function load(reset) {
      if (reset) { cursor = null; list.textContent = ""; }
      var qs = "?limit=50" + (search.value.trim() ? "&q=" + encodeURIComponent(search.value.trim()) : "") + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "");
      Promise.all([api("GET", "/v1/admin/couples" + qs), rankLabelsReady()]).then(function (r) {
        if (r[0].status !== 200) { say(box, false, errText(r[0])); return; }
        r[0].body.items.forEach(function (x) { list.appendChild(row(x)); });
        if (!list.firstChild) list.appendChild(el("p", { class: "help", text: search.value.trim() ? "找不到符合的夫妻。" : "還沒有夫妻。" }));
        cursor = r[0].body.next_cursor; more.textContent = "";
        if (cursor) more.appendChild(el("button", { type: "button", text: "載入更多", onclick: function () { load(false); } }));
      });
    }
    function unbind(x) {
      var note = x.source === "member_number" ? "這對是用相同會員編號綁定的：解除後，發起綁定的會員會換一組新的隨機編號，兩人都會收到通知。" : "";
      HG.confirmDanger("確定要解除「" + x.display + "」嗎？已經存好的上手資料不會改，之後輸入不再自動轉成夫妻；兩人各自保留目前的獎銜。" + (note ? "\n" + note : ""), function () {
        api("DELETE", "/v1/admin/couples/" + x.couple_id).then(function (res) { if (res.status === 200) { couplesTab(search.value); } else say(box, false, errText(res)); });
      }, "解除");
    }
    search.addEventListener("input", function () { clearTimeout(search._t); search._t = setTimeout(function () { load(true); }, 250); });
    pane.appendChild(card("夫妻名單", [
      el("p", { class: "help", text: "上手白金、上手鑽石一律顯示夫妻二人；會後會小組可選單人或夫妻。夫妻的獎銜可以「共用」（改一人另一人跟著改），也可以「各自維持」（名字後面用括弧顯示各自的獎銜）。" }),
      el("div", { class: "inline" }, [search, el("button", { type: "button", class: "primary", text: "＋綁定一對夫妻", onclick: function () { editCouple(null); } })]),
      box, list, more
    ]));
    load(true);
  }

  // 綁定／修改一對夫妻。兩人獎銜不同時中央回 409 award_mismatch：在這裡選共同獎銜後重送。
  function editCouple(x) {
    if (!rankLabels) { rankLabelsReady().then(function () { editCouple(x); }); return; }
    pane.textContent = "";
    var isNew = !x, first = x ? x.first : "a", box = m(), dirty = false;
    function touch() { dirty = true; preview(); }
    var A = personField("第一位名字", x ? x.a : {}, { locked: !!(x && x.a.member_id), selfCouple: x && x.couple_id, exclude: function () { return B && B.get(); }, onchange: touch });
    var B = personField("第二位名字", x ? x.b : {}, { locked: !!(x && x.b.member_id), selfCouple: x && x.couple_id, exclude: function () { return A.get(); }, onchange: touch });
    var order = el("div", { class: "tabs" }), pv = el("p", { class: "help" });
    // 共同獎銜（杜杜龍 2026-12-11）：可新增或變更；儲存時兩位已註冊的配偶一起改成這個獎銜並收到通知。
    var rankStart = x && x.rank ? x.rank : "", rankDd = HG.dropdown({ options: [{ value: "", label: x && x.rank ? "不變更" : "不設定（依兩人目前的獎銜）" }].concat(rankOptions), value: rankStart, block: true, searchable: rankOptions.length > 8, onchange: function () { touch(); } });
    // 獎銜方式（杜杜龍 2026-12-11，ADR 0057）：共用獎銜，或各自維持（可分別設定兩人的獎銜）。新綁定一定要選。
    var mode = x ? (x.rank_mode || "shared") : "", modeTabs = el("div", { class: "tabs" });
    // 起始值＝兩人現在的獎銜（共用時就是共同獎銜）；只有改過的才送出。
    var aStart = x ? (x.a.rank || "") : "", bStart = x ? (x.b.rank || "") : "";
    function ownDd(start) { return HG.dropdown({ options: [{ value: "", label: isNew ? "不設定（已註冊的用他目前的獎銜）" : "沒有獎銜" }].concat(rankOptions), value: start, block: true, searchable: rankOptions.length > 8, onchange: function () { touch(); } }); }
    var rankA = ownDd(aStart), rankB = ownDd(bStart);
    var labA = el("label", { class: "cp-sub" }), labB = el("label", { class: "cp-sub" });
    var sharedBox = el("div", { class: "row" }, [el("label", { text: "共同獎銜" }), rankDd.el, el("div", { class: "help", text: "共用：儲存後兩位已註冊的配偶都改成這個獎銜，並收到通知；還沒註冊的一方之後連上帳號時自動套用。" })]);
    var sepBox = el("div", { class: "row" }, [labA, rankA.el, labB, rankB.el, el("div", { class: "help", text: "各自維持：兩人的獎銜分開，顯示時名字後面加括弧（獎銜）。已註冊會員的獎銜在這裡改了就直接生效，並通知他本人。" })]);
    function paintMode() {
      modeTabs.textContent = "";
      [["shared", "共用獎銜"], ["separate", "各自維持獎銜"]].forEach(function (o) { modeTabs.appendChild(el("button", { type: "button", class: mode === o[0] ? "on" : "", text: o[1], onclick: function () { mode = o[0]; paintMode(); touch(); } })); });
      sharedBox.hidden = mode !== "shared"; sepBox.hidden = mode !== "separate";
    }
    function preview() {
      var a = A.get().name || "第一位", b = B.get().name || "第二位";
      order.textContent = "";
      [["a", a], ["b", b]].forEach(function (o) { order.appendChild(el("button", { type: "button", class: first === o[0] ? "on" : "", text: o[1], onclick: function () { first = o[0]; touch(); } })); });
      var sa = A.get().short || a, sb = B.get().short || b;
      if (mode === "separate") {
        var ra = rankA.get(), rb = rankB.get();
        if (ra) sa += "（" + (rankLabels[ra] || ra) + "）";
        if (rb) sb += "（" + (rankLabels[rb] || rb) + "）";
      }
      labA.textContent = a + "的獎銜"; labB.textContent = b + "的獎銜";
      pv.textContent = "顯示為：" + (first === "a" ? sa + "&" + sb : sb + "&" + sa) + "（實際以儲存後的為準）";
    }
    function back() {
      if (!dirty) { couplesTab(); return; }
      HG.ask("有修改還沒儲存，要放棄嗎？", function () { couplesTab(); }, { ok: "放棄修改", danger: true });
    }
    function body(award) {
      // 舊的「整對簡稱」一律清掉，改用兩人各自的顯示名稱。
      var a = A.get(), b = B.get(), out = { first: first, short_name: null };
      if (isNew) {
        out.a = { name: a.name, member_id: a.member_id, short: a.short || null }; out.b = { name: b.name, member_id: b.member_id, short: b.short || null };
        if (a.person_id && !a.member_id) out.a.person_id = a.person_id;
        if (b.person_id && !b.member_id) out.b.person_id = b.person_id;
      } else {
        out.a = { short: a.short || null }; out.b = { short: b.short || null };
        if (!x.a.member_id) { out.a.name = a.name; if (a.member_id) out.a.member_id = a.member_id; else if (a.person_id && a.person_id !== x.a.person_id) out.a.person_id = a.person_id; }
        if (!x.b.member_id) { out.b.name = b.name; if (b.member_id) out.b.member_id = b.member_id; else if (b.person_id && b.person_id !== x.b.person_id) out.b.person_id = b.person_id; }
      }
      out.rank_mode = mode;
      if (mode === "separate") {
        var ra = rankA.get(), rb = rankB.get();
        if (isNew ? ra : ra !== aStart) out.a.rank = ra || null;
        if (isNew ? rb : rb !== bStart) out.b.rank = rb || null;
        return out;
      }
      var picked = rankDd.get();
      if (award) out.award = award;
      else if (picked && picked !== rankStart) out.award = picked;
      return out;
    }
    function chooseAward(d) {
      var opts = [];
      (d.members || []).forEach(function (mm) { if (mm.rank && !opts.some(function (o) { return o.v === mm.rank; })) opts.push({ v: mm.rank, t: rankLabels[mm.rank] || mm.rank_label || mm.rank }); });
      if (d.couple_rank && !opts.some(function (o) { return o.v === d.couple_rank; })) opts.push({ v: d.couple_rank, t: (rankLabels[d.couple_rank] || d.couple_rank_label || d.couple_rank) + "（這對原本記著的）" });
      var pick = el("div", { class: "inline" }, opts.map(function (o) { return el("button", { type: "button", text: "用「" + o.t + "」", onclick: function () { save(o.v); } }); }).concat([el("button", { type: "button", class: "primary", text: "用較高的", onclick: function () { save("higher"); } })]));
      say(box, false, "兩人的獎銜不一樣，夫妻的獎銜要相同。請選擇夫妻共用的獎銜（會改掉另一人的，並通知他）：");
      box.appendChild(pick);
    }
    function save(award) {
      var a = A.get(), b = B.get();
      if (!a.name || !b.name) { say(box, false, "請填寫兩位的名字"); return; }
      if (!mode) { say(box, false, "請選擇夫妻的獎銜要「共用」還是「各自維持」"); return; }
      api(isNew ? "POST" : "PATCH", "/v1/admin/couples" + (isNew ? "" : "/" + x.couple_id), body(award)).then(function (res) {
        if (res.status === 200 || res.status === 201) { dirty = false; couplesTab(); return; }
        if (res.status === 409 && res.body && res.body.error && res.body.error.code === "award_mismatch") { chooseAward(res.body.error.details || {}); return; }
        say(box, false, errText(res));
      });
    }
    paintMode(); preview();
    pane.appendChild(card(isNew ? "綁定一對夫妻" : "修改夫妻：" + x.display, [
      el("p", { class: "help", text: "名字欄打字會列出會員（選了就連到他的帳號）、人名簿上的人（選了就連到人名簿，獎銜等資料以人名簿為準）、夫妻名單上和各 App 裡還沒註冊的人。灰色的人已經在另一對夫妻裡。" }),
      A.node, B.node,
      el("div", { class: "row" }, [el("label", { text: "誰的名字在前面" }), order]),
      el("div", { class: "row" }, [pv]),
      el("div", { class: "row" }, [el("label", { text: "夫妻的獎銜要共用，還是各自維持？" }), modeTabs]),
      sharedBox, sepBox,
      box,
      el("div", { class: "inline pair" }, [el("button", { type: "button", class: "danger", text: "取消", onclick: back }), el("button", { type: "button", class: "btn-save", text: "儲存", onclick: function () { save(null); } })])
    ]));
  }

  // 非會員人名簿（杜杜龍 2026-12-11，ADR 0058）：還沒註冊會員的人全生態系共用一份，欄位和會員基本資料一樣。
  // 一個人＝正式名字＋其他寫法（整份不可重複）；改名時舊名字自動變成其他寫法。已註冊時「綁定會員」把資料帶過去。
  var centerTerms = null;
  function centersReady() {
    if (centerTerms) return Promise.resolve(centerTerms);
    return api("GET", "/v1/admin/vocab/education_center").then(function (r) {
      centerTerms = ((r.body && r.body.terms) || []).map(function (t) { return t.term; });
      return centerTerms;
    });
  }
  function peopleTab(q, merged) {
    pane.textContent = "";
    var search = el("input", { type: "search", placeholder: "搜尋名字、本名或其他寫法", value: q || "", "aria-label": "搜尋人名簿" });
    var list = el("div"), box = m(), more = el("div", { class: "inline" }), cursor = null, showMerged = !!merged, which = el("div", { class: "tabs" });
    function paintWhich() {
      which.textContent = "";
      [[false, "還沒註冊的"], [true, "含已綁定會員的"]].forEach(function (o) { which.appendChild(el("button", { type: "button", class: showMerged === o[0] ? "on" : "", text: o[1], onclick: function () { showMerged = o[0]; paintWhich(); load(true); } })); });
    }
    function facts(p) {
      var bits = [];
      if (p.legal_name && p.legal_name !== p.display_name) bits.push("本名 " + p.legal_name);
      if (p.job_title && p.job_title.length) bits.push(p.job_title.map(shortRank).join("、"));
      if (p.education_system) bits.push(p.education_system);
      if (p.education_center) bits.push(p.education_center);
      if (p.join_date) bits.push(p.join_date.slice(0, 4) + " 年加入");
      if (p.non_amway) bits.push("不是 Amway 會員");
      return bits.join("｜");
    }
    function row(p) {
      var up = [];
      if (p.upline_platinum) up.push("上手白金 " + p.upline_platinum);
      if (p.upline_diamond) up.push("上手鑽石 " + p.upline_diamond);
      if (p.after_meeting_group) up.push("會後會 " + p.after_meeting_group);
      return el("div", { class: "row cp-row" }, [
        el("div", { class: "cp-person" }, [personIcon(!!p.merged_into), el("span", { class: "cp-name", text: p.display_name + (p.rank_label ? "（" + (p.rank_label_short || p.rank_label) + "）" : "") }), el("span", { class: "cp-tag " + (p.merged_into ? "mem" : "guest"), text: p.merged_into ? "已綁定會員" : "未註冊" })]),
        p.aliases && p.aliases.length ? el("div", { class: "help", text: "也寫作：" + p.aliases.join("、") }) : null,
        facts(p) ? el("div", { class: "help", text: facts(p) }) : null,
        up.length ? el("div", { class: "help", text: up.join("｜") }) : null,
        p.merged_into ? null : el("div", { class: "cp-tools" }, [
          el("button", { type: "button", class: "btn-edit", text: "編輯", onclick: function () { editPerson(p); } }),
          el("button", { type: "button", text: "綁定會員", onclick: function () { mergePerson(p); } }),
          el("button", { type: "button", class: "danger", text: "刪除", onclick: function () { remove(p); } })
        ])
      ]);
    }
    function load(reset) {
      if (reset) { cursor = null; list.textContent = ""; }
      var qs = "?limit=50" + (search.value.trim() ? "&q=" + encodeURIComponent(search.value.trim()) : "") + (showMerged ? "&merged=1" : "") + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "");
      Promise.all([api("GET", "/v1/admin/people" + qs), rankLabelsReady()]).then(function (r) {
        if (r[0].status !== 200) { say(box, false, errText(r[0])); return; }
        r[0].body.people.forEach(function (p) { list.appendChild(row(p)); });
        if (!list.firstChild) list.appendChild(el("p", { class: "help", text: search.value.trim() ? "找不到符合的人。" : "人名簿上還沒有人。" }));
        cursor = r[0].body.next_cursor; more.textContent = "";
        if (cursor) more.appendChild(el("button", { type: "button", text: "載入更多", onclick: function () { load(false); } }));
      });
    }
    function remove(p) {
      HG.confirmDanger("確定要永久刪除「" + p.display_name + "」嗎？人名簿上他的資料（含其他寫法）全部刪掉、救不回來；夫妻名單只留名字，已經存好的上手資料不會改。", function () {
        api("DELETE", "/v1/admin/people/" + p.person_id).then(function (res) { if (res.status === 200) peopleTab(search.value, showMerged); else say(box, false, errText(res)); });
      }, "永久刪除");
    }
    search.addEventListener("input", function () { clearTimeout(search._t); search._t = setTimeout(function () { load(true); }, 250); });
    pane.appendChild(card("非會員人名簿", [
      el("p", { class: "help", text: "還沒註冊會員的人（上台者、上手、配偶…）全生態系共用這一份，欄位和會員基本資料一樣，每個欄位都可以空白。名字與「其他寫法」整份不可重複；會員在上手欄位打了其他寫法，會自動存成正式名字。" }),
      el("div", { class: "inline" }, [search, el("button", { type: "button", class: "primary", text: "＋新增一位", onclick: function () { editPerson(null); } })]),
      which, box, list, more
    ]));
    paintWhich(); load(true);
  }

  function editPerson(x) {
    if (!rankLabels || !centerTerms) { Promise.all([rankLabelsReady(), centersReady()]).then(function () { editPerson(x); }); return; }
    pane.textContent = "";
    var isNew = !x, box = m(), dirty = false;
    x = x || {};
    function touch() { dirty = true; }
    function text(label, val, ph, help, max) {
      var i = el("input", { type: "text", maxlength: max || 50, value: val || "", placeholder: ph || "", "aria-label": label });
      i.addEventListener("input", touch);
      i.addEventListener("keydown", function (e) { if (e.key === "Enter") e.preventDefault(); });
      return { i: i, node: el("div", { class: "row" }, [el("label", { text: label }), i].concat(help ? [el("div", { class: "help", text: help })] : [])) };
    }
    var name = text("名字（正式名字）", x.display_name, "例如 林史丹", isNew ? "" : "改名時，舊名字會自動加進「其他寫法」，已存的上手資料與夫妻名單跟著換成新名字。");
    var al = el("textarea", { rows: 3, maxlength: 1100, placeholder: "一行一個，或用「、」隔開，例如：史丹利、Stanley", "aria-label": "其他寫法" });
    al.value = (x.aliases || []).join("\n"); al.addEventListener("input", touch);
    var legal = text("本名", x.legal_name);
    var job = text("職稱（可以多個，用「、」隔開）", (x.job_title || []).join("、"), "例如 講師、主持人", null, 300);
    var rankDd = HG.dropdown({ options: [{ value: "", label: "沒有獎銜" }].concat(rankOptions), value: x.rank || "", block: true, searchable: rankOptions.length > 8, onchange: touch });
    var sys = text("系統", x.education_system);
    var centerOpts = [{ value: "", label: "未填" }, { value: "無", label: "無" }].concat(centerTerms.filter(function (t) { return t !== "無"; }).map(function (t) { return { value: t, label: t }; }));
    if (x.education_center && !centerOpts.some(function (o) { return o.value === x.education_center; })) centerOpts.push({ value: x.education_center, label: x.education_center });
    var center = HG.dropdown({ options: centerOpts, value: x.education_center || "", block: true, searchable: centerOpts.length > 8, onchange: touch });
    var plat = text("上手白金", x.upline_platinum, "名字或夫妻，也可以填「同上」");
    var dia = text("上手鑽石", x.upline_diamond, "名字或夫妻，也可以填「同上」");
    var amg = text("會後會白金小組", x.after_meeting_group, "名字，或「無」「不固定」");
    var join = text("加入年份", x.join_date, "例如 2015，或 2015-03-01", "只知道年份就填年份；之後綁定成會員時要帶入加入日期，需要完整日期。", 10);
    var nonAmway = !!x.non_amway;
    var na = el("button", { type: "button", class: "chk", role: "checkbox", "aria-checked": nonAmway ? "true" : "false", onclick: function () { nonAmway = !nonAmway; na.setAttribute("aria-checked", nonAmway ? "true" : "false"); touch(); } }, [el("span", { class: "box" }), el("span", { text: "不是 Amway 會員" })]);
    function body() {
      return {
        display_name: name.i.value.trim(),
        aliases: al.value.split(/[\n,，、]+/).map(function (t) { return t.trim(); }).filter(Boolean),
        legal_name: legal.i.value.trim() || null,
        job_title: job.i.value.trim() || null,
        rank: rankDd.get() || null,
        education_system: sys.i.value.trim() || null,
        education_center: center.get() || null,
        upline_platinum: plat.i.value.trim() || null,
        upline_diamond: dia.i.value.trim() || null,
        after_meeting_group: amg.i.value.trim() || null,
        join_date: join.i.value.trim() || null,
        non_amway: nonAmway
      };
    }
    var start = body();
    function back() {
      if (!dirty) { peopleTab(); return; }
      HG.ask("有修改還沒儲存，要放棄嗎？", function () { peopleTab(); }, { ok: "放棄修改", danger: true });
    }
    function save() {
      var b = body(), send = b;
      if (!b.display_name) { say(box, false, "請填寫名字"); return; }
      if (!isNew) {
        // 只送改過的欄位（沒改的不重新檢查）。
        send = {};
        Object.keys(b).forEach(function (k) { if (JSON.stringify(b[k]) !== JSON.stringify(start[k])) send[k] = b[k]; });
        if (!Object.keys(send).length) { dirty = false; peopleTab(); return; }
      }
      api(isNew ? "POST" : "PUT", "/v1/admin/people" + (isNew ? "" : "/" + x.person_id), send).then(function (res) {
        if (res.status === 200 || res.status === 201) { dirty = false; peopleTab(); return; }
        say(box, false, errText(res));
      });
    }
    pane.appendChild(card(isNew ? "新增一位（人名簿）" : "修改：" + x.display_name, [
      name.node,
      el("div", { class: "row" }, [el("label", { text: "其他寫法" }), al, el("div", { class: "help", text: "同一個人的其他寫法（簡稱、英文名、常見錯字）。會員在上手欄位打這些寫法，會自動存成正式名字。" })]),
      legal.node, job.node,
      el("div", { class: "row" }, [el("label", { text: "獎銜" }), rankDd.el]),
      sys.node,
      el("div", { class: "row" }, [el("label", { text: "中心" }), center.el]),
      plat.node, dia.node, amg.node, join.node,
      el("div", { class: "row" }, [na]),
      box,
      el("div", { class: "inline pair" }, [el("button", { type: "button", class: "danger", text: "取消", onclick: back }), el("button", { type: "button", class: "btn-save", text: "儲存", onclick: save })])
    ]));
  }

  // 綁定會員：這個人已經註冊時，把人名簿上的他綁到會員帳號（不能復原）；勾選的欄位用人名簿的資料蓋掉會員的。
  function mergePerson(p) {
    pane.textContent = "";
    var box = m(), target = null, seq = 0, timer = null;
    var input = el("input", { type: "text", maxlength: 50, placeholder: "輸入會員名字", "aria-label": "要綁定的會員" });
    var sl = el("div", { class: "sg-list", role: "listbox", hidden: true }), picked = el("div", { class: "help", text: "還沒選會員" });
    function metaOf(x) { return [x.rank_label_short || x.rank_label, x.center].filter(Boolean).join("｜"); }
    function run() {
      var my = ++seq, q = input.value.trim();
      if (!q) { sl.hidden = true; return; }
      api("GET", "/v1/admin/couples/people?q=" + encodeURIComponent(q)).then(function (r) {
        if (my !== seq) return;
        var items = ((r.body && r.body.items) || []).filter(function (x) { return x.member_id; });
        sl.textContent = "";
        items.forEach(function (x) {
          sl.appendChild(el("button", { type: "button", role: "option", class: "pp", onmousedown: function (e) { e.preventDefault(); }, onclick: function () {
            target = x; input.value = x.name; sl.hidden = true;
            picked.textContent = "要綁定：" + x.name + (metaOf(x) ? "（" + metaOf(x) + "）" : "");
          } }, [HG.bubble("sm", x.avatar_url, x.name), el("span", { class: "pp-main" }, [el("b", { text: x.name }), el("span", { class: "pp-meta", text: metaOf(x) || "會員" })])]));
        });
        sl.hidden = !items.length;
      });
    }
    input.addEventListener("input", function () { target = null; picked.textContent = "還沒選會員"; clearTimeout(timer); timer = setTimeout(run, 200); });
    input.addEventListener("blur", function () { setTimeout(function () { sl.hidden = true; }, 150); });
    input.addEventListener("keydown", function (e) { if (e.key === "Enter") e.preventDefault(); });
    var FIELDS = [["legal_name", "本名", p.legal_name], ["job_title", "職稱", (p.job_title || []).join("、")], ["rank", "獎銜", p.rank_label_short || p.rank_label || p.rank], ["education_system", "系統", p.education_system], ["education_center", "中心", p.education_center], ["upline_platinum", "上手白金", p.upline_platinum], ["upline_diamond", "上手鑽石", p.upline_diamond], ["after_meeting_group", "會後會白金小組", p.after_meeting_group], ["join_date", "加入日期", p.join_date], ["non_amway", "不是 Amway 會員", p.non_amway ? "是" : ""]];
    var take = {}, checks = el("div");
    FIELDS.forEach(function (f) {
      if (!f[2]) return;
      var yearOnly = f[0] === "join_date" && !/^\d{4}-\d{2}-\d{2}$/.test(f[2]);
      var b = el("button", { type: "button", class: "chk", role: "checkbox", "aria-checked": "false", disabled: yearOnly, onclick: function () { take[f[0]] = !take[f[0]]; b.setAttribute("aria-checked", take[f[0]] ? "true" : "false"); } }, [el("span", { class: "box" }), el("span", { text: f[1] + "：" + f[2] + (yearOnly ? "（只有年份，不能帶入）" : "") })]);
      checks.appendChild(el("div", null, [b]));
    });
    function go() {
      if (!target) { say(box, false, "請先選要綁定的會員"); return; }
      var keys = Object.keys(take).filter(function (k) { return take[k]; });
      HG.confirmDanger("確定把人名簿上的「" + p.display_name + "」綁定到會員「" + target.name + "」嗎？綁定後不能復原：" + (keys.length ? "勾選的資料會蓋掉會員自己的，" : "") + "人名簿上這個人的資料會清掉，夫妻名單改連到這位會員。", function () {
        api("POST", "/v1/admin/people/" + p.person_id + "/merge", { member_id: target.member_id, take_from_person: keys }).then(function (res) { if (res.status === 200) peopleTab(); else say(box, false, errText(res)); });
      }, "綁定");
    }
    pane.appendChild(card("綁定會員：" + p.display_name, [
      el("p", { class: "help", text: "這個人已經註冊成會員時，把人名簿上的他綁到會員帳號。勾選的資料用人名簿的蓋掉會員的；沒勾的保留會員自己的。" }),
      el("div", { class: "row" }, [el("label", { text: "要綁定的會員" }), el("div", { class: "sg" }, [input, sl]), picked]),
      el("div", { class: "row" }, [el("label", { text: "要帶到會員的資料" }), checks.firstChild ? checks : el("p", { class: "help", text: "人名簿上沒有可以帶的資料。" })]),
      box,
      el("div", { class: "inline pair" }, [el("button", { type: "button", class: "danger", text: "取消", onclick: function () { peopleTab(); } }), el("button", { type: "button", class: "btn-save", text: "綁定", onclick: go })])
    ]));
  }

  function vocab(poolKey, keepY) {
    api("GET", "/v1/admin/vocab").then(function (r) {
      if (r.status !== 200) { pane.appendChild(card("關聯詞", [el("p", { class: "msg bad", text: errText(r) })])); return; }
      var pools = r.body.pools, cur = poolKey || pools[0].pool, bar = el("div", { class: "tabs" });
      pools.forEach(function (p) { bar.appendChild(el("button", { class: p.pool === cur ? "on" : "", text: p.label + "（" + p.terms + (p.pending ? "，待核可 " + p.pending : "") + "）", onclick: function () { pane.textContent = ""; vocab(p.pool); } })); });
      pane.appendChild(el("h1", { text: "關聯詞" }));
      pane.appendChild(el("p", { class: "help", text: "會員在自由輸入欄位打過的詞，會自動收進對應的關聯詞，之後輸入時當作關聯詞顯示。這裡可以分開管理每一組關聯詞：編輯詞（已填寫的會員資料會一起改）、勾選多個合併成一個、刪除（只從建議中移除，不影響會員已填的內容）。" }));
      pane.appendChild(bar);
      api("GET", "/v1/admin/vocab/" + cur).then(function (t) {
        var terms = t.body.terms, box = m(), picked = {};
        // Reloading after an edit, merge or delete keeps the page where it was (no jump back to the top).
        function reload() { var y = window.scrollY; pane.textContent = ""; vocab(cur, y); }
        function done(res) { if (res.status === 200) reload(); else say(box, false, errText(res)); }
        var add = el("input", { type: "text", placeholder: "新增一個詞", maxlength: 100 });
        var into = el("input", { type: "text", placeholder: "合併後的詞", maxlength: 100 });
        var ordered = !!t.body.ordered;
        // The buttons sit on the left in fixed places and the term on the right; ▲▼ move the row where it is (no reload, the page
        // keeps its place), saved one request after another in the background, so the owner can tap again and again.
        var rowsBox = el("div"), saving = Promise.resolve();
        function move(i, dir) {
          var j = i + dir; if (j < 0 || j >= terms.length) return;
          var before = rowsBox.children[i], top0 = before ? before.getBoundingClientRect().top : null;
          var x = terms[i]; terms[i] = terms[j]; terms[j] = x;
          paint();
          // The page follows the moved row, so it stays under the finger: the same spot can be tapped again and again.
          var after = rowsBox.children[j];
          if (top0 !== null && after) window.scrollBy(0, after.getBoundingClientRect().top - top0);
          saving = saving.then(function () { return api("POST", "/v1/admin/vocab/" + cur + "/move", { term: x.term, direction: dir < 0 ? "up" : "down" }); }).then(function (res) { if (res.status !== 200) say(box, false, errText(res)); });
        }
        function rowOf(x, i) {
          var chk = el("button", { type: "button", class: "chk", role: "checkbox", "aria-checked": picked[x.term] ? "true" : "false", "aria-label": "選取 " + x.term, onclick: function () {
            picked[x.term] = !picked[x.term]; chk.setAttribute("aria-checked", picked[x.term] ? "true" : "false");
          } }, [el("span", { class: "box" })]);
          var tools = [];
          if (ordered) {
            tools.push(el("button", { type: "button", class: "small", text: "▲", "aria-label": "上移 " + x.term, disabled: i === 0, onclick: function () { move(i, -1); } }));
            tools.push(el("button", { type: "button", class: "small", text: "▼", "aria-label": "下移 " + x.term, disabled: i === terms.length - 1, onclick: function () { move(i, 1); } }));
          }
          tools.push(el("button", { class: "btn-edit", text: "編輯", onclick: function () {
            HG.ask("把「" + x.term + "」改成：", function (to) { if (to !== x.term) api("POST", "/v1/admin/vocab/" + cur + "/rename", { from: x.term, to: to }).then(done); }, { input: x.term, ok: "儲存" });
          } }));
          tools.push(el("button", { class: "danger", text: "刪除", onclick: function () {
            HG.ask("從建議中刪除「" + x.term + "」？", function () { api("POST", "/v1/admin/vocab/" + cur + "/delete", { term: x.term }).then(done); }, { note: "會員已填的內容不會被改。", ok: "刪除", danger: true });
          } }));
          if (cur === "education_system") tools.push(el("button", { class: x.hglobal ? "primary" : "", text: x.hglobal ? "✓ 代表 H-Global1985" : "標示為 H-Global1985", onclick: function () {
            api("POST", "/v1/admin/vocab/education_system/hglobal", { term: x.term, hglobal: !x.hglobal }).then(done);
          } }));
          return el("div", { class: "row vocab-row" }, [el("div", { class: "vocab-tools" }, tools), el("div", { class: "vocab-name" }, [el("strong", { text: (ordered ? (i + 1) + ". " : "") + x.term }), el("div", { class: x.pending ? "help warn" : "help", text: x.pending ? "待核可（" + (x.suggested_by || "服務") + " 建議）" : "使用 " + x.uses + " 次" })]), chk]);
        }
        function paint() {
          rowsBox.textContent = "";
          if (!terms.length) { rowsBox.appendChild(el("p", { class: "help", text: "這組關聯詞還沒有詞。" })); return; }
          terms.forEach(function (x, i) { rowsBox.appendChild(rowOf(x, i)); });
        }
        paint();
        pane.appendChild(card(t.body.label + "（" + terms.length + " 個詞）", [
          t.body.closed ? el("p", { class: "help", text: "這一組是會員資料頁「" + t.body.label + "」下拉選單的清單：會員只能從這裡選，不會自動新增；用 ▲▼ 調整順序，改了立刻生效。" }) : null,
          cur === "education_system" ? el("p", { class: "help", text: "標示為「代表寰宇」的詞：會員填這個詞又填了「地區教育中心」時，中心與獎銜需要由相同中心的審核員審核；只填系統不需審核。" }) : null,
          el("div", { class: "inline" }, [add, el("button", { class: "primary", text: "新增", onclick: function () { api("POST", "/v1/admin/vocab/" + cur + "/add", { term: add.value }).then(done); } })]),
          el("div", { class: "inline" }, [into, el("button", { text: "把勾選的合併成這個詞", onclick: function () {
            var froms = Object.keys(picked).filter(function (k) { return picked[k]; });
            if (!froms.length) { say(box, false, "請先勾選要合併的詞"); return; }
            if (!into.value.trim()) { say(box, false, "請輸入合併後的詞"); return; }
            api("POST", "/v1/admin/vocab/" + cur + "/merge", { froms: froms, into: into.value.trim() }).then(done);
          } })]),
          box
        , rowsBox]));
        if (keepY) window.scrollTo(0, keepY);
      });
    });
  }

  // 欄位順序: the order of the fields on every member's page (per group), set once for everyone.
  function layoutTab() {
    api("GET", "/v1/admin/profile-layout").then(function (r) {
      if (r.status !== 200) { pane.appendChild(card("欄位順序", [el("p", { class: "msg bad", text: errText(r) })])); return; }
      var groups = r.body.groups, box = m();
      pane.appendChild(el("h1", { text: "欄位順序" }));
      pane.appendChild(el("p", { class: "help", text: "設定「基本資料」「聯絡與地區」「Amway 專區」每個欄位由上到下的順序，全體會員的資料頁、公開頁和 App 都會照這個順序顯示。按 ▲ ▼ 調整，最後按「儲存順序」。學歷、生日、會員編號的位置固定。" }));
      groups.forEach(function (g) {
        var list = el("div");
        function paint() {
          list.textContent = "";
          g.fields.forEach(function (f, i) {
            list.appendChild(el("div", { class: "row" }, [el("div", { class: "row-head" }, [el("strong", { text: (i + 1) + ". " + f.label }), el("div", { class: "row-tools" }, [
              el("button", { type: "button", class: "small", text: "▲", "aria-label": "上移 " + f.label, disabled: i === 0, onclick: function () { var t = g.fields[i - 1]; g.fields[i - 1] = f; g.fields[i] = t; paint(); } }),
              el("button", { type: "button", class: "small", text: "▼", "aria-label": "下移 " + f.label, disabled: i === g.fields.length - 1, onclick: function () { var t = g.fields[i + 1]; g.fields[i + 1] = f; g.fields[i] = t; paint(); } })
            ])])]));
          });
        }
        paint();
        pane.appendChild(card(g.label, [list]));
      });
      pane.appendChild(el("div", { class: "actions" }, [
        el("button", { type: "button", class: "btn-save", text: "儲存順序", onclick: function () {
          var order = {}; groups.forEach(function (g) { order[g.group] = g.fields.map(function (f) { return f.key; }); });
          api("PUT", "/v1/admin/profile-layout", { order: order }).then(function (res) { say(box, res.status === 200, res.status === 200 ? "已儲存，全體會員立即套用" : errText(res)); });
        } }),
        el("button", { type: "button", text: "恢復預設順序", onclick: function () {
          HG.confirmDanger("恢復成系統預設的順序？全體會員的資料頁、公開頁和各 App 會立刻改回預設順序，目前的排法不會保留。", function () {
            api("PUT", "/v1/admin/profile-layout", { order: null }).then(function (res) { if (res.status === 200) { pane.textContent = ""; layoutTab(); } else say(box, false, errText(res)); });
          });
        } }), box
      ]));
    });
  }

  // 社群平台: the platforms a member can pick for a social link (name, order, icon). Icons are shrunk in the page first.
  // 獎銜徽章: the badge picture of each rank in every badge set (獎章版本, ADR 0048), shared by every App (they read badge_url
  // from the API; each member sees the set they chose, the default otherwise). Pictures are stored exactly as uploaded (never
  // recompressed). Uploading measures where the artwork sits (the transparent top, bottom, left and right are ignored) and sends that range
  // along, so the Apps can place their sparkle effect on the artwork. A new rank added later shows up here to get its pictures.
  var badgeSet = null;
  function badgesAdmin(keepY) {
    api("GET", "/v1/admin/rank-badges" + (badgeSet ? "?set=" + encodeURIComponent(badgeSet) : "")).then(function (r) {
      if (r.status !== 200) { pane.appendChild(card("獎銜徽章", [el("p", { class: "msg bad", text: errText(r) })])); return; }
      var set = r.body.set, ranks = r.body.ranks, box = m(), have = ranks.filter(function (x) { return x.badge_url; }).length;
      badgeSet = set;
      function reload() { var y = window.scrollY; pane.textContent = ""; badgesAdmin(y); }
      // 獎章「真實寬度」（串接指令 2026-12-09.15）：實拍版的獎章是斜放的，取本體（透明度 > 64）的最小外接斜矩形，
      // 比較接近水平的那一邊就是獎章本身從左到右的寬度。
      function plateWidth(pts) {
        pts.sort(function (p, q) { return p[0] - q[0] || p[1] - q[1]; });
        function cr(o, a, b) { return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]); }
        var lo = [], up = [], i;
        for (i = 0; i < pts.length; i++) { while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], pts[i]) <= 0) lo.pop(); lo.push(pts[i]); }
        for (i = pts.length - 1; i >= 0; i--) { while (up.length >= 2 && cr(up[up.length - 2], up[up.length - 1], pts[i]) <= 0) up.pop(); up.push(pts[i]); }
        var H = lo.slice(0, -1).concat(up.slice(0, -1)), best = 0, area = Infinity;
        for (i = 0; i < H.length; i++) {
          var p = H[i], q = H[(i + 1) % H.length], ex = q[0] - p[0], ey = q[1] - p[1], n = Math.sqrt(ex * ex + ey * ey);
          if (!n) continue;
          var ux = ex / n, uy = ey / n, a1 = Infinity, a2 = -Infinity, b1 = Infinity, b2 = -Infinity;
          for (var j = 0; j < H.length; j++) { var u = H[j][0] * ux + H[j][1] * uy, v = -H[j][0] * uy + H[j][1] * ux; if (u < a1) a1 = u; if (u > a2) a2 = u; if (v < b1) b1 = v; if (v > b2) b2 = v; }
          var wu = a2 - a1, wv = b2 - b1;
          if (wu * wv < area) { area = wu * wv; best = Math.abs(ux) >= Math.abs(uy) ? wu : wv; }
        }
        return Math.round(best) + 1;
      }
      function measure(file, cb) {
        var img = new Image(), url = URL.createObjectURL(file);
        img.onload = function () {
          URL.revokeObjectURL(url);
          var w = img.naturalWidth, h = img.naturalHeight;
          if (!w || !h || w > 4000 || h > 4000) { cb(null, "圖片尺寸不正確（每邊 1～4000），這張是 " + w + "×" + h); return; }
          var c = document.createElement("canvas"); c.width = w; c.height = h;
          var g = c.getContext("2d"); g.drawImage(img, 0, 0);
          var px = g.getImageData(0, 0, w, h).data, top = -1, bottom = -1, left = w, right = 0, edge = [], ft = -1, fb = -1, fl = w, fr = 0;
          for (var y = 0; y < h; y++) {
            var a = -1, z = -1;
            for (var x = 0; x < w; x++) {
              var al = px[(y * w + x) * 4 + 3];
              if (al > 0) { if (ft < 0) ft = y; fb = y + 1; if (x < fl) fl = x; if (x + 1 > fr) fr = x + 1; }
              if (al > 64) { if (top < 0) top = y; bottom = y + 1; if (x < left) left = x; if (x + 1 > right) right = x + 1; if (a < 0) a = x; z = x; }
            }
            if (a >= 0) { edge.push([a, y]); edge.push([z, y]); }
          }
          if (top < 0) { cb(null, "這張圖片全部是透明的"); return; }
          cb({ top: top, bottom: bottom, left: left, right: right, plate: plateWidth(edge) || right - left, full: { left: fl, top: ft, right: fr, bottom: fb } });
        };
        img.onerror = function () { URL.revokeObjectURL(url); cb(null, "這個檔案無法讀取，請用 PNG"); };
        img.src = url;
      }
      // 獎章顯示標準（串接指令 2026-12-09.15，和各 App 相同）：只露出本體（陰影與透明空白不算）；獎章本身沿斜邊的真實寬度
      // （plate_width）顯示成這套樣式的 plate_display（實拍版 34、平面版 40、2016 版 54），高度照比例，最高 80（超過就等比例縮小）；
      // 放在寬 60 的固定欄位裡左右、上下置中，不溢出、不被切掉。圖檔本身不裁切。
      // 2026-12-09.16 起完整顯示含陰影：外框是本體大小（排版用），但不隱藏超出部分，本體外的半透明陰影畫在外框外；不擋點擊。
      function badgePic(url, b, alt) {
        var MAXH = 80, box = el("div", { class: "adm-badge", role: "img", "aria-label": alt });
        var img = el("img", { src: url, alt: "" });
        if (b && b.width > 0 && b.height > 0 && b.art_right > b.art_left && b.art_bottom > b.art_top) {
          var bw = b.art_right - b.art_left, bh = b.art_bottom - b.art_top, k = (b.plate_display || 48) / (b.plate_width || bw);
          if (bh * k > MAXH) k = MAXH / bh;
          var clip = el("div", { class: "adm-badge-body" });
          clip.style.width = Math.round(bw * k) + "px"; clip.style.height = Math.round(bh * k) + "px";
          img.style.width = b.width * k + "px"; img.style.height = b.height * k + "px"; img.style.left = -b.art_left * k + "px"; img.style.top = -b.art_top * k + "px";
          clip.appendChild(img); box.appendChild(clip);
        } else { img.className = "adm-badge-whole"; box.appendChild(img); }
        return box;
      }
      function rowFor(x) {
        var file = el("input", { type: "file", accept: "image/png", hidden: true, "aria-label": "選擇 " + x.label + " 的徽章圖" });
        file.addEventListener("change", function () {
          var f = file.files && file.files[0]; if (!f) return;
          if (f.size > 4 * 1024 * 1024) { say(box, false, "圖片太大（上限 4 MB）"); return; }
          measure(f, function (art, why) {
            if (!art) { say(box, false, why); return; }
            fetch("/v1/admin/rank-badges/" + encodeURIComponent(x.value) + "?set=" + encodeURIComponent(set) + "&art_top=" + art.top + "&art_bottom=" + art.bottom + "&art_left=" + art.left + "&art_right=" + art.right + "&plate_width=" + art.plate + "&full_left=" + art.full.left + "&full_top=" + art.full.top + "&full_right=" + art.full.right + "&full_bottom=" + art.full.bottom, { method: "PUT", credentials: "same-origin", headers: { "content-type": "image/png" }, body: f })
              .then(function (res) { return res.json().catch(function () { return null; }).then(function (body) { return { status: res.status, body: body }; }); })
              .then(function (res) { if (res.status === 200) reload(); else say(box, false, errText(res)); });
          });
        });
        var tools = [
          el("button", { type: "button", class: "small", text: x.badge_url ? "更換圖片" : "上傳圖片", onclick: function () { file.click(); } }),
          x.badge_url ? el("button", { type: "button", class: "small danger", text: "移除", onclick: function () {
            HG.confirmDanger("移除「" + x.label + "」在這個版本的徽章？圖片會刪除，選這個版本的會員改看預設版本的圖。", function () {
              api("DELETE", "/v1/admin/rank-badges/" + encodeURIComponent(x.value) + "?set=" + encodeURIComponent(set)).then(function (res) { if (res.status === 200) reload(); else say(box, false, errText(res)); });
            }, "移除");
          } }) : null,
          file
        ];
        var pic = x.badge_url ? badgePic(x.badge_url, x.badge, x.label + " 徽章") : x.fallback ? badgePic(x.fallback, x.fallback_badge, x.label + " 徽章（預設版本）") : el("div", { class: "adm-badge none", text: "無" });
        var info = x.badge ? "圖片 " + x.badge.width + "×" + x.badge.height + "｜圖案範圍 上下 " + x.badge.art_top + "–" + x.badge.art_bottom + "、左右 " + x.badge.art_left + "–" + x.badge.art_right + "｜真實寬度 " + x.badge.plate_width : x.fallback ? "這個版本沒有圖，顯示預設版本的圖" : "沒有徽章";
        return el("div", { class: "row vocab-row" }, [el("div", { class: "vocab-tools" }, tools), el("div", { class: "vocab-name" }, [el("strong", { text: x.label }), el("div", { class: "help", text: "編號 " + x.value + (x.label_en ? "｜英文 " + x.label_en : "") }), el("div", { class: "help", text: info })]), pic]);
      }
      pane.appendChild(el("h1", { text: "獎銜徽章" }));
      pane.appendChild(el("p", { class: "help", text: "每個獎銜的徽章圖有好幾個版本，所有 App 都讀取這裡的圖（App 不自己存圖）。會員可以在 App 裡選自己喜歡的版本，沒選就看「預設」那一版。圖片要求：PNG、透明背景、每邊不超過 4000、不超過 4 MB；圖片照原檔保存、不壓縮，上傳時會自動量出圖案的上下範圍。某個版本沒有某個獎銜的圖時，會顯示預設版本的圖。新增獎銜後，請在這裡替它上傳徽章。" }));
      if (!r.body.storage) pane.appendChild(el("p", { class: "msg bad", text: "圖庫（R2）尚未啟用，無法上傳。" }));
      pane.appendChild(el("div", { class: "inline" }, r.body.sets.map(function (s2) {
        return el("button", { type: "button", class: "small" + (s2.id === set ? " primary" : ""), "aria-pressed": s2.id === set ? "true" : "false", text: s2.label + (s2.is_default ? "（預設）" : ""), onclick: function () { badgeSet = s2.id; reload(); } });
      })));
      pane.appendChild(card("獎銜（這個版本 " + have + " 個有徽章，共 " + ranks.length + " 個）", [box].concat(ranks.map(rowFor))));
      if (keepY) window.scrollTo(0, keepY);
    });
  }

  function socialAdmin() {
    api("GET", "/v1/admin/social-platforms").then(function (r) {
      if (r.status !== 200) { pane.appendChild(card("社群平台", [el("p", { class: "msg bad", text: errText(r) })])); return; }
      var list = r.body.platforms, box = m();
      function reload() { pane.textContent = ""; socialAdmin(); }
      function done(res) { if (res.status === 200) reload(); else say(box, false, errText(res)); }
      function shrink(file, size, cb) {
        var img = new Image(), url = URL.createObjectURL(file);
        img.onload = function () {
          var side = Math.min(img.naturalWidth, img.naturalHeight), c = document.createElement("canvas"); c.width = size; c.height = size;
          c.getContext("2d").drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, size, size);
          URL.revokeObjectURL(url);
          var tries = [["image/png", undefined], ["image/webp", 0.8], ["image/jpeg", 0.7]];
          (function next(i) { c.toBlob(function (b) { if (b && (b.size <= 32 * 1024 || i === tries.length - 1)) cb(b); else next(i + 1); }, tries[i][0], tries[i][1]); })(0);
        };
        img.onerror = function () { URL.revokeObjectURL(url); cb(null); };
        img.src = url;
      }
      pane.appendChild(el("h1", { text: "社群平台" }));
      pane.appendChild(el("p", { class: "help", text: "會員在名片上新增連結時可以選的平台。按 ▲ ▼ 調整順序後按「儲存順序」；可以改名稱、換圖示（會自動縮小）、刪除（已建立的連結會保留，改顯示通用連結圖示）。「自定義」讓會員自己上傳小圖示，不能刪除。" }));
      var add = el("input", { type: "text", maxlength: 30, placeholder: "新增一個平台（名稱）", "aria-label": "新平台名稱" });
      var card1 = el("section", { class: "card" }, [el("h2", { text: "平台（" + list.length + "）" })]);
      function repaint() {
        card1.textContent = ""; card1.appendChild(el("h2", { text: "平台（" + list.length + "）" }));
        list.forEach(function (p, i) { card1.appendChild(buildRow(p, i)); });
      }
      function buildRow(p, i) {
        var file = el("input", { type: "file", accept: "image/*", hidden: true, "aria-label": "選擇圖示" });
        file.addEventListener("change", function () {
          var f = file.files && file.files[0]; if (!f) return;
          shrink(f, 96, function (b) {
            if (!b) { say(box, false, "這個檔案無法讀取"); return; }
            fetch("/v1/admin/social-platforms/" + encodeURIComponent(p.key) + "/icon", { method: "PUT", credentials: "same-origin", headers: { "content-type": b.type }, body: b }).then(function (x) { return x.text().then(function (t) { done({ status: x.status, body: t ? JSON.parse(t) : null }); }); });
          });
        });
        function swapWith(j) { var t = list[j]; list[j] = list[i]; list[i] = t; repaint(); }
        var tools = [
          el("button", { type: "button", class: "small", text: "▲", "aria-label": "上移 " + p.name, disabled: i === 0, onclick: function () { swapWith(i - 1); } }),
          el("button", { type: "button", class: "small", text: "▼", "aria-label": "下移 " + p.name, disabled: i === list.length - 1, onclick: function () { swapWith(i + 1); } }),
          el("button", { type: "button", class: "small", text: "改名", onclick: function () { HG.ask("平台名稱：", function (n) { if (n !== p.name) api("PUT", "/v1/admin/social-platforms/" + encodeURIComponent(p.key), { name: n }).then(done); }, { input: p.name, ok: "儲存" }); } }),
          el("button", { type: "button", class: "small", text: "換圖示", onclick: function () { file.click(); } }),
          p.uploaded_icon ? el("button", { type: "button", class: "small", text: "還原預設圖示", onclick: function () { api("DELETE", "/v1/admin/social-platforms/" + encodeURIComponent(p.key) + "/icon").then(done); } }) : null,
          p.custom ? null : el("button", { type: "button", class: "small danger", text: "刪除", onclick: function () { HG.confirmDanger("刪除「" + p.name + "」這個平台？刪除後無法復原；會員已建立的 " + p.links + " 個連結會保留，改顯示通用連結圖示。", function () { api("DELETE", "/v1/admin/social-platforms/" + encodeURIComponent(p.key)).then(done); }, "刪除"); } }),
          file
        ];
        return el("div", { class: "row" }, [el("div", { class: "inline" }, [el("img", { class: "adm-ico", src: p.icon_url, alt: "" }), el("strong", { text: p.name }), el("span", { class: "help", text: p.links + " 個連結" + (p.custom ? "（會員自己上傳圖示）" : "") })]), el("div", { class: "inline tools" }, tools)]);
      }
      repaint();
      pane.appendChild(card1);
      pane.appendChild(el("div", { class: "actions" }, [
        el("button", { type: "button", class: "btn-save", text: "儲存順序", onclick: function () { api("POST", "/v1/admin/social-platforms/reorder", { keys: list.map(function (p) { return p.key; }) }).then(function (res) { say(box, res.status === 200, res.status === 200 ? "已儲存順序" : errText(res)); }); } }),
        add, el("button", { type: "button", text: "新增平台", onclick: function () { api("POST", "/v1/admin/social-platforms", { name: add.value }).then(done); } }), box
      ]));
    });
  }

  // ───── Passkey（杜杜龍 2026-11-28）：危險操作不再重新登入 Google，改用指紋／臉部／手機解鎖確認 ─────
  function b64uToBuf(t) { var s = t.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; var bin = atob(s), a = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i); return a.buffer; }
  function bufToB64u(buf) { var a = new Uint8Array(buf), s = ""; for (var i = 0; i < a.length; i++) s += String.fromCharCode(a[i]); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
  function passkeySupported() { return !!(window.PublicKeyCredential && navigator.credentials); }
  // 用 passkey 確認本人：成功 → 10 分鐘內的危險操作不必再確認。回傳 Promise<boolean>。
  function passkeyConfirm() {
    if (!passkeySupported()) { HG.toast("這個瀏覽器不支援 passkey"); return Promise.resolve(false); }
    return api("POST", "/v1/admin/passkeys/auth/options").then(function (r) {
      if (r.status !== 200) { HG.toast(errText(r)); return false; }
      var o = r.body;
      return navigator.credentials.get({ publicKey: { challenge: b64uToBuf(o.challenge), rpId: o.rpId, allowCredentials: o.allowCredentials.map(function (c) { return { type: "public-key", id: b64uToBuf(c.id) }; }), userVerification: "required", timeout: o.timeout } }).then(function (cred) {
        var rsp = cred.response;
        return api("POST", "/v1/admin/passkeys/auth/verify", { credential_id: bufToB64u(cred.rawId), client_data_json: bufToB64u(rsp.clientDataJSON), authenticator_data: bufToB64u(rsp.authenticatorData), signature: bufToB64u(rsp.signature) }).then(function (v) { if (v.status !== 200) { HG.toast(errText(v)); return false; } return true; });
      });
    }).catch(function () { HG.toast("沒有完成 passkey 確認"); return false; });
  }
  // 建立 passkey（要 10 分鐘內剛登入過 Google）。回傳 Promise<boolean>。
  function passkeyAdd(name) {
    if (!passkeySupported()) { HG.toast("這個瀏覽器不支援 passkey"); return Promise.resolve(false); }
    return api("POST", "/v1/admin/passkeys/register/options").then(function (r) {
      if (r.status === 401 && r.body && r.body.error && r.body.error.code === "reauth_required") { location.href = "/login?return_to=%2Fadmin"; return false; }
      if (r.status !== 200) { HG.toast(errText(r)); return false; }
      var o = r.body;
      return navigator.credentials.create({ publicKey: { challenge: b64uToBuf(o.challenge), rp: o.rp, user: { id: b64uToBuf(o.user.id), name: o.user.name, displayName: o.user.displayName }, pubKeyCredParams: o.pubKeyCredParams, excludeCredentials: o.excludeCredentials.map(function (c) { return { type: "public-key", id: b64uToBuf(c.id) }; }), authenticatorSelection: o.authenticatorSelection, attestation: "none", timeout: o.timeout } }).then(function (cred) {
        var rsp = cred.response;
        if (!rsp.getPublicKey || !rsp.getAuthenticatorData) { HG.toast("這個瀏覽器太舊，請更新後再試"); return false; }
        return api("POST", "/v1/admin/passkeys/register/verify", { credential_id: bufToB64u(cred.rawId), client_data_json: bufToB64u(rsp.clientDataJSON), authenticator_data: bufToB64u(rsp.getAuthenticatorData()), public_key: bufToB64u(rsp.getPublicKey()), alg: rsp.getPublicKeyAlgorithm(), name: name || "" }).then(function (v) { if (v.status !== 200) { HG.toast(errText(v)); return false; } return true; });
      });
    }).catch(function () { HG.toast("沒有完成建立 passkey"); return false; });
  }
  // 後端回 reauth_required／passkey_required／passkey_setup_required 時的處理；有處理回 true（呼叫端就不用顯示錯誤）。
  function reauthHandled(res) {
    var code = res && res.body && res.body.error && res.body.error.code;
    if (code === "reauth_required") { location.href = "/login?return_to=%2Fadmin"; return true; }
    if (code === "passkey_required") { HG.ask("這個動作需要確認是您本人：請用 passkey（指紋、臉部或手機解鎖）確認，確認後 10 分鐘內不必再確認。", function () { passkeyConfirm().then(function (ok) { if (ok) HG.toast("已確認，請再按一次剛才的動作"); }); }, { ok: "用 passkey 確認" }); return true; }
    if (code === "passkey_setup_required") { HG.ask("危險操作改用 passkey（指紋、臉部或手機解鎖）確認，不再重新登入 Google。請先建立一次 passkey（不必重新登入）。", function () { passkeyAdd("").then(function (ok) { if (ok) HG.toast("passkey 已建立，請再按一次剛才的動作"); }); }, { ok: "建立 passkey" }); return true; }
    return false;
  }

  // 生態系統功能：每一項功能的設定，以及每個 App 有沒有參與（杜杜龍 2026-11-27）。
  function ecoTab() {
    var DAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
    var STAT = { ok: "正常", warn: "注意", fail: "有問題" };
    api("GET", "/v1/admin/eco-features").then(function (r) {
      if (r.status !== 200) { pane.appendChild(card("系統功能", [el("p", { class: "msg bad", text: errText(r) })])); return; }
      var b = r.body;
      pane.appendChild(card("生態系統功能", [el("p", { class: "help", text: "這些功能所有 App 一體適用。每個功能可以整體開關、調整頻率與通知方式，也可以讓個別 App 不參與。App 讀 config 的 eco_features 就知道自己要不要做。" + (b.can_manage ? "" : "（你只能查看，不能修改。）") })]));
      function toggle(label, on, set) {
        var btn = el("button", { type: "button", class: "chk", role: "checkbox", "aria-checked": on ? "true" : "false", "aria-label": label, disabled: !b.can_manage, onclick: function () {
          on = !on; btn.setAttribute("aria-checked", on ? "true" : "false"); set(on);
        } }, [el("span", { class: "box" })]);
        return el("span", { class: "inline" }, [btn, el("span", { text: label })]);
      }
      function pickDay(cur, set) {
        return HG.dropdown({ options: DAYS.map(function (d, i) { return { value: String(i), label: d }; }), value: String(cur), block: true, onchange: function (v) { set(Number(v)); } }).el;
      }
      b.features.forEach(function (f) {
        var s = JSON.parse(JSON.stringify(f.settings)), box = m();
        var kids = [
          el("p", { text: f.summary }),
          el("p", { class: "help", text: "App 要做的事：" + f.app_duty }),
          toggle("啟用這項功能", s.enabled, function (v) { s.enabled = v; }),
          toggle("通知杜杜龍：推播", s.notify_push, function (v) { s.notify_push = v; }),
          toggle("通知杜杜龍：Email", s.notify_email, function (v) { s.notify_email = v; })
        ];
        if (f.fields.indexOf("interval_minutes") >= 0) {
          kids.push(el("div", { class: "row" }, [el("label", { text: "巡檢頻率" }), HG.dropdown({ options: b.limits.intervals.map(function (n) { return { value: String(n), label: "每 " + n + " 分鐘" }; }), value: String(s.interval_minutes), block: true, onchange: function (v) { s.interval_minutes = Number(v); } }).el]));
        }
        if (f.fields.indexOf("weekday") >= 0) kids.push(el("div", { class: "row" }, [el("label", { text: "星期幾執行（台北時間）" }), pickDay(s.weekday, function (v) { s.weekday = v; })]));
        if (f.fields.indexOf("keep") >= 0) {
          var keep = el("input", { type: "number", min: "1", max: String(b.limits.max_keep), value: String(s.keep), disabled: !b.can_manage });
          keep.addEventListener("input", function () { s.keep = Number(keep.value); });
          kids.push(el("div", { class: "row" }, [el("label", { text: "保留最近幾份備份" }), keep]));
        }
        if (f.fields.indexOf("sites") >= 0) {
          var sites = el("textarea", { placeholder: "名稱 網址（一行一個，只能是 hglobal1985.com 的 https 網址）", disabled: !b.can_manage });
          sites.value = s.sites.map(function (x) { return x.name + " " + x.url; }).join("\n");
          sites.addEventListener("input", function () {
            s.sites = sites.value.split("\n").map(function (l) { return l.trim(); }).filter(function (l) { return l; }).map(function (l) { var i = l.lastIndexOf(" "); return { name: i < 0 ? "" : l.slice(0, i).trim(), url: i < 0 ? l : l.slice(i + 1) }; });
          });
          kids.push(el("div", { class: "row" }, [el("label", { text: "要巡檢的網站（最多 " + b.limits.max_sites + " 個）" }), sites]));
        }
        if (b.can_manage) kids.push(el("div", { class: "inline" }, [el("button", { type: "button", class: "btn-save", text: "儲存", onclick: function () {
          api("PUT", "/v1/admin/eco-features/" + f.key, s).then(function (res) { say(box, res.status === 200, res.status === 200 ? "已儲存" : errText(res)); });
        } }), box]));
        var rows = f.apps.map(function (a) {
          return el("tr", {}, [
            el("td", { text: a.name + "（" + a.app_id + "）" }),
            el("td", {}, [toggle("參與", a.participating, function (v) {
              api("PUT", "/v1/admin/eco-features/" + f.key + "/apps/" + encodeURIComponent(a.app_id), { participating: v }).then(function (res) { say(box, res.status === 200, res.status === 200 ? a.name + (v ? " 已參與" : " 不參與") : errText(res)); });
            })]),
            el("td", { class: a.effective ? "y" : "", text: a.effective ? "●" : "·" }),
            el("td", { text: a.last_status ? (STAT[a.last_status] || a.last_status) + "（" + (a.last_checked_at || "") + "）" + (a.last_note ? " " + a.last_note : "") : "尚無紀錄" })
          ]);
        });
        if (f.key === "uptime_watch") {
          var ups = b.uptime || [];
          kids.push(el("p", { class: "help", text: ups.length ? "網站目前狀態：" : "還沒有巡檢紀錄（儲存設定後，下一個 5 分鐘內會開始）。" }));
          ups.forEach(function (u) { kids.push(el("div", { class: "inline" }, [el("span", { class: u.status === "up" ? "y" : "", text: u.status === "up" ? "● 正常" : "✕ 打不開" }), el("span", { text: u.name + " ｜ 最近巡檢 " + u.last_checked_at + (u.last_note ? "（" + u.last_note + "）" : "") })])); });
        }
        kids.push(el("table", { class: "dots" }, [el("tr", {}, [el("th", { text: "App" }), el("th", { text: "參與" }), el("th", { text: "目前生效" }), el("th", { text: "最近結果" })])].concat(rows)));
        pane.appendChild(card(f.label, kids));
      });
    });
  }

  // 用量（ADR 0070）：整個 Cloudflare 帳號多花多少。每 5 分鐘才有新資料，所以畫面不自動更新。
  function usageTab() {
    var showAll = false;
    function num(v) { return v >= 100 ? Math.round(v).toLocaleString("en-US") : String(Math.round(v * 100) / 100); }
    function ago(t) { var n = Math.max(0, Math.round((Date.now() - t) / 60000)); return n < 1 ? "剛剛檢查" : n < 60 ? n + " 分鐘前檢查" : n < 1440 ? Math.floor(n / 60) + " 小時前檢查" : Math.floor(n / 1440) + " 天前檢查"; }
    function day(t) { var d = new Date(t); return (d.getUTCMonth() + 1) + "/" + d.getUTCDate(); }
    function clock(t) { var d = new Date(t); function two(n) { return (n < 10 ? "0" : "") + n; } return (d.getMonth() + 1) + "/" + d.getDate() + " " + two(d.getHours()) + ":" + two(d.getMinutes()); }
    function over(i) { return i.extra_usd > 0 || i.share >= 1; }
    function line(i) {
      var bad = over(i), pct = Math.floor(i.share * 100);
      var right = i.unknown ? "查不到" : !bad ? (i.share > 0 && pct < 1 ? "不到 1%" : pct + "%") : i.extra_twd >= 1 ? "超過，多 NT$" + i.extra_twd.toLocaleString("en-US") : "剛用完";
      var bar = el("progress", { "class": "use" + (bad ? " over" : ""), max: "100", "aria-label": i.name + " " + right });
      bar.value = i.unknown ? 0 : bad ? 100 : Math.max(pct, i.share > 0 ? 1 : 0);
      var small = i.unknown ? "Cloudflare 沒有給這一項的資料" : i.period + "用了 " + num(i.used) + " " + i.unit + "，免費 " + num(i.included) + " " + i.unit + (bad && i.share < 1 ? "。多的錢是這期前面幾天超過的" : "") + (i.now === null ? "" : "（現在放了 " + num(i.now) + " GB，照每天的大小平均計算）");
      return el("div", { "class": "use-row" }, [el("div", { "class": "use-head" }, [el("b", { text: i.name }), el("span", { "class": bad ? "use-bad" : "use-ok", text: right })]), bar, el("p", { "class": "help", text: small })]);
    }
    function send(method, path, body, box, okText) {
      say(box, true, "處理中…");
      api(method, path, body).then(function (r) {
        if (r.status === 200) { draw(r); HG.toast(okText); return; }
        if (reauthHandled(r)) { box.textContent = ""; return; }
        say(box, false, errText(r));
      });
    }
    function settings(b) {
      var box = m(), dayBox = m(), nowDay = b.cycle_day;
      var key = el("input", { type: "text", "class": "secret", autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: 400, placeholder: "貼上用量金鑰", "aria-label": "用量金鑰" });
      var days = []; for (var i = 1; i <= 31; i++) days.push({ value: String(i), label: "每月 " + i + " 日" });
      var steps = [
        "按下面的「打開 Cloudflare 金鑰頁」。如果它問要用哪一個帳號，選寰宇的" + (b.account_name ? "（" + b.account_name + "）" : "") + "。",
        "按「Create token（建立）」，名稱填「用量保全」，選「Start from scratch（從頭開始）」，範圍選「Entire Account（整個帳號）」。",
        "在權限清單找到「Account Analytics（帳戶分析）」，只勾「Read（讀取）」。其他都不要勾。",
        "期限「Token expiration」選「No expiration（不過期）」。",
        "按「Review token」→「Create token」，複製那一串 cfat_ 開頭的文字（只會顯示一次）。",
        "回到這裡貼上，按「試查並儲存」。"
      ];
      return card("設定", [
        el("label", { text: b.ready ? "更換用量金鑰" : "用量金鑰" }), key,
        el("p", { "class": "help", text: "會先試查一次，確定能用才加密存起來；存好之後誰都看不到原本的內容。" }),
        el("div", { "class": "actions" }, [el("button", { type: "button", "class": "btn-save", text: "試查並儲存", onclick: function () {
          if (!key.value.trim()) { say(box, false, "請先貼上金鑰"); return; }
          send("PUT", "/v1/admin/usage/key", { key: key.value.trim() }, box, "已儲存，開始檢查");
        } })]), box,
        el("details", { "class": "fold", open: !b.ready }, [el("summary", { text: "怎麼拿到用量金鑰" }), el("ol", { "class": "use-steps" }, steps.map(function (t) { return el("li", { text: t }); })), el("a", { "class": "button", href: "https://dash.cloudflare.com/?to=/:account/settings/api-tokens", target: "_blank", rel: "noopener noreferrer", text: "打開 Cloudflare 金鑰頁" })]),
        el("hr", { "class": "part" }),
        el("label", { text: "帳單從每月幾號開始" }),
        HG.dropdown({ options: days, value: String(b.cycle_day), block: true, searchable: false, onchange: function (v) { if (Number(v) !== nowDay) { nowDay = Number(v); send("PUT", "/v1/admin/usage/cycle-day", { day: nowDay }, dayBox, "已儲存"); } } }).el,
        el("p", { "class": "help", text: "免費額度從這一天重新計算。Cloudflare 後台「管理帳戶 → 帳單」看得到日期。" }), dayBox,
        b.notify_email ? el("p", { "class": "help", text: "通知寄到：" + b.notify_email }) : null
      ]);
    }
    function draw(r) {
      pane.textContent = "";
      if (r.status !== 200) { pane.appendChild(card("用量", [el("p", { "class": "msg bad", text: errText(r) })])); return; }
      var b = r.body, late = b.ready && Date.now() - b.checked_at > 3600000, stopped = b.apps.filter(function (a) { return a.paused; });
      pane.appendChild(el("h1", { text: "用量" }));
      pane.appendChild(el("p", { "class": "help", text: "Cloudflare 帳號：寰宇" + (b.account_name ? "（" + b.account_name + "）" : "") }));
      if (!b.ready) {
        pane.appendChild(el("div", { "class": "banner", text: "用量保全還沒啟用。貼上用量金鑰之後，就會每 5 分鐘自動檢查。" }));
        pane.appendChild(settings(b)); return;
      }
      stopped.forEach(function (a) {
        var box = m();
        pane.appendChild(el("div", { "class": "banner danger" }, [
          el("b", { text: a.connected ? "「" + a.name + "」的背景工作已暫停" : "已要求暫停「" + a.name + "」，但它還沒接上自動暫停，現在停不下來，請找 Claude 處理" }),
          el("p", { text: "原因：" + a.paused.reason + "。（" + clock(a.paused.at) + "）" }),
          el("p", { text: "會員登入、看課程不受影響。按「恢復」就表示同意繼續使用。" }),
          el("button", { type: "button", "class": "primary", text: "恢復", onclick: function () { send("POST", "/v1/admin/usage/resume", { app: a.id }, box, "已恢復"); } }), box
        ]));
      });
      if (b.problem) pane.appendChild(el("div", { "class": "banner danger", text: b.problem === "key" ? "Cloudflare 不接受用量金鑰了，請在下面換一把。下面是最後一次查到的數字。" : "最近一次查不到用量，5 分鐘後會再試。下面是最後一次查到的數字。" }));
      pane.appendChild(el("section", { "class": "card" }, [
        el("h2", { text: "這期月費以外的費用（估計）" }),
        el("p", { "class": "use-total" + (b.extra_usd >= 0.005 ? " use-bad" : " use-ok"), text: b.extra_text }),
        b.where ? el("p", { text: "主要是 " + b.where }) : null,
        el("p", { "class": "help", text: day(b.cycle_start) + " ～ " + day(b.cycle_end - 86400000) + "，月費 US$" + b.plan_usd + " 另計" }),
        el("div", { "class": "chips" }, [
          el("span", { "class": "chip" + (late ? " use-chip-bad" : ""), text: ago(b.checked_at) }),
          el("span", { "class": "chip" + (stopped.length || late || b.problem ? " use-chip-bad" : ""), text: stopped.length ? "已暫停" : late ? "超過一小時沒檢查" : b.problem ? "查不到用量" : "正常" })
        ])
      ]));
      var list = b.items.slice().sort(function (x, y) { return (over(y) ? 1 : 0) - (over(x) ? 1 : 0) || y.extra_usd - x.extra_usd || y.share - x.share; });
      var all = el("details", { "class": "fold", open: showAll }, [el("summary", { text: "全部項目（另外 " + (list.length - 5) + " 項）" })].concat(list.slice(5).map(line)));
      all.addEventListener("toggle", function () { showAll = all.open; });
      pane.appendChild(card("用得最多的 5 項", [
        el("p", { "class": "help use-legend" }, [el("i", { "class": "use-dot" }), el("span", { text: "綠色：還在免費額度內，不用多付錢" }), el("i", { "class": "use-dot over" }), el("span", { text: "紅色：超過免費額度，會另外收費" })])
      ].concat(list.slice(0, 5).map(line), [all, el("p", { "class": "help", text: "AI 運算每天早上 8 點重新計算額度，其他項目每期重新計算。沒有算進去的：紀錄檔（Cloudflare 沒有開放查詢）、即時縮圖（免費方案，超過只會停用、不收費）。金額是照官方價目估計，實際以 Cloudflare 帳單為準。" })])));
      pane.appendChild(card("自動暫停", [el("p", { "class": "help", text: "用量異常時，只會暫停背景工作（AI 處理、轉檔、批次、排程）。會員登入、看課程絕對不會暫停。" })].concat(b.apps.map(function (a) {
        return el("div", { "class": "row-head" }, [el("strong", { text: a.name }), el("span", { "class": a.paused || !a.connected ? "use-bad" : "use-ok", text: a.paused ? "已暫停" : a.connected ? "運作中" : "還沒接上自動暫停" })]);
      }))));
      pane.appendChild(settings(b));
    }
    api("GET", "/v1/admin/usage").then(draw);
  }

  function passkeyTab() {
    var box = m();
    function load() {
      pane.textContent = "";
      api("GET", "/v1/admin/passkeys").then(function (r) {
        if (r.status !== 200) { pane.appendChild(card("Passkey", [el("p", { class: "msg bad", text: errText(r) })])); return; }
        var rows = r.body.passkeys.map(function (p) {
          return el("div", { class: "inline" }, [el("span", { text: p.name + "｜建立 " + p.created_at + (p.last_used_at ? "｜最近使用 " + p.last_used_at : "") }), el("button", { type: "button", class: "small danger", text: "移除", onclick: function () {
            HG.confirmDanger("移除這個 passkey？之後這台裝置不能再用它確認危險操作。", function () { api("DELETE", "/v1/admin/passkeys/" + encodeURIComponent(p.id)).then(function (res) { if (res.status === 200) load(); else if (!reauthHandled(res)) say(box, false, errText(res)); }); });
          } })]);
        });
        pane.appendChild(card("Passkey（指紋、臉部或手機解鎖）", [
          el("p", { class: "help", text: "做危險操作（重新產生金鑰、App 登記、權限等）時，不再重新登入 Google，改用 passkey 確認；確認後 10 分鐘內不必再確認。第一次先在這裡建立。建議每個常用的裝置各建立一個（最多 " + r.body.max + " 個）。" }),
          el("div", {}, rows.length ? rows : [el("p", { class: "help", text: "還沒有建立 passkey。" })]),
          el("div", { class: "inline" }, [el("button", { type: "button", class: "primary", text: "建立 passkey", onclick: function () { passkeyAdd("").then(function (ok) { if (ok) { HG.toast("passkey 已建立"); load(); } }); } }), box])
        ]));
      });
    }
    load();
  }

  function apps() {
    var STATUS = { active: "正常", paused: "暫停（維護中）", killed: "停用" };
    function lines(t) { return t.value.split(/[\s,]+/).filter(function (x) { return x; }); }
    function field(label, input, help) { return el("div", { class: "row" }, [el("label", { text: label }), input, help ? el("div", { class: "help", text: help }) : null]); }
    function reauth(res) { return reauthHandled(res); }
    function reload() { pane.textContent = ""; apps(); }
    function form(b, a) {
      var box = m();
      var id = el("input", { type: "text", placeholder: "例如 learn", value: a ? a.app_id : null, disabled: !!a });
      var name = el("input", { type: "text", value: a ? a.name : null });
      var ios = el("input", { type: "text", value: a ? a.ios_bundle_id : null, placeholder: "留空自動產生 com.hglobal1985.<app_id>" });
      var android = el("input", { type: "text", value: a ? a.android_package : null, placeholder: "留空自動產生 com.hglobal1985.<app_id>" });
      var web = el("textarea", { placeholder: "留空自動產生 https://<app_id>.hglobal1985.com" }); web.value = a ? a.web_origins.join("\n") : "";
      var ret = el("textarea", { placeholder: "留空自動產生 <app_id>://auth/google" }); ret.value = a ? a.return_urls.join("\n") : "";
      var aud = el("textarea", { placeholder: "一般留空（只有改用原生 Google 登入才需要）" }); aud.value = a ? a.auth.google_audiences.join("\n") : "";
      var min = el("input", { type: "text", value: a ? a.min_version : "0.0.0" });
      function save() {
        var body = { name: name.value, ios_bundle_id: ios.value, android_package: android.value, web_origins: lines(web), return_urls: lines(ret), extra_google_audiences: lines(aud), min_version: min.value };
        if (!a) body.app_id = id.value.trim();
        api(a ? "PUT" : "POST", "/v1/admin/apps" + (a ? "/" + encodeURIComponent(a.app_id) : ""), body).then(function (res) {
          if (res.status === 200 || res.status === 201) { reload(); return; }
          if (!reauth(res)) say(box, false, errText(res));
        });
      }
      return card(a ? "編輯登記資料：" + a.app_id : "新增 App", [
        field("app_id", id, "小寫英文、數字、連字號；iOS、Android、網頁共用這一個，建立後不能修改。"),
        field("名稱", name), field("iOS Bundle ID", ios), field("Android 套件名稱", android),
        field("網頁版來源（一行一個）", web, "只填 https://網域，不含路徑。"), field("App 回傳網址（一行一個）", ret),
        field("額外的 Google 用戶端 ID", aud), field("最低版本", min, "低於這個版本的 App 會被要求更新。"),
        el("p", { class: "help", text: "權限範圍、聯絡信箱用途、webhook 與服務金鑰在「平台設定」。新 App 預設只有最小權限。" }),
        el("div", { class: "inline" }, [el("button", { class: a ? "btn-save" : "primary", text: a ? "儲存" : "建立", onclick: save }), el("button", { text: "取消", onclick: reload }), box]),
      ]);
    }
    function handoff(a) {
      api("GET", "/v1/admin/apps/" + encodeURIComponent(a.app_id) + "/handoff").then(function (r) {
        if (r.status !== 200) return;
        var box2 = m(), t2 = el("textarea", { readonly: true, rows: "4" }); t2.value = r.body.pointer_text;
        function copyOf(ta, b) { ta.select(); if (navigator.clipboard) navigator.clipboard.writeText(ta.value).then(function () { say(b, true, "已複製"); }, function () { say(b, false, "請手動全選複製"); }); else say(b, false, "請手動全選複製"); }
        pane.textContent = "";
        pane.appendChild(card("最簡單：貼這幾行給開發 AI", [
          el("p", { class: "help", text: "AI 會自己讀取最新的完整串接指令（公開網址，純文字，沒有金鑰），不必再貼長長的整份。網址：" + r.body.url }),
          t2,
          el("div", { class: "inline" }, [el("button", { class: "primary", text: "複製這幾行", onclick: function () { copyOf(t2, box2); } }), el("button", { text: "返回", onclick: reload }), box2])
        ]));
      });
    }
    var STD = { webhook: "收到變動與刪除通知（webhook）並驗證簽章", delete_copy: "收到刪除通知就刪除自己這邊的副本", no_email_copy: "不長期保存聯絡信箱，改用中央查詢", snapshot_reconcile: "交易存當時快照，對帳靠付款代碼不靠姓名", least_scope: "只使用被授權的最小權限", in_app_delete: "App 內可直接刪除帳號（不用跳到中央網站）" };
    function cbox(label, checked, onchange) {
      var b = el("button", { type: "button", class: "chk", role: "checkbox", "aria-checked": checked ? "true" : "false" }, [el("span", { class: "box" }), el("span", { text: label })]);
      b.addEventListener("click", function () { var next = b.getAttribute("aria-checked") !== "true"; b.setAttribute("aria-checked", next ? "true" : "false"); onchange(next); });
      return b;
    }
    function platform(a, b) {
      api("GET", "/v1/admin/apps/" + encodeURIComponent(a.app_id) + "/platform").then(function (r) {
        if (r.status !== 200) return;
        var p = r.body, box = m(), id = encodeURIComponent(a.app_id);
        var url = el("input", { type: "text", placeholder: "https://…（只能是 https 網域）", value: p.webhook ? p.webhook.url : null });
        var peopleUrl = el("input", { type: "text", placeholder: "https://…（只能是 https 網域）", value: p.people_source ? p.people_source.url : null });
        // 兩把金鑰各有自己的區塊（顏色、標題、環境變數名稱不同），產生後在該區塊內顯示並提供複製鈕（杜杜龍 2026-11-28）。
        function keyPanel(cls, title, env, hint, buttons) {
          var val = el("textarea", { class: "keyval", readonly: true, rows: "3", hidden: true }), cbox2 = m(), copy = el("button", { class: "primary", text: "複製金鑰", hidden: true, onclick: function () {
            val.select();
            if (navigator.clipboard) navigator.clipboard.writeText(val.value).then(function () { say(cbox2, true, "已複製，請到 Cloudflare 後台貼進 " + env); }, function () { say(cbox2, false, "請手動全選複製"); });
            else say(cbox2, false, "請手動全選複製");
          } }), warn = el("p", { class: "help", text: "金鑰只在這裡顯示，由杜杜龍貼進 App 的 Cloudflare 環境變數 " + env + "，不要貼到對話。", hidden: true });
          var nbox = m(), nameRow = el("div", { class: "kbname" }, [el("span", { class: "kblabel", text: "Cloudflare Secret 名稱" }), el("code", { class: "kbcode", text: env }), el("button", { type: "button", text: "複製名稱", onclick: function () { if (navigator.clipboard) navigator.clipboard.writeText(env).then(function () { say(nbox, true, "已複製名稱"); }, function () { say(nbox, false, "請手動複製"); }); else say(nbox, false, "請手動複製"); } }), nbox]);
          return { node: el("div", { class: "keybox " + cls }, [el("h4", { text: title }), el("p", { class: "help", text: hint }), nameRow, el("p", { class: "help", text: "設定步驟：到 Cloudflare 後台 › Workers & Pages › 這款 App 的 Worker › Settings › Variables and Secrets › Add；Type 選 Secret、Name 貼上面的名稱、Value 貼下面複製的金鑰，儲存後立即生效（不用重新部署）。" }), el("div", { class: "inline" }, buttons), val, warn, el("div", { class: "inline" }, [copy, cbox2])]), show: function (v) { val.hidden = false; val.value = v; copy.hidden = false; warn.hidden = false; val.select(); } };
        }
        var whPanel = keyPanel("kb-wh", "① 事件通知金鑰（webhook 簽章）", "CENTRAL_WEBHOOK_SECRET", "App 用它驗證中央送來的事件。顯示或重新產生後，複製貼進這款 App 的環境變數 CENTRAL_WEBHOOK_SECRET。", [
          el("button", { text: "顯示金鑰", onclick: function () { api("POST", "/v1/admin/apps/" + id + "/webhook/secret", { rotate: false }).then(shown); } }),
          el("button", { text: "重新產生金鑰", onclick: function () { HG.confirmDanger("重新產生後，舊的事件通知金鑰會立刻失效，這款 App 要換成新金鑰才收得到事件。", function () { api("POST", "/v1/admin/apps/" + id + "/webhook/secret", { rotate: true }).then(shown); }); } })
        ]);
        var svPanel = keyPanel("kb-sv", "② 服務金鑰（App 查詢聯絡信箱用）", "CENTRAL_SERVICE_SECRET", p.service_credential ? "已建立。重新產生後舊金鑰立刻失效；複製貼進這款 App 的環境變數 CENTRAL_SERVICE_SECRET。" : "尚未建立。建立後複製貼進這款 App 的環境變數 CENTRAL_SERVICE_SECRET。", [
          el("button", { text: p.service_credential ? "重新產生服務金鑰" : "建立服務金鑰", onclick: function () { var go = function () { api("POST", "/v1/admin/apps/" + id + "/service-secret").then(shown); }; if (!p.service_credential) go(); else HG.confirmDanger("重新產生後，舊的服務金鑰會立刻失效，這款 App 要換成新金鑰才能查詢聯絡信箱。", go); } }),
          p.service_credential ? el("button", { class: "danger", text: "撤銷", onclick: function () { HG.confirmDanger("撤銷後這款 App 不能再查詢聯絡信箱。", function () { api("DELETE", "/v1/admin/apps/" + id + "/service-secret").then(function (res) { if (res.status === 200) say(box, true, "已撤銷"); else if (!reauth(res)) say(box, false, errText(res)); }); }); } }) : null
        ]);
        var brPanel = keyPanel("kb-br", "③ 全體平台共用金鑰（App 之間互通用）", "APP_BRIDGE_SECRET", "所有 App 都是同一組，之後新接入的 App 這裡也會顯示同一組。用在 App 之間的內部橋接（例如行動大學通知頁讀繳作業的通知）。複製貼進每款需要互通的 App 的環境變數 APP_BRIDGE_SECRET。", [
          el("button", { text: "顯示金鑰", onclick: function () { api("POST", "/v1/admin/platform/bridge-secret", { rotate: false }).then(shown); } }),
          el("button", { text: "重新產生（全體同步）", onclick: function () { HG.confirmDanger("所有 App 的共用金鑰都會換成新的，舊金鑰立刻失效；每款 App 都要重新貼上新金鑰才能互通。", function () { api("POST", "/v1/admin/platform/bridge-secret", { rotate: true }).then(shown); }); } })
        ]);
        function shown(res) { if (res.status === 200 && res.body.env_name === "APP_BRIDGE_SECRET") brPanel.show(res.body.secret); else if (res.status === 200 && res.body.secret) whPanel.show(res.body.secret); else if (res.status === 200 && res.body.client_secret) svPanel.show(res.body.client_secret); else if (!reauth(res)) say(box, false, errText(res)); }
        var chk = {};
        var scopeRows = p.scope_options.map(function (o) {
          var on = p.scopes.indexOf(o.key) >= 0, c = cbox(o.label + "（" + o.key + "）", on, function (v) { chk[o.key] = v; });
          chk[o.key] = on; return el("div", {}, [c]);
        });
        var purposeRows = p.contact_purpose_options.map(function (o) {
          var on = p.contact_purposes.indexOf(o.key) >= 0, c = cbox(o.label + "（" + o.key + "）", on, function (v) { chk["purpose:" + o.key] = v; });
          chk["purpose:" + o.key] = on; return el("div", {}, [c]);
        });
        var dataBoxes = [], lastGroup = "";
        var dataRows = [];
        p.member_data_options.forEach(function (o) {
          if (o.group !== lastGroup) { lastGroup = o.group; dataRows.push(el("div", { class: "help", text: o.group })); }
          var on = p.member_data_fields.indexOf(o.key) >= 0, c = cbox(o.label + "（" + o.key + "）", on, function (v) { chk["data:" + o.key] = v; });
          chk["data:" + o.key] = on; dataBoxes.push(c); dataRows.push(el("div", {}, [c]));
        });
        function setAllData(v) { dataBoxes.forEach(function (c, i) { c.setAttribute("aria-checked", v ? "true" : "false"); chk["data:" + p.member_data_options[i].key] = v; }); }
        function saveScopes() {
          var scopes = p.scope_options.map(function (o) { return o.key; }).filter(function (sc) { return chk[sc]; });
          var purposes = p.contact_purpose_options.map(function (o) { return o.key; }).filter(function (pp) { return chk["purpose:" + pp]; });
          var go = function () {
          var fieldsAllowed = p.member_data_options.map(function (o) { return o.key; }).filter(function (k) { return chk["data:" + k]; });
          api("PUT", "/v1/admin/apps/" + id, { name: a.name, scopes: scopes, contact_purposes: purposes, member_data_fields: fieldsAllowed }).then(function (res) { if (res.status === 200) { say(box, true, "已儲存（30 秒內生效）"); } else if (!reauth(res)) say(box, false, errText(res)); });
          };
          if (!(!p.scopes_restricted)) go(); else HG.confirmDanger("這會把「" + a.name + "」從「全部權限」改成只有勾選的權限，之後沒勾的功能會被拒絕。確定嗎？", go);
        }
        var log = (p.webhook_log.events || []).map(function (e) { return el("div", { class: "help", text: e.created_at.slice(0, 16).replace("T", " ") + "｜" + e.type + "｜" + e.status + "（" + e.attempts + " 次" + (e.last_error ? "，" + e.last_error : "") + "）" }); });
        var rep = a.standards || [], ck = a.checks || {};
        var stdRows = Object.keys(STD).map(function (k) {
          var central = k === "webhook" ? ck.webhook_configured : k === "least_scope" ? ck.least_scope : null;
          var ok = (central === null ? rep.indexOf(k) >= 0 : central && rep.indexOf(k) >= 0);
          var note = central === null ? (rep.indexOf(k) >= 0 ? "App 已回報" : "App 尚未回報") : ((central ? "中央已設定" : "中央尚未設定") + "／" + (rep.indexOf(k) >= 0 ? "App 已回報" : "App 尚未回報"));
          return el("div", { class: "help", text: (ok ? "✔ " : "✗ ") + STD[k] + "｜" + note });
        });
        pane.textContent = "";
        pane.appendChild(card("平台設定：" + a.name, [
          el("h3", { text: "標準符合度" }), el("div", {}, stdRows),
          el("h3", { text: "事件通知（webhook）" }),
          p.signing_configured ? null : el("p", { class: "msg bad", text: "尚未設定簽章金鑰（Workers Secret WEBHOOK_SIGNING_KEY），目前不會送出任何事件。" }),
          field("網址", url, "會員資料變動或刪除時通知這個網址；空白＝移除。"),
          el("div", { class: "inline" }, [
            el("button", { class: "btn-save", text: "儲存網址", onclick: function () { api("PUT", "/v1/admin/apps/" + id + "/webhook", { url: url.value.trim() || null }).then(function (res) { if (res.status === 200) { say(box, true, "已儲存"); } else if (!reauth(res)) say(box, false, errText(res)); }); } }),
            el("button", { text: "送一則測試", onclick: function () { api("POST", "/v1/admin/apps/" + id + "/webhook/test").then(function (res) { if (res.status === 200) say(box, res.body.status === "delivered", res.body.status === "delivered" ? "對方已收到（HTTP " + res.body.last_http_status + "）" : "沒有成功：" + (res.body.last_error || res.body.status)); else say(box, false, errText(res)); }); } })
          ]),
          el("p", { class: "help", text: "待送 " + p.webhook_log.pending + " 則，失敗 " + p.webhook_log.failed + " 則。最近事件：" }), el("div", {}, log.length ? log : [el("div", { class: "help", text: "（沒有）" })]),
          el("h3", { text: "人名網址（綁定夫妻時的名字關聯詞）" }),
          field("網址", peopleUrl, "這款 App 自己保存、還沒註冊的人名（例如行動大學的未註冊上台者）。綁定夫妻時中央用全體平台共用金鑰當場來問，不保存；空白＝不提供。"),
          el("div", { class: "inline" }, [
            el("button", { class: "btn-save", text: "儲存人名網址", onclick: function () { api("PUT", "/v1/admin/apps/" + id + "/people-source", { url: peopleUrl.value.trim() || null }).then(function (res) { if (res.status === 200) say(box, true, "已儲存"); else if (!reauth(res)) say(box, false, errText(res)); }); } }),
            el("button", { text: "測試", onclick: function () { api("POST", "/v1/admin/apps/" + id + "/people-source/test").then(function (res) { if (res.status === 200) say(box, res.body.ok, res.body.ok ? "對方有回應，收到 " + res.body.count + " 個名字" : "沒有成功：" + (res.body.error || "沒有回應")); else say(box, false, errText(res)); }); } })
          ]),
          el("h3", { text: "金鑰（三把不同，請分開複製）" }), whPanel.node, svPanel.node, brPanel.node,
          el("h3", { text: "權限範圍與聯絡信箱用途" }),
          el("p", { class: "help", text: p.scopes_restricted ? "這款 App 目前只有勾選的權限；沒勾的功能會被拒絕。" : "目前是舊制：這款 App 擁有全部權限（尚未收緊）。勾選後按儲存，才會改成只有勾選的權限；沒勾的功能之後會被拒絕。" }),
          el("div", {}, scopeRows),
          el("p", { class: "help", text: "允許查詢聯絡信箱的用途（沒勾＝不能查詢）：" }), el("div", {}, purposeRows),
          el("h3", { text: "可使用的會員資料欄位（含會員設為隱藏的）" }),
          el("p", { class: "help", text: "會員的「公開／隱藏」只管對外的公開頁；寰宇生態系內的 App 經你勾選後，可以讀取在這款 App 登入過的會員的這些欄位（隱藏的也可以），不必再問會員。沒勾＝不能讀。請先確認隱私權政策已寫明這項用途再勾選。" }),
          el("div", { class: "inline" }, [el("button", { text: "全部勾選", onclick: function () { setAllData(true); } }), el("button", { text: "全部取消", onclick: function () { setAllData(false); } })]),
          el("div", {}, dataRows),
          el("div", { class: "inline" }, [el("button", { class: "btn-save", text: "儲存權限與用途", onclick: saveScopes }), el("button", { text: "返回", onclick: reload }), box])
        ]));
      });
    }
    api("GET", "/v1/admin/apps").then(function (r) {
      var b = r.body, box = m();
      function setStatus(a, st) { return function () {
        var go = function () {
        api("PUT", "/v1/admin/apps/" + encodeURIComponent(a.app_id) + "/status", { status: st }).then(function (res) { if (res.status === 200) reload(); else say(box, false, errText(res)); });
        };
        if (!(st === "killed")) go(); else HG.confirmDanger("確定要停用「" + a.name + "」嗎？所有人都會無法登入這款 App。", go);
      }; }
      var rows = b.apps.map(function (a) {
        var ver = a.integrated_version ? ("App 回報採用版本 " + a.integrated_version + (a.up_to_date ? "（已是最新）" : "（有新版 " + b.handoff_version + "，請把最新串接指令交給開發 AI）")) : "App 尚未回報採用的串接指令版本";
        return el("div", { class: "row" }, [
          el("div", { class: "inline" }, [el("strong", { text: a.name }), el("span", { class: "mono help", text: a.app_id }), el("span", { class: "badge " + (a.status === "active" ? "approved" : a.status === "paused" ? "pending" : "rejected"), text: STATUS[a.status] })]),
          el("div", { class: "help", text: "會員 " + a.members + " 位｜目前登入 " + a.active_sessions + " 個｜最近登入 " + (a.last_sign_in_at ? a.last_sign_in_at.slice(0, 16).replace("T", " ") : "—") + "｜最低版本 " + a.min_version }),
          el("div", { class: "help", text: ver }),
          el("div", { class: "help", text: "平台標準符合 " + (a.standards || []).length + "／5" + (a.checks && a.checks.webhook_failed_events ? "｜webhook 有 " + a.checks.webhook_failed_events + " 則送不出去" : "") }),
          el("div", { class: "inline" }, [
            el("button", { text: "給開發 AI 的串接指令", onclick: function () { handoff(a); } }),
            b.can_manage ? el("button", { text: "平台設定", onclick: function () { platform(a, b); } }) : null,
            b.can_manage ? el("button", { class: "btn-edit", text: "編輯登記資料", onclick: function () { pane.textContent = ""; pane.appendChild(form(b, a)); } }) : null,
            a.status !== "active" ? el("button", { text: "恢復正常", onclick: setStatus(a, "active") }) : null,
            a.status !== "paused" ? el("button", { text: "一鍵暫停", onclick: setStatus(a, "paused") }) : null,
            a.status !== "killed" ? el("button", { class: "danger", text: "停用", onclick: setStatus(a, "killed") }) : null,
            b.can_manage && a.status === "killed" && !a.members ? el("button", { class: "danger", text: "刪除登記", onclick: function () {
              HG.confirmDanger("確定要刪除「" + a.name + "」（" + a.app_id + "）的登記嗎？刪除後無法復原。", function () {
              api("DELETE", "/v1/admin/apps/" + encodeURIComponent(a.app_id)).then(function (res) { if (res.status === 200) reload(); else say(box, false, errText(res)); });
              });
            } }) : null
          ])
        ]);
      });
      pane.appendChild(card("App 管理", [el("p", { class: "help", text: "串接指令最新版本 " + b.handoff_version + "（" + b.handoff_updated + "）。狀態變更 30 秒內生效。不再使用時先按「停用」，停用且沒有會員的 App 可以按「刪除登記」。" })]
        .concat(b.invalid.length ? [el("p", { class: "msg bad", text: "登記資料損壞、目前無法使用的 App：" + b.invalid.join("、") })] : [])
        .concat(rows.length ? rows : [el("p", { class: "help", text: "尚未登記任何 App。" })])
        .concat([el("div", { class: "inline" }, [b.can_manage ? el("button", { class: "primary", text: "新增 App", onclick: function () { pane.textContent = ""; pane.appendChild(form(b, null)); } }) : null, box])])));
    });
  }

  function staff() {
    Promise.all([api("GET", "/v1/admin/staff"), api("GET", "/v1/admin/permission-catalog")]).then(function (rr) {
      var b = rr[0].body, cat = rr[1].body;
      if (rr[0].status !== 200 || rr[1].status !== 200) { pane.appendChild(card("管理人員", [el("p", { class: "msg bad", text: errText(rr[0].status !== 200 ? rr[0] : rr[1]) })])); return; }
      function labelOf(role) { var f = cat.roles.filter(function (x) { return x.role === role; })[0]; return f ? f.label : role; }
      function permText(g) { var p = cat.permissions.filter(function (x) { return x.permission === g.permission; })[0]; return (p ? p.label : g.permission) + (p && p.scopes.length > 1 ? "（" + cat.scopes[g.scope] + "）" : ""); }
      var panel = el("div"), box = m();
      // Positions (default permissions) and extra permissions are two separate settings: pick a member, tick positions, then the permissions.
      var qi = el("input", { type: "text", placeholder: "搜尋會員（編號、姓名）", maxlength: 100 }), results = el("div");
      function chk(text, on, disabled, change, note) {
        var btn = el("button", { type: "button", class: "chk", role: "checkbox", "aria-checked": on ? "true" : "false", disabled: disabled, onclick: function () { if (!disabled) change(!on); } }, [el("span", { class: "box" }), el("span", { text: text })]);
        return note ? el("span", { class: "chkwrap" }, [btn, el("span", { class: "help", text: note })]) : btn;
      }
      function choose(id, name) {
        Promise.all([api("GET", "/v1/admin/members/" + id)]).then(function (dd) {
          var d = dd[0].body || {}, roleSet = {}, extra = {};
          (d.staff_roles || []).forEach(function (x) { roleSet[x] = true; });
          (d.staff_grants || []).forEach(function (x) { extra[x.permission + ":" + x.scope] = true; });
          var wrap = el("div"), save = m();
          function inheritedBy(perm, scope) { var by = []; cat.roles.forEach(function (rl) { if (roleSet[rl.role] && rl.grants.some(function (g) { return g.permission === perm && g.scope === scope; })) by.push(rl.label); }); return by; }
          function effective() {
            var out = [];
            cat.permissions.forEach(function (p) {
              var sc = p.scopes.filter(function (x) { return inheritedBy(p.permission, x).length || extra[p.permission + ":" + x]; });
              if (sc.length) out.push(p.label + (p.scopes.length > 1 ? "：" + sc.map(function (x) { return cat.scopes[x]; }).join("、") : ""));
            });
            return out;
          }
          function render() {
            wrap.textContent = "";
            wrap.appendChild(el("h3", { text: "① 職務（每個職務有一組預設權限）" }));
            cat.roles.forEach(function (rl) { wrap.appendChild(el("div", {}, [chk(rl.label, !!roleSet[rl.role], false, function (on) { roleSet[rl.role] = on; render(); })])); });
            wrap.appendChild(el("h3", { text: "② 額外權限（在職務預設之外，另外特別開給這個人）" }));
            wrap.appendChild(el("p", { class: "help", text: "已由職務給的權限會打勾並標示「來自職務」，不能在這裡取消；想拿掉就取消那個職務。沒有打勾的可以另外開。" }));
            cat.permissions.forEach(function (p) {
              var line = el("div", { class: "permline" }, [el("div", { class: "permname", text: p.label })]);
              p.scopes.forEach(function (sc) {
                var by = inheritedBy(p.permission, sc), key = p.permission + ":" + sc;
                line.appendChild(chk(p.scopes.length > 1 ? cat.scopes[sc] : "開啟", by.length > 0 || !!extra[key], by.length > 0, function (on) { if (on) extra[key] = true; else delete extra[key]; render(); }, by.length ? "來自職務：" + by.join("、") : ""));
              });
              wrap.appendChild(line);
            });
            wrap.appendChild(el("h3", { text: "③ 實際權限預覽" }));
            var eff = effective();
            wrap.appendChild(el("ul", { class: "plain" }, (eff.length ? eff : ["（沒有任何權限）"]).map(function (t) { return el("li", { text: t }); })));
            if (d.diamond_rank) wrap.appendChild(el("p", { class: "help", text: "另外：本人已審核的獎銜達到鑽石級以上，不論職務都可查詢全部會員（只能查詢）。" }));
            wrap.appendChild(el("div", { class: "actions" }, [el("button", { class: "btn-save", text: "儲存職務與權限", onclick: function () {
              var roles = cat.roles.filter(function (rl) { return roleSet[rl.role]; }).map(function (rl) { return rl.role; });
              var grants = Object.keys(extra).map(function (k) { var i = k.indexOf(":"); return { permission: k.slice(0, i), scope: k.slice(i + 1) }; }).filter(function (g) { return !inheritedBy(g.permission, g.scope).length; });
              api("PUT", "/v1/admin/staff/" + encodeURIComponent(id), { roles: roles, grants: grants }).then(function (res) {
                if (res.status === 200) { pane.textContent = ""; staff(); return; }
                say(save, false, errText(res));
              });
            } }), save]));
          }
          panel.textContent = "";
          panel.appendChild(el("div", { class: "row" }, [el("strong", { text: "職務與權限：" + name }), wrap]));
          render();
        });
      }
      function search() {
        api("GET", "/v1/admin/members?limit=20" + (qi.value.trim() ? "&q=" + encodeURIComponent(qi.value.trim()) : "")).then(function (res) {
          results.textContent = "";
          ((res.body && res.body.members) || []).forEach(function (x) {
            var num = x.member_number ? (x.member_number.number.indexOf(x.member_number.country) === 0 ? x.member_number.number : x.member_number.country + x.member_number.number) : "";
            results.appendChild(el("div", { class: "row" }, [el("button", { type: "button", class: "linklike", text: (x.display_name || "會員") + (num ? "（" + num + "）" : ""), onclick: function () { choose(x.member_id, x.display_name || "會員"); } })]));
          });
          if (!results.children.length) results.appendChild(el("p", { class: "help", text: "沒有符合的會員。" }));
        });
      }
      pane.appendChild(card("管理人員", b.staff.map(function (s) {
        return el("div", { class: "row" }, [el("strong", { text: s.display_name || s.member_id }),
          el("div", { class: "help", text: "職務：" + (s.roles.length ? s.roles.map(labelOf).join("、") : "（無）") + (s.center ? " 中心：" + s.center : "") }),
          s.grants.length ? el("div", { class: "help", text: "額外權限：" + s.grants.map(permText).join("、") }) : null,
          el("button", { type: "button", class: "small btn-edit", text: "編輯職務與權限", onclick: function () { choose(s.member_id, s.display_name || "會員"); } })]);
      })));
      pane.appendChild(card("給予職務與權限", [el("p", { class: "help", text: "搜尋會員、點選名字。職務與權限是兩件事：職務有預設權限，也可以另外特別開更多權限給這個人。" }), el("div", { class: "inline" }, [qi, el("button", { class: "primary", text: "搜尋", onclick: search })]), results, panel]));
      search();
    });
  }



  function audit() {
    var t = el("input", { type: "text", placeholder: "對象（會員識別碼）" }), out = el("div");
    function run() { api("GET", "/v1/admin/audit?limit=100" + (t.value ? "&target_id=" + encodeURIComponent(t.value) : "")).then(function (r) {
      out.textContent = "";
      if (r.status !== 200) { out.appendChild(el("p", { class: "msg bad", text: errText(r) })); return; }
      // One line per entry on a wide screen, two short lines on a phone (see .aud in the stylesheet). Ids are shortened; nothing personal is stored.
      var RES = { success: "成功", denied: "拒絕", error: "錯誤" }, WHO = { member: "會員", staff: "管理員", system: "系統", app: "App" };
      out.appendChild(el("div", { class: "aud aud-head" }, ["時間", "動作", "操作人", "對象", "結果", "App"].map(function (h) { return el("span", { text: h }); })));
      if (!r.body.entries.length) out.appendChild(el("p", { class: "help", text: "沒有符合的紀錄。" }));
      r.body.entries.forEach(function (e) {
        out.appendChild(el("div", { class: "aud" }, [
          el("span", { class: "aud-t", text: e.occurred_at.slice(5, 19).replace("T", " ") }),
          el("span", { class: "aud-a", text: e.action }),
          el("span", { "data-l": "操作人 ", text: (WHO[e.actor_type] || e.actor_type) + (e.actor_id ? " " + e.actor_id.slice(0, 8) : "") }),
          el("span", { "data-l": "對象 ", text: e.target_id ? e.target_id.slice(0, 8) : "—" }),
          el("span", { class: "aud-r " + e.result, text: RES[e.result] || e.result }),
          el("span", { "data-l": "App ", text: e.app_id || "—" })
        ]));
      });
    }); }
    pane.appendChild(card("稽核紀錄", [el("p", { class: "help", text: "最近 100 筆，新的在上面。" }), el("div", { class: "inline" }, [t, el("button", { class: "primary", text: "查詢", onclick: run })]), out]));
    run();
  }

  api("GET", "/v1/admin/me").then(function (r) {
    if (r.status === 401) { location.href = "/login?return_to=%2Fadmin"; return; }
    if (r.status !== 200) { root.appendChild(el("p", { text: "您沒有後台權限。" })); return; }
    me = r.body;
    root.textContent = "";
    buildMenu();
    root.appendChild(pane);
    api("GET", "/v1/amway/field-definitions").then(function (d) {
      ((d.body && d.body.fields) || []).forEach(function (f) { labels[f.key] = {}; (f.options || []).forEach(function (o) { labels[f.key][o.value] = o.label; }); });
      // A link from an email can open one tab directly (/admin#usage).
      var want = 0;
      visible.forEach(function (t, i) { if (t[3] && "#" + t[3] === location.hash) want = i; });
      tab(want);
    });
  });
})();
`;
