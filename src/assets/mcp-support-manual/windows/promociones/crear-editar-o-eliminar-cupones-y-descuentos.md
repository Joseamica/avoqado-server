---
title: Crear, editar o eliminar cupones y descuentos en el POS Windows
description: Desde Más › Artículos, da de alta un descuento o un cupón, cámbialo o elimínalo sin ir al panel.
product: windows
category: promociones
task: crear-editar-o-eliminar-cupones-y-descuentos
requiredPermissions: []
featureCode: PROMOTIONS
gateKind: FEATURE
versionMin: 2.22.2
sourceRepo: avoqado-android
sourceRef: 213a69c21bac6cddb6fd64338567ddc203442939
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
---

## Antes de empezar

*Artículos* sale en *Más* para gerente, administrador o dueño (desde la 2.25.66, sólo si su puesto puede cambiar algo del catálogo). *Descuentos* y *Cupones* son de las promociones del plan Pro: sin él salen con su etiqueta de plan. Crear, cambiar y eliminar piden cada uno su permiso (de descuentos o de cupones); de fábrica los tiene el gerente para arriba. Un cupón es un código ligado a un descuento que ya existe.

## Pasos

1. En *Más*, toca *Artículos* y luego *Descuentos* o *Cupones*.
2. Para crear, toca el botón *+* de arriba.
3. Descuento: escribe el *Nombre del descuento*; en *TIPO Y VALOR* elige *Porcentaje* o *Monto fijo* y escribe su valor, o *Cortesía* (no lleva valor); en *ALCANCE*, a qué aplica. Toca *Crear*.
4. Cupón: escribe el *Código* (de 3 a 30 letras y números), elige el *Descuento* y, si quieres, los *Usos totales* y *Usos por cliente*. Toca *Crear*.
5. Para cambiar uno, tócalo en la lista, haz el cambio y toca *Guardar*.
6. Para eliminar uno, mantenlo presionado (desde la 2.25.54, también con clic derecho), toca *Eliminar* y confirma con *Eliminar*: no se puede deshacer.

## Problemas frecuentes

- El descuento de un cupón no se cambia: para usar otro, crea un cupón nuevo.
- Si sale «No se pudo guardar», lee el aviso, toca *Entendido* y corrige el dato.
- Si no ves *+*, *Editar* o *Eliminar*, o no ves la sección *Descuentos* o *Cupones*, tu puesto no tiene ese permiso: lo da quien administra el negocio en *Roles y permisos* del panel (desde la 2.25.67; en versiones anteriores los botones salen y al guardar aparece un aviso de permiso).
- Si un cupón dice *Expirado*, ya pasó su vigencia; *Activo* o *Inactivo* dice si se puede usar.
- Con «Requiere aprobacion» prendido en un descuento, al aplicarlo en la caja lo autoriza un encargado.
