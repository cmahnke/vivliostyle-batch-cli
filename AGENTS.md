# Working agreements

## Commits, tags, pushes

- **Never commit without a commit message explicitly provided by the user — composing commit messages autonomously is forbidden.** Use the message verbatim, unchanged.
- **Never push or tag without separate explicit permission**, even when the commit itself was approved.
- Stage only the files that belong to the change; never commit secrets.

## Before a release (tag)

1. Run the complete local chain and make every step pass:
   - `npm run lint`
   - `npm run format`
   - `npm run test`
   - `npm run build`
2. Map every workflow the tag push will trigger and know what each one does:
   - `.github/workflows/npm.yml` — test → publish (npm + GitHub Packages) on bare-version tags
   - `.github/workflows/lint.yml` — lint, tests, fixture renders, example site deploy on main pushes
   - `.github/workflows/qa.yml` — TODO-to-issue
3. Never tag before every step is green. A tag push publishes the package; a failed publish cannot be retried under the same version.

## Testing conventions

- New features ship with tests. Unit-test pure helpers without Chrome (jsdom for DOM work); drive integration behavior through `execute()` with the renderer/server mocks; use real-HTTP tests for `src/server.ts` and real-Chrome e2e tests only for rendering behavior.
- After changes, run the full chain above — `lint` and `test` alone have missed formatting (`npm run format`) and build regressions before.
