---
title: Juntar las cuentas de dos mesas en la terminal
description: Junta en una sola cuenta lo de otra mesa con cuenta abierta desde la terminal; la otra cuenta se cierra.
product: tpv
category: mesas
task: fusionar-cuentas
requiredPermissions:
  - orders:merge
featureCode: TABLE_SERVICE
gateKind: FEATURE
versionMin: 2.9.1
sourceRepo: avoqado-tpv
sourceRef: 031f14db2969606125a4a04c9f8f30bdd402a660
keywords:
  - juntar mesas
  - juntar cuentas
  - fusionar cuentas
  - unir mesas
  - una sola cuenta
  - la mesa sale en gris al juntar cuentas
  - no me deja juntar las cuentas
  - pide pin de gerente al juntar cuentas
  - permission orders merge required
  - ya se juntó con otra
---

## Antes de empezar

Abre la cuenta que se queda: en *Mesas*, toca esa mesa y luego *Ver cuenta*.

## Pasos

1. En la cuenta, toca *Más acciones* (los tres puntos de arriba) y luego *Juntar cuentas* (en versiones anteriores, *Fusionar cuentas*).
2. Toca la cuenta que se pasa a ésta: sale marcada, con sus productos y lo que debe.
3. Toca *Juntar con …*: sale «La cuenta de … se juntó con ésta». La otra cuenta se cierra; su mesa queda libre si no tiene otra cuenta abierta. En versiones anteriores se juntan al tocar la mesa, sin confirmar.

## Problemas frecuentes

- Al tocar *Juntar con …* pide un PIN «Para juntar estas cuentas»: tu puesto no puede juntarlas solo. Un gerente escribe su PIN y toca *Autorizar*. Necesita internet.
- Sale «No pudimos confirmar si las cuentas se juntaron. Revisa la cuenta»: se cortó el internet justo al juntarlas. Mira si los productos ya están en ésta antes de intentarlo otra vez.
- Sale «Permission 'orders:merge' required» (en versiones anteriores): tu puesto no puede juntar cuentas. Que lo haga un gerente con su sesión.
- «No hay otra cuenta abierta en este momento.»: no hay otra cuenta que juntar.
- Dos cuentas de la misma mesa también se juntan: abre una y elige la otra, que sale con su nombre o su folio. En versiones anteriores sólo se juntan desde el POS.
- Una cuenta sale en gris con «Ya tiene un pago» o «No tiene productos»: ésa no se puede juntar. Si ya tiene un pago, cobra las dos por separado.
- *Juntar cuentas* sale en gris y dice por qué: por ejemplo, la cuenta es de otro mesero, ya tiene un pago, la ronda se está enviando o necesita internet.
- «No se pudo ver qué otras cuentas están abiertas. Revisa la conexión.»: revisa el internet y toca *Reintentar*.
- «Las dos cuentas tienen descuentos o cargos distintos: quita uno o cóbralas por separado.»: abre la mesa que vas a elegir en la lista (la que se pasa a la otra), toca *Cobrar* y luego *Quitar* junto a su descuento o cargo, y junta las cuentas. Revisa el total: lo que pasó toma el % y el servicio de la cuenta que se queda; vuelve a poner sólo lo que falte. Si el aviso sale otra vez, quítalo también en la otra. Un cobro por servicio automático no trae *Quitar*, salvo en una cuenta que ya se separó: si no lo trae, cobra esas cuentas por separado.
- «Quita los descuentos (o la recompensa) de la cuenta origen antes de fusionarla: su monto se calculó sobre esa cuenta.»: la cuenta origen es la de la mesa que eliges. Ábrela, toca *Cobrar* y luego *Quitar* junto a él; junta las cuentas y vuelve a ponerlo (una recompensa, desde el POS).
- «Esta cuenta ya se juntó con otra. Búscala en el plano de mesas y sigue ahí.»: otro aparato la juntó mientras la tenías abierta. Regresa a *Mesas* y abre la mesa: ahí siguen sus productos.
