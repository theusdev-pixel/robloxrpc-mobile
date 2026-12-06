# RobloxRPC Mobile v0.3.1 — Xay Edition

Experimental open-source Discord mobile plugin for Vendetta-compatible clients, adapted for Endcord and tested by a project user on **Endcord (Discord 356.11, ab2302f)**. Other client/build compatibility is not guaranteed.

**Made by Xay 💜** (`theusdev-pixel`) — original concept, mobile plugin project, and visual direction.

## Features

- Detects the user's **own** Roblox account via Discord's `ConnectedAccountsStore`, when available. Manual Roblox username or User ID remains a fallback.
- Reads only **publicly available Roblox presence** and shows the currently visible experience. It cannot bypass Roblox privacy settings.
- Automatically sets the Discord game activity with the game's title, optional username, approximate elapsed time, and **View Game** button.
- **New in 0.3.0:** automatically fetches the **game icon** from Roblox's thumbnail API and passes its external HTTPS image URL to Discord's Rich Presence.
- Customizable activity name, second-line text, custom HTTPS image URL, image toggle, button toggle. `{game}` and `{user}` work in the second-line text.
- Diagnostics for the public presence response and which image was selected.
- **New in v0.3.1 — redesigned settings:** cards organized into Account, Live Preview, Appearance and collapsible Diagnostics; clean purple/dark design and live preview of your RPC while editing.
- **Made by Xay 💜** displayed in the header, footer and plugin metadata.

## Setup

1. Upload `index.js` and `manifest.json` to the root of your existing `robloxrpc-mobile` repository, **replacing** the old files. Do not upload a second copy under another name.
2. GitHub Pages must publish those files from `main` > `/ (root)`.
3. In Endcord's Plugins section, refresh/refetch the installed plugin (or reinstall using the same Pages URL if needed).
4. Open RobloxRPC's settings, keep **Use Roblox account linked to Discord** enabled if your linked Roblox identity is detected, and tap **Save and check presence** while Roblox is running.
5. Under **Customize activity**, configure:
   - **Activity name:** default `Roblox`
   - **Custom second line:** empty uses `Player: @username` (when enabled); e.g. `Playing {game} as @{user}`
   - **Automatically show game icon:** enabled by default
   - **Custom HTTPS image URL:** optional, overrides the game icon
   - **Show View Game button:** enabled by default

The preview is illustrative until a game is detected and is not evidence that Discord accepts the image. The image URL and label may be accepted or ignored depending on the Discord client version. The **View Game** button may be visible to others but not on your own profile. The elapsed timer starts when the plugin first detects the game, not necessarily when you joined it.

## Privacy and security

Only your public Roblox username/ID is used. This plugin does **not** read, ask for, store, or transmit Roblox or Discord authentication cookies, passwords, or tokens. Roblox API fetch calls use `credentials: "omit"`. Game metadata and thumbnails are fetched from Roblox APIs; the returned CDN image may then be loaded by Discord. If you enter a custom HTTPS image, the image host may receive a request when displayed. Never use private or credential-bearing image URLs.

Roblox's public presence can show `type=0` even while you are online when privacy visibility hides activity. You do not need to change your privacy settings to run the plugin, but hidden games cannot be identified by it. Android may suspend Discord while Roblox is foregrounded, stopping polling until Discord runs again.

## Developer notes

- Public presence: `POST https://presence.roblox.com/v1/presence/users`
- Experience details: `GET https://games.roblox.com/v1/games?universeIds=...`
- Public game icons: `GET https://thumbnails.roblox.com/v1/games/icons?universeIds=...&size=512x512&format=Png&isCircular=false`
- Rich Presence: `LOCAL_ACTIVITY_UPDATE` with `assets.large_image` as HTTPS external URL. This depends on Discord client support.
- The manifest SHA-256 **must match** the bytes of `index.js`, or Endcord may reject the update.

## Credits

**Made by Xay 💜** — GitHub: https://github.com/theusdev-pixel.

## License

MIT. Independent community project; not affiliated with Discord or Roblox.
