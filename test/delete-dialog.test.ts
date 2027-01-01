import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DELETE_DIALOG_JS } from "../src/delete-dialog.ts";

type Handler = (event: unknown) => unknown;

function element() {
  const handlers = new Map<string, Handler>();
  return {
    disabled: false,
    textContent: "",
    focused: 0,
    addEventListener: (type: string, fn: Handler) => void handlers.set(type, fn),
    focus() { this.focused++; },
    fire: (type: string, event: unknown = {}) => handlers.get(type)?.(event),
  };
}

function harness(remove: () => Promise<unknown>) {
  const opener = element();
  const cancelBtn = element();
  const okBtn = element();
  const base = element();
  const dialog = Object.assign(base, {
    open: false,
    showModal: () => void (dialog.open = true),
    close: () => { dialog.open = false; base.fire("close"); },
  });
  const log = { removed: 0, deleted: 0, toasts: [] as [string, string][] };
  new Function(`${DELETE_DIALOG_JS}; return setupDeleteDialog;`)()({
    dialog, opener, cancelBtn, okBtn,
    onOpen: () => {},
    remove: () => { log.removed++; return remove(); },
    onDeleted: () => log.deleted++,
    toast: (text: string, type: string) => log.toasts.push([text, type]),
  });
  return { dialog, opener, cancelBtn, okBtn, log };
}

const reply = (status: number, body: object = {}) => async () => ({
  ok: status < 300, status, json: async () => body,
});

describe("confirmación de borrado", () => {
  it("abre con el foco en Cancelar y cancelar no borra y devuelve el foco", () => {
    const h = harness(reply(200));
    h.opener.fire("click");
    assert.equal(h.dialog.open, true);
    assert.equal(h.cancelBtn.focused, 1);
    h.cancelBtn.fire("click");
    assert.equal(h.dialog.open, false);
    assert.equal(h.opener.focused, 1);
    assert.equal(h.log.removed, 0);
  });

  it("un clic afuera cancela y uno adentro no", () => {
    const h = harness(reply(200));
    h.opener.fire("click");
    h.dialog.fire("click", { target: h.okBtn });
    assert.equal(h.dialog.open, true);
    h.dialog.fire("click", { target: h.dialog });
    assert.equal(h.dialog.open, false);
    assert.equal(h.log.removed, 0);
  });

  it("mientras borra deshabilita, no se cierra ni repite el pedido", async () => {
    let finish!: (value: unknown) => void;
    const h = harness(() => new Promise((resolve) => (finish = resolve)));
    h.opener.fire("click");
    const pending = h.okBtn.fire("click") as Promise<void>;
    assert.equal(h.okBtn.disabled, true);
    assert.equal(h.cancelBtn.disabled, true);
    assert.equal(h.okBtn.textContent, "Eliminando…");
    let prevented = false;
    h.dialog.fire("cancel", { preventDefault: () => (prevented = true) });
    h.dialog.fire("click", { target: h.dialog });
    await h.okBtn.fire("click");
    assert.equal(prevented, true);
    assert.equal(h.dialog.open, true);
    assert.equal(h.log.removed, 1);
    finish({ ok: true });
    await pending;
    assert.equal(h.dialog.open, false);
    assert.equal(h.okBtn.disabled, false);
    assert.equal(h.log.deleted, 1);
    assert.deepEqual(h.log.toasts, [["Imagen eliminada correctamente", "success"]]);
  });

  const failures: [string, () => Promise<unknown>, string][] = [
    ["sesión vencida", reply(401), "la sesión venció o no hay permiso"],
    ["imagen inexistente", reply(404, { result: "not found" }), "la imagen ya no existe"],
    ["error del servidor", reply(500, { error: "disco lleno" }), "disco lleno"],
    ["sin red", async () => { throw new TypeError("fetch failed"); }, "sin conexión con el servidor"],
  ];
  for (const [name, remove, reason] of failures) {
    it(`informa el motivo: ${name}`, async () => {
      const h = harness(remove);
      h.opener.fire("click");
      await h.okBtn.fire("click");
      assert.deepEqual(h.log.toasts, [[`No se pudo eliminar la imagen: ${reason}.`, "error"]]);
      assert.equal(h.log.deleted, 0);
      assert.equal(h.okBtn.textContent, "Eliminar");
      assert.equal(h.opener.focused, 1);
    });
  }
});
