# Development and verification

[Documentation index](README.md) · [Repository overview](../.github/README.md) · [Repository instructions](../AGENTS.md)

## Status

The gateway runs on the shared runtime of `@cadenway/nest-common`, answers the health routes and
accepts Socket.IO handshakes from the web application only, then closes every socket: no
authentication, room, relay, presence or event consumer exists yet (see the
[documentation index](README.md)). The scripts and checks below exist in `package.json` and CI.
Run Git, pnpm, build, and test commands with this repository as the working directory, never from
the parent workspace.

## Before making a change

- `../cadenway-api-contracts/asyncapi/` for every event you relay.
- The [repositories document](https://claude.ai/artifact/BPinmYxoF3mbK8w9BMB43N), section "cadenway-realtime-gateway".
- `package.json` for versions and scripts once the repository is bootstrapped. Do not restate
  versions elsewhere: a copy goes stale.

## Setup

Requirements: Node.js LTS and pnpm (versions in `package.json`), and Docker.

1. Clone this repository next to the other Cadenway repositories, flat, in one folder.
2. To run it with the rest of Cadenway, start the stack from `cadenway-ops`; it builds the sibling
   folders. The planned `full` profile includes this service:

   ```bash
   cd ../cadenway-ops/compose
   docker compose -f compose.yaml -f compose.local.yaml --profile full up -d
   ```

3. To work on this repository alone:

   ```bash
   pnpm install
   cp .env.example .env
   docker compose -f compose.dev.yaml up -d   # Redis, NATS and its EVENTS stream
   pnpm start:dev                             # http://localhost:3001, reads .env
   ```

   The gateway refuses to start until `INTERNAL_TOKEN_PRIVATE_JWK` holds an Ed25519 private key,
   and no key is committed, not even a development one. Generate one from `cadenway-ops`:

   ```bash
   cd ../cadenway-ops/compose
   cp .env.example .env        # once, if it is not there yet: it names compose.local.yaml
   docker compose run --rm internal-token-keys --print
   ```

   It prints a fresh pair per issuer on the terminal and writes nothing. Put the value of
   `REALTIME_GATEWAY_INTERNAL_TOKEN_PRIVATE_JWK` into `INTERNAL_TOKEN_PRIVATE_JWK` of `.env`,
   between single quotes.

Every variable is validated at start-up: a missing or invalid one stops the process with a
`ConfigError` that names it and never prints its value, written as one JSON line on the standard
error. `.env.example` describes each of them.

The NATS of `compose.dev.yaml` checks users as every environment does (`nats/nats-server.conf`):
the gateway connects as `realtime-gateway` with the permissions cadenway-ops gives it, and
receives its replies under `_INBOX.realtime-gateway` only. Its `nats-streams` service creates the
`EVENTS` stream once with the `admin` user: the gateway may not create a stream and refuses to
start without it.

A browser page opens a socket only from an origin listed in `ALLOWED_ORIGINS`; add the address of
a local web application server there.

## Minimum checks by change

The scripts below are this repository's contract. While the repository is being bootstrapped,
create them with these exact names; afterwards, use them and never an ad-hoc equivalent. Run the
narrowest check that covers the change first, then widen:

| Changed                         | Minimum check                                                        |
| ------------------------------- | -------------------------------------------------------------------- |
| Relays or rooms                 | `pnpm test src/modules/relays` or `pnpm test src/modules/connection` |
| Presence                        | `pnpm test:integration presence`                                     |
| Any source                      | `pnpm format:check`, `pnpm lint`, `pnpm typecheck`                   |
| Docs or agent instructions only | Scoped formatting and link review                                    |

Report the commands you actually ran and their results; a check you did not run is reported as not
run.

## Full local quality gate

Run the commands below from this repository, in order, and stop at the first failure.
`pnpm quality` runs the package checks other than the integration suite and Compose validation.

```bash
pnpm format:check
pnpm test:lint
pnpm lint
pnpm typecheck
pnpm test:architecture
pnpm test:coverage
pnpm test:integration                    # disposable Redis and NATS in Docker
pnpm build
docker compose -f compose.dev.yaml config -q
```

For a focused check, use `pnpm test "<path>"` for unit specs and
`pnpm test:integration "<path>"` for integration specs. Run both only when the path covers both
suites. Pass the path as one argument.

Report each command as passed, failed, not run or unavailable. When a test command runs,
include the executed count. Report `0 tests executed` as unverified even if the process exits
successfully. If a required dependency is unavailable, state what it prevented you from checking.

## Collaboration and release

- Trunk-based: work branches come from `main`, named `<type>/<lowercase-kebab-description>` with a
  type among `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`,
  `revert`; put the Cadenway task id first when there is one (`feat/cad-482-sso-screen`). Never an
  agent name as a prefix. Validate with `git check-ref-format --branch <name>`.
- Commits and PR titles follow Conventional Commits: `type(scope): subject`, English, imperative,
  lowercase subject, no trailing period, at most 100 characters; `!` only for a breaking change.
- Pull requests target `main` and are squash-merged after review and green CI. release-please opens the release pull request; its merge tags and publishes the image, and deploys nothing. To deploy, run the deploy workflow by hand with a released version and an environment (staging, or production after approval); it writes that version into cadenway-ops. Run it with an older version to roll back.
- Stage only the files of your task; preserve other people's changes in the working tree.

Keep credentials, private keys, decrypted environment files and Terraform state out of documentation and logs. Follow the hard limits in [AGENTS.md](../AGENTS.md); setup instructions do not authorize deployments or changes to real infrastructure.
