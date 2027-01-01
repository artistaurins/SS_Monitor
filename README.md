# ssMonitor

Get a Telegram message when a new ad you care about appears on ss.lv, or when its price changes. You choose what to
watch by chatting with your own Telegram bot. It runs on a free Cloudflare account, so your computer can stay off.

| What happened | Message starts with |
|---|---|
| A new matching ad | `🆕 New listing` |
| The price changed | `📉 Price drop: 52,000 € → 48,000 € (−8%)` or `📈 Price increase: …` |
| The ad was renewed (moved back to the top) | `🔄 Renewed` |
| An ad that had left your results matches again | `🔁 Matches your filters again` |

Each message has the photo, price, main details, title and link.

## Set it up

You need free accounts on [Telegram](https://telegram.org/), [Cloudflare](https://dash.cloudflare.com/sign-up) and
[GitHub](https://github.com/signup). There is nothing to install except Telegram, and no code to write.

### 1. Create your bot

In Telegram, open [@BotFather](https://t.me/BotFather) (the one with the blue check mark), send `/newbot` and answer
its two questions. It replies with a **token** that looks like `123456789:ABC…`. Copy it.

The token works like a password, so don't share it.

### 2. Press this button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/artistaurins/SS_Monitor)

1. Sign in to Cloudflare. Under **Git account**, press **New GitHub connection** and approve it; if asked, allow all
   repositories. Cloudflare saves your own copy of this project there. Tick **Create private Git repository** if you
   don't want others to see the copy. Your token isn't stored in it either way.
2. Paste your token into **TELEGRAM_BOT_TOKEN**. Leave everything else as it is.
3. Start the deployment and wait until it finishes. It usually takes a few minutes.

### 3. Connect the bot

1. Open your monitor's address, which ends in `.workers.dev`. To find it, open **Workers & Pages** in Cloudflare,
   choose **ssmonitor** and press **Visit**. If the address shows as disabled, wait a minute and refresh.
2. If the page says **Almost there**, leave it open. Telegram can need up to half an hour to find a new address, and the
   page keeps trying.
3. Press **Open my bot**, then **Start** in Telegram.

Do this right away: the first person to press Start controls the monitor. The button needs the Telegram app. If you
only have it on your phone, open the address on your phone.

### 4. Add your first search

Open a category on ss.lv, such as flats for sale in your town, and send its address to your bot. Choose filters with
the buttons and tap **Save**.

The first check quietly remembers the ads that are already there. After that, you get a message when something changes.

## Use the bot

- Send an ss.lv category address to add a search. You can have up to 5.
- `/list` shows your searches, with buttons to edit or delete them.
- `/test` sends a test alert.
- `/help` explains the bot.

For price, size and other ranges, tap a value or type one:

| You type | Meaning |
|---|---|
| `50000-70000` | from 50,000 to 70,000 |
| `50000-` | 50,000 or more |
| `-70000` | 70,000 or less |
| `70000` | the bot asks whether you mean up to, from or exactly |

Words work too: `līdz 70000`, `no 50000`, `up to 70000`, `50000+`.

You can also add words that must, or must not, appear in an ad. Only the start of the ad's text and its main details
are checked, so use the filter buttons for anything important.

The monitor checks one search every 3 minutes, taking turns. With 1 search that's every 3 minutes, with 2 it's every
6, and with 5 it's every 15.

## Send alerts to a channel (optional)

Alerts normally arrive in your chat with the bot. To share them with others, use a channel:

1. Create a Telegram channel and add your bot as an administrator that can **post messages**.
2. Find the channel's ID:
   - **Public channel:** it's the name with an `@`, such as `@myflats`.
   - **Private channel:** post something, then copy the link to that post. It looks like
     `https://t.me/c/1234567890/5`. Put `-100` in front of the long number: `-1001234567890`.
3. In Cloudflare, open **Workers & Pages** → **ssmonitor** → **Settings** → **Variables and Secrets** and add one
   with the type **Secret**, the name `TELEGRAM_CHAT_ID` and the ID as its value. Deploy the change.
4. Send `/test` to your bot. The test alert should appear in the channel.

Choose the type **Secret**, not Text: a Text value is removed the next time the project is deployed.

## If something doesn't work

| Problem | What to do |
|---|---|
| The page says "The bot token isn't right" or "Bot token missing" | Copy the token from @BotFather again. In Cloudflare, open your Worker's **Settings** → **Variables and Secrets**, replace `TELEGRAM_BOT_TOKEN` (type Secret) and reload the page. |
| The deployment fails with "database … was not found" | The project was imported from a list instead of deployed with the button. Delete that Worker and use the [button](#2-press-this-button). |
| The bot says it isn't connected yet | Do [step 3](#3-connect-the-bot) again. |
| The bot doesn't answer at all | Open your `.workers.dev` address once more. If it says "Already set up", check that you're using the Telegram account that pressed Start. |
| No alerts | Send `/test`, then `/list` to see each search's last result. There may simply be no new ads. |
| You changed the bot's token | Open your `.workers.dev` address once, so the bot is connected again. |

If a search fails 3 times in a row, the bot tells you, and again when it works. It can't do that when the whole monitor
is stopped. Those runs show as errors under **Observability** in Cloudflare.

**To change the owner:** in Cloudflare, open the `ssmonitor-db` database's console, run
`DELETE FROM settings WHERE key IN ('owner', 'setup_code')`, then do step 3 again.

**To stop the monitor:** delete the Worker and the `ssmonitor-db` database in Cloudflare, and your copy on GitHub.

## Good to know

- **It's your own copy.** Your token and searches are in your Cloudflare account, and nobody else can see them.
- **It doesn't update itself.** Later changes to this project aren't added to your copy.
- **Up to 150 ads per search.** If more match, new ads and price changes are still caught among the newest 150.
  Narrow your filters if you see "incomplete" in the logs.
- **At most 10 alerts per check.** The rest follow on the search's next turn.
- **Sold and removed ads aren't posted.** They are only remembered, in case they come back.
- **Free plan limits.** Cloudflare's free plan allows 10 ms of computing time per run, and the monitor is designed
  around that. If Observability often shows "Exceeded CPU", use fewer searches.
- ssMonitor isn't connected with ss.lv, Telegram or Cloudflare.

## For developers

Each run submits the saved filters through ss.lv's own filter form, checks that ss.lv shows them as active, reads the
result pages and compares them with the last run, stored in D1. If ss.lv won't apply the filters, it reads the newest
5 category pages and checks every filter itself; log lines then start with `FALLBACK`.

Needs Node 24.22 or newer in the 24 series.

```sh
npm install
npm run typecheck
npm test
cp .dev.vars.example .dev.vars   # then fill in a token
npm run dev
curl localhost:8787/__scheduled  # runs the monitor once; works only in local development
```

In your own copy, a push to the main branch is deployed by Cloudflare. To deploy the project without the button, run
`npx wrangler d1 create ssmonitor-db`, put the ID it prints in `wrangler.jsonc`, then run `npm run deploy` and
`npx wrangler secret put TELEGRAM_BOT_TOKEN`.

Keep the `database_id` in `wrangler.jsonc`: it points to your searches. Searches can also be put in `searches.json`
before the first run, which copies them into the database once.
