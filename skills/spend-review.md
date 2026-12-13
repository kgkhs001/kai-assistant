---
name: spend-review
description: Weekly look at what Krishna's businesses pay for: keep the vendor list current from real receipts, and re-check two vendors a week against the market for something cheaper or better.
when: on its schedule, or "what are we paying for", "where can we save", "review our vendors", "are we overpaying", "check our subscriptions"
schedule: sat 15:00
tell: yes
say: spend review, review our vendors, check our subscriptions
---
Goal: no vendor stays just because it was the first one that worked. Krishna wants every recurring cost checked against the market, with the money in mind and the product quality too.

1. Keep ~/.jarvis/business/vendors.md current. Find what we actually pay from real records, not memory: receipts and invoices in his email (search both Gmail and Zoho for "receipt", "invoice", "your bill", "payment received", "subscription", "renewal" over the last 90 days), Stripe charges and payouts, GitHub billing, cloud and API dashboards (the browser with session "chrome"). For each vendor: what it's for, which company, the plan, the monthly cost (or per-unit cost and this month's usage), the renewal or contract date, and when it was last checked against alternatives. Add new ones, fix wrong numbers, mark cancelled ones.

2. Pick two vendors to review this week: anything never checked first, starting with the channel manager (Channex) and the voice stack (Retell, Twilio, Telnyx), then the biggest monthly costs, then the oldest "last checked" dates. Skip anything checked in the last 60 days unless its price or our volume changed a lot.

3. For each one, do the business-decision skill in full (skill_read business-decision): the whole market including building it ourselves on the layer underneath, real prices at our volume in a cost model run in code, quality and fit against the must-haves, and a pick.

4. Act on it:
   - The current vendor is still the best: say so with the numbers and update "last checked".
   - Something is clearly better: write the switching plan, do the free parts now (trial or sandbox account, a prototype, a branch with the integration), and put the money step (a paid signup, a plan change, a cancellation) to him with the saving attached.
   - A cheaper plan with the same vendor fits our real usage: say which one and what it saves.

5. Report: the total monthly spend across the businesses, what changed since last week, the two reviews in a line each with the saving found, and the one decision he has to make, if any. End with hud_present: the vendor table (vendor, for what, monthly cost, last checked, better option and saving) and this week's two reviews.
