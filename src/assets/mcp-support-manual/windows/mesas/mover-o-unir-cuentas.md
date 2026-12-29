---
title: Mover o unir las cuentas de las mesas en el POS Windows
description: Pasa la cuenta de una mesa a otra libre, o junta en una las cuentas de varias mesas, desde Mesas en el POS Windows.
product: windows
category: mesas
task: mover-o-unir-cuentas
requiredPermissions:
  - tables:read
featureCode: TABLE_SERVICE
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: 387144fac3766f01237ceb8a609d5b0e98e36783
keywords:
  - mover mesa
  - cambiar de mesa
  - unir mesas
  - juntar cuentas
  - pasar la cuenta a otra mesa
  - ya se juntó con otra
  - moví la mesa y no se guardó
  - todavía se está guardando
---

## Antes de empezar

*Mesas* sale cuando esta computadora está en el modo *Mesas*; si el plan no incluye el servicio de mesas, al entrar dice «Esta función es parte del plan …».

## Pasos

1. En *Mesas*, toca *Acciones*.
2. Toca las mesas ocupadas que vas a mover o unir para marcarlas.
3. Para pasar una cuenta a otra mesa (necesitas el permiso de editar mesas), deja marcada sólo esa mesa, toca *Mover* y elige la mesa libre.
4. Para juntar cuentas (necesitas el permiso de unir cuentas), marca dos o más mesas, toca *Unir* y elige la mesa que se queda con la cuenta.

## Problemas frecuentes

- *Mover* sólo se prende con una mesa marcada, y *Unir* con dos o más.
- Si al mover sale «No hay mesas libres.», primero libera una mesa.
- Para salir sin hacer nada, toca *Listo*.
- «Esta cuenta ya se juntó con otra. Búscala en el plano de mesas y sigue ahí.»: otro aparato la juntó mientras la tenías abierta. Regresa a *Mesas* y abre la mesa: ahí siguen sus productos.
- «Las dos cuentas tienen descuentos o cargos distintos: quita uno o cóbralas por separado.»: abre la mesa que se va a liberar y toca *Quitar* en *Acciones* › *Descuentos* (o *Cobros por servicio*); junta las cuentas. Revisa el total: lo que pasó toma el % y el servicio de la cuenta que se queda; vuelve a poner sólo lo que falte. Si el aviso sale otra vez, quítalo también en la otra.
- «Quita los descuentos (o la recompensa) de la cuenta origen antes de fusionarla: su monto se calculó sobre esa cuenta.»: la cuenta origen es la de la mesa que se libera. Ábrela, quítalo en *Acciones* › *Descuentos*, junta las cuentas y vuelve a ponerlo. El que la caja puso sola en un producto no estorba: pasa con él.
- «Ese cambio todavía se está guardando. Espera un momento.»: el internet va lento y el primer toque sigue en camino. No lo repitas: aunque salgas de la mesa termina solo.
- En el plano sale «Mesa 5: Se aplicará al sincronizar»: el internet falló cuando ya habías salido de la mesa. Quedó guardado y sube solo; no lo repitas. Si sale en rojo «Mesa 5: No se pudo mover la cuenta: …», no se hizo: el aviso trae el motivo.
- «Mesa 5: No se pudo confirmar. Revisa la cuenta»: abre la mesa y mira si quedó. Si no, hazlo otra vez.
- «Mesa 5: Entró otra persona antes de este cambio: no se hizo.»: cambiaste varias mesas a la vez y alguien entró con su PIN antes de que terminara. Las que dice el aviso quedaron como estaban: hazlo otra vez con ésas.
- Moviste o uniste una cuenta con internet lento, saliste de la mesa y no quedó: en una versión anterior del POS, salir antes de tiempo lo perdía. Hazlo otra vez y actualiza la app.

## Sin internet

- Sin conexión, mover y unir quedan guardados en la computadora: sale «Se aplicará al sincronizar» y se envían solos cuando vuelva la red. No los repitas.
