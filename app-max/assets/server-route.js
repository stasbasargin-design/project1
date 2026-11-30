(function (root) {
  'use strict';
  // Keep the original API identity for IndexedDB, pending requests and device keys.
  // Only the network URL changes. The gateway routes the one TLS name.
  const legacy = 'https://ea-itus.ru/p/max-service';
  const origin = 'https://i-max.eazia.ru';
  const native = root.Capacitor?.getPlatform?.() === 'android' || root.Capacitor?.isNativePlatform?.();
  if (root.ITUS_REVIEW_MODE || root.ITUS_VITE_DEV) return;
  if (native ? root.ITUS_CONFIG?.ONE_C_API_BASE_URL !== legacy + '/api/1c' : root.location?.origin !== origin) return;
  const send = root.fetch.bind(root);
  let last = '', generation = 0;
  function resolve(url) {
    if (native && typeof url === 'string' && url.startsWith(legacy + '/')) {
      const path = url.slice(legacy.length);
      if (/^\/(?:contours\/production\/)?api\//.test(path)) return origin + path;
    }
    return url;
  }
  function observe(headers, started) {
    if (started !== generation) return;
    const value = headers?.get('X-Imax-Route');
    last = value === 'office' || value === 'public' ? value : '';
  }
  function invalidate() { generation++; last = ''; }
  root.ITUS_SERVER_ROUTE = {resolve, observe, invalidate, generation: () => generation, last: () => last};
  root.addEventListener('offline', invalidate);
  root.fetch = (input, options) => {
    const source = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const target = resolve(source);
    const started = generation;
    if (target === source) {
      if (!native && source && new URL(source, root.location.href).origin === origin) {
        return send(input, options).then(response => { observe(response.headers, started); return response; });
      }
      return send(input, options);
    }
    // Preserve the original operation, signal and body. Never replay it on a network error.
    return send(input instanceof Request ? new Request(target, input) : target, {...options, redirect:'error'})
      .then(response => { observe(response.headers, started); return response; });
  };
})(typeof window === 'undefined' ? globalThis : window);
