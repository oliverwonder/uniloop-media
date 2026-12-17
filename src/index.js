const MAX_BYTES = 8 * 1024 * 1024;
const TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac' };
const PREFIX = { post: 'posts', avatar: 'profiles', cover: 'profiles', spark: 'sparks', voice: 'voice' };
const GROUP_KINDS = { group_avatar: 'avatar', group_cover: 'cover' };
const KEY_RE = /^(posts|profiles|sparks|voice)\/([0-9a-f-]{36})\/[A-Za-z0-9._-]+$/;
const LOGO_RE = /^campuses\/[0-9]+\.(png|webp|jpg)$/;
const GROUP_RE = /^groups\/[0-9]{1,12}\/[A-Za-z0-9._-]+$/;

function cors() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,HEAD,POST,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization,Content-Type',
    'Access-Control-Max-Age': '86400',
  };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...cors() },
  });
}

function supa(env, path, auth, init = {}) {
  return fetch(`${env.SUPABASE_URL}${path}`, {
    ...init,
    headers: {
      apikey: env.SUPABASE_PUBLISHABLE_KEY,
      Authorization: auth,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
}

// Asks Supabase who the caller is; returns the user id or null.
async function getUserId(request, env) {
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) return null;
  const res = await supa(env, '/auth/v1/user', auth);
  if (!res.ok) return null;
  const user = await res.json();
  return user && typeof user.id === 'string' ? user.id : null;
}

// Group owners and admins, or an app admin, may change a group's pictures.
async function canManageGroup(request, env, groupId, userId) {
  const auth = request.headers.get('Authorization') || '';
  const res = await supa(env, `/rest/v1/group_members?select=role&group_id=eq.${groupId}&user_id=eq.${userId}`, auth);
  if (res.ok) {
    const rows = await res.json();
    if (Array.isArray(rows) && rows[0] && (rows[0].role === 'owner' || rows[0].role === 'admin')) return true;
  }
  const adm = await supa(env, '/rest/v1/rpc/is_admin', auth, { method: 'POST', body: '{}' });
  if (!adm.ok) return false;
  return (await adm.json()) === true;
}

async function upload(request, env, url) {
  const userId = await getUserId(request, env);
  if (!userId) return json({ error: 'unauthorized' }, 401);

  const kind = url.searchParams.get('kind') || 'post';
  const groupKind = GROUP_KINDS[kind];
  const prefix = groupKind ? null : PREFIX[kind];
  if (!groupKind && !prefix) return json({ error: 'bad_kind' }, 400);

  let groupId = null;
  if (groupKind) {
    groupId = url.searchParams.get('group') || '';
    if (!/^[0-9]{1,12}$/.test(groupId)) return json({ error: 'bad_group' }, 400);
    if (!(await canManageGroup(request, env, groupId, userId))) return json({ error: 'forbidden' }, 403);
  }

  const type = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  const ext = TYPES[type];
  if (!ext) return json({ error: 'unsupported_type' }, 415);

  const isAudio = type.startsWith('audio/');
  if ((kind === 'voice') !== isAudio) return json({ error: 'unsupported_type' }, 415);
  const limit = isAudio ? 2 * 1024 * 1024 : MAX_BYTES;

  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > limit) return json({ error: 'too_large' }, 413);

  const bytes = await request.arrayBuffer();
  if (bytes.byteLength === 0) return json({ error: 'empty' }, 400);
  if (bytes.byteLength > limit) return json({ error: 'too_large' }, 413);

  const rand = crypto.randomUUID().slice(0, 8);
  const key = groupKind
    ? `groups/${groupId}/${groupKind}-${Date.now()}-${rand}.${ext}`
    : `${prefix}/${userId}/${kind}-${Date.now()}-${rand}.${ext}`;
  await env.BUCKET.put(key, bytes, { httpMetadata: { contentType: type } });

  return json({ key, url: `${url.origin}/m/${key}` }, 201);
}

async function serve(request, env, key) {
  const wantsRange = request.headers.has('Range');
  const obj = await env.BUCKET.get(key, wantsRange ? { range: request.headers } : undefined);
  if (!obj) return json({ error: 'not_found' }, 404);

  const headers = new Headers(cors());
  obj.writeHttpMetadata(headers);
  headers.set('ETag', obj.httpEtag);
  headers.set('Accept-Ranges', 'bytes');
  headers.set(
    'Cache-Control',
    LOGO_RE.test(key) ? 'public, max-age=86400' : 'public, max-age=31536000, immutable',
  );
  headers.set('X-Content-Type-Options', 'nosniff');

  if (!wantsRange && request.headers.get('If-None-Match') === obj.httpEtag) {
    return new Response(null, { status: 304, headers });
  }

  if (wantsRange && obj.range) {
    let offset = 0;
    let length = obj.size;
    const r = obj.range;
    if (r.suffix !== undefined) {
      length = Math.min(r.suffix, obj.size);
      offset = obj.size - length;
    } else {
      offset = r.offset ?? 0;
      length = r.length ?? obj.size - offset;
    }
    headers.set('Content-Range', `bytes ${offset}-${offset + length - 1}/${obj.size}`);
    headers.set('Content-Length', String(length));
    return new Response(request.method === 'HEAD' ? null : obj.body, { status: 206, headers });
  }

  return new Response(request.method === 'HEAD' ? null : obj.body, { headers });
}
async function remove(request, env, key, match) {
  const userId = await getUserId(request, env);
  if (!userId) return json({ error: 'unauthorized' }, 401);
  if (match[2] !== userId) return json({ error: 'forbidden' }, 403);
  await env.BUCKET.delete(key);
  return new Response(null, { status: 204, headers: cors() });
}

// Deletes every file the signed-in user uploaded (called when an account is deleted). Safe to call twice.
async function purgeAccount(request, env) {
  const userId = await getUserId(request, env);
  if (!userId) return json({ error: 'unauthorized' }, 401);
  let deleted = 0;
  for (const prefix of ['posts', 'profiles', 'sparks', 'voice']) {
    let cursor;
    do {
      const page = await env.BUCKET.list({ prefix: `${prefix}/${userId}/`, cursor, limit: 1000 });
      const keys = page.objects.map((o) => o.key);
      if (keys.length) {
        await env.BUCKET.delete(keys);
        deleted += keys.length;
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
  return json({ deleted });
}

const DELETABLE_RE = /^((posts|profiles|sparks|voice)\/[0-9a-f-]{36}|groups\/[0-9]{1,12})\/[A-Za-z0-9._-]+$/;

function rpc(env, name, body) {
  return fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: { apikey: env.SUPABASE_PUBLISHABLE_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// Deletes queued files. dry=true only reports. R2 delete is idempotent, so a retry is always safe.
async function drain(env, dry) {
  const secret = env.MEDIA_DRAIN_SECRET;
  if (!secret) return { error: 'no_secret' };
  if (dry) {
    const r = await rpc(env, 'media_peek_pending', { p_secret: secret });
    if (!r.ok) return { error: 'peek_failed', status: r.status };
    return { dry: true, ...(await r.json()) };
  }
  const out = { dry: false, claimed: 0, deleted: 0, skipped: 0, failed: 0 };
  for (let round = 0; round < 5; round++) {
    const r = await rpc(env, 'media_claim_pending', { p_secret: secret, p_limit: 100 });
    if (!r.ok) { out.error = 'claim_failed'; out.status = r.status; break; }
    const rows = await r.json();
    if (!Array.isArray(rows) || rows.length === 0) break;
    out.claimed += rows.length;
    const good = rows.filter((x) => DELETABLE_RE.test(x.key));
    out.skipped += rows.length - good.length;
    try {
      if (good.length) await env.BUCKET.delete(good.map((x) => x.key));
      out.deleted += good.length;
      await rpc(env, 'media_mark_done', { p_secret: secret, p_ids: rows.map((x) => x.id) });
    } catch (e) {
      out.failed += good.length; // stays queued, retried on the next run
    }
  }
  return out;
}

// Finds files in R2 that no row references (old orphans). dry=true only counts.
async function sweep(env, url) {
  const prefix = url.searchParams.get('prefix') || '';
  if (!['groups/', 'voice/', 'posts/'].includes(prefix)) return { error: 'bad_prefix' };
  const dry = url.searchParams.get('dry') !== '0';
  const minAge = Math.max(7, Number(url.searchParams.get('min_age_days')) || 30);
  const cutoff = Date.now() - minAge * 86400000;
  let cursor = url.searchParams.get('cursor') || undefined;
  const out = { dry, prefix, min_age_days: minAge, scanned: 0, too_new: 0, in_use: 0, orphans: 0, deleted: 0, sample: [], next_cursor: null };
  for (let page = 0; page < 6; page++) {
    const list = await env.BUCKET.list({ prefix, cursor, limit: 200 });
    const keys = [];
    for (const o of list.objects) {
      out.scanned++;
      if (!DELETABLE_RE.test(o.key)) continue;
      if (o.uploaded.getTime() > cutoff) { out.too_new++; continue; }
      keys.push(o.key);
    }
    for (let i = 0; i < keys.length; i += 50) {
      const chunk = keys.slice(i, i + 50);
      const r = await rpc(env, 'media_unreferenced', { p_secret: env.MEDIA_DRAIN_SECRET, p_keys: chunk });
      if (!r.ok) { out.error = 'check_failed'; out.status = r.status; return out; }
      const orphans = await r.json();
      out.in_use += chunk.length - orphans.length;
      out.orphans += orphans.length;
      if (out.sample.length < 10) out.sample.push(...orphans.slice(0, 10 - out.sample.length));
      if (!dry && orphans.length) { await env.BUCKET.delete(orphans); out.deleted += orphans.length; }
    }
    cursor = list.truncated ? list.cursor : undefined;
    if (!cursor) break;
  }
  out.next_cursor = cursor || null;
  return out;
}

async function internalRoute(request, env, url) {
  const given = request.headers.get('X-Drain-Secret') || '';
  if (!env.MEDIA_DRAIN_SECRET || given !== env.MEDIA_DRAIN_SECRET) return json({ error: 'forbidden' }, 403);
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  if (url.pathname === '/internal/drain') return json(await drain(env, url.searchParams.get('dry') !== '0'));
  if (url.pathname === '/internal/sweep') return json(await sweep(env, url));
  return json({ error: 'not_found' }, 404);
}

async function scheduledDrain(env) {
  try {
    const res = await drain(env, env.DRAIN_DRY_RUN !== '0');
    console.log('media drain', JSON.stringify(res));
  } catch (e) {
    console.error('media drain failed', e);
  }
}
async function musicSearch(request, env, url, ctx) {
  const userId = await getUserId(request, env);
  if (!userId) return json({ error: 'unauthorized' }, 401);

  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  if (q.length < 2) return json({ results: [] });

  const api = new URL('https://itunes.apple.com/search');
  api.searchParams.set('term', q);
  api.searchParams.set('media', 'music');
  api.searchParams.set('entity', 'song');
  api.searchParams.set('limit', '15');

  const cache = caches.default;
  const cacheKey = new Request(api.toString());
  let res = await cache.match(cacheKey);
  if (!res) {
    const upstream = await fetch(api.toString(), { headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (compatible; UniFy/1.0)' } });
    if (!upstream.ok) return json({ error: 'search_unavailable', upstream: upstream.status }, 502);
    const data = await upstream.json();
    const results = (data.results || [])
      .filter((r) => r.trackId && r.trackName && r.artistName && r.trackViewUrl && r.artworkUrl100)
      .map((r) => ({
        id: String(r.trackId),
        title: String(r.trackName).slice(0, 120),
        artist: String(r.artistName).slice(0, 120),
        art: String(r.artworkUrl100).replace('100x100bb', '300x300bb'),
        url: String(r.trackViewUrl),
      }))
      .filter((r) => /^https:\/\/(music|itunes)\.apple\.com\//.test(r.url) && /^https:\/\/[a-z0-9-]+\.mzstatic\.com\//.test(r.art));
    res = new Response(JSON.stringify({ results }), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' },
    });
    ctx.waitUntil(cache.put(cacheKey, res.clone()));
  }
  const body = await res.text();
  return new Response(body, { headers: { 'Content-Type': 'application/json', ...cors() } });
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(scheduledDrain(env));
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors() });
    }
    try {
      if (request.method === 'POST' && url.pathname === '/upload') {
        return await upload(request, env, url);
      }
      if (request.method === 'GET' && url.pathname === '/music/search') {
        return await musicSearch(request, env, url, ctx);
      }
      if (request.method === 'DELETE' && url.pathname === '/account') {
        return await purgeAccount(request, env);
      }
      if (url.pathname.startsWith('/internal/')) {
        return await internalRoute(request, env, url);
      }
      if (url.pathname.startsWith('/m/')) {
        const key = decodeURIComponent(url.pathname.slice(3));
        const match = KEY_RE.exec(key);
        const isPublicAsset = LOGO_RE.test(key) || GROUP_RE.test(key);
        if (!match && !isPublicAsset) return json({ error: 'not_found' }, 404);
        if (request.method === 'GET' || request.method === 'HEAD') return await serve(request, env, key);
        if (request.method === 'DELETE' && match) return await remove(request, env, key, match);
      }
      return json({ error: 'not_found' }, 404);
    } catch (e) {
      console.error(e);
      return json({ error: 'server_error' }, 500);
    }
  },
};