# Silla Prism pour Gladys

Cette intégration suit votre borne de recharge [Silla Prism](https://silla.industries)
dans Gladys : état de la charge, puissance, énergie, échanges avec le réseau, et
un bouton pour mettre la charge en pause. Elle passe par **votre** broker MQTT et
ne contacte que lui, jamais les serveurs de Silla.

**Jamais testé avec une vraie borne** : seulement avec un faux broker et un faux
Gladys, d'après la bibliothèque libre `pysillaprism` et la documentation de Home
Assistant (le manuel MQTT officiel n'a pas été retrouvé). Surveillez la borne
elle-même lors des premiers essais. Non officiel, sans lien avec Silla Industries.

## Avant de commencer

1. **Il vous faut un broker MQTT** (Mosquitto par exemple), joignable par la borne
   et par la machine de Gladys. Protégez-le par un mot de passe : qui peut y
   publier peut commander la borne.
2. **Activez MQTT sur la Prism**, dans l'application Silla (réglages MQTT de
   l'appareil), avec l'adresse de ce broker. Notez le **sujet de base** (`prism`
   par défaut).
3. Dans Gladys, saisissez l'adresse du broker et le sujet de base.

Vérification rapide : `mosquitto_sub -h <broker> -t 'prism/1/state' -v` affiche
`prism/1/state` et un nombre de 1 à 4.

## Réglages

| Réglage                                       | Rôle                                                                                                                                                                                |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Adresse du broker MQTT                        | Adresse IP ou nom (port 1883), ou `mqtts://adresse:8883` en TLS.                                                                                                                    |
| Utilisateur, Mot de passe                     | Ceux du broker, s'il en demande. Le mot de passe est gardé par Gladys dans sa base, jamais réaffiché, envoyé seulement à votre broker. Un mot de passe sans utilisateur est refusé. |
| Vérifier le certificat TLS                    | Activé par défaut ; à désactiver seulement pour un certificat auto-signé sur votre réseau local.                                                                                    |
| Sujet de base                                 | Exactement celui de l'application Silla. Plusieurs bornes : un sujet différent pour chacune, séparés par des virgules (5 au plus). Ni `+` ni `#`.                                   |
| Autoriser le mode et le courant de charge     | **Désactivé par défaut.** Voir « Commandes ».                                                                                                                                       |
| Courant le plus haut que Gladys peut demander | 16 A par défaut, de 6 à 32 A. Ne dépassez pas ce que prévoient votre installation électrique et le réglage de la borne.                                                             |
| Langue des noms des fonctionnalités           | Français ou anglais.                                                                                                                                                                |

**Tester la connexion** se connecte au broker avec les réglages enregistrés,
écoute 10 s et dit combien de bornes ont été trouvées.

## Ajouter la borne

Elle apparaît dans l'onglet Découverte quelques secondes après la connexion. Une
Prism DUO donne deux appareils, un par câble ; les mesures communes (réseau,
température) sont sur le premier.

Gladys reconnaît la borne à son **sujet de base** : changer ce sujet crée un
nouvel appareil, et une borne remplacée qui garde le même sujet garde l'appareil.

## Fonctionnalités

| Fonctionnalité                             | Valeur                                                                                                   |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| État de la charge                          | texte : `idle` (pas de véhicule), `waiting` (branché, en attente), `charging`, `paused`, `unknown`       |
| Connecteur, Charge en cours                | les mêmes informations au format des bornes de Gladys                                                    |
| Véhicule branché                           | oui / non                                                                                                |
| Mode                                       | texte : `solar`, `normal`, `pause`, `autolimit-pause` (suspendue par l'équilibrage de charge), `unknown` |
| Puissance, courant, tension                | W, A, V                                                                                                  |
| Courant proposé au véhicule                | A (signal envoyé à la voiture)                                                                           |
| Courant maximal réglé                      | A (celui des boutons + et − de la borne)                                                                 |
| Énergie et durée de la session             | kWh, min                                                                                                 |
| Énergie totale                             | kWh, compteur à vie de la borne, utilisable pour le suivi de consommation                                |
| Erreur, Code d'erreur                      | oui / non, et `none` ou le numéro. Silla ne documente que 0 (pas d'erreur)                               |
| Température de la borne                    | °C                                                                                                       |
| Puissance du réseau, solaire, de la maison | W ; réseau positif à l'achat, négatif à la vente. Voir ci-dessous                                        |
| Mettre la charge en pause                  | bouton                                                                                                   |
| Choisir le mode, Courant maximal de charge | seulement avec l'option                                                                                  |

Sans compteur associé, une Prism publie 0 W pour le réseau, le solaire ou la
maison : ce n'est pas une mesure. Chacune de ces fonctionnalités n'apparaît donc
qu'après une première valeur différente de 0.

## Commandes

### Mettre la charge en pause

Ce bouton est **toujours disponible**, même sans l'option. Il met la borne en mode
« pause » (comme dans l'application Silla). **La borne reste ensuite en pause**,
pour les charges suivantes aussi, jusqu'à ce que vous remettiez le mode solaire ou
normal : dans l'application, sur la borne, ou depuis Gladys avec l'option.

- La pause est confirmée quand la borne annonce son nouveau mode. Sans
  confirmation, elle est envoyée de nouveau après 5, 15 et 30 s, puis le statut
  vous demande de vérifier la borne.
- Elle n'est plus renvoyée si un autre mode est choisi après elle (un mode annoncé
  moins de 2 s après l'envoi est considéré comme antérieur) ou si le véhicule est
  débranché.
- Broker injoignable : Gladys affiche une erreur, la demande est gardée 10 minutes,
  même si l'intégration redémarre, et part dès que le broker revient. Elle
  s'applique alors à la charge en cours à ce moment-là.
- Elle est refusée dans deux cas : configuration du broker absente ou non valide,
  ou sujet de base de la borne retiré de la configuration. Si le broker refuse le
  mot de passe, elle ne peut pas partir non plus.

Une pause est une commande à distance, pas un dispositif de sécurité : en cas de
danger, coupez l'alimentation de la borne.

### Mode et courant (option)

Le mode solaire ou normal peut **lancer une charge**, et le courant l'accélérer :
ces commandes sont désactivées par défaut. Après avoir activé l'option, mettez à
jour l'appareil dans l'onglet Découverte.

- Le mode est une liste (solaire, normal, pause), jamais un interrupteur : un
  « tout éteindre » ou « tout allumer » ne l'atteint pas.
- Le courant est un nombre entier d'ampères, de 6 A à la limite réglée ; hors de
  ces bornes, rien n'est envoyé. Une valeur à virgule est arrondie vers le bas.
- La borne doit avoir publié quelque chose depuis la connexion. Sinon, la commande
  est refusée : rien ne prouve que la borne est là.
- Une commande est envoyée une seule fois. Sans réponse de la borne en 3 s, le
  statut dit « envoyé, sans confirmation » : regardez le mode affiché avant de
  recommencer.
- L'application Silla et la borne gardent la main : Gladys ne corrige pas un
  réglage fait ailleurs.

Pour une charge qui suit vos panneaux, utilisez le mode solaire de la borne
plutôt qu'une scène qui change le courant sans cesse.

## Fraîcheur des valeurs

Une Prism ne publie une valeur que lorsqu'elle **change**, et le broker garde la
dernière sans sa date. L'intégration en tient compte :

- après une connexion, les valeurs gardées par le broker ne sont pas envoyées à
  Gladys tant que la borne n'a rien publié. À sa première publication, elles
  sont considérées comme actuelles et envoyées : quelques secondes pendant une
  charge, parfois plus longtemps au repos ;
- sans rien recevoir pendant 10 minutes avec un véhicule branché, ou 1 heure sans
  véhicule, la borne est affichée « injoignable ». Une borne au repos où rien ne
  change peut l'être à tort : elle redevient « locale » à sa prochaine publication ;
- quand la borne est injoignable, Gladys garde les dernières valeurs : leur date
  indique leur âge ;
- les mesures d'une même fonctionnalité partent au plus toutes les 10 s, les états
  dans la seconde.

**Énergie totale** : une valeur qui baisse, ou qui saute plus que ce qu'un câble
peut délivrer (25 kW), est retenue et affichée dans le statut, pour ne pas fausser
votre consommation. Après un changement de borne, appuyez deux fois sur
**Accepter l'index retenu** (à 3 s au moins d'écart). Un saut vers le haut accepté
est compté comme une consommation.

## Statut

- « Connecté : 1 borne(s) sur 1 en train de publier » : tout va bien.
- « Aucune borne n'a rien publié récemment » : borne éteinte, ou rien n'a changé.
- « rien d'une borne Silla Prism » : vérifiez MQTT dans l'application Silla et le
  sujet de base.
- « Broker MQTT injoignable » : nouvel essai toutes les 10 s, puis chaque minute.
- « Le broker MQTT a refusé la connexion » : arrêté, ces identifiants ne sont pas
  renvoyés tout seuls. Corrigez-les, ou appuyez sur « Tester la connexion ».
- « a fermé la connexion deux fois sans répondre » : nouvel essai après 15 min,
  1 h, 6 h, puis toutes les 24 h. Le bouton de test essaie tout de suite.
- « /data n'a pas pu être lu » : seule l'énergie totale attend.

Le résultat de la dernière commande non confirmée reste une heure dans le statut.

## Limites connues

- Jamais testé avec une vraie borne ; les deux câbles d'une Prism DUO encore moins.
- Un **pont entre brokers** fait passer d'anciennes valeurs pour récentes :
  connectez l'intégration au broker sur lequel la borne publie.
- Deux bornes sur le même sujet de base ne peuvent pas être distinguées.
- Non proposés : limite de courant pour un équilibrage maison, programmation de
  nuit, autorisation de charge, gestes sur la borne.
- Après un redémarrage, d'autres identifiants peuvent être pris pour ceux refusés,
  une fois sur 65 536 : le bouton de test règle la question.

Silla, Prism et le logo Silla Industries sont des marques de Silla Industries. Cette intégration est non officielle, non affiliée à Silla Industries, ni approuvée ni sponsorisée par elle.
