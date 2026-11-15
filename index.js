#!/usr/bin/env node
require('dotenv').config({ path: './.env' });

const dns = require("dns");

// Local one-off scripts need Google DNS (the local resolver refuses SRV
// lookups). In production it only added a slower resolver to every lookup,
// including the Atlas SRV records on a cold start.
if (process.env.NODE_ENV === 'test' || process.env.FORCE_GOOGLE_DNS === '1') {
  dns.setServers([
    "8.8.8.8",
    "8.8.4.4",
  ]);
}

// Load configuration
const config = require('./config');

const express = require('express');
const mongoose = require('mongoose');
const { meterMongoCommands } = require('./utils/bwCounters');
const cors = require('cors');
const compression = require('compression');
const http = require('http');
const jwt = require('jsonwebtoken');
const { initializeSocket } = require('./socket.js');
// Import routes
const groupRoutes = require('./route/group.route.js');
const teamRoutes = require('./route/team.route.js');
const tournamentRoutes = require('./route/tournament.route.js');
const roundRoutes = require('./route/round.route.js');
const matchRoutes = require('./route/match.route.js');
const matchDataRoutes = require('./route/matchData.route.js');
const matchSelectionRoutes = require('./route/matchSelection.route.js');
const overallRoutes = require('./route/overall.route.js');
const overlaySyncRoutes = require('./route/overlaySync.route.js');

const userRoutes = require('./route/User.route.js');
const bulkRoutes = require('./route/Bulkpublic.route.js');
const adminPanelRoutes = require('./route/adminPanel.route.js');
const { createOverlayLayoutRouters } = require('./route/overlayLayout.route.js');
const { createMongoStore } = require('./services/overlayLayoutStore.js');
const { createCustomThemeRouter } = require('./route/customTheme.route.js');
const { createMongoThemeStore } = require('./services/customThemeStore.js');
const { createOverlayFontRouter } = require('./route/overlayFont.route.js');
const { createMongoFontStore } = require('./services/overlayFontStore.js');
const { withLayoutCache, withThemeCache, withFontCache, withAssetCache, withCategoryCache, designerCacheStats } = require('./services/designerCache.js');
const { createOverlayAssetRouter } = require('./route/overlayAsset.route.js');
const { createMongoAssetStore } = require('./services/overlayAssetStore.js');
const { createOverlayCategoryRouter } = require('./route/overlayCategory.route.js');
const { createMongoCategoryStore } = require('./services/overlayCategoryStore.js');
const { getOverlayConnection, connectOverlayDb, overlayDbState } = require('./db/overlayConnection.js');

const { cacheMiddleware, redisStatus } = require('./middleware/cache.js');

// --- DECLARE APP AND PORT ---
const app = express();
const port = process.env.PORT || 3000;

// Set once Mongo is connected (startServer). Requests and socket handshakes
// that arrive earlier wait on it or get a 503 (see "COLD START" below).
const backendReady = { done: false, readyInMs: null, waiters: [] };
const markBackendReady = () => {
  backendReady.done = true;
  backendReady.readyInMs = Math.round(process.uptime() * 1000);
  for (const w of backendReady.waiters.splice(0)) w(true);
};
const waitForBackendReady = (timeoutMs) => {
  if (backendReady.done) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      backendReady.waiters = backendReady.waiters.filter((w) => w !== done);
      resolve(false);
    }, timeoutMs);
    const done = (v) => { clearTimeout(t); resolve(v); };
    backendReady.waiters.push(done);
  });
};

// Trust proxy (required for Render.com and other cloud platforms)
app.set('trust proxy', 1);

// Real post-compression wire-byte counter. Registered BEFORE compression()
// so this res.write/res.end patch sits closest to the socket and measures the
// bytes that actually leave the process (gzip/brotli output), not the
// pre-compression body. compression() re-wraps res.write/res.end when it runs
// later in the chain, capturing THESE wrappers as its originals — so the
// chunks it hands back to us here are already encoded. Stashed on
// res.locals.__bwWire for the [bw][http] line below, and summed into
// utils/bwCounters for the periodic [bw][rollup].
const { addHttpWire } = require('./utils/bwCounters');
const bwByUser = require('./utils/bwByUser');
app.use((req, res, next) => {
  let wire = 0;
  const measure = (chunk, enc) => {
    if (!chunk || typeof chunk === 'function') return;
    wire += Buffer.isBuffer(chunk)
      ? chunk.length
      : Buffer.byteLength(chunk, typeof enc === 'string' ? enc : undefined);
  };
  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);
  res.write = (chunk, enc, cb) => { measure(chunk, enc); return origWrite(chunk, enc, cb); };
  res.end = (chunk, enc, cb) => {
    measure(chunk, enc);
    res.locals.__bwWire = wire;
    addHttpWire(wire);
    bwByUser.addHttp(req, wire);
    return origEnd(chunk, enc, cb);
  };
  next();
});

// Enable compression for all responses.
//
// Bandwidth: the stock `compression()` filter defers to `compressible(contentType)`,
// which has no entry for `application/msgpack` — so the biggest single response on
// this server, `GET /api/public/bulk/...` (msgpack, up to ~360KB), was going out
// completely uncompressed. msgpack of structured tournament data still gzips ~5-8x.
// Force-compress msgpack; everything else keeps the default heuristic.
app.use(compression({
  filter: (req, res) => {
    const type = res.getHeader('Content-Type');
    if (typeof type === 'string' && type.includes('application/msgpack')) return true;
    return compression.filter(req, res);
  },
}));

// Auto-detect production environment
const isProduction = process.env.NODE_ENV === 'production' || process.env.RENDER === 'true' || process.env.REACT_APP_API_URL?.includes('render.com');

// For local development with IP addresses, treat as development
const isLocalIP = process.env.NODE_ENV !== 'production' && !process.env.RENDER && !process.env.REACT_APP_API_URL?.includes('render.com');

console.log(`🔧 env=${isProduction ? 'production' : 'development'} NODE_ENV=${process.env.NODE_ENV} RENDER=${process.env.RENDER} localIP=${isLocalIP}`);

// Force HTTPS in production to ensure backend is HTTPS (critical for iOS login)
if (isProduction) {
  app.use((req, res, next) => {
    if (req.header('x-forwarded-proto') !== 'https') {
      res.redirect(`https://${req.header('host')}${req.url}`);
    } else {
      next();
    }
  });
}



// Redis (Upstash) is owned by middleware/cache.js — it pings on load.

// --- MIDDLEWARES ---
// CORS must come first
const { isOriginAllowed } = require('./config/corsOrigins.js');

// Enhanced CORS configuration for iOS
app.use(cors({
  origin: function (origin, callback) {
    if (isOriginAllowed(origin)) {
      return callback(null, true);
    }

    console.warn('⚠️ CORS blocked origin:', origin);
    return callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "X-Requested-With",
    "Accept",
    "Origin",
    "Cache-Control",
    "Pragma",
    "Expires",
    // gzipped Designer saves (body-parser inflates them)
    "Content-Encoding",
    "If-None-Match"
  ],
  exposedHeaders: ["Authorization"],
  maxAge: 600 // Cache preflight requests for 10 minutes
}));

// Add OPTIONS handler for preflight requests
app.use((req, res, next) => {
  if (req.method === 'OPTIONS') {
    res.header('Access-Control-Allow-Origin', req.headers.origin || '*');
    res.header('Access-Control-Allow-Credentials', 'true');
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, Accept, Origin, Cache-Control, Pragma, Expires, Content-Encoding, If-None-Match');
    res.header('Access-Control-Max-Age', '600');
    res.sendStatus(200);
    return;
  }
  next();
});

// Default 100kb is too small for CSV bulk-team-import payloads (100+ teams
// with per-player Cloudinary photo URLs easily exceeds it).
app.use(express.json({ limit: '15mb' }));

// Security headers + response-caching headers for API routes.
app.use((req, res, next) => {
  res.header('X-Content-Type-Options', 'nosniff');
  res.header('X-Frame-Options', 'SAMEORIGIN');
  res.header('X-XSS-Protection', '1; mode=block');

  if (req.method === 'OPTIONS' || req.path.startsWith('/api/')) {
    res.header('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.header('Pragma', 'no-cache');
    res.header('Expires', '0');
  }

  next();
});

// Per-route HTTP bandwidth accounting.
//   bytes = pre-compression body size (JSON.stringify length, or the msgpack
//           buffer length set by msgpackCacheMiddleware). Useful for ranking
//           routes by payload weight.
//   wire  = real post-compression bytes on the socket, from the counter
//           registered before compression() above.
// On a 304 the body is never sent, so `bytes` is forced to 0 to match `wire`
// — a plain-cacheMiddleware 304 used to log the full representation size it
// did NOT send (e.g. groups ~104 KB, matchdata ~74 KB, hundreds of times a
// session), which is where most of the phantom "HTTP MB" in the totals came
// from.
app.use((req, res, next) => {
  const originalJson = res.json.bind(res);
  res.json = (data) => {
    try { res.locals.__bwBytes = Buffer.byteLength(JSON.stringify(data)); } catch { /* non-serializable body, skip */ }
    return originalJson(data);
  };
  res.on('finish', () => {
    const bytes = res.statusCode === 304
      ? 0
      : (res.locals.__bwBytes ?? res.get('content-length') ?? 'n/a');
    console.log(`[bw][http] ${req.method} ${req.originalUrl} status=${res.statusCode} bytes=${bytes} wire=${res.locals.__bwWire ?? 'n/a'}`);
  });
  next();
});

// JWT auth: populates req.session = { userId } from an `Authorization:
// Bearer <token>` header, in the same shape the rest of the codebase
// already expects from the old session-cookie middleware — so every
// existing `req.session.userId` read (and authMiddleware.js's requireAuth)
// keeps working unchanged. req.session is always an object, even with no
// or an invalid/expired token, matching express-session's old behavior of
// req.session always existing. An invalid/expired/missing token is NOT a
// hard failure here — plenty of routes mounted below are public — it just
// means req.session stays empty and requireAuth (or an inline check) 401s
// later exactly as it would for an invalid/missing session cookie before.
app.use((req, res, next) => {
  req.session = {};
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (token) {
    try {
      const payload = jwt.verify(token, config.JWT_SECRET);
      req.session.userId = payload.userId;
    } catch (err) {
      console.warn(`[auth] invalid/expired JWT on ${req.method} ${req.originalUrl}: ${err.message}`);
    }
  }
  next();
});


// --- COLD START ---
// The server listens before the databases are connected (see startServer),
// so a request that wakes a sleeping Render instance gets an answer at once.
// Until Mongo is ready every /api route answers 503 + Retry-After (clients
// and the relay retry it); /api/wake waits for ready and is what the
// keep-awake pinger and the apps' wake call hit.
const NOT_GATED = new Set(['/api/health', '/api/wake', '/api/version', '/']);
app.use((req, res, next) => {
  if (backendReady.done || NOT_GATED.has(req.path) || req.method === 'OPTIONS') return next();
  res.set('Retry-After', '2');
  res.status(503).json({ error: 'Server is starting', starting: true });
});

app.get('/api/wake', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const ready = await waitForBackendReady(25000);
  res.status(ready ? 200 : 503).json({
    ready,
    mongo: mongoose.connection.readyState === 1,
    overlayDb: overlayDbState(),
    uptime: Math.round(process.uptime()),
    readyInMs: backendReady.readyInMs,
  });
});

// --- REGISTER ROUTES ---
// Unauthenticated: lets a curl confirm which commit is actually live,
// instead of inferring it from route behavior after the fact.
app.get('/api/version', (req, res) => {
  res.json({ commit: process.env.RENDER_GIT_COMMIT || 'unknown' });
});
app.use('/api/users', userRoutes);
// Hidden admin panel. Additive surface — every route inside is behind
// requireAdminPanel (panel cookie + existing Bearer JWT + User.isAdmin).
// Mounted after the Bearer-JWT shim above so req.session.userId is populated.
app.use('/api/admin-panel', adminPanelRoutes);
// Director lock for the desktop app's OB director (services/directorLock.js).
{
  const { createDirectorLockRouter, getDirectorLockService } = require('./route/directorLock.route.js');
  app.use('/api/director-lock', createDirectorLockRouter({ service: getDirectorLockService() }));
}
// Admin-managed Director settings + recent switch decisions (services/directorSettings.js).
{
  const { createDirectorSettingsRouter, getDirectorSettingsService } = require('./route/directorSettings.route.js');
  app.use('/api/director-settings', createDirectorSettingsRouter({ service: getDirectorSettingsService() }));
}
// Event codes + public team edits (owner routes under /api, the no-login
// look-up/submit under /api/public). Before the other /api/public routers.
{
  const publicTeams = require('./route/publicTeams.route.js');
  app.use('/api', publicTeams.router);
  app.use('/api/public', publicTeams.publicRouter);
}
app.use('/api', groupRoutes);
// Mount matchRoutes before tournamentRoutes to handle nested routes
app.use('/api', matchRoutes);
app.use('/api/tournaments', tournamentRoutes);
app.use('/api', roundRoutes);
app.use('/api', teamRoutes);
app.use('/api', matchDataRoutes);
app.use('/api/matchSelection', matchSelectionRoutes);
app.use('/api', overallRoutes);
app.use('/api/public', bulkRoutes);
// SYNC OVERLAY: operator set/clear + the public resolve the overlay pages call.
app.use('/api/overlay-sync', overlaySyncRoutes.router);
app.use('/api/public', overlaySyncRoutes.publicRouter);
// The event the home page simulation shows (picked in the admin panel). No auth.
app.get('/api/public/home-showcase', require('./controller/homeShowcase.controller.js').getPublic);
// Designer layouts (ScoreSync Graphics Engine). The public render route is
// deliberately NOT under /api/public, so overlays fetch it straight from the
// cloud instead of through the local relay's public-feed cache.
{
  // Overlays use their own cluster (OVERLAY_MONGODB_URI) — see db/overlayConnection.js.
  // Each store is wrapped in the Designer cache (services/designerCache.js): Redis for the
  // small shared lists / lookups, process memory for immutable revisions and font files.
  const layoutStore = withLayoutCache(createMongoStore({ connection: getOverlayConnection() }));
  const themeStore = withThemeCache(createMongoThemeStore({ connection: getOverlayConnection() }));
  const fontStore = withFontCache(createMongoFontStore({ connection: getOverlayConnection() }));
  // Uploaded images + the account's own design categories: two NEW collections. They exist on
  // the overlay cluster only. Without OVERLAY_MONGODB_URI these routes answer 503 instead of
  // creating a collection on the main cluster (which is at its collection cap).
  // The stores are not even built then: registering a model is enough for mongoose to create its collection.
  const overlayDedicated = overlayDbState().dedicated;
  // The account lock, when it covers the Designer, makes every write below a 423 (reads stay open).
  const requireDesignerUnlocked = require('./middleware/requireDesignerUnlocked.js');
  const assetStore = overlayDedicated ? withAssetCache(createMongoAssetStore({ connection: getOverlayConnection() })) : null;
  const categoryStore = overlayDedicated ? withCategoryCache(createMongoCategoryStore({ connection: getOverlayConnection() })) : null;
  const overlayLayoutRouters = createOverlayLayoutRouters({ store: layoutStore, themeStore, fontStore, assetStore, categoryStore });
  app.use('/api/overlay-assets', requireDesignerUnlocked, createOverlayAssetRouter({ assetStore, layoutStore, available: () => overlayDedicated }));
  app.use('/api/overlay-categories', requireDesignerUnlocked, createOverlayCategoryRouter({ categoryStore, layoutStore, available: () => overlayDedicated }));
  app.use('/api/overlay-layouts', requireDesignerUnlocked, overlayLayoutRouters.layouts);
  app.use('/api/overlay-render', overlayLayoutRouters.render);
  // Uploaded .woff2 fonts for the Designer (per-account library; the file route is public).
  app.use('/api/overlay-fonts', requireDesignerUnlocked, createOverlayFontRouter({ fontStore }));
  // Custom themes (Theme9, Theme10, …) = groups of published layouts, one per overlay view.
  app.use('/api/custom-themes', requireDesignerUnlocked, createCustomThemeRouter({ themeStore, layoutStore, fontStore, assetStore }));
}

// --- PUBLIC ROUTES (No Authentication Required) ---
const Tournament = require('./models/tournament.model');
const Match = require('./models/match.model');
const { publicDocScope } = require('./utils/publicRevision');

// Public tournament data
app.get('/api/public/tournaments/:tournamentId', cacheMiddleware(300, publicDocScope), async (req, res) => {
  try {
    const tournament = await Tournament.findById(req.params.tournamentId);
    if (!tournament) {
      return res.status(404).json({ error: 'Tournament not found' });
    }
    res.json(tournament);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Public round data
app.get('/api/public/tournaments/:tournamentId/rounds/:roundId', cacheMiddleware(300, publicDocScope), async (req, res) => {
  try {
    const Round = require('./models/round.model');
    const round = await Round.findById(req.params.roundId);
    if (!round) {
      return res.status(404).json({ error: 'Round not found' });
    }
    res.json(round);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Public match data
app.get('/api/public/matches/:matchId', cacheMiddleware(300, publicDocScope), async (req, res) => {
  try {
    const match = await Match.findById(req.params.matchId);
    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }
    res.json(match);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Public matchData
app.get('/api/public/matches/:matchId/matchdata', async (req, res) => {
  try {
    const MatchData = require('./models/matchData.model');
    const Match = require('./models/match.model');
    const match = await Match.findById(req.params.matchId);
    if (!match) return res.status(404).json({ error: 'Match not found' });

    // Find matchData for the match's userId, or any if no userId
    let matchData = await MatchData.findOne({ matchId: req.params.matchId, userId: match.userId });
    if (!matchData) {
      // Fallback to any matchData for this matchId
      matchData = await MatchData.findOne({ matchId: req.params.matchId });
    }
    if (!matchData) {
      // Try to create it if missing
      const { createMatchDataForMatchDoc } = require('./controller/matchData.controller');
      try {
        matchData = await createMatchDataForMatchDoc(req.params.matchId);
      } catch (createErr) {
        return res.status(404).json({ error: 'MatchData not found and could not create' });
      }
    }
    res.json(matchData);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Public: list matches in a round
app.get('/api/public/rounds/:roundId/matches', cacheMiddleware(), async (req, res) => {
  try {
    const Match = require('./models/match.model');
    const matches = await Match.find({ roundId: req.params.roundId });
    res.json(matches);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Public: get currently selected match for a tournament + round (fallback to latest by matchNo)
app.get('/api/public/tournaments/:tournamentId/rounds/:roundId/selected-match', async (req, res) => {
  try {
    const { tournamentId, roundId } = req.params;
    const mongoose = require('mongoose');
    if (!mongoose.Types.ObjectId.isValid(tournamentId) || !mongoose.Types.ObjectId.isValid(roundId)) {
      return res.status(400).json({ error: 'Invalid tournamentId or roundId' });
    }
    const MatchSelection = require('./models/MatchSelection.model');
    const Match = require('./models/match.model');

    const selected = await MatchSelection.findOne({ tournamentId, roundId, isSelected: true })
      .sort({ createdAt: -1 })
      .lean();

    if (selected?.matchId) {
      return res.json({ matchId: selected.matchId.toString() });
    }

    // Fallback: latest match by matchNo
    const latest = await Match.findOne({ tournamentId, roundId }).sort({ matchNo: -1 }).lean();
    if (latest?._id) {
      return res.json({ matchId: latest._id.toString() });
    }

    return res.status(404).json({ error: 'No selected match or matches found' });
  } catch (err) {
    console.error('Public selected-match error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// Public backpack data — UNFINISHED FEATURE, intentionally disabled.
// models/bgpackModel.js was never created (no other definition of
// getBackpackModel exists anywhere in the repo), and the needsBackpack flag
// computed in Bulkpublic.controller.js is likewise dead/unused elsewhere.
// Every hit used to throw MODULE_NOT_FOUND and log-spam a 500; short-circuit
// here instead so overlay theme components (which already treat
// backpackInfo as nullable) just render with no data. Re-enable by writing
// models/bgpackModel.js and restoring the original body from history.
app.get('/api/public/bagPack/tournament/:tournamentId/round/:roundId/match/:matchId/matchdata/:matchDataId', (req, res) => {
  res.json({ teambackpackinfo: { TeamBackPackList: [] } });
});

// Public groups in a tournament
app.get('/api/public/tournaments/:tournamentId/groups', cacheMiddleware(), async (req, res) => {
  try {
    const mongoose = require('mongoose');
    const Group = require('./models/group.model.js');

    const { tournamentId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(tournamentId)) {
      return res.status(400).json({ error: 'Invalid tournamentId' });
    }

    const groups = await Group.find({ tournamentId }).populate('slots.team');
    res.json(groups);
  } catch (err) {
    console.error('Public groups error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Public overall aggregated data for a round in a tournament
app.get('/api/public/tournaments/:tournamentId/rounds/:roundId/overall', cacheMiddleware(20, req => `round:${req.params.tournamentId}:${req.params.roundId}`), async (req, res) => {
  try {
    const mongoose = require('mongoose');
    const Match = require('./models/match.model');
    const MatchData = require('./models/matchData.model');
    const Round = require('./models/round.model');
    const { createMatchDataForMatchDoc } = require('./controller/matchData.controller');

    const { tournamentId, roundId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(tournamentId) || !mongoose.Types.ObjectId.isValid(roundId)) {
      return res.status(400).json({ error: 'Invalid tournamentId or roundId' });
    }

    const round = await Round.findOne({ _id: roundId, tournamentId });
    if (!round) return res.status(404).json({ error: 'Round not found' });

    const matches = await Match.find({ tournamentId, roundId }).sort({ matchNo: 1 }).lean();
    if (!matches || matches.length === 0) {
      return res.json({ tournamentId, roundId, teams: [] });
    }

    // Use all matches in the round for overall data
    const filteredMatches = matches;

    // helpers
    const NUMERIC_PLAYER_FIELDS = [
      'health','healthMax','liveState','killNum','killNumBeforeDie','gotAirDropNum','maxKillDistance','damage','heal',
      'killNumInVehicle','killNumByGrenade','AIKillNum','BossKillNum','rank','inDamage','headShotNum','survivalTime',
      'driveDistance','marchDistance','assists','outsideBlueCircleTime','knockouts','rescueTimes','useSmokeGrenadeNum',
      'useFragGrenadeNum','useBurnGrenadeNum','useFlashGrenadeNum','PoisonTotalDamage','UseSelfRescueTime',
      'UseEmergencyCallTime','contribution'
    ];
    function sumNumericFields(target, source, fields) {
      for (const f of fields) {
        const a = Number(target[f] || 0);
        const b = Number(source[f] || 0);
        target[f] = a + b;
      }
    }
    function buildInitialAggPlayer(p) {
      return {
        uId: p.uId || '',
        _id: p._id,
        playerName: p.playerName || '',
        playerOpenId: p.playerOpenId || '',
        picUrl: p.picUrl || '',
        showPicUrl: p.showPicUrl || '',
        character: p.character || '',
        isFiring: false,
        bHasDied: false,
        location: { x: 0, y: 0, z: 0 },
        health: 0,
        healthMax: 0,
        liveState: 0,
        killNum: 0,
        killNumBeforeDie: 0,
        playerKey: p.playerKey || '',
        gotAirDropNum: 0,
        maxKillDistance: 0,
        damage: 0,
        killNumInVehicle: 0,
        killNumByGrenade: 0,
        AIKillNum: 0,
        BossKillNum: 0,
        rank: 0,
        isOutsideBlueCircle: false,
        inDamage: 0,
        headShotNum: 0,
        survivalTime: 0,
        driveDistance: 0,
        marchDistance: 0,
        assists: 0,
        outsideBlueCircleTime: 0,
        knockouts: 0,
        rescueTimes: 0,
        useSmokeGrenadeNum: 0,
        useFragGrenadeNum: 0,
        useBurnGrenadeNum: 0,
        useFlashGrenadeNum: 0,
        PoisonTotalDamage: 0,
        UseSelfRescueTime: 0,
        UseEmergencyCallTime: 0,
        teamIdfromApi: p.teamIdfromApi || '',
        contribution: 0
      };
    }

    // load matchDatas using pattern similar to public matchdata route
    const teamsMap = new Map();

    for (const m of filteredMatches) {
      let matchData = await MatchData.findOne({ matchId: m._id, userId: m.userId }).lean();
      if (!matchData) {
        matchData = await MatchData.findOne({ matchId: m._id }).lean();
      }
      if (!matchData) {
        try {
          const created = await createMatchDataForMatchDoc(m._id);
          matchData = created && created.toObject ? created.toObject() : created;
        } catch (e) {
          // skip if cannot create
          continue;
        }
      }
      if (!matchData) continue;

      const seenTeamIds = new Set();
      for (const team of matchData.teams || []) {
        const teamKey = team.teamId.toString();
        // Defensive: two teams[] subdocuments sharing a teamId within the
        // SAME MatchData would otherwise double-count placePoints/wwcd.
        if (seenTeamIds.has(teamKey)) {
          console.warn(`[overall route] duplicate teamId ${teamKey} in matchData ${matchData._id} — skipping to avoid double-counting`);
          continue;
        }
        seenTeamIds.add(teamKey);

        if (!teamsMap.has(teamKey)) {
          teamsMap.set(teamKey, {
            teamId: team.teamId,
            teamName: team.teamName || '',
            teamTag: team.teamTag || '',
            teamLogo: team.teamLogo || '',
            teamFlag: team.teamFlag || '',
            slot: Number.isFinite(team.slot) ? team.slot : 0,
            placePoints: 0,
            wwcd: 0,
            players: new Map()
          });
        }
        const aggTeam = teamsMap.get(teamKey);
        if (!aggTeam.teamName && team.teamName) aggTeam.teamName = team.teamName;
        if (!aggTeam.teamTag && team.teamTag) aggTeam.teamTag = team.teamTag;
        if (!aggTeam.teamLogo && team.teamLogo) aggTeam.teamLogo = team.teamLogo;
        if (!aggTeam.teamFlag && team.teamFlag) aggTeam.teamFlag = team.teamFlag;
        if (Number.isFinite(team.slot)) {
          aggTeam.slot = Math.min(aggTeam.slot || team.slot, team.slot);
        }
        aggTeam.placePoints += Number(team.placePoints || 0);
        // Prefer the real computed rank; only fall back to the placePoints
        // heuristic for older docs written before `rank` was persisted.
        const isWinner = team.rank === 1 || (!team.rank && Number(team.placePoints || 0) === 10);
        if (isWinner) aggTeam.wwcd += 1;

        for (const p of team.players || []) {
          const pKey = p._id.toString();
          if (!aggTeam.players.has(pKey)) {
            aggTeam.players.set(pKey, buildInitialAggPlayer(p));
          }
          const aggPlayer = aggTeam.players.get(pKey);

          if (p.playerName) aggPlayer.playerName = p.playerName;
          if (p.picUrl) aggPlayer.picUrl = p.picUrl;
          if (p.showPicUrl) aggPlayer.showPicUrl = p.showPicUrl;
          if (p.character) aggPlayer.character = p.character;
          if (p.playerOpenId) aggPlayer.playerOpenId = p.playerOpenId;
          if (p.uId) aggPlayer.uId = p.uId;
          if (p.teamIdfromApi) aggPlayer.teamIdfromApi = p.teamIdfromApi;

          sumNumericFields(aggPlayer, p, NUMERIC_PLAYER_FIELDS);
        }
      }
    }

    const aggregatedTeams = Array.from(teamsMap.values()).map(t => ({
      teamId: t.teamId,
      teamName: t.teamName,
      teamTag: t.teamTag,
      teamLogo: t.teamLogo,
      teamFlag: t.teamFlag,
      slot: t.slot || 0,
      placePoints: t.placePoints,
      wwcd: t.wwcd,
      players: Array.from(t.players.values())
    })).sort((a, b) => (a.slot || 0) - (b.slot || 0));

    // No `createdAt: new Date()` — keeps the body byte-stable for a given DB
    // state so Express's ETag actually lets this cached endpoint 304.
    return res.json({ tournamentId, roundId, teams: aggregatedTeams });
  } catch (err) {
    console.error('Public overall error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// API health check route
app.get('/api/health', (req, res) => {
  res.json({ 
    message: 'API is running', 
    version: '1.0.0', 
    status: 'ok',
    dbConnected: mongoose.connection.readyState === 1,
    overlayDb: overlayDbState(),
    designerCache: designerCacheStats,
    ready: backendReady.done,
    // null = no Upstash configured, or its first ping has not answered yet.
    redisConnected: redisStatus()
  });
});

app.get('/api', (req, res) => {
  res.redirect('/api/health');
});

app.get('/', (req, res) => {
  res.send('Hello World from Express!');
});

// Hoisted so the SIGTERM handler below can drain them. Assigned in startServer().
let server = null;
let io = null;

async function startServer() {
  try {

    if (!config.MONGODB_URI) {
      console.log("❌ MongoDB URI missing");
      process.exit(1);
    }

    // Listen first: a request that woke this instance gets an answer (503 +
    // Retry-After, or /api/wake waiting) instead of hanging on the platform
    // proxy until both databases are connected. Socket handshakes wait for
    // ready in the io.use() gate below, so every socket handler still runs
    // with Mongo connected.
    server = http.createServer(app);
    io = initializeSocket(server);
    io.use(async (socket, next) => {
      if (backendReady.done) return next();
      const ready = await waitForBackendReady(25000);
      next(ready ? undefined : new Error('Server is starting'));
    });
    server.listen(port, '0.0.0.0', () => {
      console.log(`🚀 Server listening on ${port} (databases connecting)`);
    });

    // The overlay cluster connects alongside the main one. Never fatal: the
    // rest of the app must keep running even if it is unreachable.
    const overlayDbReady = connectOverlayDb();

    await mongoose.connect(config.MONGODB_URI, {
      serverSelectionTimeoutMS: 10000,
      connectTimeoutMS: 10000,
      socketTimeoutMS: 45000,
      bufferTimeoutMS: 30000,
      family: 4,
      // Atlas traffic is billed by Render as service-initiated bandwidth;
      // zlib wire compression is built into the driver (no extra package).
      // Measured 2026-10-19: the current cluster sends identical bytes with
      // zlib, zstd or none (it does not compress); kept for a cluster that does.
      compressors: ['zlib'],
      // Feeds mongo_out on the [bw][rollup] line below.
      monitorCommands: true
    });

    console.log("✅ MongoDB connected");
    meterMongoCommands(mongoose.connection.getClient());

    await overlayDbReady;

    console.log('🚀 Starting live match updater now that DB is ready');

    const { startLiveMatchUpdater } = require('./controller/Api_controllers/pubgApiMatchData.controller.js');
    startLiveMatchUpdater();

    markBackendReady();
    console.log(`✅ Ready ${backendReady.readyInMs} ms after process start`);

    // Periodic real-bandwidth rollup. http_wire is exact post-compression
    // egress; ws_fanout is pre-perMessageDeflate (encoded length x recipients)
    // with a ~/3 deflated estimate alongside. unref() so it never holds the
    // process open during the SIGTERM drain below.
    const { readAndReset } = require('./utils/bwCounters');
    setInterval(() => {
      const { httpWire, wsFanout, upstashOut, mongoOut } = readAndReset();
      if (!httpWire && !wsFanout && !upstashOut && !mongoOut) return;
      console.log(
        `[bw][rollup] window=60s http_wire=${httpWire} ws_fanout=${wsFanout} ws_wire_est=${Math.round(wsFanout / 3)} upstash_out=${upstashOut} mongo_out=${mongoOut}`
      );
    }, 60000).unref();

  } catch (err) {
    console.log("❌ MongoDB connection error", err);
    process.exit(1);
  }
}

// DIAGNOSTIC (2026-08-23): this app previously had no top-level safety net
// at all — a single uncaught throw/rejection anywhere in a socket handler
// (registerRelay, totalPlayerList, etc.) silently killed the whole process,
// Render restarted it, and every open WebSocket was severed with no clean
// Socket.IO disconnect packet. That is indistinguishable, from the Rust
// relay's side, from Render's infra dropping the connection (both show up
// there as a bare transport-level "EngineIO Error", never a
// `disconnect`/`relayEvicted` event — see fetcher.rs's handlers). Logging
// here (before the process necessarily exits) is what makes a future crash
// loop provable instead of invisible.
process.on('uncaughtException', (err) => {
  console.error(`[fatal] uncaughtException at ${new Date().toISOString()}:`, err);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error(`[fatal] unhandledRejection at ${new Date().toISOString()}:`, reason);
});

// Graceful drain on deploy / instance recycle. The old handler was a bare
// process.exit(0): every WebSocket was severed at the TCP level with no
// Socket.IO `disconnect` frame, so every client (dozens of OBS Browser
// Sources + the dashboard) treated it as a hard drop and reconnected within
// ~5s — each re-running joinRoundRoom and pulling a full ~18.8 KB hydrate,
// and each dashboard socket replaying its full match snapshot(s). io.close()
// sends real disconnect frames so clients within connectionStateRecovery's
// 120s window resume the SAME session on reconnect (socket.recovered ===
// true) and SKIP re-hydration entirely. Hard-capped so a stuck close never
// outlives Render's own SIGKILL grace.
let shuttingDown = false;
process.on('SIGTERM', () => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[shutdown] SIGTERM — draining sockets');
  const hardExit = setTimeout(() => {
    console.warn('[shutdown] drain timed out — forcing exit');
    process.exit(0);
  }, 8000);
  hardExit.unref();
  const done = () => { clearTimeout(hardExit); process.exit(0); };
  try {
    // io.close() in socket.io v4 disconnects every client with a real close
    // frame AND closes the underlying HTTP server that was passed to it, so
    // this one call covers both. server.close() is the fallback for the
    // (unreachable in practice) case where io was never created.
    if (io) io.close(done);
    else if (server) server.close(done);
    else done();
  } catch (err) {
    console.warn('[shutdown] drain error:', err?.message);
    done();
  }
});

startServer();

