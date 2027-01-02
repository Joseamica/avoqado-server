---
title: Poner o quitar un descuento en la cuenta de una mesa en la terminal
description: En el cobro de una mesa, aplica un descuento del negocio o un cupón a la cuenta, o quita uno que ya tenga.
product: tpv
category: mesas
task: descuento-en-la-cuenta-de-la-mesa
requiredPermissions:
  - discounts:apply
featureCode: TABLE_SERVICE
gateKind: FEATURE
money: true
versionMin: 2.8.1
sourceRepo: avoqado-tpv
sourceRef: 735f0d37e3f98e967534d0665dbb79c9ace93e8a
deviceTested: 2026-12-08
keywords:
  - el descuento fijo también rebajó el combo
  - el descuento automático rebajó menos
  - el automático no rebajó todo
  - la cortesía también regaló el combo
  - el descuento de la cuenta salió menos
  - el porcentaje no es la mitad
  - quitar la hora feliz
  - la cuenta quedó en cero con dos descuentos
  - el segundo porcentaje salió menos
  - descuento en la mesa
  - descuento a la cuenta
  - quitar descuento de la mesa
  - quitar cargo por servicio
  - requiere autorización de gerente
  - cortesía en gris
  - no me deja dar la cortesía
  - quité la cortesía y no volvió su descuento
  - no pudimos confirmar el descuento
  - descuento guardado y luego rechazado
  - acciones rechazadas descuento
  - la cortesía no regaló lo que agregó otra caja
  - regalé la cuenta sin internet y quedó algo por cobrar
  - no rebaja nada
  - el descuento no se aplicó
  - no aplica a esta cuenta
  - el descuento ya no está disponible
  - no me sale el descuento
  - compra mínima
  - el cupón no sale en la lista
  - este descuento es de un cupón
  - poner un cupón en la mesa
  - dónde escribo el código del cupón
  - no me sale el botón cupón
  - cupón de un grupo de clientes
---

## Antes de empezar

Es en el cobro de la cuenta de una mesa (después de tocar *Cobrar*; en versiones anteriores, *Pagar*). Se eligen descuentos que ya existen en el negocio. Los que piden autorización de un gerente no se aplican desde la terminal.

## Pasos

1. En la cuenta de la mesa, toca *Cobrar*.
2. Toca *Descuento* (en versiones anteriores, *+ Agregar descuento*).
3. En *Aplicar descuento* (en versiones anteriores, *Descuentos disponibles*), toca el descuento: se aplica y baja lo que queda por cobrar.
4. Si el cliente trae un cupón: en *Aplicar descuento* toca *Cupón*, escribe el código y toca *Aplicar cupón*.
5. Para quitar un descuento, un cupón o un cargo por servicio, toca *Quitar* junto a él. Sale «¿Quitar el descuento?» (o «¿Quitar el cargo?») con su nombre e importe: toca *Quitar*, o *Cancelar* para dejarlo.
6. Cobra como siempre.

## Problemas frecuentes

- Si hay un descuento que no pusiste, como «Hora feliz · Café americano»: desde la versión 2.25.4, el que el dueño marcó para la caja se pone solo al agregar el producto. Antes de enviar la ronda se quita en *Por enviar*, junto al producto; ya enviado, aquí, con *Quitar* (paso 5).
- Una cortesía sólo la da quien tiene permiso de cortesías: sin él, sale en gris (o avisa al tocarla). Pídela a tu gerente.
- Si diste de cortesía un producto que ya tenía descuento y te arrepientes, toca *Quitar* junto a la cortesía: vuelve a costar lo mismo que antes, con su descuento, aunque la promoción ya haya terminado. Los puntos y el premio de sellos no vuelven solos: al dar la cortesía se le regresaron al cliente, y se canjean otra vez.
- Si dice «No hay descuentos disponibles para esta cuenta.», no hay descuentos activos que apliquen: se crean en el panel.
- Si un descuento con *Compra mínima* no sale en la lista, la cuenta no llega al mínimo que el dueño le puso en el panel. El mínimo se mide con lo que queda por pagar: si la cuenta ya tiene otro descuento, cuenta lo que queda después de él, igual que en la tablet. Agrega productos o quita el otro descuento y vuelve a abrir la lista.
- Un descuento que tiene un cupón activo no sale en la lista: se da sólo con su código (paso 4). Si el cliente de la cuenta lo tiene asignado en su ficha y todavía le toca, sí sale y se toca como cualquiera.
- Si al tocar un descuento sale «Este descuento es de un cupón: pide el código al cliente y ponlo en «Cupón».», ese descuento no se puso: es de un cupón y la lista estaba vieja (por ejemplo, le quitaron el cliente a la cuenta). Toca *Cupón* y escribe el código (paso 4).
- Si en *Aplicar descuento* no ves el botón *Cupón*, la terminal tiene una versión anterior: actualízala o cobra la cuenta sin el cupón.
- Si *Cupón* sale en gris, tu puesto no puede canjearlo: «Este cupón lo canjea alguien con permiso de cupones» o «Este descuento lo da alguien con permiso de descuentos».
- Si el código no sirve, sale el motivo y la cuenta queda igual: revisa el código y las condiciones del cupón en el panel.
- Si dice «Este cupón es sólo para un grupo de clientes. …», la cuenta necesita a su cliente, y que esté en ese grupo (lo agrega el dueño en el panel, en *Clientes* › *Grupos de Clientes*). En *Mesas* de la terminal no se elige al cliente: pónselo a la cuenta desde la tableta o la computadora, en la pestaña *Cliente*, y vuelve a poner el código. Si cambias o quitas al cliente, ese cupón también se quita.
- Si dice «No pudimos confirmar el cupón. Revisa la cuenta antes de volver a aplicarlo.», mira la cuenta: si el cupón no está, ponlo otra vez.
- Si un descuento dice «Requiere autorización de gerente», sale apagado: desde la terminal no se aplica, ni con un gerente.
- Si al tocar un descuento sale «Este descuento no aplica a esta cuenta», la cuenta se queda como estaba: no hay productos a los que le toque (por ejemplo, un descuento de pizzas en una mesa sin pizza), no llega a la compra mínima, no es su día u horario, o ya se acabaron sus usos. Revisa sus condiciones en el panel.
- Si sale «Este descuento ya no está disponible», lo apagaron o lo borraron en el panel: al volver a tocar *Descuento* ya no aparece.
- Si al quitarlo sale «Ese descuento ya no está en la cuenta», ya lo quitaron desde otro aparato: la terminal vuelve a leer la cuenta sola.
- Si al tocar un descuento sale «El descuento "…" no rebaja nada en esta cuenta, así que no se aplicó», no se aplicó ni gastó un uso: otro descuento ya cubre lo que quedaba de esos productos (por ejemplo, el producto ya está gratis), o es de toda la cuenta en porcentaje, o uno automático de toda la cuenta (en pesos o cortesía), y lo que queda por cobrar son combos o promociones. La cuenta se queda como estaba.
- Un descuento de toda la cuenta en porcentaje se calcula sobre lo que queda de cada producto después de sus propios descuentos (también un 2×1, una cortesía o un premio). Ejemplo: una pizza de $189 con 80 % y un café de $30, con 50 % de la cuenta, rebajan $151.20 y $33.90, y la cuenta queda en $33.90, en el orden en que los pongas. Dos descuentos de toda la cuenta en porcentaje van uno sobre lo que dejó el otro: 10 % y 20 % en una cuenta de $150 rebajan $15 y $27, y la cuenta queda en $108, en cualquier orden. Un premio de sellos en porcentaje cuenta igual: en una cuenta de $100, un premio de 20 % y luego 50 % de la cuenta rebajan $20 y $40, y queda en $40. Si la cuenta se abrió antes de este cambio, el porcentaje que ya tenía conserva su importe.
- Un descuento de toda la cuenta en pesos (fijo) que se pone a mano sí rebaja también los combos y las promociones, igual que la cortesía de toda la cuenta puesta a mano, que regala la cuenta entera con el combo incluido (el de porcentaje no, y uno que se pone solo, automático, tampoco). Ejemplo: dos platillos de $100 y un combo de $100, con 50 % de la cuenta y luego $170 fijos: el 50 % rebaja $100, el fijo rebaja $170 (repartido también sobre el combo) y la cuenta queda en $30. Uno automático en pesos o una cortesía automática rebajan a lo más lo que les queda a los demás productos: en el mismo ejemplo, uno automático de $250 rebaja sólo $100 y la cuenta queda en $100, lo que cuesta el combo.
- Un cargo por servicio automático (el que se pone solo por los comensales) también trae *Quitar*. Si lo quitas, ya no vuelve solo a esa cuenta.
- Si el descuento sale sólo como un total «Descuentos», sin *Quitar*, o *Quitar* sale en gris (por ejemplo, una rebaja fijada al cobrar vales), no se quita desde la terminal: avisa a un encargado.
- Si en lugar de *Quitar* ves un botón rojo con un − (la terminal tiene una versión anterior), ese botón quita el descuento o el cargo al primer toque, sin preguntar: tócalo sólo si de verdad hay que quitarlo.

## Sin internet

- Un cupón necesita internet: sin conexión, o con un cambio de esa cuenta por subir, no se manda ni se guarda, y la terminal lo dice.
- Si la lista no alcanzó a cargar, dice «Sin conexión: la lista de descuentos necesita internet.». Si ya se había cargado antes en esa cuenta, sigue mostrando esos descuentos y se pueden tocar.
- Si la lista se ve y no hay internet, un descuento de toda la cuenta dice «Sin conexión — descuento guardado; se sincronizará solo» y la terminal lo intenta poner sola cuando vuelve.
- Una cortesía de toda la cuenta guardada sin internet regala sólo los productos que la terminal tenía a la vista al darla: si otra caja agregó algo a esa mesa mientras tanto, eso se cobra. En versiones anteriores también se regalaba.
- Si es uno de producto o de categoría, la terminal guarda el intento y avisa que no pudo confirmarlo: abajo de la cuenta dice «Sin conexión: no pudimos confirmar el descuento. Cuando la cuenta se sincronice, revisa el total: si el descuento falta y todavía corresponde, dalo otra vez.» hasta que tocas *Entendido*. Cuando la cuenta se sincronice (la mesa ya se deja cobrar), revisa el total: si el descuento aparece, no lo des otra vez; si falta y todavía corresponde, dalo otra vez.
- Mientras la terminal espera, la mesa no se cobra: dice «Falta confirmar el último cambio de esta cuenta: se cobra en cuanto la terminal la vuelva a leer.» o «Esta mesa tiene cambios sin sincronizar: cóbrala cuando se sincronicen.».
- Si el intento sale en *Acciones rechazadas* (en la pantalla de Mesas), lee el motivo y revisa el descuento y el total de la cuenta antes de cobrar: si la rebaja sigue, déjala; si falta y todavía corresponde, dala otra vez con conexión. Si el motivo dice «El descuento no estaba en la cuenta cuando la terminal intentó sincronizarlo. Revisa la cuenta antes de darlo otra vez.», revisa la cuenta actualizada antes de darlo otra vez.
- En versiones anteriores, el de producto o categoría también decía «Sin conexión — descuento guardado; se sincronizará solo» y podía terminar rechazado: revisa la cuenta antes de darlo otra vez.
- Quitar un descuento o un cargo por servicio necesita conexión: sin ella, espera a que vuelva.
