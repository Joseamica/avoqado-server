---
title: Reembolsar un pago en el panel
description: Registra el reembolso de un pago desde Ventas › Transacciones en el panel, por productos o por importe.
product: dashboard
category: reembolsos
task: reembolsar-un-pago
requiredPermissions:
  - payments:refund
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: a125e679331d702bbb093079c2b13438a46e6944
browserTested: 2026-11-12
keywords:
  - reembolso
  - reembolsar
  - devolver dinero
  - devolución
  - emitir reembolso
  - no me sale emitir reembolso
  - y si pagó en efectivo
  - cómo le regreso el efectivo al cliente
  - reembolsar un pago en efectivo
  - reembolsar el cobro por servicio
  - reembolso en el panel
  - anotar reembolso
  - el reembolso no le llegó al cliente
  - no me deja reembolsar el anticipo
  - reembolsar el depósito de una reservación
  - devolver el anticipo después del check-in
  - pagado en línea
  - la app ya ajustó este pedido
  - el producto se pagó en dos partes
  - mientras capturabas se registró otra devolución
  - reembolsar un producto de una cuenta dividida
---

## Antes de empezar

Necesitas permiso para reembolsar. Una liga de pago cobrada con tu Stripe sí regresa a la tarjeta: deja marcado *A su tarjeta*. Lo demás sólo se anota y el dinero lo devuelves tú: si pagó en línea, desde tu cuenta de Mercado Pago o de Stripe; con tarjeta en la terminal de Avoqado, sólo en la terminal (ahí se anota solo); de otra forma, por donde pagó.

## Pasos

1. En *Ventas* › *Transacciones*, abre el pago. Toca el botón ⋯ y luego *Emitir reembolso*.
2. Elige *Reembolsar productos* y marca los productos (con varias piezas, ajústalas con − y +), o *Reembolsos por importe* y escribe el importe («1,200» son mil doscientos).
3. Por productos, toca *Reembolsar productos*. Si sale *Reabastecer existencias*, deja marcados sólo los que regresan al inventario y toca *Reabastecer existencias*, o toca *Omitir*.
4. En *Motivo del reembolso*, elige el motivo. Si sale *Incluir propina en el reembolso*, revísala: marcada, el reembolso también toca la propina, y puede venir ya marcada.
5. Toca *Reembolsar* (o *Anotar reembolso*). Si sale «Reembolso emitido», «Reembolso anotado» o «Reembolsado a la tarjeta», ya quedó.

## Problemas frecuentes

- *Si pagó en efectivo*, el panel sólo lo anota: dale tú el dinero de la caja. Si está abierta, la salida se anota sola en *Retiros* (no la repitas); si no, en *Efectivo sin corte*.
- El importe del producto ya trae su parte del cobro por servicio en porcentaje. El de monto fijo va por importe; si ya regresaste servicio por importe, lo demás también.
- Si se pagó en varios cobros, dice cuánto sale de cada uno; si uno fue con tarjeta en la terminal, usa el POS.
- Si no ves *Emitir reembolso*, pídele al dueño el permiso «Realizar reembolsos» (de la máquina de efectivo, el de reembolsar en efectivo). Sale apagado si ya se reembolsó todo, el cobro falló o sale «No pudimos cargar esta información…».
- El botón se prende al elegir el motivo. Por importe, el máximo sale junto a él.
- Si sale «Mientras capturabas se registró otra devolución…», el tuyo no se hizo: toca *Ver la cuenta* y, si aún falta, repítelo.
- Si después de tocar el botón sale «Reembolso sin confirmar», «No tienes permiso para emitir reembolsos…» o cualquier otro error, no lo repitas ni se lo pidas a otra persona: pudo quedar en un primer intento. Pide que lo revise el equipo de Avoqado.
- Si la venta trae un paquete de la tienda, sale «Lo del paquete se devuelve en la venta, con «Devolver paquete»». Toca *Ir a la venta* y *Devolver paquete*; pide «Realizar reembolsos», «Ver pedidos» y «Eliminar paquetes y reembolsar compras». Si se pagó con tarjeta en la terminal, devuélvelo ahí y luego toca *Retirar el paquete* (no devuelve dinero).
- Si sale «La app ya ajustó este pedido…» o «…ya lo retiró la app…», espera un día: entra solo. Si no, repítelo.
- Si sale «Devuelve este pago desde Pedidos en línea…», hazlo ahí.
- Si sale «Este depósito se pagó en línea. Devuélvelo en el panel, desde su cita, con «Devolver depósito». Si su cuenta ya tiene otro cobro, primero reembolsa ese cobro.», en la reservación, toca *Devolver depósito* (con permiso de cancelarlas): se le regresa y su cuenta se cancela. Si el depósito era más que la cuenta, no devuelvas la diferencia por tu cuenta.
- Con «Este anticipo…», igual: *Devolver anticipo* en su cita. Si lo dejó en efectivo o por transferencia, en la caja, desde ahí.
