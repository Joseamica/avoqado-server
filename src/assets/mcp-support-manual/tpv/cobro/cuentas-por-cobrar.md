---
title: Cobrar la cuenta de una cita o una venta de Pagar después en la terminal
description: Encuentra en Cuentas por cobrar la cuenta que se abrió al marcar la llegada de una cita, o la que se dejó para después, y cóbrala en la terminal.
product: tpv
category: cobro
task: cuentas-por-cobrar
requiredPermissions:
  - orders:read
  - payments:create
money: true
versionMin: 2.25.4
sourceRepo: avoqado-tpv
sourceRef: 6651693694072d009647a67398868d2faa43bc31
deviceTested: 2026-12-29
keywords:
  - cuentas por cobrar
  - cobrar una cita en la terminal
  - dónde cobro la cita
  - ya llegó la clienta y no sé dónde cobrarle
  - no encuentro la cuenta de la cita
  - marqué la llegada y no sale en la terminal
  - no tengo tablet
  - sólo tengo la terminal
  - cobrar una cuenta que dejé para después
  - pagar después
  - cobrar lo que quedó pendiente
  - la clienta quedó a deber
  - fiado
  - por subir
  - sin confirmar
  - regresar a cobrar
  - quedó dos veces la cuenta que dejé a deber
  - cobrar un saldo pendiente
  - esta cuenta ya no está por cobrar
  - no hay cuentas por cobrar
---

## Antes de empezar

*Cuentas por cobrar* sale en el inicio junto a *Cobrar*, y se apaga igual: si pide abrir la caja o registrar tu entrada, hazlo primero.

Ahí están las cuentas abiertas sin mesa que todavía deben: la que se abre sola al marcar que la clienta llegó a su cita, y las que alguien dejó con *Pagar después*. Las de una mesa se cobran en *Mesas*, y los pedidos de la tienda en línea, en *Pedidos por pagar*.

## Pasos

1. En el inicio, toca *Cuentas por cobrar*.
2. Busca la cuenta: sale el nombre, la hora de la cita (o cuándo se abrió), qué lleva y cuánto falta. Si son muchas, escribe arriba el nombre, el teléfono o el folio.
3. Toca *Cobrar* con el importe. El botón dice «Abriendo…» y se abre el cobro de siempre: efectivo, tarjeta u otro método.
4. Termina el cobro. La cuenta sale de la lista y la cita queda pagada.

## Problemas frecuentes

- La clienta ya está aquí y su cuenta no sale: primero hay que marcar su llegada en la reservación, en el panel o en el POS. Hasta entonces no hay cuenta que cobrar. Si la cita era gratis o ya se pagó completa, tampoco sale: no hay nada que cobrar.
- En restaurantes, bares y cafeterías, desde la versión 2.25.4, la lista dice «Reserva a las…» en vez de «Cita a las…».
- Cobra sólo lo que falta: si la clienta pagó un anticipo en línea o ya dejó una parte, el importe ya viene descontado.
- «Se ven 50 de …. Busca por nombre o folio para encontrar las demás.»: la lista enseña las 50 más nuevas. Las demás salen al buscarlas.
- «No encontramos «…»»: revisa cómo se escribe. Si ya se pagó, está en *Pagos*.
- Desde la versión 2.25.4, un *Pagar después* sin respuesta sale arriba de la lista. «Por subir» o «Sin confirmar»: se arregla solo, no lo captures otra vez. Con *Regresar a Cobrar*: no se guardó; tócalo y vuelve a guardarlo. Si dice «Tu puesto no puede hacerlo», pídeselo a un gerente. Con *Entendido*: sí se guardó, pero alguien la juntó, le cobró una parte o le cambió el importe o el cliente en otro aparato; el aviso dice cuál.
- «Esta cuenta ya no está por cobrar»: se cobró o se cerró en otro aparato mientras veías la lista. No la cobres otra vez.
- «Hay un cobro de esta cuenta subiéndose»: esta terminal ya la cobró y todavía no termina de avisar. Espera a que suba; no la cobres otra vez.
- «La tarjeta de esta cuenta ya se aprobó»: la terminal lo está registrando sola. No la cobres otra vez.
- «Esta cuenta tiene un cobro sin registrar en esta terminal»: que un gerente lo revise en *Caja* › *Cerrar caja* antes de volver a cobrarla.
- «Hay un cobro en curso en esta terminal»: espera a que termine y vuelve a tocar *Cobrar*.
- «Tu puesto no puede ver las cuentas. Pídeselo a un gerente.»: a tu puesto le falta el permiso de ver las órdenes. Si ves la lista y *Cobrar* sale apagado, te falta el de cobrar.
- Para agregar un producto a la cuenta, quitarle uno o cancelarla, hazlo en el panel o en el POS: en la terminal sólo se cobra.
- Si no sale *Cuentas por cobrar* en el inicio, actualiza la app de la terminal. Si tampoco sale *Cobrar*, el negocio lo apagó para esa terminal.

## Sin internet

*Pagar después* sí funciona sin internet desde la versión 2.25.4, si ya habías elegido al cliente: la cuenta sube sola al volver. Con cupón, descuento del cliente o PIN de gerente, no.

La lista necesita internet. Si se va mientras la ves, se queda en pantalla con «Sin conexión: estas cuentas se cobran cuando vuelva la conexión.» y *Cobrar* apagado: la terminal no puede saber si otro aparato ya la cobró. Al volver el internet, la lista se pone al día sola en unos segundos.
