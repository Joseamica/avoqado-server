---
title: Abrir y cobrar los pedidos pagados en línea en la terminal
description: Abre con Abrir y cobrar el pedido en línea pagado con tarjeta por el que suena la terminal, entrégalo y qué hacer si no lo recogen o sale pendiente en el banco.
product: tpv
category: pedidos-en-linea
task: abrir-y-cobrar-pedidos-pagados-en-linea
requiredPermissions:
  - orders:update
  - payments:create
money: true
versionMin: 2.23.0
sourceRepo: avoqado-tpv
sourceRef: 8c0f0216a97f908779c261fff336782340057d12
deviceTested: 2026-12-16
keywords:
  - pedido pagado en línea
  - abrir y cobrar
  - PIN del gerente para Listo o Entregado
  - no puedo marcar entregado
  - estado sin confirmar
  - la terminal suena
  - no deja de sonar
  - pedidos por pagar
  - pagados en línea
  - la comanda no salió
  - me cobraron y no recogí
  - no lo recogió
  - no me deja pagar en línea
  - me salió pendiente en el banco
  - salen solos a su hora
  - preparar ya
---

## Antes de empezar

Esto pasa cuando en el panel el negocio eligió «No, entran solos» y prendió «Pagar en línea»: la clienta pagó con tarjeta al pedir y su dinero quedó apartado. Se cobra cuando una caja abre el pedido con *Abrir y cobrar*; si nadie lo abre en 10 minutos (o antes, si cierra la tienda), se libera y no se le cobra.

Mientras haya uno por abrir, la terminal suena cada 4 segundos (con el volumen de notificaciones), arriba sale «Pedido pagado en línea · ábrelo para cobrar» con *Ver* (con varios, «… (2 por abrir)») y el recuadro *Pedidos por pagar* del inicio dice «1 pagado en línea». En medio de un cobro con tarjeta la banda no sale, pero sigue sonando.

Abrirlo cobra la tarjeta: los pagados en línea sólo le salen (y le suenan) a quien puede actualizar pedidos y cobrar; de fábrica, cocina no los ve. Si un pagado en línea dice «Pide a quien pueda atender pedidos que lo abra.», a tu usuario le falta el permiso de actualizar pedidos. Si el negocio pide registrar la entrada o abrir la caja, la banda dice «Registra tu entrada para abrir el pedido pagado» o «Abre la caja para abrir el pedido pagado» (en versiones anteriores, «Abre tu turno…») hasta que lo hagas.

*Listo* y *Entregado* piden el mismo permiso de actualizar pedidos: si tu puesto no lo tiene, salen igual y al tocarlos un gerente pone su PIN («Marcar listo el folio …» o «Marcar entregado el folio …»). El PIN vale sólo para ese folio y esa acción.

## Pasos

1. Toca *Ver* en la banda, o *Pedidos por pagar* en el inicio.
2. En «Pagados en línea · ábrelo para cobrar», toca *Abrir y cobrar* en ese pedido. No se pasa tarjeta: se cobra la tarjeta con la que la clienta pagó.
3. Sale «El pedido … ya está en «Por entregar».»: ya se cobró, deja de sonar y su comanda sale sola.
4. Cuando llegue la clienta, búscala con *Folio o nombre* (manda lo que dice la terminal, no la pantalla de su celular). En «Por entregar», toca *Listo* cuando esté preparado y *Entregado* cuando se lo lleve.

## Problemas frecuentes

- «Cobrándose en otra caja…» en el botón: otra caja lo está abriendo; espera.
- «Este pedido ya se abrió» con «El pedido … ya está en «Por entregar».»: otra caja ya lo cobró. Toca *Ver en «Por entregar»* y entrégalo desde ahí.
- «Este pedido ya se cerró» con «El pedido … ya está cerrado: no hay nada que abrir.»: ya se entregó, se cerró como «No lo recogió» o se devolvió.
- «Ese pedido ya no está disponible» con «Se liberó sin cobrarse o venció. No se cobró nada.»: nadie lo abrió a tiempo o su cobro falló; no se le cobró.
- «Confirmando el pago con el banco. Espera unos segundos.»: espera; no lo cobres de otra forma.
- «No se pudo confirmar» con «La lista se está actualizando y dirá dónde quedó el pedido; nunca se cobra dos veces.»: espera a que la lista se actualice y revisa si está en «Por entregar».
- «No se abrió el pedido» con otro texto: ese texto dice por qué.
- La comanda sale sola, una vez, en una terminal o POS con impresora. Si la de un pedido que abrió esta terminal no salió aquí (por ejemplo, una terminal sin impresora), arriba sale «La comanda del pedido … no salió en esta terminal: avísale a cocina» (con varias, «Las comandas de los pedidos W7K3P y W9EMW no salieron en esta terminal: avísale a cocina»; en versiones anteriores a la 2.25.1, «2 comandas no salieron en esta terminal…», sin decir cuáles): avisa a cocina y toca *Entendido*. Desde la 2.25.1, los de la salida de una clase lo avisan en toda terminal prendida, aunque los haya cobrado otra caja.
- Si en «Por entregar» un pedido está abajo, en «Salen solos a su hora», y dice «Pagado · sale sola a las …», es para la salida de una clase: su comanda sale sola a esa hora y todavía no tiene *Listo* ni *Entregado*. Si lo quiere antes, toca *Preparar ya* y confirma *Sí, preparar*. Desde la versión 2.25.1; para lo demás, ve la guía de pedidos para la salida de una clase.
- Si una comanda trae arriba «*** POSIBLE REPETIDA *** revisa si ya salió», pregunta en cocina si ya la tenían antes de prepararla otra vez.
- «No se pudo confirmar. Actualizando pedido…» al tocar *Listo* o *Entregado*: la respuesta no llegó; la terminal vuelve a leer el folio y dice cómo quedó («El folio … quedó entregado»). Si dice «Sin conexión. Estado sin confirmar.», vuelve a tocarlo cuando regrese la red: no se marca dos veces y, si un gerente ya puso su PIN, no se lo vuelve a pedir.
- «Tu puesto ya no tiene este permiso: tócalo otra vez y un gerente pone su PIN»: a tu puesto le quitaron el permiso con la lista abierta. Vuelve a tocarlo y que un gerente ponga su PIN.
- Si en «Por entregar» un pedido dice «Reembolsando…» (en versiones anteriores, «Devolviendo…»), ya no se entrega: no salen *Listo* ni *Entregado*. Un pedido devuelto, entregado o que nadie recogió al terminar el día sale de «Por entregar».
- Si la clienta dice «me cobraron y no recogí» o cambió de opinión: no se le devuelve solo. Lo decide el negocio, y se devuelve desde el panel, a su tarjeta o como saldo a favor; la terminal no devuelve estos pedidos.
- Si la clienta dice que no le deja pagar en línea: la tienda sólo ofrece «Pagar ahora con tarjeta» mientras una caja actualizada esté avisando los pedidos pagados (esta terminal con la app al frente, internet y la sesión de alguien que pueda cobrar, u otra caja actualizada) y la tienda esté abierta. Si no, sólo se ofrece pagar en caja. Si el negocio también prendió «Cobrar con tarjeta aunque no haya nadie en caja», sin caja también se ofrece la tarjeta: se cobra al pedir y el pedido se prepara cuando la clienta llega. Si tu terminal no lo enseña, actualízala; mientras, búscalo en el panel, en *Ventas* › *Pedidos en línea* › *Bandeja*, en «Pagados en espera». En el panel, *Configuración* de *Pedidos en línea* dice si hoy se ofrece.
- Si la clienta dice que le salió un cargo pendiente en su banco: si el pedido sigue en «Pagados en línea · ábrelo para cobrar», su dinero está apartado y se cobra al tocar *Abrir y cobrar*. Si nadie lo abrió a tiempo, se liberó y no se le cobró; quitar el pendiente depende de su banco.
- Si no suena, revisa el volumen de notificaciones de la terminal.

## Sin internet

- El PIN del gerente para *Listo* o *Entregado* necesita conexión: sin ella sale «Necesitas conexión para pedir autorización».
- Si la lista ya estaba abierta cuando se fue la red, el botón dice «Abrir y cobrar necesita conexión»: no se abre, no se cobra y nada queda guardado para después. Con una lista vieja la terminal no suena.
- Si abres *Pedidos por pagar* ya sin red, los pagados en línea no aparecen. Arriba sale «Pedidos por pagar · Sin conexión: los pedidos nuevos no se ven. Si ya pagó en línea, no lo cobres: ábrelo cuando vuelva la conexión.». Si la clienta dice que ya pagó en línea, no la cobres en caja.
- Si la conexión se cae al tocarlo y sale «Sin conexión: no se pudo confirmar. Al volver la conexión la lista dice dónde quedó; nunca se cobra dos veces.», no hagas nada más: al volver la red, revisa si está en «Por entregar».
- Si la red vuelve antes de los 10 minutos, el pedido vuelve a sonar y se abre normal; si no, se libera y no se cobra. Mientras ninguna caja tenga internet, la tienda deja de ofrecer «Pagar ahora con tarjeta» y sólo se puede pagar en caja, salvo que el negocio haya prendido «Cobrar con tarjeta aunque no haya nadie en caja»: entonces se cobra al pedir y el pedido se prepara cuando la clienta llega.
