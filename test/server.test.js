'use strict';
// Sobe o servidor de verdade e conversa com ele por WebSocket.
const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('../src/server');
const { Vizin } = require('../src/core');

const BASE = { lat: -23.5503, lng: -46.6339 };
const north = (m) => ({ lat: BASE.lat + m / 111_320, lng: BASE.lng });

/** Cliente de teste que guarda tudo o que recebeu. */
function client(port) {
  const ws = new WebSocket(`ws://localhost:${port}/ws`);
  const received = [];
  const waiters = [];
  ws.addEventListener('message', (e) => {
    const data = JSON.parse(e.data);
    received.push({ data, raw: e.data });
    for (const w of [...waiters]) {
      if (w.match(data)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(data);
      }
    }
  });
  const opened = new Promise((resolve) => ws.addEventListener('open', resolve));
  return {
    received,
    send: async (data) => {
      await opened;
      ws.send(JSON.stringify(data));
    },
    next(match) {
      const found = received.find((r) => match(r.data) && !r.used);
      if (found) {
        found.used = true;
        return Promise.resolve(found.data);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('tempo esgotado esperando mensagem')), 2000);
        waiters.push({
          match: (d) => {
            if (!match(d)) return false;
            const r = received.findLast((x) => x.data === d);
            if (r) r.used = true;
            clearTimeout(timer);
            return true;
          },
          resolve,
        });
      });
    },
    close: () => ws.close(),
  };
}

test('fluxo completo pelo WebSocket, sem vazar coordenadas', async (t) => {
  // Sem limite de frequência de posição, para o teste não precisar esperar 2 s.
  const vizin = new Vizin({ config: { minLocationIntervalMs: 0, reachMeters: {} } });
  const app = start({ port: 0, tickMs: 60_000, vizin });
  const port = await app.ready;
  t.after(() => app.close());

  const ana = client(port);
  await ana.send({ t: 'hello', name: 'Ana', ...BASE });
  const welcome = await ana.next((d) => d.t === 'welcome');
  assert.equal(welcome.name, 'Ana');
  assert.match(welcome.token, /^[0-9a-f]{48}$/);
  const soloMeta = await ana.next((d) => d.t === 'meta');
  assert.equal(soloMeta.nearby, 0);
  assert.equal(soloMeta.radius, 1000);

  const bia = client(port);
  await bia.send({ t: 'hello', name: 'Bia', ...north(40) });
  await bia.next((d) => d.t === 'welcome');
  const meta = await ana.next((d) => d.t === 'meta' && d.nearby === 1);
  assert.equal(meta.radius, 100);

  await bia.send({ t: 'msg', text: 'alguém aí?' });
  const add = await ana.next((d) => d.t === 'add');
  assert.equal(add.messages[0].text, 'alguém aí?');
  assert.equal(add.messages[0].name, 'Bia');
  assert.equal(add.messages[0].mine, false);
  const own = await bia.next((d) => d.t === 'add');
  assert.equal(own.messages[0].mine, true);

  // Envio com cid: 'add' (com o cid, só para o autor) e depois 'ack'.
  await new Promise((r) => setTimeout(r, 800));
  await bia.send({ t: 'msg', text: 'com cid', cid: 'c-1' });
  const ownAdd = await bia.next((d) => d.t === 'add' && d.messages[0].text === 'com cid');
  assert.equal(ownAdd.messages[0].cid, 'c-1');
  assert.deepEqual(await bia.next((d) => d.t === 'ack'), { t: 'ack', cid: 'c-1' });
  const anaAdd = await ana.next((d) => d.t === 'add' && d.messages[0].text === 'com cid');
  assert.equal('cid' in anaAdd.messages[0], false);

  // Reenvio do mesmo cid (ex.: depois de reconectar): só 'ack', sem duplicar.
  await bia.send({ t: 'msg', text: 'com cid', cid: 'c-1' });
  await bia.next((d) => d.t === 'ack' && d.cid === 'c-1');
  assert.equal(app.vizin.messages.size, 2);

  // Reação: quem recebeu ganha um 'update' da mensagem com a contagem nova.
  const target = anaAdd.messages[0].id;
  await ana.send({ t: 'react', id: target, emoji: '😂' });
  const upd = await bia.next((d) => d.t === 'update' && d.messages[0].id === target);
  assert.deepEqual(upd.messages[0].reactions, [{ emoji: '😂', count: 1, mine: false }]);

  // Digitando: aparece no meta de quem está na conversa.
  await ana.send({ t: 'typing' });
  const typingMeta = await bia.next((d) => d.t === 'meta' && d.typing && d.typing.includes('Ana'));
  assert.deepEqual(typingMeta.typing, ['Ana']);

  // Rápido demais: erro com cid e retry, para o app tentar de novo.
  await bia.send({ t: 'msg', text: 'a', cid: 'c-2' });
  await bia.send({ t: 'msg', text: 'b', cid: 'c-3' });
  const tooFast = await bia.next((d) => d.t === 'error' && d.cid === 'c-3');
  assert.equal(tooFast.retry, true);

  // Ana se afasta 3 km: a mensagem de Bia é removida da tela dela.
  await ana.send({ t: 'loc', ...north(3000) });
  const removed = await ana.next((d) => d.t === 'remove');
  assert.ok(removed.ids.includes(add.messages[0].id));

  // Escolher alcance pelo WebSocket muda o modo e o raio.
  await ana.send({ t: 'radius', value: 500 });
  const fixed = await ana.next((d) => d.t === 'meta' && d.mode === 'fixed');
  assert.equal(fixed.radius, 500);
  assert.deepEqual(fixed.tiers.map((t) => t.radius), [100, 500, 1000]);
  await ana.send({ t: 'radius', value: 'auto' });
  await ana.next((d) => d.t === 'meta' && d.mode === 'auto');
  await ana.send({ t: 'radius', value: 42 });
  assert.equal((await ana.next((d) => d.t === 'error')).message, 'Alcance inválido.');

  // Heartbeat: o servidor responde ping.
  await ana.send({ t: 'ping' });
  await ana.next((d) => d.t === 'pong');

  // Erros chegam como mensagem amigável.
  await ana.send({ t: 'msg', text: '   ' });
  const err = await ana.next((d) => d.t === 'error');
  assert.equal(err.message, 'Mensagem vazia.');

  // Nenhuma coordenada nem token alheio em nada que o servidor mandou.
  for (const { raw } of [...ana.received, ...bia.received]) {
    assert.doesNotMatch(raw, /"lat"|"lng"|-23\.5|-46\.6/);
  }
  const anaRaw = ana.received.map((r) => r.raw).join('\n');
  const biaToken = bia.received.find((r) => r.data.t === 'welcome').data.token;
  assert.ok(!anaRaw.includes(biaToken));

  ana.close();
  bia.close();
});

test('serve o PWA e bloqueia path traversal', async (t) => {
  const app = start({ port: 0, tickMs: 60_000 });
  const port = await app.ready;
  t.after(() => app.close());

  const home = await fetch(`http://localhost:${port}/`);
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type'), /text\/html/);
  assert.match(await home.text(), /vizin/);

  const manifest = await fetch(`http://localhost:${port}/manifest.webmanifest`);
  assert.equal(manifest.status, 200);

  const sneaky = await fetch(`http://localhost:${port}/..%2fsrc%2fcore.js`);
  assert.ok([403, 404].includes(sneaky.status));
  const missing = await fetch(`http://localhost:${port}/nada.js`);
  assert.equal(missing.status, 404);
});
