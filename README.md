# Discord Voice for GNOME Shell

Unofficial Discord voice indicator for GNOME Shell 51, written in GJS.  
Ported from the [Noctalia Discord Voice](https://github.com/noctalia-dev/community-plugins/tree/main/discord-voice) plugin by raycursive.

## Features

- **Top bar indicator**: displays your mute/deafen/connection status, optional channel name, and participant avatars (always visible or only while speaking, with mute/deafen badges).
- **Popup menu**:
  - Call ping and duration, quick Discord authorization, and leave-channel action.
  - Participant list with local mute toggle and per-user volume slider (0–200%), plus self mic mute, deafen, and input volume (0–100%).
  - Recent and favorite voice channels (right-click or `Menu` key to pin/unpin favorites).
- **Optional fullscreen overlay**: shows participants and poor-connection ping HUD when the GNOME top bar is hidden over fullscreen apps, with configurable screen anchor and click-through behavior.
- **Preferences**: panel alignment and order, avatar mode, reveal direction, channel name visibility, hide-when-disconnected option, and fullscreen overlay settings.
- **Localization**: English default UI with Russian (`ru`) translation via `gettext`.

## Requirements

- GNOME Shell 51
- GJS, GLib/Gio (with Unix API), and `libsoup` 3.0
- Desktop Discord client running locally (supports native, Flatpak, and Snap IPC sockets; Discord web-only is not supported)

## Building & Installing

Pack the extension zip using `gnome-extensions`:

```sh
gnome-extensions pack --force \
  --podir=po \
  --extra-source=bridge.js \
  --extra-source=discordBridge.js \
  --extra-source=discordRpc.js \
  --extra-source=overlay.js \
  --extra-source=icons \
  --extra-source=LICENSE \
  --extra-source=COPYING
```

Install locally:

```sh
gnome-extensions install --force discord-voice@alexandr-sol.github.io.shell-extension.zip
```

Log out and back into your GNOME session, then enable **Discord Voice** in Extensions.

## Usage

1. Start desktop Discord.
2. Open the Discord Voice indicator menu in the GNOME top bar and click **Authorize Discord**.
3. Confirm the authorization request inside Discord.

## Architecture, Privacy & Data

- `extension.js` / `overlay.js` / `prefs.js`: GNOME Shell UI, fullscreen overlay, and GTK4/Libadwaita preferences.
- `bridge.js` & `discordBridge.js` / `discordRpc.js`: GJS subprocess communicating over `stdin`/`stdout` JSON lines to isolate Discord Unix IPC socket communication, UID verification, and HTTP requests from the GNOME Shell compositor loop.
- **Authorization & Network**: Uses Discord StreamKit OAuth (`rpc`, `rpc.voice.read`, `rpc.voice.write` scopes) exchanging the authorization code at `https://streamkit.discord.com/overlay/token`, and fetches user avatars from `https://cdn.discordapp.com/avatars/` (capped at 2 MiB; redirects disabled).
- **Local Storage**:
  - `$XDG_STATE_HOME/gnome-discord-voice/` (`0700`): `token.json` and `channels.json` (`0600`, written atomically).
  - `$XDG_CACHE_HOME/gnome-discord-voice/avatars/`: cached participant avatars.
  - GSettings: `/org/gnome/shell/extensions/discord-voice/`.

## Attribution & License

- GJS GNOME Shell extension and bridge (`*.js`, `stylesheet.css`): licensed under **GPL-3.0-or-later** (see [COPYING](COPYING)).
- Original Noctalia Discord Voice plugin by **raycursive** and Noctalia community-plugins contributors (MIT-licensed, see [LICENSE](LICENSE)).
