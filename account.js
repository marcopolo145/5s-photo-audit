/* Account window: who is signed in, My Team (team leads add their own people), change password, sign out. */
(function () {
  function g(i) { return document.getElementById(i); }
  function easyPw() { return "MPPL@" + (1000 + Math.floor(Math.random() * 9000)); }
  var box = null, share = "";
  function close() { if (box) { box.remove(); box = null; share = ""; } }
  function say(id, t, bad) { var e = g(id); if (e) { e.className = bad ? "err" : "note"; e.textContent = t || ""; } }
  function shareText(name, email, pw) { return "5S Photo Audit\nLink: " + location.origin + location.pathname + "\nEmail: " + email + "\nPassword: " + pw; }

  function open() {
    var u = window.ME; if (!u) return;
    close();
    box = document.createElement("div"); box.className = "modal";
    box.innerHTML = '<div class="box" role="dialog" aria-label="Account"><h2>' + esc(u.name) + '<button type="button" class="o" id="mx" style="margin-left:auto;padding:7px 14px;font-size:13px">Close</button></h2>' +
      '<div class="note">' + esc(u.email) + "<br>" + esc(u.dept) + " \u00b7 " + esc(u.role) + "</div>" +
      (u.canAdd ? '<h3>My Team</h3><div id="tl" class="note">Loading\u2026</div><div id="ts"></div>' +
        '<div class="fld"><label>Name</label><input id="tn" autocomplete="off"></div>' +
        '<div class="fld"><label>Email</label><input id="te" type="email" autocomplete="off"></div>' +
        (u.role === "Admin" ? '<div class="fld"><label>Department</label><input id="td" list="dl_dept" autocomplete="off"><datalist id="dl_dept"></datalist></div>' +
          '<div class="fld"><label>Role</label><select id="tr"><option>Member</option><option>Team lead</option></select></div>' : "") +
        '<div class="fld"><label>Password</label><input id="tp" autocomplete="off" value="' + easyPw() + '"></div>' +
        '<button type="button" id="ta" style="width:100%;margin-top:14px">Add person</button><p id="tm" class="note"></p>' : "") +
      '<h3>Change password</h3><div class="fld"><label>Current password</label><input id="po" type="password" autocomplete="current-password"></div>' +
      '<div class="fld"><label>New password</label><input id="pn" type="text" autocomplete="new-password"></div>' +
      '<button type="button" class="o" id="ps" style="width:100%;margin-top:14px">Save password</button><p id="pm" class="note"></p>' +
      '<button type="button" class="o" id="mo" style="width:100%;margin-top:14px">Sign out</button></div>';
    document.body.appendChild(box);
    box.onclick = function (e) { if (e.target === box) close(); };
    g("mx").onclick = close;
    g("mo").onclick = function () { close(); S5.signOut(); };
    g("ps").onclick = savePw;
    if (u.canAdd) { g("ta").onclick = add; g("tl").onclick = act; load(); }
  }
  async function load() {
    try {
      var r = await S5.api("team"), admin = window.ME.role === "Admin";
      if (!g("tl")) return;
      if (g("dl_dept")) g("dl_dept").innerHTML = r.depts.map(function (d) { return '<option value="' + esc(d) + '">'; }).join("");
      g("tl").className = r.people.length ? "" : "note";
      g("tl").innerHTML = r.people.length ? r.people.map(function (p) {
        return '<div class="per' + (p.active ? "" : " off") + '" data-e="' + esc(p.email) + '"><div><b>' + esc(p.name) + "</b><small>" + esc(p.email) + (admin ? "<br>" + esc(p.dept) + " \u00b7 " + esc(p.role) : "") + (p.active ? "" : "<br>Switched off") + "</small></div><div>" +
          (p.active ? '<button type="button" class="o" data-a="reset">New password</button><button type="button" class="o" data-a="off">Remove</button>' : '<button type="button" class="o" data-a="on">Add back</button>') + "</div></div>";
      }).join("") : "No one added yet.";
    } catch (e) { say("tl", e.message, true); }
  }
  function showShare(name, email, pw) {
    share = shareText(name, email, pw);
    g("ts").innerHTML = '<div class="share">Send this to ' + esc(name) + ":\n\n" + esc(share) + '</div><button type="button" class="o" id="tc" style="width:100%;margin-top:8px">Copy</button>';
    g("tc").onclick = async function () { try { await navigator.clipboard.writeText(share); this.textContent = "Copied"; } catch (e) { this.textContent = "Select the text above to copy"; } };
  }
  async function add() {
    var b = { name: g("tn").value.trim(), email: g("te").value.trim(), password: g("tp").value.trim(), dept: g("td") && g("td").value.trim(), role: g("tr") && g("tr").value };
    g("ta").disabled = true; say("tm", "Adding\u2026");
    try {
      var r = await S5.api("team_add", b);
      if (!g("tn")) return;
      showShare(b.name, r.email, b.password);
      g("tn").value = g("te").value = ""; g("tp").value = easyPw(); say("tm", b.name + " is added.");
      load();
    } catch (e) { say("tm", e.message, true); }
    if (g("ta")) g("ta").disabled = false;
  }
  async function act(e) {
    var b = e.target.closest("button"); if (!b) return;
    var row = b.closest(".per"), em = row.dataset.e, name = row.querySelector("b").textContent, a = b.dataset.a, pw = easyPw();
    if (a === "off" && !confirm("Remove " + name + "? They cannot sign in any more. Their old audits stay.")) return;
    if (a === "reset" && !confirm("Give " + name + " a new password? The old one stops working.")) return;
    b.disabled = true; say("tm", "Saving\u2026");
    try {
      if (a === "reset") { await S5.api("team_reset", { email: em, password: pw }); showShare(name, em, pw); say("tm", ""); b.disabled = false; }
      else { await S5.api("team_active", { email: em, active: a === "on" }); say("tm", ""); load(); }
    } catch (x) { say("tm", x.message, true); b.disabled = false; }
  }
  async function savePw() {
    g("ps").disabled = true; say("pm", "Saving\u2026");
    try {
      var r = await S5.api("password", { old: g("po").value, password: g("pn").value.trim() });
      S5.newToken(r.token);
      if (g("po")) { g("po").value = g("pn").value = ""; say("pm", "Password changed."); }
    } catch (e) { say("pm", e.message, true); }
    if (g("ps")) g("ps").disabled = false;
  }
  g("acct").onclick = open;
  document.addEventListener("keydown", function (e) { if (e.key === "Escape") close(); });
})();
