const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type'
};

const json = (body, status = 200) => Response.json(body, {
  status,
  headers: { 'Cache-Control': 'no-store', ...CORS }
});

const accountJson = (body, status = 200, extraHeaders = {}) => Response.json(body, {
  status,
  headers: { 'Cache-Control': 'no-store', ...extraHeaders }
});

const noStore = response => {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-store');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
};

const enc = new TextEncoder();
const bytesToHex = bytes => [...new Uint8Array(bytes)]
  .map(byte => byte.toString(16).padStart(2, '0')).join('');
const kvKey = async id => bytesToHex(
  await crypto.subtle.digest('SHA-256', enc.encode(id))
);
const hexToBytes = hex => Uint8Array.from(
  hex.match(/.{2}/g) || [],
  byte => Number.parseInt(byte, 16)
);
const constantTimeEqual = (left, right) => {
  let difference = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length, 64); i++) {
    difference |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
  }
  return difference === 0;
};
const derivePasswordHash = async (password, salt) => {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits({
    name: 'PBKDF2',
    salt,
    iterations: 100000,
    hash: 'SHA-256'
  }, key, 256);
  return bytesToHex(bits);
};
const sessionUsername = async (request, env) => {
  const match = request.headers.get('cookie')?.match(/(?:^|;\s*)dz_sesion=([0-9a-f]{64})(?:;|$)/i);
  if (!match || !env.REGALOS) return null;
  return env.REGALOS.get(`sess:${await kvKey(match[1])}`);
};
const issueSession = async (env, username) => {
  const token = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  await env.REGALOS.put(`sess:${await kvKey(token)}`, username, {
    expirationTtl: SESSION_MAX_AGE
  });
  return `${SESSION_COOKIE}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_AGE}`;
};
const parseJson = async request => {
  try {
    const contentLength = Number(request.headers.get('content-length') || 0);
    if (contentLength > 8192) return null;
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > 8192) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
};
const readCardIndex = async (env, username) => {
  const value = await env.REGALOS.get(`cartas:${username}`);
  if (!value) return [];
  const ids = JSON.parse(value);
  return Array.isArray(ids) ? ids : [];
};
const SESSION_COOKIE = 'dz_sesion';
const SESSION_MAX_AGE = 604800;
const DUMMY_SALT = new Uint8Array(16);
const DUMMY_PASSWORD_HASH = '0'.repeat(64);

const validId = id => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);
const MAX_GIFT_BYTES = 25 * 1024 * 1024; // Límite real de un valor en Workers KV

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const ip = request.headers.get('cf-connecting-ip') || 'local';

    if (url.pathname === '/googledb1c4158e35268fc.html') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
      }
      return new Response(request.method === 'HEAD' ? null : 'google-site-verification: googledb1c4158e35268fc.html', {
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      });
    }

    if (url.pathname === '/carta' || url.pathname === '/carta.html') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return noStore(new Response(null, { status: 405 }));
      }
      // Pedir la URL limpia: ASSETS redirige /carta.html -> /carta (307) y perdía el ?id=
      const assetUrl = new URL('/carta', url);
      const page = await env.ASSETS.fetch(new Request(assetUrl, request));
      if (url.searchParams.has('id')) {
        const id = url.searchParams.get('id') || '';
        const existe = validId(id) && env.REGALOS && (await env.REGALOS.get(await kvKey(id))) !== null;
        if (!existe) return noStore(new Response(page.body, { status: 404, headers: page.headers }));
      }
      return noStore(page);
    }

    const accountRoutes = {
      '/api/cuenta/registro': ['POST'],
      '/api/cuenta/entrar': ['POST'],
      '/api/cuenta/salir': ['POST'],
      '/api/cuenta/yo': ['GET'],
      '/api/mis-cartas': ['GET', 'DELETE']
    };
    if (Object.hasOwn(accountRoutes, url.pathname)) {
      const methods = accountRoutes[url.pathname];
      if (request.method === 'POST' && env.FRENO_CREAR &&
        !(await env.FRENO_CREAR.limit({ key: ip })).success) {
        return accountJson({ error: 'Demasiadas peticiones' }, 429);
      }
      if ((request.method === 'POST' || request.method === 'DELETE') &&
        request.headers.get('origin') !== url.origin) {
        return accountJson({ error: 'Origen no permitido' }, 403);
      }
      if (!methods.includes(request.method)) {
        return accountJson({ error: 'Método no permitido' }, 405, {
          Allow: methods.join(', ')
        });
      }
      if (!env.REGALOS) {
        return accountJson({ error: 'KV REGALOS no está configurado' }, 500);
      }

      if (url.pathname === '/api/cuenta/registro') {
        const payload = await parseJson(request);
        const username = typeof payload?.usuario === 'string' ? payload.usuario : '';
        const password = typeof payload?.contrasena === 'string' ? payload.contrasena : '';
        const usernameKey = username.toLowerCase();
        const passwordLength = Array.from(password).length;
        if (!/^[a-zA-Z0-9_-]{3,20}$/.test(username) ||
          passwordLength < 8 || passwordLength > 72 ||
          !/\p{Lu}/u.test(password) || !/\p{Ll}/u.test(password) ||
          password.toLowerCase().includes(usernameKey)) {
          return accountJson({ error: 'Usuario o contraseña inválidos' }, 400);
        }
        if (await env.REGALOS.get(`user:${usernameKey}`) !== null) {
          return accountJson({ error: 'El usuario ya existe' }, 409);
        }
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const passwordHash = await derivePasswordHash(password, salt);
        await env.REGALOS.put(`user:${usernameKey}`, JSON.stringify({
          usuario: username,
          sal: bytesToHex(salt),
          hash: passwordHash
        }));
        const cookie = await issueSession(env, usernameKey);
        return accountJson({ usuario: username }, 201, { 'Set-Cookie': cookie });
      }

      if (url.pathname === '/api/cuenta/entrar') {
        const payload = await parseJson(request);
        const username = typeof payload?.usuario === 'string' ? payload.usuario : '';
        const password = typeof payload?.contrasena === 'string' ? payload.contrasena : '';
        if (!/^[a-zA-Z0-9_-]{3,20}$/.test(username) ||
          Array.from(password).length < 8 || Array.from(password).length > 72) {
          return accountJson({ error: 'Usuario o contraseña incorrectos' }, 401);
        }
        const usernameKey = username.toLowerCase();
        const failureKey = `fallos:${usernameKey}`;
        const failureCount = Number(await env.REGALOS.get(failureKey) || 0);
        if (failureCount >= 10) {
          return accountJson({ error: 'Demasiados intentos. Inténtalo más tarde.' }, 429);
        }
        const storedUser = await env.REGALOS.get(`user:${usernameKey}`);
        const user = storedUser ? JSON.parse(storedUser) : null;
        const salt = user ? hexToBytes(user.sal) : DUMMY_SALT;
        const passwordHash = await derivePasswordHash(password, salt);
        if (!user || !constantTimeEqual(passwordHash, user.hash)) {
          const nextFailureCount = failureCount + 1;
          await env.REGALOS.put(failureKey, String(nextFailureCount), { expirationTtl: 900 });
          return accountJson(
            { error: nextFailureCount >= 10
              ? 'Demasiados intentos. Inténtalo más tarde.'
              : 'Usuario o contraseña incorrectos' },
            nextFailureCount >= 10 ? 429 : 401
          );
        }
        await env.REGALOS.delete(failureKey);
        const cookie = await issueSession(env, usernameKey);
        return accountJson({ usuario: user.usuario }, 200, {
          'Set-Cookie': cookie
        });
      }

      if (url.pathname === '/api/cuenta/salir') {
        const match = request.headers.get('cookie')?.match(/(?:^|;\s*)dz_sesion=([0-9a-f]{64})(?:;|$)/i);
        if (match) await env.REGALOS.delete(`sess:${await kvKey(match[1])}`);
        return accountJson({ ok: true }, 200, {
          'Set-Cookie': `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`
        });
      }

      const username = await sessionUsername(request, env);
      if (url.pathname === '/api/cuenta/yo') {
        if (!username) return accountJson({ error: 'No autenticado' }, 401);
        const user = await env.REGALOS.get(`user:${username}`);
        return user
          ? accountJson({ usuario: JSON.parse(user).usuario })
          : accountJson({ error: 'No autenticado' }, 401);
      }
      if (!username) return accountJson({ error: 'No autenticado' }, 401);

      if (request.method === 'GET') {
        return accountJson({ cartas: await readCardIndex(env, username) });
      }
      const id = url.searchParams.get('id') || '';
      if (!validId(id)) {
        return accountJson({ error: 'Carta no encontrada' }, 404);
      }
      const cardKey = await kvKey(id);
      const owner = await env.REGALOS.get(`owner:${cardKey}`);
      if (owner !== username || await env.REGALOS.get(cardKey) === null) {
        return accountJson({ error: 'Carta no encontrada' }, 404);
      }
      await env.REGALOS.delete(cardKey);
      await env.REGALOS.delete(`owner:${cardKey}`);
      const ids = await readCardIndex(env, username);
      await env.REGALOS.put(`cartas:${username}`, JSON.stringify(ids.filter(cardId => cardId !== id)));
      return accountJson({ ok: true });
    }

    if (url.pathname === '/api/regalo') {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: { ...CORS, 'Cache-Control': 'no-store' } });
      }
      if (request.method !== 'POST' && request.method !== 'GET') {
        return json({ error: 'Método no permitido' }, 405);
      }
      const limiter = request.method === 'POST' ? env.FRENO_CREAR : env.FRENO_VER;
      if (limiter && !(await limiter.limit({ key: ip })).success) {
        return json({ error: 'Demasiadas peticiones' }, 429);
      }

      if (request.method === 'POST') {
        // Acepta el sitio y también origen "null" (vista previa sandbox o archivo local)
        const origen = request.headers.get('origin');
        if (origen !== url.origin && origen !== 'null') {
          return json({ error: 'Origen no permitido' }, 403);
        }
        const contentLength = Number(request.headers.get('content-length') || 0);
        if (contentLength > MAX_GIFT_BYTES) return json({ error: 'Regalo demasiado grande' }, 413);

        const raw = await request.text();
        if (new TextEncoder().encode(raw).byteLength > MAX_GIFT_BYTES) {
          return json({ error: 'Regalo demasiado grande' }, 413);
        }

        let payload;
        try {
          payload = JSON.parse(raw);
        } catch {
          return json({ error: 'JSON inválido' }, 400);
        }
        if (!payload || typeof payload.html !== 'string' || !payload.html.trim()) {
          return json({ error: 'Carta inválida' }, 400);
        }
        if (!env.REGALOS) return json({ error: 'KV REGALOS no está configurado' }, 500);

        const id = crypto.randomUUID();
        await env.REGALOS.put(await kvKey(id), payload.html);
        const username = await sessionUsername(request, env);
        if (username) {
          await env.REGALOS.put(`owner:${await kvKey(id)}`, username);
          const ids = await readCardIndex(env, username);
          await env.REGALOS.put(`cartas:${username}`, JSON.stringify([...ids, id].slice(-200)));
        }
        return json({ url: `${url.origin}/carta?id=${encodeURIComponent(id)}` }, 201);
      }

      if (request.method === 'GET') {
        const id = url.searchParams.get('id') || '';
        if (!validId(id)) return json({ error: 'Carta no encontrada' }, 404);
        if (!env.REGALOS) return json({ error: 'KV REGALOS no está configurado' }, 500);

        const html = await env.REGALOS.get(await kvKey(id));
        return html === null
          ? json({ error: 'Carta no encontrada' }, 404)
          : json({ html });
      }
    }

    if (url.pathname === '/api/opinion') {
      if (request.method !== 'POST') return json({ error: 'Método no permitido' }, 405);
      if (request.headers.get('origin') !== url.origin) return json({ error: 'Origen no permitido' }, 403);
      const limiter = env.FRENO_CREAR;
      const ip = request.headers.get('cf-connecting-ip') || 'local';
      if (limiter && !(await limiter.limit({ key: ip })).success) {
        return json({ error: 'Demasiadas peticiones' }, 429);
      }
      const raw = await request.text();
      if (new TextEncoder().encode(raw).byteLength > 10 * 1024) return json({ error: 'Mensaje demasiado grande' }, 413);
      let datos;
      try { datos = JSON.parse(raw); } catch { return json({ error: 'JSON inválido' }, 400); }
      if (!datos || typeof datos !== 'object') return json({ error: 'Datos inválidos' }, 400);
      // Solo se reenvían los campos del formulario de opiniones, con longitud limitada
      const campo = v => (typeof v === 'string' ? v.slice(0, 2000) : '');
      const mensaje = campo(datos.message).trim();
      if (!mensaje) return json({ error: 'Escribe un mensaje' }, 400);
      if (!env.WEB3FORMS_KEY) return json({ error: 'Servicio no disponible' }, 500);
      try {
        const r = await fetch('https://api.web3forms.com/submit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            access_key: env.WEB3FORMS_KEY,
            subject: 'Nueva sugerencia - Detallazoo',
            from_name: campo(datos.from_name) || 'Anónimo',
            message: mensaje
          })
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok || data.success === false) return json({ error: 'No se pudo enviar' }, 502);
        return json({ ok: true });
      } catch {
        return json({ error: 'No se pudo enviar' }, 502);
      }
    }

    if (request.method === 'GET' && (url.pathname === '/sitemap.xml' || url.pathname === '/robots.txt')) {
      const asset = await env.ASSETS.fetch(request);
      const headers = new Headers(asset.headers);
      headers.set('content-type', url.pathname === '/sitemap.xml'
        ? 'application/xml; charset=utf-8'
        : 'text/plain; charset=utf-8');
      return new Response(asset.body, { status: asset.status, headers });
    }

    return env.ASSETS.fetch(request);
  }
};
