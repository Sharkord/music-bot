# Music Bot

Music bot plugin for Sharkord that streams audio from YouTube or direct links
into a voice channel. Built against **plugin SDK v3**.

## Dependencies

The plugin downloads what it needs (yt-dlp and ffmpeg) on first run, into its
data directory (`<data-dir>/plugin-data/music-bot/bin`). That directory survives
plugin updates, so the binaries are only fetched once.

yt-dlp comes from the [nightly builds](https://github.com/yt-dlp/yt-dlp-nightly-builds/releases),
which track YouTube's extractor changes far more closely than the stable
releases do. `/update-yt-dlp` pulls it on demand.

## Manual Installation

1. Download the latest release from the [Releases](https://github.com/Sharkord/music-bot/releases) page.
2. Move the `music-bot` folder to your Sharkord plugins directory, typically located at `~/.config/sharkord/plugins`. See: [Data Dir](https://sharkord.com/docs/data-dir).

## Usage

Open the music player from the note icon in the top bar while you are connected
to a voice channel:

- **Search or paste a link** — plays it when the channel is idle, queues it when
  something is already on.
- **Stop** — stops playback and clears the channel's playback state.
- **Skip** — moves to the next queued track.
- **Volume** — the master level everyone hears. ffmpeg bakes the level in when
  a track starts, so a change applies from the next track on. To change what
  _you_ hear right now, use the volume control on the stream's card in the
  voice channel, which Sharkord provides per listener.
- Hover a queue row to play it immediately or drop it from the queue.

## Permissions

Access is the host's, not the plugin's: every action requires
`JOIN_VOICE_CHANNELS` by default, and the player button is only shown to roles
that hold it. A server owner narrows either of those per role under the plugin's
permissions, without touching plugin settings.

**Skip or remove other people's tracks** is a second plugin permission, granted
to everyone by default. Without it, a user can still stop, skip or remove the
tracks they queued themselves, but not anyone else's.

The panel reads that back through `useCanUseAction`, so a control the user is
not allowed to use is disabled rather than failing on click. The server checks
again on every call — the disabled state is UI, not the boundary.

## Commands

Both require `MANAGE_PLUGINS`, and both answer immediately and keep downloading
in the background — follow the progress in the plugin's Logs tab.

- `/update-yt-dlp` — fetches the latest nightly yt-dlp build.
- `/update-ffmpeg` — fetches the latest ffmpeg build.

The new binary is moved into place once it is fully downloaded, so a failed
download leaves the working one untouched and playback is not interrupted.

## Settings

- **Bitrate** — the audio bitrate for the stream (default `128k`).
  Enter `320k` or `320000` for 320 kbps. Above 192 kbps the bot uses
  constant bitrate Opus to keep each audio frame within the RTP packet limit.
- **Proxy URL** — optional proxy for YouTube requests.

## Screenshots

![Screenshot of the music bot plugin](https://i.imgur.com/tElMrbn.png)

## Troubleshooting

### Sign in to confirm you're not a bot

Well, turns out this is a bot. If you encounter this issue, you can try the
following solutions:

1. Run `/update-yt-dlp` — the nightly build usually has the fix within a day.
2. Use a different IP address by connecting through a VPN or proxy.
3. Pass your cookies to yt-dlp by writing them to
   `<data-dir>/plugin-data/music-bot/bin/cookies.txt`.

## Development

Run `bun run setup` once to clone and link the SDK, then set
`SHARKORD_PLUGINS_PATH` in `.env` and `bun dev` rebuilds into your server's
plugins directory on save. `bun run build` makes a release build and
`bun run publish` publishes it to the `origin` remote.

`bun test` runs the unit tests.
