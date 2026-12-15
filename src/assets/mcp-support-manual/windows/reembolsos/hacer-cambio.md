---
title: Hacer un cambio de producto en el POS Windows
description: Cambia en el POS Windows un producto de una venta cobrada por otro; la diferencia se cobra o se devuelve.
product: windows
category: reembolsos
task: hacer-cambio
requiredPermissions:
  - payments:refund
money: true
versionMin: 2.25.81
sourceRepo: avoqado-android
sourceRef: 440dfac2453b074f3500b39765d36147b608401a
deviceTested: 2026-11-18
keywords:
  - cambio
  - cambio de talla
  - cambiar producto
  - devolución por cambio
  - cambio parejo
  - diferencia
  - la pistola no hace nada en cambio
  - escanear en cambio
---

## Antes de empezar

*Cambio* sale en la venta sólo si el negocio tiene prendidos los cambios y tienes permiso para reembolsar, o el negocio usa el código de encargado.

## Pasos

1. En *Ventas*, toca la venta y luego *Cambio*.
2. En la lista de productos, toca lo que se lleva la clienta. Para encontrarlo, escribe en *Buscar productos* o dispara la pistola a su etiqueta (sin el cursor dentro de un campo): sale en la lista y lo tocas. Si la ventana está angosta, luego abre el resumen con el botón de abajo.
3. En el resumen, en *REGRESA*, marca lo que regresa (se marca una pieza, o la promoción completa; agrega piezas con *Aumentar cantidad*) y elige su *Motivo*.
4. Si sale *Vuelve al inventario*, déjala marcada sólo si la pieza se puede volver a vender (con *Defecto* se desmarca sola). Lo que se lleva sale en *SE LLEVA*; para quitarlo, toca su X.
5. Abajo del resumen dice la diferencia: toca *Cobrar …*, *Reembolsar …* (antes decía *Devolver …*) o *Hacer cambio parejo*.
6. Si te pide cómo se paga o se devuelve la diferencia, elige la opción. Al terminar sale «¡Cambio hecho!» y puedes tocar *Imprimir*.

## Problemas frecuentes

- Si disparas la pistola y no sale nada, la app está en una versión anterior a la 2.25.81: actualízala o da clic en el ícono de escanear antes de cada disparo. Si el código se escribió junto a otro texto en *Buscar productos*, bórralo y dispara otra vez. Si sale «No hay productos para esta búsqueda», revisa que el producto tenga ese código en su SKU o en su GTIN.
- Si devuelves la diferencia con *Transferencia*, el POS sólo registra el cambio: la transferencia se la haces tú.
- Devolver en efectivo la diferencia de un cobro hecho con otro medio pide otro permiso. Sin él, *Efectivo* sale apagado con «Reembolsar en efectivo un cobro con otro medio necesita permiso de un encargado»; si el negocio usa el código de encargado, dice «Necesitarás que un encargado autorice el reembolso en efectivo con su código.».

## Sin internet

Sin conexión, *Cambio* no se puede usar: sale «El cambio necesita conexión».
