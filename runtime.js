/* Sign-in and backend calls. Replaces the claude.ai-only runtime the page was built on. */
(function () {
  var C = window.APP_CONFIG || {};
  function $(i) { return document.getElementById(i); }

  /* ---------- sign-in is remembered on this device ---------- */
  var KEY = "s5-login", me = null;
  try { me = JSON.parse(localStorage.getItem(KEY)); } catch (e) {}
  function keep(x) {
    me = x;
    try { if (x) localStorage.setItem(KEY, JSON.stringify(x)); else localStorage.removeItem(KEY); } catch (e) {}
    window.ME = x ? x.user : null;
    paint();
  }

  /* ---------- backend calls: one Google script does sign-in, teams, scoring and saving ----------
     Seconds to wait before trying again. Only calls that are safe to repeat are repeated. */
  var WAIT = { login: [15, 20, 30], me: [15, 20], team: [15, 20, 30], score_start: [20, 30, 60], score_vote: [65], next_doc: [15, 20, 30], submit: [40, 60, 90] };
  async function once(action, body, ms) {
    var ctl = new AbortController(), t = setTimeout(function () { ctl.abort(); }, ms), r, j;
    try {
      r = await fetch(C.API_URL, { method: "POST", credentials: "omit", signal: ctl.signal, body: JSON.stringify(Object.assign({ action: action, token: me && me.token }, body)) });
      j = JSON.parse(await r.text());
    } catch (e) {
      throw { code: "no_answer", message: navigator.onLine === false ? "No internet connection." : "The server did not answer. Please try again in a minute." };
    } finally { clearTimeout(t); }
    if (!j.ok) {
      if (j.code === "signed_out") { keep(null); note("Please sign in again."); }
      throw { code: j.code || "server", message: j.error || "Server error" };
    }
    return j.result;
  }
  async function api(action, body) {
    var w = WAIT[action] || [45];
    if (action === "next_doc") body = Object.assign({ rid: Date.now() + "-" + Math.random().toString(36).slice(2) }, body);
    for (var i = 0; ; i++) {
      try { return await once(action, body, w[i] * 1000); }
      catch (e) {
        if (i + 1 >= w.length || (e.code !== "no_answer" && e.code !== "busy")) throw e;
        await new Promise(function (ok) { setTimeout(ok, 800); });
      }
    }
  }
  async function sha256(t) {
    var b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t));
    return Array.from(new Uint8Array(b)).map(function (x) { return x.toString(16).padStart(2, "0"); }).join("");
  }
  function toB64(b) {
    return new Promise(function (ok, no) {
      if (typeof b === "string") { ok(b.replace(/^data:[^,]*,/, "")); return; }
      var f = new FileReader();
      f.onload = function () { ok(String(f.result).split(",")[1]); };
      f.onerror = no;
      f.readAsDataURL(b);
    });
  }

  /* Upload the photos once, then run several AI answers side by side. The first good ones win; a stuck one is ignored. */
  async function score(prompt, images, votes) {
    var st = await api("score_start", { prompt: prompt, images: images, votes: votes });
    if (st.json) return st;
    return new Promise(function (ok, no) {
      var t0 = Date.now(), n = 0, live = 0, end = false, busy = false, MAX = votes === 3 ? 9 : 5, tick;
      function stop() { end = true; clearInterval(tick); }
      function launch(backup) {
        if (end || n >= MAX) return;
        var i = n++, need = votes === 3 && Date.now() - t0 < 25000 ? 2 : 1; live++;
        api("score_vote", { job: st.job, seed: i, backup: backup, need: need }).then(function (r) {
          live--; if (end) return;
          if (r.json) { stop(); st.json = r.json; ok(st); return; }
          if (r.busy) busy = true;
          if (r.failed) launch(!backup); /* refused: ask the other model at once */
        }, function (e) { live--; if (end) return; if (e.code === "signed_out" || e.code === "expired") { stop(); no(e); } else launch(!backup); });
      }
      for (var k = 0; k < votes; k++) launch(false);
      var next = 8000;
      tick = setInterval(function () {
        var t = Date.now() - t0;
        if (t > next) { next += 7000; launch(true); launch(false); }
        if (t > 90000 || (n >= MAX && !live)) { stop(); no({ code: "ai", message: busy ? "The AI is busy. Please wait one minute and press Submit again" : "The AI did not answer. Please press Submit again" }); }
      }, 500);
    });
  }
  var MARK = ["", "\nSORT indicators:", "\nSET IN ORDER indicators:", "\nSHINE indicators:"];
  var SNAME = ["", "Sort (1S)", "Set in Order (2S)", "Shine (3S)"];
  async function scoreInParts(p, im) {
    var a = p.indexOf("INDICATOR LIBRARY"), z = p.indexOf("\nReturn ONLY JSON:");
    var head = p.slice(0, a), lib = p.slice(p.indexOf(":", a) + 1, z);
    var i1 = lib.indexOf(MARK[1]), i2 = lib.indexOf(MARK[2]), i3 = lib.indexOf(MARK[3]);
    var seg = ["", lib.slice(i1, i2), lib.slice(i2, i3), lib.slice(i3)];
    var libAll = [1, 2, 3].map(function (s) { return seg[s].trim(); }).join("\n\n");
    var q = head + "INDICATOR LIBRARY (use these IDs, exactly one entry each):\n" + libAll + "\n" +
      'Return ONLY JSON: {"s1":{"why":"1-2 short sentences on what drove the 1S points"},"s2":{"why":"..."},"s3":{"why":"..."},"evidence_level":n,"evidence_note":"...","summary":"1-2 short sentences, overall verdict","items":[{"id":"indicator ID","p":0-10 or null,"ph":photo number or 0,"o":"what you see, max 8 words"}],"actions":[{"s":1|2|3,"action":"specific corrective action","priority":"High|Medium|Low","minutes":n,"people":n,"ref":"indicator ID(s)"}],"photo_feedback":["retake or missing-view advice"]}\n' +
      "Give 4-10 actions for the lowest-scoring indicators, ordered by priority, with realistic minutes for one person and the number of people. Do not mention photo numbers in photo_feedback.";
    var res = await score(q, im, 3);
    var r1 = res.json || {};
    var out = { items: r1.items || [], actions: r1.actions || [], photo_feedback: r1.photo_feedback || [], evidence_level: r1.evidence_level || 3, evidence_note: r1.evidence_note || "", summary: r1.summary || "",
      s1: { why: (r1.s1 && r1.s1.why) || "" }, s2: { why: (r1.s2 && r1.s2.why) || "" }, s3: { why: (r1.s3 && r1.s3.why) || "" } };
    out.ai_model = res.model || ""; out.photo_hash = res.photo_hash || "";
    var rank = { High: 0, Medium: 1, Low: 2 };
    out.actions.sort(function (x, y) { return (rank[x.priority] == null ? 1 : rank[x.priority]) - (rank[y.priority] == null ? 1 : rank[y.priority]); });
    out.actions = out.actions.slice(0, 12);
    out.total_minutes = Math.round(out.actions.reduce(function (t, x) { return t + (+x.minutes || 0) / Math.max(1, +x.people || 1); }, 0));
    return out;
  }

  /* same shape the page already uses: claude.use("sample" | "mcp" | "downloads" | "db") */
  window.claude = {
    use: async function (n) {
      if (n === "sample") return {
        limits: async function () { return { images: true }; },
        json: async function (p, o) {
          var im = await Promise.all(((o && o.images) || []).map(toB64));
          if (/Assess ONLY/.test(p) && p.indexOf("INDICATOR LIBRARY") > -1) {
            /* the order the photos were added in must not change the score: send them sorted by content, then map photo numbers back */
            var hs = await Promise.all(im.map(sha256));
            var order = im.map(function (_, i) { return i; }).sort(function (x, y) { return hs[x] < hs[y] ? -1 : hs[x] > hs[y] ? 1 : 0; });
            var out = await scoreInParts(p, order.map(function (i) { return im[i]; }));
            (out.items || []).forEach(function (it) { var n = +it.ph; if (n >= 1 && n <= order.length) it.ph = order[n - 1] + 1; });
            return out;
          }
          var r = await score(p, im, 1);
          return r.json;
        }
      };
      if (n === "mcp") return {
        listTools: async function () { return { fileArgs: false }; },
        callTool: async function (server, tool, args) {
          return { payload: await api(tool, args) };
        }
      };
      if (n === "downloads") return {
        save: async function (o) {
          var b = o.data instanceof Blob ? o.data : new Blob([o.data]);
          var a = document.createElement("a");
          a.href = URL.createObjectURL(b); a.download = o.filename;
          document.body.appendChild(a); a.click();
          setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
        }
      };
      return null; /* lists stay in this browser (localStorage) */
    }
  };

  /* ---------- sign-in screen ---------- */
  var gate = $("auth"), em = $("aem"), pw = $("apw"), btn = $("asend"), am = $("amsg");
  function note(t, bad) { am.textContent = t || ""; am.className = bad ? "err" : "note"; }
  function paint() {
    gate.classList.toggle("hid", !!me);
    $("acct").classList.toggle("hid", !me);
    $("acct").textContent = me ? me.user.name : "";
  }
  btn.onclick = async function () {
    if (!em.value.trim() || !pw.value) { note("Enter your email and password.", true); return; }
    btn.disabled = true; note("Signing in\u2026");
    try { keep(await api("login", { email: em.value.trim(), password: pw.value })); pw.value = ""; note(""); }
    catch (e) { note(e.message, true); }
    btn.disabled = false;
  };
  em.onkeydown = pw.onkeydown = function (e) { if (e.key === "Enter") btn.onclick(); };
  $("aeye").onclick = function () { var s = pw.type === "password"; pw.type = s ? "text" : "password"; this.textContent = s ? "Hide" : "Show"; };
  window.S5 = { api: api, signOut: function () { keep(null); }, newToken: function (t) { keep({ token: t, user: me.user }); } };
  keep(me);
  if (me) api("me").then(function (u) { if (me) keep({ token: me.token, user: u }); }).catch(function () {}); /* picks up changes to name, department or rights */
})();
