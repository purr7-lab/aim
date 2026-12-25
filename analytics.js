/* ============================================================================
   PURR7 LAB · ТРЕКЕР ТЕЛЕМЕТРИИ, МОДЕРАЦИИ И LIVE-КОНТРОЛЯ (analytics.js)
   ----------------------------------------------------------------------------
   ПОДКЛЮЧЕНИЕ В ОСНОВНОЙ index.html ОДНОЙ СТРОКОЙ ПЕРЕД закрывающим тегом body:
       подключите файл analytics.js одной строкой в конец index.html перед закрывающим тегом body
   Никаких правок в index.html больше не требуется. Трекер сам подключает
   официальный Firebase JS SDK с gstatic.com, перехватывает запуски, итоги
   режимов и дуэлей, не мешает игре и не падает без интернета.

   ─────────────────── ШАГ 1: НАСТРОЙКА FIREBASE ───────────────────
   1. Создайте бесплатный проект https://console.firebase.google.com →
      Project settings → Your apps → Add app (Web) и скопируйте настройки
      в FIREBASE_CONFIG ниже уже вставлены настройки проекта purr7-lab.
   2. Authentication → включите Email/Password и добавьте админа.
   3. Firestore Database → создайте базу и опубликуйте правила из
      firestore.rules (они же лежат в шапке admin.html).
   ⚠ Секретных ключей в проекте нет: доступ закрыт Firebase Auth и Rules.
   ============================================================================ */
(function () {
  'use strict';
  if (window.__purr7Analytics) return;

  /* ──── КОНФИГУРАЦИЯ FIREBASE (уже заполнена, совпадает с admin.html) ──── */
  var FIREBASE_CONFIG = {
    apiKey: "AIzaSyC2m-K_M7h_eeIDIwcMQ8tB-82QV2n3xUg",
    authDomain: "purr7-lab.firebaseapp.com",
    projectId: "purr7-lab",
    storageBucket: "purr7-lab.firebasestorage.app",
    messagingSenderId: "658404310605",
    appId: "1:658404310605:web:46220e2c7fb286d8fce604"
  };
  var SDK_VERSION = '10.14.1';
  var SDK_BASE = 'https://www.gstatic.com/firebasejs/' + SDK_VERSION + '/';

  var isCfg = function () {
    return !!(FIREBASE_CONFIG.apiKey && FIREBASE_CONFIG.projectId && FIREBASE_CONFIG.appId);
  };
  var fbDb = null, sdkPromise = null;
  function loadSdkScript(src) {
    return new Promise(function (resolve, reject) {
      var el = document.createElement('script');
      el.src = src; el.async = true;
      el.onload = resolve;
      el.onerror = function () { reject(new Error('SDK load failed: ' + src)); };
      (document.head || document.documentElement).appendChild(el);
    });
  }
  function getDb() {
    if (!isCfg()) return Promise.resolve(null);
    if (fbDb) return Promise.resolve(fbDb);
    if (!sdkPromise) {
      sdkPromise = loadSdkScript(SDK_BASE + 'firebase-app-compat.js')
        .then(function () { return loadSdkScript(SDK_BASE + 'firebase-firestore-compat.js'); })
        .then(function () {
          if (!window.firebase) throw new Error('Firebase SDK unavailable');
          if (!window.firebase.apps.length) window.firebase.initializeApp(FIREBASE_CONFIG);
          fbDb = window.firebase.firestore();
          return fbDb;
        }).catch(function (e) { sdkPromise = null; throw e; });
    }
    return new Promise(function (resolve, reject) {
      var done = false, t = setTimeout(function () {
        if (!done) { done = true; reject(new Error('Firebase SDK timeout')); }
      }, 10000);
      sdkPromise.then(function (db) { if (!done) { done = true; clearTimeout(t); resolve(db); } },
        function (e) { if (!done) { done = true; clearTimeout(t); reject(e); } });
    });
  }

  var OPT = {
    COLLECTION: 'purr7_events',
    FLUSH_MS: 6000,          // автоотправка пачки
    MAX_QUEUE: 120,          // лимит офлайн-очереди в localStorage
    HEARTBEAT_MS: 45000,     // периодическая отметка активной сессии
    GEO_TIMEOUT_MS: 2200,    // таймаут GeoIP, игра его не ждёт
    GEO_TTL_MS: 6 * 3600e3,  // кэш геоданных
    GEO_PRIMARY: 'https://ipwho.is/',
    GEO_FALLBACK: 'https://ipapi.co/json/',
    BANS_COL: 'purr7_bans',
    CONFIG_COL: 'purr7_config',
    REPORTS_COL: 'purr7_reports',
    CONTROL_CACHE_MS: 12000,     // кэш конфига/банов
    ERROR_COOLDOWN_MS: 20000,    // не спамить один и тот же JS-ошибкой
    MAX_ERRORS: 20,              // лимит авто-репортов за сессию
    DEBUG: false
  };

  /* ─────────────── служебные утилиты (полностью изолированы) ─────────────── */
  var VKEY = 'purr7.analytics.visitor';
  var PKEY = 'purr7.analytics.player';
  var VISITS_KEY = 'purr7.analytics.visits';
  var QKEY = 'purr7.analytics.queue';
  var GEOKEY = 'purr7.analytics.geo';
  var FPKEY = 'purr7.analytics.device_fp';
  var REPKEY = 'purr7.analytics.reports';
  var NICKKEY = 'purr7.analytics.nick';
  var NICKHISTKEY = 'purr7.analytics.nick_history';
  var CTRLKEY = 'purr7.analytics.control';
  var blocked = false, duelsBanned = false, currentBan = null, currentCfg = null;
  var lastControlAt = 0, fpsAvg = 0, fpsMin = 0, fpsFrames = 0, fpsStamp = Date.now();
  var errorCount = 0, lastErrorAt = 0, lastErrorSig = '';
  var boot = Date.now();
  var activeMs = 0;
  var lastTick = Date.now();
  var pageHidden = document.hidden === true;
  var lastMode = null;
  var lastResultAt = 0;
  var flushing = false;

  function safe(fn) {
    try { return fn(); } catch (e) { if (OPT.DEBUG) console.warn('[PURR7 Analytics]', e); }
  }
  function log() {
    if (OPT.DEBUG && arguments.length) console.log.apply(console, ['[PURR7 Analytics]'].concat([].slice.call(arguments)));
  }
  function randId() {
    try { if (crypto && crypto.randomUUID) return crypto.randomUUID(); } catch (e) {}
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = Math.random() * 16 | 0, v = c === 'x' ? r : (r & 3 | 8);
      return v.toString(16);
    });
  }
  function lsGet(k, def) {
    try { var v = localStorage.getItem(k); return v === null ? def : JSON.parse(v); } catch (e) { return def; }
  }
  function lsSet(k, v) { safe(function () { localStorage.setItem(k, JSON.stringify(v)); }); }
  function num(v) {
    var n = typeof v === 'number' ? v : parseFloat(String(v == null ? '' : v).replace(',', '.'));
    return isFinite(n) ? Math.round(n * 100) / 100 : null;
  }
  function pctOf(a, b) { return b > 0 ? Math.round(a / b * 1000) / 10 : null; }
  function clean(s, max) {
    return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max || 80);
  }
  function byId(id) { return document.getElementById(id); }
  function flagOf(cc) {
    if (!cc || cc.length !== 2 || !/^[A-Za-z]{2}$/.test(cc)) return '';
    return String.fromCodePoint.apply(String, [].map.call(cc.toUpperCase(), function (c) { return 127397 + c.charCodeAt(0); }));
  }

  /* ───────────Post visitor: постоянный ID и счётчик визитов ─────────── */
  var visitorId = lsGet(VKEY, null);
  if (!visitorId || typeof visitorId !== 'string') {
    visitorId = lsGet(PKEY, null) || randId(); // миграция старых установок
    lsSet(VKEY, visitorId);
  }
  lsSet(PKEY, visitorId); // player_id === visitor_id для совместимости
  var visitCount = (parseInt(lsGet(VISITS_KEY, 0), 10) || 0) + 1;
  lsSet(VISITS_KEY, visitCount);
  var sessionId = randId();

  /* ─────────────── читаемый уникальный никнейм на основе visitor_id ─────────────── */
  var NICK_PREFIXES = ['Agent', 'Pilot', 'Ranger', 'Hunter', 'Vortex', 'Phantom',
    'Nova', 'Vector', 'Cipher', 'Falcon', 'Spectre', 'Striker'];
  function autoNickOf(id) {
    var h = hash32('nick|' + id);
    var num = (parseInt(h.slice(0, 5), 16) % 90000) + 10000;
    var pi = parseInt(hash32('prefix|' + id).slice(0, 4), 16) % NICK_PREFIXES.length;
    return NICK_PREFIXES[pi] + '_' + num;
  }
  function parseStoredStr(raw) {
    if (raw == null) return '';
    try { var v = JSON.parse(raw); return typeof v === 'string' ? v : String(raw); }
    catch (e) { return String(raw); }
  }
  var autoNickValue = autoNickOf(visitorId);
  var currentNick = clean(lsGet(NICKKEY, ''), 24) || autoNickValue;
  var nickHistory = lsGet(NICKHISTKEY, []);
  nickHistory = Array.isArray(nickHistory) ? nickHistory.filter(function (x) { return typeof x === 'string'; }).slice(-30) : [];
  function rememberNick(nick) {
    if (nickHistory[nickHistory.length - 1] !== nick) {
      nickHistory.push(nick);
      if (nickHistory.length > 30) nickHistory = nickHistory.slice(-30);
      lsSet(NICKHISTKEY, nickHistory);
    }
  }
  if (!nickHistory.length) rememberNick(currentNick);
  function readGameNick() {
    var raw = '';
    try { raw = localStorage.getItem('aimrange.nick'); } catch (e) {}
    return clean(parseStoredStr(raw), 24);
  }
  function syncNick() {
    var own = readGameNick();
    var next = clean(own || lsGet(NICKKEY, ''), 24) || autoNickValue;
    if (next !== currentNick) {
      currentNick = next;
      lsSet(NICKKEY, next);
      rememberNick(next);
    }
    if (typeof profile !== 'undefined' && profile) {
      profile.nick = currentNick;
      profile.nick_history = nickHistory.slice(-20);
    }
    return currentNick;
  }
  lsSet(NICKKEY, currentNick);

  /* ──────────────────────── браузер, ОС, железо ───────────────────────── */
  function browserInfo() {
    var ua = navigator.userAgent || '';
    var pairs = [
      [/YaBrowser\/([\d.]+)/, 'Yandex Browser'],
      [/Brave Chrome\/([\d.]+)|Brave\/([\d.]+)/, 'Brave'],
      [/Vivaldi\/([\d.]+)/, 'Vivaldi'],
      [/OPR\/([\d.]+)|Opera\/([\d.]+)/, 'Opera'],
      [/Edg\/([\d.]+)|EdgA\/([\d.]+)/, 'Edge'],
      [/SamsungBrowser\/([\d.]+)/, 'Samsung Internet'],
      [/Firefox\/([\d.]+)|FxiOS\/([\d.]+)/, 'Firefox'],
      [/Chrome\/([\d.]+)|CriOS\/([\d.]+)/, 'Chrome'],
      [/Version\/([\d.]+).*Safari/, 'Safari']
    ];
    for (var i = 0; i < pairs.length; i++) {
      var m = ua.match(pairs[i][0]);
      if (m) {
        var ver = '';
        for (var j = 1; j < m.length; j++) if (m[j]) { ver = m[j].split('.')[0]; break; }
        return { name: pairs[i][1], version: ver };
      }
    }
    return { name: 'Другой браузер', version: '' };
  }
  function osFromUA() {
    var ua = navigator.userAgent || '';
    if (/Windows NT/i.test(ua)) {
      var m = ua.match(/Windows NT (\d+\.\d+)/);
      return { name: 'Windows 10/11', version: m ? m[1] : '', major: m ? parseInt(m[1], 10) : 10 };
    }
    if (/Android/i.test(ua)) {
      var a = ua.match(/Android ([\d.]+)/);
      return { name: 'Android', version: a ? a[1] : '', major: 0 };
    }
    if (/iPhone|iPad|iPod/i.test(ua)) {
      var i = ua.match(/OS ([\d_]+)/);
      return { name: 'iOS', version: i ? i[1].replace(/_/g, '.') : '', major: 0 };
    }
    if (/Mac OS X|Macintosh/i.test(ua)) {
      var mx = ua.match(/Mac OS X ([\d_]+)/);
      return { name: 'macOS', version: mx ? mx[1].replace(/_/g, '.') : '', major: 0 };
    }
    if (/CrOS/i.test(ua)) return { name: 'ChromeOS', version: '', major: 0 };
    if (/Linux/i.test(ua)) return { name: 'Linux', version: '', major: 0 };
    return { name: 'Другая ОС', version: '', major: 0 };
  }
  function deviceType() {
    var ua = navigator.userAgent || '';
    var uadMobile = (navigator.userAgentData && navigator.userAgentData.mobile) === true;
    if (/iPad|Tablet/i.test(ua) || (uadMobile && /Macintosh/i.test(ua))) return 'Tablet';
    if (/Mobile|Android.*iPhone|Windows Phone/i.test(ua) || uadMobile) return 'Mobile';
    return 'Desktop';
  }
  var br = browserInfo();
  var osi = osFromUA();
  var dpr = Math.round((window.devicePixelRatio || 1) * 100) / 100;
  var tz = '';
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) {}

  /* ───────────── видеокарта и комбинированный цифровой отпечаток ───────────── */
  function gpuInfo() {
    var out = '';
    try {
      var cv = document.createElement('canvas');
      var gl = cv.getContext('webgl2') || cv.getContext('webgl') || cv.getContext('experimental-webgl');
      if (gl) {
        var ext = gl.getExtension('WEBGL_debug_renderer_info');
        out = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '') : '';
        if (!out) out = String(gl.getParameter(gl.RENDERER) || '');
        var lose = gl.getExtension('WEBGL_lose_context');
        if (lose) lose.loseContext();
      }
    } catch (e) {}
    return clean(out, 140) || 'WebGL недоступен';
  }
  function hash32(str) {
    var h = 2166136261, s = String(str || '');
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = (h * 16777619) >>> 0;
    }
    return ('00000000' + h.toString(16)).slice(-8);
  }
  var gpu = gpuInfo();
  var deviceHash = lsGet(FPKEY, null);
  if (!deviceHash || typeof deviceHash !== 'string') {
    deviceHash = hash32([visitorId, gpu, (screen.width || 0) + 'x' + (screen.height || 0), tz].join('|'));
    lsSet(FPKEY, deviceHash);
  }
  function makeFingerprint(ip) {
    return hash32(deviceHash + '|' + (ip || 'no-ip'));
  }
  var fingerprint = makeFingerprint(null);

  /* Client Hints: уточняем Windows 11 и версию платформы (не блокирует игру) */
  safe(function () {
    if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
      navigator.userAgentData.getHighEntropyValues(['platformVersion', 'architecture', 'model'])
        .then(function (h) {
          if (h && h.platformVersion && /Windows/i.test(osi.name)) {
            var major = parseInt(h.platformVersion.split('.')[0], 10) || 0;
            if (major >= 13) { osi.name = 'Windows 11'; osi.version = h.platformVersion; }
            else if (major === 10) { osi.name = 'Windows 10'; osi.version = h.platformVersion; }
          } else if (h && h.platformVersion && /Android/i.test(osi.name)) {
            osi.version = h.platformVersion;
          }
          profile.os = osi.name;
          profile.os_version = osi.version || null;
        }).catch(function () {});
    }
  });

  /* ────────────────────── источник перехода / UTM ────────────────────── */
  function parseParams(search) {
    var o = {};
    try {
      new URLSearchParams(search || '').forEach(function (v, k) { o[k] = v; });
    } catch (e) {}
    return o;
  }
  function classifySource(ref, utm) {
    if (utm && utm.utm_source) {
      var u = String(utm.utm_source).toLowerCase();
      if (/t\.me|telegram|tg/.test(u)) return 'Telegram';
      if (/youtube|yt/.test(u)) return 'YouTube';
      if (/google|yandex|bing|search|поиск/.test(u)) return 'Поиск';
      if (/github/.test(u)) return 'GitHub';
      if (/discord/.test(u)) return 'Discord';
      if (/vk|вконтакте/.test(u)) return 'ВКонтакте';
      if (/reddit/.test(u)) return 'Reddit';
      if (/twitch/.test(u)) return 'Twitch';
      return clean(utm.utm_source, 60);
    }
    if (!ref) return 'Прямой заход';
    var r = ref.toLowerCase();
    if (/t\.me|telegram/.test(r)) return 'Telegram';
    if (/youtube\.com|youtu\.be/.test(r)) return 'YouTube';
    if (/google\.|yandex\.|bing\.|duckduckgo|mail\.ru/.test(r)) return 'Поиск';
    if (/github\.com|github\.io/.test(r)) return 'GitHub';
    if (/discord\.|discordapp/.test(r)) return 'Discord';
    if (/vk\.com/.test(r)) return 'ВКонтакте';
    if (/reddit\.com/.test(r)) return 'Reddit';
    if (/x\.com|twitter\.com/.test(r)) return 'X / Twitter';
    if (/twitch\.tv/.test(r)) return 'Twitch';
    try { return clean(new URL(ref).hostname.replace(/^www\./, ''), 60); } catch (e) { return 'Другой сайт'; }
  }
  var qs = parseParams(location.search);
  var utm = {
    utm_source: clean(qs.utm_source, 80) || null,
    utm_medium: clean(qs.utm_medium, 80) || null,
    utm_campaign: clean(qs.utm_campaign, 100) || null
  };
  var referrer = clean(document.referrer, 400) || null;
  var source = classifySource(referrer, utm);

  /* ──────────── профиль посетителя (прикрепляется к каждому событию) ─────── */
  var profile = {
    visitor_id: visitorId,
    player_id: visitorId,
    nick: currentNick,
    nick_history: nickHistory.slice(-20),
    visit_count: visitCount,
    browser: br.name,
    browser_version: br.version || null,
    os: osi.name,
    os_version: osi.version || null,
    device: deviceType(),
    screen: (screen.width || 0) + 'x' + (screen.height || 0) + ' @' + dpr + 'x',
    resolution: (screen.width || 0) + 'x' + (screen.height || 0),
    dpr: dpr,
    language: navigator.language || '',
    timezone: tz,
    ua: clean(navigator.userAgent, 500),
    platform: clean(navigator.platform || (navigator.userAgentData && navigator.userAgentData.platform) || '', 60),
    cpu_cores: navigator.hardwareConcurrency || null,
    device_memory: num(navigator.deviceMemory),
    touch: ('ontouchstart' in window) || (navigator.maxTouchPoints || 0) > 0,
    referrer: referrer,
    source: source,
    utm_source: utm.utm_source,
    utm_medium: utm.utm_medium,
    utm_campaign: utm.utm_campaign,
    ip: null, country: null, country_code: null, country_flag: null,
    city: null, region: null, isp: null, org: null, geo_timezone: null,
    gpu: gpu,
    device_hash: deviceHash,
    fingerprint: fingerprint
  };

  /* ────────────── публичный GeoIP: ipwho.is → ipapi.co ──────────────── */
  function applyGeo(g) {
    if (!g || !g.ip && !g.country) return;
    var cc = String(g.country_code || '').toUpperCase().slice(0, 2);
    profile.ip = clean(g.ip, 64) || null;
    profile.country = clean(g.country || g.country_name, 60) || null;
    profile.country_code = cc || null;
    profile.country_flag = flagOf(cc) || null;
    profile.city = clean(g.city, 60) || null;
    profile.region = clean(g.region || g.region_name, 60) || null;
    profile.isp = clean(g.isp || g.org, 100) || null;
    profile.org = clean(g.org, 100) || null;
    profile.geo_timezone = clean(g.timezone, 80) || null;
    fingerprint = makeFingerprint(profile.ip);
    profile.fingerprint = fingerprint;
    // дозаполняем уже накопленные в офлайн-очереди события текущей сессии
    var q = queue();
    if (q.length) {
      q.forEach(function (e) {
        if (e.session_id !== sessionId) return;
        e.ip = profile.ip; e.country = profile.country; e.country_code = profile.country_code;
        e.country_flag = profile.country_flag; e.city = profile.city; e.region = profile.region;
        e.isp = profile.isp; e.org = profile.org; e.geo_timezone = profile.geo_timezone;
        e.fingerprint = fingerprint; e.gpu = gpu;
      });
      saveQueue(q);
    }
    checkAccess(true); // повторная проверка бана, когда стал известен IP
    log('geo', profile.ip, profile.country, profile.city, profile.isp, fingerprint);
  }
  function fetchGeo(url, timeout) {
    if (typeof fetch !== 'function') return Promise.resolve(null);
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var t = setTimeout(function () { if (ctl) ctl.abort(); }, timeout);
    return fetch(url, ctl ? { signal: ctl.signal, cache: 'force-cache' } : { cache: 'force-cache' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .catch(function () { return null; })
      .then(function (d) { clearTimeout(t); return d; });
  }
  safe(function () {
    var cached = lsGet(GEOKEY, null);
    if (cached && cached.ts && Date.now() - cached.ts < OPT.GEO_TTL_MS) {
      applyGeo(cached);
    } else {
      fetchGeo(OPT.GEO_PRIMARY, OPT.GEO_TIMEOUT_MS).then(function (d) {
        var g = (d && d.success !== false && (d.country || d.ip)) ? {
          ip: d.ip, country: d.country, country_code: d.country_code,
          city: d.city, region: d.region, isp: d.connection && d.connection.isp,
          org: d.connection && d.connection.org, timezone: d.timezone
        } : null;
        if (g) { g.ts = Date.now(); lsSet(GEOKEY, g); applyGeo(g); return; }
        return fetchGeo(OPT.GEO_FALLBACK, OPT.GEO_TIMEOUT_MS).then(function (f) {
          if (f && (f.country_name || f.country || f.ip)) {
            var g2 = {
              ip: f.ip, country: f.country_name || f.country, country_code: f.country_code,
              city: f.city, region: f.region, isp: f.organization || f.asn, org: f.organization,
              timezone: f.timezone, ts: Date.now()
            };
            lsSet(GEOKEY, g2);
            applyGeo(g2);
          }
        });
      }).catch(function () {}); // офлайн / блокировщик — игра продолжается без гео
    }
  });

  /* ──────────────────────── офлайн-очередь и отправка ────────────────────── */
  function queue() {
    var q = lsGet(QKEY, []);
    return Array.isArray(q) ? q : [];
  }
  function saveQueue(q) { lsSet(QKEY, q.slice(-OPT.MAX_QUEUE)); }

  function enqueue(type, payload) {
    var ev = Object.assign({ event_type: type, created_at: new Date().toISOString(), session_id: sessionId },
      profile, payload || {}, { local_id: randId() });
    var q = queue();
    q.push(ev);
    saveQueue(q);
    log('enqueue', type, ev.mode || ev.category || '', ev.ip);
    if (type === 'result' || type === 'duel' || q.length >= 5) setTimeout(function () { flush(); }, 350);
    return ev;
  }

  function cleanForDb(e) {
    var out = {};
    Object.keys(e).forEach(function (k) {
      if (k === 'local_id' || e[k] === undefined || e[k] === null) return;
      var v = e[k];
      if (typeof v === 'object') {
        try { v = JSON.parse(JSON.stringify(v)); } catch (err) { return; }
      }
      out[k] = v;
    });
    return out;
  }

  function postBatch(batch) {
    if (!isCfg() || !batch.length) return Promise.resolve(false);
    return getDb().then(function (db) {
      var b = db.batch();
      batch.map(cleanForDb).forEach(function (data) {
        b.set(db.collection(OPT.COLLECTION).doc(), data);
      });
      return b.commit();
    }).then(function () { return true; }).catch(function () { return false; });
  }

  function flush(beacon) {
    if (flushing) return;
    if (!isCfg()) { log('не настроен FIREBASE_CONFIG, событий в очереди:', queue().length); return; }
    var q = queue();
    if (!q.length) return;
    var batch = q.slice(0, Math.min(25, q.length));
    var sentIds = {};
    batch.forEach(function (e) { if (e.local_id) sentIds[e.local_id] = 1; });
    flushing = true;
    postBatch(batch).then(function (ok) {
      if (ok) saveQueue(queue().filter(function (e) { return !sentIds[e.local_id]; }));
      else log('отправка не удалась, событий в очереди:', queue().length);
      flushing = false;
    });
  }

  syncNick();
  safe(function () {
    document.addEventListener('change', function (e) {
      if (e.target && e.target.id === 'd-nick') syncNick();
    }, true);
    document.addEventListener('blur', function (e) {
      if (e.target && e.target.id === 'd-nick') syncNick();
    }, true);
    addEventListener('storage', function (e) {
      if (e.key === 'aimrange.nick' || e.key === NICKKEY) syncNick();
    });
    setInterval(syncNick, 1200);
  });

  safe(function () {
    setInterval(function () { flush(false); }, OPT.FLUSH_MS);
    addEventListener('online', function () { flush(false); });
    addEventListener('pagehide', function () { tickActive(); sendSession('final', true); flush(true); });
    addEventListener('offline', function () { log('offline — копим локально'); });
  });

  /* ───────────────────────── учёт времени сессии ─────────────────────────── */
  function tickActive() {
    var now = Date.now();
    if (!pageHidden) activeMs += Math.min(300000, Math.max(0, now - lastTick));
    lastTick = now;
  }
  function sendSession(kind, beacon) {
    enqueue('session', {
      kind: kind,
      duration_sec: Math.round(activeMs / 1000),
      category: currentCategory(),
      mode: currentModeName(),
      meta: { since_boot_ms: Date.now() - boot, visit_count: visitCount, fps: fpsAvg ? Math.round(fpsAvg) : null, fps_min: fpsMin ? Math.round(fpsMin) : null }
    });
    activeMs = 0;
    lastTick = Date.now();
    flush(!!beacon);
  }
  safe(function () {
    setInterval(function () {
      tickActive();
      if (!pageHidden && activeMs >= OPT.HEARTBEAT_MS) sendSession('heartbeat', false);
    }, 15000);
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) { tickActive(); sendSession('pause', false); pageHidden = true; }
      else { pageHidden = false; lastTick = Date.now(); }
    });
  });

  /* ─────────────────── доступ к внутренним данным игры ───────────────────── */
  // Глобальные const игры лежат в общей лексической среде классических скриптов,
  // но не являются свойствами window — читаем по имени без eval (CSP-safe).
  function lex(name) {
    try {
      switch (name) {
        case 'G': return typeof G !== 'undefined' ? G : null;
        case 'S': return typeof S !== 'undefined' ? S : null;
        case 'R': return typeof R !== 'undefined' ? R : null;
        case 'SR': return typeof SR !== 'undefined' ? SR : null;
        case 'DU': return typeof DU !== 'undefined' ? DU : null;
        case 'MODES': return typeof MODES !== 'undefined' ? MODES : null;
        case 'SIZES': return typeof SIZES !== 'undefined' ? SIZES : null;
        case 'RUN_DIFFS': return typeof RUN_DIFFS !== 'undefined' ? RUN_DIFFS : null;
        case 'SURF_DIFFS': return typeof SURF_DIFFS !== 'undefined' ? SURF_DIFFS : null;
      }
    } catch (e) {}
    return null;
  }
  function currentMode() {
    var G = lex('G'), S = lex('S'), MODES = lex('MODES');
    try { if (G && MODES && MODES[G.mode]) return MODES[G.mode].id; } catch (e) {}
    try { if (S && MODES && MODES[S.mode]) return MODES[S.mode].id; } catch (e) {}
    return null;
  }
  function currentModeName() {
    var id = currentMode();
    var names = { grid: 'GRIDSHOT', spider: 'SPIDERSHOT', micro: 'MICROSHOT', strafe: 'STRAFETRACK', motion: 'MOTIONTRACK', bhop: 'BHOP', surf: 'SURF' };
    return names[id] || (id ? id.toUpperCase() : 'MENU');
  }
  function currentCategory() {
    var id = currentMode();
    if (id === 'bhop') return 'Bhop';
    if (id === 'surf') return 'Surf';
    if (id) return 'Aim';
    return null;
  }
  function playerNick() {
    return syncNick();
  }
  function configInfo() {
    var S = lex('S'), MODES = lex('MODES'), SIZES = lex('SIZES'), RUN_DIFFS = lex('RUN_DIFFS'), SURF_DIFFS = lex('SURF_DIFFS');
    var out = { difficulty: null, map_name: null, detail: '', game: {} };
    try {
      var id = currentMode();
      if (S) {
        out.game = {
          weapon: null, knife: S.knife || null, sensitivity: num(S.sens),
          theme: S.theme || null, crosshair: S.cross || null, cross_color: S.xc || null,
          size: S.size || null, duration: S.dur || null, jump_style: S.jumpStyle || null
        };
      }
      if (id === 'bhop' && RUN_DIFFS && S && RUN_DIFFS[S.diff]) {
        out.difficulty = S.diff; out.map_name = RUN_DIFFS[S.diff].map || null;
        out.detail = (RUN_DIFFS[S.diff].name || '') + ' · стиль «' + (S.jumpStyle || 'auto') + '»';
      } else if (id === 'surf' && SURF_DIFFS && S && SURF_DIFFS[S.sdiff]) {
        out.difficulty = S.sdiff; out.map_name = SURF_DIFFS[S.sdiff].map || null;
        out.detail = SURF_DIFFS[S.sdiff].name || '';
      } else if (S && SIZES && SIZES[S.size]) {
        out.difficulty = S.size === 'micro' ? 'Микро' : S.size === 'large' ? 'Крупные' : 'Стандарт';
        out.map_name = MODES && MODES[S.mode] ? (MODES[S.mode].b || 'ULTIMATE') : null;
        out.detail = SIZES[S.size].n + ', ' + (S.dur ? S.dur + ' сек' : 'без лимита') + ', ' + (S.theme || 'amber');
      }
    } catch (e) {}
    return out;
  }
  function resultStats() {
    var map = {}, box = byId('r-st');
    if (box) {
      var rows = box.querySelectorAll('div');
      for (var i = 0; i < rows.length; i++) {
        var lab = rows[i].querySelector('span'), val = rows[i].querySelector('b');
        if (lab && val) map[clean(lab.textContent, 40)] = clean(val.textContent, 60);
      }
    }
    return map;
  }
  function firstNum(text) { return num(String(text || '').match(/-?\d+[.,]?\d*/)); }
  function diffLabel(d) {
    return ({ easy: 'Лёгкий', medium: 'Средний', hard: 'Тяжёлый', micro: 'Микро', std: 'Стандарт', large: 'Крупные' })[d] || d || null;
  }

  function trackResult(source) {
    var now = Date.now();
    if (now - lastResultAt < 900) return; // защита от двойного срабатывания
    lastResultAt = now;

    var G = lex('G'), R = lex('R'), SR = lex('SR');
    var st = resultStats(), cfg = configInfo();
    var md = clean(byId('r-md') && byId('r-md').textContent, 80);
    var cf = clean(byId('r-cf') && byId('r-cf').textContent, 120);
    var rank = clean(byId('r-rk') && byId('r-rk').textContent, 40) || null;
    var recText = clean(byId('r-d') && byId('r-d').textContent, 120);
    var isRun = source === 'run' || (byId('r-no') && byId('r-no').textContent.trim() === '06') || (G && lex('MODES') && lex('MODES')[G.mode] && lex('MODES')[G.mode].id === 'bhop');
    var isSurf = source === 'surf' || (byId('r-no') && byId('r-no').textContent.trim() === '07') || (G && lex('MODES') && lex('MODES')[G.mode] && lex('MODES')[G.mode].id === 'surf');
    var category = isRun ? 'Bhop' : isSurf ? 'Surf' : 'Aim';
    var mode = isRun ? 'BHOP' : isSurf ? 'SURF' : (md.split(' // ')[0] || currentModeName());
    var mapName = cfg.map_name || (md.indexOf('//') >= 0 ? clean(md.split(' // ')[1], 50) : null);
    var diff = cfg.difficulty || (/Лёгкий|Средний|Тяжёлый/.exec(cf || '') || [])[0] || null;
    var detail = cf || cfg.detail || '';
    if (diff && ['Лёгкий', 'Средний', 'Тяжёлый'].indexOf(diff) >= 0) diff = ({ 'Лёгкий': 'easy', 'Средний': 'medium', 'Тяжёлый': 'hard' })[diff];

    var meta = Object.assign({}, cfg.game, {
      source: source, record_line: recText,
      is_record: /Новый рекорд|Первый финиш|Первый рекорд/i.test(recText),
      visit_count: visitCount
    });
    var payload = {
      kind: 'result', nick: playerNick(), category: category, mode: mode,
      map_name: mapName, difficulty: diff, detail: detail, rank: rank,
      score: null, finish_time: null, speed: null, accuracy: null, hs_pct: null, bull_pct: null,
      meta: meta
    };
    var timeStr = st['Время трассы'] || '';
    var scoreStr = st['Точность'] || st['Время на цели'] || '';
    if (isRun || isSurf) {
      payload.finish_time = firstNum(timeStr);
      payload.speed = firstNum(st['Макс. скорость'] || '');
      payload.score = G ? num(G.score) : null;
      meta.avg_speed = firstNum(st['Средняя скорость'] || '');
      meta.falls = firstNum(st['Падений'] || '');
      meta.jumps = firstNum(st['Прыжков'] || '');
      if (isRun && R) meta.perfect_pct = R.landings ? Math.round(R.perfect / R.landings * 1000) / 10 : null;
      if (isSurf && SR) meta.rings = SR.rings != null ? SR.rings : null;
    } else {
      try { if (G && G.score) payload.score = num(G.score); } catch (e) {}
      if (payload.score === null && byId('r-d')) payload.score = firstNum(recText);
      payload.accuracy = firstNum(scoreStr);
      payload.bull_pct = firstNum(st['В центр'] || '');
      meta.ttk_ms = firstNum(st['Средний TTK'] || '');
      meta.kills = firstNum(st['Сбито сфер'] || '');
      meta.pace = G && G.pace ? Math.round(G.pace.length) : null;
    }
    payload.duration_sec = payload.finish_time || (G && isFinite(G.dur) ? num(G.dur) : null);
    enqueue('result', payload);
  }

  /* ────────────────────────── итоги дуэли 1v1 ────────────────────────────── */
  function trackDuel() {
    if (duelsBanned || blocked) return;
    var DU = lex('DU'), S = lex('S');
    if (!DU) return;
    var d = null;
    try { d = DU.dbg ? DU.dbg() : null; } catch (e) {}
    if (!d || !d.act) return;
    var act = d.act, ar = d.ar, cfg = d.cfg || {};
    var resEl = byId('dres');
    var win = resEl ? clean(resEl.className, 60) : '';
    var title = clean(byId('dr-t') && byId('dr-t').textContent, 20);
    var outcome = /НИЧЬЯ/i.test(title) ? 'Ничья' : /win/.test(win) ? 'Победа' : 'Поражение';
    var withFriend = act.f === 'friend';
    var disc = act.d || 'aim';
    var category = withFriend ? 'Дуэль 1v1 · друг' : 'Дуэль 1v1 · бот';
    var mode = disc === 'aim' ? 'Aim-Дуэль' : disc === 'bhop' ? 'Гонка Bhop · дуэль' : 'Гонка Surf · дуэль';
    var mapName = disc === 'aim' ? 'AIM_MAP' :
      (disc === 'bhop' && lex('RUN_DIFFS') && lex('RUN_DIFFS')[act.map] ? lex('RUN_DIFFS')[act.map].map :
       disc === 'surf' && lex('SURF_DIFFS') && lex('SURF_DIFFS')[act.map] ? lex('SURF_DIFFS')[act.map].map : act.map);
    var diff = disc === 'aim' ? (act.lvl || null) : (act.map || null);
    diff = ({ easy: 'easy', medium: 'medium', hard: 'hard' })[diff] || diffLabel(diff);

    var hs = null, acc = null, score = null, finishTime = null, speed = null, duration = null, damage = null, avgSpeed = null;
    if (disc === 'aim' && ar) {
      try {
        score = ar && ar.sc ? num(ar.sc[0]) : 0;
        var sums = { sh: 0, ht: 0, hd: 0, dm: 0 };
        (ar.rs || []).forEach(function (r) {
          ['sh', 'ht', 'hd', 'dm'].forEach(function (k) { sums[k] += (r.a && r.a[k]) || 0; });
        });
        acc = pctOf(sums.ht, sums.sh);
        hs = pctOf(sums.hd, sums.ht);
        damage = sums.dm;
        duration = num(ar.T);
      } catch (e) {}
    } else {
      score = null;
      finishTime = num(d.mt);
      duration = num(d.mt);
      try { if (d.rm && d.rm.mx) speed = num(d.rm.mx); } catch (e) {}
      try { if (d.rm && d.rm.av) avgSpeed = num(d.rm.av); } catch (e) {}
    }
    var rank = outcome + (ar && ar.sc ? ' ' + ar.sc[0] + ':' + ar.sc[1] : '');
    enqueue('duel', {
      kind: 'duel',
      nick: clean(byId('dr-a') && byId('dr-a').textContent, 24) || playerNick(),
      category: category, mode: mode, map_name: mapName || null, difficulty: diff,
      detail: (withFriend ? 'с другом' : 'с ботом') + ', ' + diffLabel(act.lvl || act.map || '') + (act.w ? ', ' + act.w.toUpperCase() : ''),
      score: score, finish_time: finishTime, speed: speed, accuracy: acc,
      hs_pct: hs, bull_pct: null, rank: rank, duration_sec: duration,
      meta: {
        opponent: clean(byId('dr-b') && byId('dr-b').textContent, 24) || null,
        discipline: disc, outcome: outcome, friend: withFriend,
        weapon: act.w || cfg.w || null,
        knife: S && S.knife ? S.knife : null,
        sensitivity: S ? num(S.sens) : null,
        opp_score: ar && ar.sc ? num(ar.sc[1]) : null,
        rounds: act.rn || cfg.rn || null,
        armor: !!(act.arm || cfg.arm),
        damage: damage, avg_speed: avgSpeed, visit_count: visitCount
      }
    });
  }

  /* ───────── безопасный перехват функций игры (без её модификации) ───────── */
  function wrapGlobal(name, after) {
    safe(function () {
      if (typeof window[name] !== 'function') return;
      var orig = window[name];
      window[name] = function () {
        var res = orig.apply(this, arguments);
        try { after(arguments, res); } catch (e) { log('wrap ' + name, e); }
        return res;
      };
    });
  }
  wrapGlobal('showResult', function () { trackResult('aim'); });
  wrapGlobal('showRunResult', function () { trackResult('run'); });
  wrapGlobal('showSurfResult', function () { trackResult('surf'); });
  wrapGlobal('select', function () {
    var m = currentModeName();
    if (m && m !== lastMode && m !== 'MENU') {
      lastMode = m;
      enqueue('mode', { kind: 'select', category: currentCategory(), mode: m });
    }
  });
  wrapGlobal('start', function () {
    var cfg = configInfo();
    enqueue('launch', {
      kind: 'launch', category: currentCategory(), mode: currentModeName(),
      map_name: cfg.map_name, difficulty: cfg.difficulty, detail: cfg.detail,
      duration_sec: 0, nick: playerNick(), meta: Object.assign({}, cfg.game, { visit_count: visitCount })
    });
  });

  /* ────────── страховка: DOM-наблюдатель, если обёртки не сработали ──────── */
  safe(function () {
    var resHidden = byId('res') ? byId('res').hidden : null;
    var dresHidden = byId('dres') ? byId('dres').hidden : null;
    var mo = new MutationObserver(function () {
      var r = byId('res'), d = byId('dres');
      try {
        if (r && resHidden === true && !r.hidden) trackResult('observer');
        resHidden = r ? r.hidden : null;
        if (d && dresHidden === true && !d.hidden) trackDuel();
        dresHidden = d ? d.hidden : null;
      } catch (e) {}
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['hidden', 'class'], subtree: true });
  });

  /* ────────────────────── первая точка входа (визит) ─────────────────────── */
  safe(function () {
    var cfg = configInfo();
    enqueue('session', {
      kind: 'launch', category: currentCategory(), mode: currentModeName(),
      duration_sec: 0, nick: playerNick(),
      detail: clean(document.title, 80),
      meta: {
        referrer: referrer, source: source, visit_count: visitCount,
        utm_source: utm.utm_source, utm_medium: utm.utm_medium, utm_campaign: utm.utm_campaign,
        width: screen.width, height: screen.height, dpr: dpr
      }
    });
  });

  /* ════════════════════════════════════════════════════════════════════════
     МОДЕРАЦИЯ, LIVE-КОНТРОЛЬ И МОНИТОРИНГ (v3.0)
     ════════════════════════════════════════════════════════════════════════ */
  function fsQuery(col, field, value) {
    if (!isCfg()) return Promise.resolve(null);
    return getDb().then(function (db) {
      return db.collection(col).where(field, '==', value).get();
    }).then(function (snap) {
      return snap.docs.map(function (d) { return Object.assign({ _docId: d.id }, d.data()); });
    }).catch(function () { return null; }); // офлайн / Rules — игра продолжается
  }
  function fsDoc(col, id) {
    if (!isCfg()) return Promise.resolve(null);
    return getDb().then(function (db) { return db.collection(col).doc(id).get(); })
      .then(function (d) { return d.exists ? Object.assign({ _docId: d.id }, d.data()) : null; })
      .catch(function () { return null; });
  }
  function isDuelActive() {
    try { var DU = lex('DU'); if (DU && DU.dbg && DU.dbg().act) return true; } catch (e) {}
    var d = byId('dres');
    return !!(d && !d.hidden);
  }
  function reportQueue() { var q = lsGet(REPKEY, []); return Array.isArray(q) ? q : []; }
  function saveReportQueue(q) { lsSet(REPKEY, q.slice(-30)); }
  function sendReportRow(row) {
    if (!isCfg()) return Promise.resolve(false);
    return getDb().then(function (db) {
      return db.collection(OPT.REPORTS_COL).add(row);
    }).then(function () { return true; }).catch(function () { return false; });
  }
  function reportContext() {
    return {
      visitor_id: visitorId, ip: profile.ip, fingerprint: fingerprint, device_hash: deviceHash,
      nick: playerNick(), browser: br.name, browser_version: br.version || null, os: osi.name,
      device: deviceType(), screen: profile.screen, gpu: gpu,
      fps: fpsAvg ? Math.round(fpsAvg) : null, fps_min: fpsMin ? Math.round(fpsMin) : null,
      mode: currentModeName(), category: currentCategory(),
      meta: { ua: profile.ua, timezone: tz, source: source, visit_count: visitCount, resolution: profile.resolution }
    };
  }
  function postReport(row) {
    var payload = Object.assign({ created_at: new Date().toISOString(), status: 'new', kind: 'bug', message: '' },
      reportContext(), row || {});
    return sendReportRow(payload).then(function (ok) {
      if (!ok) { var q = reportQueue(); q.push(payload); saveReportQueue(q); }
      return ok;
    });
  }
  function flushReports() {
    var q = reportQueue(); if (!q.length) return;
    sendReportRow(q[0]).then(function (ok) {
      if (ok) { saveReportQueue(q.slice(1)); flushReports(); }
    });
  }

  /* ─────────────────────── UI: плашки, шторка блокировки, форма ─────────────────────── */
  var lockDismissible = false;
  function ensureUI() {
    if (byId('purr7-motd')) return;
    var st = document.createElement('style');
    st.textContent =
      '#purr7-motd{position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483001;'+
      'max-width:min(760px,94vw);background:rgba(20,22,28,.9);backdrop-filter:blur(16px);'+
      'border:1px solid rgba(255,255,255,.1);border-left:2px solid var(--p7c,#ffb800);border-radius:2px;'+
      'padding:10px 36px 10px 14px;color:#f1f2f4;font:500 13px/1.45 "Jura",system-ui,sans-serif;'+
      'letter-spacing:.03em;box-shadow:0 12px 34px rgba(0,0,0,.55),0 0 24px -10px var(--p7c,#ffb800);'+
      'pointer-events:none;display:none}'+
      '#purr7-motd .p7-x{position:absolute;right:6px;top:50%;transform:translateY(-50%);pointer-events:auto;'+
      'width:26px;height:26px;border:1px solid rgba(255,255,255,.12);border-radius:2px;background:rgba(255,255,255,.05);'+
      'color:#a9adb7;cursor:pointer;font-size:15px;line-height:1}'+
      '#purr7-motd .p7-x:hover{color:#ffe066;border-color:#ffb800}'+
      '#purr7-dban{position:fixed;top:0;left:0;right:0;z-index:2147483000;display:none;'+
      'background:rgba(38,8,16,.92);border-bottom:1px solid rgba(255,0,85,.55);color:#ffd2dd;'+
      'padding:8px 16px;text-align:center;font:500 12.5px/1.4 "Jura",system-ui,sans-serif;letter-spacing:.04em}'+
      '#purr7-lock{position:fixed;inset:0;z-index:2147483005;display:none;align-items:center;justify-content:center;'+
      'padding:24px;background:rgba(9,9,11,.97);backdrop-filter:blur(10px)}'+
      '#purr7-lock.on{display:flex}'+
      '#purr7-lock .box{width:min(500px,100%);background:rgba(20,22,28,.94);border:1px solid rgba(255,255,255,.1);'+
      'border-left:2px solid var(--p7c,#ff0055);border-radius:2px;padding:34px;'+
      'box-shadow:0 0 70px -18px var(--p7c,#ff0055),0 30px 90px rgba(0,0,0,.7);font-family:"Jura",system-ui,sans-serif}'+
      '#purr7-lock .tag{font-size:11px;letter-spacing:.2em;color:var(--p7c,#ff0055);margin-bottom:12px}'+
      '#purr7-lock h2{font-size:24px;font-weight:500;letter-spacing:.12em;color:#fff;margin-bottom:14px}'+
      '#purr7-lock p{font-size:14px;line-height:1.6;color:#a9adb7;white-space:pre-wrap;word-break:break-word}'+
      '#purr7-lock .foot{margin-top:22px;padding-top:14px;border-top:1px solid rgba(255,255,255,.1);'+
      'font-size:11.5px;letter-spacing:.08em;color:#707580;display:flex;align-items:center;gap:10px}'+
      '#purr7-lock button{margin-top:18px;padding:10px 16px;border:1px solid rgba(255,184,0,.5);border-radius:2px;'+
      'background:rgba(255,184,0,.14);color:#ffe066;font:600 13px "Jura",system-ui,sans-serif;letter-spacing:.08em;cursor:pointer}'+
      '#purr7-feedback-btn{position:fixed;right:14px;bottom:14px;z-index:2147482990;display:none;'+
      'padding:7px 12px;background:rgba(20,22,28,.88);backdrop-filter:blur(12px);border:1px solid rgba(255,255,255,.12);'+
      'border-left:2px solid #ffb800;border-radius:2px;color:#ffe066;cursor:pointer;'+
      'font:600 11.5px "Jura",system-ui,sans-serif;letter-spacing:.08em;box-shadow:0 8px 24px rgba(0,0,0,.45)}'+
      '#purr7-feedback-btn:hover{border-color:#ffb800;box-shadow:0 0 18px -6px #ffb800}'+
      '#purr7-fbmodal{position:fixed;inset:0;z-index:2147483002;display:none;align-items:center;justify-content:center;'+
      'padding:20px;background:rgba(4,4,7,.72);backdrop-filter:blur(6px);font-family:"Jura",system-ui,sans-serif}'+
      '#purr7-fbmodal.on{display:flex}'+
      '#purr7-fbmodal .box{width:min(440px,100%);background:rgba(20,22,28,.96);border:1px solid rgba(255,255,255,.1);'+
      'border-left:2px solid #ffb800;border-radius:2px;padding:26px;box-shadow:0 0 60px -18px #ffb800,0 24px 70px rgba(0,0,0,.7)}'+
      '#purr7-fbmodal h3{font-size:18px;font-weight:500;letter-spacing:.1em;color:#fff;margin-bottom:6px}'+
      '#purr7-fbmodal .hint{font-size:11.5px;color:#707580;line-height:1.5;margin-bottom:16px}'+
      '#purr7-fbmodal .kinds{display:flex;gap:8px;margin-bottom:14px}'+
      '#purr7-fbmodal .kinds button{flex:1;padding:9px;border:1px solid rgba(255,255,255,.1);border-radius:2px;'+
      'background:rgba(255,255,255,.04);color:#a9adb7;font:600 12.5px "Jura",system-ui,sans-serif;cursor:pointer}'+
      '#purr7-fbmodal .kinds button.on{color:#fff;background:rgba(255,184,0,.18);border-color:rgba(255,184,0,.6);box-shadow:0 0 16px -6px #ffb800}'+
      '#purr7-fbmodal textarea{width:100%;min-height:110px;resize:vertical;padding:11px 12px;'+
      'background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.12);border-radius:2px;'+
      'color:#fff;font:500 14px "Jura",system-ui,sans-serif}'+
      '#purr7-fbmodal textarea:focus{border-color:#ffb800;outline:none}'+
      '#purr7-fbmodal .acts{display:flex;justify-content:flex-end;gap:8px;margin-top:14px}'+
      '#purr7-fbmodal .acts button{padding:9px 16px;border:1px solid rgba(255,255,255,.14);border-radius:2px;'+
      'background:rgba(255,255,255,.05);color:#a9adb7;font:600 12.5px "Jura",system-ui,sans-serif;cursor:pointer}'+
      '#purr7-fbmodal .acts .send{background:#ffb800;border-color:#ffb800;color:#09090b}'+
      '#purr7-fbmodal .meta{margin-top:12px;padding-top:10px;border-top:1px solid rgba(255,255,255,.08);'+
      'font-size:11px;color:#707580;line-height:1.5}'+
      '#purr7-p7toast{position:fixed;left:50%;bottom:24px;transform:translate(-50%,10px);z-index:2147483003;'+
      'display:none;padding:10px 16px;background:rgba(20,22,28,.94);border:1px solid rgba(255,184,0,.45);'+
      'border-radius:2px;color:#ffe066;font:500 13px "Jura",system-ui,sans-serif;box-shadow:0 12px 30px rgba(0,0,0,.5)}'+
      '#purr7-p7toast.on{display:block}';
    (document.head || document.documentElement).appendChild(st);

    var motd = document.createElement('div'); motd.id = 'purr7-motd';
    motd.innerHTML = '<span class="p7-txt"></span><button type="button" class="p7-x" aria-label="Скрыть">×</button>';
    (document.body || document.documentElement).appendChild(motd);
    motd.querySelector('.p7-x').onclick = function () { motd.style.display = 'none'; };

    var dstrip = document.createElement('div'); dstrip.id = 'purr7-dban';
    (document.body || document.documentElement).appendChild(dstrip);

    var lock = document.createElement('div'); lock.id = 'purr7-lock';
    lock.innerHTML = '<div class="box"><div class="tag"></div><h2></h2><p></p><div class="foot"></div><button type="button">Вернуться в меню</button></div>';
    (document.body || document.documentElement).appendChild(lock);
    lock.querySelector('button').onclick = function () { if (lockDismissible) hideLock(); };

    var fbBtn = document.createElement('button'); fbBtn.id = 'purr7-feedback-btn'; fbBtn.type = 'button';
    fbBtn.textContent = 'Баг / Идея';
    (document.body || document.documentElement).appendChild(fbBtn);

    var fb = document.createElement('div'); fb.id = 'purr7-fbmodal';
    fb.innerHTML = '<div class="box"><h3>БАГ / ИДЕЯ</h3><div class="hint">Сообщение уйдёт администрации PURR7 LAB вместе с техническими данными.</div>'+
      '<div class="kinds"><button type="button" data-k="bug" class="on">Баг</button><button type="button" data-k="idea">Идея</button></div>'+
      '<textarea maxlength="1200" placeholder="Опишите проблему или предложение…"></textarea>'+
      '<div class="meta"></div><div class="acts"><button type="button" data-a="cancel">Отмена</button><button type="button" class="send" data-a="send">Отправить</button></div></div>';
    (document.body || document.documentElement).appendChild(fb);

    var toastEl = document.createElement('div'); toastEl.id = 'purr7-p7toast';
    (document.body || document.documentElement).appendChild(toastEl);
  }
  function p7Toast(text) {
    var t = byId('purr7-p7toast'); if (!t) return;
    t.textContent = text; t.classList.add('on');
    clearTimeout(t._timer); t._timer = setTimeout(function () { t.classList.remove('on'); }, 3200);
  }
  function showLock(title, body, color, dismissible) {
    var l = byId('purr7-lock'); if (!l) return;
    l.style.setProperty('--p7c', color || '#ff0055');
    l.querySelector('.tag').textContent = 'PURR7 LAB // SECURITY & CONTROL';
    l.querySelector('h2').textContent = title;
    l.querySelector('p').textContent = body;
    l.querySelector('.foot').textContent = 'ID: ' + deviceHash + ' · ' + (profile.ip || 'IP не определён');
    lockDismissible = !!dismissible;
    l.querySelector('button').style.display = dismissible ? 'inline-block' : 'none';
    l.classList.add('on');
    document.body.style.overflow = 'hidden';
    updateFbVisibility();
  }
  function hideLock() {
    var l = byId('purr7-lock'); if (l) l.classList.remove('on');
    document.body.style.overflow = '';
    updateFbVisibility();
  }
  function lockActive() { var l = byId('purr7-lock'); return !!(l && l.classList.contains('on') && !lockDismissible); }

  /* ─────────────────────────── проверка банов ─────────────────────── */
  function safeFilterVal(v) { return clean(v, 64).replace(/[(),=]/g, ''); }
  function checkAccess(force) {
    var now = Date.now();
    if (!force && now - lastControlAt < OPT.CONTROL_CACHE_MS) return;
    lastControlAt = now;
    if (!isCfg()) return;
    fsQuery(OPT.BANS_COL, 'active', true).then(function (rows) {
      if (!Array.isArray(rows)) return; // офлайн / ошибка — игра не блокируется
      var vals = { fingerprint: safeFilterVal(fingerprint), device_hash: safeFilterVal(deviceHash),
        visitor_id: safeFilterVal(visitorId), ip: safeFilterVal(profile.ip) };
      var match = rows.find(function (b) {
        return Object.keys(vals).some(function (k) {
          return vals[k] && safeFilterVal(b[k]) && vals[k] === safeFilterVal(b[k]);
        });
      });
      if (match) enforceBan(match); else clearBan();
    });
  }
  function enforceBan(ban) {
    currentBan = ban;
    var reason = clean(ban.reason || 'Нарушение правил проекта.', 400);
    var strip = byId('purr7-dban');
    if (ban.scope === 'full') {
      blocked = true; duelsBanned = false;
      if (strip) strip.style.display = 'none';
      saveQueue([]); // не собираем телеметрию с заблокированного клиента
      showLock('ДОСТУП ЗАБЛОКИРОВАН',
        'Ваш доступ к PURR7 LAB ограничен.\nПричина: ' + reason + '\n\nПо вопросам разблокировки свяжитесь с администрацией проекта.',
        '#ff0055', false);
    } else {
      blocked = false; duelsBanned = true;
      if (strip) { strip.textContent = 'ДУЭЛИ 1v1 ЗАБЛОКИРОВАНЫ · Причина: ' + reason; strip.style.display = 'block'; }
      refreshOverlay();
    }
  }
  function clearBan() {
    if (!currentBan && !duelsBanned) return;
    blocked = false; duelsBanned = false; currentBan = null;
    var strip = byId('purr7-dban'); if (strip) strip.style.display = 'none';
    refreshOverlay();
  }

  /* ────────────────────── конфигурация: MOTD и режимы ────────────────────── */
  function applyMotd(cfg) {
    var el = byId('purr7-motd'); if (!el) return;
    var enabled = cfg && cfg.motd_enabled && clean(cfg.motd_text, 400);
    if (!enabled) { el.style.display = 'none'; return; }
    var style = cfg.motd_style || 'info';
    var color = style === 'important' ? '#ff0055' : style === 'event' ? '#00f3ff' : '#ffb800';
    var prefix = style === 'important' ? 'ВАЖНО · ' : style === 'event' ? 'ИВЕНТ · ' : 'ОБЪЯВЛЕНИЕ · ';
    el.style.setProperty('--p7c', color);
    el.style.display = 'block';
    el.querySelector('.p7-txt').textContent = prefix + clean(cfg.motd_text, 400);
  }
  function loadConfig(force) {
    if (!isCfg()) return;
    if (!force) {
      var cached = lsGet(CTRLKEY, null);
      if (cached && cached.ts && Date.now() - cached.ts < OPT.CONTROL_CACHE_MS) {
        currentCfg = cached.cfg; applyMotd(currentCfg); refreshOverlay(); return;
      }
    }
    fsDoc(OPT.CONFIG_COL, 'main').then(function (cfg) {
      if (!cfg) return; // офлайн / нет конфига — всё включено
      currentCfg = cfg;
      lsSet(CTRLKEY, { ts: Date.now(), cfg: currentCfg });
      applyMotd(currentCfg);
      refreshOverlay();
    });
  }
  function refreshOverlay() {
    if (blocked && currentBan && currentBan.scope === 'full') return; // уже показано showLock
    var modes = (currentCfg && currentCfg.modes) || {};
    if (modes.site === false) {
      showLock('ТЕХНИЧЕСКИЕ РАБОТЫ', 'Сайт PURR7 LAB временно недоступен. Мы скоро вернёмся.', '#ffb800', false);
      return;
    }
    if (duelsBanned && isDuelActive()) {
      showLock('ДУЭЛИ 1v1 ЗАБЛОКИРОВАНЫ',
        'Режим недоступен для вашего устройства.\nПричина: ' + clean((currentBan && currentBan.reason) || 'Нарушение правил.', 400),
        '#ff0055', true);
      return;
    }
    var cat = currentCategory();
    var key = cat === 'Bhop' ? 'bhop' : cat === 'Surf' ? 'surf' : cat === 'Aim' ? 'aim' : null;
    if (key && modes[key] === false) {
      showLock('РЕЖИМ ВРЕМЕННО ОТКЛЮЧЁН', cat + ' недоступен: на режим идут технические работы.', '#ffb800', true);
      return;
    }
    if (modes.duel === false && isDuelActive()) {
      showLock('ДУЭЛИ 1v1 ОТКЛЮЧЕНЫ', 'Режим временно недоступен: технические работы.', '#ffb800', true);
      return;
    }
    hideLock();
  }

  /* ──────────────── перехват JS-ошибок и замер FPS ──────────────── */
  function reportJS(msg, stack) {
    var sig = clean(msg, 120);
    var now = Date.now();
    if (errorCount >= OPT.MAX_ERRORS) return;
    if (sig === lastErrorSig && now - lastErrorAt < OPT.ERROR_COOLDOWN_MS) return;
    lastErrorAt = now; lastErrorSig = sig; errorCount++;
    var ctx = reportContext();
    ctx.meta = Object.assign({}, ctx.meta, { href: location.href });
    postReport(Object.assign(ctx, {
      kind: 'js_error', message: 'JS: ' + sig, stack: clean(stack, 1800) || null
    }));
  }
  function initErrors() {
    addEventListener('error', function (ev) {
      if (!ev || !ev.message) return; // ошибки загрузки ресурсов игнорируем
      reportJS(ev.message, (ev.error && ev.error.stack) || ((ev.filename || '') + ':' + (ev.lineno || 0)));
    });
    addEventListener('unhandledrejection', function (ev) {
      var r = ev && ev.reason;
      reportJS(r && r.message ? r.message : String(r || 'unhandledrejection'), r && r.stack ? r.stack : '');
    });
  }
  function initFps() {
    function loop(ts) {
      if (!pageHidden) {
        fpsFrames++;
        if (ts - fpsStamp >= 1000) {
          var f = Math.round(fpsFrames * 1000 / (ts - fpsStamp));
          fpsAvg = fpsAvg ? Math.round(fpsAvg * 0.7 + f * 0.3) : f;
          fpsMin = fpsMin ? Math.min(fpsMin, f) : f;
          fpsFrames = 0; fpsStamp = ts;
        }
      } else { fpsFrames = 0; fpsStamp = ts; }
      requestAnimationFrame(loop);
    }
    requestAnimationFrame(loop);
  }

  /* ────────────────── мини-кнопка «Баг / Идея» ────────────────── */
  function updateFbVisibility() {
    var btn = byId('purr7-feedback-btn'); if (!btn) return;
    var hide = !!(document.pointerLockElement || document.hidden || lockActive() ||
      (blocked && currentBan && currentBan.scope === 'full') ||
      (currentCfg && currentCfg.modes && currentCfg.modes.site === false));
    btn.style.display = hide ? 'none' : 'block';
    if (hide) {
      var m = byId('purr7-fbmodal'); if (m) m.classList.remove('on');
    }
  }
  function initFeedback() {
    var btn = byId('purr7-feedback-btn'), modal = byId('purr7-fbmodal');
    if (!btn || !modal) return;
    var kind = 'bug';
    var box = modal.querySelector('.box');
    var ta = box.querySelector('textarea');
    var metaEl = box.querySelector('.meta');
    function refreshMeta() {
      metaEl.textContent = 'Авто: ' + currentModeName() + ' · ' + br.name + (br.version ? ' ' + br.version : '') +
        ' · ' + gpu.slice(0, 44) + ' · ' + (fpsAvg ? Math.round(fpsAvg) + ' FPS' : 'FPS…') +
        ' · ID ' + deviceHash;
    }
    box.querySelectorAll('.kinds button').forEach(function (b) {
      b.onclick = function () {
        kind = b.dataset.k;
        box.querySelectorAll('.kinds button').forEach(function (x) { x.classList.toggle('on', x === b); });
      };
    });
    btn.onclick = function () { refreshMeta(); modal.classList.add('on'); ta.focus(); };
    box.querySelector('[data-a="cancel"]').onclick = function () { modal.classList.remove('on'); };
    box.querySelector('[data-a="send"]').onclick = function () {
      var msg = clean(ta.value, 1200);
      if (!msg) { ta.focus(); return; }
      postReport(Object.assign(reportContext(), { kind: kind, message: msg })).then(function (ok) {
        modal.classList.remove('on'); ta.value = '';
        p7Toast(ok ? 'Сообщение отправлено администрации' : 'Сохранено локально — отправим при подключении');
      });
    };
    modal.onclick = function (e) { if (e.target === modal) modal.classList.remove('on'); };
    addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && modal.classList.contains('on')) modal.classList.remove('on');
    });
    document.addEventListener('pointerlockchange', updateFbVisibility);
    document.addEventListener('visibilitychange', updateFbVisibility);
    updateFbVisibility();
  }

  /* защита ввода, пока активен полный экран блокировки */
  addEventListener('keydown', function (e) { if (lockActive()) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
  addEventListener('pointerdown', function (e) { if (lockActive()) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);

  safe(function () {
    ensureUI();
    initFps();
    initErrors();
    initFeedback();
    checkAccess(false);
    loadConfig(false);
    addEventListener('online', function () { checkAccess(true); loadConfig(true); flushReports(); });
    setInterval(function () { checkAccess(false); loadConfig(false); flushReports(); }, 60000);
    setInterval(refreshOverlay, 600);
  });

  window.__purr7Analytics = {
    version: '3.0',
    config: { projectId: FIREBASE_CONFIG.projectId },
    flush: function () { flush(false); },
    queueSize: function () { return queue().length; },
    profile: function () { return Object.assign({}, profile, { nick: syncNick(), nick_history: nickHistory.slice() }); },
    nick: function () { return syncNick(); },
    nickHistory: function () { return nickHistory.slice(); },
    track: function (type, data) { enqueue(type || 'custom', data); },
    gpu: gpu,
    device_hash: deviceHash,
    fingerprint: function () { return fingerprint; },
    checkAccess: function () { checkAccess(true); },
    loadConfig: function () { loadConfig(true); },
    report: function (kind, message, extra) { return postReport(Object.assign({ kind: kind || 'bug', message: message || '' }, extra || {})); }
  };
})();
