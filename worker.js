import { nasheeds } from "./nasheeds.js";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Admin-Token, X-Device-Key",
  "Access-Control-Max-Age": "86400",
  "Content-Type": "application/json; charset=utf-8"
};
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: cors });
const clean = v => String(v ?? "").trim();
const normalize = v => clean(v).toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
const validEmail = v => v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const validCoords = (lat, lon) => Number.isFinite(lat) && Number.isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;

// Creates any missing tables (same definitions as schema.sql + schema_additive.sql), so login never fails
// just because a migration was not run. Existing tables and data are never touched.
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS banners (id TEXT PRIMARY KEY, title TEXT NOT NULL, image TEXT, link TEXT, start_date TEXT, end_date TEXT, lat REAL, lon REAL, radius_km REAL, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS submission_owner (request_id TEXT PRIMARY KEY, user_key TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS masjid_follows (user_key TEXT NOT NULL, masjid_id TEXT NOT NULL, is_primary INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, PRIMARY KEY (user_key, masjid_id))`,
  `CREATE INDEX IF NOT EXISTS idx_follows_masjid ON masjid_follows(masjid_id)`,
  `CREATE TABLE IF NOT EXISTS users (email TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at TEXT NOT NULL, last_login_at TEXT NOT NULL, login_count INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS login_events (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL, user_id TEXT NOT NULL, logged_in_at TEXT NOT NULL, user_agent TEXT)`,
  `CREATE INDEX IF NOT EXISTS idx_login_events_email ON login_events(email)`,
  `CREATE INDEX IF NOT EXISTS idx_login_events_time ON login_events(logged_in_at)`,
  `CREATE TABLE IF NOT EXISTS mobile_users (mobile TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, last_login_at TEXT NOT NULL, login_count INTEGER NOT NULL DEFAULT 1)`,
  `CREATE TABLE IF NOT EXISTS mobile_login_events (id INTEGER PRIMARY KEY AUTOINCREMENT, mobile TEXT NOT NULL, user_id TEXT NOT NULL, logged_in_at TEXT NOT NULL, user_agent TEXT)`,
  `CREATE INDEX IF NOT EXISTS idx_mobile_events_mobile ON mobile_login_events(mobile)`,
  `CREATE INDEX IF NOT EXISTS idx_mobile_events_time ON mobile_login_events(logged_in_at)`,
  `CREATE TABLE IF NOT EXISTS masjid_submissions (request_id TEXT PRIMARY KEY, name TEXT NOT NULL, normalized_name TEXT NOT NULL, owner_email TEXT NOT NULL, address TEXT NOT NULL, city TEXT NOT NULL, normalized_city TEXT NOT NULL, pincode TEXT, phone TEXT, description TEXT, lat REAL NOT NULL, lon REAL NOT NULL, status TEXT NOT NULL DEFAULT 'pending', duplicate_candidates TEXT NOT NULL DEFAULT '[]', submitted_at TEXT NOT NULL, reviewed_at TEXT, review_note TEXT)`,
  `CREATE INDEX IF NOT EXISTS idx_masjid_submissions_status ON masjid_submissions(status)`,
  `CREATE INDEX IF NOT EXISTS idx_masjid_submissions_name_city ON masjid_submissions(normalized_name, normalized_city)`,
  `CREATE TABLE IF NOT EXISTS masjids (masjid_id TEXT PRIMARY KEY, name TEXT NOT NULL, normalized_name TEXT NOT NULL, owner_email TEXT NOT NULL, address TEXT NOT NULL, city TEXT NOT NULL, normalized_city TEXT NOT NULL, pincode TEXT, phone TEXT, description TEXT, lat REAL NOT NULL, lon REAL NOT NULL, source_request_id TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'approved', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_masjids_name_city ON masjids(normalized_name, normalized_city)`,
  `CREATE INDEX IF NOT EXISTS idx_masjids_owner_email ON masjids(owner_email)`,
  `CREATE INDEX IF NOT EXISTS idx_masjids_geo ON masjids(lat, lon)`,
  `CREATE TABLE IF NOT EXISTS submission_extra (request_id TEXT PRIMARY KEY, extra TEXT NOT NULL DEFAULT '{}')`,
  `CREATE TABLE IF NOT EXISTS masjid_details (masjid_id TEXT PRIMARY KEY, address2 TEXT, email TEXT, website TEXT, maktab INTEGER NOT NULL DEFAULT 0, women_area INTEGER NOT NULL DEFAULT 0, fiqh TEXT, capacity INTEGER, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS jamaat_times (masjid_id TEXT PRIMARY KEY, fajr TEXT, zohar TEXT, asr TEXT, magrib TEXT, isha TEXT, juma TEXT, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS masjid_reports (report_id TEXT PRIMARY KEY, masjid_id TEXT NOT NULL, reason TEXT NOT NULL, details TEXT, reporter TEXT, status TEXT NOT NULL DEFAULT 'open', submitted_at TEXT NOT NULL, resolved_at TEXT)`,
  `CREATE INDEX IF NOT EXISTS idx_reports_status ON masjid_reports(status)`,
  `CREATE TABLE IF NOT EXISTS masjid_changes (id INTEGER PRIMARY KEY AUTOINCREMENT, masjid_id TEXT NOT NULL, name TEXT NOT NULL, mobile TEXT, changes TEXT NOT NULL, changed_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS masjid_editors (masjid_id TEXT NOT NULL, mobile TEXT NOT NULL, user_key TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, PRIMARY KEY (masjid_id, mobile, user_key))`,
  `CREATE TABLE IF NOT EXISTS rate_limits (k TEXT PRIMARY KEY, win INTEGER NOT NULL, n INTEGER NOT NULL)`
];
let schemaReady = null;
function ensureSchema(db) {
  if (!db) return Promise.reject(new Error("D1 binding DB is missing in wrangler.toml"));
  if (!schemaReady) schemaReady = db.batch(SCHEMA.map(q => db.prepare(q))).catch(e => { schemaReady = null; throw e; });
  return schemaReady;
}
function distanceMeters(aLat, aLon, bLat, bLon) {
  const r = Math.PI / 180, dLat = (bLat - aLat) * r, dLon = (bLon - aLon) * r;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}
async function duplicateCandidates(db, item, excludeId) {
  const rows = await db.prepare(`SELECT masjid_id AS id, name, city, lat, lon, 'approved' AS record_type FROM masjids
    UNION ALL SELECT request_id AS id, name, city, lat, lon, 'pending' AS record_type FROM masjid_submissions WHERE status='pending'`).all();
  return (rows.results || []).map(x => ({ ...x, distance_m: Math.round(distanceMeters(item.lat, item.lon, x.lat, x.lon)) }))
    .filter(x => x.id !== excludeId && (x.distance_m <= 100 || (normalize(x.name) === item.normalized_name && normalize(x.city) === item.normalized_city)))
    .slice(0, 10);
}
const TIME_RE = /^([01]?\d|2[0-3]):[0-5]\d$/;
const TIME_KEYS = ["fajr", "zohar", "asr", "magrib", "isha", "juma"];
const flag = v => v === true || v === 1 || v === "1" || String(v).toLowerCase() === "true";
// Reads the optional mosque fields from a request body. Only fields present in the body are returned,
// so the same function serves both "submit" (fills defaults later) and "edit" (partial update).
function parseExtras(body) {
  const details = {}, times = {};
  if ("address2" in body) details.address2 = clean(body.address2).slice(0, 300);
  if ("email" in body) {
    const e = clean(body.email).toLowerCase();
    if (e && !validEmail(e)) return { error: "Invalid mosque email" };
    details.email = e;
  }
  if ("website" in body) {
    let w = clean(body.website);
    if (w) {
      if (!/^https?:\/\//i.test(w)) w = "https://" + w;
      try { new URL(w); } catch { return { error: "Invalid website" }; }
      if (w.length > 200) return { error: "Website too long" };
    }
    details.website = w;
  }
  if ("maktab" in body) details.maktab = flag(body.maktab) ? 1 : 0;
  if ("womenArea" in body) details.women_area = flag(body.womenArea) ? 1 : 0;
  if ("fiqh" in body) details.fiqh = clean(body.fiqh).slice(0, 40);
  if ("capacity" in body) {
    const raw = clean(body.capacity);
    if (raw === "") details.capacity = null;
    else {
      const c = Number(raw);
      if (!Number.isInteger(c) || c < 0 || c > 1000000) return { error: "Capacity must be a whole number" };
      details.capacity = c;
    }
  }
  const t = body.times && typeof body.times === "object" ? body.times : {};
  for (const k of TIME_KEYS) {
    if (!(k in t)) continue;
    const v = clean(t[k]);
    if (v && !TIME_RE.test(v)) return { error: `Invalid time for ${k}. Use HH:MM` };
    times[k] = v || null;
  }
  return { details, times };
}
const MASJID_SELECT = `SELECT m.masjid_id,m.name,m.address,m.city,m.pincode,m.phone,m.description,m.lat,m.lon,
  d.address2,d.email,d.website,d.maktab,d.women_area,d.fiqh,d.capacity,
  t.fajr,t.zohar,t.asr,t.magrib,t.isha,t.juma
  FROM masjids m LEFT JOIN masjid_details d ON d.masjid_id=m.masjid_id LEFT JOIN jamaat_times t ON t.masjid_id=m.masjid_id`;
const shapeMasjid = r => ({
  masjid_id: r.masjid_id, name: r.name, address: r.address, address2: r.address2 || "", city: r.city, pincode: r.pincode, phone: r.phone, description: r.description,
  lat: r.lat, lon: r.lon, email: r.email || "", website: r.website || "", maktab: !!r.maktab, womenArea: !!r.women_area, fiqh: r.fiqh || "", capacity: r.capacity ?? null,
  times: { fajr: r.fajr ?? null, zohar: r.zohar ?? null, asr: r.asr ?? null, magrib: r.magrib ?? null, isha: r.isha ?? null, juma: r.juma ?? null }
});
// Simple per-IP, per-endpoint limit: `limit` requests per minute. Fails open if the DB errors.
async function rateLimited(request, env, bucket, limit) {
  const key = `${bucket}:${request.headers.get("CF-Connecting-IP") || "unknown"}`, win = Math.floor(Date.now() / 60000);
  try {
    const row = await env.DB.prepare(`INSERT INTO rate_limits (k,win,n) VALUES (?,?,1) ON CONFLICT(k) DO UPDATE SET n=CASE WHEN rate_limits.win=excluded.win THEN rate_limits.n+1 ELSE 1 END, win=excluded.win RETURNING n`).bind(key, win).first();
    return !!row && row.n > limit;
  } catch { return false; }
}
async function isAdmin(request, env) {
  return !!env.ADMIN_TOKEN && request.headers.get("X-Admin-Token") === env.ADMIN_TOKEN;
}
const EDITORS_HTML = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Editor approval</title>
<style>body{font-family:system-ui;max-width:600px;margin:auto;padding:14px}input,button,a{font-size:16px;padding:10px;margin:4px 4px 4px 0}div.c{border:1px solid #ccc;border-radius:10px;padding:10px;margin:8px 0}</style>
<h2>Editor approval</h2><input id="k" type="password" placeholder="Admin token"><button id="go">Load</button><div id="o"></div>
<script>
const $=i=>document.getElementById(i),add=(p,t,x)=>{const n=document.createElement(t);n.textContent=x||'';p.append(n);return n};
async function load(body){const r=await fetch('/api/admin/editors',{method:body?'POST':'GET',headers:{'Content-Type':'application/json','X-Admin-Token':$('k').value},body:body&&JSON.stringify(body)}),d=await r.json();
$('o').textContent=d.ok?(d.editors.length?'':'No requests'):d.error;
(d.editors||[]).forEach(e=>{const c=add($('o'),'div');c.className='c';add(c,'b',e.name+' ('+e.status+')');add(c,'div',e.masjid+', '+e.city+' - '+e.mobile);
add(c,'a','Call').href='tel:'+e.mobile;add(c,'a','WhatsApp').href='https://wa.me/'+e.mobile.replace('+','');
add(c,'button','Approve').onclick=()=>load({id:e.id,status:'approved'});add(c,'button','Reject').onclick=()=>load({id:e.id,status:'rejected'})})}
$('go').onclick=()=>load();
</script>`;
const ADS_TABLE = "CREATE TABLE IF NOT EXISTS ad_requests (id TEXT PRIMARY KEY, name TEXT, business TEXT, mobile TEXT, city TEXT, days TEXT, budget TEXT, message TEXT, status TEXT DEFAULT 'new', created_at TEXT)";
const ADS_HTML = "<!doctype html><html lang=\"hi\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"robots\" content=\"noindex\"><title>Ad requests</title>\n<style>body{font-family:system-ui;max-width:640px;margin:auto;padding:14px}input,select,button{font:inherit;padding:9px;margin:4px 4px 4px 0}.c{border:1px solid #8886;border-radius:10px;padding:12px;margin:10px 0;white-space:pre-wrap}a{margin-right:14px}</style></head><body>\n<h2>Advertisement requests</h2><a href=\"/admin\">Admin</a><a href=\"/admin/banners\">Banner lagayein / hatayein</a>\n<div><input id=\"t\" type=\"password\" placeholder=\"Admin token\"><button id=\"go\">Load</button></div><p id=\"m\"></p><div id=\"v\"></div>\n<script>\nvar $=function(i){return document.getElementById(i)},S={new:\"New\",contacted:\"Baat hui\",paid:\"Payment aaya\",live:\"Ad live\",closed:\"Khatam\"};\nfunction api(p,o){o=o||{};o.headers={\"X-Admin-Token\":sessionStorage.getItem(\"adm\")||\"\",\"Content-Type\":\"application/json\"};return fetch(p,o).then(function(r){return r.json()})}\nfunction el(n,t){var e=document.createElement(n);if(t)e.textContent=t;return e}\nfunction load(){$(\"m\").textContent=\"Loading\";api(\"/api/admin/ad-requests\").then(function(d){$(\"v\").textContent=\"\";if(!d.ok){$(\"m\").textContent=d.error;return}$(\"m\").textContent=d.requests.length?\"\":\"Abhi koi request nahi.\";\nd.requests.forEach(function(r){var c=el(\"div\");c.className=\"c\";c.appendChild(el(\"div\",r.name+\" | \"+r.business+\"\\n\"+r.mobile+\" | \"+r.city+\"\\nDin: \"+r.days+\" | Budget: \"+r.budget+\"\\n\"+r.message+\"\\n\"+new Date(r.created_at).toLocaleString()));\nvar a=el(\"a\",\"Call\");a.href=\"tel:\"+r.mobile;var w=el(\"a\",\"WhatsApp\");w.href=\"https://wa.me/91\"+r.mobile;w.target=\"_blank\";var s=el(\"select\");for(var k in S){var o=el(\"option\",S[k]);o.value=k;s.appendChild(o)}s.value=r.status;\ns.onchange=function(){api(\"/api/admin/ad-status\",{method:\"POST\",body:JSON.stringify({id:r.id,status:s.value})}).then(function(x){$(\"m\").textContent=x.ok?\"Saved\":x.error})};c.appendChild(a);c.appendChild(w);c.appendChild(s);$(\"v\").appendChild(c)})}).catch(function(){$(\"m\").textContent=\"Network error\"})}\n$(\"go\").onclick=function(){if($(\"t\").value.trim())sessionStorage.setItem(\"adm\",$(\"t\").value.trim());$(\"t\").value=\"\";load()};if(sessionStorage.getItem(\"adm\"))load();\n</script></body></html>";
const ADMIN_HTML = "<!doctype html>\n<html lang=\"en\"><head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<meta name=\"robots\" content=\"noindex\">\n<title>BARAR SALAT TIME Admin</title>\n<style>\n:root{--bg:#2a0b10;--panel:#3a1017;--line:#6b4a2a;--gold:#d4af5a;--text:#f3e9d2;--muted:#b9a98a;--ok:#4f9a5f;--bad:#b4473f;color-scheme:dark}\n*{box-sizing:border-box}\nbody{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,sans-serif;padding:12px 12px 48px;max-width:720px;margin-inline:auto}\nh1{font-size:20px;color:var(--gold);margin:8px 0 12px}\nh2{font-size:17px;margin:0 0 4px}\ninput,textarea,button{font:inherit;border-radius:10px}\ninput,textarea{width:100%;padding:10px 12px;background:#240a0e;color:var(--text);border:1px solid var(--line)}\nbutton{padding:10px 16px;border:1px solid var(--gold);background:transparent;color:var(--gold);cursor:pointer}\nbutton.solid{background:var(--gold);color:#2a0b10;font-weight:600}\nbutton.ok{border-color:var(--ok);color:#fff;background:var(--ok)}\nbutton.bad{border-color:var(--bad);color:#fff;background:var(--bad)}\nbutton:disabled{opacity:.5}\nbutton:focus-visible,input:focus-visible,textarea:focus-visible{outline:2px solid var(--gold);outline-offset:2px}\n.row{display:flex;gap:8px;flex-wrap:wrap;margin:8px 0}\n.row>*{flex:1 1 auto}\n.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:14px;margin:12px 0}\n.muted{color:var(--muted);font-size:14px}\n.dup{border-left:3px solid var(--bad);padding:6px 10px;margin:8px 0;background:#2a0b10;font-size:14px}\n.tabs{display:flex;gap:8px;margin:12px 0}\n.tabs button{flex:1}\n.tabs button.on{background:var(--gold);color:#2a0b10;font-weight:600}\n.msg{padding:10px 12px;border-radius:10px;margin:10px 0;background:#240a0e;border:1px solid var(--line)}\n.msg.err{border-color:var(--bad)}\na{color:var(--gold)}\ntable{width:100%;border-collapse:collapse;font-size:14px}\ntd,th{padding:6px 4px;border-bottom:1px solid var(--line);text-align:left;word-break:break-all}\n</style></head><body>\n<h1>BARAR SALAT TIME Admin</h1><p><a href=\"/admin/masjids\">Masjid Edit / Delete</a> | <a href=\"/admin/banners\">Banners</a></p>\n<div id=\"login\" class=\"card\">\n  <label for=\"tok\" class=\"muted\">Admin token</label>\n  <input id=\"tok\" type=\"password\" autocomplete=\"off\" placeholder=\"Paste ADMIN_TOKEN\">\n  <div class=\"row\"><button class=\"solid\" id=\"go\">Sign in</button></div>\n</div>\n<div id=\"app\" hidden>\n  <div class=\"tabs\">\n    <a href=\"/admin/ads\">Ad requests</a> <button id=\"t-req\" class=\"on\">Requests</button>\n    <button id=\"t-usr\">Users</button>\n    <button id=\"t-rep\">Reports</button>\n    <button id=\"out\">Sign out</button>\n  </div>\n  <div id=\"msg\" class=\"msg\" hidden></div>\n  <div id=\"view\"></div>\n</div>\n<script>\n(function(){\nvar $=function(i){return document.getElementById(i)};\nvar tok=sessionStorage.getItem(\"adm\")||\"\";\nfunction el(tag,txt,cls){var e=document.createElement(tag);if(txt!=null)e.textContent=txt;if(cls)e.className=cls;return e}\nfunction say(t,err){var m=$(\"msg\");m.textContent=t;m.className=\"msg\"+(err?\" err\":\"\");m.hidden=!t}\nfunction api(path,opt){\n  opt=opt||{};opt.headers=Object.assign({\"X-Admin-Token\":tok,\"Content-Type\":\"application/json\"},opt.headers||{});\n  return fetch(path,opt).then(function(r){return r.json().catch(function(){return {ok:false,error:\"Bad response\"}}).then(function(d){d._status=r.status;return d})});\n}\nfunction show(on){$(\"login\").hidden=on;$(\"app\").hidden=!on}\nfunction loadReq(){\n  say(\"Loading\u2026\");\n  api(\"/api/admin/masjid-requests\").then(function(d){\n    var v=$(\"view\");v.textContent=\"\";\n    if(d._status===401){say(\"Wrong token.\",true);sessionStorage.removeItem(\"adm\");show(false);return}\n    if(!d.ok){say(d.error||\"Could not load requests.\",true);return}\n    say(d.requests.length?\"\":\"No pending requests.\");\n    d.requests.forEach(function(r){v.appendChild(card(r))});\n  }).catch(function(){say(\"Network error. Check internet and try again.\",true)});\n}\nfunction dupBox(list){\n  var f=document.createDocumentFragment();\n  list.forEach(function(x){\n    f.appendChild(el(\"div\",x.name+\" (\"+x.city+\"), \"+x.distance_m+\" m away, \"+x.record_type,\"dup\"));\n  });return f;\n}\nfunction card(r){\n  var c=el(\"div\",null,\"card\");\n  c.appendChild(el(\"h2\",r.name));\n  c.appendChild(el(\"div\",r.address+\", \"+r.city+(r.pincode?\" \"+r.pincode:\"\"),\"muted\"));\n  c.appendChild(el(\"div\",\"Owner: \"+r.owner_email+(r.phone?\"  |  Phone: \"+r.phone:\"\"),\"muted\"));\n  if(r.description)c.appendChild(el(\"div\",r.description));\n  var a=el(\"a\",\"Open location on map\");a.href=\"https://www.google.com/maps?q=\"+encodeURIComponent(r.lat+\",\"+r.lon);a.target=\"_blank\";a.rel=\"noopener\";\n  var p=el(\"div\");p.appendChild(a);c.appendChild(p);\n  c.appendChild(el(\"div\",\"Submitted: \"+new Date(r.submitted_at).toLocaleString(),\"muted\"));\n  if(r.duplicate_candidates&&r.duplicate_candidates.length){\n    c.appendChild(el(\"div\",\"Possible duplicates found when submitted:\",\"muted\"));\n    c.appendChild(dupBox(r.duplicate_candidates));\n  }\n  var note=el(\"input\");note.placeholder=\"Note (optional)\";note.maxLength=300;c.appendChild(note);\n  var row=el(\"div\",null,\"row\");\n  var ap=el(\"button\",\"Approve\",\"ok\"),rj=el(\"button\",\"Reject\",\"bad\");\n  row.appendChild(ap);row.appendChild(rj);c.appendChild(row);\n  var dupZone=el(\"div\");c.appendChild(dupZone);\n  function decide(decision,force){\n    ap.disabled=rj.disabled=true;\n    api(\"/api/admin/masjid-decision\",{method:\"POST\",body:JSON.stringify({requestId:r.request_id,decision:decision,note:note.value,force:!!force})}).then(function(d){\n      if(d._status===409){\n        dupZone.textContent=\"\";\n        dupZone.appendChild(el(\"div\",d.error,\"muted\"));\n        dupZone.appendChild(dupBox(d.duplicateCandidates||[]));\n        var fb=el(\"button\",\"Approve anyway (separate masjid)\",\"ok\");\n        fb.onclick=function(){decide(\"approve\",true)};\n        dupZone.appendChild(fb);ap.disabled=rj.disabled=false;return;\n      }\n      if(d.ok){c.remove();say(d.status===\"approved\"?\"Approved. Masjid ID: \"+d.masjidId:\"Rejected.\")}\n      else{say(d.error||\"Failed.\",true);ap.disabled=rj.disabled=false}\n    }).catch(function(){say(\"Network error.\",true);ap.disabled=rj.disabled=false});\n  }\n  ap.onclick=function(){decide(\"approve\",false)};\n  rj.onclick=function(){if(confirm(\"Reject this request?\"))decide(\"reject\",false)};\n  return c;\n}\nfunction table(rows,cols){\n  var t=el(\"table\"),h=el(\"tr\");\n  cols.forEach(function(c){h.appendChild(el(\"th\",c[0]))});t.appendChild(h);\n  rows.forEach(function(r){var tr=el(\"tr\");cols.forEach(function(c){tr.appendChild(el(\"td\",c[1](r)))});t.appendChild(tr)});\n  return t;\n}\nfunction loadUsers(){\n  say(\"Loading\u2026\");\n  Promise.all([api(\"/api/admin/users\"),api(\"/api/admin/mobile-users\")]).then(function(a){\n    var v=$(\"view\");v.textContent=\"\";say(\"\");\n    if(!a[0].ok||!a[1].ok){say(\"Could not load users.\",true);return}\n    var c1=el(\"div\",null,\"card\");c1.appendChild(el(\"h2\",\"Email users (\"+a[0].users.length+\")\"));\n    c1.appendChild(table(a[0].users,[[\"Email\",function(u){return u.email}],[\"Logins\",function(u){return u.login_count}],[\"Last\",function(u){return u.last_login_at.slice(0,10)}]]));\n    var c2=el(\"div\",null,\"card\");c2.appendChild(el(\"h2\",\"Mobile users (\"+a[1].users.length+\")\"));\n    c2.appendChild(table(a[1].users,[[\"Mobile\",function(u){return u.mobile}],[\"Logins\",function(u){return u.login_count}],[\"Last\",function(u){return u.last_login_at.slice(0,10)}]]));\n    v.appendChild(c1);v.appendChild(c2);\n  }).catch(function(){say(\"Network error.\",true)});\n}\nfunction loadRep(){\n  say(\"Loading\");\n  api(\"/api/admin/masjid-reports\").then(function(d){\n    var v=$(\"view\");v.textContent=\"\";\n    if(d._status===401){say(\"Wrong token.\",true);sessionStorage.removeItem(\"adm\");show(false);return}\n    if(!d.ok){say(d.error||\"Could not load reports.\",true);return}\n    say(d.reports.length?\"\":\"No open reports.\");\n    d.reports.forEach(function(r){\n      var c=el(\"div\",null,\"card\");\n      c.appendChild(el(\"h2\",(r.masjid_name||r.masjid_id)+\" - \"+r.reason));\n      if(r.details)c.appendChild(el(\"div\",r.details));\n      c.appendChild(el(\"div\",\"Reporter: \"+(r.reporter||\"anonymous\")+\"  |  \"+new Date(r.submitted_at).toLocaleString(),\"muted\"));\n      var b=el(\"button\",\"Mark resolved\",\"ok\");\n      b.onclick=function(){b.disabled=true;api(\"/api/admin/report-resolve\",{method:\"POST\",body:JSON.stringify({reportId:r.report_id})}).then(function(x){if(x.ok)c.remove();else{say(x.error||\"Failed.\",true);b.disabled=false}})};\n      c.appendChild(b);v.appendChild(c);\n    });\n  }).catch(function(){say(\"Network error.\",true)});\n}\nfunction tab(which){\n  $(\"t-req\").className=which===\"r\"?\"on\":\"\";$(\"t-usr\").className=which===\"u\"?\"on\":\"\";$(\"t-rep\").className=which===\"p\"?\"on\":\"\";\n  which===\"r\"?loadReq():which===\"p\"?loadRep():loadUsers();\n}\n$(\"go\").onclick=function(){tok=$(\"tok\").value.trim();if(!tok)return;sessionStorage.setItem(\"adm\",tok);$(\"tok\").value=\"\";show(true);tab(\"r\")};\n$(\"tok\").addEventListener(\"keydown\",function(e){if(e.key===\"Enter\")$(\"go\").click()});\n$(\"t-req\").onclick=function(){tab(\"r\")};\n$(\"t-usr\").onclick=function(){tab(\"u\")};\n$(\"t-rep\").onclick=function(){tab(\"p\")};\n$(\"out\").onclick=function(){sessionStorage.removeItem(\"adm\");tok=\"\";show(false);$(\"view\").textContent=\"\";say(\"\")};\nif(tok){show(true);tab(\"r\")}\n})();\n</script></body></html>\n";
const TIMES_HTML = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Masjid edit</title>
<style>body{font:16px system-ui;max-width:460px;margin:auto;padding:12px}label{display:block}input,select,button{font:inherit;width:100%;box-sizing:border-box;padding:10px;margin:2px 0 10px}#del{color:#b00}</style>
<h2>Masjid Edit / Delete</h2><label>Admin token<input id="k" type="password"></label><label>Masjid<select id="m"></select></label><div id="f"></div><button id="s">Save</button><button id="del">Delete masjid</button><p id="o"></p>
<script>
const F='name address address2 city pincode phone email website description fiqh capacity lat lon'.split(' '),T='fajr zohar asr magrib isha juma'.split(' '),B=['maktab','womenArea'],$=i=>document.getElementById(i);let L=[];
F.concat(B,T).forEach(k=>{const l=document.createElement('label'),i=document.createElement('input');l.textContent=k;i.id=k;i.type=T.includes(k)?'time':B.includes(k)?'checkbox':'text';l.append(i);$('f').append(l)});
const show=()=>{const x=L[$('m').selectedIndex];if(!x)return;F.forEach(k=>$(k).value=x[k]??'');B.forEach(k=>$(k).checked=!!x[k]);T.forEach(k=>$(k).value=x.times[k]||'')};
const load=()=>fetch('/api/masjids').then(r=>r.json()).then(d=>{L=d.masjids;$('m').length=0;L.forEach(x=>$('m').add(new Option(x.name+', '+x.city,x.masjid_id)));show()});
const send=async(p,b)=>{const d=await (await fetch(p,{method:'POST',headers:{'Content-Type':'application/json','X-Admin-Token':$('k').value},body:JSON.stringify(b)})).json();$('o').textContent=d.ok?'Ho gaya':d.error;if(d.ok)load()};
$('m').onchange=show;
$('s').onclick=()=>{const b={masjidId:$('m').value,times:{}};F.forEach(k=>b[k]=$(k).value);B.forEach(k=>b[k]=$(k).checked);T.forEach(k=>b.times[k]=$(k).value);send('/api/masjids/edit',b)};
let armed='';$('del').onclick=()=>{const id=$('m').value;if(armed!==id){armed=id;$('o').textContent='Pakka delete karna hai? Dobara Delete dabayein.';return}armed='';send('/api/admin/masjid-delete',{masjidId:id})};
load();
</script>`;
const BANNER_HTML = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Banners</title>
<style>body{font:16px system-ui;max-width:460px;margin:auto;padding:12px}label{display:block}input,select,button{font:inherit;width:100%;box-sizing:border-box;padding:10px;margin:2px 0 10px}img{max-width:100%}</style>
<h2>Banners</h2><label>Admin token<input id="k" type="password"></label><label>Title<input id="title"></label><label>Photo (chaudi, jaise 3:1)<input id="pic" type="file" accept="image/*"></label><label>Link (https:// ya tel:)<input id="link"></label>
<label>Shuru<input id="start" type="date"></label><label>Khatam<input id="end" type="date"></label><label>Kis masjid ke aas paas<select id="m"><option value="">Sab jagah</option></select></label><label>Kitne km tak<input id="radius" type="number" value="10"></label><button id="s">Banner lagayein</button><p id="o"></p><div id="l"></div>
<script>
const $=i=>document.getElementById(i);let img='',M=[];
fetch('/api/masjids').then(r=>r.json()).then(d=>{M=d.masjids;M.forEach(x=>$('m').add(new Option(x.name+', '+x.city,x.masjid_id)))});
$('pic').onchange=async()=>{img='';const f=$('pic').files[0];if(!f)return;const b=await createImageBitmap(f),c=document.createElement('canvas'),w=Math.min(720,b.width);c.width=w;c.height=b.height*w/b.width;c.getContext('2d').drawImage(b,0,0,c.width,c.height);img=c.toDataURL('image/jpeg',0.7);$('o').textContent='Photo taiyar'};
const send=async body=>{const d=await (await fetch('/api/admin/banner',{method:'POST',headers:{'Content-Type':'application/json','X-Admin-Token':$('k').value},body:JSON.stringify(body)})).json();$('o').textContent=d.ok?'Ho gaya':d.error;if(d.ok)load()};
const load=()=>fetch('/api/banners').then(r=>r.json()).then(d=>{$('l').textContent='';d.banners.forEach(x=>{const p=document.createElement('p'),b=document.createElement('button');p.textContent=x.title+' ('+(x.end_date||'hamesha')+')';b.textContent='Delete';b.onclick=()=>send({deleteId:x.id});p.append(b);$('l').append(p)})});
$('s').onclick=()=>{const x=M.find(v=>v.masjid_id===$('m').value);send({title:$('title').value,link:$('link').value,start:$('start').value,end:$('end').value,radius:$('radius').value,image:img,lat:x?String(x.lat):'',lon:x?String(x.lon):''})};
load();
</script>`;
export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    const url = new URL(request.url);
    if (/^\/(api\/(admin\/)?nasheed|admin\/nasheeds$)/.test(url.pathname)) return nasheeds(request, env, url, cors, isAdmin);
    if ((url.pathname === "/" || url.pathname === "/api/health") && request.method === "GET")
      return json({ ok: true, service: "BARAR SALAT TIME Backend", status: "Running", version: "1.5.0" });

    if ((url.pathname === "/admin" || url.pathname === "/admin/") && request.method === "GET")
      return new Response(ADMIN_HTML, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });

    if (url.pathname === "/admin/editors" && request.method === "GET")
      return new Response(EDITORS_HTML, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });

    if (url.pathname.startsWith("/api/")) {
      try { await ensureSchema(env.DB); }
      catch (e) { console.error("schema setup failed", e); return json({ ok: false, error: "Database not ready", detail: String((e && e.message) || e).slice(0, 200) }, 500); }
    }

    if (request.method === "POST") {
      const lim = { "/api/login": 20, "/api/mobile-login": 20, "/api/masjids/submit": 5, "/api/masjids/edit": 10, "/api/masjids/report": 5, "/api/editors/request": 5, "/api/follows": 30 }[url.pathname];
      if (lim && await rateLimited(request, env, url.pathname, lim)) return json({ ok: false, error: "Too many requests. Try again in a minute." }, 429);
    }

    // Follows: each phone holds a random secret key, so it can only read or change its own rows.
    if (url.pathname === "/api/follows/counts" && request.method === "GET") {
      const r = await env.DB.prepare("SELECT masjid_id, COUNT(*) AS n FROM masjid_follows GROUP BY masjid_id").all();
      return json({ ok: true, counts: Object.fromEntries((r.results || []).map(x => [x.masjid_id, x.n])) });
    }
    if (url.pathname === "/api/follows" && (request.method === "GET" || request.method === "POST")) {
      const key = clean(request.headers.get("X-Device-Key"));
      if (!/^[a-f0-9]{32,64}$/.test(key)) return json({ ok: false, error: "Invalid device key" }, 401);
      if (request.method === "POST") {
        let body; try { body = await request.json(); } catch { body = null; }
        const id = clean(body && body.masjidId), action = clean(body && body.action);
        if (!id || !["follow", "unfollow", "primary"].includes(action)) return json({ ok: false, error: "Invalid request" }, 400);
        if (action === "unfollow") await env.DB.prepare("DELETE FROM masjid_follows WHERE user_key=? AND masjid_id=?").bind(key, id).run();
        else {
          if (!await env.DB.prepare("SELECT masjid_id FROM masjids WHERE masjid_id=? AND status='approved'").bind(id).first()) return json({ ok: false, error: "Mosque not found" }, 404);
          await env.DB.prepare("INSERT OR IGNORE INTO masjid_follows (user_key,masjid_id,created_at) VALUES (?,?,?)").bind(key, id, new Date().toISOString()).run();
          if (action === "primary") await env.DB.prepare("UPDATE masjid_follows SET is_primary=(masjid_id=?) WHERE user_key=?").bind(id, key).run();
        }
      }
      const rows = await env.DB.prepare(MASJID_SELECT + " JOIN masjid_follows f ON f.masjid_id=m.masjid_id WHERE f.user_key=? AND m.status='approved' ORDER BY f.is_primary DESC, f.created_at").bind(key).all();
      const out = [];
      for (const r of rows.results || []) {
        const c = await env.DB.prepare("SELECT COUNT(*) AS n, SUM(CASE WHEN user_key=? THEN is_primary ELSE 0 END) AS p FROM masjid_follows WHERE masjid_id=?").bind(key, r.masjid_id).first();
        out.push({ ...shapeMasjid(r), followers: c.n, primary: !!c.p });
      }
      return json({ ok: true, masjids: out });
    }

    if ((url.pathname === "/admin/masjids" || url.pathname === "/admin/times") && request.method === "GET")
      return new Response(TIMES_HTML, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    if (url.pathname === "/api/admin/times" && request.method === "POST") {
      if (!await isAdmin(request, env)) return json({ ok: false, error: "Wrong admin token" }, 401);
      let body; try { body = await request.json(); } catch { body = null; }
      const id = clean(body && body.masjidId), ex = parseExtras({ times: body && body.times });
      if (ex.error) return json({ ok: false, error: ex.error }, 400);
      if (!await env.DB.prepare("SELECT masjid_id FROM masjids WHERE masjid_id=?").bind(id).first()) return json({ ok: false, error: "Mosque not found" }, 404);
      const t = ex.times;
      await env.DB.prepare("INSERT OR REPLACE INTO jamaat_times (masjid_id,fajr,zohar,asr,magrib,isha,juma,updated_at) VALUES (?,?,?,?,?,?,?,?)")
        .bind(id, t.fajr ?? null, t.zohar ?? null, t.asr ?? null, t.magrib ?? null, t.isha ?? null, t.juma ?? null, new Date().toISOString()).run();
      return json({ ok: true });
    }

    if (url.pathname === "/api/masjids/mine" && request.method === "GET") {
      const r = await env.DB.prepare("SELECT m.masjid_id FROM masjids m JOIN submission_owner o ON o.request_id=m.source_request_id WHERE o.user_key=?").bind(clean(request.headers.get("X-Device-Key"))).all();
      return json({ ok: true, ids: (r.results || []).map(x => x.masjid_id) });
    }
    if (url.pathname === "/api/admin/masjid-delete" && request.method === "POST") {
      if (!await isAdmin(request, env)) return json({ ok: false, error: "Wrong admin token" }, 401);
      let body; try { body = await request.json(); } catch { body = null; }
      const id = clean(body && body.masjidId);
      const m = await env.DB.prepare("SELECT source_request_id FROM masjids WHERE masjid_id=?").bind(id).first();
      if (!m) return json({ ok: false, error: "Mosque not found" }, 404);
      await env.DB.batch(["masjid_follows", "jamaat_times", "masjid_details", "masjids"].map(t => env.DB.prepare(`DELETE FROM ${t} WHERE masjid_id=?`).bind(id))
        .concat(env.DB.prepare("UPDATE masjid_submissions SET status='rejected', review_note='deleted by admin' WHERE request_id=?").bind(m.source_request_id)));
      return json({ ok: true });
    }

    if (url.pathname === "/api/banners" && request.method === "GET") {
      const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
      const r = await env.DB.prepare("SELECT * FROM banners WHERE end_date='' OR end_date>=? ORDER BY created_at DESC LIMIT 20").bind(day).all();
      return json({ ok: true, banners: r.results || [] });
    }
    if (url.pathname === "/admin/banners" && request.method === "GET")
      return new Response(BANNER_HTML, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    if (url.pathname === "/api/admin/banner" && request.method === "POST") {
      if (!await isAdmin(request, env)) return json({ ok: false, error: "Wrong admin token" }, 401);
      let b; try { b = await request.json(); } catch { b = null; }
      if (!b) return json({ ok: false, error: "Invalid JSON" }, 400);
      if (b.deleteId) { await env.DB.prepare("DELETE FROM banners WHERE id=?").bind(clean(b.deleteId)).run(); return json({ ok: true }); }
      const title = clean(b.title).slice(0, 120), link = clean(b.link).slice(0, 300), image = clean(b.image);
      if (!title) return json({ ok: false, error: "Title zaroori hai" }, 400);
      if (link && !/^(https?:\/\/|tel:)/i.test(link)) return json({ ok: false, error: "Link https:// ya tel: se shuru ho" }, 400);
      if (image && (!image.startsWith("data:image/jpeg;base64,") || image.length > 200000)) return json({ ok: false, error: "Photo bahut badi hai" }, 400);
      const lat = parseFloat(b.lat), lon = parseFloat(b.lon), km = parseFloat(b.radius), local = !!(clean(b.lat) || clean(b.lon));
      if (local && !(validCoords(lat, lon) && km > 0)) return json({ ok: false, error: "Location aur km dono sahi likhein" }, 400);
      await env.DB.prepare("INSERT INTO banners (id,title,image,link,start_date,end_date,lat,lon,radius_km,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .bind(crypto.randomUUID(), title, image, link, clean(b.start), clean(b.end), local ? lat : null, local ? lon : null, local ? km : null, new Date().toISOString()).run();
      return json({ ok: true });
    }

    if (url.pathname === "/admin/ads" && request.method === "GET")
      return new Response(ADS_HTML, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    if (url.pathname.startsWith("/api/ads/") || url.pathname.startsWith("/api/admin/ad-")) {
      await env.DB.prepare(ADS_TABLE).run();
      if (url.pathname === "/api/ads/request" && request.method === "POST") {
        let b; try { b = await request.json(); } catch { b = null; }
        const f = (k, n) => String((b && b[k]) || "").trim().slice(0, n);
        const name = f("name", 80), business = f("business", 120), mobile = f("mobile", 20).replace(/\D/g, "").slice(-10);
        if (!name || !business || !/^[6-9]\d{9}$/.test(mobile)) return json({ ok: false, error: "Naam, business aur sahi mobile number likhein" }, 400);
        const since = new Date(Date.now() - 600000).toISOString();
        if (await env.DB.prepare("SELECT id FROM ad_requests WHERE mobile=? AND created_at>?").bind(mobile, since).first()) return json({ ok: false, error: "Request mil chuki hai, thodi der baad bhejein" }, 429);
        await env.DB.prepare("INSERT INTO ad_requests (id,name,business,mobile,city,days,budget,message,created_at) VALUES (?,?,?,?,?,?,?,?,?)")
          .bind(crypto.randomUUID(), name, business, mobile, f("city", 80), f("days", 20), f("budget", 30), f("message", 500), new Date().toISOString()).run();
        return json({ ok: true });
      }
      if (!await isAdmin(request, env)) return json({ ok: false, error: "Wrong admin token" }, 401);
      if (url.pathname === "/api/admin/ad-requests" && request.method === "GET") {
        const r = await env.DB.prepare("SELECT * FROM ad_requests ORDER BY created_at DESC LIMIT 200").all();
        return json({ ok: true, requests: r.results || [] });
      }
      if (url.pathname === "/api/admin/ad-status" && request.method === "POST") {
        let b; try { b = await request.json(); } catch { b = null; }
        if (!b || !["new", "contacted", "paid", "live", "closed"].includes(b.status)) return json({ ok: false, error: "Invalid status" }, 400);
        await env.DB.prepare("UPDATE ad_requests SET status=? WHERE id=?").bind(b.status, String(b.id || "")).run();
        return json({ ok: true });
      }
    }

    // Existing email login: preserves existing email user IDs and history.
    if (url.pathname === "/api/login" && request.method === "POST") {
      let body; try { body = await request.json(); } catch { body = null; }
      if (!body || typeof body !== "object") return json({ ok: false, error: "Invalid JSON" }, 400);
      const email = clean(body.email).toLowerCase();
      if (!validEmail(email)) return json({ ok: false, error: "Valid email required" }, 400);
      const now = new Date().toISOString(), newId = crypto.randomUUID();
      try {
        await env.DB.prepare(`INSERT INTO users (email,user_id,created_at,last_login_at,login_count) VALUES (?,?,?,?,1)
          ON CONFLICT(email) DO UPDATE SET last_login_at=excluded.last_login_at, login_count=users.login_count+1`)
          .bind(email, newId, now, now).run();
        const row = await env.DB.prepare("SELECT user_id FROM users WHERE email=?").bind(email).first();
        await env.DB.prepare("INSERT INTO login_events (email,user_id,logged_in_at,user_agent) VALUES (?,?,?,?)")
          .bind(email, row.user_id, now, (request.headers.get("User-Agent") || "").slice(0, 250)).run();
        return json({ ok: true, userId: row.user_id, email, loggedInAt: now, verified: false });
      } catch (e) { console.error("login failed", e); return json({ ok: false, error: "Database error", detail: String((e && e.message) || e).slice(0, 200) }, 500); }
    }

    // Mobile login without OTP, as currently requested. Number ownership is NOT verified.
    if (url.pathname === "/api/mobile-login" && request.method === "POST") {
      let body; try { body = await request.json(); } catch { body = null; }
      if (!body || typeof body !== "object") return json({ ok: false, error: "Invalid JSON" }, 400);
      let mobile = clean(body.mobile).replace(/[\s()-]/g, "");
      if (/^[6-9]\d{9}$/.test(mobile)) mobile = "+91" + mobile;
      if (!/^\+91[6-9]\d{9}$/.test(mobile)) return json({ ok: false, error: "Valid Indian mobile number required" }, 400);
      const now = new Date().toISOString(), newId = crypto.randomUUID();
      try {
        await env.DB.prepare(`INSERT INTO mobile_users (mobile,user_id,created_at,last_login_at,login_count) VALUES (?,?,?,?,1)
          ON CONFLICT(mobile) DO UPDATE SET last_login_at=excluded.last_login_at, login_count=mobile_users.login_count+1`)
          .bind(mobile, newId, now, now).run();
        const row = await env.DB.prepare("SELECT user_id FROM mobile_users WHERE mobile=?").bind(mobile).first();
        await env.DB.prepare("INSERT INTO mobile_login_events (mobile,user_id,logged_in_at,user_agent) VALUES (?,?,?,?)")
          .bind(mobile, row.user_id, now, (request.headers.get("User-Agent") || "").slice(0, 250)).run();
        return json({ ok: true, userId: row.user_id, mobile, loggedInAt: now, verified: false, otpRequired: false });
      } catch (e) { console.error("login failed", e); return json({ ok: false, error: "Database error", detail: String((e && e.message) || e).slice(0, 200) }, 500); }
    }

    // New mosque request. All requests remain pending until an admin approves them.
    if (url.pathname === "/api/masjids/submit" && request.method === "POST") {
      let body; try { body = await request.json(); } catch { body = null; }
      if (!body || typeof body !== "object") return json({ ok: false, error: "Invalid JSON" }, 400);
      const name = clean(body.name), ownerEmail = clean(body.ownerEmail).toLowerCase(), address = clean(body.address), city = clean(body.city);
      const lat = Number(body.lat), lon = Number(body.lon), normalizedName = normalize(name), normalizedCity = normalize(city);
      if (!name || name.length > 160 || !validEmail(ownerEmail) || !address || address.length > 300 || !city || city.length > 100 || !validCoords(lat, lon))
        return json({ ok: false, error: "Name, valid permanent admin email, address, city and GPS coordinates are required" }, 400);
      const ex = parseExtras(body); if (ex.error) return json({ ok: false, error: ex.error }, 400);
      const item = { name, ownerEmail, address, city, lat, lon, normalized_name: normalizedName, normalized_city: normalizedCity };
      try {
        const existingReq = await env.DB.prepare(`SELECT request_id,status FROM masjid_submissions WHERE owner_email=? AND normalized_name=? AND normalized_city=? AND status IN ('pending','approved') LIMIT 1`)
          .bind(ownerEmail, normalizedName, normalizedCity).first();
        if (existingReq) return json({ ok: true, alreadySubmitted: true, requestId: existingReq.request_id, status: existingReq.status, message: "This mosque request already exists for this email." });
        const candidates = await duplicateCandidates(env.DB, item);
        const requestId = crypto.randomUUID(), now = new Date().toISOString();
        await env.DB.prepare(`INSERT INTO masjid_submissions (request_id,name,normalized_name,owner_email,address,city,normalized_city,pincode,phone,description,lat,lon,status,duplicate_candidates,submitted_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?)`)
          .bind(requestId, name, normalizedName, ownerEmail, address, city, normalizedCity, clean(body.pincode), clean(body.phone), clean(body.description), lat, lon, JSON.stringify(candidates), now).run();
        await env.DB.prepare("INSERT INTO submission_extra (request_id,extra) VALUES (?,?)").bind(requestId, JSON.stringify({ details: ex.details, times: ex.times })).run();
        const dk = clean(request.headers.get("X-Device-Key"));
        if (/^[a-f0-9]{32,64}$/.test(dk)) await env.DB.prepare("INSERT OR IGNORE INTO submission_owner (request_id,user_key) VALUES (?,?)").bind(requestId, dk).run();
        return json({ ok: true, requestId, status: "pending", duplicateCandidates: candidates, message: "Submitted for admin review. Not public until approved." }, 201);
      } catch (e) { console.error("masjid submit failed", e); return json({ ok: false, error: "Could not save mosque request", detail: String((e && e.message) || e).slice(0, 200) }, 500); }
    }

    if (url.pathname === "/api/admin/users" && request.method === "GET") {
      if (!await isAdmin(request, env)) return json({ ok: false, error: "Unauthorized" }, 401);
      const rows = await env.DB.prepare("SELECT email,user_id,created_at,last_login_at,login_count FROM users ORDER BY last_login_at DESC LIMIT 500").all();
      return json({ ok: true, users: rows.results || [] });
    }
    if (url.pathname === "/api/admin/mobile-users" && request.method === "GET") {
      if (!await isAdmin(request, env)) return json({ ok: false, error: "Unauthorized" }, 401);
      const rows = await env.DB.prepare("SELECT mobile,user_id,created_at,last_login_at,login_count FROM mobile_users ORDER BY last_login_at DESC LIMIT 500").all();
      return json({ ok: true, users: rows.results || [] });
    }
    if (url.pathname === "/api/admin/masjid-requests" && request.method === "GET") {
      if (!await isAdmin(request, env)) return json({ ok: false, error: "Unauthorized" }, 401);
      const rows = await env.DB.prepare("SELECT * FROM masjid_submissions WHERE status='pending' ORDER BY submitted_at ASC LIMIT 200").all();
      return json({ ok: true, requests: (rows.results || []).map(x => ({ ...x, duplicate_candidates: JSON.parse(x.duplicate_candidates || "[]") })) });
    }
    if (url.pathname === "/api/admin/masjid-decision" && request.method === "POST") {
      if (!await isAdmin(request, env)) return json({ ok: false, error: "Unauthorized" }, 401);
      let body; try { body = await request.json(); } catch { body = null; }
      if (!body || typeof body !== "object") return json({ ok: false, error: "Invalid JSON" }, 400);
      const requestId = clean(body.requestId), decision = clean(body.decision), note = clean(body.note);
      if (!requestId || !["approve", "reject"].includes(decision)) return json({ ok: false, error: "requestId and approve/reject decision required" }, 400);
      const req = await env.DB.prepare("SELECT * FROM masjid_submissions WHERE request_id=? AND status='pending'").bind(requestId).first();
      if (!req) return json({ ok: false, error: "Pending request not found" }, 404);
      const now = new Date().toISOString();
      if (decision === "reject") {
        await env.DB.prepare("UPDATE masjid_submissions SET status='rejected', reviewed_at=?, review_note=? WHERE request_id=?").bind(now, note, requestId).run();
        return json({ ok: true, status: "rejected", requestId });
      }
      const candidates = await duplicateCandidates(env.DB, req, requestId);
      if (candidates.length && body.force !== true) return json({ ok: false, error: "Possible duplicate found. Review candidates; set force=true only if this is a genuinely separate mosque.", duplicateCandidates: candidates }, 409);
      const cityCode = normalize(req.city).replace(/\s/g, "").slice(0, 8).toUpperCase() || "GLOBAL";
      const masjidId = `BST-${cityCode}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      const exRow = await env.DB.prepare("SELECT extra FROM submission_extra WHERE request_id=?").bind(requestId).first();
      let ex = {}; try { ex = JSON.parse((exRow && exRow.extra) || "{}"); } catch {}
      const dt = ex.details || {}, tm = ex.times || {};
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO masjids (masjid_id,name,normalized_name,owner_email,address,city,normalized_city,pincode,phone,description,lat,lon,source_request_id,status,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'approved',?,?)`)
          .bind(masjidId, req.name, req.normalized_name, req.owner_email, req.address, req.city, req.normalized_city, req.pincode, req.phone, req.description, req.lat, req.lon, requestId, now, now),
        env.DB.prepare("INSERT INTO masjid_details (masjid_id,address2,email,website,maktab,women_area,fiqh,capacity,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
          .bind(masjidId, dt.address2 || "", dt.email || "", dt.website || "", dt.maktab ? 1 : 0, dt.women_area ? 1 : 0, dt.fiqh || "", dt.capacity ?? null, now),
        env.DB.prepare("INSERT INTO jamaat_times (masjid_id,fajr,zohar,asr,magrib,isha,juma,updated_at) VALUES (?,?,?,?,?,?,?,?)")
          .bind(masjidId, tm.fajr ?? null, tm.zohar ?? null, tm.asr ?? null, tm.magrib ?? null, tm.isha ?? null, tm.juma ?? null, now),
        env.DB.prepare("UPDATE masjid_submissions SET status='approved', reviewed_at=?, review_note=? WHERE request_id=?").bind(now, note, requestId)
      ]);
      return json({ ok: true, status: "approved", masjidId, requestId });
    }
    if (url.pathname === "/api/admin/masjid-reports" && request.method === "GET") {
      if (!await isAdmin(request, env)) return json({ ok: false, error: "Unauthorized" }, 401);
      const rows = await env.DB.prepare("SELECT r.*, m.name AS masjid_name FROM masjid_reports r LEFT JOIN masjids m ON m.masjid_id=r.masjid_id WHERE r.status='open' ORDER BY r.submitted_at ASC LIMIT 200").all();
      return json({ ok: true, reports: rows.results || [] });
    }
    if (url.pathname === "/api/admin/report-resolve" && request.method === "POST") {
      if (!await isAdmin(request, env)) return json({ ok: false, error: "Unauthorized" }, 401);
      let body; try { body = await request.json(); } catch { body = null; }
      const reportId = clean(body && body.reportId);
      if (!reportId) return json({ ok: false, error: "reportId required" }, 400);
      const r = await env.DB.prepare("UPDATE masjid_reports SET status='resolved', resolved_at=? WHERE report_id=? AND status='open'").bind(new Date().toISOString(), reportId).run();
      return json({ ok: true, changed: r.meta ? r.meta.changes : undefined });
    }

    // Owner edit: only the email that owns the approved mosque may change details / jamaat times.
    // NOTE: emails are not verified (same as login), so this is a basic check, not strong security.
    if (url.pathname === "/api/masjids/edit" && request.method === "POST") {
      let body; try { body = await request.json(); } catch { body = null; }
      if (!body || typeof body !== "object") return json({ ok: false, error: "Invalid JSON" }, 400);
      const masjidId = clean(body.masjidId);
      const m = await env.DB.prepare("SELECT * FROM masjids WHERE masjid_id=? AND status='approved'").bind(masjidId).first();
      if (!m) return json({ ok: false, error: "Mosque not found" }, 404);
      const owner = await isAdmin(request, env) || !!await env.DB.prepare("SELECT 1 FROM submission_owner WHERE request_id=? AND user_key=?").bind(m.source_request_id, clean(request.headers.get("X-Device-Key"))).first();
      let editorName = ""; const editorMobile = clean(body.editorMobile);
      if (!owner) {
        const ed = await env.DB.prepare("SELECT name FROM masjid_editors WHERE masjid_id=? AND mobile=? AND user_key=? AND status='approved'").bind(masjidId, editorMobile, clean(request.headers.get("X-Device-Key"))).first();
        if (!ed) return json({ ok: false, error: "Admin approval required" }, 403);
        editorName = ed.name;
        body = { masjidId, times: body.times }; // logged-in users may change namaz times only
      }
      const pick = (k, max) => clean(body[k]).slice(0, max) || m[k];
      const name = pick("name", 160), address = pick("address", 300), city = pick("city", 100), pincode = "pincode" in body ? clean(body.pincode).slice(0, 10) : m.pincode;
      const lat = "lat" in body ? Number(body.lat) : m.lat, lon = "lon" in body ? Number(body.lon) : m.lon;
      if (!validCoords(lat, lon)) return json({ ok: false, error: "Invalid location" }, 400);
      const ex = parseExtras(body); if (ex.error) return json({ ok: false, error: ex.error }, 400);
      const phone = "phone" in body ? clean(body.phone).slice(0, 30) : null, desc = "description" in body ? clean(body.description).slice(0, 500) : null;
      const now = new Date().toISOString();
      const cd = (await env.DB.prepare("SELECT * FROM masjid_details WHERE masjid_id=?").bind(masjidId).first()) || {};
      const ct = (await env.DB.prepare("SELECT * FROM jamaat_times WHERE masjid_id=?").bind(masjidId).first()) || {};
      const d = { ...cd, ...ex.details }, t = { ...ct, ...ex.times };
      try {
        await env.DB.batch([
          env.DB.prepare("UPDATE masjids SET name=?, normalized_name=?, address=?, city=?, normalized_city=?, pincode=?, lat=?, lon=?, phone=COALESCE(?,phone), description=COALESCE(?,description), updated_at=? WHERE masjid_id=?").bind(name, normalize(name), address, city, normalize(city), pincode, lat, lon, phone, desc, now, masjidId),
          env.DB.prepare("INSERT OR REPLACE INTO masjid_details (masjid_id,address2,email,website,maktab,women_area,fiqh,capacity,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
            .bind(masjidId, d.address2 ?? "", d.email ?? "", d.website ?? "", d.maktab ? 1 : 0, d.women_area ? 1 : 0, d.fiqh ?? "", d.capacity ?? null, now),
          env.DB.prepare("INSERT OR REPLACE INTO jamaat_times (masjid_id,fajr,zohar,asr,magrib,isha,juma,updated_at) VALUES (?,?,?,?,?,?,?,?)")
            .bind(masjidId, t.fajr ?? null, t.zohar ?? null, t.asr ?? null, t.magrib ?? null, t.isha ?? null, t.juma ?? null, now)
        ]);
        const changed = Object.fromEntries(Object.entries(ex.times || {}).filter(([k, v]) => v && v !== ct[k]));
        if (Object.keys(changed).length) await env.DB.prepare("INSERT INTO masjid_changes (masjid_id,name,mobile,changes,changed_at) VALUES (?,?,?,?,?)")
          .bind(masjidId, editorName || "Masjid admin", editorMobile, JSON.stringify(changed), now).run();
        return json({ ok: true, masjidId, updatedAt: now });
      } catch (e) { console.error("masjid edit failed", e); return json({ ok: false, error: "Could not save changes" }, 500); }
    }

    // Report a problem (wrong info, closed, duplicate, wrong location). Reviewed in the admin panel.
    if (url.pathname === "/api/masjids/report" && request.method === "POST") {
      let body; try { body = await request.json(); } catch { body = null; }
      if (!body || typeof body !== "object") return json({ ok: false, error: "Invalid JSON" }, 400);
      const masjidId = clean(body.masjidId), reason = clean(body.reason);
      if (!["wrong_info", "wrong_location", "closed", "duplicate", "other"].includes(reason)) return json({ ok: false, error: "reason must be wrong_info, wrong_location, closed, duplicate or other" }, 400);
      const m = await env.DB.prepare("SELECT masjid_id FROM masjids WHERE masjid_id=?").bind(masjidId).first();
      if (!m) return json({ ok: false, error: "Mosque not found" }, 404);
      const rName = clean(body.reporterName).slice(0, 60), rMobile = clean(body.reporterMobile);
      if (rName.length < 2 || !/^\+91[6-9]\d{9}$/.test(rMobile)) return json({ ok: false, error: "Name and mobile number are required" }, 400);
      const reportId = crypto.randomUUID();
      await env.DB.prepare("INSERT INTO masjid_reports (report_id,masjid_id,reason,details,reporter,submitted_at) VALUES (?,?,?,?,?,?)")
        .bind(reportId, masjidId, reason, clean(body.details).slice(0, 500), rName + " (" + rMobile + ")", new Date().toISOString()).run();
      return json({ ok: true, reportId }, 201);
    }

    // Editor approval: a request is tied to one masjid, one mobile and one phone (device key).
    if (url.pathname === "/api/editors/status" && request.method === "GET") {
      const r = await env.DB.prepare("SELECT name, mobile, status FROM masjid_editors WHERE masjid_id=? AND user_key=? ORDER BY status='approved' DESC, created_at DESC LIMIT 1")
        .bind(clean(url.searchParams.get("id")), clean(request.headers.get("X-Device-Key"))).first();
      return json({ ok: true, editor: r || null });
    }
    if (url.pathname === "/api/editors/request" && request.method === "POST") {
      let body; try { body = await request.json(); } catch { body = null; }
      const id = clean(body && body.masjidId), name = clean(body && body.name).slice(0, 60), mobile = clean(body && body.mobile), key = clean(request.headers.get("X-Device-Key"));
      if (name.length < 2 || !/^\+91[6-9]\d{9}$/.test(mobile) || !/^[a-f0-9]{32,64}$/.test(key)) return json({ ok: false, error: "Name and mobile number are required" }, 400);
      if (!await env.DB.prepare("SELECT 1 FROM masjids WHERE masjid_id=? AND status='approved'").bind(id).first()) return json({ ok: false, error: "Mosque not found" }, 404);
      await env.DB.prepare("INSERT OR IGNORE INTO masjid_editors (masjid_id,mobile,user_key,name,created_at) VALUES (?,?,?,?,?)").bind(id, mobile, key, name, new Date().toISOString()).run();
      return json({ ok: true, status: "pending" });
    }
    if (url.pathname === "/api/admin/editors") {
      if (!await isAdmin(request, env)) return json({ ok: false, error: "Unauthorized" }, 401);
      if (request.method === "POST") {
        const b = await request.json().catch(() => ({}));
        if (!["approved", "rejected"].includes(b.status)) return json({ ok: false, error: "Invalid status" }, 400);
        await env.DB.prepare("UPDATE masjid_editors SET status=? WHERE rowid=?").bind(b.status, Number(b.id)).run();
      }
      const rows = await env.DB.prepare("SELECT e.rowid AS id, e.name, e.mobile, e.status, m.name AS masjid, m.city FROM masjid_editors e JOIN masjids m ON m.masjid_id=e.masjid_id ORDER BY e.status='pending' DESC, e.created_at DESC LIMIT 200").all();
      return json({ ok: true, editors: rows.results || [] });
    }

    // Who changed the namaz times. Mobile numbers are never returned.
    if (url.pathname === "/api/masjids/history" && request.method === "GET") {
      const rows = await env.DB.prepare("SELECT name, changes, changed_at FROM masjid_changes WHERE masjid_id=? ORDER BY id DESC LIMIT 10").bind(clean(url.searchParams.get("id"))).all();
      return json({ ok: true, history: (rows.results || []).map(r => ({ ...r, changes: JSON.parse(r.changes) })) });
    }

    // Nearby: /api/masjids/nearby?lat=..&lon=..&radius=3000&limit=50 (radius in metres), nearest first, with jamaat times.
    if (url.pathname === "/api/masjids/nearby" && request.method === "GET") {
      const p = url.searchParams, lat = Number(p.get("lat")), lon = Number(p.get("lon"));
      if (!p.get("lat") || !p.get("lon") || !validCoords(lat, lon)) return json({ ok: false, error: "Valid lat and lon required" }, 400);
      const radius = Math.min(Math.max(Number(p.get("radius")) || 3000, 100), 50000), limit = Math.min(Math.max(Number(p.get("limit")) || 50, 1), 100);
      const dLat = radius / 111320, dLon = radius / (111320 * Math.max(Math.cos(lat * Math.PI / 180), 0.01));
      const rows = await env.DB.prepare(MASJID_SELECT + " WHERE m.status='approved' AND m.lat BETWEEN ? AND ? AND m.lon BETWEEN ? AND ? LIMIT 500")
        .bind(lat - dLat, lat + dLat, lon - dLon, lon + dLon).all();
      const out = (rows.results || []).map(r => ({ ...shapeMasjid(r), distance_m: Math.round(distanceMeters(lat, lon, r.lat, r.lon)) }))
        .filter(x => x.distance_m <= radius).sort((a, b) => a.distance_m - b.distance_m).slice(0, limit);
      return json({ ok: true, masjids: out });
    }

    const one = url.pathname.match(/^\/api\/masjids\/(BST-[A-Za-z0-9-]+)$/);
    if (one && request.method === "GET") {
      const r = await env.DB.prepare(MASJID_SELECT + " WHERE m.masjid_id=? AND m.status='approved'").bind(one[1]).first();
      return r ? json({ ok: true, masjid: shapeMasjid(r) }) : json({ ok: false, error: "Mosque not found" }, 404);
    }

    if (url.pathname === "/api/masjids" && request.method === "GET") {
      const rows = await env.DB.prepare(MASJID_SELECT + " WHERE m.status='approved' ORDER BY m.name LIMIT 500").all();
      return json({ ok: true, masjids: (rows.results || []).map(shapeMasjid) });
    }
    return json({ ok: false, error: "Not found" }, 404);
  }
};
