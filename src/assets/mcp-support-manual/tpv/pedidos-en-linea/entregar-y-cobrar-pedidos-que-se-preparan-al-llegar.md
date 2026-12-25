---
title: Entregar o cobrar los pedidos que se preparan al llegar en la terminal
description: Con Ya llegó cobras el pedido hecho con la caja cerrada, o entregas sin cobrar el que ya se pagó en línea. Qué hacer si venció, cambió el total o no viene.
product: tpv
category: pedidos-en-linea
task: cobrar-pedidos-que-se-preparan-al-llegar
requiredPermissions:
  - payments:create
  - orders:update
money: true
versionMin: 2.25.2
sourceRepo: avoqado-tpv
sourceRef: 39cf1cfa8e32acb34e252b15f9eb8e0cb615215a
deviceTested: 2026-12-24
keywords:
  - se prepara al llegar
  - se preparan al llegar
  - pedí de noche
  - pedido de la noche
  - pedido de ayer en la noche
  - pidió con la tienda cerrada
  - no encuentro el pedido en la caja
  - ya llegó
  - para la salida de hoy
  - ya pagó y no salió la comanda
  - llegó la clienta por su pedido
  - venció el pedido
  - cóbralo como venta nueva
  - ya no hay
  - cambió el total
  - cambió desde la noche
  - cancelar pedido
  - ya pagó en línea y me sale por cobrar
  - pagué y no me lo dan
  - ya está pagado entrégalo
  - confirmando el pago
  - le falta un pago
  - venció un pedido pagado
  - no llegó por su pedido pagado
  - sin llegada registrada
  - devolver pedido pagado
  - necesita conexión
  - toco ya llegó y no pasa nada
  - no me hace caso el botón
  - la comanda no salió
  - no se pudo confirmar si ya llegó
  - tu puesto ya no puede cobrar pedidos en línea
  - tu puesto ya no puede recibir pedidos en línea
  - PIN del gerente para Ya llegó
  - el gerente autoriza cancelar el pedido
  - la autorización ya no sirve
---

## Antes de empezar

Esto pasa cuando en el panel el negocio eligió «No, entran solos» y prendió «Recibir pedidos aunque no haya nadie en caja». La clienta puede pedir con la caja apagada o fuera de horario: su pedido espera en «Se prepara al llegar», no suena y nadie lo prepara hasta que llega. Hay de dos tipos:

- Sin marca de pago: no se le ha cobrado nada; paga en caja al llegar.
- Con la marca «Pagado» (o «Confirmando el pago», mientras el banco contesta): ya pagó con tarjeta al pedir, porque el negocio también prendió «Cobrar con tarjeta aunque no haya nadie en caja». No se le cobra: tocas *Ya llegó* y se lo entregas.

En el inicio, el recuadro *Pedidos por pagar* lo cuenta: «1 se prepara al llegar», «2 se preparan al llegar» o, si también hay por entregar, «1 por entregar · 2 se preparan al llegar». Arriba de la sección dice «Los pidieron antes de que abrieras caja. No van a cocina hasta que el cliente llegue y los cobres.»; con alguno pagado, termina en «…hasta que el cliente llegue.».

Un pedido que dice «Para la salida de hoy, 09:00 · Yoga» lo pidió la clienta al reservar su clase: se cobra igual, con *Ya llegó*, pero su comanda sale sola unos minutos antes de que termine su clase, no al cobrarlo. Con uno de esos, arriba de la sección dice «Los pidieron para cuando termine su clase: cóbralos cuando pasen y salen solos a su hora.»; si hay de los dos, salen las dos notas. Para lo demás, ve la guía de pedidos para la salida de una clase.

*Ya llegó* y *Cancelar pedido* salen aunque tu puesto no tenga el permiso. *Ya llegó* pide los permisos de cobrar y de actualizar pedidos (en uno «Pagado», sólo el de actualizar pedidos), y *Cancelar pedido*, el de cancelar pedidos sin pagar: sin ellos, al tocarlo un gerente pone su PIN («Ya llegó el pedido … · hasta $…», sin el importe si dice «Pagado», o «Cancelar el pedido …») si el negocio tiene prendido el PIN de gerente; si no, sale «Lo autoriza un gerente con su sesión». El PIN vale sólo para ese pedido y esa acción. Si después del PIN tu puesto no puede cobrar, sale «Ya está en Por pagar: lo cobra quien tenga permiso de cobrar».

## Pasos

1. En el inicio, toca *Pedidos por pagar* (el recuadro dice «1 se prepara al llegar» o «2 se preparan al llegar»).
2. Arriba de todo, en «Se prepara al llegar · N», busca el pedido por su folio o el nombre de la clienta.
3. Cuando la clienta llegue, toca *Ya llegó*. Si tu puesto no tiene el permiso, un gerente pone su PIN.
4. Si dice «Pagado», no lo cobres: el botón dice «Avisando…», sale «Ya está pagado: entrégalo» y su comanda sale sola. Toca *Ver en «Por entregar»* y entrégalo desde ahí.
5. Sin marca de pago, se abre el cobro de siempre. Al cobrarse, va a cocina y se entrega desde «Por entregar». El que dice «Para la salida de…» no sale al cobrarlo: espera su hora en «Salen solos a su hora».
6. Si la clienta no va a venir, toca *Cancelar pedido* y confirma «¿Cancelar el pedido … de …? No se le cobra nada.» (sin el permiso, un gerente pone su PIN). Toca *No cancelar* para dejarlo.

## Problemas frecuentes

- Si la clienta dice «pagué y no me lo dan» o «ya pagué en línea» y su pedido dice «Pagado», su pago sí entró: toca *Ya llegó* y entrégaselo, nunca lo cobres. Si no trae marca, no se ha pagado: se cobra al tocar *Ya llegó*. Si no lo encuentras aquí, no la cobres todavía: búscalo en esta misma pantalla en «Pagados en línea · ábrelo para cobrar» y en «Por entregar», y luego en el panel, en *Ventas* › *Pedidos en línea* › *Bandeja*, «Pagados en espera». Si tampoco está ahí, búscalo en la *Bandeja* por su folio: «No se cobró la tarjeta» quiere decir que no se le cobró, cóbralo como venta nueva; si dice «Entregado» o «Reembolsado», o no sale en el panel, que lo revise un gerente antes de cobrar o entregar.
- «Confirmando el pago» en el pedido, o «Confirmando el pago: espera unos segundos y vuelve a tocar «Ya llegó». No lo cobres.»: el banco todavía no contesta si se cobró. Espera y vuelve a tocar *Ya llegó*; si un gerente ya autorizó, no se lo vuelve a pedir. Si además ya venció, sólo dice «Confirmando el pago» y no trae botón: no lo cobres; en cuanto el banco contesta, la lista dice cómo quedó.
- «La cuenta de este pedido cambió y le falta un pago. Pídele al gerente que la revise en el panel.»: es de uno ya pagado al que alguien le cambió la cuenta. No lo cobres aquí; que el gerente lo revise en el panel.
- El aviso de uno «Pagado» sólo se cierra con sus botones, para que alguien lo lea: *Ver en «Por entregar»* deja la lista en ese pedido y *Entendido* la deja donde iba.
- «Venció: el dueño lo devuelve o lo marca entregado desde el panel. No lo cobres.»: ya estaba pagado y pasó su hora. Aquí ya no se puede entregar: avísale al dueño, que en el panel, en «Pagados en espera», toca *Reembolsar* o *Ya se entregó*.
- «No se pudo confirmar si ya llegó: vuelve a tocar «Ya llegó» o búscalo en «Por entregar»»: es de uno ya pagado y la respuesta no llegó. Vuelve a tocar *Ya llegó*: es seguro. Si ya no sale en la sección, está en «Por entregar».
- «No sé cómo quedó el pedido …: no lo cobres y revisa con el gerente»: es de uno ya pagado. Que el gerente lo busque en «Por entregar» o en el panel.
- Uno «Pagado» no trae *Cancelar pedido*: devolverlo es del panel.
- Si la comanda de uno «Pagado» no sale, arriba dice «La comanda del pedido … no salió en esta terminal: avísale a cocina». Puede tardar un minuto o más, también si se cortó el internet justo después de *Ya llegó*: avísale tú a cocina. Al volver el internet, la comanda sale sola y el aviso se quita.
- Tocaste *Ya llegó*, *Listo* o *Entregado* y no pasó nada: cuando la lista se acaba de mover, esos botones esperan medio segundo sin toques para no marcar otro pedido. Espera un momento y toca una sola vez.
- Lo cobraste y no salió su comanda: si dice «Pagado · sale sola a las …», es para la salida de una clase y todavía no es su hora. Está en «Por entregar», abajo, en «Salen solos a su hora». Si lo quiere antes, toca *Preparar ya* y confirma *Sí, preparar*.
- «Este pedido venció: cóbralo como venta nueva» (uno sin pagar): pasó la hora hasta la que valía el pedido. Cobra lo que pida la clienta como una venta normal en *Cobrar*. En la tarjeta sale «Venció».
- «Ya no hay … : cóbralo como venta nueva»: un producto del pedido ya no se vende. El pedido se cierra solo; cobra lo que sí quiera como venta normal. Si no se sabe cuál, sale «Uno de los productos ya no está disponible».
- «Cambió desde la noche: ahora $42.00 (era $35.00; cambió un precio). ¿Cobrar $42.00?»: el total cambió desde que pidió (un precio, o «sus puntos ya se usaron en otra compra», «su premio ya se usó», «su cupón ya no aplica»). Dile a la clienta el total nuevo y toca *Cobrar $42.00*, o *No cobrar*.
- «No se pudo confirmar si ya llegó: vuelve a tocar «Ya llegó» o búscalo en «Por pagar»»: la respuesta no llegó a tiempo. Vuelve a tocar *Ya llegó*: es seguro, nunca abre dos cuentas, y si un gerente ya puso su PIN no se lo vuelve a pedir. Si ya no sale en la sección, el folio está en «Por pagar»: cóbralo desde ahí.
- «El folio … ya está en «Por pagar»: cóbralo desde ahí» o «Ya quedó pagado: entrégalo»: otra caja ya lo abrió o lo cobró. Cóbralo o entrégalo desde su sección.
- «Este pedido ya se entregó», «Este pedido se canceló» o «El cliente ya lo había cancelado»: no hay nada que cobrar.
- «Tu puesto ya no puede recibir pedidos en línea: toca «Ya llegó» otra vez y un gerente pone su PIN» o «Tu puesto ya no puede cancelar pedidos: toca «Cancelar pedido» otra vez y un gerente pone su PIN»: a tu puesto le quitaron ese permiso mientras la lista estaba abierta. Vuelve a tocarlo y que un gerente ponga su PIN. Si el aviso no habla del PIN, el negocio lo tiene apagado: que lo haga con su sesión alguien con ese permiso.
- «La autorización ya no sirve…» (con «Pide el PIN otra vez») o «El gerente que autorizó ya no puede autorizar esto. Pide el PIN a otro.»: el pedido cambió, el PIN ya se usó o ese gerente ya no tiene el permiso. Vuelve a tocar el botón y que un gerente ponga su PIN.
- «No sé cómo quedó el pedido …: revisa con el gerente antes de cobrar» o «Este pedido ya llegó a caja como folio …. Pide a un gerente que lo revise.»: no lo cobres; que un gerente lo revise.
- «Este pedido ya llegó a caja como folio …: búscalo en la lista» al cancelar con el PIN de un gerente: no se canceló porque la clienta ya había llegado. Búscalo por su folio en la lista para ver si ya se cobró.
- «No se pudo confirmar si se canceló»: la respuesta no llegó. Espera a que la lista se actualice; si el pedido sigue ahí, vuelve a tocar *Cancelar pedido*: no se cancela dos veces y, si un gerente ya puso su PIN, no se lo vuelve a pedir.
- Si la clienta acaba de pedir y su pedido no aparece con la lista abierta, sal de *Pedidos por pagar* y vuelve a entrar.
- Si la clienta dice que pidió de mañana y la terminal dice «Cambió desde la noche», es el mismo aviso: el total cambió desde que pidió.
- La nota «Pagado con paquete» en un producto quiere decir que la clienta lo pagó con los créditos de su paquete. En «Se prepara al llegar» la terminal no la enseña: antes de *Ya llegó* se ve en el panel, en *Ventas* › *Pedidos en línea* › *Bandeja*. Después sale al abrir el folio, en «Por pagar» o «Por entregar». Si el pedido dice «Pagado», el total ya lo pagó con tarjeta: no le cobres nada, toca *Ya llegó* y entrégalo; si no va a venir, que lo reembolsen en el panel antes de que alguien toque *Ya llegó*: su crédito regresa solo (después, ya no). Si no trae marca de pago, el total ya es sólo lo que falta. Si dice $0.00, toca *Ya llegó*: no se cobra. Entrégalo cuando esté listo; el de la salida de una clase sale solo a su hora. Si no va a venir, toca *Cancelar pedido* antes: después de *Ya llegó* ya no se puede cancelar y su crédito no regresa solo. Si al agregar, quitar o regalar algo de ese pedido sale «Este pedido trae algo pagado con paquete: cóbralo o cancélalo completo.», cóbralo como está o cancélalo completo (su crédito regresa solo) y que lo pida otra vez.

## Sin internet

*Ya llegó*, *Cancelar pedido* y *Cobrar $…* del cambio de total van en gris con «Necesita conexión»; uno «Pagado» dice «Sin conexión: «Ya llegó» necesita internet» (no le cobres por eso). No se guardan para después. El PIN del gerente también necesita conexión: sin ella sale «Necesitas conexión para pedir autorización». Al volver el internet se pueden tocar. Si la terminal se abrió ya sin internet, la sección dice «Sin conexión: no se puede ver» con *Reintentar*.
