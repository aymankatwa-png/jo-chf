// JoPal-CHF backend: Cloudflare Worker. One endpoint, POST /api/<action>, JSON in and out.
// All the rules live in assets/js/core/service.js (shared with the website's demo mode).
import { createService, ApiError } from '../../assets/js/core/service.js';
import { makeCipher } from '../../assets/js/core/crypto.js';
import { createD1Repo } from './d1repo.js';

let cipherCache = null;

function corsHeaders(req, env) {
  const origin = req.headers.get('Origin') || '';
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  const ok = allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) && env.ALLOW_LOCALHOST === '1';
  return {
    'Access-Control-Allow-Origin': ok ? origin : (allowed[0] || ''),
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}
const SECURITY = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
};
const json = (data, status, cors) => new Response(JSON.stringify(data), { status, headers: { ...SECURITY, ...cors } });

function mailer(env) {
  if (!env.BREVO_API_KEY || !env.MAIL_FROM) return null;
  return {
    async send({ to, name, subject, text, html }) {
      const r = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST', headers: { 'api-key': env.BREVO_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sender: { email: env.MAIL_FROM, name: env.MAIL_FROM_NAME || 'JoPal-CHF Registry' }, to: [{ email: to, name }], subject, textContent: text, ...(html ? { htmlContent: html } : {}) }),
      });
      if (!r.ok) console.log('mail failed', r.status);
    },
  };
}

// ---------- weekly backup email ----------
// The GitHub "Daily backup" workflow posts the encrypted backup here every Friday, signed with an HMAC of PII_KEY.
// The Worker emails it (Cloudflare Email Service, binding EMAIL) to the addresses in the BACKUP_EMAILS secret.
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
async function hmacHex(key, msg) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg)));
}
function safeEqual(a, b) { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; }
async function backupMail(req, env) {
  const plain = (s, status) => new Response(s, { status, headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' } });
  if (!env.PII_KEY || !env.EMAIL) return plain('Email sending is not set up.', 503);
  const to = String(env.BACKUP_EMAILS || '').split(/[,;\s]+/).filter(Boolean);
  if (!to.length) return plain('BACKUP_EMAILS is not set.', 503);
  const body = await req.text();
  if (body.length > 20 * 1024 * 1024) return plain('Too large.', 413);
  const t = parseInt(req.headers.get('X-Backup-Time') || '0'), sig = req.headers.get('X-Backup-Sig') || '';
  if (!t || Math.abs(Date.now() / 1000 - t) > 600) return plain('Expired.', 401);
  const want = await hmacHex(env.PII_KEY, `${t}.${hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)))}`);
  if (!safeEqual(want, sig)) return plain('Bad signature.', 401);
  const b = JSON.parse(body);
  const site = (env.SITE_URL || '').replace(/\/$/, '');
  const c = b.counts || {};
  const row = (k, l) => `<tr><td style="padding:4px 16px 4px 0;color:#555">${l}</td><td style="padding:4px 0"><b>${Number(c[k] || 0)}</b></td></tr>`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#14182B;max-width:560px;line-height:1.5">
    <h2 style="margin:0 0 4px">JoPal<span style="color:#D42A3C">-</span>CHF weekly backup</h2>
    <p style="margin:0 0 14px;color:#555">${String(b.stamp || '').slice(0, 10)} · ${Math.ceil((b.content || '').length * 0.75 / 1024)} KB</p>
    <table>${row('patients', 'Patients')}${row('visits', 'Follow-up visits')}${row('events', 'Events')}${row('users', 'User accounts')}${row('centers', 'Centers')}</table>
    <p>The full database is attached. It is encrypted (AES-256), so it is safe in email. It opens only with the registry key, which is never sent by email.</p>
    <p><b>To open it:</b> go to <a href="${site}/tools/open-backup.html">${site.replace(/^https:\/\//, '')}/tools/open-backup.html</a>, choose the file and paste the key. Nothing is uploaded.</p>
    <p style="color:#777;font-size:12px">Sent automatically every Friday. Daily copies are also kept on GitHub for 90 days, and Cloudflare keeps 30 days of history.</p></div>`;
  // One email per person, so an address that is not verified yet cannot block the others.
  const ok = [], failed = [];
  for (const addr of to) {
    try {
      await env.EMAIL.send({
        from: { email: env.BACKUP_FROM || 'backup@jopalchf.com', name: 'JoPal-CHF Registry' }, to: addr,
        subject: `JoPal-CHF weekly backup ${String(b.stamp || '').slice(0, 10)} (${Number(c.patients || 0)} patients)`,
        html, text: 'JoPal-CHF weekly backup. The encrypted database is attached. Open it at ' + site + '/tools/open-backup.html',
        attachments: [{ content: b.content, filename: String(b.filename || 'backup.sql.gz.enc').replace(/[^\w.\-]/g, ''), type: 'application/octet-stream', disposition: 'attachment' }],
      });
      ok.push(addr);
    } catch (e) { failed.push(addr + ' (' + (e.code || e.message || 'error') + ')'); }
  }
  const msg = `Sent: ${ok.join(', ') || 'none'}` + (failed.length ? ` | Not sent: ${failed.join(', ')}` : '');
  return plain(msg, ok.length ? (failed.length ? 207 : 200) : 502);
}

// Simple per-address limit on sign-in attempts (on top of the per-account lock).
const hits = new Map();
function rateLimited(ip, key, max, windowMs) {
  const k = key + ':' + ip, t = Date.now();
  const arr = (hits.get(k) || []).filter(x => t - x < windowMs);
  arr.push(t); hits.set(k, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > max;
}

export default {
  async fetch(req, env) {
    const cors = corsHeaders(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const url = new URL(req.url);
    if (url.pathname === '/internal/backup-mail' && req.method === 'POST') return backupMail(req, env);
    if (url.pathname === '/health') return json({ ok: true, service: 'jo-chf-api', time: new Date().toISOString() }, 200, cors);
    const m = /^\/api\/([a-zA-Z.]+)$/.exec(url.pathname);
    if (!m || req.method !== 'POST') return json({ error: { code: 'NOT_FOUND', message: 'Not found.' } }, 404, cors);
    if (!env.PII_KEY || env.PII_KEY.length < 16) return json({ error: { code: 'CONFIG', message: 'The server is missing its encryption key (PII_KEY). See SETUP.md.' } }, 500, cors);

    const method = m[1];
    const ip = req.headers.get('CF-Connecting-IP') || 'local';
    if (['auth.login', 'auth.register', 'auth.forgot', 'auth.resendVerify', 'auth.verifyEmail', 'setup.createAdmin'].includes(method) && rateLimited(ip, method, 20, 10 * 60 * 1000))
      return json({ error: { code: 'RATE', message: 'Too many attempts from this network. Wait 10 minutes and try again.' } }, 429, cors);

    let args = {};
    try { args = await req.json(); } catch { }
    const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '') || null;
    if (!cipherCache || cipherCache.key !== env.PII_KEY) cipherCache = { key: env.PII_KEY, cipher: await makeCipher(env.PII_KEY) };
    const service = createService({
      repo: createD1Repo(env.DB), cipher: cipherCache.cipher, mailer: mailer(env), siteUrl: env.SITE_URL || '',
      pwIterations: parseInt(env.PBKDF2_ITERATIONS || '100000'),
    });
    try {
      const data = await service.call(method, args, token);
      return json({ data }, 200, cors);
    } catch (e) {
      if (e instanceof ApiError) {
        const status = { AUTH: 401, MUST_CHANGE: 403, FORBIDDEN: 403, NOT_FOUND: 404, CONFLICT: 409, LOCKED: 423 }[e.code] || 400;
        return json({ error: { code: e.code, message: e.message, details: e.details || null } }, status, cors);
      }
      console.log('error', method, e && e.stack || e);
      return json({ error: { code: 'SERVER', message: 'Something went wrong on the server. Your last change may not be saved. Try again in a moment.' } }, 500, cors);
    }
  },
};
