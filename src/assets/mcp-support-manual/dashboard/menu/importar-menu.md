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
sourceRef: bb8f5fd8e0e257c3819ecaf2e046a997031d1824
browserTested: 2026-12-29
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
---

## Antes de empezar

Necesitas permiso para importar el menú. El archivo va en CSV: si lo tienes en Excel, guárdalo como «CSV UTF-8».

El nombre de esta sección cambia según tu giro, por ejemplo *Menú* o *Catálogo*.

## Pasos

1. En *Menú* › *Resumen*, toca *Importar Menú*.
2. Para cambiar productos que ya tienes, toca *Exportar Básico* o *Exportar Avanzado* y edita ese archivo. Para empezar de cero, toca *Descargar Plantilla*.
3. Sube tu archivo CSV. En *Asignar Columnas*, revisa cada campo y elige la columna de los que falten. Toca *Siguiente*.
4. Si marca errores, corrige esas filas en tu archivo, toca *Cambiar archivo* y súbelo otra vez.
5. Con «El CSV es válido y está listo para importar», toca *Importar Menú*.

## Cómo funciona

- Cada producto se reconoce por su SKU: si ya existe, se actualiza; si no, se crea.
- Costo, descripción, etiquetas, alérgenos, marca y duración: si tu archivo no trae la columna, o la celda va vacía, se quedan como estaban.
- Para quitarle a un producto todas sus etiquetas o alérgenos, ábrelo en *Productos* y quítalos ahí.
- Las existencias no se importan. Cámbialas en *Inventario*.
- *Reemplazar Todo* apagado: los productos que no vengan en tu archivo se quedan. Encendido: se quitan esos productos y modificadores (los modificadores de un producto con variantes se quedan), y se borran tus menús con sus horarios. No se puede deshacer.

## Problemas frecuentes

- «No podemos leer el precio «12,000»» (o el costo): puede ser doce mil o doce. Escríbelo sin comas y con dos decimales como máximo: 12000 o 12.00.
- «Estas columnas de tu archivo no se van a importar: …»: no reconocimos su nombre, y entonces la eliges en el campo que le toca. O le falta su pareja: las opciones de talla o color piden *Familia*, y *Modificadores* va junto con *Grupos de Modificadores*.
- «El SKU «…» está repetido»: dos renglones traen el mismo; cada producto lleva el suyo.
- «Le faltan o le sobran columnas»: casi siempre es una coma dentro de un texto. Guárdalo otra vez como CSV desde Excel, que le pone comillas.
