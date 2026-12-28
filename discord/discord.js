/* ==========================================================================
   discord.js — just enough of Discord for this bot, no library.

     REST      post and edit messages, register slash commands
     Gateway   stay online and receive slash commands (INTERACTION_CREATE)

   Discord also refuses to let a bot post until it has connected to the
   gateway at least once, so the gateway is not optional even for a bot that
   only announces.
   ========================================================================== */

const API = 'https://discord.com/api/v10';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* --- REST ------------------------------------------------------------------ */

function createRest(token, base) {
  const root = base || API;

  async function call(method, route, body) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const res = await fetch(root + route, {
        method,
        headers: {
          Authorization: 'Bot ' + token,
          'Content-Type': 'application/json',
          'User-Agent': 'DiscordBot (https://github.com/ploskot99-cell/twitch-overlays, 1.0)'
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      });

      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch (err) { data = null; }

      if (res.status === 429) {
        await sleep(((data && data.retry_after) || 1) * 1000 + 250);
        continue;
      }
      if (!res.ok) {
        const err = new Error('Discord ' + method + ' ' + route + ' → ' + res.status +
          (data && data.message ? ': ' + data.message : ''));
        err.status = res.status;
        throw err;
      }
      return data;
    }
    throw new Error('Discord συνεχίζει να κάνει rate limit στο ' + route);
  }

  return {
    get: (route) => call('GET', route),
    post: (route, body) => call('POST', route, body || {}),
    patch: (route, body) => call('PATCH', route, body),
    put: (route, body) => call('PUT', route, body)
  };
}

/* --- Gateway ----------------------------------------------------------------- */

/* Close codes that no amount of reconnecting will fix. */
const FATAL = {
  4004: 'το discordToken είναι λάθος',
  4010: 'λάθος shard',
  4011: 'το bot χρειάζεται sharding (είναι σε πάρα πολλούς servers)',
  4012: 'λάθος έκδοση gateway',
  4013: 'λάθος intents',
  4014: 'ζητήθηκαν intents που δεν έχουν ενεργοποιηθεί στο Developer Portal'
};

/* Close codes after which the old session cannot be resumed. */
const FRESH = new Set([4007, 4009]);

function connectGateway(token, rest, handlers) {
  let ws = null;
  let seq = null;
  let sessionId = null;
  let resumeUrl = null;
  let beat = null;
  let acked = true;
  let stopped = false;
  let backoff = 1000;

  function send(op, d) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ op, d }));
  }

  /* Any code other than 1000/1001 keeps the session resumable. */
  function drop() {
    if (ws) ws.close(4000);
  }

  async function open() {
    let url = resumeUrl;
    if (!url) {
      try {
        url = (await rest.get('/gateway/bot')).url;
      } catch (err) {
        if (err.status === 401) return handlers.fatal('το discordToken είναι λάθος');
        handlers.log('Discord: ' + err.message);
        return reconnect();
      }
    }

    ws = new WebSocket(url + '/?v=10&encoding=json');
    ws.addEventListener('message', (e) => onPayload(JSON.parse(e.data)));
    ws.addEventListener('error', () => { /* 'close' follows */ });
    ws.addEventListener('close', (e) => {
      clearInterval(beat);
      clearTimeout(beat);
      if (stopped) return;
      if (FATAL[e.code]) return handlers.fatal(FATAL[e.code]);
      if (FRESH.has(e.code)) forget();
      reconnect();
    });
  }

  function reconnect() {
    if (stopped) return;
    setTimeout(open, backoff);
    backoff = Math.min(backoff * 2, 60000);
  }

  function forget() {
    sessionId = null;
    resumeUrl = null;
    seq = null;
  }

  function startHeartbeat(interval) {
    acked = true;
    beat = setTimeout(function first() {
      send(1, seq);
      beat = setInterval(() => {
        if (!acked) return drop(); /* zombie connection */
        acked = false;
        send(1, seq);
      }, interval);
    }, Math.random() * interval);
  }

  function onPayload(p) {
    if (p.s != null) seq = p.s;

    switch (p.op) {
      case 10:
        startHeartbeat(p.d.heartbeat_interval);
        if (sessionId) {
          send(6, { token, session_id: sessionId, seq });
        } else {
          send(2, {
            token,
            intents: 0, /* slash commands arrive without any intent */
            properties: { os: process.platform, browser: 'twitch-overlays', device: 'twitch-overlays' }
          });
        }
        break;
      case 11:
        acked = true;
        break;
      case 1:
        send(1, seq);
        break;
      case 7:
        drop();
        break;
      case 9:
        if (!p.d) forget();
        drop();
        break;
      case 0:
        if (p.t === 'READY') {
          sessionId = p.d.session_id;
          resumeUrl = p.d.resume_gateway_url;
        }
        if (p.t === 'READY' || p.t === 'RESUMED') backoff = 1000;
        handlers.dispatch(p.t, p.d);
        break;
    }
  }

  open();

  return {
    stop() {
      stopped = true;
      clearInterval(beat);
      clearTimeout(beat);
      if (ws) ws.close(1000);
    }
  };
}

module.exports = { createRest, connectGateway };
