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
    chat: $('chat'), presence: $('presence'), radius: $('radius'), banner: $('banner'), status: $('status'),
    feed: $('feed'), empty: $('empty'), list: $('messages'), composer: $('composer'), text: $('text'),
    devbar: $('devbar'), sheet: $('sheet'), sheetTitle: $('sheet-title'), toast: $('toast'),
  };

  const state = {
    name: '',
    ws: null,
    welcomed: false,
    retry: 0,
    pos: null,
    lastSentPos: null,
    lastLocAt: 0,
    locTimer: null,
    messages: new Map(),
    sheetTarget: null,
  };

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

  function startLocation() {
    if (DEV) {
      state.pos = {
        lat: parseFloat(params.get('lat')) || -23.5503,
        lng: parseFloat(params.get('lng')) || -46.6339,
      };
      els.devbar.hidden = false;
      return Promise.resolve();
    }
    if (!('geolocation' in navigator)) {
      return Promise.reject(new Error('Este navegador não informa localização.'));
    }
    return new Promise((resolve, reject) => {
      let first = true;
      navigator.geolocation.watchPosition(
        (p) => {
          state.pos = { lat: p.coords.latitude, lng: p.coords.longitude };
          if (first) {
            first = false;
            resolve();
          } else if (!state.lastSentPos || distance(state.pos, state.lastSentPos) > 10) {
            queueLocation();
          }
        },
        (err) => {
          if (first) {
            first = false;
            reject(new Error(locationError(err)));
          }
        },
        { enableHighAccuracy: true, maximumAge: 10_000, timeout: 20_000 },
      );
    });
  }

  // O servidor aceita no máximo uma posição a cada 2 s; espaçamos os envios.
  function queueLocation() {
    if (state.locTimer) return;
    const wait = Math.max(0, state.lastLocAt + 2500 - Date.now());
    state.locTimer = setTimeout(() => {
      state.locTimer = null;
      if (!state.welcomed || !state.pos) return;
      send({ t: 'loc', lat: state.pos.lat, lng: state.pos.lng });
      state.lastSentPos = state.pos;
      state.lastLocAt = Date.now();
    }, wait);
  }

  function devMove(dir) {
    const step = dir === 'far' ? 2000 : 50;
    const dLat = step / 111_320;
    const dLng = step / (111_320 * Math.cos((state.pos.lat * Math.PI) / 180));
    const delta = { n: [dLat, 0], s: [-dLat, 0], e: [0, dLng], w: [0, -dLng], far: [dLat, 0] }[dir];
    state.pos = { lat: state.pos.lat + delta[0], lng: state.pos.lng + delta[1] };
    queueLocation();
  }

  // ---------- conexão ----------

  function send(data) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(data));
  }

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    state.ws = ws;
    ws.onopen = () => {
      send({
        t: 'hello',
        token: store.getItem('vizin.token') || undefined,
        name: state.name,
        lat: state.pos.lat,
        lng: state.pos.lng,
      });
    };
    ws.onmessage = (e) => {
      let data;
      try {
        data = JSON.parse(e.data);
      } catch {
        return;
      }
      onServer(data);
    };
    ws.onclose = () => {
      if (state.ws !== ws) return;
      state.welcomed = false;
      els.status.hidden = false;
      const delay = Math.min(15_000, 1000 * 2 ** state.retry++);
      setTimeout(connect, delay);
    };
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
        break;
      case 'meta':
        renderMeta(data);
        break;
      case 'add':
        for (const m of data.messages) state.messages.set(m.id, m);
        render(data.messages.some((m) => m.mine));
        break;
      case 'remove':
        for (const id of data.ids) state.messages.delete(id);
        render();
        break;
      case 'error':
        if (!state.welcomed) {
          showJoin(data.message);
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
    if (ws) ws.close();
    els.chat.hidden = true;
    els.join.hidden = false;
    els.joinBtn.disabled = false;
    els.joinBtn.textContent = 'Entrar';
    els.joinError.textContent = error || '';
  }

  function renderMeta({ radius, baseRadius, nearby }) {
    els.presence.textContent =
      nearby === 0 ? 'Só você por aqui' : nearby === 1 ? '1 vizin por perto' : `${nearby} vizins por perto`;
    els.radius.textContent = fmtRadius(radius);
    const expanded = radius > baseRadius;
    els.banner.hidden = !expanded;
    if (expanded) {
      els.banner.textContent = `Ninguém a ${fmtRadius(baseRadius)} nos últimos 15 min. Raio ampliado para ${fmtRadius(radius)}.`;
    }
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
      const firstOfGroup = !prev || prev.authorId !== m.authorId;
      if (firstOfGroup) li.classList.add('first');

      if (firstOfGroup && !m.mine) {
        const name = document.createElement('span');
        name.className = 'name';
        name.style.setProperty('--hue', hueOf(m.authorId));
        name.textContent = m.name;
        li.append(name);
      }

      const bubble = document.createElement(m.mine ? 'div' : 'button');
      bubble.className = 'bubble';
      if (!m.mine) {
        bubble.type = 'button';
        bubble.dataset.author = m.authorId;
        bubble.dataset.name = m.name;
        bubble.setAttribute('aria-label', `${m.name}: ${m.text}. Toque para opções.`);
      }
      const text = document.createElement('span');
      text.textContent = m.text;
      const time = document.createElement('time');
      time.dateTime = new Date(m.at).toISOString();
      time.dataset.at = m.at;
      time.textContent = fmtTime(m.at);
      bubble.append(text, time);
      li.append(bubble);
      frag.append(li);
      prev = m;
    }

    els.list.replaceChildren(frag);
    els.empty.hidden = list.length > 0;
    if (forceScroll || nearBottom) feed.scrollTop = feed.scrollHeight;
  }

  function refreshTimes() {
    for (const t of els.list.querySelectorAll('time')) t.textContent = fmtTime(Number(t.dataset.at));
  }

  // ---------- ações ----------

  function openSheet(authorId, name) {
    state.sheetTarget = { authorId, name };
    els.sheetTitle.textContent = name;
    els.sheet.hidden = false;
  }

  function closeSheet() {
    els.sheet.hidden = true;
    state.sheetTarget = null;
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
    connect();
    els.text.focus();
  });

  els.composer.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = els.text.value.trim();
    if (!text) return;
    if (!state.welcomed) {
      toast('Sem conexão. Tentando de novo…');
      return;
    }
    send({ t: 'msg', text });
    els.text.value = '';
  });

  els.list.addEventListener('click', (e) => {
    const bubble = e.target.closest('button.bubble');
    if (bubble) openSheet(bubble.dataset.author, bubble.dataset.name);
  });

  $('sheet-block').addEventListener('click', () => {
    const t = state.sheetTarget;
    send({ t: 'block', id: t.authorId });
    closeSheet();
    toast(`${t.name} bloqueado. Você não verá mais as mensagens.`);
  });

  $('sheet-report').addEventListener('click', () => {
    const t = state.sheetTarget;
    send({ t: 'report', id: t.authorId });
    closeSheet();
    toast(`Denúncia enviada. ${t.name} também foi bloqueado.`);
  });

  $('sheet-cancel').addEventListener('click', closeSheet);
  els.sheet.addEventListener('click', (e) => {
    if (e.target === els.sheet) closeSheet();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !els.sheet.hidden) closeSheet();
  });

  els.devbar.addEventListener('click', (e) => {
    const dir = e.target.dataset && e.target.dataset.move;
    if (dir) devMove(dir);
  });

  // ---------- início ----------

  els.name.value = store.getItem('vizin.name') || '';
  setInterval(refreshTimes, 30_000);

  if ('serviceWorker' in navigator && !DEV) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
})();
