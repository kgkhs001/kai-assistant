# Kai

Krishna's chief of staff (formerly Jarvis, then Kairo). It runs on the Mac, covers both companies and daily life, fixes itself, and answers in a sentence.

The name is also the wake word. `kai rename <Name>` changes both. Folders and commands keep the old names (`~/.jarvis`, `jarvis …`, `kai …`).

### What changed on Dec 12, 2026: modes, and the notch

**Modes.** Kai works in one of five: **Build** (his SaaS apps, as lead engineer and product owner), **SEO** (rankings that turn into bookings and signups), **Trading** (market data and sized day-trading ideas; he places every order), **Ops** (the properties and the stores), or **Everything**. Switch by saying "SEO mode", from the menu bar's Mode menu, by tapping a mode in the notch, or with `kai mode seo`. A mode brings:
- its playbook (`modes/<key>.md`), written the way an expert in that field works, in the instructions of the conversation and every task in that mode. Work that's plainly another mode's gets that mode's playbook anyway (`modeFor`), so an SEO fix asked for in Build mode still follows the SEO playbook;
- live context worked out each time: the projects with their stacks, docs and code graphs (Build); the sites and Search Console access (SEO); the market clock, his risk settings and the watchlist (Trading);
- a notebook (`~/.jarvis/modes/<key>/NOTES.md`, `mode_note`) of what Kai learned doing that work, read back every time;
- its scouts, which run only while he's in that mode: `scout-build` (every 3 h), `scout-seo` (weekdays 9:40), `scout-market` (hourly from 8:00 premarket to the close), `scout-ops` (daily 8:20);
- a board in the notch (`mode_board`): each app's CI and PRs, each site's score and clicks, the watchlist.

**New instruments.** `seo_audit` (a page or a crawl of the site: robots, noindex, canonical, sitemap, titles, descriptions, headings, structured data, images, duplicates, broken links; each problem with its fix and a score), `seo_speed` (Core Web Vitals from PageSpeed Insights; `PAGESPEED_API_KEY` for more quota), `seo_search_console` (queries and pages, position changes, striking-distance queries; signs in with the GA4 service-account key, read-only: add its email as a Restricted user in Search Console). `market_snapshot`, `market_scan`, `market_news` (yfinance through `mac/market.py`, the options engine's Python), `trade_plan` (sizes an idea to his risk per trade, shares or option contracts, logs it for the review) and `market_watchlist`. Kai still never places, changes or cancels an order.

**Repo rules.** A task working in one of his repos now loads that repo's `.claude` (its CLAUDE.md, skills and deny list for secrets), as long as those settings can't loosen Kai's gate (no allow rules, hooks or permission mode).

**The notch, fixed.** Things come down once (a plan while it's walked through, a picture for 15 s, a question for 45 s), then fold up and are there when he hovers. The voice strip shows only while he's talking to Kai. The old pill can't come back at launch. The walkthrough waits for Kai's real voice (the audio being made, then its exact length) and yields to it, so they don't talk over each other. The same report again updates in place instead of a second walkthrough, a task that put its report up just says it's done, and "the CS 509 report" no longer starts a study session.

### What changed on Dec 11, 2026: proactive, cheaper, harder to fool, and the island

From a review of Kai's own logs (Sep 29 to Dec 11) and Stanford's OpenJarvis.

- **The island** (`mac/JarvisVoice/Island.swift`, `src/island.ts`). Rest the mouse at the top centre of the screen and the pill's black capsule opens into four short lists: what needs you, what's running, what's done, and what's worth doing. Every row has a ✕ to clear it (it stays cleared until it changes); a row waiting on your yes has Yes and No; an idea has Do it. `GET /api/island`, `POST /api/island/clear|do`. Kai now says one line and lets the island carry the list.
- **Kai doesn't wait to be told** (`skills/scout-*.md`, `src/ideas.ts`, `kai ideas`). Three scouts run on their own: the inbox every 3 hours (drafts the replies, each one ready to send from the island), the code on weekday mornings (reviews the last two days' changes and production errors, starts fixes for clear bugs, suggests the rest), and growth on weekdays (one product and one lever per run: directories, competitors' pricing, search, partners, a cheaper vendor; does the groundwork, suggests the best move with its numbers). What's safe it does; what costs money, posts as you or is a bet waits on the island. Nothing is suggested twice.
- **Coding tasks run on Sonnet** (`src/router.ts`, `src/routelearn.ts`, `kai routes`). 601 tasks ran on Opus at high effort and took 85% of task usage, because any task in a project went there; 297 of them finished for under $3. Now everyday code (push, merge, a PR fix, a one-file change) runs on Sonnet at high effort; Opus takes big work (a new system, billing, auth, security, a long brief), self-repairs, a follow-up to work that didn't hold ("still broken", "that's wrong"), and any kind of job where Sonnet's work keeps being redone. Every task's outcome is scored in `~/.jarvis/routes.jsonl`. Small steps (push, merge, go live) no longer plan first.
- **Planted instructions don't become actions** (`src/taint.ts`). Email, web pages, search results and pages read in the browser are marked as outside text, and scanned for instruction-like lines ("ignore your instructions", fake system messages, asks to send keys, hidden HTML comments). After a suspicious read, anything that sends, publishes, merges, deploys or pays waits for your yes, with what was seen and where. Ordinary outside text changes nothing.
- **Try another way** (`src/fallback.ts`). A failed step comes back with the next routes for that kind of job, in order: the app's API or connector, a CLI, your real Chrome (signed in), Kai's own browser, the screen. A missing command gets installed. Only a sign-in or money goes to you.
- **Looks before saying done** (`Verify` in `src/taint.ts`). A task that changed something live (a deploy, a push, a price on a site) is sent back once if it says done without having looked at the result.
- **Your apps** (`src/apps.ts`, `kai apps`, `kai connect notion|gmail`). Notion connects with one integration token; Gmail with Google's sign-in. Connected apps are in every conversation and task as `mcp__app_<name>__*`; anything with an MCP server can be added to `~/.jarvis/apps.json`.
- **Offline asks are kept.** A turn that fails because the internet dropped waits up to 30 seconds and tries again; still down, Kai keeps the ask and runs it as a task when the connection is back.
- **Self-repair says when it's stuck.** It had put a repair off 922 times since Nov 16 because this repo had uncommitted changes, silently. Now the third put-off in a row goes on the board, once, with what to do.
- **The voice ends your turn sooner.** After a finished sentence it waits 0.9 s instead of 1.26 s, and in a noisy room it stops waiting 1.2 s past the pause instead of 3 s (21% of turns ended that way, 4.8 s after your last word).
- **A replay test set** (`evals/cases.json`, `kai eval`, `kai eval --live`). Routing and the outside-text guard run in `npm test`, so a self-repair that breaks one can't apply. Reply cases (short, no offers) run against the real brain three times each with `--live`.

### What changed on Dec 9, 2026

A native core, in Rust (`core/`, `src/core.ts`, `kai core`). The first piece of Kai that isn't TypeScript, and the one place it pays: watching the machine.

- **Kai no longer uses the Mac up.** It used to start up to four background tasks at once however full memory was. A small program (`kai-core`, under 1 MB, built by `mac/install.sh` when Rust is installed) now runs beside the engine, reads memory pressure straight from macOS (the same signal as Activity Monitor's graph, plus swap and how fast it's growing), and says how many may run: four when there's room, two while memory is tight and you're at the Mac (three when you're away), one when it has run out. Tasks start one at a time with a pause between, so the next reading shows what the last one costs. Something you asked for always gets a slot; Kai's own chores (routines, self-repair) wait for a better moment while it's tight.
- **It knows whose process is whose.** Every background task's Claude process is started with `KAI_TASK=<number>`, and everything it starts inherits that. So `kai core` shows what each task is holding, and what a finished task left running, even after its parent died.
- **It gives memory back, speed first.** While memory is tight, the voice model is let go after twenty quiet minutes while you're at the Mac and five once you've stepped away (it used to hold about 900 MB for half an hour whatever else was going on). When memory runs out: the voice model after 45 seconds, the embedding model (about 1 GB), and finished tasks' leftovers, at once. Both models load again by themselves. Nothing that would slow the next answer is dropped while there's still room.
- **It steps aside.** While you're at the Mac and the processor is saturated (or memory has run out), task processes run at background priority: the efficiency cores, behind everything you're doing. When it eases or you step away, they get their priority back.
- **It can't get in the way.** If the binary isn't built, `JARVIS_CORE=off` is set, or it keeps failing, the engine runs by the old rules. It exits when the engine does.
- `kai core` shows memory, the level and why, how much may run, what Kai and each task hold, and the biggest processes. Also in `/api/status` (`core`) and `/api/core`.
- Switches in `~/.jarvis/jarvis.env`: `JARVIS_CORE=off`, `KAI_CORE_QOS=auto|off|always`, `KAI_CORE_WARN_SLOTS=2`, `KAI_CORE_WARN_SLOTS_AWAY=3`, `KAI_CORE_RAMP_MS=10000`, `KAI_CORE_WARN_PCT=88`.
- Tests: `cargo test` in `core/` (the rules, with made-up readings, and the real process table), and `src/test/core.test.ts` (the engine's side, and the real binary driving the real task runner when it's built).

### What changed on Dec 10, 2026: answering faster, and knowing how fast

What the first day with the native core showed, in Kai's own log, and what was done about it.

- **Every turn is timed** (`kai speed`, `src/speed.ts`). There was no record of how long an answer took, so "make it faster" had nothing to go on. Each turn in a live conversation now leaves one line of numbers: the lane and why, how long before the ask reached the model, how long until the first words, until it was done, how many tools it used, and whether the conversation's process had to start first. `kai speed` (or `kai speed 30` for thirty days) reads them back by lane, cold against warm, with recall and the voice model beside them. The asks themselves aren't in those lines.
- **A deep-lane word is no longer a deep job.** "Did the migration run", "open the pull request" and "what's the plan for today" went to Opus at high effort because of one word each. A short ask that starts like a lookup or a command and asks for no judgment now stays on Sonnet; "is it safe to run the migration", "what's the best pricing model", "why is the deploy failing" and "how does the billing webhook work" still go deep. "What's wrong with…", "root cause", "figure out why" and "help me decide" now go deep where they didn't. This is from reading the rules, not from your asks (they aren't kept anywhere this could read): `kai speed` shows why each turn went where it did, and flags short asks that went deep.
- **The voice model isn't dropped while you're sitting there.** Bringing it back takes ten seconds or more when the Mac is full (10 s and 14 s on Dec 10), and the first pass let it go after five quiet minutes whenever memory was tight, which on this Mac is most of the day. Now: twenty quiet minutes while you're at the Mac, five once you've stepped away, 45 seconds when memory has actually run out. Each load is timed in the log.
- **What the log says is still slow, and isn't fixed here:** the voice model itself. It holds about 900 MB, and in the week to Dec 10 it was stopped 27 times for hanging on a sentence and a spoken reply timed out 19 times, probably because macOS had swapped it out (that part is a guess: nothing measures it yet). A lighter voice engine is the next thing worth doing, the way the embedding model was. Recall after the move to the core's model: 94 to 156 ms on this Mac under load (it was 238 ms usually, 663 ms for the slow one in ten).

### What changed on Dec 9, 2026, second pass: memory's embedding model, and a review of the first pass

Memory's vectors now come from the native core (`core/src/embed.rs`, `src/embedder.ts`, `src/vectors.ts`), not from Ollama.

- **Recall no longer costs a gigabyte.** The model that turns a note or something you said into a vector was `qwen3-embedding:0.6b` in Ollama: about 1 GB while loaded, two seconds to load when it had been let go. It's now `all-MiniLM-L6-v2` (Apache-2.0, 91 MB on disk), read by `kai-core` straight from its file: the core holds about 7 MB of its own, and the model's pages belong to the file, so macOS takes them back whenever it wants and nothing has to be unloaded. Measured on this Mac's processor: 8 ms for something you said (it was about 40 ms warm), 19 ms for an ordinary note, and no cold start. The forward pass is written out in Rust (no ML framework): the same numbers as the reference implementation (ONNX Runtime) to six decimals, and the same tokens as the reference tokenizer on 72,000 tokens of notes, asks and deliberately awkward text.
- **It was measured before it was trusted.** Nine small models were ranked against the old one on a hundred made-up assistant notes and 128 things you might say, and the best five were run through the real recall. The old model found the right note for 99 of 106 asks; this one for 97, firing on fewer wrong notes (52 against 67) and less often on asks about nothing you've noted (5 of 22 against 7). It also folds a restated fact into the old note a little more reliably (25 of 30 against 21), and neither folded two different facts in the same words. Once what all notes have in common is taken out, the two models put pairs of notes at the same similarities to within 0.03, so every line `recall.ts` draws is read unchanged. (A fitted calibration was built and thrown away: it made things worse.)
- **Memory moves itself over.** When the engine starts and finds the core's model installed, it embeds every note again (about a second per fifty notes), sets the two models side by side on your own notes, writes what it found to the log (does each note keep its neighbours, and do the closest pairs sit at the same similarities), and rewrites the file in one go. The file as it was goes to `~/.jarvis/archive/jarvis.memory.before-switch.<time>.jsonl`. A model that doesn't see your notes the way the last one did (fewer than one neighbour in five kept) is not switched to. Which model the notes are embedded with is on record in `jarvis.memory.jsonl.meta.json`, and nothing from one model is ever compared with another's. `JARVIS_EMBED=ollama` in `~/.jarvis/jarvis.env` goes back the same way.
- **Ollama is started when something needs it** (reading a receipt, the small local model), not kept up for memory.
- **Found in the review of the first pass, and fixed:**
  - The installer said "Rust isn't installed" on this Mac, which has it, so the core had never been built and Kai was still running by the old rules. It only looked on `PATH` and in `~/.cargo/bin`. `mac/find-cargo.sh` now also looks in Homebrew and in rustup's own toolchains, and checks that what it finds runs. The install report (`.install-report`) now says which cargo was used, what `kai-core once` sees, and how the memory move went.
  - A core that was running but had stopped answering was ignored after 45 seconds, as intended, but nothing told the task runner, so a queued task could sit until something else happened. It's now told once, and a core that's quiet for two minutes is restarted.
  - The core said task processes had been "moved behind his work (0)" when there was nothing to move yet, and could fail to say they'd been put back. It now says so whenever the decision changes.
  - Ten of the recall tests had never been finishing (a timer that didn't keep the test alive while it waited); they run now, and pass.
- `kai mind` and `kai status` show which model memory is using. Switches: `JARVIS_EMBED=ollama|core` (unset: the core's when it's installed), `JARVIS_EMBED_DIR`.
- Tests: `cargo test` in `core/` now also checks the tokenizer and the forward pass against a tiny model whose answers were worked out by a separate implementation (`core/tests/fixtures/`), and `src/test/embed.test.ts` covers the move between models (a note saved or forgotten meanwhile, a model that fails part-way, one that reads noise, a move cut off half-way) and the real core embedding for the engine.
- Not yet seen running on macOS itself: the core was built and tested on this Mac's processor under Linux (the same Rust, the same vectors), and type-checked for macOS. The first `mac/update.command` builds it natively; `.install-report` and the log say how it went.

### What changed on Nov 22, 2026

Memory that comes to mind instead of being looked up (`src/recall.ts`, `src/filing.ts`, `src/mind.ts`, `kai mind`).

- **What it knows arrives with what you said.** Before a turn reaches the model, the engine turns your words into a vector with the local embedding model, measures every note against it (by meaning, and by the rare words they share), and hands the model the few that match. No tool call, about 40 ms. On the same question ("what time do I usually go to sleep") the old build stopped to search memory and answered in about 6.6 s; this one answers in about 3 s.
- **Notes are linked, and the links learn.** Activation spreads from the notes that match to their neighbours: notes that mean nearly the same, and notes that have come up together before. Notes that fire for the same ask get a stronger link; a note saved while others were in mind is wired to them; a link nothing uses loses half its strength every 45 days. So naming a project also brings its rules. Links are in `~/.jarvis/jarvis.memory.links.json`.
- **Written down afterwards.** Six minutes after a conversation goes quiet, one small model call with no tools reads what you said next to what's already on file and keeps at most three notes, usually none (tag `auto`). Kai no longer stops mid-answer to save what you tell it. The nightly learn run still goes over the whole day.
- **The embedding model looks after itself.** The engine starts Ollama if it isn't running, gives a vector to notes that were saved without one, loads the model when you say the wake word, and lets it go a minute after the last use on a Mac with 8 GB (ten minutes with more memory; it loads again in about a second). It's held to just under 1 GB while loaded (it was 2.4 GB at Ollama's default window, for the same vectors). With no model, memory still works by words.
- **Stops the dev servers its tasks leave behind** (`src/leftovers.ts`, part of `kai tidy`, also `kai tidy servers`). A background task starts a server in its own copy of a project to check its work, and nothing used to stop it: nine had piled up, the oldest 32 days old, three of them holding 8.7 GB. Tidy-up now stops a server in a task copy once no task is working there, it has been up a day, and nothing is connected to it (or it's been up three days). Servers in your own project folders are never touched. Tasks are also told to stop what they start.
- `kai mind` shows how memory stands (notes, links, what was filed); `kai mind <something you'd say>` shows what would come to mind for it.
- Switches in `~/.jarvis/jarvis.env`: `JARVIS_RECALL=off`, `JARVIS_FILING=off`, `JARVIS_OLLAMA_START=off`, `JARVIS_EMBED_KEEP=1m`, `JARVIS_MODEL_FILING=haiku`.

### What changed on Nov 21, 2026

- **Smoother.** The board no longer rebuilds itself every three seconds: the engine pushes a change when there is one (`/api/events`), and only what changed on the page is touched, so lamps keep flashing in rhythm, scrolling stays put, and threads slide into place. The pill's bars follow your voice at the display's rate instead of in steps (the loudness used to redraw the whole pill, text and all, on every audio buffer). The side panel's slide is a spring the window server runs, so it doesn't stutter when the page inside it is busy, and it answers the screen edge the moment the mouse arrives.
- **Thinks in scripts, not single steps** (`src/codemode.ts`). For anything needing two or more lookups, Kai writes one short script that calls its tools as functions and gets back only what the script prints (`run_code`). Five lookups are one round trip, and a 300-line result that was only needed for one number never enters the conversation. Scripts run in a separate process with no files, no network and no keys, and can only reach lookups and bookkeeping: nothing that sends, spends, deploys or needs your yes.
- **Builds its own tools** (`src/forge.ts`, `kai tools`). The second time it writes the same kind of script it saves it (`tool_save`) and from then on calls it by name. Tools live in `~/.jarvis/tools`, are tested before they're kept, and ones it stops using are retired.
- **Reflexes** (`src/reflex.ts`). "What time is it", "volume down", "pause", "set a timer for ten minutes", "what's running", "thanks": answered in milliseconds on this Mac with no model call, even while it's busy. Only when that's the whole request; anything more goes to the model as before. `JARVIS_REFLEXES=off` turns them off.
- **Moves first** (`src/initiative.ts`, `kai initiative`). An agenda of follow-ups it holds for itself ("check the deploy in twenty minutes" comes back on its own, as a spoken line or as work it starts), a heads-up before a meeting, a nudge when something has waited hours for your yes, schoolwork due inside a day, and the engine warmed when you sit back down. Plain code on the heartbeat, capped at eight unprompted lines a day, twelve minutes apart, nothing after 11:30 pm that you didn't ask for, nothing said twice. `JARVIS_INITIATIVE=off` turns it off.
- **Its own desk** (`src/desk.ts`, `/desk`, `kai desk`). A browser of its own with no window: it opens, reads, clicks and fills in web pages while you work, and nothing shows on your screen. Background tasks can use it. It never types a password or card number (`kai desk` opens it on screen once so you can sign in), and a button that pays or deletes waits for your yes.
- **Playwright** (`src/pw.ts`, `src/pwTools.ts`). The fast browser next to the desk: real Playwright (playwright-core) on your installed Chrome. `pw_run` takes a whole run of steps in one call (goto, click, fill, press, select, wait, `expect` on text/address/title/count), each step waits for the page by itself, and a failure says which step and why with a picture. Sessions are persistent headless profiles in `~/.jarvis/pw/profiles` (`pw_show` opens one on screen once so you can sign in). `pw_attach` gives Kai a background tab in your real Chrome for pages only your session opens (turn on chrome://inspect/#remote-debugging once; Chrome asks you each time). `pw_flow_save` / `pw_flow_run` keep regression flows (`{{vars}}`, `/paths` against a `base_url` for staging, previews or production) and log every run. `JARVIS_PW_VERCEL_BYPASS` in jarvis.env sends Vercel's automation-bypass header so protected previews open without SSO. Same rules as the desk: no passwords or card numbers, and a step that pays or deletes waits for your yes.
- **Talks with you, not at you.** When you're talking rather than giving an order (a hello, how the day went, "what do you think"), it answers like someone who knows you, with an opinion, instead of a status line. A fresh conversation is told the last few things you asked, so dropping a long thread doesn't drop the thread of thought.
- **Clears out after itself** (`src/housekeeping.ts`, `kai tidy [--dry-run]`). Once a day: old conversation transcripts, dependency folders and virtualenvs in its scratch workspace, old digests and logs are deleted; scratch files untouched for three weeks, old safety copies, and memory notes nothing has recalled in two months are moved to `~/.jarvis/archive` (bulky folders to the Trash), never deleted. A memory that restates an older one replaces it. Anything a task is using, any git copy with unmerged work, and any conversation that may still be picked up are left alone. The first run freed 4.6 GB.

### What changed in November 2026

- **Says less.** Hard limits in the prompt, plus a cap in code on anything spoken (`capSpoken`, 3 sentences or 55 words; "more" gets the rest). No closing offers, no narration.
- **Finds a way.** It doesn't lead with what it can't do. It works through routes, and leaves only the one thing that truly needs you. Approval prompts and safety checks stay in force.
- **Fits how you work.** `~/.jarvis/PROFILE.md` shapes how it works with you: your docs and style, read through your chart as a lens. It never mentions the source, never uses it for money, health or legal calls, and family material stays out.
- **Runs the companies.** `~/.jarvis/companies.json` maps Kanha and Gopala Labs to their GitHub, Vercel, Supabase and Stripe accounts. `kai as kanha gh pr list` runs anything as that company for that one command.
- **One ticket list.** Kanha support tickets, GitHub issues and PRs, failing CI, failed deploys, down sites. "Let's do bugs" works through them with you. Replies, merges and pushes wait for you.
- **Watches the money.** Stripe (read-only key), Kanha's billing tables, and a ledger of what you're owed and what you owe. It flags what's late. It can't move money.
- **Checks itself all day.** Plain code on timers (`src/monitors.ts`), no model, so it costs nothing. Only changes alert you, quiet hours overnight.
- **Skills.** `skills/*.md` are its protocols; `~/.jarvis/skills` is what it has learned. A skill with a `schedule` runs by itself. `only_if` means it runs only when a check is red.
- **Fixes itself.** Known faults get a known fix on the spot. Anything that stays broken gets an Opus task on its own branch, tested here. Green and not touching safety code: it merges and applies when you're idle, and rolls back on its own if the new build isn't healthy. `JARVIS_SELF_HEAL=ask` makes everything wait for you.
- **Learns overnight.** A digest of the day's corrections, refusals, long replies and failures becomes memory, skills and repairs.
- **The board.** Push the mouse against the right edge of the screen, or open `http://localhost:4141/board` in a browser (the same page, wider: threads side by side). A thin sliver on the edge means something wants a look. See "What changed on Nov 16, 2026".
- **Hears you better.** New on-device recognizer (macOS 26), a real voice detector instead of a loudness threshold, and "Kai" matched by how it sounds ("hi", "kaya", "sky" at the start of a command count; "I told Kai" doesn't). The mic stays up across recognizer restarts, and recovers by itself after sleep, errors and headphones changing. `logs/voice-events.jsonl` records what it heard and why. Force the old recognizer: `defaults write com.krishna.jarvis.voice speechBackend sf`. Name fixes: `~/.jarvis/voice-aliases.json`.
- **The things around you.** The Roku TV, speakers and headphones (switch output, connect paired Bluetooth), a scan of the network, and your phone (`kai phone <token>`).

While the laptop sleeps nothing runs. It all catches up when it wakes.

**What it won't do on its own, ever:** send, post, pay, trade, merge, push, deploy, run migrations or delete data without your word; change its own permissions; touch school repos.

### Commands

```
kai board                 where everything stands
kai doctor [check]        run the checks now
kai tickets [company]     the one list
kai money                 payments, subscriptions, bills
kai as <company> <cmd>    run a command with that company's accounts
kai skills                what it knows how to do
kai heal                  self-repairs (kai heal apply <id> ships a waiting one)
kai learn                 run the learning pass now
kai cleanup [--dry-run]   clear finished task copies
kai tidy [--dry-run]      clear out after itself (memory, transcripts, scratch files, leftover dev servers, logs)
kai core                  how tight memory is, how much may run, and what Kai and each task are holding
kai speed                 how fast it's been answering: by lane, cold against warm, recall, the voice model
kai routes                which model does which kind of job well, from how tasks went
kai ideas                 what the scouts found: waiting for you, and done lately
kai apps                  connected apps; kai connect <app> adds one (notion, gmail)
kai eval [--live]         the replay test set
kai initiative            what it's holding to follow up on, and what it did on its own
kai tools                 the tools it has built for itself
kai mind [something]      how memory stands, or what would come to mind for something you'd say
kai desk [url]            open its own browser on screen, to sign it in to a site
kai phone <token>         connect Telegram
```

### What changed on Nov 16, 2026

- **Threads.** Every background task belongs to a thread: a number and a name that are the same on the board, in notifications and in what Kai says ("Thread 12: the stuck Expedia booking is done"). A follow-up joins the thread it follows: one Kai names, one whose task it opens by pointing at ("Follow-up to task #348") or leans on more than once, the one pull request it's about, or the parked step it picks up. A task that only mentions another in passing, or draws on several threads (a checklist written from the day's incidents, a sweep of open pull requests), gets its own thread, linked to those; unrelated asks get their own too. Each thread keeps an append-only history in `~/.jarvis/threads/`: what you asked word for word, every step, what was blocked or parked, each result, and anything you asked about it later. It's built once from the existing records in `~/.jarvis/tasks/`, so past work is there too. Ask Kai "what happened with X" or "how does X relate to Y" any time (`thread_history`), or ask on the board.
- **The board** (`/board`, and the slide-out panel) replaces the dashboard: one strip of what needs you, threads side by side with a lamp each (green running, flashing red needs you, amber stations for finished tasks), Kanha's tickets, money, and major code changes. Click a thread for the picture of what happened, the full history, and a box to ask it a question. Everything else that was on the dashboard is at `/more`.
- **It only stops for money and deleting data** (`JARVIS_AUTONOMY=money`; `ship` and `careful` ask for more). Merges, deploys, self-updates and messages sent as you just happen. Charges, refunds, payouts, wiping a database that isn't local, and deleting your real folders ask once. A self-repair that rewrites Kai's own permission code also still asks.
- **Nothing waits for you.** A step that needs your yes while you're at the Mac is asked (voice, board, phone) and gets three minutes; if you're away it's parked at once. Either way the task finishes everything else, and your yes later picks the work up from exactly that step, in the same copy of the repo and the same conversation. The old behaviour was to wait an hour and give up.
- **Away mode.** "Have these done by the time I'm back": Kai asks up front, once, about any money or deletion the work will need, starts everything, and switches to away mode (also the 留守 button on the board). Nothing is announced into an empty room. When you're back you get one line and the board.
- **Claude's safety check knows what's yours.** It used to block reads of your own production database, keys and logs, because nobody had told it they were yours. `src/policy.ts` now tells it, from `companies.json`: your GitHub org, Vercel projects, Supabase project, Stripe accounts and domains, plus the standing approvals for your level. What it still blocks is listed on the board with a one-click "allow from now on" (your rules are in `~/.jarvis/automode.json`; the built-in block rules are never removed).
- **Pictures.** Kai has a `show` tool: steps, timelines, flows, before/after, numbers and tables drawn on the board (it slides out on its own) and kept with the thread. Voice says the headline; the picture carries the rest.
- **Its own desktop** (`mac/JarvisVoice/KaiDisplay.swift`, `KaiSpace.swift`, `src/desktopTools.ts`). Kai has a screen of its own: a virtual display macOS treats as a second monitor, shown live on a full-screen Space called "Kai" next to yours. Swipe over (Ctrl-→) to watch it work; Esc or Ctrl-← to come back; menu bar → Kai's desktop, or "Kai, show me your desktop". Apps it opens (`desktop_open`) land there, never on your screen, and it works them through their own controls (`desktop_controls`, `desktop_press`, `desktop_set_text`, `desktop_menu`), which don't touch your mouse or keyboard, so background tasks can use it too. When it has to click or type for real it waits for you to pause, borrows the pointer for a moment and puts it back. Your pointer can't wander onto its screen. Big-screen reports go up on its desktop instead of covering yours. The virtual display uses a private macOS API: if an update breaks it, Kai says so and reports fall back to covering your screen. `defaults write com.krishna.jarvis.voice kaiDesktop -bool false` turns it off.
- **The big screen** (`src/hud.ts`, `ui/hud.html`, `mac/JarvisVoice/Takeover.swift`). Research ends on the whole display, not in a file: Kai's `hud_present` lays it out as up to 16 blocks (headline numbers, bars, comparisons, tables, timelines, flows, notes, quotes, videos) with every source stacked in a binder beside them, over a blurred, darkened desktop. The blocks light up one by one, figures count up, and hovering a source lights the blocks that used it. ← → walks through the blocks, Enter zooms one, Esc or "close it" gives the desktop back. From a background task it waits until you pause for a few seconds (never during a call, never while you're away); "show it" or "pull up the VR report" brings any of them back. `JARVIS_HUD=ask` stops it from going up on its own. Also at http://localhost:4141/hud.
- **Fewer rules, no lectures.** The prompt now says: your decisions are yours, raise a real cost once in one line and then do it, don't argue. The "never send, post, pay, delete or change settings without approval" rule, the graded-work rule and the tone/trading/new-idea nudges are gone.
- **Smaller fixes.** "sudo" inside a file being written or inside a container is no longer refused (only what would wreck the Mac is). Clarifying questions no longer arrive as permission prompts: Kai asks out loud, and a background task decides and says what it assumed. A task cut off by an engine restart is picked up again where it stopped. Secrets in task reports are masked on the board and in what the model reads back.

### What changed on Oct 31, 2026

- **Talks like a person.** New system prompt: contractions, plain words, no assistant-speak, "sir" now and then instead of every line, and a short "one sec" out loud when something takes more than a couple of seconds.
- **New voice:** `am_michael` (American, warm) at 1.05× instead of the British butler. `kairo voice af_heart` is the most natural-sounding one; `kairo voice` lists them.
- **Thinks before acting, on the right model.** Every request is routed (`src/router.ts`): quick lookups and one-step actions → Sonnet at low effort, most things → Sonnet (medium effort, voice included), code/debugging/plans/decisions → Opus at high effort. Background code tasks always run on Opus. "Think hard…" forces Opus. Settings: `JARVIS_ROUTING`, `JARVIS_MODEL_QUICK`, `JARVIS_MODEL`, `JARVIS_MODEL_DEEP`. `logs/jarvis.log` shows each `route`.
- **Terminal first.** The prompt ranks shell/CLI → AppleScript/URL schemes → menus/accessibility → clicking. The first time a request reaches for the mouse or keyboard, a hook makes it check for a command-line way first.
- **Notices when you're working.** Each request carries a line about what you're doing (last keyboard/mouse input, front app, Zoom call; `src/presence.ts`, no permission prompts). While you're working, anything beyond a quick step goes to a background task and it won't touch your mouse or keyboard.
- **Lets you finish.** The voice app waits for real silence on the mic (not just a pause in the transcript), keeps listening when the recognizer gives up mid-sentence, never drops the first half of what you said, and waits 1.8 s by default (3 s after "and…", 4 s after just the name). If you keep talking after it thought you were done, it stops, takes down the rest and does the whole request. If you talk while it's answering, it stops and listens. It won't start speaking while you're still making sound.
- **New look: a pill at the top of the screen** (Dynamic Island style) instead of the feather. It grows out of the top center when you call it, stretches to fit what you're saying or what it's answering, its voice bars move with whoever is talking, and it glows turquoise listening, amber working, blue speaking, pink when it needs your okay. Tap it to talk or cut it off. It only shows when you call it (menu bar → Keep Kai on screen to pin it).
- **Can change itself.** `~/Developer/jarvis` becomes a git repo on the next update, so "Kai, change how you…" tasks work on a branch; `mac/update.command` rebuilds and restarts.

- **Brain:** Claude, through the Claude Agent SDK (tools, sessions, approvals).
- **Voice:** a peacock feather (Swift) that appears only when you call it ("Kairo, …" or ⌥Space). It rises from the bottom of the screen, shows what it heard and what it's doing, talks back, and sinks away when it's done. Its eye glows turquoise as it listens, gold light runs up it while it works, it turns blue as it speaks and lotus pink when it needs your okay. A soft flute note says it heard you.
- **Memory:** a private, human-readable file (`~/.jarvis/jarvis.memory.jsonl`) searched with a local embedding model. Nothing about you leaves the Mac except the conversation itself, which goes to Claude.
- **Hands:** the whole Mac, like a person at the keyboard: it sees the screen, clicks, types, presses shortcuts, uses any app's buttons and menus, and scripts apps with AppleScript (all through `Kairo.app`, so macOS permissions belong to "Kairo"). Plus Calendar, Reminders, Notes, Terminal, files, the web, Canvas (WPI), and the local OCR / small-model tools in Ollama.
- **Safety without nagging:** Claude Code's *auto mode* reviews each action with a safety classifier, so routine work just runs. Clearly destructive things (`rm -rf ~`, `sudo`, `curl … | sh`) are refused outright, and sending a text always asks first. Emails, web pages and documents are treated as data, never instructions.
- **Short answers:** it does the task quietly and tells you the result in a sentence. No narration, no file paths read aloud.


## Mail (real mailboxes, by API)

Kanha's inbox, kanhallc9@gargreservations.com, is on Zoho Mail Free, which has no IMAP/SMTP (paid plans only), so Kai
uses the Zoho Mail REST API with OAuth (src/mail.ts, src/mailTools.ts). Tools: mail_accounts, mail_inbox, mail_search,
mail_read, mail_mark, mail_draft (saves into Zoho Drafts), mail_send (now, as a threaded reply, or scheduled with
send_at; Zoho holds scheduled mail, so the Mac can sleep). Reads and drafts run freely; mail_send is gated exactly like
send_imessage. Scripts (run_code) can call the read-only ones.

Link a mailbox once: `kai mail connect kanha` (opens Zoho's API console; create a Self Client, generate a code with the
scopes it puts on the clipboard, paste client id, secret and code). The client id, secret and refresh token live in the
macOS Keychain (service `kai-mail`, account = the address); only Zoho's account and folder ids are cached in
~/.jarvis/mail.json. `kai mail` shows the latest inbox. compose_email still opens a Gmail compose window for his personal Gmail.

## Install (one command)

```bash
cd ~/Developer/jarvis && bash mac/install.sh
```

It builds everything, signs Kairo in to Claude (your Claude Pro/Max subscription through the browser, or an API key typed by you, hidden, stored only in `~/.jarvis/jarvis.env`), installs the `jarvis` command, the background engine (starts at login), the 7:00 morning brief, the Quick Actions, and the feather (the voice app) in `~/Applications/Kairo.app`.

First run: macOS asks you to allow Kairo a few things. Allow all of them:

- **Microphone** and **Speech Recognition** (so it hears you),
- **Accessibility** (mouse, keyboard, app controls) and **Screen & System Audio Recording** (seeing the screen): turn on "Kairo" in the list that opens; choose **Quit & Reopen** if offered,
- **Automation**, once per app, the first time Kairo controls it (Music, Safari, Messages…).

The installer signs the app with a private local identity (its own keychain in `~/.jarvis/signing`), so these permissions stick across updates. Menu bar icon → **Permissions…** opens the right settings page if something's off.

## Talking to it

- **Wake word:** say "Kai, what's on my calendar today?" or "Hey Kai…". It has to start the sentence, or end it ("what's the weather, Kai"). The feather rises as it listens, shimmers while it works, and sinks away a moment after it answers.
- **Interrupt it any time.** While it's talking, just say **"stop"** (it goes quiet) or **"wait…"** / **"hold on…"** and then what you want. While it's working or talking, **"Kairo, …"** with something new drops what it was doing and does that instead; **"Kairo, stop"** cancels the task. ⌥Space or a tap on the feather also cuts it off and listens.
- **Echo cancellation:** on the Mac's speakers Kairo plays its voice through Apple's voice processing, so the mic hears you over it (your music dips slightly while it talks). On headphones it isn't needed. Menu bar → **Echo cancellation** turns it off if its voice sounds too quiet.
- **Push to talk:** press **⌥Space**, speak, and stop; it sends after a short pause. Press ⌥Space again to cut it off.
- **Pause:** it waits for **1.8 s** of real silence after you stop talking before it acts (3 s if you trail off on "and…" or "um…", 4 s after just its name, 5 s after "wait…"); while the mic still hears you, the clock keeps resetting. More or less patient: set `JARVIS_VOICE_PAUSE` in `~/.jarvis/jarvis.env` (seconds), then `kairo restart`.
- **Speed:** it starts the engine the moment it hears its name, thinks briefly for spoken requests (`JARVIS_VOICE_EFFORT=low`; set `medium` for more care), and starts speaking the first sentence while the rest is still being made.
- **While it works** it stays quiet; the words beside the feather say what it's doing ("Checking your calendar…", "Using Spotify…").
- **In the background:** "Kairo, in the background, find out what cottages near Conway charge on fall weekends" (or just ask for something long: research, a draft, going through your files or inbox, a code change). It says "on it" and gets out of the way; you keep working, and you can keep talking to it. Up to four run side by side (`JARVIS_TASKS_MAX`), so several asks at once each get their own task. They never touch your screen, mouse, keyboard or clipboard, and code work happens in a separate copy of the repo on its own branch (`kairo/…`), so your checkout and editor stay as they are. When one is done the feather comes up and tells you, as soon as you aren't mid-sentence; if one needs your okay (a deploy, a text) it asks then, or you answer in the web app. "What are you working on?", "what did it find?", "stop the research". Reports: `~/.jarvis/tasks/`; longer write-ups: `~/Documents/Kairo/`. Terminal: `kairo task "…" --project kanha`, `kairo tasks`.
- **When it asks** (rare: sending a text, moving a device, or something the safety check flags): "Shall I text Sam: running ten minutes late, sir?" → say **yes**, **no**, or **always** (don't ask again for this kind of thing). If a reply ends with a question, it listens for your answer without the wake word.
- **New topic:** say "new topic" (or use the menu bar icon). Otherwise it remembers the thread.
- Menu bar feather: talk, listening mode, echo cancellation, **keep the feather on screen** (off by default: it only shows when you call it), flute chimes, announce background tasks, new topic, restart the engine, permissions.
- **Updating:** `kairo update` rebuilds and restarts everything from `~/Developer/jarvis` (your settings and memory stay).

Things to try: "open Spotify and play my Discover Weekly", "what's on my screen?", "close all my Safari tabs except Canvas", "turn on dark mode", "text Sam I'm running ten minutes late", "what's due this week", "remind me Friday at 9 to call the plumber", "read the receipt on my desktop and tell me the total", "draft a reply to a guest asking for a late checkout, we charge 25 dollars, and copy it to my clipboard", "remember that the campground closes October 15", "what do you know about the Merrill Farm Inn site?"

## Made for Krishna

Kairo knows who you are and what you run (`~/.jarvis/ME.md`), what's open (`~/.jarvis/WORK.md`) and where your code lives (`~/.jarvis/projects.json` plus a scan of ~/Developer). All three are plain files: edit them, or just tell Kairo.

- **Your projects.** "Focus on Kanha" opens it in VS Code with a Terminal, starts the dev server, and tells you the next open item. "Run the tests in TruckDay", "what did I do today?" (git across every repo), "anything uncommitted?", "stop the dev server". It understands "Connor" as Kanha.
- **Work handed off.** "Have Claude Code fix the promos bug in Kanha" opens Claude Code in that repo, in a Terminal window, with a complete task written the way you write prompts. You watch and approve its edits.
- **Deploys.** "Deploy the Merrill site" runs `npm run deploy` (build + rsync to SiteGround) after you say yes, then reminds you to flush the cache. Migrations, seeds, pushes and integration tests never run on their own.
- **Your work list.** "What's on my plate for TruckDay?", "the promos bug is fixed", "add 'call the AGNE lawyer' to TruckDay". Seeded from what Claude knew (Kanha punch list, AGNE deal, stores, LinkedIn); prune what's stale.
- **Job hunt.** On weekday mornings Kairo scouts fully remote roles that fit your stack and adds the good ones to a tracker. "I applied to Stripe" logs it and sets a follow-up a week out; "how's my pipeline?" reads it back.
- **Training.** "Log back and biceps", "log 40 grams of protein", "I weigh 183", "gym time" (today's session in your split, adapted to the home gym if needed), with protein against 130–150 g and the trend toward 167 lb by December.
- **Learning.** "Practice Marathi" (everyday phrases for family and friends, spaced repetition) and "interview prep" (system design questions built on Kanha and TruckDay).
- **Routines.** Morning brief at 7:00, end-of-day wrap-up at 21:30 (what you committed, what's uncommitted, protein, tomorrow), weekly review Sunday 18:00 (top three for next week). "Good morning" reads you the brief.
- **Your Mac's rules.** Code in ~/Developer by company, files in ~/Documents, nothing on the Desktop; "find my resume" searches the whole Mac with Spotlight.

## Devices: robot arms, smart home, gadgets

Anything with an MCP server plugs in through `~/.jarvis/devices.json` (a local command or a URL), and Kairo can use it by voice. `jarvis devices` shows what's connected.

- **To start:** a simulated 6-axis desk arm. Say "Kairo, wave the arm", "point", "open the gripper", "rest", and watch it at http://localhost:4141/arm.
- **A real arm:** the SO-101 (open source, LeRobot, USB; about $230–$500 depending on kit) has an MCP server ([robot_MCP](https://github.com/IliaLarchenko/robot_MCP)) that gives Claude joints, gripper and camera. Add it as a device with `"physical": true` and a `"safeTools"` list for read-only tools.
- **Smart home:** Home Assistant's built-in MCP server (`http://<ha>:8123/api/mcp`, long-lived token in `jarvis.env`) covers lights, plugs, locks, thermostats…
- **Flipper Zero:** community MCP servers drive it over USB (IR remotes, GPIO, LED); start with IR.
- **Anything on ROS:** [ros-mcp-server](https://github.com/robotmcp/ros-mcp-server) over rosbridge.

Safety: a device marked `physical` asks before every action ("Shall I move to wave on the arm, sir?"), unless you said "always" for that action, marked the device `trusted`, or listed the tool in `safeTools`. "Kairo, stop" cancels the task between moves; for a real arm, keep its power switch within reach.

```json
"arm": {
  "description": "SO-101 on my desk",
  "command": "/Users/you/robot_MCP/.venv/bin/python",
  "args": ["/Users/you/robot_MCP/mcp_robot_server.py"],
  "physical": true,
  "safeTools": ["get_robot_state", "get_camera_image"]
}
```

## His voice

Kairo speaks with **Kokoro**, a small neural voice model (82M parameters) that runs on your Mac: no cloud, no cost. He starts talking as soon as the first sentence of a reply is ready, and prepares the next sentence while he says the current one.

- `jarvis voice` lists voices; `jarvis voice af_heart` switches and plays a sample. Default: `am_michael` (American male, warm).
- `jarvis say "hello"` to hear the current voice. `JARVIS_VOICE_SPEED` in `jarvis.env` (e.g. `1.1`) changes the pace.
- `jarvis voice system` goes back to the built-in macOS voice.
- The voice model uses about 500 MB of RAM while active and unloads after 10 idle minutes.

## If you'd rather type

- Web: `http://localhost:4141` (Safari → File → Add to Dock makes it an app). Approvals appear as cards with the exact command.
- Any app: select text → **⌘⇧J** (or right-click → Services → Ask Kairo). **⌃⌥⌘J** opens the web app.
- Terminal: `jarvis "what's due this week"`, or just `jarvis` for a chat. `jarvis status` checks everything.
- Phone: put a Telegram bot token in `jarvis.env` (see below) and Kairo answers there too, approvals included.

## Settings

Everything lives in `~/.jarvis/`:

| File | What |
|---|---|
| `jarvis.env` | Sign-in (`JARVIS_AUTH`), model (`sonnet`/`opus`), voice effort, Canvas token, Telegram, port. Run `jarvis restart` after editing. |
| `JARVIS.md` | Who you are and how Kairo should behave. Edit freely; it's read every conversation. |
| `jarvis.memory.jsonl` | What Kairo has learned. `jarvis memory list` / `search` / `forget <id>`. |
| `briefs/` | Morning briefs, one file per day. |
| `logs/` | `jarvis.log` (what it did and what you approved), `serve.log`, `voice.log`. |

**Canvas:** Canvas → Account → Settings → **+ New Access Token** → paste into `CANVAS_TOKEN`. Kairo then knows your courses, due dates, grades and announcements.

**Telegram:** message @BotFather → `/newbot` → paste the token into `TELEGRAM_BOT_TOKEN`, `jarvis restart`, send your bot a message, then copy the chat id from `logs/jarvis.log` into `TELEGRAM_CHAT_ID` and restart again. Only that chat is ever answered.

## Signing in: your Claude subscription or an API key

`jarvis login` signs Kairo in with your Claude account (opens the browser once; use the account with your Pro/Max plan). No API key, no per-use bill: Kairo's engine is Claude Code (through the Agent SDK), and its usage counts toward your plan's limits like Claude Code does. `jarvis login status` shows how it's signed in; `jarvis login key` switches to an API key (billed per use; each turn capped at `JARVIS_MAX_USD`).

Anthropic's rules (as of late 2026): using the Agent SDK in your own personal project on your own plan is fine; sharing your sign-in or offering it to other people is not. Anthropic announced and then paused (June 2026) moving Agent SDK use to a separate monthly credit, so check before relying on heavy use.

## Your own AI server

`jarvis brain server <url> [model]` points Kairo at a big open model on your own machine (a Mac Studio, DGX Spark… running llama.cpp, LM Studio, oMLX or Ollama), reached from anywhere over Tailscale. It keeps all of Kairo's tools and its voice; only the thinking moves. `jarvis brain claude` switches back. The engine turns off Claude Code's per-request attribution header so the server's prompt cache keeps working, and uses the local safety rules instead of auto mode (that reviewer is a Claude feature).

## Thinking with the local model instead of Claude

`jarvis brain local` switches the brain to `jarvis-local` (Qwen3.5 4B on your Mac, 16K context); `jarvis brain claude` switches back. Free, private, works offline — and honestly weaker:

- **Slower.** On the M1 Air the 4B model reads about 50 tokens a second, and Kairo's instructions plus tools are several thousand tokens, so the first reply in a conversation takes a while; later turns reuse the cache and are quicker. Claude answers in a couple of seconds.
- **Heavier.** The model plus its context is about 4 GB of your 8 GB. Close Chrome first.
- **Dumber.** It will sometimes pick the wrong tool, misread a date, or stop early. Auto mode's reviewer is a Claude feature, so the local brain uses simple rules instead: routine work runs, deleting / pushing / uploading / sending asks for your "yes".
- **No web.** Web search is a Claude feature; the local brain reads files, memory, calendar, reminders, Canvas and documents.

Good local uses: "add a reminder", "what's on my calendar", "remember that…", reading a receipt. Keep Claude for writing, research and anything with more than a couple of steps. `qwen3.5:2b` is an option in `mac/Modelfile.local` if the 4B is too heavy.

## How it's built

```
src/brain.ts        Claude Agent SDK: one live session per surface, auto mode, approvals, voice-only-final-answer
src/permissions.ts  what runs freely, what's refused (rm -rf, sudo, curl|sh…), "always" rules, speakable summaries
src/tools.ts        Kairo's tools (an in-process MCP server): memory, Mac control, local models, Canvas
src/control.ts      client for the hands server inside the app (127.0.0.1:4142, secret token)
src/core.ts         the engine's side of the native core: how much may run, giving memory back, text to vectors, `kai core`
core/               the native core itself (Rust): policy.rs (the rules), tree.rs (whose process is whose),
                    sample.rs (reading the machine), qos.rs (background priority), embed.rs (the embedding model:
                    tokenizer and forward pass), main.rs (the JSON-lines protocol)
src/speed.ts        `kai speed`: the timing line each turn leaves in the log, read back
src/embedder.ts     which model makes memory's vectors (the core's, or Ollama's)
src/vectors.ts      how notes' vectors are compared, and two models set side by side on the same notes
src/devices.ts      external devices from devices.json (MCP servers) + the physical-action safety gate
src/personal.ts     ME.md / WORK.md / projects.json templates, the personal part of the system prompt, speech vocabulary
src/projects.ts     his repos: scan, git status, open, dev servers, tests, deploys (in Terminal), Claude Code hand-off
src/lifeTools.ts    the tools for his world (projects, work list, jobs, fitness, study, files, briefs)
src/worklist.ts · jobs.ts · fitness.ts · study.ts   the small local stores behind them
src/routines.ts     morning brief, evening wrap-up, weekly review (launchd)
src/devices/sim-arm.ts   the simulated arm (a stdio MCP server, like a real arm driver); ui/arm.html draws it
src/memory.ts       JSONL memory + local embeddings (which model they're from, and the move between models), keyword fallback
src/mac.ts          Calendar/Reminders (EventKit helper or AppleScript), Notes, notify, say, clipboard, screenshot
src/ocr.ts          glm-ocr for receipts/invoices/PDFs, qwen3.5 2B for private text
src/canvas.ts       Canvas REST (read-only)
src/server.ts       localhost API: /api/chat (SSE), /api/warm (wake word heard), /api/approve, /api/ask, the web app
src/tts.ts          Kokoro voice worker manager (mac/tts_worker.py); starts making a reply's first sentences early
src/telegram.ts     optional phone bridge      src/brief.ts   7:00 morning brief
src/companies.ts    the companies and their accounts      src/sources.ts   read-only access to GitHub, Vercel, Supabase, Stripe
src/tickets.ts      the one ticket list      src/money.ts   payments, subscriptions, the ledger
src/monitors.ts     the checks      src/alerts.ts   how loud      src/scheduler.ts   the one-minute heartbeat
src/selfheal.ts     known fixes, repair tasks, the test gate, applying      mac/self-update.sh   rebuild, health check, rollback
src/skills.ts       skills and schedules      skills/   the seed protocols      src/learn.ts   the nightly digest
src/cleanup.ts      clearing finished task copies      src/homeTools.ts   TV, audio, network scan
src/dashboard.ts    the payload behind /more and status_board                 src/opsTools.ts   the tools for all of the above
src/threads.ts      every ask and its history, kept for good                  src/board.ts      the payload behind /board
src/policy.ts       what waits for his yes; what the safety check is told     src/away.ts       away mode, parked and blocked steps
src/shows.ts        pictures Kai draws for the board                          src/threadTools.ts the tools for threads, pictures, away
mac/JarvisVoice/    the feather (SwiftUI Canvas peacock feather + Speech + Kokoro audio + Carbon hotkey), barge-in with Apple's
                    voice processing (echo cancellation) on speakers, and Hands.swift
                    (screenshots, CGEvent mouse/keyboard, Accessibility tree, menus, osascript)
mac/install.sh      builds and installs everything; mac/uninstall.sh removes it (keeps ~/.jarvis)
```

`npm test` runs the unit tests (memory, permissions, tool listing, devices, Canvas, speed settings, projects, work list, jobs, fitness, study, routines). `JARVIS_BRAIN=mock jarvis serve` runs the web app without an API key for UI work.

## Roadmap ideas

Voice notes from the phone (Whisper), Gmail/Calendar cloud accounts via MCP, a nightly PMS digest from Supabase, invoice → inventory pipeline, moving the engine to a Mac mini or Azure so it works while the Air sleeps.
