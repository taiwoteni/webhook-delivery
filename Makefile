# The same commands as every repo built from repo-starter.

-include .env
export

.PHONY: help up down dev test lint format smoke bench seed

help: ## List the commands
	@grep -E '^[a-z]+:.*## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*## "}; {printf "  make %-7s %s\n", $$1, $$2}'

up: ## Build the image and start app, Postgres, Redis and the demo, waiting until healthy
	docker compose up -d --build --wait

down: ## Stop the stack (data is kept; `docker compose down -v` drops it)
	docker compose down

dev: ## Run the app on this machine with reload (Node 26; reads .env)
	pnpm dev

test: ## Type check, then all tests against a real Postgres and Redis (Testcontainers), with coverage
	pnpm typecheck
	pnpm test:coverage

lint: ## ESLint and Prettier, plus the Definition of Done check
	pnpm lint
	./scripts/check-dod.sh

format: ## Apply Prettier and ESLint fixes
	pnpm format

smoke: ## Start the whole stack in Compose, check webhooks flow end to end, tear down
	./scripts/smoke.sh

bench: ## Run the isolation benchmark behind the README's number (about 3 minutes; needs Docker)
	pnpm bench

seed: ## Send a burst of 50 events through the API of the running stack
	./scripts/seed.sh
