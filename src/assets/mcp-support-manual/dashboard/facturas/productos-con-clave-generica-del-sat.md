---
title: Productos que salen con la clave genérica del SAT en el panel
description: Pon la clave del SAT a los productos que el aviso de Facturación dice que salen con «01010101 · No existe en el catálogo».
product: dashboard
category: facturas
task: productos-con-clave-generica-del-sat
requiredPermissions:
  - cfdi:view
  - menu:read
  - menu:update
featureCode: CFDI
gateKind: FEATURE
money: false
sourceRepo: avoqado-web-dashboard
sourceRef: d0a5b477285a60b0a7ff248486f82a340bce8fa4
browserTested: 2026-12-15
keywords:
  - 01010101
  - no existe en el catálogo
  - clave genérica
  - clave del sat
  - clave sat del producto
  - clave de producto sat
  - la factura dice no existe en el catálogo
  - aviso amarillo en facturas
  - productos de tu menú salen con la clave genérica
---

## Antes de empezar

El aviso sale en *Facturación* › *Facturas* sólo si el plan incluye facturación y algún producto activo del menú saldría con la clave genérica en la factura de un cliente. Para cambiar la clave hace falta permiso para ver y editar el menú.

## Pasos

1. En *Facturación* › *Facturas*, lee el aviso amarillo: dice cuántos productos salen con «01010101 · No existe en el catálogo» y en qué categorías.
2. Toca el nombre de una categoría en el aviso; se abre su ficha.
3. En *Datos fiscales (CFDI)*, en *Clave de producto SAT por defecto*, busca la clave de lo que vende esa categoría y elígela.
4. Toca *Guardar*. Sale «Categoría guardada»; al volver a *Facturas*, el aviso baja o se quita.
5. Si el aviso nombra productos que «la tienen escrita en su propia ficha», toca cada uno. Si no es variante, toca *Configurar Inventario*, cámbiala en *Datos fiscales (CFDI)* y toca *Guardar*.
6. Si la ficha dice que es una variante (una talla, un color), toca *Abrir* con el nombre de su familia, cámbiala en *Datos fiscales (CFDI)* y toca *Guardar cambios*.

## Problemas frecuentes

- La factura global siempre lleva «01010101»: es lo normal. El aviso es para la factura de un cliente.
- Las facturas ya emitidas no cambian: la clave nueva sale en las siguientes.
- Nada se pone solo. Si el aviso sugiere una clave (por ejemplo, «Servicios de cafetería»), es sólo una sugerencia según el giro: lo que se vende como mercancía lleva su propia clave.
- Si el aviso no trae ligas y dice «Pídele a quien administra el menú que la ponga.», a tu usuario le falta permiso para editar el menú.
- Si en la familia la clave sale en gris, recarga la página. Si sigue en gris, puede ser que el plan no incluya variantes o que a tu usuario le falte el permiso «Ver panel de inicio»; pídeselo a quien administra el panel.
- Si regresas a *Facturas* mientras todavía dice «Guardando...», el aviso puede enseñar unos segundos el número de antes; se corrige solo cuando termina de guardar.
- Si no ves el aviso, puede que no haya productos con la clave genérica, que el plan no incluya facturación o que no se haya podido revisar en ese momento: recarga la página para que vuelva a contar.
