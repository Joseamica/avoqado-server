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
sourceRepo: avoqado-web-dashboard
sourceRef: 23e5ef1a4e57a3d4e43fc6f71a6e364c391fa11d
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

Sí: cada persona puede tener sus propios días y horas para citas. La pantalla le abre al dueño, a los administradores, a los gerentes y a quien tenga el permiso *Configurar reservaciones*, que hace falta para cambiar *Capacidad para citas* (paso 2). Las citas que ya tenía agendadas no se mueven solas: reagéndalas tú. Este horario es el de las citas, no el del reloj checador ni el de su turno de trabajo.

## Pasos

1. En la barra lateral, abre *Reservaciones* › *Ajustes* › *General* y toca la pestaña *Citas*.
2. En *Capacidad para citas*, elige *Personal disponible* y toca *Guardar Cambios*, arriba. ¿Ya lo tienes así, o tienes prendido *Permitir que el cliente elija profesionista*? Con uno de los dos basta: sigue.
3. Baja a *Horario del profesionista* y, en *Profesionista*, elige a la persona.
4. Prende *Usar horario semanal propio*. Apaga los días que no trabaja (por ejemplo *Martes*; queda en *Cerrado*) y pon sus horas en los demás.
5. ¿Es sólo por unas fechas? Toca *Agregar excepción*, pon *Fecha inicial* y *Fecha final* y, en *Tipo*, elige *Ausencia* u *Horario especial*.
6. Toca *Guardar horario*. Sale «Horario del profesionista guardado».

## Cómo funciona

- Con *Usar horario semanal propio* apagado, esa persona atiende en el horario del negocio.
- Sin ninguna de las dos opciones del paso 2, su horario no limita las citas. Con una de ellas cambian las citas de todo tu equipo: sólo se ofrecen horas en que alguien que da ese servicio puede atender.
- Para que sólo ciertas personas den un servicio, usa *Profesionistas por servicio*, ahí mismo.

## Problemas frecuentes

- ¿Dice «Puedes ver estas reglas; cambiarlas pide «Configurar reservaciones»…»? Te falta ese permiso: te lo da el dueño en *Configuración* › *Roles y permisos*. Si el paso 2 ya está como debe, no lo necesitas: pon el horario.
- ¿Le siguen agendando en su día libre? Revisa el paso 2 y que hayas tocado los dos botones: *Guardar Cambios* y *Guardar horario*.
- ¿Al agendar sale «El profesionista no está disponible en ese horario»? Esa persona no trabaja a esa hora o ya está ocupada: elige otra hora u otra persona.
- ¿Sale «Necesitas permiso para actualizar el equipo y guardar este horario.»? Pídele a quien administra el negocio que te dé el permiso para editar al equipo.
- ¿Sale «Un profesionista puede tener como máximo 30 excepciones por fecha.»? Borra las que ya pasaron.
