---
title: Pedir o quitar el anticipo de una cita en el POS Windows
description: Pide en línea el anticipo de una cita desde su ficha o al crearla, manda la liga por WhatsApp o cópiala, y quítalo si ya no va.
product: windows
category: reservas
task: pedir-anticipo-de-una-cita
requiredPermissions:
  - reservations:read
  - reservations:update
featureCode: RESERVATIONS
gateKind: FEATURE
money: true
versionMin: 2.25.88
sourceRepo: avoqado-android
sourceRef: 2526d01edb9fa6939f6c91cbed80a907f3d6a835
deviceTested: 2026-12-28
keywords:
  - pedir anticipo de una cita
  - pedir anticipo en la tablet
  - cobrar anticipo para apartar
  - no me sale pedir anticipo
  - no me deja pedir anticipo
  - no ha pagado el anticipo
  - no le llegó la liga del anticipo
  - volver a mandar la liga
  - copiar la liga del anticipo
  - quitar el anticipo
  - me equivoqué en el importe del anticipo
  - no se pudo mandar por whatsapp
---

## Antes de empezar

Desde la versión 2.25.88. Si no ves *Pedir anticipo*, todavía no está disponible: sale en una de las próximas actualizaciones.

Para mandar la liga necesitas permiso para editar reservaciones, y el negocio, sus cobros en línea conectados (los conecta el dueño o un administrador en el panel, en *Configuración* › *Integraciones*). El cliente paga con tarjeta desde ahí y ese dinero se descuenta de su cuenta al marcar la llegada. Si lo deja en efectivo o por transferencia, sigue la guía de recibirlo en la caja.

## Pasos

1. En *Calendario*, toca la cita. Abajo, en *Anticipo*, toca *Pedir anticipo*.
2. Escribe el *Importe*: abajo dice de cuánto a cuánto puede ser. Si pregunta «¿Cómo lo deja?», deja *Mandar la liga*.
3. Deja prendido *Mandar la liga por WhatsApp*, o apágalo para mandársela tú.
4. Toca *Pedir anticipo de $…*: el botón se prende un segundo después de que dejas de tocar la pantalla. Sale «Anticipo pedido y enviado por WhatsApp».
5. Para pedirlo desde que la agendas: en *Crear cita*, elige un servicio con precio, prende *Pedir anticipo* y toca *Crear*. Se abre la cita nueva con la ventana lista para escribir el importe.
6. Para saber si ya pagó, abre la cita: en *Anticipo*, el *Estado* dice «Falta que lo pague» o «Pagado».

## Problemas frecuentes

- *Ya me lo pagó en el mostrador*: toca *Ya me lo pagó aquí* y di si fue en efectivo o por transferencia. La liga deja de servir.
- *No lo ha pagado*: la cita sigue en pie, nadie la cancela sola. Toca *Volver a mandar*, o *Copiar liga* y mándasela tú. Si llega sin pagarlo, se le cobra todo en su cuenta.
- «Anticipo pedido. No se pudo mandar por WhatsApp: copia la liga y mándasela tú.» o «Sin teléfono: copia la liga y mándasela tú»: el anticipo sí quedó pedido. Toca *Copiar liga*.
- *Me equivoqué en el importe*: toca *Quitar anticipo*, confírmalo y pide otro. La liga anterior deja de servir y la cita no cambia.
- *Pedir anticipo* en gris: debajo dice por qué (falta un servicio con precio o la cita ya está pagada). Sin los cobros en línea conectados no hay liga, pero quien puede cobrar sí lo recibe en efectivo o por transferencia.
- *No sale al crear la cita*: elige primero un servicio con precio. Al editar una cita no sale: pídelo desde su ficha.
- «No se puede pagar: es más de lo que cobra la reserva. Quítalo y pide otro»: la cita ya cobra menos que el anticipo.
- «El cliente ya lo pagó»: pagó mientras lo quitabas, así que no se quitó. Para devolvérselo, un gerente toca *Devolver anticipo* en el panel.
- Una reservación de mesa sin servicio no lleva anticipo.

## Sin internet

- *Pedir anticipo*, *Mandar por WhatsApp* y *Quitar anticipo* salen en gris, con «Sin conexión: para pedir el anticipo necesitas internet. Inténtalo cuando regrese.» No se guarda nada para después. *Copiar liga* sí funciona.
- «Sin conexión: no sabemos si se guardó. Revisa cómo quedó.»: cuando vuelva, la cita dice cómo quedó. Si no quedó, toca otra vez: no le llegan dos mensajes.
