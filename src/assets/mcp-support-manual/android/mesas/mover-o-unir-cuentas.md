---
title: Mover o unir las cuentas de las mesas en el POS Android
description: Pasa la cuenta de una mesa a otra libre, o junta en una las cuentas de varias mesas, desde Mesas en el POS Android.
product: android
category: mesas
task: mover-o-unir-cuentas
requiredPermissions:
  - tables:read
featureCode: TABLE_SERVICE
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: 843c15ae06bf68dd0d9c755525a9971e701052b7
keywords:
  - mover mesa
  - cambiar de mesa
  - unir mesas
  - juntar cuentas
  - pasar la cuenta a otra mesa
  - ya se juntó con otra
---

## Antes de empezar

*Mesas* sale cuando el aparato está en el modo *Mesas*; si el plan no incluye el servicio de mesas, al entrar dice «Esta función es parte del plan …».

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
- «Las dos cuentas tienen descuentos o cargos distintos: quita uno o cóbralas por separado.»: abre la mesa que se va a liberar y toca *Quitar* en *Acciones* › *Descuentos* (o *Cobros por servicio*); junta las cuentas. Revisa el total: lo que pasó toma el % y el servicio de la cuenta que se queda; vuelve a poner sólo lo que falte. Si el aviso sale otra vez, quítalo también en la otra. Un cobro por servicio automático no trae *Quitar*, salvo en una cuenta que ya se separó: si no lo trae, cobra esas cuentas por separado.
- «Quita los descuentos (o la recompensa) de la cuenta origen antes de fusionarla: su monto se calculó sobre esa cuenta.»: la cuenta origen es la de la mesa que se libera. Ábrela, quítalo en *Acciones* › *Descuentos*, junta las cuentas y vuelve a ponerlo.

## Sin internet

- Sin conexión, mover y unir quedan guardados en el aparato y salen igual «Cuenta movida» o «Cuentas unidas en la mesa …»; se envían cuando vuelva la red: no los repitas.
