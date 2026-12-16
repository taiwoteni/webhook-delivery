# 0001. Record architecture decisions

- Status: accepted
- Date: 2026-12-15

## Context

Decisions made while building are easy to forget and hard to reconstruct from code. A reader should be able to see why the system looks the way it does, not only what it does.

## Options considered

1. No records: fastest, but the reasoning is lost.
2. Long design documents: thorough, but slow to write and rarely kept current.
3. Short decision records in the repo: one file per decision, about ten lines each.

## Decision

Use short decision records in `docs/decisions/`, numbered in order, following `0000-template.md`.

## Consequences

Each record takes a few minutes to write. A record is never edited after it is accepted; a later record supersedes it instead.
