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
sourceRef: 35d0d59a656dd49c286d04e914c10df9e450d3b6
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
  - esta separación ya no se puede deshacer
  - me equivoqué al separar la cuenta
  - separar y cobrar
  - cobrar por producto en una mesa
  - cada quien paga lo suyo sin internet
  - deshacer separación
  - regresar los productos a la cuenta
  - el cobro quedó en la cuenta
---

## Antes de empezar

*Mesas* sale con esta computadora en el modo *Mesas*; si tu plan no la trae, dice «Esta función es parte del plan …». Se separan productos ya enviados a cocina, y en la cuenta debe quedar al menos uno.

## Pasos

1. En *Mesas*, toca la mesa y luego la pestaña *Acciones*. Si la ventana está angosta, toca antes *Ver cuenta* (en versiones anteriores, *Ver cheque*).
2. Toca *Separar en otra cuenta*. También llegas con *Dividir la cuenta* › *Por producto*.
3. Marca lo que paga este cliente. El precio de cada producto ya trae su parte del descuento y del cobro por servicio.
4. Toca *Separar y cobrar $…*: se abre el cobro de la cuenta nueva, por ejemplo «Mesa 4 - 2». Cóbrala como siempre.
5. Para el siguiente cliente, repite desde la cuenta original. La última persona paga lo que quede en ella.

Si sales del cobro sin terminar, la cuenta nueva sigue abierta en la mesa: toca «Cuenta 1 de 2» y elígela en *Cuentas de la mesa*.

Con una versión anterior a la 2.25.87, el botón dice *Separar (…)* y no abre el cobro: elige la cuenta nueva en *Cuentas de la mesa* y cóbrala con *Pagar*. Ahí el precio de cada producto sale sin el descuento, aunque lo que se cobra ya lo trae restado.

## Deshacer una separación

- Desde la 2.25.87: abre la cuenta nueva y toca *Acciones* › *Deshacer separación*. Sus productos regresan a la cuenta original, que queda como estaba. La puede deshacer la misma persona que puede separar.
- «La cuenta cambió después de separar. Para unirlas usa «Fusionar cuentas»: se quedan los importes de ahora.»: agregaron o cambiaron algo. *Acciones* › *Fusionar cuentas* las junta, con el permiso de unir cuentas.
- «Hubo cambios después de separar: para deshacer, espera a que se sincronicen.»: espera la conexión y vuelve a tocarlo.
- «Ya se cobró después de separar: esta separación ya no se puede deshacer.» o «La otra cuenta ya se cobró: …»: no se movió nada. Cobra con *Pagar* la que siga abierta.
- Con una versión anterior, se juntan en *Acciones* › *Fusionar cuentas*, con el permiso de unir cuentas.

## Con descuento o cobro por servicio

- Con un descuento de toda la cuenta o un cobro por servicio automático sí se separa: cada cuenta se lleva la parte de sus productos y entre las dos suman lo mismo que antes.
- Lo que agregues después a una de las dos también lleva su porcentaje de descuento y su cobro por servicio.
- Ya separadas, el cobro por servicio automático se puede quitar de una sin tocar la otra: en *Acciones* › *Cobros por servicio*, toca *Quitar*. Ya no vuelve solo a esa cuenta.

## Problemas frecuentes

- *Separar en otra cuenta* sale en gris: tócalo y te dice por qué. «Primero envía a cocina lo que quieras separar.» o «Envía o quita los productos pendientes antes de dividir»: toca *Enviar*. «Necesitas al menos 2 productos…»: uno debe quedarse.
- «Uno de los productos ya no está en esta cuenta. Ábrela otra vez y elige de nuevo.»: otra persona movió o quitó ese producto mientras lo elegías; no se separó nada.
- «Esta cuenta ya tiene un cobro registrado: ya no se puede separar.»: cobra ahí mismo lo que falta; en *Pagar* también se puede en partes. Devolver ese cobro no sirve para separarla.
- «Quita los descuentos (o la recompensa) antes de separar la cuenta: su monto se calculó sobre la cuenta completa.»: trae una recompensa, una cortesía puesta como descuento o un descuento de sólo algunos productos (el que la caja puso sola en un producto no estorba: se va con él). En *Acciones* › *Descuentos*, quítalo de «Aplicados», separa la cuenta y vuelve a ponerlo donde toca.
- «Quita los cobros por servicio antes de separar la cuenta.»: trae uno puesto a mano. Quítalo en *Acciones* › *Cobros por servicio*, separa la cuenta y vuelve a ponerlo.
- Al marcar un producto de una promoción se marcan todos los suyos: se mueve completa. En versiones anteriores sale «Una promoción se mueve completa a la otra cuenta…»: marca el combo completo.
- «El cobro quedó en la cuenta #…. Ábrela desde el plano.»: mientras cobrabas, otro aparato juntó las dos cuentas. El cobro está registrado una vez, en la cuenta que siguió abierta: no lo repitas.
- «Esta cuenta ya se juntó con otra. Búscala en el plano de mesas y sigue ahí.»: alguien deshizo la separación o fusionó las cuentas.
- «Una de las dos cuentas ya tiene pagos: cobra lo que falte de cada una por separado.»: con un cobro en cualquiera de las dos, la separación ya no se deshace. No se movió nada: cobra cada una con *Pagar*.
- *Unir*, en *Mesas*, junta mesas, no las dos cuentas de una mesa.

## Sin internet

- Desde la 2.25.87 sí se separa y se cobra, sólo en efectivo: «Sin internet: se cobra en efectivo y se sube sola al volver la conexión.» No la repitas.
- «Falta confirmar el importe: se separa ahora y se cobra cuando vuelva la conexión.»: el aparato todavía no sabe cuánto le toca a cada cuenta. Se separa, y se cobra al volver la conexión.
- «Esta separación ya se sincronizó: para deshacer hace falta internet.»: deshazla cuando vuelva la conexión.
- «Lo que agregaste y cobraste se quedó en la cuenta original. Está en «Operaciones por revisar»: avísale a un gerente.»: otro aparato cambió la cuenta mientras no había conexión y la separación no entró. El efectivo ya está registrado en la original.
- Con una versión anterior, la separación queda guardada en la computadora, pero no se puede cobrar ninguna de las dos hasta que vuelva el internet.
