'use strict';
// Servidor HTTP (arquivos do PWA) + WebSocket em /ws.
//
// Protocolo (JSON):
//   cliente → servidor
//     { t: 'hello', token?, name, lat, lng, acc?, radius?, avatar? }   entra (ou volta) no chat
//     { t: 'react', id, emoji }                liga/desliga uma reação
//     { t: 'typing' }                          "estou digitando" (o app repete a cada ~2,5 s)
//     { t: 'loc', lat, lng, acc? }             nova posição (acc = precisão em m)
//     { t: 'radius', value }                   alcance: 'auto' | 100 | 500 | 1000
//     { t: 'msg', text, cid?, replyTo? }       cid = id do envio; replyTo = id da mensagem citada
//     { t: 'ping' }                            responde { t: 'pong' }
//     { t: 'msg', text }                       envia mensagem
//     { t: 'block', id } / { t: 'report', id } id público do autor
//   servidor → cliente
//     { t: 'welcome', token, id, name }
//     { t: 'meta', radius, baseRadius, mode, nearby, tiers: [{ radius, nearby }],
//       outOfReach: { mine, theirs } }   vizins fora da conversa por escolha de alcance
//     { t: 'add', messages: [...] } / { t: 'remove', ids: [...] }
//     { t: 'update', messages: [...] }         mensagem que mudou (ex.: reações)
//     meta também traz typing: [nomes]         quem está digitando na sua conversa
//     { t: 'ack', cid }                        mensagem recebida e publicada
//     { t: 'error', message, cid? }
// Coordenadas só entram; nunca saem.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { WebSocketServer } = require('ws');
const { Vizin, VizinError } = require('./core');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

function serveStatic(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end();
    return;
  }
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
    return;
  }
  if (pathname.endsWith('/')) pathname += 'index.html';
  const file = path.join(PUBLIC_DIR, path.normalize(pathname));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('não encontrado');
      return;
    }
    res.writeHead(200, {
      'content-type': TYPES[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

function start({ port = Number(process.env.PORT) || 3000, vizin = new Vizin(), tickMs = 5000 } = {}) {
  const server = http.createServer(serveStatic);
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });
  const sessions = new Set(); // { ws, user, sent: Set<msgId>, meta: string }

  const send = (ws, data) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(data));
  };

  // Envia a cada sessão só o que mudou desde o último envio.
  function pushTo(s, radii) {
    const view = vizin.viewFor(s.user, radii);
    const meta = {
      t: 'meta',
      radius: view.radius,
      baseRadius: view.baseRadius,
      mode: view.mode,
      nearby: view.nearby,
      tiers: view.tiers,
      outOfReach: view.outOfReach,
      typing: view.typing,
    };
    const metaKey = JSON.stringify(meta);
    if (metaKey !== s.meta) {
      s.meta = metaKey;
      send(s.ws, meta);
    }
    // s.sent guarda, por mensagem, o JSON que esta sessão já recebeu: mensagem nova vai
    // em 'add', mensagem que mudou (reações, citação escondida) vai em 'update'.
    const next = new Map();
    const added = [];
    const updated = [];
    for (const msg of view.messages) {
      const dto = vizin.dtoFor(msg, s.user);
      const json = JSON.stringify(dto);
      next.set(msg.id, json);
      const before = s.sent.get(msg.id);
      if (before === undefined) added.push(dto);
      else if (before !== json) updated.push(dto);
    }
    const removed = [...s.sent.keys()].filter((id) => !next.has(id));
    if (removed.length) send(s.ws, { t: 'remove', ids: removed });
    if (added.length) send(s.ws, { t: 'add', messages: added });
    if (updated.length) send(s.ws, { t: 'update', messages: updated });
    s.sent = next;
  }

  const pushAll = () => {
    const radii = vizin.computeRadii(); // o raio de cada um, uma vez por rodada
    for (const s of sessions) pushTo(s, radii);
  };

  function handle(s, d) {
    if (d.t === 'hello') {
      if (s.user) return;
      const user = vizin.join({
        token: d.token, name: d.name, lat: d.lat, lng: d.lng, acc: d.acc, avatar: d.avatar,
      });
      try {
        vizin.setRadius(user, d.radius); // escolha salva no aparelho; inválida → automático
      } catch {
        vizin.setRadius(user, 'auto');
      }
      vizin.connect(user);
      s.user = user;
      sessions.add(s);
      send(s.ws, { t: 'welcome', token: user.token, id: user.id, name: user.name });
      pushAll();
      return;
    }
    if (d.t === 'ping') {
      send(s.ws, { t: 'pong' }); // o cliente usa para saber se a conexão está viva
      return;
    }
    if (!s.user) throw new VizinError('Sessão não iniciada.');
    switch (d.t) {
      case 'loc':
        if (vizin.updateLocation(s.user, d.lat, d.lng, d.acc)) pushAll();
        break;
      case 'msg':
        vizin.postMessage(s.user, d.text, d.cid, d.replyTo); // reenvio com o mesmo cid não duplica
        pushAll();
        // Confirma depois do 'add': o app troca o "enviando…" pela mensagem real.
        if (typeof d.cid === 'string') send(s.ws, { t: 'ack', cid: d.cid });
        break;
      case 'radius':
        vizin.setRadius(s.user, d.value);
        pushAll();
        break;
      case 'react':
        if (vizin.react(s.user, d.id, d.emoji)) pushAll();
        break;
      case 'typing': {
        const wasTyping = vizin.isTyping(s.user);
        vizin.typing(s.user);
        if (!wasTyping) pushAll(); // só avisa os outros quando começa a digitar
        break;
      }
      case 'block':
        vizin.block(s.user, d.id);
        pushAll();
        break;
      case 'report':
        vizin.report(s.user, d.id);
        pushAll();
        break;
      default:
        break;
    }
  }

  wss.on('connection', (ws) => {
    const s = { ws, user: null, sent: new Map(), meta: '' };
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    ws.on('message', (raw) => {
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        return;
      }
      if (!data || typeof data !== 'object') return;
      try {
        handle(s, data);
      } catch (err) {
        if (err instanceof VizinError) {
          // Erro de um envio volta com o cid, para o app saber qual mensagem falhou.
          const cid = data.t === 'msg' && typeof data.cid === 'string' ? data.cid : undefined;
          send(ws, {
            t: 'error',
            message: err.message,
            ...(cid ? { cid } : {}),
            ...(err.retry ? { retry: true } : {}),
          });
        } else {
          console.error(err);
        }
      }
    });
    ws.on('close', () => {
      if (!s.user) return;
      sessions.delete(s);
      vizin.disconnect(s.user);
      pushAll();
    });
  });

  // Mantém presença, expira mensagens e derruba conexões mortas.
  let tick = 0;
  const timer = setInterval(() => {
    tick += 1;
    if (tick % 6 === 0) {
      for (const ws of wss.clients) {
        if (!ws.isAlive) {
          ws.terminate();
          continue;
        }
        ws.isAlive = false;
        ws.ping();
      }
    }
    vizin.touchConnected();
    vizin.applyPending();
    vizin.sweep();
    pushAll();
  }, tickMs);

  const ready = new Promise((resolve) => server.listen(port, () => resolve(server.address().port)));

  async function close() {
    clearInterval(timer);
    for (const ws of wss.clients) ws.terminate();
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  }

  /**
   * Encerramento educado (deploy ou reinício no Render): avisa cada app com o
   * código 1012 "reiniciando", para ele reconectar já na instância nova.
   */
  function shutdown() {
    clearInterval(timer);
    for (const ws of wss.clients) ws.close(1012, 'reiniciando');
    server.close();
    setTimeout(() => process.exit(0), 1500).unref();
  }

  return { server, vizin, ready, close, shutdown, pushAll };
}

if (require.main === module) {
  const { ready, shutdown } = start();
  ready.then((port) => console.log(`Vizin rodando em http://localhost:${port}`));
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

module.exports = { start };
