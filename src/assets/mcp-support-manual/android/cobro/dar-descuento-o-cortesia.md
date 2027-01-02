---
title: Dar un descuento o una cortesía en el POS Android
description: Aplica un descuento a toda la venta o a un producto con opciones, o da de cortesía un producto o la venta, en Cobrar del POS Android.
product: android
category: cobro
task: dar-descuento-o-cortesia
requiredPermissions:
  - discounts:apply
money: true
sourceRepo: avoqado-android
sourceRef: ce46af89031a7110f370ab77d40221d180e017e4
deviceTested: 2026-11-20
keywords:
  - el descuento de la cuenta salió menos
  - el porcentaje no es la mitad
  - la cuenta quedó en cero con dos descuentos
  - el segundo porcentaje salió menos
  - no sale el descuento
  - descuento de cupón
  - descuento
  - descuento manual
  - descuento de la cuenta
  - descuento a un producto de la mesa
  - este producto no tiene descuentos propios
  - cortesía
  - regalar un producto
  - venta en cero
  - PIN de gerente
  - descuento en la mesa
  - dice que tiene tope de usos
  - no se puede poner en un vale
  - no me deja quitar el descuento
  - quitar en gris
  - el descuento dice agotado
  - has reached its usage limit
  - compra mínima
  - requiere una compra mínima
  - descuento en gris
  - no llega al mínimo
  - se aplicó sin llegar al mínimo
  - el descuento no se aplica
  - no rebaja nada
  - los combos no llevan descuento
  - descuento vencido sin internet
  - venta con descuento borrado necesita revisión
  - la cortesía sin internet regaló lo que agregó otra caja
  - se aplicará al sincronizar
  - me pide PIN al poner un descuento
  - pide PIN el descuento de un producto
  - tu puesto no puede cobrar con descuento
  - el descuento cambió o es de otro carrito
  - la venta cambió mientras el gerente autorizaba
  - me vuelve a pedir el PIN al cobrar
  - cancelé el cobro y pide el código del gerente otra vez
  - el porcentaje no puede ser mayor a 100
  - el mesero no puede poner descuentos
  - tu puesto no puede aplicar descuentos
  - premio de referidos
  - no sale el premio de referidos
  - el premio de la clienta no aparece
  - escaneé la tarjeta y no se puso su descuento
  - ya tiene un cobro parcial
  - sus precios y descuentos ya no cambian
  - poner descuento después de cobrar una parte
  - la venta nueva ya trae descuento
  - se quedó el descuento de la venta anterior
  - el descuento no se pone solo
  - el descuento no entró solo
  - cobró sin descuento
  - hora feliz
  - terminó la hora feliz y sigue el descuento
  - se quitó el descuento
  - volver a poner el descuento
  - no hay otro descuento para este producto
  - falta actualizar
  - fuera de horario
  - descuento en gris fuera de su hora
  - no me deja poner la hora feliz
  - no sale un descuento que ya terminó
---

## Antes de empezar

Los pasos son para una venta con productos en el carrito de *Cobrar*. En una cuenta de *Mesas* el descuento es de toda la cuenta: en la pestaña *Acciones* toca *Descuentos*; en «Disponibles» toca el que quieras (si sale «Motivo del descuento», elige el motivo) y, en «Aplicados», *Quitar* lo quita. En el teléfono, toca antes *Ver carrito*. Al cobrar, el servidor pide el permiso de aplicar descuentos para un descuento de la venta, y el permiso de dar cortesías para la cortesía de un producto; éste último lo traen de fábrica gerente, administrador y dueño. Si tu puesto no tiene el permiso de aplicar descuentos, al tocar un descuento de toda la venta (uno de *Descuentos predefinidos* o *Descuento manual*) sale el teclado del PIN con el descuento y su monto: un gerente escribe su PIN una sola vez y el descuento queda puesto en esa venta, aunque después agregues productos. En una cuenta de *Mesas*, al tocar el descuento sale el teclado del PIN de gerente. Si cierras el teclado sin el PIN, no se pone. Un descuento que pide la aprobación de un gerente la sigue pidiendo al cobrar, como antes. En una versión anterior del POS, el teclado del PIN de un descuento de toda la venta sale al cobrar, no al tocarlo.

## Pasos

1. Para un descuento de toda la venta, toca *Agregar descuento* debajo de los productos del carrito, o en la pestaña *Atajos* toca *Descuentos*.
2. Toca uno de los *Descuentos predefinidos*, o toca *Descuento manual*, elige % o $, escribe el *Porcentaje* o el *Monto* y toca *Aplicar descuento*.
3. Para quitarlo, en esa misma pantalla toca la X junto a «… aplicado».
4. Para dar de cortesía un producto del carrito, tócalo y toca *Cortesía*: debajo sale «Cortesía del administrador». Toca *Cortesía* otra vez para quitarla.
5. Al agregar un producto con opciones, antes de *Agregar al carrito* puedes tocar *Descuentos* (los que aplican a ese producto) o *Cortesía*: elige el motivo y toca *Aplicar cortesía*.
6. Para dar de cortesía toda la venta, en *Atajos* toca *Cortesía*, luego *Aplicar cortesía* y *Confirmar*: es un descuento del 100% de la venta.

## Problemas frecuentes

- Desde la versión 2.25.88, un descuento que el dueño marcó para la caja (en el panel, *Caja*) se pone solo al agregar el producto, en su día y su hora. Debajo del producto dice, por ejemplo, «Hora feliz (20 %) −$10.00», y también sale en el ticket. No pide permiso, motivo ni PIN. Para quitarlo en *Cobrar*, toca el producto en el carrito y toca *Quitar*; *Volver a poner* lo regresa, aunque su hora ya haya pasado. En una cuenta de *Mesas* también entra solo: antes de *Enviar* se quita con *Quitar* junto al descuento (la X quita el producto completo); ya enviado, en *Acciones* › *Descuentos*, con *Quitar* en «Aplicados», como cualquier descuento. En la terminal también se pone solo, desde su versión 2.25.4. Antes de agregarlo, en la ficha de un producto con opciones el botón dice *Agregar • $…* ya rebajado; en la ventana de tallas dice sólo *Agregar al carrito*, sin importe: la rebaja se lee en el carrito.
- Si un descuento no se pone solo, o se cobró sin él: sólo entra si el producto se agrega en su día y su hora. Si el producto ya estaba en el carrito, quítalo y agrégalo otra vez. En la cuenta de una cita, los servicios ya traen el suyo al marcar la llegada, y ahí cuenta la hora de la cita, no la de la llegada; si el cliente pagó un anticipo, el descuento nunca deja la cuenta debajo de lo que ya pagó. No entra en combos, *Otro importe*, vales, ni donde pusiste a mano una cortesía, un ajuste de precio u otro descuento (eso lo sustituye; al quitarlo, vuelve). Tampoco en un aparato que emite vales. En cada producto entra uno solo: el de mayor prioridad y, si empatan, el de mayor porcentaje.
- Si un descuento nunca se pone solo en esta caja: en el panel, en *Promociones* › *Descuentos*, revisa que esté *Activo* y con *Caja* prendido. Si lo acaban de cambiar, la caja lo toma sola en unos 5 minutos si tiene internet; para no esperar, toca ⟳ en *Cobrar*. Si el panel dice «Falta actualizar» con el nombre de esta caja, su versión todavía no lo hace: actualízala en *Más* › *Ajustes* › *Actualizar la app* y, mientras, escoge el descuento a mano (paso 5).
- Si terminó la hora feliz y un producto del carrito sigue con su descuento, está bien: vale la hora en que se agregó, aunque se cobre después o el dueño cambie el descuento. Si subes o bajas su cantidad (+, − o tecleándola), todas sus piezas siguen con él. Si tocas o escaneas el producto otra vez ya pasada la hora, entra en otro renglón a precio completo. Si en ese producto tocaste *Quitar*, las piezas iguales que sumes van también sin descuento.
- Si un descuento no aparece en «Disponibles» de una cuenta de *Mesas*, mira arriba en «Aplicados»: lo que ya está puesto en la cuenta no se vuelve a ofrecer, y si lo quitas regresa a la lista. Si ya están todos, dice «Todos los descuentos ya están en la cuenta.». Mientras se pone, dice «Aplicando…». En una versión anterior del POS el descuento ya puesto sigue en «Disponibles» y tocarlo no pone otro.
- Si en una cuenta de *Mesas* aparece «Esta cuenta ya tiene un pago: el descuento se pone antes de cobrar. Para ponerlo ahora, primero devuelve el pago.», el descuento no se puso: la cuenta ya tiene un pago o un anticipo. *Quitar* sí funciona, pero el descuento que quites ya no se puede cambiar por otro; desde la versión 2.25.88 lo dice arriba, en «Aplicados».
- Si un descuento no sale en la lista (ni en *Descuentos predefinidos* de *Cobrar*, ni en los *Descuentos* de un producto, ni en «Disponibles» de una cuenta de *Mesas*) y el negocio le hizo un código de cupón, es a propósito: un descuento con cupón sólo se da tecleando su código, en *Atajos* › *Cupones* de *Cobrar*. En una cuenta de *Mesas* se teclea en *Descuentos* › *Cupón*. En una versión anterior del POS sí sale en la lista, pero en una cuenta de *Mesas* aparece «Este descuento es de un cupón: pide el código al cliente y ponlo en «Cupón».» y no se pone. Si la cuenta tiene a una clienta con ese descuento asignado a su nombre, en esa versión sí se pone al tocarlo.
- Si un descuento sale al final de la lista, en gris y con «Fuera de horario · …» (por ejemplo, «lun a vie, de 5:00 pm a 7:00 pm»), no es su día o su hora: no se puede tocar hasta entonces, con o sin internet. Si dice «Empieza el …», todavía no llega su fecha; si ya pasó su última fecha, no sale en la lista. El que ya estaba puesto en la venta o en la cuenta se queda, se cobra igual y se puede quitar. Los días, las horas y las fechas se cambian en el panel, en *Promociones* › *Descuentos*. Antes de la 2.25.88 sale como los demás y se puede poner a cualquier hora.
- Un premio de referidos no sale en ninguna lista de descuentos: es de un solo cliente. El permanente es el descuento que el negocio le asignó a ese cliente: en *Cobrar* se pone solo al elegirlo en *Agregar cliente* o al escanear su tarjeta digital (si tu puesto puede ver clientes), con el mismo permiso (o el PIN de un gerente) que cualquier descuento del cliente; si el cliente tiene otro descuento asignado con más prioridad, se pone ése. Si en esa venta tocaste *Quitar* en su descuento, vale para toda la venta: elegirlo o escanearlo otra vez no lo regresa; si la venta ya trae otro descuento o un premio, la caja ofrece «Usar el de …»; si tu puesto no puede aplicarlo, «Pedir autorización» (sólo si el negocio tiene prendido el PIN de gerente). El premio de un solo uso se da tecleando su código en *Atajos* › *Cupones*. En una cuenta de *Mesas* el premio de referidos no se pone. Si al escanear aparece «No se pudo consultar el descuento de …», el cliente quedó en la venta sin su descuento: toca su nombre arriba del carrito, *Cambiar cliente* y elígelo otra vez. En una versión anterior del POS, la tarjeta escaneada no pone el descuento del cliente: elígelo en *Agregar cliente*.
- La venta lleva un solo descuento de toda la venta: elegir otro, o la cortesía de toda la venta, reemplaza al que tenía.
- Si en *Cobrar* aparece «Esta venta ya tiene un cobro parcial: sus precios y descuentos ya no cambian. Cobra su saldo pendiente.», o *Descuento manual* sale en gris, ya se cobró una parte de esa venta: desde ahí no se pone, se cambia ni se quita un descuento, una cortesía ni un precio. Cobra lo que falta. El descuento va antes de cobrar la primera parte. Cambiar al cliente tampoco le quita a la venta el descuento que ya llevaba. En la versión 2.25.87 y anteriores sí dejaba ponerlo, pero la venta quedaba debiendo la diferencia: revísala en *Más* › *Cuentas* y actualiza la app.
- Si una venta nueva ya trae un descuento que nadie puso y la anterior se cobró *Por producto* marcando todo de una vez, es el de la venta anterior: pasa en la versión 2.25.87 y anteriores. Quítalo con la X antes de cobrar y actualiza la app.
- Si la venta trae renglones de vales, no se le pone descuento de toda la venta ni cortesía a esos renglones.
- Un producto de una promoción no se abre al tocarlo: no se le da cortesía suelta.
- Un descuento con tope de usos (en el panel, *Usos Totales Máximos* o *Usos Máximos por Cliente*) no entra en una venta con vales. Si al emitir un vale aparece «El descuento «…» tiene tope de usos y no se puede poner en un vale: emite el vale sin ese descuento.», el vale no salió: quita ese producto del carrito, agrégalo sin ese descuento y emite el vale otra vez.
- Si al cobrar una venta con vales aparece «El descuento «…» tiene tope de usos y no se puede usar en una venta con vales: quítalo de ese producto para cobrar.», la venta no se cobró: quita el producto suelto que lleva ese descuento, agrégalo sin él y vuelve a cobrar.
- Al agregar un producto en *Mesas* no sale la opción *Descuentos*: desde la tableta o la computadora, en una mesa el descuento se pone a toda la cuenta. En versiones anteriores esa opción sale, pero abre una lista vacía que dice «Este producto no tiene descuentos propios», aunque el producto sí tenga.
- En una cuenta de *Mesas*, un descuento de toda la cuenta en porcentaje se calcula sobre lo que queda de cada producto después de sus propios descuentos (también un 2×1, una cortesía o un premio). Ejemplo: una pizza de $189 con 80 % y un café de $30, con 50 % de la cuenta, rebajan $151.20 y $33.90, y la cuenta queda en $33.90, en el orden en que los pongas. Dos descuentos de toda la cuenta en porcentaje van uno sobre lo que dejó el otro: 10 % y 20 % en una cuenta de $150 rebajan $15 y $27, y la cuenta queda en $108, en cualquier orden. Un premio de sellos en porcentaje cuenta igual: en una cuenta de $100, un premio de 20 % y luego 50 % de la cuenta rebajan $20 y $40, y queda en $40. Si la cuenta se abrió antes de este cambio, el porcentaje que ya tenía conserva su importe.
- Si en una cuenta de *Mesas* un descuento dice «Fija: viene del cobro de vales» y su *Quitar* sale en gris, al tocarlo aparece «Esta rebaja quedó fija al cobrar los vales y no se quita desde la caja. Si hay que cambiarla, avisa a un encargado.»: esa rebaja no se quita desde la caja. En versiones anteriores a la 2.25.52, *Quitar* se ve activo y al tocarlo sale «Este descuento quedó fijo al cobrar los vales y no se quita desde la caja…».
- Si al aplicar un descuento en una cuenta de *Mesas* aparece «Discount "…" has reached its usage limit», ese descuento ya usó todos sus usos (su tope): no se aplicó. Elige otro o deja la cuenta sin él. Cada cuenta de *Mesas* que lleva el descuento gasta un uso al aplicarlo; quitarlo de la cuenta, o cancelar la cuenta sin cobrar, regresa el uso (salvo la cortesía del catálogo, abajo).
- En una cuenta de *Mesas*, un descuento de tipo cortesía sin monto máximo hace lo mismo que *Cortesía en la cuenta*: deja en $0.00 los productos que ya están en la cuenta, cada uno con «Cortesía · <nombre del descuento>», y no aparece en «Aplicados» ni tiene *Quitar*. Lo que agregues después se cobra. Pide el permiso de dar cortesías (o el PIN de un gerente), gasta un uso al aplicarla y ese uso no regresa aunque después anules productos o la cuenta. Si la cuenta ya tenía un descuento de toda la cuenta, ése sigue y cuenta para lo que agregues. Si sale «La cuenta no tiene productos por dar de cortesía», no había productos que regalar. Un descuento de tipo cortesía con monto máximo es un descuento normal de hasta ese monto y sí queda en «Aplicados»; si sale «La cuenta ya no tiene nada por descontar», a los productos ya no les quedaba nada que descontar, o la cortesía tiene un monto máximo de $0 (pídele al dueño que lo corrija en el panel); no se aplicó ni se gastó el uso, y un cargo por servicio se sigue cobrando.
- Si al aplicar un descuento en una cuenta de *Mesas* aparece «El descuento "…" requiere una compra mínima de $…; la cuenta va en $…», la cuenta todavía no llega al mínimo que el dueño le puso a ese descuento en el panel (*Compra mínima*): no se aplicó y no gastó un uso. El mínimo se mide con lo que queda por pagar: si la cuenta ya tiene otro descuento, cuenta lo que queda después de él (el aviso dice entonces «con los descuentos ya puestos, la cuenta va en $…»), aunque el *Subtotal* de la pantalla sí llegue. Agrega a la cuenta lo que falte o elige otro descuento. Lo que se hizo sin conexión no se rechaza por esto.
- Si al aplicar un descuento en una cuenta de *Mesas* aparece «El descuento "…" no rebaja nada en esta cuenta, así que no se aplicó», no se aplicó y no gastó un uso. Puede ser porque lo que queda por cobrar son combos, paquetes, promociones o cortesías (un descuento de porcentaje de toda la cuenta no los rebaja), porque otro descuento ya cubre lo que quedaba, o porque en el catálogo ese descuento vale 0 o tiene un tope de $0 (el dueño lo revisa en el panel).
- Si aparece «La cuenta ya no tiene nada por descontar», a los productos de la cuenta ya no les queda nada que descontar (por ejemplo, la cuenta todavía no tiene productos, sólo trae productos de $0, sus descuentos ya cubren todo, o es una cortesía con monto máximo de $0): no se aplicó ni gastó un uso. Un cargo por servicio no se descuenta: si la cuenta lo trae, se sigue cobrando.
- En *Cobrar*, una venta con un descuento que ya no tiene usos se cobra igual: lo cobrado nunca se rechaza por el tope. Su uso cuenta aunque el descuento pase de su tope, y queda registrado para el dueño.
- En *Cobrar*, si un descuento de toda la venta sale en gris con «Compra mínima $… · faltan $…», la venta todavía no llega al mínimo que el dueño le puso a ese descuento en el panel (*Compra mínima*): no se puede tocar. Si ya estaba puesto y la venta baja (quitas un producto, das una cortesía o un descuento de producto), el descuento se queda en el carrito con ese aviso pero no rebaja nada, y en *Atajos* dice «… · todavía no aplica»: se cobra el total sin él. Vuelve solo en cuanto la venta llega otra vez. El mínimo se mide con lo que queda tras las cortesías y los descuentos de producto. Si cobras la venta en partes (*Dividir*), desde la primera parte el descuento se queda como estaba: si ya rebajaba, lo que falta conserva su parte aunque ya no llegue al mínimo; si no, sale del carrito y lo que falta se cobra sin él.
- Si un descuento se aplicó aunque la venta no llegaba a su *Compra mínima*: si la venta se cobró en partes, lo que falta conserva su parte del descuento, igual que en Square; si el dueño puso o cambió ese mínimo, o bajó los precios, en el panel cuando la venta ya estaba en la caja, esa venta se cobra con el descuento como lo mostraba la caja y el mínimo cuenta desde la venta siguiente. Si pasa con todas las ventas, el POS puede ser de una versión anterior: actualiza la app. Lo ya cobrado no cambia.
- Si aparece «Este producto no tiene descuentos propios» (en una versión anterior, «Este artículo no tiene descuentos propios»), no hay descuentos para ese producto. Si dice «No hay otro descuento para este producto» (desde la versión 2.25.88), ya lleva el que la caja pone sola: agrégalo así o toca *Cortesía*. Los de toda la venta se ponen con *Agregar descuento*.
- Si en *Descuento manual* sale debajo del número «El porcentaje no puede ser mayor a 100» o «El monto no puede ser mayor a $999,999.99», *Aplicar descuento* no hace nada todavía: corrige el número (por ejemplo, 100 % deja la venta en $0) y toca *Aplicar descuento* otra vez.
- Si aparece al cobrar «Este descuento deja la cuenta en $0: es una cortesía. Vuelve a cobrar para pedir el PIN de un gerente, o quita el descuento.», no se registró la venta: vuelve a cobrar para que un gerente escriba su PIN, o quita la cortesía o el descuento.
- Si aparece el teclado del PIN al cobrar una venta con cortesía, o con un descuento que la deja en $0, un gerente tiene que escribir su PIN para autorizarla.
- Si aparece «Este descuento deja la cuenta en $0: es una cortesía. Esta cortesía la da un gerente con su sesión.», que la cobre un gerente con su propia sesión, o quita el descuento.

- Si al tocar un descuento aparece «Tu puesto no puede aplicar descuentos. Pide a alguien con el permiso «Aplicar descuentos» que lo aplique con su sesión.», el descuento no se puso (el negocio tiene apagado el PIN de gerente, o tu puesto no puede abrir cuentas): que lo aplique alguien con ese permiso desde su propia sesión.
- Si después del PIN del gerente aparece «La venta cambió mientras el gerente autorizaba. Vuelve a tocar el descuento para pedir su PIN.» (en versiones anteriores, «…su código.»), el descuento no se puso: mientras el gerente escribía su PIN se cambió o se quitó el cliente de la venta (por ejemplo, se escaneó la tarjeta de otro cliente), o se quitaron todos los productos del carrito. Vuelve a tocar el descuento para que un gerente escriba su PIN otra vez.
- Si al cobrar, al guardar con *Pagar después* o al cobrar con saldo de tarjeta aparece «Este descuento lo autoriza un gerente. Quítalo y vuelve a ponerlo para pedir su PIN.» (en versiones anteriores, «…su código.»), la venta no salió: el descuento lo puso otra persona (entraste con *Cambiar usuario*), el carrito se volvió a abrir desde *Carritos guardados*, se cambió o se quitó el cliente de la venta después del PIN (ponerle cliente a una venta que no tenía no lo pide otra vez), o se quitaron todos los productos del carrito después del PIN (el PIN es de esa venta: lo que se agregue después es otra). Quita el descuento y vuelve a ponerlo para que un gerente escriba su PIN.
- Si al cobrar aparece «El código del gerente para este descuento ya se usó en otra venta (también si se canceló). Quita el descuento y vuelve a ponerlo para que el gerente lo autorice otra vez.», la venta no se registró: el PIN del gerente vale para una sola venta, aunque esa venta se haya anulado (por ejemplo, la tarjeta no pasó y se rehace la venta). Quita el descuento y vuelve a ponerlo para que un gerente escriba su PIN otra vez.
- Si cancelaste el cobro con tarjeta y al tocar *Cobrar* otra vez sale el teclado del PIN con «Descuento: …», el PIN que escribió el gerente se gastó con esa venta anulada: que un gerente escriba su PIN otra vez y vuelve a tocar *Cobrar*. Si cierras el teclado, no se cobra y el descuento se queda puesto. Si cambiaste algo del carrito antes de volver a cobrar, o la venta anterior todavía no se pudo cancelar, en lugar del teclado aparece «Este descuento lo autoriza un gerente. Quítalo y vuelve a ponerlo para pedir su PIN.»: quita el descuento y vuelve a ponerlo. En una versión anterior del POS, en lugar del teclado aparece «El código del gerente para este descuento ya se usó en otra venta…».
- Si al cobrar aparece «El descuento cambió o es de otro carrito: el código del gerente no lo cubre. Quita el descuento y vuelve a ponerlo para que el gerente lo autorice otra vez.», la venta no se registró: el PIN del gerente vale sólo para el carrito y el valor del descuento que vio al escribirlo (por ejemplo, el descuento manual era de $10 y ahora es de $15). Quita el descuento y vuelve a ponerlo para que un gerente escriba su PIN otra vez.
- Si al cobrar aparece «El gerente que autorizó este descuento ya no está activo en el negocio. Quita el descuento y vuelve a ponerlo para que otro gerente lo autorice.», o «El gerente que autorizó ya no está activo en el negocio. Pide el código de otro gerente.» (en una cuenta de *Mesas*, o con un descuento que pide aprobación), la venta no salió o el descuento no se puso: al gerente que escribió su PIN lo quitaron del negocio o lo dieron de baja. Quita el descuento y vuelve a ponerlo para que otro gerente escriba su PIN.
- Si al tocar un descuento en *Descuentos* de un producto sale «Se necesita autorización» con «Descuento: …», tu puesto no tiene el permiso de aplicar descuentos (desde la versión 2.25.88; antes entraba sin preguntar). Un gerente escribe ahí su PIN y el descuento queda marcado; si cierras el teclado, no se marca. El PIN vale para ese producto: el siguiente que agregues con descuento pide otro.
- Si ese teclado sale al tocar *Cobrar* (o al emitir un vale), el carrito trae un producto con descuento que nadie ha autorizado: se abrió desde *Carritos guardados*, entró otra persona, o se canceló el cobro anterior y su PIN ya se gastó. Un gerente escribe su PIN y vuelves a tocar *Cobrar*. Si el descuento está en varios productos, el teclado los nombra y basta un PIN.
- Si con *Pagar después* o al cobrar con saldo de tarjeta aparece «El descuento de un producto lo autoriza un gerente. Toca «Cobrar» para pedir su PIN.», la venta no salió: toca *Cobrar*, que un gerente escriba su PIN, y vuelve a intentarlo.
- Si aparece «Tu puesto no puede cobrar «…» con descuento. Quítalo y agrégalo sin descuento, o pide a un gerente que lo cobre con su sesión.», la venta no salió: el negocio tiene apagado el PIN de gerente, o tu puesto no puede abrir cuentas. Quita ese producto y agrégalo sin descuento, o que la cobre un gerente.
- Si al cobrar sale «No tienes permiso» con «El descuento «…» necesita la autorización de un gerente», «…se autorizó con un PIN que ya se usó en otra venta», «…cambió o es de otro carrito» o «…lo autorizó un gerente que ya no está activo», la venta no se registró. Quita el producto que lleva ese descuento y vuelve a agregarlo sin descuento, o con él para que un gerente escriba su PIN.
- Si al cobrar aparece «El descuento «…» cambió mientras lo aplicabas: ya no se puede usar en toda la cuenta. Quítalo de la cuenta para cobrar.», la venta no salió: mientras tenías la venta abierta, el dueño cambió ese descuento en el panel para que ya no aplique a toda la cuenta (ahora es para ciertos productos, categorías o un grupo de clientes). Toca *Cancelar*, quita el descuento de la cuenta y cobra. Si es para productos y quieres usarlo en uno, elige ese producto desde el catálogo y escoge el descuento en *Descuentos* antes de agregarlo (sólo aparece en productos que tienen opciones); si no sale en la lista, toca ⟳ en *Cobrar* para bajar los descuentos nuevos o, en versiones anteriores a la 2.25.65, cierra y abre la app.

## Sin internet

- Sin internet, un descuento que se pone solo entra igual, con los descuentos que la caja bajó la última vez, y la venta sube con él. Lo que el dueño cambie en el panel llega a la caja cuando vuelve el internet.
- Si aparece «Sin conexión: el PIN del gerente necesita internet. Quita el descuento o cobra cuando vuelva la red.», ese cobro no salió: quita el descuento o cobra cuando vuelva la conexión.
- Si al tocar un descuento (en *Cobrar* o en una cuenta de *Mesas*) aparece «Sin conexión: este descuento necesita internet para que lo autorice un gerente. Aplícalo cuando vuelva la red.», el descuento no se puso: tu puesto no puede aplicar descuentos y el PIN del gerente necesita internet. Cobra sin él o espera a que vuelva la red.
- Si aparece «Sin conexión: el descuento de «…» lo autoriza un gerente y necesita internet. Quítalo y agrégalo sin descuento, o espera la red.», la venta no salió: quita ese producto y agrégalo sin descuento, o espera a que vuelva la conexión.
- Si el gerente escribió su PIN al poner un descuento, de toda la cuenta o de un producto, y el internet se cae al cobrar en efectivo, la venta se guarda en el aparato con su descuento y sube sola al volver la red.
- Si el descuento pide la aprobación de un gerente al cobrar (o la venta lleva un ajuste de precio) y no hay internet, aparece «Sin conexión: este descuento o ajuste de precio necesita internet para que lo apruebe un gerente. Quítalo o cobra cuando vuelva la red.»: esa venta no se guarda para mandarla después. Quita el descuento o cobra cuando vuelva la conexión.
- Si en una cuenta de *Mesas* aparece «Sin conexión: no supimos si el descuento se aplicó. Al volver la red revisa «Aplicados» y los productos (una cortesía de toda la cuenta los deja en $0.00) antes de darlo otra vez.» (en versiones anteriores: «… Revisa «Aplicados» al volver la red antes de darlo otra vez.»), no lo apliques otra vez hasta revisar la cuenta con internet: un descuento, o una cortesía con monto máximo, sale en «Aplicados»; una cortesía sin monto máximo no sale ahí, sino que deja los productos en $0.00, cada uno con «Cortesía · <nombre del descuento>».
- Si en una cuenta de *Mesas*, sin conexión, al poner un descuento, un cobro por servicio o *Cortesía en la cuenta* aparece «Se aplicará al sincronizar», quedó guardado en el aparato y se pone solo al volver el internet: no lo repitas. Mientras espera, un descuento de la lista dice «Se aplicará al sincronizar» en «Disponibles» y no se puede volver a tocar, tampoco si cierras y abres la app; si al volver el internet no se pudo aplicar, dice otra vez «Aplicar». En una versión anterior del POS se podía tocar otra vez, o decía «Descuento aplicado» o «Cobro por servicio aplicado» aunque todavía no se hubiera aplicado.
- Una cortesía de la lista de *Descuentos* dada sin conexión en una cuenta de *Mesas* regala sólo los productos que ese aparato tenía en la cuenta al tocarla. Lo que otra caja agregó mientras tanto se cobra. En la versión 2.25.84 y anteriores también se regalaba lo que agregó otra caja: revisa la cuenta con internet antes de cobrar.
- *Cortesía en la cuenta* dada sin conexión regala sólo los productos que se veían al tocarla. Lo que otra caja agregó mientras tanto se cobra. En versiones anteriores del POS también se regalaba: revisa la cuenta con internet antes de cobrar.
- Lo hecho sin conexión con un descuento que tiene tope de usos (cobrar en *Cobrar* o aplicarlo en una cuenta de *Mesas*) no se rechaza al volver el internet: se guarda y su uso cuenta, aunque pase del tope.
- Si en *Cobrar* guardaste sin conexión una venta en efectivo con un descuento y, antes de que volviera el internet, el dueño lo apagó, lo borró o venció, la venta sube sola con el descuento que cobraste. Si ya decía «Necesita revisión», un gerente toca *Abrir revisión* y *Reintentar*.
- Si en una cuenta de *Mesas* la tablet guarda un descuento sin conexión mientras sigue vigente, al volver el internet se aplica aunque ya haya vencido (si fue en las últimas 24 horas). Cuenta la hora en que la tablet lo guardó sin conexión, que casi siempre es al tocarlo. Si a esa hora ya había vencido, sólo se aplica si al volver el internet vuelve a estar vigente; si no, o si el dueño lo apagó mientras tanto, no se aplica y la tablet avisa que hay operaciones que necesitan revisión.
- Si un descuento dado sin conexión en una cuenta de *Mesas* no rebaja nada (por ejemplo, un porcentaje en una cuenta que sólo trae combos), al volver el internet no se aplica ni gasta un uso, y la tablet avisa que hay operaciones que necesitan revisión.
