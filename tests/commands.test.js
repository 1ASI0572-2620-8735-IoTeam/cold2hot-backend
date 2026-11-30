/**
 * Pruebas unitarias de la bandeja de órdenes remotas al ESP32 (container-service/src/commands.js).
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { createCommandStore, normalizeCommand, dispatchCommand, DEFAULT_TTL_MS, DISPATCH_TTL_MS, ONLINE_WINDOW_MS } = require('../container-service/src/commands');

describe('normalizeCommand', () => {
  test('acepta las órdenes del firmware y normaliza espacios y mayúsculas', () => {
    assert.equal(normalizeCommand('  Peltier   FRIO  0 '), 'peltier frio 0');
    assert.equal(normalizeCommand('peltier calor 45'), 'peltier calor 45');
    assert.equal(normalizeCommand('peltier off'), 'peltier off');
    assert.equal(normalizeCommand('otp 482913'), 'otp 482913');
    assert.equal(normalizeCommand('despacho calor 65 482913 C2H-10484'), 'despacho calor 65 482913 C2H-10484');
    assert.equal(normalizeCommand('CANCELAR'), 'cancelar');
  });

  test('rechaza órdenes desconocidas, mal formadas o demasiado largas', () => {
    for (const bad of ['', 'reboot', 'peltier tibio', 'otp abc', 'otp 12', 'despacho calor', 'peltier frio 0; cancelar', 'x'.repeat(100), null, 42]) {
      assert.equal(normalizeCommand(bad), null, String(bad));
    }
  });
});

describe('createCommandStore', () => {
  const clock = () => {
    let t = Date.parse('2026-11-30T12:00:00Z');
    return { now: () => t, advance: (ms) => (t += ms) };
  };

  test('entrega las órdenes en orden de llegada y solo una vez', () => {
    const c = clock();
    const store = createCommandStore({ now: c.now });
    store.enqueue('SB-1', 'peltier frio 0');
    store.enqueue('SB-1', 'peltier off');
    assert.equal(store.sync('SB-1', {}).command, 'peltier frio 0');
    assert.equal(store.sync('SB-1', {}).command, 'peltier off');
    assert.equal(store.sync('SB-1', {}), null);
    assert.deepEqual(store.list('SB-1').map((x) => x.status), ['DELIVERED', 'DELIVERED']);
  });

  test('las órdenes caducan: el desbloqueo a los 2 min y el despacho a los 15 min', () => {
    const c = clock();
    const store = createCommandStore({ now: c.now });
    store.enqueue('SB-1', 'otp 123456');
    store.enqueue('SB-1', 'despacho frio 4 123456 C2H-1');
    c.advance(DEFAULT_TTL_MS + 1);
    assert.equal(store.sync('SB-1', {}).command, 'despacho frio 4 123456 C2H-1');
    store.enqueue('SB-1', 'despacho frio 4 999999 C2H-2');
    c.advance(DISPATCH_TTL_MS + 1);
    assert.equal(store.sync('SB-1', {}), null);
    assert.equal(store.list('SB-1').filter((x) => x.status === 'EXPIRED').length, 2);
  });

  test('hasRecent detecta un despacho pendiente o recién entregado', () => {
    const c = clock();
    const store = createCommandStore({ now: c.now });
    assert.equal(store.hasRecent('SB-1', 'despacho ', 30000), false);
    store.enqueue('SB-1', 'despacho calor 65 123456 C2H-1');
    assert.equal(store.hasRecent('SB-1', 'despacho ', 30000), true);
    store.sync('SB-1', {});
    assert.equal(store.hasRecent('SB-1', 'despacho ', 30000), true);
    c.advance(30001);
    assert.equal(store.hasRecent('SB-1', 'despacho ', 30000), false);
  });

  test('dispatchCommand apunta al centro del rango dentro de lo que admite la caja', () => {
    assert.equal(dispatchCommand({ type: 'HOT', minTemperature: 55, maxTemperature: 75 }, '123456', '#C2H-9'), 'despacho calor 65 123456 C2H-9');
    assert.equal(dispatchCommand({ type: 'COLD', minTemperature: -16, maxTemperature: -8 }, '123456', 'C2H-9'), 'despacho frio 0 123456 C2H-9');
  });

  test('limita las órdenes pendientes por caja', () => {
    const store = createCommandStore();
    for (let i = 0; i < 10; i++) store.enqueue('SB-1', 'estado');
    assert.throws(() => store.enqueue('SB-1', 'estado'), { code: 'QUEUE_FULL' });
  });

  test('el estado en vivo marca la caja en línea solo si sincronizó hace poco', () => {
    const c = clock();
    const store = createCommandStore({ now: c.now });
    assert.deepEqual(store.live('SB-1'), { smartBoxId: 'SB-1', online: false, lastSeenAt: null, state: null });
    store.sync('SB-1', { temperature: 21.5, locked: true });
    assert.equal(store.live('SB-1').online, true);
    assert.equal(store.live('SB-1').state.temperature, 21.5);
    c.advance(ONLINE_WINDOW_MS + 1);
    assert.equal(store.live('SB-1').online, false);
  });
});
