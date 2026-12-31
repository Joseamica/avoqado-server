---
title: Crear, editar o eliminar cupones y descuentos en el POS Windows
description: Desde Más › Catálogo, da de alta un descuento o un cupón, cámbialo o elimínalo sin ir al panel.
product: windows
category: promociones
task: crear-editar-o-eliminar-cupones-y-descuentos
requiredPermissions: []
featureCode: PROMOTIONS
gateKind: FEATURE
versionMin: 2.22.2
sourceRepo: avoqado-android
sourceRef: 8ec11cc7cf0b9a1be80feb3034c6b059c5838b2e
keywords:
  - crear cupón en la computadora
  - crear descuento en la computadora
  - editar cupón
  - editar descuento
  - eliminar cupón
  - eliminar descuento
  - código de cupón
  - no me sale eliminar descuento
  - no aparece el botón más en descuentos
  - no me deja elegir artículo en el descuento
  - no me deja guardar un descuento de todos los productos
  - no puedo elegir el descuento del cupón
  - no veo la lista de descuentos
  - que el descuento se ponga solo en la caja
  - quita Caja en el panel
---

## Antes de empezar

*Catálogo* (en versiones anteriores, *Artículos*) sale en *Más* a quien su puesto le deja cambiar algo del catálogo (de fábrica: gerente, administrador y dueño; antes de la 2.25.81, además tenía que ser uno de esos tres). *Descuentos* y *Cupones* son de las promociones del plan Pro: sin él salen con su etiqueta de plan. Crear, cambiar y eliminar piden cada uno su permiso (de descuentos o de cupones); de fábrica los tiene el gerente para arriba. Un cupón es un código ligado a un descuento que ya existe.

## Pasos

1. En *Más*, toca *Catálogo* y luego *Descuentos* o *Cupones*.
2. Para crear, toca el botón *+* de arriba.
3. Descuento: escribe el *Nombre del descuento*; en *TIPO Y VALOR* elige *Porcentaje* o *Monto fijo* y escribe su valor, o *Cortesía* (no lleva valor); en *ALCANCE*, a qué aplica. Toca *Crear*.
4. Cupón: escribe el *Código* (de 3 a 30 letras y números), elige el *Descuento* y, si quieres, los *Usos totales* y *Usos por cliente*. Toca *Crear*.
5. Para cambiar uno, tócalo en la lista, haz el cambio y toca *Guardar*.
6. Para eliminar uno, mantenlo presionado (desde la 2.25.54, también con clic derecho), toca *Eliminar* y confirma con *Eliminar*: no se puede deshacer.

## Problemas frecuentes

- El descuento de un cupón no se cambia: para usar otro, crea un cupón nuevo.
- Si sale «No se pudo guardar», lee el aviso, toca *Entendido* y corrige el dato.
- Si *Guardar* no se deja tocar al cambiar un descuento de todos los productos, actualiza a la 2.25.88 o más. No le elijas uno para poder guardar: quedaría sólo en ése.
- Que un descuento se ponga solo en la caja se prende en el panel, no aquí: *Promociones* › *Descuentos*, casilla *Caja*. Si al guardarlo, o al hacerle un cupón, el aviso dice «Quita «Caja»…», apaga antes esa casilla en el panel.
- Si no ves *+*, *Editar* o *Eliminar*, o no ves la sección *Descuentos* o *Cupones*, tu puesto no tiene ese permiso: lo da quien administra el negocio en *Roles y permisos* del panel (desde la 2.25.67; en versiones anteriores los botones salen y al guardar aparece un aviso de permiso).
- Desde la 2.25.68, si tu puesto no puede ver el menú, en un descuento *Producto* y *Categoría* salen apagados con «Tu puesto no puede ver el menú: este descuento sólo puede ser para toda la cuenta.». Elige *Cuenta* (en versiones anteriores, *Orden*; si *Crear* sigue apagado, falta elegirla) o pide el permiso de ver el menú en *Roles y permisos*. Al editar uno de productos o categorías se quedan los que tiene aunque no los puedas cambiar; si sólo cambias el nombre, se queda el alcance que le puso el dueño.
- Desde la 2.25.68, si tu puesto no puede ver los descuentos, en un cupón nuevo *Descuento* sale apagado con «Tu puesto no puede ver los descuentos: no puedes elegir a cuál aplica el cupón.» y *Crear* no se deja tocar: pide ese permiso en *Roles y permisos*.
- Si *Descuentos* o *Cupones* dice «Tu puesto puede crear descuentos pero no ver la lista.» (o lo mismo de cupones), tu puesto puede crear pero no ver la lista: el permiso de verla también se da en *Roles y permisos* (desde la 2.25.68; en versiones anteriores, al abrir la lista sale un aviso de permiso que pide PIN).
- Si un cupón dice *Expirado*, ya pasó su vigencia; *Activo* o *Inactivo* dice si se puede usar.
- Con «Requiere aprobación» prendido en un descuento, al aplicarlo en la caja lo autoriza un encargado.
