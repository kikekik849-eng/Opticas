const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const { timeZone } = require('./helpers/operation-time');
process.env.TZ = timeZone;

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
const { validarPaginaModulo } = require('./helpers/module-access');

if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) {
  throw new Error('SESSION_SECRET no está configurada o es demasiado corta.');
}

const app = express();
const publicDir = path.join(__dirname, '..', 'public');
const port = Number(process.env.PORT || 3000);
const duracionSesion = 8 * 60 * 60 * 1000;

const sessionStore = new MySQLStore({
  createDatabaseTable: false,
  clearExpired: true,
  checkExpirationInterval: 15 * 60 * 1000,
  expiration: duracionSesion
}, pool);

// app.use(helmet());
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginResourcePolicy: false
}));
app.use(express.json({ limit: '6mb' }));

app.use(session({
  name: 'opticas.sid',
  secret: process.env.SESSION_SECRET,
  store: sessionStore,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: false,
    sameSite: 'lax',
    maxAge: duracionSesion
  }
}));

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
  try {
    const [rows] = await pool.query(
      'SELECT DATABASE() AS base, COUNT(*) AS sucursales, @@session.time_zone AS zona_sql FROM sucursales'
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
      zonaHorariaOperacion: timeZone,
      zonaHorariaSql: rows[0].zona_sql,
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

app.get('/', (req, res) => {
  res.redirect('/loggin.html');
});

app.use(validarPaginaModulo, express.static(publicDir, { index: false }));

app.use((error, req, res, next) => {
  console.error('Error del servidor:', req.method, req.path, error.code, error.message);

  res.status(500).json({
    ok: false,
    error: 'Error interno del servidor'
  });
});

sessionStore.onReady()
  .then(() => {
    console.log('Almacén de sesiones conectado a MySQL.');

    app.listen(port, '127.0.0.1', () => {
      console.log(`Servidor iniciado en http://127.0.0.1:${port}`);
    });
  })
  .catch((error) => {
    console.error('No se pudo iniciar el almacén de sesiones:', error.code, error.message);
    process.exit(1);
  });
