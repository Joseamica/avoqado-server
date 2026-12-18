---
title: Confirmar, registrar la llegada o completar una cita en el POS Android
description: Abre una cita del Calendario y márcala como confirmada, llegada, completada o no presentada en el POS Android.
product: android
category: reservas
task: atender-una-cita
requiredPermissions:
  - reservations:read
  - reservations:update
featureCode: RESERVATIONS
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: 635edfbab2376780c613c5afe7a982e26e6292b3
keywords:
  - la reserva ahora es de 2 personas
  - cambiaron las personas de la reserva
  - no se cobró la cita
  - ya se pagó en la cuenta
  - confirmar cita
  - check-in
  - registrar llegada
  - completar cita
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
  - ya trae un anticipo pagado en línea
  - pagar después de una clase
  - no se pudo diferir el pago
  - no se pudo dejar para después
  - al llegar se abrió otra cuenta
---

## Antes de empezar

*Calendario* sólo sale cuando en este aparato se activaron las reservas (en *Más*, *Reservaciones* y luego *Activar reservas*) y el plan las incluye.

## Pasos

1. En *Calendario*, toca la cita.
2. Si el cliente confirmó que viene, toca *Confirmar*.
3. Cuando llegue, toca *Check-in*.
4. Al terminar el servicio, toca *Completar*.
5. Si no llegó, toca *No se presentó*.

## Problemas frecuentes

- Cada botón se prende sólo en su momento: *Confirmar* en una cita pendiente, *Check-in* y *No se presentó* antes de la llegada, y *Completar* después del *Check-in*.
- Sin el permiso de editar reservaciones, los botones salen apagados.
- La comanda de la llegada sale una sola vez, al tocar *Check-in* con la cita abierta. Si no salió (la impresora estaba apagada o sin papel, o cerraste la cita antes de que terminara de guardar), no se vuelve a imprimir desde la cita: avísale a quien la va a atender.
- Si la clienta pagó en línea al reservar, al tocar *Check-in* su cuenta se abre con ese pago ya puesto («Pagado en línea»): cobra sólo lo que falta. En *Más*, *Cuentas*, la cuenta dice «Pagado en línea» debajo del total (una versión anterior no lo dice), y el botón *Cobrar* trae sólo lo que falta; si ya está todo pagado, no hay botón. Ese pago no lo cobró nadie en la caja ni entra a tu caja; en *Ventas* (si tu puesto tiene «Ventas») sale como «Pagado en línea» (en una versión anterior, «Otro»). Si lo pagado es más que la cuenta, la cuenta sólo toma lo que cubre: no devuelvas la diferencia por tu cuenta, pide que lo revise una persona del equipo de Avoqado.
- Ese pago no se devuelve desde la caja: en *Ventas*, *Emitir reembolso* y *Cambio*, si te salen, están apagados (en una versión anterior, el aviso sale al intentarlo) y dice «Este pago se hizo en línea al reservar: se devuelve desde la reservación (deshaz la llegada y cancélala), no desde la caja.». Al cancelar, se regresa o no según la política de cancelación del negocio: no le prometas el dinero antes. Deshacer la llegada todavía no tiene botón en el POS ni en el panel: pide que lo haga una persona del equipo de Avoqado. Si la cuenta ya tiene otro cobro, primero reembolsa ese cobro.
- Si al cobrar sale «Esta reservación ya trae un anticipo pagado en línea. Marca su llegada («Llegó») y cobra su cuenta: ahí ya viene descontado.», no la cobres como venta nueva: toca *Check-in* en la cita y cobra la cuenta que se abre.
- Si al cobrar una cita sale «Esta cita ya tiene su cuenta …: cóbrala ahí.» o «La cuenta de esta cita ya se juntó con la cuenta …, donde va su servicio: cóbrala ahí.», no la cobres como venta nueva: en *Más*, *Cuentas*, abre la cuenta con ese número y cóbrala ahí, que ya trae el servicio. Si el aviso dice que ya se pagó, no se cobra otra vez: lo que vendas de más va en una venta nueva.
- Ese aviso sale como «No se cobró» en cuanto tocas *Cobrar*, antes de elegir cómo pagar, y su único botón es *Volver al carrito*: no recibas el dinero ahí. Sin internet no sale y se cobra como siempre. En una versión anterior sale hasta después de elegir cómo pagar, como «Error en el pago».
- Si además dice «Si ya recibiste el dinero, no quedó registrado.», ese dinero no entró a ninguna venta: si la cuenta del aviso todavía debe, cóbrala con él; si ya estaba pagada, regrésaselo.
- Si dejas una clase para después con *Pagar después*, su cuenta queda ligada a la cita: al tocar *Check-in* se usa esa misma cuenta y no se abre otra. Si antes quitaste la clase del carrito, la cuenta ya no va con la cita. En una versión anterior (o con una venta que se guardó en *Carritos guardados* con una versión anterior), *Pagar después* abre una cuenta aparte y al llegar se abre otra con la misma clase: cobra sólo una.
- Si al tocar *Pagar después* con una clase sale «No se pudo diferir el pago» con «Esta cita ya tiene su cuenta …: cóbrala ahí.», no se creó otra cuenta y la clase sigue en el carrito: toca *Entendido*, vacía el carrito y cobra la cuenta del aviso en *Más*, *Cuentas*. Si la dejaste para después sin internet y al volver el internet la cita ya tenía su cuenta, la venta vuelve a *Carritos guardados* con «No se pudo dejar para después: …»: tampoco se creó otra cuenta.
- Si dice «La reserva de … ahora es de 2 personas y el carrito trae 1. Ajusta el carrito y vuelve a cobrar.» (con los números de esa cita), alguien cambió las personas de la reserva después de que armaste el carrito: toca *Volver al carrito*, pon en la clase la cantidad de personas que dice el aviso y cobra otra vez. Si además dice «Si ya recibiste el dinero, no quedó registrado.», ese dinero no entró a ninguna venta: úsalo en ese nuevo cobro: pide sólo lo que falta o regresa lo que sobra. Sin internet no sale: se cobra lo que trae el carrito y una persona del equipo de Avoqado revisa la diferencia.

## Sin internet

- Desde la versión 2.25.76, confirmar, registrar la llegada (*Check-in*), completar y marcar *No se presentó* necesitan internet: sin conexión sale, por ejemplo, «Sin conexión: para marcar la llegada necesitas internet. Inténtalo cuando regrese.» (o «… para confirmar la reserva…», «… para completar la reserva…», «… para marcar «No se presentó»…»). La cita no cambia y no se guarda nada en el aparato: hazlo otra vez cuando vuelva el internet.
- Mientras espera la respuesta, el botón dice «Guardando…» y los demás salen apagados. No se repite solo: aunque la app tenga que volver a mandarlo por dentro (por ejemplo, al renovar la sesión), Avoqado lo guarda una sola vez.
- Si la conexión falla justo en ese momento, sale «Sin conexión: no sabemos si se guardó. Revisa la reserva.» y la cita como está en ese momento; al marcar la llegada agrega «Si ya dice «En curso», puede que su comanda no haya salido: confírmalo con quien la atiende.». Si la cita ya dice *En curso*, la llegada sí quedó. Si no cambió, cuando vuelva el internet toca el mismo botón otra vez: si el primero sí había llegado, no se aplica dos veces y la comanda sale una sola vez.
- Si al marcar la llegada sale «Ya estaba así: no se cambió nada.», la llegada ya estaba marcada (otra tablet, la computadora, el kiosco o tu toque anterior): no sale otra comanda.
- Si al marcar la llegada sale «Se registró la llegada, pero no se abrió su cuenta. Revisa la cita antes de cobrarla.», la llegada sí quedó pero su cuenta no se abrió sola: revisa la cita antes de cobrar nada. Si la visita ya está pagada (con un pase como TotalPass o Wellhub, o con créditos de un paquete), no se cobra.
- Si marcas la llegada de una cita de otra sucursal (no la que tienes abierta), la comanda no sale en las impresoras de la tuya: avísale a quien la va a atender.
- En una versión anterior a la 2.25.76, sin internet sale «Sin conexión: … al volver el internet.» (o «Guardado sin conexión» al crear o editar): el cambio quedó guardado en el aparato para mandarse después. Al actualizar, lo que haya quedado guardado así ya no se manda solo: sale en *Operaciones por revisar* con «Se guardó sin internet en una versión anterior: revisa la reserva y repítelo si hace falta.» (o «Pudo haber llegado al servidor: revisa la reserva antes de repetirla.»). Abre la cita en *Calendario*, hazlo otra vez sólo si no quedó, y descarta la fila.
