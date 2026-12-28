---
title: Pedidos para la salida de una clase en la terminal
description: Cobra al llegar lo que la clienta pidió para cuando salga de su clase. Su comanda sale sola a la hora; qué hacer si lo quiere antes o no salió.
product: tpv
category: pedidos-en-linea
task: pedidos-para-la-salida-de-una-clase
requiredPermissions:
  - payments:create
  - orders:update
money: true
versionMin: 2.25.1
sourceRepo: avoqado-tpv
sourceRef: 8c0f0216a97f908779c261fff336782340057d12
deviceTested: 2026-12-22
keywords:
  - shake al salir de clase
  - pedido para la salida
  - para la salida de hoy
  - pidió al reservar su clase
  - sale sola a las
  - salen solos a su hora
  - ya pagó y no salió la comanda
  - ya pagó y no se prepara
  - no salió el shake
  - preparar ya
  - lo quiere antes de su clase
  - clase cancelada confirma antes de preparar
  - tiene devolución revisa qué se prepara
  - su clase termina con la barra cerrada
  - todavía no se prepara
  - ya es su hora
  - no salió en esta terminal avísale a cocina
  - relojito de alarma en la terminal
  - la terminal se prende sola
  - pedidos de la salida al pendiente de sus comandas
---

## Antes de empezar

La clienta puede pedir algo de la barra al reservar su clase y encontrarlo listo al salir. No lo paga en línea: lo paga en caja al llegar. Ya pagado no se prepara en ese momento: su comanda sale sola unos minutos antes de que termine su clase (lo que dice «Tiempo de preparación» en el panel), en la impresora o en la pantalla de cocina. Si la clase cambia de hora, la comanda se mueve con ella.

Deja Avoqado abierto en la terminal que imprime, con papel, internet y la sesión de alguien. La pantalla se puede apagar: a la hora, la terminal se despierta sola y se prende unos 3 minutos. Mientras haya un pedido esperando sale arriba un relojito de alarma y, a la hora, el aviso «Pedidos de la salida» con «Al pendiente de sus comandas.»: los dos son normales. Si a esa hora no hay internet o papel, la pantalla puede seguir prendida hasta media hora mientras lo intenta. No cierres la app: cerrada, la comanda no sale hasta que la abras.

*Ya llegó* pide los permisos de cobrar y de actualizar pedidos; *Preparar ya*, el de actualizar pedidos. Los botones salen aunque tu puesto no los tenga: al tocarlos, un gerente pone su PIN («Preparar ya el folio …»).

## Pasos

1. En el inicio, toca *Pedidos por pagar*. Arriba, en «Se prepara al llegar · N», busca el pedido por folio o nombre: dice «Para la salida de hoy, 09:00 · Yoga».
2. Cuando la clienta llegue, toca *Ya llegó* y cóbralo como siempre: efectivo, tarjeta u otro método.
3. El pedido pasa a «Por entregar», abajo, en «Salen solos a su hora», y dice «Pagado · sale sola a las 08:45». Todavía no sale la comanda: es lo correcto.
4. A esa hora sale su comanda con «Para la salida de las 09:00» y el pedido sube, con *Listo* y *Entregado*. Entrégalo cuando la clienta pase por él.
5. Si lo quiere antes, toca *Preparar ya* y confirma *Sí, preparar*: su comanda sale en ese momento y la pantalla dice «… se está preparando».

## Problemas frecuentes

- «Ya pagó y no salió la comanda»: búscalo en «Por entregar», abajo, en «Salen solos a su hora». Si está ahí, todavía no es su hora: dice a qué hora sale. Si lo quiere ya, toca *Preparar ya*.
- «La comanda del pedido … no salió en esta terminal: avísale a cocina» (con varios, «Las comandas de los pedidos W7K3P y W9EMW no salieron en esta terminal: avísale a cocina»; con más de seis nombra cinco «y N más»): llegó su hora y el papel no ha salido. Lo dice toda terminal con Avoqado abierto, aunque lo haya cobrado otra caja. Avísale a quien prepara y toca *Entendido*. Si el papel sale después, la franja se quita sola: no lo prepares dos veces.
- Se acabó el papel o quedó la tapa abierta: arréglalo y espera; lo vuelve a intentar solo cada 3 minutos. La comanda puede traer «*** POSIBLE REPETIDA ***» y «revisa si ya salió»: pregunta si ya lo prepararon.
- Llegó la hora y no salió nada: revisa que la terminal que imprime tenga Avoqado abierto, con sesión e internet. Al abrirlo, el papel sale solo si no han pasado 2 horas de su hora; después, prepáralo leyendo el pedido en «Por entregar».
- «Clase cancelada: confirma antes de preparar»: ya lo había pagado y su clase, o su lugar, se canceló. Pregúntale antes de prepararlo; si prefiere su dinero, haz el reembolso.
- «Su clase termina con la barra cerrada: confirma antes de preparar»: su clase cambió a una hora sin barra. Dáselo antes con *Preparar ya* o haz el reembolso.
- «Tiene devolución: revisa qué se prepara»: ya se le devolvió dinero. Prepara sólo lo que sigue pagado.
- Quiere su dinero: haz el reembolso desde su venta, como cualquiera. Si se devuelve completo antes de su hora, ya no se prepara y se va de la lista; si alcanzas a tocar *Preparar ya*, dice «Reembolsado: este pedido ya no se prepara.».
- Llegó a pagar cuando su clase ya había terminado: si la barra no ha cerrado, cóbralo igual; se prepara en ese momento.
- No pasó a pagarlo, o su clase se canceló antes de que pagara: no se prepara, no se le cobra nada y el pedido se cierra solo.
- «Para la salida de su clase: todavía no se prepara» en el papel: lo reimprimieron antes de tiempo en una caja sin actualizar. No lo prepares: a su hora sale otra comanda. Actualiza Avoqado en esa caja.
- La clienta dice que no le sale pedir para su clase: sólo sale en clases que terminan en las próximas 48 horas, con la barra abierta a su salida y con una caja actualizada que se haya abierto en los últimos 7 días. «La barra ya está llena para tu salida» quiere decir que se juntaron los que aceptas («Bebidas por salida» en el panel).

## Sin internet

*Ya llegó*, cobrar el pedido y *Preparar ya* necesitan conexión: la pantalla dice «Necesita conexión», «Sin conexión: este folio se cobra cuando vuelva la conexión.» y ««Preparar ya» vuelve con la conexión».

A su hora no sale el papel. El pedido dice «Ya es su hora. Si su comanda no ha salido en otra caja, prepáralo: aquí puede salir después.» y, a los 2 minutos y medio, la franja de arriba dice cuáles faltan. Prepáralos; el papel sale al volver la conexión y no hay que hacerlos otra vez.
