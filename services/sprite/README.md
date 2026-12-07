# Playdeck on a Sprite

A replica of its owner that works while they are away. It answers people, looks after the issues in the repositories
its owner lists, and learns from what the owner says and from every draft the owner changes. It runs on a Fly.io Sprite
and reaches outside services only through Sprites connectors, so none of its owner's app keys are on the machine.

Built for Hacksgiving 2026 (23 to 29 November). The code in this folder was started on 25 November 2026 for the
event, and it is published on its own at https://github.com/0xSY3/playdeck-replica. The rest of this repository is
Playdeck, an earlier project by the same author. This folder runs none of its code. It wears Playdeck's look: the mark, the wordmark's face, the colours and the way the
screens are laid out were Playdeck's before the event, and the pages here were written new to match them.

## Try it

- https://playdeck-b6vx3.sprites.app/demo: the owner's pages with a made-up person, running in your browser. Nothing you
  do there is sent.
- https://playdeck-b6vx3.sprites.app: the first replica's public page. It takes messages only while its owner has opened
  it.

## What it does

- Rules: for each kind of act, allow, ask first or never, with a limit per day. The check is plain code outside the
  model (`src/gate.js`, `src/policy.js`), so nothing the model reads can widen it.
- Needs you: whatever a rule holds waits for the owner, who approves it, changes it or declines it. The same choice
  three times becomes a suggested rule; it counts only once the owner accepts it.
- Memory: a graph of facts, each with its source. A fact is private until the owner opens it, and the owner can forget
  it.
- Head start: the owner can give their own GitHub, LinkedIn, X or web page. It is read once, a fact taken from running
  text must quote words that are on the page, and nothing is kept until the owner ticks it.
- Locked memory: what it knows of the owner, and every draft that answers a mail, is encrypted on disk (`src/sealed.js`)
  with a key made in the owner's browser, opened with a passkey or a recovery key. Other drafts stay readable on the disk
  until the owner decides, so they can be held while the memory is locked. Talks with the owner are not written down.
- Mail: Gmail, through the app-connection service, only while the memory is open. A reply goes to the mail's own sender and thread, never to
  an address the model chose, and once the model has read someone's words no rule lets it act without a yes.
- Meetings: asked for a time with someone, it offers their replica a few of the owner's free times, and theirs says
  which of them suit. The earliest time both have waits for the owner's yes. All of it is arithmetic on times
  (`src/meet.js`) with no model in it, and neither side learns why a time does not suit. Another replica reaches it at
  `POST /meet`, only through an open door and a rule that allows it.
- Calendar: Google Calendar, through the app-connection service, if connected. The times it shows as busy count when times are offered,
  and a meeting the owner approved is added with nobody invited. What the events are about is never read.
- Looking things up: asked by the owner, it searches the Notion pages they shared with the connector, and finds files in
  their Google Drive by name or by the words in them. Both only read. What they bring back was written by other people,
  so it reaches the model as text to read, and after reading it no rule lets the replica act without a yes.
- A new key: whoever may have shown their recovery key makes another on the Memory page. Everything is encrypted again
  and the old key opens nothing.
- Receipts: every decision and act is a line carrying the hash of the line before it. A receipt keeps a hash of the
  words, not the words.
- Public page: visitors talk to the replica there. They get only the facts the owner opened, and no tools but
  leaving a note. It is closed until the owner opens it.
- Asking: on the page, on Telegram (approve, decline, or answer in your own words) or on Slack.

## What you still trust

While the memory is unlocked its key is in this machine's RAM, so whoever runs the machine could read it then. Locked,
the disk alone gives nothing away. The model service receives what each answer needs.

## Run

    npm test           # no packages to install
    npm start          # http://localhost:8080

Connector calls answer only from inside a Sprite, so on a laptop there is no model.

## Deploy

    ./scripts/start.sh         # a replica of your own: signs in to Fly.io, makes the Sprite, opens its setup page
    ./scripts/deploy.sh        # later versions
    ./scripts/open-owner.sh    # the owner page

Setting up takes a name and a passkey; there is no account and no password. The first owner is whoever can read the setup
code on the machine. It works once, and `open-owner.sh` carries it in the part of the address a browser never sends.

Connectors are set up in the Sprites dashboard and granted to Sprites with the label `playdeck`:

- `playdeck-model`: a custom API connector to any chat-completions service. The model's name goes in the data folder's
  `config.json`, with `"listEffort": "low"` for one that thinks before it answers.
- `github`, and `slack` or `slack_bot` if wanted: the provider's own sign-in. With both Slack connectors, what the owner
  asked to be posted goes out as them and notes to the owner come from the bot.
- `notion`, if wanted: the dashboard's own Notion connector. It reaches the pages shared with it in Notion, and the
  replica looks in them only once that is switched on under Connections.
- A web-data service, if wanted: the dashboard's own connector for it. Only the owner's own LinkedIn and X profiles are read with it,
  when the owner asks; GitHub and web pages are read without it.
- The app-connection service, if wanted, for Gmail, Google Calendar and Google Drive: a project of its own with only
  those connected. That service then holds the Google sign-in.
- `playdeck-telegram`, if wanted: a custom API connector to the Bot API with the token in the URL path.

## What is not ours

- `public/geist.woff2` is Geist, by Vercel, and `public/fraunces.woff2` a cut of Fraunces, by Undercase Type. Both are
  under the SIL Open Font License 1.1 (https://openfontlicense.org).
- The line icons in `public/icons.js` are from Lucide, under the ISC License (https://lucide.dev/license).
- The logos in `public/apps` belong to the services they stand for and only mark connections to them.
