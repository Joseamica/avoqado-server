---
title: Bloqueo de pantalla con PIN de un aparato en el panel
description: Prende desde el panel el bloqueo con PIN de un POS Android o Windows y elige tras cuántos minutos sin uso se tapa.
product: dashboard
category: aparatos
task: bloqueo-de-pantalla
requiredPermissions:
  - tpv-settings:update
sourceRepo: avoqado-web-dashboard
sourceRef: 65187d1d02098b6bc38f5fb397e85573d91df5d7
browserTested: 2026-12-01
keywords:
  - bloqueo de pantalla
  - bloquear la pantalla del POS
  - se bloquea la pantalla
  - pantalla bloqueada
  - pide PIN
  - apagar el bloqueo
  - quitar el bloqueo
  - cada cuánto se bloquea
  - seguridad del aparato
  - muy pronto
  - necesita actualizar la app
  - acceso denegado
---

## Antes de empezar

Es para el POS de Android y de Windows (no para la terminal de cobro ni el iPad). Viene apagado y está en todos los planes. Sólo administradores, propietarios y superadmin lo cambian; un gerente lo ve en sólo lectura. Quien no tiene permiso de dispositivos (por ejemplo, un cajero) ve «Acceso denegado» al abrir la ficha del aparato. También se cambia en el propio POS, en *Más* › *Ajustes* › *Este aparato* › *Bloqueo de pantalla*.

## Pasos

1. En el menú, entra a *Dispositivos* y abre el POS que quieres bloquear.
2. Abre la pestaña *Seguridad*.
3. En *Bloqueo de pantalla con PIN*, prende el interruptor. Sale «Bloqueo de pantalla prendido»; al apagarlo, «Bloqueo de pantalla apagado».
4. En *Se bloquea después de*, elige 1, 2, 5 o 10 minutos sin que nadie toque la pantalla.
5. En el aparato, quien lo usa escribe su PIN una vez para activarlo («Se activa cuando quien usa el aparato escribe su PIN una vez.»). Desde ahí, para entrar, cada quien usa su propio PIN.

## Problemas frecuentes

- Si junto al título dice «Muy pronto», ese aparato todavía no tiene el bloqueo y no se puede prender.
- Si sale «Este aparato necesita actualizar la app para bloquearse.», el POS tiene una versión anterior a la 2.25.67: actualízalo.
- Si sale «Sólo un administrador o propietario puede cambiarlo.», tu rol sólo puede verlo.
- Si al abrir el aparato sale «Acceso denegado», tu rol no tiene permiso para ver los dispositivos: pídeselo a un administrador.
- Si sale «No se guardó el bloqueo de pantalla», vuelve a intentarlo; si además dice «Este aparato cambió de sucursal: recarga la página.», recarga la página.
- Si sale «Revisando si se guardó», espera: el panel vuelve a leer cómo quedó.
- «Último cambio: …» dice cuándo, quién y desde dónde se cambió por última vez (desde el panel, desde el POS o desde el asistente de IA).
- Se tapa sólo la pantalla del POS, sea la chica o la grande: la del cliente y el kiosco nunca se tapan.
