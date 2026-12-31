---
title: Revisar por qué no salen horarios para reservar en línea en el panel
description: Pon los días y horas en que tu negocio recibe reservas en línea y revisa por qué tus clientes no ven horarios: aviso mínimo, personal o mesas.
product: dashboard
category: reservaciones
task: por-que-no-salen-horarios-en-linea
requiredPermissions:
  - reservations:read
featureCode: RESERVATIONS
gateKind: FEATURE
sourceRepo: avoqado-web-dashboard
sourceRef: f31542d15f5d9920d1e132fa9ef71a629f0447ed
keywords:
  - no salen horarios
  - no pueden agendar en línea
  - reservar en línea
  - horario de reservaciones
  - cambiar mis horarios para que reserven en línea
  - disponibilidad
  - cierro a las 2 de la mañana
  - horario después de medianoche
  - este negocio no recibe reservas en línea por ahora
  - no hay servicios disponibles
  - no pueden reservar mesa en línea
  - una hora no sale en mi página
  - llegaron más reservas de las que caben
  - cuánto dura una mesa reservada
  - este horario ya no está disponible
  - algunos servicios o complementos cambiaron
  - la duración cambió
  - no me sale ajustes de reservaciones
  - no veo el botón del reloj
---

## Antes de empezar

Reservaciones es para los negocios que tienen incluida esa función. *Reservaciones* › *Ajustes* › *General* y el botón *Editar disponibilidad* le salen a quien tiene el permiso *Configurar reservaciones*: de fábrica, gerente, administrador y dueño. Si no los ves, pídeselo a uno de ellos.

## Pasos

1. En *Reservaciones* › *Ajustes* › *General*, revisa que *Habilitar reservaciones online* esté prendido. Si cambias algo, toca *Guardar Cambios*.
2. En *Reservaciones* › *Calendario*, toca el botón del reloj (*Editar disponibilidad*) › *Calendario recurrente*: el día tiene que estar marcado y con horario. Toca *Listo* para guardarlo.
3. El *Aviso mínimo*, en *Ajustes* › *General*, quita los horarios de cita que empiezan antes de ese tiempo. Y un horario de cita sale sólo si el servicio completo cabe antes de que cierre ese horario del día.
4. En la pestaña *Citas*: con *Personal disponible* en *Capacidad para citas*, o con *Permitir que el cliente elija profesionista*, un horario de cita sale sólo si alguien del personal está libre para ese servicio.
5. En un restaurante, bar o café, una hora sale sólo si queda libre una mesa donde quepa el grupo. En *Configuración* › *Mesas y plano*, cada mesa debe decir para cuántas *Personas* es: con *Sin dato* no cuenta.
6. Para clases, los horarios en línea son los de las clases que ya están creadas y salen en el *Calendario*.

## Problemas frecuentes

- «Este negocio no recibe reservas en línea por ahora.» o «No hay servicios disponibles» en tu página de reservas: tu restaurante no tiene mesas dadas de alta ni un *Máximo por horario*, o agenda por personal y no tiene servicios. Si tienes servicios o clases activos, tu página ofrece eso y no mesas.
- Quedan mesas y la hora no sale: *Máximo por horario*, en *Ajustes* › *General*, es cuántas reservaciones aceptas a la misma hora. Al llegar a ese número, esa hora deja de salir en línea.
- Cada mesa queda ocupada 2 horas hasta 4 personas, 2 horas y media hasta 6 y 3 horas de 7 en adelante. Se cambia en *Duración de la mesa*, en *Ajustes* › *General* (si no la ves, todavía no llega a tu panel). Se puede llegar hasta una hora antes de que cierres.
- Tu página ofreció una mesa con gente sentada: abre la cuenta de quien llega sin reservar en cuanto se siente, o sube *Aviso mínimo* a 2 horas.
- Un grupo grande no ve ninguna hora: en línea sólo caben grupos hasta tu mesa más grande. Para juntar mesas, apúntalo tú.
- Recepción sí puede apuntar de más: al crear la reservación, escribe la hora aunque no salga en *Horarios disponibles* y toca *Guardar así*. Esa reservación, aunque sea de un evento, también ocupa lugar en línea.
- Al cliente que cambia su horario desde su liga sólo le salen las horas donde cabe su grupo. Si la mesa que le pusiste está ocupada a la hora nueva, su reservación queda sin mesa: asígnale otra.
- El personal de cada servicio y su horario se revisan en *Profesionistas por servicio* y *Horario del profesionista*, en la pestaña *Citas*. Para verlos se necesita permiso para ver el menú y el equipo.
- Si cierras después de la medianoche, escríbelo tal cual en *Editar disponibilidad*: viernes de 18:00 a 02:00. Debajo sale «Viernes: cierra a las 2:00 del sábado». En tu página, quien elige el viernes ve también esas horas de la madrugada, aunque el sábado esté cerrado. En el *Calendario* del panel salen el sábado, que es su fecha.
- Si *Listo* está apagado, lee el aviso rojo: un horario se encima con otro, o abre y cierra a la misma hora, o a un día le falta una hora («Jueves: falta una hora»). Pon la hora que falta o quita ese horario.
- «Este horario ya no está disponible»: otra persona ganó esa hora o la última mesa, o cambiaste tu horario mientras ella reservaba. Que elija otra de la lista, que ya sale corregida.
- Si su página dice «Algunos servicios o complementos cambiaron. Revisa tu cita.» o «La duración cambió», cambiaste cuánto dura ese servicio mientras ella reservaba. Que elija otra vez la hora: la lista ya sale con la duración nueva y sus servicios siguen puestos.
- Un solo día no sale, o sale con otras horas: míralo en *Editar disponibilidad* › *Cambio único*, en *Días con su propio horario*. *Quitar* lo regresa a tu horario de la semana.
