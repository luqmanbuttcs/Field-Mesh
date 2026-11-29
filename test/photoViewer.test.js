/**
 * Photo viewer and service-worker navigation guard tests.
 *
 * Guards the production regression where clicking a synced photo thumbnail
 * navigated the browser to the photo URL and the Workbox NavigationRoute —
 * which had no denylist — answered that navigation with the cached SPA shell,
 * so FieldMesh appeared to "reload the homepage" instead of showing the photo.
 *
 * The fix has two halves, both locked here:
 * 1. src/sw.js excludes /api/* from the SPA navigation fallback (denylist),
 *    while keeping the offline application-shell behavior for real pages.
 * 2. src/App.jsx replaces the navigating <a href={photo.url}> thumbnails with
 *    buttons that open an accessible in-app full-screen viewer for both the
 *    technician and the manager views, still loading the image through the
 *    authenticated endpoint photo.url (relative /api/... URL, private blob).
 *
 * These checks read the sources as text, so no DOM/JSX tooling is needed.
 *
 * Run with: node --test test/photoViewer.test.js
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = relative => readFileSync(new URL(relative, import.meta.url), "utf8");

const swSource = read("../src/sw.js");
const appSource = read("../src/App.jsx");
const cssSource = read("../src/app.css");
const workOrderRoutesSource = read("../server/routes/workOrders.js");

const viewerStart = appSource.indexOf("function PhotoViewer");
assert.ok(viewerStart !== -1, "App.jsx defines a PhotoViewer component (sanity check)");
const viewerSource = appSource.slice(viewerStart, appSource.indexOf("function App"));

// ── Service worker navigation routing ────────────────────────────────────────

test("sw.js NavigationRoute excludes /api/* from the SPA fallback via denylist", () => {
  const route = swSource.match(/new NavigationRoute\(\s*createHandlerBoundToURL\("\/index\.html"\),\s*\{\s*denylist:\s*\[(.*?)\]\s*\}\s*\)/s);
  assert.ok(route, "NavigationRoute must pass a denylist option next to the SPA handler");
  // Behaviorally exercise the actual regex shipped in src/sw.js: extract the
  // literal (e.g. /^\/api(?:\/|$)/) and rebuild it as a RegExp.
  const literal = route[1].trim();
  assert.match(literal, /^\/.*\/$/, "the denylist entry is a regex literal");
  const denylist = new RegExp(literal.replace(/^\/(.*)\/$/, "$1"));
  assert.ok(denylist.test("/api/work-orders/abc/photos/p1"), "photo endpoint navigations are denied the SPA shell");
  assert.ok(denylist.test("/api/auth/me"), "auth endpoint navigations are denied the SPA shell");
  assert.ok(denylist.test("/api"), "the bare /api prefix is denied the SPA shell");
  assert.equal(denylist.test("/apiworkorders"), false, "paths merely starting with /api... are not over-matched");
  assert.equal(denylist.test("/"), false, "the application root must stay on the SPA fallback");
  assert.equal(denylist.test("/work-orders"), false, "real SPA routes must stay on the SPA fallback");
});

test("sw.js keeps the offline application shell, precaching and background sync intact", () => {
  assert.match(swSource, /precacheAndRoute\(self\.__WB_MANIFEST\)/, "precaching unchanged");
  assert.match(swSource, /cleanupOutdatedCaches\(\)/, "outdated cache cleanup unchanged");
  assert.match(swSource, /createHandlerBoundToURL\("\/index\.html"\)/, "the offline app shell handler is still the navigation fallback");
  assert.match(swSource, /addEventListener\("sync"/, "Background Sync listener unchanged");
  assert.match(swSource, /"fieldmesh-outbox"/, "the outbox sync tag unchanged");
  assert.match(swSource, /runOutboxSync\(/, "the shared sync engine is still wired");
  assert.doesNotMatch(swSource, /addEventListener\("fetch"/, "no custom fetch handler competing with Workbox routes");
});

// ── Photo thumbnails open the viewer instead of navigating away ──────────────

test("photo thumbnails no longer navigate away from the application", () => {
  assert.doesNotMatch(appSource, /href=\{photo\.url\}/, "no anchor may navigate to the photo endpoint");
  assert.doesNotMatch(appSource, /target="_blank"[^>]*>\s*<img src=\{photo\.url\}/s, "no new-tab photo links");
  assert.match(appSource, /setViewingPhoto\(photo\)/, "thumbnails open the in-app viewer");
  // The old markup rendered anchors; the fixed markup must render buttons.
  const syncedThumb = appSource.match(/<button type="button" key=\{photo\.id\} className="photo-thumb synced-photo"[\s\S]{0,220}?aria-label=\{`View \$\{photo\.name\} full screen`\}/);
  assert.ok(syncedThumb, "the technician synced-photo thumbnail is a keyboard-reachable button");
});

test("both the technician and the manager photo views trigger the viewer", () => {
  const triggers = appSource.match(/setViewingPhoto\(photo\)/g) || [];
  assert.equal(triggers.length, 2, "exactly two thumbnail triggers: technician and manager");
  assert.match(appSource, /className="photo-thumb synced-photo"[\s\S]{0,200}?onClick=\{\(\) => setViewingPhoto\(photo\)\}/s,
    "technician PHOTO EVIDENCE strip opens the viewer");
  const managerStrip = appSource.slice(appSource.indexOf("manager-photos"));
  assert.match(managerStrip, /<button type="button" className="photo-thumb" onClick=\{\(\) => setViewingPhoto\(photo\)\}/,
    "manager FIELD PHOTOS strip opens the viewer");
  assert.match(managerStrip, /<img src=\{photo\.url\} alt=\{photo\.name\}\/>/, "manager thumbnails keep loading the authenticated endpoint");
});

test("queued offline photographs keep their local preview behavior", () => {
  assert.match(appSource, /queuedPhotos\.map\(photo => <div className="photo-thumb" key=\{photo\.id\} title=\{\`\$\{photo\.name\} · waiting to sync\`\}>\s*<img src=\{photo\.preview\}/s,
    "queued photos still render their local IndexedDB preview, not the API URL");
  assert.match(appSource, /local-photo-mark/, "the waiting-to-sync badge is unchanged");
  const queuedSlice = appSource.slice(appSource.indexOf("queuedPhotos.map"), appSource.indexOf("photos.map(photo => <div"));
  assert.ok(queuedSlice.includes("photo.preview"), "queued slice renders local previews");
  assert.doesNotMatch(queuedSlice, /setViewingPhoto/, "queued local previews must not open the synced-photo viewer");
  assert.equal((appSource.match(/setViewingPhoto\(photo\)/g) || []).length, 2,
    "only the two synced thumbnail triggers open the viewer");
});

// ── The viewer itself ────────────────────────────────────────────────────────

test("the viewer displays the photograph through the authenticated endpoint", () => {
  assert.match(viewerSource, /<img className="photo-viewer-image" src=\{photo\.url\} alt=\{photo\.name\}\/>/,
    "the large image loads through photo.url");
  assert.doesNotMatch(viewerSource, /blob:/, "no blob: URLs");
  assert.doesNotMatch(viewerSource, /https?:\/\//, "no absolute or public URLs in the viewer");
  assert.doesNotMatch(viewerSource, /download=/, "the image is not downloaded automatically");
  // The endpoint the viewer hits must remain the relative, session-protected
  // API route produced by the server.
  assert.match(workOrderRoutesSource, /url: `\/api\/work-orders\/\$\{order\._id\}\/photos\/\$\{photo\.id\}`/,
    "the server still exposes photos only through the authenticated relative endpoint");
});

test("the viewer is an accessible modal dialog with a top-right close control", () => {
  assert.match(viewerSource, /role="dialog"/, "dialog role");
  assert.match(viewerSource, /aria-modal="true"/, "modal semantics");
  assert.match(viewerSource, /aria-labelledby="photo-viewer-title"/, "the dialog is labelled by the photo name");
  assert.match(viewerSource, /aria-label="Close photo viewer"/, "the close control is labelled");
  assert.match(viewerSource, /closeButtonRef\.current\?\.focus\(\)/, "focus moves into the dialog on open");
  assert.match(viewerSource, /previouslyFocused\?\.focus\?\.\(\)/, "focus returns to the trigger on close");
  const barOrder = viewerSource.indexOf("photo-viewer-name");
  const closeOrder = viewerSource.indexOf("photo-viewer-close");
  assert.ok(barOrder !== -1 && closeOrder > barOrder, "the close control sits in the top bar after the title (top-right corner)");
});

test("Escape and the close button dismiss the viewer; backdrop clicks dismiss; image clicks do not", () => {
  assert.match(viewerSource, /event\.key === "Escape"/, "Escape closes the viewer");
  assert.match(viewerSource, /className="photo-viewer-close" onClick=\{onClose\}/, "the close button closes the viewer");
  assert.match(viewerSource, /onClick=\{event => \{ if \(event\.target === event\.currentTarget\) onClose\(\); \}\}/,
    "only bare-backdrop clicks close the viewer");
  const imageTag = viewerSource.match(/<img className="photo-viewer-image"[\s\S]*?\/>/);
  assert.ok(imageTag, "viewer image tag present");
  assert.doesNotMatch(imageTag[0], /onClick/, "clicking inside the photograph must not close the viewer");
});

test("background scrolling is locked while the viewer is open and restored on close", () => {
  assert.match(viewerSource, /document\.body\.style\.overflow = "hidden"/, "scroll lock while open");
  assert.match(viewerSource, /document\.body\.style\.overflow = previousOverflow/, "previous scroll state restored");
  assert.match(viewerSource, /removeEventListener\("keydown", keydown\)/, "the Escape listener is cleaned up");
});

test("the viewer styles keep the photograph contained on a dark responsive backdrop", () => {
  const imageRule = cssSource.match(/\.photo-viewer-image\s*\{[^}]*\}/);
  assert.ok(imageRule, ".photo-viewer-image rule exists");
  assert.match(imageRule[0], /object-fit:\s*contain/, "the photograph keeps its aspect ratio with object-fit: contain");
  assert.match(imageRule[0], /max-height:/, "the photograph is bounded to the viewport height");
  const backdropRule = cssSource.match(/\.photo-viewer-backdrop\s*\{[^}]*\}/);
  assert.ok(backdropRule, ".photo-viewer-backdrop rule exists");
  assert.match(backdropRule[0], /rgba\(8,\s*17,\s*13,\s*\.87\)/, "the backdrop is dark");
  assert.match(cssSource, /@media \(max-width: 600px\)[\s\S]*\.photo-viewer-image\s*\{\s*max-height:\s*62vh;/, "mobile viewports get their own image bounds");
  assert.match(cssSource, /button\.photo-thumb\s*\{[^}]*cursor:\s*zoom-in/, "synced thumbnails present as zoomable buttons");
});
