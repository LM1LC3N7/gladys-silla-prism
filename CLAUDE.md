# CLAUDE.md

Project rules for coding assistants (Claude Code reads this file) and for human
contributors.

## What this is

A Gladys Assistant **external integration** for the Silla Prism EV wallbox: a
Node.js service (Node 22+, ESM, no build step) that runs in its own sandboxed
Docker container, reads and commands the wallbox over the MQTT broker of the user
(`mqtt`), and talks to Gladys through
[`@gladysassistant/integration-sdk`](https://github.com/GladysAssistant/integration-sdk-js).
It started from the official JavaScript template.

## Commands

```bash
npm install
npm test                                  # node --test, the built-in runner (memcap on this VM)
node --test test/unit.test.js             # one file
node --test --test-name-pattern "pause"   # tests whose name matches
npm run lint                              # ESLint
npm run format:check                      # Prettier, as the CI runs it
npm run format                            # Prettier, fix in place
npx github:GladysAssistant/integration-store .   # store admission checks
```

The CI (`.github/workflows/ci.yml`) runs `format:check`, `lint` and `test` on
Node 22 and 24, and builds the Docker image: run the three commands before
pushing.

## Architecture

```
index.js                          SDK wiring only (src/handlers.js, handlers before connect())
src/handlers.js                   the SDK handlers -> PrismApp (also used by the tests)
src/app.js                        broker connection, freshness, Discovery, status, send() (the only writer)
src/commands.js                   pause, mode, current: confirmation, new tries, what cancels a pause
src/recall.js                     is a mode or a state kept by the broker newer than the one known?
src/prism.js                      topics, strict parser, buildDevice, statesOf (pure)
src/mqtt.js                       mqtt.js over a guarded socket (PacketGuard, reset), MQTT 5 maximumPacketSize
src/publisher.js                  states within 250/min, measurements 10 s apart (monotonic clock)
src/guard.js, src/meters.js       energy index guard, its session clock, the two-press acceptance
src/identity.js                   ids from the base topic, two-byte mark of refused credentials
src/store.js                      /data/prism-state.json (no secret)
src/config.js, src/constants.js   configuration (DEFAULT_CONFIG mirrors the manifest), keys, timings
src/i18n.js                       feature names, statuses, answers (en/fr)
scripts/mutants.mjs + .json       mutation check of the guards (not in the image, not in CI)
docs/en.md, docs/fr.md            user documentation, re-hosted by Gladys (mandatory)
test/                             node --test, SDK fake Gladys, fake broker, virtual clock
```

## Rules

- **External ids are forever.** Build them with
  `gladys.externalIds(type, platformId)`, `platformId` being the unique id the
  platform gives the device (serial, cloud id, MAC), never a label. Gladys keys
  devices, their history, scenes and dashboards on them: changing one creates a
  new device and orphans the old one. The same goes for every key users store:
  manifest `config_schema`, `actions`, widget and scene keys, feature keys.
- **The container rootfs is read-only.** Write only under `/data`, the one
  writable volume. Never log tokens, passwords or API keys.
- **Versions belong to the Release workflow** (Actions → Release). Never edit
  `version` in `package.json` or in the manifest, nor the `docker_image` tag,
  by hand — except on the README's hand-pushed tag path, which bumps all three
  together before tagging. `test/manifest.test.js` checks they agree.
- **Changelog.** Every user-visible change adds a line under `## [Unreleased]`
  in `CHANGELOG.md` (`### Added`, `Changed`, `Fixed`, `Removed`, `Security`).
  Never write a version heading: the Release workflow moves the section, and it
  becomes the notes of the GitHub Release.
- **Manifest.** Texts are multi-language objects `{ "en": ..., "fr": ... }`:
  `label`, `description` and `placeholder` alike, never a plain string. The
  catalog `description` holds 10 to 100 characters per language. A field the
  older cores do not know needs a higher `gladys_version` minimum
  (`categories`: 4.86.0; `widgets`, `scene_triggers`, `scene_actions`,
  `type: "provider"`: 5.1.0). `test/manifest.test.js` ties the manifest to the
  code (defaults, action, scene and widget handlers): change both sides
  together.
- **User-facing text** is bilingual (English and French): action messages,
  manifest texts, and `docs/en.md` / `docs/fr.md`, kept in sync.
- **The pause is never held back**: not by the option, /data, a value not read, Gladys
  nor another command; a silent wallbox gets the first two tries. Kept 10 minutes in
  memory (never in /data) until the wallbox confirms it, 4 tries at most. Never a
  `switch` or a writable binary.
- **No success without a word of the wallbox received after the command.** Anything
  else is an error for Gladys, said in the status; a pause also on its device.
- **Anything else is off by default** (`allow_commands`), bounded in
  `PrismApp.send`, published once after a ping of the broker, never kept nor repeated;
  the connection is reset if the broker does not acknowledge it. QoS 0 on purpose:
  mqtt.js publishes a QoS 1 message again after a reconnection.
- **Freshness.** A retained value has no known age: it is held until the wallbox
  publishes live, never confirms a command, and ends a pause only if `src/recall.js`
  proves that the broker lost nothing.
- **Privacy.** No base topic, user name, password nor text of the wallbox in a log
  or a status. `hello` (serial number) is not subscribed to.
- **/data.** An unreadable /data is never written over nor taken for empty.
- **Licences.** The two HACS modules for the Prism are GPL: never read them.
- **Style.** Prettier formats, ESLint catches mistakes. Comments explain why,
  in English. Tests never touch the network.
