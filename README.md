# RobloxRPC Mobile v0.2.0 — Linked Roblox account detection

Experimental mobile Discord Rich Presence plugin (Vendetta/Revenge API).

## New in v0.2.0

- **Use Roblox account linked to Discord**: enabled by default.
- Detects the Roblox ID/username from the Discord mobile client's `ConnectedAccountsStore.getAccounts()` when exposed by the client.
- **Manual username or User ID fallback** when the linked account or store is unavailable.
- Settings report whether the Discord connection was found and which identity source is active.
- Keeps game name, public username (optional), **View Game** link, timer since first detection and 60-second polling from v0.1.
- Uses only public Roblox APIs and the selected connection's **public ID**. No cookies, Discord tokens, passwords, OAuth credentials, or connection access tokens.

## Confirmed from source vs. unverified runtime

**Confirmed from open source:** Endcord's Vendetta API has `metro.findByStoreName` and the activity dispatcher; public Discord Mobile reverse-engineering includes a `ConnectedAccountsStore` with `getAccounts()`; Unbound also reads `ConnectedAccounts.getAccounts()` to identify linked Spotify accounts.

**Not yet confirmed:** The `ConnectedAccounts` store and Roblox connection entry are available in *your* Discord 356.11 client; any client can keep Discord/Roblox requests alive in the background; Roblox or Discord APIs work identically on every client. No live client device test has been performed for v0.2.

**Important:** The official Discord API `GET /users/@me/connections` requires the `connections` OAuth2 scope for third-party applications; **this plugin does not call that endpoint or handle OAuth tokens**. It only reads the already-loaded store on the user's own client when available.

## Install

This ZIP contains source code, **not an already hosted plugin URL**:

1. Create a new **public** GitHub repo (for example `robloxrpc-mobile`).
2. Upload `index.js`, `manifest.json`, `README.md`, `LICENSE` from inside this ZIP to the **repository root**, not inside a subfolder.
3. Settings > Pages > Deploy from a branch > `main` > `/ (root)`.
4. Confirm `https://YOUR_USERNAME.github.io/robloxrpc-mobile/manifest.json` is accessible.
5. In a compatible client, go to **Plugins > +** and enter `https://YOUR_USERNAME.github.io/robloxrpc-mobile/`.
6. In plugin settings, leave **Use Roblox account linked to Discord** enabled. Optionally enter your username or ID as fallback and tap **Save and check presence**.

If Discord doesn't expose the linked account, use the manual identity setting.

## Sources

- Endcord Vendetta API: https://github.com/Endcord/endcord-mobile/blob/next/bundle/src/core/vendetta/api.tsx
- Discord mobile ConnectedAccountsStore reference: https://github.com/Wumpus-Central/discord-mobile-datamining/blob/main/discord_app/stores/ConnectedAccountsStore.tsx
- Unbound example: https://github.com/marioparaschiv/unbound/blob/main/packages/plugins/spotify-listen-along/src/lib/session.ts
- Discord current user connections endpoint: https://github.com/discord/discord-api-docs/blob/main/developers/resources/user.mdx
- Roblox API rate limits: https://devforum.roblox.com/t/roblox-data-stewardship-principles-cookie-based-api-update/4579220

## Privacy and limitations

The linked Roblox connection is **not automatically proof that Roblox is currently running**: the game is checked separately via Roblox's public presence API. If the Roblox account's visibility settings hide the game, the RPC is cleared. The plugin doesn't bypass privacy settings. Its timer starts from first successful detection, not from Roblox's true session start.

Only the Roblox account's ID/username is used; linked accounts from other platforms are **not transmitted**. The plugin will not inspect Discord session credentials or access tokens. Review code before installing. Android may suspend the client and its polling timer in the background.

## License

MIT, see LICENSE. Independent project, not affiliated with Discord or Roblox.
