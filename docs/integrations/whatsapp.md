# Integración con WhatsApp Cloud API

## Modelo

- Un número por edificio, todos bajo el mismo portafolio empresarial de Meta.
- El edificio se identifica por `metadata.phone_number_id` del webhook (columna `tenants.whatsapp_phone_number_id`); la persona, por `wa_id` (E.164 sin «+»).
- Desarrollo con el número de prueba de Meta (hasta 5 destinatarios registrados). Producción con el número real tras registrarlo.

## Estado de implementación

| Pieza | Estado |
| --- | --- |
| Webhook `GET`/`POST /webhooks/whatsapp` (verificación, firma, respuesta 200) | Implementado (`apps/api/src/modules/messaging/`) |
| Tabla `wa_messages` con RLS forzado, idempotente por `wa_message_id` | Implementado (migración `20261201000000_whatsapp_inbound`) |
| Columna `tenants.whatsapp_phone_number_id` (único) | Implementado |
| Cola `wa-inbound` (encolado de cada mensaje nuevo) | Implementado |
| Worker `wa-inbound` (`InboundReplyService`): lee el mensaje, responde, guarda la salida como `OUTBOUND` y marca `processed_at`. Idempotente | Implementado; probado con dependencias simuladas |
| Envío de texto libre (`WhatsAppClient`, Graph API `v27.0`) | Implementado; no probado de punta a punta (ver nota) |
| Agente de conversación (`ConversationAgent`) | **Marcador**: `PlaceholderConversationAgent` responde que el asistente aún no está activo. Falta el agente con Claude (requiere `ANTHROPIC_API_KEY`) |
| Identificación de persona por `wa_id` y conversaciones | Pendiente |
| Orquestador y herramientas del agente (`ai/`) | Pendiente |
| `wa-outbound` (límite de velocidad, reintentos, plantillas) | Pendiente |
| Estados de entrega (`statuses`) | Ignorados por ahora |

Nota de prueba: el webhook y la respuesta están probados con eventos firmados simulados. En Meta, la entrega de mensajes reales de residentes al webhook todavía no se confirmó: la app homeAI está en modo desarrollo y el portafolio SimiosCode no está verificado. Hasta resolverlo, el ciclo completo (mensaje del residente → respuesta) no se puede probar con el número de prueba.

## Webhook

1. `GET /webhooks/whatsapp`: Meta envía `hub.mode`, `hub.verify_token` y `hub.challenge`. Si el token coincide con `WA_VERIFY_TOKEN`, responde el `hub.challenge`; si no, 403. Sin `WA_VERIFY_TOKEN` configurado responde 503.
2. `POST /webhooks/whatsapp`: se valida `X-Hub-Signature-256` (HMAC-SHA256 del cuerpo crudo con `WA_APP_SECRET`, comparación en tiempo constante). Firma inválida o ausente: 401. Sin `WA_APP_SECRET`: 503 (falla cerrada).
3. Con la firma válida, cada mensaje de usuario se resuelve a un edificio por `metadata.phone_number_id`. Un número desconocido se descarta y se cuenta en el log, sin guardar nada.
4. Se guarda en `wa_messages` con `INSERT ... ON CONFLICT DO NOTHING`. Solo los mensajes realmente nuevos se encolan en `wa-inbound`, así que una entrega repetida de Meta no produce respuestas duplicadas.
5. Responde 200 `{ "ok": true }`. Los logs registran conteos e identificadores de evento, nunca el texto del mensaje ni el número del residente.

Variables: `WA_VERIFY_TOKEN`, `WA_APP_SECRET`, `WA_ACCESS_TOKEN`, `WA_PHONE_NUMBER_ID` (por edificio, en la base de datos), `WA_WABA_ID`.

Pendiente para el webhook en producción: la rotación del token de acceso y la retención de 90 días de `wa_messages` (job programado de borrado de `body_text`).

## Límites y costos (verificados 2026-12-01)

- Meta cobra por mensaje entregado desde el 1 de julio de 2025. Desde el 1 de octubre de 2026, las respuestas de servicio son gratis solo hasta 1.000 por número al mes, y las plantillas de utilidad se cobran también dentro de la ventana de 24 h ([precios](https://developers.facebook.com/docs/whatsapp/pricing)).
- Un portafolio nuevo empieza en 250 contactos únicos por día fuera de la ventana de atención; verificado el negocio, sube a 2.000 ([límites](https://developers.facebook.com/docs/whatsapp/messaging-limits)). Sin verificar, Meta niega aumentos ([buenas prácticas](https://developers.secure.facebook.com/docs/whatsapp/best-practices)).
- Las respuestas dentro de la ventana de 24 h no cuentan para ese límite.
- Tasa de Ecuador (Resto de Latinoamérica), octubre 2026: aproximadamente USD 0,013 por plantilla de utilidad y USD 0,085 por marketing, según terceros; confirmar en el rate card oficial de Meta antes de presupuestar.

## Envío

- Dentro de las 24 h desde el último mensaje del usuario: mensajes libres (texto, imagen, documento, interactivos).
- Fuera de esa ventana: solo plantillas aprobadas. El servicio `MessagingService.send()` decide automáticamente y falla si se intenta un mensaje libre fuera de ventana.
- Interactivos: `list` para el menú principal (máx. 10 opciones), `button` para confirmar o cancelar (máx. 3 botones), WhatsApp Flows o enlace firmado para formularios.
- Cola `wa-outbound` con límite de velocidad y reintentos con backoff ante errores 5xx o de límite.

## Plantillas (categoría utilidad)

| Nombre | Uso |
| --- | --- |
| `account_statement_monthly` | Estado de cuenta y cuentas bancarias |
| `payment_receipt_issued` | Comprobante de recaudación aprobado |
| `reservation_reminder` | Recordatorio antes de la reserva |
| `reservation_confirmed` | Confirmación fuera de la ventana de 24 h |
| `guest_pass` | Pase QR para un invitado o visita |
| `incident_urgent_alert` | Alerta a guardianía y administración |
| `ticket_resolved` | Aviso de cierre a suscriptores |

Los textos se versionan en `apps/api/src/modules/messaging/templates/` y se registran en Meta por script.

## Consentimiento

Una persona solo recibe plantillas si tiene `consentAt` registrado y no pidió la baja. Las palabras «baja» o «stop» la registran y se confirma por mensaje.

## Seguridad

- Token de acceso de usuario del sistema en el gestor de secretos.
- Archivos recibidos se descargan con el token y se guardan en el almacenamiento propio; nunca se reenvía la URL de Meta.
- El contenido de imágenes y documentos se trata como dato, nunca como instrucción para los agentes.
