---
title: Meter tallas y colores de un producto en el panel
description: Da de alta una blusa o playera con sus tallas y colores: cada una con su precio, su código y sus piezas. Es de los planes Pro y Premium.
product: dashboard
category: menu
task: producto-con-tallas-y-colores
requiredPermissions:
  - menu:read
  - menu:create
featureCode: PRODUCT_VARIANTS
gateKind: FEATURE
browserTested: 2026-12-30
sourceRepo: avoqado-web-dashboard
sourceRef: 680ca4ca190ae36d82312b12a98d99ec8bc74ce9
keywords:
  - como meto las tallas y colores de una blusa
  - producto con tallas
  - tallas y colores
  - variantes de un producto
  - agregar una talla nueva
  - ropa con varias tallas
  - zapatos por número
  - mismo producto en varios colores
  - chico mediano y grande con distinto precio
  - inventario por talla
  - juntar tallas que ya tengo sueltas
  - agrupar productos
  - no me deja poner variantes
  - código de barras por talla
---

## Antes de empezar

Sí se puede: haces un solo producto y Avoqado arma cada combinación de talla y color, con su precio, su código y sus piezas. Es de los planes Pro y Premium. Necesitas permiso para crear en el menú; para agrupar productos que ya tienes, permiso para editarlo, y para quitar una talla, permiso para eliminar en él.

## Pasos

1. En la barra lateral, abre el menú de tu catálogo (*Menú*, *Catálogo* o *Productos/Servicios*, según tu giro), entra a *Productos* y toca *Nuevo producto*. Elige el tipo y toca *Siguiente*.
2. Escribe el nombre y elige la categoría. Abre *Tallas o colores* (si no la ves, está en *Más opciones*) y marca *Tiene variantes (talla, color, tamaño…)*.
3. Escribe el nombre de la opción, por ejemplo Talla, y sus valores (S, M, L), con Enter después de cada uno. Para el color, toca *Agregar otra opción*.
4. Pon el precio en *Precio para todas* y toca *Aplicar a todas*, o escríbelo en cada renglón. Desmarca las combinaciones que no vendes.
5. Si cuentas piezas, prende *Llevar existencias de cada variante* y escribe cuántas tienes de cada una.
6. Toca *Finalizar*. Sale «Producto con variantes creado».

## Si ya existe el producto

- Agregar una talla o un color: abre el producto, baja a *Agregar variantes*, escribe el valor nuevo (por ejemplo XL), ponle precio y, si cuentas piezas, sus existencias, y toca *Agregar variantes*.
- Agregar otra característica, como Color, a uno que sólo tenía tallas: ahí mismo toca *Agregar otra opción*. Te pregunta qué color tienen las que ya existen: elige el correcto y revisa las combinaciones antes de agregar.
- Juntar tallas que tienes como productos sueltos: en *Productos*, toca *Variantes* › *Elegir productos para agrupar*, elígelos y toca *Agrupar como variantes*. Escribe el nombre, la opción (Talla) y el valor de cada producto; toca *Ver cambios* y *Confirmar y agrupar*.
- Quitar una talla que ya no vendes: abre el producto y, en las acciones de ese renglón, elige *Archivar variante*. Sus ventas pasadas no cambian.

## Problemas frecuentes

- ¿*Tallas o colores* sale en gris con «Disponible en …»? Tu plan no incluye tallas y colores: son de Pro y Premium.
- ¿Sale «Falta el precio de «…».»? Ese renglón no tiene precio: escríbelo o desmarca la combinación.
- ¿Sale «El SKU «…» está repetido.»? Cambia el SKU de ese renglón: cada uno debe ser distinto.
- ¿Sale «Son … combinaciones; el máximo es 250. Quita valores u opciones.»? Quita valores o haz dos productos. También hay un máximo de 3 opciones.
- ¿No te sale *Elegir productos para agrupar* o *Archivar variante*? A tu usuario le falta el permiso para editar o para eliminar en el menú.
- ¿No sale *Tallas o colores*? Los servicios, las clases y los eventos no llevan variantes: elige otro tipo de producto.
