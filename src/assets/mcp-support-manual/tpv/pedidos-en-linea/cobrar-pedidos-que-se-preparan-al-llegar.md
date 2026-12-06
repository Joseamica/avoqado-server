---
title: Cobrar los pedidos que se preparan al llegar en la terminal
description: Cobra con Ya llegó el pedido hecho con la caja cerrada (de noche o fuera de horario), cancélalo si no viene y qué hacer si venció o cambió el total.
product: tpv
category: pedidos-en-linea
task: cobrar-pedidos-que-se-preparan-al-llegar
requiredPermissions:
  - payments:create
  - orders:update
money: true
versionMin: 2.22.7
sourceRepo: avoqado-tpv
sourceRef: 75bde08909dd0a16247e23dec3f2d3ba6ab399c9
deviceTested: 2026-12-05
keywords:
  - se prepara al llegar
  - se preparan al llegar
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
---

## Antes de empezar

Esto pasa cuando en el panel el negocio eligió «No, entran solos» y prendió «Recibir pedidos aunque no haya nadie en caja». La clienta puede pedir con la caja apagada o fuera de horario: su pedido espera en «Se prepara al llegar», no suena, no se le cobra nada y la cocina no lo recibe hasta que llega y paga en caja.

En el inicio, el recuadro *Pedidos por pagar* lo cuenta: «1 se prepara al llegar», «2 se preparan al llegar» o, si también hay por entregar, «1 por entregar · 2 se preparan al llegar». Arriba de la sección dice «Los pidieron antes de que abrieras caja. No van a cocina hasta que la clienta llegue y los cobres.».

*Ya llegó* pide los permisos de cobrar y de actualizar pedidos; sin ellos no sale el botón. *Cancelar pedido* pide el permiso de cancelar pedidos sin pagar.

## Pasos

1. En el inicio, toca *Pedidos por pagar* (el recuadro dice «1 se prepara al llegar» o «2 se preparan al llegar»).
2. Hasta abajo, en «Se prepara al llegar · N», busca el pedido por su folio o el nombre de la clienta.
3. Cuando la clienta llegue, toca *Ya llegó*. El botón dice «Abriendo…» y se abre el cobro de siempre: efectivo, tarjeta u otro método.
4. Cobra como cualquier pedido por pagar. Al cobrarse, el pedido va a cocina y se entrega desde «Por entregar».
5. Si la clienta no va a venir, toca *Cancelar pedido* y confirma «¿Cancelar el pedido … de …? No se le cobra nada.». Toca *No cancelar* para dejarlo.

## Problemas frecuentes

- «Este pedido venció: cóbralo como venta nueva»: pasó la hora hasta la que valía el pedido. Cobra lo que pida la clienta como una venta normal en *Cobrar*. En la tarjeta sale «Venció».
- «Ya no hay … : cóbralo como venta nueva»: un producto del pedido ya no se vende. El pedido se cierra solo; cobra lo que sí quiera como venta normal. Si no se sabe cuál, sale «Uno de los productos ya no está disponible».
- «Cambió desde la noche: ahora $42.00 (era $35.00; cambió un precio). ¿Cobrar $42.00?»: el total cambió desde que pidió (un precio, o «sus puntos ya se usaron en otra compra», «su premio ya se usó», «su cupón ya no aplica»). Dile a la clienta el total nuevo y toca *Cobrar $42.00*, o *No cobrar*.
- «No se pudo confirmar si ya llegó: vuelve a tocar «Ya llegó» o búscalo en «Por pagar»»: la respuesta no llegó a tiempo. Vuelve a tocar *Ya llegó*: es seguro, nunca abre dos cuentas. Si ya no sale en la sección, el folio está en «Por pagar».
- «El folio … ya está en «Por pagar»: cóbralo desde ahí» o «Ya quedó pagado: entrégalo»: otra caja ya lo abrió o lo cobró. Cóbralo o entrégalo desde su sección.
- «Este pedido ya se entregó», «Este pedido se canceló» o «La clienta ya lo había cancelado»: no hay nada que cobrar.
- «Tu puesto ya no puede cobrar pedidos en línea» o «Tu puesto ya no puede cancelar pedidos»: a tu puesto le quitaron ese permiso. Pide a un gerente que lo haga.
- «No sé cómo quedó el pedido …: revisa con el gerente antes de cobrar» o «Este pedido ya llegó a caja como folio …»: no lo cobres; que un gerente lo revise.
- Si la clienta acaba de pedir y su pedido no aparece con la lista abierta, sal de *Pedidos por pagar* y vuelve a entrar.
- Si la clienta dice que pidió de mañana y la terminal dice «Cambió desde la noche», es el mismo aviso: el total cambió desde que pidió.

## Sin internet

*Ya llegó*, *Cancelar pedido* y *Cobrar $…* del cambio de total van en gris con «Necesita conexión»: no se guardan para después. Al volver el internet se pueden tocar. Si la terminal se abrió ya sin internet, la sección dice «Sin conexión: no se puede ver» con *Reintentar*.
