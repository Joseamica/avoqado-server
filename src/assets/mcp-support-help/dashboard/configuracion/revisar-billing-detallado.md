---
title: Revisar billing detallado
description: Consulta tus facturas y los métodos de pago del local.
product: dashboard
category: configuracion
featureCode: AVOQADO_SETTINGS
dashboardRoutes:
  - settings/billing/history
  - settings/billing/payment-methods
roles:
  - OWNER
  - ADMIN
lastVerified: 2026-12-12
sourceRepo: avoqado-web-dashboard
relatedArticles:
  - comprar-addons-suscripciones
  - asignar-permisos-roles
keywords:
  - facturas de avoqado
  - descargar factura de avoqado
  - métodos de pago del plan
  - pago fallido
  - cargo duplicado
  - reintentar un pago
  - no puedo agregar tarjeta
  - agregar método de pago apagado
---

## Antes de empezar

Billing detallado está pensado para revisar cargos, facturas y métodos de pago desde el contexto de una sucursal. Antes de hacer cambios, confirma si estás revisando la suscripción del local, un add-on o una compra puntual.

Este módulo suele requerir rol OWNER o ADMIN y permisos de billing. Si el equipo financiero no usa Dashboard, define quién descargará facturas, quién actualizará métodos de pago y quién aprobará compras adicionales. Poner o cambiar la tarjeta del plan desde **Plan** (*Poner mi tarjeta*, *Actualizar método de pago*) o desde el aviso de prueba (*Gestionar Facturación*) pide **Gestionar Suscripciones** y **Gestionar Métodos de Pago**: sin uno de los dos el botón sale apagado con «Para poner o cambiar la tarjeta del plan necesitas los permisos «Gestionar Suscripciones» y «Gestionar Métodos de Pago». Pídeselos al dueño o a tu administrador.»

## Pasos

1. Abre **Configuración > Plan y facturación** y entra a la pestaña **Facturas**.
2. Usa la búsqueda por concepto y los filtros de estado y fecha para encontrar el cargo que buscas.
3. Descarga la factura, o reintenta un pago fallido, sólo cuando confirmes que el cargo corresponde al local correcto.
4. Entra a la pestaña **Métodos de pago** para revisar las tarjetas guardadas.
5. Si hay pagos fallidos o cambios administrativos, agrega la tarjeta nueva y márcala como predeterminada. Agregar, marcar como predeterminada o eliminar una tarjeta pide el permiso **Gestionar Métodos de Pago**.
6. Regresa a **Facturas** y reintenta el pago pendiente con el método nuevo.

## Problemas frecuentes

Si no ves billing, tu usuario no tiene permisos suficientes o el local no tiene billing habilitado. Si en **Métodos de pago** ves tus tarjetas pero **Agregar Método de Pago** sale apagado, con el aviso «Para agregar o cambiar tarjetas, pide a tu administrador el permiso «Gestionar Métodos de Pago»», tu puesto puede ver las tarjetas pero no cambiarlas: el dueño o un administrador te lo da en **Configuración > Roles y permisos**. Si un cargo aparece duplicado, compara fecha, concepto y estado antes de escalar. Si un pago falla, revisa el método predeterminado y la disponibilidad del banco.

## Buenas prácticas de control

Mantén billing limitado a pocos administradores. Los cambios de método de pago afectan la continuidad del plan, los add-ons y las suscripciones. Para conciliación, guarda periodo, concepto, moneda y estado de cada cargo revisado.

Antes de borrar una tarjeta, confirma que no es la predeterminada y que ya hay otra activa: sin un método válido, el siguiente cobro del plan puede fallar.

## Cuándo pedir ayuda

Contacta soporte si una factura no descarga, si el método de pago no se puede actualizar o si un cargo exitoso no activa el servicio. Incluye venue, concepto, fecha, monto, moneda y captura del estado en billing.
