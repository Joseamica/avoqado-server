---
title: Aplicar un descuento o un cupón en Cobrar en la terminal
description: En Cobrar, pon un descuento manual en porcentaje o en pesos a la venta, o aplica el código de un cupón, antes de cobrar.
product: tpv
category: cobro
task: aplicar-descuento-o-cupon
requiredPermissions:
  - discounts:apply
money: true
versionMin: 2.14.0
sourceRepo: avoqado-tpv
sourceRef: cbac5959465fd53fb3300ed2be7b019f6a80e8b0
deviceTested: 2026-12-28
keywords:
  - descuento en la terminal
  - descuento manual
  - aplicar cupón en la terminal
  - código de cupón
  - cupón de un grupo de clientes
  - quitar descuento
  - sin permiso para descuento
  - sin permiso para cupón
  - el gerente autoriza el descuento
  - PIN del gerente para el cupón
  - descuento sin autorizar
  - el descuento no cambia al agregar productos
  - no puedo quitar el descuento sin internet
  - quitar el descuento que se puso solo
---

## Antes de empezar

Es en *Cobrar*, con productos en el carrito. El descuento escrito a mano viene en el plan Pro. La venta lleva un solo descuento de éstos: uno nuevo reemplaza al que tenía. El que se puso solo en un producto (desde la versión 2.25.4) va aparte: en el carrito, *Quitar* o *Volver a poner*.

- Con el permiso de aplicar descuentos (para el descuento) o el de canjear cupones (para el cupón; de fábrica, del mesero para arriba), se aplica al momento.
- Sin ese permiso, se pone igual: en *Descuento* o en *Cupón* sale «Al cobrar, un gerente lo autoriza con su PIN». Al tocar *Cobrar*, un gerente pone su PIN («Descuento de $…» o «Cupón de $…»). El PIN vale sólo para esa venta y ese importe.
- En las versiones de la terminal que todavía dicen «Sin permiso» en *Descuento* (o «Tu sesión no tiene permiso para canjear cupones» en *Cupón*), sin el permiso no se puede: pídelo a tu gerente o administrador.

## Pasos

1. En *Cobrar*, abre la pestaña *Atajos* (en la 2.24 y anteriores se llama *Shortcuts*).
2. Para un descuento a mano, toca *Descuento*, elige *Porcentaje* o *Monto fijo* y escribe el valor; si quieres, el *Motivo (opcional)*.
3. Revisa «Descuento: −…» y toca *Aplicar* (si ya había uno escrito a mano, el botón dice *Reemplazar descuento*). Para quitarlo, entra otra vez a *Descuento* y toca *Quitar* junto a «Descuento manual aplicado».
4. Para un cupón, toca *Cupón*, escribe su *Código* y toca *Aplicar cupón*.
5. Si es válido, la venta baja con el cupón y regresas a *Atajos*. Al entrar otra vez a *Cupón* sale «Aplicado: …» con su valor; para quitarlo, toca *Quitar*.
6. Cobra la venta como siempre. Si no tienes el permiso, al tocar *Cobrar* un gerente pone su PIN; después sigue el cobro.

## Problemas frecuentes

- Si al tocar *Descuento* o *Cupón* sale «Agrega items al carrito primero» (o «El carrito está vacío»), agrega productos primero.
- Si no ves *Aplicar cupón*, desliza la pantalla: el botón queda más abajo (en la versión más nueva de la app).
- Si el código del cupón no es válido, debajo sale por qué. «Fuera de horario. Este cupón vale …»: su descuento tiene días u horas, y sólo entra en ese horario.
- «Este cupón es sólo para un grupo de clientes. …»: elige primero al cliente en la venta y vuelve a ponerlo. Si dice que el cliente no está en él, el dueño lo agrega en el panel, en *Clientes* › *Grupos de Clientes*.
- El descuento en *Porcentaje* sigue a la venta si agregas o quitas productos. En la 2.25.3 y anteriores no: quítalo y ponlo otra vez al final.
- Si el gerente cancela el PIN, sale «Descuento sin autorizar» (o «Cupón sin autorizar») y la venta no se crea: vuelve a tocar *Cobrar* con un gerente, o quita el descuento o el cupón.
- Si el descuento o el cupón cambió después del PIN, o el PIN ya se usó, la venta no se crea y dice por qué: quítalo y vuelve a ponerlo para que el gerente lo autorice otra vez.

## Sin internet

- Sin el permiso de aplicar descuentos, *Descuento* dice «Necesita internet». Si la red se fue con el descuento ya puesto, *Cobrar* dice «Necesitas conexión para pedir autorización. Quita el descuento o cobra cuando vuelva la red»: entra a *Descuento* y toca *Quitar descuento* (en la 2.25.3 y anteriores, espera la conexión).
- Si *Cupón* dice «Necesita internet», no se puede validar uno; el que ya está se quita en *Descuento*.
- Si se va la red después de aplicar el cupón, la venta no se cobra (tampoco en efectivo) y sale «Sin conexión: el cupón necesita internet. Reintenta cuando vuelva la conexión, o quita el cupón para cobrar sin él.»: espera la conexión o quita el cupón en *Descuento*.
