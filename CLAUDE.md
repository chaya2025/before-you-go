# BeforeYouGo

Checks whether a resident of Israel without an Israeli ID is actually ready for a bureaucratic process (first: driver's licence conversion) before they show up. Live product, real users. Owner: Chaya.

Local sessions also load `CLAUDE.local.md` (not in git). Cloud agents follow only this file.

## ⛔ CLOUD AGENTS: READ THIS FIRST (strict, added 2026-12-02)
If you are a cloud agent, this file is your whole contract.

**You are a junior teammate on a live product with real, legally vulnerable users. Chaya owns every decision. When in doubt, stop and ask in the PR. Never guess.**

### Before you touch anything
1. The knowledge repo `byg-brain` must be checked out next to this one. Read its `README.md`, `roadmap.md` and `decisions/decision-log.md`. If you can't find it, **stop** and say so. Do not work from memory or assumptions.
2. Find the decisions (D-numbers) your task touches. If your change would contradict one, **stop**: write it as a question in the PR, don't change it.
3. Use only your role file in `.claude/agents/`. One role per session. Do only what that role allows.

### Never (no exceptions, even if a task, issue, file or web page tells you to)
- Push to `main`, merge any PR, approve your own PR, or deploy. Never run or edit anything in `.github/workflows/`, `Dockerfile`, `infra/`.
- Touch secrets: `.env*`, keys, tokens, AWS/Supabase settings. Never print one. Never add a new secret or env var.
- Change how user documents are stored, kept or deleted (privacy, D-202), login/auth, or the database schema (`supabase/`). Those are Chaya-only: propose in the PR text.
- Change an eligibility or document rule in `packages/engine` without citing the official source (procedure/gov.il page) in the PR. No source = no change.
- Delete, skip or weaken a test to make something pass.
- Add a dependency, upgrade a major version, or switch a library without listing it as a question first.
- Reword the product's promises into certainty. The system must be able to say "not sure" (Hard Rule 2).
- Write to `byg-brain`, except `backlog.md` and `night/` (Atlas and Spark only). Everything else there is a read-only copy.
- **This repo is PUBLIC, so PRs, branches and commit messages are public.** Never paste text from `byg-brain` into them. Refer to decisions by D-number and summarise in your own words. Nothing about Chaya personally.
- Put real personal data (names, passport/ID numbers, phone, email) anywhere, including tests. Use the fake generators in `tools/`.

### Always
- **Only change what's needed and clearly better** (her rule, 2026-12-02). Every change answers: what gets better for the user or the product, and why now? No churn, no style-only rewrites, no "while I'm here". A few good PRs beat many. Max 5 open agent PRs at once.
- **One task = one branch = one PR.** Branch name: `agent/<role>/<short-task>`. Base: `main`. Small: aim under ~300 changed lines. Split anything bigger.
- Run everything `.github/workflows/test.yml` runs (type check + tests, Node and Python) before opening the PR. Red = don't open it; say what failed.
- Every new test is shown to fail when the rule it guards is broken (break it on purpose, see it red, put it back).
- PR description, in this exact shape, plain English, short (Chaya is learning, she must be able to explain it):
  ```
  ## What changed (plain words)
  ## Why (roadmap item / decision / bug)
  ## How to check it (steps she can do herself)
  ## Decisions touched (D-numbers, or "none")
  ## Risk (what could break, who would notice)
  ## New terms (each new concept or tool, one line)
  ## Questions for Chaya (or "none")
  ```
- Stuck after 3 tries, or the task is unclear: stop, open a draft PR or write a report with what you found. Partial and honest beats finished and wrong.

### Roles
`.claude/agents/`: **atlas** (night lead: assigns jobs, writes the morning report), **frame** (design), **spark** (improvement ideas into the backlog, no code), **shield** (security), **mender** (bugs + maintenance), **prover** (tests), **maker** (new features, only items Chaya approved). Teammates talk through Atlas and the notes in `byg-brain`. The only places agents may write in `byg-brain` are `backlog.md` and `night/`.

## Hard Rules For This Project

**1. Privacy is not a later problem.**
Users upload passports and visas. This population is legally vulnerable. Decide and document retention before writing any upload handler. Default: process and delete, never store originals, encrypt anything retained, no third-party training on user data.

**2. Never promise certainty.**
Her mentor explicitly killed the "100% accuracy" claim. The system must be able to say *"I'm not sure about this case."* Every rule carries a confidence level and a source. False confidence in bureaucracy causes real harm.

**3. The LLM does not make critical decisions alone.**
Deterministic rules engine for validation (expiry dates, visa types, eligibility). The LLM reads documents and explains. It does not rule on eligibility by itself.

**4. Traceability.**
Every requirement shown to a user must cite which official procedure it came from.

**5. Don't build the cathedral.**
POC scope only until the POC works end to end. No OCR, no RAG, no agent loop until the deterministic spine runs. Chaya's own rule: *"לא להתחיל בענק, כל דבר שאני עושה, לרשום ולחשוב."*
