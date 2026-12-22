---
title: Separar la cuenta de una mesa en la terminal
description: Pasa algunos productos de una mesa a una cuenta nueva desde la terminal, para cobrar cada cuenta aparte.
product: tpv
category: mesas
task: separar-cuenta
requiredPermissions:
  - orders:update
featureCode: TABLE_SERVICE
gateKind: FEATURE
versionMin: 2.8.1
sourceRepo: avoqado-tpv
sourceRef: 4feb2a8faba07d4bac47e18b3eb0e71087ab11be
keywords:
  - separar cuenta
  - cada quien paga lo suyo
  - cuenta aparte
  - dos cuentas en la misma mesa
  - pasar productos a otra cuenta
  - no me deja separar la cuenta
  - separar cuenta con descuento
  - separar cuenta con cobro por servicio
  - ya tiene un cobro registrado
  - una promoción se mueve completa
  - volver a juntar las cuentas
  - me equivoqué al separar la cuenta
---

## Antes de empezar

En *Mesas*, toca la mesa y luego *Ver cuenta*. Se separan productos que ya se enviaron a cocina, y en la cuenta debe quedar al menos uno.

## Pasos

1. En la cuenta, toca *Más acciones* (los tres puntos de arriba) y luego *Separar cuenta*.
2. Marca los productos que se van a la cuenta nueva.
3. Toca *Separar … productos*. Sale «Cuenta separada — nueva cuenta …» y en pantalla queda la cuenta con lo que no moviste.
4. Regresa a *Mesas* y toca la mesa: dice «2 cuentas abiertas». Toca la que quieras cobrar y luego *Pagar*. Cada una se cobra aparte.

## Con descuento o cobro por servicio

- Una cuenta con un descuento de toda la cuenta o con un cobro por servicio automático sí se separa: cada cuenta se lleva la parte de sus productos y entre las dos suman lo mismo que antes.
- Lo que agregues después a una de las dos también lleva el porcentaje de descuento y el cobro por servicio de esa cuenta.
- Al marcar los productos, la lista enseña su precio sin restarle el descuento de toda la cuenta. Lo que se cobra en cada cuenta ya lo trae restado.

## Problemas frecuentes

- «Esta cuenta ya tiene un cobro registrado: ya no se puede separar.»: cobra lo que falta desde esa misma cuenta; en *Pagar* también se puede en partes. Devolver ese cobro no sirve para separarla.
- «Quita los descuentos (o la recompensa) antes de separar la cuenta: su monto se calculó sobre la cuenta completa.»: la cuenta trae una recompensa, una cortesía o un descuento de sólo algunos productos. En *Pagar*, toca *Quitar* junto a él, separa la cuenta y vuelve a ponerlo donde toca (una recompensa, desde el POS).
- «Quita los cobros por servicio antes de separar la cuenta.»: trae uno puesto a mano. En *Pagar*, toca *Quitar* junto a él, separa la cuenta y vuelve a ponerlo.
- «Una promoción se mueve completa a la otra cuenta: selecciona todos sus productos o ninguno.»: marca todos los productos del combo.
- *Separar cuenta* sale en gris: todavía no se envía nada a cocina, o la mesa la atiende otro mesero y para ti es de solo lectura.
- Quieres volver a juntarlas: la terminal no junta dos cuentas de la misma mesa. Hazlo en el POS (tablet o computadora), con el permiso de unir cuentas: abre esa mesa y toca *Acciones* › *Fusionar cuentas*. Si no usas el POS, cobra cada una aparte.
- En versiones anteriores a la 2.21, al tocar la mesa sólo sale una de las dos cuentas; al cobrarla, sale la otra.

## Sin internet

- Sale «Sin conexión — separación guardada; se sincronizará sola»: no la repitas. La cuenta nueva sale en *Mesas* cuando vuelve el internet, y hasta entonces no se puede cobrar ninguna de las dos («Esta mesa tiene cambios sin sincronizar: cóbrala cuando se sincronicen.»).
- Si después sale en *Acciones rechazadas* (en la pantalla de Mesas) como «Dividir cuenta», no se separó: lee el motivo.
