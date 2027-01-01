// -----------------------------------------------------------------------------
// The app on the REAL clock (sped up 20 times): the periods it keeps are
// measured, not assumed. Wide margins (a timer is late under load, never
// early); everything is stopped in t.after, so a failure never leaves a timer.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TIMINGS } from '../src/constants.js';
import { F, command, published, says, setup, within } from './helpers/app.js';
import { measurePeriod, realClock, spyOn } from './helpers/clock.js';

test('real clock: the states leave every second, a measurement every 10 s', async (t) => {
  const clock = realClock({ speed: 20 });
  const { gladys, mqtt, app } = await setup({ clock, live: true });
  let feeder;
  t.after(() => {
    clearInterval(feeder);
    app.stop();
    clock.close();
  });
  const flushes = spyOn(app.publisher, 'doFlush', clock);
  // Dated at the start of its flush, as the publisher does: at 20 times the
  // speed, 5 ms of a busy machine between the two would count for 100 ms.
  const sends = [];
  const original = gladys.publishChangedStates.bind(gladys);
  gladys.publishChangedStates = (batch, options) => {
    if (batch.some((s) => s.device_feature_external_id === F('power'))) {
      sends.push(flushes.calls.at(-1).at);
    }
    return original(batch, options);
  };
  // A Prism while charging: another power every 0.4 s (simulated).
  let watts = 3000;
  feeder = setInterval(() => {
    watts = watts >= 7000 ? 3000 : watts + 1;
    mqtt.last.deliver('prism/1/w', String(watts));
  }, 20);
  const period = TIMINGS.flushInterval;
  await within(measurePeriod(flushes, { count: 4, min: period * 0.5, max: period * 4 }), 10_000);
  const deadline = performance.now() + 8000;
  while (sends.length < 4 && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(sends.length >= 4, `${sends.length} sends`);
  const gaps = sends.slice(1, 4).map((v, i) => v - sends[i]);
  for (const gap of gaps) {
    assert.ok(
      gap >= TIMINGS.measurementInterval * 0.95 && gap <= TIMINGS.measurementInterval * 1.5,
      `gaps ${gaps.map(Math.round).join(', ')} ms`,
    );
  }
});

test('real clock: an unconfirmed pause is published after 0, 5, 15 and 30 s, no more', async (t) => {
  const clock = realClock({ speed: 20 });
  const a = await setup({ clock, live: true });
  t.after(() => {
    a.app.stop();
    clock.close();
  });
  const sends = spyOn(a.app, 'send', clock);
  const t0 = clock.monotonic();
  const run = command(a, 'pause-charging', 1);
  // A wallbox that speaks, and does not pause (every 0.5 s, simulated).
  const speaking = setInterval(() => a.mqtt.last.deliver('prism/1/volt', '231.0'), 25);
  t.after(() => clearInterval(speaking));
  await within(run.promise);
  const answered = clock.monotonic() - t0;
  assert.ok(answered >= 3000 && answered < 4900, `answered in ${Math.round(answered)} ms`);
  await clock.sleep(75_000);
  const at = sends.calls.map((c) => c.at - t0);
  assert.equal(at.length, 4, at.map(Math.round).join(', '));
  for (const [i, due] of [0, 5000, 15_000, 30_000].entries()) {
    assert.ok(at[i] >= due * 0.98 && at[i] <= due * 1.2 + 1500, `${i}: ${Math.round(at[i])} ms`);
  }
  assert.equal(published(a).length, 4);
  await says(a, { '1/mode': '3' });
});
