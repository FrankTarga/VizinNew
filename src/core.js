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
  maxSlackMeters: 100,
};

class VizinError extends Error {}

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

  join({ token, name, lat, lng, acc } = {}) {
    const cleanName = cleanText(name, this.cfg.maxNameLength);
    if (!cleanName) throw new VizinError('Escolha um nome.');
    if (!validCoords(lat, lng)) throw new VizinError('Localização inválida.');
    const now = this.now();
    const slack = this.slackFor(acc);

    let user = typeof token === 'string' ? this.users.get(token) : undefined;
    if (user) {
      Object.assign(user, {
        name: cleanName, lat, lng, slack, pending: null, lastSeen: now, lastLocationAt: now,
      });
      return user;
    }
    user = {
      token: randomHex(24), // segredo do cliente
      id: randomHex(6), // identificador público, usado em bloquear/denunciar
      name: cleanName,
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
    };
    this.users.set(user.token, user);
    this.byId.set(user.id, user);
    return user;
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

  postMessage(user, text) {
    const clean = cleanText(text, this.cfg.maxMessageLength);
    if (!clean) throw new VizinError('Mensagem vazia.');
    const now = this.now();
    if (now - user.lastMessageAt < this.cfg.minMessageIntervalMs) {
      throw new VizinError('Calma, uma de cada vez.');
    }
    user.lastMessageAt = now;
    user.lastSeen = now;
    const msg = {
      id: randomHex(8),
      author: user,
      authorName: user.name,
      text: clean,
      lat: user.lat,
      lng: user.lng,
      slack: user.slack, // a imprecisão do autor viaja junto com a mensagem
      createdAt: now,
    };
    this.messages.set(msg.id, msg);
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
    return tiers.find((tier) => nearest <= tier) ?? tiers[tiers.length - 1];
  }

  /** Tudo o que um usuário pode saber agora. Nunca inclui coordenadas. */
  viewFor(user) {
    const radius = this.radiusFor(user);
    // Quantas pessoas com o app aberto há em cada círculo (círculos aninhados: 1 km inclui 500 m).
    const tierCounts = this.cfg.radiusTiers.map(() => 0);
    let nearby = 0;
    for (const other of this.users.values()) {
      if (other === user || other.connections === 0 || user.blocked.has(other.id)) continue;
      const gap = this.gap(user, other);
      if (gap <= radius) nearby += 1;
      this.cfg.radiusTiers.forEach((tier, i) => {
        if (gap <= tier) tierCounts[i] += 1;
      });
    }
    const tiers = this.cfg.radiusTiers.map((tier, i) => ({ radius: tier, nearby: tierCounts[i] }));
    const expiresBefore = this.now() - this.cfg.messageTtlMs;
    const messages = [];
    for (const msg of this.messages.values()) {
      if (msg.createdAt <= expiresBefore || !this.canSee(user, msg)) continue;
      if (this.gap(user, msg) <= radius) messages.push(msg);
    }
    const mode = user.radiusPref === null ? 'auto' : 'fixed';
    return { radius, baseRadius: this.baseRadius, mode, nearby, tiers, messages };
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
      }
    }
  }
}

/** Formato que vai para o cliente: sem coordenadas, sem token. */
function messageDto(msg, viewer) {
  return {
    id: msg.id,
    authorId: msg.author.id,
    name: msg.authorName,
    text: msg.text,
    at: msg.createdAt,
    mine: msg.author === viewer,
  };
}

module.exports = { Vizin, VizinError, DEFAULTS, distanceMeters, messageDto };
