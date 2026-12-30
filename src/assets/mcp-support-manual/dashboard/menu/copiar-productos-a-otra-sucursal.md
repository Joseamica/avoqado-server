---
title: Copiar los productos de una sucursal a otra en el panel
description: Pasa tu catálogo de una tienda a otra con un archivo: qué se copia (nombre, precio, categoría, extras) y qué tienes que volver a poner.
product: dashboard
category: menu
task: copiar-productos-a-otra-sucursal
requiredPermissions:
  - menu:read
  - menu:import
browserTested: 2026-12-30
sourceRepo: avoqado-web-dashboard
sourceRef: fa96d501dc06d99995d844cb358ecd7d56ce6d80
keywords:
  - copiar productos de una tienda a otra
  - pasar mi menú a otra sucursal
  - duplicar el menú en otra sucursal
  - mismos productos en la segunda sucursal
  - copiar catálogo entre sucursales
  - no quiero volver a capturar todo
  - clonar menú
  - exportar menú e importarlo en otra tienda
  - llevar mis productos a la sucursal nueva
  - los mismos precios en las dos sucursales
  - se copian las fotos
  - se copian las recetas
  - cambio un precio y no cambia en la otra sucursal
---

## Antes de empezar

No hay un botón que los copie; los pasas con un archivo que descargas en una sucursal y subes en la otra. Es una copia de ese día: lo que cambies después en una no cambia en la otra. Necesitas permiso para importar el menú en las dos.

¿La otra ya tiene productos? Descarga también su menú antes: el archivo puede cambiarle precios y regresar productos que había borrado.

## Pasos

1. En la sucursal que ya tiene los productos, entra a *Resumen*, dentro del menú de tu catálogo (*Menú*, *Catálogo* o *Productos/Servicios*, según tu giro), y toca *Importar Menú*.
2. Toca *Exportar Avanzado*. Se descarga un archivo CSV y sale «¡Menú exportado exitosamente!».
3. Toca el nombre de la sucursal, arriba del menú del panel, y elige la sucursal a la que los vas a pasar.
4. Ahí entra otra vez a *Resumen* › *Importar Menú* y sube ese archivo. En *Asignar Columnas*, revisa los campos y toca *Siguiente*.
5. Lee los avisos, deja apagado *Reemplazar Todo* y toca *Importar Menú*. Al terminar sale «¡Menú importado exitosamente!».
6. Si antes sale una lista de extras que cambian de precio, todavía no se guardó nada: revísala y toca *Importar y cambiar … precios*, o *Cancelar*.

## Qué se copia y qué no

- Se copian: nombre, SKU, precio, costo, categoría, descripción, tipo, etiquetas, alérgenos, marca, extras (modificadores) con los minutos que suman a la cita, y la duración de citas y clases.
- No se copian: fotos, recetas, existencias, código de barras (*GTIN*) ni horarios de los menús. Ponlos ahí.
- El IVA tampoco: los productos nuevos entran con 16 %. Si alguno es 0 % o exento, cámbialo antes de vender.
- Lo que vendes por peso llega como pieza: ponle *Se vende por peso* antes de venderlo. Lo que tenías oculto llega disponible.
- De citas, clases y eventos no viajan el cupo, el anticipo, la fecha del evento ni si sólo se reservan con paquete.
- Un producto con tallas o colores llega como productos sueltos. Para juntarlos, en *Productos* usa *Variantes* › *Elegir productos para agrupar*.

## Si un SKU del archivo ya existe en la otra sucursal

- Cambian su nombre, precio, categoría y tipo. Una cita, clase o evento conserva el suyo.
- Costo, descripción, etiquetas, alérgenos, marca, duración y extras sólo cambian si el archivo los trae: con la celda vacía o sin la columna, se quedan como estaban. Su IVA, su receta y sus existencias no se tocan.
- Si lo habían borrado, vuelve a la venta (una talla, no siempre).
- Si ahí es una talla o color de otro producto, cambia su precio, pero no su nombre, descripción, tipo, categoría ni extras.
- Un extra que ya existía ahí, con el mismo nombre y grupo, toma el precio del archivo en todos los productos que lo usan. Avoqado te enseña cada cambio antes de guardar (paso 6). Si no tenía minutos, también toma los del archivo, en todos los productos que lo usan.

Revisa esos productos y sus extras antes de vender.

## Problemas frecuentes

- *Reemplazar Todo* encendido quita lo que no venga en tu archivo y borra los menús de esa sucursal con sus horarios. No se puede deshacer: déjalo apagado.
- ¿Avisa que track_inventory, unit, current_stock y min_stock no se importan? Es normal: son las existencias.
- ¿No te sale *Importar Menú*? A tu usuario le falta el permiso para importar el menú en esa sucursal.
- ¿Salen errores en rojo? Corrige esas filas en tu archivo, toca *Cambiar archivo* y súbelo otra vez.
