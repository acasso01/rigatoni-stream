> **Native iOS/tvOS update:** use the [standalone provider setup and installation guide](NATIVE_STANDALONE.md). Native apps now use direct providers and local Keychain profiles; older account/gateway instructions below apply only to legacy builds.

# Ant Streams

## Playback and library updates

The native iPhone and Apple TV players use an overlay with playback controls, track settings and a VLC option. Controls hide during playback and reappear on interaction. Live playback provides channel navigation and program information when available. The separate Guide tab has been removed.

Native catalogs use account-scoped SQLite storage and a full-text search index. Catalog requests are bounded when a provider cannot return a complete catalog. Library settings provide refresh and cache controls. Episodes and playback URLs are requested on demand. The legacy browser player uses a separate overlay and fullscreen fallback.

Playback compatibility depends on the source, device and browser. Native device playback, Tesla browser behavior and provider-specific performance require testing against the actual environment.

Interactive IPTV PWA design preview. No live streams, provider accounts, or copyrighted content are included.

## Install on iPhone
1. Open the live URL in Safari.
2. Tap Share → Add to Home Screen.
3. Tap Add. Ant Streams will open full-screen like an app.

## Files
- `index.html` — app UI
- `manifest.webmanifest` — PWA manifest
- `sw.js` — offline cache
- `icon-*.png`, `icon.svg` — app icons

Movies are loaded on demand from the provider’s VOD catalog through the private gateway, with bounded category paging, search, movie favorites, posters and byte-range seeking. Save provider & gateway stores the gateway as a non-secret Supabase user preference; existing provider credentials stay in the encrypted provider-vault function. Rebuild the Pi gateway to enable the movie endpoint.


## Native catalog behavior

The iOS and tvOS apps share provider catalog and filtering code in `ios/RigatoniStream`. See [iOS catalog notes](ios/README.md#catalog-filters-home-shelves-and-tv-shows) and [tvOS catalog notes](tvos/README.md#us-catalog-filtering-and-tv-shows) for U.S./language filtering, provider-only home shelves, series loading, regression coverage and test limits. The Raspberry Pi gateway remains a transport/playback relay and does not rewrite provider categories; personal filtering preferences stay on each device.
