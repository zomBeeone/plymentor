# Account Connections (Lichess & Chess.com)

Plymentor lets you connect public Lichess and/or Chess.com usernames in **Settings → Connected accounts** so you can view your public ratings, import recent games, and discuss your account and game history with the AI coach.

## Public-Only Access

- **Username-only:** Connecting an account requires only your public username. Plymentor does **not** ask for or store passwords, OAuth tokens, API keys, or private-account data.
- **CSP & Networking:** Requests are made directly from the Plymentor window to `https://lichess.org` and `https://api.chess.com`, matching the existing Content Security Policy (`connect-src`).

## Per-Provider Data & Limitations

### Lichess
- **Profile & ratings:** `GET https://lichess.org/api/user/{username}` (public username, title, country, game count, and per-time-control ratings).
- **Rating history:** `GET https://lichess.org/api/user/{username}/rating-history` (time-series points per time control, capped locally at 200 most recent points per series and 10 series). Unauthenticated requests may return only a cached series; an empty response does **not** necessarily mean the account has no rated history, and Plymentor explains that distinction.
- **Games:** `GET https://lichess.org/api/games/user/{username}` (bounded by the selected `max` game count, default `50`).

### Chess.com (Published Data API)
- **Profile & stats:** `GET https://api.chess.com/pub/player/{username}` and `GET https://api.chess.com/pub/player/{username}/stats` (public username, title, country, current/last rating, best rating, and W/L/D counts per time control).
- **Rating history limitation:** Chess.com's Published Data API does **not** provide a historical rating-history time-series endpoint. Plymentor never fabricates historical rating points; it stores `ratingHistory: []` (`historySupported: false`) and explains this limitation in Settings and to the coach.
- **Games:** `GET https://api.chess.com/pub/player/{username}/games/archives` followed by sequential `.../pgn` archive fetches for the user-selected recent months (default `2` months, bounded to avoid unbounded archive fan-out).

## Local Privacy & Bounds

- All connected account metadata, normalized usernames, ratings, and bounded rating series are stored **locally** in Plymentor's SQLite settings database on your computer. Nothing is sent to a Plymentor server.
- Connected usernames are also synced with `profile.usernames` so imported games automatically identify which side you played.
- API responses are size-bounded (2 MB max for account JSON) and schema-validated before persistence.
- **Disconnect / Forget:** Removes the provider's cached account data from Settings (and removes that username from `profile.usernames` unless still used by the other provider) while keeping already-imported games in your local library.

## Rate Limits & Import Controls

- **Explicit controls:** Clicking **Connect** or **Refresh** fetches only public profile/rating metadata—it never silently downloads large game histories or enables auto-import.
- **Explicit import:** Use **Import games** with conservative defaults (Lichess: 50 recent games; Chess.com: last 2 monthly archives) and review the exact import summary (imported, duplicates, unreadable/skipped, and archives fetched for Chess.com).
- **Opt-in Auto-Import (default OFF):** Each connected provider has an independent **Auto-import newly published games** checkbox in **Settings → Connected accounts**, defaulting to **OFF** (including for existing connected accounts).
  - **On-open import & periodic schedule:** When opted in, Plymentor imports newly published games every time the app opens (and when it comes back online). While open, it also performs periodic checks, enforcing a conservative **6-hour minimum interval** between periodic syncs per provider.
  - **Per-provider bounds:** Lichess requests only games published `since` the last successful sync (capped at `1000` games, or the newest `50` on the first run); Chess.com auto-imports only the latest monthly archive (`1` month). Existing duplicate detection prevents re-importing games already in your library.
  - **Failure & offline safety:** When offline or if a provider request fails (e.g. network error or `429`), auto-import pauses safely without advancing the sync timestamp or disabling your opt-in choice, and retries on the next due check or when back online.
- **429 Backoff:** If Lichess or Chess.com returns HTTP `429`, Plymentor pauses further requests to that provider for 65 seconds and shows a clear rate-limit message.

## How the AI Coach Uses Account Data

- **Read-only tool (`get_account_profile`):** Lets the coach inspect your connected public usernames, current/best ratings, Lichess rating history summary, and Chess.com's no-history limitation.
- **Prompt context:** A concise, sanitized summary of connected accounts is included in the coach's student profile context.
- **Existing chess tools:** Once games are imported, the coach uses its existing tools (`search_games`, `get_game`, `find_mistakes`, `get_player_stats`, `set_board`, `start_training_game`) to review games, show positions, and launch training games.
