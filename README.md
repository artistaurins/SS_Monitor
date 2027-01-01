# ssMonitor

A Cloudflare Worker that watches ss.lv every 5 minutes for the searches you give its Telegram bot. It tracks **every ad
that matches** each search and posts to a Telegram channel whenever something happens to one of them:

| Event | Message starts with |
|---|---|
| A new matching ad | `🆕 New listing` |
| The price changed | `📉 Price drop: 52,000 € → 48,000 € (−8%)` or `📈 Price increase: …` |
| The ad was renewed (moved back to the top) | `🔄 Renewed` |
| An ad that had left your results matches again | `🔁 Matches your filters again` |

Ads that are removed, sold or stop matching are not posted. They are tracked quietly, so that a later return can be
reported.

Each post has the photo, price, list fields, title, search name and link.

How it works: each run submits your filters through ss.lv's own filter form, the same as filtering on the website.
(The form itself is read once a day, or when a filter stops applying, to save CPU time.) It then reads all result pages and compares them with the previous run, which is
stored in D1. Before it trusts the results, it checks that ss.lv shows your filter as active. If not, it changes
nothing and posts nothing. When a search is new, or its filters change, the first run quietly remembers the current
matches and posts nothing.

Details:
- **Fallback**: if ss.lv won't apply the filter (it sometimes keeps redirecting), the monitor reads the newest
  5 category pages instead and checks every filter itself. Fields the list doesn't show, such as gearbox, come from
  each ad's page; each page is read once and cached. New ads, price changes and renewals are still caught. Ads
  leaving the results aren't tracked in that mode. A new search's first run in that mode remembers only the
  newest pages; the first run with the real filter then quietly adds the rest. The log
  line then starts with `FALLBACK (…)`.
- **Renewed**: the results are sorted by date, so an ad that moves above ads that were above it was renewed.
- **Left the results**: an ad counts as gone after it is missing from two complete scans in a row. That way a
  one-off glitch isn't later reported as "matches again".

## Set up your own copy

Follow the steps in order. You don't need to know how to code, but you will type a few commands.

### 1. Install the tools

- [Git](https://git-scm.com/downloads), to download the project.
- [Node.js](https://nodejs.org/) **version 24.22 or newer in the 24 series**, to run the setup commands.
- A free [Cloudflare account](https://dash.cloudflare.com/sign-up). The monitor runs there, so your computer doesn't
  have to stay on.
- [Telegram](https://telegram.org/).

Then open a terminal: **Command Prompt** on Windows (some of these commands can be blocked in PowerShell), or
**Terminal** on Mac and Linux. Check that Node is ready; this should print `v24.22.0` or a higher `v24` number:

```sh
node --version
```

### 2. Download the project

Run these one at a time. Run every later command from this same folder.

```sh
git clone https://github.com/artistaurins/SS_Monitor.git
cd SS_Monitor
npm install
```

### 3. Create your Telegram bot and channel

1. In Telegram, message **@BotFather**, send `/newbot` and follow the questions. Copy the **token** it gives you. It
   looks like `123456789:ABC…`.
2. Create a channel for the alerts. It can be private.
3. In the channel, open Manage → Administrators, add your bot and allow it to **Post messages**.
4. Post any message in the channel.
5. In a browser, open `https://api.telegram.org/bot<TOKEN>/getUpdates`, with your token in place of `<TOKEN>`. Keep the
   word `bot` directly before it. Find `"chat":{"id":-100…`. That whole number, including the minus sign, is your
   **chat ID**. If the page shows no messages, post in the channel again and reload.
6. Test it by opening this address, with your own token and chat ID filled in:
   `https://api.telegram.org/bot<TOKEN>/sendMessage?chat_id=<CHAT_ID>&text=Hello`.
   "Hello" should appear in your channel. If it doesn't, check the token, the chat ID and the bot's permission.

The token works like a password. Don't share it or put it on GitHub.

Do this before step 9; once the bot is connected, `getUpdates` no longer works. The channel is optional: without
`TELEGRAM_CHAT_ID`, alerts go to your private chat with the bot. In that case, also remove its line from
`cloudflare.config.ts`.

### 4. Save the token and chat ID

Make a copy of the file `.dev.vars.example` and name it `.dev.vars`:

```sh
# Windows (Command Prompt)
copy .dev.vars.example .dev.vars

# Mac and Linux
cp .dev.vars.example .dev.vars
```

Open `.dev.vars` in a text editor and fill in both values, with no spaces around `=`:

```
TELEGRAM_BOT_TOKEN=your token
TELEGRAM_CHAT_ID=your chat ID
```

Git ignores this file, so it won't be uploaded to GitHub.

### 5. Choose what to watch

These are the searches the monitor starts with. Later you add and change them in Telegram, so you can also keep just one
here. Open `searches.json` and replace the example searches with your own. For example, to watch two-room flats in Valmiera
up to 70,000 €:

```json
[
  {
    "id": "valmiera-2room",
    "url": "https://www.ss.lv/lv/real-estate/flats/valmiera-and-reg/valmiera/sell/",
    "filters": { "Ist.": { "min": 2, "max": 2 }, "Cena": { "max": 70000 } }
  }
]
```

[searches.json](#searchesjson) explains every option. Then check the file for mistakes:

```sh
npm test
```

### 6. Remove the original database ID

In `cloudflare.config.ts`, find the line that starts with `DB:` and delete the `id` part, so that it reads:

```ts
DB: bindings.d1({ name: "ssmonitor-db" }),
```

The original ID belongs to the author's Cloudflare account and won't work in yours. Cloudflare creates a new database
for you in the next step.

### 7. Put it on Cloudflare

Run these one at a time. The first opens your browser so that you can sign in to Cloudflare.

```sh
npx cf auth login
npx cf build
npx cf deploy --secrets-file .dev.vars
```

### 8. Save your new database ID

List your databases and copy the ID of `ssmonitor-db`:

```sh
npx cf d1 list
```

Put it into the `DB:` line in `cloudflare.config.ts`:

```ts
DB: bindings.d1({ name: "ssmonitor-db", id: "YOUR-ID" }),
```

This makes sure later deploys keep using the same database. A fresh one would lose the searches added through the bot.

### 9. Connect the bot

After deploying, open the Worker's address (Cloudflare dashboard → Workers & Pages → ssmonitor → the `workers.dev`
link) and press **Open my bot**, then **Start**. The first person to do this becomes the owner, so do it right away.
The button needs the Telegram app; the page also shows how to connect from a phone or Telegram Web. Afterwards the page only says that the monitor is set up. If you replace the bot token, open the page once more.

To change the owner, open the `ssmonitor-db` database's console in the Cloudflare dashboard, run
`DELETE FROM settings WHERE key IN ('owner', 'setup_code')`, then open the page again.

### 10. Check that it works

**The first run posts nothing to Telegram. That's normal:** it only remembers the ads that are already there, so that
you hear about new ones and changes from then on.

Wait about 5 minutes, open the [Cloudflare dashboard](https://dash.cloudflare.com/) and go to Workers & Pages →
**ssmonitor** → **Observability**. Look for a line like this for each of your searches:

```
[valmiera-2room] 12 results, 12 matching; baseline saved, nothing posted
```

Later runs look like this. `0 new` just means there was nothing new to report:

```
[valmiera-2room] 12 results, 12 matching; 0 new, 0 changed, 0 sent, 0 left quietly (4 ss.lv requests)
```

### If something goes wrong

| Problem | What to do |
|---|---|
| `node`, `npm` or `git` is not recognized | Install it (step 1), then close and reopen the terminal. |
| An "unsupported engine" warning, or `cf` crashes | Run `node --version`; you need 24.22 or a newer 24 version. |
| Windows says running scripts is disabled | Use Command Prompt instead of PowerShell. |
| `npm test` fails after you edit `searches.json` | Look for a missing or extra comma, quote or bracket. |
| The deploy says you're not signed in | Run `npx cf auth login` again. |
| The logs say the `TELEGRAM_…` secrets must be set | Check `.dev.vars`, then repeat the last command of step 7. |
| The logs show `Telegram sendMessage failed` | Repeat the test in step 3; the bot must be a channel administrator. |
| The logs show one `D1_ERROR: internal error` | Usually a brief Cloudflare problem. The next run tries again. |
| A log line contains `FALLBACK (…)` | ss.lv didn't apply the filter, so the newest pages were checked instead. No action needed. |

## Manage searches in Telegram

Open a category on ss.lv (region/city or make/model, "Pārdod") and send its address to your bot in a private chat.
The bot shows that category's filters as buttons. Tap a filter, then tap a value or type a range:

| You type | Meaning |
|---|---|
| `50000-70000` | from 50,000 to 70,000 |
| `50000-` | 50,000 or more |
| `-70000` | 70,000 or less |

You can also add words that must, or must not, appear in an ad (see [Keywords](#keywords)). Tap **Save** when you're
done; there's nothing to deploy. The first check quietly remembers the ads that are already there.

- `/list` shows your searches with their last result, and buttons to edit or delete them.
- `/help` explains the bot.

Only the owner gets answers: the first person to press **Start** through the setup page (see
[Connect the bot](#9-connect-the-bot)). You can have up to 5 searches. Two are checked per run, longest-waiting
first, so with 5 searches each is checked about every 15 minutes.

### Keywords

The list on ss.lv shows only the start of each ad's text, so a search with keywords opens the ads themselves. Each page
is read once and then remembered, and only for ads that pass the other filters. At most 6 pages are read per run, shared
between the searches checked in that run. So a new search needs a few turns to get through the ads that are already
there; `/list` shows how many are "still to be read". Meanwhile new ads are read first and posted as usual. An ad whose
text is edited later isn't read again.

## searches.json

These searches are copied into the database **once**, on the first run. After that the file is not read again: use the
bot. An entry looks like this:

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
- `include` / `exclude`: keywords (case-insensitive) matched against the whole ad: title, fields, the seller's full
  text and, for cars, the ticked equipment. A keyword also matches inside longer words: `rūsa` is found in
  "bez rūsas".
- `id`: a short unique name, shown in each message. A new id starts a fresh search, seeded silently.

## Develop

For working on the code. Needs Node 24.22 or newer in the 24 series.

```sh
npm install
npm run typecheck
npm test
cp .dev.vars.example .dev.vars   # then fill in your token and chat ID
npm run dev                      # cf dev
curl localhost:5173/__scheduled  # runs the monitor once (dev only); use the port cf dev prints
```

`/__scheduled` exists only in local dev mode. The deployed Worker's public address serves the setup page and receives
the bot's messages from Telegram. Messages are accepted only with a secret derived from the bot token.

## Deploy a change

After you change the code, run:

```sh
npm test
npx cf build
npx cf deploy
```

Your Telegram token and chat ID stay on Cloudflare. To change them, edit `.dev.vars` and run
`npx cf deploy --secrets-file .dev.vars`.

If a search logs an error, it was skipped or cut short in that run, and it is tried again on its next turn. Brief database
faults are retried within the run.

## Automatic deploys (GitHub Actions)

Optional. This only works in your own GitHub repository, with your own database ID in `cloudflare.config.ts`.

`.github/workflows/deploy.yml` runs the type check, unit tests, build and a dry-run deploy on every pull request
and every push to `main`. Pushes to `main` then deploy to Cloudflare. So pushing a change is enough; there's no need to run `cf deploy` yourself.

Without the two secrets below, the deploy step fails on every push to `main`. Add them in your repository (Settings → Secrets and variables → Actions):

- `CLOUDFLARE_API_TOKEN`: create it at dash.cloudflare.com → My Profile → API Tokens → Create Token → the
  **Edit Cloudflare Workers** template. Add the permission **Account → D1 → Edit** and limit it to your account.
- `CLOUDFLARE_ACCOUNT_ID`: shown on the Workers & Pages overview page in the dashboard.

The Telegram token and chat ID are not needed in GitHub. They are stored on the Worker and carried over by each
deploy. To change them, run `npx cf deploy --secrets-file .dev.vars` locally once.

## Limits

- Up to 5 result pages (150 ads) per search. If a search has more, new ads and changes are still caught on those
  pages, but ads that leave the results aren't tracked (the scan isn't complete). Narrow the filters if that happens.
- Each search costs about 3 requests to ss.lv per run. The free plan allows 50 requests per run, shared with ad
  pages (max 6, for keywords and for fields the list lacks) and Telegram posts (max 10). That is why only 2 searches are checked per run. Posts over the limit go
  out on that search's next turn.
- An event that fails to post is retried every run until it succeeds.
- "Renewed" is inferred from the date order of the results. It may need adjusting once real renewals are seen.
