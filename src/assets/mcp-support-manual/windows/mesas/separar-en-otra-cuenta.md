---
title: Separar la cuenta de una mesa en el POS Windows
description: Pasa algunos productos de una mesa a una cuenta nueva en el POS Windows, para cobrar cada cuenta aparte, y vuelve a juntarlas.
product: windows
category: mesas
task: separar-en-otra-cuenta
requiredPermissions:
  - orders:update
featureCode: TABLE_SERVICE
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: d0a3aacba8f022206d71312a9ad67e9257b56d4a
keywords:
  - separar cuenta
  - separar en otra cuenta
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

*Mesas* sale cuando esta computadora está en el modo *Mesas*; si el plan no incluye el servicio de mesas, al entrar dice «Esta función es parte del plan …». Se separan productos que ya se enviaron a cocina, y en la cuenta debe quedar al menos uno.

## Pasos

1. En *Mesas*, toca la mesa y luego la pestaña *Acciones*. Si la ventana está angosta, toca antes *Ver cheque*.
2. Toca *Separar en otra cuenta*.
3. Marca los productos que se van a la cuenta nueva y toca *Separar (…)*. Sale «Cuenta separada — … a la cuenta nueva».
4. Para ver la otra, toca «Cuenta 1 de 2» y elígela en *Cuentas de la mesa*. Cada una se cobra aparte con *Pagar*.
5. Para volver a juntarlas (necesitas el permiso de unir cuentas), toca *Acciones*, luego *Fusionar cuentas*, y elige la otra cuenta de esa mesa.

## Con descuento o cobro por servicio

- Una cuenta con un descuento de toda la cuenta o con un cobro por servicio automático sí se separa: cada cuenta se lleva la parte de sus productos y entre las dos suman lo mismo que antes.
- Lo que agregues después a una de las dos también lleva el porcentaje de descuento y el cobro por servicio de esa cuenta.
- Al marcar los productos, la lista enseña su precio sin restarle el descuento de toda la cuenta. Lo que se cobra en cada cuenta ya lo trae restado.

## Problemas frecuentes

- *Separar en otra cuenta* sale en gris: tócalo y te dice por qué. «Primero envía a cocina lo que quieras separar.»: toca *Enviar*. «Necesitas al menos 2 productos: uno se va a la cuenta nueva y otro se queda en esta.»: con uno solo no hay qué separar.
- «Esta cuenta ya tiene un cobro registrado: ya no se puede separar.»: cobra lo que falta desde esa misma cuenta; en *Pagar* también se puede en partes. Devolver ese cobro no sirve para separarla.
- «Quita los descuentos (o la recompensa) antes de separar la cuenta: su monto se calculó sobre la cuenta completa.»: la cuenta trae una recompensa, una cortesía puesta como descuento o un descuento de sólo algunos productos. En *Acciones* › *Descuentos*, quítalo de «Aplicados», separa la cuenta y vuelve a ponerlo donde toca.
- «Quita los cobros por servicio antes de separar la cuenta.»: trae uno puesto a mano. En *Acciones* › *Cobros por servicio*, toca *Quitar*, separa la cuenta y vuelve a ponerlo.
- «Una promoción se mueve completa a la otra cuenta: selecciona todos sus productos o ninguno.»: marca todos los productos del combo.
- *Unir*, en *Mesas*, junta mesas, no las dos cuentas de una misma mesa: para eso es *Fusionar cuentas*.

## Sin internet

- La separación queda guardada en la computadora y sale «Cuenta separada — …; se sincroniza al volver la señal»: no la repitas. La cuenta nueva sale cuando vuelve el internet, y hasta entonces no se puede cobrar ninguna de las dos («Esta mesa tiene cambios sin sincronizar: cóbrala cuando se sincronicen.»).
- Si después dice «Esta mesa tiene un cambio que el servidor rechazó…», puede que la cuenta no se haya separado: un gerente lee el motivo en *Operaciones por revisar*.
