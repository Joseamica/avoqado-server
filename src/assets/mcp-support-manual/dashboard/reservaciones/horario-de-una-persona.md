---
title: Cambiar el horario de una estilista o de alguien de tu equipo para citas en el panel
description: Pon los días y horas en que atiende cada persona, o sus vacaciones, para que en línea no le agenden cuando no está.
product: dashboard
category: reservaciones
task: horario-de-una-persona
requiredPermissions:
  - reservations:read
  - teams:read
  - teams:update
featureCode: RESERVATIONS
gateKind: FEATURE
browserTested: 2026-12-30
sourceRepo: avoqado-web-dashboard
sourceRef: 680ca4ca190ae36d82312b12a98d99ec8bc74ce9
keywords:
  - como cambio el horario de una estilista
  - ella no trabaja los martes que no le agenden
  - horario de una persona
  - día de descanso de mi estilista
  - le agendan cuando no está
  - vacaciones de una estilista
  - bloquear un día a una persona
  - horario de cada barbero
  - que no le pongan citas
  - cambiar el horario del doctor
  - permiso de un día
  - no hay profesionistas disponibles
  - el profesionista no está disponible en ese horario
  - solo trabaja en las tardes
---

## Antes de empezar

Sí: cada persona puede tener sus propios días y horas para citas. La pantalla le abre al dueño, a los administradores, a los gerentes y a quien tenga el permiso *Configurar reservaciones*, que hace falta para el paso 2. Para el paso 1 hace falta permiso para ver y editar el menú: si no lo tienes, pídele al dueño que lo haga. Las citas que ya tenía agendadas no se mueven solas: reagéndalas tú. Este horario es el de las citas, no el del reloj checador ni el de su turno de trabajo.

## Pasos

1. Abre *Reservaciones* › *Ajustes* › *General* › *Citas*. En *Profesionistas por servicio*, elige uno, prende *Limitar a profesionistas seleccionados*, desmarca a quienes no lo dan y toca *Guardar asignación*.
2. Repítelo con todos tus servicios con cita. Después, en *Capacidad para citas*, elige *Personal disponible* y toca *Guardar Cambios*, arriba.
3. Baja a *Horario del profesionista* y, en *Profesionista*, elige a la persona.
4. Prende *Usar horario semanal propio*. Apaga los días que no trabaja (por ejemplo *Martes*; queda en *Cerrado*) y pon sus horas en los demás.
5. ¿Es sólo por unas fechas? Toca *Agregar excepción*, pon *Fecha inicial* y *Fecha final* y, en *Tipo*, elige *Ausencia* u *Horario especial*.
6. Toca *Guardar horario*. Sale «Horario del profesionista guardado».

## Cómo funciona

- Con *Usar horario semanal propio* apagado, esa persona atiende en el horario del negocio.
- En el paso 2 también sirve tener prendido *Permitir que el cliente elija profesionista*: con uno de los dos basta. Sin ninguno, su horario no limita las citas. Con uno cambian las citas de todo tu equipo: sólo se ofrecen horas en que alguien que da ese servicio puede atender.
- Si guardas un servicio sin *Limitar a profesionistas seleccionados*, lo da todo tu equipo de ese momento, hasta la cajera: en el día libre de quien de verdad lo hace se siguen ofreciendo citas, a nombre de otra persona.
- Un servicio nuevo no ofrece horas en línea hasta que le hagas el paso 1. El panel no te avisa.

## Problemas frecuentes

- ¿Dice «Puedes ver estas reglas; cambiarlas pide «Configurar reservaciones»…»? Te falta ese permiso: te lo da el dueño en *Configuración* › *Roles y permisos*. Si el paso 2 ya está como debe, no lo necesitas: pon el horario.
- ¿Al guardar el paso 2 sale «Los siguientes servicios de cita no tienen profesionistas asignados: …»? Trae claves, no nombres. Elige cada servicio en *Profesionistas por servicio*: al que diga «Todo el equipo activo es elegible para este servicio.» hazle el paso 1.
- ¿Sale «Hay citas futuras sin profesionista asignado.»? Cuenta toda cita sin asignar que no ha terminado. Búscalas en *Calendario* › *Agrupar por* › *Personal*, en *Sin asignar*, día por día. En el punto de venta, abre cada una en *Calendario* (si no lo ves: *Más* › *Reservaciones* › *Activar reservas*), toca *Editar* y luego la fila de *Detalles* (dice cuántas personas son); elige a alguien en *Staff asignado*, cierra con la ✕ y toca *Guardar*. La que ya marcaste como llegada no se puede editar: espera a que termine. Después repite el paso 2.
- ¿Sale «Necesitas permiso para actualizar el menú y guardar esta asignación.»? Pídele al dueño que haga el paso 1.
- ¿Siguen cayendo citas en su día libre? Revisa los pasos 1 y 2, servicio por servicio, y que hayas tocado los tres botones: *Guardar Cambios*, *Guardar asignación* y *Guardar horario*.
- ¿Al agendar sale «El profesionista no está disponible en ese horario»? Esa persona no trabaja a esa hora o ya está ocupada: elige otra hora u otra persona.
- ¿Sale «Necesitas permiso para actualizar el equipo y guardar este horario.»? Pídele a quien administra el negocio que te dé el permiso para editar al equipo.
- ¿Sale «Un profesionista puede tener como máximo 30 excepciones por fecha.»? Borra las que ya pasaron.
