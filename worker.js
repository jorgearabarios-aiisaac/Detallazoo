// Servidor de enlaces de Detallazo (Cloudflare Pages + KV, variable REGALOS)
const publico = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))]
  .slice(0, 16).map(b => b.toString(16).padStart(2, '0')).join('');
const vacio = status => new Response(null, { status });

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname !== '/api/regalo') return env.ASSETS.fetch(new Request(new URL('/', u), req));
    const kv = env.REGALOS, q = u.searchParams, id = q.get('id') || '';
    if (!kv) return vacio(500);
    const ip = req.headers.get('cf-connecting-ip') || 'local';
    // Cada intento sospechoso queda anotado en Observability
    const bloquear = (status, motivo) => {
      console.warn(`BLOQUEADO: ${motivo} | ip ${ip} | país ${req.cf?.country || '?'} | ${req.method}`);
      return vacio(status);
    };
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
