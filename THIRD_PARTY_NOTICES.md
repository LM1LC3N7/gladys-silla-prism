# Third-party notices

This integration is licensed under the Apache License 2.0 (see `LICENSE`).

## pysillaprism (facts and logic ported)

<https://github.com/ebaschiera/pysillaprism>, version 0.2.1. The topics, their
units, the values of the states and modes and the commands of `src/prism.js` and
`src/constants.js` come from it, rewritten in JavaScript. Its licence:

```
MIT License

Copyright (c) 2026 Ermanno Baschiera

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Home Assistant core, Silla Prism integration (facts)

<https://github.com/home-assistant/core/tree/dev/homeassistant/components/silla_prism>,
Apache License 2.0. Used for the limits of the charging current (6 to 32 A) and the
way a Prism publishes its values (on change, retained; session time about once a
minute). No code of it is included.

## Runtime dependencies (npm)

Installed by `npm ci` into the image, not modified, each under its own
licence file in `node_modules`:

- `@gladysassistant/integration-sdk` (Apache-2.0), the Gladys SDK;
- `mqtt` (mqtt.js, MIT, <https://github.com/mqttjs/MQTT.js>), the MQTT client,
  and its dependencies (MIT, ISC, BSD and Apache-2.0 licences, listed by
  `npm ls --omit=dev --all`).

## Gladys-testkit (tests only)

`test/helpers/clock.js` is a copy of `src/clock.mjs` of gladys-testkit
(Apache-2.0, the same author as this integration), and
`test/fixtures/device.crt` / `test/fixtures/device.key` (a self-signed test
certificate and its key) are copies of its `certs/`. None of them is part of the
image.

## Logo

`assets/logo.png`, also shown on `cover.png`, is the Silla Industries logo, taken
unmodified from the official site (<https://silla.industries>); it only identifies
the product. It is not part of the Docker image.

Silla, Prism and the Silla Industries logo are trademarks of Silla Industries. This integration is unofficial and is not affiliated with, endorsed or sponsored by Silla Industries.
