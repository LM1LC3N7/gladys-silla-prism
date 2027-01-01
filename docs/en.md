# Silla Prism for Gladys

This integration follows your [Silla Prism](https://silla.industries) EV wallbox
in Gladys: charge state, power, energy, exchange with the grid, and a button to
pause the charge. It goes through **your own** MQTT broker and contacts only that
broker, never the servers of Silla.

**Never tested with a real wallbox**: only with a fake broker and a fake Gladys,
after the open source library `pysillaprism` and the Home Assistant documentation
(the official MQTT manual was not found). Watch the wallbox itself during your
first tries. Unofficial, not affiliated with Silla Industries.

## Before you start

1. **You need an MQTT broker** (Mosquitto for example) that both the wallbox and
   the machine of Gladys can reach. Protect it with a password: whoever can
   publish on it can command the wallbox.
2. **Enable MQTT on the Prism**, in the Silla app (MQTT settings of the device),
   with the address of that broker. Note the **base topic** (`prism` by default).
3. In Gladys, type the address of the broker and the base topic.

Quick check: `mosquitto_sub -h <broker> -t 'prism/1/state' -v` shows
`prism/1/state` and a digit from 1 to 4.

## Settings

| Setting                                 | Role                                                                                                                                                                         |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MQTT broker address                     | IP address or name (port 1883), or `mqtts://address:8883` in TLS.                                                                                                            |
| User name, Password                     | Those of the broker, if it asks for them. The password is kept by Gladys in its database, never shown again, sent only to your broker. A password without a user is refused. |
| Verify the TLS certificate              | On by default; turn off only for a self-signed certificate on your local network.                                                                                            |
| Base topic                              | Exactly the one of the Silla app. Several wallboxes: a different topic for each, separated by commas (5 at most). Neither `+` nor `#`.                                       |
| Allow the mode and the charging current | **Off by default.** See "Commands".                                                                                                                                          |
| Highest current Gladys may ask for      | 16 A by default, 6 to 32 A. Stay within what your electrical installation and the wallbox were set up for.                                                                   |
| Language of the feature names           | French or English.                                                                                                                                                           |

**Test the connection** connects to the broker with the saved settings, listens
for 10 s and says how many wallboxes were found.

## Adding the wallbox

It shows up in the Discovery tab a few seconds after the connection. A Prism DUO
gives two devices, one per cable; the shared measurements (grid, temperature) are
on the first one.

Gladys knows the wallbox by its **base topic**: another topic makes a new device,
and a replaced wallbox that keeps the same topic keeps the device.

## Features

| Feature                                   | Value                                                                                            |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Charge status                             | text: `idle` (no vehicle), `waiting` (connected, waiting), `charging`, `paused`, `unknown`       |
| Connector, Charging state                 | the same information in the format Gladys uses for chargers                                      |
| Vehicle connected                         | yes / no                                                                                         |
| Mode                                      | text: `solar`, `normal`, `pause`, `autolimit-pause` (suspended by the load balancing), `unknown` |
| Charging power, current, voltage          | W, A, V                                                                                          |
| Current offered to the vehicle            | A (the signal sent to the car)                                                                   |
| Maximum current set                       | A (the one of the + and − buttons of the wallbox)                                                |
| Energy and duration of the session        | kWh, min                                                                                         |
| Total energy                              | kWh, the lifetime counter of the wallbox, usable for consumption tracking                        |
| Error, Error code                         | yes / no, and `none` or the number. Silla only documents 0 (no error)                            |
| Wallbox temperature                       | °C                                                                                               |
| Grid, solar and house power               | W; grid positive when importing, negative when exporting. See below                              |
| Pause charging                            | button                                                                                           |
| Choose the mode, Maximum charging current | only with the option                                                                             |

Without a meter, a Prism publishes 0 W for the grid, the solar or the house: that
is not a measurement. Each of these features therefore shows up only after a first
value other than 0.

## Commands

### Pause charging

This button is **always available**, even without the option. It puts the wallbox
in its "pause" mode (as in the Silla app). **The wallbox then stays paused**, for
the next charges too, until you put the solar or normal mode back: in the app, on
the wallbox, or from Gladys with the option.

- The pause is confirmed when the wallbox announces its new mode. Without a
  confirmation it is sent again after 5, 15 and 30 s, then the status asks you to
  check the wallbox.
- It is no longer sent again if another mode is chosen after it (a mode announced
  less than 2 s after it was sent counts as an earlier one) or if the vehicle is
  unplugged.
- Broker unreachable: Gladys shows an error, the request is kept for 10 minutes,
  even if the integration restarts, and leaves as soon as the broker is back. It
  then applies to the charge running at that moment.
- It is refused in two cases: the broker settings are missing or not valid, or the
  base topic of the wallbox was removed from the configuration. If the broker
  refuses the password, it cannot leave either.

A pause is a remote command, not a safety device: in case of danger, cut the
power of the wallbox.

### Mode and current (option)

The solar or normal mode can **start a charge**, and the current can speed it up:
these commands are off by default. After turning the option on, update the device
in the Discovery tab.

- The mode is a list (solar, normal, pause), never a switch: a "turn everything
  off" or "on" does not reach it.
- The current is a whole number of amps, from 6 A to the limit you set; outside,
  nothing is sent. A decimal value is rounded down.
- The wallbox must have published something since the connection. Otherwise the
  command is refused: nothing proves that the wallbox is there.
- A command is sent only once. Without an answer of the wallbox within 3 s, the
  status says "sent, without confirmation": look at the mode shown before trying
  again.
- The Silla app and the wallbox stay in charge: Gladys does not correct a setting
  made elsewhere.

For a charge that follows your solar panels, use the solar mode of the wallbox
rather than a scene that keeps changing the current.

## Freshness of the values

A Prism only publishes a value when it **changes**, and the broker keeps the last
one without its date. The integration takes that into account:

- after a connection, the values kept by the broker are not sent to Gladys until
  the wallbox publishes something. At its first publication they are considered
  current and sent: a few seconds during a charge, sometimes longer at rest;
- with nothing received for 10 minutes with a vehicle connected, or 1 hour without
  one, the wallbox is shown "unreachable". An idle wallbox where nothing changes
  may be shown so wrongly: it is "local" again at its next publication;
- while the wallbox is unreachable, Gladys keeps the last values: their date tells
  their age;
- the measurements of a same feature leave at most every 10 s, the states within a
  second.

**Total energy**: a value that drops, or jumps by more than one cable can deliver
(25 kW), is held back and shown in the status, so that your consumption stays
right. After replacing the wallbox, press **Accept the held index** twice (at least
3 s apart). An accepted jump upwards is counted as consumption.

## Status

- "Connected: 1 wallbox(es) out of 1 publishing": all is well.
- "No wallbox has published anything recently": switched off, or nothing changed.
- "nothing from a Silla Prism": check MQTT in the Silla app and the base topic.
- "MQTT broker unreachable": tried again every 10 s, then every minute.
- "The MQTT broker refused the connection": stopped, these credentials are not
  sent again by themselves. Correct them, or press "Test the connection".
- "closed the connection twice without answering": tried again after 15 min, 1 h,
  6 h, then every 24 h. The test button tries at once.
- "/data could not be read": only the total energy waits.

The result of the last unconfirmed command stays in the status for an hour.

## Known limits

- Never tested with a real wallbox; the two cables of a Prism DUO even less.
- A **bridge between brokers** makes old values look recent: connect the
  integration to the broker the wallbox publishes on.
- Two wallboxes on the same base topic cannot be told apart.
- Not offered: the current limit for home-made load balancing, the night schedule,
  the charge authorization, the touches on the wallbox.
- After a restart, other credentials may be taken for the refused ones, once in
  65,536: the test button settles it.

Silla, Prism and the Silla Industries logo are trademarks of Silla Industries. This integration is unofficial and is not affiliated with, endorsed or sponsored by Silla Industries.
