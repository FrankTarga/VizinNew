'use strict';
// Cliente do Vizin. Envia nome e posição; recebe só o que o servidor
// decidiu que esta pessoa pode ver. Nenhuma coordenada de outra pessoa chega aqui.

(() => {
  const params = new URLSearchParams(location.search);
  // ?dev: cada aba é uma pessoa diferente e a posição é simulada (&lat=..&lng=..).
  const DEV = params.has('dev');
  const store = DEV ? sessionStorage : localStorage;
  const $ = (id) => document.getElementById(id);

  const els = {
    join: $('join'), joinForm: $('join-form'), name: $('name'), joinBtn: $('join-btn'), joinError: $('join-error'),
    chat: $('chat'), presence: $('presence'), radius: $('radius'), banner: $('banner'), status: $('status'), gps: $('gps'),
    feed: $('feed'), empty: $('empty'), list: $('messages'), composer: $('composer'), text: $('text'),
    devbar: $('devbar'), sheet: $('sheet'), sheetTitle: $('sheet-title'), toast: $('toast'),
    radiusMode: $('radius-mode'), radiusValue: $('radius-value'), range: $('range'),
    reachHint: $('reach-hint'), avatarPick: $('avatar-pick'), typing: $('typing'),
    replybar: $('replybar'), replybarName: $('replybar-name'), replybarQuote: $('replybar-quote'),
    sheetReact: $('sheet-react'), sheetReply: $('sheet-reply'), sheetBlock: $('sheet-block'), sheetReport: $('sheet-report'),
  };

  // Alcance escolhido: 'auto' ou '100' | '500' | '1000' (guardado no aparelho).
  const RADIUS_CHOICES = ['auto', '100', '500', '1000'];
  const savedRadius = store.getItem('vizin.radius');

  // Mesmas listas do servidor (src/core.js).
  const AVATARS = ['🦊', '🐼', '🐸', '🐙', '🦄', '🐝', '🐢', '🦉', '🐳', '🌵', '🍕', '⚡', '🌻', '🎸', '👾', '🚀'];
  const REACTIONS = ['👍', '😂', '❤️', '😮'];
  const savedAvatar = store.getItem('vizin.avatar');
  const APP_TITLE = document.title;

  const state = {
    name: '',
    avatar: AVATARS.includes(savedAvatar) ? savedAvatar : AVATARS[Math.floor(Math.random() * AVATARS.length)],
    replyTo: null, // { id, name, text } da mensagem que estou respondendo
    lastTypingSent: 0,
    knownIds: new Set(), // mensagens que já passaram por aqui (não contam de novo como não lidas)
    unread: 0,
    radiusPref: RADIUS_CHOICES.includes(savedRadius) ? savedRadius : 'auto',
    meta: null, // último { radius, baseRadius, mode, nearby, tiers } do servidor
    ws: null,
    welcomed: false,
    retry: 0,
    reconnectTimer: null,
    lastRecv: 0, // quando chegou a última mensagem do servidor
    pos: null, // { lat, lng, acc }
    lastSentPos: null,
    lastLocAt: 0,
    locTimer: null,
    messages: new Map(),
    // Mensagens que eu escrevi e o servidor ainda não confirmou: { cid, text, inflightAt }.
    // Ficam na tela como "enviando…" e são reenviadas depois de reconectar.
    outbox: [],
    outboxTimer: null,
    lastMsgSentAt: 0,
    sheetTarget: null,
  };

  const newCid = () =>
    (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

  // ---------- utilidades ----------

  function distance(a, b) {
    const R = 6371000;
    const rad = (d) => (d * Math.PI) / 180;
    const h =
      Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
      Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  const fmtRadius = (m) => (m >= 1000 ? `${(m / 1000).toLocaleString('pt-BR')} km` : `${m} m`);

  function fmtTime(at) {
    const diff = Date.now() - at;
    if (diff < 60_000) return 'agora';
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} min`;
    return new Date(at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  }

  function hueOf(id) {
    let h = 0;
    for (const c of id) h = (h * 31 + c.charCodeAt(0)) % 360;
    return h;
  }

  let toastTimer;
  function toast(text) {
    els.toast.textContent = text;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (els.toast.hidden = true), 2800);
  }

  // ---------- localização ----------

  function locationError(err) {
    if (err && err.code === 1) {
      return 'O Vizin precisa da sua localização para achar quem está perto. Libere o acesso nas configurações do navegador e tente de novo.';
    }
    if (err && err.code === 3) return 'Demorou para achar sua localização. Tente de novo, de preferência ao ar livre.';
    return 'Não consegui achar sua localização. Tente de novo.';
  }

  const GOOD_ACCURACY = 100; // metros
  const FIRST_FIX_WAIT_MS = 8000;

  function renderGps() {
    const acc = state.pos && state.pos.acc;
    const bad = typeof acc === 'number' && acc > GOOD_ACCURACY;
    els.gps.hidden = !bad;
    if (bad) {
      els.gps.textContent = `GPS impreciso (±${fmtRadius(Math.round(acc))}). Perto de uma janela ou ao ar livre ele melhora.`;
    }
  }

  // Vale reenviar se a pessoa andou ou se o GPS ficou bem mais preciso.
  function worthSending(pos, sent) {
    if (!sent) return true;
    if (distance(pos, sent) > 10) return true;
    return sent.acc - pos.acc > 20;
  }

  /**
   * Começa a acompanhar o GPS. A primeira leitura costuma ser grosseira,
   * então espera até ~8 s por uma com precisão boa antes de entrar.
   */
  function startLocation() {
    if (DEV) {
      state.pos = {
        lat: parseFloat(params.get('lat')) || -23.5503,
        lng: parseFloat(params.get('lng')) || -46.6339,
        acc: parseFloat(params.get('acc')) || 10,
      };
      els.devbar.hidden = false;
      renderGps();
      return Promise.resolve();
    }
    if (!('geolocation' in navigator)) {
      return Promise.reject(new Error('Este navegador não informa localização.'));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      const settle = () => {
        if (settled || !state.pos) return;
        settled = true;
        clearTimeout(waitTimer);
        resolve();
      };
      // Sem leitura boa no prazo, segue com a melhor que tiver (ou com a próxima que chegar).
      const waitTimer = setTimeout(() => {
        timedOut = true;
        settle();
      }, FIRST_FIX_WAIT_MS);

      navigator.geolocation.watchPosition(
        (p) => {
          const next = { lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy };
          // Antes de entrar, nunca troca uma leitura por outra pior.
          if (!settled && state.pos && next.acc > state.pos.acc) return;
          state.pos = next;
          renderGps();
          if (!settled) {
            if (next.acc <= GOOD_ACCURACY || timedOut) settle();
          } else if (worthSending(state.pos, state.lastSentPos)) {
            queueLocation();
          }
        },
        (err) => {
          if (!settled && !state.pos) {
            settled = true;
            clearTimeout(waitTimer);
            reject(new Error(locationError(err)));
          }
        },
        { enableHighAccuracy: true, maximumAge: 0, timeout: 20_000 },
      );
    });
  }

  // O servidor aplica no máximo uma posição a cada 2 s (as demais esperam a vez).
  function queueLocation() {
    if (state.locTimer) return;
    const wait = Math.max(0, state.lastLocAt + 2500 - Date.now());
    state.locTimer = setTimeout(() => {
      state.locTimer = null;
      if (!state.welcomed || !state.pos) return;
      send({ t: 'loc', lat: state.pos.lat, lng: state.pos.lng, acc: state.pos.acc });
      state.lastSentPos = state.pos;
      state.lastLocAt = Date.now();
    }, wait);
  }

  function devMove(dir) {
    const step = dir === 'far' ? 2000 : 50;
    const dLat = step / 111_320;
    const dLng = step / (111_320 * Math.cos((state.pos.lat * Math.PI) / 180));
    const delta = { n: [dLat, 0], s: [-dLat, 0], e: [0, dLng], w: [0, -dLng], far: [dLat, 0] }[dir];
    state.pos = { ...state.pos, lat: state.pos.lat + delta[0], lng: state.pos.lng + delta[1] };
    queueLocation();
  }

  // ---------- conexão ----------

  function send(data) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(data));
  }

  // ---------- fila de envio ----------
  // Uma mensagem por vez, com espaço de 800 ms (o servidor recusa mais rápido que 700 ms).
  // Cada uma leva um cid; o servidor confirma com 'ack' e ignora reenvios do mesmo cid.

  const SEND_SPACING_MS = 800;
  const ACK_TIMEOUT_MS = 8000;

  function flushOutbox() {
    clearTimeout(state.outboxTimer);
    state.outboxTimer = null;
    if (!state.welcomed || state.outbox.some((i) => i.inflightAt)) return;
    const item = state.outbox[0];
    if (!item) return;
    const wait = state.lastMsgSentAt + SEND_SPACING_MS - Date.now();
    if (wait > 0) {
      state.outboxTimer = setTimeout(flushOutbox, wait);
      return;
    }
    item.inflightAt = Date.now();
    state.lastMsgSentAt = item.inflightAt;
    send({ t: 'msg', text: item.text, cid: item.cid, replyTo: item.replyTo ? item.replyTo.id : undefined });
    // Sem confirmação no prazo: confere a conexão (se estiver morta, reconecta e reenvia).
    setTimeout(() => {
      if (state.outbox.includes(item) && item.inflightAt) {
        item.inflightAt = 0;
        checkConnection();
        flushOutbox();
      }
    }, ACK_TIMEOUT_MS);
  }

  function confirmSent(cid) {
    const before = state.outbox.length;
    state.outbox = state.outbox.filter((i) => i.cid !== cid);
    if (state.outbox.length !== before) {
      render();
      flushOutbox();
    }
  }

  function sendFailed(cid, message, retry) {
    const item = state.outbox.find((i) => i.cid === cid);
    if (!item) return;
    if (retry) {
      // Rápido demais: tenta de novo daqui a pouco, sem perder nada.
      item.inflightAt = 0;
      state.lastMsgSentAt = Date.now();
      flushOutbox();
      return;
    }
    state.outbox = state.outbox.filter((i) => i !== item);
    if (!els.text.value) els.text.value = item.text; // devolve o texto para corrigir
    render();
    toast(message);
    flushOutbox();
  }

  function connect() {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    state.ws = ws;
    state.lastRecv = Date.now();
    ws.onopen = () => {
      state.lastRecv = Date.now();
      send({
        t: 'hello',
        token: store.getItem('vizin.token') || undefined,
        name: state.name,
        lat: state.pos.lat,
        lng: state.pos.lng,
        acc: state.pos.acc,
        radius: radiusValue(state.radiusPref),
        avatar: state.avatar,
      });
    };
    ws.onmessage = (e) => {
      state.lastRecv = Date.now(); // qualquer coisa do servidor prova que a conexão vive
      let data;
      try {
        data = JSON.parse(e.data);
      } catch {
        return;
      }
      onServer(data);
    };
    ws.onclose = () => {
      if (state.ws !== ws) return; // conexão já substituída
      state.welcomed = false;
      els.status.hidden = false;
      const delay = Math.min(15_000, 1000 * 2 ** state.retry++);
      state.reconnectTimer = setTimeout(connect, delay);
    };
  }

  /** Descarta a conexão atual (mesmo que pareça aberta) e abre outra já. */
  function reconnectNow() {
    if (!state.joined) return;
    const old = state.ws;
    state.ws = null; // antes do close(), para o onclose antigo não agendar outra
    state.welcomed = false;
    els.status.hidden = false;
    if (old) {
      try {
        old.close();
      } catch {}
    }
    state.retry = 0;
    connect();
  }

  /**
   * No celular, depois de bloquear a tela, a conexão pode morrer sem avisar.
   * Manda um ping; se nada voltar em 5 s, reconecta.
   */
  function checkConnection() {
    if (!state.joined) return;
    const ws = state.ws;
    if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      if (!state.reconnectTimer) reconnectNow();
      return;
    }
    if (ws.readyState === WebSocket.CONNECTING) {
      if (Date.now() - state.lastRecv > 15_000) reconnectNow();
      return;
    }
    const sentAt = Date.now();
    send({ t: 'ping' });
    setTimeout(() => {
      if (state.ws === ws && state.lastRecv < sentAt) reconnectNow();
    }, 5000);
  }

  function onServer(data) {
    switch (data.t) {
      case 'welcome':
        state.welcomed = true;
        state.retry = 0;
        state.lastSentPos = state.pos;
        state.lastLocAt = Date.now();
        store.setItem('vizin.token', data.token);
        els.status.hidden = true;
        state.messages.clear(); // o servidor reenvia tudo o que ainda está visível
        render();
        // Reenvia o que ficou sem confirmação (o servidor ignora o que já recebeu).
        for (const item of state.outbox) item.inflightAt = 0;
        flushOutbox();
        break;
      case 'meta':
        renderMeta(data);
        renderTyping(data.typing);
        break;
      case 'add':
        for (const m of data.messages) {
          state.messages.set(m.id, m);
          if (m.cid) state.outbox = state.outbox.filter((i) => i.cid !== m.cid);
          // Nova de verdade (não é reenvio depois de reconectar) e chegou com o app em segundo plano.
          if (!m.mine && !state.knownIds.has(m.id) && document.visibilityState !== 'visible') state.unread += 1;
          state.knownIds.add(m.id);
        }
        renderUnread();
        render(data.messages.some((m) => m.mine));
        flushOutbox(); // a confirmada saiu da fila: manda a próxima
        break;
      case 'update':
        for (const m of data.messages) if (state.messages.has(m.id)) state.messages.set(m.id, m);
        render();
        if (state.sheetTarget) renderSheet(); // reações mudaram com o menu aberto
        break;
      case 'ack':
        confirmSent(data.cid);
        break;
      case 'remove':
        for (const id of data.ids) state.messages.delete(id);
        render();
        break;
      case 'error':
        if (!state.welcomed) {
          showJoin(data.message);
        } else if (data.cid) {
          sendFailed(data.cid, data.message, data.retry);
        } else {
          toast(data.message);
        }
        break;
      default:
        break;
    }
  }

  // ---------- telas ----------

  function showJoin(error) {
    const ws = state.ws;
    state.ws = null;
    state.joined = false;
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
    if (ws) ws.close();
    els.chat.hidden = true;
    els.join.hidden = false;
    els.joinBtn.disabled = false;
    els.joinBtn.textContent = 'Entrar';
    els.joinError.textContent = error || '';
  }

  const vizinsLabel = (n) => (n === 1 ? '1 vizin' : `${n} vizins`);

  function renderMeta(meta) {
    state.meta = meta;
    const { radius, baseRadius, nearby } = meta;
    const auto = (meta.mode || 'auto') === 'auto';
    els.presence.textContent = nearby === 0 ? 'Só você por aqui' : `${vizinsLabel(nearby)} por perto`;
    els.radiusValue.textContent = fmtRadius(radius);
    els.radiusMode.hidden = !auto;
    // O aviso de "raio ampliado" só faz sentido quando quem ampliou foi o automático.
    const expanded = auto && radius > baseRadius;
    els.banner.hidden = !expanded;
    if (expanded) {
      els.banner.textContent = `Ninguém a ${fmtRadius(baseRadius)} nos últimos 15 min. Raio ampliado para ${fmtRadius(radius)}.`;
    }
    renderReachHint(meta);
    renderRange();
  }

  /**
   * Vizins perto o bastante para conversar, mas fora da conversa por escolha de alcance
   * (vale o menor quando os dois escolhem). Explica por que alguém "sumiu".
   */
  function renderReachHint({ radius, outOfReach }) {
    // Só números entram no texto (ele vai para innerHTML por causa do negrito).
    const mine = Math.max(0, Math.floor(Number(outOfReach && outOfReach.mine) || 0));
    const theirs = Math.max(0, Math.floor(Number(outOfReach && outOfReach.theirs) || 0));
    radius = Number(radius) || 0;
    els.reachHint.hidden = mine === 0 && theirs === 0;
    if (els.reachHint.hidden) return;

    const parts = [];
    if (mine > 0) {
      const verb = mine === 1 ? 'está' : 'estão';
      parts.push(`${vizinsLabel(mine)} ${verb} além do seu alcance de ${fmtRadius(radius)}. <strong>Toque para ampliar.</strong>`);
    }
    if (theirs > 0) {
      parts.push(
        theirs === 1
          ? '1 vizin por perto escolheu um alcance menor e está fora da conversa.'
          : `${theirs} vizins por perto escolheram um alcance menor e estão fora da conversa.`,
      );
    }
    els.reachHint.innerHTML = parts.join(' '); // só texto montado aqui, sem nada vindo de usuários
  }

  // ---------- alcance: círculos aninhados ----------

  const radiusValue = (pref) => (pref === 'auto' ? 'auto' : Number(pref));

  function renderRange() {
    const meta = state.meta;
    const counts = new Map(((meta && meta.tiers) || []).map((t) => [String(t.radius), t.nearby]));
    for (const ring of els.range.querySelectorAll('.ring')) {
      const r = ring.dataset.radius;
      const n = counts.get(r) ?? 0;
      const label = fmtRadius(Number(r));
      // O círculo de dentro é pequeno: número na linha de baixo.
      ring.querySelector('.ring-label').textContent = r === '100' ? `${label}\n${n}` : `${label} · ${n}`;
      ring.setAttribute('aria-label', `${label}, ${vizinsLabel(n)}`);
      ring.setAttribute('aria-pressed', String(state.radiusPref === r));
      // No automático, marca (tracejado) o círculo que está em uso agora.
      ring.classList.toggle('current', state.radiusPref === 'auto' && meta && String(meta.radius) === r);
    }
    els.range.querySelector('.range-auto').setAttribute('aria-pressed', String(state.radiusPref === 'auto'));
  }

  function openRange() {
    renderRange();
    els.range.hidden = false;
    els.radius.setAttribute('aria-expanded', 'true');
    const selected = els.range.querySelector('[aria-pressed="true"]');
    if (selected) selected.focus();
  }

  function closeRange() {
    if (els.range.hidden) return;
    els.range.hidden = true;
    els.radius.setAttribute('aria-expanded', 'false');
    els.radius.focus();
  }

  function chooseRadius(pref) {
    if (!RADIUS_CHOICES.includes(pref)) return;
    state.radiusPref = pref;
    store.setItem('vizin.radius', pref);
    send({ t: 'radius', value: radiusValue(pref) });
    renderRange();
    closeRange();
    toast(pref === 'auto' ? 'Alcance automático.' : `Alcance: ${fmtRadius(Number(pref))}.`);
  }

  function render(forceScroll = false) {
    const feed = els.feed;
    const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
    const list = [...state.messages.values()].sort((a, b) => a.at - b.at);
    const frag = document.createDocumentFragment();
    let prev = null;

    for (const m of list) {
      const li = document.createElement('li');
      li.className = 'msg' + (m.mine ? ' mine' : '');
      li.dataset.id = m.id;
      const firstOfGroup = !prev || prev.authorId !== m.authorId;
      if (firstOfGroup) li.classList.add('first');

      if (firstOfGroup && !m.mine) {
        const who = document.createElement('span');
        who.className = 'who';
        who.style.setProperty('--hue', hueOf(m.authorId));
        if (m.avatar) {
          const avatar = document.createElement('span');
          avatar.className = 'avatar';
          avatar.setAttribute('aria-hidden', 'true');
          avatar.textContent = m.avatar;
          who.append(avatar);
        }
        const name = document.createElement('span');
        name.className = 'name';
        name.textContent = m.name;
        who.append(name);
        li.append(who);
      }

      // Toda mensagem abre o menu (reagir, responder; nas dos outros também bloquear/denunciar).
      const bubble = document.createElement('button');
      bubble.type = 'button';
      bubble.className = 'bubble';
      bubble.dataset.id = m.id;
      bubble.setAttribute('aria-label', `${m.mine ? 'Você' : m.name}: ${m.text}. Toque para reagir ou responder.`);
      if (m.reply) bubble.append(quoteEl(m.reply));
      const text = document.createElement('span');
      text.textContent = m.text;
      const time = document.createElement('time');
      time.dateTime = new Date(m.at).toISOString();
      time.dataset.at = m.at;
      time.textContent = fmtTime(m.at);
      bubble.append(text, time);
      li.append(bubble);

      if (m.reactions && m.reactions.length) {
        const row = document.createElement('div');
        row.className = 'reactions';
        for (const r of m.reactions) {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'chip';
          chip.dataset.id = m.id;
          chip.dataset.emoji = r.emoji;
          chip.setAttribute('aria-pressed', String(r.mine));
          chip.setAttribute('aria-label', `${r.emoji} ${r.count}${r.mine ? ', inclusive você' : ''}`);
          chip.textContent = `${r.emoji} ${r.count}`;
          row.append(chip);
        }
        li.append(row);
      }

      frag.append(li);
      prev = m;
    }

    // Minhas mensagens ainda não confirmadas, no fim da conversa.
    for (const item of state.outbox) {
      const li = document.createElement('li');
      li.className = 'msg mine pending';
      if (!prev || !prev.mine) li.classList.add('first');
      const bubble = document.createElement('div');
      bubble.className = 'bubble';
      if (item.replyTo) bubble.append(quoteEl(item.replyTo));
      const text = document.createElement('span');
      text.textContent = item.text;
      const status = document.createElement('time');
      status.textContent = 'enviando…';
      bubble.append(text, status);
      li.append(bubble);
      frag.append(li);
      prev = { mine: true };
    }

    els.list.replaceChildren(frag);
    els.empty.hidden = list.length + state.outbox.length > 0;
    if (forceScroll || nearBottom) feed.scrollTop = feed.scrollHeight;
  }

  /** Citação mostrada dentro de uma resposta (ou na barra "Respondendo a…"). */
  function quoteEl(reply) {
    const q = document.createElement('span');
    q.className = 'quote';
    q.dataset.quote = reply.id;
    if (!reply.name) {
      q.classList.add('gone');
      q.textContent = 'Mensagem indisponível';
      return q;
    }
    const original = state.messages.get(reply.id);
    if (original) q.style.setProperty('--qhue', hueOf(original.authorId));
    const name = document.createElement('b');
    name.textContent = reply.name;
    const text = document.createElement('span');
    text.textContent = reply.text;
    q.append(name, text);
    return q;
  }

  /** Toca na citação: rola até a mensagem original e pisca, se ela ainda estiver na tela. */
  function jumpTo(id) {
    const li = els.list.querySelector(`li[data-id="${CSS.escape(id)}"]`);
    if (!li) {
      toast('A mensagem original não está mais aqui.');
      return;
    }
    li.scrollIntoView({ behavior: 'smooth', block: 'center' });
    li.classList.add('flash');
    setTimeout(() => li.classList.remove('flash'), 1200);
  }

  function renderTyping(names) {
    const list = Array.isArray(names) ? names.filter((n) => typeof n === 'string') : [];
    els.typing.hidden = list.length === 0;
    if (!list.length) return;
    els.typing.textContent =
      list.length === 1
        ? `${list[0]} está digitando…`
        : list.length === 2
          ? `${list[0]} e ${list[1]} estão digitando…`
          : `${list.length} vizins estão digitando…`;
  }

  /** Não lidas: no título da aba e no ícone do app instalado (quando o aparelho suporta). */
  function renderUnread() {
    const n = state.unread;
    document.title = n > 0 ? `(${n}) ${APP_TITLE}` : APP_TITLE;
    if ('setAppBadge' in navigator) {
      (n > 0 ? navigator.setAppBadge(n) : navigator.clearAppBadge()).catch(() => {});
    }
  }

  function refreshTimes() {
    for (const t of els.list.querySelectorAll('time')) t.textContent = fmtTime(Number(t.dataset.at));
  }

  // ---------- ações ----------

  function openSheet(msgId) {
    if (!state.messages.has(msgId)) return;
    state.sheetTarget = msgId;
    renderSheet();
    els.sheet.hidden = false;
  }

  function renderSheet() {
    const m = state.messages.get(state.sheetTarget);
    if (!m) {
      closeSheet(); // a mensagem sumiu (expirou ou saiu do alcance) com o menu aberto
      return;
    }
    els.sheetTitle.textContent = m.mine ? 'Sua mensagem' : m.name;
    const mineReactions = new Set((m.reactions || []).filter((r) => r.mine).map((r) => r.emoji));
    els.sheetReact.replaceChildren(
      ...REACTIONS.map((emoji) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.dataset.emoji = emoji;
        b.textContent = emoji;
        b.setAttribute('aria-pressed', String(mineReactions.has(emoji)));
        b.setAttribute('aria-label', `Reagir com ${emoji}`);
        return b;
      }),
    );
    // Não dá para bloquear nem denunciar a si mesmo.
    els.sheetBlock.hidden = m.mine;
    els.sheetReport.hidden = m.mine;
  }

  function closeSheet() {
    els.sheet.hidden = true;
    state.sheetTarget = null;
  }

  function react(msgId, emoji) {
    if (!state.welcomed) {
      toast('Sem conexão. Tente de novo em instantes.');
      return;
    }
    send({ t: 'react', id: msgId, emoji });
  }

  function startReply(msgId) {
    const m = state.messages.get(msgId);
    if (!m) return;
    state.replyTo = { id: m.id, name: m.mine ? 'você' : m.name, text: m.text.slice(0, 120) };
    els.replybarName.textContent = `Respondendo a ${state.replyTo.name}`;
    els.replybarQuote.textContent = state.replyTo.text;
    els.replybar.hidden = false;
    els.text.focus();
  }

  function cancelReply() {
    state.replyTo = null;
    els.replybar.hidden = true;
  }

  els.joinForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = els.name.value.trim();
    if (!name) return;
    state.name = name;
    store.setItem('vizin.name', name);
    els.joinError.textContent = '';
    els.joinBtn.disabled = true;
    els.joinBtn.textContent = 'Procurando você…';
    try {
      if (!state.pos) await startLocation();
    } catch (err) {
      showJoin(err.message);
      return;
    }
    els.join.hidden = true;
    els.chat.hidden = false;
    state.joined = true;
    connect();
    els.text.focus();
  });

  els.composer.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = els.text.value.trim();
    if (!text) return;
    // Entra na fila mesmo sem conexão: sai assim que reconectar.
    state.outbox.push({ cid: newCid(), text, inflightAt: 0, replyTo: state.replyTo });
    els.text.value = '';
    cancelReply();
    state.lastTypingSent = 0;
    render(true);
    flushOutbox();
  });

  // Avisa "estou digitando" no máximo a cada 2,5 s (o servidor mostra por 6 s).
  els.text.addEventListener('input', () => {
    if (!els.text.value.trim() || !state.welcomed) return;
    if (Date.now() - state.lastTypingSent < 2500) return;
    state.lastTypingSent = Date.now();
    send({ t: 'typing' });
  });

  els.list.addEventListener('click', (e) => {
    const quote = e.target.closest('.quote');
    if (quote && !quote.classList.contains('gone')) {
      jumpTo(quote.dataset.quote);
      return;
    }
    const chip = e.target.closest('.chip');
    if (chip) {
      react(chip.dataset.id, chip.dataset.emoji);
      return;
    }
    const bubble = e.target.closest('button.bubble');
    if (bubble) openSheet(bubble.dataset.id);
  });

  els.sheetReact.addEventListener('click', (e) => {
    const b = e.target.closest('[data-emoji]');
    if (!b || !state.sheetTarget) return;
    react(state.sheetTarget, b.dataset.emoji);
    closeSheet();
  });

  els.sheetReply.addEventListener('click', () => {
    const id = state.sheetTarget;
    closeSheet();
    startReply(id);
  });

  $('replybar-cancel').addEventListener('click', cancelReply);

  els.sheetBlock.addEventListener('click', () => {
    const m = state.messages.get(state.sheetTarget);
    closeSheet();
    if (!m) return;
    send({ t: 'block', id: m.authorId });
    toast(`${m.name} bloqueado. Você não verá mais as mensagens.`);
  });

  els.sheetReport.addEventListener('click', () => {
    const m = state.messages.get(state.sheetTarget);
    closeSheet();
    if (!m) return;
    send({ t: 'report', id: m.authorId });
    toast(`Denúncia enviada. ${m.name} também foi bloqueado.`);
  });

  $('sheet-cancel').addEventListener('click', closeSheet);
  els.sheet.addEventListener('click', (e) => {
    if (e.target === els.sheet) closeSheet();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!els.sheet.hidden) closeSheet();
    else if (!els.range.hidden) closeRange();
    else if (!els.replybar.hidden) cancelReply();
  });

  els.radius.addEventListener('click', () => {
    if (els.range.hidden) openRange();
    else closeRange();
  });
  els.reachHint.addEventListener('click', openRange);
  els.range.addEventListener('click', (e) => {
    if (e.target === els.range) {
      closeRange(); // toque fora do cartão
      return;
    }
    const option = e.target.closest('[data-radius]');
    if (option) chooseRadius(option.dataset.radius);
  });

  els.devbar.addEventListener('click', (e) => {
    const dir = e.target.dataset && e.target.dataset.move;
    if (dir) devMove(dir);
  });

  // ---------- início ----------

  els.name.value = store.getItem('vizin.name') || '';

  // Seletor de avatar na entrada (grupo de opções: setas mudam a escolha).
  function renderAvatarPick() {
    els.avatarPick.replaceChildren(
      ...AVATARS.map((emoji) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = emoji;
        b.dataset.avatar = emoji;
        const selected = emoji === state.avatar;
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', String(selected));
        b.setAttribute('aria-label', `Avatar ${emoji}`);
        b.tabIndex = selected ? 0 : -1;
        return b;
      }),
    );
  }
  function chooseAvatar(emoji, focus) {
    if (!AVATARS.includes(emoji)) return;
    state.avatar = emoji;
    store.setItem('vizin.avatar', emoji);
    renderAvatarPick();
    if (focus) els.avatarPick.querySelector('[aria-checked="true"]').focus();
  }
  els.avatarPick.addEventListener('click', (e) => {
    const b = e.target.closest('[data-avatar]');
    if (b) chooseAvatar(b.dataset.avatar, false);
  });
  els.avatarPick.addEventListener('keydown', (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const i = AVATARS.indexOf(state.avatar);
    chooseAvatar(AVATARS[(i + step + AVATARS.length) % AVATARS.length], true);
  });
  renderAvatarPick();

  setInterval(refreshTimes, 30_000);
  setInterval(checkConnection, 20_000);
  // Voltou para o app ou a internet voltou: confere a conexão na hora e zera as não lidas.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    checkConnection();
    state.unread = 0;
    renderUnread();
  });
  window.addEventListener('online', checkConnection);

  if ('serviceWorker' in navigator && !DEV) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
})();
