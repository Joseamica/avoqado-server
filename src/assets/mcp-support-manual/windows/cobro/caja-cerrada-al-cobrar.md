---
title: Cobrar cuando la caja del aparato está cerrada en el POS Windows
description: Si la caja de este aparato está cerrada, el POS pide abrirla antes de cobrar; la venta sigue sola al abrir y nada se cobra si no se abre.
product: windows
category: cobro
task: caja-cerrada-al-cobrar
requiredPermissions:
  - payments:create
money: true
versionMin: 2.25.84
sourceRepo: avoqado-android
sourceRef: 88ce27e99d5f0cf424487753b5ac3b4572f8590a
deviceTested: 2026-12-22
keywords:
  - me pide abrir caja al cobrar
  - abrir caja
  - caja cerrada
  - no me deja cobrar
  - me salió Cambió el turno de caja
  - cambió el turno de caja
  - la caja aún no llega al servidor
  - fondo sin lo cobrado antes de abrir
---

## Antes de empezar

Con la app en la versión 2.25.84 o más nueva, cada aparato cobra su efectivo en la caja que tiene en el panel. Si esa caja está cerrada, el POS la pide antes de cobrar; si el aparato tiene la caja «Ninguna», cobra sin pedirla. Abrirla es para quien tiene «Usar «Caja» y «Cierre del día» en el punto de venta» (de fábrica: cajero, gerente, administrador y dueño). Pasa igual al vender una tarjeta de regalo y en un *Cambio*.

## Pasos

1. En *Cobrar*, con los productos en la venta, toca *Cobrar* con el total; si la ventana está angosta, primero toca *Ver carrito*.
2. Si la caja de este aparato está cerrada, sale «Abrir caja «…»» con el nombre de la caja. Todavía no se creó la venta ni se cobró nada.
3. Escribe el fondo del cajón en *Monto inicial ($)* y toca *Abrir caja*. Si el botón dice «Revisando…», espera unos segundos.
4. Al abrir, el cobro sigue solo con el mismo total: termínalo como siempre.
5. Si cierras la hoja sin abrir, no se cobra nada y la venta queda como estaba.

## Problemas frecuentes

- Si la hoja dice «Hoy ya se cobraron $… en efectivo en esta caja antes de abrir…», el campo dice «Fondo (sin los $…)»: escribe sólo el fondo, porque lo cobrado antes se suma solo.
- Si sale *Caja cerrada* con «La caja «…» está cerrada. Pide a un gerente o a la cajera que la abra.», tu puesto no puede abrirla: toca *Entendido* y pide que la abran. No se cobró nada.
- Si al cobrar una mesa sale «Cambió la caja. Revisa la preparación.» (en versiones anteriores, «Cambió el turno de caja…»), no se cobró nada: alguien cerró la caja mientras preparabas el pago. Vuelve a cobrar: se registra una sola vez, en la caja nueva.
- Si sale «No se pudo abrir la caja. Intenta de nuevo.», vuelve a tocar *Abrir caja*.

## Sin internet

La hoja sale igual y la caja se abre en el aparato: la venta sigue y todo se envía solo al volver la conexión. En un *Cambio*, si sale «La caja aún no llega al servidor», la caja quedó abierta en el aparato pero el cambio necesita que llegue: revisa la conexión y vuelve a intentarlo.
