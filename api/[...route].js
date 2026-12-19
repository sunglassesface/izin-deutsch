import { createHmac, randomBytes, timingSafeEqual, scryptSync } from 'node:crypto';

const COOKIE = 'izin_session';
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const json = (res, status, data) => res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8').setHeader('Cache-Control', 'no-store').json(data);
const env = (key) => {
  const value = process.env[key];
  if (!value) throw new Error(`Server configuration is missing: ${key}`);
  return value;
};
const fail = (message, status = 400) => Object.assign(new Error(message), { status });

function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${createHmac('sha256', env('AUTH_SECRET')).update(body).digest('base64url')}`;
}
function verify(token) {
  try {
    const [body, signature] = String(token || '').split('.');
    if (!body || !signature) return null;
    const expected = createHmac('sha256', env('AUTH_SECRET')).update(body).digest();
    const actual = Buffer.from(signature, 'base64url');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return claims.exp > Date.now() ? claims : null;
  } catch { return null; }
}
function setSession(res, claims) {
  const secure = process.env.NODE_ENV === 'production' ? ' Secure;' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${sign({ ...claims, exp: Date.now() + SESSION_MS })}; HttpOnly;${secure} SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_MS / 1000)}`);
}
function clearSession(res) {
  const secure = process.env.NODE_ENV === 'production' ? ' Secure;' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly;${secure} SameSite=Lax; Path=/; Max-Age=0`);
}
function getSession(req) {
  const item = (req.headers.cookie || '').split(';').map(v => v.trim()).find(v => v.startsWith(`${COOKIE}=`));
  return item ? verify(item.slice(COOKIE.length + 1)) : null;
}
const redisEnv = () => ({
  url: process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN
});
async function redis(command, ...args) {
  const { url, token } = redisEnv();
  if (!url || !token) throw new Error('Server configuration is missing: KV_REST_API_URL / KV_REST_API_TOKEN');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  let response;
  try {
    response = await fetch(url.replace(/\/$/, ''), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([command, ...args.map(v => String(v))]),
      signal: controller.signal
    });
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('اتصال به پایگاه داده بیش از ۱۰ ثانیه طول کشید. دوباره تلاش کنید.');
    throw error;
  } finally { clearTimeout(timeout); }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.error) throw new Error('Redis request failed');
  return payload.result;
}
const userKey = id => `izin:user:${id}`;
const serialKey = serial => `izin:serial:${serial}`;
const nameKey = (first, last) => `izin:name:${String(first).trim().toLocaleLowerCase()}|${String(last).trim().toLocaleLowerCase()}`;
async function getUser(id) {
  const raw = await redis('GET', userKey(id));
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}
async function allUsers() {
  const ids = await redis('SMEMBERS', 'izin:users') || [];
  const rows = await Promise.all(ids.map(getUser));
  return rows.filter(Boolean);
}
async function putUser(user, oldUser = null) {
  if (oldUser) {
    if (String(oldUser.serial).trim() !== String(user.serial).trim()) {
      const reserved = await redis('SET', serialKey(String(user.serial).trim()), user.id, 'NX');
      if (reserved !== 'OK') throw Object.assign(new Error('serial conflict'), { dbCode: '23505', dbMessage: 'serial unique' });
      await redis('DEL', serialKey(String(oldUser.serial).trim()));
    }
    if (nameKey(oldUser.first_name, oldUser.last_name) !== nameKey(user.first_name, user.last_name)) {
      const reserved = await redis('SET', nameKey(user.first_name, user.last_name), user.id, 'NX');
      if (reserved !== 'OK') throw Object.assign(new Error('name conflict'), { dbCode: '23505', dbMessage: 'name unique' });
      await redis('DEL', nameKey(oldUser.first_name, oldUser.last_name));
    }
    if (Number(oldUser.id) !== Number(user.id)) {
      await redis('SET', serialKey(String(user.serial).trim()), user.id);
      await redis('SET', nameKey(user.first_name, user.last_name), user.id);
      await redis('DEL', userKey(oldUser.id));
      await redis('SREM', 'izin:users', oldUser.id);
    }
  } else {
    const serialReserved = await redis('SET', serialKey(String(user.serial).trim()), user.id, 'NX');
    if (serialReserved !== 'OK') throw Object.assign(new Error('serial conflict'), { dbCode: '23505', dbMessage: 'serial unique' });
    const nameReserved = await redis('SET', nameKey(user.first_name, user.last_name), user.id, 'NX');
    if (nameReserved !== 'OK') {
      await redis('DEL', serialKey(String(user.serial).trim()));
      throw Object.assign(new Error('name conflict'), { dbCode: '23505', dbMessage: 'name unique' });
    }
  }
  user.updated_at = new Date().toISOString();
  await redis('SET', userKey(user.id), JSON.stringify(user));
  await redis('SADD', 'izin:users', user.id);
  return user;
}
async function db(path, options = {}) {
  const [resource, query = ''] = String(path).split('?');
  const params = new URLSearchParams(query);
  const method = options.method || 'GET';
  const body = options.body ? JSON.parse(options.body) : {};
  if (resource === 'app_users') {
    if (method === 'POST') {
      let id = Number(await redis('INCR', 'izin:user-sequence'));
      while (await getUser(id)) id = Number(await redis('INCR', 'izin:user-sequence'));
      const now = new Date().toISOString();
      const user = { id, serial: String(body.serial).trim(), first_name: body.first_name, last_name: body.last_name, role: 'user', locked: false, data: body.data || {}, created_at: now, updated_at: now };
      await putUser(user);
      return [user];
    }
    let rows = await allUsers();
    for (const [key, value] of params.entries()) {
      const match = value.match(/^eq\.(.*)$/);
      if (!match) continue;
      const expected = decodeURIComponent(match[1]);
      if (key === 'id') rows = rows.filter(u => Number(u.id) === Number(expected));
      else if (key === 'serial') rows = rows.filter(u => String(u.serial).trim() === expected);
      else if (key === 'locked') rows = rows.filter(u => String(u.locked) === expected);
    }
    if (method === 'PATCH') {
      for (const oldUser of rows) {
        const next = { ...oldUser, ...body };
        if (body.id !== undefined) next.id = Number(body.id);
        await putUser(next, oldUser);
      }
      return rows.map(u => ({ ...u, ...body }));
    }
    if (method === 'DELETE') {
      for (const user of rows) {
        await redis('DEL', userKey(user.id), serialKey(String(user.serial).trim()), nameKey(user.first_name, user.last_name));
        await redis('SREM', 'izin:users', user.id);
      }
      return rows;
    }
    const order = params.get('order');
    if (order === 'id.asc') rows.sort((a,b) => Number(a.id)-Number(b.id));
    const limit = Number(params.get('limit'));
    if (limit > 0) rows = rows.slice(0, limit);
    const select = params.get('select');
    if (select && select !== '*') {
      const fields = select.split(',').map(v => v.trim());
      rows = rows.map(row => Object.fromEntries(fields.filter(f => f in row).map(f => [f,row[f]])));
    }
    return rows;
  }
  if (resource === 'app_settings') {
    if (method === 'POST') {
      await redis('HSET', 'izin:settings', body.key, String(body.value));
      return [{ key: body.key, value: String(body.value) }];
    }
    const keyFilter = params.get('key')?.replace(/^eq\./, '');
    if (method === 'PATCH') {
      if (keyFilter) await redis('HSET', 'izin:settings', decodeURIComponent(keyFilter), String(body.value));
      return [];
    }
    if (keyFilter) {
      const key = decodeURIComponent(keyFilter);
      const value = await redis('HGET', 'izin:settings', key);
      return value === null ? [] : [{ key, value }];
    }
    return [];
  }
  throw new Error('Unsupported Redis data operation');
}
const hashPassword = password => scryptSync(String(password), env('PASSWORD_PEPPER'), 64).toString('hex');
function passwordMatches(password, storedHash) {
  try {
    const actual = Buffer.from(hashPassword(password), 'hex');
    const expected = Buffer.from(String(storedHash || ''), 'hex');
    return actual.length === expected.length && actual.length > 0 && timingSafeEqual(actual, expected);
  } catch { return false; }
}
function constantTimeTextEquals(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}
async function readSetting(key) {
  const rows = await db(`app_settings?select=value&key=eq.${encodeURIComponent(key)}&limit=1`);
  return rows[0]?.value ?? null;
}
async function writeSetting(key, value) {
  const rows = await db(`app_settings?select=key&key=eq.${encodeURIComponent(key)}&limit=1`);
  if (rows.length) await db(`app_settings?key=eq.${encodeURIComponent(key)}`, { method: 'PATCH', body: JSON.stringify({ value: String(value) }) });
  else await db('app_settings', { method: 'POST', body: JSON.stringify({ key, value: String(value) }) });
}
async function requireSession(req, adminOnly = false) {
  const claims = getSession(req);
  if (!claims) throw fail('ابتدا وارد حساب شوید.', 401);
  if (adminOnly && claims.role !== 'admin') throw fail('دسترسی مدیر لازم است.', 403);
  if (claims.role !== 'admin') {
    const users = await db(`app_users?select=id,locked&id=eq.${Number(claims.uid)}&limit=1`);
    if (!users[0] || users[0].locked) throw fail('این حساب فعال نیست. دوباره وارد شوید.', 401);
  }
  return claims;
}
function userDto(user) {
  return { id: user.id, serial: String(user.serial).trim(), firstName: user.first_name, lastName: user.last_name, role: 'user' };
}
function assertSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  try { if (!host || new URL(origin).host !== host) throw fail('درخواست از مبدأ نامعتبر رد شد.', 403); }
  catch (error) { if (error.status) throw error; throw fail('مبدأ درخواست نامعتبر است.', 403); }
}
function validName(value) { return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 80; }
function validSerial(value) { return /^\d{4}$/.test(String(value || '')); }
function safeDemoConfig(value) {
  const src = value && typeof value === 'object' ? value : {};
  const overrides = src.demoOverrides && typeof src.demoOverrides === 'object' && !Array.isArray(src.demoOverrides) ? src.demoOverrides : {};
  const clean = {};
  for (const [key, val] of Object.entries(overrides)) if (/^[a-z0-9-]{1,60}$/i.test(key) && typeof val === 'boolean') clean[key] = val;
  return { demoMode: !!src.demoMode, demoOverrides: clean };
}
async function getDemoConfig() {
  const raw = await readSetting('global_demo_config');
  try { return safeDemoConfig(raw ? JSON.parse(raw) : null); } catch { return safeDemoConfig(null); }
}

export default async function handler(req, res) {
  try {
    const route = req.query?.route;
    const queryPath = '/' + (Array.isArray(route) ? route.join('/') : route || '');
    const requestPath = new URL(req.url || '/', 'http://localhost').pathname;
    const normalizedPath = requestPath.replace(/^\/api(?=\/|$)/, '') || '/';
    // Vercel may expose the catch-all parameter separately from req.url.
    // Prefer the parsed route parameter when present; otherwise use the URL path.
    const hasRouteParam = route !== undefined && route !== null;
    const path = hasRouteParam ? queryPath : normalizedPath;
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) assertSameOrigin(req);
    if (req.body && JSON.stringify(req.body).length > 1_000_000) throw fail('حجم اطلاعات ارسالی بیش از حد مجاز است.', 413);

    if (path === '/health' && req.method === 'GET') {
      // A minimal, non-sensitive readiness check. It never returns environment values.
      await db('app_users?select=id&limit=1');
      return json(res, 200, { ok: true, storage: 'redis' });
    }

    if (path === '/auth/request-code' && req.method === 'POST') {
      const mode = req.body?.mode === 'login' ? 'login' : 'register';
      let request;
      if (mode === 'register') {
        const { firstName, lastName } = req.body || {};
        if (!validName(firstName) || !validName(lastName)) throw fail('نام و نام خانوادگی الزامی است.');
        const first = firstName.trim(), last = lastName.trim();
        if (await redis('GET', nameKey(first, last))) throw fail('این نام و نام خانوادگی قبلاً ثبت شده است. برای ورود از شناسه و سریال استفاده کنید.', 409);
        request = { mode, firstName:first, lastName:last };
      } else {
        const { id, serial } = req.body || {};
        if (!/^\d+$/.test(String(id || '')) || !validSerial(serial)) throw fail('شناسه یا سریال نادرست است.', 401);
        const rows = await db(`app_users?select=id,locked&id=eq.${Number(id)}&serial=eq.${encodeURIComponent(String(serial))}&limit=1`);
        if (!rows[0] || rows[0].locked) throw fail(rows[0]?.locked ? 'این حساب توسط مدیر مسدود شده است.' : 'شناسه یا سریال نادرست است.', 401);
        request = { mode, userId:Number(rows[0].id) };
      }
      const requestId = randomBytes(18).toString('hex');
      const code = String(randomBytes(4).readUInt32BE(0) % 1000000).padStart(6, '0');
      const record = { id:requestId, ...request, code, status:'pending', createdAt:new Date().toISOString() };
      await redis('SET', `izin:verification:${requestId}`, JSON.stringify(record));
      await redis('SADD', 'izin:verification-requests', requestId);
      return json(res, 201, { requestId, message:'درخواست کد تأیید برای مدیر ارسال شد.' });
    }

    if (path === '/auth/cancel-code' && req.method === 'POST') {
      const requestId = String(req.body?.requestId || '');
      if (!/^[a-f0-9]{36}$/.test(requestId)) throw fail('شناسه درخواست معتبر نیست.');
      const key = `izin:verification:${requestId}`;
      const raw = await redis('GET', key);
      if (!raw) return json(res, 200, { ok:true, alreadyCancelled:true });
      let record;
      try { record = JSON.parse(raw); } catch { throw fail('درخواست تأیید نامعتبر است.', 400); }
      if (!['register','login'].includes(record.mode)) throw fail('نوع درخواست معتبر نیست.', 400);
      await redis('DEL', key);
      await redis('SREM', 'izin:verification-requests', requestId);
      return json(res, 200, { ok:true });
    }

    if (path === '/auth/complete-verification' && req.method === 'POST') {
      const requestId = String(req.body?.requestId || '');
      const code = String(req.body?.code || '').trim();
      if (!/^[a-f0-9]{36}$/.test(requestId)) throw fail('درخواست تأیید معتبر نیست.');
      const raw = await redis('GET', `izin:verification:${requestId}`);
      if (!raw) throw fail('درخواست پیدا نشد یا قبلاً استفاده شده است.', 404);
      let record;
      try { record = JSON.parse(raw); } catch { throw fail('درخواست تأیید نامعتبر است.', 400); }
      if (record.status !== 'approved' && (!/^\d{6}$/.test(code) || !constantTimeTextEquals(code, record.code))) throw fail('کد تأیید اشتباه است یا مدیر هنوز درخواست را تأیید نکرده است.', 401);
      let user;
      if (record.mode === 'register') {
        const demo = await getDemoConfig();
        const initialState = { demoMode:demo.demoMode, demoOverrides:demo.demoOverrides, userCustomDemo:false };
        let created;
        for (let attempt=0; attempt<5; attempt++) {
          const serial = String(randomBytes(2).readUInt16BE(0) % 9000 + 1000);
          try {
            const rows = await db('app_users', { method:'POST', body:JSON.stringify({ first_name:record.firstName, last_name:record.lastName, serial, role:'user', data:initialState }) });
            created = rows[0]; break;
          } catch(error) {
            if (error.dbCode === '23505' && /serial/i.test(error.dbMessage) && attempt < 4) continue;
            if (error.dbCode === '23505') throw fail('این نام قبلاً ثبت شده است.', 409);
            throw error;
          }
        }
        if (!created) throw new Error('Could not create user');
        user = created;
      } else {
        user = await getUser(record.userId);
        if (!user || user.locked) throw fail('این حساب دیگر فعال نیست.', 401);
      }
      setSession(res, { role:'user', uid:user.id });
      await redis('DEL', `izin:verification:${requestId}`);
      await redis('SREM', 'izin:verification-requests', requestId);
      return json(res, 200, { user:userDto(user), state:user.data || {} });
    }

    if (path === '/auth/register' && req.method === 'POST') {
      throw fail('برای ثبت‌نام باید ابتدا درخواست کد تأیید ارسال شود.', 403);
      const { firstName, lastName } = req.body || {};
      if (!validName(firstName) || !validName(lastName)) throw fail('نام و نام خانوادگی الزامی است (حداکثر ۸۰ نویسه).');
      const first = firstName.trim();
      const last = lastName.trim();
      const demo = await getDemoConfig();
      const initialState = { demoMode: demo.demoMode, demoOverrides: demo.demoOverrides, userCustomDemo: false };
      let created;
      for (let attempt = 0; attempt < 5; attempt++) {
        const serial = String(randomBytes(2).readUInt16BE(0) % 9000 + 1000);
        try {
          const rows = await db('app_users', { method: 'POST', body: JSON.stringify({ first_name: first, last_name: last, serial, role: 'user', data: initialState }) });
          created = rows[0];
          break;
        } catch (error) {
          if (error.dbCode === '23505' && /serial/i.test(error.dbMessage) && attempt < 4) continue;
          if (error.dbCode === '23505') throw fail('این نام و نام خانوادگی یا سریال قبلاً ثبت شده است.', 409);
          throw error;
        }
      }
      if (!created) throw new Error('Could not create user');
      setSession(res, { role: 'user', uid: created.id });
      return json(res, 201, { user: userDto(created), state: created.data || {} });
    }

    if (path === '/auth/login' && req.method === 'POST') {
      throw fail('برای ورود با شناسه و سریال باید ابتدا درخواست کد تأیید ارسال شود.', 403);
      const { id, serial } = req.body || {};
      if (!/^\d+$/.test(String(id || '')) || !validSerial(serial)) throw fail('شناسه یا سریال نادرست است.', 401);
      const rows = await db(`app_users?select=*&id=eq.${Number(id)}&serial=eq.${encodeURIComponent(String(serial))}&limit=1`);
      const user = rows[0];
      if (!user || user.locked) throw fail(user?.locked ? 'این حساب توسط مدیر مسدود شده است.' : 'شناسه یا سریال نادرست است.', 401);
      setSession(res, { role: 'user', uid: user.id });
      return json(res, 200, { user: userDto(user), state: user.data || {} });
    }

    if (path === '/auth/admin-id' && req.method === 'POST') {
      const { id, serial, password } = req.body || {};
      if (String(id) !== '1' || String(serial) !== '8168') throw fail('شناسه یا سریال مدیر نادرست است.', 401);
      const rows = await db('app_users?select=id,locked&id=eq.1&serial=eq.8168&limit=1');
      const account = rows[0];
      if (!account || account.locked) throw fail('حساب مدیر با شناسه و سریال تعیین‌شده پیدا نشد یا غیرفعال است.', 401);
      if (typeof password !== 'string' || password.length < 1 || password.length > 256) throw fail('رمز مدیر را وارد کنید.', 401);
      const stored = await readSetting('admin_password_hash') || process.env.ADMIN_PASSWORD_HASH;
      const valid = stored ? passwordMatches(password, stored) : constantTimeTextEquals(password, process.env.ADMIN_PASSWORD);
      if (!valid) throw fail('رمز مدیر اشتباه است.', 401);
      setSession(res, { role: 'admin', uid: 0 });
      return json(res, 200, { user: { id: -1, firstName: 'Administrator', lastName: '', role: 'admin' }, state: {} });
    }

    if (path === '/auth/admin' && req.method === 'POST') {
      const password = req.body?.password;
      if (typeof password !== 'string' || password.length < 1 || password.length > 256) throw fail('رمز مدیر را وارد کنید.', 401);
      const stored = await readSetting('admin_password_hash') || process.env.ADMIN_PASSWORD_HASH;
      const valid = stored ? passwordMatches(password, stored) : constantTimeTextEquals(password, process.env.ADMIN_PASSWORD);
      if (!valid) throw fail('رمز مدیر اشتباه است.', 401);
      setSession(res, { role: 'admin', uid: 0 });
      return json(res, 200, { user: { id: -1, firstName: 'Administrator', lastName: '', role: 'admin' }, state: {} });
    }

    if (path === '/auth/logout' && req.method === 'POST') {
      clearSession(res);
      return json(res, 200, { ok: true });
    }

    if (path === '/auth/me' && req.method === 'GET') {
      const claims = getSession(req);
      if (!claims) return json(res, 200, { authenticated: false });
      if (claims.role === 'admin') return json(res, 200, { authenticated: true, user: { id: -1, firstName: 'Administrator', lastName: '', role: 'admin' }, state: {} });
      const rows = await db(`app_users?select=*&id=eq.${Number(claims.uid)}&limit=1`);
      const user = rows[0];
      if (!user || user.locked) { clearSession(res); return json(res, 200, { authenticated: false }); }
      return json(res, 200, { authenticated: true, user: userDto(user), state: user.data || {} });
    }

    if (path === '/state' && (req.method === 'GET' || req.method === 'PUT')) {
      const claims = await requireSession(req);
      if (req.method === 'GET') {
        if (claims.role === 'admin') return json(res, 200, { state: {} });
        const rows = await db(`app_users?select=data&id=eq.${Number(claims.uid)}&limit=1`);
        return json(res, 200, { state: rows[0]?.data || {} });
      }
      const incoming = req.body?.state;
      if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) throw fail('ساختار اطلاعات ارسالی معتبر نیست.');
      const targetId = claims.role === 'admin' ? Number(incoming.user?.id || 0) : Number(claims.uid);
      if (!Number.isSafeInteger(targetId) || targetId <= 0) {
        if (claims.role === 'admin') return json(res, 200, { ok: true, skipped: true });
        throw fail('شناسه کاربر معتبر نیست.', 400);
      }
      const rows = await db(`app_users?select=id,first_name,last_name,serial&id=eq.${targetId}&limit=1`);
      if (!rows[0]) throw fail('کاربر موردنظر پیدا نشد.', 404);
      const data = { ...incoming, user: { ...(incoming.user || {}), id: rows[0].id, firstName: rows[0].first_name, lastName: rows[0].last_name, serial: String(rows[0].serial).trim() } };
      await db(`app_users?id=eq.${targetId}`, { method: 'PATCH', body: JSON.stringify({ data }) });
      return json(res, 200, { ok: true });
    }

    if (path === '/settings/demo' && req.method === 'GET') {
      await requireSession(req);
      return json(res, 200, { config: await getDemoConfig() });
    }

    if (path === '/admin/settings/demo' && req.method === 'GET') {
      await requireSession(req, true);
      return json(res, 200, { config: await getDemoConfig() });
    }

    if (path === '/admin/settings/demo' && req.method === 'PUT') {
      await requireSession(req, true);
      const config = safeDemoConfig(req.body?.config);
      await writeSetting('global_demo_config', JSON.stringify(config));
      return json(res, 200, { ok: true, config });
    }

    if (path === '/admin/verification-requests' && req.method === 'GET') {
      await requireSession(req, true);
      const ids = await redis('SMEMBERS', 'izin:verification-requests') || [];
      const requests = (await Promise.all(ids.map(async id => {
        const raw = await redis('GET', `izin:verification:${id}`);
        if (!raw) return null;
        try {
          const r = JSON.parse(raw);
          let firstName = r.firstName || '', lastName = r.lastName || '';
          if (r.mode === 'login' && r.userId) {
            const user = await getUser(r.userId);
            firstName = user?.first_name || '';
            lastName = user?.last_name || '';
          }
          return { id:r.id, mode:r.mode, firstName, lastName, userId:r.userId || null, code:r.code, status:r.status, createdAt:r.createdAt };
        } catch { return null; }
      }))).filter(Boolean).sort((a,b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      return json(res, 200, { requests });
    }

    if (path.startsWith('/admin/verification-requests/') && path.endsWith('/approve') && req.method === 'POST') {
      await requireSession(req, true);
      const id = path.split('/').slice(-2)[0];
      if (!/^[a-f0-9]{36}$/.test(id)) throw fail('شناسه درخواست معتبر نیست.');
      const key = `izin:verification:${id}`;
      const raw = await redis('GET', key);
      if (!raw) throw fail('درخواست پیدا نشد.', 404);
      const record = JSON.parse(raw);
      record.status = 'approved';
      record.approvedAt = new Date().toISOString();
      await redis('SET', key, JSON.stringify(record));
      return json(res, 200, { ok:true });
    }

    if (path.startsWith('/admin/verification-requests/') && req.method === 'DELETE') {
      await requireSession(req, true);
      const id = path.split('/').pop();
      if (!/^[a-f0-9]{36}$/.test(id)) throw fail('شناسه درخواست معتبر نیست.');
      await redis('DEL', `izin:verification:${id}`);
      await redis('SREM', 'izin:verification-requests', id);
      return json(res, 200, { ok:true });
    }

    if (path === '/admin/users' && req.method === 'POST') {
      await requireSession(req, true);
      const { firstName, lastName } = req.body || {};
      if (!validName(firstName) || !validName(lastName)) throw fail('نام و نام خانوادگی الزامی است (حداکثر ۸۰ نویسه).');
      const first = firstName.trim();
      const last = lastName.trim();
      const demo = await getDemoConfig();
      const initialState = { demoMode: demo.demoMode, demoOverrides: demo.demoOverrides, userCustomDemo: false };
      let created;
      for (let attempt = 0; attempt < 5; attempt++) {
        const serial = String(randomBytes(2).readUInt16BE(0) % 9000 + 1000);
        try {
          const rows = await db('app_users', { method: 'POST', body: JSON.stringify({ first_name: first, last_name: last, serial, role: 'user', data: initialState }) });
          created = rows[0];
          break;
        } catch (error) {
          if (error.dbCode === '23505' && /serial/i.test(error.dbMessage) && attempt < 4) continue;
          if (error.dbCode === '23505') throw fail('این نام و نام خانوادگی یا سریال قبلاً ثبت شده است.', 409);
          throw error;
        }
      }
      if (!created) throw new Error('Could not create user');
      return json(res, 201, { user: userDto(created) });
    }

    if (path === '/admin/users' && req.method === 'GET') {
      await requireSession(req, true);
      const rows = await db('app_users?select=id,serial,first_name,last_name,locked,data,updated_at&order=id.asc');
      return json(res, 200, { users: rows.map(user => ({ ...userDto(user), locked: !!user.locked, score: user.data?.totalDone || 0, totalDone: user.data?.totalDone || 0, totalErrors: user.data?.totalErrors || 0, data: user.data || {}, updatedAt: user.updated_at })) });
    }

    if (path.startsWith('/admin/users/') && req.method === 'PATCH') {
      await requireSession(req, true);
      const oldId = Number(path.split('/').pop());
      if (!Number.isSafeInteger(oldId) || oldId <= 0) throw fail('شناسه کاربر نامعتبر است.');
      const { locked, serial, newId } = req.body || {};
      const patch = {};
      if (typeof locked === 'boolean') patch.locked = locked;
      if (serial !== undefined) {
        if (!validSerial(serial)) throw fail('سریال باید دقیقاً ۴ رقم باشد.');
        patch.serial = String(serial);
      }
      if (newId !== undefined) {
        if (!/^\d+$/.test(String(newId)) || !Number.isSafeInteger(Number(newId)) || Number(newId) <= 0) throw fail('شناسه جدید معتبر نیست.');
        const duplicate = await db(`app_users?select=id&id=eq.${Number(newId)}&limit=1`);
        if (duplicate.length && Number(newId) !== oldId) throw fail('این شناسه قبلاً استفاده شده است.', 409);
        patch.id = Number(newId);
        const current = await db(`app_users?select=data&id=eq.${oldId}&limit=1`);
        const data = current[0]?.data || {};
        if (data.user) data.user.id = Number(newId);
        if (serial) { data.user = data.user || {}; data.user.serial = String(serial); }
        patch.data = data;
      }
      if (!Object.keys(patch).length) throw fail('تغییری ارسال نشده است.');
      await db(`app_users?id=eq.${oldId}`, { method: 'PATCH', body: JSON.stringify(patch) });
      return json(res, 200, { ok: true });
    }

    if (path.startsWith('/admin/users/') && req.method === 'DELETE') {
      await requireSession(req, true);
      const id = Number(path.split('/').pop());
      if (!Number.isSafeInteger(id) || id <= 0) throw fail('شناسه کاربر نامعتبر است.');
      await db(`app_users?id=eq.${id}`, { method: 'DELETE' });
      return json(res, 200, { ok: true });
    }

    if (path === '/security/verify-demo' && req.method === 'POST') {
      await requireSession(req);
      const stored = await readSetting('demo_password_hash') || process.env.DEMO_PASSWORD_HASH;
      if (!stored || !passwordMatches(req.body?.password || '', stored)) throw fail('رمز دمو اشتباه است یا هنوز توسط مدیر تنظیم نشده است.', 401);
      return json(res, 200, { ok: true });
    }

    if (path === '/security/verify-reset' && req.method === 'POST') {
      await requireSession(req);
      const stored = await readSetting('reset_password_hash') || process.env.RESET_PASSWORD_HASH;
      if (!stored || !passwordMatches(req.body?.password || '', stored)) throw fail('رمز بازنشانی اشتباه است یا هنوز توسط مدیر تنظیم نشده است.', 401);
      return json(res, 200, { ok: true });
    }

    if (path === '/admin/passwords' && req.method === 'POST') {
      await requireSession(req, true);
      const config = req.body || {};
      for (const key of ['admin', 'demo', 'reset']) {
        if (config[key] === undefined || config[key] === '') continue;
        if (typeof config[key] !== 'string' || config[key].length < 8 || config[key].length > 256) throw fail('هر رمز جدید باید حداقل ۸ نویسه داشته باشد.');
        await writeSetting(`${key}_password_hash`, hashPassword(config[key]));
      }
      return json(res, 200, { ok: true });
    }

    return json(res, 404, { error: 'مسیر API پیدا نشد.' });
  } catch (error) {
    const status = Number(error.status) || 500;
    if (status >= 500) console.error('API error:', error.message);
    return json(res, status, { error: status >= 500 ? 'خطای داخلی سرور یا پایگاه داده رخ داد.' : error.message });
  }
}
