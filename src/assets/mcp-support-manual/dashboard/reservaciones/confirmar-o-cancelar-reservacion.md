---
title: Confirmar, registrar la llegada o cancelar una reservación en el panel
description: Cambia el estado de una reservación en el panel: confirmarla, hacer o deshacer el check-in, completarla, marcar No Show o cancelarla.
product: dashboard
category: reservaciones
task: confirmar-o-cancelar-reservacion
requiredPermissions:
  - reservations:read
featureCode: RESERVATIONS
gateKind: FEATURE
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 152d895b45f752d57ebc0d25656cb698422e66aa
browserTested: 2026-12-07
keywords:
  - cancelar reservación
  - confirmar cita
  - check-in de la cita
  - no se presentó
  - no show
  - devolución del depósito
  - devolución en proceso
  - la devolución está tardando
  - no supimos si el cambio quedó
  - la cita no aparece
  - ya reservó por la página y no veo su cita
  - el horario sale ocupado pero no hay cita
  - pago obligatorio al reservar
  - cobró los extras por adelantado
  - cuánto se cobra al reservar
  - cita pendiente esperando pago
  - deshacer llegada
  - marqué la llegada por error
  - le di check-in a otra clienta
  - quitar el check-in
---

## Antes de empezar

Reservaciones es para los negocios que tienen incluida esa función. Para confirmar, hacer o deshacer el check-in, completar o marcar No Show necesitas permiso para editar reservaciones; para cancelar, permiso para cancelarlas. Cada botón sale según el estado de la reservación.

## Pasos

1. En *Reservaciones* › *Resumen*, toca la reservación para abrirla.
2. Si está pendiente, toca *Confirmar*: sale «Reservación confirmada».
3. Cuando el cliente llegue, toca *Check-in*. Al terminar, toca *Completar*. Si marcaste el *Check-in* por error, toca *Deshacer llegada* y confírmalo con *Deshacer llegada*.
4. Si una reservación confirmada no llegó, toca *Marcar No Show* y confírmalo con *Marcar No Show*: mientras se guarda, el botón dice «Marcando…».
5. Para cancelarla, toca *Cancelar* y luego *Confirmar Cancelación*: mientras se guarda, el botón dice «Cancelando…»; al terminar sale «Reservación cancelada».

## Problemas frecuentes

- *Cancelar* sale mientras la reservación está pendiente o confirmada. Con el *Check-in* hecho, primero toca *Deshacer llegada*.
- *Deshacer llegada* regresa la reservación a como estaba antes del *Check-in*. Si al llegar se abrió su cuenta y sigue sin cobrar, también se cancela: sale «Llegada deshecha» con «Se canceló su cuenta RES-….». El anticipo pagado en línea se queda en la reservación. No sale en una reservación completada, en una llegada que corrigió un *No Show* ni en la de un pase como TotalPass o Wellhub.
- Si sale «No se deshizo la llegada», no cambió nada y abajo dice por qué. Con «Su cuenta ya tiene un cobro: mientras lo tenga, la llegada no se puede deshacer.», revisa si la persona sí vino: entonces la llegada está bien; si ese cobro también fue un error, primero reembólsalo. Con «Su cuenta … ya no trae sólo lo de la reserva: mientras siga así, la llegada no se puede deshacer.», alguien le agregó o le quitó algo: *Ver cuenta* la abre. Con «Su cuenta se separó o se juntó con otra (…): mientras siga así, la llegada no se puede deshacer.», déjala así: ahí puede haber cosas de otra persona, y la reservación se puede completar. Con «… Para deshacerla te falta el permiso «Cancelar cuentas sin cobrar».», la llegada la marcó otra persona o la clienta en el kiosco: que la deshaga quien la marcó, o pide ese permiso al dueño o a un administrador.
- Si la reservación tenía depósito o usó créditos de un paquete, al cancelarla se aplican las reglas de *Cancelación* de tu negocio. No le prometas una devolución al cliente: si pregunta por ella, pide que lo revise una persona del equipo de Avoqado.
- Si se va el internet al tocar *Confirmar Cancelación*, la ventana se cierra, la reservación se vuelve a cargar y sale «No supimos si el cambio quedó; puede tardar unos segundos en verse. Revisa la reserva antes de repetirlo.». Espera unos segundos y vuelve a abrir la reservación: si dice *Cancelada*, sí quedó. Si sigue igual, vuelve a cancelarla: no se devuelve ni se descuenta nada dos veces.
- Si sale otro error, la ventana sigue abierta con su mensaje. Si no se resuelve, pide que lo revise una persona del equipo de Avoqado.
- Si el depósito ya estaba pagado y se devuelve, en la reservación, en *Depósito*, sale *Reembolso*: «En proceso: se termina sola» quiere decir que el reembolso ya se pidió y se termina solo; no hace falta hacer nada. Si dice «No se pudo reembolsar», debajo sale el motivo: pide que lo revise una persona del equipo de Avoqado. Si al dueño le llega el aviso «El reembolso del depósito de … está tardando», Avoqado la sigue intentando sola y la reservación dirá «Reembolsado» en cuanto quede: no la devuelvas por otro lado; si en un par de días sigue igual, pide que lo revise una persona del equipo de Avoqado. Si las reglas de *Cancelación* lo retienen, en *Estado* sale «Retenido».
- Si el servicio tiene *Pago obligatorio al reservar*, la cita de la página pública NO aparece en *Reservaciones* hasta que la clienta termina de pagar: mientras paga, el horario sale ocupado (35 minutos si no configuraste otra ventana). Al llegar el pago, la cita aparece sola *Confirmada* y con el depósito pagado; si lo deja a medias, no se agenda nada y el horario se libera solo. Si pagó y el horario ya no estaba, la cita sale *Cancelada* y su depósito se le devuelve solo.
- Con *Pago obligatorio al reservar*, la clienta paga en línea el precio del servicio más los extras que eligió para ese servicio (por ejemplo, masaje $800 + aromaterapia $80 = $880), y en la cita ya no debe nada de eso. Es lo mismo que le dice la página antes de pagar. Lo de un servicio con *Pagar en el local* se paga en el negocio.
