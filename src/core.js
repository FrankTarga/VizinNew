'use strict';
// Regras do Vizin, sem rede: quem vê o quê, raio dinâmico, presença,
// expiração e shadowban. Tudo em memória; o relógio é injetável para testes.

const crypto = require('node:crypto');

const DEFAULTS = {
  radiusTiers: [100, 500, 1000], // metros; o primeiro é o raio padrão
  activityWindowMs: 15 * 60_000, // sem atividade nesse tempo, o raio cresce
  messageTtlMs: 2 * 60 * 60_000, // mensagens somem depois de 2h
  userRetentionMs: 24 * 60 * 60_000, // desconectados somem da memória depois disso
  reportThreshold: 3, // denúncias de pessoas diferentes até o shadowban
  maxNameLength: 24,
  maxMessageLength: 280,
  minMessageIntervalMs: 700,
  minLocationIntervalMs: 2000,
  // GPS dentro de casa erra muito. A precisão informada vira uma "folga"
  // que aproxima as pessoas, limitada a este valor por pessoa.
  maxSlackMeters: 150,
  // Mensagem já entregue só some se a pessoa se afastar este tanto além do
  // raio em que a recebeu: oscilação do GPS ou troca de faixa não apagam conversa.
  leaveMarginMeters: 200,
  // Ao enviar, a mensagem usa a leitura de GPS mais precisa deste período.
  bestFixWindowMs: 60_000,
  // Quantos ids de envio (cid) lembrar por pessoa, para ignorar reenvios.
  recentCidLimit: 100,
  // Distância real de cada faixa, em metros. A tela e o protocolo continuam
  // usando o rótulo (100 / 500 / 1000); faixa ausente daqui vale o próprio rótulo.
  // TESTE TEMPORÁRIO: "1 km" alcança 4 km de verdade, sem mostrar isso a ninguém.
  // Para voltar ao normal, troque por {} (ou 1000: 1000).
  reachMeters: { 1000: 4000 },
  // "Fulano está digitando…" vale por este tempo depois do último aviso do app.
  typingWindowMs: 6000,
};

// Avatares que a pessoa pode escolher na entrada (o app mostra a mesma lista).
const AVATARS = ['🦊', '🐼', '🐸', '🐙', '🦄', '🐝', '🐢', '🦉', '🐳', '🌵', '🍕', '⚡', '🌻', '🎸', '👾', '🚀'];
// Reações possíveis numa mensagem.
const REACTIONS = ['👍', '😂', '❤️', '😮'];
// Tamanho máximo do trecho citado numa resposta.
const QUOTE_LENGTH = 120;

class VizinError extends Error {
  /** retry: true quando tentar de novo daqui a pouco resolve (ex.: rápido demais). */
  constructor(message, { retry = false } = {}) {
    super(message);
    this.retry = retry;
  }
}

const randomHex = (bytes) => crypto.randomBytes(bytes).toString('hex');

function distanceMeters(a, b) {
  const R = 6_371_000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function validCoords(lat, lng) {
  return (
    Number.isFinite(lat) && Number.isFinite(lng) &&
    Math.abs(lat) <= 90 && Math.abs(lng) <= 180
  );
}

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

class Vizin {
  constructor({ now = Date.now, config = {} } = {}) {
    this.now = now;
    this.cfg = { ...DEFAULTS, ...config };
    this.users = new Map(); // token -> user
    this.byId = new Map(); // id público -> user
    this.messages = new Map(); // id -> mensagem, em ordem de criação
  }

  get baseRadius() {
    return this.cfg.radiusTiers[0];
  }

  /** Precisão do GPS (metros) → folga usada no cálculo de distância. */
  slackFor(accuracy) {
    if (typeof accuracy !== 'number' || !Number.isFinite(accuracy) || accuracy < 0) return 0;
    return Math.min(accuracy, this.cfg.maxSlackMeters);
  }

  /** Distância descontando a imprecisão dos dois lados. */
  gap(a, b) {
    return Math.max(0, distanceMeters(a, b) - a.slack - b.slack);
  }

  join({ token, name, lat, lng, acc, avatar } = {}) {
    const cleanName = cleanText(name, this.cfg.maxNameLength);
    if (!cleanName) throw new VizinError('Escolha um nome.');
    if (!validCoords(lat, lng)) throw new VizinError('Localização inválida.');
    const now = this.now();
    const slack = this.slackFor(acc);
    const cleanAvatar = AVATARS.includes(avatar) ? avatar : '';

    let user = typeof token === 'string' ? this.users.get(token) : undefined;
    if (user) {
      Object.assign(user, {
        name: cleanName, lat, lng, slack, pending: null, lastSeen: now, lastLocationAt: now,
      });
      if (cleanAvatar) user.avatar = cleanAvatar;
      this.recordFix(user);
      return user;
    }
    user = {
      token: randomHex(24), // segredo do cliente
      id: randomHex(6), // identificador público, usado em bloquear/denunciar
      name: cleanName,
      avatar: cleanAvatar,
      typingAt: 0, // último aviso de "digitando" do app
      lat,
      lng,
      slack,
      pending: null, // posição que chegou cedo demais e espera a vez
      radiusPref: null, // null = automático; senão um dos radiusTiers, escolhido pela pessoa
      lastSeen: now,
      lastLocationAt: now,
      lastMessageAt: 0,
      connections: 0,
      blocked: new Set(),
      reportedBy: new Set(),
      bestFix: null, // leitura de GPS mais precisa do último minuto
      seen: new Map(), // id da mensagem -> raio em que foi entregue a esta pessoa
      cids: new Map(), // id de envio do cliente -> id da mensagem (evita duplicar reenvios)
    };
    this.users.set(user.token, user);
    this.byId.set(user.id, user);
    this.recordFix(user);
    return user;
  }

  /** Guarda a leitura atual se for a melhor recente. */
  recordFix(user) {
    const now = this.now();
    const best = user.bestFix;
    if (!best || user.slack <= best.slack || now - best.at > this.cfg.bestFixWindowMs) {
      user.bestFix = { lat: user.lat, lng: user.lng, slack: user.slack, at: now };
    }
  }

  /** Posição para carimbar numa mensagem: a melhor do último minuto, senão a atual. */
  sendingFix(user) {
    const best = user.bestFix;
    if (best && this.now() - best.at <= this.cfg.bestFixWindowMs && best.slack < user.slack) return best;
    return { lat: user.lat, lng: user.lng, slack: user.slack };
  }

  connect(user) {
    user.connections += 1;
    user.lastSeen = this.now();
  }

  disconnect(user) {
    user.connections = Math.max(0, user.connections - 1);
    user.lastSeen = this.now();
  }

  /** Quem está com o app aberto continua "visto agora". */
  touchConnected() {
    const now = this.now();
    for (const user of this.users.values()) {
      if (user.connections > 0) user.lastSeen = now;
    }
  }

  /**
   * Retorna true se a posição foi aplicada agora. Se chegou cedo demais
   * (limite de frequência), fica guardada e é aplicada por applyPending():
   * a última posição nunca se perde.
   */
  updateLocation(user, lat, lng, acc) {
    if (!validCoords(lat, lng)) throw new VizinError('Localização inválida.');
    const next = { lat, lng, slack: this.slackFor(acc) };
    const now = this.now();
    if (now - user.lastLocationAt < this.cfg.minLocationIntervalMs) {
      user.pending = next;
      return false;
    }
    Object.assign(user, next, { pending: null, lastLocationAt: now, lastSeen: now });
    this.recordFix(user);
    return true;
  }

  /** Aplica posições que estavam esperando. Retorna true se alguma mudou. */
  applyPending() {
    let changed = false;
    for (const user of this.users.values()) {
      if (user.pending && this.now() - user.lastLocationAt >= this.cfg.minLocationIntervalMs) {
        const { lat, lng, slack } = user.pending;
        changed = this.updateLocation(user, lat, lng, slack) || changed;
      }
    }
    return changed;
  }

  /**
   * Publica uma mensagem. `cid` é um id gerado pelo app para cada envio:
   * se o mesmo cid chegar de novo (reenvio depois de reconectar), devolve a
   * mensagem já criada em vez de duplicar (ou null, se ela já expirou).
   */
  postMessage(user, text, cid, replyToId) {
    const validCid = typeof cid === 'string' && cid.length > 0 && cid.length <= 64;
    if (validCid && user.cids.has(cid)) return this.messages.get(user.cids.get(cid)) ?? null;

    const clean = cleanText(text, this.cfg.maxMessageLength);
    if (!clean) throw new VizinError('Mensagem vazia.');
    const now = this.now();
    if (now - user.lastMessageAt < this.cfg.minMessageIntervalMs) {
      throw new VizinError('Calma, uma de cada vez.', { retry: true });
    }
    user.lastMessageAt = now;
    user.lastSeen = now;
    user.typingAt = 0; // mandou: para de "digitar"
    const fix = this.sendingFix(user);

    // Resposta: guarda uma cópia curta da mensagem citada (ela pode expirar antes).
    let replyTo = null;
    const original = typeof replyToId === 'string' ? this.messages.get(replyToId) : undefined;
    if (original && this.canSee(user, original)) {
      replyTo = {
        id: original.id,
        author: original.author,
        name: original.authorName,
        text: original.text.slice(0, QUOTE_LENGTH),
      };
    }

    const msg = {
      id: randomHex(8),
      cid: validCid ? cid : null,
      author: user,
      authorName: user.name,
      authorAvatar: user.avatar,
      text: clean,
      replyTo,
      reactions: new Map(), // emoji -> Set de pessoas
      lat: fix.lat,
      lng: fix.lng,
      slack: fix.slack, // a imprecisão do autor viaja junto com a mensagem
      // Alcance do autor no envio: entra na regra simétrica de quem vê.
      authorRadius: this.radiusFor(user),
      authorFixed: user.radiusPref !== null,
      createdAt: now,
    };
    this.messages.set(msg.id, msg);
    if (validCid) {
      user.cids.set(cid, msg.id);
      if (user.cids.size > this.cfg.recentCidLimit) user.cids.delete(user.cids.keys().next().value);
    }
    return msg;
  }

  block(user, targetId) {
    if (this.byId.has(targetId) && targetId !== user.id) user.blocked.add(targetId);
  }

  /** Denunciar também bloqueia para quem denunciou. */
  report(user, targetId) {
    const target = this.byId.get(targetId);
    if (!target || target === user) return;
    target.reportedBy.add(user.id);
    user.blocked.add(targetId);
  }

  isShadowbanned(user) {
    return user.reportedBy.size >= this.cfg.reportThreshold;
  }

  /**
   * Liga/desliga uma reação. Só vale para mensagens que a pessoa já recebeu
   * (ou escreveu). Retorna true se mudou algo.
   */
  react(user, msgId, emoji) {
    if (!REACTIONS.includes(emoji)) throw new VizinError('Reação inválida.');
    const msg = this.messages.get(msgId);
    if (!msg || !this.canSee(user, msg)) return false;
    if (msg.author !== user && !user.seen.has(msgId)) return false;
    let set = msg.reactions.get(emoji);
    if (!set) msg.reactions.set(emoji, (set = new Set()));
    if (set.has(user)) set.delete(user);
    else set.add(user);
    if (set.size === 0) msg.reactions.delete(emoji);
    return true;
  }

  /** O app avisa enquanto a pessoa digita. */
  typing(user) {
    user.typingAt = this.now();
  }

  isTyping(user) {
    return user.typingAt > 0 && this.now() - user.typingAt <= this.cfg.typingWindowMs;
  }

  /** Formato que vai para o cliente: sem coordenadas, sem token. */
  dtoFor(msg, viewer) {
    const visibleAuthor = (author) =>
      author === viewer || (!viewer.blocked.has(author.id) && !this.isShadowbanned(author));

    const reactions = [];
    for (const emoji of REACTIONS) {
      const people = msg.reactions.get(emoji);
      if (!people) continue;
      // Reação de quem levou shadowban só aparece para a própria pessoa.
      const counted = [...people].filter((p) => p === viewer || !this.isShadowbanned(p));
      if (counted.length) reactions.push({ emoji, count: counted.length, mine: people.has(viewer) });
    }

    let reply;
    if (msg.replyTo) {
      // Citação de alguém bloqueado ou banido não revela o texto.
      reply = visibleAuthor(msg.replyTo.author)
        ? { id: msg.replyTo.id, name: msg.replyTo.name, text: msg.replyTo.text }
        : { id: msg.replyTo.id, name: null, text: null };
    }

    return {
      id: msg.id,
      authorId: msg.author.id,
      name: msg.authorName,
      avatar: msg.authorAvatar || '',
      text: msg.text,
      at: msg.createdAt,
      mine: msg.author === viewer,
      // Só o autor recebe o cid: é o que o app usa para trocar "enviando…" pela mensagem.
      ...(msg.author === viewer && msg.cid ? { cid: msg.cid } : {}),
      ...(reply ? { reply } : {}),
      reactions,
    };
  }

  /** Visibilidade sem levar distância em conta. */
  canSee(viewer, msg) {
    if (msg.author === viewer) return true; // o banido continua vendo as próprias
    if (viewer.blocked.has(msg.author.id)) return false;
    return !this.isShadowbanned(msg.author);
  }

  /** Escolha da pessoa: 'auto' (ou null) ou um dos raios da escala. */
  setRadius(user, value) {
    if (value === 'auto' || value === null || value === undefined) {
      user.radiusPref = null;
      return;
    }
    const radius = Number(value);
    if (!this.cfg.radiusTiers.includes(radius)) throw new VizinError('Alcance inválido.');
    user.radiusPref = radius;
  }

  /** Raio em uso: o escolhido pela pessoa ou, no automático, o calculado. */
  radiusFor(user) {
    return user.radiusPref ?? this.autoRadius(user);
  }

  /**
   * Menor raio da escala que contém alguma atividade recente
   * (outra pessoa vista ou mensagem nos últimos 15 min). Sem nada, o maior raio.
   */
  autoRadius(user) {
    const since = this.now() - this.cfg.activityWindowMs;
    let nearest = Infinity;
    for (const other of this.users.values()) {
      if (other === user || other.lastSeen < since || user.blocked.has(other.id)) continue;
      nearest = Math.min(nearest, this.gap(user, other));
    }
    for (const msg of this.messages.values()) {
      if (msg.createdAt < since || msg.author === user || !this.canSee(user, msg)) continue;
      nearest = Math.min(nearest, this.gap(user, msg));
    }
    const tiers = this.cfg.radiusTiers;
    return tiers.find((tier) => nearest <= this.reach(tier)) ?? tiers[tiers.length - 1];
  }

  /** Distância real (metros) de uma faixa, a partir do rótulo mostrado na tela. */
  reach(radius) {
    return this.cfg.reachMeters[radius] ?? radius;
  }

  /**
   * Alcance de um par de pessoas: os dois se veem, ou nenhum se vê.
   * - os dois no automático: o maior (o automático só amplia por falta de gente);
   * - um escolheu o alcance: vale a escolha dele;
   * - os dois escolheram: o menor (ninguém recebe além do que escolheu).
   * Cada lado é { radius, fixed }.
   */
  pairRadius(a, b) {
    if (a.fixed && b.fixed) return Math.min(a.radius, b.radius);
    if (a.fixed) return a.radius;
    if (b.fixed) return b.radius;
    return Math.max(a.radius, b.radius);
  }

  /** Raio de cada pessoa, calculado uma vez por rodada de envio. */
  computeRadii() {
    const radii = new Map();
    for (const user of this.users.values()) {
      radii.set(user, { radius: this.radiusFor(user), fixed: user.radiusPref !== null });
    }
    return radii;
  }

  /**
   * Tudo o que um usuário pode saber agora. Nunca inclui coordenadas.
   * Passe `radii` (de computeRadii) quando montar a visão de várias pessoas.
   */
  viewFor(user, radii = this.computeRadii()) {
    const me = radii.get(user) ?? { radius: this.radiusFor(user), fixed: user.radiusPref !== null };
    const tierList = this.cfg.radiusTiers;

    // Presença pela mesma regra de par das mensagens: o contador bate com a conversa.
    // Nos círculos, conta quem estaria na conversa se eu escolhesse aquele alcance.
    const tierCounts = tierList.map(() => 0);
    let nearby = 0;
    // Quem está perto o bastante para conversar, mas ficou de fora por uma escolha de alcance:
    // mine = a minha escolha é a menor; theirs = a da outra pessoa é a menor.
    const outOfReach = { mine: 0, theirs: 0 };
    const typing = []; // nomes de quem está digitando na minha conversa
    for (const other of this.users.values()) {
      if (other === user || other.connections === 0 || user.blocked.has(other.id)) continue;
      const them = radii.get(other) ?? { radius: this.radiusFor(other), fixed: other.radiusPref !== null };
      const gap = this.gap(user, other);
      const pair = this.pairRadius(me, them);
      if (gap <= this.reach(pair)) {
        nearby += 1;
        if (this.isTyping(other) && !this.isShadowbanned(other)) typing.push(other.name);
      } else if (gap <= this.reach(Math.max(me.radius, them.radius))) {
        const theyLimit = them.fixed && pair === them.radius && them.radius < me.radius;
        outOfReach[theyLimit ? 'theirs' : 'mine'] += 1;
      }
      tierList.forEach((tier, i) => {
        if (gap <= this.reach(this.pairRadius({ radius: tier, fixed: true }, them))) tierCounts[i] += 1;
      });
    }
    const tiers = tierList.map((tier, i) => ({ radius: tier, nearby: tierCounts[i] }));

    const expiresBefore = this.now() - this.cfg.messageTtlMs;
    const messages = [];
    for (const msg of this.messages.values()) {
      if (msg.createdAt <= expiresBefore || !this.canSee(user, msg)) continue;
      const limit = this.reach(
        msg.author === user
          ? me.radius
          : this.pairRadius(me, { radius: msg.authorRadius, fixed: msg.authorFixed }),
      );
      const gap = this.gap(user, msg);
      const deliveredAt = user.seen.get(msg.id);
      // Já entregue: só some se a pessoa se afastar de verdade.
      const keep = deliveredAt !== undefined && gap <= deliveredAt + this.cfg.leaveMarginMeters;
      if (gap <= limit || keep) {
        messages.push(msg);
        if (deliveredAt === undefined || limit > deliveredAt) user.seen.set(msg.id, Math.max(limit, deliveredAt ?? 0));
      } else if (deliveredAt !== undefined) {
        user.seen.delete(msg.id); // saiu do alcance: se voltar, recebe de novo
      }
    }
    const mode = me.fixed ? 'fixed' : 'auto';
    typing.sort();
    return { radius: me.radius, baseRadius: this.baseRadius, mode, nearby, tiers, outOfReach, typing, messages };
  }

  /** Remove mensagens expiradas e usuários sumidos há muito tempo. */
  sweep() {
    const now = this.now();
    for (const [id, msg] of this.messages) {
      if (msg.createdAt <= now - this.cfg.messageTtlMs) this.messages.delete(id);
    }
    for (const [token, user] of this.users) {
      if (user.connections === 0 && user.lastSeen < now - this.cfg.userRetentionMs) {
        this.users.delete(token);
        this.byId.delete(user.id);
        continue;
      }
      for (const id of user.seen.keys()) {
        if (!this.messages.has(id)) user.seen.delete(id);
      }
    }
  }
}

module.exports = { Vizin, VizinError, DEFAULTS, AVATARS, REACTIONS, distanceMeters };
