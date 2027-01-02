---
title: Atender los pedidos en línea en el POS Android
description: Acepta o rechaza pedidos de la tienda en línea, márcalos listos o entregados, reimprime, pausa y abre los ya pagados con tarjeta en línea, en el POS Android.
product: android
category: pedidos-en-linea
task: atender-pedidos-en-linea
requiredPermissions:
  - orders:read
money: true
deviceTested: 2026-12-30
versionMin: 2.25.13
sourceRepo: avoqado-android
sourceRef: 1d24ff3bccbce126ccdbd70f527ae4f58b50c9ee
keywords:
  - pedidos en línea
  - tienda en línea
  - aceptar pedido
  - rechazar pedido
  - pedido listo
  - pausar pedidos
  - alarma de pedido nuevo
  - la tienda dice fuera de línea
  - no me llegan pedidos
  - se cierra sola la tienda
  - no llegan pedidos en línea
  - pedido pagado en línea
  - abrir y cobrar
  - suena un pedido pagado
  - no deja de sonar
  - me cobraron y no recogí
  - no lo recogió
  - no me deja pagar en línea
  - me salió pendiente en el banco
  - se pausó sola
  - la tienda se pausó
  - pedidos en línea en pausa
  - pedidos sin aceptar
  - pide código de gerente
  - se necesita autorización
  - PIN de gerente en pedidos en línea
  - salen solos a su hora
  - preparar ya
---

## Antes de empezar

En *Más*, toca *Pedidos en línea*. Aceptar, rechazar, *Listo*, *Entregado* y *Reimprimir* sólo aparecen con el permiso de actualizar pedidos. Si el negocio tiene prendido el PIN de gerente, aceptar, rechazar, *Listo*, *Entregado* y *Cancelar pedido* salen aunque tu usuario no tenga el permiso: al tocarlos sale «Se necesita autorización» con la acción y el folio (por ejemplo «Aceptar el pedido …») y un gerente pone su código; ese código autoriza sólo esa acción de ese pedido. *Reimprimir* no pide código: sigue pidiendo el permiso, y *Cobrar* y *Abrir y cobrar* también. Con el PIN de gerente apagado, sin el permiso los botones no salen; en versiones del POS que todavía no piden el PIN, tampoco. Con la app abierta en pantalla, un pedido nuevo sale arriba en «Nuevo pedido en línea #…»: toca *Ver* para abrir la bandeja. Con la app en segundo plano no avisa.

Si en el panel el negocio eligió «Sí, alguien del personal lo acepta», la tienda recibe pedidos mientras el POS esté al frente en cualquier pantalla, con la sesión de alguien con el permiso de actualizar pedidos: no hace falta dejar abierta la bandeja (desde la versión 2.25.52; en versiones anteriores, sólo con la bandeja abierta). Con la app en segundo plano, la pantalla apagada o sin internet, a los 2 min la tienda queda fuera de línea (la clienta ve «El negocio no está conectado. Intenta en unos minutos.»); al volver a la app se abre sola.

Si el negocio eligió «No, entran solos» y prendió «Pagar en línea», la clienta puede pagar con tarjeta al pedir: su dinero queda apartado y se cobra cuando una caja abre su pedido con *Abrir y cobrar*. No se pasa tarjeta: se cobra la tarjeta con la que pagó. Si nadie lo abre en 10 minutos (o antes, si cierra la tienda), se libera y no se le cobra. *Abrir y cobrar* cobra la tarjeta: los pagados en línea sólo le salen (y le suenan) a quien puede actualizar pedidos y cobrar; de fábrica, cocina no los ve. Sólo un POS actualizado muestra la sección «Pagados en línea · ábrelo para cobrar»: si no la ves, actualiza el POS.

## Pasos

1. En «Por aceptar», toca *Aceptar* y elige en cuántos minutos estará listo (10, 15, 20 o 30 min). Para no tomarlo, toca *Rechazar* y elige el motivo: *Agotado*, *Cerrado*, *Muy ocupados* u *Otro*.
2. Cuando esté preparado, en «En preparación» toca *Listo*; cuando el cliente se lo lleve, toca *Entregado* (si debe, antes *Cobrar*). Para volver a imprimir su comanda en este aparato, toca *Reimprimir*.
3. Para dejar de recibir pedidos nuevos un rato, toca *Pausar pedidos* arriba y elige 15, 30 o 60 min; para abrir otra vez, toca *Pausar pedidos* y luego *Reanudar*.
4. Pedido pagado en línea: mientras haya uno por abrir, el POS suena cada 4 segundos y arriba sale «Pedido pagado en línea · ábrelo para cobrar» (con varios, «… (2 por abrir)»). Toca *Ver*.
5. En *Pedidos en línea*, en «Pagados en línea · ábrelo para cobrar», toca *Abrir y cobrar* en ese pedido. Sale «El pedido … ya está en «Por entregar».» y deja de sonar.
6. Cuando llegue la clienta, búscala por su nombre o folio en «Por entregar» (manda lo que dice la caja, no la pantalla de su celular) y toca *Listo* y *Entregado* como en cualquier folio.

## Problemas frecuentes

- Si la tienda dice fuera de línea, no llegan pedidos o se cierra sola, revisa que el POS esté al frente con la pantalla encendida, con internet y con la sesión de alguien que acepta pedidos. Basta un aparato a la vista: este POS, otra caja o la Bandeja del panel.
- Si aparece «La tienda en línea se pausó sola: 2 pedidos seguidos no se aceptaron a tiempo. No llegan pedidos nuevos.» (o arriba «Pedidos en línea en pausa: 2 pedidos seguidos sin aceptar»), dos pedidos seguidos llegaron a su hora límite sin que nadie los aceptara ni rechazara a tiempo, y la tienda dejó de recibir pedidos. Sólo pasa con «Sí, alguien del personal lo acepta»: un pagado en línea que nadie abre no pausa la tienda. Toca *Reanudar* en esa misma pantalla para volver a recibirlos. Apagar y encender la tienda no la quita. En el panel se quita igual, con *Reanudar* en Pedidos en línea. En versiones anteriores del POS sólo dice que los pedidos están en pausa: toca *Pausar pedidos* y luego *Reanudar*.
- Si aparece «Los pedidos siguen en pausa: la pausa de Configuración se quita en el panel (Pedidos en línea › Configuración).», la pausa la puso un gerente en el panel: se quita ahí.
- Si aparece en el pedido «Con tarjeta: se cobra al aceptar», no lo cobres en la caja: ese pedido no muestra *Cobrar*.
- Si *Entregado* está en gris y dice «Falta cobrarlo», ese pedido todavía debe: toca *Cobrar* y, ya pagado, se prende solo (si ya estaba en «Listos», al cobrarlo se cierra solo como entregado). Si no te sale *Cobrar*, a tu usuario le falta el permiso: lo cobra alguien que sí pueda. En versiones anteriores del POS *Entregado* sí se puede tocar y sale «Cobra el pedido antes de entregarlo.»: significa lo mismo.
- Si un pedido que ya cobraste se va de la lista, no se perdió: se cerró. Los que acepta el personal y se pagan al recoger se cierran al tocar *Listo* o solos, a la hora que prometiste, si su comanda ya se imprimió. Los que entran solos, al tocar *Entregado*, al terminar el día o porque se devolvió su dinero. Que se vaya no prueba que ya lo recogieron: antes de dárselo al cliente, confirma con tu equipo que nadie se lo dio y con el gerente que no se devolvió.
- Si aparece «No se pudo cobrar la tarjeta» en un pedido, quedó rechazado porque su tarjeta no se pudo cobrar.
- Si aparece «Tarjeta cobrada: devuélvela desde el panel», ese pedido no se completó (se rechazó, se canceló o venció) y su tarjeta sí se cobró: la devolución se hace desde el panel.
- Si el cliente ya no quiere un pedido aceptado y sin ningún pago, toca *Cancelar pedido* y confirma con *Cancelar pedido*. Ese botón sólo sale con el permiso de cancelar ventas sin cobrar; si el negocio tiene prendido el PIN de gerente, sale aunque no lo tengas y un gerente pone su código al tocarlo («Cancelar el pedido …»).
- Si tocas *Ver* mientras cobras una mesa y arriba dice «Se abre al terminar el cobro», no lo toques otra vez: termina o cancela ese cobro y la bandeja se abre sola. Desde la versión 2.25.87; en una versión anterior, termina primero el cobro y luego toca *Ver*.
- Si aparece «Ese pedido ya no está disponible», el pedido ya cambió (por ejemplo, otro aparato lo atendió, el cliente lo canceló o, si era pagado en línea, se liberó sin cobrarse).
- Si al aceptar, rechazar o abrir un pedido sale «No tienes permiso para hacer esto. Pídele a un administrador que te active «…»» (con el nombre de la acción, por ejemplo «modificar la cuenta» o «cobrar»), a tu usuario le falta ese permiso o se lo quitaron con la pantalla abierta. El pedido no cambió: toca *Entendido* y pídele a un administrador que lo active en el panel (Roles y permisos). Desde la versión 2.25.82; en versiones anteriores el mismo aviso sale como «Forbidden» y significa lo mismo.
- Pausar pide el permiso de pausar pedidos en línea (de fábrica: gerente, administrador y dueño). Sin él, si el negocio tiene prendido el PIN de gerente, un gerente lo autoriza con su PIN.
- Si al tocar aceptar, rechazar, *Listo*, *Entregado* o *Cancelar pedido* sale «Se necesita autorización» (con «Aceptar el pedido …», «Rechazar el pedido …», «Marcar listo el pedido …», «Marcar entregado el pedido …» o «Cancelar el pedido …»), el negocio tiene prendido el PIN de gerente y tu usuario no tiene el permiso de esa acción: pídele a un gerente que ponga su código en ese teclado. El código vale sólo para ese pedido y esa acción; si cierras el teclado, no pasa nada y el pedido sigue igual.
- Si el teclado dice «Ese PIN no autoriza «…»» (con el nombre de la acción, por ejemplo «modificar la cuenta» o «cancelar una cuenta sin cobrar»; en versiones anteriores, «Ese código no autoriza…»), el PIN no es de alguien que pueda hacer esa acción: que lo ponga otro gerente o el dueño. También puede decir «PIN incorrecto» (se tecleó mal; en versiones anteriores, «Código incorrecto») o «Demasiados intentos. Espera 15 minutos.».
- Si sale «Necesitas conexión para pedir autorización», no hay internet: sin él no se puede pedir el código y no se guarda nada para después. Toca el botón otra vez cuando vuelva la conexión.
- Si después de poner el código se pierde la respuesta y vuelves a tocar el mismo botón, no se pide otro código mientras siga en el aparato la misma persona. Si entra otra persona, se pide de nuevo.
- Si aparece en *Más*, junto a *Pedidos en línea*, «Incluido en el Plan …», el plan del negocio no incluye los pedidos en línea.
- Si la clienta ve «Este negocio no recibe pedidos en línea por el momento.» al pedir, la tienda está apagada en el panel o el plan del negocio no incluye los pedidos en línea.
- Al abrir un pagado en línea, su comanda sale sola en un aparato con impresora. Si este POS no tiene impresora no avisa si salió en otra caja: confirma con cocina. Los de la salida de una clase sí avisan: si llega su hora y su comanda no ha salido, arriba sale «La comanda del pedido … no salió en esta caja: prepáralo o avísale a quien lo prepara» con *Entendido*, aunque lo haya cobrado otra caja y este POS no tenga impresora.
- Si en «Por entregar» un pedido está abajo, en «Salen solos a su hora», y dice «Pagado · sale sola a las …», es para la salida de una clase: su comanda sale sola a esa hora y todavía no tiene *Listo* ni *Entregado*. Si lo quiere antes, toca *Preparar ya* y confirma *Sí, preparar*. Desde la versión 2.25.87; para lo demás, ve la guía de pedidos para la salida de una clase.
- Si en este POS no salen ni suenan los pagados en línea pero en otra caja sí: a tu usuario le falta el permiso de actualizar pedidos o el de cobrar (de fábrica, cocina no los ve). Si un pagado en línea dice «Pide a quien pueda atender pedidos que lo abra.», a tu usuario le falta el de actualizar pedidos.
- Si su botón dice «Cobrándose en otra caja…», otra caja lo está abriendo: espera. Si al tocarlo sale «El pedido … ya está cerrado: no hay nada que abrir.», ya se entregó, se cerró o se devolvió.
- El aviso de un pagado en línea no se silencia: suena hasta que una caja lo abre o hasta que se libera.
- Si al tocar *Aceptar* en un pedido con tarjeta sale «Este pedido es con tarjeta en línea: se abre desde la caja (TPV o POS actualizados). No se aplicó nada.», tu POS no está actualizado: actualízalo o ábrelo desde otra caja actualizada.
- Si un pedido dice «Devolviendo…», «Devuelto» o «No lo recogió», ya no se entrega: no salen *Listo* ni *Entregado*. «No lo recogió» quiere decir que al terminar el día nadie se lo llevó.
- Si la clienta dice «me cobraron y no recogí» o cambió de opinión: no se le devuelve solo. Lo decide el negocio, y se devuelve desde el panel, a su tarjeta o como saldo a favor; el POS no devuelve estos pedidos.
- Si la clienta dice que no le deja pagar en línea: la tienda sólo ofrece «Pagar ahora con tarjeta» mientras una caja actualizada esté avisando los pedidos pagados (este POS al frente, con sesión e internet, u otra caja actualizada) y la tienda esté abierta. Si no, sólo se ofrece pagar en caja. Si el negocio también prendió «Cobrar con tarjeta aunque no haya nadie en caja», sin caja también se ofrece la tarjeta: se cobra al pedir y el pedido se prepara cuando la clienta llega. Si tu POS no lo enseña, actualízalo; mientras, búscalo en el panel, en *Ventas* › *Pedidos en línea* › *Bandeja*, en «Pagados en espera». En el panel, *Configuración* de *Pedidos en línea* dice si hoy se ofrece.
- Si la clienta dice que le salió un cargo pendiente en su banco: si el pedido sigue en «Pagados en línea · ábrelo para cobrar», su dinero está apartado y se cobra al tocar *Abrir y cobrar*. Si nadie lo abrió a tiempo, se liberó y no se le cobró; quitar el pendiente depende de su banco.
- Si el total de un pedido es menor que la suma de sus productos, el renglón verde con «−$…» dice qué premio, cupón o descuento trae: el total está bien. En «Por pagar» ya salía; en «Por aceptar» y «En preparación», desde la versión 2.25.88.
- La nota «Pagado con paquete» en un producto quiere decir que la clienta lo pagó con los créditos de su paquete: cobra sólo el total del pedido, y nada si ya lo pagó con tarjeta en línea. En «Por pagar» la nota no sale en la tarjeta: guíate por el total. Si es $0.00, no hay nada que cobrar. Antes de aceptarlo lo puedes rechazar y su crédito regresa solo; ya en preparación cuenta como pagado y no trae *Cancelar pedido*: si ya no lo quiere, el gerente le regresa el crédito en el panel, en *Paquetes de Créditos* › *Compras* › *Ajustar Balance*. Si al agregar, quitar o regalar algo de ese pedido sale «Este pedido trae algo pagado con paquete: cóbralo o cancélalo completo.», cóbralo como está o cancélalo completo (su crédito regresa solo) y que lo pida otra vez.

## Sin internet

- Si aparece «Sin conexión: no llegan pedidos nuevos», aceptar, rechazar, *Listo*, *Entregado*, *Cancelar pedido* y *Pausar pedidos* quedan apagados hasta que vuelva la conexión.
- Sin red, el botón de un pagado en línea dice «Abrir y cobrar necesita conexión»: no se abre, no se cobra y nada queda guardado para después. Con lo que se leyó antes de quedarse sin red, el POS no suena.
- Si la conexión se cae al tocarlo y sale «Sin conexión: no se pudo confirmar. Al volver la conexión la lista dice dónde quedó; nunca se cobra dos veces.», no hagas nada más: al volver la red, revisa si está en «Por entregar».
- Si la red vuelve antes de los 10 minutos, el pedido vuelve a sonar y se abre normal; si no, se libera y no se cobra. Mientras ninguna caja tenga internet, la tienda deja de ofrecer «Pagar ahora con tarjeta» y sólo se puede pagar en caja, salvo que el negocio haya prendido «Cobrar con tarjeta aunque no haya nadie en caja»: entonces se cobra al pedir y el pedido se prepara cuando la clienta llega.
