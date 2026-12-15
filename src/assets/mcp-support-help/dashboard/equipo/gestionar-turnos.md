---
title: Gestionar los cortes de caja
description: Revisa los cortes de caja, la caja, lo que llegó después de cerrar y el efectivo que no entró a ninguna caja.
product: dashboard
category: equipo
featureCode: AVOQADO_SHIFTS
dashboardRoutes:
  - shifts
roles:
  - OWNER
  - ADMIN
  - MANAGER
lastVerified: 2026-12-09
sourceRepo: avoqado-web-dashboard
sourceRef: 152d895b45f752d57ebc0d25656cb698422e66aa
relatedArticles:
  - gestionar-miembros
  - elegir-caja-de-un-aparato
keywords:
  - turnos del equipo
  - detalle de un turno
  - faltan turnos
  - un turno quedó abierto
  - los montos del turno no coinciden
  - mi corte no cuadra
  - me llegó una venta después de cerrar
  - la tablet estaba sin internet
  - no veo lo que llegó tarde
  - me salió Cambió el turno de caja
  - qué es Efectivo sin corte
  - caja física
  - llegó después de cerrar
  - me llegó el aviso y ya no veo ese cobro
  - turnos de caja
  - cortes de caja
  - me salió Cambió la caja
---

## Antes de empezar

**Cortes de caja** está en **Ventas** si tu negocio usa la caja y tu puesto puede ver cortes de caja. Arriba están los cortes (las ventas de cada jornada) y abajo la **Caja**: el cajón que abren y cierran tu punto de venta y tu terminal, con su fondo, sus ventas en efectivo, sus entradas, sus retiros y el conteo al cerrar.

Un corte de caja, una vez firmado, **no cambia**. Si una tablet cobró en efectivo sin internet y ese cobro llega cuando la caja ya se cerró, se ve aparte, debajo del corte, en **Llegó después de cerrar**.

## Pasos

1. Abre **Ventas > Cortes de caja**. Cada corte dice si está **Abierto** o **Cerrado**, su **Apertura**, su **Cierre** y su total.
2. Abre un corte para ver su detalle: pagos, formas de pago, órdenes y productos.
3. Baja a **Caja**. **La caja de ahora** dice quién la abrió, en qué aparato, el fondo y cuánto debe haber.
4. En **Historial de cajas** está cada corte con **Fondo inicial**, **Ventas en efectivo**, **Esperado**, **Contado** y **Resultado** (**Cuadró**, **Faltante**, **Sobrante** o **Sin conteo**).
5. Debajo de un corte puede salir **Llegó después de cerrar**, y al final de la página está **Efectivo sin corte**.

## Lo que llegó después de cerrar

Cada renglón dice qué fue (**Venta en efectivo**, **Reembolso en efectivo**, **Entrada de efectivo** o **Retiro de efectivo**), la hora, el aparato y el importe. Si hay más, toca **Ver más**. Abajo salen **Total que llegó después** y la línea «Con lo que llegó después: sobrante …» (o faltante), que dice cómo quedaría la caja sumando eso. El **Resultado** firmado se queda igual.

En la tablet se ve lo mismo al abrir el corte en **Más > Caja > Historial**, en **Llegó después**, y también sale en el papel al tocar **Imprimir corte**.

## Efectivo sin corte

Son los cobros y reembolsos en efectivo de un día que no entraron a ninguna caja; por ejemplo, de un punto de venta que tiene la caja **Ninguna**. Elige el **Día** (de 4:00 a. m. a 4:00 a. m., en la hora de tu negocio) y verás cuántos hubo, su total y, por renglón, la hora, la venta, el importe, el aparato y quién cobró. Para verla necesitas también el permiso de ver pagos. En la tablet, ese efectivo sale en la fila **Sin caja** del **Cierre del día**.

## Avisos en la campana

- «Llegó un movimiento después de firmar el corte»: les llega al dueño, al administrador y a quien cerró esa caja. **Ver el corte** abre esta página con ese corte arriba, en **Corte del aviso**.
- «Un cobro en efectivo no quedó en ningún corte»: les llega al dueño y al administrador, uno por cobro, si la sucursal ya usa caja. Dice «… no entró a ninguna caja. Revísalo en «Efectivo sin corte», en Cortes de caja. Si después se abre la caja ese mismo día, puede sumarse sola a esa apertura y ya no salir en esa lista.»; esa lista está al final de **Caja**, y **Ver el efectivo sin corte** te lleva directo al día del cobro.

## Problemas frecuentes

**Mi corte no cuadra.** Revisa si debajo salió **Llegó después de cerrar**: un cobro hecho sin internet pudo llegar tarde. La línea «Con lo que llegó después» dice cómo quedaría la caja con ese dinero.

**No veo lo que llegó tarde en la tablet.** La tablet sólo lo trae en sus cortes más recientes (unos 20). En un corte firmado más viejo dice «Si a este corte le llegó algo después, se ve en el panel: Cortes de caja › Caja.» (en versiones anteriores de la app, «… Turnos › Caja física.»): se ve aquí, pasando de página en **Historial de cajas**.

**Me llegó el aviso de efectivo sin corte y ya no veo ese cobro en la lista.** Si en **Día** está el día del cobro, es que después se abrió la caja ese mismo día y el cobro se sumó solo a esa apertura: ya cuenta en esa caja, no se perdió. Al abrirla en la tablet, la hoja **Abrir caja** lo dice: «Hoy ya se cobraron $… en efectivo en esta caja antes de abrir… Se suman solos».

**A la cajera le salió «Cambió la caja. Revisa la preparación.»** (en versiones anteriores de la app, «Cambió el turno de caja…») No se cobró nada: alguien cerró la caja mientras ella preparaba el pago de una mesa. Al volver a cobrar, se registra una sola vez, en la caja nueva.

**Los cortes de antes de la actualización.** Si un corte se firmó antes de que existiera **Llegó después de cerrar** y en la primera semana tras la actualización llega tarde un cobro de ese corte, el desglose por forma de pago que muestra la tablet puede cambiar. Su **Esperado**, **Contado** y **Resultado** no cambian.

**Al abrir un aviso sale «Acceso denegado».** Tu puesto no puede ver cortes de caja. Si no ves **Efectivo sin corte**, tu puesto no puede ver pagos. Pídeselo al dueño o al administrador en **Configuración > Roles y permisos**.

**La sección no aparece en el menú.** **Cortes de caja** sólo sale si tu negocio usa la caja.

## Cuándo pedir ayuda

Pide soporte si un corte cambió después de firmarse, si un cobro en efectivo no aparece ni en su corte, ni en **Llegó después de cerrar**, ni en **Efectivo sin corte**, o si un aviso de la campana no abre el corte. Incluye la sucursal, la fecha, el aparato y una captura.
