---
title: Crear una cita en el panel
description: Agenda una cita para un cliente desde Reservaciones en el panel, con su servicio, fecha y hora.
product: dashboard
category: reservaciones
task: crear-cita
requiredPermissions:
  - reservations:read
  - reservations:create
featureCode: RESERVATIONS
gateKind: FEATURE
sourceRepo: avoqado-web-dashboard
sourceRef: 9b018c52b6c58a1fd94fd398b6d935bf48f42028
keywords:
  - agendar cita
  - nueva reservación
  - apartar una cita
  - reservar a un cliente
  - la cita se quedó guardando
  - no sé si se guardó la cita
  - pedir anticipo al agendar
---

## Antes de empezar

Reservaciones es para los negocios que tienen incluida esa función. Necesitas permiso para ver y para crear reservaciones. Para elegir el servicio necesitas permiso para ver el menú; para buscar al cliente, permiso para ver clientes, y para darlo de alta ahí mismo, permiso para crear clientes.

## Pasos

1. En *Reservaciones* › *Resumen*, toca *Crear* y elige *Cita*.
2. En *Cliente*, busca al cliente y elígelo. Si no existe, elige *+ Crear cliente*: al terminar queda elegido (si no, búscalo y elígelo). Si no lo vas a registrar, escribe su *Nombre del invitado*.
3. En *Servicios y productos*, busca el servicio y elígelo. La *Duración* se llena con la del servicio; si es con cita y no tiene, con la *Duración predeterminada* de tus Ajustes.
4. En *Fecha y hora*, elige el día y la hora. Si salen *Horarios disponibles*, puedes tocar uno; los que dicen «Lleno» ya no tienen lugar.
5. Toca *Guardar*: sale «Reservación creada exitosamente».

## Problemas frecuentes

- Si sale «El nombre es requerido», elige al cliente en *Cliente* o escribe el *Nombre del invitado*. Ese aviso sale antes de mandar la cita.
- Si sale «Este servicio no tiene profesionistas configurados…», falta decir quién da ese servicio. Lo asigna quien puede editar el menú y ver al equipo (de fábrica, gerente, administrador o dueño) en *Ajustes* › *General*, pestaña *Citas*, *Profesionistas por servicio*. Si no te aparece, pídeselo. Ese aviso también sale antes de mandar la cita.
- Mientras se guarda, el botón dice «Guardando…» y no se puede tocar otra vez. Espera: con internet lento puede tardar unos segundos.
- Si sale «No sabemos si la reserva se guardó», se cortó la conexión. Vuelve a tocar *Guardar* sin cambiar nada: si ya se había guardado, no se crea otra.
- Si sale «Tu reserva anterior quizá ya se guardó», cambiaste algo después de un corte. Búscala en *Reservaciones* › *Resumen*; si no está, cierra la ventana y créala de nuevo.
- Si sale «¿Sobre-agendar este horario?», ese horario ya está lleno y la cita todavía no se guarda. Confirma si la quieres de todos modos, o cancela y elige otra hora.
- Si no ves «Pedir anticipo», todavía no está disponible en tu panel: sale en una de las próximas actualizaciones.
- El depósito de tus Ajustes sólo se pide en las reservas que el cliente hace en línea. En la cita que creas aquí lo pides tú: con el servicio elegido, prende *Pedir anticipo*. Si no lo paga, la cita no se cancela.
- Si sale «La cita quedó guardada, pero no se pidió el anticipo…» o «…no supimos si se pidió el anticipo…», no la crees otra vez: ábrela y revísalo en *Anticipo*.
- Si no puedes cambiar la *Duración*, tu negocio agenda por personal o deja que el cliente elija quién lo atiende: la pone el servicio o, si no tiene una, viene de tus Ajustes.
- Si sale «Cambió la duración del servicio», la cita no se guardó: alguien cambió la duración del servicio mientras la creabas. Revisa la hora y toca *Guardar* otra vez.
- Si el botón dice «Buscando horarios…», espera unos segundos: está revisando si la hora está libre.
- Si sale «Las 10:00 no están entre los horarios disponibles» (con la hora que elegiste), tu hora no se borra. Elige otra de la lista o toca *Guardar*: te pregunta «¿Guardar así?». Con *Guardar así* la cita se guarda a esa hora; con *Cambiar* regresas. Si tu negocio agenda por personal y nadie está libre, no se guarda: sale «No hay profesionistas disponibles para este horario».
- Si sale que tu mesa «no está libre a esa hora para esas personas», elige otra mesa u otra hora. Si tocas *Guardar así*, la cita queda sin mesa.
- Si sale «No pudimos cargar los horarios», toca *Reintentar*.
- Si sale «Elige un servicio para ver los horarios disponibles», elige primero el servicio: tu negocio agenda por personal y los horarios dependen de él.
- Si al crear el cliente sale un error, no lo crees otra vez: pudo quedar creado. Pide que lo revise una persona del equipo de Avoqado.
