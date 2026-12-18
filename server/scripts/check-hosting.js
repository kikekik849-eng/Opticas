const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const { operationDateTime } = require('../helpers/operation-time');

const sqlPort = Number(process.env.OPTICAS_TEST_DB_PORT || 3307);
const appPort = Number(process.env.OPTICAS_TEST_APP_PORT || 3317);
const user = process.env.OPTICAS_TEST_DB_USER;
const password = process.env.OPTICAS_TEST_DB_PASSWORD;
const database = 'opticas_test_' + randomBytes(6).toString('hex');

async function prepareDatabase(connection, loginPassword) {
  const snapshot = fs.readFileSync(path.join(__dirname, 'dump-opticas_app-202612172003.sql'), 'utf8');
  // El respaldo aporta el DDL. Las filas de clientes, usuarios y ventas no se importan.
  const definitions = snapshot.match(/^CREATE TABLE [^\r\n]+[\s\S]*?^\) ENGINE=[^;]+;/gm);
  assert.ok(definitions?.length, 'El respaldo no contiene definiciones de tablas.');
  await connection.query('USE ??', [database]);
  await connection.query('SET FOREIGN_KEY_CHECKS=0');
  for (const definition of definitions) await connection.query(definition);
  await connection.query('SET FOREIGN_KEY_CHECKS=1');

  await connection.query("INSERT INTO roles (id,nombre) VALUES (1,'Administrador de prueba'),(2,'Encargado de sucursal')");
  await connection.execute("INSERT INTO usuarios (id,usuario,password_hash,rol_id,acceso_global_sucursales) VALUES (1,'prueba',?,1,1)",
    [await bcrypt.hash(loginPassword, 4)]);
  await connection.query(`INSERT INTO modulos (codigo,nombre,archivo) VALUES
    ('ventas','Ventas','ventas.html'),('taller','Taller','taller.html'),
    ('rutas','Rutas','rutas.html'),('historial','Historial','historial.html')`);
  await connection.query('INSERT INTO usuarios_modulos (usuario_id,modulo_id) SELECT 1,id FROM modulos');
  await connection.query(`INSERT INTO sucursales (id,clave,nombre,es_matriz,prefijo_nota) VALUES
    ('TEST-MATRIZ','MATRIZ','Matriz de prueba',1,'M-'),('TEST-SUC','SUC','Sucursal de prueba',0,'S-'),
    ('TEST-OTRA','OTRA','Otra sucursal de prueba',0,'O-')`);
  const loginHash = await bcrypt.hash(loginPassword, 4);
  await connection.execute(`INSERT INTO usuarios (id,usuario,password_hash,rol_id)
    VALUES (2,'solo-rutas',?,1),(3,'sin-modulos',?,1),(4,'encargado-matriz',?,2)`, [loginHash, loginHash, loginHash]);
  await connection.query("INSERT INTO usuarios_sucursales (usuario_id,sucursal_id) VALUES (2,'TEST-SUC'),(4,'TEST-MATRIZ')");
  await connection.query("INSERT INTO usuarios_modulos (usuario_id,modulo_id) SELECT u.id,m.id FROM usuarios u JOIN modulos m ON m.archivo='rutas.html' WHERE u.id IN (2,4)");
  const [article] = await connection.query("INSERT INTO articulos (tipo,nombre) VALUES ('MICA','Mica de prueba')");
  await connection.execute('INSERT INTO catalogo_micas (articulo_id,precio_linea) VALUES (?,100)', [article.insertId]);
  return article.insertId;
}

async function verifyHttp(connection, articleId, loginPassword) {
  let cookie = '';
  async function api(endpoint, { method = 'GET', body, expected = 200 } = {}) {
    const response = await fetch(`http://127.0.0.1:${appPort}/api${endpoint}`, {
      method, headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000)
    });
    const data = await response.json();
    assert.equal(response.status, expected, `${method} ${endpoint}: ${data.error || response.status}`);
    if (expected < 400) assert.equal(data.ok, true);
    if (response.headers.has('set-cookie')) cookie = response.headers.getSetCookie()[0].split(';')[0];
    return data;
  }

  const health = await api('/health');
  assert.equal(health.base, database);
  assert.deepEqual(health.migracionesPendientes, []);
  assert.equal(health.zonaHorariaSql, '-06:00');
  await api('/auth/login', { method: 'POST', body: { username: 'prueba', password: loginPassword } });
  await api('/auth/me');

  const items = [];
  for (let index = 0; index < 3; index++) {
    const before = operationDateTime().date;
    const { venta } = await api('/sales', { method: 'POST', expected: 201, body: {
      sucursalId: 'TEST-SUC', montoCobradoAhora: 100, metodoPago: 'Efectivo', fechaEntrega: '2099-05-01',
      items: [{ articuloId: articleId, tipo: 'MICA', nombre: 'Mica de prueba', cantidad: 1, precio: 100,
        rx: { tipoArmazon: 'Armazón de línea', od: { esf: '2.25' } } }]
    } });
    assert.ok([before, operationDateTime().date].includes(venta.fecha), 'El ticket debe usar el día de México.');
    items.push({ codigo: venta.folio, sucursalId: 'TEST-SUC', descripcion: 'Nota de prueba', tipo: 'Trabajo RX', cantidad: 1 });
  }
  const started = Date.now();
  const { ruta: outbound } = await api('/routes', { method: 'POST', expected: 201, body: {
    tipo: 'Envío RX a Taller Matriz', origenId: 'TEST-SUC', destinoId: 'TEST-MATRIZ',
    mensajero: 'Prueba', estatus: 'En Ruta', items
  } });
  assert.equal(outbound.items.length, 3);
  const routeTime = Date.parse(outbound.fechaCreacionISO + '-06:00');
  assert.ok(routeTime >= started - 1000 && routeTime <= Date.now(), 'La ruta debe usar la hora de México.');
  await api(`/routes/${outbound.id}/status`, { method: 'PATCH', body: { estatus: 'Recibido' } });
  const { ordenes } = await api('/workshop');
  for (const item of items) {
    const order = ordenes.find(order => order.nota === item.codigo);
    assert.equal(order.recibidoEnMatriz, true);
    for (const estado of ['En Taller', 'En Espera']) {
      await api(`/workshop/${order.id}/estado`, { method: 'PATCH', body: { estado } });
    }
  }
  await connection.query(`INSERT INTO ventas (folio,sucursal_id,estado,estado_taller,estado_ruta,requiere_flujo_taller) VALUES
    ('OTRA-TERMINADA','TEST-OTRA','PAGADA','Listo para Entrega',NULL,1),
    ('OTRA-PENDIENTE','TEST-OTRA','PAGADA','En Taller',NULL,1),
    ('OTRA-CANCELADA','TEST-OTRA','CANCELADA','Listo para Entrega',NULL,1),
    ('OTRA-RECIBIDA','TEST-OTRA','PAGADA','Listo para Entrega','RECIBIDO_EN_SUCURSAL',1)`);
  const globalCookie = cookie;
  cookie = '';
  const returnsUrl = destination => '/routes/returns?' + new URLSearchParams({
    origenId: 'TEST-MATRIZ', destinoId: destination
  });
  await api('/auth/login', { method: 'POST', body: { username: 'solo-rutas', password: loginPassword } });
  await api(returnsUrl('TEST-SUC'), { expected: 403 });
  await api('/auth/login', { method: 'POST', body: { username: 'encargado-matriz', password: loginPassword } });
  const available = await api(returnsUrl('TEST-SUC'));
  assert.deepEqual(available.notas.map(note => note.folio).sort(), items.map(item => item.codigo).sort());
  const otherBranch = await api(returnsUrl('TEST-OTRA'));
  assert.deepEqual(otherBranch.notas.map(note => note.folio), ['OTRA-TERMINADA']);
  assert.equal((await api('/routes/sales')).ventas.some(sale => sale.sucursalId === 'TEST-OTRA'), false);
  const returnPayload = {
    tipo: 'Retorno Trabajo Terminado', origenId: 'TEST-MATRIZ', destinoId: 'TEST-SUC',
    mensajero: 'Prueba', estatus: 'Preparando', items
  };
  await api('/routes', { method: 'POST', expected: 400, body: { ...returnPayload, destinoId: 'TEST-OTRA' } });
  const { ruta: inbound } = await api('/routes', { method: 'POST', expected: 201, body: returnPayload });
  assert.deepEqual((await api(returnsUrl('TEST-SUC'))).notas, []);
  await api(`/routes/${inbound.id}/status`, { method: 'PATCH', body: { estatus: 'En Ruta' } });
  await api(`/routes/${inbound.id}/status`, { method: 'PATCH', expected: 403, body: { estatus: 'Recibido' } });
  cookie = globalCookie;
  await api(`/routes/${inbound.id}/status`, { method: 'PATCH', body: { estatus: 'Recibido' } });
  const { ventas } = await api('/sales?sucursalId=TEST-SUC');
  assert.equal(ventas.filter(sale => sale.estadoRuta === 'RECIBIDO_EN_SUCURSAL').length, 3);
  await api(`/sales/${ventas[0].id}/workshop-status`, { method: 'PUT', body: { estado: 'Entregado' } });
  const legacyFolio = 'RUT-20261218151738-PRUEBA';
  await connection.execute(`UPDATE rutas SET folio=?,creada_en='2026-12-18 15:17:38',
    despachada_en='2026-12-18 15:17:39',recibida_en='2026-12-18 09:42:00' WHERE id=?`, [legacyFolio, outbound.id]);
  const { rutas } = await api('/history');
  assert.ok(rutas.some(route => route.folio === inbound.folio));
  const delivered = ventas[0].folio;
  await connection.execute("UPDATE ventas SET fecha='2020-01-01 12:00:00' WHERE id=?", [ventas[0].id]);
  const newerSales = Array.from({ length: 2000 }, (_, index) =>
    [`HIST-${index}`, 'TEST-SUC', '2020-01-02 12:00:00', 'CANCELADA']);
  await connection.query('INSERT INTO ventas (folio,sucursal_id,fecha,estado) VALUES ?', [newerSales]);
  const firstPage = await api('/history');
  assert.equal(firstPage.ventas.length, 2000);
  assert.ok(firstPage.siguiente);
  assert.ok(!firstPage.ventas.some(sale => sale.folio === delivered));
  const older = await api('/history?' + new URLSearchParams({ antes: firstPage.siguiente }));
  assert.ok(older.ventas.some(sale => sale.folio === delivered && sale.flujoTallerCompletado));
  const found = await api('/history?' + new URLSearchParams({ folio: delivered.toLowerCase() }));
  assert.equal(found.ventas[0].folio, delivered);
  assert.equal(found.ventas[0].fechaEntrega, '2099-05-01');
  assert.match(found.ventas[0].fechaHoraEntrega, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
  assert.ok(!found.ventas[0].fechaHoraEntrega.startsWith('2099'));
  assert.equal(found.ventas[0].entregadoPor, 'prueba');
  const legacyRoute = found.rutas.find(route => route.folio === legacyFolio);
  assert.equal(legacyRoute.fechaDespacho, '2026-12-18T09:17:39');
  assert.equal(legacyRoute.fechaRecepcion, '2026-12-18T09:42:00');
  assert.ok(found.rutas.some(route => route.folio === inbound.folio));
  const cash = { sucursalId: 'TEST-SUC', monto: 10 };
  const beforeCash = operationDateTime().date;
  const { gasto } = await api('/cash/expenses', { method: 'POST', expected: 201, body: { ...cash, concepto: 'Gasto ficticio' } });
  assert.equal(gasto.concepto, 'Gasto ficticio');
  const { retiro } = await api('/cash/withdrawals', { method: 'POST', expected: 201, body: {
    ...cash, realizadoPor: 'Prueba', autorizadoPor: 'Prueba', motivo: 'Retiro ficticio'
  } });
  const allowedDates = [beforeCash, operationDateTime().date];
  assert.ok(allowedDates.includes(gasto.fecha) && allowedDates.includes(retiro.fecha));
  await connection.execute("INSERT INTO ventas (folio,sucursal_id) VALUES (?,'TEST-MATRIZ')", [delivered]);
  await connection.query("INSERT INTO usuarios_sucursales (usuario_id,sucursal_id) VALUES (1,'TEST-SUC')");
  await connection.query('UPDATE usuarios SET acceso_global_sucursales=0 WHERE id=1');
  const restricted = await api('/history?' + new URLSearchParams({ folio: delivered }));
  assert.deepEqual(restricted.ventas.map(sale => sale.sucursalId), ['TEST-SUC']);
}

async function verifyModuleAccess(loginPassword) {
  const base = `http://127.0.0.1:${appPort}`;
  const login = (username, modulo) => fetch(base + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: loginPassword, modulo }), signal: AbortSignal.timeout(5000)
  });
  const form = await fetch(base + '/index.html');
  assert.equal(form.status, 200);
  assert.match(await form.text(), /\/sesion-modulo\.js/);

  const response = await login('solo-rutas', 'index.html');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).moduloInicio, 'rutas.html');
  const cookie = response.headers.getSetCookie()[0].split(';')[0];
  const options = { headers: { Cookie: cookie }, redirect: 'manual' };
  for (const page of ['/index.html', '/loggin.html']) {
    const forbiddenPage = await fetch(base + page, options);
    assert.equal(forbiddenPage.status, 302);
    assert.equal(forbiddenPage.headers.get('location'), '/rutas.html');
    assert.match(forbiddenPage.headers.get('cache-control'), /no-store/);
  }
  const allowedPage = await fetch(base + '/rutas.html', options);
  assert.equal(allowedPage.status, 200);
  assert.match(allowedPage.headers.get('cache-control'), /no-store/);
  await allowedPage.text();
  assert.equal((await fetch(base + '/api/routes', options)).status, 200);
  assert.equal((await fetch(base + '/api/products', options)).status, 403);

  const noModules = await login('sin-modulos', 'index.html');
  assert.equal(noModules.status, 403);
  assert.equal(noModules.headers.getSetCookie().length, 0);
  assert.match((await noModules.json()).error, /no tiene módulos/i);
}

async function main() {
  assert.equal(process.versions.node.split('.')[0], '22', 'Usa Node 22 para esta comprobación.');
  assert.ok(user && password, 'Configura OPTICAS_TEST_DB_USER y OPTICAS_TEST_DB_PASSWORD para una instancia MariaDB de prueba en 127.0.0.1.');
  assert.notEqual(sqlPort, 3306, 'Usa un puerto distinto del puerto habitual de la base local.');
  assert.deepEqual(operationDateTime(new Date('2026-12-19T02:10:00Z')), {
    dateTime: '2026-12-18 20:10:00', date: '2026-12-18', time: '20:10'
  });
  const connection = await mysql.createConnection({ host: '127.0.0.1', port: sqlPort, user, password });
  let server;
  let created = false;
  let output = '';
  try {
    const [[engine]] = await connection.query('SELECT VERSION() AS version');
    assert.match(engine.version, /MariaDB/i, 'La prueba debe ejecutarse contra MariaDB.');
    await connection.query('CREATE DATABASE ?? CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci', [database]);
    created = true;
    const loginPassword = randomBytes(16).toString('hex');
    const articleId = await prepareDatabase(connection, loginPassword);
    server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, NODE_ENV: 'test', PORT: String(appPort), COOKIE_SECURE: 'false',
        DB_HOST: '127.0.0.1', DB_PORT: String(sqlPort), DB_USER: user, DB_PASSWORD: password,
        DB_NAME: database, SESSION_SECRET: randomBytes(32).toString('hex'), TZ: 'UTC' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => { output += chunk; });
    for (let attempt = 0; !output.includes(`Servidor iniciado en http://127.0.0.1:${appPort}`); attempt++) {
      assert.ok(attempt < 50 && server.exitCode === null, 'La aplicación de prueba no arrancó.');
      await delay(100);
    }
    await verifyModuleAccess(loginPassword);
    await verifyHttp(connection, articleId, loginPassword);
    console.log(`Node ${process.versions.node}, MariaDB ${engine.version}: sesión, redirección por permisos, ventas, Taller, rutas, caja e historial verificados.`);
  } catch (error) {
    if (output) console.error(output);
    throw error;
  } finally {
    if (server?.pid && server.exitCode === null && server.signalCode === null) {
      const stopped = once(server, 'exit');
      server.kill();
      await stopped;
    }
    try {
      if (created) await connection.query('DROP DATABASE ??', [database]);
    } finally {
      await connection.end();
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
