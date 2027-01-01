const MAX = 10 * 1024 * 1024;
const T = "CREATE TABLE IF NOT EXISTS nasheed_files(file_id TEXT NOT NULL,id TEXT PRIMARY KEY,title TEXT NOT NULL,duration INTEGER NOT NULL,size INTEGER NOT NULL,created_at TEXT DEFAULT CURRENT_TIMESTAMP)";
async function b2Auth(env) {
  const r = await fetch("https://api.backblazeb2.com/b2api/v3/b2_authorize_account", { headers: { Authorization: "Basic " + btoa(env.B2_KEY_ID + ":" + env.B2_APP_KEY) } });
  if (!r.ok) throw new Error("B2 login failed");
  const d = await r.json();
  return { token: d.authorizationToken, api: d.apiInfo.storageApi.apiUrl + "/b2api/v3/", down: d.apiInfo.storageApi.downloadUrl };
}
const key = id => "nasheeds/" + id + ".mp3";
export async function nasheeds(request, env, url, cors, isAdmin) {
  const p = url.pathname, m = request.method;
  const out = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: cors });
  if (p === "/admin/nasheeds") return new Response(PAGE, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
  if (!env.B2_KEY_ID || !env.B2_APP_KEY || !env.B2_BUCKET_ID || !env.B2_BUCKET_NAME) return out({ ok: false, error: "Audio storage is not set up" }, 503);
  await env.DB.prepare(T).run();
  if (p === "/api/nasheeds" && m === "GET")
    return out({ ok: true, items: (await env.DB.prepare("SELECT id,title,duration,size FROM nasheed_files ORDER BY created_at DESC").all()).results });
  const f = p.match(/^\/api\/nasheeds\/file\/([\w-]{36})$/);
  if (f && m === "GET") {
    const row = await env.DB.prepare("SELECT title,size FROM nasheed_files WHERE id=?").bind(f[1]).first();
    if (!row) return out({ ok: false, error: "Not found" }, 404);
    const h = { "Access-Control-Allow-Origin": "*", "Content-Type": "audio/mpeg", "Accept-Ranges": "bytes", "Cache-Control": "public, max-age=3600" };
    if (url.searchParams.has("dl")) h["Content-Disposition"] = "attachment; filename*=UTF-8''" + encodeURIComponent(row.title) + ".mp3";
    const b2 = await b2Auth(env), range = request.headers.get("Range");
    const obj = await fetch(`${b2.down}/file/${env.B2_BUCKET_NAME}/${key(f[1])}`, { headers: { Authorization: b2.token, ...(range ? { Range: range } : {}) } });
    if (!obj.ok) return out({ ok: false, error: "File missing" }, 404);
    for (const n of ["Content-Length", "Content-Range"]) if (obj.headers.has(n)) h[n] = obj.headers.get(n);
    return new Response(obj.body, { status: obj.status, headers: h });
  }
  if (!p.startsWith("/api/admin/nasheed") || m !== "POST") return out({ ok: false, error: "Not found" }, 404);
  if (!await isAdmin(request, env)) return out({ ok: false, error: "Wrong admin token" }, 401);
  if (p === "/api/admin/nasheed") {
    if (+request.headers.get("Content-Length") > MAX) return out({ ok: false, error: "File is over 10 MB" }, 413);
    const buf = await request.arrayBuffer(), b = new Uint8Array(buf);
    const mp3 = (b[0] === 73 && b[1] === 68 && b[2] === 51) || (b[0] === 255 && (b[1] & 224) === 224);
    const title = (url.searchParams.get("title") || "").trim().slice(0, 120);
    if (!mp3 || !title || buf.byteLength > MAX) return out({ ok: false, error: "Send an MP3 up to 10 MB with a title" }, 400);
    const id = crypto.randomUUID();
    const b2 = await b2Auth(env);
    const u = await (await fetch(b2.api + "b2_get_upload_url?bucketId=" + env.B2_BUCKET_ID, { headers: { Authorization: b2.token } })).json();
    const sha1 = [...new Uint8Array(await crypto.subtle.digest("SHA-1", buf))].map(x => x.toString(16).padStart(2, "0")).join("");
    const res = await fetch(u.uploadUrl, { method: "POST", headers: { Authorization: u.authorizationToken, "X-Bz-File-Name": key(id), "Content-Type": "audio/mpeg", "X-Bz-Content-Sha1": sha1 }, body: buf });
    if (!res.ok) return out({ ok: false, error: "B2 upload failed" }, 502);
    const up = await res.json();
    await env.DB.prepare("INSERT INTO nasheed_files(file_id,id,title,duration,size) VALUES(?,?,?,?,?)").bind(up.fileId, id, title, Math.round(+url.searchParams.get("duration")) || 0, buf.byteLength).run();
    return out({ ok: true, id });
  }
  const body = await request.json().catch(() => ({})), id = String(body.id || "");
  if (p === "/api/admin/nasheed-edit") {
    const title = String(body.title || "").trim().slice(0, 120);
    if (!title) return out({ ok: false, error: "Title is required" }, 400);
    await env.DB.prepare("UPDATE nasheed_files SET title=? WHERE id=?").bind(title, id).run();
  } else if (p === "/api/admin/nasheed-delete") {
    const row = await env.DB.prepare("SELECT file_id FROM nasheed_files WHERE id=?").bind(id).first();
    if (!row) return out({ ok: false, error: "Not found" }, 404);
    const b2 = await b2Auth(env);
    const res = await fetch(b2.api + "b2_delete_file_version", { method: "POST", headers: { Authorization: b2.token }, body: JSON.stringify({ fileName: key(id), fileId: row.file_id }) });
    if (!res.ok) return out({ ok: false, error: "B2 delete failed" }, 502);
    await env.DB.prepare("DELETE FROM nasheed_files WHERE id=?").bind(id).run();
  } else return out({ ok: false, error: "Not found" }, 404);
  return out({ ok: true });
}
const PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Nasheeds admin</title>
<style>body{font:16px system-ui;max-width:600px;margin:auto;padding:14px;background:#06291c;color:#f7f1dc}input,button{font:inherit;padding:10px;margin:4px 0;box-sizing:border-box}input{width:100%}button{background:#d4af37;border:0;border-radius:8px}li{margin:10px 0}progress{width:100%}</style>
<h2>Nasheeds admin</h2><input id="k" type="password" placeholder="Admin token"><input id="f" type="file" accept=".mp3,audio/mpeg" multiple><button id="u">Upload</button><progress id="g" max="1" value="0"></progress><p id="o"></p><ul id="l"></ul>
<script>
const $=i=>document.getElementById(i);
const post=async(p,b)=>{const d=await(await fetch(p,{method:'POST',headers:{'X-Admin-Token':$('k').value},body:JSON.stringify(b)})).json();$('o').textContent=d.ok?'Saved':d.error;load()};
async function load(){const d=await(await fetch('/api/nasheeds')).json();$('l').textContent='';if(!d.ok){$('o').textContent=d.error;return}for(const x of d.items){const li=document.createElement('li'),i=document.createElement('input');i.value=x.title;li.append(i,Math.floor(x.duration/60)+':'+String(x.duration%60).padStart(2,'0')+' ');for(const[n,fn]of[['Save title',()=>post('/api/admin/nasheed-edit',{id:x.id,title:i.value})],['Delete',()=>confirm('Delete "'+x.title+'"?')&&post('/api/admin/nasheed-delete',{id:x.id})]]){const b=document.createElement('button');b.textContent=n;b.onclick=fn;li.append(b,' ')}$('l').append(li)}}
const dur=f=>new Promise(r=>{const a=new Audio(),u=URL.createObjectURL(f),done=v=>{URL.revokeObjectURL(u);r(v)};a.onloadedmetadata=()=>done(a.duration);a.onerror=()=>done(0);a.src=u});
$('u').onclick=async()=>{const fail=[];$('u').disabled=true;for(const f of $('f').files){const s=await dur(f);if(!s||f.size>10485760){fail.push(f.name+': not a valid MP3 under 10 MB');continue}$('o').textContent='Uploading '+f.name;await new Promise(done=>{const x=new XMLHttpRequest();x.open('POST','/api/admin/nasheed?duration='+s+'&title='+encodeURIComponent(f.name.replace(/\\.mp3$/i,'')));x.setRequestHeader('X-Admin-Token',$('k').value);x.upload.onprogress=e=>$('g').value=e.loaded/e.total;x.onload=()=>{if(x.status!==200)fail.push(f.name+': failed ('+x.status+')');done()};x.onerror=()=>{fail.push(f.name+': network error');done()};x.send(f)})}$('u').disabled=false;$('o').textContent=fail.join('; ')||'Upload finished';load()};
load();
</script>`;
