---
title: Descargar para tu contador lo que falta facturar del mes, en el panel
description: Baja un Excel del mes con lo que nadie facturó, por forma de pago y con su IVA, para que tu contador haga la factura global.
product: dashboard
category: facturas
task: descargar-las-ventas-del-mes-para-el-contador
requiredPermissions:
  - cfdi:configure
  - cfdi:view
featureCode: CFDI
gateKind: FEATURE
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: 5fd3f9d8f3ac29034d2d3a9abdd03f04fb7533a7
browserTested: 2026-12-31
keywords:
  - archivo para mi contador
  - ventas del mes por forma de pago con iva
  - lo que falta facturar del mes
  - ventas que el cliente no facturó
  - mi contador me pide las ventas en efectivo y con tarjeta
  - cuánto IVA cobré en el mes para la global
  - excel para la factura global
  - reporte mensual para el contador
---

## Antes de empezar

Necesitas poder configurar la facturación en tu puesto (dueño o administrador) y tener tu RFC dado de alta.

## Pasos

1. Abre *Facturación* › *Configuración* y baja hasta *Factura global*.
2. En la tarjeta de tu RFC, toca *Descargar para mi contador*.
3. Elige el *Mes* y toca *Descargar Excel*. Con muchas ventas verás cuántas lleva; no cierres la ventana.
4. Mándale el archivo a tu contador. *Resumen* trae cada forma de pago con lo cobrado, lo ya facturado y lo que falta facturar con su IVA.
5. *Ventas* trae cada venta con su ticket, y *Productos*, lo vendido con su tasa.
6. Si sale la hoja *Por revisar*, que tu contador la vea antes: esas ventas no van sumadas en *Falta facturar*.

## Problemas frecuentes

- Descárgalo cuando el mes ya terminó y el mismo día que tu contador haga la global: una venta se puede facturar después.
- *Por revisar* trae, con su razón: devoluciones de una parte, facturas en cancelación y ventas que no se sabe de cuál de tus RFC son.
- Si dice que la factura global de Avoqado está encendida, sale sola. Si la hace tu contador, apágala antes: quita *Incluir en global* en cada cuenta de *Comercios* y, al editar tu RFC, los dos interruptores que empiezan con *Incluir en la factura global*. Luego descarga el archivo otra vez: si no, se declara dos veces.
- *Ya facturado* es lo que se cobró de esas ventas. Si hubo una devolución, su factura puede ser por menos: mira la columna *Devuelto* en *Ventas*.
- Los importes llevan IVA y no llevan propina. La venta pagada de dos formas cuenta completa en la forma con más dinero; *Se pagó con* dice cuánto fue de cada una.
- Cada venta va en el mes de su último cobro. Las cuentas que todavía deben no aparecen.
- El archivo es de una sola sucursal y un solo RFC. Si tienes varias, descárgalo en cada una.
- Van aparte, abajo en *Resumen*: lo devuelto completo, las tarjetas de regalo vendidas y los paquetes y depósitos cobrados en línea.
- Este botón no timbra nada: sólo descarga el Excel.
