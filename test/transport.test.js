// -----------------------------------------------------------------------------
// The REAL transport (src/mqtt.js: guarded socket, mqtt.js client, MQTT 5
// then 3.1.1) against a real MQTT broker on 127.0.0.1 (test/helpers/broker.js),
// on the real clock, short reconnection period. Every wait is bounded; the
// app, the broker and the servers are closed in t.after.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import { createFakeGladys } from '@gladysassistant/integration-sdk/testing';
import { PrismApp } from '../src/app.js';
import { registerHandlers } from '../src/handlers.js';
import { MAX_PACKET, connectBroker, guardedStream } from '../src/mqtt.js';
import { broker } from './helpers/broker.js';
import { F, SELECTOR, createdDevice, memoryLogger, saltedStore } from './helpers/app.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition, what, ms = 5000) {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    if (condition()) return;
    await sleep(10);
  }
  throw new Error(`never: ${what}`);
}

/** Closes a server and what is still connected to it: a failed test never hangs. */
function closing(server) {
  const sockets = new Set();
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });
  return () => {
    for (const sock of sockets) sock.destroy();
    return new Promise((resolve) => server.close(resolve));
  };
}

async function launch(t, { port, config = {}, devices = [] } = {}) {
  const logger = memoryLogger();
  const gladys = createFakeGladys({
    selector: SELECTOR,
    config: { broker_url: `127.0.0.1:${port}`, ...config },
    devices,
    logger,
  });
  const store = saltedStore();
  const app = new PrismApp({
    gladys,
    logger,
    store,
    connect: (c, o) => connectBroker(c, { ...o, reconnectPeriod: 200, connectTimeout: 2000 }),
  });
  t.after(() => app.stop());
  registerHandlers(gladys, app, logger);
  await gladys.connect();
  const status = () => gladys.fake.connectionStatus?.message?.en ?? '';
  return { gladys, app, store, logger, status };
}

async function started(t, options) {
  const b = broker(options);
  await b.listen();
  t.after(() => b.close());
  return b;
}

test('transport: MQTT 5 asks for 64 KB at most; a packet announced at 100 MB is cut at once', async (t) => {
  const b = await started(t);
  const device = createdDevice();
  const a = await launch(t, { port: b.port, devices: [device] });
  await waitFor(() => b.subs.length > 0, 'subscribed');
  assert.equal(b.connectLog[0].version, 5);
  assert.equal(b.connectLog[0].maxPacket, MAX_PACKET);
  const [c] = b.conns;
  const first = b.subs.length;
  const name = Buffer.from('prism/1/volt');
  const length = [];
  for (let x = 100 * 1024 * 1024; x > 0; x = Math.floor(x / 128)) {
    length.push((x % 128) | (x >= 128 ? 128 : 0));
  }
  const t0 = performance.now();
  let closedAfter;
  c.sock.on('close', () => {
    closedAfter = performance.now() - t0;
  });
  c.sock.write(Buffer.concat([Buffer.from([0x30, ...length, 0, name.length]), name]));
  for (let i = 0; i < 50 && closedAfter === undefined; i += 1) {
    c.sock.write(Buffer.alloc(64 * 1024, 0x35));
    await sleep(5);
  }
  await waitFor(() => closedAfter !== undefined, 'the connection cut');
  assert.ok(closedAfter < 1000, `cut after ${Math.round(closedAfter)} ms`);
  // Reconnected, then a normal value is read.
  await waitFor(
    () => b.connects >= 2 && b.conns.size === 1 && b.subs.length > first,
    'reconnected',
  );
  b.publish('prism/1/volt', '61');
  await waitFor(() => a.gladys.fake.lastState(F('voltage')) === 61, 'the value read');
  assert.deepEqual(b.received, [], 'nothing published by itself');
});

test('transport: no Last Will is left on the broker, which would publish it', async (t) => {
  for (const mode of ['ok', 'v3only']) {
    const b = await started(t, { mode });
    await launch(t, { port: b.port });
    await waitFor(() => b.connects >= 1 && (mode === 'v3only' || b.subs.length > 0), 'connected');
    if (mode === 'v3only') await waitFor(() => b.subs.length > 0, 'subscribed in 3.1.1');
    for (const connect of b.connectLog) {
      assert.equal(connect.will, undefined, `MQTT level ${connect.version}: no will`);
    }
    assert.deepEqual(b.received, [], 'nothing published');
  }
});

/** A Prism on the other side: it applies set_mode and publishes the new mode. */
function prismOn(b) {
  b.publish('prism/1/state', '3', { retain: true });
  b.publish('prism/1/mode', '2', { retain: true });
  b.onPublish = (topic, payload) => {
    if (topic === 'prism/1/command/set_mode') b.publish('prism/1/mode', payload, { retain: true });
  };
}

test('transport: the pause, then a mode with the option, seen applied on the broker', async (t) => {
  const b = await started(t);
  prismOn(b);
  const device = createdDevice();
  const a = await launch(t, {
    port: b.port,
    devices: [device],
    config: { allow_commands: true },
  });
  await waitFor(() => b.subs.length > 0, 'subscribed');
  const feature = (role) => ({ external_id: F(role) });
  await a.app.setValue(feature('pause-charging'), 1);
  assert.deepEqual(b.received, [
    { topic: 'prism/1/command/set_mode', payload: '3', retain: false },
  ]);
  await waitFor(() => a.gladys.fake.lastState(F('mode')) === 'pause', 'the mode in Gladys');
  await a.app.setValue(feature('set-mode'), 'normal');
  assert.equal(b.received.length, 2);
  await waitFor(() => a.gladys.fake.lastState(F('set-mode')) === 'normal', 'the new mode');
});

test('transport: a broker that stops answering: the connection is reset, the pause sent again', async (t) => {
  const b = await started(t);
  const a = await launch(t, { port: b.port, devices: [createdDevice()] });
  await waitFor(() => b.subs.length > 0, 'subscribed');
  const [first] = b.conns;
  let end;
  first.sock.pause();
  first.sock.on('error', (err) => {
    end = err.code;
  });
  const pausing = a.app.setValue({ external_id: F('pause-charging') }, 1);
  await waitFor(() => b.connects === 2 && b.received.length === 1, 'on a new connection', 2900);
  b.publish('prism/1/mode', '3');
  await pausing;
  first.sock.resume();
  await waitFor(() => end !== undefined || first.sock.destroyed, 'the old one is over');
  assert.equal(b.received.length, 1, 'the old connection delivered nothing');
});

for (const [name, options] of [
  ['MQTT 5 reason 135', { mode: 'refuse', refuseCode: 5 }],
  ['MQTT 5 reason 138 (banned)', { mode: 'refuse', refuseCode: 138 }],
  ['MQTT 3.1.1 return code 5', { mode: 'v3only', auth: { username: 'u', password: 'right' } }],
]) {
  test(`transport: ${name} stops the client, no new try`, async (t) => {
    const b = await started(t, options);
    const a = await launch(t, { port: b.port, config: { username: 'u', password: 'wrong' } });
    await waitFor(() => /refused/.test(a.status()), 'refused');
    const connects = b.connects;
    await sleep(800);
    assert.equal(b.connects, connects, 'no new try');
    assert.equal(a.store.data.refused.length, 2);
  });
}

test('transport: a CONNECT closed once, then accepted: no stop', async (t) => {
  const b = await started(t, { mode: 'closeAfterConnect', times: 1 });
  const a = await launch(t, { port: b.port, config: { username: 'u', password: 'p' } });
  await waitFor(() => b.subs.length > 0, 'subscribed after the second CONNECT');
  assert.equal(a.app.memory.pause.failures, 0);
  assert.doesNotMatch(a.status(), /refused/);
});

test('transport: a CONNECT with credentials closed twice: paused, not said refused', async (t) => {
  const b = await started(t, { mode: 'closeAfterConnect' });
  const a = await launch(t, { port: b.port, config: { username: 'u', password: 'p' } });
  await waitFor(() => /twice without answering/.test(a.status()), 'paused');
  const connects = b.connects;
  await sleep(800);
  assert.equal(b.connects, connects, 'no new try before the pause is over');
  assert.equal(a.store.data.refused, null);
  assert.equal(a.store.data.pause.failures, 1);
});

test('transport: "server unavailable" (136) is tried again, not a stop', async (t) => {
  const b = await started(t, { mode: 'refuse', refuseCode: 136, times: 2 });
  const a = await launch(t, { port: b.port });
  await waitFor(() => b.subs.length > 0, 'subscribed after the refusals');
  assert.equal(a.app.memory.pause.failures, 0);
});

test('transport: a 3.1.1 broker is used in 3.1.1, said in the status', async (t) => {
  const b = await started(t, { mode: 'v3only' });
  const a = await launch(t, { port: b.port });
  await waitFor(() => b.subs.length > 0, 'subscribed');
  assert.deepEqual(
    b.connectLog.map((l) => l.version),
    [5, 4],
  );
  b.publish('prism/1/volt', '50', { retain: true });
  await waitFor(() => /MQTT 3\.1\.1/.test(a.status()), 'status');
});

test('transport: TLS with a self-signed certificate: nothing leaves unless allowed', async (t) => {
  const key = readFileSync(new URL('./fixtures/device.key', import.meta.url));
  const cert = readFileSync(new URL('./fixtures/device.crt', import.meta.url));
  let bytes = 0;
  const server = tls.createServer({ key, cert }, (s) => {
    s.on('data', (d) => {
      bytes += d.length;
    });
    s.on('error', () => {});
  });
  server.on('tlsClientError', () => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(closing(server));
  const { port } = server.address();
  const config = { broker_url: `mqtts://127.0.0.1:${port}`, username: 'u', password: 'PW-1' };
  const a = await launch(t, { port, config });
  await waitFor(() => /unreachable/.test(a.status()), 'refused certificate');
  await sleep(500);
  assert.equal(bytes, 0, 'verified: the password never left');
  a.app.stop();
  const b = await launch(t, { port, config: { ...config, verify_certificate: false } });
  await waitFor(() => bytes > 0, 'not verified (the user chose it): the CONNECT leaves');
  b.app.stop();
});

/** A broker in TLS in front of `b`: what arrives, and how the connection ends. */
async function tlsFront(t, b) {
  const key = readFileSync(new URL('./fixtures/device.key', import.meta.url));
  const cert = readFileSync(new URL('./fixtures/device.crt', import.meta.url));
  const front = { ends: [] };
  const server = tls.createServer({ key, cert }, (s) => {
    const up = net.connect(b.port, '127.0.0.1');
    s.pipe(up).pipe(s);
    s.on('error', (err) => front.ends.push(err.code));
    s.on('end', () => front.ends.push('FIN'));
    up.on('error', () => {});
    s.on('close', () => up.destroy());
  });
  server.on('tlsClientError', () => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(closing(server));
  front.port = server.address().port;
  return front;
}

for (const secure of [false, true]) {
  const over = secure ? 'TLS' : 'TCP';
  test(`transport: a command the broker does not acknowledge is thrown away (${over})`, async (t) => {
    const b = await started(t);
    b.publish('prism/1/state', '2', { retain: true });
    const front = secure ? await tlsFront(t, b) : { ends: [], port: b.port };
    const a = await launch(t, {
      port: front.port,
      devices: [createdDevice()],
      config: {
        broker_url: `${secure ? 'mqtts' : 'mqtt'}://127.0.0.1:${front.port}`,
        verify_certificate: false,
        allow_commands: true,
      },
    });
    await waitFor(() => b.subs.length > 0, 'subscribed');
    b.publish('prism/1/mode', '3');
    await waitFor(() => a.app.shown('bb4c8eb92b6e', 'mode') === 3, 'the wallbox is there');
    const [first] = b.conns;
    if (!secure) {
      first.sock.on('error', (err) => front.ends.push(err.code));
      first.sock.on('end', () => front.ends.push('FIN'));
    }
    // The broker stops answering the pings just after the command.
    b.onPublish = () => {
      b.silent = true;
    };
    await assert.rejects(a.app.setValue({ external_id: F('set-mode') }, 'solar'), /without/);
    b.silent = false;
    await waitFor(() => front.ends.length > 0, 'the connection is over');
    assert.equal(front.ends[0], 'ECONNRESET', 'reset, not closed');
    await waitFor(() => b.connects === 2, 'connected again');
    await sleep(300);
    assert.equal(b.received.length, 1, 'once');
  });
}

test('transport: a stream closed by mqtt.js with such a command in it is reset too', async (t) => {
  const ends = [];
  const server = net.createServer((sock) => {
    sock.on('error', (err) => ends.push(err.code));
    sock.on('end', () => ends.push('FIN'));
    sock.resume();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(closing(server));
  for (const abortive of [true, false]) {
    let opened = false;
    const stream = guardedStream(
      { host: '127.0.0.1', port: server.address().port },
      { onOpen: () => (opened = true) },
    );
    stream.on('error', () => {});
    await waitFor(() => opened, 'open');
    stream.write('x');
    await sleep(50);
    stream.abortive = abortive;
    stream.destroy();
    await waitFor(() => ends.length > 0, 'over');
    assert.equal(ends.pop(), abortive ? 'ECONNRESET' : 'FIN');
  }
});

test('transport: a network that does not answer is told from a broker that is there', async (t) => {
  const server = net.createServer((sock) => sock.on('error', () => {}));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(closing(server));
  for (const host of ['127.0.0.1', 'localhost']) {
    const knocks = [];
    const stream = guardedStream(
      { host, port: server.address().port },
      { onKnock: (knocking) => knocks.push(knocking) },
    );
    stream.on('error', () => {});
    await waitFor(() => knocks.at(-1) === false, `open (${host})`);
    assert.equal(knocks[0], true);
    stream.destroy();
  }
});
