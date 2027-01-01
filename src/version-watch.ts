// Script del panel (se inserta en su <script>): avisa si /version.json informa otro sha.
// Vive aparte para poder probarlo sin navegador.
export const VERSION_WATCH_JS = `
    function watchVersion({ sha, onNew, fetchFn = fetch, doc = document, win = window, now = Date.now, minMs = 60000 }) {
      if (!sha || sha === 'dev') return null;
      let last = -Infinity;
      let found = false;
      async function check() {
        if (found || now() - last < minMs) return;
        last = now();
        try {
          const res = await fetchFn('/version.json', { cache: 'no-store' });
          if (!res.ok) return;
          const data = await res.json();
          if (data.sha && data.sha !== 'dev' && data.sha !== sha) {
            found = true;
            onNew();
          }
        } catch (e) {
          // Sin red o despliegue en curso: no hay nada que avisar, se reintenta al recuperar el foco.
          return;
        }
      }
      win.addEventListener('focus', check);
      doc.addEventListener('visibilitychange', () => { if (doc.visibilityState === 'visible') check(); });
      check();
      return check;
    }
`;
