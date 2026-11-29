# Finance area redesign

**Status:** Design proposal (Nov 2026). No implementation in this document.

## Problem

Today Finance is a single row (`finance_plan`, id = 1) exposed as **GET/PUT `/v1/finance`**. The body mixes:

- **Plan data** the owner models by hand (job offer, paycheck routing, budget line items, equity grants, dashboard layout).
- **Facts that should mirror reality** (account balances, institutions, spending) embedded in `budget.accounts` and scalar balance fields—all stale.

Whole-record PUT is fragile (omitted sections reset to defaults), nothing supports incremental sync, and Monarch-sized datasets (transactions, merchants, history) cannot fit one JSON blob.

## Goals

| Goal | Approach |
|------|----------|
| Monarch is source of truth for operational data | Assistant (Monarch MCP) **pushes** into this API; no Monarch OAuth in the Worker |
| This API is the home for the app Money section and dashboard | Typed reads, stable shapes, local snapshots |
| Plan stays editable without touching synced rows | Separate **plan** resources from **synced** resources |
| Safe repeat sync | Idempotent upserts keyed by `source` + `source_id` |
| Privacy | **Never** on `SITE_TOKEN`; no anuragd.me contract paths |
| Evolve without breaking apps | Phased rollout; composite GET during transition |

## Non-goals (this redesign)

- Moving money, tax advice, or replacing Monarch’s write tools (categorize, rules) in the assistant—the API **stores** what Monarch reports unless the owner edits **plan** fields.
- Public website exposure of any finance endpoint.
- Storing full Monarch credential/session state in D1 (assistant holds MCP auth).

## Architecture

```text
Monarch MCP (assistant) ──Bearer API_TOKEN──> POST /v1/finance/sync/*
                                                      │
                                                      v
                                              D1 (plan + monarch_* tables)
                                                      │
                    GET /v1/finance/plan ────────────┤
                    GET /v1/finance/accounts ────────┤
                    GET /v1/finance/transactions ────┤──> Native app / dashboard
                    GET /v1/finance/summary ─────────┤
                    GET /v1/finance (legacy view) ───┘
```

**Write path:** Only the owner token (and app sessions derived from it) may sync or edit plan data. The finance assistant is a privileged client using the same token, not a separate integration OAuth flow (contrast: WHOOP webhooks + queue).

**Read path:** Apps paginate collections like visits and WHOOP. Heavy aggregates (`cash_flow`, `spending_by_category`) may be **precomputed snapshots** after each sync or on demand with short TTL in `derived_cache` (ADR 0002 pattern).

## Resource split

### A. Plan (hand-edited)

Stays under owner control; not overwritten by Monarch sync.

| Concern | Contents | Notes |
|---------|----------|--------|
| Offer | company, role, salary, bonuses, equity headline, pay frequency | Today `offer_json` |
| Paycheck model | 401k/HSA %, tax assumptions, growth assumptions | Today scalars on `budget` |
| Budget lines | `items[]` (pretax/tax/spending/saving) | Planning amounts, not Monarch budget |
| Paycheck routing | `money_routes[]` | Links plan account **slugs** to targets |
| Plan accounts | Slugs used only for the money map (checking, hysa, …) | **Not** Monarch accounts; optional `links_to` → synced account |
| Equity | `equity[]` grants | ISO/RSU modeling |
| Layout | `money_map_positions` | UI only |
| Notes | free text | |

**Endpoints (target):**

- `GET /v1/finance/plan` — full plan object (no synced balances).
- `PUT /v1/finance/plan` — replace entire plan (same semantics as today’s PUT, but scoped).
- `PATCH /v1/finance/plan` — partial updates per section (`offer`, `budget.items`, `equity`, …) using `patchAssignments` style updates later.

Plan account slugs are stable ids the UI already uses (`checking`, `hysa`). Synced Monarch accounts get their own ids and optional `plan_slug` mapping.

### B. Synced ledger (Monarch mirror)

All rows carry:

- `source` TEXT NOT NULL DEFAULT `'monarch'`
- `source_id` TEXT NOT NULL — Monarch’s stable id for that entity
- `synced_at` TEXT NOT NULL — last time this API accepted the row
- `raw_json` TEXT NULL — optional full payload for forward compatibility
- UNIQUE (`source`, `source_id`)

Upsert accepts a row when the incoming `updated_at` (from Monarch) is **≥** stored `upstream_updated_at` (WHOOP rule). Missing upstream timestamp: last-write-wins within the same sync run.

#### Core entities (phase 1–3)

| Entity | Monarch tools (reference) | Storage | Read | Sync write |
|--------|---------------------------|---------|------|------------|
| Accounts | GetAccounts | `finance_accounts` | `GET /v1/finance/accounts`, `GET .../{id}` | `POST .../accounts/batch` |
| Transactions | GetTransactions | `finance_transactions` (+ `finance_transaction_splits`) | `GET /v1/finance/transactions?from=&to=` paginated | `POST .../transactions/batch` |
| Categories | GetCategories | `finance_categories` | `GET /v1/finance/categories` | batch |
| Merchants | GetMerchants | `finance_merchants` | `GET /v1/finance/merchants` | batch |
| Tags | GetTags | `finance_tags` | `GET /v1/finance/tags` | batch |
| Rules | ListRules | `finance_rules` | `GET /v1/finance/rules` | batch |
| Recurring | GetRecurring | `finance_recurring` | `GET /v1/finance/recurring` | batch |
| Goals | GetGoals | `finance_goals` | `GET /v1/finance/goals` | batch |
| Goal allocations | AllocateToGoal, … | `finance_goal_allocations` | nested or list | batch |
| Budget amounts | GetBudget, SetBudgetAmount | `finance_budget_amounts` (month, category_id, amount) | `GET /v1/finance/budgets?month=YYYY-MM` | batch |
| Household | GetHouseholdMembers | `finance_household_members` | `GET /v1/finance/household` | batch |
| Investments | GetInvestments | `finance_holdings` | `GET /v1/finance/investments` | batch |
| Real estate | GetRealEstate | `finance_real_estate` | `GET /v1/finance/real-estate` | batch |
| Credit scores | GetCreditScoreHistory | `finance_credit_scores` | `GET /v1/finance/credit-scores` | batch |
| Debt paydown | GetDebtPaydownPlan, GetDebtPaydownBudget | `finance_debt_plans` | `GET /v1/finance/debt` | batch |
| Connection health | GetConnectionHealth | `finance_connection_health` | `GET /v1/finance/connections` | batch on sync |
| Transaction history | GetTransactionChangeHistory | `finance_transaction_events` | optional audit read | batch |

Foreign keys use **internal** integer ids; APIs expose `id` + `source_id` where useful. Category/merchant/tag ids in transactions reference internal ids resolved during upsert.

#### Snapshots and aggregates

| Concern | Storage | Endpoints |
|---------|---------|-----------|
| Account balance history | `finance_account_balances` (`account_id`, `as_of` date, balance) | `GET /v1/finance/accounts/{id}/balances` |
| Net worth history | `finance_net_worth_points` (`as_of`, total, breakdown_json) | `GET /v1/finance/net-worth?from=&to=` |
| Cash flow (period) | `finance_cash_flow_snapshots` or derived on read | `GET /v1/finance/cash-flow?from=&to=` |
| Spending by category | `finance_spending_snapshots` | `GET /v1/finance/spending?from=&to=&group_by=category` |

Snapshots are append-only per `(as_of, kind)`; sync posts a new point when Monarch reports a new day. Re-syncing the same day replaces that row (same `as_of` unique key).

### C. Sync control

Tables (WHOOP-inspired, simplified):

**`finance_sync_runs`**

- `id` (uuid text PK)
- `trigger` (`assistant`, `manual`, `scheduled`—future)
- `status` (`running`, `complete`, `error`)
- `started_at`, `finished_at`
- `counts_json` — per-entity received/upserted/skipped
- `error` — sanitized message

**`finance_sync_checkpoints`** (optional, for large transaction backfills)

- `entity` (`transactions`, …)
- `cursor` — Monarch pagination token or ISO watermark
- `run_id`

**Endpoints:**

- `POST /v1/finance/sync/begin` — returns `run_id` (assistant starts a run).
- `POST /v1/finance/sync/batch` — body: `{ run_id, entity, items: [...] }` (max N per request, e.g. 500 transactions).
- `POST /v1/finance/sync/complete` — marks run complete; may enqueue snapshot builds in `waitUntil`.
- `GET /v1/finance/sync/status` — last run, per-entity high-water `synced_at`, connection health summary.
- Extend `GET /v1/sync/status` with `id: "finance"` once wired.

Idempotency: Re-posting the same `source_id` with the same or older `updated_at` is a no-op (`skipped`). Splits and tags on transactions replace child rows in a transaction batch when the parent upserts.

## D1 sketch (additive migrations)

New migration family `00xx_finance_*` (additive only):

1. `finance_accounts` — type, name, institution, mask, currency, balance_current, balance_available, is_manual, debt_* fields, plan_slug nullable, …
2. `finance_categories` — tree via `parent_source_id`, name, group
3. `finance_merchants` — name, normalized name
4. `finance_tags` — name
5. `finance_transactions` — account_id, posted_at, amount, category_id, merchant_id, notes, is_pending, splits_json or child table
6. `finance_transaction_splits` — transaction_id, amount, category_id
7. `finance_recurring`, `finance_goals`, `finance_budget_amounts`, … as phases land
8. `finance_account_balances`, `finance_net_worth_points`
9. `finance_sync_runs`, `finance_sync_checkpoints`
10. **`finance_plan_v2`** (or evolve `finance_plan`) — columns only for plan JSON blobs; strip balance fields from persisted plan over time

Indexes: `(posted_at DESC, id)` on transactions; `(source, source_id)` unique everywhere; `(account_id, as_of)` on balance history.

## API conventions

- **App routes** use `appErrors` + `lib/http.ts` (`ok`, `list`, `fail`, structured errors)—migrate Finance off `site-http.ts` when implementing new handlers (today’s finance route is legacy site dialect but finance is **not** a site read).
- **Lists:** `{ items, next_cursor }` with `limit` + cursor (ADR 0005).
- **Batch bodies:** `{ items: [...] }` → `{ received, valid, upserted, skipped, errors? }` (visits batch pattern).
- **OpenAPI:** One **Finance** tag guide in `routes/finance-*.ts` (split files if needed); sub-routers may share the tag like Music/Spotify.

### Example values (fictional)

```json
{
  "source_id": "acct_7f3a9c",
  "name": "Everyday Checking",
  "institution": "Example Bank",
  "type": "checking",
  "balance_current": 4250.55,
  "currency": "USD",
  "updated_at": "2026-11-28T14:00:00Z"
}
```

```json
{
  "source_id": "txn_8821ab",
  "account_source_id": "acct_7f3a9c",
  "posted_at": "2026-11-27T08:15:00Z",
  "amount": -42.17,
  "merchant_name": "Corner Cafe",
  "category_source_id": "cat_dining",
  "updated_at": "2026-11-28T14:00:00Z"
}
```

## Privacy and auth

| Rule | Implementation |
|------|----------------|
| No public site | Do **not** add any `/v1/finance/*` path to `lib/site-reads.ts` or the website OpenAPI contract |
| SITE_TOKEN | Always **403** on finance paths (already true) |
| API_TOKEN | Full read/write on finance |
| App sessions | Same as other private app routes |
| Future scope | Optional `FINANCE_READ` / `FINANCE_WRITE` claims if multi-token auth appears; until then, document “finance requires owner token” in the tag guide |

Sensitive fields (account numbers) should store mask/last4 only unless Monarch provides full numbers—prefer not to persist PANs.

## Backward compatibility and migration

### Phase 0 (this repo today)

- `GET/PUT /v1/finance` on `finance_plan`.

### Transition

1. **Implement** plan at `/v1/finance/plan` with the same JSON shape as today’s GET minus deprecated balance fields (balances read from synced accounts).
2. **`GET /v1/finance`** (legacy): Builds the old composite for the app:
   - `offer`, `equity`, `notes` from plan.
   - `budget` plan fields from plan.
   - `budget.accounts[]`: merge plan slugs with synced accounts where `plan_slug` matches; inject `current_balance` from `finance_accounts.balance_current` when linked; otherwise plan values or 0.
   - Header `Deprecation: true` + `Link: </v1/finance/plan>; rel="successor-version"` (when clients support it).
3. **`PUT /v1/finance`**: Deprecated alias to `PUT /v1/finance/plan` for one release, then remove or hard-fail with 410 pointing to plan route.
4. **One-time script** (owner-run): Read existing `budget_json`, create `finance_accounts` rows only for entries the owner wants linked to Monarch (optional); strip stale balances from plan JSON in place.

No D1 drop of `finance_plan`; website freeze unaffected (finance was never site-visible).

### Native app / dashboard

- Short term: keep using `GET /v1/finance`.
- Medium term: Money map uses `GET /v1/finance/plan` + `GET /v1/finance/accounts`; transactions screen uses `GET /v1/finance/transactions`.
- Dashboard widgets: `GET /v1/finance/summary` (net worth latest, cash flow 30d, top categories, sync staleness).

## OpenAPI tag guide (draft)

Text to register on the **Finance** tag when implemented (style matches WHOOP / Visits):

```text
Money: your plan (offer, paycheck routing, budget lines, equity) and a mirror of Monarch \
(accounts, transactions, categories, and the rest). Monarch stays the source of truth for \
what you spent; this API is where the app and dashboard read it.

**Private.** Nothing here is on anuragd.me and the website token cannot read it. Use the \
owner API token (or a signed-in app session).

**Plan (you edit).** GET /v1/finance/plan and PUT or PATCH it. Paycheck routing and budget \
lines use plan account slugs (checking, hysa), not Monarch ids. Equity grants live here.

**Synced (assistant writes).** A finance assistant with Monarch MCP pushes data: \
POST /v1/finance/sync/begin, repeated POST .../sync/batch per entity, then .../sync/complete. \
Each item needs Monarch's stable id as source_id. Repeating a batch is safe. \
GET /v1/finance/sync/status and GET /v1/sync/status show freshness.

**Reading.** Page GET /v1/finance/transactions with from, to, limit and cursor. \
GET /v1/finance/accounts for balances. GET /v1/finance/summary for the dashboard. \
GET /v1/finance still returns the old combined shape during migration; prefer /plan and \
/accounts for new work.

**Avoid.** PUT /v1/finance (whole plan) once /v1/finance/plan exists. Don't invent \
source_ids. Don't put real account numbers in examples. This API does not move money.
```

## Phased build plan

Small, reviewable PRs; each keeps tests green.

| Phase | Scope | Outcome |
|-------|--------|---------|
| **1** | Migrations: accounts, categories, transactions (+ splits), sync_runs. Services: upsert by `source_id`. Routes: batch sync + GET lists + `GET/PUT /v1/finance/plan`. Legacy `GET /v1/finance` adapter. `GET /v1/finance/sync/status`. Tag guide update. Tests. | Assistant can sync accounts + recent transactions; app sees real balances on legacy GET |
| **2** | Merchants, tags, rules, recurring; transaction filters; `GET /v1/finance/summary`; add `finance` to `/v1/sync/status` | Dashboard-quality reads without full history |
| **3** | Goals, budgets, investments, real estate, credit, debt, household; balance + net worth snapshot tables | Parity with most Monarch read tools |
| **4** | Transaction change history; optional `derived_cache` for spending/cash-flow; deprecate `PUT /v1/finance` | Performance and audit |
| **5** | `PATCH /v1/finance/plan`; drop legacy composite GET when app ships | Clean API surface |

### Recommended phase 1 (detail)

1. Migration `00xx_finance_core.sql` with tables above (core four entity types + sync_runs).
2. `src/services/finance/` — `upsertAccount`, `upsertTransaction`, `upsertCategory`, batch in D1 transaction.
3. `src/routes/finance-plan.ts`, `finance-sync.ts`, `finance-accounts.ts`, `finance-transactions.ts`; mount under `/v1/finance` in `index.ts`.
4. Legacy adapter in `finance.ts` or `services/finance/legacy-plan-view.ts`.
5. OpenAPI schemas in `src/schemas/finance-*.ts`.
6. Route tests with `testD1`; contract test that no finance path appears in site-reads.
7. Doc: migration notes in PR description (no remote migration by agent).

**Phase 1 explicitly defers:** Monarch OAuth, cron sync inside Worker, goals/investments, PATCH plan, dropping PUT `/v1/finance`.

## Decisions log

| Decision | Rationale |
|----------|-----------|
| Push sync via API token, not Monarch webhooks | Monarch has no first-class webhook to this Worker; assistant already has MCP |
| `source` + `source_id` keys | Same idempotency model as visits and media_watches |
| Separate plan slugs vs Monarch account ids | Money map and routes must stay stable when institutions change |
| Snapshots for net worth / balance history | Matches Monarch history tools without recomputing from all txs on every GET |
| Keep `finance_plan` table | Additive migration; backward compatible row id = 1 |

## Open questions (for owner before phase 1)

1. Should plan `items[]` eventually link to Monarch `category_source_id` for variance charts (planned vs actual)?
2. Maximum transaction retention in D1 (full history vs rolling window + archive in R2_PRIVATE)?
3. Whether equity grants stay plan-only or also sync from an external cap table later.

---

*Examples in this document use fictional institutions and amounts. Do not copy real data into the public repo.*