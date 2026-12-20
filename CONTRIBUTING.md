# Contributing to traceroot CLI

Thanks for your interest in contributing!

## Development Requirements

- Node.js 20.19+ or 22.12+ (the test toolchain needs it; the published CLI runs on Node 20.3+ as declared in `package.json` engines — except `traceroot setup`, whose prompts need 20.12+ and say so when they do not have it)
- `npm`: Node.js package manager
- `git`

## Quick Start

```bash
git clone https://github.com/traceroot-ai/traceroot-cli.git
cd traceroot-cli
npm ci
npm run build
```

Run the CLI from your local build with `node ./bin/traceroot.mjs --help`, or `npm link` it onto your PATH as `traceroot`.

## Before You Start

- Check for an existing issue before starting larger work, or open one first so the change has clear scope.
- If you do not have push access, fork the repo first, create your branch from `main`, push to your fork, and open the PR back to `traceroot-ai/traceroot-cli`.
- If you have push access, still create a branch from `main` and open a PR instead of working directly on `main`.
- Keep each pull request focused on one problem and link the related issue when possible.

## Development Commands

| Command | Description |
|---------|-------------|
| `npm run build` | Compile TypeScript from `src/` to `dist/`. |
| `npm run typecheck` | Type-check the source and the tests without emitting output. |
| `npm run lint` | Lint the codebase with Biome. |
| `npm run format` | Format the codebase with Biome. Use `npm run format:check` to check without writing. |
| `npm test` | Run the test suite with Vitest. Use `npm run test:watch` for watch mode. |
| `npm run codegen` | Regenerate API types from `openapi.json`. Use `npm run codegen:check` to verify they are in sync. |
| `npm run skills:refresh -- <clone> [ref]` | Re-vendor `assets/skills/` from a local [`traceroot-skills`](https://github.com/traceroot-ai/traceroot-skills) clone and rewrite `assets/skills/source.json`. Needs no network. |
| `npm run skills:check` | Verify `assets/skills/` still matches `assets/skills/source.json`, file set and SHA-256 both. Runs on every pull request. |
| `npm run pack:check` | Pack the tarball and assert it carries `assets/skills/`. Runs in the publish workflow, because `.npmrc` stops `prepack` from vetting it. |

These commands mirror CI exactly. To run them automatically before each commit, install the hooks: `pipx install pre-commit && pre-commit install`.

> `src/api/generated/` is generated from `openapi.json` — never edit it by hand. Update `openapi.json` and run `npm run codegen`.

> `assets/skills/` is a vendored copy of the skill tree in [`traceroot-ai/traceroot-skills`](https://github.com/traceroot-ai/traceroot-skills) — never edit it by hand. A bundled skill's content and its `skills list` prose are both authored there; land the change in that repository, then re-vendor the copy with `npm run skills:refresh -- <clone>` and commit the result. `assets/skills/source.json` records the commit the copy came from and a SHA-256 for every file beside it.

CI checks the local skill hashes on every PR and in the merge queue. Changes to the bundled files or the vendoring inputs also trigger a comparison against the pinned upstream commit on PRs and pushes to main. Publishing always runs that comparison.

## Workflow

1. Create a branch from `main` using a short descriptive name (e.g. `feat/traces-export`, `fix/env-precedence`).
2. Make the smallest change that fully solves the issue.
3. Commit your changes and let the pre-commit hook run automatically.
4. Run the relevant checks and tests for your change before pushing:

   ```bash
   npm run codegen:check
   npm run typecheck
   npm run lint
   npm run format:check
   npm test
   ```

5. Open a pull request and link the issue when applicable.

## Commit Message Best Practices

We follow [Conventional Commits](https://www.conventionalcommits.org/):

- `feat: add traces export bundle`
- `fix: honor .env precedence in login`
- `docs: expand contributing guide`
- `ci: align local checks with GitHub Actions`

Guidelines:

- Start with a type such as `feat`, `fix`, `docs`, `refactor`, `test`, `ci`, `chore`, or `build`.
- Add a scope when it helps, for example `feat(traces): add export filters`.
- Use the imperative mood, for example `fix: avoid duplicate config writes`.
- Keep the summary short and specific.

## Pull Request Best Practices

- Keep the PR scoped to one logical change.
- Explain what changed, why it changed, and how it was validated.
- Add or update tests for behavior changes.
- Update documentation for setup, command, or UX changes.
- Write command results to stdout in both human and JSON modes. For example, `traceroot traces list > traces.txt` saves the table while the count stays on stderr. Send progress, warnings and errors to stderr, return a non-zero exit code on failure, and honor `NO_COLOR`.
- Reference the issue in the PR body when relevant, for example `Closes #11`.
- Make sure pre-commit and the relevant tests pass before requesting review.

## License

This project is licensed under [Apache 2.0](LICENSE).

When contributing to the traceroot codebase, you need to agree to the [Contributor License Agreement](https://cla-assistant.io/traceroot-ai/traceroot-cli). You only need to do this once.
