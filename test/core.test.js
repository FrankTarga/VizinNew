'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Vizin, VizinError, distanceMeters } = require('../src/core');

const BASE = { lat: -23.5503, lng: -46.6339 };

/** Ponto a `north` metros ao norte e `east` metros a leste de BASE. */
function at(north = 0, east = 0) {
  return {
    lat: BASE.lat + north / 111_320,
    lng: BASE.lng + east / (111_320 * Math.cos((BASE.lat * Math.PI) / 180)),
  };
}

function setup() {
  let t = 1_000_000;
  const clock = {
    now: () => t,
    advance: (ms) => {
      t += ms;
    },
  };
  // Testa o produto normal (cada faixa alcança o que diz), sem o teste temporário de 4 km.
  const vizin = new Vizin({ now: clock.now, config: { reachMeters: {} } });
  const person = (name, north = 0, east = 0) => {
    const user = vizin.join({ name, ...at(north, east) });
    vizin.connect(user);
    return user;
  };
  return { vizin, clock, person };
}

test('distância calculada bate com o deslocamento', () => {
  assert.ok(Math.abs(distanceMeters(at(0), at(100)) - 100) < 1);
  assert.ok(Math.abs(distanceMeters(at(0), at(0, 300)) - 300) < 1);
});

test('vê mensagens e conta pessoas no raio de 100 m', () => {
  const { vizin, clock, person } = setup();
  const ana = person('Ana');
  const bia = person('Bia', 60);
  vizin.postMessage(bia, 'oi');
  clock.advance(1000);

  const view = vizin.viewFor(ana);
  assert.equal(view.radius, 100);
  assert.equal(view.nearby, 1);
  assert.deepEqual(view.messages.map((m) => m.text), ['oi']);
});

test('raio cresce para 500 m e depois 1 km quando não há ninguém perto', () => {
  const { vizin, person } = setup();
  const ana = person('Ana');
  assert.equal(vizin.viewFor(ana).radius, 1000, 'sozinha: raio máximo');

  const caio = person('Caio', 800);
  assert.equal(vizin.viewFor(ana).radius, 1000);
  assert.equal(vizin.viewFor(ana).nearby, 1);

  person('Bia', 300);
  assert.equal(vizin.viewFor(ana).radius, 500);
  assert.equal(vizin.viewFor(ana).nearby, 1, 'Caio (800 m) fica fora do raio de 500 m');

  person('Duda', 50);
  assert.equal(vizin.viewFor(ana).radius, 100);
  assert.ok(caio);
});

test('quem saiu há menos de 15 min ainda segura o raio; depois disso o raio cresce', () => {
  const { vizin, clock, person } = setup();
  const ana = person('Ana');
  const bia = person('Bia', 50);
  vizin.disconnect(bia);

  clock.advance(10 * 60_000);
  vizin.touchConnected();
  let view = vizin.viewFor(ana);
  assert.equal(view.radius, 100);
  assert.equal(view.nearby, 0, 'desconectada não conta como presente');

  clock.advance(6 * 60_000);
  vizin.touchConnected();
  view = vizin.viewFor(ana);
  assert.equal(view.radius, 1000);
});

test('mensagem some quando a pessoa sai do raio', () => {
  const { vizin, clock, person } = setup();
  const ana = person('Ana');
  const bia = person('Bia', 50);
  vizin.postMessage(bia, 'aqui na praça');
  assert.equal(vizin.viewFor(ana).messages.length, 1);

  clock.advance(5000);
  vizin.updateLocation(ana, at(3000).lat, at(3000).lng);
  const view = vizin.viewFor(ana);
  assert.equal(view.messages.length, 0);
});

test('mensagens expiram depois de 2 horas', () => {
  const { vizin, clock, person } = setup();
  const ana = person('Ana');
  const bia = person('Bia', 20);
  vizin.postMessage(bia, 'antiga');

  clock.advance(2 * 60 * 60_000 - 1000);
  assert.equal(vizin.viewFor(ana).messages.length, 1);

  clock.advance(1000);
  assert.equal(vizin.viewFor(ana).messages.length, 0);
  vizin.sweep();
  assert.equal(vizin.messages.size, 0);
});

test('bloquear esconde mensagens e presença só para quem bloqueou', () => {
  const { vizin, person } = setup();
  const ana = person('Ana');
  const bia = person('Bia', 20);
  const caio = person('Caio', 30);
  vizin.postMessage(bia, 'chata');

  vizin.block(ana, bia.id);
  assert.equal(vizin.viewFor(ana).messages.length, 0);
  assert.equal(vizin.viewFor(ana).nearby, 1);
  assert.equal(vizin.viewFor(caio).messages.length, 1);
});

test('shadowban após 3 denúncias de pessoas diferentes; o banido não percebe', () => {
  const { vizin, clock, person } = setup();
  const troll = person('Troll');
  const [a, b, c, d] = ['A', 'B', 'C', 'D'].map((n, i) => person(n, 10 + i));
  vizin.postMessage(troll, 'spam');

  vizin.report(a, troll.id);
  vizin.report(a, troll.id); // repetida não conta
  vizin.report(b, troll.id);
  assert.equal(vizin.isShadowbanned(troll), false);
  assert.equal(vizin.viewFor(d).messages.length, 1);

  vizin.report(c, troll.id);
  assert.equal(vizin.isShadowbanned(troll), true);
  assert.equal(vizin.viewFor(d).messages.length, 0, 'terceiros deixam de ver');

  clock.advance(1000);
  vizin.postMessage(troll, 'mais spam');
  assert.equal(vizin.viewFor(troll).messages.length, 2, 'o banido continua vendo as próprias');
  assert.equal(vizin.viewFor(d).messages.length, 0);
});

test('valida nome, mensagem, coordenadas e limita frequência', () => {
  const { vizin, clock, person } = setup();
  assert.throws(() => vizin.join({ name: '   ', ...at() }), VizinError);
  assert.throws(() => vizin.join({ name: 'X', lat: 200, lng: 0 }), VizinError);
  assert.throws(() => vizin.join({ name: 'X', lat: '1', lng: 0 }), VizinError);

  const ana = person('  Ana\u0000  Maria  ');
  assert.equal(ana.name, 'Ana Maria');
  assert.equal(person('x'.repeat(50)).name.length, 24);

  assert.throws(() => vizin.postMessage(ana, '   '), VizinError);
  const msg = vizin.postMessage(ana, 'y'.repeat(500));
  assert.equal(msg.text.length, 280);
  assert.throws(() => vizin.postMessage(ana, 'rápido demais'), VizinError);
  clock.advance(1000);
  assert.doesNotThrow(() => vizin.postMessage(ana, 'agora pode'));

  assert.equal(vizin.updateLocation(ana, at(10).lat, at(10).lng), false, 'menos de 2 s desde a última');
  clock.advance(2000);
  assert.equal(vizin.updateLocation(ana, at(10).lat, at(10).lng), true);
});

test('GPS impreciso: a precisão aproxima pessoas, mas com limite de 150 m cada', () => {
  const { vizin, clock, person } = setup();
  const ana = person('Ana');
  // Mesma casa, mas o GPS de Bia "jogou" ela 300 m para o lado.
  const bia = vizin.join({ name: 'Bia', ...at(300), acc: 180 });
  vizin.connect(bia);
  // 300 − 150 = 150 m: fora dos 100 m, então o raio de Ana sobe para 500 m.
  assert.equal(vizin.viewFor(ana).radius, 500);

  clock.advance(2000);
  vizin.updateLocation(ana, at(0).lat, at(0).lng, 60);
  // 300 m − 150 (folga máxima de Bia) − 60 (Ana) = 90 m → dentro de 100 m.
  assert.equal(vizin.viewFor(ana).radius, 100);
  assert.equal(vizin.viewFor(ana).nearby, 1);
  vizin.postMessage(bia, 'tô na sala');
  assert.equal(vizin.viewFor(ana).messages.length, 1);

  // Precisão absurda ou inválida não passa do limite / vira zero.
  assert.equal(vizin.slackFor(5000), 150);
  assert.equal(vizin.slackFor(-1), 0);
  assert.equal(vizin.slackFor('50'), 0);
  assert.equal(vizin.slackFor(NaN), 0);
});

test('posição que chega cedo demais não se perde: é aplicada depois', () => {
  const { vizin, clock, person } = setup();
  const ana = person('Ana');
  const bia = person('Bia', 3000);
  assert.equal(vizin.updateLocation(bia, at(20).lat, at(20).lng, 10), false);
  assert.equal(vizin.viewFor(ana).nearby, 0, 'ainda não aplicada');

  clock.advance(2000);
  assert.equal(vizin.applyPending(), true);
  assert.equal(vizin.viewFor(ana).nearby, 1);
  assert.equal(bia.pending, null);
  assert.equal(vizin.applyPending(), false, 'nada mais pendente');
});

test('a pessoa escolhe o alcance; os círculos contam quem está em cada um', () => {
  const { vizin, person } = setup();
  const ana = person('Ana');
  const bia = person('Bia', 50);
  const caio = person('Caio', 400);
  person('Duda', 900);
  vizin.postMessage(caio, 'do outro lado da praça');

  // Automático: Bia está perto, então o raio de Ana é 100 m. Mas Caio (400 m)
  // está no automático com 500 m e alcança Ana: pela regra do par, os dois se veem.
  let view = vizin.viewFor(ana);
  assert.equal(view.mode, 'auto');
  assert.equal(view.radius, 100);
  assert.deepEqual(view.tiers, [
    { radius: 100, nearby: 1 },
    { radius: 500, nearby: 2 },
    { radius: 1000, nearby: 3 },
  ]);
  assert.equal(view.nearby, 2);
  assert.deepEqual(view.messages.map((m) => m.text), ['do outro lado da praça']);

  // Ana fixa 100 m: quem escolhe manda. Caio sai da conversa dela (e ela da dele).
  vizin.setRadius(ana, 100);
  view = vizin.viewFor(ana);
  assert.equal(view.mode, 'fixed');
  assert.equal(view.radius, 100);
  assert.equal(view.nearby, 1);

  // 1 km: todo mundo.
  vizin.setRadius(ana, '1000');
  assert.equal(vizin.viewFor(ana).nearby, 3);

  // Escolher 100 m mesmo sem ninguém perto: não amplia sozinho.
  vizin.setRadius(bia, 100);
  vizin.block(bia, ana.id);
  assert.equal(vizin.viewFor(bia).radius, 100);

  // Volta ao automático; valores fora da escala são recusados.
  vizin.setRadius(ana, 'auto');
  assert.equal(vizin.viewFor(ana).mode, 'auto');
  assert.equal(vizin.viewFor(ana).radius, 100);
  assert.throws(() => vizin.setRadius(ana, 250), VizinError);
  assert.throws(() => vizin.setRadius(ana, 'muito'), VizinError);
});

// ---------- auditoria de entrega ----------

/** Quem vê a mensagem de quem: matriz para checar simetria. */
function sees(vizin, viewer, author) {
  return vizin.viewFor(viewer).messages.some((m) => m.author === author);
}

test('conversa nunca é de mão única: se A vê B, B vê A', () => {
  const { vizin, clock, person } = setup();
  // Ana tem Bia a 50 m (raio 100). Caio está a 150 m de Ana e ninguém a 100 m dele (raio 500).
  const ana = person('Ana');
  const bia = person('Bia', -50);
  const caio = person('Caio', 150);
  vizin.postMessage(ana, 'oi');
  vizin.postMessage(caio, 'oi também');
  clock.advance(1000);
  assert.equal(sees(vizin, caio, ana), sees(vizin, ana, caio));
  assert.equal(sees(vizin, ana, caio), true, 'automático + automático: vale o maior');
  assert.equal(vizin.viewFor(ana).nearby, 2, 'contador bate com a conversa');

  // Os dois fixos: vale o menor → nenhum vê o outro.
  vizin.setRadius(ana, 100);
  vizin.setRadius(caio, 500);
  assert.equal(sees(vizin, caio, ana), sees(vizin, ana, caio));
  // (a mensagem já entregue continua: some só se alguém se afastar de verdade)
  const fresh = setup();
  const a2 = fresh.person('A');
  const c2 = fresh.person('C', 150);
  fresh.vizin.setRadius(a2, 100);
  fresh.vizin.setRadius(c2, 500);
  fresh.vizin.postMessage(a2, 'x');
  fresh.vizin.postMessage(c2, 'y');
  assert.equal(sees(fresh.vizin, a2, c2), false);
  assert.equal(sees(fresh.vizin, c2, a2), false);
  assert.ok(bia);
});

test('mensagem entregue não some por oscilação do GPS; some ao se afastar de verdade', () => {
  const { vizin, clock, person } = setup();
  const ana = person('Ana');
  const bia = person('Bia', 60);
  vizin.setRadius(ana, 100);
  vizin.setRadius(bia, 100);
  vizin.postMessage(bia, 'tô na cozinha');
  assert.equal(vizin.viewFor(ana).messages.length, 1);

  // GPS de Ana "pula" 180 m (dentro de casa): a mensagem continua na tela.
  clock.advance(2000);
  vizin.updateLocation(ana, at(-180).lat, at(-180).lng, 10);
  assert.equal(vizin.viewFor(ana).messages.length, 1);

  // Ana vai embora de verdade (2 km): some.
  clock.advance(2000);
  vizin.updateLocation(ana, at(-2000).lat, at(-2000).lng, 10);
  assert.equal(vizin.viewFor(ana).messages.length, 0);
});

test('mensagem não recebida nunca por quem chegou depois: entra ao se aproximar', () => {
  const { vizin, clock, person } = setup();
  const ana = person('Ana', 3000);
  const bia = person('Bia');
  vizin.postMessage(bia, 'alguém?');
  assert.equal(vizin.viewFor(ana).messages.length, 0);
  clock.advance(2000);
  vizin.updateLocation(ana, at(30).lat, at(30).lng, 10);
  assert.equal(vizin.viewFor(ana).messages.length, 1);
});

test('reenvio com o mesmo cid não duplica; cid fica só para o autor', () => {
  const { vizin, clock, person } = setup();
  const ana = person('Ana');
  const bia = person('Bia', 20);
  const first = vizin.postMessage(ana, 'oi', 'cid-1');
  // Reenvio imediato (conexão caiu antes do ack): mesmo cid, nem cai no limite de frequência.
  const again = vizin.postMessage(ana, 'oi', 'cid-1');
  assert.equal(again, first);
  assert.equal(vizin.messages.size, 1);

  clock.advance(1000);
  vizin.postMessage(ana, 'oi', 'cid-2');
  assert.equal(vizin.messages.size, 2, 'cid diferente é mensagem nova');

  assert.equal(vizin.dtoFor(first, ana).cid, 'cid-1');
  assert.equal('cid' in vizin.dtoFor(first, bia), false);
});

test('rápido demais devolve erro com retry, para o app tentar de novo', () => {
  const { vizin, person } = setup();
  const ana = person('Ana');
  vizin.postMessage(ana, 'um', 'a');
  assert.throws(
    () => vizin.postMessage(ana, 'dois', 'b'),
    (err) => err instanceof VizinError && err.retry === true,
  );
  assert.throws(
    () => vizin.postMessage(ana, '   ', 'c'),
    (err) => err instanceof VizinError && err.retry === false,
  );
});

test('mensagem usa a melhor leitura de GPS do último minuto', () => {
  const { vizin, clock, person } = setup();
  const ana = person('Ana'); // leitura boa (precisão 0) em BASE
  clock.advance(5000);
  // Leitura ruim: 400 m ao norte, ±150 m.
  vizin.updateLocation(ana, at(400).lat, at(400).lng, 150);
  const msg = vizin.postMessage(ana, 'oi');
  assert.ok(Math.abs(msg.lat - at(0).lat) < 1e-9, 'carimbada na leitura boa');

  // Passado um minuto, a leitura boa vence e vale a atual.
  clock.advance(61_000);
  vizin.updateLocation(ana, at(400).lat, at(400).lng, 150);
  const later = vizin.postMessage(ana, 'tchau');
  assert.ok(Math.abs(later.lat - at(400).lat) < 1e-9);
});

test('avisa quem está perto mas fora da conversa por escolha de alcance', () => {
  const { vizin, person } = setup();
  const voce = person('Você');
  const amigo = person('Amigo', 500); // o caso real: amigo a 500 m

  // Você em 1 km, amigo no automático: conversam, ninguém fora.
  vizin.setRadius(voce, 1000);
  assert.deepEqual(vizin.viewFor(voce).outOfReach, { mine: 0, theirs: 0 });
  assert.equal(vizin.viewFor(voce).nearby, 1);

  // Amigo fixou 100 m: vale o menor. Para você, a limitação é dele; para ele, é dele mesmo.
  vizin.setRadius(amigo, 100);
  assert.equal(vizin.viewFor(voce).nearby, 0);
  assert.deepEqual(vizin.viewFor(voce).outOfReach, { mine: 0, theirs: 1 });
  assert.deepEqual(vizin.viewFor(amigo).outOfReach, { mine: 1, theirs: 0 });

  // Você fixa 100 m e o amigo está no automático: quem limita é você.
  vizin.setRadius(amigo, 'auto');
  vizin.setRadius(voce, 100);
  assert.deepEqual(vizin.viewFor(voce).outOfReach, { mine: 1, theirs: 0 });
  assert.deepEqual(vizin.viewFor(amigo).outOfReach, { mine: 0, theirs: 1 });

  // Longe demais para qualquer escolha (3 km): não conta como "fora por escolha".
  const longe = person('Longe', 3000);
  vizin.setRadius(voce, 1000);
  assert.deepEqual(vizin.viewFor(voce).outOfReach, { mine: 0, theirs: 0 });
  assert.ok(longe);
});

test('teste temporário: "1 km" alcança 4 km, mas a tela continua dizendo 1 km', () => {
  let t = 1_000_000;
  const vizin = new Vizin({ now: () => t }); // configuração padrão, a que está no ar
  assert.equal(vizin.cfg.reachMeters[1000], 4000);
  const voce = vizin.join({ name: 'Você', ...at(0) });
  const amigo = vizin.join({ name: 'Amigo', ...at(3500) });
  const longe = vizin.join({ name: 'Longe', ...at(4500) });
  for (const u of [voce, amigo, longe]) vizin.connect(u);
  vizin.setRadius(voce, 1000);
  vizin.setRadius(amigo, 1000);
  vizin.postMessage(voce, 'oi de 3,5 km');
  t += 1000;

  const view = vizin.viewFor(amigo);
  assert.equal(view.radius, 1000, 'a tela mostra 1 km');
  assert.equal(view.messages.length, 1, 'mas a mensagem a 3,5 km chega');
  assert.equal(vizin.viewFor(longe).messages.length, 0, 'a 4,5 km não chega');
  // Faixas menores seguem iguais.
  assert.equal(vizin.reach(100), 100);
  assert.equal(vizin.reach(500), 500);
});

// ---------- conversa: avatar, resposta, reações, digitando ----------

test('avatar: só da lista; vai junto com a mensagem', () => {
  const { vizin, person } = setup();
  const ana = vizin.join({ name: 'Ana', ...at(), avatar: '🦊' });
  const bia = vizin.join({ name: 'Bia', ...at(10), avatar: '<script>' });
  vizin.connect(ana);
  vizin.connect(bia);
  assert.equal(ana.avatar, '🦊');
  assert.equal(bia.avatar, '', 'fora da lista vira vazio');
  const msg = vizin.postMessage(ana, 'oi');
  assert.equal(vizin.dtoFor(msg, bia).avatar, '🦊');
  // Reentrar sem avatar mantém o anterior.
  vizin.join({ token: ana.token, name: 'Ana', ...at() });
  assert.equal(ana.avatar, '🦊');
  assert.ok(person);
});

test('resposta cita a original; citação de bloqueado não revela o texto', () => {
  const { vizin, clock, person } = setup();
  const ana = person('Ana');
  const bia = person('Bia', 20);
  const caio = person('Caio', 30);
  const original = vizin.postMessage(bia, 'alguém viu meu gato?');
  clock.advance(1000);
  const reply = vizin.postMessage(ana, 'vi sim, tá no muro', null, original.id);
  assert.deepEqual(vizin.dtoFor(reply, caio).reply, {
    id: original.id, name: 'Bia', text: 'alguém viu meu gato?',
  });

  vizin.block(caio, bia.id);
  assert.deepEqual(vizin.dtoFor(reply, caio).reply, { id: original.id, name: null, text: null });

  // Citação de mensagem inexistente: vira mensagem normal.
  clock.advance(1000);
  const plain = vizin.postMessage(ana, 'oi', null, 'nao-existe');
  assert.equal('reply' in vizin.dtoFor(plain, bia), false);
});

test('reações: liga/desliga, conta por pessoa, só em mensagem recebida', () => {
  const { vizin, person } = setup();
  const ana = person('Ana');
  const bia = person('Bia', 20);
  const longe = person('Longe', 5000);
  const msg = vizin.postMessage(ana, 'bom dia');
  vizin.viewFor(bia); // Bia recebe a mensagem

  assert.equal(vizin.react(bia, msg.id, '👍'), true);
  assert.equal(vizin.react(ana, msg.id, '👍'), true); // o autor também pode
  assert.deepEqual(vizin.dtoFor(msg, bia).reactions, [{ emoji: '👍', count: 2, mine: true }]);

  vizin.react(bia, msg.id, '👍'); // desliga
  assert.deepEqual(vizin.dtoFor(msg, bia).reactions, [{ emoji: '👍', count: 1, mine: false }]);

  assert.equal(vizin.react(longe, msg.id, '❤️'), false, 'quem nunca recebeu não reage');
  assert.throws(() => vizin.react(bia, msg.id, '💩'), VizinError);
});

test('digitando: aparece para quem está na conversa e some ao enviar ou depois de 6 s', () => {
  const { vizin, clock, person } = setup();
  const ana = person('Ana');
  const bia = person('Bia', 20);
  const longe = person('Longe', 5000);

  vizin.typing(bia);
  assert.deepEqual(vizin.viewFor(ana).typing, ['Bia']);
  assert.deepEqual(vizin.viewFor(longe).typing, [], 'fora da conversa não vê');
  assert.deepEqual(vizin.viewFor(bia).typing, [], 'não mostra a si mesmo');

  vizin.postMessage(bia, 'pronto');
  assert.deepEqual(vizin.viewFor(ana).typing, []);

  vizin.typing(bia);
  clock.advance(6500);
  assert.deepEqual(vizin.viewFor(ana).typing, []);
});

test('reentrar com o token mantém identidade e troca o nome', () => {
  const { vizin, person } = setup();
  const ana = person('Ana');
  const again = vizin.join({ token: ana.token, name: 'Aninha', ...at(5) });
  assert.equal(again, ana);
  assert.equal(again.name, 'Aninha');
  const other = vizin.join({ token: 'inventado', name: 'Ana', ...at() });
  assert.notEqual(other.id, ana.id);
});
