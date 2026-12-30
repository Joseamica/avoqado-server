---
title: Ver quién llegó a una clase y con qué entró en el POS Windows
description: Al abrir una clase en el Calendario del POS Windows, cada persona dice si llegó, a qué hora y con qué entró a la clase.
product: windows
category: reservas
task: ver-quien-llego-a-una-clase
requiredPermissions:
  - reservations:read
featureCode: RESERVATIONS
gateKind: FEATURE
versionMin: 2.25.87
sourceRepo: avoqado-android
sourceRef: 681064f48606b08bc51babb9c9300710dea47f13
keywords:
  - quién llegó a la clase
  - quién vino a la clase
  - a qué hora llegó
  - con qué paquete entró
  - lista de asistentes
  - quién no ha pagado la clase
  - dice sin pago registrado
  - ya le desconté la clase y dice sin pago
  - cubre 1 de 2 lugares
  - dice llegó pero no sale la hora
  - esta lista es de las
  - la clase terminada decía 0
---

## Antes de empezar

_Calendario_ sólo sale si el plan incluye las reservas y están activadas: en _Más_, _Reservaciones_, toca _Activar reservas_. Desde la versión 2.25.88 basta activarlas una vez para todas las cajas de la sucursal; antes, en cada una.

## Pasos

1. En _Calendario_, toca la clase y abre la pestaña _Asistentes_.
2. A la derecha, cada persona dice cómo va: _Llegó_, _Confirmada_, _Pendiente_ o _Completada_. Debajo sale la hora en que llegó, si se marcó
   en el momento.
3. Bajo su nombre dice con qué entró: su paquete, _Wellhub_ o _TotalPass_, _Clase pagada_, _Con abono, falta el resto_, lo que pagó en
   línea, _Cortesía o descuento: $0_, _Clase gratis_, _Pago devuelto_ o _Sin pago registrado_.
4. Quien faltó sale abajo, en _No se presentó_. Si sí vino, toca _Sí llegó_ y confirma (hace falta el permiso de editar reservaciones).

## Problemas frecuentes

- _Sin pago registrado_ no quiere decir que deba: su reserva no tiene un paquete ni un cobro ligado. Si le descontaste la clase a mano desde
  su paquete, aquí no se ve; revísalo en su paquete.
- _cubre 1 de 2 lugares_: apartó para dos y su paquete sólo pagó uno. Antes de cobrar el otro, revisa en su reservación si ya se pagó.
- _Llegó_ sin hora: se marcó después, y no sabemos a qué hora llegó de verdad.
- A quien ya está _Completada_ no se le puede quitar de la lista.
- Quien canceló no sale en la lista.
- Desde aquí no se descarga ni se imprime la lista. Eso se hace en el panel, con _Descargar lista_.
- En una versión anterior a la 2.25.87, la lista sólo trae el nombre y el contacto, y una clase terminada puede decir 0 asistentes.
  Actualiza la app.

## Sin internet

- La lista se queda en pantalla y dice de qué hora es: «Sin conexión. Esta lista es de las…». Alguien pudo llegar después. Al volver el
  internet se pone al día sola.
- Si dice «No se pudo actualizar», hay internet pero no llegó la respuesta: cierra la clase y ábrela otra vez.
- Si la abres sin internet, no carga: hay que esperar a que vuelva.
