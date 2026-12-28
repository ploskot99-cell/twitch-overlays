/* ==========================================================================
   twitch.js — the two things the bot needs to know about the channel.

     Helix   is it live right now, with what title, game and viewer count.
             App access token from a Client ID + Secret, no user login.
     IRC     subs, resubs, gifts, bits and raids, read anonymously — the same
             free source the overlays' 'chat' adapter uses.

   No dependencies: Node 22 ships fetch and WebSocket.
   ========================================================================== */

const HELIX = 'https://api.twitch.tv/helix/';
const TOKEN_URL = 'https://id.twitch.tv/oauth2/token';
const IRC_URL = 'wss://irc-ws.chat.twitch.tv:443';

/* --- Helix ---------------------------------------------------------------- */

function createHelix(clientId, clientSecret) {
  let token = null;

  async function auth() {
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: 'client_credentials'
      })
    });
    if (!res.ok) {
      throw new Error('το Twitch δεν δέχτηκε clientId/clientSecret (' + res.status + ')');
    }
    token = (await res.json()).access_token;
  }

  /* App tokens expire after a few weeks; a 401 means fetch a new one. */
  async function get(route, retried) {
    if (!token) await auth();
    const res = await fetch(HELIX + route, {
      headers: { 'Client-Id': clientId, Authorization: 'Bearer ' + token }
    });
    if (res.status === 401 && !retried) {
      token = null;
      return get(route, true);
    }
    if (!res.ok) throw new Error('Twitch API ' + res.status + ' στο ' + route);
    return (await res.json()).data || [];
  }

  return {
    async stream(login) {
      return (await get('streams?user_login=' + encodeURIComponent(login)))[0] || null;
    },
    async user(login) {
      return (await get('users?login=' + encodeURIComponent(login)))[0] || null;
    }
  };
}

/* --- IRC parsing ------------------------------------------------------------ */

const TAG_ESCAPES = { s: ' ', ':': ';', '\\': '\\', r: '\r', n: '\n' };

function unescapeTag(value) {
  return value.replace(/\\(.?)/g, (all, ch) => (ch in TAG_ESCAPES ? TAG_ESCAPES[ch] : ch));
}

/* One raw IRC line → { tags, prefix, command, params, trailing }. */
function parseIrc(line) {
  const msg = { tags: {}, prefix: '', command: '', params: [], trailing: '' };
  let rest = line;

  if (rest[0] === '@') {
    const sp = rest.indexOf(' ');
    for (const pair of rest.slice(1, sp).split(';')) {
      const eq = pair.indexOf('=');
      if (eq === -1) msg.tags[pair] = '';
      else msg.tags[pair.slice(0, eq)] = unescapeTag(pair.slice(eq + 1));
    }
    rest = rest.slice(sp + 1);
  }
  if (rest[0] === ':') {
    const sp = rest.indexOf(' ');
    msg.prefix = rest.slice(1, sp);
    rest = rest.slice(sp + 1);
  }
  const t = rest.indexOf(' :');
  if (t !== -1) {
    msg.trailing = rest.slice(t + 2);
    rest = rest.slice(0, t);
  }
  const parts = rest.split(' ').filter(Boolean);
  msg.command = parts.shift() || '';
  msg.params = parts;
  return msg;
}

function tierOf(plan) {
  if (plan === '2000') return '2';
  if (plan === '3000') return '3';
  return '1';
}

/* A parsed line → the same alert shape connect.js produces, or null. */
function toEvent(msg) {
  const t = msg.tags;
  const user = t['display-name'] || t.login || msg.prefix.split('!')[0] || 'someone';
  const int = (key) => parseInt(t[key], 10) || 0;

  if (msg.command === 'PRIVMSG' && t.bits) {
    return { type: 'cheer', user, amount: int('bits'), message: msg.trailing };
  }
  if (msg.command !== 'USERNOTICE') return null;

  const tier = tierOf(t['msg-param-sub-plan']);
  switch (t['msg-id']) {
    case 'sub':
      return { type: 'sub', user, tier };
    case 'resub':
      return { type: 'resub', user, tier, months: int('msg-param-cumulative-months'),
               message: msg.trailing };
    case 'subgift':
      return { type: 'subgift', user, tier,
               target: t['msg-param-recipient-display-name'] || t['msg-param-recipient-user-name'],
               partOfBomb: Boolean(t['msg-param-community-gift-id']) };
    case 'submysterygift':
      return { type: 'subbomb', user, tier, amount: int('msg-param-mass-gift-count') || 1 };
    case 'raid':
      return { type: 'raid', user: t['msg-param-displayName'] || user,
               viewers: int('msg-param-viewerCount') };
    default:
      return null;
  }
}

/* --- IRC connection ----------------------------------------------------------

   A gift bomb of 50 arrives as one submysterygift followed by 50 subgifts.
   The overlay can afford to show them all; a Discord channel cannot, so the
   individual gifts that belong to a bomb are swallowed here. Twitch marks
   them with a community-gift-id, and as a second guard the bomb's own count
   is spent down for the same gifter. */

function watchChat(channel, onEvent, log) {
  let ws = null;
  let stopped = false;
  let backoff = 1000;
  let pingTimer = null;
  let lastSeen = Date.now();
  const pendingBombs = new Map();

  function open() {
    ws = new WebSocket(IRC_URL);

    ws.addEventListener('open', () => {
      ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
      ws.send('PASS SCHMOOPIIE');
      ws.send('NICK justinfan' + Math.floor(10000 + Math.random() * 80000));
      ws.send('JOIN #' + channel);
    });

    ws.addEventListener('message', (e) => {
      lastSeen = Date.now();
      for (const line of String(e.data).split('\r\n')) {
        if (line) handle(parseIrc(line));
      }
    });

    ws.addEventListener('close', () => {
      clearInterval(pingTimer);
      if (stopped) return;
      log('Twitch chat: αποσυνδέθηκε, ξανά σε ' + Math.round(backoff / 1000) + 's');
      setTimeout(open, backoff);
      backoff = Math.min(backoff * 2, 60000);
    });
    ws.addEventListener('error', () => { /* 'close' follows and reconnects */ });

    /* A half-dead socket never closes on its own; Twitch pings every ~5 min,
       so ten minutes of silence means it is gone. */
    clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      if (Date.now() - lastSeen > 10 * 60 * 1000) ws.close();
    }, 60000);
  }

  function handle(msg) {
    if (msg.command === 'PING') {
      ws.send('PONG :' + (msg.trailing || 'tmi.twitch.tv'));
      return;
    }
    if (msg.command === 'RECONNECT') {
      ws.close();
      return;
    }
    if (msg.command === 'JOIN') {
      backoff = 1000;
      log('Twitch chat: συνδέθηκε στο #' + channel);
      return;
    }

    const ev = toEvent(msg);
    if (!ev) return;

    if (ev.type === 'subbomb') {
      pendingBombs.set(ev.user, { left: ev.amount, until: Date.now() + 120000 });
    }
    if (ev.type === 'subgift') {
      const bomb = pendingBombs.get(ev.user);
      if (bomb && bomb.until > Date.now() && bomb.left > 0) {
        bomb.left -= 1;
        return;
      }
      if (ev.partOfBomb) return;
    }
    onEvent(ev);
  }

  open();

  return {
    stop() {
      stopped = true;
      clearInterval(pingTimer);
      if (ws) ws.close();
    }
  };
}

module.exports = { createHelix, watchChat, parseIrc, toEvent };
