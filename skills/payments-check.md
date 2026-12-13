---
name: payments-check
description: Something's late or failed with money: dig into why and say exactly what to do.
when: "am I getting paid", "check my payments", "any failed payments", or on its schedule when the money check is red
schedule: daily 09:00
only_if: money.
say: payments check, check my payments
---
1. money_status. Each line marked late or bad is a thing to run down.
2. For each one find the cause with read-only access: which payout, which customer, which invoice, what the failure says, how many retries are left and when the next one is. `stripe` CLI commands that read are fine. Check Kanha's billing tables through the tools you have.
3. Failed payout: usually the bank account. Past-due subscription: card retries, and when access would be cut. Late client payment: when it was due and when it last arrived.

You can't move money and you don't try. Draft any chasing email for Krishna to send.

Report one line per problem: amount, who, why, next step. Lead with the biggest number.
