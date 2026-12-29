---
title: Pedir, quitar o devolver el anticipo de una cita en el panel
description: Pide en línea el anticipo de una cita al crearla o desde su ficha, manda la liga, mira si ya lo pagó y quítalo o devuélvelo.
product: dashboard
category: reservaciones
task: pedir-anticipo-de-una-cita
requiredPermissions:
  - reservations:read
  - reservations:update
featureCode: RESERVATIONS
gateKind: FEATURE
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: a125e679331d702bbb093079c2b13438a46e6944
browserTested: 2026-12-28
keywords:
  - pedir anticipo de una cita
  - cobrar anticipo para apartar
  - no me deja pedir anticipo
  - no me sale pedir anticipo
  - no aparece el botón de anticipo
  - no ha pagado el anticipo
  - no le llegó la liga del anticipo
  - quitar el anticipo
  - quiero regresar el anticipo
  - devolver el anticipo
---

## Antes de empezar

Si no ves «Pedir anticipo», todavía no está disponible en tu panel: sale en una de las próximas actualizaciones.

Reservaciones es para los negocios que tienen incluida esa función. Necesitas permiso para editar reservaciones y, para devolver un anticipo, permiso para cancelarlas. El negocio debe tener conectados sus cobros en línea: los conecta el dueño o un administrador en *Configuración* › *Integraciones*.

El cliente paga con tarjeta desde una liga (o lo deja en la caja del punto de venta) y ese dinero se descuenta de su cuenta al marcar la llegada. El anticipo va de $10 a lo que cobrará la cita. También se le puede pedir a una reservación de clase o a una que el cliente hizo en línea sin depósito.

## Pasos

1. Al crear la cita, elige el servicio, prende *Pedir anticipo*, escribe el *Importe* (por ejemplo, $300 de un servicio de $800) y toca *Guardar*.
2. Si la cita ya existe, ábrela en *Reservaciones* › *Resumen*. En *Anticipo*, toca *Pedir anticipo*, escribe el *Importe* y toca otra vez *Pedir anticipo*.
3. Si dejas prendido *Mandar la liga por WhatsApp*, le llega al cliente: sale «Anticipo pedido y enviado por WhatsApp». Si no, toca *Copiar liga* en la cita y mándasela tú.
4. Para saber si ya pagó, abre la cita: en *Anticipo de $…* dice «Falta que lo pague» o «Pagado el …».
5. Cuando llegue, toca *Marcar llegada*: su cuenta sale con el anticipo descontado y lo que falta se cobra en la tablet, en Windows o en la terminal, en *Cuentas por cobrar*.
6. Para echarlo atrás, toca *Quitar anticipo* si no lo ha pagado, o *Devolver anticipo* si ya lo pagó, y confírmalo.

## Problemas frecuentes

- *No lo ha pagado*: la cita sigue en pie, nadie la cancela sola. Puedes tocar *Volver a mandar*. Si llega sin pagarlo, se le cobra todo en su cuenta.
- *Lo dejó en efectivo o por transferencia*: se recibe en la tablet o en Windows, desde su cita. Aquí ves quién lo recibió y cuándo. Para devolverlo, también ahí, con *Devolver $…*.
- *No me deja pedir anticipo*: debajo del botón dice por qué. Al crear la cita, sale al elegir un servicio con precio de $10 o más; en gris, faltan los cobros en línea. Una reservación de mesa sin servicio no lleva anticipo.
- *Sólo tengo terminal*. Esa cuenta no sale en la terminal: cóbrale ahí sólo lo que falta y, en su cita, contesta «Le cobramos sólo lo que faltaba».
- Si dice «Sin teléfono: copia la liga y mándasela tú» o «No se pudo mandar por WhatsApp…», usa *Copiar liga*.
- Si dice «No se puede pagar: es más de lo que cobra la reserva. Quítalo y pide otro», la cita ya cobra menos que el anticipo, por ejemplo porque bajó el precio del servicio.
- Si cambias el servicio o las personas y la cita quedaría en menos que el anticipo, no se guarda. Sin pagar, quítalo y vuelve a pedirlo; pagado, devuélvelo y después cambia la cita.
- *Devolver anticipo* regresa el dinero a su tarjeta y no se puede deshacer. Si ya marcaste la llegada, su cuenta se cancela. Después ya no se le puede pedir otro en esa cita: agenda una nueva.
- «Devolución en proceso» se termina sola. Si dice «El banco rechazó la devolución…», Avoqado ya lo está revisando: no le digas que ya la tiene.
- *Lo devolví desde mi Stripe*: si lo regresaste completo, en una hora como máximo desde que Stripe la termina la cita lo dice («Devuelto» o «Reembolsado») y su cuenta ya no lo descuenta. Si devolviste sólo una parte, o en la caja ya se lo habían descontado, la cita no cambia: si todavía te debe la diferencia, cóbrasela en la caja. Para que se vea al momento, usa *Devolver anticipo*.
- Si cancelas la cita con el anticipo pagado, la ventana dice si se le devuelve o te pregunta «¿Qué hacemos con sus $…?».
- Si arriba de la cita sale «Anticipo sin usar», contesta «¿Qué pasó en la caja?».
