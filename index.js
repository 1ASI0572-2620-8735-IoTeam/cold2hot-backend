/**
 * Cold2Hot - Backend Microservices Cloud Orchestrator
 * Inicia los microservicios independientes en puertos internos y expone el API Gateway como punto de entrada perimetral.
 * Compatible con despliegues de contenedor único (Render, Railway, Fly.io) y multi-contenedor (Docker Compose).
 */
const { fork } = require('child_process');
const path = require('path');

const IAM_PORT = process.env.INTERNAL_IAM_PORT || 3001;
const TELEMETRY_PORT = process.env.INTERNAL_TELEMETRY_PORT || 3002;
const CONTAINER_PORT = process.env.INTERNAL_CONTAINER_PORT || 3003;
const SECURITY_PORT = process.env.INTERNAL_SECURITY_PORT || 3004;
const ORDERS_PORT = process.env.INTERNAL_ORDERS_PORT || 3005;
const GATEWAY_PORT = process.env.PORT || 8080;

console.log('====================================================');
console.log('   Cold2Hot IoT - Cloud Microservices Orchestrator  ');
console.log('====================================================');

// 1. Iniciar Microservicio IAM (Identidad y Accesos)
const iamProcess = fork(path.join(__dirname, 'iam-service', 'src', 'index.js'), [], {
  env: { ...process.env, PORT: IAM_PORT, CONTAINER_SERVICE_URL: `http://127.0.0.1:${CONTAINER_PORT}` }
});

// 2. Iniciar Microservicio de Telemetría Térmica
const telemetryProcess = fork(path.join(__dirname, 'telemetry-service', 'src', 'index.js'), [], {
  env: { ...process.env, PORT: TELEMETRY_PORT, SECURITY_SERVICE_URL: `http://127.0.0.1:${SECURITY_PORT}` }
});

// 3. Iniciar Microservicio de Contenedores SmartBox y Dispositivos
const containerProcess = fork(path.join(__dirname, 'container-service', 'src', 'index.js'), [], {
  env: { ...process.env, PORT: CONTAINER_PORT, ORDERS_SERVICE_URL: `http://127.0.0.1:${ORDERS_PORT}`, SECURITY_SERVICE_URL: `http://127.0.0.1:${SECURITY_PORT}` }
});

// 4. Iniciar Microservicio de Acceso y Seguridad
const securityProcess = fork(path.join(__dirname, 'security-service', 'src', 'index.js'), [], {
  env: { ...process.env, PORT: SECURITY_PORT }
});

// 5. Iniciar Microservicio de Envíos y Auditoría
const ordersProcess = fork(path.join(__dirname, 'orders-service', 'src', 'index.js'), [], {
  env: {
    ...process.env,
    PORT: ORDERS_PORT,
    CONTAINER_SERVICE_URL: `http://127.0.0.1:${CONTAINER_PORT}`,
    SECURITY_SERVICE_URL: `http://127.0.0.1:${SECURITY_PORT}`,
    TELEMETRY_SERVICE_URL: `http://127.0.0.1:${TELEMETRY_PORT}`
  }
});

// 6. Iniciar API Gateway perimetral tras inicialización de servicios
setTimeout(() => {
  const gatewayProcess = fork(path.join(__dirname, 'api-gateway', 'src', 'index.js'), [], {
    env: {
      ...process.env,
      PORT: GATEWAY_PORT,
      IAM_SERVICE_URL: `http://127.0.0.1:${IAM_PORT}`,
      TELEMETRY_SERVICE_URL: `http://127.0.0.1:${TELEMETRY_PORT}`,
      CONTAINER_SERVICE_URL: `http://127.0.0.1:${CONTAINER_PORT}`,
      SECURITY_SERVICE_URL: `http://127.0.0.1:${SECURITY_PORT}`,
      ORDERS_SERVICE_URL: `http://127.0.0.1:${ORDERS_PORT}`
    }
  });

  const cleanup = () => {
    console.log('[ORCHESTRATOR] Deteniendo microservicios...');
    try { iamProcess.kill(); } catch (e) {}
    try { telemetryProcess.kill(); } catch (e) {}
    try { containerProcess.kill(); } catch (e) {}
    try { securityProcess.kill(); } catch (e) {}
    try { ordersProcess.kill(); } catch (e) {}
    try { gatewayProcess.kill(); } catch (e) {}
    process.exit(0);
  };

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
}, 800);