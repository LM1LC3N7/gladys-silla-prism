# gladys-silla-prism

[Gladys Assistant](https://gladysassistant.com) external integration for the
**Silla Prism** EV wallbox, over the **MQTT broker of the user**: charge state,
mode, power, current, energy, temperature, grid power, a **pause button** (the
wallbox then stays paused until another mode is chosen), and,
with an option that is off by default, the mode and the maximum charging current.
**Never tested with a real wallbox. Unofficial, not affiliated with Silla
Industries.**

User documentation: [docs/en.md](docs/en.md) · [docs/fr.md](docs/fr.md).

## How it works

```
Gladys ⇄ SDK ⇄ src/handlers.js ⇄ src/app.js (PrismApp)
                                  ├─ src/mqtt.js       mqtt.js client over a guarded socket (packets bounded, reset)
                                  ├─ src/prism.js      topics, strict parser, devices, states (pure)
                                  ├─ src/commands.js   the pause (kept 10 min in memory, 4 tries), the mode, the current
                                  ├─ src/recall.js     is a value kept by the broker newer than the one known?
                                  ├─ src/meters.js     energy index behind src/guard.js, two-press acceptance
                                  ├─ src/identity.js   ids from the base topic, two-byte mark of refused credentials
                                  ├─ src/store.js      /data: mark, pause of the connection, meters (no secret)
                                  └─ src/publisher.js  states within 250/min, measurements 10 s apart
```

- **Reads** exact topics under `<base>/`, never `#`; not `hello` (serial number).
- **Writes** only `<base>/<port>/command/set_mode` (1, 2, 3) and
  `.../set_current_user` (6 to 32 A, bounded by the configuration), QoS 0, never
  retained, from a single place (`PrismApp.send`), which checks the option again.
- **Confirms** a command only by what the wallbox says after it. A mode or a current
  leaves only once the broker answered a ping, and a connection that holds one it did
  not acknowledge is reset.
- **Devices**: `ext:<selector>:prism:<12 hex of SHA-256 of the base topic>`, `-2`
  for the second cable of a DUO. Feature keys in `src/prism.js`, frozen.
- **Freshness**: a retained value has no known age; it is sent only once the
  wallbox published something live since the connection.

## Development

```bash
npm install
npm test                                        # node --test, no network but localhost
npm run lint && npm run format:check
npm run audit                                   # npm audit --omit=dev
node scripts/cover.mjs cover.png                # cover.png without the logo, plain Node
memcap node scripts/mutants.mjs                 # mutation check of the guards
npx github:GladysAssistant/integration-store .  # store admission checks
```

The broker of the tests is a fake mqtt.js client (`test/helpers/fakeMqtt.js`) or a
small local one (`test/helpers/broker.js`), Gladys is the SDK's fake, the clock is
virtual except in `test/realclock.test.js` and `test/transport.test.js`.

## Releasing

**Actions → Release → Run workflow** (patch / minor / major): bumps the
version in `package.json` and the manifest, rolls `CHANGELOG.md`, tags,
builds the multi-arch image to GHCR and publishes the GitHub Release.

## License

Apache-2.0 (`LICENSE`). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
(also shipped in the Docker image).

Silla, Prism and the Silla Industries logo are trademarks of Silla Industries. This integration is unofficial and is not affiliated with, endorsed or sponsored by Silla Industries.
