---
title: Cuando el cobro del punto de venta no llega, qué revisar en la terminal
description: Qué necesita la terminal para recibir el cobro que mandas desde el punto de venta y qué hacer cuando no le aparece.
product: tpv
category: cobro
task: no-llega-el-cobro-del-punto-de-venta
requiredPermissions: []
money: true
versionMin: 2.15.0
sourceRepo: avoqado-tpv
sourceRef: d0943783a043af0ca61327d84cdd90e7bb384b41
keywords:
  - mando el cobro y no le llega a la terminal
  - no aparece el cobro en la terminal
  - la terminal no está conectada
  - no hay terminales conectadas
  - el cobro del pos no llega
  - no sale mi terminal para cobrar
  - la terminal no hace nada cuando mando cobrar
  - la caja no encuentra la terminal
  - sistema de pagos no inicializado en la terminal
  - la sesión de la terminal se cerró
  - abre la caja antes de iniciar otra venta
---

## Antes de empezar

El cobro se abre solo en la terminal, en la pantalla en la que esté. Para recibirlo necesita tres cosas: la app Avoqado abierta, internet y que alguien haya entrado con su PIN. Mientras el punto de venta siga esperando la respuesta de la terminal, no le cobres esa venta al cliente de otra forma.

## Pasos

1. Abre Avoqado en la terminal. Si dice «Ingresa tu PIN», entra: sin una sesión abierta no recibe cobros.
2. Mira la franja de arriba: con «Sin internet» o «Sin conexión con Avoqado» no le llega nada. Toca *Reintentar* y espera a que se quite.
3. En el punto de venta, revisa que elegiste esta terminal y no otra.
4. Cuando el punto de venta diga que no se cobró o que el cobro no se envió, mándalo otra vez.
5. Si no llega, reinicia la app: en el inicio toca el engrane de arriba, *Reiniciar App* y luego *Reiniciar*. Después vuelve a mandar el cobro.

## Problemas frecuentes

Con estos avisos del punto de venta, ese cobro no se hizo:

- «La terminal no está conectada. Este cobro NO se envió; no se cobró nada.» o «No hay terminales conectadas»: haz los pasos 1 y 2.
- «En la terminal: La sesión de la terminal se cerró; alguien debe entrar con su PIN»: entra con tu PIN en la terminal y mándalo otra vez.
- «En la terminal: Abre la caja antes de iniciar otra venta.»: en la terminal toca *Caja*, luego *Abrir caja*, y mándalo otra vez.
- «Sistema de pagos no inicializado en la terminal»: el lector todavía no está listo. Espera a que se quite «Preparando sistema de pagos...» y mándalo otra vez.
- «No se pudo verificar que esta terminal sea la dueña de este cobro» (sale en la terminal): mándalo otra vez; si se repite, en la terminal cierra sesión y vuelve a entrar.

Si dice que la terminal está ocupada, bloqueada o en mantenimiento, no lo cobres otra vez todavía: revisa primero la guía de la terminal ocupada.
