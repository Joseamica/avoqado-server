---
title: Sacar o retirar efectivo de la caja en el POS Windows
description: Saca dinero de la caja para pagar algo, como el agua o un proveedor, y déjalo anotado en el POS Windows.
product: windows
category: caja
task: retirar-efectivo
requiredPermissions:
  - payments:create
  - cash-drawer:pos-section
  - payments:read
money: true
deviceTested: 2026-12-30
sourceRepo: avoqado-android
sourceRef: 03ba45a3463274a471a2ac0b4e0110635053d3d9
keywords:
  - sacar dinero de la caja
  - retirar efectivo
  - retiro de caja
  - pagarle al del agua con la caja
  - pagar a un proveedor con efectivo de la caja
  - salida de efectivo
  - registrar un gasto de la caja
  - tome dinero de la caja
  - no me deja retirar efectivo
  - retiro pide pin de gerente
  - solo un gerente puede retirar efectivo
  - sacar mas de lo que hay en caja
  - retiro no registrado
  - me equivoqué en un retiro
---

## Antes de empezar

Sí, se saca con *Retiro* y queda anotado en el corte. Hace falta la caja abierta. De fábrica retiran el gerente, el administrador y el dueño. La cajera puede si el dueño activó el PIN de gerente en el panel: un gerente lo autoriza ahí mismo.

## Pasos

1. En *Más*, toca *Caja*. Si la ventana está angosta, toca luego *Caja actual*.
2. Toca *Retiro*.
3. En *Registrar retiro de efectivo*, escribe el *Monto ($)* y el *Concepto*, por ejemplo «Garrafones de agua». Sin concepto no se prende *Confirmar*.
4. Toca *Confirmar*. Si sale *Autorizar retiro*, un gerente pone su PIN.
5. Toma el dinero cuando el retiro ya salga en *Movimientos*. Si esta caja tiene impresora de tickets, sale un comprobante para firmar.

## Si sacas más de lo que hay

No lo impide. A quien puede retirar sin PIN y ver el efectivo esperado le sale «Más de lo que hay en caja», con cuánto hay y cómo quedaría. Revisa el monto: si está bien, toca *Sacar de todos modos*. A los demás no les avisa, así que cuenta antes el dinero del cajón.

## Sin internet

- Quien puede retirar sin PIN sí retira: «Retiro registrado. Se subirá al servidor cuando vuelva la conexión.» No lo registres otra vez.
- Con PIN no se puede: «Sin conexión. Para retirar necesitas el PIN de un gerente, y eso requiere internet. El efectivo se queda en la caja.»

## Problemas frecuentes

- «Sólo un gerente puede retirar efectivo. …»: que lo haga un gerente con su usuario, o que el dueño prenda *Activar el PIN de gerente* en el panel.
- «El retiro quedó registrado, pero no se imprimió el comprobante.» o «… pero no hay impresora de tickets en esta caja.»: el retiro sí cuenta. No lo hagas otra vez.
- «No hay una caja abierta.»: abre la caja y vuelve a hacerlo.
- «No se registró el retiro: …»: no contó; lee el motivo antes de repetirlo.
- «Un movimiento no se registró», o el retiro sale como *Retiro no registrado*: se hizo sin internet y el sistema no lo aceptó. No resta en el corte. Si el dinero ya salió, un gerente lo registra otra vez.
- Un retiro mal hecho no se borra: si sacaste de más, regresa la diferencia y anótala con *Entrada*.
