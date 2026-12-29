// Lưu toàn bộ ứng dụng vào máy ở lần mở đầu tiên, sau đó luôn chạy từ bản đã lưu (không cần mạng).
// Khi thay đổi bất kỳ file nào của ứng dụng, tăng số phiên bản để điện thoại tải bản mới.
const VERSION = 'danhba-3';
const FILES = ['./', 'app.css', 'app.js', 'bcrypt.js', 'md5.js', 'manifest.json', 'icon-180.png', 'icon-192.png', 'icon-512.png',
  'font-vietnamese-400.woff2', 'font-vietnamese-600.woff2', 'font-vietnamese-700.woff2',
  'font-latin-400.woff2', 'font-latin-600.woff2', 'font-latin-700.woff2'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION)
    .then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('danhba-') && k !== VERSION).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const key = e.request.mode === 'navigate' ? './' : e.request;
  e.respondWith(caches.open(VERSION).then((c) => c.match(key)).then((hit) => hit || fetch(e.request)));
});
