---
title: Devolver una liga de pago a la tarjeta del cliente en el panel
description: Regresa a la tarjeta, desde Ventas › Transacciones, una liga de pago cobrada con tu Stripe, y qué hacer si el reembolso sigue en camino o el banco lo regresó.
product: dashboard
category: reembolsos
task: devolver-liga-de-pago-a-la-tarjeta
requiredPermissions:
  - payments:refund
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 65e3d693126511d73d6dcd9c1286c85f72eb50fc
browserTested: 2026-12-25
keywords:
  - reembolsar una liga de pago
  - devolver una liga de pago
  - regresar el dinero a la tarjeta
  - a su tarjeta
  - reembolso en camino
  - el banco regresó el reembolso
  - cómo se lo vas a devolver
  - no deja mandar otro a esa tarjeta
  - cuánto tarda en llegar el reembolso
  - ya lo reembolsé desde mi stripe
  - sólo falta anotarlo
  - se cobró con otra cuenta de stripe
  - el reembolso no le llegó al cliente
---

## Antes de empezar

Sirve para una liga de pago que se cobró con tarjeta en tu cuenta de Stripe. Un pedido en línea se devuelve desde Pedidos en línea. Lo demás (terminal, efectivo, Mercado Pago, OXXO o transferencia) aquí sólo se anota.

Necesitas el permiso «Realizar reembolsos».

## Pasos

1. En *Ventas* › *Transacciones*, abre el pago. Toca el botón ⋯ y luego *Emitir reembolso*.
2. Elige *Reembolsar productos* o *Reembolsos por importe*, y di qué productos o cuánto.
3. Deja marcado *A su tarjeta*. Marca *Sólo anotarlo: ya se lo devolví de otra forma* únicamente si el dinero ya salió por otro lado: así no sale otra vez.
4. Elige el *Motivo del reembolso*, revisa la propina si sale *Incluir propina en el reembolso* y toca *Reembolsar*.
5. Si sale «Reembolsado a la tarjeta», ya quedó: le llega en 5 a 10 días hábiles, según su banco. El dinero sale de tu cuenta de Stripe, no de tu caja.

## Si no quedó a la primera

- «Reembolso en camino»: Stripe lo está procesando. Si a tu Stripe le falta saldo, sale solo cuando entren más ventas. No se lo des por otro lado, porque le llegaría dos veces. Mientras tanto no se puede hacer otro reembolso de ese pago.
- «El banco regresó el reembolso de…»: a tu cliente no le llegó y el dinero volvió a tu Stripe. El dueño y los gerentes reciben un aviso en la campana. Stripe ya no deja mandar otro a esa tarjeta. Antes de darle el dinero, abre el pago y en *¿Cómo se lo vas a devolver?* toca *Efectivo* (sale de la caja abierta), *Transferencia* o *Ya lo hice en mi Stripe*, y luego *Sí, registrar*. No se puede deshacer. Cuando diga «Registrado: ahora sí…», dáselo. *Efectivo* sólo sale con el permiso «Reembolsar en efectivo un cobro que no fue en efectivo».
- «No se hizo el reembolso»: el dinero no salió y no se anotó nada. Inténtalo otra vez, o devuélveselo de otra forma y elige *Sólo anotarlo*.

## Problemas frecuentes

- No sale *A su tarjeta*: ese pago no es una liga cobrada con tarjeta en tu Stripe. Sólo se anota; devuelve el dinero por donde pagó.
- «Ya reembolsaste $… desde tu Stripe. Sólo falta anotarlo.»: el dinero ya salió desde tu Stripe. Toca *Anotar* con ese importe; no sale otra vez.
- No sale *A su tarjeta* y dice que Stripe «no deja mandar otro a esa tarjeta»: un reembolso anterior no se completó. Devuélveselo de otra forma y anótalo.
- «Se cobró con otra cuenta de Stripe…»: cambiaste de cuenta después de esa venta. Reembólsalo en la cuenta anterior y aquí elige *Sólo anotarlo*.
- «Stripe no contestó: no se movió dinero ni se anotó nada…»: inténtalo otra vez en un momento.
- «Todavía no sabemos si quedó el último reembolso…»: se cortó el internet. Mándalo otra vez igual en esa ventana: no se duplica.
- «No encontramos en tu Stripe un reembolso de $…»: elegiste *Ya lo hice en mi Stripe* y allá no está. Elige *Efectivo* o *Transferencia*.
- «Este cobro ya tiene $… reembolsados directo en tu Stripe…»: no le des el dinero otra vez. Si es ese reembolso, elige *Ya lo hice en mi Stripe*.
