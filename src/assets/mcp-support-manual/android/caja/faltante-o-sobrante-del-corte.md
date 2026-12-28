---
title: Revisar un faltante o sobrante del corte de caja en el POS Android
description: Cómo calcula el corte del POS Android el efectivo esperado, y por qué puede salir un faltante o sobrante que no es real.
product: android
category: caja
task: faltante-o-sobrante-del-corte
requiredPermissions:
  - payments:read
  - cash-drawer:pos-section
  - payments:create
money: true
sourceRepo: avoqado-android
sourceRef: 96063bea93a74153d4e9ee9712bb5eb972450f72
deviceTested: 2026-12-17
keywords:
  - faltante
  - sobrante
  - descuadre de caja
  - corte de caja
  - efectivo esperado
  - conteo real
  - no cuadra la caja
  - sobrante igual al gasto
  - fondo para mañana
  - ingresos y egresos
  - retiro no registrado
  - entrada no registrada
  - faltante por lo cobrado antes de abrir
---

## Antes de empezar

*Caja* en *Más* sale a quien su puesto le da «Usar «Caja» y «Cierre del día» en el punto de venta» (de fábrica: cajero, gerente, administrador y dueño). El *Efectivo esperado* es el *Monto inicial* más las *Ventas en efectivo* y las *Entradas de efectivo*, menos los *Retiros de efectivo* y los *Reembolsos en efectivo*; lo cobrado con tarjeta no entra. El *Sobrante* o *Faltante* es el *Conteo real* menos el *Efectivo esperado*.

## Pasos

1. En *Más*, toca *Caja* y luego *Historial*.
2. Toca el corte que quieres revisar para abrir su *Corte de caja*.
3. Revisa el *Conteo real*: es lo que se escribió al cerrar, y debe ser lo que quedó dentro del cajón con el fondo, no el efectivo cobrado ni lo que se retiró.
4. Para tenerlo en papel, toca *Imprimir corte*.

## Problemas frecuentes

- Si el papel del corte dice «Incluye $… cobrados antes de abrir la caja» y el *Faltante* es por esa misma cantidad, no falta dinero: al abrir se contó también en el *Monto inicial*, y el sistema ya lo había sumado. La próxima vez, escribe sólo el fondo, sin lo ya cobrado.
- Si al cerrar se dejó fondo para mañana, el *Conteo real* es todo lo que había antes de retirar, y debajo salen *Fondo para mañana* y *Retiro calculado*.
- Si aparece «¿Contaste lo que quedó dentro del cajón?» al cerrar, lo escrito es igual a lo que se acaba de retirar o al efectivo cobrado en esa caja: con *Volver a contar* se corrige antes de cerrar.
- Si al cerrar con *Dejar fondo para mañana* dice «Escribiste $…, que es justo el fondo.», se escribió sólo el fondo: cuenta todo el cajón, también la venta del día, y el POS dice cuánto retirar.
- Si en el panel está prendido *Corte que cuadra con el banco*, los cobros salen separados en *Lo deposita Avoqado* y *Otras formas de pago* (desde la versión 2.25.81); eso no cambia el *Efectivo esperado* ni el faltante.
- Si en *Movimientos* hay un renglón en gris y tachado, *Entrada no registrada* o *Retiro no registrado*, se hizo sin internet y el sistema no lo aceptó al volver: no cuenta en el *Efectivo esperado*. Si ese dinero sí entró o salió del cajón, la entrada sale como *Sobrante* y el retiro como *Faltante* (desde la versión 2.25.81; antes el aparato lo seguía contando y su corte no coincidía con el del panel).

## Sin internet

- Si aparece «Sin conexión: este corte sólo cuenta lo cobrado en este aparato…», pueden faltar reembolsos o cobros hechos desde el panel o la terminal: vuelve a abrirlo con conexión.
