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
   publish on it can command the wallbox. If your broker limits the rights of each
   user, the one of Gladys must be able to read `prism/#` and to write to
   `prism/+/command/#` (`prism`: your base topic). A forbidden write does not show:
   the command stays "without confirmation".
2. **Enable MQTT on the Prism**, in the Silla app (MQTT settings of the device),
   with the address of that broker. Note the **base topic** (`prism` by default).
3. In Gladys, type the address of the broker and the base topic.

Quick check: `mosquitto_sub -h <broker> -t 'prism/1/state' -v` shows
`prism/1/state` and a digit from 1 to 4.

## Settings

| Setting                                 | Role                                                                                                                                                                                             |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| MQTT broker address                     | IP address or name (port 1883), or `mqtts://address:8883` in TLS.                                                                                                                                |
| User name, Password                     | Those of the broker, if it asks for them. The password is kept by Gladys in its database, never shown again, sent only to your broker. A password without a user is refused.                     |
| Verify the TLS certificate              | On by default; turn off only for a self-signed certificate on your local network.                                                                                                                |
| Base topic                              | Exactly the one of the Silla app. Several wallboxes: a different topic for each, separated by commas (5 at most). Neither `+` nor `#`. `/prism`, `Prism` and `prism` are three different topics. |
| Allow the mode and the charging current | **Off by default.** See "Commands".                                                                                                                                                              |
| Highest current Gladys may ask for      | 16 A by default, 6 to 32 A. Stay within what your electrical installation and the wallbox were set up for.                                                                                       |
| Language of the feature names           | French or English.                                                                                                                                                                               |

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
| Pause request                             | text: where the last pause request stands, see "Commands"                                        |
| Pause charging                            | button                                                                                           |
| Choose the mode, Maximum charging current | only with the option                                                                             |

Without a meter, a Prism publishes 0 W for the grid, the solar or the house: that
is not a measurement. Each of these features therefore shows up only after a first
value other than 0.

If the wallbox announces a state Silla does not document, the charge status becomes
`unknown`; the connector, the charging state and the vehicle keep their last value.

## Commands

### Pause charging

This button does not need the option. It puts the wallbox in its "pause" mode (as in
the Silla app). **The wallbox then stays paused, for the next charges too**, until you
put the solar or normal mode back: in the app, on the wallbox, or from Gladys with the
option.

- **Confirmation.** The pause succeeds only when the wallbox says so after the
  request: its mode becomes "pause", or it answers the command. Otherwise, after about
  3 s, it is an error for Gladys, and the integration keeps trying.
- **Four tries at most** for one request, whatever the wallbox and the broker do. The
  first two leave anyway: at the press, then 5 s later. The last two wait until the
  wallbox has published something since the try before. In practice:
  - wallbox there, but no confirmation: sent again after 5, 15 and 30 s, then given up
    15 s later (a little later if it seldom publishes);
  - wallbox away from the broker (its Wi-Fi is down, for example): sent again about one
    second after its return (up to 5 s if a try had just left), then 5 s later.
- **Broker unreachable**: a connection is tried every second, and the pause leaves
  about one second after its return. A broker slow to answer gets 4, then 8, then 10 s
  per attempt. Once two tries were used, the pause also waits for the wallbox.
- The request is kept for **10 minutes at most, in memory**: it is lost if the
  integration restarts.
- It is cancelled if you then choose the solar or normal mode in Gladys, if the
  wallbox announces a change of mode (the same mode announced again does not count,
  nor a mode announced less than 2 s after the pause was sent), if the charge resumes
  after it was seen paused, or if the vehicle is unplugged.
- **When the broker comes back**, a mode or a departure it kept in memory also cancels
  the pause, unless it may have lost its latest values (broker killed, power cut). The
  integration checks that with the total energy counter; in doubt, the pause leaves.
- **Limit**: if the mode was changed on the wallbox just **before** the press, while the
  wallbox or the broker was away, that change is taken for a choice made after it, and
  the pause is cancelled. Check "Pause request" after a press during an outage.
- If the wallbox announces neither its mode, nor that it is paused then charging, a
  charge started again there may be paused again, within the four tries.
- It is refused in two cases: the broker settings are missing or not valid, or the
  base topic of the wallbox was removed from the configuration. If the broker refuses
  the password, it does not leave until you have corrected it.

**Where to see the result.** In the status of the integration, and on the device, in
"Pause request": `waiting` (from the press, not received by the broker yet), `sent`
(received by the broker, not confirmed), `done` (confirmed), `unconfirmed` (given up,
never confirmed), `expired` (given up or refused, without a proof that the broker got
it), `refused` (error of the wallbox), `cancelled`. The result is written there before
Gladys gets its answer, unless Gladys takes more than a second to save it: a scene can
read it right after the pause. Gladys itself says less:

- dashboard, Gladys 5.3.4 or later: a message that the command failed and that the
  device may be unreachable, the same for every cause, even if the pause will still be
  tried;
- dashboard, Gladys 5.1.0 to 5.3.3: no message;
- scene or voice assistant: no message. To be told, create a scene triggered by
  "Pause request".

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
- The wallbox must have published something since the connection, and within the last
  10 minutes with a vehicle connected, or 1 hour without one. Otherwise the command
  is refused: nothing proves that the wallbox is there. A wallbox idle for long, at
  night for example, may therefore refuse a mode until its next publication.
- The broker must answer first; if it does not within 1 s, nothing is sent.
- A command is sent only once. Without an answer of the wallbox within about 3 s, it
  is an error, "sent, without confirmation", even if the wallbox already showed that
  mode: look at it before trying again.
- A mode and a current asked for by the same group of actions of a scene both leave,
  in order. Two modes at once: the second is refused.
- Choosing the solar or normal mode cancels a pause that is waiting, even if that
  mode cannot leave.
- **What cannot be guaranteed**: when a command is not confirmed, the integration
  throws away what has not left its machine. It cannot take back what the broker has
  already received. A broker that froze just after the command, or a wallbox whose
  Wi-Fi has just dropped, may still apply it when it comes back. After a "without
  confirmation", check the wallbox, or ask for a pause.
- The Silla app and the wallbox stay in charge: Gladys does not correct a setting
  made elsewhere.

For a charge that follows your solar panels, use the solar mode of the wallbox
rather than a scene that keeps changing the current.

## Freshness of the values

A Prism only publishes a value when it **changes**, and the broker keeps the last
one without its date. The integration takes that into account:

- after a connection, the values kept by the broker are not sent to Gladys until
  the wallbox publishes something. 5 s after its first publication, those it did not
  replace are considered current and sent: a few seconds during a charge, sometimes
  longer at rest;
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
- "nothing from a Silla Prism": check MQTT in the Silla app, the base topic, and the
  access rights of the user on the broker.
- "it refuses to let this user read the base topic": correct its access rights on the
  broker. Mosquitto does not say so: it accepts the subscription and delivers nothing,
  the status is then "nothing from a Silla Prism".
- "MQTT broker unreachable": tried again every 10 s, then every minute; every second
  while a pause waits.
- "The MQTT broker refused the connection": stopped, these credentials are not
  sent again by themselves. Correct them, or press "Test the connection".
- "closed the connection twice without answering": tried again after 15 min, 1 h,
  6 h, then every 24 h. The test button tries at once.
- "/data could not be read": only the total energy waits.

The result of an unconfirmed command stays in the status for an hour, after the rest,
even without a broker. It starts with what it is about: "Pause:", "Mode:" or "Maximum
current:". With several wallboxes, "wallbox 2" is the second one in the
list of base topics.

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
