---
title: Mover una cuenta a otra mesa en la terminal
description: Pasa la cuenta abierta de una mesa a otra mesa libre desde la terminal, cuando los clientes se cambian de lugar.
product: tpv
category: mesas
task: mover-mesa
requiredPermissions:
  - tables:update
featureCode: TABLE_SERVICE
gateKind: FEATURE
versionMin: 2.9.1
sourceRepo: avoqado-tpv
sourceRef: 60f3e38ed9146329deaf0a2d901454050c8ccaa0
keywords:
  - no sale la barra en mover mesa
  - mover mesa
  - cambiar de mesa
  - pasar la cuenta a otra mesa
  - se cambiaron de mesa
  - moviéndose a mesa
  - la mesa sigue ocupada después de moverla
  - actualizando mesas
  - me equivoqué de mesa al moverla
---

## Antes de empezar

Se hace desde la cuenta de la mesa: en *Mesas*, toca la mesa y luego *Ver cuenta*.

## Pasos

1. En la cuenta de la mesa, toca *Más acciones* (los tres puntos de arriba) y luego *Mover a otra mesa* (en versiones anteriores, *Mover mesa*).
2. Toca la mesa libre a la que se pasa la cuenta: sale marcada. Las mesas salen por área, con cuántos lugares tiene cada una.
3. Toca *Mover a …*: sale «Cuenta movida a …». En versiones anteriores se mueve al tocar la mesa, sin confirmar.

## Problemas frecuentes

- «No hay mesas libres en este momento.»: la cuenta sólo se mueve a una mesa libre.
- Las cuentas sin mesa (la barra) no salen en la lista: la cuenta sólo se mueve a una mesa.
- «No se pudo ver qué mesas están libres. Revisa la conexión.»: revisa el internet y toca *Reintentar*.
- La moviste a otra por error: repite los pasos y elige la mesa correcta.

## Sin internet

Si la conexión se cae al mover, sale «Sin conexión — movimiento a … guardado; se sincronizará solo»: el cambio quedó guardado en la terminal.

- En *Mesas*, la mesa nueva ya muestra la cuenta y la de antes sigue ocupada con «Moviéndose a Mesa …»: no la uses para otros clientes. Al tocarla sale «Se movió a Mesa … sin internet. Se confirma al volver la conexión.» y *Ver cuenta en Mesa …* abre la misma cuenta.
- Al volver la conexión, la mesa de antes dice «Actualizando mesas…» unos segundos y después queda libre.
- Si mientras tanto otra terminal ocupó la mesa nueva, el movimiento no se hace y la cuenta sigue en la mesa de antes.
- *Mover a otra mesa* no ofrece las mesas que esta terminal abrió sin internet.
- En versiones anteriores a la 2.24.2, la mesa de antes aparece libre hasta que vuelve la conexión: no la uses para otros clientes.
