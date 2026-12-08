# Repository Guidelines

## Project Structure & Module Organization

- `src/`: HTTP service, source adapters, search workflow, SQLite/report output, and developer CLI.
- `tests/`: Offline tests for pagination, coverage, and persisted output.
- `data/`: Local service database; ignored by Git.
- `output/`: Local search exports and SQLite history; ignored by Git.

## Build, Test, and Development Commands

Use Node.js 22.18+ and `npm ci`. `npm start` runs the service; see `README.md` for the API and container deployment. Node runs the TypeScript directly; there is no build step. Run `npm run check` for TypeScript and formatting checks.

## Coding Style & Naming Conventions

Format TypeScript with `npx prettier --write src tests`. Keep source-specific HTTP and HTML parsing in the source adapter; keep search coverage decisions in the workflow.

## Testing Guidelines

Run `npm test` from the repository root. Add offline tests for changed behavior, including failure cases.

## Commit & Pull Request Guidelines

There is no Git history available from which to infer a commit convention. Write concise, imperative commit subjects that describe the change. Keep commits focused. Pull requests should explain the motivation and behavior change, link relevant issues when available, and describe the checks performed. Include screenshots for user-facing visual changes.

## Security & Configuration

Keep credentials, tokens, and personal data out of the repository. Document required configuration using an example file with placeholder values, and ignore local secret files and generated artifacts once the relevant tooling is added.

## Agent skills

### Issue tracker

Use GitHub Issues for specs and tickets. See `docs/agents/issue-tracker.md` before reading or publishing an issue.

### Triage labels

See `docs/agents/triage-labels.md` when assigning an issue's triage status.

### Domain docs

See `docs/agents/domain.md` before exploring domain concepts or architecture in this single-context project.
