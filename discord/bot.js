/* ==========================================================================
   bot.js — the Discord side of the pack.

     node discord/bot.js              uses discord/config.json
     node discord/bot.js kenji        same, but channel, name and alert
                                      wording come from clients/kenji.json
     node discord/bot.js kenji --test posts a sample announcement and sample
                                      alerts, then exits

   What it does:
     1. "Live" post the moment the stream starts, kept up to date while it
        runs, and turned into "ended — lasted 2h 14m" when it stops.
     2. Subs, resubs, gifts, bits and raids posted to a channel, worded with
        the same templates as the overlay alerts.
     3. /live and /uptime slash commands.

   Secrets live in discord/config.json, which git ignores. Copy
   config.example.json to start.
   ========================================================================== */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const { createRest, connectGateway } = require('./discord.js');
const { createHelix, watchChat } = require('./twitch.js');

const here = __dirname;
const root = path.join(here, '..');
const STATE_FILE = path.join(here, 'state.json');

/* Embed colours. */
const PURPLE = 0x9146ff;
const GREY = 0x4f545c;

const EVENT_EMOJI = {
  follow: '➕', sub: '⭐', resub: '🔁', subgift: '🎁',
  subbomb: '🎁', cheer: '💎', raid: '⚔️', tip: '💸'
};

/* View channel, send messages, embed links, read history, mention @everyone. */
const INVITE_PERMISSIONS = 1024 + 2048 + 16384 + 65536 + 131072;

/* --- helpers ----------------------------------------------------------------- */

function log(message) {
  const time = new Date().toTimeString().slice(0, 8);
  console.log('[' + time + '] ' + message);
}

function die(message) {
  console.error('\n  ✗ ' + message + '\n');
  process.exit(1);
}

function readJson(file, label) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    die(label + ': ' + (err.code === 'ENOENT' ? 'δεν υπάρχει' : err.message));
  }
}

/* Objects merge, everything else (arrays included) is replaced — the same
   rule a client's "config" patch follows on top of js/config.js. */
function merge(base, patch) {
  const out = Object.assign({}, base);
  for (const key of Object.keys(patch || {})) {
    const a = out[key];
    const b = patch[key];
    const bothObjects = a && b && typeof a === 'object' && typeof b === 'object' &&
                        !Array.isArray(a) && !Array.isArray(b);
    out[key] = bothObjects ? merge(a, b) : b;
  }
  return out;
}

/* js/config.js is written for the browser; run it against a stand-in window. */
function overlayConfig(clientName) {
  const sandbox = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'js', 'config.js'), 'utf8'), sandbox);
  let cfg = JSON.parse(JSON.stringify(sandbox.window.OverlayConfig));
  let client = {};
  if (clientName) {
    client = readJson(path.join(root, 'clients', clientName + '.json'), 'clients/' + clientName + '.json');
    cfg = merge(cfg, client.config || {});
  }
  return { cfg, client };
}

function fill(template, values) {
  return String(template || '').replace(/\{(\w+)\}/g, (all, key) =>
    values[key] === undefined || values[key] === null ? '' : String(values[key]));
}

/* Usernames and resub messages are typed by viewers. */
function escapeMd(text) {
  return String(text || '').replace(/[\\*_~`|>]/g, '\\$&');
}

function duration(fromIso, to) {
  const mins = Math.max(0, Math.round(((to || Date.now()) - Date.parse(fromIso)) / 60000));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h ? h + 'ώ ' + m + 'λ' : m + 'λ';
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (err) { return {}; }
}

function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

/* --- setup -------------------------------------------------------------------- */

const args = process.argv.slice(2);
const testMode = args.includes('--test');
const settings = readJson(path.join(here, 'config.json'),
  'discord/config.json (αντίγραψε το discord/config.example.json)');

const clientName = args.find((a) => !a.startsWith('--')) || settings.client || '';
const { cfg, client } = overlayConfig(clientName);

const channel = String(settings.channel || client.channel || cfg.channel || '').toLowerCase();
const name = settings.displayName || client.displayName || channel;
const twitchUrl = 'https://twitch.tv/' + channel;

const live = Object.assign({
  channelId: '', mention: '', message: '{mention} Ξεκίνησε το stream! 🔴',
  pollSeconds: 60, refreshMinutes: 5, offlineGraceMinutes: 3, reuseWithinMinutes: 15
}, settings.live);

const events = Object.assign({
  channelId: '', types: ['sub', 'resub', 'subgift', 'subbomb', 'cheer', 'raid'],
  minCheer: (cfg.alerts || {}).minCheer || 0
}, settings.events);

const twitchCreds = settings.twitch || {};
const hasHelix = Boolean(twitchCreds.clientId && twitchCreds.clientSecret);

if (!settings.discordToken) die('Λείπει το discordToken στο discord/config.json');
if (!channel || channel === 'yourchannel') {
  die('Δεν ξέρω ποιο κανάλι να παρακολουθώ — βάλε "channel" στο discord/config.json ή δώσε client');
}
if (live.channelId && !hasHelix) {
  log('Προσοχή: χωρίς twitch.clientId/clientSecret δεν γίνονται ανακοινώσεις live ούτε /live.');
}

const rest = createRest(settings.discordToken);
const helix = hasHelix ? createHelix(twitchCreds.clientId, twitchCreds.clientSecret) : null;
const state = loadState();

let avatar = null;
let current = null;      /* last stream object Helix returned, or null */
let lastRefresh = 0;
let lastSeenLive = 0;    /* this run only: a post from before a restart is stale */
let offlineSince = null;

/* --- live announcement -------------------------------------------------------- */

function liveMessage(stream) {
  const thumb = String(stream.thumbnail_url || '')
    .replace('{width}', '1280').replace('{height}', '720');
  return {
    content: fill(live.message, { mention: live.mention, name, title: stream.title, url: twitchUrl }).trim(),
    allowed_mentions: { parse: ['everyone', 'roles'] },
    embeds: [{
      color: PURPLE,
      author: { name: name + ' — LIVE', url: twitchUrl, icon_url: avatar || undefined },
      title: stream.title || twitchUrl,
      url: twitchUrl,
      fields: [
        { name: 'Παιχνίδι', value: stream.game_name || '—', inline: true },
        { name: 'Θεατές', value: String(stream.viewer_count || 0), inline: true },
        { name: 'Διάρκεια', value: duration(stream.started_at), inline: true }
      ],
      /* Discord caches images by URL; a new query string fetches a new frame. */
      image: thumb ? { url: thumb + '?t=' + Date.now() } : undefined,
      timestamp: stream.started_at
    }],
    components: [{
      type: 1,
      components: [{ type: 2, style: 5, label: 'Δες το stream', url: twitchUrl }]
    }]
  };
}

function endedMessage(record) {
  return {
    content: '',
    embeds: [{
      color: GREY,
      author: { name: name + ' — το stream τελείωσε', url: twitchUrl, icon_url: avatar || undefined },
      title: record.title || twitchUrl,
      url: twitchUrl,
      description: [
        record.unmeasured ? '' : 'Κράτησε ' + duration(record.startedAt, record.endedAt),
        record.game || ''
      ].filter(Boolean).join(' · ') || undefined,
      thumbnail: avatar ? { url: avatar } : undefined,
      timestamp: new Date(record.unmeasured ? Date.parse(record.startedAt) : record.endedAt).toISOString()
    }],
    components: [{
      type: 1,
      components: [{ type: 2, style: 5, label: 'Κανάλι', url: twitchUrl }]
    }]
  };
}

function remember(stream, messageId) {
  state.live = {
    streamId: stream.id,
    messageId,
    channelId: live.channelId,
    startedAt: stream.started_at,
    title: stream.title,
    game: stream.game_name,
    endedAt: null
  };
  saveState(state);
}

async function announce(stream) {
  const prev = state.live;
  /* A restart quicker than one poll never shows as offline at all — just a
     new stream id — so "last seen live" counts as an end time too. */
  const lastAlive = prev && (prev.endedAt || lastSeenLive);
  const reusable = prev && lastAlive && prev.messageId && prev.channelId === live.channelId &&
                   Date.now() - lastAlive < live.reuseWithinMinutes * 60000;

  /* The previous stream ended while the bot was off, so its post still says
     LIVE. Close it, without a duration nobody measured. */
  if (!reusable && prev && !prev.endedAt && prev.messageId) {
    const closed = Object.assign({}, prev, { endedAt: Date.now(), unmeasured: true });
    await rest.patch('/channels/' + prev.channelId + '/messages/' + prev.messageId, endedMessage(closed))
      .catch((err) => log('Παλιά ανακοίνωση: ' + err.message));
  }

  /* A stream that drops and comes straight back keeps its one post instead
     of pinging everyone twice. */
  if (reusable) {
    try {
      await rest.patch('/channels/' + live.channelId + '/messages/' + prev.messageId, liveMessage(stream));
      remember(stream, prev.messageId);
      log('Live ξανά — ενημερώθηκε η ίδια ανακοίνωση');
      return;
    } catch (err) {
      log('Η παλιά ανακοίνωση δεν ενημερώθηκε (' + err.message + '), γράφω νέα');
    }
  }

  const msg = await rest.post('/channels/' + live.channelId + '/messages', liveMessage(stream));
  remember(stream, msg.id);
  log('Live: ανακοινώθηκε «' + stream.title + '»');
}

async function poll() {
  let stream;
  try {
    stream = await helix.stream(channel);
  } catch (err) {
    log('Twitch: ' + err.message);
    return;
  }
  current = stream;
  if (!live.channelId) return;

  const record = state.live;

  if (stream) {
    offlineSince = null;
    if (!record || record.streamId !== stream.id) {
      lastRefresh = Date.now();
      await announce(stream);
      lastSeenLive = Date.now();
      return;
    }
    lastSeenLive = Date.now();
    if (record.endedAt) {
      /* Marked ended too early; it was the same stream all along. */
      record.endedAt = null;
      saveState(state);
    }
    if (Date.now() - lastRefresh >= live.refreshMinutes * 60000) {
      lastRefresh = Date.now();
      record.title = stream.title;
      record.game = stream.game_name;
      saveState(state);
      await rest.patch('/channels/' + record.channelId + '/messages/' + record.messageId,
                       liveMessage(stream)).catch((err) => log('Ενημέρωση ανακοίνωσης: ' + err.message));
    }
    return;
  }

  if (!record || record.endedAt) return;

  /* Helix sometimes reports a live stream as offline for a poll or two. */
  offlineSince = offlineSince || Date.now();
  if (Date.now() - offlineSince < live.offlineGraceMinutes * 60000) return;

  record.endedAt = offlineSince;
  saveState(state);
  await rest.patch('/channels/' + record.channelId + '/messages/' + record.messageId, endedMessage(record))
    .catch((err) => log('Τέλος stream: ' + err.message));
  log('Το stream τελείωσε (' + duration(record.startedAt, record.endedAt) + ')');
}

/* --- alerts → Discord --------------------------------------------------------- */

function eventMessage(ev) {
  const templates = (cfg.alerts || {}).templates || {};
  const t = templates[ev.type] || { eyebrow: ev.type.toUpperCase(), line: '{user}', sub: '' };
  const values = {
    user: '**' + escapeMd(ev.user) + '**',
    amount: ev.amount, months: ev.months, tier: ev.tier,
    viewers: ev.viewers, target: escapeMd(ev.target)
  };

  const head = (EVENT_EMOJI[ev.type] || '🔔') + ' **' + escapeMd(fill(t.eyebrow, ev)) + '**';
  const body = [fill(t.line, values), fill(t.sub, values)].filter((s) => s.trim()).join(' — ');
  let content = head + ' · ' + body;
  if (ev.message && ev.message.trim()) {
    content += '\n> ' + escapeMd(ev.message.trim()).slice(0, 400);
  }
  /* Viewers can type "@everyone" in a resub message; nothing here pings. */
  return { content, allowed_mentions: { parse: [] } };
}

function wanted(ev) {
  if (!events.types.includes(ev.type)) return false;
  if (ev.type === 'cheer' && ev.amount < events.minCheer) return false;
  return true;
}

/* One at a time, so a burst of subs lands in the order it happened. */
let postChain = Promise.resolve();
function postEvent(ev) {
  if (!events.channelId || !wanted(ev)) return;
  postChain = postChain
    .then(() => rest.post('/channels/' + events.channelId + '/messages', eventMessage(ev)))
    .then(() => log('Alert: ' + ev.type + ' από ' + ev.user))
    .catch((err) => log('Alert ' + ev.type + ': ' + err.message));
}

/* --- slash commands ------------------------------------------------------------ */

const COMMANDS = [
  { name: 'live', description: 'Είναι live τώρα;', type: 1 },
  { name: 'uptime', description: 'Πόση ώρα κρατάει το stream', type: 1 }
];

async function registerCommands(appId) {
  const route = settings.guildId
    ? '/applications/' + appId + '/guilds/' + settings.guildId + '/commands'
    : '/applications/' + appId + '/commands';
  try {
    await rest.put(route, COMMANDS);
    log('Slash commands: /live, /uptime' + (settings.guildId ? '' : ' (global — ίσως θέλουν λίγα λεπτά)'));
  } catch (err) {
    log('Slash commands δεν γράφτηκαν: ' + err.message);
  }
}

async function answer(command) {
  if (!helix) return { content: 'Λείπουν τα στοιχεία Twitch από το discord/config.json.' };

  const stream = await helix.stream(channel).catch(() => current);
  current = stream;

  if (!stream) {
    const ended = state.live && state.live.endedAt;
    return {
      content: '⚫ Ο/Η **' + escapeMd(name) + '** δεν είναι live τώρα.' +
        (ended ? ' Τελευταίο stream: <t:' + Math.floor(ended / 1000) + ':R>.' : '') +
        '\n<' + twitchUrl + '>'
    };
  }
  if (command === 'uptime') {
    return { content: '⏱️ Live εδώ και **' + duration(stream.started_at) + '**' };
  }
  const msg = liveMessage(stream);
  return { embeds: msg.embeds, components: msg.components };
}

async function onInteraction(i) {
  if (i.type !== 2) return;
  const command = i.data && i.data.name;

  /* Discord gives three seconds to answer; a Helix call can take longer, so
     acknowledge first and fill the reply in after. */
  try {
    await rest.post('/interactions/' + i.id + '/' + i.token + '/callback', { type: 5 });
    const reply = await answer(command);
    reply.allowed_mentions = { parse: [] };
    await rest.patch('/webhooks/' + i.application_id + '/' + i.token + '/messages/@original', reply);
  } catch (err) {
    log('/' + command + ': ' + err.message);
  }
}

/* --- checks ------------------------------------------------------------------- */

async function checkChannel(id, label) {
  if (!id) return;
  try {
    const ch = await rest.get('/channels/' + id);
    log(label + ': #' + ch.name);
  } catch (err) {
    log('✗ ' + label + ' (' + id + '): ' + (err.status === 403 || err.status === 404
      ? 'το bot δεν βλέπει αυτό το κανάλι — είναι στον server; έχει δικαίωμα;'
      : err.message));
  }
}

async function runTest() {
  const sample = current || {
    id: 'test', title: 'Δοκιμαστική ανακοίνωση από το bot', game_name: 'Just Chatting',
    viewer_count: 42, started_at: new Date(Date.now() - 83 * 60000).toISOString(),
    thumbnail_url: ''
  };
  if (live.channelId) {
    const msg = liveMessage(sample);
    msg.content = '🧪 Δοκιμή — ' + msg.content.replace(live.mention, '').trim();
    msg.allowed_mentions = { parse: [] };
    await rest.post('/channels/' + live.channelId + '/messages', msg);
    log('Δοκιμή: στάλθηκε ανακοίνωση live');
  }
  if (events.channelId) {
    const samples = [
      { type: 'sub', user: 'TestViewer', tier: '1' },
      { type: 'resub', user: 'TestViewer', tier: '1', months: 14, message: 'δοκιμή μηνύματος' },
      { type: 'subbomb', user: 'TestViewer', amount: 5 },
      { type: 'cheer', user: 'TestViewer', amount: Math.max(500, events.minCheer) },
      { type: 'raid', user: 'TestRaider', viewers: 37 }
    ];
    for (const ev of samples.filter((e) => events.types.includes(e.type))) {
      await rest.post('/channels/' + events.channelId + '/messages', eventMessage(ev));
    }
    log('Δοκιμή: στάλθηκαν alerts');
  }
}

/* --- run ------------------------------------------------------------------------ */

let gateway = null;
let chat = null;
let pollTimer = null;
let started = false;

async function onReady(d) {
  const appId = d.application && d.application.id;
  log('Discord: συνδέθηκε ως ' + d.user.username + ' · ' + (d.guilds || []).length + ' server(s)');
  if (!(d.guilds || []).length || testMode) {
    log('Πρόσκληση: https://discord.com/oauth2/authorize?client_id=' + appId +
        '&scope=bot%20applications.commands&permissions=' + INVITE_PERMISSIONS);
  }
  if (started) return;
  started = true;

  await checkChannel(live.channelId, 'Κανάλι ανακοινώσεων');
  await checkChannel(events.channelId, 'Κανάλι alerts');

  if (helix) {
    const user = await helix.user(channel).catch((err) => { log('Twitch: ' + err.message); return null; });
    if (user) avatar = user.profile_image_url;
    else log('Twitch: δεν βρέθηκε το κανάλι «' + channel + '»');
  }

  if (testMode) {
    if (helix) current = await helix.stream(channel).catch(() => null);
    await runTest().catch((err) => log('Δοκιμή: ' + err.message));
    shutdown();
    return;
  }

  if (appId) await registerCommands(appId);

  if (helix) {
    await poll();
    pollTimer = setInterval(poll, Math.max(30, live.pollSeconds) * 1000);
  }
  if (events.channelId) chat = watchChat(channel, postEvent, log);

  log('Έτοιμο — παρακολουθώ το twitch.tv/' + channel + '. Ctrl+C για τέλος.');
}

function shutdown() {
  clearInterval(pollTimer);
  if (chat) chat.stop();
  if (gateway) gateway.stop();
  postChain.finally(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

log('Twitch: ' + channel + (clientName ? ' (client: ' + clientName + ')' : ''));
gateway = connectGateway(settings.discordToken, rest, {
  log,
  fatal: die,
  dispatch(type, d) {
    if (type === 'READY') onReady(d).catch((err) => log('Εκκίνηση: ' + err.message));
    if (type === 'INTERACTION_CREATE') onInteraction(d);
  }
});
