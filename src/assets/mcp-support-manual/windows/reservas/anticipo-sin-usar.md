---
title: Contestar «¿Qué pasó en la caja?» por un anticipo sin usar en el POS Windows
description: El cliente ya dejó su anticipo y no se ha descontado: di en su cita si falta cobrarle, si ya le cobraste o si no vino.
product: windows
category: reservas
task: anticipo-sin-usar
requiredPermissions:
  - reservations:read
  - reservations:update
featureCode: RESERVATIONS
gateKind: FEATURE
money: true
versionMin: 2.25.88
sourceRepo: avoqado-android
sourceRef: 6b99798b8a57f743f4973967d332362362dbb6cd
deviceTested: 2026-12-28
keywords:
  - anticipo sin usar
  - depósito sin usar
  - depósito de la reserva sin usar
  - qué pasó en la caja
  - me pagó el anticipo y no se descontó
  - le cobré completo y ya había dado anticipo
  - ya le cobré sin marcar su llegada
  - no vino y pagó anticipo
  - todavía no le cobramos
  - le cobramos sólo lo que faltaba
  - le cobramos todo
  - regresar el anticipo
  - contesté mal lo del anticipo
  - su cuenta se abrió sin descontar el anticipo
  - no se abrió su cuenta
  - ya contestaron
  - el banco rechazó la devolución
  - pide a un gerente que conteste
  - el anticipo sin internet
  - qué hacemos con sus
  - el negocio se queda el depósito
  - devolver el depósito a quien no llegó
---

## Antes de empezar

Desde la versión 2.25.88, la pregunta sale en la cita, desde ese día, cuando el cliente ya pagó (el anticipo que le pidió tu equipo, en línea o en la caja, o el depósito que pagó al reservar: dice «Anticipo sin usar» o «Depósito sin usar») y todavía no se descuenta de una cuenta. Contesta quien tiene permiso para editar reservaciones; *Le cobramos todo* pide además permiso para cancelarlas; si lo dejó en la caja, permiso para reembolsar.

## Pasos

1. En *Calendario*, toca la cita. Arriba dice «Anticipo sin usar: $… · ¿Qué pasó en la caja?» (o «Depósito sin usar: …»).
2. Si ya llegó y falta cobrarle, toca *Todavía no le cobramos*: se marca su llegada y su cuenta sale con el anticipo descontado. Cóbrala ahí mismo con *Cobrar $…*; si está en una mesa, en *Mesas*.
3. Si en la caja ya le restaste el anticipo, toca *Le cobramos sólo lo que faltaba*: se marca su llegada y no se cobra ni se devuelve nada.
4. Si en la caja pagó la cuenta completa, toca *Le cobramos todo* y confírmalo: su anticipo se le regresa a su tarjeta. Si lo dejó en la caja, sale «Entrégale $…»: dáselo y toca *Listo*.
5. Si no llegó, toca *No vino*. Si lo pagó en línea, elige *Se le devuelven* o *El negocio se los queda*. Confirma: queda en *No se presentó*. Lo que dejó en la caja se contesta después, en esa cita.

## Problemas frecuentes

- *No sé cuál elegir*. Con un servicio de $800 y $300 de anticipo: si en la caja pagó $500, es *Le cobramos sólo lo que faltaba*; si pagó $800, es *Le cobramos todo*; si no ha pagado, es *Todavía no le cobramos*.
- Si falta más de una hora para la cita, *Todavía no le cobramos* pregunta antes: confírmalo sólo si el cliente ya está ahí.
- Si dice «Pide a un gerente que conteste», «Si ya le cobraron todo, pide a un gerente que conteste.» o «Sus $… quedan sin decidir: pide a un gerente que conteste en la reserva.», a tu puesto le falta el permiso de cancelar reservaciones. Marca lo demás: el dinero espera a que un gerente conteste en esa misma cita.
- Si dice «Su cuenta … se abrió sin descontar el anticipo.» (o «el depósito») y todavía no le cobras, toca *Deshacer llegada* y vuelve a marcarla. Si ya le cobraste, contesta si fue sólo lo que faltaba o todo. Si dice que ya tiene un pago y su llegada ya no se puede deshacer, haz lo que dice ahí: cobra lo que falte y contesta qué pasó.
- Si dice «Su llegada quedó marcada, pero no se abrió su cuenta…», vuelve a tocar *Todavía no le cobramos*.
- *El botón de la ventana sale en gris*: se prende un segundo después de tu último toque. Espera sin tocar nada y tócalo una vez.
- Si dice «Ya contestaron…», otra persona contestó antes y tu respuesta no cambió nada.
- Si la cita ya se canceló o quedó en *No se presentó* y arriba dice «¿Qué hacemos con sus $…?», elige y toca *Guardar respuesta*. Si de verdad sí llegó, toca *Sí vino*.
- *No encuentro esa cita en Calendario*: en los tres puntos (*Ajustes*), prende *No se presentó* y *Mostrar reservas canceladas*, y toca *Guardar*.
- Si dice «El cliente reclamó este pago a su banco y el banco ya retiró el dinero. Cóbrale completo cuando llegue.», no hay nada que contestar: cóbrale el servicio completo.
- *Contesté mal*: si sale *Deshacer llegada*, tócalo y la pregunta regresa. Si marcaste *No vino* y sí llegó, toca *Sí llegó*. Una devolución ya no se deshace.
- *¿Ya se le regresó?* Abajo, en *Anticipo*, mira el *Estado*: «Devolución en proceso», «Devuelto», «Devolución registrada en la caja» o «Ya se descontó en la caja». «Retenido» es que se lo quedó el negocio. Si abajo dice *Depósito*, «Reembolsado» es que ya se le devolvió. Si dice «El banco rechazó la devolución. Avoqado ya lo está revisando: no le digas que ya la tiene», espera: no hace falta contestar otra vez.
- Si está pagando su anticipo con la cita abierta en tu pantalla, la pregunta sale sola en menos de un minuto.

## Sin internet

- Las respuestas salen apagadas, con «Sin conexión: para contestar qué pasó con el anticipo necesitas internet. Inténtalo cuando regrese.» (o «con el depósito»).
- Si la conexión falla justo al contestar, sale «Sin conexión: no sabemos si se guardó. Revisa cómo quedó.»: al volver, la cita dice cómo quedó. Si la pregunta sigue ahí, contesta lo mismo otra vez: no se devuelve dos veces.
