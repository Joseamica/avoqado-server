---
title: Configurar comisiones
description: Crea reglas de comisión, ponlas por meta, revisa cuánto le toca a cada quien y registra que ya les pagaste.
product: dashboard
category: equipo
featureCode: AVOQADO_COMMISSIONS
dashboardRoutes:
  - commissions
  - servicio-pago
roles:
  - OWNER
  - ADMIN
  - MANAGER
lastVerified: 2026-12-30
sourceRepo: avoqado-web-dashboard
relatedArticles:
  - gestionar-miembros
  - gestionar-turnos
keywords:
  - comisiones
  - reglas de comisión
  - comisión del equipo
  - cómo pago las comisiones
  - pagar comisiones
  - cuánto le debo a cada quien
  - comisión por meta
  - meta de ventas
  - la comisión no aparece
  - la comisión no cuadra
  - no puedo crear comisiones
---

## Antes de empezar

En **RH > Comisiones** pones cuánto gana tu equipo por vender y Avoqado lo calcula en cada venta cobrada. **Avoqado sólo calcula y anota: no mueve dinero.** El pago lo haces tú, en efectivo o por transferencia.

Viene en el plan **Premium**. El dueño y el administrador crean reglas y metas; el gerente sólo las ve.

## Pasos

1. Abre **RH > Comisiones > Configuración** y toca **Nueva Configuración**.
2. En **Tasa de Comisión** escribe el porcentaje y elige quién la recibe. Toca **Guardar**.
3. En **Nombre y Vigencia** ponle un nombre y toca **Guardar**. Lo demás es opcional: así cuenta para todo el equipo y todo lo que vendas, sin IVA ni propina.
4. Toca **Crear Configuración**. Cuenta para lo que se cobre desde ese momento.
5. Para ver cuánto le toca a cada quien, abre **Resumen** y baja a **Resumen de Comisiones**.

## Comisión por meta

La meta sola sólo mide el avance. Para que pague más, únela a una regla de porcentaje:

1. En **Metas**, toca **Nueva Meta**. En **Asignar a** elige a la persona; luego, **Por monto**, cuánto debe vender y, en **Período**, **Mensual** (viene en Diario). Toca **Crear**.
2. En **Configuración**, en tu regla, toca **Ver Detalles > Editar Configuración** y prende **Meta como escalón**.
3. Escribe la **Tasa base** y la **Tasa al superar**. Toca **Guardar**.

Gana la tasa base hasta llegar a su meta del mes; la otra cuenta para lo que venda después. Una meta de toda la sucursal también sirve, pero cada persona tiene que alcanzarla con sus propias ventas. Las metas por día, por semana o por piezas sólo miden el avance: no suben la tasa.

## Cómo pago las comisiones

Puedes pagar lo que dice **Resumen** y llevar tu control aparte, o usar los recibos de **RH > Pago al personal**, incluido en Premium:

1. La primera vez, el dueño abre **Periodos**, elige **Cada cuánto pagas** y toca **Activar pago al personal**. La pantalla dice desde qué día cuenta; lo anterior no entra.
2. Cuando el periodo termine, toca **Cerrar periodo**: los números ya no cambian.
3. Paga por fuera y toca **Marcar pagado** en cada persona. Sólo queda anotado: no se envía dinero.

En **Desglose** está el recibo de cada quien, en PDF o Excel.

## Problemas frecuentes

- **No sale lo de hoy en la tabla:** se actualiza cada madrugada. Arriba, **Calculado** va al momento.
- **La comisión no cuadra:** revisa la fecha, quién quedó en la venta y si la regla cuenta IVA o propina.
- **Tengo dos reglas y sólo paga una:** si las dos son de todas las categorías, paga la de mayor **Prioridad**.
- **No me deja cambiar la tasa ni prender la meta:** la regla ya calculó comisiones. Usa **Duplicar con cambios**, ahí mismo, y edita la nueva.
- **No puedo crear, cerrar o marcar pagado:** crear reglas es del dueño y del administrador; cerrar y marcar, del dueño, salvo que dé ese permiso.

## Cuándo pedir ayuda

Escríbenos si sigue sin cuadrar, con la regla, la persona, el periodo y una venta de ejemplo.
