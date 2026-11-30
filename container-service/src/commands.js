/**
 * Bandeja de órdenes remotas para el ESP32 de cada SmartBox y último estado reportado por la caja.
 *
 * La app (o el orders-service) deja una orden en texto, la misma que acepta el monitor serie del
 * firmware ("peltier frio 0", "otp 482913", "despacho calor 65 482913 C2H-10484"...). El ESP32
 * consulta POST /devices/sync cada pocos segundos: envía su estado y recibe la orden pendiente más
 * antigua. Todo vive en memoria: las órdenes son de corta vida y caducan para que, por ejemplo, un
 * desbloqueo no se ejecute minutos después de pedirlo.
 */

// Órdenes que acepta el firmware. Cualquier otra se rechaza antes de llegar a la caja.
const COMMAND_PATTERNS = [
  /^peltier (frio|calor|off)( -?\d{1,2}(\.\d)?)?$/,
  /^otp \d{4,8}$/,
  /^despacho (frio|calor) -?\d{1,2}(\.\d)? \d{4,8}( [A-Za-z0-9#_-]{1,23})?$/,
  /^(cancelar|estado|silencio)$/
];

const MAX_LENGTH = 80;
const MAX_PENDING_PER_BOX = 10;
const HISTORY_PER_BOX = 20;
const DEFAULT_TTL_MS = 2 * 60 * 1000;
const DISPATCH_TTL_MS = 60 * 60 * 1000; // la caja puede encenderse un rato después de crear el envío
const ONLINE_WINDOW_MS = 15 * 1000;

/** Normaliza la orden (espacios y minúsculas en el verbo) o devuelve null si no es válida. */
function normalizeCommand(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim().replace(/\s+/g, ' ');
  if (!text || text.length > MAX_LENGTH) return null;
  const [verb, ...rest] = text.split(' ');
  const normalized = [verb.toLowerCase(), ...rest.map((p, i) => (verb.toLowerCase() === 'despacho' && i >= 3 ? p : p.toLowerCase()))].join(' ');
  return COMMAND_PATTERNS.some((re) => re.test(normalized)) ? normalized : null;
}

const ttlFor = (command) => (command.startsWith('despacho ') ? DISPATCH_TTL_MS : DEFAULT_TTL_MS);

function createCommandStore({ now = () => Date.now() } = {}) {
  const queues = new Map(); // boxId -> órdenes (pendientes y recientes)
  const states = new Map(); // boxId -> { state, lastSeenAt }
  let seq = 0;

  const queueOf = (boxId) => {
    if (!queues.has(boxId)) queues.set(boxId, []);
    return queues.get(boxId);
  };

  const expire = (boxId) => {
    const t = now();
    const queue = queueOf(boxId);
    for (const c of queue) {
      if (c.status === 'PENDING' && Date.parse(c.expiresAt) <= t) c.status = 'EXPIRED';
    }
    // conservar solo el historial reciente
    if (queue.length > HISTORY_PER_BOX) queue.splice(0, queue.length - HISTORY_PER_BOX);
    return queue;
  };

  return {
    /** Encola una orden ya normalizada. Lanza QUEUE_FULL si la caja tiene demasiadas pendientes. */
    enqueue(boxId, command, source = 'app') {
      const queue = expire(boxId);
      if (queue.filter((c) => c.status === 'PENDING').length >= MAX_PENDING_PER_BOX) {
        const err = new Error('Demasiadas órdenes pendientes para esta SmartBox');
        err.code = 'QUEUE_FULL';
        throw err;
      }
      const t = now();
      const cmd = {
        commandId: `CMD-${t}-${++seq}`,
        smartBoxId: boxId,
        command,
        source,
        status: 'PENDING',
        createdAt: new Date(t).toISOString(),
        expiresAt: new Date(t + ttlFor(command)).toISOString(),
        deliveredAt: null
      };
      queue.push(cmd);
      return { ...cmd };
    },

    /**
     * true si la caja ya tiene esa orden pendiente o la recibió hace menos de `withinMs`
     * (todavía no alcanzó a reportar el cambio de estado).
     */
    hasRecent(boxId, prefix, withinMs) {
      const t = now();
      return expire(boxId).some(
        (c) => c.command.startsWith(prefix) && (c.status === 'PENDING' || (c.status === 'DELIVERED' && t - Date.parse(c.deliveredAt) < withinMs))
      );
    },

    /** Últimas órdenes de la caja, la más reciente primero. */
    list(boxId) {
      return [...expire(boxId)].reverse().map((c) => ({ ...c }));
    },

    /**
     * Sincronización del ESP32: guarda su estado y entrega (marcándola DELIVERED) la orden pendiente
     * más antigua, o null si no hay.
     */
    sync(boxId, state) {
      const t = now();
      states.set(boxId, { state: state && typeof state === 'object' ? state : null, lastSeenAt: new Date(t).toISOString() });
      const next = expire(boxId).find((c) => c.status === 'PENDING');
      if (!next) return null;
      next.status = 'DELIVERED';
      next.deliveredAt = new Date(t).toISOString();
      return { ...next };
    },

    /** Último estado reportado por la caja y si sigue en línea (sincronizó hace menos de 15 s). */
    live(boxId) {
      const entry = states.get(boxId);
      if (!entry) return { smartBoxId: boxId, online: false, lastSeenAt: null, state: null };
      return {
        smartBoxId: boxId,
        online: now() - Date.parse(entry.lastSeenAt) < ONLINE_WINDOW_MS,
        lastSeenAt: entry.lastSeenAt,
        state: entry.state
      };
    }
  };
}

/** Orden "despacho" del firmware: temperatura objetivo al centro del rango, dentro de lo que admite la caja. */
const FIRMWARE_RANGES = { COLD: [0, 20], HOT: [35, 75] };
function dispatchCommand(profile, otpCode, orderId) {
  const [lo, hi] = FIRMWARE_RANGES[profile.type];
  const mid = (Number(profile.minTemperature) + Number(profile.maxTemperature)) / 2;
  const setpoint = Math.round(Math.min(hi, Math.max(lo, mid)));
  return `despacho ${profile.type === 'HOT' ? 'calor' : 'frio'} ${setpoint} ${otpCode} ${String(orderId).replace(/^#/, '')}`;
}

module.exports = { createCommandStore, normalizeCommand, dispatchCommand, ONLINE_WINDOW_MS, DEFAULT_TTL_MS, DISPATCH_TTL_MS };
