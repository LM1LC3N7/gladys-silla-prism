// A fake mqtt.js client: what the app subscribed to and published, and the
// broker side (connect, deliver a message, refuse, fail). `dead`: the broker
// does not answer the pings any more. `deadAfterPublish`: it stops at the first
// message published.

import { EventEmitter } from 'node:events';

export class FakeMqttClient extends EventEmitter {
  constructor(config, options) {
    super();
    this.config = config;
    this.options = options;
    this.connected = false;
    this.subscriptions = [];
    this.published = [];
    this.ended = false;
    this.dead = false;
    this.deadAfterPublish = false;
    this.resets = 0;
    this.stream = {
      abortive: false,
      reset: () => {
        this.resets += 1;
      },
    };
  }

  subscribe(topics, options, callback) {
    this.subscriptions.push(...[].concat(topics));
    callback?.(null, []);
  }

  unsubscribe(topics, callback) {
    const gone = new Set([].concat(topics));
    this.subscriptions = this.subscriptions.filter((t) => !gone.has(t));
    this.unsubscribed = (this.unsubscribed ?? 0) + 1;
    callback?.(null);
  }

  publish(topic, payload, options) {
    this.published.push({ topic, payload: String(payload), options });
    this.dead ||= this.deadAfterPublish;
  }

  sendPing() {
    this.emit('packetsend', { cmd: 'pingreq' });
    if (!this.dead) {
      setImmediate(() => this.emit('packetreceive', { cmd: 'pingresp' }));
    }
  }

  end() {
    this.ended = true;
    this.connected = false;
  }

  // --- The broker side ---
  open() {
    this.connected = true;
    this.emit('packetreceive', { cmd: 'connack' });
    this.emit('connect');
  }

  close() {
    this.connected = false;
    this.emit('close');
  }

  refuse(code = 5) {
    const err = new Error('Connection refused: Not authorized');
    err.code = code;
    this.emit('error', err);
    this.emit('close');
  }

  deliver(topic, payload, { retain = false } = {}) {
    this.emit('packetreceive', { cmd: 'publish' });
    this.emit('message', topic, Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload)), {
      retain,
    });
  }
}

/** A connect function for the app, keeping every client it creates. */
export function fakeConnector() {
  const clients = [];
  return {
    clients,
    get last() {
      return clients.at(-1);
    },
    connect: (config, options) => {
      const client = new FakeMqttClient(config, options);
      clients.push(client);
      return client;
    },
  };
}
