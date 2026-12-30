---
title: Cuando el cobro del punto de venta no llega, qué revisar en la terminal
description: Qué necesita la terminal para recibir el cobro que mandas desde el punto de venta y qué hacer cuando no le aparece.
product: tpv
category: cobro
task: no-llega-el-cobro-del-punto-de-venta
requiredPermissions:
  - payments:create
money: true
deviceTested: 2026-12-30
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

El cobro se abre solo en la terminal, en la pantalla en la que esté. Si dice *Seleccionar Cuenta*, sí llegó: toca *Tarjeta*. Si la terminal tiene encima un aviso del sistema, ciérralo. Para recibirlo necesita tres cosas: la app Avoqado abierta, internet y que alguien haya entrado con su PIN. Mientras el punto de venta siga esperando la respuesta de la terminal, no le cobres esa venta al cliente de otra forma.

## Pasos

1. Abre Avoqado en la terminal. Si dice «Ingresa tu PIN», entra: sin una sesión abierta no recibe cobros.
2. Mira la franja de arriba: con «Sin internet» o «Sin conexión con Avoqado» no le llega nada. Toca *Reintentar* y espera a que se quite.
3. En el punto de venta, revisa que elegiste esta terminal y no otra. En la cuenta de una mesa, toca también *Finalizar cobro*: antes de eso no se manda nada.
4. Antes de mandarlo otra vez, mira cómo quedó el anterior en el punto de venta y en *Pagos* de la terminal. Si sigue esperando, si se leyó la tarjeta y no sabes el resultado o si sale aprobado, no reinicies ni lo mandes.
5. Si el punto de venta confirma que no se envió y la cuenta se sigue debiendo, reinicia la app si hace falta: engrane de arriba, *Reiniciar App* y *Reiniciar*. Luego manda el cobro una sola vez.

## Problemas frecuentes

Con estos avisos del punto de venta, ese cobro no se hizo:

- «La terminal no está conectada. Este cobro NO se envió; no se cobró nada.» o «No hay terminales conectadas»: haz los pasos 1 y 2.
- «En la terminal: La sesión de la terminal se cerró; alguien debe entrar con su PIN»: entra con tu PIN en la terminal y mándalo otra vez.
- «En la terminal: Abre la caja antes de iniciar otra venta.»: en la terminal toca *Caja*, luego *Abrir caja*, y mándalo otra vez.
- «Sistema de pagos no inicializado en la terminal»: el lector todavía no está listo. Espera a que se quite «Preparando sistema de pagos...» y mándalo otra vez.
- «No se pudo verificar que esta terminal sea la dueña de este cobro» (sale en la terminal): mándalo otra vez; si se repite, en la terminal cierra sesión y vuelve a entrar.

Si dice «No se confirmó el cobro en 30 s. Puedes volver a cobrar. …», el banco todavía puede aprobarlo. Si nadie pasó la tarjeta, o la terminal dijo que se rechazó o se canceló, mándalo otra vez. Si el cliente sí la pasó y no sabes cómo terminó, no cobres otra vez, tampoco en efectivo, aunque no salga en *Pagos*: un gerente mira con el cliente, en la app de su banco, si le llegó el cargo. Si no pueden saberlo, escribe *persona* en este chat.

Si esta terminal dice «Sin conexión con Avoqado» o «Sin internet», o si *Pagos* no carga, no cobres otra vez, tampoco en efectivo: la tarjeta pudo pasar y ese cobro todavía no sube, así que no sale en ningún lado. Al volver la conexión puede tardar varios minutos en salir y las listas no se actualizan solas: toca *Reintentar* en *Pagos* y en la caja vuelve a entrar a *Ventas*. Que no aparezca no prueba que no se cobró: si el cliente pasó la tarjeta, haz lo del párrafo anterior.

Si dice que la terminal está ocupada, bloqueada o en mantenimiento, no lo cobres otra vez todavía: revisa primero la guía de la terminal ocupada.
