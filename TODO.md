# TODO — Silla Prism v1

Handoff document: what is done, what was decided, what comes next.

## Status

- [x] **Milestone 1 — core** (2027-01-01): Prism wallboxes over the broker of the
      user, one device per cable, freshness, index guard, pause always available,
      mode and current behind an option, docs en/fr, cover. Tested on fake brokers
      and the SDK's fake Gladys (virtual clock, plus real-clock and real-socket
      tests) only.
- [ ] **Milestone 2 — real wallbox**: see "To check".
- [ ] **Milestone 3 — more**: `set_current_limit` (load balancing), night schedule,
      authorization, only if a user asks.

## Decisions

- **Version 0.1.0** set by hand (package.json, lock, manifest, docker_image).
- **Sources**: `pysillaprism` 0.2.1 (MIT, last version on PyPI) and the Home
  Assistant core (Apache-2.0). The official MQTT manual (rel. 4.0) was not found.
  The two HACS modules are GPL and were not read. Conditions of sale of Silla
  (online, English) fetched again on 2027-01-01: no indemnity term found by a word
  search; read in full in the checks of the lot.
- **Identity**: SHA-256 of the base topic (12 hex), not salted: the same device
  comes back after /data is lost. `hello` carries the serial number but is not
  retained: not subscribed to, so neither serial number nor firmware is shown.
- **Freshness**: a Prism publishes on change only, retained. Never sending a
  retained value (as gladys-ovms) would leave an idle wallbox empty for hours, so
  a live status value releases the values held: a wallbox that publishes every
  change has nothing newer. Assumption: after a loss of its own connection the
  Prism publishes what changed meanwhile (not documented, to check).
- **Silence**: 10 min with a vehicle (`session_time` comes about once a minute),
  1 h without: our choice, no keep-alive nor Last Will is documented.
- **Commands refused until a live value** (not the pause): a mode may start a
  charge, and nothing proves that the wallbox is there.
- **Pause = `set_mode` 3**, the only documented stop. It stays until another mode is
  chosen: said in the docs. Confirmed by a live `mode` 3, by
  `commandresult/set_mode/success` with 3 already shown, or by 3 still shown after
  3.2 s. Tries at 0, 5, 15, 30 s. Ended by another mode chosen more than 2 s after
  the last try, or by the vehicle leaving. Kept 10 min in /data when it never left
  (wall time of the press, no topic); once sent, never again after a restart, nor
  after a broken connection older than 1 min.
- **If /data cannot be saved** after a kept pause was published, a restart within the
  10 min may publish it once more: accepted (it only pauses).
- **QoS 0 + PINGREQ**: mqtt.js publishes QoS 1 again by itself after a reconnection.
  The ping written after the command tells whether the broker is still there;
  without any answer, the connection is reset (RST) so that the kernel never
  delivers a start minutes later. MQTT 5: expiry of 5 s on mode and current.
- **`commandresult`** names neither the cable nor the sender: an answer to another
  client at the same moment may be taken for ours. It never confirms alone.
- **Optional features** (`set-mode`, `set-current`) exist only with the option: read
  only by default, literally. Turned off again, a created device keeps them, every
  command being refused.
- **Current**: 6 to 32 A (Home Assistant core), limited to 16 A by default by the
  configuration; out of range is refused, not clamped.
- **0 W of the grid, the sun or the house** is not a measurement until another value
  was seen (or the feature exists in Gladys).
- **State 4 (paused)** -> PAUSED_BY_CHARGER; the protocol does not say who paused.
- **Session energy**: `last-charge-energy-added`, never an index. Total: index behind
  the guard of gladys-p1-monitor, 25 kW per cable.
- **A broken JSON in /data** counts as empty (new salt, guard restarted from the last
  value of Gladys); a read error does not.
- **Logo**: official, unmodified, from silla.industries; no public rule against it
  was found; trademark mention everywhere.
- **Manifest**: no `countries` (sold in several), no `keywords`.
- **Sandbox** (2027-01-01): `gi install`, RUNNING, no broker configured there.
- **Mutants**: 69, all killed.
- **Workflows** of the template left as they are. `ws` 8.23.4 in the lock.

## To check (milestone 2, on a real wallbox)

- [ ] Does it answer `commandresult` on every firmware, and how fast does `mode` follow?
- [ ] What it publishes again after its own reconnection to the broker.
- [ ] How often an idle wallbox publishes; `session_time` while paused.
- [ ] Is `user_amp` ever outside 6 to 32, or above the limit of the installer?
- [ ] Topics of the second cable of a Prism DUO.
- [ ] Error codes other than 0.
