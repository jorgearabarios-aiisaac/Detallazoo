const viewer = document.getElementById('viewer');
const estado = document.getElementById('estado');

function mostrarError(mensaje) {
  viewer.dataset.state = 'error';
  estado.textContent = mensaje;
}

function mostrarCarta(html) {
  const frame = document.createElement('iframe');
  frame.id = 'carta';
  frame.title = 'Carta para ti';
  frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-popups');
  frame.allow = 'autoplay';
  const activarVista = `<script>
    (() => {
      const iniciar = () => {
        const probar = document.getElementById('try');
        if (!probar) return;
        probar.click();
        [...document.querySelectorAll('button')].find(
          boton => boton.textContent.trim() === 'Seguir editando'
        )?.remove();
      };
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', iniciar, { once: true });
      } else {
        iniciar();
      }
    })();
  <\/script>`;
  frame.srcdoc = /<\/body\s*>/i.test(html)
    ? html.replace(/<\/body\s*>/i, `${activarVista}</body>`)
    : `${html}${activarVista}`;
  viewer.replaceChildren(frame);
}

async function cargar() {
  const id = new URLSearchParams(location.search).get('id');
  if (!id) {
    if (location.hash.startsWith('#carta=')) {
      try {
        const respaldo = JSON.parse(decodeURIComponent(location.hash.slice(7)));
        if (typeof respaldo.html === 'string' && respaldo.html.trim()) {
          mostrarCarta(respaldo.html);
          return;
        }
      } catch {
        // Continue to the standard not-found state for malformed backup links.
      }
    }
    mostrarError('Carta no encontrada');
    return;
  }

  try {
    const response = await fetch(`/api/regalo?id=${encodeURIComponent(id)}`, {
      cache: 'no-store'
    });
    if (response.status === 404) {
      mostrarError('Carta no encontrada');
      return;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const regalo = await response.json();
    if (typeof regalo.html !== 'string' || !regalo.html.trim()) {
      mostrarError('Carta no encontrada');
      return;
    }
    mostrarCarta(regalo.html);
  } catch {
    mostrarError('No se pudo cargar la carta. Comprueba tu conexión e inténtalo de nuevo.');
  }
}

cargar();
