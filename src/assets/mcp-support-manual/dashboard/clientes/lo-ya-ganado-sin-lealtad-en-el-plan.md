---
title: Puntos y premios ya ganados cuando el plan ya no incluye la lealtad, en el panel
description:
  Si el negocio baja de plan, sus clientes todavía usan los puntos y premios que ya ganaron; el dueño los apaga o los prende en el panel.
product: dashboard
category: clientes
task: lo-ya-ganado-sin-lealtad-en-el-plan
requiredPermissions:
  - loyalty:read
sourceRepo: avoqado-web-dashboard
sourceRef: 052fdfda028bb8f3106ecda011250379669ca6d9
keywords:
  - bajé de plan y mis clientes tienen puntos
  - se pierden los puntos si cambio de plan
  - qué pasa con los puntos de mis clientes
  - usar premio de sellos sin lealtad en el plan
  - usar puntos con el plan gratis
  - lo que tus clientes ya ganaron
  - ya no quiero aceptar puntos
  - ya no quiero aceptar premios de sellos
  - apagar los puntos
---

## Antes de empezar

Si el plan del negocio ya no incluye el programa de lealtad, nadie gana puntos ni sellos nuevos. Lo que un cliente ya ganó lo puede usar en
la caja (_Usar puntos_, _Recompensas_ y el premio de sellos) y en la tienda en línea, igual que antes, hasta que se le acabe o hasta que el
dueño lo apague. Mientras tanto, sus puntos no vencen.

Para ver esta parte necesitas permiso para ver la lealtad; para apagarla o prenderla, permiso para editarla.

## Pasos

1. En el panel, abre _Clientes_ › _Programa de Lealtad_. Arriba, _Lo que tus clientes ya ganaron_ dice cuántos clientes tienen puntos y
   cuántos premios faltan por usar.
2. Para dejar de aceptar los puntos, apaga _Usar puntos_. Para dejar de aceptar los premios, apaga _Usar premios de la tarjeta de sellos_.
3. Sale «Listo: ya no se aceptan». Para volver a aceptarlos, prende el mismo interruptor: sale «Listo: tus clientes ya los pueden usar».

## Problemas frecuentes

- Apagar no borra nada: los puntos y los premios se guardan, y vuelven a servir al prenderlo.
- Un premio que la caja ya había puesto en una venta se respeta en esa venta, aunque lo apagues en ese momento.
- Apagar los premios aquí no cambia tu tarjeta de sellos: si vuelves a contratar un plan con lealtad, queda como la tenías.
- Sale «No pudimos leer lo que tus clientes ya ganaron.»: falló la conexión; toca _Reintentar_.
- _Lo que tus clientes ya ganaron_ no sale: el plan sí incluye la lealtad (se configura ahí mismo) o ningún cliente tiene puntos ni premios
  por usar.
- Sale «Tu plan ya incluye la lealtad. Tus ajustes se abren solos en un momento.»: el plan se acaba de reactivar y el panel se está poniendo
  al día. Espera; no hace falta recargar la página.
- En la caja sale «El programa de lealtad está apagado en esta sucursal. Se prende desde el panel web.»: el dueño apagó _Usar puntos_.
- En la caja sale «No se pueden leer los puntos: el plan del negocio o tus permisos no incluyen la lealtad.»: ese cliente nunca ganó nada en
  el negocio, o tu usuario no tiene permiso para ver puntos.
- Ajustar puntos o sellos a mano, y cambiar cuánto valen, sigue pidiendo un plan con lealtad.
