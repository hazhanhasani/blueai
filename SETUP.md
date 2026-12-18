# Blue AI
A Persian Telegram bot on Cloudflare Workers with FreeModel text-model routing. This public repo contains only source and tests. No Telegram messages, credentials or account identifiers are published by the bot.

## Public improvement workflow
The bot owner can request one of three presets: `/improve welcome`, `/improve help`, or `/improve style`. GitHub receives the preset value only. A trusted workflow validates a small, typed model proposal, generates one JS module, runs tests, then pushes a candidate branch. No merge, production deployment or arbitrary model-generated code execution is performed.

Set `FREEMODEL_API_KEY` through repository **Settings → Secrets and variables → Actions**. Do not put it in a file. The Cloudflare token for workflow dispatch is stored separately as a Worker secret, scoped to this repository.

Run `node --test test/stage.test.mjs test/worker.test.mjs` for offline checks.
