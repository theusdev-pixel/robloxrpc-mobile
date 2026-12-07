(() => {
  "use strict";
  /*
   * RobloxRPC Mobile v0.3.3 (Xay Edition — background-friendly 5s polling)
   * Independent, opt-in, read-only integration with public Roblox APIs.
   * Requires a Vendetta-compatible runtime and Discord's LOCAL_ACTIVITY_UPDATE.
   * Does not read, transmit, or store Discord/Roblox credentials.
   */

  const SOURCE = "robloxrpc:mobile";
  const CHECK_EVERY_MS = 5000;
  const RATE_LIMIT_BACKOFF_MS = 60000;
  const MAX_BACKOFF_MS = 300000;
  const REQUEST_TIMEOUT_MS = 14000;
  const USER_API = "https://users.roblox.com";
  const PRESENCE_API = "https://presence.roblox.com";
  const GAMES_API = "https://games.roblox.com";
  const THUMBNAILS_API = "https://thumbnails.roblox.com";
  // Static original fallback artwork, uploaded alongside this plugin on GitHub Pages.
  const FALLBACK_IMAGE = "https://theusdev-pixel.github.io/robloxrpc-mobile/roblox-fallback.png";
  // Same public asset application used by Endcord's own CustomRPC implementation.
  const IMAGE_ASSET_APPLICATION = "1108588077900898414";
  const externalCache = new Map();

  const app = {
    enabled: false,
    generation: 0,
    timer: null,
    requestBusy: false,
    accountKey: "",
    accountSource: "",
    linkedConnectionStatus: "Not checked",
    account: null,
    gameUniverseId: null,
    startedAt: null,
    gameInfo: null,
    gameCache: new Map(),
    status: "Not configured",
    error: "",
    lastCheck: 0,
    lastAttempt: 0,
    presenceProbe: "Not checked",
    imageStatus: "Not checked",
    imageSource: "None",
    cooldownUntil: 0,
    rateLimitCount: 0,
    lastPublished: "",
  };

  function apiRef() {
    if (typeof vendetta !== "undefined") return vendetta;
    throw new Error("Vendetta plugin API was not provided by this client.");
  }

  function storage() {
    const obj = apiRef().plugin && apiRef().plugin.storage;
    if (!obj) throw new Error("Plugin storage is unavailable.");
    return obj;
  }

  function logError(title, err) {
    try { apiRef().logger?.warn?.(title, err); } catch (_) {}
  }

  function config() {
    const data = storage();
    return {
      identity: String(data.identity || "").trim(), // Manual fallback; backwards compatible with v0.1.
      useLinkedRoblox: data.useLinkedRoblox !== false,
      showUsername: data.showUsername !== false,
      showElapsed: data.showElapsed !== false,
      // Preserve the old toggle preference for users upgrading from 0.3.1.
      imageMode: ["auto", "fallback", "custom", "none"].includes(data.imageMode)
        ? data.imageMode : data.showGameIcon === false ? "none" : (data.customImageUrl ? "custom" : "auto"),
      customImageUrl: String(data.customImageUrl || "").trim(),
      showViewGame: data.showViewGame !== false,
      rpcTitle: String(data.rpcTitle || "Roblox").trim().slice(0, 64),
      customState: String(data.customState || "").trim().slice(0, 128),
    };
  }

  function dispatcher() {
    const metro = apiRef().metro;
    const found = metro?.common?.FluxDispatcher || metro?.findByProps?.("dispatch", "subscribe");
    return found && typeof found.dispatch === "function" ? found : null;
  }

  function activityUpdate(activity) {
    const flux = dispatcher();
    if (!flux) {
      app.status = "Discord activity dispatcher unavailable";
      return false;
    }
    try {
      flux.dispatch({ type: "LOCAL_ACTIVITY_UPDATE", socketId: SOURCE, activity: activity || {} });
      return true;
    } catch (err) {
      app.status = "Could not update Discord activity";
      logError("Discord activity update failed", err);
      return false;
    }
  }

  function hidePresence() {
    app.gameUniverseId = null;
    app.startedAt = null;
    app.gameInfo = null;
    app.imageStatus = "No active game";
    app.imageSource = "None";
    app.lastPublished = "";
    activityUpdate(null);
  }

  function validIdentity(value) {
    if (!value) return "Enter your Roblox username or numeric User ID.";
    if (/^\d{1,16}$/.test(value)) {
      const id = Number(value);
      return Number.isSafeInteger(id) && id > 0 ? "" : "Invalid User ID.";
    }
    if (!/^[a-zA-Z0-9_]{3,20}$/.test(value)) return "Use a valid Roblox username (3–20 letters, digits or underscores).";
    return "";
  }

  async function fetchJson(url, options) {
    let abortTimer;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    try {
      if (controller) abortTimer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      const response = await fetch(url, {
        ...options,
        credentials: "omit",
        signal: controller?.signal,
        headers: {
          "Accept": "application/json",
          ...(options?.headers || {}),
        },
      });
      if (!response.ok) {
        if (response.status === 429) throw new Error("Roblox rate limit (429). Try again later.");
        if (response.status === 401 || response.status === 403) throw new Error("Roblox rejected the public request. The API may have changed or blocked this client.");
        throw new Error(`Roblox request failed (HTTP ${response.status}).`);
      }
      return await response.json();
    } finally {
      if (abortTimer) clearTimeout(abortTimer);
    }
  }

  // Read only the Roblox entry of this account's existing Discord connections.
  // Endcord's Vendetta compatibility API exposes metro.findByStoreName, but
  // Discord may rename/remove ConnectedAccounts on some client versions.
  // Do NOT use account access tokens, GET /connections/*/access-token, or
  // Discord's raw authenticated REST endpoints here.
  function linkedRobloxIdentity() {
    const metro = apiRef().metro || {};
    const storeNames = ["ConnectedAccounts", "ConnectedAccountsStore"];
    const stores = [];
    if (typeof metro.findByStoreName === "function") {
      for (const name of storeNames) {
        try {
          const store = metro.findByStoreName(name);
          if (store && !stores.includes(store)) stores.push(store);
        } catch (_) { /* Discord builds may not have this store */ }
      }
    }
    // A fallback for builds that expose the exports but not a store name.
    if (typeof metro.findByProps === "function") {
      try {
        const store = metro.findByProps("getAccounts", "getAccount");
        if (store && !stores.includes(store)) stores.push(store);
      } catch (_) {}
    }
    if (!stores.length) {
      return { status: "Linked accounts store unavailable in this client", identity: null };
    }
    for (const store of stores) {
      if (typeof store.getAccounts !== "function") continue;
      let accounts;
      try { accounts = store.getAccounts(); } catch (_) { continue; }
      if (!Array.isArray(accounts)) continue;
      const item = accounts.find(entry => String(entry?.type || "").toLowerCase() === "roblox" && !entry?.revoked);
      if (!item) continue;
      const numeric = String(item.id ?? "").trim();
      if (/^\d{1,16}$/.test(numeric) && Number.isSafeInteger(Number(numeric)) && Number(numeric) > 0) {
        return { status: "Roblox connection found", identity: numeric };
      }
      // Some connection providers store only the public username.
      const username = String(item.name || item.username || "").trim();
      if (/^[A-Za-z0-9_]{3,20}$/.test(username)) {
        return { status: "Roblox connection found (username)", identity: username };
      }
      return { status: "Roblox connection has no usable public ID", identity: null };
    }
    return { status: "No linked Roblox account found", identity: null };
  }

  function chooseIdentity(options) {
    if (options.useLinkedRoblox) {
      const link = linkedRobloxIdentity();
      app.linkedConnectionStatus = link.status;
      if (link.identity) return { identity: link.identity, source: "linked" };
    } else {
      app.linkedConnectionStatus = "Linked account detection disabled";
    }
    if (options.identity && !validIdentity(options.identity)) {
      return { identity: options.identity, source: "manual" };
    }
    return { identity: "", source: "none" };
  }

  async function resolveAccount(identity) {
    const userId = /^\d+$/.test(identity) ? Number(identity) : null;
    if (userId !== null) {
      const user = await fetchJson(`${USER_API}/v1/users/${userId}`);
      if (!user?.id || !user?.name) throw new Error("Roblox account was not found.");
      return { id: Number(user.id), name: String(user.name) };
    }
    const user = await fetchJson(`${USER_API}/v1/usernames/users`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ usernames: [identity], excludeBannedUsers: false }),
    });
    const match = user?.data?.[0];
    if (!match?.id || !match?.name) throw new Error("Roblox username was not found.");
    return { id: Number(match.id), name: String(match.name) };
  }

  async function getGame(universeId, fallbackPlaceId, fallbackTitle) {
    const key = String(universeId);
    if (app.gameCache.has(key)) return app.gameCache.get(key);
    // The games API provides the experience title and its rootPlaceId for the View Game button.
    let game = null;
    try {
      const data = await fetchJson(`${GAMES_API}/v1/games?universeIds=${encodeURIComponent(key)}`);
      game = data?.data?.[0] || null;
    } catch (err) {
      logError("Roblox game metadata unavailable, using presence fallback", err);
    }
    const placeId = Number(game?.rootPlaceId || fallbackPlaceId);
    const value = {
      name: String(game?.name || fallbackTitle || "Unknown Roblox experience").slice(0, 128),
      placeId: Number.isSafeInteger(placeId) && placeId > 0 ? placeId : null,
      imageUrl: null,
    };
    // Roblox's public thumbnail endpoint returns a CDN URL for the game icon.
    // This is best-effort; image failures must never stop the RPC itself.
    try {
      const data = await fetchJson(`${THUMBNAILS_API}/v1/games/icons?universeIds=${encodeURIComponent(key)}&size=512x512&format=Png&isCircular=false`);
      const item = Array.isArray(data?.data) ? data.data.find(v => Number(v?.targetId) === Number(universeId)) || data.data[0] : null;
      const url = String(item?.imageUrl || "");
      if (/^https:\/\/(?:[a-z0-9-]+\.)*rbxcdn\.com\//i.test(url)) value.imageUrl = url;
    } catch (err) {
      logError("Roblox icon unavailable; RPC will continue", err);
    }
    app.gameCache.set(key, value);
    return value;
  }

  function imageCandidates(game, options) {
    const custom = /^https:\/\/\S{1,500}$/i.test(options.customImageUrl) ? options.customImageUrl : null;
    const auto = /^https:\/\/\S{1,500}$/i.test(game?.imageUrl || "") ? game.imageUrl : null;
    if (options.imageMode === "none") return [];
    if (options.imageMode === "fallback") return [{ url: FALLBACK_IMAGE, label: "Roblox fallback" }];
    if (options.imageMode === "custom") return [
      ...(custom ? [{ url: custom, label: "Custom URL" }] : []),
      { url: FALLBACK_IMAGE, label: "Roblox fallback" },
    ];
    return [
      ...(auto ? [{ url: auto, label: "Roblox game art" }] : []),
      { url: FALLBACK_IMAGE, label: "Roblox fallback" },
    ];
  }

  // Convert an HTTPS image URL into Discord's 'mp:' external asset format.
  // Uses the *existing Discord client HTTP module*, like Endcord CustomRPC.
  // We never access or store account tokens or connection access tokens.
  async function discordExternalImage(url) {
    if (externalCache.has(url)) return externalCache.get(url);
    const metro = apiRef().metro;
    const http = metro?.findByProps?.("getAPIBaseURL", "get");
    if (!http || typeof http.post !== "function") throw new Error("Discord HTTP image proxy unavailable");
    const response = await http.post({
      url: `/applications/${IMAGE_ASSET_APPLICATION}/external-assets`,
      body: { urls: [url] }, oldFormErrors: true,
    });
    const item = (response?.body ?? response)?.[0];
    const path = item?.external_asset_path;
    if (typeof path !== "string" || !path) throw new Error("Discord did not return an image asset");
    const result = `mp:${path.replace(/^https:\/\/media\.discordapp\.net\//, "")}`;
    externalCache.set(url, result);
    return result;
  }

  async function resolveArtwork(game, options) {
    const candidates = imageCandidates(game, options);
    if (!candidates.length) {
      app.imageStatus = "Disabled in settings";
      app.imageSource = "None";
      return null;
    }
    for (const candidate of candidates) {
      try {
        const asset = await discordExternalImage(candidate.url);
        app.imageStatus = `${candidate.label} processed by Discord proxy (display unverified)`;
        app.imageSource = candidate.label;
        return asset;
      } catch (error) {
        logError(`${candidate.label} image proxy failed`, error);
      }
    }
    // Compatibility with clients that accept ordinary HTTPS assets directly.
    // The client can still ignore it, so never claim the image is actually visible.
    const fallback = candidates[candidates.length - 1];
    app.imageSource = fallback.label;
    app.imageStatus = `${fallback.label} HTTPS submitted; proxy unavailable (display unverified)`;
    return fallback.url;
  }

  function gameActivity(account, game, options, picture) {
    const buttons = options.showViewGame && game.placeId ? ["View Game"] : undefined;
    const gameUrl = game.placeId ? `https://www.roblox.com/games/${game.placeId}/` : null;
    const defaultState = options.showUsername ? `Player: @${account.name}` : "Playing on Roblox";
    const state = options.customState ? options.customState
      .replace(/\{game\}/gi, game.name)
      .replace(/\{user\}/gi, options.showUsername ? account.name : "Roblox player")
      .slice(0, 128) : defaultState;
    return {
      application_id: picture?.startsWith("mp:") ? IMAGE_ASSET_APPLICATION : "0",
      name: options.rpcTitle || "Roblox",
      type: 0,
      flags: 1,
      details: game.name,
      state,
      timestamps: options.showElapsed && app.startedAt ? { start: app.startedAt } : undefined,
      assets: picture ? { large_image: picture, large_text: game.name } : undefined,
      buttons,
      metadata: buttons ? { button_urls: [gameUrl] } : undefined,
    };
  }

  async function sendGameActivity(account, game, options) {
    const generation = app.generation;
    const universe = app.gameUniverseId;
    const picture = await resolveArtwork(game, options);
    if (!app.enabled || generation !== app.generation || universe !== app.gameUniverseId) return;
    const nextActivity = gameActivity(account, game, options, picture);
    const signature = JSON.stringify(nextActivity);
    // Avoid dispatching the same presence every five seconds. Discord advances
    // the elapsed timer from the timestamp already published.
    if (signature !== app.lastPublished && activityUpdate(nextActivity)) {
      app.lastPublished = signature;
    }
  }

  function isCurrent(gen, key) {
    if (!app.enabled || gen !== app.generation) return false;
    const selected = chooseIdentity(config());
    return selected.source + ":" + selected.identity === key;
  }

  async function refresh() {
    if (!app.enabled || app.requestBusy || Date.now() < app.cooldownUntil) return;
    const options = config();
    const selected = chooseIdentity(options);
    const identity = selected.identity;
    const key = selected.source + ":" + identity;
    if (!identity) {
      hidePresence();
      app.status = options.useLinkedRoblox ? "Roblox not linked; enter a username/ID as fallback" : "Enter a Roblox username or User ID";
      app.error = "";
      return;
    }
    const reason = validIdentity(identity);
    if (reason) {
      hidePresence();
      app.status = "Invalid Roblox account";
      app.error = reason;
      return;
    }

    const gen = app.generation;
    app.requestBusy = true;
    app.lastAttempt = Date.now();
    app.error = "";
    app.status = selected.source === "linked" ? "Checking linked Roblox account…" : "Checking Roblox…";
    try {
      if (app.accountKey !== key || !app.account) {
        // Only public numeric ID/username is passed to Roblox's public APIs.
        const resolved = await resolveAccount(identity);
        if (!isCurrent(gen, key)) return;
        app.accountKey = key;
        app.accountSource = selected.source;
        app.account = resolved;
        hidePresence();
      }

      const result = await fetchJson(`${PRESENCE_API}/v1/presence/users`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userIds: [app.account.id] }),
      });
      if (!isCurrent(gen, key)) return;
      app.cooldownUntil = 0;
      app.rateLimitCount = 0;
      app.lastCheck = Date.now();
      const presence = Array.isArray(result?.userPresences)
        ? result.userPresences.find(item => Number(item?.userId) === app.account.id)
        : null;
      if (!presence) {
        hidePresence();
        app.presenceProbe = "No matching userPresences entry";
        app.status = "Roblox API returned no presence record";
        return;
      }

      const presenceType = Number(presence.userPresenceType);
      const universeId = Number(presence.universeId);
      const placeId = Number(presence.placeId || presence.rootPlaceId);
      const names = { 0: "Offline", 1: "Online", 2: "In game", 3: "In Studio", 4: "Invisible" };
      const knownType = Number.isInteger(presenceType) && Object.prototype.hasOwnProperty.call(names, presenceType);
      const typeLabel = knownType ? names[presenceType] : "Unknown";
      const hasUniverse = Number.isSafeInteger(universeId) && universeId > 0;
      const hasPlace = Number.isSafeInteger(placeId) && placeId > 0;
      // Only presence type and ID availability are shown. No private game/location is logged.
      app.presenceProbe = `type=${Number.isFinite(presenceType) ? presenceType : "?"} (${typeLabel}) · universe=${hasUniverse ? "available" : "unavailable"} · place=${hasPlace ? "available" : "unavailable"}`;

      if (presenceType !== 2) {
        hidePresence();
        app.status = presenceType === 0 ? "Roblox reports offline or hidden to public API"
          : presenceType === 1 ? "Roblox reports online, but not in a game"
          : presenceType === 3 ? "Roblox reports Studio, not a game"
          : presenceType === 4 ? "Roblox presence is hidden"
          : "Roblox returned an unknown presence type";
        return;
      }
      if (!hasUniverse) {
        hidePresence();
        app.status = "Roblox reports in-game, but game ID is unavailable";
        return;
      }

      if (app.gameUniverseId !== universeId) {
        app.gameUniverseId = universeId;
        app.startedAt = Date.now();
        app.gameInfo = null;
      }
      const game = await getGame(universeId, presence.placeId || presence.rootPlaceId, presence.lastLocation);
      if (!isCurrent(gen, key)) return;
      app.gameInfo = game;
      await sendGameActivity(app.account, game, options);
      app.status = `Playing: ${game.name} (${selected.source === "linked" ? "linked" : "manual"})`;
    } catch (err) {
      if (!isCurrent(gen, key)) return;
      const message = err?.message || String(err);
      const rateLimited = /429|rate limit/i.test(message);
      if (rateLimited) {
        app.rateLimitCount += 1;
        const delay = Math.min(MAX_BACKOFF_MS, RATE_LIMIT_BACKOFF_MS * Math.pow(2, Math.min(3, app.rateLimitCount - 1)));
        app.cooldownUntil = Date.now() + delay;
        app.status = `Roblox rate limit — retry in ${Math.ceil(delay / 1000)}s`;
      } else {
        app.cooldownUntil = Date.now() + 15000;
        app.status = "Roblox connection error (retry in 15s)";
      }
      // Preserve the last visible activity through transient network errors;
      // hiding it would make the status flicker on mobile connections.
      app.presenceProbe = rateLimited ? "Rate limited (automatic backoff)" : "Request failed";
      app.error = message;
      logError("RobloxRPC refresh failed", err);
    } finally {
      app.requestBusy = false;
    }
  }

  function applyConfig(identity, showUsername, showElapsed, useLinkedRoblox, appearance = {}) {
    const trimmed = String(identity).trim();
    // Manual field is optional when using linked account detection.
    const error = trimmed ? validIdentity(trimmed) : (useLinkedRoblox ? "" : "Enter your Roblox username or User ID.");
    if (error) return error;
    if (appearance.customImageUrl && !/^https:\/\/\S{1,500}$/i.test(String(appearance.customImageUrl).trim())) {
      return "Custom image must be a valid HTTPS URL (max 500 characters).";
    }
    const data = storage();
    const changed = data.identity !== trimmed || (data.useLinkedRoblox !== false) !== Boolean(useLinkedRoblox);
    data.identity = trimmed;
    data.showUsername = Boolean(showUsername);
    data.showElapsed = Boolean(showElapsed);
    data.useLinkedRoblox = Boolean(useLinkedRoblox);
    data.imageMode = ["auto", "fallback", "custom", "none"].includes(appearance.imageMode) ? appearance.imageMode : "auto";
    data.customImageUrl = String(appearance.customImageUrl || "").trim();
    data.showViewGame = Boolean(appearance.showViewGame);
    data.rpcTitle = String(appearance.rpcTitle || "Roblox").trim().slice(0, 64);
    data.customState = String(appearance.customState || "").trim().slice(0, 128);
    app.generation++;
    if (changed) {
      app.accountKey = "";
      app.account = null;
      app.accountSource = "";
      app.gameCache.clear();
      app.cooldownUntil = 0;
      app.rateLimitCount = 0;
      hidePresence();
    } else if (app.gameInfo && app.account) {
      void sendGameActivity(app.account, app.gameInfo, config());
    }
    app.requestBusy = false;
    refresh();
    return "";
  }

  // Discord-style settings built from React Native primitives only, so no
  // extra libraries or Endcord-specific components are required.
  function Settings() {
    const common = apiRef().metro?.common || {};
    const React = common.React || globalThis.React;
    const RN = common.ReactNative;
    if (!React || !RN) return null;
    const { createElement: h, useState, useEffect } = React;
    const { View, Text, TextInput, Pressable, ScrollView, Switch, Image } = RN;
    const initial = config();
    const [identity, setIdentity] = useState(initial.identity);
    const [useLinkedRoblox, setUseLinkedRoblox] = useState(initial.useLinkedRoblox);
    const [showUsername, setShowUsername] = useState(initial.showUsername);
    const [showElapsed, setShowElapsed] = useState(initial.showElapsed);
    const [imageMode, setImageMode] = useState(initial.imageMode);
    const [customImageUrl, setCustomImageUrl] = useState(initial.customImageUrl);
    const [showViewGame, setShowViewGame] = useState(initial.showViewGame);
    const [rpcTitle, setRpcTitle] = useState(initial.rpcTitle);
    const [customState, setCustomState] = useState(initial.customState);
    const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
    const [feedback, setFeedback] = useState("");
    // The status card and elapsed preview stay up to date while this screen is open.
    const [, setRevision] = useState(0);
    useEffect(() => {
      const id = setInterval(() => setRevision(value => value + 1), 2000);
      return () => clearInterval(id);
    }, []);

    const color = {
      background: "#101118", surface: "#1B1D29", mutedSurface: "#252736",
      stroke: "#323447", white: "#F5F4FA", muted: "#ABAABD",
      purple: "#A394FF", purpleDark: "#6453DD", green: "#52E3A2",
      red: "#FF9AA8", yellow: "#F5D389",
    };
    const tx = (text, style = {}) => h(Text, {
      style: { color: color.white, fontSize: 14, ...style },
    }, String(text));
    const panel = (...children) => h(View, {
      style: {
        backgroundColor: color.surface, borderRadius: 18, borderWidth: 1,
        borderColor: color.stroke, padding: 16, marginTop: 10,
      },
    }, ...children.filter(Boolean));
    const section = (eyebrow, title, subtitle) => h(View, { style: { marginTop: 23, marginBottom: 1 } },
      tx(eyebrow.toUpperCase(), {
        color: color.purple, fontSize: 10, fontWeight: "800", letterSpacing: 2, marginBottom: 5,
      }),
      tx(title, { fontSize: 18, fontWeight: "800", marginBottom: 4 }),
      subtitle ? tx(subtitle, { fontSize: 12, color: color.muted, lineHeight: 17 }) : null,
    );
    const input = (title, value, onChange, hint, placeholder, maxLength, opts = {}) => h(View, {
      style: { marginTop: 12 },
    },
      tx(title, { fontSize: 13, fontWeight: "700", marginBottom: 7 }),
      h(TextInput, {
        value, onChangeText: next => { onChange(next); setFeedback(""); },
        maxLength, placeholder, placeholderTextColor: "#818093",
        autoCorrect: false, autoCapitalize: "none",
        selectionColor: color.purple,
        style: {
          minHeight: 47, paddingHorizontal: 13, paddingVertical: 10,
          borderRadius: 11, color: color.white, backgroundColor: color.mutedSurface,
          borderWidth: 1, borderColor: color.stroke, fontSize: 14,
        }, ...opts,
      }),
      hint ? tx(hint, { color: color.muted, fontSize: 11, lineHeight: 16, marginTop: 6 }) : null,
    );
    const toggle = (title, hint, value, setter) => h(View, {
      style: { flexDirection: "row", alignItems: "center", minHeight: 63, marginTop: 7 },
    },
      h(View, { style: { flex: 1, paddingRight: 10 } },
        tx(title, { fontSize: 13, fontWeight: "700" }),
        hint ? tx(hint, { color: color.muted, fontSize: 11, marginTop: 4, lineHeight: 16 }) : null,
      ),
      h(Switch, {
        value, onValueChange: next => { setter(next); setFeedback(""); },
        trackColor: { false: "#474859", true: color.purpleDark },
        thumbColor: value ? "#E8E2FF" : "#C1C1C9",
      }),
    );
    const modeChoice = (mode, title, hint) => h(Pressable, {
      onPress: () => { setImageMode(mode); setFeedback(""); },
      accessibilityRole: "radio", accessibilityState: { checked: imageMode === mode },
      style: {
        borderWidth: 1, borderColor: imageMode === mode ? color.purple : color.stroke,
        backgroundColor: imageMode === mode ? "#302A52" : color.mutedSurface,
        paddingHorizontal: 12, paddingVertical: 11, borderRadius: 12, marginTop: 8,
        flexDirection: "row", alignItems: "center",
      },
    },
      h(View, { style: { flex: 1 } },
        tx(title, { fontSize: 13, fontWeight: "800" }),
        tx(hint, { fontSize: 11, color: color.muted, marginTop: 3 }),
      ),
      tx(imageMode === mode ? "◉" : "○", { color: imageMode === mode ? color.purple : color.muted, fontSize: 22 }),
    );
    const line = () => h(View, { style: { height: 1, backgroundColor: color.stroke, marginVertical: 7 } });
    const metric = (caption, value, valueColor) => h(View, {
      style: { paddingVertical: 6, flexDirection: "row", alignItems: "flex-start" },
    },
      tx(caption, { fontSize: 12, color: color.muted, width: "40%" }),
      tx(value, { fontSize: 12, color: valueColor || color.white, flex: 1, lineHeight: 18 }),
    );

    const hasGame = !!app.gameInfo;
    const activeGame = app.gameInfo?.name || "Your current experience";
    const activeUser = app.account?.name || (/^[a-zA-Z0-9_]{3,20}$/.test(identity) ? identity : "your_username");
    const secondary = customState.trim()
      ? customState.trim().replace(/\{game\}/gi, activeGame)
        .replace(/\{user\}/gi, showUsername ? activeUser : "Roblox player")
      : (showUsername ? `Player: @${activeUser}` : "Playing on Roblox");
    const previewImage = imageMode === "none" ? null : imageMode === "fallback"
      ? FALLBACK_IMAGE : imageMode === "custom"
        ? (/^https:\/\/\S{1,500}$/i.test(customImageUrl.trim()) ? customImageUrl.trim() : FALLBACK_IMAGE)
        : (app.gameInfo?.imageUrl || FALLBACK_IMAGE);
    let elapsed = "Timer starts when a game is detected";
    if (showElapsed && hasGame && app.startedAt) {
      const seconds = Math.max(0, Math.floor((Date.now() - app.startedAt) / 1000));
      elapsed = `${Math.floor(seconds / 3600)}:${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")} elapsed`;
    }
    const isDetected = !!app.gameInfo && !!app.account;

    const save = () => {
      const error = applyConfig(identity, showUsername, showElapsed, useLinkedRoblox, {
        imageMode, customImageUrl, showViewGame, rpcTitle, customState,
      });
      setFeedback(error ? `Error: ${error}` : "Settings saved. Checking Roblox presence…");
    };

    return h(ScrollView, {
      style: { backgroundColor: color.background },
      keyboardShouldPersistTaps: "handled",
      contentContainerStyle: { paddingHorizontal: 16, paddingTop: 22, paddingBottom: 56 },
    },
      // A distinct header, creator credit and release badge.
      h(View, { style: { flexDirection: "row", alignItems: "center", marginBottom: 6 } },
        h(View, { style: {
          width: 54, height: 54, borderRadius: 17, alignItems: "center",
          justifyContent: "center", backgroundColor: color.purpleDark, marginRight: 12,
        } }, tx("R", { fontSize: 30, fontWeight: "900", color: "#FFFFFF" })),
        h(View, { style: { flex: 1 } },
          tx("RobloxRPC", { fontSize: 23, fontWeight: "900", letterSpacing: -0.5 }),
          tx("MADE BY XAY 💜", {
            color: color.purple, fontSize: 11, fontWeight: "800", letterSpacing: 1,
            marginTop: 3,
          }),
        ),
        h(View, { style: {
          paddingHorizontal: 10, paddingVertical: 7, borderRadius: 20,
          backgroundColor: color.mutedSurface,
        } }, tx("v0.3.3", { fontSize: 11, fontWeight: "800", color: color.purple })),
      ),
      tx("Make your Roblox activity look exactly how you want on Discord.", {
        color: color.muted, fontSize: 13, lineHeight: 19, marginTop: 8,
      }),

      // Prominent, live-updating status: account found vs. actually in a game.
      h(View, { style: {
        backgroundColor: "#202439", borderRadius: 12, padding: 12, marginTop: 18,
        flexDirection: "row", alignItems: "center",
      } },
        h(View, { style: {
          width: 9, height: 9, borderRadius: 5,
          backgroundColor: isDetected ? color.green : color.yellow, marginRight: 10,
        } }),
        h(View, { style: { flex: 1 } },
          tx(isDetected ? "RPC ONLINE" : "WAITING FOR A VISIBLE GAME", {
            fontSize: 11, color: isDetected ? color.green : color.yellow,
            fontWeight: "800", letterSpacing: 0.5,
          }),
          tx(app.status, { fontSize: 12, color: color.muted, marginTop: 3 }),
        ),
      ),

      section("01 • Live preview", "Your Rich Presence", "Changes below appear here instantly; save to apply them."),
      panel(
        h(View, { style: { flexDirection: "row", alignItems: "center", marginBottom: 15 } },
          tx("DISCORD PREVIEW", {
            fontSize: 10, fontWeight: "800", letterSpacing: 1.3,
            color: color.muted, flex: 1,
          }),
          h(View, { style: {
            backgroundColor: "#30334A", paddingHorizontal: 9, paddingVertical: 5,
            borderRadius: 7,
          } }, tx(hasGame ? "LIVE DATA" : "PREVIEW", {
            color: hasGame ? color.green : color.purple, fontSize: 10, fontWeight: "800",
          })),
        ),
        h(View, { style: { flexDirection: "row", alignItems: "center" } },
          h(View, { style: {
            width: 72, height: 72, borderRadius: 14, backgroundColor: "#2C2F43",
            overflow: "hidden", alignItems: "center", justifyContent: "center", marginRight: 13,
          } },
            (Image && previewImage)
              ? h(Image, {
                  source: { uri: previewImage },
                  resizeMode: "cover",
                  style: { width: 72, height: 72 },
                })
              : tx("R", { fontSize: 37, fontWeight: "900", color: color.purple }),
          ),
          h(View, { style: { flex: 1 } },
            tx((rpcTitle || "Roblox").slice(0, 64), {
              fontSize: 16, fontWeight: "800", marginBottom: 4,
            }),
            tx(activeGame, { fontSize: 13, color: color.white, marginBottom: 3 }),
            tx(secondary.slice(0, 128), { fontSize: 12, color: color.muted }),
            showElapsed ? tx(elapsed, {
              fontSize: 11, color: hasGame ? color.green : color.muted, marginTop: 5,
            }) : null,
          ),
        ),
        showViewGame ? h(View, {
          style: {
            borderWidth: 1, borderColor: color.stroke, borderRadius: 10,
            alignItems: "center", paddingVertical: 10, marginTop: 15,
          },
        }, tx("View Game  ↗", { fontSize: 13, fontWeight: "800" })) : null,
      ),

      section("02 • Account", "Roblox account", "Automatic identification using the account connected to Discord."),
      panel(
        toggle("Detect linked Roblox account", "Use your public Roblox identity from Discord's connections.", useLinkedRoblox, setUseLinkedRoblox),
        line(),
        input("Manual username or User ID", identity, setIdentity,
          "Used only if the linked account cannot be found.", "e.g. builderman", 24),
        h(View, { style: { marginTop: 10 } },
          metric("Current account", app.account ? `@${app.account.name}` : "Not detected yet", app.account ? color.green : color.muted),
          metric("Identity source", app.accountSource || "Waiting", color.purple),
        ),
      ),

      section("03 • Appearance", "Customize activity", "Adjust the text, artwork and buttons people see."),
      panel(
        input("Activity title", rpcTitle, setRpcTitle,
          "The main name, usually Roblox.", "Roblox", 64),
        input("Second line", customState, setCustomState,
          "Optional. Use {game} or {user}. Leave empty for the default.",
          "Player: @{user}", 128),
        line(),
        toggle("Show Roblox username", "Display your username on your activity.", showUsername, setShowUsername),
        toggle("Show elapsed time", "Start counting from the first game detection.", showElapsed, setShowElapsed),
        line(),
        tx("RPC artwork", { fontSize: 13, fontWeight: "800", marginTop: 8 }),
        tx("Select an image mode. The Discord client may still ignore external artwork.", {
          fontSize: 11, color: color.muted, marginTop: 4, lineHeight: 17,
        }),
        modeChoice("auto", "Auto game image", "Game artwork, then the Roblox fallback if needed."),
        modeChoice("fallback", "Roblox fallback logo", "Always use the bundled purple Roblox-style logo."),
        modeChoice("custom", "Custom image URL", "Your HTTPS image, falling back when unavailable."),
        modeChoice("none", "No image", "Text-only Rich Presence."),
        imageMode === "custom" ? input("Custom HTTPS image", customImageUrl, setCustomImageUrl,
          "Public HTTPS PNG/JPG image. No tokens or private links.",
          "https://example.com/cover.png", 500, { keyboardType: "url" }) : null,
        line(),
        toggle("View Game button", "Link to the experience's public Roblox page.", showViewGame, setShowViewGame),
      ),

      // Primary action is visually distinct from the controls.
      h(Pressable, {
        onPress: save,
        accessibilityRole: "button", accessibilityLabel: "Save and check Roblox presence",
        style: {
          borderRadius: 14, backgroundColor: color.purpleDark,
          minHeight: 54, justifyContent: "center", alignItems: "center", marginTop: 22,
          paddingHorizontal: 14,
        },
      }, tx("Save & check presence  ↗", {
        fontSize: 15, fontWeight: "800", color: "#FFFFFF",
      })),
      feedback ? h(View, { style: { marginTop: 10 } }, tx(feedback, {
        color: feedback.startsWith("Error:") ? color.red : color.green,
        fontSize: 12, lineHeight: 18,
      })) : null,

      section("04 • Technical", "Connection details", "Diagnostics are optional and hidden by default."),
      panel(
        h(Pressable, {
          onPress: () => setDiagnosticsOpen(value => !value),
          accessibilityRole: "button",
          accessibilityLabel: diagnosticsOpen ? "Hide diagnostics" : "Show diagnostics",
          style: { flexDirection: "row", alignItems: "center", paddingVertical: 3 },
        },
          h(View, { style: { flex: 1 } },
            tx("Presence diagnostics", { fontSize: 14, fontWeight: "800" }),
            tx("Roblox API • Discord connection • Image", {
              color: color.muted, fontSize: 11, marginTop: 5,
            }),
          ),
          tx(diagnosticsOpen ? "▲" : "▼", { fontSize: 13, color: color.purple }),
        ),
        diagnosticsOpen ? h(View, { style: { marginTop: 10 } },
          line(),
          metric("Presence API", app.presenceProbe, color.yellow),
          metric("Status", app.status),
          metric("Discord connection", app.linkedConnectionStatus),
          metric("RPC image", app.imageStatus),
          metric("Image mode", config().imageMode),
          metric("Image source", app.imageSource),
          metric("User ID", app.account ? String(app.account.id) : "Not available"),
          metric("Last attempt", app.lastAttempt ? new Date(app.lastAttempt).toLocaleTimeString() : "Not checked"),
          metric("Last success", app.lastCheck ? new Date(app.lastCheck).toLocaleTimeString() : "Not checked"),
          app.error ? metric("Error", app.error, color.red) : null,
          tx("Presence codes: 0 offline/hidden, 1 online, 2 in game, 3 studio.", {
            color: color.muted, fontSize: 11, lineHeight: 17, marginTop: 13,
          }),
        ) : null,
      ),

      h(View, { style: { alignItems: "center", marginTop: 30, paddingHorizontal: 16 } },
        tx("MADE BY XAY 💜", {
          fontSize: 12, fontWeight: "900", letterSpacing: 2, color: color.purple,
        }),
        tx("RobloxRPC Mobile • Open source • Unofficial", {
          fontSize: 11, color: color.muted, textAlign: "center", marginTop: 7,
        }),
        tx("Checks every 5s while Endcord runs. Android may pause or stop background updates. Rate limits trigger automatic cooldown.", {
          fontSize: 11, color: color.muted, textAlign: "center", marginTop: 10,
          lineHeight: 16,
        }),
      ),
    );
  }

  return {
    onLoad() {
      if (app.enabled) return;
      app.enabled = true;
      app.generation++;
      app.status = "Starting…";
      app.cooldownUntil = 0;
      app.rateLimitCount = 0;
      app.lastPublished = "";
      refresh();
      app.timer = setInterval(refresh, CHECK_EVERY_MS);
    },
    onUnload() {
      app.enabled = false;
      app.generation++;
      if (app.timer) clearInterval(app.timer);
      app.timer = null;
      app.requestBusy = false;
      app.cooldownUntil = 0;
      app.rateLimitCount = 0;
      hidePresence();
      app.status = "Disabled";
    },
    settings: Settings,
  };
})()
