// Script del panel (se inserta en su <script>): confirmación de borrado sobre un <dialog> nativo.
// Vive aparte para poder probarlo sin navegador.
export const DELETE_DIALOG_JS = `
    function setupDeleteDialog({ dialog, opener, cancelBtn, okBtn, onOpen, remove, onDeleted, toast }) {
      let busy = false;
      function setBusy(value) {
        busy = value;
        okBtn.disabled = value;
        cancelBtn.disabled = value;
        okBtn.textContent = value ? 'Eliminando…' : 'Eliminar';
      }
      function failureReason(status, data) {
        if (status === 401 || status === 403) return 'la sesión venció o no hay permiso';
        if (status === 404) return 'la imagen ya no existe';
        return data.error || 'el servidor respondió ' + status;
      }
      opener.addEventListener('click', () => {
        if (busy) return;
        onOpen();
        dialog.showModal();
        cancelBtn.focus();
      });
      cancelBtn.addEventListener('click', () => dialog.close());
      // El contenido ocupa todo el cuadro: un clic cuyo destino es el propio dialog cayó afuera.
      dialog.addEventListener('click', (e) => { if (e.target === dialog && !busy) dialog.close(); });
      dialog.addEventListener('cancel', (e) => { if (busy) e.preventDefault(); });
      dialog.addEventListener('close', () => opener.focus());
      okBtn.addEventListener('click', async () => {
        if (busy) return;
        setBusy(true);
        let error = '';
        try {
          const res = await remove();
          if (!res.ok) error = failureReason(res.status, await res.json().catch(() => ({})));
        } catch (e) {
          error = 'sin conexión con el servidor';
        }
        setBusy(false);
        // Se cierra antes del aviso: el dialog modal taparía el toast.
        dialog.close();
        if (error) {
          toast('No se pudo eliminar la imagen: ' + error + '.', 'error');
        } else {
          toast('Imagen eliminada correctamente', 'success');
          onDeleted();
        }
      });
    }
`;
