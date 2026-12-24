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
sourceRef: 399be377279175997842c2b5526ab391ba98821d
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
---

## Antes de empezar

*Mesas* sale con esta computadora en el modo *Mesas*; si tu plan no la trae, dice «Esta función es parte del plan …». Se separan productos ya enviados a cocina, y en la cuenta debe quedar al menos uno.

## Pasos

1. En *Mesas*, toca la mesa y luego la pestaña *Acciones*. Si la ventana está angosta, toca antes *Ver cuenta* (en versiones anteriores, *Ver cheque*).
2. Toca *Separar en otra cuenta*.
3. Marca los productos que se van a la cuenta nueva y toca *Separar (…)*. Sale «Cuenta separada — … a la cuenta nueva».
4. Para ver la otra, toca «Cuenta 1 de 2» y elígela en *Cuentas de la mesa*. Cada una se cobra aparte con *Pagar*.
5. Para volver a juntarlas (con el permiso de unir cuentas), toca *Acciones*, luego *Fusionar cuentas*, y elige la otra cuenta de esa mesa.

## Con descuento o cobro por servicio

- Con un descuento de toda la cuenta o un cobro por servicio automático sí se separa: cada cuenta se lleva la parte de sus productos y entre las dos suman lo mismo que antes.
- Lo que agregues después a una de las dos también lleva su porcentaje de descuento y su cobro por servicio.
- Al marcar los productos, su precio sale sin ese descuento; lo que se cobra ya lo trae restado.
- Ya separadas, el cobro por servicio automático se puede quitar de una sin tocar la otra: en *Acciones* › *Cobros por servicio*, toca *Quitar*. Ya no vuelve solo a esa cuenta.

## Problemas frecuentes

- *Separar en otra cuenta* sale en gris: tócalo y te dice por qué. «Primero envía a cocina lo que quieras separar.»: toca *Enviar*. «Necesitas al menos 2 productos…»: uno debe quedarse.
- «Uno de los productos ya no está en esta cuenta. Ábrela otra vez y elige de nuevo.»: otra persona movió o quitó ese producto mientras lo elegías; no se separó nada.
- «Esta cuenta ya tiene un cobro registrado: ya no se puede separar.»: cobra ahí mismo lo que falta; en *Pagar* también se puede en partes. Devolver ese cobro no sirve para separarla.
- «Quita los descuentos (o la recompensa) antes de separar la cuenta: su monto se calculó sobre la cuenta completa.»: trae una recompensa, una cortesía puesta como descuento o un descuento de sólo algunos productos. En *Acciones* › *Descuentos*, quítalo de «Aplicados», separa la cuenta y vuelve a ponerlo donde toca.
- «Quita los cobros por servicio antes de separar la cuenta.»: trae uno puesto a mano. Quítalo en *Acciones* › *Cobros por servicio*, separa la cuenta y vuelve a ponerlo.
- «Una promoción se mueve completa a la otra cuenta: selecciona todos sus productos o ninguno.»: marca el combo completo.
- «La otra cuenta ya se cobró: esta separación ya no se puede deshacer.» (o «… ya se cerró: …»): no se movió nada. Cobra aparte, con *Pagar*, la que siga abierta.
- «Una de las dos cuentas ya tiene pagos: cobra lo que falte de cada una por separado.»: con un cobro en cualquiera de las dos, la separación ya no se deshace. No se movió nada: cobra cada una con *Pagar*.
- *Unir*, en *Mesas*, junta mesas, no las dos cuentas de una mesa.

## Sin internet

- Queda guardada en la computadora y sale «Cuenta separada — …; se sincroniza al volver la señal»: no la repitas. La cuenta nueva sale al volver el internet; hasta entonces no se puede cobrar ninguna de las dos («Esta mesa tiene cambios sin sincronizar: cóbrala cuando se sincronicen.»).
- Si después dice «Esta mesa tiene un cambio que el servidor rechazó…», puede que no se haya separado: un gerente lee el motivo en *Operaciones por revisar*.
