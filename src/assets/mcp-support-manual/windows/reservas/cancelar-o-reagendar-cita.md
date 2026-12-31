---
title: Cancelar o reagendar una cita en el POS Windows
description: Cambia la fecha y hora de una cita o cancélala desde el Calendario del POS Windows.
product: windows
category: reservas
task: cancelar-o-reagendar-cita
requiredPermissions:
  - reservations:read
featureCode: RESERVATIONS
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: 90510562962c883f994c07f13b4536f281499e29
deviceTested: 2026-12-28
keywords:
  - cancelar cita
  - cancelé una cita que pagó depósito
  - qué hacemos con sus
  - devolver el depósito al cancelar
  - la cita cambió de hora
  - reagendar cita
  - cambiar la hora de la cita
  - reprogramar
  - mover cita
  - editar cita
  - no puedo cancelar la cita sin internet
  - no me deja reagendar sin internet
  - no sabemos si se guardó
  - editar cita sin internet
  - guardando
  - no me deja cancelar una cita que ya llegó
  - no me sale cancelar la cita
  - no me sale reagendar
  - no me deja cambiar el número de personas de la cita
  - esta reserva ya tiene su cuenta
  - no me sale editar la cita
  - la cita ya está marcada como llegó
  - reagendar no me deja tocar continuar
  - reagendar sale con otra hora
  - cambié la hora de fin y no se guardó
  - no me deja cambiar el fin
  - alargar una cita
  - acortar una cita
  - cambiar cuánto dura la cita
  - ya la habían movido
  - el profesionista no está disponible en ese horario
  - no puedo reagendar una clase
  - muévela a otra clase
  - cambiar de cliente una cita
  - la cita quedó a nombre de otra persona
  - no me deja cambiar el cliente
---

## Antes de empezar

*Calendario* sólo sale si el plan incluye las reservas y están activadas: en *Más*, *Reservaciones*, toca *Activar reservas*. Desde la versión 2.25.88 basta activarlas una vez para todas las cajas de la sucursal; antes, en cada una.

## Pasos

1. En *Calendario*, toca la cita.
2. Para cambiarla (necesitas el permiso de editar reservaciones), toca *Reagendar*, cambia la *Fecha*, el *Inicio* o el *Fin* y toca *Continuar*.
3. Elige el *Tipo de notificación* para avisarle al cliente (puedes escribir un *Mensaje de notificación*) y toca *Reprogramar cita* (en restaurantes, bares y cafeterías, desde la versión 2.25.88, *Reprogramar reserva*).
4. Para cancelarla (necesitas el permiso de cancelar reservaciones), toca *Cancelar*, escribe el *Motivo (opcional)* y toca *Confirmar cancelación*. Si pagó un depósito en línea, antes sale qué pasa con él.

## Problemas frecuentes

- Desde la versión 2.25.88, *Reagendar* abre con la fecha y la hora que ya tiene la cita: si mueves el *Inicio*, el *Fin* se mueve igual, y *Continuar* se prende cuando cambias algo. Si termina después de la medianoche, el *Fin* dice «(día siguiente)». En una versión anterior abre con la fecha de hoy de 10:00 a 11:00: pon la hora y también cuánto dura.
- Para alargar o acortar sólo esa cita, cambia el *Fin* (desde la versión 2.25.88). El precio no cambia. Si el *Fin* sale apagado y dice «Al reagendar, la cita dura lo mismo», o lo cambias y no se guarda, tu versión es anterior: actualiza la app.
- Si sale «El profesionista no está disponible en ese horario», no se guardó: a esa hora ya tiene otra cita, una clase o algo en su calendario, o no trabaja. También cuenta el tiempo de limpieza que lleva el servicio. Elige otra hora o una cita más corta.
- Si sale «Ya la habían movido: ahora es…», no se guardó: otra persona (otra tablet o la computadora) le cambió la hora mientras la tenías abierta. La cita ya se ve con su hora de hoy: si todavía quieres moverla, elige la hora otra vez. También sale al arrastrarla en *Calendario*.
- Si sale «Ya estaba en ese horario: …», la cita ya tenía justo esa hora: otra persona eligió la misma, o tu primer intento sí se guardó. Esta vez no se le mandó otro aviso al cliente.
- *Reagendar* y *Cancelar* sólo salen antes de marcar la llegada del cliente, y si tienes el permiso (en una versión anterior a la 2.25.85 salen en gris). Si la cita ya cambió en otro aparato (otra recepción la canceló o ya marcó la llegada), el botón ya no sale. Si la llegada se marcó por error, toca *Deshacer llegada* (desde la versión 2.25.85) y vuelven a salir.
- La reserva de una clase no se reagenda aquí: desde la versión 2.25.88, *Reagendar* ya no sale y la ficha dice «Es de una clase: se cambia a otra desde el panel, con «Reagendar» en esta reserva.». En *Editar*, su servicio y su hora tampoco se cambian. En una versión anterior sí sale, pero no se guarda nada: hay que moverla a otra clase en el panel.
- *Editar* también sale sólo antes de marcar la llegada (desde la versión 2.25.88). En una versión anterior sí sale después, pero al tocar *Guardar* dice «No se puede cambiar: la cita ya está marcada como «Llegó».» y no se guarda nada. Si la llegada se marcó en otro aparato mientras tenías la cita abierta, al tocar *Editar* sale «Esta cita ya está como «Llegó» y no se puede editar.» («Esta reserva…» en restaurantes, bares y cafeterías). Si hay que corregir algo, toca *Deshacer llegada* (si sale), edítala y vuelve a marcar la llegada.
- Una cita cancelada no se puede volver a abrir.
- La cita quedó a nombre de otra persona: su cliente no se cambia. Cancélala y crea otra con el cliente correcto. En *Editar*, *Cliente* sale fijo y dice «Para cambiar de cliente, cancela esta cita y agenda otra.» (desde la versión 2.25.88). En una versión anterior deja elegir a otro, pero no lo cambia: puede decir que se actualizó, o «Esta reserva no puede cambiar de cliente…». Si es un invitado, ahí sí corriges su nombre, teléfono y correo.
- *Si pagó un depósito al reservar* (desde la versión 2.25.88): a tiempo dice «Se le devuelven $… a su tarjeta.» y no hay nada que elegir. Si es tarde según tus reglas, o la cita ya empezó, pregunta «¿Qué hacemos con sus $…?»: elige *Se le devuelven* o *El negocio se los queda*. Si ya empezó, también sale *Sí vino: ya se los descontamos*. *Confirmar cancelación* se prende al elegir. En una versión anterior no pregunta: ese dinero queda sin decidir y un gerente lo contesta en el panel, en esa reservación.
- Si dice «Ya habían contestado: …», otra persona decidió antes: vale lo que dice el aviso, no lo que elegiste. Para cambiarlo, un gerente lo ve en el panel.
- Si sale «La cita cambió de hora. Revísala antes de cancelarla.» (o «La reserva…»), no se canceló: otra persona la movió. Mira la hora nueva y, si todavía hay que cancelarla, toca *Cancelar* otra vez.
- Los botones que devuelven o retienen dinero se prenden un segundo después de tu último toque, también al elegir otra opción o escribir el motivo: espera sin tocar nada y tócalo una vez.
- Si dice «Dejó $… en efectivo. Después eliges si se le devuelven.» (o «por transferencia»), cancélala: la pregunta queda arriba de esa cita y ahí mismo se le devuelve.
- Si dice «… de anticipo y su cita ya empezó. Primero di qué pasó en la caja», no se canceló: contesta esa pregunta arriba de la cita, o cancélala en el panel.
- Para avisar por WhatsApp necesitas su teléfono. Para avisar por correo necesitas su correo. Si faltan ambos, guarda con «Sin notificación» y avísale por tu cuenta.
- Si en *Editar* cambias cuántas personas son o el servicio y sale «Esta reserva ya tiene su cuenta…», no se guardó nada: esa cuenta seguiría cobrando lo de antes. Para sumar a alguien, crea otra cita para esa persona. Si es menos gente u otro servicio, la cita se queda como está y el cambio va en la cuenta que dice el aviso: si todavía no tiene ningún pago, corrígela ahí; si ya tiene uno, primero se devuelve ese pago (o la parte que toque).

## Sin internet

- Desde la versión 2.25.76, cancelar, reagendar (también arrastrando la cita en *Calendario*) y *Editar* necesitan internet: sin conexión sale «Sin conexión: para cancelarla necesitas internet. Inténtalo cuando regrese.» (o «… para reagendar…»). La cita no cambia y no se guarda nada en la computadora: hazlo otra vez cuando vuelva el internet.
- Desde la versión 2.25.76, si abres *Editar* sin conexión sale «Sin conexión: para editar necesitas internet. Inténtalo cuando regrese.» con *Reintentar*, y *Guardar* sale apagado hasta que se lea la cita.
- Mientras espera la respuesta, el botón (*Reprogramar cita*, *Confirmar cancelación* o *Guardar*) dice «Guardando…» y los demás salen apagados. No se repite solo: aunque la app tenga que volver a mandarlo por dentro (por ejemplo, al renovar la sesión), Avoqado lo guarda una sola vez.
- Si la conexión falla justo en ese momento, sale «Sin conexión: no sabemos si se guardó. Revisa cómo quedó.» y la cita como está en ese momento. Cuando vuelva el internet, abre la cita y, si no cambió, toca el mismo botón otra vez: si el primero sí había llegado, no se aplica dos veces.
- Si al reagendar sale «Ya está cancelada.» o «No quedó en ese horario: así está ahora.» (en una versión anterior a la 2.25.88, «La cita…»), alguien más la cambió mientras tanto (otra tablet o la computadora): revisa la cita como se ve ahora antes de volver a tocar algo.
- En *Editar*, si la conexión falla justo al guardar, sale «No sabemos si se guardó». Desde la versión 2.25.88, al tocar *Entendido* el formulario ya muestra la cita como está guardada: si falta tu cambio, hazlo otra vez y toca *Guardar*. Si todavía no hay internet, dice «Sin conexión…» y sale *Reintentar*: tócalo cuando vuelva; hasta entonces *Guardar* sale apagado. Si dice «Esta cita ya está como «Llegó» y no se puede editar.» («Esta reserva…» en un restaurante), alguien marcó la llegada mientras tanto. En una versión anterior, revisa en el formulario si tu cambio quedó; si no, cámbialo otra vez y toca *Guardar*.
- Si al arrastrar la cita en *Calendario* no se pudo guardar, la ventana para confirmar el cambio se queda abierta con el aviso, el canal y el mensaje que elegiste: toca *Reprogramar cita* otra vez cuando vuelva el internet. Si la cita ya cambió (por ejemplo, ya llegó), *Reprogramar cita* sale apagado.
- En una versión anterior a la 2.25.76, sin internet sale «Sin conexión: … al volver el internet.» (o «Guardado sin conexión» al crear o editar): el cambio quedó guardado en la computadora para mandarse después. Al actualizar, lo que haya quedado guardado así ya no se manda solo: sale en *Operaciones por revisar* con «Se guardó sin internet en una versión anterior: revisa cómo quedó y repítelo si hace falta.» (o «Pudo haber llegado al servidor: revisa la reserva antes de repetirla.»). Abre la cita en *Calendario*, hazlo otra vez sólo si no quedó, y descarta la fila.
