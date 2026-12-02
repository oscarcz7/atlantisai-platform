# ADR-0008: Confirmar reservas con cargo de limpieza (configurable por edificio)

- Estado: Aceptada (provisional, pendiente de confirmación de la administración)
- Fecha: 2026-12-02

## Contexto
La regla C03 de `business-rules.md` exige pago previo para áreas con limpieza: la reserva nace en `PENDING_PAYMENT`, sin QR hasta aprobar el comprobante. Para la prueba piloto del canal de WhatsApp, el administrador pidió que la reserva quede confirmada con su QR de inmediato y que el cargo de limpieza quede como cuenta por pagar de la unidad, mientras se confirma el procedimiento con la administración.

Una excepción por canal (solo WhatsApp) viola el principio V de la constitución: una sola lógica para todos los canales.

## Decisión
- Nuevo parámetro del edificio `tenant_settings.confirm_with_cleaning_charge` (booleano, por defecto `false`), que sigue el principio II.
- Cuando está activo, una reserva con cargo de limpieza nace `CONFIRMED`, emite su credencial QR y registra el cargo de limpieza en el libro de la unidad (`ensureCleaningCharge`) en el momento de la confirmación.
- Cuando está inactivo, se mantiene C03 sin cambios: `PENDING_PAYMENT` y cargo al aprobar el comprobante.
- La regla vive en `packages/rules` (`initialStatus`) con pruebas de aceptación y rechazo. El servicio de reservas solo aplica la decisión.
- Para el edificio `noah` el parámetro queda activo como valor provisional. Afecta a todos los canales (panel y WhatsApp).

## Consecuencias
- El residente recibe el QR y el cargo queda visible en su estado de cuenta desde el primer momento.
- Si la administración no confirma la política, el edificio vuelve a `false` sin cambiar código.
- Riesgo: una reserva confirmada con cargo puede quedar sin pagar. Al cancelar, si no hay ningún pago registrado contra la reserva, el cargo de limpieza se revierte (`reverseUnpaidCleaningCharge`). Si hay pago, el cargo se mantiene (C03, no reembolsable).
- Hasta que se resuelva, la confirmación por WhatsApp muestra el monto y las cuentas del edificio al residente.

## Alternativas descartadas
- Excepción solo para WhatsApp: viola el principio V.
- Mantener `PENDING_PAYMENT` en todos los canales: es lo que dice el spec; se conserva como valor por defecto.
