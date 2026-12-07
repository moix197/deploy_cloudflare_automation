// Demos are sales previews, not the client's real site: keep them out of search engines.
// frame-ancestors only (a full CSP could break the shared library.js, fonts and 3D assets).
// Ours that may frame a demo: the demo itself, web-express.com.ar and the dashboard.
const DEMO_HEADERS = {
  'X-Robots-Tag': 'noindex, nofollow',
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};
export const FRAME_ANCESTORS = "frame-ancestors 'self' https://web-express.com.ar https://web-express-tracker.pages.dev";

/** Adds the demo security headers in place; an upstream CSP is kept (appended, so both apply). */
export function addDemoSecurityHeaders(headers) {
  for (const [name, value] of Object.entries(DEMO_HEADERS)) headers.set(name, value);
  headers.append('Content-Security-Policy', FRAME_ANCESTORS);
  return headers;
}
