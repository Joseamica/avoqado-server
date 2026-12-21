---
title: Dividir la cuenta en el POS Android
description: Divide el cobro de una venta del carrito en el POS Android por producto, en partes iguales o por monto.
product: android
category: cobro
task: dividir-la-cuenta
requiredPermissions:
  - payments:create
money: true
versionMin: 2.25.14
sourceRepo: avoqado-android
sourceRef: 64c05b18b94c069f5d3afa42fd8fb12fa4db7f42
deviceTested: 2026-11-18
keywords:
  - dividir cuenta
  - dividir importe
  - pagar por separado
  - partes iguales
  - por producto
  - monto personalizado
---

## Antes de empezar

En el carrito de *Cobrar*, usa *Dividir importe* para cobrar por separado. Para una cuenta de *Mesas*, abre la mesa y toca *Pagar*. Escribe la parte en *Monto de este pago* y elige la forma. Para cobrar esa parte y dejar abierta la mesa, toca *Cobrar abono*. Para liquidarla, elige cómo se paga todo hasta que *Por pagar* llegue a $0.00 y toca *Finalizar cobro*.

## Pasos

1. Con los productos en el carrito, toca el botón de tres puntos (*Opciones de sección*) y luego *Dividir cuenta*; o, en la pantalla del cobro, toca *Dividir importe*.
2. Elige *Por producto*, *Partes iguales* o *Monto personalizado*.
3. Por producto: marca los productos de este pago y toca *Confirmar selección*.
4. Partes iguales: ajusta el *Número de personas* y toca *Dividir en … partes*.
5. Monto personalizado: escribe el *Monto a cobrar* y toca *Cobrar …*.
6. Cobra esa parte como siempre y toca *Venta nueva*: lo que falta queda en el carrito. Cóbralo con *Cobrar* (puedes volver a dividirlo). En *Partes iguales*, al volver a dividir sale *Faltan por pagar* con las que quedan.

## Problemas frecuentes

- Si en *Partes iguales* vuelve a salir *Número de personas* en vez de *Faltan por pagar*, lo que se debe cambió (pidieron algo más u otra caja cobró) o saliste de la mesa: pon cuántas personas faltan y sigue.
- Si tu versión es anterior a la 2.25.81, después de cada cobro el *Número de personas* empieza otra vez en 2: ajústalo a las que faltan.
- En una mesa, si en *Acciones* › *Dividir la cuenta* › *En partes iguales* sale «Hay pagos preparados sin registrar…», toca *Pagar*, regístralos o quítalos, y luego divide la cuenta.
- Con un solo renglón en la venta no sale *Por producto*: usa *Partes iguales* o *Monto personalizado*.
- Si la venta lleva una membresía, sale «Las membresías se cobran en un solo pago…»: cóbrala por separado o quítala del carrito para dividir.

## Sin internet

Sin conexión, al dividir sale «Dividir necesita conexión con Avoqado. Cobra todo junto o espera a que vuelva la conexión.».
