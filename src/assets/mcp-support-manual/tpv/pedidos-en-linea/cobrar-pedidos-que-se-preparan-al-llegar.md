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
versionMax: 2.25.1
sourceRepo: avoqado-tpv
sourceRef: c582981d2a5cade6e1763634326f9251ee914d0f
deviceTested: 2026-12-16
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
  - tu puesto ya no puede recibir pedidos en línea
  - PIN del gerente para Ya llegó
  - el gerente autoriza cancelar el pedido
  - la autorización ya no sirve
  - para la salida de hoy
  - ya pagó y no salió la comanda
---

## Antes de empezar

Esto pasa cuando en el panel el negocio eligió «No, entran solos» y prendió «Recibir pedidos aunque no haya nadie en caja». La clienta puede pedir con la caja apagada o fuera de horario: su pedido espera en «Se prepara al llegar», no suena, no se le cobra nada y la cocina no lo recibe hasta que llega y paga en caja.

En el inicio, el recuadro *Pedidos por pagar* lo cuenta: «1 se prepara al llegar», «2 se preparan al llegar» o, si también hay por entregar, «1 por entregar · 2 se preparan al llegar». Arriba de la sección dice «Los pidieron antes de que abrieras caja. No van a cocina hasta que el cliente llegue y los cobres.».

Desde la versión 2.25.1, un pedido que dice «Para la salida de hoy, 09:00 · Yoga» lo pidió la clienta al reservar su clase: se cobra igual, con *Ya llegó*, pero su comanda sale sola unos minutos antes de que termine su clase, no al cobrarlo. Con uno de esos, arriba de la sección dice «Los pidieron para cuando termine su clase: cóbralos cuando pasen y salen solos a su hora.»; si hay de los dos, salen las dos notas. Para lo demás, ve la guía de pedidos para la salida de una clase.

*Ya llegó* y *Cancelar pedido* salen aunque tu puesto no tenga el permiso. *Ya llegó* pide los permisos de cobrar y de actualizar pedidos, y *Cancelar pedido*, el de cancelar pedidos sin pagar: sin ellos, al tocarlo un gerente pone su PIN («Ya llegó el pedido … · hasta $…» o «Cancelar el pedido …»). El PIN vale sólo para ese pedido y esa acción. Si después del PIN tu puesto no puede cobrar, sale «Ya está en Por pagar: lo cobra quien tenga permiso de cobrar».

En las versiones de la terminal que todavía no piden el PIN, sin esos permisos no sale el botón: pídelo a tu gerente o administrador.

## Pasos

1. En el inicio, toca *Pedidos por pagar* (el recuadro dice «1 se prepara al llegar» o «2 se preparan al llegar»).
2. Arriba de todo, en «Se prepara al llegar · N», busca el pedido por su folio o el nombre de la clienta.
3. Cuando la clienta llegue, toca *Ya llegó*. Si tu puesto no tiene el permiso, un gerente pone su PIN. El botón dice «Abriendo…» y se abre el cobro de siempre: efectivo, tarjeta u otro método.
4. Cobra como cualquier pedido por pagar. Al cobrarse, va a cocina y se entrega desde «Por entregar». El que dice «Para la salida de…» no sale al cobrarlo: espera su hora en «Salen solos a su hora».
5. Si la clienta no va a venir, toca *Cancelar pedido* y confirma «¿Cancelar el pedido … de …? No se le cobra nada.» (sin el permiso, un gerente pone su PIN). Toca *No cancelar* para dejarlo.

## Problemas frecuentes

- Si la clienta dice que ya pagó con tarjeta y su pedido no sale aquí, no la cobres todavía: búscalo por su folio en el panel, en *Ventas* › *Pedidos en línea* › *Bandeja*. Si ahí dice «No se cobró la tarjeta», no se le cobró: cóbralo como venta nueva. Si sale pagado, ya está cobrado: actualiza esta terminal para verlo. Si dice «Entregado» o «Reembolsado», o no sale en el panel, que lo revise un gerente antes de cobrar o entregar.
- «Este pedido venció: cóbralo como venta nueva»: pasó la hora hasta la que valía el pedido. Cobra lo que pida la clienta como una venta normal en *Cobrar*. En la tarjeta sale «Venció».
- «Ya no hay … : cóbralo como venta nueva»: un producto del pedido ya no se vende. El pedido se cierra solo; cobra lo que sí quiera como venta normal. Si no se sabe cuál, sale «Uno de los productos ya no está disponible».
- «Cambió desde la noche: ahora $42.00 (era $35.00; cambió un precio). ¿Cobrar $42.00?»: el total cambió desde que pidió (un precio, o «sus puntos ya se usaron en otra compra», «su premio ya se usó», «su cupón ya no aplica»). Dile a la clienta el total nuevo y toca *Cobrar $42.00*, o *No cobrar*.
- Lo cobraste y no salió su comanda: si dice «Pagado · sale sola a las …», es para la salida de una clase y todavía no es su hora. Está en «Por entregar», abajo, en «Salen solos a su hora». Si lo quiere antes, toca *Preparar ya* y confirma *Sí, preparar*.
- «No se pudo confirmar si ya llegó: vuelve a tocar «Ya llegó» o búscalo en «Por pagar»»: la respuesta no llegó a tiempo. Vuelve a tocar *Ya llegó*: es seguro, nunca abre dos cuentas, y si un gerente ya puso su PIN no se lo vuelve a pedir. Si ya no sale en la sección, el folio está en «Por pagar»: cóbralo desde ahí.
- «El folio … ya está en «Por pagar»: cóbralo desde ahí» o «Ya quedó pagado: entrégalo»: otra caja ya lo abrió o lo cobró. Cóbralo o entrégalo desde su sección.
- «Este pedido ya se entregó», «Este pedido se canceló» o «El cliente ya lo había cancelado»: no hay nada que cobrar.
- «Tu puesto ya no puede recibir pedidos en línea: toca «Ya llegó» otra vez y un gerente pone su PIN» o «Tu puesto ya no puede cancelar pedidos: toca «Cancelar pedido» otra vez y un gerente pone su PIN»: a tu puesto le quitaron ese permiso mientras la lista estaba abierta. Vuelve a tocarlo y que un gerente ponga su PIN. En versiones anteriores dice «Tu puesto ya no puede cobrar pedidos en línea»: pide a un gerente que lo haga.
- «La autorización ya no sirve…» (con «Pide el PIN otra vez») o «El gerente que autorizó ya no puede autorizar esto. Pide el PIN a otro.»: el pedido cambió, el PIN ya se usó o ese gerente ya no tiene el permiso. Vuelve a tocar el botón y que un gerente ponga su PIN.
- «No sé cómo quedó el pedido …: revisa con el gerente antes de cobrar» o «Este pedido ya llegó a caja como folio …. Pide a un gerente que lo revise.»: no lo cobres; que un gerente lo revise.
- «Este pedido ya llegó a caja como folio …: búscalo en la lista» al cancelar con el PIN de un gerente: no se canceló porque la clienta ya había llegado. Búscalo por su folio en la lista para ver si ya se cobró.
- «No se pudo confirmar si se canceló»: la respuesta no llegó. Espera a que la lista se actualice; si el pedido sigue ahí, vuelve a tocar *Cancelar pedido*: no se cancela dos veces y, si un gerente ya puso su PIN, no se lo vuelve a pedir.
- Si la clienta acaba de pedir y su pedido no aparece con la lista abierta, sal de *Pedidos por pagar* y vuelve a entrar.
- Si la clienta dice que pidió de mañana y la terminal dice «Cambió desde la noche», es el mismo aviso: el total cambió desde que pidió.

## Sin internet

*Ya llegó*, *Cancelar pedido* y *Cobrar $…* del cambio de total van en gris con «Necesita conexión»: no se guardan para después. El PIN del gerente también necesita conexión: sin ella sale «Necesitas conexión para pedir autorización». Al volver el internet se pueden tocar. Si la terminal se abrió ya sin internet, la sección dice «Sin conexión: no se puede ver» con *Reintentar*.
