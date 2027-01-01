// CSP por defecto: la respuesta no ejecuta ni carga nada. Las páginas HTML la reemplazan en su ruta.
export const LOCKED_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

// Sin Cross-Origin-Resource-Policy a propósito: otros sitios embeben las imágenes.
export const SECURITY_HEADERS = {
  "Content-Security-Policy": LOCKED_CSP,
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
};

// Imagen abierta directa en el navegador: su visor centra y ajusta con estilos en línea.
export const IMAGE_CSP = `${LOCKED_CSP}; style-src 'unsafe-inline'`;

// El panel: estilos y script propios por nonce, fuentes de Google e imágenes del mismo origen.
export const dashboardCsp = (nonce: string) =>
  [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}' https://fonts.googleapis.com`,
    "style-src-attr 'unsafe-inline'",
    "font-src https://fonts.gstatic.com",
    "img-src 'self'",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
