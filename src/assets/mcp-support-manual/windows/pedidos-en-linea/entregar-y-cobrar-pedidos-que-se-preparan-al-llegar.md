---
title: Entregar o cobrar los pedidos que se preparan al llegar en el POS Windows
description: Con Ya llegó cobras el pedido hecho con la caja cerrada, o entregas sin cobrar el que ya se pagó en línea. Qué hacer si venció, cambió el total o no viene.
product: windows
category: pedidos-en-linea
task: cobrar-pedidos-que-se-preparan-al-llegar
requiredPermissions:
  - payments:create
  - orders:update
money: true
versionMin: 2.25.88
sourceRepo: avoqado-android
sourceRef: 8933f3e8857a66c8e16dcfd542217742c1cbe5b3
deviceTested: 2026-12-24
keywords:
  - se prepara al llegar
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
  - pide código de gerente
  - se necesita autorización
  - PIN de gerente en ya llegó
---

## Antes de empezar

Esto pasa cuando en el panel el negocio eligió «No, entran solos» y prendió «Recibir pedidos aunque no haya nadie en caja». La clienta puede pedir con la caja apagada o fuera de horario: su pedido espera en «Se prepara al llegar», no suena y nadie lo prepara hasta que llega. Hay de dos tipos:

- Sin marca de pago: no se le ha cobrado nada; paga en caja al llegar.
- Con la marca «Pagado» (o «Confirmando el pago», mientras el banco contesta): ya pagó con tarjeta al pedir, porque el negocio también prendió «Cobrar con tarjeta aunque no haya nadie en caja». No se le cobra: tocas *Ya llegó* y se lo entregas.

Se atiende en esta computadora con el POS Windows abierto y con sesión.

Cada pedido muestra su folio, el nombre de la clienta, lo que pidió, el total y «Vale hasta …» (el de la salida de una clase, en su lugar, dice para cuándo es). Arriba de la sección dice «Los pidieron antes de que abrieras caja. No van a cocina hasta que la clienta llegue y los cobres.»; con alguno pagado, termina en «…hasta que la clienta llegue.».

Un pedido que dice «Para la salida de hoy, 09:00 · Yoga» lo pidió la clienta al reservar su clase: se cobra igual, con *Ya llegó*, pero su comanda sale sola unos minutos antes de que termine su clase, no al cobrarlo. Con uno de esos, arriba de la sección dice «Los pidieron para cuando termine su clase: cóbralos cuando pasen y salen solos a su hora.»; si hay de los dos, salen las dos notas. Para lo demás, ve la guía de pedidos para la salida de una clase.

*Ya llegó* pide los permisos de cobrar y de actualizar pedidos (en uno «Pagado», sólo el de actualizar pedidos), y *Cancelar pedido*, el de cancelar pedidos sin pagar. Sin ellos no sale el botón, salvo que el negocio tenga prendido el PIN de gerente: entonces los dos salen aunque tu usuario no tenga el permiso, y al tocarlos sale «Se necesita autorización» con el folio («Ya llegó el pedido … · hasta $…», sin el importe si dice «Pagado», o «Cancelar el pedido …») y un gerente pone su código. El código vale sólo para ese pedido y esa acción. Si después del código quien está en la caja no puede cobrar, el folio queda en «Por pagar» y sale «El folio … ya está en «Por pagar»: lo cobra alguien con permiso de cobrar».

## Pasos

1. En *Más*, toca *Pedidos en línea*.
2. Busca el pedido por su folio o el nombre de la clienta. Está en «Se prepara al llegar · N», debajo de «Por entregar» y arriba de «En preparación».
3. Cuando la clienta llegue, toca *Ya llegó* (sin los permisos, un gerente pone su código).
4. Si dice «Pagado», no lo cobres: el botón dice «Avisando…», sale «Folio … · Ya está pagado: entrégalo» y su comanda sale sola. Búscalo en «Por entregar» y entrégalo desde ahí.
5. Sin marca de pago, se abre el cobro de siempre. Al cobrarse, va a cocina y se entrega desde «Por entregar». El que dice «Para la salida de…» no sale al cobrarlo: espera su hora en «Salen solos a su hora».
6. Si la clienta no va a venir, toca *Cancelar pedido* y confirma «¿Cancelar el pedido … de …? No se le cobra nada.» (sin el permiso, un gerente pone su código). Toca *No cancelar* para dejarlo.

## Problemas frecuentes

- Si la clienta dice «pagué y no me lo dan» o «ya pagué en línea» y su pedido dice «Pagado», su pago sí entró: toca *Ya llegó* y entrégaselo, nunca lo cobres. Si no trae marca, no se ha pagado: se cobra al tocar *Ya llegó*. Si no lo encuentras aquí, no la cobres todavía: búscalo en esta misma pantalla en «Pagados en línea · ábrelo para cobrar» y en «Por entregar», y luego en el panel, en *Ventas* › *Pedidos en línea* › *Bandeja*, «Pagados en espera». Si tampoco está ahí, búscalo en la *Bandeja* por su folio: «No se cobró la tarjeta» quiere decir que no se le cobró, cóbralo como venta nueva; si dice «Entregado» o «Reembolsado», o no sale en el panel, que lo revise un gerente antes de cobrar o entregar.
- «Confirmando el pago» en el pedido, o «Confirmando el pago: espera unos segundos y vuelve a tocar «Ya llegó». No lo cobres.»: el banco todavía no contesta si se cobró. Espera y vuelve a tocar *Ya llegó*; si un gerente ya autorizó, no se lo vuelve a pedir. Si además ya venció, sólo dice «Confirmando el pago» y no trae botón: no lo cobres; en cuanto el banco contesta, la lista dice cómo quedó.
- «La cuenta de este pedido cambió y le falta un pago. Pídele al gerente que la revise en el panel.»: es de uno ya pagado al que alguien le cambió la cuenta. No lo cobres aquí; que el gerente lo revise en el panel.
- El aviso de uno «Pagado» sale arriba de la lista con su folio y sólo se quita con *Entendido*, para que alguien lo lea.
- «Venció: el dueño lo devuelve o lo marca entregado desde el panel. No lo cobres.»: ya estaba pagado y pasó su hora. Aquí ya no se puede entregar: avísale al dueño, que en el panel, en «Pagados en espera», toca *Reembolsar* o *Ya se entregó*.
- «No se pudo confirmar si ya llegó: vuelve a tocar «Ya llegó» o búscalo en «Por entregar»»: es de uno ya pagado y la respuesta no llegó. Vuelve a tocar *Ya llegó*: es seguro. Si se perdió la respuesta con el código ya puesto, no lo vuelve a pedir. Si ya no sale en la sección, está en «Por entregar».
- «No sé cómo quedó el pedido …: no lo cobres y revisa con el gerente»: es de uno ya pagado. Que el gerente lo busque en «Por entregar» o en el panel.
- Uno «Pagado» no trae *Cancelar pedido*: devolverlo es del panel.
- Si la comanda de uno «Pagado» no sale, arriba dice «La comanda del pedido … no salió en esta caja: prepáralo o avísale a quien lo prepara». Puede tardar un minuto o más, también si se cortó el internet justo después de *Ya llegó*: avísale tú a quien lo prepara. Al volver el internet o la impresora, la comanda sale sola y el aviso se quita.
- «Ya es hora de preparar el pedido ….»: sale cuando el negocio no tiene impresora ni pantalla de cocina, porque ahí no hay comanda. Prepáralo y quita el aviso con *Entendido*.
- Tocaste *Ya llegó*, *Listo* o *Entregado* y no pasó nada: cuando la lista se acaba de mover, esos botones esperan medio segundo sin toques para no marcar otro pedido. Espera un momento y toca una sola vez.
- Lo cobraste y no salió su comanda: si dice «Pagado · sale sola a las …», es para la salida de una clase y todavía no es su hora. Está en «Por entregar», abajo, en «Salen solos a su hora». Si lo quiere antes, toca *Preparar ya* y confirma *Sí, preparar*.
- «Este pedido venció: cóbralo como venta nueva» (uno sin pagar): pasó la hora de «Vale hasta …». Cobra lo que pida la clienta como una venta normal. En la tarjeta sale «Venció».
- «Ya no hay … : cóbralo como venta nueva»: un producto del pedido ya no se vende. El pedido se cierra solo; cobra lo que sí quiera como venta normal. Si no se sabe cuál, sale «Uno de los productos ya no está disponible».
- «Cambió desde la noche: ahora $42.00 (era $35.00; cambió un precio). ¿Cobrar $42.00?»: el total cambió desde que pidió (un precio, o «sus puntos ya se usaron en otra compra», «su premio ya se usó», «su cupón ya no aplica»). Dile a la clienta el total nuevo y toca *Cobrar $42.00*, o *No cobrar*.
- «No se pudo confirmar si ya llegó: vuelve a tocar «Ya llegó» o búscalo en «Por pagar»»: la respuesta no llegó a tiempo. Vuelve a tocar *Ya llegó*: es seguro, nunca abre dos cuentas. Si ya no sale en la sección, el folio está en «Por pagar».
- «El folio … ya está en «Por pagar»: cóbralo desde ahí» o «Ya quedó pagado: entrégalo»: otra caja ya lo abrió o lo cobró. Cóbralo o entrégalo desde su sección.
- «Este pedido ya se entregó», «Este pedido se canceló» o «La clienta ya lo había cancelado»: no hay nada que cobrar.
- «Tu puesto ya no puede cobrar pedidos en línea», «Tu puesto ya no puede cancelar pedidos» o, en uno «Pagado», «Tu puesto ya no puede recibir pedidos en línea»: a tu puesto le quitaron ese permiso. Si el aviso sigue con «toca «Ya llegó» otra vez y un gerente pone su PIN», hazlo; si no, el negocio tiene apagado el PIN de gerente: que lo haga con su sesión alguien con ese permiso.
- «No sé cómo quedó el pedido …: revisa con el gerente antes de cobrar» o «Este pedido ya llegó a caja como folio …»: no lo cobres; que un gerente lo revise.
- «Ese PIN no autoriza «…»» (con el nombre de la acción, por ejemplo «modificar la cuenta», «cobrar» o «cancelar una cuenta sin cobrar»): el PIN que puso el gerente no es de alguien que pueda hacerlo. Que lo ponga otro gerente o el dueño. «PIN incorrecto» quiere decir que se tecleó mal.
- «Necesitas conexión para pedir autorización»: sin internet no se puede pedir el código y no se guarda nada para después. Vuelve a tocar el botón cuando regrese la conexión.
- «La autorización ya no sirve. Pide el PIN otra vez.» (o «La autorización ya no sirve para este pedido. Pide el PIN otra vez.»): el pedido cambió o el código ya no vale. Vuelve a tocar el botón y que un gerente ponga su código. Si se perdió la respuesta con el código ya puesto, tocar otra vez no lo pide de nuevo mientras siga en el aparato la misma persona.
- Si la clienta dice que pidió de mañana y el POS dice «Cambió desde la noche», es el mismo aviso: el total cambió desde que pidió.
- La nota «Pagado con paquete» en un producto quiere decir que la clienta lo pagó con los créditos de su paquete. Si el pedido dice «Pagado», el total ya lo pagó con tarjeta: no le cobres nada, toca *Ya llegó* y entrégalo; si no va a venir, que lo reembolsen en el panel antes de que alguien toque *Ya llegó*: su crédito regresa solo (después, ya no). Si no trae marca de pago, el total ya es sólo lo que falta. Si dice $0.00, toca *Ya llegó*: no se cobra. Entrégalo cuando esté listo; el de la salida de una clase sale solo a su hora. Si no va a venir, toca *Cancelar pedido* antes: después de *Ya llegó* ya no se puede cancelar y su crédito no regresa solo. Si al agregar, quitar o regalar algo de ese pedido sale «Este pedido trae algo pagado con paquete: cóbralo o cancélalo completo.», cóbralo como está o cancélalo completo (su crédito regresa solo) y que lo pida otra vez.

## Sin internet

*Ya llegó* y *Cancelar pedido* van en gris con «Necesita conexión», y *Cobrar $…* del cambio de total se apaga: no se guardan para después. A uno «Pagado» no le cobres por eso. Arriba de la lista sale «Sin conexión: no llegan pedidos nuevos…». El código del gerente también necesita conexión: sin ella sale «Necesitas conexión para pedir autorización». Al volver el internet se pueden tocar.
