---
title: Importar o actualizar el menú con un archivo CSV en el panel
description: Sube un CSV para crear productos o cambiar precios de muchos a la vez, y qué hacer cuando el archivo marca errores.
product: dashboard
category: menu
task: importar-menu
requiredPermissions:
  - menu:read
  - menu:import
sourceRepo: avoqado-web-dashboard
sourceRef: fa96d501dc06d99995d844cb358ecd7d56ce6d80
browserTested: 2026-12-30
keywords:
  - importar menu
  - subir mi menu en excel
  - cargar productos de un archivo
  - subir muchos productos de una vez
  - cambiar precios de muchos productos
  - actualizar precios con un archivo
  - exportar menu
  - plantilla del menu
  - no podemos leer el precio
  - no se van a importar
  - el sku esta repetido
  - importe el menu y no cambiaron las existencias
  - cambiar el precio de un extra con un archivo
  - importar y cambiar precios
  - alguien cambio un precio mientras revisabas
  - no se importo tu menu
  - un modificador trae dos precios en el archivo
  - tienes dos grupos de modificadores que se llaman igual
  - pasar mi menu a otra sucursal
  - el modificador no se puede repetir despues de importar
  - la caja no podria vender los productos con este grupo
---

## Antes de empezar

Necesitas permiso para importar el menú. El archivo va en CSV: si lo tienes en Excel, guárdalo como «CSV UTF-8».

El nombre de esta sección cambia según tu giro, por ejemplo *Menú*, *Catálogo* o *Productos/Servicios*.

## Pasos

1. En *Menú* › *Resumen*, toca *Importar Menú*.
2. Para cambiar productos que ya tienes, toca *Exportar Básico* o *Exportar Avanzado* y edita ese archivo. Para empezar de cero, toca *Descargar Plantilla*.
3. Sube tu archivo CSV. En *Asignar Columnas*, revisa cada campo y elige la columna de los que falten. Toca *Siguiente*.
4. Si marca errores, corrige esas filas en tu archivo, toca *Cambiar archivo* y súbelo otra vez.
5. Con «El CSV es válido y está listo para importar», toca *Importar Menú*.
6. Si cambia el precio de un modificador (un extra) que ya tienes, sale la lista con el de hoy y el de tu archivo. Todavía no se guardó nada: revísala y toca *Importar y cambiar … precios*, o *Cancelar*.

## Cómo funciona

- Cada producto se reconoce por su SKU: si ya existe, se actualiza; si no, se crea.
- Costo, descripción, etiquetas, alérgenos, marca y duración: si tu archivo no trae la columna, o la celda va vacía, se quedan como estaban.
- Para quitarle a un producto todas sus etiquetas o alérgenos, ábrelo en *Productos* y quítalos ahí.
- El precio de un modificador (un extra) es uno por grupo: si lo cambias en el archivo, cambia en todos los productos que usan ese grupo, también en los que no vienen en él.
- *Exportar Avanzado* también guarda qué modificadores se pueden repetir: el grupo termina en `:repeat` (Rellenos:required:true:2:3:repeat) y la opción con tope lleva `:x2` después de su precio (Papa:0.00:x2). Si tu archivo no lo dice, un grupo que ya tienes se queda como está y uno nuevo entra sin poder repetir.
- Los minutos que un extra suma a la cita van al final: `:15min` (Largo extra:50.00:15min), de 1 a 480. Son uno por grupo, como el precio: cambian en todos los productos que lo usan. Un extra que ya tiene minutos los conserva, salvo con *Reemplazar Todo*. ¿Copiaste tu menú y los extras llegaron sin minutos? Exporta otra vez en la sucursal de origen e importa ese archivo.
- Si tienes dos grupos con el mismo nombre, cada producto conserva el que ya usa.
- Las existencias no se importan. Cámbialas en *Inventario*.
- *Reemplazar Todo* apagado: los productos que no vengan en tu archivo se quedan. Encendido: se quitan esos productos y modificadores, y se borran tus menús con sus horarios. No se puede deshacer, y ahí no pregunta por los precios de los modificadores: quedan los de tu archivo.
- Un producto con variantes (tallas, colores) conserva sus modificadores: los que pongas en sus filas no se guardan. Cámbialos en *Productos*. Pero si otro producto de tu archivo usa ese mismo grupo, toman su precio.
- Con *Reemplazar Todo*, un grupo que también usa un producto con variantes conserva todos sus modificadores en todos los productos que lo llevan, aunque no vengan en tu archivo. Quítalos en *Grupos Modificadores*.

## Problemas frecuentes

- «No podemos leer el precio «12,000»» (o el costo): puede ser doce mil o doce. Escríbelo sin comas y con dos decimales como máximo: 12000 o 12.00.
- «Estas columnas de tu archivo no se van a importar: …»: no reconocimos su nombre, y entonces la eliges en el campo que le toca. O le falta su pareja: las opciones de talla o color piden *Familia*.
- «… cuesta $20.00 en «Hamburguesa» y $15.00 en «Papas»»: el mismo modificador del mismo grupo trae dos precios. Deja uno, o ponle otro nombre al grupo en uno de los productos, por ejemplo *Tamaño papas*.
- «La caja no podría vender los productos con este grupo: pide elegir 3 y … sólo se pueden elegir 1»: casi siempre es un archivo exportado antes de que guardara qué se puede repetir. Toca *Exportar Avanzado* otra vez en la sucursal de origen y sube ese archivo. Si lo corriges a mano, además de `:repeat` en el grupo escribe el tope de cada opción que lo tenga (`:x2`): sin él, se puede repetir sin tope.
- «… dice x2, pero … no se puede repetir»: agrega `:repeat` al final del grupo, o quita `:x2`.
- «… se puede repetir hasta 2 veces en «Hamburguesa» y hasta 3 veces en «Papas»», o «… se puede repetir en … y en … no»: es el mismo grupo en los dos. Escríbelo igual, o ponle otro nombre en uno.
- «… suma 15 minutos en «Manicure» y suma 30 minutos en «Pedicure»»: el mismo extra del mismo grupo trae minutos distintos. Escríbelo igual, o ponle otro nombre al grupo en uno.
- «Tienes 2 grupos de modificadores que se llaman «Tamaño» y no sabemos cuál lleva …»: ese producto todavía no usa ninguno de los dos. En *Grupos Modificadores*, ponle otro nombre a cada uno y usa en tu archivo el que le toca.
- «Tu archivo sólo trae una de las dos columnas de modificadores»: toca *Revisar Columnas* y asigna *Grupos de Modificadores* y *Modificadores*, o ninguna de las dos.
- «… sólo está en una de las dos columnas de modificadores», «está dos veces» o «no trae ningún modificador»: en cada fila, *Grupos de Modificadores* y *Modificadores* llevan los mismos grupos, una vez cada uno y con sus opciones.
- «Mientras revisabas, alguien cambió…»: la lista que viste ya no es la misma, porque otra persona movió un precio o ahora lo usan otros productos. No se guardó nada: revisa lo que dice ahora y vuelve a tocar el botón.
- «No se importó el menú de …»: saliste de la página mientras se importaba, y antes de guardar hay que revisar los precios de tus modificadores. No se guardó nada: importa el archivo otra vez.
- «El SKU «…» está repetido»: dos renglones traen el mismo; cada producto lleva el suyo.
- «Le faltan o le sobran columnas»: casi siempre es una coma dentro de un texto. Guárdalo otra vez como CSV desde Excel, que le pone comillas.
