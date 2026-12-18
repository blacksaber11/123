'use strict';

class Router {
  constructor() { this.routes = []; }
  add(method, path, opts, handler) {
    if (typeof opts === 'function') { handler = opts; opts = {}; }
    const parts = path.split('/').filter(Boolean);
    this.routes.push({ method: method.toUpperCase(), path, parts, opts: opts || {}, handler });
    return this;
  }
  get(path, opts, handler) { return this.add('GET', path, opts, handler); }
  post(path, opts, handler) { return this.add('POST', path, opts, handler); }
  put(path, opts, handler) { return this.add('PUT', path, opts, handler); }
  patch(path, opts, handler) { return this.add('PATCH', path, opts, handler); }
  delete(path, opts, handler) { return this.add('DELETE', path, opts, handler); }
  match(method, pathname) {
    const parts = pathname.split('/').filter(Boolean);
    for (const r of this.routes) {
      if (r.method !== method && !(method === 'HEAD' && r.method === 'GET')) continue;
      if (r.parts.length !== parts.length) continue;
      const params = {};
      let ok = true;
      for (let i = 0; i < r.parts.length; i += 1) {
        const seg = r.parts[i];
        if (seg.startsWith(':')) {
          let decoded;
          try { decoded = decodeURIComponent(parts[i]); } catch { return null; }
          params[seg.slice(1)] = decoded;
        }
        else if (seg !== parts[i]) { ok = false; break; }
      }
      if (ok) return { route: r, params };
    }
    return null;
  }
}

module.exports = { Router };
