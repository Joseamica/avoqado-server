---
title: Ver quién llegó a una clase y descargar su lista en el panel
description: Al abrir una clase en el calendario del panel, cada persona dice si llegó, a qué hora y con qué entró, y la lista se baja en Excel.
product: dashboard
category: reservaciones
task: lista-de-una-clase
requiredPermissions:
  - reservations:read
featureCode: RESERVATIONS
gateKind: FEATURE
sourceRepo: avoqado-web-dashboard
sourceRef: 581ac9e7400c23894458b4a4e4680985ecaaf443
keywords:
  - quién llegó a la clase
  - quién vino hoy a yoga
  - con qué paquete entró
  - lista de asistentes
  - descargar la lista de la clase
  - imprimir la lista de la clase
  - quién no ha pagado la clase
  - dice sin pago registrado
  - ya le desconté la clase y dice sin pago
  - cubre 1 de 2 lugares
  - la alumna completada ya no sale en la clase
  - dice llegó pero no sale la hora
---

## Antes de empezar

Necesitas permiso para ver las reservaciones, que vienen en el plan Pro.

## Pasos

1. En *Reservaciones* › *Calendario*, toca la clase. Baja hasta *Asistentes*.
2. Cada persona dice cómo va: *Llegó* (con la hora, si se marcó en el momento), *Confirmada*, *Pendiente* o *Completada*. Quien faltó sale abajo, en *No se presentó*.
3. Bajo su nombre dice con qué entró: su paquete, su pase, *Clase pagada*, *Con abono, falta el resto*, lo que pagó en línea, *Cortesía o descuento: $0*, *Clase gratis*, *Pago devuelto* o *Sin pago registrado*.
4. Con *Descargar lista* bajas a todas en Excel, también a las que faltaron. Desde ahí la puedes imprimir.

## Problemas frecuentes

- Para abrir la reservación de alguien, toca su nombre: se abre en otra pestaña.
- Si la clase tiene mapa, junto a cada persona sale su lugar (*Lugar 9*) y, con permiso para editar reservaciones, *Cambiar lugar*.
- *Sin pago registrado* no quiere decir que deba: su reserva no tiene un paquete ni un cobro ligado. Si le descontaste la clase a mano desde su paquete, aquí no se ve; revísalo en su paquete.
- *cubre 1 de 2 lugares*: apartó para dos y su paquete sólo pagó uno. Antes de cobrar el otro, revisa en su reservación si ya se pagó.
- *Pago devuelto*: se le regresó lo que había pagado de esa clase.
- *Cortesía o descuento: $0*: en su cuenta la clase quedó en $0 por una cortesía, un descuento, un premio o puntos. A esa persona no se le cobró la clase, aunque haya pagado otra cosa.
- *Llegó* sin hora: se marcó después, con *Sí llegó* o con la clase ya terminada, y no sabemos a qué hora llegó de verdad.
- Quien canceló no sale en la lista.
- Para sumar varias clases (cuántas llegaron y cuántas no), está el reporte *Asistencia a clases*, en *Reportes*.
