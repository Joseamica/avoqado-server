---
title: Revisar por qué no salen horarios para reservar en línea en el panel
description: Qué revisar en el panel cuando tus clientes no ven horarios para reservar en línea: la reserva en línea, el horario del día, el aviso mínimo y el personal.
product: dashboard
category: reservaciones
task: por-que-no-salen-horarios-en-linea
requiredPermissions:
  - reservations:read
featureCode: RESERVATIONS
gateKind: FEATURE
sourceRepo: avoqado-web-dashboard
sourceRef: b44520502da35463ed44f0f044ef7cfe5cbf82c7
keywords:
  - no salen horarios
  - no pueden agendar en línea
  - reservar en línea
  - horario de reservaciones
  - disponibilidad
  - cierro a las 2 de la mañana
  - horario después de medianoche
  - algunos servicios o complementos cambiaron
  - la duración cambió
  - no me sale ajustes de reservaciones
  - no veo el botón del reloj
---

## Antes de empezar

Reservaciones es para los negocios que tienen incluida esa función. *Reservaciones* › *Ajustes* › *General* y el botón *Editar disponibilidad* le salen a quien tiene el permiso *Configurar reservaciones*: de fábrica, gerente, administrador y dueño. Si no los ves, pídeselo a uno de ellos.

## Pasos

1. En *Reservaciones* › *Ajustes* › *General*, revisa que *Habilitar reservaciones online* esté prendido. Si cambias algo, toca *Guardar Cambios*.
2. En *Reservaciones* › *Calendario*, toca el botón del reloj (*Editar disponibilidad*): el día tiene que estar marcado y con horario. Toca *Listo* para guardarlo.
3. En *Ajustes* › *General*, el *Aviso mínimo* quita los horarios de cita que empiezan antes de ese tiempo a partir de ahora.
4. Un horario de cita sale sólo si el servicio completo cabe antes de que cierre ese horario del día.
5. En *Ajustes* › *General*, pestaña *Citas*: con *Personal disponible* en *Capacidad para citas*, o con *Permitir que el cliente elija profesionista* prendido, una cita sale sólo si alguien del personal está libre.
6. Para clases, los horarios en línea son los de las clases que ya están creadas y salen en el *Calendario*.

## Problemas frecuentes

- El personal de cada servicio y su horario se revisan en *Profesionistas por servicio* y *Horario del profesionista*, en la pestaña *Citas* de *Reservaciones* › *Ajustes* › *General*. Para verlos se necesita permiso para ver el menú y el equipo.
- Si cierras después de la medianoche, escríbelo tal cual en *Editar disponibilidad*: viernes de 18:00 a 02:00. Debajo sale «Viernes: cierra a las 2:00 del sábado». En tu página, quien elige el viernes ve también esas horas de la madrugada, aunque el sábado esté cerrado. En el *Calendario* del panel salen el sábado, que es su fecha.
- Si *Listo* está apagado, lee el aviso rojo: un horario se encima con otro, o abre y cierra a la misma hora, o a un día le falta una hora («Jueves: falta una hora»). Pon la hora que falta o quita ese horario.
- Si una clienta elige una hora y su página dice «Este horario ya no está disponible», otra persona la tomó o cambiaste tu horario mientras ella reservaba. Que elija otra hora de la lista, que ya sale corregida.
- Si su página dice «Algunos servicios o complementos cambiaron. Revisa tu cita.» o «La duración cambió», cambiaste cuánto dura ese servicio mientras ella reservaba. Que elija otra vez la hora: la lista ya sale con la duración nueva y sus servicios siguen puestos.
- El horario de *Editar disponibilidad* se repite todas las semanas. *Cambio único*, para una sola fecha, todavía no se puede usar: dice «Muy pronto».
