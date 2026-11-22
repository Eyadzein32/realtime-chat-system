/**
 * server/http/httpServer.js — HTTP server (Lecture 2: HTTP request/response).
 *
 * Serves:
 *   GET /               the mobile web client (public/index.html)
 *   GET /dashboard      live metrics page for the laptop
 *   GET /api/metrics    JSON statistics (polled by the dashboard every second)
 *   GET /api/info       server addresses and ports
 *   GET /public/*, /shared/*   static files (JS, CSS). /shared holds the protocol
 *                       codecs, so the browser runs the SAME code as the server.
 * The WebSocket endpoint /ws is attached to this same server (HTTP Upgrade).
 */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, normalize, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const STATIC_DIRS = { '/public/': join(ROOT, 'public'), '/shared/': join(ROOT, 'shared') };
const ROUTES = { '/': 'public/index.html', '/dashboard': 'public/dashboard.html' };
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

async function sendFile(res, path) {
  try {
    const data = await readFile(path);
    res.writeHead(200, { 'Content-Type': MIME[extname(path)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('404 Not Found');
  }
}

function sendJson(res, obj) {
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

/** @param {{ metrics: () => object, info: () => object }} api */
export function createHttpServer(api) {
  return http.createServer(async (req, res) => {
    if (req.method !== 'GET') return res.writeHead(405).end('405 Method Not Allowed');
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;

    if (path === '/api/metrics') return sendJson(res, api.metrics());
    if (path === '/api/info') return sendJson(res, api.info());
    if (ROUTES[path]) return sendFile(res, join(ROOT, ROUTES[path]));

    for (const [prefix, dir] of Object.entries(STATIC_DIRS)) {
      if (path.startsWith(prefix)) {
        // Prevent path traversal (e.g. /public/../server/auth/auth.js).
        const file = normalize(join(dir, decodeURIComponent(path.slice(prefix.length))));
        if (!file.startsWith(dir + sep)) return res.writeHead(403).end('403 Forbidden');
        return sendFile(res, file);
      }
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('404 Not Found');
  });
}
