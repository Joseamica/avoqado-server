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
sourceRef: 9e5fed38e866cbceb7a3151d9f536b87c20c6172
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
  - cambiar quién atiende una cita
  - falta decir quién atiende
  - la atendió otra estilista
  - cambiar quién atendió una cita que ya llegó
  - la comisión salió a nombre de otra persona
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
- Un servicio nuevo no ofrece horas en línea hasta que le hagas el paso 1. En esa pantalla sale en amarillo cuáles faltan.

## Problemas frecuentes

- ¿Dice «Puedes ver estas reglas; cambiarlas pide «Configurar reservaciones»…»? Te falta ese permiso: te lo da el dueño en *Configuración* › *Roles y permisos*. Si el paso 2 ya está como debe, no lo necesitas: pon el horario.
- ¿Sale «Falta decir quién atiende: …» con nombres de servicios? Nadie los tiene asignados: haz el paso 1 con cada uno y vuelve a tocar *Guardar Cambios*.
- ¿Sale «Falta decir quién atiende 3 citas próximas»? Son citas que ya tenías sin nadie. Ahí mismo sale la lista: toca *Asignar* en cada una, elige a la persona y toca *Guardar*. Cuando diga «Listo: ya puedes guardar los cambios», toca *Guardar Cambios*. Si una dice «Ya llegó», espera a que termine su cita.
- ¿Quieres cambiar quién atiende una cita? Abre la cita y, en *Personal asignado*, toca *Cambiar*. La hora y el precio quedan igual, y a la clienta no se le avisa.
- ¿Ya llegó y la atendió otra persona? Haz lo mismo, aunque la cita ya esté completada: su cuenta pasa a esa persona y, si pagas comisión a quien atiende, al cobrarla es suya. La comisión de lo que ya había pagado, como un anticipo, no cambia. Si *Cambiar* no sale y dice «La cuenta … ya se cerró», ya se cobró y no se mueve: tómalo en cuenta al pagarles o, si usas *Pago al personal*, agrega un ajuste a cada una. Si dice «La cuenta se separó o se juntó con la …», tampoco se cambia.
- ¿Sale «Esa persona ya tiene otra a esa hora: …. Toca «Completar» en ésta y vuelve a cambiarla.»? Hazlo así: una cita completada ya no aparta la hora.
- ¿Sale «Necesitas permiso para actualizar el menú y guardar esta asignación.»? Pídele al dueño que haga el paso 1.
- ¿Siguen cayendo citas en su día libre? Revisa los pasos 1 y 2, servicio por servicio, y que hayas tocado los tres botones: *Guardar Cambios*, *Guardar asignación* y *Guardar horario*.
- ¿Al agendar sale «El profesionista no está disponible en ese horario»? Esa persona no trabaja a esa hora o ya está ocupada: elige otra hora u otra persona.
- ¿Sale «Necesitas permiso para actualizar el equipo y guardar este horario.»? Pídele a quien administra el negocio que te dé el permiso para editar al equipo.
- ¿Sale «Un profesionista puede tener como máximo 30 excepciones por fecha.»? Borra las que ya pasaron.
