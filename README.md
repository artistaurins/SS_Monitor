# ssMonitor

A Cloudflare Worker that checks ss.lv every 5 minutes for the searches in `searches.json`.
Each new matching ad is posted to a Telegram channel with its photo, price, details and link.

Price changes are posted too. When an ad it has already handled shows up in the feed with a different price (for
example after the seller renews it), it is posted again with a line like `📉 Price drop: 52,000 € → 48,000 € (−8%)`.
This happens only if the ad matches the search filters at its new price. A renewal at the same price stays quiet.
Price changes on ads that don't come back to the newest ~20 are not seen.

How it works: for each search it reads the category's RSS feed (`<category url>rss/`, about the 20 newest ads)
and applies your filters. Ad codes it has already handled are stored in D1. The first run of a new search only
records what is already listed, so you are not flooded with old ads.

## Add or change a search

Edit `searches.json`, then redeploy.

```json
{
  "id": "valmiera-2room",
  "url": "https://www.ss.lv/lv/real-estate/flats/valmiera-and-reg/valmiera/sell/",
  "filters": { "Ist.": { "min": 2, "max": 2 }, "Cena": { "max": 70000 } },
  "include": ["balkons"],
  "exclude": ["bojāt"]
}
```

- `url`: open the category on ss.lv (region, city, make/model, "Pārdod") and paste the address. Don't use the
  site's filter form: filters are applied here instead.
- `filters`: min/max on any field shown in the list, using the label exactly as ss.lv shows it. The first number
  in the value is used:
  - flats: `Ist.` (rooms), `m²`, `Stāvs` (floor; "2/4" → 2), `Cena`
  - cars: `Gads` (year), `Tilpums` (engine; "2.0D" → 2), `Nobraukums` (mileage, thousand km), `Cena`
  - other categories: check that category's columns on ss.lv
- Text filters: give a word instead of a range, e.g. `"Ātrumkārba": "Automāt"` or `"Motors": "dīzel"`. The value
  must contain that text (case-insensitive). Use a word stem like `dīzel` so that both "dīzelis" and other forms match.
- Fields that only appear on the ad page, not in the list (e.g. `Motors`, `Ātrumkārba`, `Krāsa`, `Virsbūves tips`):
  the monitor opens the ad page, but only for ads that already pass the list-column filters. Up to 10 pages are
  opened per run. The search-form label `Dzinējs` works as another name for `Motors`.
- `include` / `exclude`: keywords (case-insensitive) matched against the title and the fields.
- `id`: a short unique name, shown in each message. A new id starts a fresh search, seeded silently.

## Telegram setup (one time)

1. In Telegram, message **@BotFather** → `/newbot` → choose a name → copy the **token**.
2. Create a channel (private is fine) → Manage → Administrators → add your bot with **Post messages**.
3. Post any message in the channel, then open `https://api.telegram.org/bot<TOKEN>/getUpdates` in a browser and
   find `"chat":{"id":-100…}`. That number is the **chat ID**. A public channel can use `@channelname` instead.
   If `getUpdates` is empty, forward a channel post to the bot or post again, then reload.

Never commit the token or paste it into chats.

## Develop

Needs Node 24 (the local `cf` crashes on Node 22.14).

```sh
npm install
npm run typecheck
npm test
cp .dev.vars.example .dev.vars   # then fill in your token and chat ID
npm run dev                      # cf dev
curl localhost:5173/__scheduled  # runs the monitor once (dev only); use the port cf dev prints
```

`/__scheduled` exists only in local dev mode. The deployed Worker has no public URL (`workersDev: false`) and runs
only on its cron schedule.

## Deploy

```sh
npx cf build
npx cf deploy --dry-run
npx cf deploy --secrets-file .dev.vars   # uploads TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID with the version
```

The first `cf deploy` creates the `ssmonitor-db` D1 database. The tables are created automatically on the first run.
After that first deploy, run `npx cf d1 list`, copy the database ID and pin it in `cloudflare.config.ts`
(`bindings.d1({ name: "ssmonitor-db", id: "<ID>" })`). That way a later deploy can't create a fresh, empty
database; a fresh one would re-seed every search silently.

If ss.lv blocks Cloudflare's network, the logs show `RSS fetch failed: HTTP 403` or
`RSS fetch returned non-RSS content`. Then the monitor has to run somewhere else.

Watch the logs (Workers & Pages → ssmonitor → Logs) for lines like
`[valmiera-2room] 20 in feed, 1 new, 1 sent, 0 filtered out`.

## Automatic deploys (GitHub Actions)

`.github/workflows/deploy.yml` runs the type check, unit tests, build and a dry-run deploy on every pull request
and every push to `main`. Pushes to `main` then deploy to Cloudflare. So editing `searches.json` on GitHub (or
pushing a change) is enough; there's no need to run `cf deploy` yourself.

It needs two repository secrets (Settings → Secrets and variables → Actions):

- `CLOUDFLARE_API_TOKEN`: create it at dash.cloudflare.com → My Profile → API Tokens → Create Token → the
  **Edit Cloudflare Workers** template. Add the permission **Account → D1 → Edit** and limit it to your account.
- `CLOUDFLARE_ACCOUNT_ID`: shown on the Workers & Pages overview page in the dashboard.

The Telegram token and chat ID are not needed in GitHub. They are stored on the Worker and carried over by each
deploy. To change them, run `npx cf deploy --secrets-file .dev.vars` locally once.

## Limits

- Only the newest ~20 ads per feed are visible. More than 20 new ads in one category within 5 minutes means some are
  missed. That is unlikely for a narrow category.
- At most 15 notifications and 10 ad-page reads per run (free plan limit of 50 requests). Any extra wait for the next
  run. Keep it to roughly 10 searches.
- An ad that fails to send stays pending and is retried every run until it succeeds.
