# Private HTTPS playback gateway

Run this on the Raspberry Pi already connected to your Tailscale network. The GitHub Pages player stays where it is. Tailscale Serve terminates HTTPS and forwards requests to the gateway's loopback-only Docker port. No router port forwarding is needed. Every playback device must have Tailscale connected and permission to reach the Pi.

## Multi-provider update

The gateway now accepts an optional `provider_id` on `POST /api/connect` so the
web player can connect through any one of several saved providers, and
`GET /health` reports `multi_provider: true`. To pick it up on the Pi:

```bash
cd ~/rigatoni-stream-gateway/gateway && docker compose up -d --build
```

This rebuild is only needed for multi-provider connections through the gateway.
Single-provider users change nothing: the old gateway and the old web player
keep working exactly as before. The web player checks `/health` itself and will
tell you to rebuild if you have more than one saved provider and the gateway is
still the old build.

## Web IPTV update (Gigaplay-style player)

The web player now picks a playback engine automatically and relays plain-HTTP
IPTV through this gateway, because an HTTPS page can't load `http://` streams.
New routes (all tied to a signed-in gateway session; the browser never sees the
provider login, the M3U link or the TMDB key):

| Route | What it does |
| --- | --- |
| `GET /iptv/stream/<session>/<ticket>?mode=relay` | Redirects to the existing `/media/` relay (native HLS / hls.js). |
| `GET /iptv/stream/<session>/<ticket>?mode=ts` | ffmpeg stream copy to MPEG-TS for mpegts.js. |
| `GET /iptv/stream/<session>/<ticket>?mode=fmp4&video=auto\|copy\|transcode&hevc=1&t=<sec>&q=<height>` | ffmpeg fragmented MP4 for the WebCodecs canvas engine. `auto` copies H.264 (and HEVC when `hevc=1`) and converts anything else to H.264; audio is always AAC 48 kHz stereo. |
| `GET /iptv/api/<session>?action=…` | Allow-listed Xtream `player_api.php` actions, with credentials and `user_info` scrubbed and artwork swapped for opaque tickets. |
| `GET /iptv/epg/<session>?ids=1,2,…` | Now/next guide (Xtream `get_short_epg`, or the M3U playlist's `url-tvg` XMLTV). Max 40 ids, cached 10 minutes. |
| `POST /iptv/m3u` `{"url":"…"}` | Signed-in only. Loads an M3U link on the Pi and returns a live-TV session. |
| `GET /iptv/trending/<session>?media=movie\|tv` | TMDB weekly trending, using `TMDB_API_KEY` from the Pi. |

Optional settings in `compose.yaml`: `TMDB_API_KEY`, `IPTV_ALLOWED_HOSTS`
(comma list such as `provider.example,*.cdn.example`; private and Tailscale
addresses are always refused) and `MAX_TRANSCODES` (default 2; each live
transcode is roughly one Pi CPU core, while stream copy is light).

### Live stream slots and diagnostics (2026.11.28-diagnostics)

`MAX_TRANSCODES` counts live ffmpeg streams (Canvas fMP4 and MPEG-TS). With `MAX_TRANSCODES=1`
(recommended on a Raspberry Pi 4) the gateway now:

- replaces a viewer's previous stream when the same browser tab (`cid` query parameter) or, for
  older pages, the same session starts a new one — a channel switch or engine retry no longer races
  the old stream's close and gets `429`;
- reaps streams whose viewer already disconnected, waits up to `TRANSCODE_WAIT_MS` (default 4000)
  for a busy slot, then answers `429 {"error":"transcoder_busy","max":1,"active":1,"retry_after":2}`
  with `Retry-After`;
- drops a viewer that stops reading for 30 s (a proxy such as Tailscale Funnel can keep a dead
  connection open);
- sends the `200` only once ffmpeg produces bytes, so a failed start is a JSON error
  (`transcoder_failed` with a scrubbed ffmpeg reason, or `transcoder_no_output` after 20 s).

fMP4 `video=auto` waits for another channel's format check instead of converting, copies when the
check fails (`FMP4_PROBE_FAIL=transcode` restores the old behaviour) and `ALLOW_TRANSCODE=0` never
runs libx264. Stream responses carry `X-Ant-Video: copy|transcode`, `X-Ant-Video-Reason`,
`X-Ant-Source-Codec`, `X-Ant-Transcodes: active/max` and `X-Ant-Gateway` (exposed to the page via
CORS). `/health` adds `version`, `features`, `transcodes {max,active,waiting}`, `transcode` and an
optional `commit` (set `GATEWAY_COMMIT`). All of these are optional environment variables with
defaults in code, so `compose.yaml` does not need editing.

Audio tap (2026.11.28-tap, for Tesla): when the page adds `&tap=<token>` to a canvas (`mode=fmp4`) request and the
source has audio, the same ffmpeg also writes that audio as 128 kb/s MP3 to a second pipe. `GET /iptv/tap/<session>/<token>?at=<s>`
streams it to a plain `<audio src>` element from the requested media time (the gateway keeps the last 12 s), and
`GET /iptv/tapinfo/<session>/<token>?sub=<id>` says where a listener started, so the canvas picture can follow the
element's clock. It opens no second provider connection and takes no `MAX_TRANSCODES` slot (one process, two outputs;
about 3–5 % of one Pi 4 core for the MP3 encode). Response header `X-Ant-Tap: mp3 | off:<reason>`; `/health` feature
`audio_tap`. Needs ffmpeg's libmp3lame (checked once; Alpine's ffmpeg has it). `AUDIO_TAP=0` turns it off.
Older gateways ignore `&tap=`.

Canvas audio (2026.11.28-audio): `&audio=opus` on the fMP4 route encodes audio with libopus instead of
AAC (`X-Ant-Audio: aac|opus`, `/health` feature `audio_opus`). The page only asks for it when the browser's
WebCodecs AudioDecoder rejects AAC but accepts Opus; older gateways ignore the parameter and keep sending AAC,
which the page then decodes with Web Audio `decodeAudioData`.

The web player's **Playback diagnostics** panel (ⓘ chip in the player, engine menu, Settings, or
`xtream.html#diagnostics`) shows all of this next to the browser's WebCodecs/MSE support.

Rebuild once to enable it:

```bash
cd ~/rigatoni-stream-gateway/gateway && git pull --ff-only && TMDB_API_KEY=your-key docker compose up -d --build
curl http://127.0.0.1:8787/health   # shows "iptv":true
```

## Start on the Pi

Docker Compose and Tailscale must already be installed. These commands create a dedicated checkout, without changing your other Pi services:

```bash
git clone https://github.com/acasso01/rigatoni-stream.git ~/rigatoni-stream-gateway
cd ~/rigatoni-stream-gateway/gateway
docker compose up -d --build
curl http://127.0.0.1:8787/health
sudo tailscale serve --bg --https=8443 http://127.0.0.1:8787
```

Use port 8443 to avoid replacing an existing Tailscale HTTPS service on port 443. Tailscale may print a link to enable HTTPS in your tailnet; complete that setup if prompted. Read the HTTPS URL printed by `tailscale serve`; do not substitute the Pi's raw IP. Check configuration with `tailscale serve status`.

## Use the deployed player

1. Turn on Tailscale on your iPhone/Mac.
2. Open https://acasso01.github.io/rigatoni-stream/xtream.html and sign in.
3. Enter your authorized provider URL, username, and password and enter your gateway URL, then click **Save provider & gateway**. Saving does not contact the provider.
4. Enter the Pi's exact HTTPS URL (including `:8443`) in **HTTPS gateway URL**.
5. Click **Connect & Watch**. The gateway uses the provider saved in your account. Save again before connecting if you changed the form.

The gateway URL is stored as a non-secret preference on your Supabase account and restored after sign-in. Provider credentials continue to use the deployed encrypted provider-vault function. A browser may request local-network permission; allow it for this site to reach your private gateway. Safari/iPhone native HLS is the first playback target, matching the existing player. Codec support, subscription limits, and provider availability still apply. Movies load on demand from the provider’s VOD catalog, with search, category paging, posters, favorites, and native video playback. Movie and poster URLs use opaque relay tickets; seeking forwards byte-range requests to the provider. Browser support depends on the movie container and codecs; this does not transcode unsupported files. Series remain a placeholder.

When native playback fails but its playlist is reachable, the player asks the gateway to inspect the media with FFprobe. This reports video/audio codecs and the actual resolution without reducing quality. FFprobe accesses only the gateway's opaque relay paths, so nested playlists, segments and keys retain the same destination checks. One probe can run at a time, with a 20-second process timeout; results for up to 20 channels per session are cached. Output contains only codec/resolution fields, and provider URLs, metadata and stderr are never returned or logged. The Docker image includes FFmpeg for this check. This diagnoses compatibility; it does not add new Safari decoders or promise playback of every HD/4K stream.

After a playback failure, **Try compatible playback (same quality)** repackages supported H.264/HEVC video and AAC audio into fresh fragmented-MP4 HLS. Both video and audio use codec copy: resolution, frame rate and encoded quality are preserved, including a provider's 4K stream. This can address packaging/timestamp compatibility but does not fix all damaged streams or unsupported codecs. It may take 10–30 seconds to start while complete segments arrive. HEVC is tagged `hvc1` for the MP4 output. Other video/audio codecs are rejected with a clear message rather than silently reduced in quality.

One compatible stream runs at a time on the Pi. Segments occupy a rolling RAM buffer in Docker's bounded `/tmp` tmpfs, with no recording on disk. Old segments are deleted, and jobs stop when leaving the player, after 45 seconds without requests, or when the four-hour playback session expires. A five-second cleanup sweep stops jobs above 160 MiB of files; tmpfs has a hard 192 MiB cap and the container retains its 512 MiB memory cap. FFmpeg reads only the existing checked relay, process arguments contain only temporary opaque tickets, and process output is discarded. Rebuilding/restarting clears all temporary buffers and tickets.

## How credentials are protected

The browser sends its Supabase access token to the private gateway in an Authorization header. The gateway uses that token to call the existing `provider-vault` Edge Function. Only that signed-in user's provider is retrieved. It needs the public Supabase key, never a service-role key or encryption secret. Credentials are used in memory to contact the provider, never written to disk or logged.

Playback uses random temporary paths. The gateway rewrites HLS playlists, segments, encryption keys, and nested playlists so browser-facing URLs contain no provider login details. Sessions expire after four hours or immediately when the gateway restarts. Treat temporary media links as secrets: anyone with a link and access to the private gateway can use it until expiry. Deleting saved settings prevents future connections; existing playback tickets remain valid until expiry/restart. To revoke all tickets immediately, run `docker compose restart`.

Provider destinations and every redirect are resolved and pinned to public IP addresses. Private, loopback, link-local, Tailscale, and reserved addresses are rejected. This does not proxy local-network providers. Only the GitHub Pages origin is allowed by CORS. Credentials are never placed in GitHub, browser localStorage, or service-worker caches. Public config in compose.yaml is intentionally non-secret. HTTP provider traffic between the Pi and provider remains HTTP; the gateway cannot encrypt a provider's HTTP-only endpoint.

## Verify after installation

- Health returns `{"ok":true,"service":"rigatoni-gateway","multi_provider":true,"downloads":true,"server_downloads":true}`.
- Save an authorized provider, reload, and confirm its settings restore without connecting.
- Add the gateway URL, connect, select a channel, and confirm video plays.
- Browser network requests for playlists/segments should use the Pi's HTTPS `/media/` paths.
- Run `docker compose logs --tail=20` for startup status; this gateway never logs credentials or request URLs.

Tests from the repository root:

```bash
node tests/auth.mjs
node tests/provider-vault.mjs
node tests/gateway.mjs
node tests/playback.mjs
node tests/catalog.mjs
# Requires FFmpeg/FFprobe locally; generates a dummy HD HLS stream:
node tests/media-probe.mjs
# Requires FFmpeg/FFprobe; tests generated 1080p and 4K H264/AAC media:
node tests/remux.mjs
```

These tests use dummy provider data and mock upstream streams, not a real subscription. Deployment and real playback require running the Pi setup and testing with your provider.

To update an existing gateway checkout, run `git pull --ff-only`, then `docker compose up -d --build` from its gateway directory. To stop it, run `docker compose down`. This does not change Home Assistant, Samba, MQTT, or your port-8090 Pi test server.

Large catalogs are parsed incrementally and only the fields used by the player are retained. Limits are 128 MiB of upstream JSON, 100,000 live channels, 50,000 movies per loaded catalog per session, 10,000 categories and 2 MiB per item. The container has a 512 MiB memory cap. Oversized or malformed responses are rejected without logging their contents.

If you changed the host port to 8788, preserve that mapping when pulling updates. The restore below resets only the gateway Compose file; reapply any other customizations before starting it:

```bash
cd ~/rigatoni-stream-gateway
git restore gateway/compose.yaml
git pull --ff-only
cd gateway
sed -i 's/127.0.0.1:8787:8787/127.0.0.1:8788:8787/' compose.yaml
docker compose up -d --build
curl http://127.0.0.1:8788/health
```

Large movie catalogs automatically switch to browsing one provider category at a time. The gateway forwards a validated category_id to the provider and retains at most two category catalogs. Search filters the selected category. Opaque media resources remain bounded to 300,000 per session; optional posters yield to movie streams.

TV series work the same way: the gateway exposes `/api/series/<session>` (one category at a time for large libraries) and `/api/series/<session>/info?series_id=<id>` for seasons and episodes, with episode streams served through the same opaque `/media/` relay. A gateway built before series support returns no `series_path`, and the player tells the user to update the Pi gateway instead of failing — update with `git pull --ff-only`, then `docker compose up -d --build` from its gateway directory.

## Downloads

Movies and series episodes can be downloaded to the device from the web player. The gateway exposes `GET /download/<session>/<key>?filename=<name>` (and `HEAD`, so the player can check the session before navigating), which relays the provider file with a `Content-Disposition: attachment` header so the browser saves it instead of playing it. Filenames are sanitized server-side and playlists (`.m3u8`) are refused with `409 download_not_supported`. `GET /health` reports `downloads: true`. A gateway built before download support shows no download button in the player — update with `git pull --ff-only`, then `docker compose up -d --build` from its gateway directory.

### Server downloads straight to Jellyfin (Phase 2)

With the library folders mounted into the gateway, the player can also save movies and episodes directly to the Pi's Jellyfin folders — the file never touches the phone. The gateway exposes `POST /api/downloads/<session>` with a JSON body `{kind: 'movie'|'episode', stream_id, container_extension, filename}` (episodes also send `show` and `season`), which returns `202 {job_id, status: 'queued', filename}` immediately, and `GET /api/downloads/<session>/<jobId>` (plus a `GET /api/downloads/<session>` list) polled for `{status: queued|downloading|done|error, bytes, total_bytes, filename, error}`. `GET /health` reports `server_downloads: true` only when the folders are configured; otherwise the player keeps the Phase 1 download-to-device behavior.

Files land as `<movies>/Title (Year).ext` and `<tv>/<Show>/Season 01/<Show> - S01E01 - Episode Title.ext`. Downloads stream to a `.part` file and are renamed atomically on success, resume from the `.part` after an interruption, and refuse playlists with `download_not_supported`. At most two downloads run at once; extras queue. Jobs live in memory and are lost on gateway restart. No Jellyfin rescan is triggered — Jellyfin's scheduled scan picks new files up.

Pi setup (run once, then rebuild):

```bash
sudo mkdir -p /mnt/nas/media/movies /mnt/nas/media/tv
sudo chown -R 1000:1000 /mnt/nas/media
cd ~/rigatoni-stream-gateway/gateway && git pull --ff-only && docker compose up -d --build
curl http://127.0.0.1:8787/health
```

`compose.yaml` mounts the two library folders at the same host paths inside the container and sets `MOVIES_PATH=/mnt/nas/media/movies` and `TV_PATH=/mnt/nas/media/tv` (the container runs as uid 1000, so the folders must be writable by that user). The folders are also the Jellyfin libraries (`/media/movies` and `/media/tv` inside the Jellyfin container). One rebuild lights up both Phase 1 (download to device) and Phase 2 (download to Jellyfin).

Movie playback failures now inspect the actual file. Compatible movie mode copies H.264/HEVC video at its original resolution and converts unsupported audio to AAC. Movie input is paced in real time and uses the existing bounded rolling HLS window; this fallback starts from the beginning and has limited seeking. Normal MP4 playback keeps byte-range seeking.

Compatible movies wait for at least 12 seconds of completed HLS media (or the end of a short movie) before publishing their first playlist. Movies retain eight segments, while live TV retains four. The alternate movie player builds an eight-second buffer before starting or resuming after a stall, with a 64 MiB buffer limit. Live TV buffer settings remain unchanged.
