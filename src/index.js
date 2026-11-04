const MAX_BYTES = 8 * 1024 * 1024;
const TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
const PREFIX = { post: 'posts', avatar: 'profiles', cover: 'profiles' };
const GROUP_KINDS = { group_avatar: 'avatar', group_cover: 'cover' };
const KEY_RE = /^(posts|profiles)\/([0-9a-f-]{36})\/[A-Za-z0-9._-]+$/;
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

  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > MAX_BYTES) return json({ error: 'too_large' }, 413);

  const bytes = await request.arrayBuffer();
  if (bytes.byteLength === 0) return json({ error: 'empty' }, 400);
  if (bytes.byteLength > MAX_BYTES) return json({ error: 'too_large' }, 413);

  const rand = crypto.randomUUID().slice(0, 8);
  const key = groupKind
    ? `groups/${groupId}/${groupKind}-${Date.now()}-${rand}.${ext}`
    : `${prefix}/${userId}/${kind}-${Date.now()}-${rand}.${ext}`;
  await env.BUCKET.put(key, bytes, { httpMetadata: { contentType: type } });

  return json({ key, url: `${url.origin}/m/${key}` }, 201);
}

async function serve(request, env, key) {
  const obj = await env.BUCKET.get(key);
  if (!obj) return json({ error: 'not_found' }, 404);

  const headers = new Headers(cors());
  obj.writeHttpMetadata(headers);
  headers.set('ETag', obj.httpEtag);
  headers.set(
    'Cache-Control',
    LOGO_RE.test(key) ? 'public, max-age=86400' : 'public, max-age=31536000, immutable',
  );
  headers.set('X-Content-Type-Options', 'nosniff');

  if (request.headers.get('If-None-Match') === obj.httpEtag) {
    return new Response(null, { status: 304, headers });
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors() });
    }
    try {
      if (request.method === 'POST' && url.pathname === '/upload') {
        return await upload(request, env, url);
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