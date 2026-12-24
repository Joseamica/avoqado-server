---
title: Cancelar la cuenta de una mesa en la terminal
description: Cancela la cuenta de una mesa que no se cobró, por ejemplo si se abrió por error, desde la terminal.
product: tpv
category: mesas
task: cancelar-cuenta
requiredPermissions:
  - orders:cancel-unpaid
featureCode: TABLE_SERVICE
gateKind: FEATURE
versionMin: 2.9.1
sourceRepo: avoqado-tpv
sourceRef: 29d612cc09fd1f27d399c9a201c22e5553b867f3
keywords:
  - cancelar cuenta
  - cancelar mesa
  - abrí la mesa por error
  - liberar mesa
  - borrar la cuenta
  - cancelar cuenta en gris
---

## Antes de empezar

No se puede deshacer: la cuenta se cancela con lo que ya se envió a cocina. La mesa queda libre si no tiene otra cuenta abierta.

## Pasos

1. En la cuenta de la mesa, toca *Más acciones* (los tres puntos de arriba) y luego *Cancelar cuenta*.
2. Si quieres, toca un *Motivo (opcional)*; con *Otro* lo escribes. En versiones anteriores sólo se escribe.
3. Toca *Sí, cancelar cuenta*: sale «Cuenta cancelada» y regresas a *Mesas*. Para no cancelar, cierra la ventana con la X (en versiones anteriores, *Volver*).

## Problemas frecuentes

- Al escribir el motivo, el teclado tapa los botones: la terminal tiene una versión anterior. Cierra el teclado con el botón de atrás y salen.
- *Cancelar cuenta* sale en gris y dice por qué: por ejemplo, la cuenta es de otro mesero, ya tiene un pago o la ronda se está enviando.

## Sin internet

Si no hay conexión, sale «Sin conexión — cancelación guardada; se sincronizará sola»: la cancelación quedó guardada en la terminal. También puede salir «Cancelación guardada: se hará en cuanto suba lo que falta»: primero sube lo que enviaste a esa mesa y luego se cancela sola. Mientras tanto la mesa puede seguir ocupada en el plano.
