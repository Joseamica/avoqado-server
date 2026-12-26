---
title: Deshacer una llegada marcada por error en el panel
description: Regresa una reservación a como estaba antes de marcar la llegada y cancela la cuenta que se abrió al llegar, si sigue sin cobrar.
product: dashboard
category: reservaciones
task: deshacer-llegada
requiredPermissions:
  - reservations:update
featureCode: RESERVATIONS
gateKind: FEATURE
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 6d4b55f05366307e73883001a49fee0ef5917a98
browserTested: 2026-12-22
keywords:
  - deshacer llegada
  - deshacer check-in
  - marqué la llegada por error
  - le di check-in a otra clienta
  - quitar el check-in
  - no me deja deshacer la llegada
  - no se deshizo la llegada
  - cancelar una cita que ya tiene check-in
---

## Antes de empezar

Reservaciones es para los negocios que tienen incluida esa función. Para deshacer una llegada necesitas permiso para editar reservaciones, el mismo de *Marcar llegada*.

## Pasos

1. En *Reservaciones* › *Resumen*, toca la reservación para abrirla.
2. Toca *Deshacer llegada*.
3. En la ventana que sale, revisa el nombre y la hora, y toca otra vez *Deshacer llegada*: sale «Llegada deshecha» y la reservación regresa a como estaba.

## Problemas frecuentes

- Si al marcar la llegada sale «…no se abrió su cuenta», toca *Deshacer llegada* y vuelve a marcarla.
- Si al llegar se abrió su cuenta y sigue sin cobrar, también se cancela: el aviso dice cuál («Se canceló su cuenta RES-….»). Lo que pagó en línea se queda en la reservación y vuelve a salir la pregunta «¿Qué pasó en la caja?», salvo que haya pagado todo al reservar.
- *Deshacer llegada* no sale en una reservación completada, en una llegada que corrigió un *No se presentó* ni en la de un pase como TotalPass o Wellhub.
- Si sale «No se deshizo la llegada», no cambió nada y abajo dice por qué.
- Si dice «Su cuenta ya tiene un cobro: mientras lo tenga, la llegada no se puede deshacer.», revisa si la persona sí vino: entonces la llegada está bien. Si ese cobro también fue un error, primero reembólsalo.
- Si dice «Su cuenta … ya no trae sólo lo de la reserva: mientras siga así, la llegada no se puede deshacer.», alguien le agregó o le quitó algo: *Ver cuenta* la abre.
- Si dice «Su cuenta se separó o se juntó con otra (…): mientras siga así, la llegada no se puede deshacer.», déjala así: ahí puede haber cosas de otra persona. La reservación se puede completar.
- Si dice «… Para deshacerla te falta el permiso «Cancelar cuentas sin cobrar».», la llegada la marcó otra persona o la clienta en el kiosco: que la deshaga quien la marcó, o pide ese permiso al dueño o a un administrador.
