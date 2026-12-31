---
title: Reembolsar un cobro con tarjeta en la terminal PAX
description: Devuelve todo o parte de un cobro con tarjeta desde el historial de pagos de la terminal PAX; el cliente presenta su tarjeta.
product: tpv
category: reembolsos
task: reembolsar-cobro
deviceFamily: PAX
requiredPermissions:
  - payments:refund
money: true
deviceTested: 2026-12-30
versionMin: 2.9.1
sourceRepo: avoqado-tpv
sourceRef: bb60acd7e8aab417646aace2230055892cbd9d71
keywords:
  - reembolso
  - devolver un cobro
  - devolución con tarjeta
  - reembolso parcial
  - elegir otro importe
  - cancelar un cobro
  - procesar reembolso
  - devolución
---

## Pasos

1. En el inicio, toca *Pagos* y, en *Historial de Pagos*, toca el cobro que vas a devolver.
2. En *Detalle del pago*, toca *Reembolsar* (en versiones anteriores, *Procesar Reembolso*).
3. Para devolver sólo una parte, activa *Reembolso parcial*, borra el importe que ya aparece en *Monto* y escribe el correcto. Si sale *Incluir propina en el reembolso*, déjala o quítala.
4. Elige el *Motivo del reembolso*, revisa que el botón *Reembolsar* diga lo que vas a devolver y tócalo.
5. Cuando diga *Acerca o inserta la tarjeta para reembolso*, el cliente acerca o inserta la tarjeta con la que pagó.
6. Al salir *Reembolso aprobado*, toca *Listo* para volver al historial de pagos.

## Problemas frecuentes

- Si dice «Es el importe que se eligió en la caja», ya viene puesto: revísalo. Para devolver otro, toca *Elegir otro importe*.
- En la versión 2.25.3 o anterior, si quitas *Incluir propina en el reembolso*, no escribas en *Monto* más que el *Monto total* de ese cobro menos su *Propina incluida*: el botón diría una cantidad y se devolvería menos.
- «Solo administradores pueden procesar reembolsos»: tu usuario no tiene el permiso de reembolsos.
- «Los pagos en efectivo no pueden reembolsarse con tarjeta»: un cobro en efectivo no se devuelve desde aquí.
- «Este pago pertenece a otro dispositivo (…). Reembolsa desde ese equipo.»: hazlo en la terminal que cobró.

## Sin internet

El reembolso necesita conexión: si se cae a media operación, puede salir «Sin conexión a internet.» con «Verifica tu conexión e intenta nuevamente.». Si sale un aviso que empieza con «El reembolso SÍ se hizo» (en versiones anteriores, «La devolución SÍ se hizo»), el dinero ya se devolvió: nunca vuelvas a reembolsar. Si dice que «se completará solo en cuanto haya conexión», no hace falta más. Si dice que «no se pudo registrar» con su «Motivo: …» (en versiones anteriores, que «el servidor lo rechazó») o que no pudo registrarlo «ni en el servidor ni en este equipo», avisa al supervisor con la referencia; si el motivo dice que «Avoqado ya abrió un caso», Avoqado ya lo está revisando. Si al volver a reembolsar ese pago sale «Este pago ya tiene un reembolso de $… hecho en la terminal que no se pudo registrar», no se hizo otro: avisa al supervisor.
