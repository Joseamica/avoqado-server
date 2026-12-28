---
title: Cancelar una venta de tarjetas de regalo o liberarla en el POS Android
description: El mismo día y sin usarse, cancela una venta de tarjetas de regalo y devuelve completo su cobro; o, si la devolución no se hizo, libérala.
product: android
category: tarjetas-de-regalo
task: cancelar-venta-de-tarjetas-de-regalo
requiredPermissions:
  - giftCards:read
  - giftCards:manage
money: true
versionMin: 2.25.44
sourceRepo: avoqado-android
sourceRef: 10f8b699ce6b07dc4eb1d1227ed131543cec7d17
deviceTested: 2026-12-28
keywords:
  - cancelar tarjeta de regalo
  - devolver tarjeta de regalo
  - reembolsar tarjeta de regalo
  - se vendió mal la tarjeta de regalo
  - liberar tarjeta de regalo
  - pide código de gerente para cancelar tarjeta de regalo
  - esta cancelación cambió mientras la revisabas
  - todavía falta reembolsar esto
---

## Antes de empezar

Cancelar pide el permiso de administrar tarjetas de regalo (de fábrica, gerente, administrador y dueño), y devolver el cobro pide además el de reembolsar. Sólo se puede el mismo día y si ninguna tarjeta de la venta se usó: se cancelan todas juntas.

Si el negocio tiene prendido el PIN de gerente, *Cancelar venta* y *Liberar* salen aunque tu usuario no pueda administrarlas: al confirmar sale «Se necesita autorización» y un gerente pone su código. Cada código vale sólo para esa venta y esa acción. Devolver el cobro sigue pidiendo el permiso de reembolsar. Con el PIN de gerente apagado, o en una versión del POS que todavía no lo pide, esos botones no te salen: que un gerente entre con su usuario y la cancele ese mismo día.

## Pasos

1. En *Más* › *Cuentas*, abre la venta pagada que dice *Tarjetas de regalo*.
2. Toca *Cancelar venta*, lee cuántas tarjetas y cuánto se cancela, y toca *Cancelar venta* otra vez.
3. Se abre *Emitir reembolso* por el cobro completo: elige el *Motivo del reembolso* y toca *Reembolsar …*. Al ver «Reembolso completado» o «registrado», toca *Listo*.
4. Si se pagó en varios cobros, repítelo con cada uno: se abre el siguiente o, en la venta, toca *Reembolsar completo · …* donde dice «Ahora reembolsa completo cada cobro…» o «Todavía falta reembolsar esto:».
5. Si comprobaste que el reembolso NO se hizo, toca *Liberar*, marca «Comprobé que el reembolso NO se hizo» y toca *Liberar*: las tarjetas se pueden usar otra vez.

## Problemas frecuentes

- Si *Cancelar venta* no sale, la venta ya no se puede cancelar (no es del mismo día, una tarjeta ya se usó o ya se canceló) o te falta el permiso y el PIN de gerente está apagado o tu versión del POS todavía no lo pide. Debajo del total suele decir por qué; si es por el permiso, un gerente la cancela con su usuario.
- Si sale «No tienes permiso para reembolsar. Pídeselo a tu gerente.», que un gerente haga la devolución.
- Si dice que ya se canceló y no ofrece ningún cobro, ya no falta nada; una versión anterior no lo ofrecía aunque faltara: revísalo en *Ventas*, si tu puesto tiene «Ventas».
- Si sale «Reembolso … sin confirmar», quizá sí se hizo: no entregues el dinero ni hagas otro. Con internet, toca *Confirmar estado*. Mientras, *Liberar* está en gris y las tarjetas siguen bloqueadas.
- Si sale «No se pudo comprobar la cancelación. Reintenta con esta misma ventana.» o «No se pudo comprobar la liberación. Reintenta con esta misma ventana.», la red se cortó a media respuesta: toca el botón otra vez en esa ventana. No se hace dos veces ni pide otro código.
- Si sale «Esta cancelación cambió mientras la revisabas. Vuelve a abrir la venta para ver su estado.», otra caja ya la movió: cierra la venta, ábrela otra vez y lee cómo quedó antes de hacer algo.
- Si sale *Volver a consultar la cuenta*, tócalo antes de liberar: el POS no pudo leer cómo va la cancelación.

## Sin internet

- Si aparece «Sin conexión: las tarjetas de regalo necesitan internet», no se puede cancelar ni liberar hasta que vuelva la conexión.
- Si al pedir el código sale «Necesitas conexión para pedir autorización», espera a que vuelva la conexión.
