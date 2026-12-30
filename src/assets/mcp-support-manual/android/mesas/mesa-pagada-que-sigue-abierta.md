---
title: La mesa sigue abierta y ya la pagaron en el POS Android
description: Qué revisar cuando una mesa sale ocupada aunque el cliente ya pagó, para no cobrarle dos veces, en el POS Android.
product: android
category: mesas
task: mesa-pagada-que-sigue-abierta
requiredPermissions:
  - tables:read
  - orders:read
  - payments:read
featureCode: TABLE_SERVICE
gateKind: FEATURE
money: true
deviceTested: 2026-12-30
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

1. En *Mesas*, toca la mesa. Si el botón dice *Ya pagada*, no la cobres: el pago ya quedó o falta que suba. Regresa al plano; si con internet sigue ocupada, sigue con el paso 2 y, si no hay otra cuenta, avisa a soporte.
2. Si arriba dice *Cuenta 1 de 2*, tócalo y revisa cada cuenta: la mesa sigue ocupada hasta que se paguen todas.
3. Si dice *Pagar* o *Por pagar*, eso es lo que falta registrar en esta cuenta. Si el cliente dice que ya pagó, aunque haya un abono, no le cobres: busca antes ese pago (paso 4). Si no, cobra sólo eso.
4. Un gerente compara el comprobante del cliente con *Ventas* (si su puesto tiene «Ventas») y con *Pagos* de la terminal: folio, importe y terminal. Que coincidan la hora y el importe no basta.
5. Si lo cobraron aparte, por ejemplo con *Pago rápido* en la terminal, no lo registres también en la mesa: saldría dos veces. Si sale «¿Lo cobraste en una terminal de Avoqado?», toca *No registrar*.
6. Sólo si ese cobro cubrió toda la cuenta y no se usaron puntos ni premios, el gerente que lo comprobó lee lo de abajo, toca *Acciones* › *Cancelar cuenta*, elige el motivo y confirma. Si no, escribe *persona*.

## Antes de cancelar la cuenta

No la canceles ni la cobres, y escribe *persona* en este chat, con el número de la mesa y el folio a la mano, si:

- El cobro aparte no cubrió toda la cuenta, o no estás seguro de que sea de esta mesa.
- El cliente usó puntos o un premio: al cancelar se le regresan, aunque ya los haya usado.

Cancelarla no devuelve ni cambia el cobro que se hizo aparte. Sus productos quedan cancelados y no salen en tus ventas por producto. Para confirmar, toca *Sí, cancelar cuenta*. Después revisa si la otra venta ya descontó las existencias (un *Pago rápido* no lo hace) y ajusta a mano sólo lo que falte.

## Problemas frecuentes

- «Esta cuenta ya está pagada. Libera la mesa o cámbiate a otra cuenta.»: no la cobres. Regresa a *Mesas*, espera unos segundos y vuelve a entrar. Si con internet sigue ocupada, avisa a soporte con el número de la mesa.
- «Esta mesa ya se pagó: no la cobres otra vez.»: otro aparato la cobró. Regresa a *Mesas*.
- En la pantalla de pago ya se ve el efectivo, pero la mesa sigue ocupada: todavía no se guarda. Falta tocar *Cobrar abono de $…* o *Finalizar cobro*.
- «Esperando que suba el pago anterior»: hay un pago en camino; espera.
- «Esta mesa tiene un cobro por revisar: no la vuelvas a cobrar todavía. …»: un gerente lo ve en *Operaciones por revisar*.
- «Esta cuenta ya tiene pagos registrados y ya no se puede cancelar. …»: la mesa tiene un abono. Escribe *persona* en este chat para que la revisen contigo.
- Para que no pase, cobra la mesa desde *Pagar* y no con *Pago rápido*: así el pago cierra la cuenta.

## Sin internet

«Esta cuenta ya está pagada: falta subirla. Se sube sola cuando vuelva la conexión; no la cobres otra vez.» Otro aparato puede ver la mesa ocupada mientras tanto: avísales.
