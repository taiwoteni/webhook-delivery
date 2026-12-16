# Contributing

Thanks for taking the time. Issues and pull requests are welcome.

## Before you open a pull request

1. Open an issue first for anything larger than a small fix, so we can agree on the approach.
2. Install the hooks once: `pre-commit install`.
3. Run `make lint` and `make test`. Both must pass.
4. Keep the change focused, and add a line under `Unreleased` in `CHANGELOG.md`.
5. If the change involves a design decision, add a record in `docs/decisions/` using `0000-template.md`.

## Commit messages

Short imperative subject (under 72 characters), then a blank line and a body that explains why.

## Reporting a vulnerability

Please don't open a public issue. See [SECURITY.md](SECURITY.md).
