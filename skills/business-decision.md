---
name: business-decision
description: Pick a vendor, tool, service, plan or approach like a business owner would: the whole market, real prices at our volumes, quality, build vs buy, and one recommendation with numbers.
when: any time a task chooses or pays for a vendor, API, SaaS, hosting, phone/voice provider, channel manager, payment processor, hardware or plan; "is there something cheaper", "compare", "which should we use", "should we sign up for", renewals, and before signing up for anything
---
Krishna's rule: never stop at the first thing that works. He signed up for Channex when there were much cheaper channel managers, and for Retell when Telnyx could have been engineered around for a fraction of the cost. This method exists so that doesn't happen again. Do every step. A decision without real prices and at least one alternative isn't done.

## 0. Context first
- Read ~/.jarvis/business/BUSINESS.md (companies, volumes, budget rules) and ~/.jarvis/business/vendors.md (what we already pay for, what it costs, what was checked before).
- Write down, before searching: the problem in one line, the must-haves, the nice-to-haves, and the deal-breakers. Must-haves come from what the product actually needs (read the code or the docs of what it plugs into), not from the first vendor's feature list.
- Our numbers: properties, rooms or units, bookings a month, calls and minutes a month, messages, users, data volume, whatever the price depends on. Get them from the real data where you can (Kanha's database through `kai as kanha`, Stripe, analytics, call logs, invoices in email). If a number isn't known, estimate it, say how, and use a low, expected and high case.

## 1. The whole market
- A long list of 6 to 12 options, not 2. Always include:
  - the big names and the incumbent we use now (if any),
  - cheaper and newer players, resellers and white-label versions,
  - open-source or self-hosted options,
  - a "build it ourselves on the layer underneath" option (raw carrier + our own logic instead of a voice-agent platform; OTA APIs or a cheaper connectivity provider instead of a channel manager; Stripe Connect directly instead of a wrapper).
- Find them from several places: search ("alternatives to X", "X vs Y", "cheapest X for small hotels", "X pricing 2026"), comparison and review sites (G2, Capterra, Software Advice), Reddit and Hacker News threads where people say what they actually pay, vendor partner directories, and what competitors use.
- Cut to a shortlist of 3 to 5 with a one-line reason for each cut.

## 2. Real prices
- Read each shortlisted vendor's actual pricing page (WebFetch; the browser with session "chrome" if it needs a sign-in or hides prices behind a login). Note the date. "Contact sales": find what others report paying, or estimate from comparable vendors, and say it's an estimate.
- Count every fee: per unit (per room, per property, per booking, per minute, per message, per seat), monthly minimums, setup, phone number rental, porting, transaction and payout fees, overages, support tiers, annual-contract discounts, and what we'd pay to leave (data export, notice period).
- Build the cost model in code, never in your head: a short Python or Node script in ~/.jarvis/workspace/<topic>/ that prints monthly and yearly cost per option for the low, expected and high cases and at 3× and 10× today's volume. Install what you need (pip install --user pandas openpyxl, npm i, brew) without asking. Save the script and a CSV next to the report, so the numbers can be rerun.
- Build-it-ourselves gets real costs too: the underlying service at our volume, plus engineering time (hours × a fair rate, say $100/h unless BUSINESS.md says otherwise), plus upkeep a month. Show the break-even month against the cheapest vendor.

## 3. Quality and fit
For each shortlisted option, check against the must-haves in its docs and API reference, not its marketing page:
- Does it do every must-have? Which ones need a workaround?
- Reliability: status page history, outage reports, how long it's existed, funding or ownership.
- Product quality: API design and limits, latency, webhooks, sandbox, how good the docs are, integrations with what we already use (Kanha's stack, Supabase, Stripe, Vercel, the OTAs).
- Support and terms: response times, contract length, lock-in, data ownership, compliance (PCI for card data, TCPA and A2P registration for calls and texts).
- Who like us uses it: small hotels, campgrounds, independent operators.
- When it's cheap to do, test the top one or two yourself: a free trial, a sandbox call, a quick prototype. Evidence beats claims.

## 4. Decide
- Score the shortlist on cost (at our expected volume and at 10×), fit, quality and switching cost. Weigh them by what matters for this decision and say how you weighed them.
- One recommendation with the reason in a sentence. A runner-up. What we'd pay a month and a year versus what we pay now, and the saving. What switching takes (steps, time, risk) if we already use something else.
- If what we use now is the right answer, say so with the numbers. That's a result too.

## 5. Deliver
- The full analysis as a Markdown file in Kai's task output folder: requirements, long list, shortlist, price table with sources and dates, the cost model's output, quality notes, recommendation, switching plan.
- hud_present the headline: the cost table at our volume, the pick, the saving.
- Update ~/.jarvis/business/vendors.md: for this need, what we use, its cost, the date checked, the alternatives looked at, and the pick.
- Go ahead with what doesn't need his yes: free tiers, trials, sandbox accounts, prototypes, a switching plan, a branch with the integration. Paying for something, signing a paid plan or cancelling one is moving money: call the tool and it waits for his yes. The outcome line says what it saves.
- Needs from Krishna: only the money step, said as a choice with the number ("Switch to X: saves $Y a month. Yes?").
