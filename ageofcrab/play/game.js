// In-house gameplay statistics (as2/analytics). Sends anonymous events to our own Cloudflare Worker.
// Source of truth: as2/analytics/client/home-analytics.js. Each game has a copy; `node analytics/tools/sync.js`
// refreshes them and the analytics tests fail when a copy drifts.
//
// Anonymous by design, so it is safe for young players:
// - no names, emails, advertising IDs, IP addresses or locations; each install gets a random ID that is
//   SHA-256 hashed (with the game's name) before it leaves the phone;
// - only what the game passes to track() is sent, plus version, OS, device model and the phone's language.
// Events wait in a small queue (localStorage) and go out in batches every few seconds and when the app goes
// to the background; offline events wait for the next try. Browser previews and dev mode send as test data,
// which the dashboard keeps apart. With an empty ENDPOINT nothing is kept or sent.
(function (root) {
  'use strict';

  // The Worker's ingest URL, e.g. https://game-stats.<account>.workers.dev/e (see as2/analytics/README.md).
  const ENDPOINT = 'https://game-stats.bonepile-games.workers.dev/e';
  const FLUSH_MS = 8000;
  const MAX_QUEUE = 300;
  const BATCH = 50;
  const RESUME_MS = 30 * 60000;

  const rand = () => (root.crypto && root.crypto.randomUUID ? root.crypto.randomUUID() : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}-${Math.random().toString(16).slice(2)}`);
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);

  async function sha256(text) {
    const subtle = root.crypto && root.crypto.subtle;
    if (subtle) {
      const buf = await subtle.digest('SHA-256', new TextEncoder().encode(text));
      return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
    }
    // No WebCrypto (very old engine): the ID is random anyway, so a stretched random hex string is as anonymous.
    let h = '';
    while (h.length < 64) h += Math.random().toString(16).slice(2);
    return h.slice(0, 64);
  }

  function device() {
    const nav = root.navigator || {};
    const ua = nav.userAgent || '';
    const ios = ua.match(/(iPhone|iPad|iPod).*? OS (\d+)_(\d+)(?:_(\d+))?/);
    const ipadDesktop = !ios && /Macintosh/.test(ua) && nav.maxTouchPoints > 1; // iPadOS asks for desktop sites
    const p = ios ? (ios[1] === 'iPad' ? 'iPadOS' : 'iOS') : ipadDesktop ? 'iPadOS' : /Android/.test(ua) ? 'Android' : 'Web';
    const locale = (nav.languages && nav.languages[0]) || nav.language || '';
    const [l, r] = locale.split('-');
    return { p, os: ios ? [ios[2], ios[3], ios[4]].filter(Boolean).join('.') : undefined, m: ios ? ios[1] : undefined, l: l || undefined, r: r || undefined };
  }

  // A browser driven by a script (Playwright store screenshots, UI tests) reports navigator.webdriver: whatever the
  // game thinks it is, that is never a real player, so its events and scores go in as test data. WKWebView in the
  // real app never sets it.
  const automated = () => !!(root.navigator && root.navigator.webdriver);
  // opts: { app: 'pupblast', version, testMode: () => bool, context: () => ({...}), onResume,
  //         leave: () => ({ screen, level, ... }): where the player is, sent as 'app_leave' whenever the app goes to the
  //         background, with the seconds since the session began. The last one an install sends is where it stopped,
  //         install: { id, since } to reuse an existing install record (so old installs keep their start day),
  //         endpoint (tests), storage (tests), fetch (tests) }
  function create(opts) {
    const o = opts || {};
    const endpoint = o.endpoint !== undefined ? o.endpoint : ENDPOINT;
    const app = o.app;
    const store = o.storage !== undefined ? o.storage : (() => { try { return root.localStorage; } catch (e) { return null; } })();
    const doFetch = o.fetch || (typeof root.fetch === 'function' ? root.fetch.bind(root) : null);
    const get = (k) => { try { return store && store.getItem(k); } catch (e) { return null; } };
    const set = (k, v) => { try { if (store) store.setItem(k, v); } catch (e) { /* storage full or blocked */ } };
    const INSTALL_KEY = `${app}.home.install`;
    const QUEUE_KEY = `${app}.home.queue`;

    let rec = null;
    try { rec = JSON.parse(get(INSTALL_KEY) || 'null'); } catch (e) { rec = null; }
    if (!rec || !rec.id) {
      const given = o.install && o.install.id ? o.install : null;
      rec = { id: given ? given.id : rand(), since: given && given.since ? given.since : Date.now() };
      set(INSTALL_KEY, JSON.stringify(rec));
    }
    const user = sha256(`${rec.id}:${app}:home`);
    let sessionID = rand();
    let began = Date.now();
    let queue = [];
    try { queue = JSON.parse(get(QUEUE_KEY) || '[]'); } catch (e) { queue = []; }
    if (!Array.isArray(queue)) queue = [];
    let timer = null;
    let sending = false;
    const ctx = device();

    const persist = () => set(QUEUE_KEY, JSON.stringify(queue.slice(-MAX_QUEUE)));

    async function flush(keepalive) {
      if (!endpoint) { queue = []; return; }
      if (sending || !queue.length || !doFetch) return;
      sending = true;
      const batch = queue.slice(0, BATCH);
      // Test events never mix with real ones: send them in their own batch.
      const test = !!batch[0].test;
      const same = batch.filter((e) => !!e.test === test);
      const body = {
        app, user: await user, first: day(rec.since),
        ctx: { ...ctx, test },
        events: same.map(({ test: _t, ...e }) => e),
      };
      try {
        const res = await doFetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: !!keepalive });
        // Stored, or refused for good (4xx): drop them. Network and server errors keep them for the next try.
        if (res.ok || (res.status >= 400 && res.status < 500)) { queue = queue.filter((e) => !same.includes(e)); persist(); }
      } catch (e) { /* offline: try again later */ }
      sending = false;
      if (queue.length) schedule();
    }
    function schedule() { if (!timer) timer = setTimeout(() => { timer = null; flush(); }, FLUSH_MS); }

    // params: the event's fields (strings, numbers, booleans). params._value (a number) is stored as the
    // event's value, which the dashboard averages.
    function track(type, params) {
      if (!endpoint || !app) return;
      const p = {};
      const add = (k, v) => { if (v !== null && v !== undefined && typeof v !== 'object' && typeof v !== 'function') p[k] = v; };
      let extra = {};
      try { extra = o.context ? o.context() || {} : {}; } catch (e) { /* the game is still starting up */ }
      Object.entries(extra).forEach(([k, v]) => add(k, v));
      Object.entries(params || {}).forEach(([k, v]) => { if (k !== '_value') add(k, v); });
      add('daysSinceInstall', Math.floor((Date.now() - rec.since) / 86400000));
      const e = { type, t: Date.now(), sid: sessionID, v: o.version ? String(o.version) : undefined, p };
      const n = params && params._value;
      if (typeof n === 'number' && Number.isFinite(n)) e.n = n;
      let test = false;
      try { test = !!(o.testMode && o.testMode()) || automated(); } catch (err) { /* treat as real */ }
      if (test) e.test = true;
      queue.push(e);
      if (queue.length > MAX_QUEUE) queue = queue.slice(-MAX_QUEUE);
      persist();
      schedule();
    }

    // The app can sit in the background for days without reloading: coming back after half an hour away
    // starts a new session and calls onResume (e.g. to log app_open). Going to the background sends the queue.
    let hiddenAt = 0;
    function left() {
      if (!o.leave) return;
      let where = {};
      try { where = o.leave() || {}; } catch (e) { /* the game is still starting up */ }
      const secs = Math.round((Date.now() - began) / 1000);
      track('app_leave', { ...where, secs, _value: secs });
    }
    if (root.document && root.document.addEventListener) root.document.addEventListener('visibilitychange', () => {
      if (root.document.visibilityState === 'hidden') { hiddenAt = Date.now(); left(); flush(true); return; }
      if (hiddenAt && Date.now() - hiddenAt > RESUME_MS) { sessionID = rand(); began = Date.now(); if (o.onResume) o.onResume(); }
      hiddenAt = 0;
    });
    if (queue.length) schedule();

    // Private ranking: sends one score for a board (e.g. 'daily:2026-12-16', 'levels') with the same anonymous
    // install hash, and resolves to where it stands, { players, top, beat } (top: "top 12%"; null while the
    // board has too few players), or null when there is no endpoint, no network or the Worker says no.
    // Nobody else's score ever comes back. See as2/analytics/worker/src/rank.js.
    async function rank(board, score) {
      if (!endpoint || !app || !doFetch) return null;
      let test = false;
      try { test = !!(o.testMode && o.testMode()) || automated(); } catch (err) { /* treat as real */ }
      const ctl = typeof AbortController === 'function' ? new AbortController() : null;
      const stop = ctl ? setTimeout(() => ctl.abort(), 8000) : null;
      try {
        const res = await doFetch(endpoint.replace(/\/e$/, '/rank'), {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctl ? ctl.signal : undefined,
          body: JSON.stringify({ app, user: await user, board, score, test }),
        });
        if (!res.ok) return null;
        const r = await res.json();
        return r && typeof r.players === 'number' ? { players: r.players, top: r.top ?? null, beat: r.beat ?? null } : null;
      } catch (e) {
        return null; // offline or timed out: the game keeps what it showed before
      } finally {
        if (stop) clearTimeout(stop);
      }
    }

    // Invite codes (as2/analytics/worker/src/invite.js): action 'code' (this install's code, made on first ask),
    // 'status' ({ code, friends }) or 'redeem' (extra: { code }). Resolves the Worker's answer, { error } when it
    // refuses (e.g. 'unknown code'), or null when there is no endpoint or no network.
    async function invite(action, extra) {
      if (!endpoint || !app || !doFetch) return null;
      const ctl = typeof AbortController === 'function' ? new AbortController() : null;
      const stop = ctl ? setTimeout(() => ctl.abort(), 8000) : null;
      try {
        const res = await doFetch(endpoint.replace(/\/e$/, `/invite/${action}`), {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctl ? ctl.signal : undefined,
          body: JSON.stringify({ ...(extra || {}), app, user: await user }),
        });
        if (res.status >= 500 || res.status === 404) return null; // not deployed yet, or a server problem
        const r = await res.json();
        return r && typeof r === 'object' ? r : null;
      } catch (e) {
        return null;
      } finally {
        if (stop) clearTimeout(stop);
      }
    }

    return { track, flush, rank, invite, enabled: !!endpoint, _queue: () => queue };
  }

  root.HomeAnalytics = { create };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.HomeAnalytics;
})(typeof globalThis !== 'undefined' ? globalThis : this);

;
/* The web demo's play counts. main.js asks HomeAnalytics for the iPhone game's counter; here it gets the demo's instead:
   - its own name, `crabweb`, so web plays never mix with the app's;
   - real only on our own site: previews, test servers and other sites send test data;
   - nothing kept in the browser: the random ID lasts until the page closes, so the demo counts visits, not people. */
{
const { create } = HomeAnalytics, HOME = 'zzakdim.github.io';
HomeAnalytics.create = o => (window.DemoStats = create({ ...o, app: 'crabweb', version: 'demo-1', storage: null, testMode: () => location.hostname !== HOME }));
}

;
/* The Tide Run: beat a castle, pick an upgrade, meet the next opponent. This file holds the picks, the opponents and what
   every charm does for whichever side owns it. The battle itself stays in sim.js. Side 0 is always the player. */
(function (root) {
'use strict';
/* tier 1 shell, 2 pearl, 3 storm. max: how many times it can be taken. pic: where its picture comes from. */
const CHARMS = {
  shells:  { tier: 1, max: 3, pic: 'unit:limpet',  name: 'Thick Shells',  text: 'Creatures have 18% more health.' },
  claws:   { tier: 1, max: 3, pic: 'unit:nipper',  name: 'Sharp Claws',   text: 'Creatures hit 18% harder.' },
  feet:    { tier: 1, max: 3, pic: 'icon:boots',   name: 'Quick Feet',    text: 'Creatures walk 15% faster and hit 10% faster.' },
  magnet:  { tier: 1, max: 3, pic: 'icon:nose',    name: 'Shell Magnet',  text: 'Earn 1 more shell every second.' },
  patch:   { tier: 1, max: 9, pic: 'icon:mend',    name: 'Patch Kit',     text: 'Mend your castle by 220, and make it 40 tougher.' },
  sale:    { tier: 1, max: 3, pic: 'icon:pockets', name: 'Beach Sale',    text: 'Creatures cost 10% less.' },
  drum:    { tier: 1, max: 3, pic: 'icon:drum',    name: 'Loud Drum',     text: 'Creatures are ready again 30% sooner.' },
  spout:   { tier: 1, max: 3, pic: 'icon:spout',   name: 'Strong Spout',  text: 'The castle sprays 10 harder and reaches further.' },
  pail:    { tier: 1, max: 3, pic: 'icon:mend',    name: 'Bigger Bucket', text: 'The bucket soaks a wider circle and hits 35% harder.' },
  buddy:   { tier: 2, max: 1, pic: 'unit:nipper',  name: 'Buddy System',  text: 'Every Nipper brings a free friend.' },
  twin:    { tier: 2, max: 1, pic: 'unit:squirt',  name: 'Double Spit',   text: 'Squirts and Fiddlers fire two shots at a time.' },
  thorns:  { tier: 2, max: 2, pic: 'unit:urchin',  name: 'Spiky Coats',   text: 'Creatures are prickly: whoever bites one takes 6 damage.' },
  sticky:  { tier: 2, max: 1, pic: 'icon:cork',    name: 'Sticky Sand',   text: 'Enemies are 30% slower on this side of the beach.' },
  legs:    { tier: 2, max: 1, pic: 'unit:eel',     name: 'Sea Legs',      text: 'Small creatures can swim, fast and fierce, and have 15% more health.' },
  leech:   { tier: 2, max: 1, pic: 'unit:limpet',  name: 'Hungry Barnacles', text: 'Creatures heal for a quarter of the damage they deal.' },
  shock:   { tier: 2, max: 2, pic: 'bit:shell1',   name: 'Shell Shock',   text: 'Every shell picked up zaps the nearest enemy.' },
  gasp:    { tier: 2, max: 2, pic: 'unit:bare',    name: 'Last Laugh',    text: 'Creatures burst when they fall and hurt enemies around them.' },
  barrel:  { tier: 2, max: 1, pic: 'icon:castle',  name: 'Double Barrel', text: 'The castle sprays two enemies at once.' },
  glass:   { tier: 2, max: 1, pic: 'unit:oldclaw', name: 'Glass Claws',   text: 'Creatures hit 50% harder, but have 25% less health.' },
  brigade: { tier: 2, max: 1, pic: 'icon:mend',    name: 'Bucket Brigade', text: 'The bucket is ready again in half the time.' },
  ice:     { tier: 3, max: 1, pic: 'bit:drop',     name: 'Ice Bucket',    text: 'Whoever the bucket soaks crawls for 4 seconds, and it hits 50% harder.' },
  king:    { tier: 3, max: 1, pic: 'icon:crown',   name: 'Crab King',     text: 'Every fourth creature sent is a giant.' },
  never:   { tier: 3, max: 1, pic: 'unit:hermit',  name: 'Never Say Die', text: 'Half of the fallen come back as Bare Hermits.' },
  bolt:    { tier: 3, max: 1, pic: 'icon:wave',    name: 'Lightning Tide', text: 'High water shocks every enemy standing in it.' },
  cannon:  { tier: 3, max: 1, pic: 'bit:pebble',   name: 'Pebble Cannon', text: 'The castle bombs the biggest crowd every 8 seconds.' },
  flood:   { tier: 3, max: 1, pic: 'unit:turtle',  name: 'Flood Party',   text: 'Tides come twice as often. No creature here gets swept, and all hit 30% harder in water.' },
  golden:  { tier: 3, max: 1, pic: 'bit:pearl',    name: 'Golden Beach',  text: 'Earn 70% more shells, but the castle loses a quarter of its strength.' },
  giants:  { tier: 3, max: 1, pic: 'unit:turtle',  name: 'Big Friends',   text: 'All creatures are huge: 50% more health and 30% more damage, but they cost 15% more.' },
  gull:    { tier: 3, max: 1, pic: 'unit:gull',    name: 'Tame Gull',     text: 'Every 14 seconds a gull carries off the enemy closest to your castle. Giants are too heavy.' },
  crew:    { tier: 2, max: 1, pic: 'unit:decor',   name: 'Big Crew',      text: 'Creatures get 5% more health and damage for every card in your deck.' },
  tight:   { tier: 2, max: 1, pic: 'unit:boxer',   name: 'Tight Crew',    text: 'With 4 cards or fewer, creatures cost 15% less and are ready 25% sooner.' },
  /* These bend how a creature, the tide or the bucket works. needs: only offered to a side with one of these creatures. */
  destiny: { tier: 3, max: 1, pic: 'unit:nipper',  name: 'Crab of Destiny', needs: ['nipper', 'hermit'], text: 'One Nipper is the chosen one. It grows when enemies fall near it, and keeps half its size after a fight.' },
  pairs:   { tier: 3, max: 1, pic: 'unit:runner',  name: 'Two by Two',    text: 'Creatures come in pairs, for 80% more shells.' },
  brink:   { tier: 3, max: 1, pic: 'icon:castle',  name: 'Backs to the Wall', text: 'Creatures hit harder as your castle crumbles, up to 80%.' },
  combo:   { tier: 2, max: 1, pic: 'unit:mantis',  name: 'One-Two',       needs: ['mantis'], text: 'A Mantis Shrimp that fells someone can punch again at once.' },
  bowl:    { tier: 2, max: 1, pic: 'unit:boxer',   name: 'Bowling',       needs: ['boxer'], text: 'Boxer Crabs knock enemies into each other, and both get hurt.' },
  vanish:  { tier: 2, max: 1, pic: 'unit:decor',   name: 'Costume Change', needs: ['decor'], text: 'A Decorator that fells someone heals up, hides again and is ready for its next surprise.' },
  full:    { tier: 2, max: 1, pic: 'unit:sponge',  name: 'Full Sponge',   needs: ['sponge'], text: 'Sponge Crabs store what they soak up, and burst with it when they fall.' },
  home:    { tier: 2, max: 1, pic: 'unit:bare',    name: 'New Home',      needs: ['hermit'], text: 'A Bare Hermit that finds a shell moves in and is a Hermit again.' },
  surf:    { tier: 2, max: 1, pic: 'icon:wave',    name: 'Catch a Wave',  text: 'Creatures the tide drags home come back furious, and much faster for 12 seconds.' },
  shower:  { tier: 2, max: 1, pic: 'icon:mend',    name: 'Cold Shower',   text: 'Your bucket also wakes up your own creatures: much faster for 5 seconds.' },
  nest:    { tier: 2, max: 1, pic: 'unit:squirt',  name: 'Lookout Post',  text: 'Your Breakwaters spit at any enemy that comes close.' }
};
/* Own both parts and they join into something wilder. Both parts keep working. */
const FUSIONS = {
  flash:   { parts: ['ice', 'bolt'],      name: 'Flash Freeze',   text: 'Lightning and the bucket freeze anyone standing in the water for 3 seconds.' },
  salvo:   { parts: ['cannon', 'barrel'], name: 'Twin Cannon',    text: 'The cannon fires two pebbles, at two crowds.' },
  endless: { parts: ['never', 'gasp'],    name: 'No Rest',        text: 'Everyone who falls bursts and then comes back as a Bare Hermit.' },
  storm:   { parts: ['pail', 'brigade'],  name: 'Bucket Storm',   text: 'Every throw is three buckets side by side.' },
  chain:   { parts: ['magnet', 'shock'],  name: 'Static Shells',  text: 'Every shell picked up zaps three enemies.' },
  royal:   { parts: ['king', 'buddy'],    name: 'Royal Family',   text: 'Every third creature is a giant, and two Nippers escort it.' },
  prophecy: { parts: ['destiny', 'never'], name: 'The Prophecy',  text: 'When the chosen one falls, it gets back up at half its size.' },
  manor:   { parts: ['home', 'king'],     name: 'Manor House',    text: 'A Hermit that finds a new shell comes back as a giant.' },
  strike:  { parts: ['bowl', 'feet'],     name: 'Strike!',        text: 'Punches send enemies flying twice as far, through a wider crowd.' },
  spa:     { parts: ['shower', 'leech'],  name: 'Spa Day',        text: 'The bucket also heals your own creatures by a third.' },
  fort:    { parts: ['nest', 'spout'],    name: 'Sea Fort',       text: 'Breakwaters spit twice as fast and last twice as long.' }
};
/* Picked before a run. Each one bends a rule for the whole climb. */
const CAPTAINS = {
  pip:    { name: 'Pip',        face: 'nipper',  text: 'Two more swaps to start, and another after every win.' },
  bea:    { name: 'Bea',        face: 'squirt',  text: 'Uses her power twice in a row. Has no Breakwater.' },
  shelly: { name: 'Old Shelly', face: 'turtle',  text: 'A free turtle joins every fight. Nippers stay away.' },
  mo:     { name: 'Mo',         face: 'hermit',  text: 'Shells picked up pay triple. Shells over time are cut by a third.' },
  gus:    { name: 'Gus',        face: 'oldclaw', text: 'Starts with a storm charm. The castle has half its health.' }
};
/* One power per run, on a button and with its own rest. Opponents always have the bucket. aim: tapping the beach places it.
   The bucket's charms work for the others too, under names of their own; `charms` and `joined` hold those. */
const POWERS = {
  bucket:  { name: 'Bucket', cd: 10, aim: true, text: 'Throw water on a crowd. It hurts, and washes small creatures back.', tap: 'Tap the Bucket! It soaks them and washes small ones back.', hint: 'You can also tap the beach to aim the bucket yourself.', charms: {}, joined: {} },
  ball:    { name: 'Beach Ball', cd: 14, aim: true, text: 'A giant ball rolls up the beach and flattens everyone in its way.', tap: 'Tap the Beach Ball! It rolls over everyone in its way.', hint: 'You can also tap the beach to pick the side it rolls up.',
    charms: { pail: ['Bigger Ball', 'The ball is wider and hits 35% harder.'], brigade: ['Spare Ball', 'The ball is ready again in half the time.'], ice: ['Snowball', 'Whoever the ball hits crawls for 4 seconds, and it hits 50% harder.'] }, joined: { storm: ['Ball Pit', 'Every throw is three balls side by side.'], flash: ['Flash Freeze', 'Lightning and the ball freeze anyone standing in the water for 3 seconds.'] } },
  whistle: { name: 'Whistle', cd: 18, text: 'All your creatures charge: much faster and stronger for 6 seconds.', tap: 'Tap the Whistle! All your creatures charge.',
    charms: { pail: ['Louder Whistle', 'The charge lasts 2 seconds longer.'], brigade: ['Deep Breath', 'The whistle is ready again in half the time.'] }, joined: { storm: ['All Hands', 'The whistle also calls two free creatures.'] } },
  snack:   { name: 'Ice Cream', cd: 19, aim: true, text: 'Drop a treat. Enemies nearby stop fighting and go eat it for 4 seconds.', tap: 'Tap the Ice Cream! Enemies near it stop fighting to eat.', hint: 'You can also tap the beach to drop it where you like.',
    charms: { pail: ['Double Scoop', 'Enemies smell it from further away, and it lasts a second longer.'], brigade: ['Full Cooler', 'The ice cream is ready again in half the time.'], ice: ['Brain Freeze', 'Whoever ate it crawls for 4 seconds afterwards.'] }, joined: { storm: ['Sundae', 'The ice cream lasts twice as long.'], flash: ['Flash Freeze', 'Lightning freezes anyone standing in the water for 3 seconds.'] } },
  moon:    { name: 'Moon Call', cd: 28, text: 'Call the tide in at once. It drags small enemies home, while yours swim: faster and stronger.', tap: 'Tap the Moon! The tide drags small enemies home, and yours swim.',
    charms: { pail: ['Full Moon', 'The tide you call reaches further.'], brigade: ['Restless Sea', 'The moon is ready again in half the time.'], ice: ['Cold Current', 'Enemies in a tide you call crawl for 4 seconds.'] }, joined: { storm: ['Tidal Wave', 'A tide you call also batters every enemy in it.'], flash: ['Flash Freeze', 'Lightning freezes anyone standing in the water for 3 seconds.'] } }
};
/* Harder runs, once a run has gone well. Mutation 3 means the first three rules here all apply, and each one changes how to play. */
const MUTATIONS = [
  { id: 'pails',  name: 'Quick Buckets', text: 'Opponents throw their bucket twice as often. Spread out.' },
  { id: 'masons', name: 'Tired Masons',  text: 'Your castle mends half as much between levels.' },
  { id: 'slim',   name: 'Slim Pickings', text: 'You choose from two cards instead of three.' },
  { id: 'tide',   name: 'Hungry Tide',   text: 'The tide comes back much sooner, and never sweeps their creatures home.' },
  { id: 'early',  name: 'Head Start',    text: 'Two of their creatures are already on the sand.' }
];
/* Mudge opens the first mutation. After that, beat the level 8 boss at the highest one you have to open the next. */
const opens = (heat, level) => (heat ? level >= 8 : level >= 4) && heat < MUTATIONS.length;
const TIERS = ['', 'Shell charm', 'Pearl charm', 'Storm charm'];
const HAND = 5, DECK = 8, RANKS = 3, BOSS_EVERY = 4;
/* Opponents' decks. Each draws its creatures from one of these, cheapest first, so it plays its own way. */
const DECKS = [
  { word: 'Crab crowd',     tip: 'Lots of small crabs at once.',     face: 'nipper',  cards: ['nipper', 'squirt', 'sponge', 'runner', 'oldclaw'],  buffs: ['buddy', 'claws', 'sale', 'drum', 'never', 'destiny', 'full'], greed: 0.1 },
  { word: 'Spitters',       tip: 'They shoot from the back.',     face: 'squirt',  cards: ['squirt', 'limpet', 'star', 'fiddler', 'hermit'],    buffs: ['twin', 'claws', 'drum', 'spout', 'cannon'], greed: 0.5 },
  { word: 'Fast feet',      tip: 'Quick, and early to attack.',     face: 'runner',  cards: ['runner', 'nipper', 'decor', 'squirt', 'oldclaw'],     buffs: ['feet', 'magnet', 'glass', 'legs', 'golden'], greed: 0.1 },
  { word: 'Shell wall',     tip: 'Slow to break.',     face: 'limpet',  cards: ['hermit', 'sponge', 'squirt', 'limpet', 'turtle'],     buffs: ['shells', 'sticky', 'thorns', 'leech', 'giants', 'home', 'full'], greed: 0.5 },
  { word: 'Deep water',     tip: 'At their best at high tide.',     face: 'eel',     cards: ['nipper', 'eel', 'mantis', 'turtle', 'fiddler'],     buffs: ['legs', 'feet', 'shells', 'bolt', 'flood', 'combo'], greed: 0.4 },
  { word: 'Spike club',     tip: 'They punish small crowds.',     face: 'urchin',  cards: ['boxer', 'urchin', 'star', 'limpet', 'oldclaw'],    buffs: ['thorns', 'gasp', 'shells', 'spout', 'king', 'bowl'], greed: 0.5 },
  { word: 'Big and slow',   tip: 'Few creatures, but huge ones.',   face: 'turtle',  cards: ['limpet', 'squirt', 'turtle', 'oldclaw', 'star'],    buffs: ['shells', 'leech', 'barrel', 'king', 'giants'], greed: 0.7 }
];
const BOSSES = [
  { kind: 'mudge', name: 'Mudge',         deck: 3, buffs: ['shells'] },
  { kind: 'brack', name: 'Captain Brack', deck: 1, buffs: ['claws', 'barrel'] },
  { kind: 'gale',  name: 'Auntie Gale',   deck: 4, buffs: ['feet', 'drum'] },
  { kind: 'octa',  name: 'Queen Octavia', deck: 6, buffs: ['shells', 'leech'] }
];
/* Beating the queen on this level wins the run. It can go on after that, for as long as the castle stands. */
const CROWN = 12;

/* What a tougher opponent pays when beaten. */
const PRIZES = { storm: 'a storm charm', unit: 'a second creature pick', mend: 'most of your castle mended', stall: 'a stop at the beach stall' };
/* Sand dollars are spent at the stall, which waits after some levels: once between bosses, or as a tougher opponent's prize. */
const PAY = { thrift: 3, win: 3, tough: 5, boss: 8, skip: 2 }, PRICE = { unit: 4, rank: 6, bigRank: 9, charm: [0, 5, 8, 13], mend: 4 }, STALL_EVERY = 4, STALL_AT = 3, BRACE = 25;
/* Runs are livelier than ordinary matches: both sides earn this much faster. */
const PACE = 1.25;
/* From this level on, a castle that loses a third of its health in a fight calls three free creatures, once. Works for both sides. */
const RALLY_FROM = 3;

/* ---------- castles in bottles ----------
   A finished run's castle, small enough to send as text: CRAB1~name~levels~beach~captain~creatures and ranks~charms~check.
   Creatures and charms go by their place in these lists, so only ever add to the end of them. */
const UNIT_KEYS = ['nipper', 'squirt', 'limpet', 'runner', 'hermit', 'urchin', 'eel', 'star', 'oldclaw', 'fiddler', 'turtle', 'sponge', 'boxer', 'mantis', 'decor'];
const CHARM_KEYS = ['shells', 'claws', 'feet', 'magnet', 'patch', 'sale', 'drum', 'spout', 'pail', 'buddy', 'twin', 'thorns', 'sticky', 'legs', 'leech', 'shock', 'gasp', 'barrel', 'glass', 'brigade', 'ice', 'king', 'never', 'bolt', 'cannon', 'flood', 'golden', 'giants', 'gull', 'crew', 'tight', 'destiny', 'pairs', 'brink', 'combo', 'bowl', 'vanish', 'full', 'home', 'surf', 'shower', 'nest'];
const BEACH_KEYS = ['pail', 'gull'], CAPTAIN_KEYS = ['pip', 'bea', 'shelly', 'mo', 'gus'], SIGNS = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ', sign = i => SIGNS[i];
const sum = t => { let h = 7; for (const c of t) h = (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0; return (h % 1296).toString(36).padStart(2, '0'); };
const whole = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
/* Bottles come from other people's phones: only known creatures and charms in fair amounts get through, and only names our own generator makes. */
function bottle(b) {
  if (!b || !Array.isArray(b.hand) || !whole(b.levels, 1, 999)) return null; const hand = [...new Set(b.hand)].filter(k => UNIT_KEYS.includes(k)).slice(0, DECK), ranks = {}, mods = {}; if (hand.length < 2) return null;
  for (const k of hand) ranks[k] = whole(b.ranks && b.ranks[k], 1, RANKS) ? b.ranks[k] : 1; for (const k of CHARM_KEYS) if (b.mods && whole(b.mods[k], 1, CHARMS[k].max)) mods[k] = b.mods[k];
  return { name: madeUp(b.name) ? b.name : 'someone', levels: b.levels, beach: BEACH_KEYS.includes(b.beach) ? b.beach : 'pail', captain: CAPTAIN_KEYS.includes(b.captain) ? b.captain : null, hand, ranks, mods };
}
function pack(raw) {
  const b = bottle(raw); if (!b) return ''; const t = ['CRAB1', b.name, b.levels, BEACH_KEYS.indexOf(b.beach), b.captain ? CAPTAIN_KEYS.indexOf(b.captain) : '-', b.hand.map(k => sign(UNIT_KEYS.indexOf(k)) + b.ranks[k]).join(''), CHARM_KEYS.filter(k => b.mods[k]).map(k => sign(CHARM_KEYS.indexOf(k)) + b.mods[k]).join('') || '-'].join('~'); return t + '~' + sum(t);
}
/* Finds a bottle anywhere in pasted text. */
function unpack(text) {
  const m = /CRAB1(?:~[\w.-]+){7}/.exec(String(text)); if (!m) return null; const p = m[0].split('~'), end = p.pop(); if (sum(p.join('~')) !== end.slice(0, 2)) return null;
  const pairs = (t, keys) => (t === '-' ? [] : (t.match(/../g) || []).map(x => [keys[SIGNS.indexOf(x[0])], +x[1]])), units = pairs(p[5], UNIT_KEYS);
  return bottle({ name: p[1], levels: +p[2], beach: BEACH_KEYS[p[3]], captain: CAPTAIN_KEYS[p[4]], hand: units.map(x => x[0]), ranks: Object.fromEntries(units), mods: Object.fromEntries(pairs(p[6], CHARM_KEYS)) });
}

function make(S) {
  const U = S.UNITS, DT = S.DT, all = S.GROW.flatMap(g => g.pick).concat('squirt');
  const has = (s, side, id) => (s.run ? s.run.mods[side][id] || 0 : 0);
  const any = (s, list) => list[Math.floor(S.rnd(s) * list.length)];

  const fused = (s, side, id) => FUSIONS[id].parts.every(k => has(s, side, k)), fusions = mods => Object.keys(FUSIONS).filter(id => FUSIONS[id].parts.every(k => mods[k]));
  const led = (s, side, id) => side === 0 && !!s.run && s.run.captain === id;
  const mutant = (s, id) => MUTATIONS.findIndex(m => m.id === id) < (s.run.heat || 0);
  const barred = (s, k) => k === 'nipper' && s.run.captain === 'shelly';

  /* A charm for one creature is only worth offering to a side that has it, and some don't go with a captain or another charm. */
  const heir = (s, i) => (i === 0 && s.run.captain === 'shelly' ? 'hermit' : 'nipper');
  const powerOf = (s, i) => (i === 0 && POWERS[s.run.power] ? s.run.power : 'bucket');
  function suits(s, i, k, hand, mods) {
    if (k === 'destiny') return hand.includes(heir(s, i));
    if (k === 'home' && mods.never) return true;
    if (k === 'surf') return !mods.legs && !mods.flood;
    if (k === 'nest') return i === 0 && s.run.captain !== 'bea';
    if (k === 'shower') return i === 0 && powerOf(s, i) === 'bucket'; // opponents never aim at their own
    if (k === 'ice') return powerOf(s, i) !== 'whistle';
    return !CHARMS[k].needs || CHARMS[k].needs.some(n => hand.includes(n));
  }
  /* A player's very first run is a guided one: it starts with one pick and one power, and the rest arrives a level at a time. */
  const GUIDE = { wall: 2, chest: 3, paths: 3 }, shows = (s, what) => !s.run || !s.run.guide || s.run.level >= GUIDE[what];
  /* Its first two castles are smaller, so that a first win doesn't take four minutes (tools/newcomer.js). */
  const FIRST = [0.7, 0.8];
  function create(seed, beach, captain, heat, power, guide) {
    const s = S.create(seed); heat = whole(heat, 0, MUTATIONS.length) ? heat : 0;
    captain = CAPTAINS[captain] ? captain : null; const first = captain === 'shelly' ? 'hermit' : 'nipper', full = captain === 'gus' ? 310 : 620;
    s.run = { beach: S.beachOf(beach).id, captain, heat, power: Object.hasOwn(POWERS, power) ? power : 'bucket', bought: 0, cash: 0, cuts: 0, stall: false, stock: null, level: 1, phase: 'pick', guide: !!guide, picks: guide ? ['unit'] : captain === 'gus' ? ['storm', 'unit', 'charm'] : ['unit', 'charm'], offer: null, rerolls: captain === 'pip' ? 4 : 2, chest: false, foe: null, mods: [{}, {}], ranks: [{ [first]: 1 }, {}], hand: [first], hp: full, max: full, tier: 0, time: 0, kills: 0, sent: [0, 0], cannon: [8, 8], gulls: [] };
    s.run.rivals = [opponent(s, 1)]; s.run.path = 0; s.run.foe = s.run.rivals[0]; setup(s); deal(s); return s;
  }
  /* Every mutation puts opponents a quarter of a level further up this climb.
     Opponents get few charms, so that joining them up stays the player's trick. Instead their creatures' health and damage climb: gently at first,
     then steeply from level 7, where a good run starts to stack. The opponent's card shows it. */
  const boost = level => +(1 + (level - 1) * 0.06 + Math.pow(Math.max(0, level - 6), 1.5) * 0.16).toFixed(2);
  /* ---------- the next opponent: a deck, some charms, a beach, and every fourth one a boss ---------- */
  /* Mudge comes first, Brack or Gale second, and the queen third. Past her, all four take turns. */
  const bossAt = (s, level) => { const n = level / BOSS_EVERY - 1; return n === 0 ? BOSSES[0] : n === 1 ? BOSSES[S.rnd(s) < 0.5 ? 1 : 2] : n === 2 ? BOSSES[3] : BOSSES[(n + 1) % 4]; };
  function opponent(s, level, hard) {
    const boss = level % BOSS_EVERY === 0 ? bossAt(s, level) : null, last = hard || s.run.foe;
    const deck = boss ? DECKS[boss.deck] : any(s, DECKS.filter(d => !last || d.word !== last.style)), skill = Math.min(1, 0.15 + level / 11);
    const mods = {}, want = Math.floor(level / 2) + Math.floor(Math.max(0, level - 6) / 3) + (level > 4 && boss ? 1 : 0) + (hard ? 2 : 0), give = id => { mods[id] = (mods[id] || 0) + 1; };
    const hand = deck.cards.slice(0, Math.min(HAND, 2 + Math.floor(level / 3))), ranks = {}; hand.forEach(k => { ranks[k] = 1; });
    // word gets around: against someone who slings pebbles, most opponents bring a Sponge Crab
    if (level > 3 && s.run.hand.includes('fiddler') && !hand.includes('sponge') && S.rnd(s) < 0.75) { hand[1] = 'sponge'; delete ranks[deck.cards[1]]; ranks.sponge = 1; }
    // and against a crowd of raised Nippers, an Urchin
    if (level > 3 && s.run.ranks[0].nipper > 1 && !hand.includes('urchin') && S.rnd(s) < 0.75) { const i = Math.min(hand.length - 1, hand[1] === 'sponge' ? 2 : 1); delete ranks[hand[i]]; hand[i] = 'urchin'; ranks.urchin = 1; }
    if (boss) boss.buffs.forEach(give);
    const open = level < 6 ? 2 : 3;                              // storm charms only turn up later
    for (let i = boss ? 2 : 0; i < want; i++) {
      const left = l => l.filter(k => suits(s, 1, k, hand, mods) && CHARMS[k].tier <= open && (mods[k] || 0) < CHARMS[k].max), mine = left(deck.buffs), rest = left(Object.keys(CHARMS)).filter(k => !['patch', 'crew', 'tight'].includes(k));
      if (mine.length + rest.length) give(any(s, mine.length && (i < 3 || !rest.length) ? mine : rest));
    }
    for (let i = 0; i < Math.floor((level - 2) / 2); i++) { const l = hand.filter(k => ranks[k] < RANKS); if (l.length) ranks[any(s, l)]++; }
    const twist = !boss && level > 1 && S.rnd(s) < 0.65 ? any(s, S.twistsFor(s.run.beach).filter(t => !last || t.id !== last.twist)).id : null;
    return { prize: hard ? any(s, Object.keys(PRIZES).filter(k => k !== 'mend' || s.run.hp < s.run.max * 0.75)) : null, name: boss ? boss.name : handle(() => S.rnd(s)), boss: boss && boss.kind, style: deck.word, face: boss ? 'b' + boss.kind : deck.face, hand, ranks, mods, twist,
      hp: Math.round((250 + level * 42) * (boss && level > 8 ? 1.2 : hard ? 1.2 : 1) * (mods.golden ? 0.75 : 1)), mult: +Math.min(2.2, 0.5 + level * 0.05 + (hard ? 0.06 : 0)).toFixed(2), grit: boost(level + (s.run.heat || 0) * 0.25),
      think: +(2 - skill * 1.45).toFixed(2), smart: +skill.toFixed(2), greed: deck.greed };
  }
  /* A castle from a bottle takes the tougher opponent's place. It keeps its creatures and charms as far as this level allows, so it is a fair fight at any height. */
  const FROM_LEVEL = 3;
  function uncork(s, foe, b) {
    const level = s.run.level, best = b.hand.slice().sort((x, y) => b.ranks[y] - b.ranks[x] || U[x].cost - U[y].cost), hand = best.slice(0, Math.max(2, foe.hand.length)).sort((x, y) => U[x].cost - U[y].cost), ranks = Object.fromEntries(hand.map(k => [k, 1])), mods = {};
    let up = Object.values(foe.ranks).reduce((a, r) => a + r - 1, 0); for (let go = true; up > 0 && go;) { go = false; for (const k of best) if (up > 0 && ranks[k] < b.ranks[k]) { ranks[k]++; up--; go = true; } }
    let room = Object.values(foe.mods).reduce((a, n) => a + n, 0); const list = Object.keys(b.mods).filter(k => k !== 'patch' && (level > 5 || CHARMS[k].tier < 3)).sort((x, y) => CHARMS[y].tier - CHARMS[x].tier || CHARM_KEYS.indexOf(x) - CHARM_KEYS.indexOf(y));
    for (let go = true; room > 0 && go;) { go = false; for (const k of list) if (room > 0 && (mods[k] || 0) < b.mods[k]) { mods[k] = (mods[k] || 0) + 1; room--; go = true; } }
    return Object.assign(foe, { name: b.name, bottle: { levels: b.levels, captain: b.captain, own: !!b.own, friend: !!b.friend }, style: 'Castle in a bottle', face: best[0], hand, ranks, hp: Math.round(foe.hp / (foe.mods.golden ? 0.75 : 1) * (mods.golden ? 0.75 : 1)), mods, greed: 0.35 });
  }
  /* Clears the sand and puts both sides back at their castles. The run itself carries on. */
  function setup(s) {
    const r = s.run, f = r.foe, twist = S.TWISTS.find(t => t.id === f.twist), rules = Object.assign({ king: 4 }, S.beachOf(r.beach).rules, twist && twist.rules);
    if (mutant(s, 'tide')) { rules.low = Math.min(rules.low || 99, 15); rules.first = Math.min(rules.first || 99, 16); }
    if (has(s, 0, 'flood') || has(s, 1, 'flood')) rules.low = rules.first = 12;
    delete s.boss; Object.assign(s, S.create(s.rng, { rules, boss: f.boss, mult1: f.mult }));
    const [p, q] = s.sides; r.mods[1] = f.mods; r.ranks[1] = f.ranks;
    p.shells = q.shells = Math.max(p.shells, 85); deck(s, p); p.tier = r.tier; p.hp = r.hp; p.max = r.max; q.hand = f.hand.slice(); q.tier = Math.min(3, Math.floor(r.level / 3)); q.hp = q.max = Math.round(f.hp * (r.guide && FIRST[r.level - 1] || 1));
    if (r.fate) r.fate[1] = 0; r.chest = false; r.guard = r.level < RALLY_FROM ? null : [p.hp - p.max / 3, q.hp - q.max / 3]; r.sent = [0, 0]; r.cannon = [8, 8]; r.gulls = [0, 1].map(() => ({ wait: 9, hover: 0, x: 0, y: 0, to: 0 }));
  }
  /* Five cards show at a time. In a bigger deck, a card that was just sent goes to the back of the line. */
  function deck(s, p) { const l = s.run.hand.slice(); if (l.length > HAND) for (let i = l.length - 1; i > 0; i--) { const j = Math.floor(S.rnd(s) * (i + 1)); [l[i], l[j]] = [l[j], l[i]]; } p.hand = l.slice(0, HAND); p.line = l.slice(HAND); }
  /* Runs saved by an older version lack whatever was added since. */
  function adopt(s) {
    const r = s.run, [p, q] = s.sides; r.beach = S.beachOf(r.beach).id; r.captain = r.captain || null; r.power = powerOf(s, 0); r.cash = r.cash || 0; r.cuts = r.cuts || 0; r.rivals = r.rivals || [r.foe]; r.path = r.path || 0;
    for (const x of s.sides) { x.bucket = x.bucket || 0; x.line = x.line || []; }
    if (r.guard === undefined) r.guard = r.level < RALLY_FROM ? null : [p.hp - p.max / 3, q.hp - q.max / 3];
  }
  /* Between bosses there are two opponents to choose from: the second is tougher and pays a prize. */
  function path(s, i) { const r = s.run; if (r.phase !== 'vs' || !r.rivals[i]) return false; r.path = i; r.foe = r.rivals[i]; setup(s); return true; }
  /* Going without the mid-fight charm pays a few sand dollars, so holding back a win just to buy one is not the obvious thing to do. */
  const saved = s => (shows(s, 'chest') && !s.run.chest ? PAY.thrift : 0);
  /* The run is won the moment the queen's castle falls. */
  const crowned = s => !!s.over && s.over.winner === 0 && s.run.level === CROWN;
  /* A guided first run forgives one lost fight: the same opponent again, with a mended castle. */
  const canRetry = s => !!s.over && s.over.winner === 1 && !!s.run.guide && !s.run.again;
  function retry(s) { if (!canRetry(s)) return false; const r = s.run; r.again = true; r.time += s.t; r.max = s.sides[0].max; r.hp = r.max; r.picks = []; r.offer = null; setup(s); r.phase = 'vs'; return true; }
  /* Call once a level is won and its castle has finished falling. */
  function advance(s, bottles) {
    const r = s.run; if (!s.over || s.over.winner !== 0) return false; const p = s.sides[0], boss = r.foe.boss, prize = r.foe.prize;
    r.time += s.t; r.max = p.max; r.cash += (boss ? PAY.boss : prize ? PAY.tough : PAY.win) + saved(s); if (r.captain === 'pip') r.rerolls++;
    if (boss) { r.max += 80; r.tier = Math.min(3, r.tier + 1); r.rerolls++; } r.hp = Math.min(r.max, Math.round(Math.max(1, p.hp) + r.max * (boss ? 0.6 : prize === 'mend' ? 0.85 : 0.35) * (mutant(s, 'masons') ? 0.5 : 1)));
    if (r.fate) r.fate[0] = Math.floor(r.fate[0] / 2);
    r.level++; r.stock = null; r.stall = prize === 'stall' || r.level % STALL_EVERY === STALL_AT; r.foe = opponent(s, r.level); r.rivals = r.foe.boss || !shows(s, 'paths') ? [r.foe] : [r.foe, opponent(s, r.level, r.foe)];
    // a friend's bottle always washes up at the next chance; others about every second level, and never twice in one run
    const seen = r.met || (r.met = []), sea = (bottles || []).filter(b => !seen.includes(pack(b))), mail = sea.filter(b => b.friend); if (r.rivals.length > 1 && r.level >= FROM_LEVEL && sea.length && (mail.length || S.rnd(s) < 0.55)) { const b = any(s, mail.length ? mail : sea); seen.push(pack(b)); uncork(s, r.rivals[1], b); }
    r.path = 0; r.picks = ['unit', boss ? 'storm' : 'charm']; if (prize === 'storm' || prize === 'unit') r.picks.push(prize); setup(s); deal(s); return true;
  }
  function ready(s) {
    if (s.run.phase !== 'vs') return false; s.run.phase = 'fight';
    if (s.run.captain === 'shelly') { const u = S.add(s, 0, 'turtle', S.LANE.cx, S.frontY(0) - 8); outfit(s, u); }
    if (mutant(s, 'early')) s.run.foe.hand.slice(-2).forEach((k, i) => onSend(s, S.add(s, 1, k, S.LANE.cx + (i ? 16 : -16), S.frontY(1) + 26)));
    return true;
  }
  /* ---------- picks ---------- */
  function deal(s) {
    const r = s.run, mid = r.chest === 'open'; const size = mutant(s, 'slim') ? 2 : 3; let cards = [], tier = 0, kind = 'unit';
    for (; r.picks.length && !cards.length; cards.length || r.picks.shift()) {
      kind = r.picks[0];
      if (kind === 'unit') {
        const own = r.level === 1 && r.hand.length < 2 ? [] : r.hand.filter(k => r.ranks[0][k] < RANKS), fresh = r.hand.length < DECK ? all.filter(k => !r.hand.includes(k) && !barred(s, k) && (r.level > 1 || (k !== 'star' && U[k].cost < 100))) : [];
        while (cards.length < size && own.length + fresh.length) { const list = fresh.length && (!own.length || S.rnd(s) < 0.65) ? fresh : own; cards.push(list.splice(Math.floor(S.rnd(s) * list.length), 1)[0]); }
      } else {
        tier = kind === 'storm' ? 3 : S.rnd(s) < 0.28 + r.level * 0.02 ? 2 : 1;
        for (let t = tier; cards.length < size && t > 0;) { const l = Object.keys(CHARMS).filter(k => CHARMS[k].tier === t && free(s, k) && !cards.includes(k)); if (l.length) cards.push(any(s, l)); else t--; }
      }
    }
    if (!cards.length && r.stall && !mid) { r.offer = null; r.phase = 'stall'; if (!r.stock) stock(s); } else if (cards.length) { r.phase = 'pick'; r.offer = { kind: kind === 'unit' ? 'unit' : 'charm', tier, cards }; } else { r.offer = null; r.phase = mid ? 'fight' : 'vs'; if (mid) r.chest = true; }
  }
  const free = (s, k) => has(s, 0, k) < CHARMS[k].max && suits(s, 0, k, s.run.hand, s.run.mods[0]) && !(k === 'buddy' && s.run.captain === 'shelly');
  function reroll(s) { const r = s.run; if (r.phase !== 'pick' || r.rerolls < 1) return false; r.rerolls--; deal(s); return true; }
  function choose(s, i) {
    const r = s.run, p = s.sides[0]; if (r.phase !== 'pick') return false; const k = r.offer.cards[i]; if (!k) return false;
    if (r.offer.kind === 'unit') gainUnit(s, k); else gainCharm(s, k);
    r.picks.shift(); deal(s); s.ev.push({ k: 'chosen', what: k }); return true;
  }
  /* A small deck can be a plan, so a creature may be turned down for a few sand dollars. */
  const canSkip = s => s.run.phase === 'pick' && s.run.offer.kind === 'unit' && s.run.hand.length > 1;
  function skip(s) { if (!canSkip(s)) return false; s.run.cash += PAY.skip; s.run.picks.shift(); deal(s); return true; }
  /* Every creature in the deck also shores up the castle, so a big deck is worth something too. */
  function brace(s, n) { const r = s.run, p = s.sides[0]; r.max = p.max += n; r.hp = p.hp = Math.max(1, Math.min(p.max, p.hp + n)); }
  function gainUnit(s, k) { const r = s.run; if (r.hand.includes(k)) r.ranks[0][k]++; else { r.hand.push(k); r.ranks[0][k] = 1; brace(s, BRACE); } deck(s, s.sides[0]); for (const u of s.units) if (u.side === 0) outfit(s, u); }
  function gainCharm(s, k) {
    const r = s.run, p = s.sides[0], m = r.mods[0];
    m[k] = (m[k] || 0) + 1;
    if (k === 'patch') { p.max += 40; p.hp = Math.min(p.max, p.hp + 220); }
    if (k === 'golden') { p.max = Math.round(p.max * 0.75); p.hp = Math.min(p.hp, p.max); }
    if (k === 'flood') { s.rules.low = 12; if (s.tide.phase === 'low') s.tide.left = Math.min(s.tide.left, 12); }
    r.hp = p.hp; r.max = p.max;
    for (const u of s.units) if (u.side === 0) outfit(s, u);
  }
  /* ---------- the beach stall ---------- */
  function stock(s) {
    const r = s.run, cards = [], fresh = all.filter(k => !r.hand.includes(k) && !barred(s, k)), own = r.hand.filter(k => r.ranks[0][k] < RANKS), take = l => l.splice(Math.floor(S.rnd(s) * l.length), 1)[0];
    for (let i = 0; i < 2 && fresh.length && r.hand.length < DECK; i++) cards.push({ kind: 'unit', id: take(fresh), price: PRICE.unit });
    if (own.length) { const id = take(own); cards.push({ kind: 'unit', id, price: U[id].cost > 100 ? PRICE.bigRank : PRICE.rank }); }
    const tier = S.rnd(s) < 0.25 ? 3 : S.rnd(s) < 0.6 ? 2 : 1, half = Object.values(FUSIONS).flatMap(f => (f.parts.some(k => has(s, 0, k)) ? f.parts : [])).filter(k => free(s, k) && !has(s, 0, k)), l = half.length && S.rnd(s) < 0.5 ? half : Object.keys(CHARMS).filter(k => CHARMS[k].tier === tier && k !== 'patch' && free(s, k));
    if (l.length) { const id = any(s, l); cards.push({ kind: 'charm', id, price: PRICE.charm[CHARMS[id].tier] }); }
    cards.push({ kind: 'mend', id: 'mend', price: PRICE.mend }); r.stock = cards;
  }
  const canBuy = (s, i) => { const r = s.run, c = r.phase === 'stall' && r.stock[i]; return !!c && !c.sold && r.cash >= c.price && !(c.kind === 'mend' && r.hp >= r.max) && !(c.kind === 'unit' && !r.hand.includes(c.id) && r.hand.length >= DECK) && !(c.kind === 'unit' && r.ranks[0][c.id] >= RANKS); };
  function buy(s, i) {
    if (!canBuy(s, i)) return false; const r = s.run, p = s.sides[0], c = r.stock[i]; r.cash -= c.price; c.sold = true;
    if (c.kind === 'unit') gainUnit(s, c.id); else if (c.kind === 'charm') gainCharm(s, c.id); else { r.hp = p.hp = Math.min(r.max, Math.round(r.hp + r.max * 0.35)); }
    return true;
  }
  /* Letting a card go costs a little more each time, and its ranks go with it. */
  const cutCost = s => 2 + s.run.cuts * 2, canCut = s => s.run.phase === 'stall' && s.run.hand.length > 2 && s.run.cash >= cutCost(s);
  function cut(s, k) { const r = s.run; if (!canCut(s) || !r.hand.includes(k)) return false; r.cash -= cutCost(s); r.cuts++; r.hand.splice(r.hand.indexOf(k), 1); delete r.ranks[0][k]; brace(s, -BRACE); deck(s, s.sides[0]); return true; }
  function leave(s) { const r = s.run; if (r.phase !== 'stall') return false; r.stall = false; r.stock = null; setup(s); r.phase = 'vs'; return true; }
  /* Once a level, shells can buy a charm in the middle of the fight. */
  /* The price climbs with the level and with every charm bought before, so buying one is a choice and not a habit. */
  const chestCost = s => 50 + s.run.level * 10 + (s.run.bought || 0) * 30;
  const canChest = s => shows(s, 'chest') && !s.over && s.run.phase === 'fight' && !s.run.chest && s.sides[0].shells >= chestCost(s);
  function chest(s) { if (!canChest(s)) return false; s.sides[0].shells -= chestCost(s); s.run.bought = (s.run.bought || 0) + 1; s.run.chest = 'open'; s.run.picks = ['charm']; deal(s); return true; }

  /* ---------- what a creature is worth right now ---------- */
  function outfit(s, u) {
    if (u.type === 'breakwater') return; const i = u.side, old = u.hp / u.max, rank = (s.run.ranks[i][u.type] || 1) - 1, n = id => has(s, i, id), grit = i ? s.run.foe.grit : 1;
    let hp = grit * (1 + rank * 0.4 + n('shells') * 0.18), pw = grit * (1 + rank * 0.3 + n('claws') * 0.18), sp = 1 + n('feet') * 0.15;
    if (n('crew')) { const c = 1 + 0.05 * (i ? s.sides[1] : s.run).hand.length; hp *= c; pw *= c; }
    if (n('legs') && U[u.type].tide === 'swept') hp *= 1.15; if (n('glass')) { pw *= 1.5; hp *= 0.75; } if (n('giants')) { hp *= 1.5; pw *= 1.3; } if (u.giant) { hp *= 2.4; pw *= 1.9; sp *= 0.85; } if (u.fate) { hp *= 1 + u.fate * 0.28; pw *= 1 + u.fate * 0.13; }
    u.max = Math.round(U[u.type].hp * hp); u.hp = Math.min(u.max, old * u.max); u.pw = pw; u.sp = sp; u.rt = 1 - n('feet') * 0.09; u.big = u.giant ? 1.5 : n('giants') ? 1.25 : 1;
    if (u.fate) u.big = +Math.min(2.6, u.big * (1 + u.fate * 0.1)).toFixed(2);
  }
  /* ---------- the Crab of Destiny ----------
     u.fate is its size, from 2 to 12. One at a time: when it falls, the next one sent starts small again. */
  const SMALL = 2, GRAND = 12;
  const fates = s => s.run.fate || (s.run.fate = [0, 0]);
  function anoint(s, u) { const i = u.side; if (!has(s, i, 'destiny') || u.type !== heir(s, i) || s.units.some(e => e.side === i && e.fate)) return; u.fate = Math.max(SMALL, fates(s)[i]); fates(s)[i] = u.fate; s.ev.push({ k: 'chosen1', x: u.x, y: u.y, side: i }); }
  function swell(s, x, y, side) { const u = s.units.find(e => e.side === side && e.fate && e.hp > 0); if (!u || u.fate >= GRAND || Math.hypot(u.x - x, u.y - y) > 46) return; u.fate++; fates(s)[side] = u.fate; const was = u.max; outfit(s, u); u.hp = Math.min(u.max, u.hp + was * 0.06); s.ev.push({ k: 'bigger', x: u.x, y: u.y, side }); }
  function onSend(s, u, paid) {
    const i = u.side, p = s.sides[i], royal = fused(s, i, 'royal'); anoint(s, u); if (has(s, i, 'king') && ++s.run.sent[i] % (royal ? 3 : 4) === 0) u.giant = true; outfit(s, u);
    if (p.line && p.line.length && p.hand.includes(u.type)) { p.hand[p.hand.indexOf(u.type)] = p.line.shift(); p.line.push(u.type); }
    if (tight(s, i)) p.cds[u.type] *= 0.75;
    if (royal && u.giant) for (const d of [-14, 14]) outfit(s, S.add(s, i, 'nipper', u.x + d, u.y + S.home(i) * 4));
    if (paid && has(s, i, 'pairs')) outfit(s, S.add(s, i, u.type, u.x > S.LANE.cx ? u.x - 12 : u.x + 12, u.y + S.home(i) * 5));
    if (has(s, i, 'buddy') && u.type === 'nipper') outfit(s, S.add(s, i, 'nipper', u.x > S.LANE.cx ? u.x - 14 : u.x + 14, u.y + S.home(i) * 4));
  }
  const tight = (s, i) => has(s, i, 'tight') && (i ? s.sides[1] : s.run).hand.length < 5;
  /* Ranks cost nothing extra to send, except for Nippers: at 20 shells apiece, a crowd of raised ones ran over everything. */
  const NIP = 0.2, costMult = (s, i, type) => (type === 'nipper' ? 1 + NIP * ((s.run.ranks[i].nipper || 1) - 1) : 1) * Math.pow(0.9, has(s, i, 'sale')) * (tight(s, i) ? 0.85 : 1) * (has(s, i, 'giants') ? 1.15 : 1) * (has(s, i, 'pairs') ? 1.8 : 1);
  const income = (s, i) => (S.INCOME.base + S.INCOME.tier * s.sides[i].tier + has(s, i, 'magnet')) * (has(s, i, 'golden') ? 1.7 : 1) * (led(s, i, 'mo') ? 2 / 3 : 1) * PACE;
  const lootMult = (s, i) => (led(s, i, 'mo') ? 3 : 1), noWall = (s, i) => led(s, i, 'bea'), spare = (s, i) => (led(s, i, 'bea') ? S.rest(s, i) : 0);
  const bucket = (s, i) => ({ dmg: (1 + s.run.level * 0.06) * (1 + has(s, i, 'pail') * 0.35) * (has(s, i, 'ice') ? 1.5 : 1), r: 1 + has(s, i, 'pail') * 0.18, cd: (has(s, i, 'brigade') ? 0.5 : 1) * (i && mutant(s, 'pails') ? 0.5 : 1), chill: has(s, i, 'ice') ? 4 : 0, wake: has(s, i, 'shower') ? 5 : 0, heal: fused(s, i, 'spa'), freeze: fused(s, i, 'flash'), storm: fused(s, i, 'storm') });
  const tideOf = (s, u) => { const t = U[u.type].tide; return s.tide.called && !u.side ? 'swims' : t !== 'swept' ? t : has(s, u.side, 'legs') ? 'swims' : has(s, u.side, 'flood') || (u.side && mutant(s, 'tide')) ? 'holds' : t; };

  function rally(s, i) {
    const cheap = s.sides[i].hand.filter(k => U[k].cost <= 80); s.run.guard[i] = null;
    for (const x of [-18, 0, 18]) onSend(s, S.add(s, i, cheap.length ? any(s, cheap) : 'nipper', S.LANE.cx + x, S.frontY(i) - S.home(i) * 8));
    s.ev.push({ k: 'rally', side: i, y: S.frontY(i) });
  }
  /* ---------- charms that act by themselves ---------- */
  function step(s) {
    const r = s.run;
    for (const i of [0, 1]) {
      if (r.guard && r.guard[i] !== null && !s.over && s.sides[i].hp <= r.guard[i]) rally(s, i);
      if (has(s, i, 'cannon') && (r.cannon[i] -= DT) <= 0) {
        let foes = s.units.filter(u => u.side !== i && u.type !== 'breakwater'); r.cannon[i] = foes.length ? 8 : 1;
        for (let k = fused(s, i, 'salvo') ? 2 : 1, best, bn; k > 0 && foes.length; k--) {
          best = null; bn = 0; for (const a of foes) { const n = foes.filter(b => Math.hypot(a.x - b.x, a.y - b.y) < 26).length; if (n > bn) { bn = n; best = a; } }
          foes = foes.filter(b => Math.hypot(best.x - b.x, best.y - b.y) >= 26); s.shots.push({ kind: 'pebble', side: i, type: 'fiddler', dmg: 40 + r.level * 5, x: S.LANE.cx, y: S.frontY(i), sx: S.LANE.cx, sy: S.frontY(i) + S.home(i) * 6, tx: best.x, ty: best.y, to: best.id, k: 0, dur: 0.9 });
        }
      }
      if (!has(s, i, 'gull')) continue; const q = r.gulls[i];
      if (q.hover <= 0) { if ((q.wait -= DT) > 0) continue; const prey = s.units.filter(u => u.side !== i && !u.giant && !U[u.type].boss && u.type !== 'breakwater').sort((a, b) => Math.abs(a.y - S.frontY(i)) - Math.abs(b.y - S.frontY(i)) || a.id - b.id)[0]; if (!prey) { q.wait = 1; continue; } q.to = prey.id; q.x = prey.x; q.y = prey.y; q.hover = 1.5; s.ev.push({ k: 'gull' }); }
      else { const u = s.units.find(e => e.id === q.to); if (u) { q.x = u.x; q.y = u.y; } if ((q.hover -= DT) > 0) continue; q.wait = 14; if (u) { s.units.splice(s.units.indexOf(u), 1); s.sides[u.side].stats.lost++; if (!i) r.kills++; } s.ev.push({ k: 'snatch', x: q.x, y: q.y, type: u && u.type, side: 1 - i }); }
    }
  }
  /* How hard a side hits while its castle crumbles. */
  const nerve = (s, i) => (has(s, i, 'brink') ? 1 + 0.8 * (1 - Math.max(0, s.sides[i].hp) / s.sides[i].max) : 1);
  /* A bite or punch by u has just felled someone. */
  function onFell(s, u) { if (u.type === 'mantis' && has(s, u.side, 'combo')) u.cd = 0.3; if (u.type === 'decor' && has(s, u.side, 'vanish')) { u.seen = 0; u.hp = Math.min(u.max, u.hp + u.max * 0.4); } }
  /* A Boxer Crab's target, already shoved, crashes into whoever is around it. */
  function crash(s, u, e, dmg) {
    const far = fused(s, u.side, 'strike'); if (!has(s, u.side, 'bowl')) return; let n = 0;
    for (const o of s.units) if (o !== e && o.side === e.side && o.type !== 'breakwater' && Math.hypot(o.x - e.x, o.y - e.y) < (far ? 30 : 20)) { o.hp -= dmg * 0.6; o.hurt = 0.14; n++; const lim = S.frontY(o.side) - S.home(o.side) * 2, h = S.home(o.side); o.y += h * 5; if ((o.y - lim) * h > 0) o.y = lim; s.ev.push({ k: 'hit', x: o.x, y: o.y, type: 'boxer' }); }
    if (n) { e.hp -= dmg * 0.4; e.hurt = 0.14; }
  }
  const knock = (s, i) => (fused(s, i, 'strike') ? 2 : 1);
  /* A Bare Hermit on a shell moves in. True when the shell is taken. */
  function moveIn(s, u) { if (u.type !== 'bare' || !has(s, u.side, 'home')) return false; u.type = 'hermit'; if (fused(s, u.side, 'manor')) u.giant = true; outfit(s, u); u.hp = u.max; s.ev.push({ k: 'house', x: u.x, y: u.y, side: u.side }); return true; }
  /* What a Breakwater does with a lookout on top. */
  function lookout(s, b) {
    if (!has(s, b.side, 'nest') || b.cd > 0) return; let best = null, bd = 58; for (const e of s.units) if (e.side !== b.side && e.type !== 'breakwater' && e.hp > 0 && !S.hidden(e)) { const k = Math.hypot(e.x - b.x, e.y - b.y); if (k < bd) { bd = k; best = e; } }
    if (!best) return; b.cd = fused(s, b.side, 'fort') ? 0.55 : 1.1; s.shots.push({ kind: 'drop', side: b.side, type: 'squirt', dmg: 12 + s.run.level * 2, x: b.x, y: b.y - 8, sx: b.x, sy: b.y - 8, tx: best.x, ty: best.y, to: best.id, k: 0, dur: 0.4 });
  }
  const lasting = (s, i) => (fused(s, i, 'fort') ? 0.5 : 1);
  /* What a Sponge Crab may hold: enough to matter, never enough to clear the beach. */
  const soaked = (s, u, dmg) => { if (has(s, u.side, 'full')) u.held = Math.min(40 + s.run.level * 8, (u.held || 0) + dmg); };
  const zap = (s, u, dmg) => { u.hp -= dmg; u.hurt = 0.14; s.ev.push({ k: 'zap', x: u.x, y: u.y }); };
  function onHigh(s) {
    if (s.tide.called) for (const u of s.units) if (u.side && u.type !== 'breakwater' && S.flooded(s, u.y)) { if (has(s, 0, 'ice')) u.chill = 4; if (fused(s, 0, 'storm')) { u.hp -= 24 + s.run.level * 4; u.hurt = 0.14; s.ev.push({ k: 'num', x: u.x, y: u.y, val: 24 + s.run.level * 4 }); } }
    for (const u of s.units) if (has(s, 1 - u.side, 'bolt') && u.type !== 'breakwater' && S.flooded(s, u.y)) { zap(s, u, 26 + s.run.level * 3 + u.max * 0.12); if (fused(s, 1 - u.side, 'flash')) u.froze = 3; } }
  function onPick(s, i, l) { const n = has(s, i, 'shock'); if (!n) return; const far = u => Math.hypot(u.x - l.x, u.y - l.y); for (const u of s.units.filter(u => u.side !== i && u.type !== 'breakwater' && far(u) < 90).sort((a, b) => far(a) - far(b) || a.id - b.id).slice(0, fused(s, i, 'chain') ? 3 : 1)) zap(s, u, (15 + s.run.level * 2) * n); }
  /* Returns true when the creature stays on the beach as something else. */
  function onDeath(s, u) {
    const r = s.run, i = u.side; if (u.type === 'breakwater') return false; if (i) r.kills++; swell(s, u.x, u.y, 1 - i);
    if (u.held > 8) { for (const e of s.units) if (e.side !== i && Math.hypot(e.x - u.x, e.y - u.y) < 30 + U[e.type].r * 0.5) { e.hp -= u.held; e.hurt = 0.14; } s.ev.push({ k: 'soak', x: u.x, y: u.y, side: i, n: 3, big: 1.2 }); u.held = 0; }
    if (u.fate > SMALL && fused(s, i, 'prophecy')) { u.fate = Math.max(SMALL, Math.floor(u.fate / 2)); fates(s)[i] = u.fate; outfit(s, u); u.hp = u.max; s.ev.push({ k: 'crack', x: u.x, y: u.y, side: i }); return true; }
    const n = has(s, i, 'gasp'); if (n) { for (const e of s.units) if (e.side !== i && Math.hypot(e.x - u.x, e.y - u.y) < 22 + U[e.type].r) { e.hp -= (13 + r.level * 2) * n; e.hurt = 0.14; } s.ev.push({ k: 'boom', x: u.x, y: u.y, type: 'urchin' }); }
    if (has(s, i, 'never') && u.type !== 'bare' && (S.rnd(s) < 0.5 || fused(s, i, 'endless'))) { u.giant = false; u.type = 'bare'; u.hp = u.max = 1; outfit(s, u); u.hp = u.max; s.ev.push({ k: 'crack', x: u.x, y: u.y, side: i }); return true; }
    if (u.fate) fates(s)[i] = 0; return false;
  }
  /* Levels first, then the quicker run. One number, so runs sort simply. */
  const beaten = s => s.run.level - (s.over && s.over.winner === 0 ? 0 : 1);
  /* A mutation is worth 15% more. */
  const score = s => Math.round(beaten(s) * (1 + (s.run.heat || 0) * 0.15) * 10000) + Math.max(0, 9999 - Math.floor(s.run.time + s.t));
  /* ---------- the powers other than the bucket ---------- */
  function act(s, i, id, x, y) {
    const n = has(s, i, 'pail'), storm = fused(s, i, 'storm'), ice = has(s, i, 'ice');
    if (id === 'ball') for (const [off, k] of storm ? [[0, 1], [-36, 0.6], [36, 0.6]] : [[0, 1]]) s.balls.push({ side: i, x: x + off, y: S.frontY(i) - S.home(i) * 6, dmg: 24 * k * bucket(s, i).dmg, r: 17 * (1 + n * 0.18), ice, freeze: fused(s, i, 'flash'), hit: [] });
    if (id === 'whistle') { for (const u of s.units) if (u.side === i && u.type !== 'breakwater') u.pep = (u.pep || 0) + 6 + n * 2;
      if (storm) { const cheap = s.sides[i].hand.filter(k => U[k].cost <= 80); for (const d of [-14, 14]) { const u = S.add(s, i, cheap.length ? any(s, cheap) : 'nipper', S.LANE.cx + d, S.frontY(i) - S.home(i) * 8); onSend(s, u); u.pep = 6; } } }
    if (id === 'snack') { const secs = (4 + n) * (storm ? 2 : 1); s.snacks.push({ side: i, x, y, left: secs, all: secs, r: 50 * (1 + n * 0.18), ice }); }
    if (id === 'moon') { const t = s.tide; t.called = 1; t.phase = 'rise'; t.left = S.TIDE.rise; t.reach = Math.min(S.TIDE.kingReach, Math.max(t.reach, 60) + n * 14); s.ev.push({ k: 'rise', king: false }); }
  }
  return { crowned, canRetry, retry, saved, shows, tipOf: f => (DECKS.find(d => d.word === f.style) || {}).tip || '', POWERS, powerOf, act, heir, suits, nerve, onFell, crash, knock, moveIn, lookout, lasting, soaked, MUTATIONS, mutant, boost, DECK, BRACE, FUSIONS, CAPTAINS, PAY, adopt, fused, fusions, barred, skip, canSkip, canBuy, buy, canCut, cut, cutCost, leave, lootMult, noWall, spare, PRIZES, path, CHARMS, TIERS, DECKS, RANKS, HAND, has, create, opponent, advance, ready, choose, reroll, chest, canChest, chestCost, outfit, onSend, costMult, income, bucket, tideOf, step, onHigh, onPick, onDeath, score, beaten };
}

/* Is this a name our generator could have made? */
const madeUp = n => typeof n === 'string' && n.length <= 16 && NAME.test(n);
/* ---------- quick match players ----------
   Made-up handles and made-up habits. They are bots, and the game says so. */
const A = ['salty', 'tiny', 'grumpy', 'sleepy', 'turbo', 'soggy', 'lil', 'big', 'sandy', 'captain', 'sneaky', 'cosmic', 'crispy', 'lazy', 'mega', 'brave', 'wavy', 'dizzy', 'spicy', 'quiet'];
const B = ['crab', 'clam', 'gull', 'kelp', 'shrimp', 'otter', 'bucket', 'puffin', 'dune', 'barnacle', 'noodle', 'pebble', 'squid', 'walrus', 'seal', 'cockle', 'anchor', 'flounder', 'mango', 'pickle'];
const words = A.concat(B).join('|'), NAME = new RegExp(`^(${words})?[_.]?(${words})\\d{0,2}$`, 'i');
function handle(rand) {
  const p = l => l[Math.floor(rand() * l.length)], a = p(A), b = p(B), n = Math.floor(rand() * 99) + 1, cap = w => w[0].toUpperCase() + w.slice(1);
  return [() => a + b, () => `${a}_${b}`, () => cap(a) + cap(b), () => b + n, () => `${a}${b}${n}`, () => cap(b) + cap(p(B)), () => `${b}.${a}`][Math.floor(rand() * 7)]().slice(0, 16);
}
const STYLES = [
  { word: 'Rushes early', greed: 0.05, picks: ['runner', 'eel', 'oldclaw'], face: 'nipper' }, { word: 'Saves up for big creatures', greed: 0.75, picks: ['limpet', 'urchin', 'oldclaw'], face: 'oldclaw' },
  { word: 'Loves the water', greed: 0.45, picks: ['runner', 'eel', 'turtle'], face: 'eel' }, { word: 'Hides behind walls', greed: 0.5, picks: ['sponge', 'star', 'turtle'], face: 'sponge' },
  { word: 'Attacks from afar', greed: 0.5, picks: ['hermit', 'star', 'fiddler'], face: 'fiddler' }, { word: 'Never does the same thing twice', greed: 0.4, picks: [], face: 'star' }
];
/* level 0 to 1: most land in the middle, a few are easy and a few are sharp. */
function player(rand, avoid) {
  const level = Math.max(0, Math.min(1, (rand() + rand()) / 2 + (rand() - 0.5) * 0.3)); let name; do name = handle(rand); while (name === avoid);
  const st = STYLES[Math.floor(rand() * STYLES.length)];
  return { id: 'bot', name, style: st.word, face: st.face, level, mult: +(0.68 + level * 0.46).toFixed(2), think: +(2 - level * 1.45).toFixed(2), smart: +Math.min(1, level * 1.15).toFixed(2), greed: st.greed, picks: st.picks };
}
root.Run = { CROWN, POWERS, MUTATIONS, opens, bottle, pack, unpack, UNIT_KEYS, CHARM_KEYS, FUSIONS, CAPTAINS, PRIZES, CHARMS, TIERS, DECKS, make, handle, player, STYLES };
if (typeof module !== 'undefined') module.exports = root.Run;
})(typeof window !== 'undefined' ? window : globalThis);

;
/* Age of Crab battle rules. No drawing, no clock, no Math.random: the same seed and
   the same orders always give the same match. State is plain JSON so it can be saved.
   Side 0 is the player (bottom, marches up). Side 1 is the rival (top, marches down). */
(function (root) {
'use strict';

const RunKit = root.Run || require('./run.js');

const DT = 1 / 30;
const MID = 140, FRONT = 94;            // castle fronts sit 94 px either side of the middle
const LANE = { x0: 34, x1: 146, cx: 90 };
const CAP = 14;                          // most creatures a side can field at once

/* tide: what high water does to a creature.
   swept = dragged home and cannot fight, holds = stands firm, swims = faster and stronger.
   wary creatures stand still and stop attacking while they are in deep water
   near: a shooter this close to an enemy can only pinch, for a third of its damage
   knock: how far a hit shoves whoever it lands on
   sneak: walks past everyone unnoticed, going for shooters and the castle, until its first pinch
   far and bite: how much of the damage from shots and from close fighting gets through */
const UNITS = {
  nipper:  { name: 'Nipper',   hp: 62,  dmg: 9,  rate: 0.8, range: 6,  speed: 22, cost: 20,  cd: 1.4, r: 6,  tide: 'swept',
             blurb: 'Cheap little crab. Good in a crowd.' },
  squirt:  { name: 'Squirt',   hp: 36,  dmg: 11, rate: 1.3, range: 50, speed: 18, cost: 32,  cd: 2.2, r: 5,  tide: 'swept', shot: 'drop',
             blurb: 'Spits water from behind the line.' },
  limpet:  { name: 'Limpet',   hp: 280, dmg: 10,  rate: 1.1, range: 6,  speed: 13, cost: 52,  cd: 5,   r: 8,  tide: 'holds',
             blurb: 'A stubborn wall. The tide cannot move it.' },
  runner:  { name: 'Sanderling', hp:  72, dmg: 8, rate: 0.55, range: 7, speed: 44, cost: 40,  cd: 3,   r: 6,  tide: 'swept', loot: 2,
             blurb: 'Very fast. Shells it grabs count double.' },
  urchin:  { name: 'Urchin',   hp: 190, dmg: 19, rate: 1.3, range: 8,  speed: 15, cost: 76,  cd: 6,   r: 8,  tide: 'holds', splash: 18, thorns: 3,
             blurb: 'Hits everyone near it. Hurts to bite.' },
  eel:     { name: 'Eel',      hp: 142, dmg: 17, rate: 0.8, range: 9,  speed: 17, cost: 64,  cd: 5,   r: 7,  tide: 'swims',
             blurb: 'Slow on sand. Fast and fierce in water.' },
  oldclaw: { name: 'Old Claw', hp: 570, dmg: 40, rate: 1.4, range: 9,  speed: 12, cost: 145, cd: 12,  r: 12, tide: 'holds', siege: 1.5,
             blurb: 'Giant lobster. Breaks castles.' },
  fiddler: { name: 'Fiddler',  hp: 130, dmg: 30, rate: 2.2, range: 74, speed: 15, cost: 122, cd: 9,  r: 9,  tide: 'holds', wary: true, near: 11, splash: 20, shot: 'pebble',
             blurb: 'Slings pebbles at a whole group. Helpless up close or in deep water.' },
  sponge:  { name: 'Sponge Crab', hp: 190, dmg: 11, rate: 1, range: 6, speed: 17, cost: 48, cd: 4, r: 8, tide: 'holds', far: 0.35, bite: 1.35,
             blurb: 'Soaks up shots, spray and buckets. Weak to bites.' },
  boxer:   { name: 'Boxer Crab', hp: 170, dmg: 16, rate: 1, range: 7, speed: 19, cost: 54, cd: 4, r: 7, tide: 'swept', knock: 11,
             blurb: 'Every punch knocks its target back.' },
  mantis:  { name: 'Mantis Shrimp', hp: 145, dmg: 98, rate: 2.7, range: 8, speed: 19, cost: 86, cd: 7, r: 7, tide: 'swims',
             blurb: 'Rare but enormous punches. Fells big creatures.' },
  decor:   { name: 'Decorator', hp: 95, dmg: 14, rate: 0.9, range: 6, speed: 20, cost: 50, cd: 5, r: 6, tide: 'holds', sneak: true,
             blurb: 'Dressed as seaweed. Slips past to pinch shooters and castles.' },
  hermit:  { name: 'Hermit',   hp: 155, dmg: 9,  rate: 0.9, range: 6,  speed: 17, cost: 50,  cd: 4,   r: 7,  tide: 'holds', becomes: 'bare',
             blurb: 'Loses its shell and keeps on fighting.' },
  star:    { name: 'Starfish', hp: 130, dmg: 0,  rate: 1.0, range: 20, speed: 17, cost: 68,  cd: 8,   r: 6,  tide: 'holds', heal: 6,
             blurb: 'Heals the three most hurt friends nearby.' },
  turtle:  { name: 'Old Turtle', hp: 640, dmg: 24, rate: 1.5, range: 8, speed: 10, cost: 145, cd: 13, r: 12, tide: 'holds', shelter: 36,
             blurb: 'Friends beside it are safe from the tide.' },
  /* Bosses come down to the sand themselves once their castle is half gone. */
  bmudge:  { name: 'Mudge',         hp: 760, dmg: 26, rate: 1.5, range: 9,  speed: 9,  cost: 300, cd: 99, r: 14, tide: 'holds', boss: true, blurb: 'A wall with a temper.' },
  bbrack:  { name: 'Captain Brack', hp: 600, dmg: 46, rate: 1.4, range: 10, speed: 12, cost: 300, cd: 99, r: 14, tide: 'holds', boss: true, siege: 1.3, blurb: 'Leads the charge.' },
  bgale:   { name: 'Auntie Gale',   hp: 470, dmg: 34, rate: 1,   range: 9,  speed: 21, cost: 300, cd: 99, r: 12, tide: 'holds', boss: true, blurb: 'Fast, and furious.' },
  bocta:   { name: 'Queen Octavia', hp: 880, dmg: 36, rate: 1.1, range: 13, speed: 11, cost: 300, cd: 99, r: 15, tide: 'swims', boss: true, siege: 1.2, blurb: 'Eight arms and no patience.' },
  bare:    { name: 'Bare Hermit', hp: 48, dmg: 9, rate: 0.7, range: 6, speed: 30, cost: 20,  cd: 9,   r: 5,  tide: 'swept', hidden: true,
             blurb: 'No shell, no fear.' },
  breakwater: { name: 'Breakwater', hp: 260, dmg: 0, rate: 9, range: 0, speed: 0, cost: 45, cd: 26, r: 14, tide: 'holds', life: 30,
             blurb: 'Driftwood wall. Creatures behind it are safe from the tide.' }
};
const START = ['nipper', 'squirt'];
const GROW = [
  { name: 'Shell Fort',      cost: 80,  pick: ['limpet', 'runner', 'hermit', 'sponge', 'boxer'] },
  { name: 'Driftwood Keep',  cost: 140, pick: ['urchin', 'eel', 'star', 'mantis', 'decor'] },
  { name: 'Pearl Citadel',   cost: 200, pick: ['oldclaw', 'fiddler', 'turtle'] }
];
const CASTLE = { hp: 620, perTier: 160, range: 60, dmg: 18, splash: 22, dmgTier: 3, rate: 0.9 };
const INCOME = { base: 4.3, tier: 1.3 };
const TIDE = { first: 22, low: 25, warn: 8, rise: 3, hold: 5, ebb: 3,
               reach: [42, 60, 80, 54, 84, 68], king: 5, kingReach: 118, kingDps: 26, sweep: 2 };
const SHELTER = 58;                      // how far a breakwater's lee stretches

/* The bucket: each side can lob one at any spot. It lands after `fly` seconds, so aim ahead of whatever is walking. */
const BUCKET = { cd: 10, fly: 0.75, dmg: 26, r: 25, push: 16, first: 5 };
const GULL = { every: 13, hover: 2.2, speed: 30, grab: 13 };
/* What a beach may change. Everything here applies to both sides alike. */
const RULES = { low: TIDE.low, first: TIDE.first, reach: TIDE.reach, king: TIDE.king, loot: 1, shells: 55, half: null, fog: false, gull: false, rip: false, night: false };

/* The two beaches. Tide Runs and quick matches are played on whichever one is picked; `skip` lists twists that would say nothing new there. */
const BEACHES = [
  { id: 'pail', name: 'Pail Cove', text: 'Sunny sand and ordinary tides.', rules: {}, skip: [] },
  { id: 'gull', name: 'Gull Point', text: 'Gulls snatch small creatures. Shells pay double.', rules: { night: true, gull: true, loot: 2 }, skip: ['gull', 'loot'] }
];
const beachOf = id => BEACHES.find(b => b.id === id) || BEACHES[0];
const twistsFor = id => TWISTS.filter(t => !beachOf(id).skip.includes(t.id));
/* Boss moves. Each is announced first, so there is a moment to answer it. */
const BOSS = {
  mudge: { first: 9, every: 21, tell: 1.6, name: 'Mudslide',  text: 'Creatures in the mud slow down.', last: 7, half: 20, slow: 0.4 },
  brack: { first: 11, every: 21, tell: 1.9, name: 'Broadside', text: 'Cannonballs land in the circles.', dmg: 28, r: 17, balls: 3 },
  gale:  { first: 11, every: 20, tell: 1.5, name: 'Big Gust',  text: 'It blows creatures back. A Breakwater shelters them.', last: 1.5, push: 34, heavy: 14 },
  octa:  { first: 10, every: 19, tell: 2, name: 'Long Arms', text: 'They toss your biggest creatures home. A Breakwater shelters them.', dmg: 22, toss: 78, arms: 3 }
};

const home = side => (side === 0 ? 1 : -1);
const frontY = side => MID + home(side) * FRONT;

function rnd(s) {                        // mulberry32
  s.rng = (s.rng + 0x6D2B79F5) | 0;
  let t = Math.imul(s.rng ^ (s.rng >>> 15), 1 | s.rng);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function create(seed, opts) {
  opts = opts || {};
  const R = Object.assign({}, RULES, opts.rules);
  const side = mult => ({ shells: R.shells, tier: 0, hand: START.slice(), hp: CASTLE.hp, max: CASTLE.hp, cds: {}, squirt: 0, bucket: BUCKET.first,
    mult: mult || 1, stats: { sent: 0, lost: 0, loot: 0, swept: 0 } });
  const s = { v: 2, rules: R, rng: seed | 0, t: 0, id: 1, sides: [side(opts.mult0), side(opts.mult1)], units: [], loot: [], shots: [], balls: [], snacks: [],
    tide: { phase: 'low', left: R.first, level: -10, reach: R.reach[0], n: 0, mark: 0, rip: R.rip ? -1 : 0 }, gull: R.gull ? { wait: GULL.every, hover: 0, x: 0, y: 0, to: 0 } : null, over: null, ev: [] };
  // Each growth offers three of its creatures, the same three to both sides, drawn apart from the match's own dice.
  const draw = { rng: (seed | 0) ^ 0x5bd1e995 }; s.deal = GROW.map(g => { const l = g.pick.slice(); while (l.length > 3) l.splice(Math.floor(rnd(draw) * l.length), 1); return l; });
  if (opts.boss) s.boss = { kind: opts.boss, wait: BOSS[opts.boss].first, tell: 0, last: 0, at: [] };
  return s;
}

/* What a side's Tide Run charms are worth here. Always 0 outside a run. */
const charm = (s, side, id) => s.run ? run.has(s, side, id) : 0;
const isKing = s => s.tide.n >= s.rules.king;
const cost = (s, type, side) => s.run && type !== 'breakwater' ? Math.max(5, Math.round(price(s, type) * run.costMult(s, side || 0, type))) : price(s, type);
const price = (s, type) => (s.rules.half === type ? Math.round(UNITS[type].cost / 2) : UNITS[type].cost);
const growCost = (s, side) => { const p = s.sides[side]; return p.tier > 2 ? 0 : GROW[p.tier].cost; };
const options = (s, tier) => (s.deal ? s.deal[tier] : GROW[tier].pick);
/* +1 when the current carries this side toward the rival, -1 when it carries it home */
const drift = (s, side) => (s.tide.rip ? s.tide.rip * -home(side) : -1);
const flooded = (s, y) => Math.abs(y - MID) < s.tide.level;

function sheltered(s, u) {
  for (const b of s.units) if (b.type === 'breakwater' && b.side === u.side) {
    const d = (u.y - b.y) * home(u.side);
    if (d > -6 && d < SHELTER) return true;
  } else if (b.type === 'turtle' && b.side === u.side && Math.hypot(b.x - u.x, b.y - u.y) < UNITS.turtle.shelter) return true;
  return false;
}

/* ---------- orders ---------- */
function count(s, side) { let n = 0; for (const u of s.units) if (u.side === side && u.type !== 'breakwater') n++; return n; }

function whyNot(s, side, type) {
  const p = s.sides[side], d = UNITS[type];
  if (s.over) return 'over';
  if (type === 'breakwater' ? s.run && run.noWall(s, side) : !p.hand.includes(type)) return 'locked';
  if ((p.cds[type] || 0) > 0) return 'wait';
  if (p.shells < cost(s, type, side)) return 'shells';
  if (type === 'breakwater') return leader(s, side) ? null : 'empty';
  return count(s, side) >= CAP ? 'full' : null;
}
/* the breakwater goes up just ahead of the front creature, but never on the rival's doorstep */
function leader(s, side) {
  let best = null;
  for (const u of s.units) if (u.side === side && u.type !== 'breakwater')
    if (!best || (u.y - best.y) * home(side) < 0) best = u;
  return best;
}
function add(s, side, type, x, y) {
  const d = UNITS[type];
  const u = { id: s.id++, side, type, x, y, lx: x, hp: d.hp, max: d.hp, cd: 0.3, hurt: 0, act: 0, st: 'walk', face: side ? 1 : -1, age: 0 };
  s.units.push(u);
  return u;
}
function send(s, side, type) {
  if (whyNot(s, side, type)) return false;
  const p = s.sides[side], d = UNITS[type];
  p.shells -= cost(s, type, side); p.cds[type] = d.cd * (type === 'breakwater' ? 1 : Math.pow(0.7, charm(s, side, 'drum')));
  if (type === 'breakwater') {
    const l = leader(s, side), h = home(side);
    let y = l.y - h * 12;
    const lim = frontY(1 - side) + h * 34;                       // keep clear of the rival castle
    if ((y - lim) * h < 0) y = lim;
    const mine = frontY(side) - h * 14;
    if ((y - mine) * h > 0) y = mine;
    add(s, side, type, LANE.cx, y);
  } else {
    const u = add(s, side, type, LANE.x0 + 14 + rnd(s) * (LANE.x1 - LANE.x0 - 28), frontY(side) + home(side) * 8);
    p.stats.sent++; if (s.run) run.onSend(s, u, true);
  }
  s.ev.push({ k: 'send', side, type });
  return true;
}
/* Seconds of rest a side may owe and still throw again: Captain Bea keeps a second bucket ready. */
const spare = (s, side) => (s.run ? run.spare(s, side) : 0);
/* why: null when the bucket can fly there */
const noBucket = (s, side, y) => s.over || (s.run && s.run.phase !== 'fight') ? 'over' : s.sides[side].bucket > spare(s, side) ? 'wait' : (y - frontY(1 - side)) * home(side) < 6 || (y - frontY(side)) * home(side) > 20 ? 'far' : null;
/* Which power a side has: the bucket, unless its Tide Run picked another. p.bucket is the rest it still owes, whichever it is. */
const powerOf = (s, side) => (s.run ? run.powerOf(s, side) : 'bucket');
const rest = (s, side) => run.POWERS[powerOf(s, side)].cd * (s.run ? run.bucket(s, side).cd : 1);
/* why: null when the power would do something there */
function noPower(s, side, y) {
  const id = powerOf(s, side), why = noBucket(s, side, id === 'bucket' || id === 'snack' ? y : MID); if (why) return why;
  if (id === 'whistle' && !count(s, side)) return 'empty'; return id === 'moon' && s.tide.phase !== 'low' ? 'tide' : null;
}
function power(s, side, x, y) {
  const id = powerOf(s, side), p = s.sides[side]; if (id === 'bucket') return splash(s, side, x, y); if (noPower(s, side, y)) return false;
  s.balls = s.balls || []; s.snacks = s.snacks || []; p.bucket = Math.max(0, p.bucket) + rest(s, side); p.stats.thrown = (p.stats.thrown || 0) + 1; s.ev.push({ k: 'power', id, side, x, y }); run.act(s, side, id, Math.max(LANE.x0, Math.min(LANE.x1, x)), y); return true;
}
/* Where a side's power does most right now: {x, y, n}, n being how many creatures it would touch. Null when it would do nothing. */
function aim(s, side) {
  const id = powerOf(s, side), foes = s.units.filter(u => u.side !== side && u.type !== 'breakwater' && !hidden(u)), mine = s.units.filter(u => u.side === side && u.type !== 'breakwater');
  if (id === 'whistle') return mine.length ? { x: LANE.cx, y: MID, n: mine.filter(u => u.st === 'fight').length } : null;
  if (id === 'moon') { const n = foes.filter(u => run.tideOf(s, u) === 'swept' && Math.abs(u.y - MID) < Math.max(s.tide.reach, 60) - 4 && !sheltered(s, u)).length; return s.tide.phase === 'low' && n ? { x: LANE.cx, y: MID, n } : null; }
  let best = null, top = 0; for (const u of foes) { if ((id === 'bucket' || id === 'snack') && noBucket(s, side, u.y) === 'far') continue; const r = id === 'snack' ? 44 : BUCKET.r, n = foes.filter(e => (id === 'ball' ? Math.abs(e.x - u.x) < 20 : Math.hypot(e.x - u.x, e.y - u.y) < r)).length, w = n + Math.abs(u.y - frontY(1 - side)) / 200; if (w > top) { top = w; best = { x: u.x, y: u.y, n }; } }
  return best;
}
function stepPowers(s) {
  for (const b of s.balls || []) {
    b.y -= home(b.side) * 78 * DT; const far = frontY(1 - b.side);
    for (const u of s.units) if (u.side !== b.side && !b.hit.includes(u.id) && Math.hypot(u.x - b.x, u.y - b.y) < b.r + UNITS[u.type].r * 0.6) {
      const h = home(u.side), wood = u.type === 'breakwater', dmg = b.dmg * (wood ? 4 : 1); b.hit.push(u.id); hurt(s, u, dmg, true); s.ev.push({ k: 'num', x: u.x, y: u.y, val: Math.round(dmg) }, { k: 'hit', x: u.x, y: u.y, type: 'ball' });
      if (wood) continue; u.y += h * (u.max > 260 ? 14 : 30); if ((u.y - frontY(u.side)) * h > 0) u.y = frontY(u.side); if (b.ice) u.chill = 4; if (b.freeze && flooded(s, u.y)) u.froze = 3;
    }
    if ((b.y - far) * home(b.side) <= 4) { b.gone = true; hitCastle(s, 1 - b.side, b.dmg, b.x); }
  }
  if (s.balls && s.balls.length) s.balls = s.balls.filter(b => !b.gone);
  for (const c of s.snacks || []) if ((c.left -= DT) <= 0 && c.ice) for (const u of s.units) if (u.side !== c.side && u.type !== 'breakwater' && Math.hypot(u.x - c.x, u.y - c.y) < c.r) u.chill = 4;
  if (s.snacks && s.snacks.length) s.snacks = s.snacks.filter(c => c.left > 0);
}
const treat = (s, u) => (s.snacks && s.snacks.length ? s.snacks.find(c => c.side !== u.side && Math.hypot(u.x - c.x, u.y - c.y) < c.r) : null);
function splash(s, side, x, y) {
  if (powerOf(s, side) !== 'bucket') return power(s, side, x, y);
  if (noBucket(s, side, y)) return false; x = Math.max(LANE.x0, Math.min(LANE.x1, x)); const B = s.run ? run.bucket(s, side) : { cd: 1 }; s.sides[side].bucket = Math.max(0, s.sides[side].bucket) + BUCKET.cd * B.cd; s.sides[side].stats.thrown = (s.sides[side].stats.thrown || 0) + 1;
  for (const [off, k] of B.storm ? [[0, 1], [-34, 0.6], [34, 0.6]] : [[0, 1]]) s.shots.push({ kind: 'bucket', side, type: null, dmg: BUCKET.dmg * k, x: LANE.cx, y: frontY(side), sx: LANE.cx, sy: frontY(side), tx: x + off, ty: y, to: 0, k: 0, dur: BUCKET.fly + (off ? 0.12 : 0) }); s.ev.push({ k: 'throw', side }); return true;
}
function soak(s, q) {
  const h = home(1 - q.side), B = s.run ? run.bucket(s, q.side) : { dmg: 1, r: 1, chill: 0 }; let n = 0;
  for (const u of s.units) if (u.side !== q.side && Math.hypot(u.x - q.tx, u.y - q.ty) < BUCKET.r * B.r + UNITS[u.type].r * 0.5) { const had = u.hp; hurt(s, u, q.dmg * B.dmg, true); s.ev.push({ k: 'num', x: u.x, y: u.y, val: Math.round(had - u.hp) }); n++; if (B.chill) u.chill = B.chill; if (B.freeze && flooded(s, u.y) && u.type !== 'breakwater') u.froze = 3; if (UNITS[u.type].tide === 'swept') { const lim = frontY(u.side); u.y += h * BUCKET.push; if ((u.y - lim) * h > 0) u.y = lim; } }
  if (B.wake) for (const u of s.units) if (u.side === q.side && u.type !== 'breakwater' && Math.hypot(u.x - q.tx, u.y - q.ty) < BUCKET.r * B.r + 6) { u.pep = B.wake; if (B.heal) u.hp = Math.min(u.max, u.hp + u.max / 3); }
  s.ev.push({ k: 'soak', x: q.tx, y: q.ty, side: q.side, n, big: B.r, ice: !!B.chill });
}
function canGrow(s, side) { const p = s.sides[side]; return !s.over && !s.run && p.tier < 3 && p.shells >= growCost(s, side); }
function grow(s, side, which) {
  if (!canGrow(s, side)) return false;
  const p = s.sides[side], type = options(s, p.tier)[which];
  if (!type) return false;
  p.shells -= growCost(s, side); p.hand.push(type); p.tier++;
  p.max += CASTLE.perTier; p.hp += CASTLE.perTier;
  s.ev.push({ k: 'grow', side, type });
  return true;
}

/* ---------- one step ---------- */
function dropLoot(s, x, y, val, pearl, sea) { s.loot.push({ sea: !!sea, id: s.id++, x, y, val, pearl: !!pearl, look: s.id % 3, age: 0 }); }

function stepTide(s) {
  const t = s.tide;
  t.left -= DT;
  if (t.phase === 'low') { t.level = -10; }
  else if (t.phase === 'rise') t.level = -10 + (t.reach + 10) * ease(1 - t.left / TIDE.rise);
  else if (t.phase === 'hold') {
    t.level = t.reach + Math.sin(s.t * 3) * 1.5;
    if (isKing(s) && !t.called) {
      const dps = TIDE.kingDps * (1 + (t.n - TIDE.king) * 0.8);
      for (const p of s.sides) p.hp -= dps * DT;
    }
  }
  else t.level = -10 + (t.reach + 10) * ease(t.left / TIDE.ebb);
  if (t.left > 0) return;
  if (t.phase === 'low') { t.phase = 'rise'; t.left = TIDE.rise; s.ev.push({ k: 'rise', king: isKing(s) }); }
  else if (t.phase === 'rise') { t.phase = 'hold'; t.left = TIDE.hold; if (s.run) run.onHigh(s); }
  else if (t.phase === 'hold') { t.phase = 'ebb'; t.left = TIDE.ebb; s.ev.push({ k: 'ebb' }); }
  else {
    // The sea leaves shells between the two wrack lines, mirrored so neither side is favoured.
    t.mark = Math.min(t.reach, FRONT - 8);
    const pairs = 3 + Math.round(t.reach / 22), span = Math.min(t.reach, 86) - 8;
    for (let i = 0; i < pairs; i++) {
      const v = Math.round(5 * s.rules.loot), dx = (rnd(s) - 0.5) * 100, dy = 8 + rnd(s) * span;
      dropLoot(s, LANE.cx + dx, MID + dy, v, false, true); dropLoot(s, LANE.cx - dx, MID - dy, v, false, true);
    }
    dropLoot(s, LANE.cx + (rnd(s) - 0.5) * 50, MID, Math.round(20 * s.rules.loot), true, true);
    if (t.called) t.called = 0; else t.n++; t.phase = 'low'; t.left = s.rules.low; t.rip = -t.rip;
    t.reach = isKing(s) ? TIDE.kingReach : s.rules.reach[t.n % s.rules.reach.length];
    s.ev.push({ k: 'loot' });
  }
}
/* A gull circles over a small creature and snatches whatever small thing is under it. It has no favourites. */
function stepGull(s) {
  const g = s.gull, small = u => UNITS[u.type].tide === 'swept';
  if (g.hover <= 0) {
    g.wait -= DT; if (g.wait > 0) return;
    const prey = s.units.filter(u => small(u) && Math.abs(u.y - MID) < 78); if (!prey.length) { g.wait = 2; return; }
    const u = prey[Math.floor(rnd(s) * prey.length)]; g.to = u.id; g.x = u.x + (rnd(s) - 0.5) * 50; g.y = u.y + (rnd(s) - 0.5) * 30; g.hover = GULL.hover; s.ev.push({ k: 'gull' }); return;
  }
  g.hover -= DT; const u = s.units.find(e => e.id === g.to);
  if (u) { const dx = u.x - g.x, dy = u.y - g.y, k = Math.hypot(dx, dy) || 1, m = Math.min(k, GULL.speed * DT); g.x += dx / k * m; g.y += dy / k * m; }
  if (g.hover > 0) return;
  g.wait = GULL.every; let best = null, bd = GULL.grab;
  for (const e of s.units) if (small(e)) { const k = Math.hypot(e.x - g.x, e.y - g.y); if (k < bd) { bd = k; best = e; } }
  if (best) { s.units.splice(s.units.indexOf(best), 1); s.sides[best.side].stats.lost++; }
  s.ev.push({ k: 'snatch', x: g.x, y: g.y, type: best && best.type, side: best && best.side });
}
/* The boss across the beach. Its move only ever troubles the player's side. */
function stepBoss(s) {
  const b = s.boss, d = BOSS[b.kind], mine = s.units.filter(u => u.side === 0 && u.type !== 'breakwater');
  if (s.run && !b.out && s.sides[1].hp <= s.sides[1].max / 2) {
    b.out = true; b.tell = b.last = 0; b.at = []; const u = add(s, 1, 'b' + b.kind, LANE.cx, frontY(1) + 6); run.outfit(s, u); u.hp = u.max; s.ev.push({ k: 'boss-in', kind: b.kind, x: u.x, y: u.y });
  }
  if (b.out) return;
  if (b.last > 0) {
    b.last -= DT;
    if (b.kind === 'gale') for (const u of mine) if (!sheltered(s, u)) u.y = Math.min(frontY(0) + 4, u.y + (UNITS[u.type].tide === 'holds' ? d.heavy : d.push) * DT);
    return;
  }
  if (b.tell > 0) {
    b.tell -= DT; if (b.kind === 'octa') b.at = b.at.map(q => { const u = s.units.find(e => e.id === q.id); return u ? { id: u.id, x: u.x, y: u.y } : q; }); // the arms follow whoever they are after
    if (b.tell > 0) return;
    b.wait = d.every;
    if (b.kind === 'brack') { for (const q of b.at) { for (const u of s.units) if (u.side === 0 && Math.hypot(u.x - q.x, u.y - q.y) < d.r + UNITS[u.type].r * 0.5) hurt(s, u, d.dmg, true); s.ev.push({ k: 'boom', x: q.x, y: q.y, type: 'fiddler' }); } b.at = []; }
    else if (b.kind === 'octa') { for (const q of b.at) { const u = s.units.find(e => e.id === q.id); if (!u || sheltered(s, u)) continue; hurt(s, u, d.dmg); u.y = Math.min(frontY(0) + 4, u.y + d.toss); s.ev.push({ k: 'tossed', x: q.x, y: q.y }); } b.at = []; }
    else b.last = d.last;
    s.ev.push({ k: 'boss', kind: b.kind }); return;
  }
  b.wait -= DT; if (b.wait > 0) return;
  if (mine.length < 2) { b.wait = 2; return; }
  b.tell = d.tell; mine.sort((p, q) => p.y - q.y || p.id - q.id);
  if (b.kind === 'mudge') b.at = [{ x: LANE.cx, y: Math.min(frontY(0) - 30, mine[mine.length >> 1].y - 20) }];
  if (b.kind === 'brack') b.at = Array.from({ length: d.balls }, (_, i) => { const u = i ? mine[Math.floor(rnd(s) * mine.length)] : mine[0]; return { x: u.x + (rnd(s) - 0.5) * 14, y: u.y - 4 - (u.st === 'walk' ? UNITS[u.type].speed * d.tell * 0.6 : 0) }; });
  if (b.kind === 'octa') b.at = mine.filter(u => !sheltered(s, u)).sort((p, q) => q.hp - p.hp || p.id - q.id).slice(0, d.arms).map(u => ({ id: u.id, x: u.x, y: u.y }));
  s.ev.push({ k: 'tell', kind: b.kind });
}
const inMud = (s, u) => !!s.boss && s.boss.kind === 'mudge' && s.boss.last > 0 && u.side === 0 && Math.abs(u.y - s.boss.at[0].y) < BOSS.mudge.half;
const hidden = u => !!UNITS[u.type].sneak && !u.seen;
const ease = k => { k = Math.max(0, Math.min(1, k)); return k * k * (3 - 2 * k); };

function hurt(s, u, dmg, far) { const d = UNITS[u.type]; if (s.run && far && d.far) run.soaked(s, u, dmg * (1 - d.far)); u.hp -= dmg * (far === undefined ? 1 : (far ? d.far : d.bite) || 1); u.hurt = 0.14; }

function land(s, side, type, dmg, x, y, target, far) {
  const d = UNITS[type];
  if (d.splash) {
    for (const e of s.units) if (e.side !== side && Math.hypot(e.x - x, e.y - y) < d.splash + UNITS[e.type].r) hurt(s, e, dmg, far);
    s.ev.push({ k: 'boom', x, y, type });
  } else if (target) { hurt(s, target, dmg, far); s.ev.push({ k: 'hit', x: target.x, y: target.y, type }); }
}

function step(s) {
  if (s.over || (s.run && s.run.phase !== 'fight')) return;
  s.t += DT; if (s.run) run.step(s);
  stepTide(s); if (s.gull) stepGull(s); if (s.boss) stepBoss(s); stepPowers(s);
  for (let i = 0; i < 2; i++) {
    const p = s.sides[i];
    p.shells = Math.min(999, p.shells + (s.run ? run.income(s, i) : INCOME.base + INCOME.tier * p.tier) * p.mult * DT);
    for (const k in p.cds) if (p.cds[k] > 0) p.cds[k] -= DT;
    p.squirt -= DT; if (p.bucket > -9) p.bucket -= DT;
    if (p.squirt <= 0) {
      const far = u => Math.abs(u.y - frontY(i)), reach = CASTLE.range + charm(s, i, 'spout') * 8, near = s.units.filter(u => u.side !== i && far(u) < reach && !hidden(u)).sort((a, b) => far(a) - far(b));
      for (const best of near.slice(0, charm(s, i, 'barrel') ? 2 : 1)) {
        p.squirt = CASTLE.rate;
        s.shots.push({ kind: 'jet', side: i, type: null, dmg: CASTLE.dmg + CASTLE.dmgTier * p.tier + charm(s, i, 'spout') * 10, x: LANE.cx, y: frontY(i) + home(i) * 24, sx: LANE.cx, sy: frontY(i) + home(i) * 24, tx: best.x, ty: best.y, to: best.id, k: 0, dur: 0.35 });
      }
    }
  }

  const byId = new Map(); for (const u of s.units) byId.set(u.id, u);
  // Alternate who acts first so neither side gains from list order.
  const order = Math.round(s.t / DT) % 2 ? s.units.slice().reverse() : s.units.slice();
  for (const u of order) {
    if (u.hp <= 0) continue;
    const d = UNITS[u.type], h = home(u.side);
    u.age += DT; if (u.hurt > 0) u.hurt -= DT; if (u.act > 0) u.act -= DT; if (u.cd > 0) u.cd -= DT;
    if (u.type === 'breakwater') { u.hp -= u.max / d.life * DT * (s.run ? run.lasting(s, u.side) : 1); if (s.run) run.lookout(s, u); u.st = 'idle'; continue; }
    if (u.froze > 0) { u.froze -= DT; u.st = 'wait'; continue; }
    const wet = flooded(s, u.y);
    const tide = s.run ? run.tideOf(s, u) : d.tide;
    if (wet && tide === 'swept' && !sheltered(s, u)) {
      if (u.st !== 'swept') { u.st = 'swept'; s.sides[u.side].stats.swept++; s.ev.push({ k: 'swept', x: u.x, y: u.y, side: u.side }); }
      const dir = s.tide.rip || h; u.y += dir * 30 * DT; u.hp -= TIDE.sweep * DT;
      const stop = frontY(u.side) - h * 2; if ((u.y - stop) * h > 0) u.y = stop;
      const far = frontY(1 - u.side) + h * (d.r + 1); if ((u.y - far) * h < 0) u.y = far;
      continue;
    }
    if (u.st === 'swept' && charm(s, u.side, 'surf')) u.pep = 12;
    if (d.wary && wet && tide !== 'swims' && !charm(s, u.side, 'flood') && !sheltered(s, u)) { u.st = 'wait'; continue; }
    let speed = d.speed * (u.sp || 1), power = u.pw || 1; const rate = d.rate * (u.rt || 1);
    if (charm(s, 1 - u.side, 'sticky') && (u.y - MID) * h < 0) speed *= 0.7;
    if (wet && charm(s, u.side, 'flood')) power *= 1.3;
    if (wet && tide === 'holds') speed *= 0.5;
    if (wet && tide === 'swims') { speed *= d.tide === 'swims' ? 2.6 : 1.6; power *= 1.5; }

    if (s.run) power *= run.nerve(s, u.side);
    if (u.pep > 0) { u.pep -= DT; speed *= 1.7; power *= 1.25; if (u.cd > 0) u.cd -= DT * 0.6; }
    if (u.chill > 0) { u.chill -= DT; speed *= 0.4; }
    if (inMud(s, u)) speed *= BOSS.mudge.slow;

    const bait = treat(s, u);
    if (bait) { // nothing else matters while there is ice cream
      const dx = bait.x - u.x, dy = bait.y - u.y, k = Math.hypot(dx, dy); u.st = k > 11 ? 'walk' : 'wait';
      if (k > 11) { u.x += dx / k * speed * 1.5 * DT; u.y += dy / k * speed * 1.5 * DT; if (Math.abs(dx) > 3) u.face = dx < 0 ? -1 : 1; } continue;
    }
    let target = null, bd = Math.max(d.range + 16, 36);
    for (const e of s.units) if (e.side !== u.side && e.hp > 0 && !hidden(e) && !(hidden(u) && !UNITS[e.type].shot)) {
      const gap = Math.hypot(e.x - u.x, e.y - u.y) - d.r - UNITS[e.type].r;
      if (gap < bd) { bd = gap; target = e; }
    }
    // Small creatures stop at the water's edge instead of wading in.
    const edge = tide === 'swept' && !wet && drift(s, u.side) < 0 && s.tide.level > 0 && flooded(s, u.y - h * 7) && !sheltered(s, { side: u.side, y: u.y - h * 7 });
    const wall = Math.abs(u.y - frontY(1 - u.side)) - d.r;
    const hitWall = wall <= d.range && !(target && bd <= d.range);
    if (d.heal) {                                                // healers hang back and mend instead of fighting
      if (u.cd <= 0) {
        const hurtOnes = s.units.filter(e => e.side === u.side && e !== u && e.type !== 'breakwater' && e.hp > 0 && e.hp < e.max && Math.hypot(e.x - u.x, e.y - u.y) < 38).sort((a, b) => a.hp / a.max - b.hp / b.max || a.id - b.id).slice(0, 3);
        if (hurtOnes.length) { u.cd = rate; u.act = 0.28; for (const e of hurtOnes) { e.hp = Math.min(e.max, e.hp + d.heal * power); s.ev.push({ k: 'heal', x: e.x, y: e.y }); } }
      }
      if (target || wall < 40) { u.st = 'wait'; continue; }
    }
    if ((target && bd <= d.range) || hitWall) {
      u.st = 'fight';
      if (target && !hitWall) u.face = target.x < u.x ? -1 : 1;
      if (u.cd <= 0) {
        const first = hidden(u); u.seen = 1;
        u.cd = rate; u.act = 0.28; if (charm(s, u.side, 'leech')) u.hp = Math.min(u.max, u.hp + d.dmg * power * 0.25);
        const dmg = d.dmg * power * (first ? 3 : 1);
        if (hitWall) {
          const w = dmg * (d.siege || 1);
          if (d.shot) s.shots.push({ kind: d.shot, side: u.side, type: u.type, dmg: w, x: u.x, y: u.y, sx: u.x, sy: u.y - 6, tx: u.x, ty: frontY(1 - u.side) - h * 10, to: -1, k: 0, dur: 0.5 });
          else hitCastle(s, 1 - u.side, w, u.x);
        } else if (d.near && bd < d.near) {
          hurt(s, target, dmg * 0.35, false); s.ev.push({ k: 'hit', x: target.x, y: target.y, type: 'nipper' });
        } else if (d.shot) {
          for (let i = 0; i < (charm(s, u.side, 'twin') ? 2 : 1); i++) s.shots.push({ kind: d.shot, side: u.side, type: u.type, dmg, x: u.x, y: u.y, sx: u.x, sy: u.y - 6, tx: target.x + i * 7, ty: target.y, to: target.id, k: -i * 0.35, dur: d.shot === 'pebble' ? 0.8 : 0.4 });
        } else {
          land(s, u.side, u.type, dmg, d.splash ? u.x : target.x, d.splash ? u.y - h * 6 : target.y, target, false);
          if (d.knock && target.type !== 'breakwater') { const lim = frontY(target.side) - home(target.side) * 2; target.y -= h * d.knock * (s.run ? run.knock(s, u.side) : 1) / (target.max > 260 ? 3 : 1); if ((target.y - lim) * home(target.side) > 0) target.y = lim; if (s.run) run.crash(s, u, target, dmg); }
          const th = (UNITS[target.type].thorns || 0) + charm(s, target.side, 'thorns') * 6; if (th) hurt(s, u, th); if (s.run && target.hp <= 0) run.onFell(s, u);
        }
      }
    } else if (edge) {
      u.st = 'wait'; if (Math.abs(u.y - MID) < s.tide.level + 4 && s.tide.phase === 'rise') u.y += h * speed * DT;
    } else {
      u.st = wet && tide === 'swims' ? 'swim' : 'walk';
      let gx = u.lx, gy = u.y - h * 40;
      if (target) { gx = target.x; gy = target.y; }
      else {
        let ld = 34;
        for (const l of s.loot) { const k = Math.hypot(l.x - u.x, l.y - u.y); if (k < ld && (l.y - u.y) * h < 10) { ld = k; gx = l.x; gy = l.y; } }
      }
      const a = Math.atan2(gy - u.y, gx - u.x);
      u.x += Math.cos(a) * speed * DT; u.y += Math.sin(a) * speed * DT;
      if (Math.abs(gx - u.x) > 3) u.face = gx < u.x ? -1 : 1;
    }
    const lim = frontY(1 - u.side) + h * (d.r + 1);
    if ((u.y - lim) * h < 0) u.y = lim;
  }

  // Give allies elbow room.
  for (let i = 0; i < s.units.length; i++) for (let j = i + 1; j < s.units.length; j++) {
    const a = s.units[i], b = s.units[j];
    if (a.side !== b.side || a.type === 'breakwater' || b.type === 'breakwater') continue;
    let dx = b.x - a.x, dy = b.y - a.y; const need = UNITS[a.type].r + UNITS[b.type].r, dist = Math.hypot(dx * 0.7, dy) || 0.01; // wider than deep, so a crowd forms a line
    if (dist < need) {
      if (Math.abs(dx) < 0.5) dx = (a.id % 2 ? 0.5 : -0.5);
      const push = (need - dist) * 0.14;
      a.x -= dx / dist * push; b.x += dx / dist * push; a.y -= dy / dist * push * 0.5; b.y += dy / dist * push * 0.5;
    }
  }

  for (const q of s.shots) {
    const e = byId.get(q.to); if (e && e.hp > 0 && q.kind !== 'pebble') { q.tx = e.x; q.ty = e.y; }
    q.k += DT / q.dur;
    q.x = q.sx + (q.tx - q.sx) * q.k; q.y = q.sy + (q.ty - q.sy) * q.k;
    if (q.k >= 1) {
      if (q.kind === 'bucket') soak(s, q);
      else if (q.to === -1) hitCastle(s, 1 - q.side, q.dmg, q.tx);
      else if (q.type) land(s, q.side, q.type, q.dmg, q.tx, q.ty, e && e.hp > 0 ? e : null, true);
      else if (e && e.hp > 0) { // the castle's jet soaks a small group
        for (const n of s.units) if (n.side !== q.side && n !== e && Math.hypot(n.x - e.x, n.y - e.y) < CASTLE.splash) hurt(s, n, q.dmg * 0.6, true);
        hurt(s, e, q.dmg, true); s.ev.push({ k: 'hit', x: e.x, y: e.y, type: 'jet' }); }
    }
  }
  s.shots = s.shots.filter(q => q.k < 1);

  for (const u of s.units) {
    u.x = Math.max(LANE.x0, Math.min(LANE.x1, u.x));
    if (u.hp <= 0 && UNITS[u.type].becomes) {
      u.type = UNITS[u.type].becomes; u.hp = u.max = UNITS[u.type].hp; if (s.run) { run.outfit(s, u); u.hp = u.max; } u.cd = 0.5; s.ev.push({ k: 'crack', x: u.x, y: u.y, side: u.side });
    } else if (u.hp <= 0 && !(s.run && run.onDeath(s, u))) {
      if (u.type !== 'breakwater') {
        s.sides[u.side].stats.lost++;
        dropLoot(s, u.x, u.y, Math.max(2, Math.round(UNITS[u.type].cost * 0.12)));
      }
      s.ev.push({ k: 'die', x: u.x, y: u.y, type: u.type, side: u.side, big: u.big });
    }
  }
  s.units = s.units.filter(u => u.hp > 0);

  for (const l of s.loot) {
    l.age += DT;
    let best = null, bd = 11;
    for (const u of s.units) if (u.type !== 'breakwater' && u.st !== 'swept') { const k = Math.hypot(u.x - l.x, u.y - l.y); if (k < bd) { bd = k; best = u; } }
    if (best && s.run && run.moveIn(s, best)) l.gone = true;
    else if (best) {
      const p = s.sides[best.side], v = l.val * (UNITS[best.type].loot || 1) * (s.run ? run.lootMult(s, best.side) : 1);
      p.shells = Math.min(999, p.shells + v); p.stats.loot += v; l.gone = true; if (s.run) run.onPick(s, best.side, l);
      s.ev.push({ k: 'pick', x: l.x, y: l.y, side: best.side, val: v });
    }
  }
  s.loot = s.loot.filter(l => !l.gone && l.age < 60);

  const [a, b] = s.sides;
  if (a.hp <= 0 || b.hp <= 0) {
    s.over = { winner: a.hp >= b.hp ? 0 : 1, t: s.t };
    a.hp = Math.max(0, a.hp); b.hp = Math.max(0, b.hp);
    s.ev.push({ k: 'over', winner: s.over.winner });
  }
}
function hitCastle(s, side, dmg, x) { s.sides[side].hp -= dmg; s.ev.push({ k: 'wall', side, x, y: frontY(side), dmg }); }

/* ---------- rivals ----------
   They follow the player's rules exactly; only their income (mult) and wits differ. */
const RIVALS = [
  { id: 'mudge',  name: 'Mudge',         mood: 'Calm water',  mult: 0.72, think: 2.0, smart: 0,   greed: 0.25 },
  { id: 'brack',  name: 'Captain Brack', mood: 'Choppy',      mult: 1.0, think: 0.9, smart: 0.6, greed: 0.45 },
  { id: 'gale',   name: 'Auntie Gale',   mood: 'Storm',       mult: 1.1,  think: 0.5,      smart: 1,   greed: 0.6 }
];
function brain(r, picks) { return { wait: 1, want: null, saving: false, smart: r.smart, greed: r.greed, think: r.think, picks: picks || [] }; }

function think(s, side, b) {
  b.wait -= DT; if (b.wait > 0 || s.over) return;
  b.wait = b.think * (0.7 + rnd(s) * 0.6);
  const p = s.sides[side], h = home(side);
  let mine = 0, theirs = 0, danger = 0, front = 0, back = 0, healers = 0, shooters = 0, sponges = 0;
  for (const u of s.units) {
    if (u.type === 'breakwater') continue;
    const v = UNITS[u.type].cost * (0.4 + 0.6 * u.hp / u.max);
    if (u.side === side) { mine += v; if (UNITS[u.type].range > 20) back++; else front++; if (UNITS[u.type].heal) healers++; }
    else { theirs += v; if (UNITS[u.type].shot) shooters += v; if (UNITS[u.type].far) sponges += v; if (Math.abs(u.y - frontY(side)) < 75) danger += v; }
  }
  // Use the power on a crowd. The bucket flies a while, so it leads its target a little.
  if (b.smart && powerOf(s, side) !== 'bucket') { if (!(p.bucket > spare(s, side)) && rnd(s) < 0.25 + b.smart * 0.5) { const a = aim(s, side); if (a && a.n > (danger > 40 ? 0 : 1) && power(s, side, a.x, a.y)) return; } }
  else if (b.smart && !(p.bucket > 0) && rnd(s) < 0.25 + b.smart * 0.5) {
    let best = null, most = danger > 40 ? 1 : 2; for (const u of s.units) if (u.side !== side && u.type !== 'breakwater' && !noBucket(s, side, u.y)) { let n = 0; for (const e of s.units) if (e.side !== side && e.type !== 'breakwater' && Math.hypot(e.x - u.x, e.y - u.y) < BUCKET.r) n++; if (n > most) { most = n; best = u; } }
    if (best && splash(s, side, best.x + (rnd(s) - 0.5) * 24 * (1 - b.smart), best.y + (best.st === 'walk' ? h * UNITS[best.type].speed * BUCKET.fly * b.smart : 0))) return;
  }
  // Shelter a crowd that the coming tide would sweep away.
  if (b.smart && drift(s, side) < 0 && (s.tide.phase === 'rise' || (s.tide.phase === 'low' && s.tide.left < 2.5)) && rnd(s) < b.smart) {
    let light = mine < theirs * 0.7 ? -9 : 0; for (const u of s.units) if (u.side === side && UNITS[u.type].tide === 'swept' && Math.abs(u.y - MID) < s.tide.reach - 6) light++;
    if (light >= 3 && send(s, side, 'breakwater')) return;
  }
  // Grow when the beach is quiet enough.
  if (p.tier < 3 && !s.run) {
    if (canGrow(s, side) && danger < 60 && mine >= theirs * 0.6) { const o = options(s, p.tier); grow(s, side, Math.max(0, typeof b.picks[p.tier] === 'string' ? o.indexOf(b.picks[p.tier]) : Math.floor(rnd(s) * o.length))); b.saving = false; b.want = null; return; }
    if (!b.saving && danger < 30 && mine >= theirs * 0.95 && rnd(s) < b.greed * 0.5) b.saving = true;
    if (b.saving && (danger > 60 || mine < theirs * 0.85)) b.saving = false;
    if (b.saving) return;
  }
  if (!b.want || !p.hand.includes(b.want)) {
    const soon = drift(s, side) < 0 && (s.tide.phase === 'rise' || (s.tide.phase === 'low' && s.tide.left < 7));
    const behind = mine < theirs * 0.85;                         // outnumbered: field whatever we can right now
    let best = -9;
    for (const k of p.hand) {
      const d = UNITS[k];
      let w = 0.35 + rnd(s) * 0.8 + d.cost / 260;
      if (d.heal) w += front > 3 && !healers ? 0.3 : -3;
      if (d.far && shooters) w += (shooters > theirs * 0.25 ? 0.9 : 0.3) * b.smart;     // answer shooters with a sponge, and don't shoot at sponges
      if (d.shot && sponges > theirs * 0.35) w -= 0.6 * b.smart;
      if (d.range > 20) w += front > back * 1.5 ? 0.35 : -0.6;
      if (b.smart && soon && d.tide === 'swept') w -= 0.5 * b.smart;
      if (b.smart && soon && d.tide === 'swims') w += 0.6 * b.smart;
      if ((behind || danger > 40) && cost(s, k, side) > p.shells + 5) w -= 2;
      if (behind && (p.cds[k] || 0) > 0) w -= 2;
      if (w > best) { best = w; b.want = k; }
    }
  }
  const no = whyNot(s, side, b.want);
  if (!no) { send(s, side, b.want); b.want = null; }
  else if (no === 'wait' || no === 'full') b.want = null;
}

/* ---------- the Daily Tide ----------
   One beach a day, worked out from the date alone, so everyone gets the same one with every creature. */
const TWISTS = [
  { id: 'loot', name: 'Double shells', text: 'The tide leaves twice as many.', rules: { loot: 2 } }, { id: 'nip', name: 'Half-price Nippers', text: 'For both sides.', rules: { half: 'nipper' } }, { id: 'fog', name: 'Fog', text: 'You cannot see far up the beach.', rules: { fog: true } },
  { id: 'fast', name: 'Fast tides', text: 'High water comes far more often.', rules: { low: 13, first: 15, king: 8 } }, { id: 'gull', name: 'Hungry gulls', text: 'They snatch small creatures.', rules: { gull: true } }, { id: 'full', name: 'Full purses', text: 'Everyone starts with 200 shells.', rules: { shells: 200 } },
  { id: 'rip', name: 'Riptide', text: 'The tide drags everyone one way, then the other.', rules: { rip: true } }, { id: 'big', name: 'Big tides', text: 'The water comes much further in.', rules: { reach: [80, 86, 76] } }, { id: 'king', name: 'Early king tide', text: 'It batters both castles sooner than usual.', rules: { king: 3 } }
];
const DAYNAMES = [['Salty', 'Windy', 'Drowsy', 'Golden', 'Crooked', 'Lucky', 'Pebbly', 'Foamy', 'Quiet', 'Rusty', 'Sunken'], ['Cove', 'Spit', 'Strand', 'Shallows', 'Bank', 'Point', 'Sands', 'Inlet', 'Bar']];
function daily(key) {                                            // key is a date such as 2026-12-22
  let h = 7; for (const c of key) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  const r = { rng: h | 0 }, any = n => Math.floor(rnd(r) * n); any(2);
  const a = any(TWISTS.length); let b = any(TWISTS.length - 1); if (b >= a) b++;
  const foe = RIVALS[1 + any(2)], picks = [TWISTS[a], TWISTS[b]];
  return { key, seed: any(2 ** 30), name: DAYNAMES[0][any(DAYNAMES[0].length)] + ' ' + DAYNAMES[1][any(DAYNAMES[1].length)], foe, twists: picks.map(t => t.name), par: 250,
    rules: Object.assign({ night: any(4) === 0 }, picks[0].rules, picks[1].rules) };
}
const dailyMatch = key => { const d = daily(key); return { s: create(d.seed, { mult1: d.foe.id === 'gale' ? 0.88 : 0.9, rules: d.rules }), foe: d.foe }; };

/* Three separate stars: 1 win, 2 castle at least half standing, 4 inside par. */
function starsFor(s, par) { if (!s.over || s.over.winner !== 0) return 0; const p = s.sides[0]; return 1 | (p.hp >= p.max / 2 ? 2 : 0) | (s.t <= par ? 4 : 0); }

root.Sim = { hidden, spare, BEACHES, beachOf, twistsFor, BOSS, TWISTS, daily, dailyMatch, starsFor, growCost, inMud, RULES, GULL, cost, options, drift, DT, MID, FRONT, LANE, CAP, UNITS, START, GROW, CASTLE, INCOME, TIDE, SHELTER, RIVALS,
  BUCKET, powerOf, rest, noPower, power, aim, treat, splash, noBucket, create, step, send, grow, canGrow, whyNot, think, brain, flooded, sheltered, isKing, frontY, home, rnd, leader, count, add };
const run = RunKit.make(root.Sim); root.Sim.run = run;
if (typeof module !== 'undefined') module.exports = root.Sim;
})(typeof window !== 'undefined' ? window : globalThis);

;
/* Age of Crab pixel art, drawn by code. Every shape gets a 1 px plum outline and four
   light-to-dark tones lit from the top left, after the studio's pixel style guide. */
(function (root) {
'use strict';
const INK = '#2a1a2e';
const hex = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const u32 = h => { const c = hex(h); return (255 << 24 | c[2] << 16 | c[1] << 8 | c[0]) >>> 0; };
/* dark, base, light, glint */
const R = {
  coral: ['#b23245', '#ee5f55', '#ff9476', '#ffd0a8'],
  teal:  ['#1c6476', '#2ea2a4', '#66d6c0', '#c4f7dc'],
  sand:  ['#b98a4e', '#e0b66c', '#f4d791', '#fff0bf'],
  shell: ['#b08a92', '#ead2c4', '#fff1de', '#ffffff'],
  rock:  ['#5b5470', '#8b86a0', '#b9b5c8', '#e4e2ec'],
  plum:  ['#3f2550', '#6a3f86', '#9a68b8', '#d3a4e6'],
  wood:  ['#6b4430', '#a06c46', '#c99a69', '#ecca98'],
  gold:  ['#c9781c', '#ffb02e', '#ffe27a', '#ffffff'],
  brown: ['#6e4a3c', '#a57a5c', '#cfa886', '#eed6b8'],
  empty: ['#d9c4a4', '#f3e6cd', '#fbf2e0', '#ffffff'],
  pearl: ['#a98fc0', '#d9c8ea', '#f6eefc', '#ffffff'],
  weed:  ['#2f5b3a', '#4f8f4a', '#86bd5c', '#c4e288'],
  water: ['#3696c0', '#5cc2ea', '#94dcf6', '#ffffff']
};
const TEAM = ['coral', 'teal'];
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

function sheet(w, h) {
  const buf = new Uint32Array(w * h), ink = u32(INK);
  const put = (x, y, c) => { x |= 0; y |= 0; if (x >= 0 && y >= 0 && x < w && y < h) buf[y * w + x] = c; };
  /* f(x,y) gives null outside, or a brightness from -1 to 1 */
  function shape(f, ramp, o) {
    o = o || {};
    const cols = (R[ramp] || [ramp, ramp, ramp, ramp]).map(u32), hit = [];
    const inside = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const b = f(x + 0.5, y + 0.5); if (b === null) continue;
      const v = b + (BAYER[(y & 3) * 4 + (x & 3)] / 15 - 0.5) * (o.grain === undefined ? 0.16 : o.grain);
      inside[y * w + x] = 1; hit.push(x, y, v < -0.28 ? 0 : v < 0.38 ? 1 : v < 0.86 ? 2 : 3);
    }
    if (o.line !== false) for (let i = 0; i < hit.length; i += 3) {
      const x = hit[i], y = hit[i + 1];
      if (!inside[y * w + x - 1]) put(x - 1, y, ink); if (!inside[y * w + x + 1]) put(x + 1, y, ink);
      if (!inside[(y - 1) * w + x]) put(x, y - 1, ink); if (!inside[(y + 1) * w + x]) put(x, y + 1, ink);
    }
    for (let i = 0; i < hit.length; i += 3) put(hit[i], hit[i + 1], cols[hit[i + 2]]);
  }
  const lit = (nx, ny) => { const nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny)); return nx * -0.5 + ny * -0.62 + nz * 0.6; };
  const S = {
    w, h, buf, put: (x, y, c) => put(x, y, u32(c)), clear: (x, y) => { buf[y * w + x] = 0; },
    ell(cx, cy, rx, ry, ramp, o) {
      const a = (o && o.a) || 0, ca = Math.cos(a), sa = Math.sin(a);
      shape((x, y) => { const dx = x - cx, dy = y - cy, p = (dx * ca + dy * sa) / rx, q = (-dx * sa + dy * ca) / ry;
        return p * p + q * q > 1 ? null : lit(p * ca - q * sa, p * sa + q * ca); }, ramp, o);
    },
    cap(x1, y1, x2, y2, r1, r2, ramp, o) {
      const dx = x2 - x1, dy = y2 - y1, L = dx * dx + dy * dy || 1;
      shape((x, y) => { const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / L)), r = r1 + (r2 - r1) * t;
        const px = (x - x1 - dx * t) / r, py = (y - y1 - dy * t) / r; return px * px + py * py > 1 ? null : lit(px, py); }, ramp, o);
    },
    poly(pts, ramp, o) {
      let y0 = 1e9, y1 = -1e9; for (const p of pts) { y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); }
      let x0 = 1e9, x1 = -1e9; for (const p of pts) { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); }
      shape((x, y) => { let c = false; for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) { const a = pts[i], b = pts[j];
        if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) c = !c; }
        return c ? 0.95 - ((x - x0) / (x1 - x0 || 1)) * 0.9 - ((y - y0) / (y1 - y0 || 1)) * 0.6 : null; }, ramp, o);
    },
    box(x, y, bw, bh, ramp, o) { shape((px, py) => px < x || py < y || px >= x + bw || py >= y + bh ? null
      : px < x + 1.5 || py < y + 1.5 ? 0.6 : px > x + bw - 2 || py > y + bh - 2 ? -0.6 : 0.1, ramp, o); },
    /* upright cylinder, for towers */
    tube(x, y, bw, bh, ramp, o) { shape((px, py) => { if (px < x || py < y || px >= x + bw || py >= y + bh) return null;
      const n = (px - x) / bw * 2 - 1; return 0.55 - Math.abs(n + 0.35) * 0.95 + (py < y + 1.2 ? 0.4 : 0); }, ramp, Object.assign({ grain: 0.5 }, o)); },
    rect(x, y, bw, bh, c) { const v = u32(c); for (let j = 0; j < bh; j++) for (let i = 0; i < bw; i++) put(x + i, y + j, v); },
    eye(x, y, big) { // white with a dark pupil and a shine
      if (big) { S.rect(x - 1, y - 1, 3, 4, INK); S.put(x - 1, y - 1, '#ffffff'); } else { S.rect(x, y, 2, 3, INK); S.put(x, y, '#ffffff'); }
    },
    canvas(flip, tint) {
      const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d'), im = g.createImageData(w, h);
      const d = new Uint32Array(im.data.buffer);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const v = buf[y * w + (flip ? w - 1 - x : x)]; d[y * w + x] = v && tint ? (v === ink ? v : tint) : v; }
      g.putImageData(im, 0, 0); return c;
    }
  };
  return S;
}

/* Frames: 0-3 walk, 4 wind-up, 5 strike. Sprites face right; feet sit near the bottom edge. */
const DRAW = {
  nipper(S, team, f) {
    const up = f === 4 ? -3 : f === 5 ? -5 : 0, sq = f < 4 && f % 2 ? 1 : 0, cx = 13, cy = 12 + sq;
    for (let i = 0; i < 3; i++) { const l = ((f + i) % 2) && f < 4 ? -1 : 0;
      S.cap(cx - 4, cy + 1, cx - 9 + i * 1.8, cy + 4 + i * 0.7 + l, 0.7, 0.7, team); S.cap(cx + 4, cy + 1, cx + 9 - i * 1.8, cy + 4 + i * 0.7 + (l ? 0 : -1), 0.7, 0.7, team); }
    for (const d of [-1, 1]) {
      S.cap(cx + d * 5, cy - 1, cx + d * 9, cy - 3 + up * 0.6, 1, 1, team);
      S.ell(cx + d * 9.5, cy - 5 + up, 2.9, 3.2, team); S.rect(cx + d * 9.5 - (d > 0 ? 1 : 0), cy - 9 + up, 1, 4, INK);
    }
    S.ell(cx, cy, 6.6, 4.6, team);
    for (const d of [-1, 1]) { S.cap(cx + d * 2.5, cy - 4, cx + d * 2.5, cy - 6, 1.6, 1.9, 'shell'); S.rect(cx + d * 2.5 - 0.5, cy - 7, 2, 3, INK); S.put(cx + d * 2.5 - 0.5, cy - 7, '#ffffff'); }
    S.rect(cx - 2, cy + 1, 4, 1, INK); S.put(cx - 5, cy + 1, '#ffb7b0'); S.put(cx + 4, cy + 1, '#ffb7b0');
  },
  squirt(S, team, f) {
    const sq = [0, 1, 0, -1, 2, -2][f], cx = 9, base = 20;
    S.ell(cx, base - 2, 6, 2.4, 'rock');
    S.cap(cx, base - 5, cx, base - 11 + sq, 5.4 + sq * 0.25, 3.6, team);
    S.cap(cx + 1, base - 11 + sq, cx + 5, base - 15 + sq, 2.4, 2.6, team); S.ell(cx + 6, base - 16.4 + sq, 1.8, 1.2, INK, { line: false });
    S.cap(cx - 3, base - 10 + sq, cx - 5.5, base - 11.5 + sq, 1.6, 1.8, team); S.rect(cx - 7, base - 13 + sq, 2, 2, INK);
    S.eye(cx - 3, base - 8 + sq); S.eye(cx + 2, base - 8 + sq); S.put(cx, base - 5 + sq, INK); S.put(cx - 5, base - 5 + sq, '#ffc2d4'); S.put(cx + 4, base - 5 + sq, '#ffc2d4');
  },
  limpet(S, team, f) {
    const l = f === 5 ? 3 : f === 4 ? -1 : 0, w = f < 4 ? [0, 1, 0, 1][f] : 0, cx = 14, by = 21;
    S.ell(cx + 1 + l, by - 2, 9.5 + w * 0.5, 2.8, 'brown');
    S.eye(cx + 6 + l, by - 4); S.eye(cx + 9 + l, by - 4);
    const pts = [[cx - 11 + l, by - 4], [cx - 9 + l, by - 8], [cx - 4 + l, by - 15 + w], [cx + l, by - 17 + w], [cx + 3 + l, by - 15 + w], [cx + 9 + l, by - 8], [cx + 11 + l, by - 5], [cx + 6 + l, by - 6], [cx + 2 + l, by - 4], [cx - 3 + l, by - 5.5], [cx - 7 + l, by - 3.5]];
    S.poly(pts, team);
    for (const k of [-7, -2, 3, 7]) for (let i = 0; i < 9; i++) { const t = i / 9; if (i % 3 !== 2) S.put(cx + l + k * (1 - t * 0.95), by - 6 - t * 9 + w, R[team][0]); }
    S.ell(cx + l, by - 16 + w, 2, 1.4, 'shell', { line: false });
  },
  runner(S, team, f) {
    const cx = 12, cy = 9 + (f % 2 && f < 4 ? 1 : 0), st = f < 4 ? [[-3, 3], [0, 0], [3, -3], [0, 0]][f] : [2, -2], pk = f === 5 ? 3 : f === 4 ? -1 : 0;
    S.cap(cx - 1, cy + 4, cx - 1 + st[0], 20, 0.6, 0.6, INK, { line: false }); S.cap(cx + 1, cy + 4, cx + 1 + st[1], 20, 0.6, 0.6, INK, { line: false });
    S.poly([[cx - 11, cy - 1], [cx - 4, cy - 3], [cx - 4, cy + 3]], 'brown');
    S.ell(cx, cy, 7, 5, 'shell'); S.ell(cx - 2, cy - 1, 5, 3, 'brown', { a: 0.2 });
    S.cap(cx + 9 + pk, cy - 4 + (pk > 0 ? 2 : 0), cx + 15 + pk, cy - 3 + (pk > 0 ? 3 : 0), 0.8, 0.6, INK, { line: false });
    S.ell(cx + 6 + pk, cy - 5 + (pk > 0 ? 1 : 0), 3.6, 3.4, 'shell'); S.rect(cx + 7 + pk, cy - 6 + (pk > 0 ? 1 : 0), 2, 2, INK); S.put(cx + 7 + pk, cy - 6 + (pk > 0 ? 1 : 0), '#ffffff');
    S.cap(cx + 2 + pk * 0.5, cy - 2, cx + 7 + pk * 0.5, cy, 1.3, 1.3, team); S.cap(cx + 2, cy - 1, cx - 2, cy + 1 + f % 2, 1.2, 0.8, team);
  },
  urchin(S, team, f) {
    const cx = 13, cy = 13, a0 = f * 0.2, k = f === 5 ? 3 : f === 4 ? -2 : 0;
    for (let i = 0; i < 13; i++) { const a = a0 + i / 13 * Math.PI * 2, L = 10.5 + (i % 2) + k * 0.7; S.cap(cx + Math.cos(a) * 5, cy + Math.sin(a) * 5, cx + Math.cos(a) * L, cy + Math.sin(a) * L * 0.95, 1.7, 0.4, team); }
    S.ell(cx, cy, 7, 6.6, 'plum'); S.eye(cx - 3, cy - 2); S.eye(cx + 2, cy - 2);
    S.rect(cx - 2, cy + 3, 4, 1, INK); S.put(cx - 4, cy - 4, INK); S.put(cx - 3, cy - 3, INK); S.put(cx + 4, cy - 4, INK); S.put(cx + 3, cy - 3, INK);
  },
  eel(S, team, f) {
    const n = 9, ph = f < 4 ? f * Math.PI / 2 : 0, lunge = f === 5 ? 4 : f === 4 ? -2 : 0;
    const at = i => [4 + i * 1.95 + lunge * i / n, 15 - i * 0.45 + Math.sin(i * 0.95 - ph) * 2.2 * (1 - i / 13)];
    for (let i = 1; i < n - 1; i++) { const p = at(i); S.poly([[p[0] - 2, p[1] - 2], [p[0], p[1] - 6], [p[0] + 2, p[1] - 2]], 'gold'); }
    for (let i = 0; i < n; i++) { const p = at(i), q = at(i + 1); S.cap(p[0], p[1], q[0], q[1], 1.1 + i * 0.27, 1.3 + i * 0.27, team, { line: true }); }
    for (let i = 0; i < n - 1; i++) { const p = at(i), q = at(i + 1); S.cap(p[0], p[1], q[0], q[1], 0.9 + i * 0.25, 1.1 + i * 0.25, team, { line: false }); if (i % 2) S.put(p[0], p[1] - 1, R[team][3]); }
    const h = at(n); S.ell(h[0], h[1] - 1, 4.8, 4, team); S.eye(h[0] + 1, h[1] - 4);
    if (f > 3) { S.poly([[h[0] + 1, h[1]], [h[0] + 7, h[1] - 2], [h[0] + 6, h[1] + 3]], INK, { line: false }); S.put(h[0] + 4, h[1] - 1, '#ffffff'); S.put(h[0] + 4, h[1] + 1, '#ffffff'); }
    else S.rect(h[0] + 1, h[1] + 1, 4, 1, INK);
  },
  oldclaw(S, team, f) {
    const cx = 20, cy = 20, b = f < 4 && f % 2 ? 1 : 0, up = f === 4 ? -2 : f === 5 ? -6 : 0;
    for (let i = 3; i >= 0; i--) S.ell(cx, cy + 5 + i * 2.6, 6 - i * 0.9, 2.6, team);
    for (const d of [-1, 0, 1]) S.ell(cx + d * 4, cy + 15, 2.6, 1.9, team, { a: d * 0.5 });
    for (let i = 0; i < 4; i++) for (const d of [-1, 1]) S.cap(cx + d * 5, cy + i * 1.6, cx + d * 11, cy + 2 + i * 2.4 + ((i + f + (d > 0 ? 1 : 0)) % 2 && f < 4 ? -1 : 0), 1, 0.7, team);
    for (const d of [-1, 1]) { const u = up + (d > 0 && f < 4 ? b : 0);
      S.cap(cx + d * 5, cy - 3, cx + d * 12, cy - 6 + u * 0.5, 1.9, 2, team);
      S.ell(cx + d * 13, cy - 11 + u, d > 0 ? 5.4 : 4.6, d > 0 ? 6.8 : 5.8, team, { a: d * 0.25 });
      S.poly([[cx + d * 13 - 1, cy - 11 + u], [cx + d * 12 - 1.6, cy - 19 + u], [cx + d * 12 + 1.8, cy - 19 + u]], INK, { line: false });
      S.cap(cx + d * 2, cy - 9, cx + d * 6, cy - 17 + b, 0.5, 0.5, R[team][0], { line: false });
    }
    S.ell(cx, cy, 7.2, 8, team); S.ell(cx, cy + 3, 4.6, 3.4, 'rock', { line: false });
    for (const [x, y] of [[-4, 3], [3, 5], [0, 1], [2, -2]]) { S.rect(cx + x, cy + y, 2, 2, R.shell[2]); S.put(cx + x + 1, cy + y + 1, R.shell[0]); }
    for (const d of [-1, 1]) { S.ell(cx + d * 3.5, cy - 7, 2.2, 2.4, 'shell'); S.rect(cx + d * 3.5 - (d > 0 ? 1 : 0), cy - 7, 2, 2, INK); S.cap(cx + d * 1.5, cy - 10, cx + d * 6, cy - 11.5, 0.7, 0.7, INK, { line: false }); }
    S.cap(cx - 3, cy - 3.5, cx + 3, cy - 3.5, 1.1, 1.1, 'shell');
  },
  fiddler(S, team, f) { // one giant claw, with a pebble in it until the throw
    const cx = 14, cy = 21, b = f < 4 && f % 2 ? 1 : 0, [ax, ay] = f === 4 ? [-5, -9] : f === 5 ? [18, -3] : [15, -10 + b], load = f !== 5;
    for (let i = 0; i < 3; i++) for (const d of [-1, 1]) S.cap(cx + d * 5, cy + 1, cx + d * (11 - i * 2), cy + 5 + i * 0.8 - ((f + i + (d > 0 ? 1 : 0)) % 2 && f < 4 ? 1 : 0), 0.8, 0.7, team);
    S.cap(cx - 6, cy, cx - 10, cy - 3, 1, 1, team); S.ell(cx - 11, cy - 5, 2, 2.2, team);
    S.ell(cx, cy + b, 8.4, 5.4, team); for (const d of [-1, 1]) { S.cap(cx + d * 2.5, cy - 4 + b, cx + d * 2.5, cy - 9 + b, 1, 1.6, 'shell'); S.rect(cx + d * 2.5 - 0.5, cy - 11 + b, 2, 3, INK); S.put(cx + d * 2.5 - 0.5, cy - 11 + b, '#ffffff'); }
    S.rect(cx - 2, cy + 2 + b, 5, 1, INK); S.put(cx - 5, cy + 1 + b, '#ffd0a8'); S.put(cx + 5, cy + 1 + b, '#ffd0a8');
    S.cap(cx + 6, cy - 1, cx + ax * 0.72, cy + ay * 0.55, 1.7, 2, team);
    const x = cx + ax, y = cy + ay, u = f === 5 ? 0 : 1; // fingers point up while it carries, ahead after the throw
    if (load) S.ell(x + 1, y - 6.5, 3.2, 3, 'rock');
    S.ell(x, y, 5.6, 4.8, 'gold'); if (u) { S.cap(x - 4, y - 2, x - 3.4, y - 8, 2, 0.9, 'gold'); S.cap(x + 4.4, y - 2, x + 5, y - 8, 2, 0.9, 'gold'); } else { S.cap(x + 2, y - 3, x + 7, y - 4.5, 2, 0.9, 'gold'); S.cap(x + 2, y + 3, x + 7, y + 3.5, 2, 0.9, 'gold'); }
  },
  bird(S, team, f) {
    const flap = f < 4 ? [-7, -2, 5, 0][f] : f === 4 ? -8 : 4, cx = 15, cy = 15, open = f === 5;
    S.poly([[cx - 3, cy - 1], [cx + 5, cy - 1], [cx - 5, cy - 3 + flap * 1.2], [cx - 9, cy - 1 + flap]], 'rock');
    S.poly([[cx - 13, cy - 1], [cx - 5, cy - 3], [cx - 5, cy + 3]], 'shell');
    S.ell(cx, cy, 8.4, 5.2, 'shell'); S.cap(cx + 6, cy - 2, cx + 9, cy - 8, 2.4, 2.2, 'shell');
    S.poly([[cx + 10, cy - 8], [cx + 21, cy - 5 + (open ? 3 : 0)], [cx + 15, cy + 2 + (open ? 3 : 0)], [cx + 10, cy - 4]], 'gold');
    S.poly([[cx + 9, cy - 10], [cx + 22, cy - 7 - (open ? 2 : 0)], [cx + 10, cy - 7]], 'gold');
    S.ell(cx + 9, cy - 10, 3.6, 3.4, 'shell'); S.eye(cx + 9, cy - 11);
    S.cap(cx + 6, cy - 13, cx + 11, cy - 13, 1.5, 1.3, team); S.rect(cx + 6, cy - 15, 3, 1, R[team][2]);
    S.poly([[cx - 5, cy - 2], [cx + 5, cy - 2], [cx + 1, cy + 1 + flap * 1.5], [cx - 8, cy + flap * 1.5]], 'shell');
    S.poly([[cx - 6, cy + flap], [cx + 1, cy + flap], [cx + 1, cy + 1 + flap * 1.5], [cx - 8, cy + flap * 1.5]], team, { line: false });
  },
  sponge(S, team, f) { // a sponge crab, wearing the sponge like a hat
    const cx = 14, cy = 20, b = f < 4 && f % 2 ? 1 : 0, r = f === 5 ? 3 : f === 4 ? -1 : 0;
    for (let i = 0; i < 3; i++) for (const d of [-1, 1]) S.cap(cx + d * 5, cy, cx + d * (10 - i * 2), cy + 4 + i * 0.6 - ((f + i + (d > 0 ? 1 : 0)) % 2 && f < 4 ? 1 : 0), 0.8, 0.7, team);
    S.box(cx - 11, cy - 17 + b, 22, 12, 'gold'); for (const [x, y, w] of [[-8, -14, 3], [-2, -15, 2], [4, -14, 3], [-5, -10, 2], [1, -11, 3], [7, -10, 2], [-9, -9, 1]]) S.rect(cx + x, cy + y + b, w, w > 1 ? 2 : 1, R.gold[0]);
    for (const d of [-1, 1]) { S.cap(cx + d * 6, cy - 1, cx + d * 10, cy - 3, 1, 1.2, team); S.ell(cx + d * 10.5 + (d > 0 ? r : 0), cy - 3 + b, 2.4, 2.6, team); }
    S.ell(cx, cy - 1 + b, 7.4, 4.8, team); for (const d of [-1, 1]) { S.ell(cx + d * 2.8, cy - 4 + b, 2, 2.2, 'shell'); S.rect(cx + d * 2.8 - 0.5, cy - 5 + b, 2, 3, INK); } S.rect(cx - 1, cy + 1 + b, 3, 1, INK);
  },
  boxer(S, team, f) { // an anemone in each claw, like pom-poms
    const cx = 16, cy = 13, b = f < 4 && f % 2 ? 1 : 0, jab = f === 5 ? 5 : f === 4 ? -3 : 0;
    for (let i = 0; i < 3; i++) for (const d of [-1, 1]) S.cap(cx + d * 4, cy + 1, cx + d * (9 - i * 2), cy + 5 + i * 0.7 - ((f + i + (d > 0 ? 1 : 0)) % 2 && f < 4 ? 1 : 0), 0.8, 0.7, team);
    for (const d of [-1, 1]) { const x = cx + d * 9 + (d > 0 ? jab : -jab * 0.4), y = cy - 4 - (d > 0 ? 0 : b); S.cap(cx + d * 5, cy - 1, x, y + 2, 1.2, 1.2, team);
      for (let i = 0; i < 7; i++) { const a = i / 7 * 6.283 + f * 0.3; S.cap(x, y, x + Math.cos(a) * 4.6, y + Math.sin(a) * 4.4, 1, 0.9, 'pearl'); } S.ell(x, y, 2.6, 2.6, 'plum', { line: false }); }
    S.ell(cx, cy + b, 6.8, 4.8, team); for (const d of [-1, 1]) { S.cap(cx + d * 2.5, cy - 4 + b, cx + d * 2.5, cy - 6 + b, 1.5, 1.8, 'shell'); S.rect(cx + d * 2.5 - 0.5, cy - 7 + b, 2, 3, INK); }
    S.cap(cx - 5, cy - 9 + b, cx - 1.5, cy - 8 + b, 0.5, 0.5, INK, { line: false }); S.cap(cx + 5, cy - 9 + b, cx + 1.5, cy - 8 + b, 0.5, 0.5, INK, { line: false }); S.rect(cx - 1, cy + 2 + b, 3, 1, INK);
  },
  mantis(S, team, f) { // a mantis shrimp: striped tail, periscope eyes, two clubs
    const b = f < 4 && f % 2 ? 1 : 0, r = f === 5 ? 8 : f === 4 ? -3 : 0, y = 16;
    S.poly([[1, y - 7], [6, y - 4], [6, y + 2], [1, y + 4]], 'gold'); for (let i = 0; i < 5; i++) S.ell(7 + i * 3.6, y - 1 - Math.sin(i / 4 * 3.14) * 2 + (i % 2 ? b : 0), 3.6, 4.2, i % 2 ? 'weed' : team);
    for (let i = 0; i < 4; i++) S.cap(9 + i * 3.4, y + 2, 8.6 + i * 3.4 + ((f + i) % 2 && f < 4 ? 1.4 : 0), y + 6, 0.7, 0.6, 'gold');
    S.ell(24, y - 5 + b, 4.6, 5, team); for (const d of [0, 4]) { S.cap(23 + d, y - 9 + b, 23.6 + d, y - 12 + b, 0.8, 0.8, team); S.ell(23.8 + d, y - 13 + b, 2.1, 2.1, 'plum'); S.rect(23.5 + d, y - 14 + b, 1, 2, '#ffffff'); }
    for (const d of [0, 4]) { S.cap(25, y - 3 + d * 0.6, 28 + r * 0.6, y - 4 + d, 1, 1.1, 'gold'); S.ell(29 + r * 0.75, y - 5 + d, 2.4, 2, 'coral'); }
  },
  decor(S, team, f) { // a decorator crab under a heap of weed and shells
    const cx = 14, cy = 17, b = f < 4 && f % 2 ? 1 : 0, r = f === 5 ? 3 : 0;
    for (let i = 0; i < 3; i++) for (const d of [-1, 1]) S.cap(cx + d * 5, cy, cx + d * (11 - i * 2), cy + 4 + i * 0.7 - ((f + i + (d > 0 ? 1 : 0)) % 2 && f < 4 ? 1 : 0), 0.8, 0.7, team);
    for (const [x, h, w] of [[-7, 6, 1.5], [-4, 10, 1.7], [0, 8, 1.7], [4, 11, 1.7], [7, 5, 1.5]]) S.cap(cx + x, cy - 3 + b, cx + x + Math.sin(f * 1.57 + x) * 1.6, cy - 3 - h + b, w + 0.5, w * 0.6, 'weed');
    S.ell(cx, cy - 2 + b, 8.6, 5, 'weed'); S.ell(cx - 4, cy - 5 + b, 1.8, 1.7, 'coral'); S.ell(cx + 5, cy - 4 + b, 1.7, 1.6, 'gold');
    for (const d of [-1, 1]) { S.ell(cx + d * 2.6, cy - 2 + b, 1.9, 2, 'shell'); S.rect(cx + d * 2.6 - 0.5, cy - 3 + b, 2, 3, INK); S.ell(cx + d * 9.5 + (d > 0 ? r : 0), cy - 1 + b, 2.2, 2.1, team); }
  },
  hermit(S, team, f) {
    const cx = 13, by = 21, b = f < 4 && f % 2 ? 1 : 0, r = f === 5 ? 3 : f === 4 ? -1 : 0;
    for (let i = 0; i < 3; i++) S.cap(cx + 2 + i * 2.5, by - 5, cx + 4 + i * 3.2, by - 1 - ((f + i) % 2 && f < 4 ? 1 : 0), 0.8, 0.6, team);
    S.cap(cx + 4, by - 6, cx + 8 + r, by - 6, 3, 2.8, team); S.ell(cx + 11 + r, by - 4 - (r > 0 ? 2 : 0), 3, 2.4, team); S.rect(cx + 12 + r, by - 5 - (r > 0 ? 2 : 0), 2, 1, INK);
    S.cap(cx + 7 + r, by - 9, cx + 7 + r, by - 11, 1.5, 1.7, 'shell'); S.rect(cx + 7 + r, by - 12, 2, 3, INK); S.put(cx + 7 + r, by - 12, '#ffffff');
    S.ell(cx - 2, by - 8 - b, 8, 6.8, 'gold'); S.ell(cx - 5, by - 12 - b, 5, 4.4, 'gold'); S.ell(cx - 7, by - 15 - b, 2.8, 2.4, 'gold');
    for (let i = 0; i < 9; i++) { S.put(cx - 6 + i, by - 6 - b - Math.round(Math.sin(i / 2.6) * 3), R.gold[0]); if (i < 6) S.put(cx - 8 + i, by - 12 - b - Math.round(Math.sin(i / 1.8) * 2), R.gold[0]); }
    S.rect(cx - 3, by - 3 - b, 6, 1, R.gold[0]);
  },
  bare(S, team, f) {
    const cx = 9, by = 15, b = f < 4 && f % 2 ? 1 : 0, r = f === 5 ? 2 : 0;
    S.cap(cx - 2, by - 5 - b, cx - 6, by - 7, 2.6, 1.4, 'shell'); S.cap(cx - 6, by - 7, cx - 5, by - 10, 1.3, 0.9, 'shell');
    for (let i = 0; i < 3; i++) S.cap(cx - 1 + i * 2, by - 4, cx - 1 + i * 2.6, by - 1 - ((f + i) % 2 ? 1 : 0), 0.7, 0.5, team);
    S.ell(cx + 1, by - 5 - b, 4, 3.2, team); S.ell(cx + 5 + r, by - 4 - b, 2, 1.8, team);
    for (const d of [0, 3]) { S.cap(cx + d, by - 8 - b, cx + d, by - 9 - b, 1.2, 1.3, 'shell'); S.rect(cx + d, by - 10 - b, 1, 2, INK); }
  },
  star(S, team, f) {
    const cx = 12, cy = 12, a0 = -Math.PI / 2 + [0, 0.14, 0, -0.14, 0, 0][f], g = f === 5 ? 1.6 : f === 4 ? -1 : 0;
    const pts = []; for (let i = 0; i < 10; i++) { const a = a0 + i * Math.PI / 5, q = i % 2 ? 5.4 : 10.4 + g; pts.push([cx + Math.cos(a) * q, cy + 0.6 + Math.sin(a) * q]); }
    S.poly(pts, team); S.ell(cx, cy + 0.5, 5.2, 5, team, { line: false });
    for (let i = 0; i < 5; i++) { const a = a0 + i * Math.PI * 2 / 5; for (const q of [6, 8]) S.put(cx + Math.cos(a) * q, cy + 0.6 + Math.sin(a) * q, R[team][3]); }
    S.eye(cx - 3, cy - 1); S.eye(cx + 2, cy - 1); S.rect(cx - 1, cy + 3, 3, 1, INK); S.put(cx - 2, cy + 2, INK); S.put(cx + 2, cy + 2, INK); S.put(cx - 4, cy + 2, '#ffc2d4'); S.put(cx + 4, cy + 2, '#ffc2d4');
  },
  turtle(S, team, f) {
    const cx = 19, by = 28, b = f < 4 && f % 2 ? 1 : 0, r = f === 5 ? 5 : f === 4 ? -2 : 0, st = f < 4 ? [2, 0, -2, 0][f] : 0;
    S.cap(cx - 9, by - 7, cx - 11 - st, by - 2, 2.8, 2.2, 'weed'); S.cap(cx + 7, by - 7, cx + 8 + st, by - 2, 2.8, 2.2, 'weed');
    S.poly([[cx - 18, by - 5], [cx - 12, by - 9], [cx - 12, by - 5]], 'weed');
    S.cap(cx + 10, by - 9 - b, cx + 15 + r, by - 13 - b, 3, 3, 'weed'); S.ell(cx + 17 + r, by - 15 - b, 5, 4.4, 'weed');
    S.eye(cx + 18 + r, by - 17 - b); S.rect(cx + 17 + r, by - 13 - b, 4, 1, INK); S.rect(cx + 16 + r, by - 19 - b, 4, 1, INK);
    S.ell(cx - 1, by - 7 - b, 14.5, 3.2, 'shell');
    const top = []; for (let i = 0; i <= 14; i++) { const a = Math.PI + i / 14 * Math.PI; top.push([cx - 1 + Math.cos(a) * 14, by - 8 - b + Math.sin(a) * 15]); } S.poly(top, team);
    for (const [x, y, w] of [[-8, -11, 3], [-1, -14, 4], [6, -11, 3], [-5, -18, 2.4], [3, -18, 2.4]]) { S.ell(cx - 1 + x, by + y - b, w, w * 0.8, R[team][0], { line: false }); S.ell(cx - 1.6 + x, by + y - b - 0.6, w - 1, w * 0.8 - 0.8, team, { line: false }); }
  },
  gull(S, team, f) {
    const w = f ? 5 : -4, cx = 20, cy = 11;
    S.poly([[cx - 4, cy - 2], [cx - 17, cy - 2 + w], [cx - 12, cy + 1 + w * 0.5], [cx - 2, cy + 3]], 'rock'); S.poly([[cx + 4, cy - 2], [cx + 17, cy - 2 + w], [cx + 12, cy + 1 + w * 0.5], [cx + 2, cy + 3]], 'rock');
    S.ell(cx, cy + 1, 4.6, 6.4, 'shell'); S.ell(cx, cy - 5, 3.6, 3.4, 'shell'); S.poly([[cx - 1.5, cy - 4], [cx + 1.5, cy - 4], [cx, cy + 1]], 'gold'); S.rect(cx - 3, cy - 6, 2, 2, INK); S.rect(cx + 2, cy - 6, 2, 2, INK);
  },
  breakwater(S, team) {
    for (let i = 0; i < 6; i++) S.cap(7 + i * 10, 20, 10 + i * 10, 6 + (i * 7) % 4, 2.3, 1.9, 'wood');
    S.cap(4, 13, 62, 11, 2.7, 2.4, 'wood'); S.cap(5, 18, 61, 18, 2.6, 2.8, 'wood');
    for (const x of [14, 34, 52]) { S.rect(x, 9, 3, 11, R.shell[1]); S.rect(x, 9, 1, 11, R.shell[3]); S.rect(x + 3, 9, 1, 11, INK); }
    for (const [x, y] of [[8, 15], [25, 19], [44, 15], [57, 19]]) { S.ell(x, y, 2, 1.8, 'shell'); S.put(x, y, INK); }
    S.cap(33, 8, 33, 1, 0.6, 0.6, INK, { line: false }); S.poly([[34, 1], [42, 3], [34, 6]], team);
  }
};
/* The same pens at a larger scale, so bosses are bigger without fatter pixels. */
const big = (S, k) => ({ box: (x, y, w, h, r, o) => S.box(Math.round(x * k), Math.round(y * k), Math.round(w * k), Math.round(h * k), r, o), ell: (x, y, a, b, r, o) => S.ell(x * k, y * k, a * k, b * k, r, o), cap: (a, b, c, d, r, q, m, o) => S.cap(a * k, b * k, c * k, d * k, r * k, q * k, m, o), poly: (p, r, o) => S.poly(p.map(v => [v[0] * k, v[1] * k]), r, o),
  rect: (x, y, w, h, c) => S.rect(Math.round(x * k), Math.round(y * k), Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)), c), put: (x, y, c) => S.rect(Math.round(x * k), Math.round(y * k), 1, 1, c), eye: (x, y) => { const X = Math.round(x * k), Y = Math.round(y * k); S.rect(X, Y, 3, 5, INK); S.rect(X, Y, 2, 2, '#ffffff'); } });
Object.assign(DRAW, {
  bmudge(S, team, f) { const B = big(S, 1.7); DRAW.limpet(B, team, f); // moustache and a barnacle crown
    B.cap(18, 19.4, 21, 20.4, 0.9, 0.5, 'shell'); B.cap(24, 19.4, 27, 20.4, 0.9, 0.5, 'shell'); for (const [x, y] of [[8, 12], [13, 8.5], [18, 10.5]]) { B.ell(x, y, 1.7, 1.5, 'shell'); B.rect(x - 0.4, y - 0.4, 0.8, 0.8, INK); } },
  bbrack(S, team, f) { const B = big(S, 1.45); DRAW.oldclaw(B, team, f); // captain's hat and an eye patch
    B.poly([[11.5, 10], [13.5, 4.5], [20, 1.5], [26.5, 4.5], [28.5, 10], [20, 8]], 'plum'); B.cap(12.5, 10, 27.5, 10, 1, 1, 'gold'); B.ell(20, 5.6, 1.7, 1.7, 'pearl'); B.rect(21.5, 11, 4.4, 4, INK); B.cap(16, 9.5, 22, 12, 0.35, 0.35, INK, { line: false }); },
  bgale(S, team, f) { const B = big(S, 1.45); DRAW.bird(B, team, f); // rain bonnet and shawl
    B.ell(22.5, 3.2, 5, 2.9, 'gold'); B.cap(17.5, 5, 28.5, 5, 1.1, 0.9, 'gold'); B.cap(19.5, 6, 21, 10.5, 0.8, 0.8, 'gold'); B.poly([[17, 11], [25, 12], [22, 17.5]], team); },
  bocta(S, team, f) { // an octopus queen: arms that curl, a pearl crown and a sash in her side's color
    const B = big(S, 1.5), cx = 22, cy = 17, b = f < 4 && f % 2 ? 1 : 0, reach = f === 5 ? 1 : f === 4 ? -1 : 0;
    for (const [i, d, w, h] of [[0, -1, 17, 11], [1, 1, 17, 11], [2, -1, 11, 16], [3, 1, 11, 16], [4, -1, 4, 17], [5, 1, 4, 17]]) {
      const s = Math.sin(f * 1.57 + i * 1.3) * (f < 4 ? 1.3 : 0), up = i < 2 && reach ? reach * 9 : 0, x = cx + d * w, y = cy + h - up + s * 0.5;
      B.cap(cx + d * w * 0.35, cy + 6 + b, cx + d * w * 0.85, y, 3, 2.1, 'plum'); B.cap(cx + d * w * 0.85, y, x + d * 1.5, y - 3 - Math.max(0, up) * 0.4 + s, 2, 1.1, 'plum');
      for (let k = 0; k < 3; k++) { const t = 0.35 + k * 0.25; B.rect(cx + d * w * (0.35 + 0.5 * t), cy + 6 + b + (y - cy - 6 - b) * t + 0.4, 1, 1, R.pearl[1]); }
    }
    B.ell(cx, cy - 3 + b, 11, 10.5, 'plum'); B.ell(cx, cy + 5 + b, 8.4, 5, 'plum', { line: false });
    B.cap(cx - 7.5, cy + 7.5 + b, cx + 7.5, cy + 7.5 + b, 1.5, 1.5, team); B.ell(cx, cy + 7.8 + b, 1.8, 1.7, 'gold');
    B.ell(cx - 6, cy - 6 + b, 1.6, 1.2, R.plum[3], { line: false }); B.ell(cx - 7.4, cy - 2.6 + b, 0.9, 0.8, R.plum[3], { line: false });
    for (const d of [-1, 1]) { B.ell(cx + d * 4, cy + 0.5 + b, 2.9, 3, 'shell'); B.rect(cx + d * 4 - 0.6, cy - 0.3 + b, 1.8, 2.6, INK); B.cap(cx + d * 1.6, cy - 3.4 + b, cx + d * 6.8, cy - 4.8 + b, 0.7, 0.7, INK, { line: false }); }
    B.cap(cx - 1.6, cy + 4.9 + b, cx + 1.6, cy + 4.9 + b, 0.5, 0.5, INK, { line: false });
    B.poly([[cx - 7, cy - 11 + b], [cx - 8, cy - 16.5 + b], [cx - 4, cy - 13.4 + b], [cx, cy - 16.8 + b], [cx + 4, cy - 13.4 + b], [cx + 8, cy - 16.5 + b], [cx + 7, cy - 11 + b]], 'gold');
    for (const x of [-8, 0, 8]) B.ell(cx + x, cy - 15.6 + b, 1.2, 1.2, 'pearl');
  }
});
const SIZE = { bocta: [66, 56], bmudge: [50, 41], bbrack: [61, 56], bgale: [60, 45],  nipper: [27, 20], squirt: [19, 22], limpet: [29, 23], runner: [31, 22], urchin: [27, 26], eel: [30, 21], oldclaw: [42, 38], fiddler: [40, 30], breakwater: [66, 24], hermit: [30, 23], sponge: [30, 26], boxer: [34, 22], mantis: [38, 25], decor: [30, 25], bare: [18, 17], star: [24, 25], turtle: [46, 31], gull: [41, 22] };
const cache = new Map();
function sprite(type, side, f, flip, white, k) {
  const key = type + side + f + (flip ? 'l' : 'r') + (white ? 'w' : '') + (k > 1 ? k : '');
  let c = cache.get(key);
  if (!c) { const S = sheet(...SIZE[type].map(v => Math.ceil(v * (k || 1)))); DRAW[type](k > 1 ? big(S, k) : S, TEAM[side], f); c = S.canvas(flip, white ? u32('#fff6e0') : 0); cache.set(key, c); }
  return c;
}

/* A one-pixel rim outside the plum outline, so a crowd still shows who belongs to whom. Two pixels wider and taller than the sprite. */
function rim(type, side, f, flip, k, c) {
  const key = 'rim' + type + side + f + (flip ? 'l' : 'r') + (k > 1 ? k : '') + c; let o = cache.get(key); if (o) return o;
  const s = sprite(type, side, f, flip, false, k), t = document.createElement('canvas'), q = t.getContext('2d'); o = document.createElement('canvas'); o.width = t.width = s.width + 2; o.height = t.height = s.height + 2;
  for (const [x, y] of [[0, 1], [2, 1], [1, 0], [1, 2]]) q.drawImage(s, x, y); q.globalCompositeOperation = 'source-in'; q.fillStyle = c; q.fillRect(0, 0, t.width, t.height); o.getContext('2d').drawImage(t, 0, 0); cache.set(key, o); return o;
}

/* Castles: front view, 110 x 62, sand towers that gain wings with each growth. */
function castle(side, tier, hurtLevel) {
  const key = 'castle' + side + tier + hurtLevel; if (cache.has(key)) return cache.get(key);
  const S = sheet(112, 66), T = TEAM[side], G = 60;
  const flag = (x, y) => { S.rect(x, y - 8, 1, 9, INK); S.poly([[x + 1, y - 8], [x + 8, y - 6], [x + 1, y - 3]], T); };
  const tower = (x, w, h, flagged) => {
    S.tube(x, G - h, w, h, 'sand');
    S.tube(x - 1, G - h - 2, w + 2, 4, 'sand');
    for (let i = 0; i < w + 2; i += 4) S.box(x - 1 + i, G - h - 5, 2, 3, 'sand');
    for (let y = G - h + 6; y < G - 3; y += 5) for (let i = (y % 2) * 3 + 2; i < w - 2; i += 6) S.rect(x + i, y, 3, 1, R.sand[0]);
    if (flagged) flag(x + (w >> 1), G - h - 5);
  };
  const win = (x, y) => { S.rect(x, y, 3, 5, INK); S.rect(x + 1, y - 1, 1, 1, INK); };
  S.ell(56, G, 26 + tier * 9, 5, 'sand', { grain: 0.5 });
  if (tier >= 2) { for (let i = 0; i < 9; i++) { const x = 9 + i * 12 - (i > 4 ? 2 : 0); S.cap(x, G + 1, x + (i % 2), G - 13 - (i * 5) % 4, 2.6, 2, 'wood'); } S.cap(6, G - 6, 106, G - 6, 1.5, 1.5, 'wood'); }
  if (tier >= 2) { tower(12, 14, 25, true); tower(86, 14, 25, true); win(17, G - 17); win(92, G - 17); }
  if (tier >= 1) { tower(27, 15, 27 + tier * 2); tower(70, 15, 27 + tier * 2); win(33, G - 20 - tier); win(76, G - 20 - tier); S.ell(34.5, G - 9, 3.4, 3.2, 'shell'); S.ell(77.5, G - 9, 3.4, 3.2, 'shell'); S.rect(34, G - 11, 1, 5, R.shell[0]); S.rect(77, G - 11, 1, 5, R.shell[0]); }
  const h = 27 + tier * 5;
  tower(43, 26, h, tier < 3);
  if (tier >= 3) { S.ell(56, G - h - 7, 8.5, 8, 'pearl'); S.cap(47, G - h - 2, 65, G - h - 2, 1.6, 1.6, T); S.rect(52, G - h - 12, 2, 2, '#ffffff'); }
  win(49, G - h + 9); win(60, G - h + 9);
  S.ell(56, G - 6, 6.5, 8, T); S.ell(56, G - 5, 4.6, 6.4, INK, { line: false }); S.rect(48, G - 1, 17, 4, R.sand[1]); S.rect(48, G - 1, 17, 1, R.sand[2]);
  if (hurtLevel) for (let k = 0; k < hurtLevel * 4; k++) { // cracks and slumped sand
    const half = [10, 26, 40, 40][tier]; let x = 56 - half + (k * 37) % (half * 2), y = G - 24 + (k * 11) % 12; for (let i = 0; i < 7; i++) { S.put(x, y, INK); y++; x += ((k + i) * 7 % 3) - 1; if (i % 3 === 0) S.put(x + 1, y, R.sand[0]); }
  }
  const c = S.canvas(); cache.set(key, c); return c;
}

/* The low wall in front of a castle, 124 x 15. It runs the width of the lane, so you can see where attackers stop and what they hit. */
function wall(side, hurtLevel) {
  const key = 'wall' + side + hurtLevel; if (cache.has(key)) return cache.get(key);
  const S = sheet(124, 16), T = TEAM[side];
  S.box(3, 4, 118, 9, 'sand'); for (let x = 9; x < 112; x += 7) S.box(x, 1, 4, 4, 'sand');
  for (let y = 7; y < 12; y += 3) for (let x = 12 + (y % 2) * 4; x < 110; x += 9) S.rect(x, y, 4, 1, R.sand[0]);
  for (const x of [1, 114]) { S.box(x, 1, 9, 13, 'sand'); S.box(x + 2, 4, 5, 6, T); }
  for (let k = 0; k < Math.min(3, hurtLevel) * 3; k++) { let x = 14 + (k * 41) % 94; for (let y = 5; y < 12; y++) { S.put(x, y, INK); x += ((k + y) * 7 % 3) - 1; } }
  const c = S.canvas(); cache.set(key, c); return c;
}

function bit(name) {
  if (cache.has(name)) return cache.get(name);
  const S = sheet(11, 11);
  if (name === 'shell0') { S.poly([[5.5, 9], [1, 4], [3, 1.4], [8, 1.4], [10, 4]], 'coral'); S.rect(5, 3, 1, 5, R.coral[3]); S.put(3, 4, R.coral[3]); S.put(7, 4, R.coral[3]); }
  if (name === 'shell1') { S.cap(3, 8, 8, 3, 2.4, 1, 'gold'); S.put(4, 6, R.gold[0]); S.put(6, 6, R.gold[0]); S.put(6, 4, R.gold[0]); }
  if (name === 'shell2') { S.ell(5.5, 5.5, 3.8, 3.4, 'pearl'); S.put(5, 5, R.pearl[0]); S.put(6, 6, R.pearl[0]); S.put(6, 4, R.pearl[0]); }
  if (name === 'pearl') { S.ell(5.5, 5.5, 4.2, 4.2, 'pearl'); S.rect(3, 3, 2, 2, '#ffffff'); }
  if (name === 'star' || name === 'nostar') { const pts = []; for (let i = 0; i < 10; i++) { const a = -Math.PI / 2 + i * Math.PI / 5, q = i % 2 ? 2.3 : 5; pts.push([5.5 + Math.cos(a) * q, 6 + Math.sin(a) * q]); } S.poly(pts, name === 'star' ? 'gold' : 'empty'); }
  if (name === 'heart') { S.poly([[5.5, 9], [1, 4.5], [2.5, 2], [5.5, 4], [8.5, 2], [10, 4.5]], 'coral'); }
  if (name === 'dollar') { S.ell(5.5, 5.5, 4.4, 4.2, 'shell'); for (const [x, y] of [[5, 2], [2, 4], [8, 4], [3, 8], [7, 8]]) S.rect(x, y, 1, 1, R.shell[0]); S.rect(5, 5, 1, 1, R.brown[1]); S.put(5, 3, R.shell[0]); S.put(3, 5, R.shell[0]); S.put(7, 5, R.shell[0]); }
  if (name === 'pebble') { S.ell(5.5, 5.5, 3.2, 2.8, 'rock'); }
  if (name === 'drop') { S.ell(5.5, 5.5, 2, 2, 'water'); }
  const c = S.canvas(); cache.set(name, c); return c;
}

/* Banded gold logo from hand-set 5x7 letters. */
const GLYPH = { W: '1000110001100011010110101110111000 1'.replace(' ', ''), R: '11110100011000111110101001001010001', A: '01110100011000111111100011000110001', C: '01111100001000010000100001000001111',
  K: '10001100101010011000101001001010001', L: '10000100001000010000100001000011111', I: '11111001000010000100001000010011111', N: '10001110011010110011100011000110001', E: '11111100001000011110100001000011111',
  G: '01111100001000010011100011000101111', O: '01110100011000110001100011000101110', F: '11111100001000011110100001000010000', B: '11110100011000111110100011000111110' };
function logo(word, k) {
  const n = word.length, S = sheet(n * 6 * k + 6, 7 * k + 8), on = (ci, x, y) => word[ci] !== ' ' && GLYPH[word[ci]][y * 5 + x] === '1';
  const each = fn => { for (let c = 0; c < n; c++) for (let y = 0; y < 7; y++) for (let x = 0; x < 5; x++) if (on(c, x, y)) fn(2 + (c * 6 + x) * k, 2 + y * k + (c % 2), y); };
  each((x, y) => S.rect(x - 1, y - 1, k + 2, k + 5, INK));
  each((x, y) => S.rect(x, y + k, k, 2, R.coral[0]));
  each((x, y, r) => { S.rect(x, y, k, k, r < 2 ? '#fffbe6' : r < 5 ? '#ffe27a' : '#ffb02e'); if (r === 2 || r === 5) for (let i = 0; i < k; i++) if ((x + i) % 2) S.put(x + i, y, r === 2 ? '#fffbe6' : '#ffe27a'); });
  return S.canvas();
}
/* The captains: a creature with a hat of its own. */
const HATS = {
  pip(S) { S.poly([[9, 7], [18, 7], [17, 2], [10, 2]], 'shell'); S.rect(9, 5, 9, 2, R.teal[1]); S.cap(7, 8, 20, 8, 0.8, 0.8, 'shell'); },
  bea(S) { S.poly([[4, 9], [14, 9], [12.5, 2], [5.5, 2]], 'gold'); S.cap(3, 9.5, 15, 9.5, 0.9, 0.9, 'gold'); S.rect(5, 6, 8, 2, R.coral[1]); },
  shelly(S) { S.ell(37, 13, 4.4, 3, 'pearl'); S.ell(39, 10.5, 2, 1.6, 'coral'); S.ell(34, 11, 1.8, 1.6, 'gold'); S.cap(31, 15.5, 43, 15.5, 0.8, 0.8, 'pearl'); },
  mo(S) { S.poly([[14, 9], [25, 9], [23, 3], [16, 3]], 'weed'); S.rect(15, 6, 9, 2, R.gold[1]); S.cap(12, 9.5, 27, 9.5, 0.9, 0.9, 'weed'); },
  gus(S) { S.poly([[13, 9], [13, 2], [17, 6], [20.5, 0.5], [24, 6], [28, 2], [28, 9]], 'gold'); S.rect(20, 5, 2, 2, R.coral[1]); }
};
const FACES = { pip: 'nipper', bea: 'squirt', shelly: 'turtle', mo: 'hermit', gus: 'oldclaw' };
function captain(id, f) {
  const key = 'captain ' + id + (f || 0); if (cache.has(key)) return cache.get(key); const face = FACES[id], [w, h] = SIZE[face], up = 7, body = sprite(face, 0, f || 0), S = sheet(w, h + up), c = document.createElement('canvas'); c.width = w; c.height = h + up;
  HATS[id](S); const g = c.getContext('2d'); g.drawImage(body, 0, up); g.drawImage(S.canvas(), 0, f % 2 ? 1 : 0); cache.set(key, c); return c;
}
/* Things left on the sand at the edges of a beach. */
function prop(name) {
  const key = 'prop ' + name; if (cache.has(key)) return cache.get(key); const [w, h] = { pail: [20, 22], spade: [12, 24], ball: [18, 18], towel: [22, 34], lamp: [15, 34], rock: [26, 20], bottle: [32, 17] }[name], S = sheet(w, h);
  if (name === 'pail') { S.poly([[3, 8], [17, 8], [15, 21], [5, 21]], 'coral'); S.ell(10, 8, 7, 2.4, 'sand'); S.rect(5, 13, 10, 2, R.coral[3]); for (let i = 0; i < 9; i++) S.put(4 + i * 1.5, 6 - Math.round(Math.sin(i / 8 * 3.14) * 5), INK); }
  if (name === 'spade') { S.cap(6, 3, 6, 13, 1.2, 1.2, 'wood'); S.cap(3.5, 2.5, 8.5, 2.5, 1.4, 1.4, 'gold'); S.poly([[2.5, 12], [9.5, 12], [9.5, 19], [6, 23], [2.5, 19]], 'teal'); }
  if (name === 'ball') { S.ell(9, 9, 7.4, 7.4, 'shell'); for (let y = 2; y < 16; y++) for (let x = 2; x < 16; x++) { const a = x - 8.5, b = y - 8.5; if (a * a + b * b < 46 && Math.floor((Math.atan2(b, a) + 3.3) / 1.05) % 2) S.put(x, y, R.coral[a + b < -3 ? 2 : a + b > 6 ? 0 : 1]); } S.rect(8, 8, 2, 2, '#ffffff'); }
  if (name === 'towel') { S.box(2, 2, 17, 29, 'shell'); for (let y = 5; y < 29; y += 6) S.rect(2, y, 17, 3, R.teal[1]); }
  if (name === 'lamp') { S.cap(7.5, 14, 7.5, 32, 1.3, 1.3, 'wood'); S.box(4, 5, 7, 9, 'gold'); S.rect(6, 7, 3, 5, '#ffffff'); S.poly([[2.5, 5.5], [7.5, 1.5], [12.5, 5.5]], 'plum'); }
  if (name === 'bottle') { S.cap(8, 9, 19, 9, 6.4, 6.4, 'water'); S.cap(23, 9, 26, 9, 2.6, 2.4, 'water'); S.box(27, 7, 3, 5, 'wood'); S.rect(7, 8, 10, 6, R.sand[1]); S.rect(7, 5, 3, 4, R.sand[2]); S.rect(14, 5, 3, 4, R.sand[2]); S.rect(11, 6, 2, 3, R.sand[2]); S.rect(11, 11, 2, 3, INK); S.rect(6, 4, 9, 1, '#ffffff'); S.rect(4, 6, 1, 4, '#ffffff'); }
  if (name === 'rock') { S.ell(10, 13, 8.5, 6, 'rock'); S.ell(19, 15, 5, 4, 'rock'); S.ell(7, 10, 2, 1, 'weed', { line: false }); S.rect(12, 16, 4, 1, R.weed[1]); }
  const c = S.canvas(); cache.set(key, c); return c;
}
/* The giant beach ball, in eight turns of a roll. r is its radius on the beach. */
function roller(r, turn) {
  r = Math.round(r); const key = 'roller ' + r + turn; if (cache.has(key)) return cache.get(key); const n = r * 2 + 4, S = sheet(n, n), m = n / 2; S.ell(m, m, r, r, 'shell');
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) { const a = x + 0.5 - m, b = y + 0.5 - m, q = Math.hypot(a, b); if (q > r - 0.7) continue; const w = Math.floor((Math.atan2(b, a) + 6.283 + turn * Math.PI / 12) / (Math.PI / 3)) % 3; if (w && q > r * 0.2) S.put(x, y, R[w > 1 ? 'coral' : 'teal'][a + b < -r * 0.5 ? 3 : a + b > r * 0.7 ? 1 : 2]); }
  const c = S.canvas(); cache.set(key, c); return c;
}
/* Solid eight-tooth gear, a real gear and not a sun. */
function icon(name, size) {
  const S = sheet(15, 15);
  if (name === 'wave') { for (let i = 0; i < 2; i++) for (let x = 1; x < 14; x++) { const y = 5 + i * 5 + Math.round(Math.sin(x * 0.95) * 1.4); S.rect(x, y, 1, 3, R.water[i ? 0 : 1]); S.put(x, y, '#ffffff'); } }
  if (name === 'crown') { S.poly([[2, 12], [2, 4], [5.5, 7.5], [7.5, 2.5], [9.5, 7.5], [13, 4], [13, 12]], 'gold'); }
  if (name === 'pause') { S.rect(4, 3, 3, 9, INK); S.rect(9, 3, 3, 9, INK); }
  if (name === 'pockets') { S.ell(7.5, 9, 5, 4.6, 'brown'); S.cap(5, 4, 10, 4, 1.3, 1.3, 'gold'); S.rect(7, 7, 2, 4, R.gold[2]); }
  if (name === 'cork') { S.cap(2.5, 5, 12.5, 5, 1.8, 1.8, 'wood'); S.cap(2.5, 10, 12.5, 10, 1.8, 1.8, 'wood'); S.rect(6, 2, 2, 11, R.shell[2]); }
  if (name === 'boots') { S.cap(5, 3, 5, 10, 2, 2, 'weed'); S.cap(5, 11, 10.5, 11, 1.9, 1.7, 'weed'); }
  if (name === 'nose') { S.poly([[7.5, 13], [1.5, 6], [4, 2], [11, 2], [13.5, 6]], 'coral'); S.rect(7, 4, 1, 7, R.coral[3]); S.put(4, 5, R.coral[3]); S.put(10, 5, R.coral[3]); }
  if (name === 'spout') { S.cap(3, 11, 8, 6, 2.4, 1.8, 'gold'); for (const [x, y] of [[11, 3], [13, 5], [10, 1]]) S.rect(x, y, 2, 2, R.water[1]); }
  if (name === 'drum') { S.tube(3, 5, 9, 7, 'coral'); S.ell(7.5, 5, 4.8, 2, 'shell'); S.rect(4, 9, 1, 2, R.gold[2]); S.rect(7, 9, 1, 2, R.gold[2]); S.rect(10, 9, 1, 2, R.gold[2]); }
  if (name === 'mend') { S.poly([[3, 5], [12, 5], [10.5, 13], [4.5, 13]], 'teal'); S.ell(7.5, 5, 4.5, 1.6, 'sand'); S.cap(4, 3.5, 7.5, 1.6, 0.4, 0.4, INK, { line: false }); S.cap(7.5, 1.6, 11, 3.5, 0.4, 0.4, INK, { line: false }); }
  if (name === 'ball') { S.ell(7.5, 7.5, 5.6, 5.6, 'shell'); for (let y = 2; y < 13; y++) for (let x = 2; x < 13; x++) { const a = x - 7, b = y - 7; if (a * a + b * b < 27 && Math.floor((Math.atan2(b, a) + 3.3) / 1.05) % 2) S.put(x, y, R.coral[a + b < -3 ? 2 : 1]); } }
  if (name === 'whistle') { S.cap(2.5, 5, 8, 5, 1.8, 1.8, 'gold'); S.ell(9.5, 8.6, 4.2, 4.2, 'gold'); S.rect(8, 7, 3, 3, INK); S.rect(5, 4, 2, 2, INK); S.cap(13, 3, 13.5, 1.5, 0.4, 0.4, 'coral', { line: false }); }
  if (name === 'snack') { S.poly([[3.5, 7], [11.5, 7], [7.5, 14]], 'wood'); S.ell(7.5, 5.4, 4.4, 3.8, 'coral'); S.rect(5, 3, 2, 1, '#ffffff'); S.rect(9, 5, 1, 2, R.gold[2]); S.rect(6, 6, 2, 1, R.teal[2]); }
  if (name === 'moon') { S.ell(7, 7.5, 5.6, 5.6, 'gold'); for (let y = 0; y < 15; y++) for (let x = 0; x < 15; x++) { const a = x + 0.5 - 10.5, b = y + 0.5 - 6; if (a * a + b * b < 17) S.clear(x, y); } }
  if (name === 'castle') { S.box(3, 6, 9, 7, 'sand'); S.box(2, 3, 3, 4, 'sand'); S.box(6, 3, 3, 4, 'sand'); S.box(10, 3, 3, 4, 'sand'); S.rect(6, 9, 3, 4, INK); }
  return S.canvas();
}

root.Art = { INK, R, TEAM, SIZE, BAYER, sheet, sprite, rim, castle, wall, bit, prop, roller, captain, logo, icon, u32, hex };
})(window);

;
/* Age of Crab sound: everything is synthesized. An original lilting 6/8 beach tune on
   marimba and bass that adds parts as the match grows and turns minor under a king tide. */
(function (root) {
'use strict';
let ac = null, master, music, fx, noise, surf, next = 0, beat = 0, timer = 0, on = true, mood = { level: 0, king: false, play: false };
const f = n => 440 * Math.pow(2, (n - 69) / 12);
// chord roots with their tones, two bars each half
const DAY = [[50, 62, 66, 69], [47, 59, 62, 66], [43, 59, 62, 67], [45, 61, 64, 69], [50, 62, 66, 69], [52, 59, 64, 67], [43, 59, 62, 67], [45, 57, 61, 64]];
const KING = [[47, 59, 62, 66], [43, 59, 62, 67], [40, 59, 64, 67], [42, 58, 61, 66]];
const TUNE = [ // eighth notes, 0 = rest; twelve per chord
  78, 0, 76, 74, 0, 69, 71, 0, 74, 0, 0, 0,  66, 0, 69, 71, 0, 74, 73, 0, 71, 0, 0, 0,
  71, 0, 74, 79, 0, 78, 76, 0, 74, 0, 71, 0,  73, 0, 0, 76, 0, 73, 69, 0, 0, 0, 0, 0,
  78, 0, 81, 78, 0, 74, 76, 0, 74, 0, 69, 0,  67, 0, 71, 76, 0, 71, 74, 0, 0, 71, 0, 0,
  74, 0, 71, 67, 0, 71, 74, 0, 76, 0, 78, 0,  76, 0, 73, 69, 0, 73, 74, 0, 0, 0, 0, 0];

function boot() {
  if (ac) { ac.resume(); return; }
  const C = window.AudioContext || window.webkitAudioContext; if (!C) return;
  ac = new C(); master = ac.createGain(); master.gain.value = on ? 0.8 : 0; master.connect(ac.destination);
  music = ac.createGain(); music.gain.value = 0.5; music.connect(master);
  fx = ac.createGain(); fx.gain.value = 0.7; fx.connect(master);
  noise = ac.createBuffer(1, ac.sampleRate * 2, ac.sampleRate); const d = noise.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  const src = ac.createBufferSource(); src.buffer = noise; src.loop = true; const lp = ac.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 500;
  const g = ac.createGain(); g.gain.value = 0.02; src.connect(lp); lp.connect(g); g.connect(master); src.start(); surf = { lp, g };
  next = ac.currentTime + 0.1; timer = setInterval(schedule, 60);
}
function tone(t, freq, len, vol, type, out, slide) {
  const o = ac.createOscillator(), g = ac.createGain(); o.type = type || 'sine'; o.frequency.setValueAtTime(freq, t); if (slide) o.frequency.exponentialRampToValueAtTime(slide, t + len);
  g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol, t + 0.006); g.gain.exponentialRampToValueAtTime(0.0001, t + len);
  o.connect(g); g.connect(out); o.start(t); o.stop(t + len + 0.02);
}
function hiss(t, len, vol, freq, q, out, type) {
  const s = ac.createBufferSource(), b = ac.createBiquadFilter(), g = ac.createGain(); s.buffer = noise; b.type = type || 'bandpass'; b.frequency.value = freq; b.Q.value = q || 1;
  g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.0001, t + len); s.connect(b); b.connect(g); g.connect(out); s.start(t, Math.random()); s.stop(t + len);
}
const marimba = (t, n, v) => { tone(t, f(n), 0.42, v, 'sine', music); tone(t, f(n) * 3.93, 0.07, v * 0.35, 'sine', music); };
function schedule() {
  if (!ac || ac.state !== 'running') return;
  if (next < ac.currentTime - 0.3) next = ac.currentTime + 0.05;
  while (next < ac.currentTime + 0.18) {
    const step = 60 / (mood.king ? 128 : 104) / 2 * 0.98, set = mood.king ? KING : DAY, ch = set[Math.floor(beat / 12) % set.length], p = beat % 12, six = p % 6;
    if (six === 0) tone(next, f(ch[0]), 0.5, 0.3, 'triangle', music); if (six === 3 && mood.level > 0) tone(next, f(ch[0] + (p > 6 ? 7 : 12)), 0.25, 0.18, 'triangle', music);
    const arp = [1, 2, 3, 2, 3, 2][six]; if (mood.play || six % 3 === 0) marimba(next, ch[arp], six % 3 ? 0.07 : 0.12);
    if (!mood.king) { const m = TUNE[beat % TUNE.length], pass = Math.floor(beat / TUNE.length) % 2; if (m && (pass === 0 || mood.level > 1)) { marimba(next, m, 0.17); if (mood.level > 2) tone(next, f(m - 12), 0.3, 0.05, 'triangle', music); } }
    else if (six % 2 === 0) marimba(next, ch[1 + (beat / 2 | 0) % 3] + 12, 0.13);
    if (mood.play) { hiss(next, 0.05, six % 3 ? 0.03 : 0.07, 6500, 1, music); if (mood.level > 1 || mood.king) { if (six === 0) tone(next, 130, 0.16, 0.4, 'sine', music, 55); if (six === 3) hiss(next, 0.09, 0.12, 1800, 0.8, music); } }
    next += step; beat++;
  }
}
const last = {};
const SFX = {
  tap: t => tone(t, 620, 0.06, 0.18, 'triangle', fx, 880),
  no: t => tone(t, 190, 0.12, 0.16, 'square', fx, 150),
  send: t => { hiss(t, 0.09, 0.2, 1200, 1, fx); tone(t, 300, 0.1, 0.2, 'triangle', fx, 520); },
  wood: t => { for (let i = 0; i < 3; i++) { tone(t + i * 0.08, 210 - i * 20, 0.09, 0.32, 'triangle', fx, 120); hiss(t + i * 0.08, 0.05, 0.2, 900, 2, fx); } },
  hit: t => { hiss(t, 0.05, 0.13, 1600 + Math.random() * 900, 2, fx); tone(t, 240, 0.05, 0.1, 'triangle', fx, 130); },
  drop: t => tone(t, 900, 0.07, 0.07, 'sine', fx, 380),
  boom: t => { hiss(t, 0.22, 0.3, 420, 0.7, fx, 'lowpass'); tone(t, 150, 0.2, 0.35, 'sine', fx, 50); },
  wall: t => { hiss(t, 0.16, 0.22, 700, 0.6, fx, 'lowpass'); },
  die: t => tone(t, 520, 0.16, 0.13, 'triangle', fx, 160),
  pick: t => { tone(t, 1320, 0.07, 0.1, 'sine', fx); tone(t + 0.05, 1760, 0.12, 0.1, 'sine', fx); },
  swept: t => { hiss(t, 0.35, 0.2, 800, 0.7, fx); tone(t, 700, 0.3, 0.07, 'sine', fx, 260); },
  tell: t => { for (let i = 0; i < 2; i++) tone(t + i * 0.2, 196, 0.18, 0.28, 'sawtooth', fx, 233); },
  gust: t => { hiss(t, 1.3, 0.35, 900, 0.6, fx); },
  mud: t => { hiss(t, 0.5, 0.4, 260, 0.7, fx, 'lowpass'); tone(t, 110, 0.4, 0.3, 'sine', fx, 45); },
  throw: t => { hiss(t, 0.16, 0.12, 900, 1, fx); tone(t, 260, 0.3, 0.14, 'triangle', fx, 620); },
  soak: t => { hiss(t, 0.4, 0.4, 1100, 0.6, fx); hiss(t, 0.12, 0.3, 380, 0.7, fx, 'lowpass'); tone(t, 420, 0.18, 0.14, 'sine', fx, 120); },
  whistle: t => { for (const [a, d] of [[0, 0.1], [0.14, 0.34]]) { tone(t + a, 2100, d, 0.16, 'square', fx, 2250); tone(t + a, 2240, d, 0.1, 'sine', fx, 2100); hiss(t + a, d, 0.07, 5000, 2, fx); } },
  roll: t => { tone(t, 120, 0.9, 0.3, 'sine', fx, 210); for (let i = 0; i < 6; i++) hiss(t + i * 0.13, 0.08, 0.16, 500, 1, fx, 'lowpass'); },
  treat: t => [81, 78, 81, 85].forEach((n, i) => tone(t + i * 0.09, f(n), 0.16, 0.13, 'sine', fx)),
  zap: t => { hiss(t, 0.12, 0.3, 3800, 1, fx); tone(t, 1400, 0.12, 0.12, 'sawtooth', fx, 180); },
  gull: t => { for (let i = 0; i < 3; i++) tone(t + i * 0.17, 1500 - i * 90, 0.14, 0.1, 'sawtooth', fx, 950); },
  snatch: t => { hiss(t, 0.18, 0.25, 2200, 1, fx); tone(t, 900, 0.25, 0.12, 'triangle', fx, 1700); },
  heal: t => tone(t, 988, 0.16, 0.05, 'sine', fx, 1319),
  crack: t => { hiss(t, 0.08, 0.3, 2600, 2, fx); tone(t, 700, 0.08, 0.2, 'square', fx, 300); },
  rise: t => { tone(t, 220, 0.7, 0.22, 'triangle', fx, 330); tone(t, 330, 0.7, 0.14, 'triangle', fx, 494); },
  king: t => { for (let i = 0; i < 3; i++) tone(t + i * 0.28, 147, 0.26, 0.3, 'sawtooth', fx, 139); },
  grow: t => [62, 66, 69, 74].forEach((n, i) => tone(t + i * 0.08, f(n), 0.3, 0.2, 'triangle', fx)),
  win: t => [62, 66, 69, 74, 78, 81].forEach((n, i) => { tone(t + i * 0.12, f(n), 0.5, 0.2, 'triangle', fx); tone(t + i * 0.12, f(n + 12), 0.3, 0.07, 'sine', fx); }),
  lose: t => [69, 66, 62, 59].forEach((n, i) => tone(t + i * 0.22, f(n), 0.5, 0.2, 'triangle', fx))
};
root.Sound = {
  boot, get on() { return on; },
  toggle(v) { on = v === undefined ? !on : v; if (master) master.gain.setTargetAtTime(on ? 0.8 : 0, ac.currentTime, 0.03); return on; },
  mood(m) { Object.assign(mood, m); },
  surf(level) { if (surf) { const k = Math.max(0, level + 10) / 128; surf.g.gain.setTargetAtTime(0.018 + k * 0.17, ac.currentTime, 0.2); surf.lp.frequency.setTargetAtTime(450 + k * 1500, ac.currentTime, 0.2); } },
  hush(quiet) { if (ac) quiet ? ac.suspend() : ac.resume(); },
  play(name) { if (!ac || !on || ac.state !== 'running') return; const t = ac.currentTime; if (last[name] && t - last[name] < 0.055) return; last[name] = t; SFX[name](t + 0.005); }
};
})(window);

;
/* Draws the beach at one art pixel per canvas pixel; CSS scales it by a whole number of screen pixels. */
(function (root) {
'use strict';
const { MID, LANE, UNITS, TIDE, SHELTER, frontY, home, isKing, flooded, sheltered, GULL, BOSS, BUCKET } = Sim;
const { INK, R, BAYER, u32 } = Art;
const TOP = -16, BOTTOM = 288;           // slice of the world that is always on screen
let plain = false, cv, art, soft = 0, g, W = 0, H = 0, ox = 0, oy = 0, img, px, field, sandA, sandB, glint, wetTo = -10, parts = [], shake = 0, clock = 0, fogY = 200;
/* Two sets of colours: daylight and moonlight. C is the one in use. */
const tones = (water, s, d) => ({ foam: u32(water[0]), w1: u32(water[1]), w2: u32(water[2]), w3: u32(water[3]), w4: u32(water[4]), s: s.map(u32), d: d.map(u32), weed: u32('#4f8f4a'), weedD: u32('#2f5b3a') });
const DAY = tones(['#ffffff', '#bde8f6', '#94dcf6', '#5cc2ea', '#46a9d6'], ['#e2c283', '#ecd096', '#f4deaa', '#fbecc4'], ['#b98f5c', '#c79f69', '#d3ae78', '#dcba88']);
const NIGHT = tones(['#eaf2ff', '#9cc0ea', '#5c8acb', '#36609f', '#28497f'], ['#8580a3', '#938fb1', '#a29ebf', '#b6b3cf'], ['#5a567c', '#666289', '#736f97', '#807ca4']);
let C = DAY;
const DIGITS = { 0: '111101101101111', 1: '010110010010111', 2: '111001111100111', 3: '111001111001111', 4: '101101111001001', 5: '111100111001111', 6: '111100111101111', 7: '111001001010010', 8: '111101111101111', 9: '111101111001111', '+': '000010111010000' };

const hash = (x, y) => { let h = Math.imul(x, 374761393) + Math.imul(y, 668265263); h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };
function smooth(x, y, k) { const X = Math.floor(x / k), Y = Math.floor(y / k), a = x / k - X, b = y / k - Y, u = a * a * (3 - 2 * a), v = b * b * (3 - 2 * b);
  return (hash(X, Y) * (1 - u) + hash(X + 1, Y) * u) * (1 - v) + (hash(X, Y + 1) * (1 - u) + hash(X + 1, Y + 1) * u) * v; }

function layout(canvas, box) {
  cv = canvas; const dpr = window.devicePixelRatio || 1, bw = box.clientWidth, bh = box.clientHeight; if (!bw || !bh) return;
  // Whole-number pixels when they fill the space. Otherwise draw one size up and let the browser shrink it a little, so the beach never ends up tiny.
  const fit = Math.max(1, Math.min(bw * dpr / 164, bh * dpr / (BOTTOM - TOP))), whole = Math.floor(fit); soft = fit / whole > 1.12 ? whole + 1 : 0; const S = soft ? fit : whole;
  W = Math.ceil(bw * dpr / S); H = Math.ceil(bh * dpr / S);
  art = soft ? document.createElement('canvas') : cv; cv.width = W * (soft || 1); cv.height = H * (soft || 1); art.width = W; art.height = H; cv.style.imageRendering = soft ? 'auto' : ''; cv.style.width = W * S / dpr + 'px'; cv.style.height = H * S / dpr + 'px';
  g = art.getContext('2d'); g.imageSmoothingEnabled = false;
  ox = Math.round(W / 2 - LANE.cx); oy = Math.round(-TOP + (H - (BOTTOM - TOP)) * 0.8);
  img = g.createImageData(W, H); px = new Uint32Array(img.data.buffer);
  field = new Float32Array(W * H); sandA = new Uint32Array(W * H); sandB = new Uint32Array(W * H); glint = new Uint8Array(W * H);
  paint();
}
/* Works out every grain of sand once, in the colours of the moment. */
function paint() {
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const wx = x - ox, wy = y - oy, i = y * W + x, n = smooth(wx + 900, wy + 900, 22), m = smooth(wx + 300, wy + 700, 7);
    field[i] = Math.abs(wy - MID) - Math.max(0, Math.abs(wx - LANE.cx) - 60) * 1.15 + (n - 0.5) * 12 + (m - 0.5) * 4;
    const v = n * 1.7 + m * 0.9 + (BAYER[(y & 3) * 4 + (x & 3)] / 15 - 0.5) * 0.9, k = v < 0.75 ? 0 : v < 1.5 ? 1 : v < 2.3 ? 2 : 3, s = hash(wx, wy);
    sandA[i] = s < 0.012 ? C.s[0] : s > 0.993 ? C.s[3] : C.s[k]; sandB[i] = s < 0.012 ? C.d[0] : C.d[k];
    glint[i] = Math.floor(hash(Math.floor(wx / 4) + 50, wy * 3) * 255);
  }
}

function water(s, dt) {
  const lv = s.tide.level; wetTo = lv > wetTo ? lv : Math.max(-10, wetTo - dt * 2.2);
  const lee = s.units.filter(u => u.type === 'breakwater').map(b => { const a = b.y - home(b.side) * 4, z = b.y + home(b.side) * SHELTER; return [Math.min(a, z), Math.max(a, z)]; });
  const calm = s.units.filter(u => u.type === 'turtle');
  const tick = Math.floor(clock * 14), mark = s.tide.mark, wob = Math.floor(clock * 3);
  for (let y = 0; y < H; y++) {
    const wy = y - oy; let dry = 0;
    for (const l of lee) if (wy > l[0] && wy < l[1]) dry = Math.max(dry, 4 + Math.min(54, 60 * Math.sin(Math.PI * Math.min(1, 0.22 + (wy - l[0]) / (l[1] - l[0]) * 0.56))));
    for (let x = 0; x < W; x++) {
      const i = y * W + x; let q = lv - field[i];
      if (dry) { const e = Math.abs(x - ox - LANE.cx) + (glint[i] & 3) - dry; if (e < q && e < 13) q = e; }
      if (q > 0) for (const c of calm) { const dx = x - ox - c.x, dy = (wy - c.y) * 1.25, e = Math.sqrt(dx * dx + dy * dy) - UNITS.turtle.shelter + (glint[i] & 3); if (e < q && e < 13) q = e; }
      if (q <= 0) { const wet = field[i] < wetTo; px[i] = mark && Math.abs(field[i] - mark) < 1.6 && glint[i] > 120 ? (glint[i] & 1 ? C.weed : C.weedD) : wet ? sandB[i] : sandA[i]; continue; }
      const b = BAYER[(y & 3) * 4 + (x & 3)] / 4;
      px[i] = q < 1.6 ? C.foam : q < 3.5 + b ? C.w1 : q > 6 && q < 7.2 && ((x + wob) & 7) < 4 ? C.foam : q < 13 + b * 2 ? C.w2 : ((glint[i] + tick) & 255) < (C === NIGHT && Math.abs(x - ox - LANE.cx) < 26 ? 34 : 5) ? C.w1 : q < 42 + b * 5 ? C.w3 : C.w4;
    }
  }
  g.putImageData(img, 0, 0);
}
const X = x => Math.round(x + ox), Y = y => Math.round(y + oy);
function ring(x, y, rx, ry, c) { g.fillStyle = c; for (let j = -ry; j <= ry; j++) { const w = Math.round(rx * Math.sqrt(1 - (j / (ry + 0.5)) ** 2)); g.fillRect(x - w, y + j, w * 2, 1); } }
function bar(x, y, w, k, side) { g.fillStyle = INK; g.fillRect(x - (w >> 1) - 1, y - 1, w + 2, 4); g.fillStyle = '#6b5a6e'; g.fillRect(x - (w >> 1), y, w, 2); g.fillStyle = R[Art.TEAM[side]][2]; g.fillRect(x - (w >> 1), y, Math.max(1, Math.round(w * k)), 2); }
function num(str, x, y, c) { x -= str.length * 2; for (const pass of [INK, c]) { g.fillStyle = pass; [...str].forEach((ch, n) => { for (let i = 0; i < 15; i++) if (DIGITS[ch][i] === '1') { const a = x + n * 4 + i % 3, b = y + (i / 3 | 0); if (pass === INK) g.fillRect(a - 1, b - 1, 3, 3); else g.fillRect(a, b, 1, 1); } }); } }

function forecast(s) {
  const t = s.tide; if (t.phase !== 'low' && t.phase !== 'rise') return;
  const king = isKing(s), near = t.phase === 'rise' || t.left < Math.min(TIDE.warn, s.rules.low * 0.6); const reach = Math.min(t.reach, 100), run = near ? Math.floor(clock * 12) : 0;
  g.globalAlpha = near ? (Math.sin(clock * 9) > -0.4 ? 1 : 0.55) : 0.4;
  for (const d of [-1, 1]) { const y = Y(MID + d * reach);
    for (let x = -4; x < W; x += 8) { const a = x + run % 8; if (near) { g.fillStyle = INK; g.fillRect(a - 1, y - 1, 6, 3); } g.fillStyle = king ? '#ee5f55' : near ? '#ffffff' : '#8a6a48'; g.fillRect(a, y, 4, 1); }
    if (near) for (const cx of [14, W - 15]) for (let k = 0; k < 2; k++) for (let i = -3; i <= 3; i++) { const yy = t.rip ? y - d * 12 + t.rip * (k * 4 - Math.abs(i) + Math.floor(clock * 6) % 3) : y - d * (6 + k * 4 + Math.abs(i) - Math.floor(clock * 6) % 3); g.fillStyle = INK; g.fillRect(cx + i, yy, 1, 3); g.fillStyle = king ? '#ee5f55' : '#ffffff'; g.fillRect(cx + i, yy, 1, 2); }
  }
  g.globalAlpha = 1;
}

function castle(s, side) {
  const p = s.sides[side], k = p.hp / p.max, hurt = k <= 0 ? 4 : k < 0.3 ? 3 : k < 0.6 ? 1 : 0, c = Art.castle(side, p.tier, hurt), jig = p.jig > 0 ? Math.round(Math.sin(clock * 60)) : 0;
  const base = side ? frontY(1) + 2 : frontY(0) + 52;
  const sink = s.over && s.over.winner !== side ? Math.min(44, Math.round((s.over.age || 0) * 26)) : 0;
  const low = Math.min(16, sink); if (low < 16) g.drawImage(Art.wall(side, hurt), 0, 0, 124, 16 - low, X(LANE.cx) - 62 + jig, Y(frontY(side)) - (side ? 14 : 5) + low, 124, 16 - low); // where attackers stop
  g.drawImage(c, 0, 0, 112, 62 - sink, X(LANE.cx) - 56 + jig, Y(base) - 60 + sink, 112, 62 - sink);
}

const RIM = ['#ff8a78', '#4fd6cf'];
function unit(s, u) {
  if (Sim.hidden(u) && u.hurt <= 0) { const w = Art.SIZE[u.type][0]; g.drawImage(Art.sprite(u.type, u.side, Math.floor(u.age * 4) % 4, u.face < 0), X(u.x) - (w >> 1), Y(u.y) - Art.SIZE[u.type][1] + 2); return; } // no outline, so it passes for seaweed
  const d = UNITS[u.type], big = u.big || 1, [w, h] = Art.SIZE[u.type].map(v => Math.ceil(v * big)), wet = flooded(s, u.y) && !sheltered(s, u);
  if (u.type === 'breakwater') { const f = Math.floor(clock * 20) % 2 && u.hurt > 0; g.drawImage(Art.sprite(u.type, u.side, 0, false, f), X(u.x) - (w >> 1), Y(u.y) - 16); bar(X(u.x), Y(u.y) + 9, 24, u.hp / u.max, u.side); return; }
  const pace = u.st === 'swim' ? 12 : 4 + d.speed / 6;
  const f = u.st === 'fight' ? (u.act > 0 ? 5 : u.cd < 0.18 ? 4 : 0) : u.st === 'wait' ? Math.floor(u.age * 2) % 2 : Math.floor(u.age * pace) % 4;
  let x = X(u.x), y = Y(u.y); const sp = Art.sprite(u.type, u.side, f, u.face < 0, false, big), rim = Art.rim(u.type, u.side, f, u.face < 0, big, u.hurt > 0.06 ? '#ffffff' : u.fate ? '#ffd23e' : RIM[u.side]);
  if (u.st === 'swept') { x += Math.round(Math.sin(u.age * 9 + u.id) * 2); y += Math.round(Math.sin(u.age * 6 + u.id)); }
  if (!wet) { ring(x, y, Math.round(w * 0.36), 2, u.side ? '#1c6476' : '#8f2a40'); }
  if (wet) {
    const cut = u.st === 'swept' ? 6 : 4; g.drawImage(rim, 0, 0, w + 2, h - cut + 1, x - (w >> 1) - 1, y - h + cut + 1, w + 2, h - cut + 1); g.drawImage(sp, 0, 0, w, h - cut, x - (w >> 1), y - h + cut + 2, w, h - cut);
    g.fillStyle = '#ffffff'; const k = Math.round(w * 0.36); for (let i = -k; i < k; i++) if ((i + Math.floor(clock * 8)) % 4) g.fillRect(x + i, y + 1 + (i % 2 ? 0 : 1), 1, 1);
  } else {
    // new arrivals spring up out of the sand, and a bite carries its owner forward
    const k = u.age / 0.32, sy = plain || k >= 1 ? 1 : k < 0.5 ? 0.55 + k * 1.2 : 1.15 - (k - 0.5) * 0.3, W2 = Math.round(w * (2 - sy)), H2 = Math.round(h * sy);
    if (u.act > 0 && u.st === 'fight') y -= home(u.side) * Math.round(Math.sin(u.act / 0.28 * Math.PI) * (d.range > 20 ? -1 : 3));
    if (sy === 1) { g.drawImage(rim, x - (w >> 1) - 1, y - h + 1); g.drawImage(sp, x - (w >> 1), y - h + 2); } else { g.drawImage(rim, x - (W2 >> 1) - 1, y - H2 + 1, W2 + 2, H2 + 2); g.drawImage(sp, x - (W2 >> 1), y - H2 + 2, W2, H2); }
  }
  if (u.fate) g.drawImage(Art.bit('star'), x - 5, y - h - 13 + Math.round(Math.sin(clock * 4) * 1.4)); // the chosen one
  if (u.pep > 0) for (let i = 0; i < 4; i++) { const a = x - (w >> 1) + Math.round(hash(i, u.id) * w), b = y + 3 + (Math.floor(clock * 20 + i * 5) % 9); g.fillStyle = INK; g.fillRect(a - 1, b, 3, 5); g.fillStyle = '#ffe27a'; g.fillRect(a, b, 1, 4); } // hurrying
  if (u.froze > 0) { g.globalAlpha = 0.55; g.fillStyle = '#bde8f6'; g.fillRect(x - (w >> 1), y - h + 3, w, h); g.globalAlpha = 1; g.fillStyle = '#ffffff'; g.fillRect(x - (w >> 1), y - h + 3, w, 1); g.fillRect(x - (w >> 1), y - h + 3, 1, h); g.fillRect(x - (w >> 1) + 3, y - h + 6, 1, 5); g.fillStyle = INK; g.fillRect(x - (w >> 1) - 1, y - h + 2, w + 2, 1); g.fillRect(x - (w >> 1) - 1, y + 3, w + 2, 1); g.fillRect(x - (w >> 1) - 1, y - h + 3, 1, h); g.fillRect(x + w - (w >> 1), y - h + 3, 1, h); }
  if (u.chill > 0) { g.fillStyle = '#ffffff'; for (let i = 0; i < 4; i++) g.fillRect(x - 7 + i * 4 + (u.id + i) % 2, y - 3 - (i * 5 + u.id) % 9, 2, 2); }
}
/* Health goes on top of everything, and only where it helps: small creatures show it once they are half gone. */
function health(s, u) {
  if (u.type === 'breakwater' || (u.side && Sim.hidden(u)) || u.hp >= u.max * (UNITS[u.type].cost < 45 && !u.giant ? 0.5 : 1)) return; const h = Math.ceil(Art.SIZE[u.type][1] * (u.big || 1));
  bar(X(u.x), Y(u.y) - h - 2, Math.min(20, 8 + (UNITS[u.type].hp / 45 | 0)), u.hp / u.max, u.side);
}

/* Fog swallows everything past the player's front line. */
function fog(s, dt) {
  let lead = frontY(0) - 40; for (const u of s.units) if (u.side === 0 && u.type !== 'breakwater') lead = Math.min(lead, u.y - 44);
  fogY += (Math.max(-40, s.over ? -80 : lead) - fogY) * Math.min(1, dt * 2.5); const edge = Y(fogY); if (edge < -14) return;
  g.globalAlpha = 0.93; g.fillStyle = '#d3dbe4'; g.fillRect(0, 0, W, Math.max(0, edge - 6));
  for (const [c, off, r] of [['#d3dbe4', 0, 11], ['#e6ebf0', -8, 9]]) for (let x = -20; x < W + 20; x += 13) { const n = hash(Math.round(x / 13), r); ring(Math.round(x + Math.sin(clock * 0.5 + n * 6) * 4), edge - 8 + off + Math.round(n * 7), r + Math.round(n * 5), 5 + Math.round(n * 3), c); }
  g.globalAlpha = 0.6; for (let i = 0; i < 9; i++) { const y = Math.round(hash(i, 5) * (edge - 30)); if (y < 0) continue; ring(Math.round((hash(i, 9) * (W + 80) + clock * (3 + i % 4)) % (W + 80)) - 40, y, 24, 4, '#e6ebf0'); }
  g.globalAlpha = 1;
}
function gull(q) {
  if (!q || q.hover <= 0) return; const k = q.hover / GULL.hover, x = X(q.x), y = Y(q.y);
  g.globalAlpha = 0.45; ring(x, y, Math.round(8 + (1 - k) * 8), 3, INK); g.globalAlpha = 1;
  g.drawImage(Art.sprite('gull', 0, Math.floor(clock * 7) % 2), x - 20 + Math.round(Math.sin(clock * 3) * 3), y - 20 - Math.round(k * k * 80) - 6);
}

/* The boss waits beside the castle, and marks where the move will land. */
function bossUnder(s) {
  const b = s.boss; if (!b) return; const D = BOSS[b.kind], blink = Math.floor(clock * 9) % 2;
  if (b.kind === 'mudge' && (b.tell > 0 || b.last > 0)) { const y = Y(b.at[0].y), k = b.tell > 0 ? 1 - b.tell / D.tell : Math.min(1, b.last * 1.5);
    for (let j = -D.half; j <= D.half; j++) { const w = Math.round((64 + hash(j, 3) * 7) * Math.sqrt(1 - (j / (D.half + 2)) ** 2) * k); g.fillStyle = b.tell > 0 && blink ? '#a57a5c' : j < -D.half + 4 ? '#8b5a40' : '#6e4a3c'; g.fillRect(X(LANE.cx) - w, y + j, w * 2, 1); }
    if (b.last > 0) for (let i = 0; i < 14; i++) { const a = X(LANE.cx - 50 + hash(i, 1) * 100), c = y - 12 + Math.round(hash(i, 2) * 24), r = 1 + Math.floor((clock * 1.5 + hash(i, 4) * 3) % 3); ring(a, c, r + 1, r > 2 ? 1 : 0, '#a57a5c'); } }
  if (b.kind === 'brack' && b.tell > 0) for (const q of b.at) { const x = X(q.x), y = Y(q.y), r = Math.round(D.r + b.tell * 9); for (let i = 0; i < 28; i++) { const a = i / 28 * 6.283 + clock * 2; g.fillStyle = blink ? '#ffffff' : '#b23245'; g.fillRect(x + Math.round(Math.cos(a) * r), y + Math.round(Math.sin(a) * r * 0.75), 2, 2); } }
  if (b.kind === 'octa' && b.tell > 0) for (const q of b.at) { const x = X(q.x), y = Y(q.y); ring(x, y, 15, 5, blink ? '#ffffff' : '#6a3f86'); ring(x, y, 13, 4, '#3f2550'); }
}
/* Arms come up out of the sand around whoever they are after, then snap. */
function arms(b, D) {
  if (b.kind !== 'octa' || !(b.tell > 0)) return; const k = Math.min(1, (D.tell - b.tell) / D.tell * 1.4);
  for (const q of b.at) for (const d of [-1, 1]) {
    const x = X(q.x) + d * 15, y = Y(q.y) + 4, n = Math.round(30 * k), at = i => { const t = i / 30; return [x + Math.round(Math.sin(t * 3.5 + clock * 5) * 2 - d * Math.max(0, t - 0.45) * 20), t < 0.4 ? 3 : t < 0.75 ? 2 : 1]; };
    g.fillStyle = INK; for (let i = 0; i <= n; i++) { const [c, r] = at(i); g.fillRect(c - r - 1, y - i - 1, r * 2 + 3, 3); }
    for (let i = 0; i <= n; i++) { const [c, r] = at(i); g.fillStyle = '#6a3f86'; g.fillRect(c - r, y - i, r * 2 + 1, 1); g.fillStyle = '#9a68b8'; g.fillRect(c - r, y - i, r, 1); if (i % 4 === 2) { g.fillStyle = '#d9c8ea'; g.fillRect(c - (d > 0 ? r : -r), y - i, 1, 2); } }
  }
}
function bossOver(s, dt) {
  const b = s.boss; if (!b || b.out) return; const D = BOSS[b.kind], type = 'b' + b.kind, [w, h] = Art.SIZE[type], fly = b.kind === 'gale', busy = b.tell > 0, gone = s.over && s.over.winner === 0;
  const x = X(LANE.cx - 62), y = Y(frontY(1) + 10) - (busy ? Math.abs(Math.round(Math.sin(clock * 12) * 3)) : 0) - (fly ? 6 + Math.round(Math.sin(clock * 3) * 2) : 0) - (gone ? Math.round((s.over.age || 0) * 60) : 0);
  if (!gone) ring(x, Y(frontY(1) + 10), Math.round(w * 0.34), 3, '#1c6476'); g.drawImage(Art.sprite(type, 1, busy ? 4 + Math.floor(clock * 6) % 2 : fly ? Math.floor(clock * 4) % 4 : Math.floor(clock * 2) % 2), x - (w >> 1), y - h + 2);
  if (b.kind === 'brack' && b.tell > 0 && b.tell < 0.8) for (const q of b.at) { const k = 1 - b.tell / 0.8, a = x + (X(q.x) - x) * k, c = y - 30 + (Y(q.y) - y + 30) * k - Math.sin(k * 3.14) * 50; ring(Math.round(a), Math.round(c), 4, 3, INK); ring(Math.round(a) - 1, Math.round(c) - 1, 1, 1, '#8b86a0'); }
  arms(b, D);
  if (b.kind === 'gale' && (busy || b.last > 0)) { const v = b.last > 0 ? 260 : 60; for (let i = 0; i < (b.last > 0 ? 34 : 12); i++) { const px0 = Math.round(hash(i, 21) * W + Math.sin(clock * 5 + i) * 3), len = b.last > 0 ? 16 + i % 9 : 6, py = Math.round((hash(i, 22) * H + clock * v * (0.7 + hash(i, 23) * 0.6)) % (H + 30)) - 30; g.fillStyle = i % 3 ? '#ffffff' : '#bde8f6'; g.fillRect(px0, py, 1, len); } }
}

/* The captain stands in front of your castle, clear of the buttons, and hops when a bucket flies. */
function captain(s) { const id = s.run && s.run.captain; if (!id || plain) return; const c = Art.captain(id), busy = s.shots.some(q => q.kind === 'bucket' && !q.side), x = X(LANE.cx - 46), y = Y(frontY(0) + 50) - (busy ? Math.abs(Math.round(Math.sin(clock * 12) * 4)) : 0); ring(x, Y(frontY(0) + 50), Math.round(c.width * 0.34), 2, '#8a6a48'); g.drawImage(c, x - (c.width >> 1), y - c.height + 2); }

let pailPic = null;
function puff(x, y, n, cols, sp, up) { for (let i = 0; i < n; i++) { const a = Math.random() * 6.28, v = sp * (0.4 + Math.random() * 0.8); parts.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v * 0.6 - (up || 0), g: 90, life: 0.3 + Math.random() * 0.35, c: cols[i % cols.length], z: Math.random() < 0.4 ? 2 : 1 }); } if (parts.length > 260) parts.splice(0, parts.length - 260); }
function events(s) {
  for (const e of s.ev) {
    if (e.k === 'hit') puff(e.x, e.y - 8, 4, e.type === 'squirt' || e.type === 'jet' ? ['#ffffff', '#94dcf6'] : ['#ffffff', '#ffe27a'], 40, 10);
    if (e.k === 'boom') { puff(e.x, e.y - 4, 16, e.type === 'urchin' ? ['#d3a4e6', '#ffffff', '#6a3f86'] : ['#f4d791', '#b98a4e', '#e4e2ec'], 80, 30); if (e.type === 'fiddler') shake = Math.max(shake, 0.12); }
    if (e.k === 'send' && e.type !== 'breakwater') puff(LANE.cx, frontY(e.side) - home(e.side) * 4, 6, ['#f4d791', '#b98a4e'], 40, 20);
    if (e.k === 'die' && e.type !== 'breakwater') parts.push({ x: e.x, y: e.y, vx: Math.random() * 60 - 30, vy: -95, g: 360, life: 0.6, ko: e.type, side: e.side, big: e.big || 1 });
    if (e.k === 'die') puff(e.x, e.y - 6, 12, [R[Art.TEAM[e.side]][1], R[Art.TEAM[e.side]][3], '#ffffff'], 60, 30);
    if (e.k === 'heal' && Math.random() < 0.7) parts.push({ x: e.x + Math.random() * 10 - 5, y: e.y - 14, vx: 0, vy: -16, g: 0, life: 0.6, c: '#c4f7dc', plus: 1 });
    if (e.k === 'crack') puff(e.x, e.y - 8, 14, ['#ffb02e', '#ffe27a', '#c9781c'], 80, 40);
    if (e.k === 'chosen1' || e.k === 'bigger') puff(e.x, e.y - 10, e.k === 'bigger' ? 8 : 22, ['#ffe27a', '#ffffff', '#ffb02e'], 60, 40);
    if (e.k === 'house') puff(e.x, e.y - 8, 12, ['#ead2c4', '#ffffff', '#f4d791'], 50, 30);
    if (e.k === 'snatch') { puff(e.x, e.y - 4, 14, ['#ffffff', '#ead2c4', '#f4d791'], 70, 40); parts.push({ x: e.x, y: e.y - 6, vx: 34, vy: -120, g: 0, life: 1.6, bird: 1, prey: e.type, side: e.side, c: '' }); }
    if (e.k === 'boss-in') { shake = Math.max(shake, 0.5); puff(e.x, e.y, 34, ['#f4d791', '#b98a4e', '#ffffff'], 120, 50); }
    if (e.k === 'tossed') puff(e.x, e.y, 14, ['#6a3f86', '#d3a4e6', '#f4d791'], 90, 40);
    if (e.k === 'boss') { shake = Math.max(shake, 0.3); if (e.kind === 'mudge') puff(LANE.cx, s.boss.at[0].y, 30, ['#6e4a3c', '#a57a5c', '#8b5a40'], 110, 40); }
    if (e.k === 'mend') puff(LANE.cx, 250, 30, ['#f4d791', '#ffffff', '#c4f7dc'], 90, 60);
    if (e.k === 'num' && e.val > 0) parts.push({ x: e.x + (Math.random() * 6 - 3), y: e.y - 16, vx: 0, vy: -26, g: 0, life: 0.9, txt: String(Math.min(999, e.val)), c: '#ffffff' });
    if (e.k === 'power' && e.id === 'whistle') { shake = Math.max(shake, 0.2); for (const d of [0, 0.16, 0.32]) parts.push({ x: LANE.cx, y: frontY(e.side), vx: 0, vy: 0, g: 0, life: 0.7 + d, all: 0.7 + d, wave: 150, gold: 1 }); }
    if (e.k === 'power' && e.id === 'snack') puff(e.x, e.y - 4, 18, ['#ff8a78', '#ffffff', '#ffe27a'], 60, 40);
    if (e.k === 'power' && e.id === 'moon') { shake = Math.max(shake, 0.4); for (const y of [MID - 30, MID, MID + 30]) puff(LANE.cx, y, 20, ['#ffffff', '#bde8f6', '#94dcf6'], 120, 40); }
    if (e.k === 'soak') { puff(e.x, e.y - 4, 44, e.ice ? ['#ffffff', '#c4f7dc', '#bde8f6'] : ['#ffffff', '#94dcf6', '#5cc2ea'], 95 * e.big, 45); parts.push({ x: e.x, y: e.y, vx: 0, vy: 0, g: 0, life: 0.5, all: 0.5, wave: BUCKET.r * e.big + 4 }); if (e.n > 1) shake = Math.max(shake, 0.12); }
    if (e.k === 'zap') { parts.push({ x: e.x, y: e.y, vx: 0, vy: 0, g: 0, life: 0.22, bolt: 1 + Math.floor(Math.random() * 99) }); puff(e.x, e.y - 6, 6, ['#fff6a8', '#ffffff'], 60, 20); }
    if (e.k === 'swept') puff(e.x, e.y - 4, 8, ['#ffffff', '#bde8f6'], 50, 40);
    if (e.k === 'pick') parts.push({ x: e.x, y: e.y - 8, vx: 0, vy: -20, g: 0, life: 0.8, txt: '+' + e.val, c: e.side ? '#66d6c0' : '#ffe27a' });
    if (e.k === 'rally') { shake = Math.max(shake, 0.25); for (const x of [-18, 0, 18]) puff(LANE.cx + x, e.y, 9, ['#f4d791', '#b98a4e', '#fff0bf'], 80, 40); }
    if (e.k === 'wall') { puff(e.x, e.y - (e.side ? 6 : -4), 7, ['#f4d791', '#b98a4e'], 55, 30); s.sides[e.side].jig = 0.15; if (e.dmg > 25) shake = Math.max(shake, 0.15); }
    if (e.k === 'grow') puff(LANE.cx, e.side ? 30 : 256, 30, ['#ffe27a', '#ffffff', R[Art.TEAM[e.side]][2]], 100, 50);
    if (e.k === 'chosen') puff(LANE.cx, 250, 26, ['#ffe27a', '#ffffff', '#c4f7dc'], 95, 60);
    if (e.k === 'over') shake = 0.7;
  }
}

/* Things people left at the edges of the sand, clear of the lane. */
const PROPS = [[['pail', -1, 236], ['spade', 1, 196], ['ball', -1, 66], ['towel', 1, 44]], [['lamp', 1, 212], ['rock', -1, 230], ['lamp', -1, 62], ['rock', 1, 50]]];
function props(night) {
  for (const [k, d, y] of PROPS[night ? 1 : 0]) { const c = Art.prop(k), x = d < 0 ? 3 : W - 3 - c.width, py = Y(y); if (W < LANE.cx * 2 - 20) return;
    if (k === 'lamp') for (const [r, a] of [[24, 0.13], [16, 0.16], [9, 0.2]]) { g.globalAlpha = a + Math.sin(clock * 5 + y) * 0.015; ring(x + (c.width >> 1), py - 12, r, Math.round(r * 0.8), '#ffd98a'); } g.globalAlpha = 1;
    g.drawImage(c, x, py - c.height); }
}
function draw(s, dt) {
  if (!W) return; clock += dt; for (const p of s.sides) if (p.jig > 0) p.jig -= dt; if (s.over) s.over.age = (s.over.age || 0) + dt;
  if (C !== (s.rules.night ? NIGHT : DAY)) { C = s.rules.night ? NIGHT : DAY; paint(); }
  water(s, dt); props(s.rules.night); forecast(s);
  if (shake > 0) shake -= dt;
  if (s.over && s.over.winner === 0 && !plain && s.over.age < 1.7 && Math.random() < dt * 14) puff(LANE.cx + Math.random() * 120 - 60, 60 + Math.random() * 90, 12, ['#ffe27a', '#ffffff', '#ee5f55', '#66d6c0'], 90, 50);
  const keep = () => { if (!plain) castle(s, 0); }; if (!plain) castle(s, 1); bossUnder(s);
  for (const l of s.loot) { const pop = l.age < 0.25 ? -Math.round(Math.sin(l.age / 0.25 * 3.14) * 6) : 0; if (l.age > 54 && Math.floor(clock * 8) % 2) continue; g.drawImage(Art.bit(l.pearl ? 'pearl' : 'shell' + l.look), X(l.x) - 5, Y(l.y) - 8 + pop); if (l.pearl && Math.floor(clock * 3) % 3 === 0) { g.fillStyle = '#ffffff'; g.fillRect(X(l.x) + 4, Y(l.y) - 9, 1, 3); g.fillRect(X(l.x) + 3, Y(l.y) - 8, 3, 1); } }
  for (const c of s.snacks || []) { // the ring shows who can smell it
    const x = X(c.x), y = Y(c.y), r = Math.round(c.r); g.fillStyle = c.left < 1 && Math.floor(clock * 8) % 2 ? '#ffffff' : '#ff8a78'; for (let i = 0; i < 40; i++) { const a = i / 40 * 6.283 + clock; g.fillRect(x + Math.round(Math.cos(a) * r), y + Math.round(Math.sin(a) * r), 2, 2); }
  }
  const list = s.units.slice().sort((a, b) => a.y - b.y || a.id - b.id); let front = false;
  for (const u of list) { if (!front && u.y > frontY(0) + 1) { keep(); front = true; } unit(s, u); if (front && u.side === 0) keep(); }
  if (!front) keep(); captain(s); if (s.run && s.run.foe && s.run.foe.bottle && !plain) g.drawImage(Art.prop('bottle'), X(LANE.cx + 44), Y(frontY(1) + 2));
  for (const u of list) health(s, u);
  for (const u of list) if (Sim.treat(s, u)) g.drawImage(Art.bit('heart'), X(u.x) - 5, Y(u.y) - Math.ceil(Art.SIZE[u.type][1] * (u.big || 1)) - 13 + Math.round(Math.sin(clock * 7 + u.id) * 1.5));
  for (const c of s.snacks || []) { const y = Y(c.y) - 46 + Math.round(Math.sin(clock * 5) * 2); g.drawImage(Art.icon('snack'), X(c.x) - 15, y, 30, 30); }
  for (const b of s.balls || []) { const c = Art.roller(b.r, 7 - Math.floor(clock * 14) % 8), hop = Math.abs(Math.round(Math.sin(clock * 9) * 3)); ring(X(b.x), Y(b.y) + 2, Math.round(b.r * 0.8), 4, '#8a6a48'); g.drawImage(c, X(b.x) - (c.width >> 1), Y(b.y) - c.height + 6 - hop); }
  for (const q of s.shots) { const pail = q.kind === 'bucket', arc = pail ? 46 : q.kind === 'pebble' ? 34 : q.kind === 'jet' ? 8 : 12, z = Math.sin(Math.PI * q.k) * arc, y0 = q.kind === 'pebble' ? 14 * (1 - q.k) : 4;
    if (pail) { ring(X(q.x), Y(q.y), 6, 2, '#8a6a48'); g.drawImage(pailPic = pailPic || Art.icon('mend'), X(q.x) - 7, Y(q.y - z) - 12); continue; }
    if (q.kind === 'pebble') ring(X(q.x), Y(q.y), 3, 1, '#8a6a48'); g.drawImage(Art.bit(q.kind === 'pebble' ? 'pebble' : 'drop'), X(q.x) - 5, Y(q.y - z - y0) - 5); }
  for (const q of s.shots) if (q.kind === 'bucket') { const x = X(q.tx), y = Y(q.ty), r = Math.round(BUCKET.r * (s.run ? Sim.run.bucket(s, q.side).r : 1)); g.fillStyle = q.side ? '#1c6476' : '#ffffff'; for (let i = 0; i < 24; i++) { const a = i / 24 * 6.283 + clock * 3; g.fillRect(x + Math.round(Math.cos(a) * r), y + Math.round(Math.sin(a) * r * 0.75), 2, 1); } }
  for (const p of parts) { p.life -= dt; p.x += p.vx * dt; p.y += p.vy * dt; p.vy += p.g * dt; if (p.life <= 0) continue; if (p.bird) { if (p.prey) g.drawImage(Art.sprite(p.prey, p.side, 1), X(p.x) - (Art.SIZE[p.prey][0] >> 1), Y(p.y)); g.drawImage(Art.sprite('gull', 0, Math.floor(clock * 9) % 2), X(p.x) - 20, Y(p.y) - 16); } else if (p.ko) { const c = Art.sprite(p.ko, p.side, 0, false, p.life > 0.52, p.big); if (p.life > 0.2 || Math.floor(clock * 24) % 2) { g.save(); g.translate(X(p.x), Y(p.y) - (c.height >> 1)); g.scale(1, -1); g.drawImage(c, -(c.width >> 1), -(c.height >> 1)); g.restore(); } } else if (p.wave) { const k = 1 - p.life / p.all, r = p.wave * (0.4 + k * 0.7); g.fillStyle = p.gold && Math.floor(k * 12) % 2 ? '#ffb02e' : '#ffffff'; for (let i = 0; i < 40; i++) { const a = i / 40 * 6.283; g.fillRect(X(p.x + Math.cos(a) * r), Y(p.y + Math.sin(a) * r * 0.75), p.gold ? 5 : k < 0.5 ? 3 : 2, p.gold ? 3 : k < 0.5 ? 2 : 1); } } else if (p.bolt) { let bx = X(p.x), by = Y(p.y) - 4; for (let i = 0; i < 9; i++) { const nx = bx + Math.round((hash(i, p.bolt) - 0.5) * 9); g.fillStyle = INK; g.fillRect(Math.min(bx, nx) - 1, by - 5, Math.abs(nx - bx) + 4, 6); g.fillStyle = i % 2 ? '#ffffff' : '#fff6a8'; g.fillRect(Math.min(bx, nx), by - 4, Math.abs(nx - bx) + 2, 4); bx = nx; by -= 5; } } else if (p.plus) { g.fillStyle = INK; g.fillRect(X(p.x) - 2, Y(p.y) - 2, 5, 5); g.fillStyle = p.c; g.fillRect(X(p.x) - 1, Y(p.y), 3, 1); g.fillRect(X(p.x), Y(p.y) - 1, 1, 3); } else if (p.txt) num(p.txt, X(p.x), Y(p.y), p.c); else { g.fillStyle = p.c; g.fillRect(X(p.x), Y(p.y), p.z, p.z); } }
  parts = parts.filter(p => p.life > 0);
  bossOver(s); gull(s.gull); if (s.run) s.run.gulls.forEach(gull); if (s.rules.fog) fog(s, dt);
  if (soft) { const c = cv.getContext('2d'); c.imageSmoothingEnabled = false; c.drawImage(art, 0, 0, cv.width, cv.height); }
  cv.style.transform = shake > 0 && !matchMedia('(prefers-reduced-motion: reduce)').matches ? `translate(${Math.round(Math.sin(clock * 70) * 3)}px,${Math.round(Math.cos(clock * 55) * 3)}px)` : '';
}
/* Where on the beach a screen point is. */
function at(cx, cy) { const b = cv.getBoundingClientRect(); return { x: (cx - b.left) / b.width * W - ox, y: (cy - b.top) / b.height * H - oy }; }
root.View = { at, set plain(v) { plain = v; }, layout, draw, events, reset() { parts = []; wetTo = -10; shake = 0; fogY = 200; } };
})(window);

;
/* The Tide Run leaderboard. On a shared page everyone who can post keeps one row, their best run.
   Anywhere else (a file, a page with no storage) `shared` stays false and the game shows this device's runs. */
(function (root) {
'use strict';
let runs = null, id = null, rows = null, state = 'loading', tell = () => {};
const set = v => { state = v; tell(); };
const num = (v, max) => (Number.isFinite(v) ? Math.max(0, Math.min(max, Math.floor(v))) : 0);
/* Rows come from other people's browsers, so only known fields in sane sizes get through. */
const tidy = d => { const v = d.data() || {}; return { me: d.id === id, bottle: v.ranks && v.mods ? Run.bottle(v) : null, name: String(v.name || 'someone').slice(0, 16), levels: num(v.levels, 999), heat: num(v.heat, 5), secs: num(v.secs, 99999), score: num(v.score, 9999999), hand: (Array.isArray(v.hand) ? v.hand : []).map(k => (k === 'pelican' ? 'fiddler' : k)).filter(k => Object.hasOwn(Sim.UNITS, k)).slice(0, 5) }; };
/* In the app there is no shared page, so bottles go through our own server: leave the best castle, get a few others back. */
const SERVER = 'https://game-stats.bonepile-games.workers.dev/bottle', native = () => { const c = root.Capacitor; return !!(c && c.isNativePlatform && c.isNativePlatform()); };
let drift = [];
async function trade(run) {
  if (!native()) return;
  try {
    let user = localStorage.getItem('crabweb.sender'); if (!user) { user = [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join(''); localStorage.setItem('crabweb.sender', user); }
    const r = await fetch(SERVER, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ app: 'wrackline', user, code: run ? Run.pack(run) || undefined : undefined }) });
    if (r.ok) drift = ((await r.json()).bottles || []).map(Run.unpack).filter(Boolean);
  } catch { /* offline: the ones from before, or your own, will do */ }
}
async function open() {
  trade();
  const use = root.claude && root.claude.use; if (!use) return set('off');
  const wait = setTimeout(() => { if (state === 'loading') set('off'); }, 10000);
  try {
    const [db, user] = await Promise.all([use('db'), use('user')]); if (!db || !user) return set('off'); id = await user.id(); if (!id) return set('off');
    runs = db.collection('runs');
    runs.orderBy('score', 'desc').limit(25).onSnapshot(q => { clearTimeout(wait); rows = q.docs.map(tidy); set('on'); }, () => { clearTimeout(wait); set('off'); });
  } catch { set('off'); }
}
/* Resolves to 'posted', 'kept' when an older run was better, or 'no' when this person cannot post. */
async function post(run) {
  trade(run);
  if (!runs || !id) return 'no';
  try { const old = await runs.doc(id).get(); if (old.exists && num(old.data().score, 9999999) >= run.score) return 'kept'; await runs.doc(id).set({ name: run.name, levels: run.levels, secs: run.secs, score: run.score, hand: run.hand, ranks: run.ranks, mods: run.mods, captain: run.captain, beach: run.beach, heat: run.heat || 0, at: new Date().toISOString().slice(0, 10) }); return 'posted'; } catch { return 'no'; }
}
root.Board = { open, post, get drift() { return drift; }, get rows() { return rows; }, get state() { return state; }, onchange(f) { tell = f; } };
})(window);

;
/* Age of Crab screens, buttons and the game loop. */
{
const $ = id => document.getElementById(id), U = Sim.UNITS;
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const TIDE_WORD = { swept: 'Swept by tide', holds: 'Holds in tide', swims: 'Swims in tide'};
/* Storage keys and the statistics id keep the game's first name, Wrackline, so nobody loses a run over the new one. */
const store = { get(k, d) { try { return JSON.parse(localStorage.getItem('crabweb.' + k)) ?? d; } catch { return d; } }, set(k, v) { try { localStorage.setItem('crabweb.' + k, JSON.stringify(v)); } catch {} } };
let day = null, days = store.get('days', {}), beach = Sim.beachOf(store.get('beach', '')).id, captain = store.get('captain', 'pip'), power = store.get('power', 'bucket'), open = Math.min(Run.MUTATIONS.length, store.get('mutations', 0)), heat = Math.min(open, store.get('mutation', 0));
if (!Object.hasOwn(Run.CAPTAINS, captain)) captain = 'pip'; if (!Object.hasOwn(Run.POWERS, power)) power = 'bucket';
/* The Fiddler took over from the Pelican, also in runs saved before that. */
const modern = d => JSON.parse(JSON.stringify(d).replace(/"pelican"/g, '"fiddler"'));
const myRuns = () => modern(store.get('runs', []));
let nick = store.get('nick', ''), saved = store.get('run', null), keepT = 0, met = null;
if (!nick) store.set('nick', nick = Run.handle(Math.random)); if (saved && !(saved.s && saved.s.v === 2 && saved.s.run)) saved = null;
saved = modern(saved);
if (!open && (myRuns().some(r => r.levels >= 4) || (saved && saved.s.run.level > 4))) store.set('mutations', open = 1); // Mudge was beaten before there were mutations
// Anonymous play statistics to our own analytics Worker (home-analytics.js, as2/analytics). Only an iPhone build counts as
// real data; the web prototype sends test data, which the dashboard keeps apart.
const Stats = (() => { try { const cap = window.Capacitor; return window.HomeAnalytics ? window.HomeAnalytics.create({ app: 'wrackline', version: '1.1',
  testMode: () => !(cap && cap.isNativePlatform && cap.isNativePlatform()), onResume: () => track('app_open', { resumed: true }),
  // Where someone was when they left the app (home-analytics.js sends it as app_leave).
  leave: () => ({ screen: SCREENS.find(p => !$(p).hidden) || mode, level: s && s.run ? s.run.level : null, t: s ? Math.round(s.t) : null, sent: s ? s.sides[0].stats.sent : null,
    castle: s ? Math.round(s.sides[0].hp / s.sides[0].max * 100) : null, theirs: s ? Math.round(s.sides[1].hp / s.sides[1].max * 100) : null }),
  context: () => ({ beach }) }) : null; } catch (e) { return null; } })();
function track(event, params) { try { if (Stats) Stats.track(event, params || {}); } catch (e) { /* never break the game */ } }
const matchKind = () => (day ? 'daily' : 'quick');
let s, foe, me, rival, mode = 'title', paused = false, speed = 1, acc = 0, lastT = 0, cards = [], bubbleT = 0, seen = store.get('hints', {}); if (seen.start) seen.send = seen.more = 1; // tips from before the arrow

function pic(canvas, scale) { const c = el('canvas'); c.width = canvas.width; c.height = canvas.height; c.getContext('2d').drawImage(canvas, 0, 0); c.style.width = canvas.width * scale + 'px'; c.setAttribute('aria-hidden', 'true'); return c; }
const spritePic = (type, side) => pic(Art.sprite(type, side || 0, 0), { oldclaw: 1.34, fiddler: 1.34, turtle: 1.34, mantis: 1.34, breakwater: 0.9 }[type] || 1.67);

/* What a player has met so far. 0: nobody has fought yet, so the menu is one button and the first run is a guided one.
   1: powers and beaches. 2: captains, bottles, mutations and the lists. Anyone who played before this existed has it all. */
function stage() {
  const l = myRuns(), best = Math.max(0, ...l.map(r => r.levels), saved ? saved.s.run.level - 1 : 0), old = store.get('quick', null) || Object.keys(days).length;
  return l.length > 1 || best > 3 || (old && !l.length) ? 2 : l.length || best > 2 || old ? 1 : 0;
}

/* ---------- match flow ---------- */
const newSeed = () => (Date.now() ^ (Math.random() * 1e9)) | 0;
const bits = m => (m & 1) + (m >> 1 & 1) + (m >> 2 & 1);
const dateKey = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`, today = () => dateKey(new Date());
const daysAgo = n => { const d = new Date(); d.setHours(12); d.setDate(d.getDate() - n); return d; };
function streak() { let n = 0, i = days[today()]?.m ? 0 : 1; while (days[dateKey(daysAgo(i))]?.m) { n++; i++; } return n; }
function demo() { s = Sim.create(newSeed(), { rules: Sim.beachOf(beach).rules }); const b = { smart: 1, greed: 0.6, think: 0.6 }; me = Sim.brain(b, null); foe = Sim.brain(b, null); View.reset(); for (let i = 0; i < 900; i++) { Sim.think(s, 0, me); Sim.think(s, 1, foe); Sim.step(s); s.ev.length = 0; } }
function title() {
  mode = 'title'; View.plain = true; $('title').querySelector('.lead').hidden = !!(myRuns().length || store.get('quick', null) || saved); paused = false; demo(); show('title'); document.body.dataset.mode = 'title'; const first = !stage(); for (const id of ['beaches', 'toQuick', 'toDaily']) $(id).hidden = first; Sound.mood({ play: false, king: false, level: 1 }); drawBeaches();
  const d = days[today()], n = streak(), top = myRuns()[0]; $('dayS').textContent = d?.m ? `Won, ${n} in a row` : n ? `Keep ${n} in a row` : 'New today';
  $('runN').textContent = saved ? `Level ${saved.s.run.level} is waiting on ${Sim.beachOf(saved.s.run.beach).name}` : top ? `Best: ${levelsWord(top.levels)} beaten` : first ? 'Your first castle is waiting' : 'Beat a castle, get stronger, climb';
}
/* Two beaches to choose from. Tapping one changes the beach behind the menu; runs and quick matches start there. */
function drawBeaches() {
  document.body.dataset.beach = beach;
  $('beaches').replaceChildren(...Sim.BEACHES.map(b => { const on = b.id === beach, e = el('button', 'beach ' + b.id + (on ? ' on' : '')), art = el('div', 'art'); art.append(pic(Art.prop(b.id === 'pail' ? 'pail' : 'lamp'), 1.34), pic(b.id === 'pail' ? Art.sprite('nipper', 0, 0) : Art.sprite('gull', 0, 0), 1.34));
    e.append(art, el('b', '', b.name), el('span', '', b.text)); e.setAttribute('aria-pressed', on); e.onclick = () => { Sound.boot(); Sound.play('tap'); if (on) return; beach = b.id; store.set('beach', beach); demo(); drawBeaches(); $('beaches').querySelector('.on').focus({ preventScroll: true }); }; return e; }));
}
function start(r, d) {
  day = d ?? null; rival = r; const twist = r.twist && Sim.TWISTS.find(t => t.id === r.twist);
  s = day ? Sim.dailyMatch(day).s : Sim.create(newSeed(), { mult1: r.mult, rules: Object.assign({}, Sim.beachOf(beach).rules, twist && twist.rules) }); foe = Sim.brain(r, r.picks); me = null; mode = 'play'; View.plain = false; paused = false; acc = 0; View.reset();
  document.body.dataset.mode = 'play'; document.body.dataset.beach = s.rules.night ? 'gull' : 'pail'; $('foe').textContent = r.name; buildHand(); wall(); show(null);
  Sound.mood({ play: true, king: false, level: 0 });
  track('match_start', { kind: matchKind(), beach: day ? null : beach, rival: r.id || 'player', twist: r.twist || null });
  if (day) say(`Today: ${Sim.daily(day).twists.join(' and ').toLowerCase()}.`, 4.5); if (twist) say(`${twist.name} on this beach.`, 3.5);
}
/* The Breakwater button: its price, and whether this side can build one at all. Captain Bea trades it away for a run. */
function wall() { const id = Sim.powerOf(s, 0); if ($('pailB').dataset.id !== id) { $('pailB').dataset.id = id; $('pailB').children[1].replaceChildren(pic(Art.icon(POWER_PIC[id]), 3)); $('pailB').lastChild.textContent = Run.POWERS[id].name; $('pailB').setAttribute('aria-label', `Use your power: ${Run.POWERS[id].name}`); } const no = !!s.run && Q.noWall(s, 0), w = Q.shows(s, 'wall'), c = Q.shows(s, 'chest'); $('wallB').hidden = !w; $('growB').hidden = c === false; $('goal').hidden = c; $('goal').classList.toggle('wide', !w); $('wallC').textContent = Sim.cost(s, 'breakwater', 0); $('wallB').classList.toggle('none', no); $('wallB').disabled = no; }
function finish() {
  if (s.run) { runOver(); return; }
  mode = 'over'; const won = s.over.winner === 0, st = s.sides[0].stats; let best = false;
  const info = day && Sim.daily(day), mask = day ? Sim.starsFor(s, info.par) : 0;
  if (day) { const old = days[day] || { m: 0, t: 0, n: 0 }, better = won && (!old.m || bits(mask) > bits(old.m) || (bits(mask) === bits(old.m) && s.t < old.t)); days[day] = better ? { m: mask, t: Math.round(s.t), n: old.n + 1 } : { ...old, n: old.n + 1 }; store.set('days', days); }
  const quick = !day, tally = store.get('quick', { w: 0, l: 0, row: 0, top: 0 }); if (quick) { won ? tally.w++ : tally.l++; tally.row = won ? tally.row + 1 : 0; best = tally.row > tally.top && tally.row > 1; tally.top = Math.max(tally.top, tally.row); store.set('quick', tally); }
  track('match_end', { kind: matchKind(), beach: day ? null : beach, won, stars: bits(mask), secs: Math.round(s.t), castle: Math.round(s.sides[0].hp / s.sides[0].max * 100), _value: Math.round(s.t) });
  Sound.play(won ? 'win' : 'lose'); Sound.mood({ play: false, king: false });
  setTimeout(() => { if (mode !== 'over') return;
    $('ovT').textContent = won ? 'The beach is yours' : 'Your castle washed away';
    $('ovP').textContent = won ? `${rival.name} is heading back out to sea.${best ? ` That is ${tally.row} wins in a row, your best yet.` : ''}` : `${rival.name} holds the sand this time. ${advice()}`;
    $('ovBottle').hidden = true; $('shareB').hidden = false; $('ovShare').hidden = !day || !won; if (day && won) { $('shareT').textContent = shareText(info, mask); $('shareB').textContent = 'Copy result'; }
    $('ovS').replaceChildren(...[['Time', clockText(s.t)], ['Creatures sent', st.sent], ['Shells found', st.loot], ['Swept home', st.swept]].map(([k, v]) => { const d = el('div'); d.append(el('b', '', v), el('span', '', k)); return d; }));
    $('ovStars').replaceChildren(...(day ? starRow(mask, 4) : []));
    $('ovU').replaceChildren();
    $('ovNext').hidden = !quick; $('again').classList.remove('main'); $('again').textContent = quick ? 'Rematch' : 'Play again'; $('home').textContent = 'Back';
    show('over'); }, 1900);
}
const clockText = t => Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0');
const shareText = (d, m) => { const p = s.sides[0], [y, mo, da] = d.key.split('-').map(Number);
  return `Age of Crab Daily Tide, ${new Date(y, mo - 1, da).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}\n${d.name}: ${d.twists.join(' + ')}\n${[1, 2, 4].map(b => (m & b ? '★' : '☆')).join('')} won in ${clockText(s.t)}, ${Math.round(p.hp / p.max * 100)}% castle left`; };
function openDaily() {
  const key = today(), d = Sim.daily(key), b = days[key]; $('dyT').textContent = d.name; $('dyD').textContent = 'Everyone gets this same beach today. Win it to keep your streak.';
  $('dyF').replaceChildren(pic(Art.sprite(FACE[d.foe.id], 1, 0, true), 1.67), el('span', '', `${d.foe.name} holds it.`)); $('dyW').replaceChildren(...d.twists.map(t => el('li', '', t)));
  $('dyB').textContent = b?.m ? `Your best: ${clockText(b.t)}, ${bits(b.m)} ${bits(b.m) === 1 ? 'star' : 'stars'}` : b ? `Tries so far: ${b.n}` : `Win within ${clockText(d.par)} for the third star.`;
  $('week').replaceChildren(...[6, 5, 4, 3, 2, 1, 0].map(n => { const q = daysAgo(n), w = days[dateKey(q)], e = el('div', n ? '' : 'now'); e.append(pic(Art.bit(w?.m ? 'star' : 'nostar'), 2), el('span', '', q.toLocaleDateString('en-US', { weekday: 'short' }))); return e; }));
  $('dyGo').textContent = b ? 'Play again' : 'Start'; $('dyGo').onclick = () => { Sound.boot(); Sound.play('tap'); start(d.foe, key); }; show('daily');
}
const SCREENS = ['runS', 'stall', 'take', 'vs', 'title', 'daily', 'quick', 'book', 'over', 'grow', 'pause'];
const starRow = (mask, scale) => [1, 2, 4].map(b => pic(Art.bit(mask & b ? 'star' : 'nostar'), scale));
function creature(type) {
  const d = U[type], e = el('div', 'entry'), art = el('div', 'art'), t = el('div'); art.append(pic(Art.sprite(type, 0, 0), ['oldclaw', 'fiddler', 'turtle'].includes(type) ? 1.67 : 2));
  t.append(el('b', '', d.name), el('span', '', d.blurb), el('small', d.tide, TIDE_WORD[d.tide])); e.append(art, t, el('span', 'cost', d.cost)); return e;
}
function openBook() { $('list').replaceChildren(...[...Sim.START, ...Sim.GROW.flatMap(g => g.pick), 'breakwater'].map(creature)); show('book'); }
const FACE = { mudge: 'limpet', brack: 'oldclaw', gale: 'bgale' };
function show(id) {
  step = null; point(null); if (id && id !== 'pause') { bubbleT = 0; $('bubble').classList.remove('on'); } const fresh = !SCREENS.some(p => !$(p).hidden);
  if (fresh && ['take', 'stall', 'vs', 'over'].includes(id)) { const e = $(id); e.classList.add('calm'); setTimeout(() => e.classList.remove('calm'), 650); } // taps meant for the fight must not pick anything
  for (const p of SCREENS) $(p).hidden = p !== id; if (id) { $(id).tabIndex = -1; $(id).focus({ preventScroll: true }); } }
function pause(v) { if (mode !== 'play') return; if (['grow', 'take', 'vs', 'stall'].some(id => !$(id).hidden)) return; if (v) { $('pzT').classList.toggle('one', !!s.run); $('restart').hidden = !!s.run; $('quit').textContent = s.run ? 'Save and leave' : 'Leave match'; $('build').replaceChildren(...(s.run ? charmRows(s.run.mods[0], true) : [])); } paused = v; show(v ? 'pause' : null); }

/* ---------- quick match: a new made-up player every time ---------- */
const DIZZY = ['Easygoing', 'Steady', 'Sharp'], facePic = (type, scale, side = 1) => pic(Art.sprite(type, side, 0, !!side), scale || (Art.SIZE[type][0] > 45 ? 1.34 : 2));
function foeCard(box, face, name, tag, line) { const art = el('div', 'art'), t = el('div'), h = el('b', '', name); art.append(facePic(face)); h.append(el('small', '', tag)); t.append(h, el('span', '', line)); box.replaceChildren(art, t); }
function meet() { const r = Run.player(Math.random, met && met.name); const l = Sim.twistsFor(beach); r.twist = Math.random() < 0.4 ? l[Math.floor(Math.random() * l.length)].id : null; met = r; }
function openQuick(fresh) {
  if (fresh || !met || (met.twist && !Sim.twistsFor(beach).some(t => t.id === met.twist))) meet(); const here = Sim.beachOf(beach), q = store.get('quick', { w: 0, l: 0, row: 0, top: 0 }), t = Sim.TWISTS.find(k => k.id === met.twist);
  foeCard($('qFoe'), met.face, met.name, 'Bot', `${DIZZY[met.level < 0.35 ? 0 : met.level < 0.68 ? 1 : 2]} player. ${met.style}.`); $('qT').textContent = `${here.name}. ${t ? `Today: ${t.name.toLowerCase()}.` : here.text}`;
  $('qR').textContent = q.w + q.l ? `You have ${q.w} ${q.w === 1 ? 'win' : 'wins'} and ${q.l} ${q.l === 1 ? 'loss' : 'losses'}.${q.row > 1 ? ` ${q.row} in a row!` : ''}` : 'Every opponent plays a little differently.'; show('quick');
}

/* ---------- the Tide Run ---------- */
const Q = Sim.run, levelWord = n => (n > Run.CROWN ? `Level ${n}` : `Level ${n} of ${Run.CROWN}`), levelsWord = n => `${n} ${n === 1 ? 'level' : 'levels'}`;
/* One thing to try next time, taken from what went wrong in this match. */
function advice() {
  const st = s.sides[0].stats, hand = s.sides[0].hand, foes = s.units.filter(u => u.side && u.type !== 'breakwater'), small = foes.filter(u => U[u.type].cost < 60).length;
  const pow = Run.POWERS[Sim.powerOf(s, 0)]; if (!st.thrown) return `You never used your power. ${pow.tap}`;
  if (st.swept > 9 && st.swept > st.sent * 0.5) return `The tide dragged your creatures home ${st.swept} times. A Breakwater in front of a crowd stops that.`;
  if (!s.run && !s.sides[0].tier) return 'Grow your castle early: it gets tougher and brings a new creature.';
  if (small > 4 && !hand.includes('urchin')) return 'Crowds of small creatures fall fast to an Urchin.';
  if (foes.filter(u => U[u.type].shot).length > 2 && !hand.includes('sponge')) return 'A Sponge Crab soaks up shots from Squirts and Fiddlers.';
  if (foes.some(u => U[u.type].range > 20) && !hand.some(k => ['runner', 'eel'].includes(k))) return 'Shooters at the back fall to fast creatures such as the Sanderling.';
  if (st.thrown < s.t / 25) return `Your ${pow.name} was ready far more often than you used it.`;
  if (hand.every(k => U[k].cost < 60)) return 'A heavy creature in front keeps the small ones alive.';
  return s.run ? 'Raising one creature to rank 3 can beat having five weak ones.' : 'Send creatures in groups just after the tide goes out.';
}
function keepRun() { if (s && s.run && mode === 'play' && !(s.over && s.over.winner === 1)) { saved = JSON.parse(JSON.stringify({ s, foe })); saved.s.ev = []; store.set('run', saved); } }
function dropRun() { saved = null; store.set('run', null); }
function startRun(old, guide) {
  day = null; me = null; mode = 'play'; View.plain = false; acc = 0; if (old) { s = JSON.parse(JSON.stringify(old.s)); foe = old.foe; Q.adopt(s); if (s.over) Q.advance(s, sea()); } else { s = guide ? Q.create(newSeed(), beach, 'pip', 0, 'bucket', true) : Q.create(newSeed(), beach, captain, heat, power); foe = null; store.set('lesson', false); }
  track('run_start', { resumed: !!old, level: s.run.level, captain: s.run.captain, beach: s.run.beach, mutation: s.run.heat || 0, power: Sim.powerOf(s, 0) });
  document.body.dataset.mode = 'play'; View.reset(); document.body.dataset.beach = s.run.beach; runScene(); keepRun(); if (s.run.phase === 'fight') { paused = false; pause(true); }
}
/* Shows whichever part of the run is next: a pick, the opponent, or the beach. */
function runScene() {
  const r = s.run; rival = { id: 'run', name: r.foe.name }; $('foe').textContent = rival.name.replace('Queen ', ''); buildHand(); wall();
  if (!foe) foe = Sim.brain(r.foe); paused = r.phase !== 'fight'; Sound.mood({ play: true, king: false, level: Math.min(3, Math.floor(r.level / 3)) });
  if (r.phase === 'pick') openTake(); else if (r.phase === 'stall') openStall(); else if (r.phase === 'vs') openVs(); else show(null);
}
const charmPic = k => { const [kind, id] = Run.CHARMS[k].pic.split(':'); return kind === 'unit' ? pic(Art.sprite(id, 0, 0), Art.SIZE[id][0] > 38 ? 1 : 1.34) : kind === 'icon' ? pic(Art.icon(id), 2) : pic(Art.bit(id), 2.67); };
/* Joined pairs come first, then the charms, wildest first. */
const fuseOf = (id, own) => { const c = Run.FUSIONS[id], w = own && s.run && Run.POWERS[Sim.powerOf(s, 0)].joined[id]; return w ? { ...c, name: w[0], text: w[1] } : c; };
const fuseRow = (id, own) => { const c = fuseOf(id, own), e = el('div', 'fuse'), t = el('div'), box = el('div', 'art'); box.append(...c.parts.map(charmPic)); t.append(el('b', '', c.name), el('span', '', own ? c.text : `${c.parts.map(k => Run.CHARMS[k].name).join(' + ')}. ${c.text}`)); e.append(box, t); return e; };
/* What taking this charm would join up with, if anything. */
const joins = k => { for (const id of Object.keys(Run.FUSIONS)) { const f = fuseOf(id, true); if (f.parts.includes(k) && !Q.has(s, 0, k)) { const o = f.parts.find(x => x !== k); if (Q.has(s, 0, o)) return `Joins ${charmName(o, true)}: ${f.name}!`; } } return ''; };
/* The bucket's charms go by other names with another power, and Old Shelly, who has no Nippers, gets a chosen Hermit. */
const renamed = (k, own) => own && s.run && Run.POWERS[Sim.powerOf(s, 0)].charms[k], charmName = (k, own) => (renamed(k, own) || [Run.CHARMS[k].name])[0], charmArt = (k, own) => (renamed(k, own) && Run.CHARMS[k].pic === 'icon:mend' ? pic(Art.icon(POWER_PIC[Sim.powerOf(s, 0)]), 2) : charmPic(k));
const charmText = (k, own) => (renamed(k, own) ? renamed(k, own)[1] : own && k === 'destiny' && s.run && s.run.captain === 'shelly' ? Run.CHARMS[k].text.replace('Nipper', 'Hermit') : Run.CHARMS[k].text);
const charmRows = (mods, own) => { const l = Object.keys(mods).sort((a, b) => Run.CHARMS[b].tier - Run.CHARMS[a].tier); return Q.fusions(mods).map(id => fuseRow(id, true)).concat(l.map(k => { const c = Run.CHARMS[k], e = el('div', 't' + c.tier), t = el('div'), box = el('div', 'art'); box.append(charmArt(k, own)); t.append(el('b', '', charmName(k, own) + (mods[k] > 1 ? ` x${mods[k]}` : '')), el('span', '', charmText(k, own))); e.append(box, t); return e; })); };
const pips = n => { const e = el('span', 'pips'); for (let i = 0; i < n; i++) e.append(el('i')); e.setAttribute('aria-label', `rank ${n}`); return e; };
function openTake() {
  const r = s.run, o = r.offer, unit = o.kind === 'unit', mid = r.chest === 'open'; $('tkT').textContent = unit ? (r.level === 1 ? 'Pick your first partner' : 'Pick a creature') : o.tier > 1 ? `Pick a ${Run.TIERS[o.tier].toLowerCase()}` : 'Pick a charm';
  $('tkP').textContent = mid ? 'The fight waits. Every charm you buy makes the next one dearer.' : unit && r.level === 1 ? `${U[r.hand[0]].name} is coming too.` : unit ? `${levelsWord(r.level - 1)} beaten. ${r.foe.boss ? `Next up: ${r.foe.name}, a boss.` : `Castle: ${Math.ceil(r.hp)} of ${r.max}.`}` : ['', 'It helps you for the whole run.', 'Stronger, and yours for the whole run.', 'The wildest kind, and yours for the whole run.'][o.tier];
  $('tkC').replaceChildren(...o.cards.map((k, i) => { const b = el('button', 'pick t' + (unit ? 0 : Run.CHARMS[k].tier)), box = el('div', 'art');
    if (unit) { const d = U[k], rank = r.hand.includes(k) ? r.ranks[0][k] : 0; box.append(pic(Art.sprite(k, 0, 0), Art.SIZE[k][0] > 38 ? 1.67 : 2)); b.append(box, el('b', '', d.name), el('span', '', d.blurb), rank ? el('small', 'up', `Rank ${rank} to ${rank + 1}: ${k === 'nipper' ? 'stronger, dearer' : 'stronger'}`) : el('small', d.tide, TIDE_WORD[d.tide]), el('span', 'cost', Sim.cost(s, k, 0))); }
    else { const c = Run.CHARMS[k], n = Q.has(s, 0, k), j = joins(k); box.append(charmArt(k, true)); b.append(box, el('b', '', charmName(k, true)), el('span', '', charmText(k, true)), j ? el('small', 'join', j) : el('small', 'tier', n ? `You have ${n}` : Run.TIERS[c.tier])); }
    b.onclick = () => { Sound.boot(); Sound.play('grow'); joined(() => Q.choose(s, i)); s.ev.length = 0; if (mid) View.events({ ...s, ev: [{ k: 'chosen' }] }); keepRun(); runScene(); }; return b; }));
  $('tkR').textContent = r.rerolls ? `Swap these (${r.rerolls} left)` : 'No swaps left'; $('tkR').disabled = !r.rerolls; $('tkR').onclick = () => { if (Q.reroll(s)) { Sound.play('tap'); keepRun(); openTake(); } };
  const no = Q.canSkip(s); $('tkB').classList.toggle('one', !no); $('tkS').hidden = !no; $('tkS').replaceChildren('No thanks, +' + Q.PAY.skip + ' ', dollar()); $('tkS').onclick = () => { if (!Q.skip(s)) return; Sound.play('pick'); keepRun(); runScene(); }; show('take');
}
/* Two charms that have just joined up deserve a cheer. */
function joined(f) { const old = Q.fusions(s.run.mods[0]), ok = f(), id = Q.fusions(s.run.mods[0]).find(k => !old.includes(k)); if (id) { const c = fuseOf(id, true); cheer(`${c.name}!`, `${c.parts.map(k => charmName(k, true)).join(' + ')}. ${c.text}`, 'join'); } return ok; }
const dollar = () => pic(Art.bit('dollar'), 1.67), purse = (e, n) => e.replaceChildren(dollar(), String(n));
/* The stall: buy creatures, a charm or a patch-up with sand dollars, or let a card go. */
let letGo = null;
function openStall() {
  const r = s.run, act = f => () => { if (!joined(f)) return; Sound.play('grow'); keepRun(); openStall(); };
  $('stP').replaceChildren('You have ', dollar(), el('b', '', r.cash), ' sand dollars.'); buildHand(); $('stD').classList.toggle('many', r.hand.length > 5);
  $('stC').replaceChildren(...r.stock.map((c, i) => { const unit = c.kind === 'unit', mend = c.kind === 'mend', rank = unit && r.hand.includes(c.id) ? r.ranks[0][c.id] : 0, b = el('button', 'ware' + (c.sold ? ' sold' : '')), box = el('div', 'art'), t = el('div'), d = unit ? U[c.id] : mend ? { name: 'Patch-up', text: 'Mends a third of your castle.' } : { name: charmName(c.id, true), text: charmText(c.id, true) }, join = c.kind === 'charm' && joins(c.id), tag = el('span', 'price');
    box.append(unit ? facePic(c.id, Art.SIZE[c.id][0] > 38 ? 1 : 1.34, 0) : mend ? pic(Art.icon('castle'), 2) : charmArt(c.id, true)); t.append(el('b', '', d.name), el('span', '', c.sold ? 'Sold' : rank ? `Rank ${rank} to ${rank + 1}` : join || (unit ? d.blurb : d.text))); purse(tag, c.price); b.append(box, t, tag); b.disabled = !Q.canBuy(s, i); b.onclick = act(() => Q.buy(s, i)); return b; }));
  if (!r.hand.includes(letGo)) letGo = null;
  $('stH').textContent = r.hand.length < 3 ? 'Your deck. Two cards is the least you can have.' : letGo ? `${U[letGo].name} would leave for good${r.ranks[0][letGo] > 1 ? ', and its ranks too' : ''}.` : r.hand.length > 5 ? `Your deck: ${r.hand.length} cards, 5 showing at a time. Tap one to let it go.` : 'Your deck. Tap a card to let it go.';
  $('stD').replaceChildren(...r.hand.map(k => { const e = el('button', k === letGo ? 'on' : ''); e.append(facePic(k, Art.SIZE[k][0] > 38 ? 1 : 1.34, 0), pips(r.ranks[0][k])); e.setAttribute('aria-label', U[k].name); e.disabled = r.hand.length < 3; e.onclick = () => { Sound.play('tap'); letGo = k === letGo ? null : k; openStall(); }; return e; }));
  $('stCut').replaceChildren('Pay ', dollar(), `${Q.cutCost(s)} to let go`); $('stCut').disabled = !letGo || !Q.canCut(s); $('stCut').onclick = act(() => Q.cut(s, letGo));
  $('stGo').onclick = () => { Sound.play('tap'); letGo = null; Q.leave(s); keepRun(); runScene(); }; show('stall');
}
/* A long list shows only names. Tapping one opens it; the wildest starts open. */
function readable(box) { [...box.children].forEach((e, i) => { e.classList.toggle('open', !i); e.setAttribute('role', 'button'); e.onclick = () => { const on = e.classList.contains('open'); for (const o of box.children) o.classList.remove('open'); e.classList.toggle('open', !on); }; }); }
function openVs() {
  const f = s.run.foe, t = Sim.TWISTS.find(k => k.id === f.twist), p = s.sides[0], n = Object.keys(f.mods).length; $('vsT').textContent = levelWord(s.run.level);
  $('vsP').hidden = s.run.rivals.length < 2; $('vsP').replaceChildren(...(s.run.rivals.length < 2 ? [] : s.run.rivals.map((r, i) => { const on = i === s.run.path, b = el('button', 'btn path' + (on ? ' on' : '')); b.append(el('b', '', r.bottle ? 'In a bottle' : i ? 'Tougher' : 'Ordinary'), el('span', '', i ? `Win ${Q.PRIZES[r.prize]}` : 'No prize')); b.setAttribute('aria-pressed', on); b.onclick = () => { if (on) return; Sound.play('tap'); Q.path(s, i); foe = null; runScene(); keepRun(); }; return b; })));
  foeCard($('vsF'), f.face, f.name, f.boss ? 'Boss' : 'Bot', f.boss ? `Watch for the ${Sim.BOSS[f.boss].name}. ${Q.tipOf(f)}` : f.bottle ? `${f.bottle.own ? 'Your own castle from an earlier run' : f.bottle.friend ? 'Your friend\'s castle' : 'A castle in a bottle'}. It beat ${levelsWord(f.bottle.levels)}. A bot plays it.` : `${f.style}. ${Q.tipOf(f)}`);
  if (f.bottle) $('vsF').firstChild.append(pic(Art.prop('bottle'), 1.67));
  $('vsH').replaceChildren(...f.hand.map(k => { const e = el('div'); e.append(pic(Art.sprite(k, 1, 0, true), Art.SIZE[k][0] > 38 ? 1 : 1.34), pips(f.ranks[k])); e.title = U[k].name; return e; }));
  $('vsC').replaceChildren(...charmRows(f.mods)); readable($('vsC')); $('vsC').classList.toggle('short', n > (s.run.rivals.length > 1 ? 1 : 3)); $('vsC').hidden = !n; $('vsW').textContent = [s.run.guide && s.run.level === 1 ? 'Knock their castle down to win.' : '', t ? `${t.name}: ${t.text[0].toLowerCase()}${t.text.slice(1)}` : '', s.run.heat ? `Mutation ${s.run.heat}.` : ''].filter(Boolean).join(' '); $('vsW').hidden = !$('vsW').textContent; $('vsB').hidden = f.grit < 1.02; $('vsB').textContent = `Their creatures: +${Math.round(f.grit * 100 - 100)}% health and damage.`;
  $('vsY').querySelector('i').style.width = p.hp / p.max * 100 + '%'; $('vsY').querySelector('b').textContent = `${Math.ceil(p.hp)}/${p.max}`; show('vs');
}
function chest() { if (mode !== 'play' || paused) return; if (!Q.canChest(s)) { nope($('growB')); return; } Sound.play('tap'); done('chest'); Q.chest(s); runScene(); keepRun(); }
/* Castles that may wash up: friends' bottles first, then other people's best runs, then your own earlier ones. */
let mail = store.get('mail', []);
function sea() { const own = myRuns().filter(r => r.ranks && r.levels > 2).map(r => ({ ...Run.bottle(r), own: true })), far = (Board.rows || []).filter(r => !r.me && r.bottle).map(r => r.bottle).concat(Board.drift); return [...mail.map(b => ({ ...b, friend: true })), ...far, ...(far.length > 3 ? [] : own)].filter(b => b.hand); }
/* A friend's bottle is used up once it has washed ashore. */
function posted() { const b = s.run.rivals[1] && s.run.rivals[1].bottle; if (!b || !b.friend) return; mail = mail.filter(m => !s.run.met.includes(Run.pack(m))); store.set('mail', mail); }
const bottleText = r => `My castle beat ${levelsWord(r.levels)} in Age of Crab. Open it under Tide Run, Castles in bottles:\n${Run.pack(r)}`;
function drawBottles(note) {
  const best = myRuns().find(r => r.ranks && r.levels); $('botSend').disabled = !best; $('botT').hidden = true; $('botF').hidden = true;
  $('botP').textContent = note || (mail.length ? `${mail.length === 1 ? `${mail[0].name}'s castle is` : `${mail.length} castles are`} drifting your way. Look for the bottle from level 3.` : 'Castles from finished runs wash up as tougher opponents from level 3. Send yours to a friend, or open one of theirs.');
}
function copyText(box, button, text) { if (window.CrabApp && CrabApp.share) { CrabApp.share(text); return; } box.textContent = text; box.hidden = false; const done = t => { button.textContent = t; }; try { navigator.clipboard.writeText(text).then(() => done('Copied'), () => done('Hold the text to copy')); } catch { done('Hold the text to copy'); } }
const runCard = () => ({ beach: s.run.beach, name: nick, levels: Q.beaten(s), secs: Math.round(s.run.time + s.t), score: Q.score(s), captain: s.run.captain, heat: s.run.heat || 0, ranks: { ...s.run.ranks[0] }, mods: { ...s.run.mods[0] }, hand: s.run.hand.slice().sort((a, b) => s.run.ranks[0][b] - s.run.ranks[0][a]) });
function record(run) { const l = myRuns(); l.push(run); l.sort((a, b) => b.score - a.score); store.set('runs', l.slice(0, 10)); return l.indexOf(run); }
/* A crown for every captain that has beaten the queen, with the highest mutation it was done at. Runs from before crowns count too. */
const crowns = store.get('crowns', {}); for (const r of myRuns()) if (r.levels >= Run.CROWN) crownFor(r.captain, r.heat || 0);
function crownFor(id, n) { if (!id || crowns[id] >= n) return false; crowns[id] = n; store.set('crowns', crowns); return true; }
const crownsWord = () => { const n = Object.keys(crowns).length, all = Object.keys(Run.CAPTAINS).length; return n < all ? `${n} of ${all} captains have a crown.` : 'Every captain has a crown!'; };
/* The result screen in the middle of a run: the queen's crown, or another try in a first run. `mid` holds what its buttons do. */
let mid = null;
function halfway(o) {
  mid = o; mode = 'over'; paused = true; $('over').dataset.mid = 1; $('ovT').textContent = o.title; $('ovP').textContent = o.text; $('ovStars').replaceChildren(...(o.pics || [])); $('ovU').replaceChildren(); $('ovShare').hidden = $('ovBottle').hidden = $('again').hidden = true;
  $('ovS').replaceChildren(...(o.facts || []).map(([k, v]) => { const d = el('div'); d.append(el('b', '', v), el('span', '', k)); return d; })); $('ovNext').hidden = false; $('ovNext').textContent = o.go; $('home').textContent = o.stop; show('over');
}
const endHalf = () => { const m = mid; mid = null; delete $('over').dataset.mid; $('again').hidden = false; $('ovNext').textContent = 'Next player'; return m; };
function crown() {
  const r = s.run, c = Run.CAPTAINS[r.captain], first = crownFor(r.captain, r.heat || 0); keepRun(); Sound.play('win'); track('run_crown', { captain: r.captain, mutation: r.heat || 0, _value: Math.round(r.time) });
  halfway({ title: 'You rule the beach!', text: `Queen Octavia is beaten${r.heat ? ` at mutation ${r.heat}` : ''}. ${c ? (first ? `${c.name} wears her crown now. ` : `${c.name} defends the crown. `) : ''}${crownsWord()} How far can this castle go?`, pics: [pic(Art.icon('crown'), 4), ...(c ? [pic(Art.captain(r.captain), 2)] : [])],
    facts: [['Time', clockText(Math.round(r.time))], ['Creatures beaten', r.kills], ['Charms', Object.values(r.mods[0]).reduce((a, b) => a + b, 0)], ['Your best', Math.max(Run.CROWN, myRuns()[0] ? myRuns()[0].levels : 0)]],
    go: 'Keep going', next: () => { mode = 'play'; runScene(); keepRun(); }, stop: 'Finish here', end: () => { const run = runCard(); dropRun(); record(run); Board.post(run); title(); openRun(); } });
}
const NEWS = ['', 'New: pick a power and a beach before your next run.', 'New: captains! Pick one before your next run. Each bends a rule.'];
/* Beating the right boss at the highest mutation opens the next one. */
function unlock() { const r = s.run; if (!r.foe.boss || (r.heat || 0) !== open || !Run.opens(open, r.level)) return ''; open++; store.set('mutations', open); return `Mutation ${open} is open: ${Run.MUTATIONS[open - 1].name}!`; }
function runOver() {
  const won = s.over.winner === 0, here = s; mode = 'over'; Sound.play(won ? 'win' : 'lose'); Sound.mood({ play: false, king: false });
  track(won ? 'run_level_won' : 'run_over', { mutation: s.run.heat || 0, level: s.run.level, captain: s.run.captain, cards: s.run.hand.length, _value: s.run.level });
  if (won) { mode = 'play'; keepRun(); mode = 'over'; cheer(s.run.foe.boss ? `${s.run.foe.name} is beaten!` : `Level ${s.run.level} is yours!`, unlock() || (Q.saved(s) ? `No charm bought: ${Q.saved(s)} extra sand dollars` : ''), 'won'); setTimeout(() => { if (s !== here || mode !== 'over') return; mode = 'play'; const queen = Q.crowned(s); Q.advance(s, sea()); posted(); foe = null; View.reset(); if (queen) crown(); else runScene(); keepRun(); }, 1900); return; }
  if (Q.canRetry(s)) { setTimeout(() => { if (s === here && mode === 'over') halfway({ title: 'One more try!', text: `${s.run.foe.name} washed your castle away. ${advice()}`, go: 'Fight again', next: () => { mode = 'play'; track('run_retry', { level: s.run.level }); Q.retry(s); foe = null; View.reset(); runScene(); keepRun(); }, stop: 'End the run', end: () => lost(here) }); }, 1900); return; }
  lost(here, 1900);
}
function lost(here, wait) {
  mode = 'over'; const had = stage(); dropRun(); const run = runCard(), place = record(run), news = NEWS[stage() > had ? stage() : 0], f = s.run.foe, sent = run.levels ? Board.post(run) : Promise.resolve('no');
  setTimeout(() => { if (s !== here || mode !== 'over') return;
    $('ovT').textContent = `You beat ${levelsWord(run.levels)}`; $('ovP').textContent = `${f.name} washed your castle away on level ${s.run.level}${s.run.heat ? `, mutation ${s.run.heat}` : ''}. ${advice()}${place === 0 && run.levels ? ' That is your best run yet.' : ''}`;
    $('ovShare').hidden = true; $('ovBottle').hidden = !run.levels || stage() < 2; $('again').classList.add('main'); $('ovBottle').textContent = 'Send it in a bottle'; $('ovBottle').onclick = () => { $('shareB').hidden = true; $('ovShare').hidden = !!(window.CrabApp && CrabApp.share); copyText($('shareT'), $('ovBottle'), bottleText(run)); }; $('ovStars').replaceChildren(); $('ovS').replaceChildren(...[['Time', clockText(run.secs)], ['Creatures beaten', s.run.kills], ['Charms', Object.values(s.run.mods[0]).reduce((a, b) => a + b, 0)], ['Your best', myRuns()[0].levels]].map(([k, v]) => { const d = el('div'); d.append(el('b', '', v), el('span', '', k)); return d; }));
    const deck = el('div', 'deck'); deck.append(...s.run.hand.map(k => { const e = el('div'); e.append(pic(Art.sprite(k, 0, 0), Art.SIZE[k][0] > 38 ? 1 : 1.34), pips(s.run.ranks[0][k])); return e; })); $('ovU').replaceChildren(...(news ? [el('p', 'news', news)] : []), deck);
    $('ovNext').hidden = true; $('again').textContent = 'Run again'; $('home').textContent = Board.state === 'on' ? 'Leaderboard' : 'Your best runs'; show('over');
    sent.then(r => { if (r === 'posted' && s === here) $('ovP').textContent += ' It is on the leaderboard.'; }); }, wait || 0);
}
/* With a run waiting, this shows that run. Setting up a new one opens every choice again, and the old run stays until the new one starts. */
let anew = false;
const waiting = () => (anew ? null : saved);
function openRun(setup) {
  anew = setup === true && !!saved; const l = myRuns(), old = waiting(); $('runGo').textContent = old ? `Continue level ${old.s.run.level} on ${Sim.beachOf(old.s.run.beach).name}` : 'Start the run'; $('runNew').hidden = !saved; $('runNew').textContent = anew ? `Keep my run on level ${saved.s.run.level}` : 'Set up a new run'; $('nickN').textContent = nick; drawCaps(); drawPows(); drawMuts(); drawCoast(); const all = stage() > 1; $('runP').hidden = !!(l.length || saved) && !anew; $('runP').textContent = anew ? `Starting a new run ends the one waiting on level ${saved.s.run.level}. Its score is kept.` : `Beat ${Run.CROWN} castles to win the crown. Pick an upgrade after each one. Damage to your castle carries over.`; $('capT').hidden = !all && !old; $('caps').hidden = $('capT').hidden; if (!all) $('muts').hidden = $('mutT').hidden = true; for (const e of document.querySelectorAll('#botH,#bot,.lists')) e.hidden = !all; drawBottles(); $('botSend').textContent = 'Send my best'; $('runB').textContent = l[0] ? `Best ${l[0].levels}` : ''; drawBoard(); show('runS');
}
/* A run keeps the captain it left with, so the choice only shows between runs. */
function drawCaps() {
  const old = waiting(), now = old ? old.s.run.captain : captain, c = now && Run.CAPTAINS[now]; $('caps').replaceChildren(...Object.entries(Run.CAPTAINS).map(([id, q]) => { const b = el('button', 'cap' + (id === now ? ' on' : '')), box = el('div', 'art'); box.append(pic(Art.captain(id), Art.SIZE[q.face][0] > 38 ? 1 : 1.67)); if (id in crowns) { const w = el('span', 'worn'); w.append(pic(Art.icon('crown'), 1), crowns[id] ? String(crowns[id]) : ''); b.append(w); } b.append(box, el('b', '', q.name.replace('Old ', ''))); b.disabled = !!old; b.setAttribute('aria-pressed', id === now);
    b.onclick = () => { Sound.boot(); Sound.play('tap'); captain = id; store.set('captain', id); drawCaps(); }; return b; }));
  $('capT').textContent = c ? `${old ? 'Captain ' : ''}${c.name}${old ? ':' : '.'} ${c.text}${old ? '' : now in crowns ? (crowns[now] ? ` Crowned at mutation ${crowns[now]}.` : ' Crowned.') : ` Beat level ${Run.CROWN} to win this captain a crown.`}` : 'This run set out before captains came along.';
}
const POWER_PIC = { bucket: 'mend', ball: 'ball', whistle: 'whistle', snack: 'snack', moon: 'moon' };
function drawPows() {
  const old = waiting(), now = old ? Sim.powerOf(old.s, 0) : power; $('pows').replaceChildren(...Object.entries(Run.POWERS).map(([id, q]) => { const b = el('button', id === now ? 'on' : ''); b.append(pic(Art.icon(POWER_PIC[id]), 2.67)); b.disabled = !!old; b.setAttribute('aria-pressed', id === now); b.setAttribute('aria-label', q.name);
    b.onclick = () => { Sound.boot(); Sound.play('tap'); power = id; store.set('power', id); drawPows(); }; return b; }));
  $('powT').replaceChildren(el('b', '', Run.POWERS[now].name + '. '), Run.POWERS[now].text);
}
/* How hard the next run is. Each mutation keeps the rules of the ones before it. */
function drawMuts() {
  const old = waiting(), now = old ? old.s.run.heat || 0 : heat, M = Run.MUTATIONS, on = M.slice(0, now); $('muts').hidden = !open;
  $('muts').replaceChildren(...[0, ...M.map((m, i) => i + 1)].map(n => { const b = el('button', n === now ? 'on' : '', n || 'None'); b.disabled = !!old || n > open; b.setAttribute('aria-pressed', n === now); b.setAttribute('aria-label', n ? `Mutation ${n}: ${M[n - 1].name}${n > open ? ', not open yet' : ''}` : 'No mutations'); b.onclick = () => { Sound.boot(); Sound.play('tap'); heat = n; store.set('mutation', n); drawMuts(); }; return b; }));
  const next = open < M.length ? (open ? `Beat the boss on level 8 at mutation ${open} to open mutation ${open + 1}.` : 'Beat Mudge on level 4 to open the first mutation, a harder kind of run.') : '';
  $('mutT').replaceChildren(...on.map(m => { const e = el('span'); e.append(el('b', '', m.name + '. '), m.text); return e; }), ...(!now && open ? [el('span', '', 'Each mutation adds a rule, makes opponents a little stronger and is worth 15% more score.')] : []), ...(next && (!open || now === open) && !old ? [el('span', 'next', next)] : [])); $('mutT').hidden = !$('mutT').firstChild;
}
function drawCoast() {
  $('coast').hidden = !!waiting(); $('coast').replaceChildren(...Sim.BEACHES.map(q => { const b = el('button', 'btn' + (q.id === beach ? ' on' : ''), q.name); b.setAttribute('aria-pressed', q.id === beach);
    b.onclick = () => { Sound.boot(); Sound.play('tap'); if (q.id === beach) return; beach = q.id; store.set('beach', beach); demo(); drawBeaches(); drawCoast(); }; return b; }));
}
function drawBoard() {
  const on = Board.state === 'on', mine = myRuns().map(r => ({ ...r, me: false })), list = on ? Board.rows : mine; $('brdT').textContent = on ? 'Leaderboard' : 'Your best runs';
  $('brdP').textContent = Board.state === 'loading' ? 'Looking for other players...' : list.length ? (on ? '' : 'Kept on this device.') : on ? 'Nobody is on the board yet. Beat a level to be first.' : 'Beat a level and your run shows up here.'; $('brdP').hidden = !$('brdP').textContent;
  if (!$('chs').firstChild) $('fus').replaceChildren(...Object.keys(Run.FUSIONS).map(id => fuseRow(id)));
  if (!$('chs').firstChild) $('chs').replaceChildren(...charmRows(Object.fromEntries(Object.keys(Run.CHARMS).map(k => [k, 1]))).filter(e => !e.classList.contains('fuse')));
  $('brd').replaceChildren(...list.filter(r => r.levels).map((r, i) => { const e = el('li', r.me ? 'me' : ''), h = el('span', 'team'); h.append(...(r.hand || []).slice(0, 5).map(k => pic(Art.sprite(k, 0, 0), Art.SIZE[k][0] > 38 ? 0.67 : 0.84))); e.append(el('b', '', i + 1), el('span', 'nm', r.name + (r.heat ? ` M${r.heat}` : '')), h, el('b', '', levelsWord(r.levels)), el('small', '', clockText(r.secs))); return e; }));
}
Board.onchange(() => { if (!$('runS').hidden) drawBoard(); }); Board.open();

/* ---------- hand ---------- */
const SHORT = { runner: 'Runner', turtle: 'Turtle', sponge: 'Sponge', boxer: 'Boxer', mantis: 'Mantis', decor: 'Decor' };
function buildHand() {
  const p = s.sides[0]; cards = []; step = null; point(null);
  const line = p.line || []; $('next').hidden = !line.length; if (line.length) $('next').replaceChildren('Next ', pic(Art.sprite(line[0], 0, 0), Art.SIZE[line[0]][0] > 38 ? 0.67 : 1));
  $('hand').replaceChildren(...Array.from({ length: 5 }, (_, i) => {
    const type = p.hand[i];
    if (!type) { const b = el('button', 'card empty'); b.append(el('small', '', s.run ? 'Empty' : Sim.GROW[i - 2].name)); b.disabled = true; return b; }
    const b = el('button', 'card'), d = U[type]; b.append(el('em'), spritePic(type), el('b', '', SHORT[type] || d.name), el('span', 'cost', Sim.cost(s, type, 0))); if (s.run && s.run.ranks[0][type] > 1) b.append(pips(s.run.ranks[0][type]));
    b.setAttribute('aria-label', `Send ${d.name}, ${Sim.cost(s, type)} shells. ${d.blurb} ${TIDE_WORD[d.tide]}.`); b.onclick = () => { if (b.held) { b.held = false; return; } order(type, b); }; hold(b, type); cards.push([type, b]); return b;
  }));
}
/* Holding a card tells what the creature does, without sending it. */
function hold(b, type) {
  let t = 0; const d = U[type], stop = () => clearTimeout(t);
  b.onpointerdown = () => { b.held = false; stop(); t = setTimeout(() => { b.held = true; done('hold'); say(`${d.name}: ${d.blurb} ${TIDE_WORD[d.tide]}.`, 4.5); }, 380); };
  b.onpointerup = b.onpointerleave = b.onpointercancel = stop; b.oncontextmenu = e => e.preventDefault();
}
function nope(b) { Sound.play('no'); b.classList.remove('nope'); void b.offsetWidth; b.classList.add('nope'); }
function order(type, b) {
  if (mode !== 'play' || paused) return; if (type === 'breakwater' && !Q.shows(s, 'wall')) return; const why = Sim.whyNot(s, 0, type);
  if (why) { nope(b); if (why === 'full') say(`The beach is full. ${Sim.CAP} creatures at most.`); if (why === 'empty') say('Send a creature first. The wall goes up in front of it.'); return; }
  Sim.send(s, 0, type); done(type === 'breakwater' ? 'wall' : type === (cards[0] && cards[0][0]) ? 'send' : 'more'); if (s.sides[0].line && s.sides[0].line.length) buildHand(); if (navigator.vibrate) navigator.vibrate(8);
}
/* Tapping the beach uses the power there, if it is one to aim. The button picks the best spot by itself. */
const NOT_NOW = { empty: 'Send some creatures first. The whistle makes them charge.', tide: 'The tide is already in.' };
function toss(x, y) {
  if (mode !== 'play' || paused) return; const why = Sim.noPower(s, 0, y); if (why) { if (why === 'wait') nope($('pailB')); return; }
  Sim.power(s, 0, x, y); done('use ' + Sim.powerOf(s, 0)); if (navigator.vibrate) navigator.vibrate(8);
}
function autoToss() {
  const p = Sim.aim(s, 0), why = Sim.noPower(s, 0, p ? p.y : Sim.MID); if (p && !why) { toss(p.x, p.y); return; } nope($('pailB'));
  if (why !== 'wait' && why !== 'over') say(NOT_NOW[why] || (s.units.some(u => u.side && u.type !== 'breakwater' && !Sim.hidden(u)) ? 'They are too close to their castle. Wait until they come out.' : 'No enemies on the beach yet.'), 2.5);
}
function openGrow() {
  if (s.run) { chest(); return; }
  if (mode !== 'play' || paused) return; if (!Sim.canGrow(s, 0)) { nope($('growB')); return; }
  const g = Sim.GROW[s.sides[0].tier]; paused = true; $('grT').textContent = 'Raise your ' + g.name;
  const opts = Sim.options(s, s.sides[0].tier); $('grC').className = opts.length > 2 ? 'three' : '';
  $('grC').replaceChildren(...opts.map((type, i) => { const d = U[type], b = el('button', 'pick'); const box = el('div', 'art'); box.append(pic(Art.sprite(type, 0, 0), ['oldclaw', 'fiddler', 'turtle'].includes(type) ? (opts.length > 2 ? 1.67 : 2) : 2.34));
    b.append(box, el('b', '', d.name), el('span', '', d.blurb), el('small', d.tide, TIDE_WORD[d.tide]), el('span', 'cost', d.cost));
    b.onclick = () => { done('grow'); Sim.grow(s, 0, i); paused = false; show(null); buildHand(); }; return b; }));
  Sound.play('tap'); show('grow');
}

/* ---------- words on the beach ---------- */
/* Big moments get a ribbon across the beach: a level begins or is won, a boss, two charms joining. */
let cheerT = 0;
function cheer(title, sub, kind) { const b = $('banner'); clearTimeout(cheerT); b.replaceChildren(el('b', '', title), ...(sub ? [el('span', '', sub)] : [])); b.className = kind || ''; b.hidden = true; void b.offsetWidth; b.hidden = false; cheerT = setTimeout(() => { b.hidden = true; }, sub && sub.length > 40 ? 3000 : 1600); }
/* Plays a one-off CSS animation again. */
function bump(e, cls) { e.classList.remove(cls); void e.offsetWidth; e.classList.add(cls); }
function say(text, secs) { const b = $('bubble'); b.textContent = text; b.classList.add('on'); bubbleT = secs || 3.2; }
function hint(id, text) { if (seen[id] || mode !== 'play') return; seen[id] = 1; store.set('hints', seen); say(text, 6); }
/* Things to do, taught where they are: the arrow points at the button until it is used, or the step has shown three times. */
let step = null, shownAt = {};
function done(id) { if (!seen[id]) { seen[id] = 1; store.set('hints', seen); } if (step && step.id === id) { step = null; point(null); bubbleT = Math.min(bubbleT, 0.3); } }
function point(e) {
  const a = $('arrow'); a.hidden = !e; for (const q of document.querySelectorAll('.aimed')) if (q !== e) q.classList.remove('aimed'); if (!e) return; e.classList.add('aimed'); const r = e.getBoundingClientRect(), box = $('app').getBoundingClientRect();
  a.style.left = r.left - box.left + r.width / 2 + 'px'; a.style.top = r.top - box.top + 'px'; a.classList.toggle('small', e.classList.contains('card'));
}
function coach(id, target, text) {
  if (seen[id] || step || !target || (shownAt[id] && clock - shownAt[id].t < 9)) return false; const n = shownAt[id] ? shownAt[id].n + 1 : 1; shownAt[id] = { t: clock, n };
  step = { id, target }; say(text, 6); if (n > 2) { seen[id] = 1; store.set('hints', seen); } return true;
}
let clock = 0;
const card = i => cards[i] && cards[i][1], can = type => !Sim.whyNot(s, 0, type), nameOf = i => U[cards[i][0]].name;
function hints() {
  const p = s.sides[0], t = s.tide; if (step && bubbleT <= 0) step = null; point(step && step.target); if (step || bubbleT > 0) return;
  if (!p.stats.sent) { if (s.t > 0.8) coach('send', card(0), `Tap ${nameOf(0)} to send ${s.run || day ? 'it' : 'a crab'} out. Knock down the far castle!`) || (s.t > 14 && say(`Tap ${nameOf(0)} to send it up the beach.`, 4)); return; }
  if (p.line && p.line.length) hint('line', 'You have more than five cards now. The one coming up next shows on the left.'); if (bubbleT > 0) return;
  if (cards[1] && s.t > 4 && can(cards[1][0]) && coach('more', card(1), `Now try ${nameOf(1)}. New shells keep coming in, so keep sending.`)) return;
  const id = Sim.powerOf(s, 0), pow = Run.POWERS[id], spot = s.t > 9 && !Sim.noPower(s, 0, Sim.MID) && Sim.aim(s, 0), crowd = s.run && s.run.guide && s.run.level === 1 ? 0 : 1; if (spot && spot.n > crowd && coach('use ' + id, $('pailB'), pow.tap)) return;
  if (t.phase === 'low' && t.left < 5 && t.n > 0 && Q.shows(s, 'wall') && !(s.run && Q.noWall(s, 0)) && Sim.whyNot(s, 0, 'breakwater') === null && coach('wall', $('wallB'), 'The tide is coming. A Breakwater shelters the creatures behind it.')) return;
  if (s.run && Q.canChest(s) && s.t > 12 && coach('chest', $('growB'), 'You can spend shells on one charm in every fight.')) return;
  if (Sim.canGrow(s, 0) && coach('grow', $('growB'), 'Grow your castle to pick a new creature.')) return;
  if (t.phase === 'low' && t.left < 9) hint('tide', s.rules.rip ? 'The arrows show which way the current will drag small creatures.' : 'High tide soon! Small creatures between the dashed lines get dragged home.');
  else if (seen['use ' + id] && pow.hint && !seen['aim ' + id] && s.t > 18) hint('aim ' + id, pow.hint);
  else if (t.phase === 'low' && t.n > 0 && s.loot.length > 5) hint('loot', 'The tide left shells. Your creatures pick them up as they walk.');
  else if (Sim.isKing(s) && t.left < 14) hint('king', 'King tide! It batters both castles.');
  else if (s.t > 40 && s.run && s.run.level > 1) hint('hold', 'Hold a card to see what that creature does.');
}
function react() {
  for (const e of s.ev) {
    if (mode === 'title') continue;
    if (e.k === 'send') Sound.play(e.type === 'breakwater' ? 'wood' : e.side ? 'drop' : 'send');
    else if (e.k === 'throw' || e.k === 'soak') { Sound.play(e.k); if (e.k === 'soak' && !e.side && e.n > 2) say(`${e.n} soaked!`, 1.4); }
    else if (e.k === 'power') { Sound.play({ ball: 'roll', whistle: 'whistle', snack: 'treat', moon: 'gust' }[e.id]); say({ ball: 'Look out below!', whistle: 'Everybody charge!', snack: 'Ice cream! They stop fighting.', moon: 'You called the tide in!' }[e.id], 1.6); }
    else if (e.k === 'grow') { Sound.play('grow'); if (e.side) say(`${rival.name} grew a ${Sim.GROW[s.sides[1].tier - 1].name}. ${U[e.type].name} joins their side.`, 3.5); Sound.mood({ level: Math.max(s.sides[0].tier, s.sides[1].tier) }); }
    else if (e.k === 'rise') { Sound.play(e.king ? 'king' : 'rise'); if (e.king) Sound.mood({ king: true }); }
    else if (e.k === 'hit') Sound.play(e.type === 'squirt' || e.type === 'jet' ? 'drop' : 'hit');
    else if (e.k === 'pick') { if (!e.side) { Sound.play('pick'); bump($('purse'), 'bump'); } }
    else if (['boom', 'wall', 'die', 'swept', 'gull', 'heal', 'crack', 'snatch', 'zap'].includes(e.k)) Sound.play(e.k);
    else if (e.k === 'chosen1') { Sound.play('grow'); if (!e.side) say('The chosen one! Keep it close to the fight and it grows.', 3); }
    else if (e.k === 'bigger') Sound.play('heal'); else if (e.k === 'house') Sound.play('pick');
    else if (e.k === 'tell') { Sound.play('tell'); say(`${Sim.BOSS[e.kind].name}! ${Sim.BOSS[e.kind].text}`, 2.6); }
    else if (e.k === 'boss-in') { Sound.play('king'); cheer(`${rival.name} joins the fight!`, 'Beat them back and finish the castle.', 'boss'); }
    else if (e.k === 'rally') { Sound.play('grow'); say(e.side ? 'Three defenders rush out!' : 'Three friends rush out to help!', 3); }
    else if (e.k === 'boss') { if (e.kind !== 'brack') Sound.play(e.kind === 'gale' ? 'gust' : 'mud'); }
    else if (e.k === 'over') finish();
  }
}

/* ---------- top and bottom bars ---------- */
let beckon = 0;
const txt = (id, v) => { const e = $(id); if (e.textContent !== v) e.textContent = v; };
function hud() {
  if (mode === 'title') return;
  for (const i of [0, 1]) { const p = s.sides[i]; const w = Math.max(0, p.hp / p.max * 100) + '%'; $('hp' + i).style.width = w; $('hp' + i).previousElementSibling.style.width = w; txt('hn' + i, String(Math.ceil(p.hp))); }
  $('stage').classList.toggle('low', mode === 'play' && !s.over && s.sides[0].hp < s.sides[0].max * 0.3);
  const t = s.tide, king = Sim.isKing(s), T = Sim.TIDE;
  txt('tideN', t.phase === 'low' ? String(Math.ceil(t.left)) : t.phase === 'ebb' ? 'Ebb' : 'High'); txt('tideL', king ? 'King tide' : 'Tide');
  $('tide').classList.toggle('warn', t.phase === 'rise' || t.phase === 'hold' || (t.phase === 'low' && t.left < T.warn)); $('tide').classList.toggle('king', king);
  $('tideF').style.height = (t.phase === 'low' ? Math.max(0, 100 * (1 - t.left / s.rules.low)) : 100) + '%';
  const n = Sim.count(s, 0); $('crowd').hidden = n < Sim.CAP - 4; $('crowd').classList.toggle('full', n >= Sim.CAP); txt('crowd', `${n}/${Sim.CAP}`);
  const p = s.sides[0]; txt('shells', String(Math.floor(p.shells))); txt('rate', '+' + (s.run ? Q.income(s, 0) : Sim.INCOME.base + Sim.INCOME.tier * p.tier).toFixed(1) + '/s');
  const state = (b, type) => { const d = U[type], cd = Math.max(0, p.cds[type] || 0), poor = p.shells < Sim.cost(s, type, 0) || (type === 'breakwater' && Sim.whyNot(s, 0, type) === 'empty'), up = !poor && !cd; if (up && b.up === false) bump(b, 'up'); b.up = up; b.classList.toggle('poor', poor); b.querySelector('em').style.height = Math.min(100, cd / d.cd * 100) + '%'; };
  const rest = Sim.rest(s, 0), owe = Math.max(0, p.bucket || 0), spare = Sim.spare(s, 0), pail = Math.max(0, owe - spare) / rest; $('pailB').classList.toggle('ready', !pail); $('pailB').classList.toggle('twice', spare > 0 && !owe); if (!pail && --beckon < 0) { beckon = 12; const a = mode === 'play' && !paused && !Sim.noPower(s, 0, Sim.MID) && Sim.aim(s, 0); $('pailB').classList.toggle('go', !!a && a.n > 1); } $('pailB').firstChild.style.height = Math.min(100, pail * 100) + '%';
  for (const [type, b] of cards) state(b, type); state($('wallB'), 'breakwater');
  const gb = $('growB'); txt('grW', s.run ? 'Once a level' : 'Grow castle');
  if (s.run) { const c = Q.chestCost(s), used = !!s.run.chest; gb.classList.toggle('ready', Q.canChest(s)); txt('grN', used ? 'Charm bought' : 'Buy a charm'); txt('grK', used ? '' : String(c)); $('grK').hidden = used; $('grF').style.width = used ? '100%' : Math.min(100, p.shells / c * 100) + '%'; return; }
  const g = Sim.GROW[p.tier]; gb.classList.toggle('ready', !!g && p.shells >= Sim.growCost(s, 0));
  txt('grN', g ? g.name : 'Fully grown'); txt('grK', g ? String(Sim.growCost(s, 0)) : ''); $('grK').hidden = !g; $('grF').style.width = g ? Math.min(100, p.shells / Sim.growCost(s, 0) * 100) + '%' : '100%';
}

function tick(now) {
  requestAnimationFrame(tick); const dt = Math.min(0.1, (now - lastT) / 1000 || 0); lastT = now;
  if (!paused) {
    acc += dt * (mode === 'play' ? speed : 1);
    while (acc >= Sim.DT) { acc -= Sim.DT; if (me) Sim.think(s, 0, me); if (foe) Sim.think(s, 1, foe); Sim.step(s); View.events(s); react(); s.ev.length = 0; }
    if (mode === 'title' && s.over && s.over.age > 3) demo();
    if (mode === 'play' && s.run && (keepT += dt) > 2) { keepT = 0; keepRun(); }
    if (mode === 'play') { clock += dt; hints(); if (bubbleT > 0 && (bubbleT -= dt) <= 0) $('bubble').classList.remove('on'); }
  }
  View.draw(s, paused ? 0 : dt); hud(); Sound.surf(paused ? -10 : s.tide.level);
}

/* ---------- wiring ---------- */
$('logo').append(pic(Art.logo('AGE OF', 3), 2), pic(Art.logo('CRAB', 6), 2), pic(Art.sprite('oldclaw', 0, 0), 2)); $('wallB').prepend(spritePic('breakwater')); $('shellI').append(pic(Art.bit('shell0'), 2)); $('tideI').append(pic(Art.icon('wave'), 1.34));
document.querySelectorAll('.cost,#grK').forEach(e => e.classList.add('cost'));
const tapped = f => () => { Sound.boot(); Sound.play('tap'); f(); };
$('qGo').onclick = tapped(() => start(met)); $('qNew').onclick = tapped(() => openQuick(true)); $('toRun').onclick = tapped(() => { if (stage()) openRun(); else startRun(saved, true); }); $('runGo').onclick = tapped(() => { if (waiting()) { startRun(saved); return; } if (saved) { s = saved.s; const run = runCard(); if (run.levels) { record(run); Board.post(run); } dropRun(); } startRun(null, store.get('lesson', false)); }); $('nickB').onclick = tapped(() => { nick = Run.handle(Math.random); store.set('nick', nick); $('nickN').textContent = nick; });
$('botSend').onclick = tapped(() => copyText($('botT'), $('botSend'), bottleText(myRuns().find(r => r.ranks && r.levels))));
$('botAsk').onclick = tapped(() => { $('botT').hidden = true; $('botF').hidden = !$('botF').hidden; if (!$('botF').hidden) $('botI').focus(); });
$('botF').onsubmit = e => { e.preventDefault(); const b = Run.unpack($('botI').value); if (!b) { Sound.play('no'); $('botP').textContent = 'No bottle in that text. Copy the whole message and try again.'; return; } $('botI').value = ''; const code = Run.pack(b); if (!mail.some(m => Run.pack(m) === code)) mail = [b, ...mail].slice(0, 12); store.set('mail', mail); Sound.play('pick'); drawBottles(); };
$('runNew').onclick = tapped(() => { openRun(!anew); $('runM').scrollTop = $('runS').scrollTop = 0; });
$('vsGo').onclick = tapped(() => { Q.ready(s); foe = Sim.brain(s.run.foe); runScene(); keepRun(); cheer(`Level ${s.run.level}`, s.run.foe.boss ? `Boss: ${s.run.foe.name}` : s.run.foe.name, s.run.foe.boss ? 'boss' : ''); });
$('pailB').onclick = () => { if (mode === 'play' && !paused) autoToss(); };
$('sea').addEventListener('pointerdown', e => { if (!Run.POWERS[Sim.powerOf(s, 0)].aim) return; const q = View.at(e.clientX, e.clientY); toss(q.x, q.y); });
$('growB').onclick = openGrow; $('wallB').onclick = () => order('breakwater', $('wallB'));
$('pauseB').onclick = () => { Sound.play('tap'); pause(true); }; $('resume').onclick = () => pause(false);
$('restart').onclick = () => start(rival, day); $('quit').onclick = $('vsNo').onclick = () => { keepRun(); title(); }; 
const leave = to => { title(); to(); }; $('again').onclick = () => (s.run ? leave(openRun) : start(rival, day)); $('home').onclick = () => (mid ? endHalf().end() : leave(s.run ? () => { openRun(); $('brdT').scrollIntoView(); } : day ? openDaily : () => openQuick(true))); $('ovNext').onclick = () => { if (mid) { endHalf().next(); return; } leave(() => openQuick(true)); };
$('toQuick').onclick = tapped(() => openQuick()); $('toBook').onclick = openBook; $('toDaily').onclick = openDaily;
$('shareB').onclick = () => { if (window.CrabApp && CrabApp.share) { CrabApp.share($('shareT').textContent); return; } const done = t => { $('shareB').textContent = t; }; try { navigator.clipboard.writeText($('shareT').textContent).then(() => done('Copied'), () => done('Hold the text to copy it')); } catch { done('Hold the text to copy it'); } };
$('wallB').querySelector('.cost').id = 'wallC';
document.querySelectorAll('.home').forEach(b => { b.onclick = () => title(); });
$('later').onclick = () => { paused = false; show(null); };
const speedText = () => { $('speedB').textContent = speed + 'x'; $('speedB').setAttribute('aria-label', 'Game speed ' + speed + ' times'); }; $('speedB').onclick = () => { speed = speed === 1 ? 2 : 1; speedText(); Sound.play('tap'); }; speedText();
const soundText = () => document.querySelectorAll('.snd').forEach(b => { b.textContent = Sound.on ? 'Sound on' : 'Sound off'; });
document.querySelectorAll('.snd').forEach(b => { b.onclick = () => { Sound.boot(); store.set('sound', Sound.toggle()); soundText(); }; }); Sound.toggle(store.get('sound', true)); soundText();
$('help').onclick = () => { seen = {}; shownAt = {}; store.set('hints', seen); store.set('lesson', true); $('help').textContent = 'On for the next run'; };
addEventListener('keydown', e => { if (e.repeat || e.metaKey || e.ctrlKey) return; const k = e.key.toLowerCase();
  if (k === 'escape' || k === 'p') { if (!$('grow').hidden) $('later').click(); else pause(!paused); } else if (mode === 'play' && !paused) { if (cards[+k - 1]) cards[+k - 1][1].click(); if (k === 'g') openGrow(); if (k === 'v') autoToss(); if (k === 'b') $('wallB').click(); } });
document.addEventListener('visibilitychange', () => { Sound.hush(document.hidden); if (document.hidden) { pause(true); keepRun(); } });
document.addEventListener('dblclick', e => e.preventDefault());
new ResizeObserver(() => { View.layout($('sea'), $('stage')); }).observe($('stage')); View.layout($('sea'), $('stage'));

/* A new version of the page must not cost anyone their match. */
function boot(d) {
  track('app_open', { firstBoot: !['coast', 'runs', 'run', 'quick'].some(k => localStorage.getItem('crabweb.' + k)) });
  if (d && d.run && d.run.s) saved = modern(d.run); // the browser can lag behind on what was just stored
  if (d && d.run && saved) { startRun(saved); requestAnimationFrame(tick); return; }
  const who = d && d.s && d.s.v === 2 && !d.beachId && !d.s.boss && (d.rival && d.rival.name ? d.rival : Sim.RIVALS.find(r => r.id === d.rival)); // a match on the old coast has nowhere to go back to
  if (who) { start(who, d.day); ({ s, foe } = modern(d)); buildHand(); pause(true); } else title();
  requestAnimationFrame(tick);
}
const hot = window.claude && window.claude.hot;
if (hot && hot.snapshot) hot.snapshot(() => (mode === 'play' && s.run ? (keepRun(), { run: saved }) : mode === 'play' && !s.over ? { s, foe, rival: rival.id === 'bot' ? rival : rival.id, day } : {}));
window.Wrackline = { get s() { return s; }, get mode() { return mode; }, set speed(v) { speed = v; } };
if (hot && hot.ready) hot.ready(boot); else boot(hot && hot.data);
}

;
/* What only the web demo has: one button to play, a stop after three castles, and the way to the App Store.
   scripts/build-web.mjs adds it after main.js. The game itself is unchanged; this watches its screens and presses its buttons. */
{
const $ = id => document.getElementById(id), LAST = 3, PRE = 'crabweb.', G = window.Wrackline;
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const pic = (c, k) => { const e = el('canvas'); e.width = c.width; e.height = c.height; e.getContext('2d').drawImage(c, 0, 0); e.style.width = c.width * k + 'px'; e.setAttribute('aria-hidden', 'true'); return e; };
const read = k => { try { return JSON.parse(localStorage.getItem(PRE + k)); } catch { return null; } }, drop = k => { try { localStorage.removeItem(PRE + k); } catch { /* blocked */ } };
const track = (e, p) => { try { DemoStats.track(e, p || {}); } catch { /* never break the game */ } };
const castles = n => `${n} ${n === 1 ? 'castle' : 'castles'}`;

/* Every way to the App Store counts as a tap from its own place. */
for (const a of document.querySelectorAll('a.store')) a.addEventListener('click', () => { track('store_tap', { place: a.dataset.place, level: G.s.run ? G.s.run.level : 0 }); try { DemoStats.flush(true); } catch { /* offline */ } });
$('vsNo').before($('vsStore')); $('build').after($('pzStore'));

/* ---------- the end: after the third castle, or when yours falls ---------- */
const end = $('end'), under = ['take', 'stall', 'vs', 'over', 'title'];
function finish(won) {
  if (!end.hidden) return; const n = won ? LAST : Math.max(0, (G.s.run ? G.s.run.level : 1) - 1);
  $('endT').textContent = won ? 'Mudge is next!' : 'Your castle washed away';
  $('endP').textContent = won ? `You beat ${castles(LAST)}, and that is the whole demo. Mudge the boss holds level 4 in the full game.` : `${n ? `You beat ${castles(n)}. ` : ''}Every run brings different creatures and opponents.`;
  $('endArt').replaceChildren(pic(Art.sprite(won ? 'bmudge' : 'nipper', won ? 1 : 0, 0, won), 2.67));
  $('endAgain').textContent = won ? 'Play the demo again' : 'Try again'; end.classList.toggle('lost', !won);
  for (const id of under) $(id).inert = true;
  end.hidden = false; end.classList.add('calm'); setTimeout(() => end.classList.remove('calm'), 650); end.focus({ preventScroll: true }); track('demo_end', { won, beaten: n, _value: n });
}
/* A new guided run, through the game's own "Set up a new run" when one is still waiting. */
function again() {
  Sound.boot(); Sound.play('tap'); try { localStorage.setItem(PRE + 'lesson', 'true'); } catch { /* the hints stay off */ } drop('runs');
  for (const id of under) $(id).inert = false; end.hidden = true; track('demo_again');
  if (!$('take').hidden || !$('vs').hidden || !$('stall').hidden) $('vsNo').click(); // back to the title
  if (read('run')) { $('runNew').click(); if (!/^Keep/.test($('runNew').textContent)) $('runNew').click(); }
  $('runGo').click(); drop('runs');
}
$('endAgain').onclick = again;
$('nU').textContent = Run.UNIT_KEYS.length; $('nC').textContent = Run.CHARM_KEYS.length; $('nP').textContent = Object.keys(Run.CAPTAINS).length;
if (!/iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent)) document.body.dataset.phone = 'other';

function look() {
  const s = G.s, up = id => !$(id).hidden; if (!end.hidden || !s || !s.run) return;
  if (up('over')) { if (!$('over').dataset.mid) finish(false); return; }
  if (s.run.level > LAST) { if (up('take') || up('stall') || up('vs')) finish(true); return; }
  if (up('vs') && s.run.level === 1) $('vsGo').click(); // the first opponent needs no introduction
}
const eye = new MutationObserver(look); for (const id of ['take', 'stall', 'vs', 'over']) eye.observe($(id), { attributes: true, attributeFilter: ['hidden', 'data-mid'] });

/* The menu is always the first-time one: a single button. A demo that is already over shows its end again. */
$('toRun').addEventListener('click', e => {
  drop('runs'); const run = read('run'); if (run && run.s && run.s.run && run.s.run.level > LAST) { e.stopImmediatePropagation(); finish(true); }
}, true);
}
