---
title: Cobrar los pedidos que se preparan al llegar en el POS Windows
description: Cobra con Ya llegó el pedido hecho con la caja cerrada (de noche o fuera de horario), cancélalo si no viene y qué hacer si venció o cambió el total.
product: windows
category: pedidos-en-linea
task: cobrar-pedidos-que-se-preparan-al-llegar
requiredPermissions:
  - payments:create
  - orders:update
money: true
deviceTested: 2026-12-30
versionMin: 2.25.72
versionMax: 2.25.87
sourceRepo: avoqado-android
sourceRef: 2f041deef165b915f75f75fa4f81a1aff4b0bf9f
keywords:
  - se prepara al llegar
  - pedí de noche
  - pedido de la noche
  - pedido de ayer en la noche
  - pidió con la tienda cerrada
  - no encuentro el pedido en la caja
  - ya llegó
  - llegó la clienta por su pedido
  - venció el pedido
  - cóbralo como venta nueva
  - ya no hay
  - cambió el total
  - cambió desde la noche
  - cancelar pedido
  - necesita conexión
  - no se pudo confirmar si ya llegó
  - tu puesto ya no puede cobrar pedidos en línea
  - pide código de gerente
  - se necesita autorización
  - PIN de gerente en ya llegó
  - para la salida de hoy
  - ya pagó y no salió la comanda
---

## Antes de empezar

Esto pasa cuando en el panel el negocio eligió «No, entran solos» y prendió «Recibir pedidos aunque no haya nadie en caja». La clienta puede pedir con la caja apagada o fuera de horario: su pedido espera en «Se prepara al llegar», no suena, no se le cobra nada y la cocina no lo recibe hasta que llega y paga en caja.

Se atiende en esta computadora con el POS Windows abierto y con sesión.

Cada pedido muestra su folio, el nombre de la clienta, lo que pidió, el total y «Vale hasta …» (el de la salida de una clase, en su lugar, dice para cuándo es). Arriba de la sección dice «Los pidieron antes de que abrieras caja. No van a cocina hasta que el cliente llegue y los cobres.».

Desde la versión 2.25.87, un pedido que dice «Para la salida de hoy, 09:00 · Yoga» lo pidió la clienta al reservar su clase: se cobra igual, con *Ya llegó*, pero su comanda sale sola unos minutos antes de que termine su clase, no al cobrarlo. Con uno de esos, arriba de la sección dice «Los pidieron para cuando termine su clase: cóbralos cuando pasen y salen solos a su hora.»; si hay de los dos, salen las dos notas. Para lo demás, ve la guía de pedidos para la salida de una clase.

*Ya llegó* pide los permisos de cobrar y de actualizar pedidos, y *Cancelar pedido*, el de cancelar pedidos sin pagar. Sin ellos no sale el botón, salvo que el negocio tenga prendido el PIN de gerente: entonces los dos salen aunque tu usuario no tenga el permiso, y al tocarlos sale «Se necesita autorización» con el folio («Ya llegó el pedido … · hasta $…» o «Cancelar el pedido …») y un gerente pone su código. El código vale sólo para ese pedido y esa acción. Si después del código quien está en la caja no puede cobrar, el folio queda en «Por pagar» y sale «El folio … ya está en «Por pagar»: lo cobra alguien con permiso de cobrar». En versiones del POS que todavía no piden el PIN, sin los permisos no sale el botón.

## Pasos

1. En *Más*, toca *Pedidos en línea*.
2. En «Se prepara al llegar · N», busca el pedido por su folio o el nombre de la clienta.
3. Cuando la clienta llegue, toca *Ya llegó* (sin los permisos, un gerente pone su código). El botón dice «Abriendo…» y se abre el cobro de siempre: efectivo, tarjeta u otro método.
4. Cobra como cualquier pedido por pagar. Al cobrarse, va a cocina y se entrega desde «Por entregar». El que dice «Para la salida de…» no sale al cobrarlo: espera su hora en «Salen solos a su hora».
5. Si la clienta no va a venir, toca *Cancelar pedido* y confirma «¿Cancelar el pedido … de …? No se le cobra nada.» (sin el permiso, un gerente pone su código). Toca *No cancelar* para dejarlo.

## Problemas frecuentes

- Si la clienta dice que ya pagó con tarjeta y su pedido no sale aquí, no la cobres todavía: búscalo por su folio en el panel, en *Ventas* › *Pedidos en línea* › *Bandeja*. Si ahí dice «No se cobró la tarjeta», no se le cobró: cóbralo como venta nueva. Si sale pagado, ya está cobrado: actualiza este POS para verlo. Si dice «Entregado» o «Reembolsado», o no sale en el panel, que lo revise un gerente antes de cobrar o entregar.
- «Este pedido venció: cóbralo como venta nueva»: pasó la hora de «Vale hasta …». Cobra lo que pida la clienta como una venta normal. En la tarjeta sale «Venció».
- «Ya no hay … : cóbralo como venta nueva»: un producto del pedido ya no se vende. El pedido se cierra solo; cobra lo que sí quiera como venta normal. Si no se sabe cuál, sale «Uno de los productos ya no está disponible».
- «Cambió desde la noche: ahora $42.00 (era $35.00; cambió un precio). ¿Cobrar $42.00?»: el total cambió desde que pidió (un precio, o «sus puntos ya se usaron en otra compra», «su premio ya se usó», «su cupón ya no aplica»). Dile a la clienta el total nuevo y toca *Cobrar $42.00*, o *No cobrar*.
- Lo cobraste y no salió su comanda: si dice «Pagado · sale sola a las …», es para la salida de una clase y todavía no es su hora. Está en «Por entregar», abajo, en «Salen solos a su hora». Si lo quiere antes, toca *Preparar ya* y confirma *Sí, preparar*.
- «No se pudo confirmar si ya llegó: vuelve a tocar «Ya llegó» o búscalo en «Por pagar»»: la respuesta no llegó a tiempo. Vuelve a tocar *Ya llegó*: es seguro, nunca abre dos cuentas. Si ya no sale en la sección, el folio está en «Por pagar».
- «El folio … ya está en «Por pagar»: cóbralo desde ahí» o «Ya quedó pagado: entrégalo»: otra caja ya lo abrió o lo cobró. Cóbralo o entrégalo desde su sección.
- «Este pedido ya se entregó», «Este pedido se canceló» o «El cliente ya lo había cancelado»: no hay nada que cobrar.
- «Tu puesto ya no puede cobrar pedidos en línea» o «Tu puesto ya no puede cancelar pedidos»: a tu puesto le quitaron ese permiso. Pide a un gerente que lo haga.
- «No sé cómo quedó el pedido …: revisa con el gerente antes de cobrar» o «Este pedido ya llegó a caja como folio …»: no lo cobres; que un gerente lo revise.
- «Ese PIN no autoriza «…»» (con el nombre de la acción, por ejemplo «modificar la cuenta», «cobrar» o «cancelar una cuenta sin cobrar»; en versiones anteriores, «Ese código no autoriza…»): el PIN que puso el gerente no es de alguien que pueda hacerlo. Que lo ponga otro gerente o el dueño. «PIN incorrecto» (en versiones anteriores, «Código incorrecto») quiere decir que se tecleó mal.
- «Necesitas conexión para pedir autorización»: sin internet no se puede pedir el código y no se guarda nada para después. Vuelve a tocar el botón cuando regrese la conexión.
- «La autorización ya no sirve. Pide el PIN otra vez.» (o «La autorización ya no sirve para este pedido. Pide el PIN otra vez.»): el pedido cambió o el código ya no vale. Vuelve a tocar el botón y que un gerente ponga su código. Si se perdió la respuesta con el código ya puesto, tocar otra vez no lo pide de nuevo mientras siga en el aparato la misma persona.
- Si la clienta dice que pidió de mañana y el POS dice «Cambió desde la noche», es el mismo aviso: el total cambió desde que pidió.

## Sin internet

*Ya llegó* y *Cancelar pedido* van en gris con «Necesita conexión», y *Cobrar $…* del cambio de total se apaga: no se guardan para después. Arriba de la lista sale «Sin conexión: no llegan pedidos nuevos…». El código del gerente también necesita conexión: sin ella sale «Necesitas conexión para pedir autorización». Al volver el internet se pueden tocar.
