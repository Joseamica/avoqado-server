---
title: Vender paquetes de clases en la tienda en línea en el panel
description: Qué necesita un paquete para salir en la tienda en «No, entran solos», cómo lo pide y paga la clienta en la caja, cuándo le llegan sus clases y qué hacer si no.
product: dashboard
category: pedidos-en-linea
task: vender-paquetes-en-la-tienda-en-linea
requiredPermissions:
  - creditPacks:update
featureCode: ONLINE_ORDERING
gateKind: FEATURE
sourceRepo: avoqado-web-dashboard
sourceRef: 0171663fb58189c1e215345361e27713fc1a869d
browserTested: 2026-12-15
keywords:
  - vender paquetes en la tienda en línea
  - mi paquete no sale en la tienda
  - no aparece el paquete en la tienda
  - no sale la sección Paquetes
  - este pedido trae un paquete se paga en la caja
  - esta tienda todavía no vende paquetes
  - para comprar un paquete entra a tu cuenta
  - compré un paquete en la tienda y no me aparecen mis clases
  - la clienta pagó el paquete y no tiene sus clases
  - no le llegaron las clases
  - clases sin entregar
  - paquete sin entregar
  - no puedo pagar el paquete con tarjeta en línea
  - un pedido con paquete no se guarda para después
  - pedir y pagar al llegar con paquete
  - el paquete de tu pedido cambió
---

## Antes de empezar

Los paquetes de clases salen en la tienda en línea sólo cuando el negocio eligió «No, entran solos» en *Ventas* › *Pedidos en línea* › *Configuración*. Con «Sí, alguien del personal lo acepta», la sección «Paquetes» no sale (y un carrito viejo con paquete dice «Esta tienda todavía no vende paquetes.»). Necesitas el plan que incluye Pedidos en línea y el permiso de editar paquetes.

Un paquete se paga siempre en la caja: la clienta pide en la tienda y paga en la caja. No se paga con tarjeta en línea ni con «Pedir y pagar al llegar». No se le puede dar descuento, cortesía ni precio a mano, ni el cupón o los puntos le restan: se cobra a su precio.

Esta guía es para VENDER paquetes. Si la clienta ya tiene uno y quiere pagar con él un producto de la tienda (por ejemplo, un shake), ve la de pagar con su paquete en la tienda en línea.

## Pasos

1. En *Ventas* › *Pedidos en línea* › *Configuración*, elige *No, entran solos* y toca *Guardar*: sólo en ese modo se venden paquetes.
2. En *Paquetes de Créditos*, deja el paquete activo, con precio mayor a $0 y sin *Máximo por Cliente*; si trae un producto *Ilimitado*, ponle *Días de Validez*.
3. Revisa que todo lo que trae el paquete tenga el mismo IVA (16 %, 0 %, exento o no objeto; el 8 % no sirve), también lo que hoy no se pueda usar. Las claves del SAT no hay que ponerlas.
4. Revisa que en cada renglón haya al menos una clase, servicio o producto con *Acepta paquetes de créditos* prendido en su ficha; si es clase, servicio o evento, también *Disponible* (en su ficha o en la lista).
5. Abre la tienda: al final de la carta sale «Paquetes» con tu paquete, su precio y, si aplica, «$… por sesión».
6. La clienta paga en la caja con su nombre. Terminal: *Pedidos por pagar* en el inicio, su folio, *Cobrar $…*. POS: *Más* › *Pedidos en línea* › «Por pagar» › *Cobrar*. Al quedar pagado, entran sus clases.

## Qué ve la clienta

- Toca el paquete para agregarlo: sale «En tu pedido». Si no ha entrado a su cuenta, la tienda la lleva a «Entrar» y vuelve a su pedido con el paquete adentro.
- En su pedido sale «Este pedido trae un paquete: se paga en la caja.». Toca *Pedir* y lleva su folio a la caja.
- Cuando ya se le entregaron sus clases, su pedido dice «Se agregaron tus sesiones a «Mi cuenta».». Si ya está pagado y no lo dice, es que siguen sin entregarse (lo de «Paquete sin entregar», abajo) o que el paquete ya se devolvió.
- Un mismo paquete entra una sola vez en el pedido («Este paquete ya está en tu carrito.»).
- La tienda le dice «Pagas en caja: tarjeta o efectivo.» y «Con tu nombre te encuentran en caja y te entregan tu pedido.».
- Si no paga a los 30 minutos o al cierre del horario, lo que pase primero, el pedido se cancela solo y no recibe clases. Si ya pagó una parte (y no se la devolvieron), no se cancela solo.

## Problemas frecuentes

- «Mi paquete no sale en la tienda»: revisa los pasos 1 a 4. Es lo más común cuando el paquete tiene *Máximo por Cliente* o sus productos traen distinto IVA; esos paquetes se siguen vendiendo en la cuenta de la clienta. Las claves del SAT sólo estorban si alguien puso unas distintas: sin clave propia se usa la de su categoría o la de tu giro, igual que en la factura; si a un producto (o a su categoría) le pusieron una clave o una unidad distinta de la de los demás del paquete, ponles la misma a todos. Tampoco sale si un renglón se queda sin nada que se pueda usar: todo lo suyo tiene apagado *Acepta paquetes de créditos*, fue eliminado o, si son clases, servicios o eventos, tiene apagado *Disponible*. La clienta pagaría algo que después no puede usar. Prende alguno, o quita ese renglón del paquete. Un producto común que hoy está agotado no saca su paquete. Lo que ya se pidió se entrega igual.
- «Para comprar un paquete, entra a tu cuenta.»: la clienta tiene que entrar a su cuenta antes de pedirlo.
- «Un pedido con paquete no se guarda para después: pídelo ahora y paga en la caja.»: con la tienda en «Pedir y pagar al llegar» el paquete no se agrega. Que lo pida con la tienda abierta o lo compre en la caja.
- «Este paquete ya no está a la venta.»: lo desactivaron, o cambió algo de su ficha o de lo que trae; revisa los pasos 2 a 4.
- «El paquete de tu pedido cambió. Revísalo antes de confirmar.»: mientras pedía, alguien del negocio cambió el precio, las clases o la vigencia del paquete. No se creó ningún pedido: la tienda le enseña cómo quedó y la clienta toca *Confirmar* si lo quiere así.
- «Compré un paquete en la tienda y no me aparecen mis clases»: primero revisa que su pedido esté pagado completo en la caja; las clases entran cuando queda pagado, y con un abono parcial no entran todavía. En *Paquetes de Créditos* › *Compras* ya debe salir su compra.
- Si el pedido ya está pagado completo y en su venta el renglón del paquete dice «Paquete sin entregar» («Este paquete ya se pagó, pero algo del folio no cuadra (un descuento o dinero devuelto). Se vuelve a revisar solo cada noche. Si ya no se va a entregar, usa «Devolver paquete» o «Retirar el paquete».»), se revisa cada noche y las clases se entregan sólo si desaparece la causa. Según la causa:
  - Se devolvió dinero del folio: la venta también dice «Paquete sin respaldo · folio …». Si el negocio quiere que la clienta se quede con sus clases, toca *El negocio absorbe $…*: las clases que estaban sin entregar por falta de dinero se le entregan en ese toque (no si el renglón trae descuento). Si el panel contesta «Este folio ya no tiene faltante», es porque el folio ya recuperó el dinero u otra persona ya lo resolvió; si esas clases seguían sin entregarse por falta de dinero, se entregan en ese mismo toque. *Retirar el paquete* se las quita para siempre, pero si con eso otro paquete retenido ya alcanza, ése se entrega en el mismo toque.
  - Descuento en el renglón del paquete: no se arregla solo y *El negocio absorbe* tampoco las entrega. Devuelve el paquete y véndelo otra vez en el mostrador.
- *Devolver paquete* (devuelve el dinero) y *Retirar el paquete* (no devuelve nada) terminan ese caso sin dar clases: úsalos sólo si la clienta ya no quiere el paquete. *Devolver paquete* no sirve si el dinero ya salió de la venta ni con una tarjeta cobrada en la terminal: ahí se devuelve en la terminal y luego se toca *Retirar el paquete*.
- Para darle las clases de todos modos con otra venta, el negocio se las vende en *Cobrar* del POS (ANDROID o WINDOWS), donde los paquetes salen como mosaico; el POS pide ligar a la clienta a la venta.
  - Si el folio todavía tiene su dinero, antes devuélvelo con *Devolver paquete*.
  - Si se pagó con tarjeta en la terminal, devuélvelo allá y toca *Retirar el paquete*.
  - Si el dinero ya salió del folio, primero toca *Retirar el paquete* (cierra el renglón detenido) y luego véndelo otra vez.
  - Si retiras el paquete sin devolver el dinero y lo vendes otra vez, se lo cobras dos veces.
- Si en la terminal no ves el recuadro *Pedidos por pagar*, sólo sale mientras la tienda esté en «No, entran solos» o haya pedidos vivos.
- Si en la terminal el recuadro sale en gris, dice por qué: «Registra tu entrada», «Abre la caja primero» o «Sin conexión». Resuélvelo y se prende.
- En el POS, «Pedidos en línea» pide el permiso «Ver pedidos»; su *Cobrar* pide «Procesar pagos» y «Actualizar pedidos».
- «Compré un paquete y no me dio puntos ni sello»: así es. Lo que se paga por el paquete no da puntos ni sello; en ese pedido sólo cuenta lo demás que sí se pagó (un shake que salió gratis tampoco cuenta).
- Para devolverle el dinero a la clienta, abre la venta en *Ventas* › *Historial de ventas* y toca *Devolver paquete* en el renglón del paquete; pide los permisos «Realizar reembolsos» y «Eliminar paquetes y reembolsar compras». Si no ves *Historial de ventas*, te falta el permiso «Ver pedidos»: pídeselo al dueño o a un administrador.
