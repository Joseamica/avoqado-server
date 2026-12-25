---
title: Cancelar la venta de una tarjeta de regalo o liberar su cancelación en el panel
description: El mismo día y sin usarse, bloquea las tarjetas de una venta y devuelve su cobro completo; o, si la devolución no se hizo, libéralas.
product: dashboard
category: tarjetas-de-regalo
task: cancelar-venta-de-tarjetas-de-regalo
requiredPermissions:
  - giftCards:read
  - giftCards:manage
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 061537fc459377da7c7e41e9ec788af2043e66bf
browserTested: 2026-11-25
keywords:
  - cancelar tarjeta de regalo
  - devolver tarjeta de regalo
  - reembolsar tarjeta de regalo
  - se vendió mal la tarjeta de regalo
  - cancelación en curso
  - ya no cancelar
  - liberar tarjeta de regalo
  - devolver la venta de tarjetas
---

## Antes de empezar

Cancelar la venta pide permiso para administrar tarjetas de regalo (de fábrica, gerente, administrador y dueño), y devolver el dinero pide además el permiso de reembolsar. Sólo se puede el mismo día de la venta y si ninguna de sus tarjetas se usó. Se cancelan juntas todas las tarjetas de esa venta, y cada cobro de la venta se devuelve completo, por donde se pagó.

## Pasos

1. En *Clientes* › *Tarjetas de regalo*, abre la tarjeta. En *Acciones del gerente*, toca *Cancelar la venta*.
2. Lee el aviso (cuántas tarjetas y cuánto) y toca *Bloquear y empezar*: sale «Tarjetas bloqueadas. Ahora reembolsa desde la venta.».
3. Toca *Ir a la venta* para ver sus cobros. Devuelve completo cada uno por donde se pagó; si fue con tarjeta, en la terminal.
4. Si fue en efectivo u otro método, en *Ventas* › *Transacciones* abre ese pago, toca ⋯ › *Emitir reembolso*, márcalo todo, elige el *Motivo del reembolso* y toca *Reembolsar* (o *Anotar reembolso*).
5. Al quedar devueltos todos sus cobros, las tarjetas se cancelan solas. Mientras tanto se quedan bloqueadas («Cancelación en curso»).
6. Si comprobaste que la devolución NO se hizo, en la tarjeta toca *Ya no cancelar*, marca la casilla y toca *Ya no cancelar*: sale «Listo: las tarjetas se pueden usar otra vez.».

## Problemas frecuentes

- Si *Cancelar la venta* sale apagado, debajo dice por qué: «No se puede cancelar: sólo el mismo día de la venta.», «No se puede cancelar: una tarjeta de esta venta ya se usó.» o «Esta venta ya se canceló.».
- Si dice «Desbloquea la tarjeta antes de cancelar la venta.», la tarjeta está bloqueada por otro motivo: desbloquéala primero.
- Si sale «La venta de tarjetas se reembolsa completa: reembolsa el cobro entero.», el reembolso tiene que ser por todo lo cobrado.
- Si no sabes si la devolución se hizo, no toques *Ya no cancelar*: deja las tarjetas bloqueadas y revisa la venta.
- Si sale «No supimos si se guardó. Toca «Intentar otra vez»: no se aplica dos veces.», toca *Intentar otra vez*.
