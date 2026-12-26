---
title: Contestar «¿Qué pasó en la caja?» por un anticipo sin usar en el POS Android
description: El cliente ya pagó en línea y no se ha descontado: di en su cita si falta cobrarle, si ya le cobraste o si no vino.
product: android
category: reservas
task: anticipo-sin-usar
requiredPermissions:
  - reservations:read
  - reservations:update
featureCode: RESERVATIONS
gateKind: FEATURE
money: true
versionMin: 2.25.88
sourceRepo: avoqado-android
sourceRef: 7d6ae5220613c443e2a39336672e5baa336ab036
deviceTested: 2026-12-25
keywords:
  - anticipo sin usar
  - depósito de la reserva sin usar
  - qué pasó en la caja
  - me pagó el anticipo y no se descontó
  - le cobré completo y ya había dado anticipo
  - ya le cobré sin marcar su llegada
  - no vino y pagó anticipo
  - todavía no le cobramos
  - le cobramos sólo lo que faltaba
  - le cobramos todo
  - regresar el anticipo
  - contesté mal lo del anticipo
  - su cuenta se abrió sin descontar el anticipo
  - no se abrió su cuenta
  - ya contestaron
  - el banco rechazó la devolución
  - pide a un gerente que conteste
  - el anticipo sin internet
---

## Antes de empezar

Desde la versión 2.25.88, la pregunta sale en la cita, desde ese día, cuando el cliente ya pagó en línea (el anticipo que le pidió tu equipo o el depósito de su reserva: la tablet le dice «anticipo» a los dos) y todavía no se descuenta de una cuenta. Contesta quien tiene permiso para editar reservaciones; *Le cobramos todo* pide además permiso para cancelarlas.

## Pasos

1. En *Calendario*, toca la cita. Arriba dice «Anticipo sin usar: $… · ¿Qué pasó en la caja?».
2. Si ya llegó y falta cobrarle, toca *Todavía no le cobramos*: se marca su llegada y su cuenta sale con el anticipo descontado. Cóbrala ahí mismo con *Cobrar $…*; si está en una mesa, en *Mesas*.
3. Si en la caja ya le restaste el anticipo, toca *Le cobramos sólo lo que faltaba*: se marca su llegada y no se cobra ni se devuelve nada.
4. Si en la caja pagó la cuenta completa, toca *Le cobramos todo* y confírmalo: su anticipo se le regresa a su tarjeta.
5. Si no llegó, toca *No vino* y confírmalo: la cita queda en *No se presentó*. Si se le devuelve o se lo queda el negocio, lo contesta un gerente en el panel.

## Problemas frecuentes

- *No sé cuál elegir*. Con un servicio de $800 y $300 de anticipo: si en la caja pagó $500, es *Le cobramos sólo lo que faltaba*; si pagó $800, es *Le cobramos todo*; si no ha pagado, es *Todavía no le cobramos*.
- Si falta más de una hora para la cita, *Todavía no le cobramos* pregunta antes: confírmalo sólo si el cliente ya está ahí.
- Si dice «Pide a un gerente que conteste» o «Si ya le cobraron todo, pide a un gerente que conteste.», a tu puesto le falta ese permiso.
- Si dice «Su cuenta … se abrió sin descontar el anticipo.» y todavía no le cobras, toca *Deshacer llegada* y vuelve a marcarla. Si ya le cobraste, contesta si fue sólo lo que faltaba o todo.
- Si dice «Su llegada quedó marcada, pero no se abrió su cuenta…», vuelve a tocar *Todavía no le cobramos*.
- Si dice «Ya contestaron…», otra persona contestó antes y tu respuesta no cambió nada.
- *Contesté mal*: si sale *Deshacer llegada*, tócalo y la pregunta regresa. Si marcaste *No vino* y sí llegó, toca *Sí llegó*. Una devolución ya no se deshace.
- *¿Ya se le regresó?* Abajo, en *Anticipo*, mira el *Estado*: «Devolución en proceso», «Devuelto» o «Ya se descontó en la caja». «Retenido» es que se lo quedó el negocio. Si abajo dice *Depósito*, míralo mejor en el panel: aquí puede seguir en «Pagado». Si dice «El banco rechazó la devolución. Avoqado ya lo está revisando: no le digas que ya la tiene», espera: no hace falta contestar otra vez.
- Si está pagando su anticipo con la cita abierta en tu pantalla, la pregunta sale sola en menos de un minuto. El anticipo no se pide desde la caja.

## Sin internet

- Las respuestas salen apagadas, con «Sin conexión: para contestar qué pasó con el anticipo necesitas internet. Inténtalo cuando regrese.».
- Si la conexión falla justo al contestar, sale «Sin conexión: no sabemos si se guardó. Revisa la reserva.»: al volver, la cita dice cómo quedó. Si la pregunta sigue ahí, contesta lo mismo otra vez: no se devuelve dos veces.
