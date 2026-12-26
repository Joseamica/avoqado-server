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
sourceRef: c68f0c1cbc2fff29b0578eaa599dcfaa28a78ae1
browserTested: 2026-11-12
keywords:
  - reembolso
  - reembolsar
  - devolver dinero
  - devolución
  - emitir reembolso
  - no me sale emitir reembolso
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
  - reembolsar un producto de una cuenta dividida
---

## Antes de empezar

Necesitas permiso para reembolsar. Una liga de pago cobrada con tu Stripe sí regresa a la tarjeta: deja marcado *A su tarjeta*. Lo demás sólo se anota y el dinero lo devuelves tú: si pagó en línea, desde tu cuenta de Mercado Pago o de Stripe; con tarjeta en la terminal de Avoqado, sólo en la terminal (ahí se anota solo); en efectivo, de la caja; de otra forma, por donde pagó.

## Pasos

1. En *Ventas* › *Transacciones*, abre el pago. Toca el botón ⋯ y luego *Emitir reembolso*.
2. Elige *Reembolsar productos* y marca los productos (con varias piezas, ajústalas con − y +), o *Reembolsos por importe* y escribe el importe («1,200» son mil doscientos).
3. Por productos, toca *Reembolsar productos*. Si sale *Reabastecer existencias*, deja marcados sólo los que regresan al inventario y toca *Reabastecer existencias*, o toca *Omitir*.
4. En *Motivo del reembolso*, elige el motivo. Si sale *Incluir propina en el reembolso*, revísala: marcada, el reembolso también toca la propina, y puede venir ya marcada.
5. Toca *Reembolsar* (o *Anotar reembolso*). Si sale «Reembolso emitido», «Reembolso anotado» o «Reembolsado a la tarjeta», ya quedó.

## Problemas frecuentes

- El importe del producto ya trae su parte del cobro por servicio en porcentaje. El de monto fijo se devuelve por importe; y si ya regresaste servicio por importe, lo demás también.
- Si se pagó en varios cobros, dice cuánto sale de cada uno; si uno fue con tarjeta en la terminal, hazlo en el POS.
- Si no ves *Emitir reembolso*, pídele al dueño el permiso «Realizar reembolsos» (de la máquina de efectivo, el de reembolsar en efectivo). Sale apagado si ya se reembolsó todo o sale «No pudimos cargar esta información…».
- El botón se prende hasta elegir el motivo. Si sale «Escribe el importe con números…», corrígelo. Por importe, no puede pasar del máximo que dice junto a él.
- Si después de tocar el botón sale «Reembolso sin confirmar», «No tienes permiso para emitir reembolsos…» o cualquier otro error, no lo repitas ni le pidas a otra persona que lo haga: el reembolso pudo quedar en un primer intento. Pide que lo revise una persona del equipo de Avoqado.
- Si la venta trae un paquete de la tienda, sale «Lo del paquete se devuelve en la venta, con «Devolver paquete»» y aquí sólo se devuelve lo demás. Toca *Ir a la venta* y *Devolver paquete* en su renglón; pide «Realizar reembolsos» y «Eliminar paquetes y reembolsar compras». Si no ves *Ir a la venta*, pídele al dueño «Ver pedidos». Si se pagó con tarjeta en la terminal, devuélvelo ahí y luego toca *Retirar el paquete* (no devuelve dinero).
- Si sale «La app ya ajustó este pedido…» o «…ya lo retiró la app…», espera un día: entra solo. Si no, repítelo.
- Si sale «Devuelve este pago desde Pedidos en línea para que regrese a la tarjeta del cliente.», no se reembolsa aquí.
- Si sale «Este pago se hizo en línea al reservar: se devuelve desde la reservación (deshaz la llegada y cancélala), no desde la caja.», es su depósito. Abre la reservación, toca *Deshacer llegada* (si la cuenta ya tiene otro cobro, primero se reembolsa ese) y cancélala: sigue tus reglas de *Cancelación*. Si el depósito era más que la cuenta, no devuelvas la diferencia por tu cuenta.
- Si sale «Este anticipo se pagó en línea. Devuélvelo desde la cita, con «Devolver anticipo».», hazlo en la cita.
