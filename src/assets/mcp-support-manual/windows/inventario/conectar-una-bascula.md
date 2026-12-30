---
title: Conectar una báscula para vender por kilo o contar en el POS Windows
description: Qué básculas se conectan al POS Windows, cómo se configuran en el panel y cómo usarlas para vender por kilo o contar existencias.
product: windows
category: inventario
task: conectar-una-bascula
requiredPermissions:
  - scale:use
  - scale:configure
  - area-tickets:configure
featureCode: SCALE_INTEGRATION
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: 03ba45a3463274a471a2ac0b4e0110635053d3d9
keywords:
  - conectar una bascula
  - puedo conectar una bascula
  - que bascula es compatible
  - vender por kilo
  - pesar productos
  - bascula torrey
  - bascula rhino
  - bascula justa
  - la bascula no conecta
  - bascula no disponible
  - no lee el peso
  - etiquetas de bascula
  - vender por peso
  - contar existencias con bascula
---

## Antes de empezar

Sí, con el plan que incluye *Báscula conectada*. Modelos: Rhino BAR-8RS, Justa LP7516 y Torrey PCR, a un puerto COM o por USB a esta computadora, con adaptador USB-serie. Otra marca no se conecta, pero puedes escribir el peso a mano o leer sus etiquetas, si traen el peso.

## Pasos

1. El dueño o administrador entra en el panel a *Configuración* › *Vales por área* › pestaña *Básculas* y prende *Activar integración de básculas*.
2. En *Nuevo perfil* escribe un nombre y elige el modelo. Elige *Cremería* si es para vender o *CEDIS* si es para contar existencias, y toca *Crear*.
3. En la pestaña *Dispositivos*, busca este aparato y cambia *Sin báscula* por ese perfil. Cada aparato usa uno.
4. Conecta la báscula y enciéndela.
5. Para vender, toca en *Cobrar* un producto que se vende por peso, pon el producto en la báscula, espera «Lectura estable» y toca *Agregar*.
6. Para contar, si tu puesto tiene «Inventario», en *Inventario* › *Conteos* abre el conteo, toca *Conectar* en *Báscula* y luego *Usar este peso*.

## Problemas frecuentes

- La báscula no aparece al vender: el producto no tiene prendido *Se vende por peso* en el panel, o falta el paso 3.
- «Báscula no disponible»: lee el motivo que sale debajo, revisa el cable y toca *Reintentar*. Mientras, toca *Capturar manualmente* y escribe los kilos.
- «Este perfil no está habilitado para …»: el perfil es *Cremería* y lo usas para contar, o al revés. Crea otro.
- «No se detectó una báscula serial (USB o COM). Revisa cable y adaptador.»: desconecta y vuelve a conectar.
- «Hay varios puertos COM y la PC no sabe cuál es la báscula. …»: quita los adaptadores USB que no sean de la báscula.
- «La báscula reporta peso negativo. Revisa tara y cero.»: ponla en cero sin nada encima.
- «Conectar una báscula es parte del plan …»: tu plan no la incluye. El conteo a mano sigue disponible.

## Si tu báscula imprime etiquetas

No hace falta conectarla, si tu plan incluye leer etiquetas. En esa misma pestaña prende *Leer peso desde la etiqueta*, escribe el *Prefijo* y toca *Guardar etiquetas*.

La etiqueta debe ser EAN-13: 2 números de prefijo, 5 de PLU, 5 de peso en gramos y el verificador. El PLU debe ser igual al SKU de un producto que se vende por peso. Si sólo trae un folio, sin el peso, no sirve.
