---
title: Reagendar una cita en el panel
description: Cambia el día, la hora o cuánto dura una cita ya agendada, desde Reservaciones o arrastrándola en el calendario del panel.
product: dashboard
category: reservaciones
task: reagendar-cita
requiredPermissions:
  - reservations:read
  - reservations:update
featureCode: RESERVATIONS
gateKind: FEATURE
sourceRepo: avoqado-web-dashboard
sourceRef: 8bb859a6fb2c7a5e5e1ba39ad0bae2cbe69dc1cc
browserTested: 2026-12-27
keywords:
  - reagendar cita
  - cambiar la hora de la cita
  - mover cita
  - arrastrar la cita en el calendario
  - alargar una cita
  - acortar una cita
  - cambiar cuánto dura la cita
  - confirmar reagenda sale apagado
  - ya la habían movido
  - el profesionista no está disponible en ese horario
  - no están entre los horarios disponibles
  - ya pasaron
  - no supimos si el cambio quedó
  - sólo sale sin notificación
---

## Antes de empezar

Reservaciones es para los negocios que tienen incluida esa función. Para reagendar necesitas permiso para editar reservaciones. *Reagendar* sale mientras la reservación está pendiente o confirmada. Si es de una clase, ese botón la cambia a otra clase.

## Pasos

1. En *Reservaciones* › *Resumen*, toca la reservación para abrirla y luego toca *Reagendar*.
2. Cambia la *Nueva hora de inicio*: la *Nueva hora de fin* se mueve igual. Para alargar o acortar la cita, cambia la *Nueva hora de fin*.
3. En *Notificar al cliente*, elige cómo avisarle o *Sin notificación*.
4. Toca *Confirmar Reagenda*: sale «Reservación reagendada».
5. También puedes moverla desde *Calendario*: arrástrala a su nueva hora y, en «¿Mover la cita?», elige el aviso y toca *Mover*. Así dura lo mismo.

## Problemas frecuentes

- *Confirmar Reagenda* se prende cuando cambias algo. Si dice «La hora de fin debe ser posterior a la hora de inicio», corrige el fin.
- Cambiar cuánto dura no cambia el precio de la cita.
- En *Notificar al cliente* sólo sale el aviso que le puede llegar: *WhatsApp* si tiene teléfono y *Correo electrónico* si tiene correo. Si sólo sale *Sin notificación*, no tiene ninguno guardado: avísale tú del cambio.
- Si bajo la *Nueva hora de inicio* sale «Las 12:00 no están entre los horarios disponibles.» (con tu hora), casi siempre quien atiende la cita ya está ocupado; también sale fuera de tu horario o si ya está lleno. Elige otra hora. Es sólo un aviso: *Confirmar Reagenda* sigue prendido y al tocarlo se revisa. «Las 10:00 ya pasaron.»: revisa el día y la hora.
- Si sale «El profesionista no está disponible en ese horario», no se guardó: a esa hora ya tiene otra cita, una clase o algo en su calendario, o no trabaja. También cuenta el tiempo de limpieza que lleva el servicio. Elige otra hora o una cita más corta.
- Si sale «Ya la habían movido: ahora es…», no se guardó: otra persona (otra computadora o la tablet) le cambió la hora mientras la tenías abierta. La reservación ya se ve con su hora de hoy: si todavía quieres moverla, toca *Reagendar* otra vez.
- Si sale «Ya estaba en ese horario: …», la reservación ya tenía justo esa hora: otra persona eligió la misma, o tu primer intento sí se guardó. Esta vez no se le mandó otro aviso al cliente.
- Si sale «No supimos si el cambio quedó; puede tardar unos segundos en verse. Revisa la reserva antes de repetirlo.», se cortó la conexión. Espera unos segundos y mira la hora: si no cambió, hazlo otra vez.
- Si la ventana abre con las horas vacías, tu panel es de una versión anterior: recarga la página.
