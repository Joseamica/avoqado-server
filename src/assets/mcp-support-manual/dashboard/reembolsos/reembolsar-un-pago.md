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
sourceRef: 2be5686e1983ad1413de6ad94fa9f4782b631910
browserTested: 2026-11-12
keywords:
  - reembolso
  - reembolsar
  - devolver dinero
  - devolución
  - emitir reembolso
  - reembolsar el cobro por servicio
  - reembolso en el panel
  - no me deja reembolsar el anticipo
  - reembolsar el depósito de una reservación
  - devolver el anticipo después del check-in
  - pagado en línea
  - la app ya ajustó este pedido
---

## Antes de empezar

Necesitas permiso para reembolsar. Si el pago fue con tarjeta bancaria, el reembolso del panel no le regresa el dinero a la tarjeta.

## Pasos

1. En *Ventas* › *Transacciones*, abre el pago. Arriba del detalle, toca el botón ⋯ y luego *Emitir reembolso*.
2. Elige *Reembolsar productos* y marca los productos (con varias piezas se marcan todas las que quedan; ajústalas con − y +), o *Reembolsos por importe* y escribe el importe.
3. Por productos, toca *Reembolsar productos*. Si sale *Reabastecer existencias*, deja marcados sólo los que regresan al inventario y toca *Reabastecer existencias*, o toca *Omitir*.
4. En *Motivo del reembolso*, elige el motivo. Si sale *Incluir propina en el reembolso*, revísala: marcada, el reembolso también toca la propina, y puede venir ya marcada.
5. Toca *Reembolsar*. Si sale «Reembolso emitido», ya quedó.

## Problemas frecuentes

- El importe del producto ya trae su parte del cobro por servicio en porcentaje ($300 con 10 % = $330). El de monto fijo, o lo que no quepa en ese cobro, se devuelve por importe; y si ya regresaste servicio por importe, lo demás también.
- *Emitir reembolso* sale apagado si el pago ya se reembolsó completo, o si no cargaron sus reembolsos (sale «No pudimos cargar esta información. Inténtalo de nuevo.»).
- *Reembolsar* se prende hasta elegir el motivo. Por importe, además, el importe no puede pasar del máximo que dice junto a él; si te pasas, sale «El importe excede el máximo reembolsable».
- Si después de tocar *Reembolsar* sale «Reembolso sin confirmar», «No tienes permiso para emitir reembolsos…» o cualquier otro error, no lo repitas ni le pidas a otra persona que lo haga: el reembolso pudo quedar en un primer intento. Pide que lo revise una persona del equipo de Avoqado.
- Si el pago es de una venta con un paquete de la tienda, sale «Lo del paquete se devuelve en la venta, con «Devolver paquete»» y *Reembolsos por importe* sólo deja devolver lo demás. El dinero del paquete no se devuelve aquí: toca *Ir a la venta* (o ábrela en *Ventas* › *Historial de ventas*) y toca *Devolver paquete* en el renglón del paquete; pide los permisos «Realizar reembolsos» y «Eliminar paquetes y reembolsar compras». Si no ves *Ir a la venta* ni *Historial de ventas*, te falta el permiso «Ver pedidos»: pídeselo al dueño o a un administrador. Si se pagó con tarjeta en la terminal, se devuelve en la terminal y luego se toca *Retirar el paquete* (no devuelve dinero).
- Si sale «La app ya ajustó este pedido…» o «…ya lo retiró la app…», espera un día: entra solo. Si no, repítelo.
- Si sale «Devuelve este pago desde Pedidos en línea para que regrese a la tarjeta del cliente.», ese pago no se reembolsa aquí; *Ver la cuenta* abre su cuenta.
- Si sale «Este depósito se pagó en línea. Devuélvelo en el panel, desde su cita, con «Devolver depósito». Si su cuenta ya tiene otro cobro, primero reembolsa ese cobro.», es el depósito que el cliente pagó al reservar (en *Transacciones* es «Otro», sin empleado ni dispositivo). Abre la reservación, toca *Deshacer llegada* (si la cuenta ya tiene otro cobro, primero se reembolsa ese) y cancélala: sigue tus reglas de *Cancelación*. Si el depósito era más que la cuenta, no devuelvas la diferencia por tu cuenta.
- Si sale «Este anticipo se pagó en línea. Devuélvelo en el panel, desde su cita, con «Devolver anticipo». Si su cuenta ya tiene otro cobro, primero reembolsa ese cobro.», lo pidió tu equipo: hazlo en la cita.
