/* يحفظ واجهة المنصة على الجهاز لتفتح بسرعة. لا يحفظ أي بيانات أو ملفات من قاعدة البيانات. */
const C = 'control-4', CORE = ['./', 'style.css', 'app.js', 'backend.js', 'config.js', 'lib/supabase.js', 'img/logo.png', 'manifest.webmanifest'];
addEventListener('install', e => { skipWaiting(); e.waitUntil(caches.open(C).then(c => c.addAll(CORE))); });
addEventListener('activate', e => e.waitUntil(caches.keys().then(k => Promise.all(k.filter(x => x.startsWith('control-') && x !== C).map(x => caches.delete(x)))).then(() => clients.claim())));
addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  const put = r => { if (r.ok) { const c = r.clone(); e.waitUntil(caches.open(C).then(x => x.put(e.request, c))); } return r; };
  if (/\/(fonts|lib|img)\//.test(u.pathname)) e.respondWith(caches.match(e.request).then(r => r || fetch(e.request).then(put)));
  else e.respondWith(fetch(e.request, { cache: 'no-cache' }).then(put).catch(async () => await caches.match(e.request, { ignoreSearch: true }) || (e.request.mode === 'navigate' ? caches.match('./') : Response.error())));
});
