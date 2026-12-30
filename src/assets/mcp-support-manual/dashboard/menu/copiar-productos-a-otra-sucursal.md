---
title: Copiar los productos de una sucursal a otra en el panel
description: Pasa tu catálogo de una tienda a otra con un archivo: qué se copia (nombre, precio, categoría, extras) y qué tienes que volver a poner.
product: dashboard
category: menu
task: copiar-productos-a-otra-sucursal
requiredPermissions:
  - menu:read
  - menu:import
sourceRepo: avoqado-web-dashboard
sourceRef: 26b5de1c3aaf1f864f2163fa06f196537557880e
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

No hay un botón que copie los productos de una sucursal a otra, pero sí los puedes pasar con un archivo: lo descargas en una y lo subes en la otra. Es una copia de ese día: después, lo que cambies en una sucursal no cambia en la otra. Necesitas permiso para importar el menú en las dos.

¿La otra sucursal ya tiene productos? Descarga también su menú antes de subir nada: el archivo puede cambiarle precios y regresar productos que había borrado.

## Pasos

1. En la sucursal que ya tiene los productos, entra a *Resumen*, dentro del menú de tu catálogo (*Menú* o *Catálogo*, según tu giro), y toca *Importar Menú*.
2. Toca *Exportar Avanzado*. Se descarga un archivo CSV y sale «¡Menú exportado exitosamente!».
3. Toca el nombre de la sucursal, arriba del menú del panel, y elige la sucursal a la que los vas a pasar.
4. Ahí entra otra vez a *Resumen* › *Importar Menú* y sube ese archivo. En *Asignar Columnas*, revisa los campos y toca *Siguiente*.
5. Deja apagado *Reemplazar Todo* y toca *Importar Menú*. Al terminar sale «¡Menú importado exitosamente!».

## Qué se copia y qué no

- Se copian: nombre, SKU, precio, costo, categoría, descripción, tipo, etiquetas, marca y extras (modificadores).
- No se copian: fotos, recetas, existencias, alérgenos ni horarios de los menús. Ponlos en la sucursal nueva.
- El IVA tampoco: los productos nuevos entran con 16 %. Si alguno es 0 % o exento, cámbialo ahí antes de vender.
- Un producto con tallas o colores llega como productos sueltos. Para juntarlos, en *Productos* usa *Variantes* › *Elegir productos para agrupar*.

## Si la otra sucursal ya tenía productos

Aunque *Reemplazar Todo* esté apagado, cuando un SKU del archivo ya existe ahí:

- Cambian su nombre, su precio, su categoría y, si el archivo los trae, sus extras. Conserva su IVA, su receta y sus existencias.
- Si lo habían borrado, vuelve a la venta. Si no lo quieres, bórralo u ocúltalo otra vez.
- Un extra que ya existía ahí, con el mismo nombre y en el mismo grupo, conserva el precio de esa sucursal.

Al terminar, revisa esos productos, sus precios y sus extras antes de vender.

## Problemas frecuentes

- *Reemplazar Todo* encendido borra el menú que ya tenía esa sucursal y no se puede deshacer. Déjalo apagado.
- ¿No te sale *Importar Menú*? A tu usuario le falta el permiso para importar el menú en esa sucursal.
- ¿Salen errores en rojo? Corrige esas filas en tu archivo, toca *Cambiar archivo* y súbelo otra vez.
- ¿Subiste el archivo en la sucursal equivocada? Revisa siempre el nombre de arriba antes de tocar *Importar Menú*.
