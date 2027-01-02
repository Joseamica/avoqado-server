---
title: Dar fiado y cobrarlo después en el POS Android
description: Deja una venta a deber a nombre de un cliente con Pagar después, cóbrala cuando pague y mira cuánto te debe cada quien, en el POS Android.
product: android
category: cobro
task: pagar-despues
requiredPermissions:
  - orders:create
  - orders:read
  - payments:create
  - customers:read
money: true
deviceTested: 2026-12-30
sourceRepo: avoqado-android
sourceRef: 6b99798b8a57f743f4973967d332362362dbb6cd
keywords:
  - fiado
  - dar fiado
  - cuanto me debe cada quien
  - dejar a deber
  - cobrar lo fiado
  - pagar despues
  - venta a credito
  - me quedo a deber
  - cuentas por cobrar
  - cliente que paga despues
  - apuntar lo que debe un cliente
  - quien me debe
  - ya me pago lo que debia
  - cobrar una venta pendiente
---

## Antes de empezar

Sí, puedes dar fiado: la venta se guarda a nombre del cliente con *Pagar después* y la cobras cuando pague. Cuánto te debe cada quien, sumado, se ve en el panel web; el POS sólo enseña cada cuenta por separado.

## Pasos

1. En *Cobrar*, con los productos ya en la venta, abre la pestaña *Atajos* y toca *Pagar después* (si no lo ves, baja la lista).
2. Toca *Seleccionar cliente* y elígelo. Si es otro, *Cambiar cliente*. El *Total a diferir* es lo que queda a deber.
3. Toca *Continuar*. Al salir «¡Venta enviada a pagar después!», quedó guardada: no la captures otra vez.
4. Cuando el cliente pague, entra a *Más* › *Cuentas* y toca el filtro *Abiertas*.
5. Abre su cuenta: desde la versión 2.25.88, debajo del folio dice de quién es; adentro siempre dice *Cliente*. Revisa el folio, el nombre y el importe.
6. Toca *Cobrar* con el importe y cobra como siempre: efectivo, terminal u otra forma.

## Ver cuánto te debe cada quien

En el panel web, *Reportes* › *Cuentas por cobrar*, si tu puesto lo puede ver. También en *Clientes* › *Todos los Clientes*, con el filtro *Con Saldo Pendiente*.

Cobra desde el POS o la terminal, no con *Liquidar Saldo* del panel: ese botón anota todo como efectivo. Y no uses los dos.

## Problemas frecuentes

- No ves *Cuentas* en *Más*: puede estar escondida. Préndela en *Más* › *Ajustes* › *Personalizar menú* y toca *Guardar*.
- No puedes buscar al cliente, o sale «No tienes permiso para cobrar. Pídeselo a tu gerente.»: a tu puesto le falta ese permiso.
- «La tarjeta de $… de esta venta quedó sin confirmar. …»: mira la terminal antes de tocar *Continuar*. Si dice que se aprobó, no la dejes a deber ni la cobres otra vez.
- «Esta venta ya tiene un cobro parcial: cobra primero su saldo pendiente. …»: ya cobraste una parte desde el carrito, y lo que falta no se puede dejar a deber.
- No encuentras la cuenta: *Buscar por folio...* sólo busca el número, no el nombre. En la terminal, *Cuentas por cobrar* sí busca por nombre o teléfono.
- «La venta de … no se pudo dejar para después: quedó en Carritos guardados.»: todavía no está a deber. Ábrela ahí y repítelo.
- «Esta venta ya se dejó para pagar después.»: ya está; no la repitas.
- «No hay productos válidos para crear la orden»: la venta sólo lleva *Otro importe*, y hasta la versión 2.25.87 así no se puede dejar a deber. Si ese importe es de un producto del catálogo, quítalo, agrega el producto y revisa el total. Si no, cóbralo de una vez.
- «Los paquetes se cobran en el momento: no se pueden dejar para pagar después.»: cobra el paquete aparte.
- Si pagó sólo una parte, la cuenta sigue en *Abiertas* con lo que falta.

## Sin internet

«Sin conexión: la cuenta de … quedó guardada en el aparato y se sube sola.» No la vuelvas a capturar. Si la venta trae un cupón o un premio de sellos, espera la conexión o quítalo. Un descuento que autoriza un gerente tampoco se puede poner sin internet.

Desde la versión 2.25.88, si entra otra persona antes de que suba, sube igual a nombre de quien la dejó. Si el servidor no la acepta, queda en *Operaciones por revisar* con el motivo y «La hizo …»: ahí un gerente toca *Pasar a carritos guardados* para cobrarla o volver a dejarla a deber.
