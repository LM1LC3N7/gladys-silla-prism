// -----------------------------------------------------------------------------
// The Prism protocol -> Gladys devices, features and states (pure).
//
// One device per charging cable: `ext:<selector>:prism:<id>` for the first
// one (with the values of the whole wallbox: temperature, grid), and
// `...:<id>-2` for the second cable of a Prism DUO. The feature keys (ROLE)
// are published forever: never rename them.
//
// No switch and no writable binary: a "turn everything off" (or on) must never
// reach the charge. The pause is a button, the mode a list, the current a
// number; the last two exist only with the option of the configuration.
// -----------------------------------------------------------------------------

import {
  DEVICE_FEATURE_CATEGORIES as C,
  DEVICE_FEATURE_TYPES as T,
  DEVICE_FEATURE_UNITS as U,
} from '@gladysassistant/integration-sdk';
import {
  COMMAND,
  CURRENT,
  DEFAULT_BASE_TOPIC,
  DEVICE_TYPE,
  MODE_TEXT,
  PORTS,
  SETTABLE_MODES,
  STATE,
} from './constants.js';
import { parsePortId, portId } from './identity.js';
import { DEVICE_NAMES, FEATURE_NAMES, MODE_LABELS } from './i18n.js';

/** Feature keys: the last part of the external ids (frozen). */
export const ROLE = {
  STATUS: 'status',
  CONNECTOR: 'connector-status',
  CHARGING_STATE: 'charging-state',
  PLUGGED: 'plugged',
  MODE: 'mode',
  POWER: 'power',
  CURRENT: 'current',
  VOLTAGE: 'voltage',
  PILOT: 'pilot-current',
  USER_CURRENT: 'max-current',
  SESSION_ENERGY: 'session-energy',
  SESSION_DURATION: 'session-duration',
  INDEX: 'energy-index',
  ERROR: 'error',
  ERROR_CODE: 'error-code',
  TEMPERATURE: 'temperature',
  GRID_POWER: 'grid-power',
  SOLAR_POWER: 'solar-power',
  HOUSE_POWER: 'house-power',
  PAUSE: 'pause-charging',
  PAUSE_REQUEST: 'pause-request',
  SET_MODE: 'set-mode',
  SET_CURRENT: 'set-current',
};
const R = ROLE;

/** CHARGING_STATION_CONNECTOR_STATUS / CHARGING_STATE of the Gladys core. */
const CONNECTOR = { AVAILABLE: 0, OCCUPIED: 1 };
const CHARGING = { CHARGING: 0, EV_CONNECTED: 1, PAUSED_BY_CHARGER: 3, IDLE: 4 };

// --- Topics --------------------------------------------------------------------

/**
 * The topics read, relative to the base topic: [field, smallest, largest
 * value, whole number]. A value outside is not a measurement (ignored).
 */
const PORT_TOPICS = {
  state: ['state', 0, 999, true],
  mode: ['mode', 0, 999, true],
  volt: ['voltage', 0, 500],
  w: ['power', 0, 50_000],
  amp: ['current', 0, 80_000],
  pilot: ['pilot', 0, 80],
  user_amp: ['userCurrent', 0, 80, true],
  session_time: ['sessionTime', 0, 100_000_000],
  wh: ['sessionEnergy', 0, 1_000_000],
  wh_total: ['totalEnergy', 0, 2_000_000_000],
  error: ['error', 0, 999_999, true],
};
const BOX_TOPICS = {
  '0/info/temperature/core': ['temperature', -50, 150],
  'energy_data/power_grid': ['gridPower', -1_000_000, 1_000_000],
  'energy_data/power_solar': ['solarPower', -1_000_000, 1_000_000],
  'energy_data/power_house': ['housePower', -1_000_000, 1_000_000],
};
const RESULTS = ['success', 'error'];

/**
 * Every topic read for a base topic -> what it holds. Exact topics only,
 * never `#`: neither the commands of others, the touches and knocks, nor the
 * serial number (`hello`) are asked for.
 */
export function topicsOf(base) {
  const topics = new Map();
  for (const port of PORTS) {
    for (const [name, spec] of Object.entries(PORT_TOPICS)) {
      topics.set(`${base}/${port}/${name}`, { base, port, spec });
    }
  }
  for (const [name, spec] of Object.entries(BOX_TOPICS)) {
    topics.set(`${base}/${name}`, { base, port: 1, spec });
  }
  for (const command of Object.values(COMMAND)) {
    for (const result of RESULTS) {
      topics.set(`${base}/commandresult/${command}/${result}`, {
        base,
        command,
        ok: result === 'success',
      });
    }
  }
  return topics;
}

export const commandTopic = (base, port, command) => `${base}/${port}/command/${command}`;

/** A strict number ("236.0", "-2"): never '' as 0, no exponent, no text. */
export function parseNumber(text, [, min, max, whole]) {
  const trimmed = text.trim();
  if (!/^[+-]?\d{1,12}(\.\d{1,9})?$/.test(trimmed)) {
    return undefined;
  }
  const value = Number(trimmed) + 0;
  if (value < min || value > max || (whole && !Number.isInteger(value))) {
    return undefined;
  }
  return value;
}

// --- Features ------------------------------------------------------------------

const sensor = (definition) => ({
  read_only: true,
  has_feedback: false,
  keep_history: true,
  ...definition,
});
const text = sensor({ category: C.TEXT, type: T.TEXT.TEXT, min: 0, max: 0 });
const ampere = sensor({
  category: C.ENERGY_SENSOR,
  type: T.ENERGY_SENSOR.CURRENT,
  unit: U.AMPERE,
  min: 0,
  max: 80,
});

const DEFINITIONS = {
  [R.STATUS]: text,
  [R.CONNECTOR]: sensor({
    category: C.CHARGING_STATION,
    type: T.CHARGING_STATION.CONNECTOR_STATUS,
    min: 0,
    max: 4,
  }),
  [R.CHARGING_STATE]: sensor({
    category: C.CHARGING_STATION,
    type: T.CHARGING_STATION.CHARGING_STATE,
    min: 0,
    max: 5,
  }),
  [R.PLUGGED]: sensor({
    category: C.ELECTRICAL_VEHICLE_CHARGE,
    type: T.ELECTRICAL_VEHICLE_CHARGE.PLUGGED,
    min: 0,
    max: 1,
  }),
  [R.MODE]: text,
  [R.POWER]: sensor({
    category: C.ENERGY_SENSOR,
    type: T.ENERGY_SENSOR.POWER,
    unit: U.WATT,
    min: 0,
    max: 50_000,
  }),
  [R.CURRENT]: ampere,
  [R.VOLTAGE]: sensor({
    category: C.ENERGY_SENSOR,
    type: T.ENERGY_SENSOR.VOLTAGE,
    unit: U.VOLT,
    min: 0,
    max: 500,
  }),
  [R.PILOT]: ampere,
  [R.USER_CURRENT]: ampere,
  [R.SESSION_ENERGY]: sensor({
    category: C.ELECTRICAL_VEHICLE_CHARGE,
    type: T.ELECTRICAL_VEHICLE_CHARGE.LAST_CHARGE_ENERGY_ADDED,
    unit: U.KILOWATT_HOUR,
    min: 0,
    max: 1000,
  }),
  [R.SESSION_DURATION]: sensor({
    category: C.DURATION,
    type: T.DURATION.INTEGER,
    unit: U.MINUTES,
    min: 0,
    max: 1_700_000,
  }),
  [R.INDEX]: sensor({
    category: C.ENERGY_SENSOR,
    type: T.ENERGY_SENSOR.INDEX,
    unit: U.KILOWATT_HOUR,
    min: 0,
    max: 2_000_000,
  }),
  [R.ERROR]: sensor({ category: C.UNKNOWN, type: T.SENSOR.BINARY, min: 0, max: 1 }),
  [R.ERROR_CODE]: text,
  [R.TEMPERATURE]: sensor({
    category: C.DEVICE_TEMPERATURE_SENSOR,
    type: T.SENSOR.DECIMAL,
    unit: U.CELSIUS,
    min: -50,
    max: 150,
  }),
  [R.GRID_POWER]: sensor({
    category: C.GRID_SENSOR,
    type: T.GRID_SENSOR.POWER,
    unit: U.WATT,
    min: -1_000_000,
    max: 1_000_000,
  }),
  [R.SOLAR_POWER]: sensor({
    category: C.ENERGY_PRODUCTION_SENSOR,
    type: T.ENERGY_PRODUCTION_SENSOR.POWER,
    unit: U.WATT,
    min: 0,
    max: 1_000_000,
  }),
  [R.HOUSE_POWER]: sensor({
    category: C.ENERGY_SENSOR,
    type: T.ENERGY_SENSOR.POWER,
    unit: U.WATT,
    min: 0,
    max: 1_000_000,
  }),
  [R.PAUSE]: {
    category: C.BUTTON,
    type: T.BUTTON.PUSH,
    min: 0,
    max: 1,
    read_only: false,
    has_feedback: false,
    keep_history: false,
  },
  [R.PAUSE_REQUEST]: text,
  [R.SET_MODE]: {
    category: C.TEXT,
    type: T.TEXT.SELECT,
    min: 0,
    max: 0,
    read_only: false,
    has_feedback: true,
    keep_history: false,
  },
  [R.SET_CURRENT]: {
    category: C.ELECTRICAL_VEHICLE_CHARGE,
    type: T.ELECTRICAL_VEHICLE_CHARGE.TARGET_CURRENT,
    unit: U.AMPERE,
    min: CURRENT.min,
    max: CURRENT.max,
    read_only: false,
    has_feedback: true,
    keep_history: true,
  },
};

export const ROLES = Object.keys(DEFINITIONS);

/** The features of the wallbox itself, on the device of its first cable. */
const BOX_ROLES = new Set([R.TEMPERATURE, R.GRID_POWER, R.SOLAR_POWER, R.HOUSE_POWER]);
/** Only with "Allow the mode and the current". */
export const OPTIONAL_COMMANDS = new Set([R.SET_MODE, R.SET_CURRENT]);
/**
 * A Prism without a meter publishes 0 W on these: not a measurement. They
 * exist (and a 0 counts) once another value was seen.
 */
export const METERED = {
  [R.GRID_POWER]: 'gridPower',
  [R.SOLAR_POWER]: 'solarPower',
  [R.HOUSE_POWER]: 'housePower',
};
/** Sent at most every TIMINGS.measurementInterval. */
export const MEASUREMENTS = new Set([
  R.POWER,
  R.CURRENT,
  R.VOLTAGE,
  R.PILOT,
  R.SESSION_ENERGY,
  R.SESSION_DURATION,
  R.INDEX,
  R.TEMPERATURE,
  R.GRID_POWER,
  R.SOLAR_POWER,
  R.HOUSE_POWER,
]);

/** { id, port, role } of one of our feature ids, or undefined. */
export function parseFeatureId(gladys, externalId) {
  const prefix = gladys.externalId(`${DEVICE_TYPE}:`);
  if (typeof externalId !== 'string' || !externalId.startsWith(prefix)) {
    return undefined;
  }
  const [platformId, role, ...rest] = externalId.slice(prefix.length).split(':');
  const parsed = parsePortId(platformId);
  return parsed && rest.length === 0 && ROLES.includes(role)
    ? { ...parsed, platformId, role }
    : undefined;
}

/**
 * The Gladys device of one cable. `metered`: the METERED roles proven;
 * `commands`: the option of the configuration.
 */
export function buildDevice(gladys, { id, base, port, metered, commands, maxCurrent, language }) {
  const ids = gladys.externalIds(DEVICE_TYPE, portId(id, port));
  const roles = ROLES.filter(
    (role) =>
      (port === 1 || !BOX_ROLES.has(role)) &&
      (!(role in METERED) || metered?.has(role)) &&
      (!OPTIONAL_COMMANDS.has(role) || commands),
  );
  return {
    name: DEVICE_NAMES[language](base === DEFAULT_BASE_TOPIC ? '' : base, port).slice(0, 100),
    external_id: ids.device,
    model: 'Silla Prism',
    should_poll: false,
    features: roles.map((role) => ({
      name: FEATURE_NAMES[language][role],
      external_id: ids.feature(role),
      ...DEFINITIONS[role],
      ...(role === R.SET_CURRENT ? { max: maxCurrent ?? CURRENT.max } : {}),
      ...(role === R.SET_MODE
        ? {
            supported_options: Object.keys(SETTABLE_MODES).map((value, i) => ({
              value,
              label: MODE_LABELS[language][value],
              sort_order: i,
            })),
          }
        : {}),
    })),
    params: [
      { name: 'protocol', value: 'MQTT' },
      { name: 'SILLA_PRISM_BASE_TOPIC', value: base },
    ],
  };
}

// --- States --------------------------------------------------------------------

const STATUS_OF = {
  [STATE.IDLE]: ['idle', CONNECTOR.AVAILABLE, CHARGING.IDLE, 0],
  [STATE.WAITING]: ['waiting', CONNECTOR.OCCUPIED, CHARGING.EV_CONNECTED, 1],
  [STATE.CHARGING]: ['charging', CONNECTOR.OCCUPIED, CHARGING.CHARGING, 1],
  [STATE.PAUSED]: ['paused', CONNECTOR.OCCUPIED, CHARGING.PAUSED_BY_CHARGER, 1],
};
const round = (value, digits) => Math.round(value * 10 ** digits) / 10 ** digits;

/**
 * One value read -> [role, { state } | { text }] pairs. The texts are stable
 * English keys in both languages (scenes keep working). A state or a mode the
 * protocol does not document is "unknown": never the previous one. The connector,
 * the charging state and the vehicle have no "unknown" in Gladys: they keep
 * their last value then (said in the docs).
 * The energy index goes through the guard of src/meters.js before it is sent.
 */
export function statesOf(field, value) {
  switch (field) {
    case 'state': {
      const known = STATUS_OF[value];
      return known
        ? [
            [R.STATUS, { text: known[0] }],
            [R.CONNECTOR, { state: known[1] }],
            [R.CHARGING_STATE, { state: known[2] }],
            [R.PLUGGED, { state: known[3] }],
          ]
        : [[R.STATUS, { text: 'unknown' }]];
    }
    case 'mode': {
      const name = MODE_TEXT[value] ?? 'unknown';
      const states = [[R.MODE, { text: name }]];
      if (Object.hasOwn(SETTABLE_MODES, name)) {
        states.push([R.SET_MODE, { text: name }]);
      }
      return states;
    }
    case 'userCurrent': {
      const states = [[R.USER_CURRENT, { state: value }]];
      if (value >= CURRENT.min && value <= CURRENT.max) {
        states.push([R.SET_CURRENT, { state: value }]);
      }
      return states;
    }
    case 'error':
      return [
        [R.ERROR, { state: value === 0 ? 0 : 1 }],
        [R.ERROR_CODE, { text: value === 0 ? 'none' : String(value) }],
      ];
    case 'voltage':
      return [[R.VOLTAGE, { state: value }]];
    case 'power':
      return [[R.POWER, { state: value }]];
    case 'current':
      // Published in milliamps.
      return [[R.CURRENT, { state: round(value / 1000, 2) }]];
    case 'pilot':
      return [[R.PILOT, { state: value }]];
    case 'sessionTime':
      return [[R.SESSION_DURATION, { state: Math.floor(value / 60) }]];
    case 'sessionEnergy':
      return [[R.SESSION_ENERGY, { state: round(value / 1000, 3) }]];
    case 'totalEnergy':
      return [[R.INDEX, { state: round(value / 1000, 3) }]];
    case 'temperature':
      return [[R.TEMPERATURE, { state: value }]];
    case 'gridPower':
      return [[R.GRID_POWER, { state: value }]];
    case 'solarPower':
      // An inverter draws a few watts at night: no production.
      return [[R.SOLAR_POWER, { state: Math.max(0, value) }]];
    case 'housePower':
      return value < 0 ? [] : [[R.HOUSE_POWER, { state: value }]];
    default:
      return [];
  }
}
