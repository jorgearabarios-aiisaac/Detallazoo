// Escribe tu número de Yappy entre las comillas. Si queda vacío, el anuncio no aparece.
const YAPPY = '';

function donar() {
  if (!YAPPY) return;
  let c = document.getElementById('donar');
  if (!c) {
    c = document.createElement('aside');
    c.id = 'donar';
    c.style.cssText = 'position:fixed;left:12px;right:12px;bottom:90px;max-width:340px;margin:auto;z-index:1000;background:#fff;color:#1c1c1e;border-radius:18px;padding:14px 48px 14px 16px;box-shadow:0 8px 30px #0004;font:15px/1.45 system-ui,sans-serif;text-align:left';
    c.innerHTML = '<b>¿Te gusta Detallazo?</b><br>Si quieres, apoya para que siga creciendo. Yappy: <b></b><button aria-label="Cerrar" style="position:absolute;top:8px;right:8px;width:32px;height:32px;border:0;border-radius:50%;background:#eee;color:#1c1c1e;font-size:18px;cursor:pointer">×</button>';
    c.querySelectorAll('b')[1].textContent = YAPPY;
    c.querySelector('button').onclick = () => { c.hidden = true; };
    document.body.append(c);
  }
  c.hidden = false;
}
// Al abrir el sitio, pero nunca encima de un regalo que alguien está recibiendo
if (!new URLSearchParams(location.search).get('r') && !location.hash.startsWith('#carta=')) donar();
