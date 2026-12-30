// Servidor de enlaces y opiniones de Detallazo (Cloudflare Workers + Assets + KV REGALOS)
const publico = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))]
  .slice(0, 16).map(b => b.toString(16).padStart(2, '0')).join('');
const vacio = status => new Response(null, { status });

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    const ip = req.headers.get('cf-connecting-ip') || 'local';
    // Cada intento sospechoso queda anotado en Observability
    const bloquear = (status, motivo) => {
      console.warn(`BLOQUEADO: ${motivo} | ip ${ip} | país ${req.cf?.country || '?'} | ${req.method}`);
      return vacio(status);
    };

    // Buzón de opiniones -> reenvía a Google Apps Script (Gmail) sin exponer la URL en el cliente
    if (u.pathname === '/api/opinion') {
      if (req.method !== 'POST') return bloquear(405, 'método no permitido');
      if (env.FRENO_CREAR && !(await env.FRENO_CREAR.limit({ key: ip })).success) {
        return bloquear(429, 'demasiadas peticiones');
      }
      if (req.headers.get('origin') !== u.origin) return bloquear(403, 'envío desde otro sitio');
      if (!env.OPINION_WEBHOOK) return vacio(500);

      const raw = await req.text();
      if (!raw || raw.length > 8000) return bloquear(400, 'opinión inválida');

      let d;
      try { d = JSON.parse(raw); } catch { return bloquear(400, 'json inválido'); }

      const payload = {
        tipo: String(d.tipo || 'Sugerencia').slice(0, 60),
        mensaje: String(d.mensaje || '').trim().slice(0, 2000),
        contacto: String(d.contacto || '').trim().slice(0, 120),
        dispositivo: String(d.dispositivo || req.headers.get('user-agent') || '').slice(0, 180)
      };
      if (!payload.mensaje) return bloquear(400, 'mensaje vacío');

      const r = await fetch(env.OPINION_WEBHOOK, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
      return r.ok ? vacio(204) : vacio(502);
    }

    if (req.method === 'GET' && (u.pathname === '/sitemap.xml' || u.pathname === '/robots.txt')) {
      const asset = await env.ASSETS.fetch(req);
      const headers = new Headers(asset.headers);
      headers.set('content-type', u.pathname === '/sitemap.xml'
        ? 'application/xml; charset=utf-8'
        : 'text/plain; charset=utf-8');
      return new Response(asset.body, { status: asset.status, headers });
    }

    if (u.pathname !== '/api/regalo') return env.ASSETS.fetch(new Request(new URL('/', u), req));

    const kv = env.REGALOS, q = u.searchParams, id = q.get('id') || '';
    if (!kv) return vacio(500);
    if (req.method !== 'GET' && req.method !== 'POST') return bloquear(405, 'método no permitido');
    const freno = req.method === 'POST' ? env.FRENO_CREAR : env.FRENO_VER;
    if (freno && !(await freno.limit({ key: ip })).success) return bloquear(429, 'demasiadas peticiones');
    if (!/^[0-9a-f-]{32,36}$/.test(id)) return bloquear(400, 'código inválido');

    if (req.method === 'POST') {
      if (req.headers.get('origin') !== u.origin) return bloquear(403, 'envío desde otro sitio');
      if (Number(req.headers.get('content-length')) > 4e6) return bloquear(413, 'archivo demasiado grande');
      // El enlace usa una huella del id de subida: quien lo recibe no puede sobrescribir el regalo
      const clave = await publico(id), total = Number(q.get('total'));
      if (total) {
        if (![1, 2, 3, 4, 5].includes(total)) return bloquear(400, 'total inválido');
        await kv.put(clave, String(total));
        return Response.json({ r: clave });
      }
      const n = Number(q.get('n')), parte = await req.arrayBuffer();
      if (![0, 1, 2, 3, 4].includes(n) || parte.byteLength > 4e6) return bloquear(400, 'parte inválida');
      await kv.put(clave + ':' + n, parte);
      return vacio(204);
    }

    const total = Number(await kv.get(id));
    if (!total) return vacio(404);
    const partes = [];
    for (let i = 0; i < total; i++) {
      const p = await kv.get(id + ':' + i, 'arrayBuffer');
      if (!p) return vacio(404);
      partes.push(p);
    }
    return new Response(new Blob(partes), { headers: { 'content-type': 'application/json' } });
  }
};
