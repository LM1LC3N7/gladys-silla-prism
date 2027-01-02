// -----------------------------------------------------------------------------
// Runtime texts (English and French): feature names, the status of the
// integration, the answers of the buttons and of the commands. None of them
// ever carries the user name or the password of the broker, a base topic, nor
// a text received from the wallbox.
// -----------------------------------------------------------------------------

import { LIMITS } from './constants.js';

const PACKET_KB = Math.round(LIMITS.packetBytes / 1024);

const both = (en, fr) => ({ en, fr });

/** "45 s", "5 min", "2 h". */
export function age(ms) {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 90) {
    return `${seconds} s`;
  }
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
}

/** The name of a device: `base` is empty for the topic a Prism ships with. */
export const DEVICE_NAMES = {
  en: (base, port) =>
    `Silla Prism wallbox${base ? ` (${base})` : ''}${port === 1 ? '' : `, cable ${port}`}`,
  fr: (base, port) =>
    `Borne Silla Prism${base ? ` (${base})` : ''}${port === 1 ? '' : `, câble ${port}`}`,
};

/** The choices of the mode command. */
export const MODE_LABELS = {
  en: { solar: 'Solar', normal: 'Normal', pause: 'Pause' },
  fr: { solar: 'Solaire', normal: 'Normal', pause: 'Pause' },
};

/** Feature names, by language (the keys of src/prism.js ROLE). */
export const FEATURE_NAMES = {
  en: {
    status: 'Charge status',
    'connector-status': 'Connector',
    'charging-state': 'Charging state',
    plugged: 'Vehicle connected',
    mode: 'Mode',
    power: 'Charging power',
    current: 'Charging current',
    voltage: 'Voltage',
    'pilot-current': 'Current offered to the vehicle',
    'max-current': 'Maximum current set',
    'session-energy': 'Energy of the session',
    'session-duration': 'Duration of the session',
    'energy-index': 'Total energy',
    error: 'Error',
    'error-code': 'Error code',
    temperature: 'Wallbox temperature',
    'grid-power': 'Grid power (import positive)',
    'solar-power': 'Solar power',
    'house-power': 'House power',
    'pause-charging': 'Pause charging',
    'pause-request': 'Pause request',
    'set-mode': 'Choose the mode',
    'set-current': 'Maximum charging current',
  },
  fr: {
    status: 'État de la charge',
    'connector-status': 'Connecteur',
    'charging-state': 'Charge en cours',
    plugged: 'Véhicule branché',
    mode: 'Mode',
    power: 'Puissance de charge',
    current: 'Courant de charge',
    voltage: 'Tension',
    'pilot-current': 'Courant proposé au véhicule',
    'max-current': 'Courant maximal réglé',
    'session-energy': 'Énergie de la session',
    'session-duration': 'Durée de la session',
    'energy-index': 'Énergie totale',
    error: 'Erreur',
    'error-code': "Code d'erreur",
    temperature: 'Température de la borne',
    'grid-power': 'Puissance du réseau (achat positif)',
    'solar-power': 'Puissance solaire',
    'house-power': 'Puissance de la maison',
    'pause-charging': 'Mettre la charge en pause',
    'pause-request': 'Demande de pause',
    'set-mode': 'Choisir le mode',
    'set-current': 'Courant maximal de charge',
  },
};

const PROBLEMS = {
  empty: both(
    'Type the address of the MQTT broker your Silla Prism publishes to.',
    "Saisissez l'adresse du broker MQTT où publie votre borne Silla Prism.",
  ),
  invalid: both(
    'The broker address is not valid: an IP address or a name, or mqtt://address:port, mqtts://address:port.',
    "L'adresse du broker n'est pas valide : une adresse IP ou un nom, ou mqtt://adresse:port, mqtts://adresse:port.",
  ),
  credentials: both(
    'Type the user name and the password in their own fields, not in the broker address.',
    "Saisissez l'utilisateur et le mot de passe dans leurs champs, pas dans l'adresse du broker.",
  ),
  topics: both(
    'The base topic is not valid: exactly the one set in the Silla app, without + nor #, 100 characters at most. Several wallboxes: separate the topics with commas.',
    "Le sujet de base n'est pas valide : exactement celui réglé dans l'application Silla, sans + ni #, 100 caractères au plus. Plusieurs bornes : séparez les sujets par des virgules.",
  ),
  too_many: both(
    `Too many base topics: ${LIMITS.wallboxes} at most.`,
    `Trop de sujets de base : ${LIMITS.wallboxes} au plus.`,
  ),
  control: both(
    'The user name or the password holds a line break or a control character.',
    "L'utilisateur ou le mot de passe contient un retour à la ligne ou un caractère de contrôle.",
  ),
  password_without_user: both(
    'A password without a user name: type the user name of the broker too.',
    "Un mot de passe sans utilisateur : saisissez aussi l'utilisateur du broker.",
  ),
};

/** Status texts (multi-language objects for setConnectionStatus). */
export const T = {
  problem: (key) => PROBLEMS[key] ?? PROBLEMS.invalid,
  configUnread: (wait) =>
    both(
      `The configuration could not be read from Gladys: next try in ${wait}.`,
      `La configuration n'a pas pu être lue dans Gladys : nouvel essai dans ${wait}.`,
    ),
  connecting: both('Connecting to the MQTT broker...', 'Connexion au broker MQTT...'),
  unreachable: (reason, wait = '10 s') =>
    both(
      `MQTT broker unreachable (${reason}): next try in ${wait}.`,
      `Broker MQTT injoignable (${reason}) : nouvel essai dans ${wait}.`,
    ),
  lost: both(
    'Connection to the MQTT broker lost: reconnecting.',
    'Connexion au broker MQTT perdue : reconnexion.',
  ),
  refused: (reason) =>
    both(
      `The MQTT broker refused the connection (${reason}): stopped, no new try. Correct the user name and the password, or press "Test the connection".`,
      `Le broker MQTT a refusé la connexion (${reason}) : arrêté, aucun nouvel essai. Corrigez l'utilisateur et le mot de passe, ou appuyez sur « Tester la connexion ».`,
    ),
  stopped: both(
    'Stopped: the MQTT broker refused these credentials. Correct the user name and the password, or press "Test the connection".',
    "Arrêté : le broker MQTT a refusé ces identifiants. Corrigez l'utilisateur et le mot de passe, ou appuyez sur « Tester la connexion ».",
  ),
  unanswered: (wait) =>
    both(
      `The MQTT broker closed the connection twice without answering: next try in ${wait}, or press "Test the connection".`,
      `Le broker MQTT a fermé la connexion deux fois sans répondre : nouvel essai dans ${wait}, ou appuyez sur « Tester la connexion ».`,
    ),
  waiting: (notes) =>
    withNotes(
      'Connected to the broker, waiting for the Silla Prism.',
      'Connecté au broker, en attente de la borne Silla Prism.',
      notes,
    ),
  noData: (notes) =>
    withNotes(
      'Connected to the broker, but nothing from a Silla Prism under the configured base topic. Check the MQTT settings in the Silla app, the base topic, and that the broker lets this user read it.',
      "Connecté au broker, mais rien d'une borne Silla Prism sous le sujet de base configuré. Vérifiez les réglages MQTT dans l'application Silla, le sujet de base, et que le broker laisse cet utilisateur le lire.",
      notes,
    ),
  unreadable: (notes) =>
    withNotes(
      'Connected to the broker, but it refuses to let this user read the base topic: correct its access rules (see the guide).',
      "Connecté au broker, mais il refuse à cet utilisateur la lecture du sujet de base : corrigez ses droits d'accès (voir le guide).",
      notes,
    ),
  /** Known by the values the broker kept, of an unknown age. */
  silent: (total, notes) =>
    withNotes(
      `Connected to the broker. No wallbox out of ${total} has published anything recently: switched off, or nothing changed since. The values shown are not updated.`,
      `Connecté au broker. Aucune borne sur ${total} n'a rien publié récemment : éteinte, ou rien n'a changé depuis. Les valeurs affichées ne sont pas mises à jour.`,
      notes,
    ),
  connected: (online, total, notes) =>
    withNotes(
      `Connected: ${online} wallbox(es) out of ${total} publishing.`,
      `Connecté : ${online} borne(s) sur ${total} en train de publier.`,
      notes,
    ),
};

const kwh = (value) => `${Math.round(value * 1000) / 1000} kWh`;
const heldList = (held) => held.map(({ from, to }) => `${kwh(from)} → ${kwh(to)}`).join(', ');

/** Two texts, one after the other. */
export const withText = (text, more) =>
  both(`${text?.en ?? ''} ${more.en}`.trim(), `${text?.fr ?? ''} ${more.fr}`.trim());

function withNotes(en, fr, { protocol3 = false, dataUnread = false, held = [] } = {}) {
  if (held.length > 0) {
    en += ` Total energy held back (${heldList(held)}): press "Accept the held index" if it is right.`;
    fr += ` Énergie totale retenue (${heldList(held)}) : appuyez sur « Accepter l'index retenu » si elle est juste.`;
  }
  if (dataUnread) {
    en += ' /data could not be read: the total energy waits for it, tried again every 10 s.';
    fr += " /data n'a pas pu être lu : l'énergie totale l'attend, nouvel essai toutes les 10 s.";
  }
  if (protocol3) {
    en += ` The broker speaks MQTT 3.1.1 only: messages over ${PACKET_KB} KB cut the connection.`;
    fr += ` Le broker ne parle que MQTT 3.1.1 : un message de plus de ${PACKET_KB} Ko coupe la connexion.`;
  }
  return both(en, fr);
}

/** Answers of the "Test the connection" button. */
export const TEST = {
  tooSoon: both(
    'Wait a few seconds between two tests.',
    'Attendez quelques secondes entre deux tests.',
  ),
  failed: (reason) =>
    both(`MQTT broker unreachable: ${reason}.`, `Broker MQTT injoignable : ${reason}.`),
  refused: (reason) =>
    both(
      `The broker refused the connection: ${reason}. Check the user name and the password.`,
      `Le broker a refusé la connexion : ${reason}. Vérifiez l'utilisateur et le mot de passe.`,
    ),
  ok: (found, total, live) =>
    both(
      `Connected to the broker. ${found} wallbox(es) found out of ${total}, ${live} published something during the test (without a change, a Prism stays silent).`,
      `Connecté au broker. ${found} borne(s) trouvée(s) sur ${total}, dont ${live} ayant publié pendant le test (sans changement, une Prism reste silencieuse).`,
    ),
  none: (total) =>
    both(
      `Connected to the broker, but nothing under the ${total} configured base topic(s) within 10 s. Check the MQTT settings in the Silla app.`,
      `Connecté au broker, mais rien sous le(s) ${total} sujet(s) de base configuré(s) en 10 s. Vérifiez les réglages MQTT dans l'application Silla.`,
    ),
};

/** Answers of "Accept the held index". */
export const ACCEPT = {
  nothing: both('No index is held back.', "Aucun index n'est retenu."),
  confirm: (held) =>
    both(
      `Held back: ${heldList(held)}. Press again within 5 minutes (after 3 s) to accept it.`,
      `Retenu : ${heldList(held)}. Appuyez à nouveau dans les 5 minutes (après 3 s) pour l'accepter.`,
    ),
  done: (accepted, skipped) =>
    skipped === 0
      ? both('Index accepted.', 'Index accepté.')
      : both(
          `${accepted} index(es) accepted, ${skipped} not: the value changed since the first press.`,
          `${accepted} index accepté(s), ${skipped} non : la valeur a changé depuis le premier appui.`,
        ),
};

const SUBJECT = {
  pause: both('Pause', 'Pause'),
  mode: both('Mode', 'Mode'),
  current: both('Maximum current', 'Courant maximal'),
};

const OUTCOMES = {
  sent: both(
    'sent, without confirmation by the wallbox: check what it shows before trying again.',
    "envoyé, sans confirmation de la borne : regardez ce qu'elle affiche avant de recommencer.",
  ),
  not_sent: both(
    'nothing sent, the broker does not answer.',
    'rien envoyé, le broker ne répond pas.',
  ),
  refused: both('the wallbox answered with an error.', 'la borne a répondu par une erreur.'),
  overtaken: both(
    'replaced by a later pause: check what the wallbox shows.',
    'remplacé par une pause demandée ensuite : regardez ce que la borne affiche.',
  ),
};

const PAUSE_OUTCOMES = {
  sent: both(
    'sent, not confirmed by the wallbox yet: sent again, 4 times in all within 10 minutes at most.',
    'envoyé, pas encore confirmé par la borne : renvoyé, 4 envois en tout et 10 minutes au plus.',
  ),
  kept: both(
    'not sent yet, the broker does not answer: it will be sent if it comes back within 10 minutes of the request.',
    "pas encore envoyé, le broker ne répond pas : ce sera fait s'il revient dans les 10 minutes suivant la demande.",
  ),
  retried: both(
    'the wallbox answered with an error: tried again.',
    'la borne a répondu par une erreur : nouvel essai.',
  ),
  refused: both(
    'given up, the wallbox answered with an error: pause the charge on the wallbox itself.',
    'abandonné, la borne a répondu par une erreur : mettez la charge en pause sur la borne elle-même.',
  ),
  unconfirmed: both(
    'given up, sent but never confirmed by the wallbox: check the charge on the wallbox itself.',
    'abandonné, envoyé mais jamais confirmé par la borne : vérifiez la charge sur la borne elle-même.',
  ),
  expired: both(
    'given up, not sent: the broker stayed out of reach for 10 minutes. Pause the charge on the wallbox itself.',
    'abandonné, pas envoyé : le broker est resté injoignable 10 minutes. Mettez la charge en pause sur la borne elle-même.',
  ),
  overtaken: both(
    'given up, another mode was chosen since, the charge was started again or the vehicle was unplugged.',
    'abandonné, un autre mode a été choisi depuis, la charge a été relancée ou le véhicule a été débranché.',
  ),
  dropped: both(
    'given up, the base topic of this wallbox is no longer in the configuration.',
    "abandonné, le sujet de base de cette borne n'est plus dans la configuration.",
  ),
};

/** The commands: refusals ("nothing sent") and outcomes, always with what they are about. */
export const CMD = {
  about: (kind, text) =>
    both(`${SUBJECT[kind].en}: ${text.en}`, `${SUBJECT[kind].fr} : ${text.fr}`),
  /** Undefined once confirmed: nothing to say. */
  outcome: (kind, outcome) => {
    const text = (kind === 'pause' ? PAUSE_OUTCOMES : OUTCOMES)[outcome];
    return text && CMD.about(kind, text);
  },
  /** Which wallbox (its place in the configuration, 0: the only one) and which cable. */
  on: (text, box, port) => {
    const en = [box && `wallbox ${box}`, port > 1 && `cable ${port}`].filter(Boolean).join(', ');
    const fr = [box && `borne ${box}`, port > 1 && `câble ${port}`].filter(Boolean).join(', ');
    return en === '' ? text : both(`(${en}) ${text.en}`, `(${fr}) ${text.fr}`);
  },
  unknown: both(
    'Nothing sent: this feature takes no command.',
    "Rien envoyé : cette fonctionnalité n'accepte pas de commande.",
  ),
  notConfigured: both(
    'nothing sent: the base topic of this wallbox is no longer in the configuration.',
    "rien envoyé : le sujet de base de cette borne n'est plus dans la configuration.",
  ),
  notAllowed: both(
    'nothing sent: turn on "Allow the mode and the charging current" in the configuration.',
    'rien envoyé : activez « Autoriser le mode et le courant de charge » dans la configuration.',
  ),
  invalid: both(
    'nothing sent: this is not a mode nor a current.',
    "rien envoyé : ce n'est ni un mode ni un courant.",
  ),
  outOfRange: (min, max) =>
    both(
      `nothing sent: the current must be from ${min} to ${max} A (limit of the configuration).`,
      `rien envoyé : le courant doit être de ${min} à ${max} A (limite de la configuration).`,
    ),
  unreachable: both(
    'nothing sent: the wallbox is not known to be reachable now.',
    'rien envoyé : rien ne prouve que la borne soit joignable en ce moment.',
  ),
  busy: both(
    'nothing sent: the previous command of the same kind is still in progress.',
    'rien envoyé : la commande précédente du même type est encore en cours.',
  ),
};
