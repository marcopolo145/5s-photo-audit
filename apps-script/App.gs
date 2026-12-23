/**
 * 5S Photo Audit: sign-in, teams and AI scoring. The web page calls this directly.
 * People are listed in the "Users" tab of the Sheet (edit name, department, role or active there if needed).
 * Passwords are never in the Sheet: only a salted hash is kept, in Script properties.
 * Roles: Admin (all teams), Team lead (own department), Member (submits audits only).
 */
var USER_HEAD = ['Name', 'Email', 'Department', 'Role', 'Active', 'Added By', 'Added On', 'Last Sign-in'];
var TOKEN_DAYS = 90, MAX_TRIES = 6, HASH_ROUNDS = 300;
var AI_MODELS = ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite']; // main, backup

function fail_(code, msg) { var e = new Error(msg); e.code = code; throw e; }
function props_() { return PropertiesService.getScriptProperties(); }
function book_() { return SpreadsheetApp.openById(cfg_('SHEET_ID')); }
function email_(s) { return String(s || '').trim().toLowerCase(); }
function safe_(s) { s = String(s == null ? '' : s).slice(0, 300); return /^[=+\-@]/.test(s) ? "'" + s : s; } // no formulas from user text
function hex_(b) { return b.map(function (x) { return ('0' + (x & 255).toString(16)).slice(-2); }).join(''); }

function appPost_(b) {
  try {
    if (b.action === 'login') return out_({ ok: true, result: login_(b) });
    var u = userOf_(b.token), r;
    switch (b.action) {
      case 'me':          r = pub_(u); break;
      case 'password':    r = changePassword_(u, b); break;
      case 'team':        r = team_(u); break;
      case 'team_add':    r = locked_(function () { return teamAdd_(u, b); }); break;
      case 'team_reset':  r = locked_(function () { return teamReset_(u, b); }); break;
      case 'team_active': r = locked_(function () { return teamActive_(u, b); }); break;
      case 'score_start': r = scoreStart_(b); break;
      case 'score_vote':  r = scoreVote_(b); break;
      case 'next_doc':    r = locked_(function () { return appDoc_(b); }); break;
      case 'submit':      r = locked_(function () { return appSubmit_(u, b); }); break;
      default: fail_('bad_request', 'Unknown action');
    }
    return out_({ ok: true, result: r });
  } catch (e) {
    return out_({ ok: false, code: e.code || 'server', error: String(e.message || e).slice(0, 300) });
  }
}
function locked_(fn) {
  var l = LockService.getScriptLock();
  if (!l.tryLock(25000)) fail_('busy', 'The server is busy. Please try again.');
  try { return fn(); } finally { SpreadsheetApp.flush(); l.releaseLock(); }
}

/* ---------- people ---------- */
function usersSheet_() {
  var ss = book_(), sh = ss.getSheetByName('Users');
  if (!sh) {
    sh = ss.insertSheet('Users');
    sh.getRange(1, 1, 1, USER_HEAD.length).setValues([USER_HEAD]).setFontWeight('bold');
    sh.setFrozenRows(1);
    sh.getRange('G2:H').setNumberFormat('dd-mmm-yy hh:mm');
  }
  return sh;
}
function users_() {
  var sh = usersSheet_(), n = sh.getLastRow();
  if (n < 2) return [];
  return sh.getRange(2, 1, n - 1, USER_HEAD.length).getValues().map(function (r, i) {
    return { row: i + 2, name: String(r[0]), email: email_(r[1]), dept: String(r[2]).trim(), role: String(r[3]).trim(), active: /^(yes|true)$/i.test(String(r[4])), by: String(r[5]) };
  }).filter(function (u) { return u.email; });
}
function find_(em) { return users_().filter(function (u) { return u.email === em; })[0]; }
function pub_(u) { return { name: u.name, email: u.email, dept: u.dept, role: u.role, canAdd: u.role === 'Admin' || u.role === 'Team lead' }; }

/* ---------- passwords and sign-in ---------- */
function hash_(pw, salt) {
  var h = salt + '|' + pw;
  for (var i = 0; i < HASH_ROUNDS; i++) h = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, h + '|' + salt, Utilities.Charset.UTF_8));
  return h;
}
function setPw_(em, pw) {
  pw = String(pw || '');
  if (pw.length < 6) fail_('weak', 'The password needs at least 6 characters.');
  var old = JSON.parse(props_().getProperty('PW_' + em) || '{}'), salt = Utilities.getUuid();
  props_().setProperty('PW_' + em, JSON.stringify({ s: salt, h: hash_(pw, salt), v: (old.v || 0) + 1 })); // new v signs out old devices
  CacheService.getScriptCache().remove('TRY_' + em);
}
function checkPw_(em, pw) {
  var c = CacheService.getScriptCache(), k = 'TRY_' + em, n = Number(c.get(k)) || 0;
  if (n >= MAX_TRIES) fail_('locked', 'Too many wrong tries. Please wait 10 minutes.');
  var rec = JSON.parse(props_().getProperty('PW_' + em) || 'null');
  if (rec && hash_(String(pw || ''), rec.s) === rec.h) { c.remove(k); return rec; }
  c.put(k, String(n + 1), 600);
  return null;
}
function key_() {
  var k = props_().getProperty('TOKEN_KEY');
  if (!k) { k = Utilities.getUuid() + Utilities.getUuid(); props_().setProperty('TOKEN_KEY', k); }
  return k;
}
function sign_(p) { return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(p, key_())); }
function token_(em, v) {
  var p = Utilities.base64EncodeWebSafe(JSON.stringify({ e: em, v: v, x: Date.now() + TOKEN_DAYS * 864e5 }));
  return p + '.' + sign_(p);
}
function login_(b) {
  var em = email_(b.email), rec = checkPw_(em, b.password), u = rec && find_(em);
  if (!u) fail_('wrong', 'Wrong email or password.');
  if (!u.active) fail_('inactive', 'This account is switched off. Ask your team lead.');
  usersSheet_().getRange(u.row, 8).setValue(new Date());
  return { token: token_(em, rec.v), user: pub_(u) };
}
function userOf_(t) {
  var q = String(t || '').split('.'), d;
  if (q.length !== 2 || sign_(q[0]) !== q[1]) fail_('signed_out', 'Please sign in again.');
  d = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(q[0])).getDataAsString());
  var rec = JSON.parse(props_().getProperty('PW_' + d.e) || 'null'), u = d.x > Date.now() && rec && rec.v === d.v && find_(d.e);
  if (!u || !u.active) fail_('signed_out', 'Please sign in again.');
  return u;
}
function changePassword_(u, b) {
  if (!checkPw_(u.email, b.old)) fail_('wrong', 'The current password is wrong.');
  setPw_(u.email, b.password);
  return { token: token_(u.email, JSON.parse(props_().getProperty('PW_' + u.email)).v) };
}

/* ---------- teams ---------- */
function mayManage_(u, x) {
  if (u.email === x.email) return false;
  return u.role === 'Admin' || (u.role === 'Team lead' && x.role === 'Member' && x.dept === u.dept);
}
function needLead_(u) { if (!pub_(u).canAdd) fail_('forbidden', 'Only a team lead can do this.'); }
function team_(u) {
  needLead_(u);
  var all = users_();
  return {
    people: all.filter(function (x) { return mayManage_(u, x); }).map(function (x) { return { name: x.name, email: x.email, dept: x.dept, role: x.role, active: x.active }; }),
    depts: u.role === 'Admin' ? all.map(function (x) { return x.dept; }).filter(function (d, i, a) { return d && a.indexOf(d) === i; }).sort() : [u.dept]
  };
}
function teamAdd_(u, b) {
  needLead_(u);
  var em = email_(b.email), name = String(b.name || '').trim();
  if (!name) fail_('bad_request', 'Enter the name.');
  if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(em)) fail_('bad_request', 'Enter a correct email.');
  if (find_(em)) fail_('exists', 'This email already has an account.');
  var admin = u.role === 'Admin', dept = admin ? String(b.dept || '').trim() : u.dept, role = admin && b.role === 'Team lead' ? 'Team lead' : 'Member';
  if (!dept) fail_('bad_request', 'Enter the department.');
  setPw_(em, b.password); // checks the length before the row is written
  usersSheet_().appendRow([safe_(name), em, safe_(dept), role, 'Yes', u.email, new Date(), '']);
  return { email: em };
}
function teamTarget_(u, b) {
  needLead_(u);
  var x = find_(email_(b.email));
  if (!x || !mayManage_(u, x)) fail_('forbidden', 'This person is not in your team.');
  return x;
}
function teamReset_(u, b) { var x = teamTarget_(u, b); setPw_(x.email, b.password); return { email: x.email }; }
function teamActive_(u, b) { var x = teamTarget_(u, b); usersSheet_().getRange(x.row, 5).setValue(b.active ? 'Yes' : 'No'); return { active: !!b.active }; }

/* ---------- save an audit: department and submitter come from the sign-in, not from the page ---------- */
function appDoc_(b) { // a retry with the same request id gets the same number back
  var c = CacheService.getScriptCache(), k = 'D' + String(b.rid || Utilities.getUuid()).slice(0, 60), had = c.get(k);
  if (had) return { docNo: had };
  var r = nextDoc_({ spreadsheetId: cfg_('SHEET_ID'), fy: b.fy, prefix: b.prefix });
  c.put(k, r.docNo, 21600);
  return r;
}
function appSubmit_(u, b) {
  var no = String((b.row || [])[10] || ''), sh = book_().getSheetByName('Raw Data');
  if (!no) fail_('bad_request', 'The document number is missing.');
  var hit = sh.getLastRow() > 1 && sh.getRange(2, 11, sh.getLastRow() - 1, 1).createTextFinder(no).matchEntireCell(true).findNext();
  if (hit) return { link: String(sh.getRange(hit.getRow(), 10).getValue()), err: '', row: hit.getRow() }; // already saved: a retry adds nothing
  var row = (b.row || []).slice(0, 11).map(function (v) { return typeof v === 'number' ? v : safe_(v); });
  while (row.length < 11) row.push('');
  row.push(u.dept, u.name + ' (' + u.email + ')');
  return submit_({ spreadsheetId: cfg_('SHEET_ID'), folderId: cfg_('FOLDER_ID'), fileName: String(b.fileName || 'audit.pdf').slice(0, 150), pdf: b.pdf, row: row });
}

/* ---------- AI scoring ----------
 * score_start: the photos are uploaded once and kept for 20 minutes. If the same photos were scored before, that result is returned.
 * score_vote: one AI answer. The page runs several side by side; as soon as enough answers are in, the middle score of each
 * point is the result. A stuck AI call therefore never holds up an audit. */
function scoreStart_(b) {
  var prompt = String(b.prompt || '').slice(0, 60000), imgs = (b.images || []).slice(0, 8);
  if (!imgs.length) fail_('bad_request', 'No photos received.');
  var photoHash = sha_(imgs.join('|')), key = sha_(AI_MODELS[0] + '|v' + (b.votes === 3 ? 3 : 1) + '|' + prompt + '|' + photoHash), sh = cacheSheet_();
  var hit = sh.getLastRow() > 1 && sh.getRange(2, 1, sh.getLastRow() - 1, 1).createTextFinder(key).matchEntireCell(true).findNext();
  var out = { job: key, model: AI_MODELS[0], photo_hash: photoHash };
  if (hit) { out.json = JSON.parse(sh.getRange(hit.getRow(), 2).getValue()); return out; }
  var t = JSON.stringify({ p: prompt, i: imgs }), parts = {}, n = Math.ceil(t.length / 90000);
  if (n > 60) fail_('bad_request', 'The photos are too large.');
  for (var i = 0; i < n; i++) parts['J' + key + '_' + i] = t.slice(i * 90000, (i + 1) * 90000);
  parts['J' + key] = String(n);
  CacheService.getScriptCache().putAll(parts, 1200);
  return out;
}
function scoreVote_(b) {
  var key = String(b.job || ''), c = CacheService.getScriptCache(), done, n = Number(/^[0-9a-f]{64}$/.test(key) && c.get('J' + key)), names = [], err = {};
  if (!n) fail_('expired', 'Please press Submit again.');
  for (var i = 0; i < n; i++) names.push('J' + key + '_' + i);
  var got = c.getAll(names), job = JSON.parse(names.map(function (k) { return got[k] || ''; }).join(''));
  var ans = ask_(AI_MODELS[b.backup ? 1 : 0], job.p, job.i, Number(b.seed) || 0, err);
  return locked_(function () {
    if ((done = c.get('F' + key))) return { json: JSON.parse(done) };
    var votes = JSON.parse(c.get('V' + key) || '[]');
    if (ans) { votes.push(ans); c.put('V' + key, JSON.stringify(votes), 1200); }
    if (votes.length < Math.max(1, Math.min(3, Number(b.need) || 1))) return { failed: !ans, busy: !!err.busy };
    done = JSON.stringify(merge_(votes));
    c.put('F' + key, done, 1200);
    if (done.length < 49000) cacheSheet_().appendRow([key, done, new Date()]);
    return { json: JSON.parse(done) };
  });
}
function sha_(t) { return hex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, t, Utilities.Charset.UTF_8)); }
function cacheSheet_() {
  var ss = book_(), sh = ss.getSheetByName('AI Cache');
  if (!sh) { sh = ss.insertSheet('AI Cache'); sh.getRange(1, 1, 1, 3).setValues([['Key', 'Result', 'Saved']]); sh.hideSheet(); }
  return sh;
}
function ask_(model, prompt, imgs, seed, err) {
  try {
    var r = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true, headers: { 'x-goog-api-key': GEMINI_KEY },
      payload: JSON.stringify({
        contents: [{ parts: imgs.map(function (d) { return { inline_data: { mime_type: 'image/jpeg', data: d } }; }).concat([{ text: prompt + '\n\nReturn ONLY valid JSON, nothing else.' }]) }],
        generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 8192, temperature: 0.4, topP: 1, seed: 1000 + seed * 7919 }
      })
    });
    if (r.getResponseCode() !== 200) { err.busy = r.getResponseCode() === 429 || r.getResponseCode() === 503; console.warn('AI ' + model + ' ' + r.getResponseCode()); return null; }
    var t = JSON.parse(r.getContentText()).candidates[0].content.parts.map(function (p) { return p.text || ''; }).join('');
    return JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
  } catch (e) { console.warn('AI ' + model + ': ' + e); return null; }
}
function merge_(votes) {
  if (votes.length === 1 || !votes[0].items) return votes[0];
  var maps = votes.map(function (v) { var m = {}; (v.items || []).forEach(function (it) { m[it.id] = it; }); return m; }), ids = [], mid = {};
  maps.forEach(function (m) { Object.keys(m).forEach(function (id) { if (ids.indexOf(id) < 0) ids.push(id); }); });
  ids.forEach(function (id) {
    var ps = maps.map(function (m) { return m[id] && m[id].p; }).filter(function (p) { return typeof p === 'number'; }).sort(function (x, y) { return x - y; }), h = ps.length >> 1;
    mid[id] = ps.length >= Math.ceil(votes.length / 2) ? (ps.length % 2 ? ps[h] : Math.round((ps[h - 1] + ps[h]) / 2)) : null; // "not visible" only if most answers say so
  });
  var best = 0, bd = Infinity; // wording and actions come from the answer closest to the middle
  maps.forEach(function (m, i) {
    var d = ids.reduce(function (t, id) { var p = m[id] && m[id].p; return t + Math.abs((typeof p === 'number' ? p : -5) - (mid[id] == null ? -5 : mid[id])); }, 0);
    if (d < bd) { bd = d; best = i; }
  });
  var res = votes[best];
  res.items = ids.map(function (id) { var it = maps[best][id] || { id: id }; it.p = mid[id]; return it; });
  return res;
}

/** Run once in the editor after the AI permission is added, so Google asks the owner to allow it. */
function allowAI() { console.log(UrlFetchApp.fetch('https://generativelanguage.googleapis.com/', { muteHttpExceptions: true }).getResponseCode()); }

/** Maintenance (needs the script secret): create accounts, or update name, department, role and password. */
function seedUsers_(a) {
  return (a.users || []).map(function (x) {
    var em = email_(x.email), u = find_(em), sh = usersSheet_();
    if (u) sh.getRange(u.row, 1, 1, 5).setValues([[x.name, em, x.dept, x.role, 'Yes']]);
    else sh.appendRow([x.name, em, x.dept, x.role, 'Yes', 'Setup', new Date(), '']);
    if (x.password) setPw_(em, x.password);
    SpreadsheetApp.flush();
    return em + (u ? ' updated' : ' added');
  });
}

/** Maintenance: remove only my own test rows (auditor "Test Auditor"), their PDFs, and example.com accounts. */
function cleanTests_() {
  var out = { rows: 0, files: 0, users: 0 }, sh = book_().getSheetByName('Raw Data'), v = sh.getDataRange().getDisplayValues();
  for (var i = v.length - 1; i > 0; i--) {
    if (!/Test Auditor$/.test(v[i][1]) || !/^TEST/.test(v[i][3])) continue;
    var m = v[i][9].match(/\/d\/([\w-]+)/);
    if (m) { DriveApp.getFileById(m[1]).setTrashed(true); out.files++; }
    sh.deleteRow(i + 1); out.rows++;
  }
  users_().reverse().forEach(function (u) {
    if (!/@example\.com$/.test(u.email)) return;
    usersSheet_().deleteRow(u.row); props_().deleteProperty('PW_' + u.email); out.users++;
  });
  return out;
}
