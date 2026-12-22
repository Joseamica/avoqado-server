---
title: Vender varias tarjetas de regalo en una sola venta en el POS Windows
description: En Vender tarjeta, agrega otra tarjeta con su monto y su entrega, o quita una, antes de cobrar la cuenta de tarjetas.
product: windows
category: tarjetas-de-regalo
task: vender-varias-tarjetas-de-regalo
requiredPermissions:
  - giftCards:sell
money: true
versionMin: 2.25.22
sourceRepo: avoqado-android
sourceRef: ce4ad5c0e4718de77c7d77a5036ee12f0c71150f
deviceTested: 2026-12-22
keywords:
  - vender varias tarjetas de regalo
  - agregar otra tarjeta
  - quitar tarjeta de la venta
  - dos tarjetas de regalo
  - varias gift cards
---

## Antes de empezar

Es la misma pantalla de *Vender tarjeta* (en *Cobrar* › *Atajos* › *Tarjeta de regalo*), con el carrito vacío: las tarjetas se venden en su propia cuenta. Vender pide el permiso de vender tarjetas de regalo.

Con el PIN de gerente prendido, quien puede consultar tarjetas pero no venderlas también puede: un gerente pone su código una sola vez, por el total de todas. En una versión del POS que todavía no lo pide, *Vender tarjeta* sale apagado: las vende alguien con el permiso.

## Pasos

1. En *Vender tarjeta*, llena la *Tarjeta de regalo 1*: su monto (o *Otro monto*) y cómo la entregas.
2. Toca *Agregar otra tarjeta*: sale *Tarjeta de regalo 2*, con su propio monto, su entrega y *Para (opcional)*.
3. Para sacar una de la venta, toca *Quitar tarjeta* debajo de ella.
4. Si alguna va por WhatsApp o correo, llena *De parte de*.
5. Toca *Cobrar …* arriba (dice el total de todas): se abre la cuenta de las tarjetas. Toca otra vez *Cobrar …* y cóbrala como siempre.

## Problemas frecuentes

- *Quitar tarjeta* sólo sale cuando hay más de una tarjeta en la venta.
- *Agregar otra tarjeta* se apaga al llegar a 20 tarjetas en una venta.
- Si sale «El total debe quedar debajo de …», la venta pasa del tope por compra: quita una tarjeta o baja un monto.
- Si sale «Entre … y …» debajo de un monto, ese monto está fuera de los límites del negocio.
- Si sale «Obligatorio con WhatsApp o correo», escribe *De parte de*.
- Si después de poner el código cambias un monto o quitas una tarjeta, el total ya es otro y el POS pide el código otra vez.

## Sin internet

- Si aparece «Sin conexión: las tarjetas de regalo necesitan internet», no se puede vender hasta que vuelva la conexión.
