import { DurableObject } from 'cloudflare:workers';
import { automated } from './visitor.js';

/**
 * Eclipse site Worker: static assets (dist/) plus one API route.
 * GET  /api/visits → { visits }
 * POST /api/visits → counts a visit (the page does this at most once a day per browser), returns { visits }
 * One global SQLite-backed Durable Object keeps the counter strongly consistent.
 */
export class VisitCounter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    /** Recent increments per hashed IP (in memory; resets when the object sleeps). */
    this.recent = new Map();
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS counter (name TEXT PRIMARY KEY, value INTEGER NOT NULL)');
    });
  }

  /** @param {boolean} increment @param {string} client hashed client id ('' if unknown) */
  visit(increment, client) {
    const sql = this.ctx.storage.sql;
    if (increment) {
      const now = Date.now();
      const last = client ? this.recent.get(client) : undefined;
      // at most one count per client every 6 hours, even if storage is cleared or the API is hit directly
      if (!client || last === undefined || now - last > 6 * 3600 * 1000) {
        sql.exec("INSERT INTO counter (name, value) VALUES ('visits', 1) ON CONFLICT(name) DO UPDATE SET value = value + 1");
        if (client) {
          if (this.recent.size > 20000) this.recent.clear();
          this.recent.set(client, now);
        }
      }
    }
    const row = sql.exec("SELECT value FROM counter WHERE name = 'visits'").toArray()[0];
    return row ? Number(row.value) : 0;
  }
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

async function clientId(request) {
  const ip = request.headers.get('cf-connecting-ip');
  if (!ip) return '';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`eclipse:${ip}`));
  return [...new Uint8Array(digest).slice(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/visits') {
      if (request.method !== 'GET' && request.method !== 'POST') return json({ error: 'method not allowed' }, 405);
      if (request.method === 'POST') {
        const origin = request.headers.get('origin');
        if (origin && origin !== url.origin) return json({ error: 'forbidden' }, 403);
      }
      const increment = request.method === 'POST' && !automated(request);
      const stub = env.VISITS.get(env.VISITS.idFromName('global'));
      const visits = await stub.visit(increment, increment ? await clientId(request) : '');
      return json({ visits });
    }
    return env.ASSETS.fetch(request);
  },
};
