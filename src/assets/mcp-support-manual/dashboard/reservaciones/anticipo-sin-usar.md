---
title: Contestar «¿Qué pasó en la caja?» por un anticipo sin usar en el panel
description: El cliente pagó su anticipo y no se ha descontado: di en su cita si falta cobrarle, si ya le cobraron o si no vino.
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
sourceRef: 9b018c52b6c58a1fd94fd398b6d935bf48f42028
browserTested: 2026-12-25
keywords:
  - anticipo sin usar
  - qué pasó en la caja
  - me pagó el anticipo y no se descontó
  - le cobré completo y ya había dado anticipo
  - ya le cobré sin marcar su llegada
  - no vino y pagó anticipo
  - no me deja cancelar una cita con anticipo
---

## Antes de empezar

Reservaciones es para los negocios que tienen incluida esa función. La pregunta sale en la cita, desde ese día, cuando el cliente ya pagó el anticipo que le pidió tu equipo y todavía no se descuenta de una cuenta. Contesta quien tiene permiso para editar reservaciones; *Le cobramos todo* pide además permiso para cancelarlas.

## Pasos

1. En *Reservaciones* › *Resumen*, toca la cita. Arriba dice «Anticipo sin usar: $… · ¿Qué pasó en la caja?».
2. Si ya llegó y falta cobrarle, toca *Todavía no le cobramos*: se marca su llegada y su cuenta sale con el anticipo descontado. Se cobra en la tablet, en Windows o en la terminal, en *Cuentas por cobrar*.
3. Si en la caja ya le restaron el anticipo, toca *Le cobramos sólo lo que faltaba*: se marca su llegada y no se cobra ni se devuelve nada.
4. Si en la caja pagó la cuenta completa, toca *Le cobramos todo* y confírmalo: su anticipo se le regresa a su tarjeta.
5. Si no llegó, toca *No vino* y confírmalo: la cita queda en *No se presentó*.

## Problemas frecuentes

- *No sé cuál elegir*. Con un servicio de $800 y $300 de anticipo: si en la caja pagó $500, es *Le cobramos sólo lo que faltaba*; si pagó $800, es *Le cobramos todo*; si no ha pagado, es *Todavía no le cobramos*.
- *Sólo tengo terminal*. La cuenta que se abre al marcar la llegada no sale en la terminal. No toques *Todavía no le cobramos*: cóbrale ahí sólo lo que falta y contesta *Le cobramos sólo lo que faltaba*.
- Si falta más de una hora para la cita, *Todavía no le cobramos* pregunta antes: confírmalo sólo si el cliente ya está ahí.
- Si dice «Pide a un gerente que conteste» o «Si ya le cobraron todo, pide a un gerente que conteste.», a tu usuario le falta ese permiso.
- Si dice «Su cuenta … se abrió sin descontar el anticipo.» y todavía no le cobras, toca *Deshacer llegada* y vuelve a marcarla. Si ya le cobraste, contesta si fue sólo lo que faltaba o todo.
- Si dice «Su llegada quedó marcada, pero no se abrió su cuenta…», vuelve a tocar *Todavía no le cobramos*.
- *No me deja cancelar la cita*: ya empezó y trae un anticipo sin usar. Contesta primero la pregunta.
- *Contesté mal*: si sale *Deshacer llegada*, tócalo y la pregunta regresa. Si marcaste *No vino* y sí llegó, toca *Sí llegó*. Una devolución ya no se deshace.
- Si no vino, tus reglas de *Cancelación* dicen si te quedas con el anticipo. Si no te lo quedas, toca *Devolver anticipo*.
- Mientras nadie conteste, el sistema no la marca sola en *No se presentó*: 15 minutos después de la hora avisa a quien puede contestar.
