---
title: La mesa sigue abierta y ya la pagaron en el POS Windows
description: Qué revisar cuando una mesa sale ocupada aunque el cliente ya pagó, para no cobrarle dos veces, en el POS Windows.
product: windows
category: mesas
task: mesa-pagada-que-sigue-abierta
requiredPermissions:
  - tables:read
  - orders:read
  - payments:read
featureCode: TABLE_SERVICE
gateKind: FEATURE
money: true
sourceRepo: avoqado-android
sourceRef: 03ba45a3463274a471a2ac0b4e0110635053d3d9
keywords:
  - mesa abierta y ya la pagaron
  - la mesa sigue ocupada
  - la mesa no se cierra
  - no se libera la mesa
  - liberar mesa
  - cerrar una mesa ya pagada
  - mesa atorada
  - ya cobre y la mesa sigue abierta
  - la mesa sale con saldo y ya pagaron
  - cobre con pago rapido y la mesa sigue abierta
  - esta cuenta ya esta pagada libera la mesa
  - mesa fantasma
  - quitar una mesa pagada
---

## Antes de empezar

No la cobres otra vez. El POS no tiene un botón para liberar la mesa: se libera sola cuando todas sus cuentas quedan pagadas. Si sigue ocupada, falta que suba el pago, hay otra cuenta en la mesa o el cobro no entró en ella.

## Pasos

1. En *Mesas*, toca la mesa. Si el botón dice *Ya pagada*, el pago está guardado y falta subirlo: al volver el internet se libera sola. No hagas nada más.
2. Si arriba dice *Cuenta 1 de 2*, tócalo y revisa cada cuenta: la mesa sigue ocupada hasta que se paguen todas.
3. Mira si dice *Ya pagado* y *Por pagar*. Si hay un abono, sólo falta lo que dice *Por pagar*: cobra eso, no el total.
4. Si no dice *Ya pagado*, en *Ventas* busca un cobro por ese importe y a esa hora. Si tu puesto no tiene «Ventas», pídeselo a un gerente.
5. Si el cobro sí está ahí, se hizo aparte, por ejemplo con *Pago rápido* en la terminal. No lo registres otra vez en la mesa: la venta saldría dos veces. Avísale a un gerente.
6. Un gerente que ya vio ese cobro la cierra en *Acciones* › *Cancelar cuenta*: elige el motivo y toca *Sí, cancelar cuenta*.

## Antes de cancelar la cuenta

Cancelarla no devuelve el dinero ni toca el cobro que ya se hizo aparte. Los productos de esa mesa quedan como cancelados, no como vendidos. Si no encuentras el cobro, no la canceles ni la cobres: que el gerente revise el comprobante con el cliente.

## Problemas frecuentes

- «Esta cuenta ya está pagada. Libera la mesa o cámbiate a otra cuenta.»: no la cobres. Regresa a *Mesas*, espera unos segundos y vuelve a entrar. Si con internet sigue ocupada, avisa a soporte con el número de la mesa.
- «Esta cuenta ya está pagada y la mesa ya quedó libre. Regresa al plano.»: ya quedó.
- «Esta mesa ya se pagó: no la cobres otra vez.»: otro aparato la cobró. Regresa a *Mesas*.
- «Esperando que suba el pago anterior»: hay un pago en camino; espera.
- «Esta mesa tiene un cobro por revisar: no la vuelvas a cobrar todavía. …»: un gerente lo ve en *Operaciones por revisar*.
- Para que no pase, cobra la mesa desde *Pagar* y no con *Pago rápido*: así el pago cierra la cuenta.

## Sin internet

«Esta cuenta ya está pagada: falta subirla. Se sube sola cuando vuelva la conexión; no la cobres otra vez.» Otro aparato puede ver la mesa ocupada mientras tanto: avísales.
