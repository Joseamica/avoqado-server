---
title: Cancelar una cuenta de tarjetas de regalo sin cobrar o regresar su saldo en el POS Windows
description: Cancela una venta de tarjetas de regalo sin cobrar, o regresa a cada tarjeta lo pagado en una cuenta sin terminar y cancélala, con PIN de gerente.
product: windows
category: tarjetas-de-regalo
task: cancelar-cuenta-o-regresar-saldo
requiredPermissions:
  - orders:cancel-unpaid
  - giftCards:redeem
money: true
versionMin: 2.25.22
sourceRepo: avoqado-android
sourceRef: 217e15168f44865ee10b37b68ef282215d5f859d
deviceTested: 2026-12-21
keywords:
  - cancelar cuenta
  - cancelar cuenta de tarjetas de regalo
  - regresar saldo
  - regresar el saldo a la tarjeta de regalo
  - devolver saldo de tarjeta de regalo
  - cancelar cuenta pagada con tarjeta de regalo
  - pide código de gerente
  - PIN de gerente para cancelar cuenta
---

## Antes de empezar

Hay dos botones, para dos casos:

- *Cancelar cuenta*: una venta de tarjetas de regalo que todavía no se cobra (en *Cuentas* sale como *Tarjetas de regalo*). Se cancela con un motivo y las tarjetas no se activan. Pide el permiso de cancelar cuentas sin cobrar.
- *Regresar el saldo y cancelar la cuenta*: una cuenta que se pagó en parte con tarjeta de regalo y no se terminó de cobrar. El aviso dice «Todo lo que se pagó con tarjeta de regalo en esta cuenta regresa a su misma tarjeta, y la cuenta se cancela. No se entrega efectivo.» Pide el permiso de cobrar con tarjeta de regalo.

Si el negocio tiene prendido el PIN de gerente, los dos botones salen aunque tu usuario no tenga el permiso: al confirmar sale «Se necesita autorización» y un gerente pone su código. Ese código vale sólo para esa cuenta y esa acción; el de regresar el saldo, hasta la cantidad que dice: si la cuenta cambia, el POS la vuelve a leer y el gerente pone su código otra vez. Con el PIN de gerente apagado y sin el permiso, *Cancelar cuenta* sale apagado y *Regresar el saldo y cancelar la cuenta* no sale; en versiones del POS que todavía no piden el PIN, tampoco. Los dos necesitan internet.

## Pasos

1. Abre la cuenta: en *Más* › *Cuentas* (la venta de tarjetas sale como *Tarjetas de regalo*), en *Cobrar* con *Cobrar saldo*, o en su mesa.
2. Si es una venta de tarjetas de regalo sin cobrar, toca *Cancelar cuenta*, escribe el *Motivo* y toca *Cancelar cuenta* otra vez.
3. Si es una cuenta pagada en parte con tarjeta de regalo, toca *Regresar el saldo y cancelar la cuenta*, lee el aviso y toca *Regresar el saldo y cancelar la cuenta* otra vez.
4. Si sale «Se necesita autorización», un gerente pone su código. Dice «Cancelar la cuenta de tarjetas de regalo» o «Regresar hasta $… a las tarjetas de regalo y cancelar la cuenta».
5. Sale «Cuenta cancelada».

## Problemas frecuentes

- Si sale «No tienes permiso para cancelar cuentas. Pídeselo a tu gerente.» o «No tienes permiso para regresar el saldo. Pídeselo a tu gerente.», tu usuario no tiene ese permiso y el negocio tiene apagado el PIN de gerente: que lo haga un gerente.
- Si el teclado dice «Ese PIN no autoriza «cancelar una cuenta sin cobrar»» o «Ese PIN no autoriza «cobrar con tarjeta de regalo»» (en versiones anteriores, «Ese código no autoriza…»), el PIN no es de alguien que pueda hacer esa acción: que lo ponga otro gerente o el dueño. También puede decir «PIN incorrecto» (en versiones anteriores, «Código incorrecto») o «Demasiados intentos. Espera 15 minutos.».
- Si sale «No pudimos confirmar si la cuenta se canceló. Vuelve a intentarlo.» o «No pudimos confirmar si el saldo regresó. Vuelve a intentarlo.», la red se cortó a media respuesta: toca el botón otra vez. No se cancela ni se regresa dos veces, y no pide otro código.
- Si sale *Volver a consultar*, el POS no pudo leer la cuenta: tócalo antes de regresar el saldo.
- Si sale «Esta cuenta no tiene saldo pendiente.», otra caja ya la cobró o la canceló: no hay nada que regresar.

## Sin internet

- Si aparece «Sin conexión: las tarjetas de regalo necesitan internet», no se puede cancelar ni regresar el saldo hasta que vuelva la conexión.
- Si al pedir el código sale «Necesitas conexión para pedir autorización», espera a que vuelva la conexión.
- Si sale «Sin conexión: la cuenta no se canceló. Inténtalo cuando vuelva la conexión.», la cuenta sigue igual: cancélala con internet.
