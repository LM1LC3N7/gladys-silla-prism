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
  chosen: said in the docs and in the manifest. Confirmed by a live `mode` 3 or by
  `commandresult/set_mode/success` (with 3 shown, or no mode known), received after it
  was sent. Silence is never a success, even with 3 already shown.
- **A pause in progress** is kept 10 min at most, **in memory only**. This is an exception
  to the rule of our modules (a stop kept in /data), confirmed after reviews r1 and r2:
  the press already gave an error to Gladys, the risk is a charge that goes on, and a
  replay after a restart would not know what was chosen meanwhile. Condition: the device
  never keeps an old `done` (see "Pause request").
- **4 tries at most per request**, whatever the wallbox and the broker publish. The first
  two leave anyway (press, 5 s later or the return of the broker); the last two wait until
  the wallbox was heard after the try before. So 0, 5, 15, 30 s with a wallbox that speaks;
  1 s then 6 s after the return of one that was away. Given up 15 s after the fourth. 3
  would be enough for the scenarios of the reviews (away 7 s or 75 s, broker dead or
  killed), but would leave a single message at the return of the wallbox, lost if it takes
  more than a second to subscribe: the fourth is that second chance.
- **Broker gone**: a connection every second (never with refused credentials), then a ping
  must be answered and the values kept are read, 1 s at most, before the pause leaves. An
  attempt gets 4 s while nothing answers at the network level; a broker that is there but
  slow (CONNACK, or first ping) gets 4, 8 then 10 s.
- **What cancels it**: solar or normal chosen in Gladys (even if that mode cannot leave),
  a mode that differs from those possible at the press, the vehicle leaving, a live
  `state` 3 after a live `state` 4 seen since the pause left. The same mode published again
  is not a choice. "Pause" known at the press is out of date: the first mode read then is
  the reference; "pause" kept by the broker after a try is the new reference. A mode read
  within 2 s of the last try is taken for an earlier one.
- **Values kept by the broker** (`src/recall.js`): Mosquitto killed comes back with values
  up to 30 min old. They cancel a pause only if the `wh_total` kept is above the last one
  known, or equal and that mode or state was not seen with it. Otherwise, or without the
  counter, the pause leaves. A live value needs no proof.
- **Order not decidable**: a mode changed on the wallbox before the press, while it or the
  broker was away, is taken for a later choice. Said in the docs.
- **"Pause request"** (text, `pause-request`): sent at the press (`waiting`), then at each
  change, outside the grouped sending; the result before the answer to Gladys, for 1 s at
  most (3.2 + 1 s, the core waits 5 s). The pause itself leaves first. In progress when the
  integration stopped: closed at the next start. A refused press says `expired`.
- **QoS 0 + PINGREQ**: mqtt.js publishes QoS 1 again by itself after a reconnection.
  Mode and current: a ping first (1 s), nothing published without its answer; a second
  ping after them; not answered when Gladys is, the connection is reset (RST, under TLS
  too). Only PINGRESP counts, a broker may send and no longer receive. Left out of reach:
  what the broker already has in its buffers (frozen just after the ping), and a message
  it still delivers to a wallbox whose Wi-Fi dropped: said in the docs. MQTT 5: expiry of
  5 s on mode and current, of the time left on a pause.
- **Mode and current** of a same scene: independent, both leave in order.
- **`commandresult`** names neither the cable nor the sender: an answer to another
  client at the same moment may be taken for ours. It never confirms a mode alone. An
  error while both cables of a DUO have a mode command in progress is given to neither.
  Its payload is not documented: one being erased by hand on the broker while a command
  is in progress would be taken for an answer.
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
- **Mutants**: 162, all killed. Left out as equivalent: `answer !== 'ok'` in `Commands.set` (the
  connection is already cut, or gone: `link.send` refuses too) and the order of the two ends in
  `stop()`.
- **Workflows** of the template left as they are. `ws` 8.23.4 in the lock.

## To check (milestone 2, on a real wallbox)

- [ ] Does it answer `commandresult` on every firmware, and how fast does `mode` follow?
      If not, a pause of a wallbox already paused is never confirmed.
- [ ] What it publishes again after its own reconnection to the broker.
- [ ] Does it always publish `mode` when it is changed on the wallbox? A live `state` 4 is
      not a confirmation of a pause. Without `mode` nor `state` 4, a charge started again
      there is paused again (4 tries at most in all). In solar mode, a `state` 4 for lack
      of sun then 3, while a pause is not taken, would end that pause.
- [ ] How long after its first publication does it subscribe to the commands? The pause
      leaves 1 s after, then 5 s later.
- [ ] Does it accept two commands a few milliseconds apart (mode and current)?
- [ ] How often an idle wallbox publishes; `session_time` while paused.
- [ ] Is `user_amp` ever outside 6 to 32, or above the limit of the installer?
- [ ] Topics of the second cable of a Prism DUO.
- [ ] Error codes other than 0.

## Next patch

Next patch (silla-prism-r3): an old done can come back when its sending failed, keep the last text only (m2); a second press with an invalid configuration shows expired while the first pause waits (m3); the five missing tests, cable 1 memory used for cable 2 first (m4). To check on a real station: does it publish state again when it reconnects? If not, a retained state 1 can still cancel a pause after a broker crash (m1)
