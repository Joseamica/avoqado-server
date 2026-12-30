---
title: Cuando el punto de venta dice que la terminal está ocupada, qué hacer en la terminal
description: Qué revisar en la terminal cuando el punto de venta no le puede mandar un cobro porque está ocupada con otro.
product: tpv
category: cobro
task: terminal-ocupada
requiredPermissions:
  - payments:create
money: true
deviceTested: 2026-12-30
versionMin: 2.11.1
sourceRepo: avoqado-tpv
sourceRef: 7810f438f2fdbe991f425903b941e67a7db20449
keywords:
  - terminal ocupada
  - ocupada procesando otro cobro
  - no puedo mandar el cobro a la terminal
  - la terminal no recibe el cobro
  - cobro trabado
  - terminal bloqueada
  - está bloqueada desde Avoqado
  - terminal en mantenimiento
  - no se abrió la devolución
  - no se abrió el reembolso
---

## Antes de empezar

El punto de venta dice que la terminal está ocupada mientras tiene un cobro en curso. Un cobro que se queda sin respuesta se cierra solo como no cobrado, suele tardar cerca de un minuto, y la terminal queda libre. Mientras ese cobro siga en curso y sea de la misma venta, no se la cobres al cliente de otra forma, ni aquí ni en otra terminal.

## Pasos

1. Mira la pantalla de la terminal: si está cobrando (dice *Acerca o inserta la tarjeta*, *Ingrese su PIN* o *No cierres esta pantalla*), deja que el cliente termine. En la PAX, si sale *Cancelar*, también puedes tocarlo.
2. Si dice *Estamos confirmando el cobro* o *Cobro sin confirmar*, no lo vuelvas a cobrar: resuélvelo como explica la guía para resolver un cobro sin confirmar.
3. Si arriba sale «Quedó un cobro de … sin confirmar» y es esta misma venta, no la mandes otra vez, aunque el aviso se quite: a los 10 minutos se quita solo. Primero revisa cómo quedó, como dice abajo.
4. Si lo que ocupaba la terminal era otra venta y ya terminó, vuelve a mandar este cobro desde el punto de venta.

## Problemas frecuentes

- Si aparece «El POS pidió cancelar, pero el cobro ya empezó: termina o cancela en la terminal.», termina el cobro o cancélalo en la terminal.
- Si aparece «El POS canceló este cobro. No se cobró.» o «El cobro se cerró sin cobrar. Vuelve a cobrar desde el punto de venta.», manda el cobro otra vez desde el punto de venta. El primero también sale si nadie tocó la terminal en unos minutos.
- Si aparece «Este cobro ya se cerró. Pídele al POS que lo vuelva a enviar.», toca *Cancelar* y vuelve a mandarlo desde el punto de venta. Pasa cuando la terminal todavía muestra un cobro que ya se cerró, por ejemplo después de quedarse sin internet.
- Si aparece «Hay otro cobro en curso en esta terminal», espera a que termine; si no ves ningún cobro en la pantalla, reinicia la app.
- Si en el punto de venta aparece «La terminal tiene otro cobro en curso: este cobro NO se inició…», este envío no cobró nada, pero en la terminal están cobrando algo. Pregunta qué es. Si es otra venta, espera y mándalo otra vez, o usa otra terminal. Si es esta misma (por ejemplo, con *Pago rápido*), no la mandes: espera a ver cómo termina.
- Si aparece «Este cobro del POS NO se inició», haz lo mismo que en el punto anterior.
- Si aparece «En la terminal: Está bloqueada desde Avoqado. Este cobro NO se inició.», no se cobró nada: la terminal muestra *Terminal bloqueada* y no acepta cobros. Pide a quien administra el negocio que la desbloquee desde Avoqado, o cobra con otra terminal.
- Si aparece «En la terminal: Está en mantenimiento. Este cobro NO se inició.», no se cobró nada: en la terminal toca *Salir de mantenimiento* y vuelve a mandar el cobro desde el punto de venta.
- Si al pedir un reembolso aparece «La terminal está bloqueada desde Avoqado. No se abrió el reembolso.» o «La terminal está en mantenimiento. No se abrió el reembolso.» (en versiones anteriores, «… No se abrió la devolución.»), no se devolvió nada: quita el bloqueo o el mantenimiento como en los dos puntos anteriores y vuelve a pedirla.
- «Quedó un cobro de … sin confirmar» y es esta misma venta: si nadie pasó la tarjeta, o la terminal dijo que se rechazó o se canceló, mándala otra vez. Si el cliente sí la pasó, no la cobres de ninguna forma hasta que un gerente vea con él, en la app de su banco, si le llegó el cargo. Si no le llegó, decide el gerente: el banco todavía puede aprobarlo después y, si salen los dos, hay que devolver uno. Si no pueden saberlo, escribe *persona* en este chat.
- Si aparece *No se cobró* en el aviso de arriba, úsalo sólo si estás seguro de que no se cobró, como explica la guía para declarar que un cobro no se cobró desde el aviso.
