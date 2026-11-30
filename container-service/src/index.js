const express = require('express');
const cors = require('cors');
const swaggerUi = require('swagger-ui-express');

const app = express();
const PORT = process.env.PORT || 3003;

app.use(cors());
app.use(express.json());

const STATUSES = ['AVAILABLE', 'IN_TRANSIT', 'MAINTENANCE', 'DECOMMISSIONED'];
const MAC_REGEX = /^([0-9A-Fa-f]{2}:){5}([0-9A-Fa-f]{2})$/;
const LOW_BATTERY_THRESHOLD = 15;
const ORDERS_URL = process.env.ORDERS_SERVICE_URL || 'http://localhost:3005';
const SECURITY_URL = process.env.SECURITY_SERVICE_URL || 'http://localhost:3004';
// Cada cuánto se revisa si una caja perdió su despacho y cuánto se espera a que reporte uno recién entregado
const REDISPATCH_CHECK_MS = Number(process.env.REDISPATCH_CHECK_MS ?? 10 * 1000);
const REDISPATCH_RECENT_MS = Number(process.env.REDISPATCH_RECENT_MS ?? 30 * 1000);
const HEARTBEAT_EVERY_MS = 60 * 1000; // la sincronización es cada 3 s: el latido en la base, cada minuto

const seed = () => ({
  smartboxes: [
    { boxId: 'SB-014', serialNumber: 'C2H-SN-0014', macAddress: 'A4:CF:12:9B:3E:01', maxWeightKg: 8, status: 'IN_TRANSIT', deviceId: 'ESP32-014', batteryLevel: 82, isOnline: true, lastHeartbeat: new Date().toISOString() },
    { boxId: 'SB-022', serialNumber: 'C2H-SN-0022', macAddress: 'A4:CF:12:9B:3E:02', maxWeightKg: 8, status: 'IN_TRANSIT', deviceId: 'ESP32-022', batteryLevel: 64, isOnline: true, lastHeartbeat: new Date().toISOString() },
    { boxId: 'SB-007', serialNumber: 'C2H-SN-0007', macAddress: 'A4:CF:12:9B:3E:03', maxWeightKg: 10, status: 'AVAILABLE', deviceId: 'ESP32-007', batteryLevel: 12, isOnline: true, lastHeartbeat: new Date().toISOString() },
    { boxId: 'SB-031', serialNumber: 'C2H-SN-0031', macAddress: 'A4:CF:12:9B:3E:04', maxWeightKg: 10, status: 'AVAILABLE', deviceId: null, batteryLevel: 100, isOnline: false, lastHeartbeat: null }
  ],
  alerts: []
});

// Con DATABASE_URL se usan las tablas relacionales; sin ella, el JSON local (desarrollo).
const { pool } = require('./store');
const repo = pool ? require('./pgrepo') : require('./memrepo');

// Órdenes remotas al ESP32 y estado en vivo de cada caja (en memoria, ver commands.js)
const { createCommandStore, normalizeCommand, dispatchCommand } = require('./commands');
const commands = createCommandStore();

const ready = repo.init(seed()).then(
  (msg) => console.log(`[CONTAINER-SERVICE] ${pool ? 'PostgreSQL' : 'Persistencia local'}: ${msg}`),
  (e) => {
    console.error('[CONTAINER-SERVICE] No se pudo inicializar la base de datos:', e.message);
    throw e;
  }
);
ready.catch(() => {});

// Express 4 no captura rechazos de handlers async
const h = (fn) => async (req, res) => {
  try {
    await ready;
    await fn(req, res);
  } catch (e) {
    console.error('[CONTAINER-SERVICE]', e.message);
    if (!res.headersSent) res.status(500).json({ error: 'Error interno de contenedores' });
  }
};

const boxSchema = {
  type: 'object',
  properties: {
    boxId: { type: 'string', example: 'SB-014' },
    serialNumber: { type: 'string', example: 'C2H-SN-0014' },
    macAddress: { type: 'string', example: 'A4:CF:12:9B:3E:01' },
    maxWeightKg: { type: 'number', example: 8 },
    status: { type: 'string', enum: STATUSES },
    deviceId: { type: 'string', nullable: true, example: 'ESP32-014' },
    batteryLevel: { type: 'number', example: 82 },
    isOnline: { type: 'boolean' },
    lastHeartbeat: { type: 'string', format: 'date-time', nullable: true }
  }
};

const json = (schema) => ({ required: true, content: { 'application/json': { schema } } });
const boxIdParam = [{ name: 'boxId', in: 'path', required: true, schema: { type: 'string' }, example: 'SB-014' }];

const swaggerDocument = {
  openapi: '3.0.0',
  info: {
    title: 'Cold2Hot - Container & Device Management API',
    version: '1.0.0',
    description: 'Microservicio para el inventario de SmartBoxes, emparejamiento de ESP32 y latidos (batería/conectividad). US13, US14.'
  },
  components: { schemas: { SmartBox: boxSchema } },
  paths: {
    '/smartboxes': {
      get: { summary: 'Listar todas las SmartBoxes', responses: { 200: { description: 'Listado de cajas' } } },
      post: {
        summary: 'Registrar nueva SmartBox (US13)',
        requestBody: json({
          type: 'object',
          required: ['serialNumber', 'macAddress', 'maxWeightKg'],
          properties: {
            serialNumber: { type: 'string', example: 'C2H-SN-0040' },
            macAddress: { type: 'string', example: 'A4:CF:12:9B:3E:40' },
            maxWeightKg: { type: 'number', example: 8 }
          }
        }),
        responses: { 201: { description: 'Caja registrada' }, 400: { description: 'Datos inválidos' }, 409: { description: 'Serie o MAC duplicada' } }
      }
    },
    '/smartboxes/available': {
      get: { summary: 'Cajas disponibles para despacho (AVAILABLE y batería >= 15%)', responses: { 200: { description: 'Cajas disponibles' } } }
    },
    '/smartboxes/{boxId}': {
      get: { summary: 'Detalle de una SmartBox', parameters: boxIdParam, responses: { 200: { description: 'Caja' }, 404: { description: 'No encontrada' } } }
    },
    '/smartboxes/{boxId}/pair-device': {
      post: {
        summary: 'Emparejar ESP32 con una SmartBox',
        parameters: boxIdParam,
        requestBody: json({ type: 'object', required: ['deviceId'], properties: { deviceId: { type: 'string', example: 'ESP32-040' } } }),
        responses: { 200: { description: 'Dispositivo emparejado' }, 404: { description: 'Caja no encontrada' }, 409: { description: 'Dispositivo ya emparejado a otra caja' } }
      }
    },
    '/smartboxes/{boxId}/status': {
      patch: {
        summary: 'Cambiar estado de la caja (US14)',
        parameters: boxIdParam,
        requestBody: json({ type: 'object', required: ['status'], properties: { status: { type: 'string', enum: STATUSES } } }),
        responses: { 200: { description: 'Estado actualizado' }, 400: { description: 'Estado inválido' }, 404: { description: 'Caja no encontrada' } }
      }
    },
    '/devices/heartbeat': {
      post: {
        summary: 'Latido del ESP32: batería y conectividad. Genera alerta LOW_BATTERY si < 15% (US14)',
        requestBody: json({
          type: 'object',
          required: ['batteryLevel'],
          properties: {
            boxId: { type: 'string', example: 'SB-014' },
            deviceId: { type: 'string', example: 'ESP32-014' },
            batteryLevel: { type: 'number', example: 13 }
          }
        }),
        responses: { 200: { description: 'Latido registrado' }, 404: { description: 'Caja/dispositivo no encontrado' } }
      }
    },
    '/alerts': {
      get: { summary: 'Alertas de batería baja generadas por este servicio', responses: { 200: { description: 'Alertas' } } }
    },
    '/smartboxes/{boxId}/commands': {
      get: { summary: 'Últimas órdenes remotas de la caja y su estado (PENDING, DELIVERED, EXPIRED)', parameters: boxIdParam, responses: { 200: { description: 'Órdenes' }, 404: { description: 'Caja no encontrada' } } },
      post: {
        summary: 'Encolar una orden para el ESP32 (la recoge en su siguiente sincronización)',
        parameters: boxIdParam,
        requestBody: json({
          type: 'object',
          required: ['command'],
          properties: {
            command: {
              type: 'string',
              example: 'peltier frio 0',
              description: 'peltier <frio|calor|off> [temp] · otp <código> · despacho <frio|calor> <temp> <otp> [pedido] · cancelar · estado · silencio'
            }
          }
        }),
        responses: { 201: { description: 'Orden encolada' }, 400: { description: 'Orden no permitida' }, 404: { description: 'Caja no encontrada' }, 429: { description: 'Demasiadas órdenes pendientes' } }
      }
    },
    '/smartboxes/{boxId}/live': {
      get: { summary: 'Último estado reportado por el ESP32 y si está en línea (sincronizó en los últimos 15 s)', parameters: boxIdParam, responses: { 200: { description: 'Estado en vivo' }, 404: { description: 'Caja no encontrada' } } }
    },
    '/devices/sync': {
      post: {
        summary: 'Sincronización del ESP32: reporta su estado y recibe la orden pendiente más antigua',
        requestBody: json({
          type: 'object',
          required: ['boxId'],
          properties: {
            boxId: { type: 'string', example: 'SB-022' },
            state: { type: 'object', example: { temperature: 24.5, lidOpen: false, packagePresent: true, locked: true, state: 'en_ruta', peltier: 'enfriando' } }
          }
        }),
        responses: { 200: { description: 'commandId y command (null si no hay órdenes)' }, 404: { description: 'Caja no encontrada' } }
      }
    }
  }
};

app.use('/docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));

app.get('/smartboxes', h(async (req, res) => {
  res.json(await repo.list());
}));

app.get('/smartboxes/available', h(async (req, res) => {
  res.json(await repo.available(LOW_BATTERY_THRESHOLD));
}));

app.get('/smartboxes/:boxId', h(async (req, res) => {
  const box = await repo.find(req.params.boxId);
  if (!box) return res.status(404).json({ error: 'SmartBox no encontrada' });
  res.json(box);
}));

app.post('/smartboxes', h(async (req, res) => {
  const { serialNumber, macAddress, maxWeightKg } = req.body || {};
  const errors = {};
  if (!serialNumber || !String(serialNumber).trim()) errors.serialNumber = 'Número de serie requerido';
  if (!macAddress || !MAC_REGEX.test(macAddress)) errors.macAddress = 'Formato MAC inválido (XX:XX:XX:XX:XX:XX)';
  const weight = Number(maxWeightKg);
  if (!Number.isFinite(weight) || weight <= 0) errors.maxWeightKg = 'Peso máximo debe ser mayor a 0';
  if (Object.keys(errors).length) return res.status(400).json({ error: 'Datos inválidos', details: errors });

  try {
    res.status(201).json(await repo.create({ serialNumber: String(serialNumber).trim(), macAddress: macAddress.toUpperCase(), maxWeightKg: weight }));
  } catch (e) {
    if (e.code === 'SERIAL_TAKEN') return res.status(409).json({ error: 'El número de serie ya está registrado' });
    if (e.code === 'MAC_TAKEN') return res.status(409).json({ error: 'La dirección MAC ya está registrada' });
    throw e;
  }
}));

app.post('/smartboxes/:boxId/pair-device', h(async (req, res) => {
  const { deviceId } = req.body || {};
  if (!(await repo.find(req.params.boxId))) return res.status(404).json({ error: 'SmartBox no encontrada' });
  if (!deviceId) return res.status(400).json({ error: 'deviceId requerido' });
  try {
    res.json(await repo.pairDevice(req.params.boxId, deviceId));
  } catch (e) {
    if (e.code === 'DEVICE_TAKEN') return res.status(409).json({ error: `El dispositivo ya está emparejado con ${e.other || 'otra caja'}` });
    throw e;
  }
}));

app.patch('/smartboxes/:boxId/status', h(async (req, res) => {
  const box = await repo.find(req.params.boxId);
  if (!box) return res.status(404).json({ error: 'SmartBox no encontrada' });
  const { status } = req.body || {};
  if (!STATUSES.includes(status)) {
    return res.status(400).json({ error: `Estado inválido. Valores permitidos: ${STATUSES.join(', ')}` });
  }
  if (box.status === 'DECOMMISSIONED') {
    return res.status(400).json({ error: 'Una caja dada de baja no puede cambiar de estado' });
  }
  res.json(await repo.setStatus(box.boxId, status));
}));

app.post('/devices/heartbeat', h(async (req, res) => {
  const { boxId, deviceId, batteryLevel } = req.body || {};
  const level = Number(batteryLevel);
  if (batteryLevel === null || batteryLevel === undefined || !Number.isFinite(level) || level < 0 || level > 100) {
    return res.status(400).json({ error: 'batteryLevel debe estar entre 0 y 100' });
  }
  if (!boxId && !deviceId) return res.status(400).json({ error: 'boxId o deviceId requerido' });
  const result = await repo.heartbeat({ boxId, deviceId, batteryLevel: level, threshold: LOW_BATTERY_THRESHOLD });
  if (!result) return res.status(404).json({ error: 'SmartBox o dispositivo no encontrado' });
  res.json(result);
}));

app.get('/alerts', h(async (req, res) => {
  res.json(await repo.alerts());
}));

app.patch('/alerts/:alertId/resolve', h(async (req, res) => {
  const alert = await repo.resolveAlert(req.params.alertId);
  if (!alert) return res.status(404).json({ error: 'Alerta no encontrada' });
  res.json(alert);
}));

// Órdenes remotas al ESP32
app.get('/smartboxes/:boxId/commands', h(async (req, res) => {
  const box = await repo.find(req.params.boxId);
  if (!box) return res.status(404).json({ error: 'SmartBox no encontrada' });
  res.json(commands.list(box.boxId));
}));

app.post('/smartboxes/:boxId/commands', h(async (req, res) => {
  const box = await repo.find(req.params.boxId);
  if (!box) return res.status(404).json({ error: 'SmartBox no encontrada' });
  const command = normalizeCommand(req.body?.command);
  if (!command) {
    return res.status(400).json({ error: 'Orden no permitida. Usa: peltier <frio|calor|off> [temp], otp <código>, despacho <frio|calor> <temp> <otp> [pedido], cancelar, estado o silencio' });
  }
  try {
    res.status(201).json(commands.enqueue(box.boxId, command, req.body?.source === 'orders-service' ? 'orders-service' : 'app'));
  } catch (e) {
    if (e.code === 'QUEUE_FULL') return res.status(429).json({ error: e.message });
    throw e;
  }
}));

app.get('/smartboxes/:boxId/live', h(async (req, res) => {
  const box = await repo.find(req.params.boxId);
  if (!box) return res.status(404).json({ error: 'SmartBox no encontrada' });
  res.json(commands.live(box.boxId));
}));

// El ESP32 llama cada pocos segundos: reporta su estado y recoge la siguiente orden
app.post('/devices/sync', h(async (req, res) => {
  const { boxId, state } = req.body || {};
  if (!boxId) return res.status(400).json({ error: 'boxId requerido' });
  const box = await repo.find(boxId);
  if (!box) return res.status(404).json({ error: 'SmartBox no encontrada' });
  const next = commands.sync(box.boxId, state);
  res.json({ commandId: next ? next.commandId : null, command: next ? next.command : null });
  // Efectos de la sincronización: no frenan la respuesta al ESP32
  deviceEffects(box.boxId, state).catch((e) => console.error('[CONTAINER-SERVICE] Sincronización:', e.message));
}));

// Lo que la caja reporta se refleja en el resto de la plataforma
const lastBeatAt = new Map(); // boxId -> ms del último latido guardado
const sensorFault = new Map(); // boxId -> último estado conocido del DS18B20
const confirmedLoads = new Set(); // envíos ya pasados a IN_TRANSIT
const redispatchCheckedAt = new Map(); // boxId -> ms de la última revisión

const getJson = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(3000) }).catch(() => null);
  return res && res.ok ? res.json().catch(() => null) : null;
};

/**
 * La caja reporta "libre" pero tiene un envío pendiente: le faltó el despacho (las órdenes viven en
 * memoria y se pierden si el servicio se reinicia, o la caja se reinició antes de cargar). Se le vuelve
 * a enviar con el OTP vigente del envío.
 */
async function redispatchIfLost(boxId) {
  if (Date.now() - (redispatchCheckedAt.get(boxId) || 0) < REDISPATCH_CHECK_MS) return;
  redispatchCheckedAt.set(boxId, Date.now());
  if (commands.hasRecent(boxId, 'despacho ', REDISPATCH_RECENT_MS)) return;
  const active = await getJson(`${ORDERS_URL}/active`);
  const order = Array.isArray(active) && active.find((o) => o.smartBoxId === boxId && o.status === 'CREATED');
  if (!order) return;
  const otp = await getJson(`${SECURITY_URL}/otp?orderId=${encodeURIComponent(order.orderId)}`);
  if (!otp || otp.state !== 'ACTIVE') return;
  commands.enqueue(boxId, dispatchCommand(order.thermalProfile, otp.code, order.orderId), 'orders-service');
  console.log(`[CONTAINER-SERVICE] Despacho reenviado a ${boxId} para el envío ${order.orderId}`);
}

async function deviceEffects(boxId, state) {
  // Latido (US14): conexión y última señal, como máximo una vez por minuto
  if (Date.now() - (lastBeatAt.get(boxId) || 0) >= HEARTBEAT_EVERY_MS) {
    lastBeatAt.set(boxId, Date.now());
    await repo.heartbeat({ boxId, batteryLevel: 100, threshold: LOW_BATTERY_THRESHOLD }); // la caja va enchufada
  }
  if (!state || typeof state !== 'object') return;

  if (state.state === 'libre') await redispatchIfLost(boxId);

  // Falla del sensor de temperatura (US14): el firmware reporta temperature = null
  if ('temperature' in state) {
    const faulty = state.temperature === null;
    if (sensorFault.get(boxId) !== faulty) {
      sensorFault.set(boxId, faulty);
      if (faulty) {
        await repo.raiseAlert({ boxId, type: 'SENSOR_FAULT', severity: 'CRITICAL', message: `SmartBox ${boxId}: el sensor de temperatura DS18B20 no responde; la Peltier se apagó por seguridad.` });
      } else {
        await repo.closeAlerts(boxId, 'SENSOR_FAULT');
      }
    }
  }

  // Carga confirmada: la caja se bloqueó con el pedido dentro -> el envío pasa a "En ruta"
  const orderId = String(state.shipmentId || '').replace(/^#/, '');
  if (state.state === 'en_ruta' && orderId && orderId !== 'UNASSIGNED' && !confirmedLoads.has(orderId)) {
    const res = await fetch(`${ORDERS_URL}/${encodeURIComponent(orderId)}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'IN_TRANSIT' }),
      signal: AbortSignal.timeout(3000)
    }).catch(() => null);
    if (res && (res.ok || res.status === 404 || res.status === 409)) confirmedLoads.add(orderId);
  }
}

app.get('/health', (req, res) => {
  res.json({ service: 'container-service', status: 'UP', timestamp: new Date().toISOString() });
});

app.listen(PORT, () => {
  console.log(`[CONTAINER-SERVICE] Escuchando en el puerto ${PORT}. Swagger disponible en http://localhost:${PORT}/docs`);
});
