const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type'
};

const json = (body, status = 200) => Response.json(body, {
  status,
  headers: { 'Cache-Control': 'no-store', ...CORS }
});

const privateJson = (body, status = 200, extraHeaders = {}) => Response.json(body, {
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

    if (url.pathname === '/api/sugerencias') {
      if (request.method !== 'POST') {
        return privateJson({ error: 'Método no permitido' }, 405, { Allow: 'POST' });
      }
      if (request.headers.get('origin') !== url.origin) {
        return privateJson({ error: 'Origen no permitido' }, 403);
      }
      if (env.FRENO_CREAR && !(await env.FRENO_CREAR.limit({ key: ip })).success) {
        return privateJson({ error: 'Demasiadas peticiones' }, 429);
      }
      if (!env.WEB3FORMS_ACCESS_KEY) {
        return privateJson({ error: 'Servicio de sugerencias no configurado' }, 503);
      }

      const contentLength = Number(request.headers.get('content-length') || 0);
      if (contentLength > 8192) {
        return privateJson({ error: 'Solicitud demasiado grande' }, 413);
      }
      let payload;
      try {
        const raw = await request.text();
        if (new TextEncoder().encode(raw).byteLength > 8192) {
          return privateJson({ error: 'Solicitud demasiado grande' }, 413);
        }
        payload = JSON.parse(raw);
      } catch {
        return privateJson({ error: 'Solicitud inválida' }, 400);
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return privateJson({ error: 'Solicitud inválida' }, 400);
      }

      const contacto = typeof payload.contacto === 'string' ? payload.contacto.trim() : '';
      const mensaje = typeof payload.mensaje === 'string' ? payload.mensaje.trim() : '';
      const tipo = payload.tipo;
      const dispositivo = typeof payload.dispositivo === 'string' ? payload.dispositivo : '';
      const botcheck = typeof payload.botcheck === 'string' ? payload.botcheck.trim() : '';
      const tiposPermitidos = ['Sugerencia', 'Error que arreglar', 'Algo que me gustó'];
      if (botcheck || !mensaje || mensaje.length > 2000 ||
        contacto.length > 120 || dispositivo.length > 500 ||
        !tiposPermitidos.includes(tipo)) {
        return privateJson({ error: 'Datos inválidos' }, 400);
      }

      let upstream;
      let result;
      try {
        upstream = await fetch('https://api.web3forms.com/submit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            access_key: env.WEB3FORMS_ACCESS_KEY,
            subject: 'Nueva sugerencia - Detallazoo',
            from_name: contacto || 'Anónimo',
            message: `${mensaje}\n\nTipo: ${tipo}\nContacto: ${contacto || 'No proporcionado'}\nDispositivo: ${dispositivo}`
          })
        });
        result = await upstream.json();
      } catch {
        return privateJson({ error: 'No se pudo enviar la sugerencia' }, 502);
      }
      if (!upstream.ok || result?.success !== true) {
        return privateJson({ error: 'No se pudo enviar la sugerencia' }, 502);
      }
      return privateJson({ success: true });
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
