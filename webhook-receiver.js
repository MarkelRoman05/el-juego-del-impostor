'use strict';
const http = require('http');
const crypto = require('crypto');
const { execFile } = require('child_process');

const fs = require('fs');
const PORT = 9876;
const HOST = process.env.WEBHOOK_HOST || '172.18.0.1';
const SECRET_FILE = process.env.WEBHOOK_SECRET_FILE || '/home/ubuntu/infraestructura/secrets/.impostor-webhook-secret';
const WEBHOOK_SECRET = (process.env.WEBHOOK_SECRET || fs.readFileSync(SECRET_FILE, 'utf8')).trim();
const DEPLOY_SCRIPT = '/home/ubuntu/infraestructura/DESARROLLO/impostor/deploy.sh';
const LOG_FILE = '/home/ubuntu/.hermes/logs/impostor-webhook.log';

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  require('fs').appendFileSync(LOG_FILE, line);
}

function verifySignature(payload, signature) {
  if (typeof signature !== 'string' || !signature.startsWith('sha256=')) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', WEBHOOK_SECRET).update(payload).digest('hex');
  const a = Buffer.from(signature, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const server = http.createServer((req, res) => {
  // Health check
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', uptime: process.uptime() }));
    return;
  }

  // Only accept POST to /webhook
  if (req.method !== 'POST' || req.url !== '/webhook') {
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    const signature = req.headers['x-hub-signature-256'];
    
    if (!verifySignature(body, signature)) {
      log('❌ Invalid signature');
      res.writeHead(403);
      res.end('Invalid signature');
      return;
    }

    let payload;
    try {
      payload = JSON.parse(body);
    } catch (e) {
      log('❌ Invalid JSON');
      res.writeHead(400);
      res.end('Invalid JSON');
      return;
    }

    // Only process push events
    if (req.headers['x-github-event'] !== 'push') {
      log(`⏭️ Ignoring event: ${req.headers['x-github-event']}`);
      res.writeHead(200);
      res.end('OK (ignored)');
      return;
    }

    const branch = payload.ref?.replace('refs/heads/', '');
    if (branch !== 'main') {
      log(`⏭️ Ignoring push to branch: ${branch}`);
      res.writeHead(200);
      res.end('OK (ignored)');
      return;
    }

    log(`🚀 Push to main detected - starting deploy`);
    res.writeHead(200);
    res.end('Deploy started');

    // Run deploy script in background
    execFile('bash', [DEPLOY_SCRIPT], { timeout: 300000 }, (error, stdout, stderr) => {
      if (error) {
        log(`❌ Deploy failed: ${error.message}`);
      } else {
        log('✅ Deploy completed successfully');
      }
    });
  });
});

server.listen(PORT, HOST, () => {
  log(`🎣 Webhook receiver listening on ${HOST}:${PORT}`);
  console.log(`Webhook receiver listening on http://${HOST}:${PORT}`);
});
