(() => {
  "use strict";
  /*
   * RobloxRPC Mobile v0.2.1 (presence diagnostics)
   * Independent, opt-in, read-only integration with public Roblox APIs.
   * Requires a Vendetta-compatible runtime and Discord's LOCAL_ACTIVITY_UPDATE.
   * Does not read, transmit, or store Discord/Roblox credentials.
   */

  const SOURCE = "robloxrpc:mobile";
  const CHECK_EVERY_MS = 60000;
  const REQUEST_TIMEOUT_MS = 14000;
  const USER_API = "https://users.roblox.com";
  const PRESENCE_API = "https://presence.roblox.com";
  const GAMES_API = "https://games.roblox.com";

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
    };
    app.gameCache.set(key, value);
    return value;
  }

  function gameActivity(account, game, options) {
    const buttons = game.placeId ? ["View Game"] : undefined;
    const gameUrl = game.placeId ? `https://www.roblox.com/games/${game.placeId}/` : null;
    return {
      application_id: "0",
      name: "Roblox",
      type: 0,
      flags: 1,
      details: game.name,
      state: options.showUsername ? `Player: @${account.name}` : "Playing on Roblox",
      timestamps: options.showElapsed && app.startedAt ? { start: app.startedAt } : undefined,
      buttons,
      metadata: buttons ? { button_urls: [gameUrl] } : undefined,
    };
  }

  function isCurrent(gen, key) {
    if (!app.enabled || gen !== app.generation) return false;
    const selected = chooseIdentity(config());
    return selected.source + ":" + selected.identity === key;
  }

  async function refresh() {
    if (!app.enabled || app.requestBusy) return;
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
      activityUpdate(gameActivity(app.account, game, options));
      app.status = `Playing: ${game.name} (${selected.source === "linked" ? "linked" : "manual"})`;
    } catch (err) {
      if (!isCurrent(gen, key)) return;
      hidePresence();
      app.status = "Roblox connection error";
      app.presenceProbe = "Request failed";
      app.error = err?.message || String(err);
      logError("RobloxRPC refresh failed", err);
    } finally {
      app.requestBusy = false;
    }
  }

  function applyConfig(identity, showUsername, showElapsed, useLinkedRoblox) {
    const trimmed = String(identity).trim();
    // Manual field is optional when using linked account detection.
    const error = trimmed ? validIdentity(trimmed) : (useLinkedRoblox ? "" : "Enter your Roblox username or User ID.");
    if (error) return error;
    const data = storage();
    const changed = data.identity !== trimmed || (data.useLinkedRoblox !== false) !== Boolean(useLinkedRoblox);
    data.identity = trimmed;
    data.showUsername = Boolean(showUsername);
    data.showElapsed = Boolean(showElapsed);
    data.useLinkedRoblox = Boolean(useLinkedRoblox);
    app.generation++;
    if (changed) {
      app.accountKey = "";
      app.account = null;
      app.accountSource = "";
      app.gameCache.clear();
      hidePresence();
    } else if (app.gameInfo && app.account) {
      activityUpdate(gameActivity(app.account, app.gameInfo, config()));
    }
    app.requestBusy = false;
    refresh();
    return "";
  }

  function Settings() {
    const common = apiRef().metro?.common || {};
    const React = common.React || globalThis.React;
    const RN = common.ReactNative;
    if (!React || !RN) return null;
    const { createElement: h, useState, useEffect } = React;
    const { View, Text, TextInput, Pressable, ScrollView, Switch } = RN;
    const initial = config();
    const [identity, setIdentity] = useState(initial.identity);
    const [useLinkedRoblox, setUseLinkedRoblox] = useState(initial.useLinkedRoblox);
    const [showUsername, setShowUsername] = useState(initial.showUsername);
    const [showElapsed, setShowElapsed] = useState(initial.showElapsed);
    const [validation, setValidation] = useState("");
    const [revision, setRevision] = useState(0);
    useEffect(() => {
      const id = setInterval(() => setRevision(n => n + 1), 1500);
      return () => clearInterval(id);
    }, []);

    const label = (content, size = 14, color = "#eeeeee") => h(Text, { style: { color, fontSize: size, marginBottom: 8 } }, content);
    const toggle = (text, value, onChange) => h(View, { style: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginVertical: 8 } },
      h(Text, { style: { color: "#eeeeee", fontSize: 14, flex: 1 } }, text),
      h(Switch, { value, onValueChange: onChange }));
    const button = (title, onPress) => h(Pressable, {
      onPress,
      style: { backgroundColor: "#5865F2", borderRadius: 8, padding: 12, alignItems: "center", marginTop: 12 },
    }, label(title, 15, "#ffffff"));

    return h(ScrollView, { contentContainerStyle: { padding: 18, gap: 6, paddingBottom: 40 } },
      label("RobloxRPC Mobile", 21),
      label("Reads only the public ID of your own linked Roblox connection. No Discord or Roblox tokens are accessed.", 12, "#bdbdc5"),
      toggle("Use Roblox account linked to Discord", useLinkedRoblox, setUseLinkedRoblox),
      label("Manual Roblox username or User ID (fallback)", 14),
      h(TextInput, {
        value: identity,
        onChangeText: setIdentity,
        placeholder: "Optional if linked; e.g. builderman or 156",
        placeholderTextColor: "#9b9ba5",
        autoCapitalize: "none",
        autoCorrect: false,
        style: { backgroundColor: "#25252a", color: "#ffffff", padding: 12, borderRadius: 8, marginBottom: 8 },
      }),
      toggle("Show my Roblox username on Discord", showUsername, setShowUsername),
      toggle("Show time since the game was detected", showElapsed, setShowElapsed),
      button("Save and check presence", () => setValidation(applyConfig(identity, showUsername, showElapsed, useLinkedRoblox))),
      validation ? label(validation, 12, "#fca5a5") : null,
      label("Status: " + app.status, 13, "#93c5fd"),
      label("Presence API diagnostics: " + app.presenceProbe, 12, "#fde68a"),
      label("Codes: 0=offline/hidden, 1=online, 2=in game, 3=studio", 12, "#bdbdc5"),
      label("Discord connection: " + app.linkedConnectionStatus, 12, "#bdbdc5"),
      app.accountSource ? label("Identity source: " + app.accountSource, 12, "#bdbdc5") : null,
      app.error ? label("Details: " + app.error, 12, "#fca5a5") : null,
      app.account ? label("Roblox account: @" + app.account.name + " (ID: " + app.account.id + ")", 12, "#bdbdc5") : null,
      app.lastAttempt ? label("Last attempt: " + new Date(app.lastAttempt).toLocaleTimeString(), 12, "#bdbdc5") : null,
      app.lastCheck ? label("Last successful presence reply: " + new Date(app.lastCheck).toLocaleTimeString(), 12, "#bdbdc5") : null,
      label("Checks every 60 seconds while Discord is running. Game visibility follows Roblox privacy. Playtime starts at detection. The Discord mobile connection module may not be exposed on this build.", 12, "#bdbdc5"),
      label("Note: the activity appears on your Discord profile when your client supports LOCAL_ACTIVITY_UPDATE. The View Game button is visible to others where supported.", 12, "#bdbdc5")
    );
  }

  return {
    onLoad() {
      if (app.enabled) return;
      app.enabled = true;
      app.generation++;
      app.status = "Starting…";
      refresh();
      app.timer = setInterval(refresh, CHECK_EVERY_MS);
    },
    onUnload() {
      app.enabled = false;
      app.generation++;
      if (app.timer) clearInterval(app.timer);
      app.timer = null;
      app.requestBusy = false;
      hidePresence();
      app.status = "Disabled";
    },
    settings: Settings,
  };
})()
