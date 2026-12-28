---
title: Pedidos para la salida de una clase en el POS Windows
description: Cobra al llegar lo que la clienta pidió para cuando salga de su clase. Su comanda sale sola a la hora; qué hacer si lo quiere antes o no salió.
product: windows
category: pedidos-en-linea
task: pedidos-para-la-salida-de-una-clase
requiredPermissions:
  - payments:create
  - orders:update
money: true
versionMin: 2.25.87
sourceRepo: avoqado-android
sourceRef: cbf6b96d234ecd0e8adf8925bc38817182809015
deviceTested: 2026-12-23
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
  - no salió en esta caja
  - ya es hora de preparar el pedido
  - no salió en la barra revisa la impresora
  - la computadora no se duerme
  - su comanda sale sola a su hora
---

## Antes de empezar

La clienta puede pedir algo de la barra al reservar su clase y encontrarlo listo al salir. No lo paga en línea: lo paga en caja al llegar. Ya pagado no se prepara en ese momento: su comanda sale sola unos minutos antes de que termine su clase (lo que dice «Tiempo de preparación» en el panel), en la impresora o en la pantalla de cocina. Si la clase cambia de hora, la comanda se mueve con ella.

Deja Avoqado abierto en la computadora que imprime, con internet y la sesión de alguien; puede estar minimizado. Mientras haya un pedido para una salida de hoy, ni esa computadora ni su pantalla se duermen solas: es normal. No la suspendas ni cierres Avoqado: así no sale la comanda hasta que lo abras. Con la caja bloqueada con PIN sí sale.

*Ya llegó* pide los permisos de cobrar y de actualizar pedidos; *Preparar ya*, el de actualizar pedidos. Sin ellos los botones no salen, salvo que el negocio tenga prendido el PIN de gerente: entonces salen y, al tocarlos, sale «Se necesita autorización» («Preparar ya el pedido …») y un gerente pone su PIN.

## Pasos

1. En *Más*, toca *Pedidos en línea*. Al final, en «Se prepara al llegar · N», busca el pedido por folio o nombre: dice «Para la salida de hoy, 09:00 · Yoga».
2. Cuando la clienta llegue, toca *Ya llegó* y cóbralo como siempre: efectivo, tarjeta u otro método.
3. El pedido pasa a «Por entregar», abajo, en «Salen solos a su hora», y dice «Pagado · sale sola a las 08:45». Todavía no sale la comanda: es lo correcto.
4. A esa hora sale su comanda con «Para la salida de las 09:00» y el pedido sube, con *Listo* y *Entregado*. Entrégalo cuando la clienta pase por él.
5. Si lo quiere antes, toca *Preparar ya* y confirma *Sí, preparar*: su comanda sale en ese momento y la pantalla dice «… se está preparando».

## Problemas frecuentes

- «Ya pagó y no salió la comanda»: búscalo en «Por entregar», abajo, en «Salen solos a su hora». Si está ahí, todavía no es su hora: dice a qué hora sale. Si lo quiere ya, toca *Preparar ya*.
- «La comanda del pedido … no salió en esta caja: prepáralo o avísale a quien lo prepara» (con varios, «Las comandas de los pedidos W7K3P y W9EMW no salieron en esta caja: prepáralas o avísale a quien las prepara»; con más de seis nombra cinco «y N más»): llegó su hora y el papel no ha salido. Lo dice toda caja con Avoqado abierto, aunque lo haya cobrado otra. Prepáralo o avisa, y toca *Entendido*. Si el papel sale después, la franja se quita sola: no lo prepares dos veces.
- «Ya es hora de preparar el pedido W7K3P. Es para la salida de las 09:00.»: tu negocio no tiene impresora ni pantalla de cocina, así que Avoqado sólo te dice cuándo empezar. Sale 2 minutos y medio después de su hora. Prepáralo y toca *Entendido*.
- «El pedido #W7K3P no salió en Barra. Revisa la impresora.»: lo demás sí salió, pero lo de esa estación no. Si otra caja tiene esa impresora, sale ahí; si no, prepáralo leyendo el pedido. *Reimprimir* saca otra vez el pedido completo.
- La franja también se lee con la caja bloqueada: para tocar *Entendido*, entra con tu PIN. Dentro de Ajustes no se ve hasta que lo cierras.
- Se acabó el papel, quedó la tapa abierta o la impresora está apagada: arréglalo y espera; lo vuelve a intentar solo cada 3 minutos. La comanda puede traer «POSIBLE REPETIDA: revisa si ya salió»: pregunta si ya lo prepararon.
- Llegó la hora y no salió nada: revisa que la computadora que imprime tenga Avoqado abierto, con sesión e internet. Al abrirlo, el papel sale solo si no han pasado 2 horas de su hora; después, prepáralo leyendo el pedido en «Por entregar».
- «Clase cancelada: confirma antes de preparar»: ya lo había pagado y su clase, o su lugar, se canceló. Pregúntale antes de prepararlo; si prefiere su dinero, haz el reembolso.
- «Su clase termina con la barra cerrada: confirma antes de preparar»: su clase cambió a una hora sin barra. Dáselo antes con *Preparar ya* o haz el reembolso.
- «Tiene devolución: revisa qué se prepara»: ya se le devolvió dinero. Prepara sólo lo que sigue pagado.
- Quiere su dinero: haz el reembolso desde su venta, como cualquiera. Si se devuelve completo antes de su hora, ya no se prepara y se va de la lista; si alcanzas a tocar *Preparar ya*, dice «Devuelto: este pedido ya no se prepara.».
- Llegó a pagar cuando su clase ya había terminado: si la barra no ha cerrado, cóbralo igual; se prepara en ese momento.
- No pasó a pagarlo, o su clase se canceló antes de que pagara: no se prepara, no se le cobra nada y el pedido se cierra solo.
- «Para la salida de su clase: todavía no se prepara» en el papel: lo reimprimieron antes de tiempo en una caja sin actualizar. No lo prepares: a su hora sale otra comanda. Actualiza Avoqado en esa caja.
- En *Cuentas*, esa venta dice «Su comanda sale sola a su hora» en lugar de *Reimprimir comanda*: para adelantarla, usa *Preparar ya* en *Pedidos en línea*.
- La clienta dice que no le sale pedir para su clase: sólo sale en clases que terminan en las próximas 48 horas, con la barra abierta a su salida y con una caja actualizada que se haya abierto en los últimos 7 días. «La barra ya está llena para tu salida» quiere decir que se juntaron los que aceptas («Bebidas por salida» en el panel).

## Sin internet

*Ya llegó* y *Preparar ya* necesitan conexión: la pantalla dice «Necesita conexión» y ««Preparar ya» vuelve con la conexión». Si el pedido ya estaba en «Por pagar», sí se cobra en efectivo: dice «Cobro en efectivo guardado: se sube al volver la conexión» y también espera su hora.

A su hora no sale el papel. El pedido dice «Ya es su hora. Si su comanda no ha salido en otra caja, prepáralo: aquí puede salir después.» y, a los 2 minutos y medio, la franja de arriba dice cuáles faltan, también los que cobraste sin internet. Prepáralos; el papel sale al volver la conexión y no hay que hacerlos otra vez.
