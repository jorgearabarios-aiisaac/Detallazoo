const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type'
};

const json = (body, status = 200) => Response.json(body, {
  status,
  headers: { 'Cache-Control': 'no-store', ...CORS }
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

const kvKey = async id => [...new Uint8Array(
  await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id))
)].map(byte => byte.toString(16).padStart(2, '0')).join('');

const validId = id => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);
// Límite real de un valor en Workers KV (25 MiB)
const MAX_GIFT_BYTES = 25 * 1024 * 1024;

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
