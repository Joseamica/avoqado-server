---
title: Aplicar un cupón o una promoción al cobrar en el POS Android
description: En Cobrar, valida el código de un cupón y aplícalo a la venta, o agrega al carrito un combo o paquete de Promociones.
product: android
category: cobro
task: aplicar-cupon-o-promocion
requiredPermissions:
  - coupons:redeem
  - discounts:apply
money: true
versionMin: 2.25.46
sourceRepo: avoqado-android
sourceRef: 1d24ff3bccbce126ccdbd70f527ae4f58b50c9ee
deviceTested: 2026-11-25
keywords:
  - no sale el descuento
  - descuento de cupón
  - aplicar cupón
  - código de cupón
  - el cupón no funciona
  - validar cupón
  - promoción
  - combo
  - paquete
  - no sale el combo nuevo
  - sigue saliendo un combo que quité
  - 2x1
  - cupón en la mesa
  - cupón en mesas
  - cupón de un grupo de clientes
  - cupón con premio de sellos
  - cupón y premio no se combinan
---

## Antes de empezar

Es en *Cobrar*, con productos en el carrito. Los cupones y los descuentos se crean en el panel o en *Más* › *Catálogo* (en versiones anteriores, *Artículos*); las promociones de combo y 2×1 se crean sólo en el panel, en *Menú* (en tiendas, *Catálogo*) › *Combos y paquetes*, y vienen en el plan Pro. Validar un cupón pide el permiso de canjear cupones y aplicar una promoción, el de aplicar descuentos (de fábrica los dos, del mesero para arriba).

En una cuenta de *Mesas* el cupón se pone en *Acciones* › *Descuentos* › *Cupón*: escribe el código y toca *Aplicar cupón*. Mientras se revisa dice «Validando cupón…»; ya puesto sale en «Aplicados» y se quita con *Quitar*.

## Pasos

1. Para un cupón, en la pestaña *Atajos* toca *Cupones*.
2. Escribe el *Código de cupón* y toca *Validar cupón*.
3. Si es válido, sale el nombre del cupón y su valor (y el «Ahorro estimado» cuando se puede calcular). Toca *Aplicar cupón* y cobra como siempre.
4. Para una promoción, abre la pestaña *Promociones* (o el panel de promociones a un lado) y toca la promoción.
5. Elige una opción de cada grupo y toca *Agregar al carrito · …*: la promoción entra al carrito con su precio.

## Problemas frecuentes

- Si el descuento del cupón ya no sale en la lista de descuentos, es a propósito: un descuento que tiene un código de cupón sólo se da con su código, aquí en *Cupones*. En una cuenta de *Mesas* se teclea en *Acciones* › *Descuentos* › *Cupón* (en una versión anterior del POS ese botón no está).
- Si el código no es válido, debajo sale por qué; revisa que esté bien escrito y vigente. «Fuera de horario. Este cupón vale …»: su descuento tiene días u horas, y sólo entra en ese horario. Si dice que no tienes permiso, tu usuario no puede canjear cupones.
- «Un cupón y un premio de sellos no se combinan en la misma venta. Quita uno de los dos.»: el cliente elige cuál usa. Desde la versión 2.25.88 lo dice al ponerlos, y el segundo no entra; en una anterior lo dice hasta cobrar, y la venta no se registra.
- «Este cupón es sólo para un grupo de clientes. …»: elige primero al cliente en la venta o en la cuenta y vuelve a ponerlo. Si dice que el cliente no está en él, el dueño lo agrega en el panel, en *Clientes* › *Grupos de Clientes*. En una mesa, si cambias o quitas al cliente, ese cupón también se quita.
- En *Mesas*, si dice «Este cupón ya está en la cuenta.», ya entró (por ejemplo, se tocó dos veces): revísalo en «Aplicados».
- «Mesa 5: No se pudo confirmar. Revisa la cuenta», en el plano de *Mesas*: saliste de la mesa antes de que se validara. Ábrela: si el cupón no está en «Aplicados», ponlo otra vez.
- En *Mesas*, si dice «Esta cuenta se está cobrando: aplica el cupón antes de cobrar.», primero pon el cupón y después cobra.
- En *Mesas*, si dice «Esta cuenta tiene cambios guardados en el aparato que todavía no suben…», espera a que suban (con internet tarda segundos) y vuelve a intentarlo. Si habla de «un cobro en efectivo por revisar», lo resuelve un gerente en *Operaciones por revisar*.
- En *Mesas*, si la cuenta ya tiene un abono, el cupón no se pone: el cupón va antes de cobrar.
- En *Mesas*, un cupón de pesos fijos rebaja también los combos y las promociones (uno de porcentaje no): un cupón de $170 en una cuenta de dos productos de $100 con 50 % de descuento y un combo de $100 rebaja $170, repartido también sobre el combo, y la cuenta queda en $30. Si la cuenta ya no tiene nada por rebajar, dice «El cupón "…" no rebaja nada en esta cuenta, así que no se aplicó.» y no se pone.
- Si un combo o paquete nuevo no sale, o uno que ya se retiró sigue saliendo, toca *Actualizar productos* (junto a *Buscar*). En versiones anteriores, cierra la app y vuelve a abrirla.
- Si dice «Aún no hay promociones. Créalas desde el dashboard.», el negocio no tiene combos ni paquetes activos.
- Si dice «Pídele a tu administrador el permiso para aplicar promociones.», tu usuario no tiene ese permiso.
- Si dice «Esta función es parte del plan Pro…», el plan del negocio no incluye promociones.
- Si no ves la pestaña *Promociones*, el negocio la tiene como panel a un lado, o la apagó.
- Si una promoción dice «Empieza a las …», todavía no está en su horario. Si dice «Empezó a las … · Se activa al actualizar», ya llegó su hora y se prende sola en cuanto la caja actualice la lista (toca *Actualizar productos*); sin internet sigue apagada.

## Sin internet

- Si aparece «Sin conexión: el cupón necesita internet para validarse. Reintenta cuando vuelva la conexión.», el cupón no se aplicó: vuelve a validarlo cuando regrese la red.
- Si se va la red después de aplicar el cupón, al cobrar (también en efectivo) sale «Sin conexión: el cupón necesita internet. Reintenta cuando vuelva la conexión, o quita el cupón para cobrar sin él.»: la venta no se cobró.
- Si dice «No pudimos cargar las promociones. Revisa tu conexión.», no se pudieron leer las promociones.
