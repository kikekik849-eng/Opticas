const path = require('node:path');
const { production, cookieOptions, missingDatabaseVariables } = require('./config');

const express = require('express');
const helmet = require('helmet');
const session = require('express-session');
const MySQLStore = require('express-mysql-session')(session);
const pool = require('./db');
const authRouter = require('./routes/auth');
const usersRouter = require('./routes/users');
const branchesRouter = require('./routes/branches');
const micasRouter = require('./routes/micas');
const servicesRouter = require('./routes/services');
const productsRouter = require('./routes/products');
const medicationsRouter = require('./routes/medications');
const inventoryRouter = require('./routes/inventory');
const salesRouter = require('./routes/sales');
const cashRouter = require('./routes/cash');
const auditRouter = require('./routes/audit');
const operationalAuditsRouter = require('./routes/operational-audits');
const routesRouter = require('./routes/routes');
const labelsRouter = require('./routes/labels');
const historyRouter = require('./routes/history');
const workshopRouter = require('./routes/workshop');
const adminReportsRouter = require('./routes/admin-reports');

if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) {
  throw new Error('SESSION_SECRET no está configurada o es demasiado corta.');
}

const app = express();
const publicDir = path.join(__dirname, '..', 'public');
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || (production ? '0.0.0.0' : '127.0.0.1');
if (production) app.set('trust proxy', 1);
let databaseReady = false;
const duracionSesion = 8 * 60 * 60 * 1000;

const sessionStore = missingDatabaseVariables.length ? null : new MySQLStore({
  createDatabaseTable: false,
  clearExpired: true,
  checkExpirationInterval: 15 * 60 * 1000,
  expiration: duracionSesion
}, pool);

app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginResourcePolicy: false
}));
app.use(express.json({ limit: '6mb' }));

// Las páginas pueden abrirse aun cuando la base esté pendiente.
app.get('/', (_req, res) => res.redirect('/loggin.html'));
app.use(express.static(publicDir));

const sessionMiddleware = sessionStore ? session({
  name: 'opticas.sid',
  secret: process.env.SESSION_SECRET,
  store: sessionStore,
  resave: false,
  saveUninitialized: false,
  cookie: { ...cookieOptions, maxAge: duracionSesion }
}) : null;

app.use('/api', (req, res, next) => {
  if (req.path === '/health') return next();
  if (!databaseReady) {
    return res.status(503).json({
      ok: false,
      error: 'La base de datos no está disponible. Configura MySQL e importa la base del sistema.'
    });
  }
  return sessionMiddleware(req, res, next);
});

app.use('/api/auth', authRouter);
app.use('/api/users', usersRouter);
app.use('/api/branches', branchesRouter);
app.use('/api/micas', micasRouter);
app.use('/api/services', servicesRouter);
app.use('/api/products', productsRouter);
app.use('/api/medications', medicationsRouter);
app.use('/api/inventory', inventoryRouter);
app.use('/api/sales', salesRouter);
app.use('/api/cash', cashRouter);
app.use('/api/audit', auditRouter);
app.use('/api/operational-audits', operationalAuditsRouter);
app.use('/api/routes', routesRouter);
app.use('/api/labels', labelsRouter);
app.use('/api/history', historyRouter);
app.use('/api/workshop', workshopRouter);
app.use('/api/admin-reports', adminReportsRouter);

app.get('/api/health', async (req, res) => {
  if (!databaseReady) {
    return res.status(503).json({
      ok: false, servidor: true, baseDisponible: false,
      error: 'MySQL pendiente o no disponible. Revisa la configuración, importa la base y reinicia la aplicación.'
    });
  }
  try {
    const [rows] = await pool.query(
      'SELECT DATABASE() AS base, COUNT(*) AS sucursales FROM sucursales'
    );
    const [tables] = await pool.execute(`SELECT TABLE_NAME FROM information_schema.TABLES
      WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('venta_detalle_recetas','venta_devoluciones_bancarias','ruta_eventos','estado_modulo')`);
    const [columns] = await pool.execute(`SELECT TABLE_NAME,COLUMN_NAME FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA=DATABASE() AND ((TABLE_NAME='venta_detalles' AND COLUMN_NAME IN ('descuento_porcentaje','modalidad_mica','presentacion_snapshot','tipo_armazon','graduacion_json','datos_adicionales'))
        OR (TABLE_NAME='auditorias_operativas' AND COLUMN_NAME IN ('observaciones_generales','creado_en','responsable_snapshot'))
        OR (TABLE_NAME='auditoria_secciones' AND COLUMN_NAME='observaciones_generales')
        OR (TABLE_NAME='rutas' AND COLUMN_NAME IN ('despachada_por','recibida_por'))
        OR (TABLE_NAME='ruta_detalles' AND COLUMN_NAME IN ('tipo_item','sucursal_referencia_id'))
        OR (TABLE_NAME='etiquetas_guardadas' AND COLUMN_NAME IN ('categoria_id','marca_id','modelo_id','marca_snapshot','modelo_snapshot','lote','fecha_lote','sku_snapshot','cantidad','es_ajuste','oculto'))
        OR (TABLE_NAME IN ('ordenes_taller','productos_detalle','medicamentos_detalle','etiquetas_guardadas') AND COLUMN_NAME IN ('datos_adicionales','datos_json')))`);
    const tableNames = new Set(tables.map(row => row.TABLE_NAME));
    const columnNames = new Set(columns.map(row => `${row.TABLE_NAME}.${row.COLUMN_NAME}`));
    const pending = [];
    if (!['venta_detalles.descuento_porcentaje','venta_detalles.modalidad_mica','venta_detalles.presentacion_snapshot'].every(name => columnNames.has(name)) || !tableNames.has('venta_detalle_recetas') || !tableNames.has('venta_devoluciones_bancarias')) pending.push('007_ventas_detalles_relacionales.sql');
    if (!['auditorias_operativas.observaciones_generales','auditorias_operativas.creado_en','auditorias_operativas.responsable_snapshot','auditoria_secciones.observaciones_generales'].every(name => columnNames.has(name))) pending.push('008_auditorias_operativas.sql');
    if (!['rutas.despachada_por','rutas.recibida_por','ruta_detalles.tipo_item','ruta_detalles.sucursal_referencia_id'].every(name => columnNames.has(name)) || !tableNames.has('ruta_eventos')) pending.push('009_rutas_operativas.sql');
    if (!['etiquetas_guardadas.categoria_id','etiquetas_guardadas.marca_id','etiquetas_guardadas.modelo_id','etiquetas_guardadas.marca_snapshot','etiquetas_guardadas.modelo_snapshot','etiquetas_guardadas.lote','etiquetas_guardadas.fecha_lote','etiquetas_guardadas.sku_snapshot','etiquetas_guardadas.cantidad','etiquetas_guardadas.es_ajuste','etiquetas_guardadas.oculto'].every(name => columnNames.has(name))) pending.push('010_etiquetas_relacionales.sql');
    const legacyColumns = columns.some(row => ['venta_detalles','ordenes_taller','productos_detalle','medicamentos_detalle','etiquetas_guardadas'].includes(row.TABLE_NAME) && ['tipo_armazon','graduacion_json','datos_adicionales','datos_json'].includes(row.COLUMN_NAME));
    if (legacyColumns) pending.push('011_eliminar_columnas_json.sql');
    if (tableNames.has('estado_modulo')) pending.push('012_eliminar_estado_modulo.sql');
    res.json({
      ok: true,
      base: rows[0].base,
      sucursales: Number(rows[0].sucursales),
      persistenciaRelacional: pending.length === 0,
      migracionesPendientes: pending
    });
  } catch (error) {
    console.error('Error consultando MySQL:', error.code, error.message);

    res.status(500).json({
      ok: false,
      error: 'No se pudo consultar la base de datos'
    });
  }
});

app.use((error, req, res, next) => {
  console.error('Error del servidor:', error.code, error.message);

  res.status(500).json({
    ok: false,
    error: 'Error interno del servidor'
  });
});

const httpServer = app.listen(port, host, () => {
  console.log(`Servidor iniciado en ${host}:${port}`);
});
httpServer.on('error', error => {
  console.error('No se pudo abrir el servidor:', error.code);
  process.exitCode = 1;
  if (sessionStore) sessionStore.close().catch(() => {});
  pool.end().catch(() => {});
});

if (!sessionStore) {
  console.warn('Configura estas variables de MySQL y reinicia:', missingDatabaseVariables.join(', '));
} else {
  sessionStore.onReady().then(async () => {
    // No iniciar una sesión contra una base vacía o sin la tabla de sesiones.
    await pool.query('SELECT session_id FROM sessions LIMIT 0');
    databaseReady = true;
    console.log('Almacén de sesiones conectado a MySQL.');
  }).catch(error => {
    console.error('MySQL no disponible:', error.code || error.message);
    console.warn('Las páginas están disponibles; las APIs requieren MySQL. Corrige la conexión e importa la base, luego reinicia.');
  });
}
