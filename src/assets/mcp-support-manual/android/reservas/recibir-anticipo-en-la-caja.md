---
title: Recibir o devolver el anticipo de una cita en la caja en el POS Android
description: El cliente deja su anticipo en efectivo o por transferencia: se recibe desde su cita y ahí mismo se le devuelve.
product: android
category: reservas
task: recibir-anticipo-en-la-caja
requiredPermissions:
  - reservations:read
  - payments:create
featureCode: RESERVATIONS
gateKind: FEATURE
money: true
versionMin: 2.25.88
sourceRepo: avoqado-android
sourceRef: 6b99798b8a57f743f4973967d332362362dbb6cd
deviceTested: 2026-12-28
keywords:
  - me dejó el anticipo en efectivo
  - recibir anticipo en efectivo
  - anticipo por transferencia
  - apartar cita con efectivo
  - ya me lo pagó aquí
  - devolver el anticipo en efectivo
  - regresar el anticipo que dejó en la caja
  - dice que ya se devolvió y no me dieron nada
  - no sabemos si se registró
  - entrégale en efectivo
  - falta entregarle
  - abre la caja para recibirlo en efectivo
  - no me sale en efectivo sólo la liga
  - no tengo permiso para devolver el anticipo
  - el anticipo no sale en el corte
---

## Antes de empezar

Desde la versión 2.25.88. Si no ves *Pedir anticipo* en la cita, todavía no está disponible: sale en una de las próximas actualizaciones.

Hay que ver el *Calendario* y tener permiso para cobrar; para devolverlo, permiso para reembolsar. En efectivo hace falta una caja abierta en ese aparato. Si paga con tarjeta, mándale la liga.

## Pasos

1. En *Calendario*, toca la cita. En *Anticipo*, toca *Pedir anticipo*. Si ya le habías mandado la liga, toca *Ya me lo pagó aquí*.
2. Escribe el *Importe* y en «¿Cómo lo deja?» elige *En efectivo* o *Por transferencia*.
3. Toca *Recibir $… en efectivo* (o *por transferencia*). La cita dice «Lo dejó en efectivo» y quién lo recibió.
4. Cuando llegue, toca *Marcar llegada*: su cuenta sale con el anticipo descontado y sólo se cobra lo que falta.
5. Para devolverlo, toca *Devolver $…* en su cita y confírmalo. Primero se registra; cuando salga «Entrégale $… en efectivo», dáselo y toca *Listo*.
6. Si se canceló o no llegó, arriba de la cita pregunta «¿Qué hacemos con sus $…?»: elige *Se le devuelven* o *El negocio se los queda* y toca *Guardar respuesta*.

## Problemas frecuentes

- *Sólo me sale mandar la liga*: tu puesto no puede cobrar. Pide que lo reciba un gerente, o que el dueño te dé ese permiso en el panel.
- «No tienes permiso…» al devolver: hazlo con un gerente. Si el negocio tiene prendido *PIN de gerente*, sale el teclado para que ponga el suyo.
- «No sabemos si se registró»: se fue la conexión justo ahí. No le cobres otra vez ni entregues nada: abre su cita y toca *Revisar*. Sólo pregunta cómo quedó. El aviso sigue ahí aunque se apague el aparato.
- Al tocar *Revisar*: «No quedó registrado. Si ya te dio el dinero, recíbelo otra vez.» o «No quedó registrada: no le entregues nada…». Haz lo que dice.
- «Falta entregarle $…»: su devolución ya quedó registrada y nadie tocó *Listo*. Si todavía no se los das, toca *Entregar* en la cita y dáselos. *Cerrar caja* también lo recuerda.
- «Ya dejó su anticipo: … No le cobres otro.» o «Ya se devolvió: … No entregues otra vez.»: otra persona ya lo hizo; dice quién, a qué hora y en qué caja.
- «Abre la caja para recibirlo en efectivo» (o «para devolverlo»): si tu puesto tiene «Caja», ábrela en *Más* › *Caja*. Si dice que se abrió sin internet y no termina de subir, espera un momento.
- *¿Dónde sale en el corte?* Lo de efectivo, en los movimientos de esa caja: como entrada el día que lo dejó y como salida si se le devuelve. No es venta hasta que se cobra la cita.
- Por transferencia, Avoqado no mueve ese dinero: revisa que te haya llegado y, al devolverlo, transfiérelo tú.
- *Ya marqué su llegada*: también se le puede devolver desde su cita, y su cuenta se cancela. Si esa cuenta ya tiene otro cobro, primero reembolsa ese cobro.
- *Me equivoqué en el importe*: devuélvelo completo. Para pedirle otro, agenda una cita nueva.
- Al cancelar la cita no se devuelve solo: «Dejó $… en efectivo. Después eliges si se le devuelven.»
- En el panel se ve, pero no se recibe ni se devuelve: se hace en la caja.

## Sin internet

- Recibir y devolver salen en gris, con «Sin conexión: para … necesitas internet. Inténtalo cuando regrese.» No se guarda nada para después.
