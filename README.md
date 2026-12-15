# ssMonitor

A Cloudflare Worker that watches ss.lv every 5 minutes for the searches in `searches.json`. It tracks **every ad
that matches** each search and posts to a Telegram channel whenever something happens to one of them:

| Event | Message starts with |
|---|---|
| A new matching ad | `🆕 New listing` |
| The price changed | `📉 Price drop: 52,000 € → 48,000 € (−8%)` or `📈 Price increase: …` |
| The ad was renewed (moved back to the top) | `🔄 Renewed` |
| The ad was removed or sold | `❌ Removed or sold (last price …)` |
| The ad still exists but no longer matches (e.g. price above your limit) | `🚫 No longer matches: Cena 14,500 € (max 12000)` |
| An ad that stopped matching matches again | `🔁 Matches your filters again` |

Each post has the photo, price, list fields, title, search name and link.

How it works: each run opens the category on ss.lv and submits your filters through ss.lv's own filter form, the
same as filtering on the website. It then reads all result pages and compares them with the previous run, which is
stored in D1. Before it trusts the results, it checks that ss.lv shows your filter as active. If not, it changes
nothing and posts nothing. When a search is new, or its filters change, the first run quietly remembers the current
matches and posts nothing.

Details:
- **Renewed**: the results are sorted by date, so an ad that moves above ads that were above it was renewed.
- **Removed / no longer matches**: an ad must be missing from two complete scans in a row. Its ad page is then
  opened. ss.lv answers even for removed ads, so a page counts as live only if it still carries that ad's own
  numeric id and a price.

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

- `url`: open the category on ss.lv (region/city or make/model, "Pārdod") and paste the address. Don't paste a
  filtered results address; put the filters in `filters` instead.
- `filters`: label → range `{ "min": n, "max": n }` or word. Use the labels from ss.lv's **filter form** (the row
  above the list) or the **list columns**:
  - flats: `Ist.` / `Istabas` (rooms), `Cena`, `m²` / `Platība`, `Stāvs`, `Sērija`
  - cars: `Gads` (year), `Tilpums` (engine), `Dzinējs` (engine type, e.g. `"dīzel"`), `Ātrumkārba` (e.g.
    `"Automāt"`), `Virsbuve`, `Krāsa`, `Cena`, `Nobraukums` (list column, thousand km)
  - A word filter picks the matching choice in ss.lv's dropdown (`"dīzel"` → "Dīzelis"). An unknown word stops
    the search with an error that lists ss.lv's choices.
  - Ranges on dropdowns use ss.lv's values. If a value isn't offered (e.g. engine 2.9), the closest looser choice
    goes to ss.lv and the exact limit is checked here.
  - Labels that aren't in the filter form are checked here on each ad, using the list columns, or the ad page if
    the list doesn't show that field.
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

Watch the logs (Workers & Pages → ssmonitor → Logs) for lines like
`[Audi-A4-2016] 12 results, 12 matching; 1 new, 0 changed, 0 gone, 1 sent (4 ss.lv requests)`.
`ss.lv did not apply the filter` or `filter results: HTTP …` means that run was skipped for that search and nothing
was changed.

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

- Up to 5 result pages (150 ads) per search. If a search has more, new ads and changes are still caught on those
  pages, but removals are not reported (the scan isn't complete). Narrow the filters if that happens.
- Each search costs about 4 requests to ss.lv per run. The free plan allows 50 requests per run, shared with ad
  pages (max 6) and Telegram posts (max 10). Keep it to about 5 searches. Posts over the limit go out next run.
- An event that fails to post is retried every run until it succeeds.
- "Renewed" is inferred from the date order of the results. It may need adjusting once real renewals are seen.
