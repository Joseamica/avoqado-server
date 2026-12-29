---
title: Cobrar con tarjeta en línea los pedidos que entran solos, en el panel
description: Prende «Pagar en línea» con «No, entran solos» y, si te sale la casilla, cobra también con la caja apagada: qué piden, qué ve la clienta y por qué no se ofrece.
product: dashboard
category: pedidos-en-linea
task: pagar-en-linea-pedidos-que-entran-solos
requiredPermissions:
  - online-orders:manage
featureCode: ONLINE_ORDERING
gateKind: FEATURE
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 1c1d2ad51592f8fc3267e2f4fa8f33ceeb5a0dcf
browserTested: 2026-12-24
keywords:
  - pagar en línea
  - pagar ahora con tarjeta
  - cobrar con tarjeta en la tienda en línea
  - pedidos que entran solos
  - no me deja pagar en línea
  - no sale pagar ahora
  - no se ofrece pagar en línea
  - me salió pendiente en el banco
  - cargo pendiente en mi tarjeta
  - me apartaron el dinero
  - me cobraron sin que me atendieran
  - cobrar con tarjeta aunque no haya nadie en caja
  - cobrar con la caja apagada
  - pagar con tarjeta con la tienda cerrada
  - cobrar pedidos de noche con tarjeta
  - no me deja prender cobrar con tarjeta
  - ahora no se ofrece
  - sin caja conectada
  - falta una caja que pueda recibir pedidos pagados
  - confirmando el pago
  - falta tu pago
  - se salió antes de pagar
  - comprobando tu pedido
  - no sabe si su pedido llegó
  - bebidas por salida
  - pedir al reservar la clase
  - las clientas no ven pedir para su salida
  - la barra ya está llena para tu salida
  - salen solos a su hora
---

## Antes de empezar

Necesitas el permiso «Configurar pedidos en línea» y un plan que incluya Pedidos en línea. *Pagar en línea* es el interruptor de la tarjeta cuando los pedidos entran solos; viene apagado y no copia lo que tenías en «Sí, alguien del personal lo acepta».

Cómo funciona con una caja atendiendo: la clienta paga con tarjeta al pedir y su dinero se aparta. Se cobra cuando una caja (terminal o POS actualizados) abre su pedido con *Abrir y cobrar*. Si nadie lo abre en 10 minutos (o antes, si cierra la tienda), se libera y no se le cobra. Nadie acepta ni rechaza el pedido, y el panel no lo puede abrir ni cobrar.

Para prenderlo hace falta:

- Una cuenta de Stripe que ya pueda cobrar. Sin ella, el interruptor sale en gris con «Para cobrar con tarjeta en línea, date de alta en Stripe.» o «Tu cuenta de Stripe todavía no puede cobrar.» y la liga *Conectar Stripe* o *Revisar Stripe* (sólo la ve un administrador o el dueño).
- Una terminal o un POS actualizados que ya hayan avisado pedidos pagados en los últimos 7 días.
- Lo que pide «No, entran solos»: tu horario de pedidos y un aparato que cobra folios conectado.

*Cobrar con tarjeta aunque no haya nadie en caja* es otra casilla y viene apagada; si no la ves, todavía no está disponible en tu panel. Prendida, con la caja apagada o fuera de horario a la clienta se le cobra al pedir. Su pedido se prepara cuando llega y en la caja tocan *Ya llegó*. Si no llega, no se devuelve solo: te queda pendiente para reembolsarle o marcar que ya se entregó. Los reembolsos no regresan la comisión del cobro. Con ella prendida, debajo de *Pagar en línea* también dice «Si no hay nadie en caja, se le cobra al pedir.»

Esa casilla pide cuatro cosas y sale en gris con la que falte:

- «Falta poner la tienda en «No, entran solos».»
- «Falta prender «Recibir pedidos aunque no haya nadie en caja».»
- «Falta prender «Pagar en línea».»
- «Falta una caja que pueda recibir pedidos pagados: actualiza la terminal o el POS y ábrelo una vez con alguien que pueda cobrar.» Cuenta la que se haya abierto en los últimos 7 días.

## Pasos

1. En *Ventas* › *Pedidos en línea* › *Configuración*, en «¿Alguien tiene que aceptar cada pedido?», elige *No, entran solos*.
2. Prende *Pagar en línea*. Debajo dice «El cliente paga con tarjeta al pedir: su dinero se aparta y se cobra cuando una caja abre su pedido. Si nadie lo abre en 10 minutos, se libera y no se le cobra.»
3. Toca *Guardar*. Si sale «Configuración guardada», ya quedó.
4. Lee la línea debajo de *Pagar en línea*: «Ahora tus clientes ven «Pagar ahora».» quiere decir que ya se ofrece.
5. Con la tienda abierta, deja al frente una terminal o un POS actualizados, con internet y la sesión de alguien que pueda abrir y cobrar pedidos (cocina no): es la caja que suena y abre los pedidos pagados.
6. Para cobrar sin nadie en caja, si te sale esa casilla: prende *Recibir pedidos aunque no haya nadie en caja* y *Cobrar con tarjeta aunque no haya nadie en caja*, toca *Sí, cobrar al pedir* y *Guardar*.

## Qué ve la clienta

Con una caja atendiendo:

- En «¿Cómo quieres pagar?» elige *Pagar ahora con tarjeta* o *Pagar en caja*. Para pagar en línea tiene que entrar a su cuenta (WhatsApp, correo o Google): si no ha entrado, al tocar *Pedir* le pide «Entra a tu cuenta».
- Antes de pagar lee: «Se cobra a tu tarjeta cuando <tu negocio> abra tu pedido; si nadie lo abre a tiempo, no se te cobra. Si no lo recoges o cambias de opinión, no se te devuelve solo: lo decide <tu negocio>.»
- Ya pagado ve «Avisando a <tu negocio>… se te cobra cuando abra tu pedido.» y, abierto, «¡Pagado! Lo están preparando», la hora estimada y «Pasa por él con tu nombre o tu folio.» Ya pagado no lo puede cancelar desde su celular.
- Si nadie lo abre a tiempo: «<tu negocio> no pudo atender tu pedido. No se te cobró.» y «Si viste un cargo, tu banco lo liberará en unos días.»
- Si no pasa por él: al terminar el día ve «No lo recogiste» y «Si quieres que te devuelvan tu pago, habla con <tu negocio>.»

Sin nadie en caja o fuera de horario, si prendiste *Cobrar con tarjeta aunque no haya nadie en caja*:

- Elige *Pagar con tarjeta ahora · se prepara cuando llegues* o *Pagar en caja al llegar*. Antes de pagar lee: «Se te cobra ahora y tu pedido se prepara cuando llegues a caja. Vale hasta …. Si no puedes ir, pide tu devolución a <tu negocio>.» Vale hasta el cierre de ese día; si ya cerraste o falta menos de una hora para cerrar, hasta el cierre del siguiente día que abres.
- Ya pagado ve «Pagado · se prepara cuando llegues» y «Enseña tu folio en caja.» Mientras no llega, nadie lo prepara y ella no lo puede cancelar desde su celular.
- «Confirmando tu pago…»: el banco todavía no contesta. La pantalla se actualiza sola.
- «Tu pedido venció sin que lo recogieras» con «Pide tu devolución a <tu negocio> con tu folio.»: pasó la hora y no se registró su llegada. Lo resuelves tú en la *Bandeja*.

## Pedidos para la salida de una clase

Si tu negocio da clases, la clienta puede pedir algo de la barra al reservar y encontrarlo listo al salir. No necesita *Pagar en línea*: lo paga en caja al llegar y su comanda sale sola unos minutos antes de que termine su clase, según tu «Tiempo de preparación».

- Se ofrece con «No, entran solos» y «Recibir pedidos aunque no haya nadie en caja» prendido. Entonces, en *Configuración*, junto a «Tiempo de preparación», sale «Bebidas por salida»: «Cuántas bebidas o alimentos aceptas para clases que terminan en los mismos 15 minutos.» Viene en 6 y acepta de 1 a 100.
- Si debajo dice «Tus clientes todavía no lo ven: actualiza la terminal o el POS y ábrelo una vez con alguien que pueda cobrar.», haz eso: hace falta una caja actualizada que se haya abierto en los últimos 7 días.
- En la *Bandeja*, los ya pagados que esperan su hora salen en «Por entregar», en «Salen solos a su hora», con «Pagado · sale sola a las …». Ahí no se marcan ni se devuelven, y *Preparar ya* sólo está en la terminal o el POS.

## Problemas frecuentes

- Con *Cobrar con tarjeta aunque no haya nadie en caja* prendida, la línea de abajo dice cómo va:
  - «Ahora tus clientes pueden pagar con tarjeta aunque no haya nadie en caja.»: ya se ofrece.
  - «Ahora hay una caja atendiendo: tus clientes usan «Pagar en línea» como siempre. Ésta se ofrece cuando no haya nadie.»: está bien, no hay que hacer nada.
  - «Se queda prendida, pero así no se ofrece.»: al lado dice qué falta.
  - «Ahora no se ofrece: la tienda está apagada.» o «Ahora no se ofrece: la tienda está en pausa.»: enciende la tienda o quita la pausa.
  - «Ahora no se ofrece: falta una cuenta de Stripe que pueda cobrar.»: usa la liga *Conectar Stripe* o *Revisar Stripe*, debajo de *Pagar en línea*.
  - «Ahora no se ofrece. Revisa que la tienda tenga horario para hoy o mañana y que el negocio tenga teléfono.»: pon el horario en *Configuración* o el teléfono del negocio.
- Si arriba de la *Bandeja* dice «Sin caja conectada: la tienda sigue recibiendo pedidos y se preparan cuando el cliente llega. Si paga con tarjeta, se le cobra al pedir.», es normal con la caja apagada: la tienda sí está vendiendo.
- Si la clienta dice «pagué y no me lo dan», busca su pedido en la *Bandeja*. Si sale en «Pagados en espera», ya está cobrado y se prepara hasta que en la terminal o el POS toquen *Ya llegó*, en «Se prepara al llegar». Si sale en «Por entregar», ya está cobrado y se le entrega; si ahí está en «Salen solos a su hora», falta que termine su clase. Si no sale ahí, revisa «Últimas 24 horas»: «No se cobró la tarjeta» quiere decir que no se le cobró. Si acaba de pagar y no sale en ninguna, búscalo en la terminal o el POS.
- Si la clienta dice que no le sale pedir para su clase: sólo se ofrece con la tienda encendida y sin pausa, en clases que todavía no empiezan y terminan en las próximas 48 horas, con la barra abierta desde 10 minutos antes de su clase hasta 30 minutos después, y si la reserva está ligada a su cuenta (una hecha como invitada, no). Si le dice «La barra ya está llena para tu salida. Puedes pedir directo ahí.», se juntaron los de «Bebidas por salida»: sube el número o que pida en la barra.
- Si al guardar sale «Actualiza la terminal o el POS para que avise los pedidos pagados», no se guardó nada y *Pagar en línea* regresa apagado: actualiza la terminal o el POS, ábrelo con sesión y vuelve a intentarlo.
- Si dice «Ahora no se ofrece: ninguna caja está avisando los pedidos pagados en línea. Vuelve sola en cuanto una caja actualizada (terminal o POS) esté abierta en la lista de pedidos.» (y «Una caja avisó por última vez: …»), abre una terminal o un POS actualizados con internet y la sesión de alguien que pueda abrir y cobrar pedidos, y déjalos al frente; un POS Windows minimizado o tapado por otro programa no cuenta.
- Si dice «Ahora tus clientes no ven «Pagar ahora»: la tienda está apagada.», «… está cerrada por horario.» o «… está en pausa.», se vuelve a ofrecer en cuanto la tienda reciba pedidos.
- Si la clienta dice «no me deja pagar en línea»: con la tienda en pausa o con Stripe sin poder cobrar, la tienda sólo ofrece pagar en caja. Sin una caja que avise ahora o con la tienda cerrada también, salvo que hayas prendido *Cobrar con tarjeta aunque no haya nadie en caja*. Si le sale «Pagar en línea no está disponible ahora. Puedes pagar en caja.», la caja dejó de avisar mientras pedía. «Ahora hay muchos pagos en línea. Puedes pagar en caja o intentar en unos minutos.» y «Ya tienes pagos con tarjeta sin terminar en este negocio. Paga en caja o espera unos minutos.» son topes de pagos en espera; «Este monto no se puede pagar con tarjeta en línea. Paga en caja.» es por el monto. En caja siempre puede pagar.
- Si la clienta dejó el pago a medias, ve «Falta tu pago»: todavía no se le cobró. Ahí toca *Continuar al pago* (sale en el mismo navegador donde pidió) o *Cancelar el pago* para pedir otra vez.
- Si se le fue el internet al pedir, ve «Comprobando tu pedido…»: que espere en esa pantalla, sin pedir de nuevo. La tienda averigua sola y le enseña su pedido o le dice «Tu pedido no llegó; confírmalo otra vez.»: ése nunca se hizo ni se cobró, y ya puede pedir otra vez.
- Si la clienta dice «me salió pendiente en el banco» y su pedido no sale en «Pagados en espera»: es el dinero apartado. Si una caja abrió su pedido, ya se cobró. Si nadie lo abrió a tiempo o el cobro falló, se liberó y no se le cobró: quitar el pendiente depende de su banco y el negocio no lo puede acelerar. En *Ventas* › *Pedidos en línea* › *Bandeja*, en «Últimas 24 horas», el pedido dice «Venció sin respuesta» y «No se cobró la tarjeta» (no se cobró) o «Liberando la tarjeta…» (se está soltando).
- Mientras espera a que una caja lo abra (hasta 10 minutos), el pedido pagado no sale en la *Bandeja* del panel: se abre y se cobra en la terminal o el POS, nunca en el panel. Sale en el panel al abrirse (en «Por entregar») o, si vence, en «Últimas 24 horas».
- Si la clienta pagó y ya no había nadie en caja, ve si su pedido sale en la *Bandeja*, en «Pagados en espera». Si sale ahí, ya está cobrado: se cobró al pedir (sólo pasa con *Cobrar con tarjeta aunque no haya nadie en caja* prendida), no vence a los 10 minutos y espera a que ella llegue. Si no sale ahí, revisa «Últimas 24 horas»: «No se cobró la tarjeta» quiere decir que no se le cobró.
- Si apagas *Pagar en línea*, cambias a «Sí, alguien del personal lo acepta» o apagas la tienda, los que esperan a que una caja los abra siguen sonando en las cajas hasta que alguien los abra o se liberen. Los que salen en «Pagados en espera» ya están cobrados: no suenan ni se liberan, y ahí esperan a la clienta.
- Un pedido que trae un paquete de clases nunca se paga en línea: la tienda dice «Este pedido trae un paquete: se paga en la caja.» y sólo ofrece pagar en caja, aunque *Pagar en línea* esté prendido.
- Para devolver un pedido ya cobrado (no lo recogió o cambió de opinión), ve la guía de reembolsar un pedido en línea pagado con tarjeta.
- Si uno de «Pagados en espera» dice «Pagado · sin llegada registrada», resuélvelo ahí mismo: si la clienta sí se lo llevó, toca *Ya se entregó* y *Sí, ya se entregó*; si no, *Reembolsar*.

## Sin internet

El panel necesita internet. Si las cajas se quedan sin internet, la tienda deja de ofrecer «Pagar ahora» en poco más de un minuto y sólo se puede pagar en caja, salvo que hayas prendido *Cobrar con tarjeta aunque no haya nadie en caja*: entonces se le cobra al pedir y su pedido espera a que llegue. El que espera a que una caja lo abra no se puede abrir sin red: si la red vuelve antes de los 10 minutos, suena y se abre; si no, se libera y no se cobra. El que sale en «Pagados en espera» ya está cobrado: no suena ni se libera.
