/**
 * 5S Photo Audit: Google Sheet + Drive backend.
 * Deploy as a Web app: Execute as = Me, Who has access = Anyone.
 * The page signs people in and calls App.gs. The tools below need the private secret and are for maintenance only.
 */
// The Sheet and Folder are created once by the 'setup' tool and remembered in Script properties.
function cfg_(k) { return PropertiesService.getScriptProperties().getProperty(k) || ''; }
var HEADERS = ['Date','Who','For Whom','Area Name','1S Score','2S Score','3S Score','4S Score','Overall Score','Report Link','Doc No','Department','Submitted By'];

function out_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  return out_({ ok: true, message: '5S backend is running' });
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    var b = JSON.parse(e.postData.contents);
    if (b.action) return appPost_(b);
    var secret = (typeof SECRET !== 'undefined' && SECRET) || PropertiesService.getScriptProperties().getProperty('SECRET');
    if (!secret || b.secret !== secret) return out_({ ok: false, error: 'forbidden' });
    var a = b.args || {};
    lock.waitLock(20000);
    var r;
    switch (b.tool) {
      case 'setup':         r = setup_(); break;
      case 'clean_tests':   r = cleanTests_(); break;
      case 'seed_users':    r = seedUsers_(a); break;
      case 'next_doc':      r = nextDoc_(a); break;
      case 'submit':        r = submit_(a); break;
      case 'fix_dates':     r = fixDates_(a); break;
      case 'get_values':    r = getValues_(a); break;
      case 'update_values': r = updateValues_(a); break;
      case 'append_values': r = appendValues_(a); break;
      case 'create_file':   r = createFile_(a); break;
      default: return out_({ ok: false, error: 'unknown tool ' + b.tool });
    }
    return out_({ ok: true, result: r });
  } catch (err) {
    return out_({ ok: false, error: String(err && err.message || err) });
  } finally {
    try { lock.releaseLock(); } catch (x) {}
  }
}

function ss_(a) {
  if (!cfg_('SHEET_ID') || a.spreadsheetId !== cfg_('SHEET_ID')) throw new Error('spreadsheet not allowed');
  return SpreadsheetApp.openById(cfg_('SHEET_ID'));
}

function getValues_(a) {
  return { values: ss_(a).getRange(a.range).getDisplayValues() };
}

function updateValues_(a) {
  var rng = ss_(a).getRange(a.range);
  var v = a.values;
  rng.offset(0, 0, v.length, v[0].length).setValues(v);
  return { updated: true };
}

function appendValues_(a) {
  var ss = ss_(a);
  var m = String(a.range).match(/^'?(.*?)'?!/);
  var sh = m ? ss.getSheetByName(m[1]) : ss.getSheets()[0];
  if (!sh) throw new Error('tab not found: ' + (m && m[1]));
  var rows = a.values, w = 0, i;
  for (i = 0; i < rows.length; i++) w = Math.max(w, rows[i].length);
  var padded = rows.map(function (r) { var c = r.slice(); while (c.length < w) c.push(''); return c; });
  var start = sh.getLastRow() + 1;
  sh.getRange(start, 1, padded.length, w).setValues(padded);
  return { appendedRows: padded.length, firstRow: start };
}

function createFile_(a) {
  if (!cfg_('FOLDER_ID') || a.parentId !== cfg_('FOLDER_ID')) throw new Error('folder not allowed');
  var bytes = Utilities.base64Decode(a.base64Content);
  var blob = Utilities.newBlob(bytes, a.contentMimeType || 'application/pdf', a.title);
  var f = DriveApp.getFolderById(cfg_('FOLDER_ID')).createFile(blob);
  return { id: f.getId(), webViewLink: f.getUrl() };
}

function setup_() {
  var p = PropertiesService.getScriptProperties();
  if (!p.getProperty('SHEET_ID')) {
    var ss = SpreadsheetApp.create('5S Audit Data');
    var sh = ss.getSheets()[0];
    sh.setName('Raw Data');
    sh.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold');
    sh.setFrozenRows(1);
    p.setProperty('SHEET_ID', ss.getId());
  }
  if (!p.getProperty('FOLDER_ID')) {
    p.setProperty('FOLDER_ID', DriveApp.createFolder('5S Folder').getId());
  }
  var sid = p.getProperty('SHEET_ID'), fid = p.getProperty('FOLDER_ID');
  return {
    sheetId: sid, sheetUrl: SpreadsheetApp.openById(sid).getUrl(),
    folderId: fid, folderUrl: DriveApp.getFolderById(fid).getUrl()
  };
}

/** Next unique document number, e.g. MPP/5S/26-27/0001. Counter per financial year; never reused. */
function nextDoc_(a) {
  var ss = ss_(a);
  var fy = String(a.fy || '');
  if (!/^\d{2}-\d{2}$/.test(fy)) throw new Error('bad financial year');
  var pre = String(a.prefix || 'MPP/5S');
  if (!/^[A-Za-z0-9\/-]{2,24}$/.test(pre)) throw new Error('bad prefix');
  var p = PropertiesService.getScriptProperties();
  var key = 'SEQ_' + pre + '_' + fy;
  var n = Number(p.getProperty(key)) || 0;
  // also look at the Doc No column so the counter can never fall behind the sheet
  var sh = ss.getSheetByName('Raw Data');
  if (sh && sh.getLastRow() > 1) {
    var vals = sh.getRange(2, 11, sh.getLastRow() - 1, 1).getValues();
    var head = pre + '/' + fy + '/';
    for (var i = 0; i < vals.length; i++) {
      var v = String(vals[i][0]);
      if (v.indexOf(head) === 0) n = Math.max(n, Number(v.slice(head.length)) || 0);
    }
  }
  n += 1;
  p.setProperty(key, String(n));
  return { docNo: pre + '/' + fy + '/' + ('0000' + n).slice(-4), seq: n };
}

/** One call: save the PDF in the Drive folder and add the row to the Sheet (with the link and Doc No). */
function submit_(a) {
  var ss = ss_(a);
  var sh = ss.getSheetByName('Raw Data');
  if (!sh) throw new Error('tab Raw Data not found');
  var link = '', err = '';
  if (a.pdf) {
    try {
      if (a.folderId !== cfg_('FOLDER_ID')) throw new Error('folder not allowed');
      var blob = Utilities.newBlob(Utilities.base64Decode(a.pdf), 'application/pdf', a.fileName);
      link = DriveApp.getFolderById(cfg_('FOLDER_ID')).createFile(blob).getUrl();
    } catch (e) { err = String(e && e.message || e); }
  }
  var H = HEADERS, n = H.length;
  var hdr = sh.getRange(1, 1, 1, n).getValues()[0];
  if (!hdr.join('')) {
    sh.getRange(1, 1, 1, n).setValues([H]).setFontWeight('bold');
  } else {
    for (var i = 0; i < n; i++) if (!hdr[i]) sh.getRange(1, i + 1).setValue(H[i]).setFontWeight('bold');
  }
  var row = (a.row || []).slice();
  var dm = String(row[0]).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dm) row[0] = new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]));
  row[9] = link;
  while (row.length < n) row.push('');
  var r = sh.getLastRow() + 1;
  sh.getRange(r, 1, 1, n).setValues([row]);
  sh.getRange(2, 1, Math.max(1, sh.getMaxRows() - 1), 1).setNumberFormat('dd-mmm-yy');
  return { link: link, err: err, row: r };
}

/** One-off: turn text dates (2026-11-20) in column A into real dates shown as dd-mmm-yy. */
function fixDates_(a) {
  var sh = ss_(a).getSheetByName('Raw Data');
  var last = sh.getLastRow(), changed = 0;
  if (last > 1) {
    var rng = sh.getRange(2, 1, last - 1, 1), vals = rng.getValues();
    for (var i = 0; i < vals.length; i++) {
      var m = String(vals[i][0]).match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (m) { vals[i][0] = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])); changed++; }
    }
    rng.setValues(vals);
  }
  sh.getRange(2, 1, Math.max(1, sh.getMaxRows() - 1), 1).setNumberFormat('dd-mmm-yy');
  return { converted: changed };
}
