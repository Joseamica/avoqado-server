---
title: Reembolsar una venta en el POS Android
description: Reembolsa una venta cobrada desde Ventas en el POS Android, por productos o por importe.
product: android
category: reembolsos
task: reembolsar-venta
requiredPermissions:
  - payments:pos-section
  - payments:refund
money: true
versionMin: 2.25.32
sourceRepo: avoqado-android
sourceRef: 044ce2086a6941be45388437d03f2e436560eb6b
deviceTested: 2026-11-18
keywords:
  - reembolso
  - reembolsar
  - devolver dinero
  - devolución
  - emitir reembolso
  - reembolsar el cobro por servicio
  - cancelar cobro
  - devolver con
  - la app ya ajustó este pedido
---

## Antes de empezar

*Emitir reembolso* sale si tienes permiso para reembolsar. Si no lo tienes y el negocio usa el PIN de gerente, al tocarlo se pide el PIN de un gerente.

## Pasos

1. En *Ventas*, toca la venta y luego *Emitir reembolso*.
2. Elige *Reembolsar productos* (antes *Reembolsar artículos*) y marca los productos (si uno tiene varias piezas, se marcan todas; ajústalas con *Menos* y *Más*), o *Reembolsos por importe* y escribe el importe.
3. Si sale *Reabastecer existencias*, marca sólo los productos que sí regresaron al inventario.
4. Si sale *Incluir propina en el reembolso*, revísala: marcada, también se devuelve propina, y puede venir ya marcada. En *Motivo del reembolso*, elige el motivo.
5. Si sale *Reembolsar con* (en versiones anteriores, *Devolver con*), elige cómo devuelves el dinero. Si dice *Este cobro fue con tarjeta*, toca *Abrir en la terminal* y que ahí confirmen el reembolso con la tarjeta.
6. Si no, toca *Reembolsar* con el importe.

## Problemas frecuentes

- El importe del producto ya trae su parte del cobro por servicio en porcentaje ($300 con 10 % = $330). El de monto fijo se devuelve por importe; y si ya regresaste servicio por importe, lo demás también. Si al elegir productos sale «Lo elegido suma…» (en versiones anteriores, «El importe supera lo disponible»), valen más que lo que queda en ese cobro: quita productos o, si la cuenta se pagó con varios cobros, reembólsalos desde el que alcance. Si ninguno alcanza, reembolsa en total lo que valen, y nada más, sin propina: primero los cobros que digan *Abrir en la terminal*, con ese botón; lo que falte, en *Reembolsos por importe* de los demás, con *Incluir propina* apagada. Si dice «De este cobro ya no queda venta por reembolsar» y la cuenta se pagó con varios cobros, hazlo desde otro. Si «El importe supera lo disponible» sale en *Reembolsos por importe*, escribe un importe menor.
- Si el botón no se prende, arriba de él dice qué falta (por ejemplo, «Elige el motivo del reembolso.»).
- Si dice que sólo se registra («Esto sólo lo registra…» o «Tú le haces la transferencia; aquí sólo queda registrado.»), el POS no mueve el dinero: se lo devuelves tú por ese medio. Lo pagado dentro de Uber Eats, Rappi u otra app lo devuelve la app, no tú (aunque una versión anterior del aviso te lo pida): si aún no lo hace, que el cliente lo pida ahí.
- Si se pagó con tarjeta en un pedido en línea, se reembolsa en el panel, en *Ventas* › *Historial de ventas*: así regresa a la tarjeta.
- En un pedido de una app de reparto (Uber Eats), si sale «La app ya ajustó este pedido…» o «Ese producto ya lo retiró la app…», no se registró nada: ese descuento entra solo, no lo repitas. Si al día siguiente no aparece y la app sí te lo descontó, vuelve a intentarlo. Si la app te descontó otro producto, elígelo en *Reembolsar productos*; si tampoco se puede, pide que lo revise una persona del equipo de Avoqado.
- Reembolsar en efectivo un cobro que no fue en efectivo pide otro permiso. Si no lo tienes, debajo de *Reembolsar con* dice si un gerente lo autoriza con su PIN o si tiene que hacerlo él desde su usuario.

## Sin internet

Si sale «Sin conexión: no se pudo confirmar el reembolso. Antes de repetirlo, revisa en Ventas si ya aparece.», no lo repitas hasta revisar la venta en *Ventas*.
