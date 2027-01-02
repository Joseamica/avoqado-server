---
title: Confirmar, registrar la llegada, cobrar o completar una cita en el POS Android
description: Abre una cita del Calendario y confírmala, marca su llegada, cóbrala, complétala o márcala como no presentada, en el POS Android.
product: android
category: reservas
task: atender-una-cita
requiredPermissions:
  - reservations:read
  - reservations:update
featureCode: RESERVATIONS
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: e527fb6a01448bba5f936a8ea81053558463d8a5
keywords:
  - la reserva ahora es de 2 personas
  - cambiaron las personas de la reserva
  - no se cobró la cita
  - ya se pagó en la cuenta
  - confirmar cita
  - check-in
  - marcar llegada
  - no me sale marcar llegada
  - ya no sale check-in
  - registrar llegada
  - completar cita
  - completé la cita y no la cobré
  - cobrar una cita que ya estaba agendada
  - falta cobrar la cita
  - no se presentó
  - no show
  - no me deja marcar llegada sin internet
  - no puedo confirmar la cita sin internet
  - no sabemos si se guardó
  - ya estaba así
  - check-in sin internet
  - guardando
  - no salió la comanda de la llegada
  - reimprimir comanda
  - la cuenta ya trae un pago
  - esta cita ya tiene su cuenta
  - la cita ya se pagó
  - pagado en línea
  - me cobró doble el anticipo
  - no me deja reembolsar el anticipo
  - ya trae un pago en línea
  - pagar después de una clase
  - no se pudo diferir el pago
  - no se pudo dejar para después
  - al llegar se abrió otra cuenta
  - la clase gratis no abrió cuenta
  - la cita salió con descuento
  - la cita no trae el descuento del día
  - quitar el descuento de la cita
  - la atendió otra persona
  - cambiar quién atendió la cita
  - la comisión de la cita salió a otra persona
  - no me sale cambiar quién atendió
  - deshacer llegada
  - marqué la llegada por error
  - le di check-in a otra clienta
  - quitar el check-in
  - no me sale deshacer llegada
  - agregar un producto a la cita
  - cobrar un extra junto con la cita
  - la clienta quiere otra cosa además de su cita
  - quitar un producto de la cuenta de la cita
  - agregué un producto por error a la cita
  - cancelar producto de la cita
  - no me sale cancelar producto
  - no sabemos si se canceló
  - no me sale agregar productos
  - la cuenta de la cita cambió
  - no sabemos si se agregó
  - no me sale el botón de check-in
  - no me sale completar
  - la cita no trae botones
  - los botones de la cita salen en blanco
  - círculos sin texto en la cita
---

## Antes de empezar

*Calendario* sólo sale si el plan incluye las reservas y están activadas: en *Más*, *Reservaciones*, toca *Activar reservas*. Desde la versión 2.25.88 basta activarlas una vez para todas las cajas de la sucursal; antes, en cada una.

## Pasos

1. En *Calendario*, toca la cita.
2. Si el cliente confirmó que viene, toca *Confirmar*.
3. Cuando llegue, toca *Marcar llegada*. Si dice «Falta cobrar $… de su cuenta …», toca *Cobrar $…* ahí mismo o busca ese folio en *Más* › *Cuentas*. Si dice que está en una mesa, cóbrala en *Mesas*.
4. Al terminar el servicio, toca *Completar*.
5. Si no llegó, toca *No se presentó*.
6. Si marcaste la llegada por error, toca *Deshacer llegada* y, en la ventana que sale, otra vez *Deshacer llegada*.

## Problemas frecuentes

- Desde la versión 2.25.85 sólo salen los botones que puedes usar en ese momento: *Confirmar* en una cita pendiente, *Marcar llegada* y *No se presentó* antes de la llegada, y *Completar* después de la llegada. Antes de la 2.25.86, *Marcar llegada* se llama *Check-in* y la cita que ya llegó dice *En curso*. Antes de la 2.25.85 salen todos, en gris los que no puedes usar; y en un teléfono o una terminal salen en blanco, como círculos sin texto: actualiza la app.
- Si no sale ningún botón, la cita ya se completó, se canceló o se marcó *No se presentó*, o no tienes permiso de editar reservaciones (con el de cancelar, sólo sale *Cancelar*).
- Si la cuenta de la cita sale con un descuento que nadie puso, o sin uno que esperabas: es el que el dueño marcó para la caja (en el panel, *Caja*). Entra solo al marcar la llegada, si el servicio participa y la hora de la cita cae en su día y su horario; llegar antes o tarde no lo cambia. Si el cliente ya pagó un anticipo, el descuento sólo baja la cuenta hasta lo que pagó: si pagó todo, no baja. Un servicio pagado con paquete no lleva descuento; sus extras, si se cobran aparte, sí.
- Para quitar ese descuento (desde la versión 2.25.88): en *Más*, *Cuentas*, abre la cuenta «RES-…», toca *Quitar descuento* debajo del servicio y otra vez *Quitar descuento*. Ahí no se puede volver a poner. Si la cuenta ya está pagada (por ejemplo, con el anticipo), ese botón no sale. Si tu puesto no tiene permiso y el negocio tiene prendido el *PIN de gerente*, sale el teclado para que un gerente ponga el suyo; si lo tiene apagado, dice que no tienes permiso y lo quita alguien que sí lo tenga. Sale apagado, y dice por qué, sin internet o si el plan no lo incluye. Si dice «No sabemos si se quitó. Tócalo otra vez: no se quita dos veces.», hazlo así. En una versión anterior la cuenta sólo dice «Descuento −$…», sin botón. Si el cliente trae un cupón mejor, se cambia en *Mesas* si su cuenta está en una mesa y todavía no tiene ningún pago; si ya pagó algo, aunque sea su anticipo, no le quites el descuento: el cupón ya no entra.
- *Completar* no cobra. Desde la versión 2.25.85, si la cuenta que se abrió al llegar sigue sin cobrar, la cita dice «Falta cobrar $… de su cuenta RES-….» desde la llegada, y otra vez al tocar *Completar*: toca *Cobrar $…* ahí mismo, o cóbrala en *Más*, *Cuentas*. Si dice «Está en una mesa: cóbrala en Mesas.», hazlo en *Mesas*; si agrega «en un aparato que esté en ese modo», este aparato no tiene *Mesas*: cóbrala en uno que sí. Sin internet, ese *Cobrar* sale apagado. Si no dice nada, no hay nada que cobrarle: su cuenta ya no debe, la cita no tiene cuenta o la pagó un paquete. Una versión anterior no avisa: revisa *Más*, *Cuentas*.
- *Deshacer llegada* (desde la versión 2.25.85) regresa la cita a como estaba antes de marcarla. Si al llegar se abrió su cuenta y sigue sin cobrar, también se cancela y el aviso dice cuál («Llegada deshecha», «Se canceló su cuenta RES-….»). El anticipo pagado en línea se queda en la cita, salvo que ya se haya pedido devolverlo. La comanda que ya salió no se regresa: avísale a quien la iba a atender.
- *Deshacer llegada* no sale si la cita ya se completó, si no tienes permiso de editar reservaciones, si esa llegada corrigió un *No se presentó* o si es de un pase como TotalPass o Wellhub. En una versión anterior a la 2.25.85 tampoco sale: actualiza la app o hazlo en el panel.
- Si al deshacerla sale «Esta reserva ya tiene un cobro: mientras lo tenga, la llegada no se puede deshacer.», revisa si la clienta sí vino: entonces la llegada está bien. Si ese cobro también fue un error, reembólsalo y vuelve a tocar *Deshacer llegada*. Si sale «Su cuenta … ya no trae sólo lo de la reserva: mientras siga así, la llegada no se puede deshacer.», alguien le agregó o le quitó algo a esa cuenta: ábrela en *Más*, *Cuentas*, para ver qué trae; si fue algo agregado por error, *Cancelar producto* lo quita y ya se puede deshacer. Si sale «Su cuenta se separó o se juntó con otra (…): mientras siga así, la llegada no se puede deshacer.», no canceles ni reembolses esa cuenta para poder deshacerla: ahí puede haber cosas de otra persona. La cita se queda *Llegó* y se puede completar. En los tres casos no cambió nada.
- Si la llegada la marcó otra persona (o la clienta en el kiosco) y su cuenta sigue sin cobrar, sale el teclado para que un gerente ponga su código. Si nadie lo pone, sale «Esta llegada la marcó otra persona y su cuenta sigue sin cobrar: para deshacerla hace falta un gerente.» y no cambia nada.
- Si la atendió otra persona (desde la versión 2.25.88): ya que dice *Llegó*, y antes de cobrarle, abre la cita, toca *Cambiar quién atendió* debajo de *Personal* y toca a quien de verdad atendió. Sale «Listo: … atendió a …»: su cuenta también pasa a esa persona y, si el negocio paga comisión a quien atiende, al cobrarla será suya. La hora y el precio no cambian; la comisión de lo que ya pagó (por ejemplo, un anticipo) se queda como estaba. En una versión anterior no sale el botón: actualiza la app o cámbialo en el panel.
- Si en lugar de *Cambiar quién atendió* dice «La cuenta … ya se cerró: quién atendió ya no se cambia.», ya se cobró: la cita se queda así y la diferencia de comisión la arregla quien paga al personal, con un ajuste. Si dice «La cuenta se separó o se juntó con la …», tampoco se cambia. Si no sale ni el botón ni un motivo, no tienes permiso de editar reservaciones, la cita todavía no llega o es una clase: en una clase se cambia a quien la da, en el panel.
- Si al cambiarla sale «Alguien más la acaba de cambiar. Revisa cómo quedó y vuelve a intentarlo.», la cita ya enseña a quien quedó. Si sale «Esa persona ya tiene otra a esa hora: …», toca *Completar* en la que estás viendo (si ya terminó) y vuelve a cambiarla: ya completada, se deja.
- La comanda de la llegada sale una sola vez, al tocar *Marcar llegada* con la cita abierta. Si no salió (la impresora estaba apagada o sin papel, o cerraste la cita antes de que terminara de guardar), no se vuelve a imprimir desde la cita: avísale a quien la va a atender.
- Si la clienta pagó en línea al reservar, al tocar *Marcar llegada* su cuenta se abre con ese pago ya puesto («Pagado en línea»): cobra sólo lo que falta. En *Más*, *Cuentas*, la cuenta dice «Pagado en línea» debajo del total (una versión anterior no lo dice), y el botón *Cobrar* trae sólo lo que falta; si ya está todo pagado, no hay botón. Ese pago no lo cobró nadie en la caja ni entra a tu caja; en *Ventas* (si tu puesto tiene «Ventas») sale como «Pagado en línea» (en una versión anterior, «Otro»). Si lo pagado es más que la cuenta, la cuenta sólo toma lo que cubre: no devuelvas la diferencia por tu cuenta, pide que lo revise una persona del equipo de Avoqado.
- Si dejó su anticipo en la caja (desde la versión 2.25.88), su cuenta dice «Anticipo en efectivo» o «Anticipo por transferencia» en lugar de «Pagado en línea»: cobra sólo lo que falta. Ése sí se devuelve en la caja, desde su cita, con *Devolver $…*.
- Lo pagado en línea no se devuelve desde la caja: en *Ventas* (si tu puesto tiene «Ventas»), *Emitir reembolso* y *Cambio*, si te salen, están apagados (en una versión anterior, el aviso sale al intentarlo) y dice «Este depósito se pagó en línea. Devuélvelo en el panel, desde su cita, con «Devolver depósito». Si su cuenta ya tiene otro cobro, primero reembolsa ese cobro.». Al devolverlo ahí, su cuenta se cancela y el dinero regresa a su tarjeta; lo hace quien tiene permiso para cancelar reservaciones.
- Si arriba de la cita dice «Anticipo sin usar: $… · ¿Qué pasó en la caja?» o «Depósito sin usar: …» (desde la versión 2.25.88), sigue la guía de contestar «¿Qué pasó en la caja?» por un anticipo sin usar.
- Si marcas *No se presentó* y el cliente había pagado un depósito al reservar, desde la versión 2.25.88 pregunta «¿Qué hacemos con sus $…?»: *Se le devuelven* o *El negocio se los queda*. Si dice «Sus $… quedan sin decidir: pide a un gerente que conteste en la reserva.», márcalo igual: un gerente lo contesta después en esa cita.
- Si al cobrar sale «Esta reservación ya trae un pago en línea. Marca su llegada («Llegó») y cobra su cuenta: ahí ya viene descontado.», no la cobres como venta nueva: toca *Marcar llegada* en la cita y cobra la cuenta que se abre.
- Si al cobrar una cita sale «Esta cita ya tiene su cuenta …: cóbrala ahí.» o «La cuenta de esta cita ya se juntó con la cuenta …, donde va su servicio: cóbrala ahí.», no la cobres como venta nueva: en *Más*, *Cuentas*, abre la cuenta con ese número y cóbrala ahí, que ya trae el servicio. Si el aviso dice que ya se pagó, no se cobra otra vez: lo que vendas de más va en una venta nueva.
- Ese aviso sale como «No se cobró» en cuanto tocas *Cobrar*, antes de elegir cómo pagar, y su único botón es *Volver al carrito*: no recibas el dinero ahí. Sin internet no sale y se cobra como siempre. En una versión anterior sale hasta después de elegir cómo pagar, como «Error en el pago».
- Si además dice «Si ya recibiste el dinero, no quedó registrado.», ese dinero no entró a ninguna venta: si la cuenta del aviso todavía debe, cóbrala con él; si ya estaba pagada, regrésaselo.
- Para cobrar un extra junto con la cita (desde la versión 2.25.85): en *Más*, *Cuentas*, abre la cuenta que se abrió al llegar (empieza con «RES-») y toca *Agregar productos*. Toca o escanea lo que lleva y luego *Agregar $… a la cuenta*: *Cobrar* ya trae todo junto. Su comanda sale en ese momento; si la cocina usa pantalla, aparece ahí al cobrar. Lo que se vende por peso y los combos no salen: cóbralos aparte, en *Cobrar*. En una versión anterior no hay ese botón: cobra el extra en una venta nueva.
- Si el paquete pagó la cita, mira lo que dice su cuenta (desde la versión 2.25.88). «Pagada con paquete: no hay nada que cobrar.»: ahí termina, no se cobra ni se cierra. Si ofrece *Cobrar*, cobra lo que falte (otra persona sin crédito, un extra). Si ofrece *Cerrar cuenta ($0.00)*, ciérrala aunque no le hayas agregado nada: así se descuenta lo que el servicio gasta de tu inventario. La que dice «Pagada con paquete» no sale en *Abiertas* ni en *Pendientes* de *Más*, *Cuentas*, ni frena el cierre del día; para verla, elige *Todos* o búscala por su folio. Si le agregas algo, vuelve a salir. En una versión anterior puede decir «Pendiente» en $0.00: no la cobres otra vez.
- En *Más*, *Cuentas*, la cuenta de una cita dice el nombre del cliente y la hora de su cita (desde la versión 2.25.88; antes, búscala por su folio «RES-…»).
- Si la clase o la cita es gratis y no lleva extras con costo, al marcar la llegada no se abre cuenta: no hay nada que cobrar. Lo que la clienta compre ese día se cobra aparte, como venta nueva.
- *Agregar productos* sólo sale en la cuenta que se abrió al marcar la llegada, mientras siga abierta. También si dice «Pagada con paquete»: búscala en *Todos* y agrégale ahí lo que lleve, no abras otra venta. La de una cita con mesa se atiende en *Mesas*. Sale apagado, y dice por qué, sin internet, si tu puesto no puede crear ventas o si el plan no lo incluye.
- Si al agregar dice «Esta cuenta cambió: ahora dice $…. Revísala antes de agregar.», alguien le agregó o le quitó algo mientras elegías: mira lo que ya trae y, si todavía falta lo tuyo, toca *Agregar $… a la cuenta* otra vez. Si dice «No sabemos si se agregó. Toca «Agregar» otra vez: no se duplica.», hazlo así; si saliste sin hacerlo y el producto sí quedó en la cuenta, saca su comanda con *Reimprimir comanda*. Si dice «Esta cuenta ya se cobró. No se agregó: cóbralo en una venta nueva.», cobra el extra aparte.
- Si agregaste algo por error (desde la versión 2.25.85): en *Más*, *Cuentas*, abre la cuenta «RES-…», toca *Cancelar producto* debajo de ese producto, elige el motivo y toca *Cancelar producto*. *Cobrar* baja solo. Si tu puesto no puede cancelar productos, sale el teclado para que un gerente ponga su código. La comanda que ya salió no se regresa: avísale a quien lo prepara. Antes de tocar *Agregar* se quita con el botón de menos.
- *Cancelar producto* sólo sale en lo que se agregó después, no en lo que la clienta reservó. Sale apagado, y dice por qué, sin internet, si el plan no lo incluye o si la cuenta ya tiene un pago hecho en caja («Esta cuenta ya tiene un pago hecho en caja: para cancelar un producto, primero devuelve ese pago.»). El anticipo pagado en línea no estorba.
- Si al cancelar dice «No sabemos si se canceló. Tócalo otra vez: no se quita dos veces.», hazlo así. Si dice «Ese producto ya no está en la cuenta.», ya se quitó. Si dice «Esta cuenta cambió: ahora dice $…. Cierra esta ventana y revísala antes de cancelar.», alguien la movió mientras elegías: ciérrala y mira qué trae.
- En una versión anterior no sale *Cancelar producto*. Sin anticipo: en el panel, *Reportes*, *Cuentas por cobrar*, toca ⋯ y *Cancelar cuenta*; luego *Deshacer llegada* y marca su llegada otra vez. Con anticipo: cobra la cuenta y un encargado reembolsa ese producto.
- Si dejas una clase para después con *Pagar después*, su cuenta queda ligada a la cita: al tocar *Marcar llegada* se usa esa misma cuenta y no se abre otra. Si antes quitaste la clase del carrito, la cuenta ya no va con la cita. En una versión anterior (o con una venta que se guardó en *Carritos guardados* con una versión anterior), *Pagar después* abre una cuenta aparte y al llegar se abre otra con la misma clase: cobra sólo una.
- Si al tocar *Pagar después* con una clase sale «No se pudo diferir el pago» con «Esta cita ya tiene su cuenta …: cóbrala ahí.», no se creó otra cuenta y la clase sigue en el carrito: toca *Entendido*, vacía el carrito y cobra la cuenta del aviso en *Más*, *Cuentas*. Si la dejaste para después sin internet y al volver el internet la cita ya tenía su cuenta, la venta vuelve a *Carritos guardados* con «No se pudo dejar para después: …»: tampoco se creó otra cuenta.
- Si dice «La reserva de … ahora es de 2 personas y el carrito trae 1. Ajusta el carrito y vuelve a cobrar.» (con los números de esa cita), alguien cambió las personas de la reserva después de que armaste el carrito: toca *Volver al carrito*, pon en la clase la cantidad de personas que dice el aviso y cobra otra vez. Si además dice «Si ya recibiste el dinero, no quedó registrado.», ese dinero no entró a ninguna venta: úsalo en ese nuevo cobro: pide sólo lo que falta o regresa lo que sobra. Sin internet no sale: se cobra lo que trae el carrito y una persona del equipo de Avoqado revisa la diferencia.

## Sin internet

- Desde la versión 2.25.76, confirmar, registrar la llegada (*Marcar llegada*), completar y marcar *No se presentó* necesitan internet: sin conexión sale, por ejemplo, «Sin conexión: para marcar la llegada necesitas internet. Inténtalo cuando regrese.» (o «… para confirmarla…», «… para completarla…», «… para marcar «No se presentó»…»). La cita no cambia y no se guarda nada en el aparato: hazlo otra vez cuando vuelva el internet.
- *Deshacer llegada* también necesita internet: sin conexión sale apagado, con «Sin conexión: para deshacer la llegada necesitas internet. Inténtalo cuando regrese.». Si la conexión falla a media espera y la cita sigue *Llegó*, tócalo otra vez: no se deshace dos veces. Si sale «Esa llegada ya se deshizo. La de ahora es otra, más nueva: revísala.», alguien ya la volvió a registrar: mira la hora antes de tocar algo. Si al tocar *Marcar llegada* sale «Esa llegada ya se deshizo. Si ya llegó, márcala otra vez.», tócalo otra vez sólo si ya está ahí.
- *Cambiar quién atendió* también necesita internet: sin conexión sale apagado, con «Sin conexión: para cambiar quién atendió necesitas internet. Inténtalo cuando regrese.».
- Mientras espera la respuesta, el botón dice «Guardando…» y los demás salen apagados. No se repite solo: aunque la app tenga que volver a mandarlo por dentro (por ejemplo, al renovar la sesión), Avoqado lo guarda una sola vez.
- Si la conexión falla justo en ese momento, sale «Sin conexión: no sabemos si se guardó. Revisa cómo quedó.» y la cita como está en ese momento; al marcar la llegada agrega «Si ya dice «Llegó», puede que su comanda no haya salido: confírmalo con quien la atiende.». Si la cita ya dice *Llegó*, la llegada sí quedó. Si no cambió, cuando vuelva el internet toca el mismo botón otra vez: si el primero sí había llegado, no se aplica dos veces y la comanda sale una sola vez.
- Si al marcar la llegada sale «Ya estaba así: no se cambió nada.», la llegada ya estaba marcada (otra tablet, la computadora, el kiosco o tu toque anterior): no sale otra comanda.
- Si al marcar la llegada sale «Se registró la llegada, pero no se abrió su cuenta. Revisa cómo quedó antes de cobrarle.» (en una versión anterior a la 2.25.88, «Revisa la cita…»), la llegada sí quedó pero su cuenta no se abrió sola: revisa la cita antes de cobrar nada. Si la visita ya está pagada (con un pase como TotalPass o Wellhub, o con créditos de un paquete), no se cobra.
- Si marcas la llegada de una cita de otra sucursal (no la que tienes abierta), la comanda no sale en las impresoras de la tuya: avísale a quien la va a atender.
- En una versión anterior a la 2.25.76, sin internet sale «Sin conexión: … al volver el internet.» (o «Guardado sin conexión» al crear o editar): el cambio quedó guardado en el aparato para mandarse después. Al actualizar, lo que haya quedado guardado así ya no se manda solo: sale en *Operaciones por revisar* con «Se guardó sin internet en una versión anterior: revisa cómo quedó y repítelo si hace falta.» (o «Pudo haber llegado al servidor: revisa la reserva antes de repetirla.»). Abre la cita en *Calendario*, hazlo otra vez sólo si no quedó, y descarta la fila.
