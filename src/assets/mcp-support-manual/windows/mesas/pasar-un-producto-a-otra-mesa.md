---
title: Pasar un producto a otra mesa en el POS Windows
description: Pasa uno o varios productos de una mesa a otra en el POS Windows, sin cancelarlos ni volver a pedirlos a cocina.
product: windows
category: mesas
task: pasar-un-producto-a-otra-mesa
requiredPermissions:
  - orders:update
featureCode: TABLE_SERVICE
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: 03ba45a3463274a471a2ac0b4e0110635053d3d9
keywords:
  - pasar un producto a otra mesa
  - mover un producto de mesa
  - cambiar un platillo de mesa
  - lo puse en la mesa equivocada
  - cargue un producto a otra mesa
  - transferir producto entre mesas
  - pasar una cerveza a otra mesa
  - me equivoque de mesa
  - un cliente se cambio de mesa
  - mover solo un producto
  - pasar parte de la cuenta a otra mesa
---

## Antes de empezar

Sí se puede, en dos partes, porque no hay un botón directo: primero separas el producto en una cuenta nueva y luego pasas esa cuenta a la otra mesa. Si todavía no lo envías a cocina, sólo quítalo y agrégalo en la mesa correcta.

## Pasos

1. En *Mesas*, abre la mesa donde está el producto, toca la pestaña *Acciones* y luego *Separar en otra cuenta*. Si la ventana está angosta, toca antes *Ver cuenta*.
2. Marca el producto y toca *Separar y cobrar $…*. Si el renglón dice 2×, se van los dos.
3. No cobres. Si se abre el cobro, toca *Volver a Mesas* (en pantallas angostas, la flecha) y quedas en la cuenta nueva. Si sólo dice «Cuenta separada», toca *Cuenta 1 de 2* y elige la nueva.
4. Revisa que ahí esté sólo lo que separaste. Si la otra mesa está libre: en *Acciones*, toca *Mover*, elige la mesa y toca *Mover*. Listo.
5. Si la otra mesa ya tiene cuenta: regresa al plano, abre esa mesa y en *Acciones* toca *Fusionar cuentas*. Elige la cuenta que separaste.
6. Revisa las dos mesas antes de cobrar: el producto debe estar sólo en la nueva.

## Quién puede

Separar pide permiso para editar órdenes. *Mover* pide permiso para editar mesas. *Fusionar cuentas* pide el permiso de unir cuentas: de fábrica lo tienen gerente, administrador y dueño. Si el negocio usa PIN de gerente, un gerente lo autoriza ahí mismo.

## Problemas frecuentes

- «Necesitas al menos 2 productos: uno se va a la cuenta nueva y otro se queda en esta.»: la mesa sólo tiene ese producto. Pasa la cuenta completa con *Mover* o *Fusionar cuentas*.
- «Primero envía a cocina lo que quieras separar.»: toca *Enviar*, o quítalo y agrégalo en la otra mesa.
- «Esta cuenta ya tiene un cobro registrado: ya no se puede separar.»: con un abono, el producto ya no se puede pasar. Cóbralo en su mesa.
- «La cuenta destino ya tiene pagos; no se puede fusionar. …»: la otra mesa ya dio un abono. Cobra el producto en la cuenta que separaste.
- Separaste el producto equivocado: abre la cuenta nueva y toca *Acciones* › *Deshacer separación*, con internet y antes de cobrar cualquiera de las dos.
- *No hay mesas libres a dónde mover la cuenta.*: usa *Fusionar cuentas*, o libera una mesa.

## Sin internet

Hazlo con internet. Sin conexión, al mover o unir sale «Se aplicará al sincronizar» y queda guardado en la computadora: no lo repitas ni vuelvas a pedir el producto.
