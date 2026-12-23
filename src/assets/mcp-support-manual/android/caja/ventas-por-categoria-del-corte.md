---
title: Ver e imprimir las ventas por categoría en el corte de caja en el POS Android
description: El corte de caja del POS Android trae cuánto se cobró de cada categoría, en la pantalla y en el papel, sin permiso de reportes.
product: android
category: caja
task: ventas-por-categoria-del-corte
requiredPermissions:
  - payments:read
  - cash-drawer:pos-section
  - payments:create
money: true
versionMin: 2.25.85
sourceRepo: avoqado-android
sourceRef: 9d543ef837c50ef32e5be7b67ed55a82aa947d82
deviceTested: 2026-12-22
keywords:
  - ventas por categoría en el corte
  - cuánto vendí de cada categoría
  - imprimir ventas por categoría
  - ventas por departamento
  - el cajero no ve los reportes
  - corte con categorías
  - no suma igual que ventas netas
  - ventas sin producto
  - importe libre en el corte
  - unidades por categoría
  - categorías por kilo
---

## Antes de empezar

*Caja* en *Más* sale a quien su puesto le da «Usar «Caja» y «Cierre del día» en el punto de venta» (de fábrica: cajero, gerente, administrador y dueño). No hace falta «Ver reportes» ni prender nada.

## Pasos

1. En *Más*, toca *Caja*. Para un corte ya cerrado, toca *Historial* y ábrelo; al cerrar la caja sale solo.
2. Baja a *Ventas por categoría*: cada renglón trae la categoría, sus unidades y lo que se cobró de ella, ya con descuentos y sin propina.
3. Abajo, el *Total* es el mismo que *Ventas netas* de ese corte.
4. Toca *Imprimir corte*: el papel trae el bloque «VENTAS POR CATEGORÍA».
5. Para verlo sin cerrar la caja, toca *Corte parcial*. Si tu puesto cuenta a ciegas, ahí dice «Se revelan al cerrar la caja.» y sale completo al cerrar.

## Qué son los renglones de abajo

- *Ventas sin producto (importe libre)*: lo cobrado con un monto escrito a mano, sin producto.
- *Cargos por servicio* y *Devoluciones*: van aparte, no dentro de cada categoría.
- *Sin categorizar*: productos que no tienen categoría en el menú.

## Problemas frecuentes

- Si dice «No suma igual que «Ventas netas»…», no es un faltante y el corte no cambia: vuelve a abrirlo y compara el *Total*.
- Si dice «Suma todas las formas de pago, no sólo el efectivo.», faltó el desglose por forma de pago: toca *Reintentar* o vuelve a imprimirlo.
- En una categoría que se vende por kilo, las unidades son las veces que se pesó, no los kilos, igual que en *Más* › *Informes*.
- Si una mesa dio un abono en un corte y terminó de pagar en otro, cada producto se cuenta en el corte del cobro que lo pagó, y el importe de sus categorías se reparte en proporción. El total de cada corte es exacto.
- Si desde la terminal se le aumenta la cantidad a un producto que ya estaba en una cuenta con abono, esas piezas se cuentan en el corte del abono.
- No es igual a *Ventas por categoría* de *Más* › *Informes*: ésa va por fechas y suma las cuentas; la del corte suma sólo lo que se cobró en esa caja.

## Sin internet

La caja se cierra y se imprime igual. Si dice «No se pudieron consultar las ventas por categoría. Tu corte no cambia.», toca *Reintentar* cuando vuelva la conexión, o vuelve a imprimir el corte desde *Historial*.
