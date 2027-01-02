# Changelog

All notable changes to this integration are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
uses [semantic versioning](https://semver.org/).

Describe each change under `## [Unreleased]` as you make it. The Release
workflow moves that section under the version it ships, and the section becomes
the notes of the version's GitHub Release.

## [Unreleased]

## [0.1.1] - 2027-01-02

### Added

- Silla Prism wallboxes read over the MQTT broker of the user (never tested with
  a real wallbox): charge status, connector, charging state, vehicle connected,
  mode, power, current, voltage, current offered to the vehicle, energy and
  duration of the session, total energy, error, temperature, grid, solar and
  house power. One device per cable, up to 5 wallboxes.
- "Pause charging", without any option: an error for Gladys until the wallbox confirms
  it, sent again meanwhile (4 times in all), kept in memory for 10 minutes at most while
  the broker or the wallbox is away. "Pause request" says on the device where it stands,
  from the press on. The wallbox
  stays paused for the next charges too, until another mode is chosen.
- Mode (solar, normal) and maximum charging current, behind an option that is off
  by default, the current bounded by the configuration (6 to 32 A). Sent once, only to
  a broker that answers; without a confirmation of the wallbox, an error.
- Values kept by the broker are sent only once the wallbox has published
  something itself; a silent wallbox is shown unreachable.
- A total energy that drops or jumps is held back until it is accepted.

[Unreleased]: https://github.com/LM1LC3N7/gladys-silla-prism/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/LM1LC3N7/gladys-silla-prism/releases/tag/v0.1.1
