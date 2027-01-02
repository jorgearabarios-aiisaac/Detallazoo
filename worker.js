const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type'
};

const json = (body, status = 200) => Response.json(body, {
  status,
  headers: { 'Cache-Control': 'no-store', ...CORS }
});

// Respuestas de cuenta: sin CORS y con cookies propias del sitio
const cuenta = (body, status = 200, extra = {}) => Response.json(body, {
  status,
  headers: { 'Cache-Control': 'no-store', ...extra }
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
const hex = buf => [...new Uint8Array(buf)].map(byte => byte.toString(16).padStart(2, '0')).join('');
const kvKey = async id => hex(await crypto.subtle.digest('SHA-256', enc.encode(id)));
const b64 = bytes => btoa(String.fromCharCode(...bytes));
const b64url = bytes => b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unB64 = text => Uint8Array.from(atob(text), char => char.charCodeAt(0));

const validId = id => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);
const MAX_GIFT_BYTES = 25 * 1024 * 1024; // Límite real de un valor en Workers KV
const MAX_CUENTA_BYTES = 4096;
const ITERACIONES = 100000;
const SESION_S = 7 * 24 * 3600;
const USUARIO_RE = /^[A-Za-z0-9_-]{3,20}$/;
const MAX_CARTAS = 200;
const MAX_FALLOS = 10;

const mismoOrigen = (request, url) => request.headers.get('origin') === url.origin;

async function derivar(clave, salt) {
  const base = await crypto.subtle.importKey('raw', enc.encode(clave), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: ITERACIONES, hash: 'SHA-256' }, base, 256);
  return new Uint8Array(bits);
}

function iguales(a, b) {
  if (a.length !== b.length) return false;
  let diferencia = 0;
  for (let i = 0; i < a.length; i++) diferencia |= a[i] ^ b[i];
  return diferencia === 0;
}

function errorClave(clave, usuario) {
  if (clave.length < 8 || clave.length > 72) return 'La contraseña debe tener entre 8 y 72 caracteres.';
  if (!/[a-z]/.test(clave)) return 'La contraseña necesita al menos una minúscula.';
  if (!/[A-Z]/.test(clave)) return 'La contraseña necesita al menos una mayúscula.';
  if (clave.toLowerCase().includes(usuario.toLowerCase())) return 'La contraseña no puede contener tu usuario.';
  return null;
}

async function leerJson(request) {
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > MAX_CUENTA_BYTES) return null;
  try {
    const datos = JSON.parse(raw);
    return datos && typeof datos === 'object' ? datos : null;
  } catch {
    return null;
  }
}

function cookieDe(request, nombre) {
  const coincidencia = (request.headers.get('cookie') || '').match(new RegExp('(?:^|;\\s*)' + nombre + '=([A-Za-z0-9_-]+)'));
  return coincidencia ? coincidencia[1] : '';
}

const cookieSesion = (token, maxAge) =>
  `dz_sesion=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAge}`;

async function crearSesion(env, usuario) {
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  await env.REGALOS.put(await kvKey('sess:' + token), JSON.stringify({ usuario, exp: Date.now() + SESION_S * 1000 }), { expirationTtl: SESION_S });
  return token;
}

async function usuarioActual(request, env) {
  const token = cookieDe(request, 'dz_sesion');
  if (!token) return null;
  const raw = await env.REGALOS.get(await kvKey('sess:' + token));
  if (!raw) return null;
  try {
    const sesion = JSON.parse(raw);
    return sesion.exp > Date.now() ? sesion.usuario : null;
  } catch {
    return null;
  }
}

async function leerIndice(env, usuario) {
  const raw = await env.REGALOS.get(await kvKey('cartas:' + usuario.toLowerCase()));
  return raw ? JSON.parse(raw) : [];
}

async function guardarIndice(env, usuario, lista) {
  await env.REGALOS.put(await kvKey('cartas:' + usuario.toLowerCase()), JSON.stringify(lista.slice(-MAX_CARTAS)));
}

async function registrar(request, env) {
  const datos = await leerJson(request);
  if (!datos) return cuenta({ error: 'Datos inválidos.' }, 400);
  const usuario = String(datos.usuario || '').trim();
  const clave = String(datos.clave || '');
  if (!USUARIO_RE.test(usuario)) {
    return cuenta({ error: 'El usuario debe tener de 3 a 20 caracteres: letras, números, guion o guion bajo.' }, 400);
  }
  const fallo = errorClave(clave, usuario);
  if (fallo) return cuenta({ error: fallo }, 400);

  const clave_usuario = await kvKey('user:' + usuario.toLowerCase());
  if (await env.REGALOS.get(clave_usuario)) return cuenta({ error: 'Ese usuario ya existe. Elige otro.' }, 409);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derivar(clave, salt);
  await env.REGALOS.put(clave_usuario, JSON.stringify({
    usuario, salt: b64(salt), hash: b64(hash), iter: ITERACIONES, creado: Date.now()
  }));
  const token = await crearSesion(env, usuario);
  return cuenta({ usuario }, 201, { 'Set-Cookie': cookieSesion(token, SESION_S) });
}

async function entrar(request, env) {
  const datos = await leerJson(request);
  if (!datos) return cuenta({ error: 'Datos inválidos.' }, 400);
  const usuario = String(datos.usuario || '').trim();
  const clave = String(datos.clave || '');
  const minusculas = usuario.toLowerCase();
  const claveFallos = await kvKey('fail:' + minusculas);
  const fallos = Number(await env.REGALOS.get(claveFallos) || 0);
  if (fallos >= MAX_FALLOS) {
    return cuenta({ error: 'Demasiados intentos. Espera 15 minutos e inténtalo de nuevo.' }, 429);
  }

  const raw = await env.REGALOS.get(await kvKey('user:' + minusculas));
  let ok = false;
  let nombre = usuario;
  if (raw) {
    const registro = JSON.parse(raw);
    nombre = registro.usuario;
    const hash = await derivar(clave, unB64(registro.salt));
    ok = iguales(hash, unB64(registro.hash));
  } else {
    // Mismo tiempo de respuesta aunque el usuario no exista
    await derivar(clave, new Uint8Array(16));
  }

  if (!ok) {
    await env.REGALOS.put(claveFallos, String(fallos + 1), { expirationTtl: 900 });
    return cuenta({ error: 'Usuario o contraseña incorrectos.' }, 401);
  }
  await env.REGALOS.delete(claveFallos);
  const token = await crearSesion(env, nombre);
  return cuenta({ usuario: nombre }, 200, { 'Set-Cookie': cookieSesion(token, SESION_S) });
}

async function salir(request, env) {
  const token = cookieDe(request, 'dz_sesion');
  if (token) await env.REGALOS.delete(await kvKey('sess:' + token));
  return cuenta({ ok: true }, 200, { 'Set-Cookie': cookieSesion('', 0) });
}

async function manejarCuenta(request, env, url) {
  const ruta = url.pathname;
  const ip = request.headers.get('cf-connecting-ip') || 'local';

  if (ruta === '/api/cuenta/yo' && request.method === 'GET') {
    const usuario = await usuarioActual(request, env);
    return usuario ? cuenta({ usuario }) : cuenta({ error: 'No has iniciado sesión.' }, 401);
  }

  if (ruta === '/api/mis-cartas' && request.method === 'GET') {
    const usuario = await usuarioActual(request, env);
    if (!usuario) return cuenta({ error: 'Inicia sesión para ver tus cartas.' }, 401);
    const lista = await leerIndice(env, usuario);
    return cuenta({ cartas: lista.map(c => ({ id: c.id, creada: c.creada })) });
  }

  if (ruta === '/api/mis-cartas' && request.method === 'DELETE') {
    if (!mismoOrigen(request, url)) return cuenta({ error: 'Origen no permitido.' }, 403);
    const usuario = await usuarioActual(request, env);
    if (!usuario) return cuenta({ error: 'Inicia sesión para eliminar cartas.' }, 401);
    const id = url.searchParams.get('id') || '';
    if (!validId(id)) return cuenta({ error: 'Carta no encontrada.' }, 404);
    // Solo el dueño puede borrar; a otros se responde igual que si no existiera
    const dueno = await env.REGALOS.get(await kvKey('owner:' + id));
    if (dueno !== usuario) return cuenta({ error: 'Carta no encontrada.' }, 404);
    await env.REGALOS.delete(await kvKey(id));
    await env.REGALOS.delete(await kvKey('owner:' + id));
    await guardarIndice(env, usuario, (await leerIndice(env, usuario)).filter(c => c.id !== id));
    return cuenta({ ok: true });
  }

  if (request.method !== 'POST') return cuenta({ error: 'Método no permitido.' }, 405);
  if (!mismoOrigen(request, url)) return cuenta({ error: 'Origen no permitido.' }, 403);
  if (env.FRENO_CREAR && !(await env.FRENO_CREAR.limit({ key: ip })).success) {
    return cuenta({ error: 'Demasiadas peticiones. Espera un minuto.' }, 429);
  }
  if (ruta === '/api/cuenta/registro') return registrar(request, env);
  if (ruta === '/api/cuenta/entrar') return entrar(request, env);
  if (ruta === '/api/cuenta/salir') return salir(request, env);
  return cuenta({ error: 'No encontrado.' }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const ip = request.headers.get('cf-connecting-ip') || 'local';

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

    if (url.pathname.startsWith('/api/cuenta/') || url.pathname === '/api/mis-cartas') {
      if (!env.REGALOS) return cuenta({ error: 'Almacenamiento no configurado.' }, 500);
      return manejarCuenta(request, env, url);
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

        // Si quien crea la carta tiene sesión, la carta queda asociada a su cuenta
        const dueno = await usuarioActual(request, env);
        if (dueno) {
          await env.REGALOS.put(await kvKey('owner:' + id), dueno);
          const lista = await leerIndice(env, dueno);
          lista.push({ id, creada: Date.now() });
          await guardarIndice(env, dueno, lista);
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
