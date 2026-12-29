---
title: Contestar «¿Qué pasó en la caja?» por un anticipo o depósito sin usar en el panel
description: El cliente ya pagó en línea y no se le ha descontado: di en su cita si falta cobrarle, si ya le cobraron o si no vino.
product: dashboard
category: reservaciones
task: anticipo-sin-usar
requiredPermissions:
  - reservations:read
  - reservations:update
featureCode: RESERVATIONS
gateKind: FEATURE
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: a125e679331d702bbb093079c2b13438a46e6944
browserTested: 2026-12-28
keywords:
  - anticipo sin usar
  - depósito sin usar
  - qué pasó en la caja
  - me pagó el anticipo y no se descontó
  - le cobré completo y ya había dado anticipo
  - ya le cobré sin marcar su llegada
  - no vino y pagó anticipo
  - le cobré completo y ya había pagado depósito al reservar
---

## Antes de empezar

Reservaciones es para los negocios que tienen incluida esa función. La pregunta sale en la cita, desde ese día, cuando el cliente ya pagó (su depósito al reservar o el anticipo que le pidió tu equipo, en línea o en la caja) y todavía no se le descuenta de una cuenta. Contesta quien tiene permiso para editar reservaciones; *Le cobramos todo*, y decidir sobre el dinero de quien no vino, piden además permiso para cancelarlas.

## Pasos

1. En *Reservaciones* › *Resumen*, toca la cita. Arriba dice «Depósito sin usar: $… · ¿Qué pasó en la caja?», o «Anticipo sin usar…» si lo pidió tu equipo.
2. Si ya llegó y falta cobrarle, toca *Todavía no le cobramos*: se marca su llegada y su cuenta sale con ese dinero descontado. Se cobra en la tablet, en Windows o en la terminal, en *Cuentas por cobrar*.
3. Si en la caja ya se lo restaron, toca *Le cobramos sólo lo que faltaba*: se marca su llegada y no se cobra ni se devuelve nada.
4. Si en la caja pagó la cuenta completa, toca *Le cobramos todo* y confírmalo: lo que pagó en línea se le regresa a su tarjeta.
5. Si no llegó, toca *No vino*, elige si se le devuelve o te lo quedas y confírmalo: la cita queda en *No se presentó*.

## Problemas frecuentes

- *No me sale «Le cobramos todo»* y dice que los dejó en la caja: si hay que devolvérselos, se hace en el punto de venta, desde su cita.
- *No sé cuál elegir*. Con un servicio de $800 y $300 de anticipo: si en la caja pagó $500, es *Le cobramos sólo lo que faltaba*; si pagó $800, es *Le cobramos todo*; si no ha pagado, es *Todavía no le cobramos*.
- *Sólo tengo terminal*. La cuenta que se abre al marcar la llegada no sale en la terminal. No toques *Todavía no le cobramos*: cóbrale ahí sólo lo que falta y contesta *Le cobramos sólo lo que faltaba*.
- Si falta más de una hora para la cita, *Todavía no le cobramos* pregunta antes: confírmalo sólo si el cliente ya está ahí.
- Si dice «Pide a un gerente que conteste» o «Si ya le cobraron todo, pide a un gerente que conteste.», a tu usuario le falta ese permiso.
- Si dice «Su cuenta … se abrió sin descontar el depósito.» (o «el anticipo») y todavía no le cobras, toca *Deshacer llegada* y vuelve a marcarla. Si ya le cobraste, contesta si fue sólo lo que faltaba o todo.
- Si dice «Su llegada quedó marcada, pero no se abrió su cuenta…», vuelve a tocar *Todavía no le cobramos*.
- *Es una mesa sin servicio*: no se le abre cuenta. Descuéntaselo en la caja y contesta *Le cobramos sólo lo que faltaba*.
- *Pagó todo al reservar*: no pregunta, porque ya no debe nada. Cuando llegue, toca *Marcar llegada*.
- *Contesté mal*: si sale *Deshacer llegada*, tócalo y la pregunta regresa. Si marcaste *No vino* y sí llegó, toca *Sí llegó*. Una devolución ya no se deshace.
- Si la vas a cancelar, o ya quedó en *No se presentó* sin decidir, contesta «¿Qué hacemos con sus $…?» en la misma reservación.
- Mientras nadie conteste, el sistema no la marca sola en *No se presentó*: 15 minutos después de la hora avisa a quien puede contestar.
