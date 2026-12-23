const express = require('express');
const pool = require('../db');
const { requireAuth, requireModule } = require('../middleware/auth');
const { operationDateTime } = require('../helpers/operation-time');

const router = express.Router();
router.use(requireAuth, requireModule('ventas.html'));

function articuloAdmiteGraduacion(tipo, categoriaId) {
  return tipo === 'MICA' || (tipo === 'PRODUCTO' && String(categoriaId || '') === '3');
}
function tieneDatosGraduacion(row) {
  return [row.od_esfera,row.od_cilindro,row.od_eje,row.od_adicion,row.od_ao,row.od_di,
    row.oi_esfera,row.oi_cilindro,row.oi_eje,row.oi_adicion,row.oi_ao,row.oi_di].some(value =>
    value !== null && value !== undefined && String(value).trim() !== '' && String(value).trim() !== '-'
  );
}
function recetaTieneGraduacion(rx) {
  return Boolean(rx && tieneDatosGraduacion({
    od_esfera:rx.od?.esf,od_cilindro:rx.od?.cil,od_eje:rx.od?.eje,od_adicion:rx.od?.add,od_ao:rx.od?.ao,od_di:rx.od?.di,
    oi_esfera:rx.oi?.esf,oi_cilindro:rx.oi?.cil,oi_eje:rx.oi?.eje,oi_adicion:rx.oi?.add,oi_ao:rx.oi?.ao,oi_di:rx.oi?.di
  }));
}
router.use(async (_req,res,next)=>{
  try{
    const [columns]=await pool.execute(`SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
      AND TABLE_NAME='venta_detalles' AND COLUMN_NAME IN ('descuento_porcentaje','modalidad_mica','presentacion_snapshot')`);
    const [tables]=await pool.execute(`SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()
      AND TABLE_NAME IN ('venta_detalle_recetas','venta_devoluciones_bancarias')`);
    const [legacy]=await pool.execute(`SELECT COUNT(*) total FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
      AND ((TABLE_NAME='venta_detalles' AND COLUMN_NAME IN ('graduacion_json','datos_adicionales','tipo_armazon'))
        OR (TABLE_NAME='ordenes_taller' AND COLUMN_NAME='datos_adicionales'))`);
    if(columns.length<3||tables.length<2)return res.status(503).json({error:'Falta aplicar server/migrations/007_ventas_detalles_relacionales.sql para habilitar la estructura relacional de ventas.'});
    if(Number(legacy[0].total)>0)return res.status(503).json({error:'Falta aplicar server/migrations/011_eliminar_columnas_json.sql para terminar la normalización de ventas y taller.'});
    next();
  }catch(error){next(error);}
});
let refundDetailsTableExists;

async function hasRefundDetailsTable(connection = pool) {
  if (connection === pool && refundDetailsTableExists !== undefined) return refundDetailsTableExists;
  const [rows] = await connection.execute(
    `SELECT COUNT(*) total FROM information_schema.TABLES
     WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='venta_devoluciones_bancarias'`
  );
  const exists = Number(rows[0].total) > 0;
  if (connection === pool) refundDetailsTableExists = exists;
  return exists;
}

async function branchForUser(connection, user, branchId) {
  const [rows] = user.acceso_global_sucursales
    ? await connection.execute("SELECT id, nombre, prefijo_nota, es_matriz FROM sucursales WHERE id = ? AND estatus = 'Activa'", [branchId])
    : await connection.execute(
      `SELECT s.id, s.nombre, s.prefijo_nota, s.es_matriz FROM sucursales s
       JOIN usuarios_sucursales us ON us.sucursal_id = s.id
       WHERE us.usuario_id = ? AND s.id = ? AND s.estatus = 'Activa'`, [user.id, branchId]
    );
  return rows[0] || null;
}

// Compartir solo lentes sin asignación local. Una baja local sigue vigente.
const contactPriceJoin = `LEFT JOIN articulos_sucursales origen ON origen.articulo_id=a.id
  AND origen.sucursal_id=(
    SELECT p.sucursal_id FROM articulos_sucursales p
    JOIN sucursales suc ON suc.id=p.sucursal_id AND suc.estatus='Activa'
    WHERE a.tipo='PRODUCTO' AND a.categoria_id=3 AND asuc.articulo_id IS NULL
      AND p.articulo_id=a.id AND p.activo=1 AND p.precio_venta>0
    ORDER BY (p.sucursal_id='SUC-001') DESC, p.sucursal_id LIMIT 1
  )`;

router.get('/catalog', async (req, res, next) => {
  try {
    const branchId = typeof req.query.sucursalId === 'string' ? req.query.sucursalId.trim() : '';
    const branch = await branchForUser(pool, req.authUser, branchId);
    if (!branch) return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' });
    const [products] = await pool.execute(
      `SELECT a.id, a.sku, a.tipo, a.nombre, a.precio_venta AS precio_global,
              a.categoria_id, pd.tipo_lente, pd.linea_armazon, b.nombre AS marca,
              mo.nombre AS modelo, COALESCE(asuc.precio_compra,a.precio_compra) AS precio_compra,
              COALESCE(asuc.precio_venta,origen.precio_venta,a.precio_venta) AS precio_venta,
              COALESCE(SUM(e.cantidad),0) AS existencia
       FROM articulos a JOIN productos_detalle pd ON pd.articulo_id=a.id
       JOIN marcas b ON b.id=pd.marca_id JOIN modelos mo ON mo.id=pd.modelo_id
       LEFT JOIN articulos_sucursales asuc ON asuc.articulo_id=a.id AND asuc.sucursal_id=?
       ${contactPriceJoin}
       LEFT JOIN existencias e ON e.articulo_id=a.id AND e.sucursal_id=?
       WHERE a.tipo='PRODUCTO' AND a.activo=1 AND (asuc.activo=1 OR origen.articulo_id IS NOT NULL)
       GROUP BY a.id, a.sku, a.tipo, a.nombre, a.precio_venta, a.categoria_id,
         pd.tipo_lente, pd.linea_armazon, b.nombre, mo.nombre, asuc.precio_compra, asuc.precio_venta, origen.precio_venta
       ORDER BY b.nombre, mo.nombre`, [branchId, branchId]
    );
    const [medications] = await pool.execute(
      `SELECT a.id, a.sku, a.nombre, md.presentacion, asuc.precio_venta
       FROM articulos a JOIN medicamentos_detalle md ON md.articulo_id=a.id
       JOIN articulos_sucursales asuc ON asuc.articulo_id=a.id AND asuc.sucursal_id=? AND asuc.activo=1
       WHERE a.tipo='MEDICAMENTO' AND a.activo=1 ORDER BY a.nombre, md.presentacion`, [branchId]
    );
    const [services] = await pool.execute(
      `SELECT a.id, a.sku, a.nombre, a.descripcion, COALESCE(ss.precio, matriz.precio) AS precio
       FROM articulos a JOIN servicios_catalogo sc ON sc.articulo_id=a.id
       LEFT JOIN servicios_sucursales ss ON ss.articulo_id=a.id AND ss.sucursal_id=?
       LEFT JOIN servicios_sucursales matriz ON matriz.articulo_id=a.id AND matriz.sucursal_id='SUC-001'
       WHERE a.tipo='SERVICIO' AND a.activo=1 AND COALESCE(ss.articulo_id, matriz.articulo_id) IS NOT NULL ORDER BY a.nombre`, [branchId]
    );
    const [micas] = await pool.execute(
      `SELECT a.id, a.sku, a.nombre, cm.codigo, cm.linea, cm.tipo_fabricacion,
              cm.categoria, cm.rango_esfera, cm.rango_cilindro, cm.precio_linea,
              cm.precio_regalo, cm.precio_paciente
       FROM articulos a JOIN catalogo_micas cm ON cm.articulo_id=a.id
       WHERE a.tipo='MICA' AND a.activo=1 ORDER BY cm.linea, cm.codigo, a.nombre`
    );
    res.json({ ok: true, sucursal: { id: branch.id, nombre: branch.nombre },
      productos: products.map(row => ({ id: String(row.id), articuloId: String(row.id), sku: row.sku || '', tipo: String(row.categoria_id || '1'), tipoArticulo: row.tipo, nombre: row.nombre, marcaNombre: row.marca, modeloNombre: row.modelo, tipoLente: row.tipo_lente || '', lineaArmazon: row.linea_armazon || '', precioCompra: Number(row.precio_compra), precioVenta: Number(row.precio_venta), existencia: Number(row.existencia) })),
      medicamentos: medications.map(row => ({ id: String(row.id), articuloId: String(row.id), sku: row.sku || '', nombre: row.nombre, presentacion: row.presentacion || '', precioVenta: Number(row.precio_venta) })),
      servicios: services.map(row => ({ id: String(row.id), articuloId: String(row.id), sku: row.sku || '', nombre: row.nombre, descripcion: row.descripcion || '', precio: Number(row.precio) })),
      micas: micas.map(row => ({ id: String(row.id), articuloId: String(row.id), sku: row.sku || '', codigo: row.codigo || '', nombre: row.nombre, linea: row.linea || '', tipoFabricacion: row.tipo_fabricacion || '', categoria: row.categoria || '', rangoEsfera: row.rango_esfera || '', rangoCilindro: row.rango_cilindro || '', precioLinea: Number(row.precio_linea), precioRegalo: Number(row.precio_regalo), precioPaciente: Number(row.precio_paciente) }))
    });
  } catch (error) { next(error); }
});

router.get('/', async (req, res, next) => {
  try {
    const branchId = typeof req.query.sucursalId === 'string' ? req.query.sucursalId.trim() : '';
    const branch = await branchForUser(pool, req.authUser, branchId);
    if (!branch) return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' });
    const from = typeof req.query.desde === 'string' ? req.query.desde : '';
    const to = typeof req.query.hasta === 'string' ? req.query.hasta : '';
    const conditions = ['v.sucursal_id = ?']; const params = [branchId];
    if (from) { conditions.push('DATE(v.fecha) >= ?'); params.push(from); }
    if (to) { conditions.push('DATE(v.fecha) <= ?'); params.push(to); }
    // Mantener las notas recientes e incluir las antiguas con pagos de hoy.
    if (!from && !to) {
      conditions.push(`(v.id IN (SELECT recientes.id FROM (
        SELECT id FROM ventas WHERE sucursal_id=? ORDER BY fecha DESC,id DESC LIMIT 500
      ) recientes) OR v.fecha >= CURRENT_DATE OR EXISTS (
        SELECT 1 FROM venta_pagos hoy WHERE hoy.venta_id=v.id AND hoy.fecha >= CURRENT_DATE
      ))`);
      params.push(branchId);
    }
    const [sales] = await pool.execute(
      `SELECT v.*, DATE_FORMAT(v.fecha,'%Y-%m-%d') AS fecha_venta,
              TIME_FORMAT(v.fecha,'%H:%i') AS hora_venta, DATE_FORMAT(v.fecha_entrega,'%Y-%m-%d') AS fecha_entrega_iso,
              s.nombre AS sucursal_nombre, s.prefijo_nota,
              COALESCE(SUM(CASE WHEN vp.tipo='PAGO' THEN vp.monto ELSE -vp.monto END),0) AS pagado,
              COALESCE(SUM(CASE WHEN vp.tipo='PAGO' THEN vp.monto ELSE 0 END),0) AS pagado_bruto
       FROM ventas v JOIN sucursales s ON s.id=v.sucursal_id
       LEFT JOIN venta_pagos vp ON vp.venta_id=v.id
       WHERE ${conditions.join(' AND ')}
       GROUP BY v.id, s.nombre, s.prefijo_nota ORDER BY v.fecha DESC, v.id DESC ${from || to ? 'LIMIT 500' : ''}`, params
    );
    const ids = sales.map(row => row.id);
    let details = [];
    if (ids.length) {
      const marks = ids.map(() => '?').join(',');
      [details] = await pool.execute(
        `SELECT vd.*, a.tipo AS tipo_db, a.categoria_id AS categoria_db, a.nombre AS nombre_actual, a.sku,
                m.nombre AS marca, mo.nombre AS modelo, md.presentacion, cm.linea AS mica_linea,
                rx.tipo_armazon AS receta_tipo_armazon,rx.od_esfera,rx.od_cilindro,rx.od_eje,rx.od_adicion,rx.od_ao,rx.od_di,
                rx.oi_esfera,rx.oi_cilindro,rx.oi_eje,rx.oi_adicion,rx.oi_ao,rx.oi_di
         FROM venta_detalles vd LEFT JOIN articulos a ON a.id=vd.articulo_id
         LEFT JOIN productos_detalle pd ON pd.articulo_id=a.id
         LEFT JOIN marcas m ON m.id=pd.marca_id LEFT JOIN modelos mo ON mo.id=pd.modelo_id
         LEFT JOIN medicamentos_detalle md ON md.articulo_id=a.id
         LEFT JOIN catalogo_micas cm ON cm.articulo_id=a.id
         LEFT JOIN venta_detalle_recetas rx ON rx.venta_detalle_id=vd.id
         WHERE vd.venta_id IN (${marks}) ORDER BY vd.id`, ids
      );
    }
    const saleIds = new Set(ids.map(String));
    const paymentsBySale = new Map();
    const activeRouteFolios = new Set();
    if (ids.length) {
      const [routeRows] = await pool.execute(
        `SELECT DISTINCT rd.folio_referencia FROM ruta_detalles rd JOIN rutas r ON r.id=rd.ruta_id
         WHERE r.estatus='EN_RUTA' AND rd.folio_referencia IN
           (SELECT v.folio FROM ventas v WHERE v.id IN (${ids.map(() => '?').join(',')}))`, ids
      );
      for (const route of routeRows) activeRouteFolios.add(String(route.folio_referencia || '').trim().toUpperCase());
    }
    if (saleIds.size) {
      const marks = ids.map(() => '?').join(',');
      const [payments] = await pool.execute(
        `SELECT venta_id, DATE_FORMAT(fecha,'%Y-%m-%d') AS fecha,
                TIME_FORMAT(fecha,'%H:%i') AS hora, monto, metodo_pago, nota, tipo FROM venta_pagos
         WHERE venta_id IN (${marks}) ORDER BY id`, ids
      );
      for (const payment of payments) {
        const list = paymentsBySale.get(String(payment.venta_id)) || [];
        list.push({ fecha: payment.fecha, hora: payment.hora, monto: Number(payment.monto), metodo: payment.metodo_pago, notaAbono: payment.nota || '', tipo: payment.tipo });
        paymentsBySale.set(String(payment.venta_id), list);
      }
    }
    const refundDetailsBySale = new Map();
    if (ids.length && await hasRefundDetailsTable()) {
      const marks = ids.map(() => '?').join(',');
      const [refundRows] = await pool.execute(
        `SELECT venta_id,banco,numero_cuenta,clabe,titular FROM venta_devoluciones_bancarias WHERE venta_id IN (${marks})`, ids
      );
      for (const row of refundRows) refundDetailsBySale.set(String(row.venta_id), {
        banco: row.banco, cuenta: row.numero_cuenta, clabe: row.clabe, titular: row.titular
      });
    }
    const detailsBySale = new Map();
    for (const row of details) {
      const list = detailsBySale.get(String(row.venta_id)) || [];
      const tipo = row.tipo_db || row.tipo_articulo || '';
      const admiteGraduacion = articuloAdmiteGraduacion(tipo, row.categoria_db);
      const recetaValida = admiteGraduacion && tieneDatosGraduacion(row);
      list.push({ id: String(row.articulo_id || row.id), articuloId: row.articulo_id ? String(row.articulo_id) : null,
        tipo, nombre: row.descripcion_snapshot, sku: row.sku || row.sku_snapshot || '', cantidad: Number(row.cantidad),
        precio: Number(row.precio_unitario), descuentoPorcentaje: Number(row.descuento_porcentaje || 0),
        descuentoMonto: Number(row.descuento_monto), total: Number(row.total_linea), presentacion: row.presentacion || '',
        modalidadInicial: row.modalidad_mica || 'linea', categoriaId: row.categoria_db == null ? '' : String(row.categoria_db),
        tipoArmazonVenta: admiteGraduacion ? (row.receta_tipo_armazon || null) : null,
        rx: recetaValida ? { tipoArmazon: row.receta_tipo_armazon || '',
          od:{esf:row.od_esfera,cil:row.od_cilindro,eje:row.od_eje,add:row.od_adicion,ao:row.od_ao,di:row.od_di},
          oi:{esf:row.oi_esfera,cil:row.oi_cilindro,eje:row.oi_eje,add:row.oi_adicion,ao:row.oi_ao,di:row.oi_di} } : null,
        marcaNombre: row.marca || '', modeloNombre: row.modelo || '', lineaMica: row.mica_linea || '' });
      detailsBySale.set(String(row.venta_id), list);
    }
    res.json({ ok: true, ventas: sales.map(row => {
      const paid = Number(row.pagado) || 0; const remaining = Math.max(0, Number(row.total) - paid);
      const saleItems = detailsBySale.get(String(row.id)) || [];
      const globalDiscountPercent = Number(row.descuento_porcentaje) || 0;
      const subtotalAfterItemDiscounts = saleItems.reduce((sum, item) => sum + (Number(item.total) || 0), 0);
      const salePayments = paymentsBySale.get(String(row.id)) || [];
      const paymentMethods = [...new Set(salePayments
        .filter(payment => payment.tipo === 'PAGO')
        .map(payment => String(payment.metodo || '').trim())
        .filter(Boolean))];
      const paymentMethod = paymentMethods.length > 1 ? 'Mixto' : (paymentMethods[0] || '');
      return { id: String(row.id), nota: row.folio, folio: row.folio, sucursalId: row.sucursal_id,
        sucursalNombre: row.sucursal_nombre, tallerSucursalId: row.taller_sucursal_id,
        fecha: row.fecha_venta, hora: row.hora_venta, fechaEntrega: row.fecha_entrega_iso, paciente: row.paciente_nombre || 'Público General',
        edad: row.paciente_edad || '', telefono: row.paciente_telefono || '', direccion: row.paciente_direccion || '',
        vendedor: row.vendedor || '', subtotalArticulos: Number(row.subtotal),
        descuentoGlobalPorcentaje: globalDiscountPercent,
        montoDescuentoGlobal: Number((subtotalAfterItemDiscounts * globalDiscountPercent / 100).toFixed(2)),
        total: Number(row.total), montoCobradoAhora: paid, saldoPendiente: row.estado === 'CANCELADA' ? 0 : remaining,
        montoCobradoOriginalAntesCancelacion: Number(row.pagado_bruto), devolucionBancaria: refundDetailsBySale.get(String(row.id)) || null,
        estado: row.estado, estadoTaller: row.estado_taller || '', estadoRuta: row.estado_ruta || '',
        rutaActiva: activeRouteFolios.has(String(row.folio || '').trim().toUpperCase()),
        requiereFlujoTaller: saleItems.some(item=>item.tipo==='MICA'||(item.tipo==='PRODUCTO'&&String(item.categoriaId||'')==='3'&&recetaTieneGraduacion(item.rx))), cancelada: row.estado === 'CANCELADA',
        metodoPago: paymentMethod, motivoCancelacion: row.motivo_cancelacion || '', historialAbonos: salePayments,
        items: saleItems };
    }) });
  } catch (error) { next(error); }
});

function normalizeSale(body = {}) {
  const sucursalId = typeof body.sucursalId === 'string' ? body.sucursalId.trim() : '';
  const items = Array.isArray(body.items) ? body.items : [];
  const globalDiscount = Number(body.descuentoGlobalPorcentaje || 0);
  const payment = Number(body.montoCobradoAhora);
  const method = typeof body.metodoPago === 'string' ? body.metodoPago.trim() : '';
  if (!sucursalId || sucursalId.length > 32) return { error: 'Selecciona una sucursal válida.' };
  if (!items.length || items.length > 100) return { error: 'La venta debe incluir de 1 a 100 partidas.' };
  if (!Number.isFinite(globalDiscount) || globalDiscount < 0 || globalDiscount > 100) return { error: 'El descuento global debe estar entre 0 y 100%.' };
  if (!Number.isFinite(payment) || payment <= 0 || !method || method.length > 80) return { error: 'El importe y método de pago no son válidos.' };
  const normalized = [];
  for (const source of items) {
    const articuloId = Number(source.articuloId || source.id);
    const cantidad = Number(source.cantidad);
    const precio = Number(source.precio);
    const descuento = Number(source.descuentoPorcentaje || 0);
    const tipo = typeof source.tipo === 'string' ? source.tipo.trim().toUpperCase() : '';
    if (!Number.isSafeInteger(articuloId) || articuloId <= 0 || !Number.isFinite(cantidad) || cantidad <= 0 || cantidad > 10000
      || !Number.isFinite(precio) || precio < 0 || !Number.isFinite(descuento) || descuento < 0 || descuento > 100
      || !tipo || typeof source.nombre !== 'string' || !source.nombre.trim()) {
      return { error: 'Una partida tiene artículo, cantidad, precio o descuento inválido.' };
    }
    const modalidadFuente = typeof source.modalidadInicial === 'string' ? source.modalidadInicial.trim().toLowerCase() : '';
    const tipoArmazonRx = String(source.rx?.tipoArmazon || '').toLowerCase();
    const modalidad = ['linea', 'paciente', 'regalo'].includes(modalidadFuente)
      ? modalidadFuente
      : tipoArmazonRx.includes('paciente') ? 'paciente' : tipoArmazonRx.includes('regalo') ? 'regalo' : 'linea';
    normalized.push({ articuloId, cantidad, precio: Number(precio.toFixed(2)), descuento,
      tipo, nombre: source.nombre.trim().slice(0, 255), rx: source.rx && typeof source.rx === 'object' ? source.rx : null,
      modalidad,
      tipoArmazon: typeof source.tipoArmazonVenta === 'string' ? source.tipoArmazonVenta : '',
      presentacion: typeof source.presentacion === 'string' ? source.presentacion : '' });
  }
  const baseSubtotal = normalized.reduce((sum, item) => sum + item.precio * item.cantidad, 0);
  const afterItemDiscounts = normalized.reduce((sum, item) => sum + item.precio * item.cantidad * (1 - item.descuento / 100), 0);
  const globalDiscountAmount = Number((afterItemDiscounts * globalDiscount / 100).toFixed(2));
  const total = Number((afterItemDiscounts - globalDiscountAmount).toFixed(2));
  if (payment > total + 0.009) return { error: 'El pago inicial no puede superar el total de la venta.' };
  return { data: { sucursalId, items: normalized, descuentoGlobal: Number(globalDiscount.toFixed(3)),
    subtotal: Number(baseSubtotal.toFixed(2)), afterItemDiscounts: Number(afterItemDiscounts.toFixed(2)),
    descuentoMonto: Number((baseSubtotal - total).toFixed(2)), globalDiscountAmount, total,
    payment: Number(payment.toFixed(2)), method,
    fechaEntrega: typeof body.fechaEntrega === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.fechaEntrega) ? body.fechaEntrega : null,
    paciente: { nombre: String(body.paciente?.nombre || 'Público General').trim().slice(0, 180), edad: String(body.paciente?.edad || '').slice(0, 30), telefono: String(body.paciente?.telefono || '').slice(0, 50), direccion: String(body.paciente?.direccion || '').slice(0, 255) } } };
}

async function createCashMovement(connection, branchId, saleId, folio, amount, method, userId) {
  const [cashRows] = await connection.execute('SELECT id FROM cajas WHERE sucursal_id=? AND activa=1 ORDER BY id LIMIT 1 FOR UPDATE', [branchId]);
  let cashId = cashRows[0]?.id;
  if (!cashId) {
    const [created] = await connection.execute('INSERT INTO cajas (sucursal_id,codigo,nombre,activa) VALUES (?,\'CAJA-01\',\'Caja general\',1)', [branchId]);
    cashId = created.insertId;
  }
  const [openClose] = await connection.execute("SELECT id FROM caja_cierres WHERE caja_id=? AND estado='ABIERTO' ORDER BY id DESC LIMIT 1 FOR UPDATE", [cashId]);
  let closeId = openClose[0]?.id;
  if (!closeId) {
    const [createdClose] = await connection.execute(
      "INSERT INTO caja_cierres (caja_id,inicio,efectivo_esperado,estado) VALUES (?,NOW(),0,'ABIERTO')", [cashId]
    );
    closeId = createdClose.insertId;
  }
  const [movement] = await connection.execute(
    `INSERT INTO caja_movimientos (caja_id,cierre_id,tipo,concepto,metodo_pago,monto,referencia_tipo,referencia_id,usuario_id,observaciones,fecha)
     VALUES (?,?,'ENTRADA',?,?,?,?,?,?,?,NOW())`,
    [cashId, closeId, `Venta ${folio}`, method, amount, 'VENTA', saleId, userId, `Cobro inicial de la venta ${folio}`]
  );
  return movement.insertId;
}

async function createCashOutMovement(connection, branchId, saleId, folio, amount, method, userId) {
  const [cashRows] = await connection.execute('SELECT id FROM cajas WHERE sucursal_id=? AND activa=1 ORDER BY id LIMIT 1 FOR UPDATE', [branchId]);
  let cashId = cashRows[0]?.id;
  if (!cashId) {
    const [created] = await connection.execute("INSERT INTO cajas (sucursal_id,codigo,nombre,activa) VALUES (?,'CAJA-01','Caja general',1)", [branchId]);
    cashId = created.insertId;
  }
  const [openClose] = await connection.execute("SELECT id FROM caja_cierres WHERE caja_id=? AND estado='ABIERTO' ORDER BY id DESC LIMIT 1 FOR UPDATE", [cashId]);
  let closeId = openClose[0]?.id;
  if (!closeId) {
    const [createdClose] = await connection.execute("INSERT INTO caja_cierres (caja_id,inicio,efectivo_esperado,estado) VALUES (?,NOW(),0,'ABIERTO')", [cashId]);
    closeId = createdClose.insertId;
  }
  const [movement] = await connection.execute(
    `INSERT INTO caja_movimientos (caja_id,cierre_id,tipo,concepto,metodo_pago,monto,referencia_tipo,referencia_id,usuario_id,observaciones,fecha)
     VALUES (?,?,'SALIDA',?,?,?,?,?,?,?,NOW())`,
    [cashId,closeId,`Devolución ${folio}`,method,amount,'DEVOLUCION',saleId,userId,`Reembolso por cancelación de la venta ${folio}`]
  );
  return movement.insertId;
}

async function consumeArticleStock(connection, branchId, articleId, quantity, movementId, saleDetailId, userCost) {
  const [lots] = await connection.execute(
    `SELECT id,lote,cantidad,costo_promedio,fecha_caducidad FROM existencias
     WHERE sucursal_id=? AND articulo_id=? AND cantidad>0
     ORDER BY fecha_caducidad IS NULL,fecha_caducidad,id FOR UPDATE`, [branchId, articleId]
  );
  let remaining = quantity; let costTotal = 0;
  for (const lot of lots) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, Number(lot.cantidad));
    await connection.execute('UPDATE existencias SET cantidad=cantidad-? WHERE id=?', [take, lot.id]);
    const cost = Number(lot.costo_promedio) || userCost;
    costTotal += take * cost; remaining -= take;
    await connection.execute(
      `INSERT INTO movimientos_inventario_detalles (movimiento_id,sucursal_id,articulo_id,lote,cantidad_cambio,costo_unitario)
       VALUES (?,?,?,?,?,?)`, [movementId, branchId, articleId, lot.lote, -take, cost]
    );
  }
  if (remaining > 0) throw Object.assign(new Error(`Existencia insuficiente para el artículo ${articleId}.`), { statusCode: 409 });
  return quantity ? costTotal / quantity : 0;
}

router.post('/', async (req, res, next) => {
  const { data, error } = normalizeSale(req.body);
  if (error) return res.status(400).json({ error });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [branchRows] = await connection.execute('SELECT id,nombre,prefijo_nota,es_matriz FROM sucursales WHERE id=? AND estatus=\'Activa\' FOR UPDATE', [data.sucursalId]);
    const branch = branchRows[0];
    if (!branch || !(await branchForUser(connection, req.authUser, data.sucursalId))) {
      await connection.rollback(); return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' });
    }
    const prefix = (branch.prefijo_nota || 'NOTA').trim();
    const [lastSales] = await connection.execute('SELECT folio FROM ventas WHERE sucursal_id=? ORDER BY id DESC LIMIT 1', [data.sucursalId]);
    const previous = lastSales[0]?.folio || '';
    const prevNumber = previous.startsWith(prefix) ? Number(previous.slice(prefix.length).replace(/\D/g, '')) || 0 : 0;
    const folio = prefix + String(prevNumber + 1).padStart(5, '0');
    const [activeCash] = await connection.execute('SELECT id FROM cajas WHERE sucursal_id=? AND activa=1 ORDER BY id LIMIT 1 FOR UPDATE', [data.sucursalId]);
    let cajaId = activeCash[0]?.id;
    if (!cajaId) {
      const [created] = await connection.execute('INSERT INTO cajas (sucursal_id,codigo,nombre,activa) VALUES (?,\'CAJA-01\',\'Caja general\',1)', [data.sucursalId]);
      cajaId = created.insertId;
    }
    let clienteId = null;
    if (data.paciente.nombre.toLowerCase() !== 'público general' && data.paciente.telefono) {
      const [clients] = await connection.execute('SELECT id FROM clientes WHERE telefono=? ORDER BY id LIMIT 1 FOR UPDATE', [data.paciente.telefono]);
      clienteId = clients[0]?.id || null;
    }
    if (!clienteId && data.paciente.nombre.toLowerCase() !== 'público general') {
      const [client] = await connection.execute('INSERT INTO clientes (nombre,telefono,direccion) VALUES (?,?,?)', [data.paciente.nombre, data.paciente.telefono || null, data.paciente.direccion || null]);
      clienteId = client.insertId;
    }
    const articleMarks=data.items.map(()=>'?').join(',');
    const [flowArticles]=await connection.execute(`SELECT id,tipo,categoria_id FROM articulos WHERE id IN (${articleMarks})`,data.items.map(item=>item.articuloId));
    const articlesById=new Map(flowArticles.map(article=>[String(article.id),article]));
    const needsWorkshop = data.items.some(item=>{
      const article=articlesById.get(String(item.articuloId));
      const allowsGraduation=articuloAdmiteGraduacion(article?.tipo,article?.categoria_id);
      if(item.rx&&!allowsGraduation)throw Object.assign(new Error('La graduación solo se puede registrar en micas y lentes de contacto.'),{statusCode:400});
      return article?.tipo==='MICA'||(article?.tipo==='PRODUCTO'&&String(article.categoria_id||'')==='3'&&recetaTieneGraduacion(item.rx));
    });
    const paidNow = data.payment;
    const balance = Number((data.total - paidNow).toFixed(2));
    const directDelivery = !needsWorkshop && balance === 0;
    const workshopBranch = needsWorkshop ? (await connection.execute("SELECT id FROM sucursales WHERE es_matriz=1 AND estatus='Activa' ORDER BY id LIMIT 1"))[0][0]?.id : null;
    if (needsWorkshop && !workshopBranch) throw Object.assign(new Error('No hay sucursal matriz activa configurada para el taller.'), { statusCode: 409 });
    const initialWorkshopState = directDelivery ? 'Entregado' : !needsWorkshop ? 'Pendiente de entrega' : (branch.es_matriz ? 'Aceptada en Matriz' : 'En espera de envío a Matriz');
    const initialRouteState = needsWorkshop ? (branch.es_matriz ? 'En Matriz' : 'En espera de envío a Matriz') : 'No aplica';
    const status = balance === 0 ? 'PAGADA' : paidNow > 0 ? 'PARCIAL' : 'ABIERTA';
    const { dateTime: localTime, date: saleDate, time: saleTime } = operationDateTime();
    const [saleResult] = await connection.execute(
      `INSERT INTO ventas (folio,sucursal_id,caja_id,cliente_id,taller_sucursal_id,fecha,fecha_entrega,
       paciente_nombre,paciente_edad,paciente_telefono,paciente_direccion,vendedor,subtotal,
       descuento_porcentaje,descuento_monto,total,estado,estado_taller,estado_ruta,requiere_flujo_taller)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [folio,data.sucursalId,cajaId,clienteId,workshopBranch,localTime,data.fechaEntrega,data.paciente.nombre,data.paciente.edad,
       data.paciente.telefono,data.paciente.direccion,req.authUser.usuario,data.subtotal,data.descuentoGlobal,
       data.descuentoMonto,data.total,status,initialWorkshopState,initialRouteState,needsWorkshop ? 1 : 0]
    );
    const saleId = saleResult.insertId;
    const [movement] = await connection.execute(
      `INSERT INTO movimientos_inventario (tipo,estado,sucursal_origen_id,venta_id,usuario_id,motivo,referencia)
       VALUES ('VENTA','CONFIRMADO',?,?,?,'Salida por venta',?)`, [data.sucursalId,saleId,req.authUser.id,folio]
    );
    let globalDiscountRemaining = data.globalDiscountAmount;
    for (let index=0; index<data.items.length; index++) {
      const item=data.items[index];
      const [articleRows] = await connection.execute(
        `SELECT a.id,a.tipo,a.nombre,a.sku,a.controla_existencia,a.precio_venta,
                m.nombre AS marca,mo.nombre AS modelo,cm.linea AS mica_linea,
                a.categoria_id,
                COALESCE(asuc.activo,origen.activo) AS activo_sucursal, COALESCE(ss.articulo_id, matriz.articulo_id) AS servicio_sucursal_id,
                CASE WHEN a.tipo='SERVICIO' THEN COALESCE(ss.precio, matriz.precio) ELSE COALESCE(asuc.precio_venta,origen.precio_venta,a.precio_venta) END AS precio_sucursal,
                cm.precio_linea,cm.precio_regalo,cm.precio_paciente,md.presentacion
         FROM articulos a
         LEFT JOIN articulos_sucursales asuc ON asuc.articulo_id=a.id AND asuc.sucursal_id=?
         ${contactPriceJoin}
         LEFT JOIN servicios_sucursales ss ON ss.articulo_id=a.id AND ss.sucursal_id=?
       LEFT JOIN servicios_sucursales matriz ON matriz.articulo_id=a.id AND matriz.sucursal_id='SUC-001'
         LEFT JOIN catalogo_micas cm ON cm.articulo_id=a.id
         LEFT JOIN medicamentos_detalle md ON md.articulo_id=a.id
         LEFT JOIN productos_detalle pd ON pd.articulo_id=a.id
         LEFT JOIN marcas m ON m.id=pd.marca_id LEFT JOIN modelos mo ON mo.id=pd.modelo_id
         WHERE a.id=? AND a.activo=1 FOR UPDATE`, [data.sucursalId,data.sucursalId,item.articuloId]
      );
      const article=articleRows[0];
      if(!article) throw Object.assign(new Error(`No se encontró el artículo ${item.nombre} activo.`),{statusCode:409});
      if(['PRODUCTO','MEDICAMENTO'].includes(article.tipo) && !article.activo_sucursal) {
        throw Object.assign(new Error(`${article.nombre} no está disponible en esta sucursal.`),{statusCode:409});
      }
      if(article.tipo==='SERVICIO' && !article.servicio_sucursal_id) {
        throw Object.assign(new Error(`${article.nombre} no está disponible en esta sucursal.`),{statusCode:409});
      }
      if(item.tipo!==article.tipo && !(item.tipo==='ARMAZON_UNICO'&&article.tipo==='PRODUCTO')) throw Object.assign(new Error(`El tipo del artículo ${item.nombre} cambió en el catálogo.`),{statusCode:409});
      if(item.rx && !articuloAdmiteGraduacion(article.tipo, article.categoria_id)) throw Object.assign(new Error(`La graduación solo se puede registrar en micas y lentes de contacto.`),{statusCode:400});
      const micaPrice = item.modalidad==='paciente'
        ? (Number(article.precio_paciente)||Number(article.precio_linea)||0)
        : item.modalidad==='regalo' ? (Number(article.precio_regalo)||0)
        : (Number(article.precio_linea)||Number(article.precio_paciente)||0);
      const authorizedPrice = article.tipo==='MICA'
        ? Math.abs(micaPrice-item.precio) < 0.01
        : Math.abs(Number(article.precio_sucursal||0)-item.precio) < 0.01;
      if(!authorizedPrice) throw Object.assign(new Error(`El precio de ${article.nombre} cambió o no coincide con el catálogo de esta sucursal.`),{statusCode:409});
      const base=item.precio*item.cantidad;
      const afterItem=base*(1-item.descuento/100);
      let globalShare=index===data.items.length-1 ? globalDiscountRemaining : Number((data.globalDiscountAmount*(afterItem/(data.afterItemDiscounts||1))).toFixed(2));
      globalShare=Math.min(globalDiscountRemaining,globalShare);globalDiscountRemaining=Number((globalDiscountRemaining-globalShare).toFixed(2));
      const lineTotal=Number(Math.max(0,afterItem-globalShare).toFixed(2));
      const lineDiscount=Number(Math.max(0,base-lineTotal).toFixed(2));
      let descripcionSnapshot=article.nombre;
      if(article.tipo==='PRODUCTO'&&article.marca&&article.modelo) descripcionSnapshot=`${article.marca} - ${article.modelo}`;
      else if(article.tipo==='MICA'&&article.mica_linea&&!String(article.nombre||'').toLowerCase().includes(String(article.mica_linea).toLowerCase())) descripcionSnapshot=`${article.nombre} - ${article.mica_linea}`;
      const cost=article.tipo==='PRODUCTO'||article.tipo==='MEDICAMENTO' ? Number((await connection.execute(
        'SELECT COALESCE(SUM(cantidad*costo_promedio)/NULLIF(SUM(cantidad),0),0) AS costo FROM existencias WHERE sucursal_id=? AND articulo_id=?', [data.sucursalId,item.articuloId]
      ))[0][0].costo)||0 : 0;
      const [detailResult]=await connection.execute(
        `INSERT INTO venta_detalles (venta_id,articulo_id,tipo_articulo,sku_snapshot,descripcion_snapshot,cantidad,
         precio_unitario,costo_unitario_snapshot,descuento_monto,total_linea,descuento_porcentaje,modalidad_mica,presentacion_snapshot)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [saleId,item.articuloId,article.tipo,article.sku||null,descripcionSnapshot,item.cantidad,item.precio,cost,lineDiscount,lineTotal,
         item.descuento,item.modalidad||'linea',item.presentacion||article.presentacion||null]
      );
      if(item.rx && recetaTieneGraduacion(item.rx)){
        const rx=item.rx,od=rx.od||{},oi=rx.oi||{};
        await connection.execute(`INSERT INTO venta_detalle_recetas (venta_detalle_id,tipo_armazon,od_esfera,od_cilindro,od_eje,od_adicion,od_ao,od_di,
          oi_esfera,oi_cilindro,oi_eje,oi_adicion,oi_ao,oi_di) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [detailResult.insertId,rx.tipoArmazon||item.tipoArmazon||null,od.esf||'',od.cil||'',od.eje||'',od.add||'',od.ao||'',od.di||'',oi.esf||'',oi.cil||'',oi.eje||'',oi.add||'',oi.ao||'',oi.di||'']);
      }
      if(article.tipo==='PRODUCTO' && String(article.categoria_id)!=='3' && article.controla_existencia && item.cantidad>0) {
        const avgCost=await consumeArticleStock(connection,data.sucursalId,item.articuloId,item.cantidad,movement.insertId,detailResult.insertId,cost);
        await connection.execute('UPDATE venta_detalles SET costo_unitario_snapshot=? WHERE id=?',[Number(avgCost.toFixed(2)),detailResult.insertId]);
      }
      if(article.tipo==='MICA' || item.rx){
        const [order]=await connection.execute(
          `INSERT INTO ordenes_taller (venta_detalle_id,sucursal_origen_id,sucursal_taller_id,estado,fecha_entrega)
           VALUES (?,?,?,?,?)`, [detailResult.insertId,data.sucursalId,workshopBranch,initialWorkshopState,data.fechaEntrega]
        );
        await connection.execute('INSERT INTO taller_eventos (orden_taller_id,usuario_id,estado,titulo,detalle) VALUES (?,?,?,?,?)',
          [order.insertId,req.authUser.id,initialWorkshopState,'Orden creada',`Generada desde la venta ${folio}.`]);
      }
    }
    const cashMovementId=await createCashMovement(connection,data.sucursalId,saleId,folio,paidNow,data.method,req.authUser.id);
    await connection.execute(
      `INSERT INTO venta_pagos (venta_id,movimiento_caja_id,monto,metodo_pago,nota,tipo,fecha)
       VALUES (?,?,?,?,?,'PAGO',?)`, [saleId,cashMovementId,paidNow,data.method,'Pago inicial / anticipo',localTime]
    );
    await connection.execute(
      'INSERT INTO auditoria_eventos (sucursal_id,usuario_id,accion,detalle) VALUES (?,?,?,?)',
      [data.sucursalId,req.authUser.id,'Venta registrada',`Registró la venta ${folio} por $${data.total.toFixed(2)}; cobro inicial $${paidNow.toFixed(2)}.`]
    );
    await connection.commit();
    const sale={id:String(saleId),nota:folio,folio,sucursalId:data.sucursalId,sucursalNombre:branch.nombre,
      tallerSucursalId:workshopBranch,tallerSucursalNombre:workshopBranch?'Matriz':null,
      fecha:saleDate,hora:saleTime,
      fechaEntrega:data.fechaEntrega,paciente:data.paciente.nombre,edad:data.paciente.edad,telefono:data.paciente.telefono,
      direccion:data.paciente.direccion,vendedor:req.authUser.usuario,metodoPago:data.method,tipoCobro:balance?'Anticipo':'Total',
      montoCobradoAhora:paidNow,saldoPendiente:balance,subtotalArticulos:data.subtotal,descuentoGlobalPorcentaje:data.descuentoGlobal,
      montoDescuentoGlobal:data.globalDiscountAmount,total:data.total,estadoTaller:initialWorkshopState,estadoRuta:initialRouteState,
      requiereFlujoTaller:needsWorkshop,tallerTerminado:directDelivery,flujoTallerCompletado:directDelivery,
      historialAbonos:[{fecha:saleDate,hora:saleTime,monto:paidNow,metodo:data.method,notaAbono:'Primer Pago / Anticipo'}],
      items:data.items.map(item=>({...item,id:String(item.articuloId),categoriaId:String(articlesById.get(String(item.articuloId))?.categoria_id||''),precio:item.precio,
        descuentoPorcentaje:item.descuento,descuentoMonto:Number((item.precio*item.cantidad*item.descuento/100).toFixed(2))}))};
    res.status(201).json({ok:true,venta:sale});
  } catch(error) {
    await connection.rollback();
    if(error.statusCode)return res.status(error.statusCode).json({error:error.message});
    if(error.code==='ER_DUP_ENTRY')return res.status(409).json({error:'Ese folio de venta ya existe.'});
    next(error);
  } finally { connection.release(); }
});

router.post('/:id/payments', async (req, res, next) => {
  const saleId = Number(req.params.id);
  const amount = Number(req.body?.monto);
  const method = typeof req.body?.metodoPago === 'string' ? req.body.metodoPago.trim() : '';
  if (!Number.isSafeInteger(saleId) || saleId <= 0 || !Number.isFinite(amount) || amount <= 0 || amount > 10000000 || !method || method.length > 80)
    return res.status(400).json({ error: 'Venta, monto y método de pago no válidos.' });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [sales] = await connection.execute(
      'SELECT id,folio,sucursal_id,total,estado FROM ventas WHERE id=? FOR UPDATE', [saleId]
    );
    const sale = sales[0];
    if (!sale || !(await branchForUser(connection, req.authUser, sale.sucursal_id))) {
      await connection.rollback(); return res.status(404).json({ error: 'No se encontró la venta en una sucursal autorizada.' });
    }
    if (sale.estado === 'CANCELADA') { await connection.rollback(); return res.status(409).json({ error: 'No se pueden registrar abonos en una venta cancelada.' }); }
    const [paidRows] = await connection.execute(
      `SELECT COALESCE(SUM(CASE WHEN tipo='PAGO' THEN monto ELSE -monto END),0) pagado
       FROM venta_pagos WHERE venta_id=?`, [saleId]
    );
    const paid = Number(paidRows[0].pagado || 0);
    const rounded = Number(amount.toFixed(2));
    const balance = Number((Number(sale.total) - paid).toFixed(2));
    if (rounded > balance + 0.009) { await connection.rollback(); return res.status(409).json({ error: 'El abono supera el saldo pendiente.' }); }
    const movementId = await createCashMovement(connection, sale.sucursal_id, sale.id, sale.folio, rounded, method, req.authUser.id);
    await connection.execute(
      `INSERT INTO venta_pagos (venta_id,movimiento_caja_id,monto,metodo_pago,nota,tipo)
       VALUES (?,?,?,?,?,'PAGO')`, [sale.id,movementId,rounded,method,balance-rounded <= 0.009?'Liquidación total':'Abono parcial']
    );
    const newState = balance - rounded <= 0.009 ? 'PAGADA' : 'PARCIAL';
    await connection.execute('UPDATE ventas SET estado=? WHERE id=?', [newState, sale.id]);
    await connection.execute('INSERT INTO auditoria_eventos (sucursal_id,usuario_id,accion,detalle) VALUES (?,?,?,?)',
      [sale.sucursal_id,req.authUser.id,'Abono registrado',`Registró abono de $${rounded.toFixed(2)} a la venta ${sale.folio}.`]);
    await connection.commit();
    res.status(201).json({ ok: true, saldoPendiente: Number(Math.max(0,balance-rounded).toFixed(2)), estado: newState });
  } catch (error) { await connection.rollback(); next(error); } finally { connection.release(); }
});

router.post('/:id/cancel', async (req, res, next) => {
  const saleId = Number(req.params.id);
  const reason = typeof req.body?.motivo === 'string' ? req.body.motivo.trim() : '';
  const bank = req.body?.devolucionBancaria && typeof req.body.devolucionBancaria === 'object' ? req.body.devolucionBancaria : null;
  if (!Number.isSafeInteger(saleId) || saleId <= 0 || !reason || reason.length > 2000)
    return res.status(400).json({ error: 'Venta y motivo de cancelación válidos son obligatorios.' });
  if (bank && ['banco','cuenta','clabe','titular'].some(key => typeof bank[key] !== 'string' || !bank[key].trim()))
    return res.status(400).json({ error: 'Completa los cuatro datos bancarios para la devolución.' });
  if (bank && !(await hasRefundDetailsTable()))
    return res.status(503).json({ error: 'Aplica server/migrations/007_ventas_detalles_relacionales.sql para guardar los datos de devolución.' });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [sales] = await connection.execute(
      'SELECT id,folio,sucursal_id,estado,total FROM ventas WHERE id=? FOR UPDATE', [saleId]
    );
    const sale = sales[0];
    if (!sale || !(await branchForUser(connection, req.authUser, sale.sucursal_id))) {
      await connection.rollback(); return res.status(404).json({ error: 'No se encontró la venta en una sucursal autorizada.' });
    }
    if (sale.estado === 'CANCELADA') { await connection.rollback(); return res.status(409).json({ error: 'La venta ya está cancelada.' }); }
    const [sameDay] = await connection.execute('SELECT id FROM ventas WHERE id=? AND DATE(fecha)=CURDATE()', [saleId]);
    if (!sameDay.length) { await connection.rollback(); return res.status(409).json({ error: 'Solo se pueden cancelar notas del día de hoy.' }); }

    const [soldLots] = await connection.execute(
      `SELECT mid.articulo_id,mid.lote,ABS(mid.cantidad_cambio) cantidad,mid.costo_unitario
       FROM movimientos_inventario mi JOIN movimientos_inventario_detalles mid ON mid.movimiento_id=mi.id
       WHERE mi.venta_id=? AND mi.tipo='VENTA' AND mi.estado='CONFIRMADO' AND mid.cantidad_cambio<0 FOR UPDATE`, [saleId]
    );
    if (soldLots.length) {
      const [returnMovement] = await connection.execute(
        `INSERT INTO movimientos_inventario (tipo,estado,sucursal_origen_id,venta_id,usuario_id,motivo,referencia)
         VALUES ('DEVOLUCION','CONFIRMADO',?,?,?,'Reingreso por cancelación de venta',?)`,
        [sale.sucursal_id,sale.id,req.authUser.id,sale.folio]
      );
      for (const lot of soldLots) {
        const [existing] = await connection.execute(
          'SELECT id FROM existencias WHERE sucursal_id=? AND articulo_id=? AND lote=? ORDER BY id LIMIT 1 FOR UPDATE',
          [sale.sucursal_id,lot.articulo_id,lot.lote]
        );
        if (existing[0]) await connection.execute('UPDATE existencias SET cantidad=cantidad+? WHERE id=?',[lot.cantidad,existing[0].id]);
        else await connection.execute(
          'INSERT INTO existencias (sucursal_id,articulo_id,lote,cantidad,costo_promedio) VALUES (?,?,?,?,?)',
          [sale.sucursal_id,lot.articulo_id,lot.lote,lot.cantidad,lot.costo_unitario]
        );
        await connection.execute(
          `INSERT INTO movimientos_inventario_detalles (movimiento_id,sucursal_id,articulo_id,lote,cantidad_cambio,costo_unitario)
           VALUES (?,?,?,?,?,?)`, [returnMovement.insertId,sale.sucursal_id,lot.articulo_id,lot.lote,lot.cantidad,lot.costo_unitario]
        );
      }
    }

    const [originalPayments] = await connection.execute(
      "SELECT monto,metodo_pago FROM venta_pagos WHERE venta_id=? AND tipo='PAGO' ORDER BY id FOR UPDATE", [saleId]
    );
    for (const payment of originalPayments) {
      const amount = Number(payment.monto);
      const movementId = await createCashOutMovement(connection,sale.sucursal_id,sale.id,sale.folio,amount,payment.metodo_pago,req.authUser.id);
      await connection.execute(
        `INSERT INTO venta_pagos (venta_id,movimiento_caja_id,monto,metodo_pago,nota,tipo)
         VALUES (?,?,?,?,?,'DEVOLUCION')`, [saleId,movementId,amount,payment.metodo_pago,`Devolución por cancelación: ${reason}`]
      );
    }
    await connection.execute(
      `UPDATE ventas SET estado='CANCELADA',cancelada_en=NOW(),cancelada_por=?,motivo_cancelacion=?,
       estado_taller='Cancelado',estado_ruta='Cancelado' WHERE id=?`, [req.authUser.usuario,reason,saleId]
    );
    const [orders] = await connection.execute(
      `SELECT ot.id FROM ordenes_taller ot JOIN venta_detalles vd ON vd.id=ot.venta_detalle_id WHERE vd.venta_id=? FOR UPDATE`, [saleId]
    );
    for (const order of orders) {
      await connection.execute("UPDATE ordenes_taller SET estado='Cancelado' WHERE id=?", [order.id]);
      await connection.execute('INSERT INTO taller_eventos (orden_taller_id,usuario_id,estado,titulo,detalle) VALUES (?,?,?,?,?)',
        [order.id,req.authUser.id,'Cancelado','Orden cancelada',`Cancelada la venta ${sale.folio}.`]);
    }
    if (bank) {
      await connection.execute(
        `INSERT INTO venta_devoluciones_bancarias (venta_id,banco,numero_cuenta,clabe,titular,capturada_por)
         VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE banco=VALUES(banco),numero_cuenta=VALUES(numero_cuenta),
         clabe=VALUES(clabe),titular=VALUES(titular),capturada_por=VALUES(capturada_por),actualizada_en=NOW()`,
        [saleId,bank.banco.trim().slice(0,120),bank.cuenta.trim().slice(0,80),bank.clabe.trim().slice(0,30),bank.titular.trim().slice(0,180),req.authUser.id]
      );
    }
    await connection.execute('INSERT INTO auditoria_eventos (sucursal_id,usuario_id,accion,detalle) VALUES (?,?,?,?)',
      [sale.sucursal_id,req.authUser.id,'Venta cancelada',`Canceló la venta ${sale.folio}; motivo: ${reason}.`]);
    await connection.commit();
    res.json({ ok: true, ventaId: String(saleId), reembolso: Number(originalPayments.reduce((sum,row)=>sum+Number(row.monto),0).toFixed(2)) });
  } catch (error) { await connection.rollback(); next(error); } finally { connection.release(); }
});

router.put('/:id/refund-details', async (req, res, next) => {
  const saleId = Number(req.params.id);
  const bank = req.body?.devolucionBancaria;
  if (!Number.isSafeInteger(saleId) || saleId <= 0 || !bank || ['banco','cuenta','clabe','titular'].some(key => typeof bank[key] !== 'string' || !bank[key].trim()))
    return res.status(400).json({ error: 'Completa los datos bancarios de la devolución.' });
  if (!(await hasRefundDetailsTable())) return res.status(503).json({ error: 'Aplica server/migrations/007_ventas_detalles_relacionales.sql primero.' });
  try {
    const [sales] = await pool.execute('SELECT id,sucursal_id,estado FROM ventas WHERE id=?',[saleId]);
    if (!sales[0] || sales[0].estado !== 'CANCELADA' || !(await branchForUser(pool,req.authUser,sales[0].sucursal_id)))
      return res.status(404).json({ error: 'No se encontró una venta cancelada autorizada.' });
    await pool.execute(
      `INSERT INTO venta_devoluciones_bancarias (venta_id,banco,numero_cuenta,clabe,titular,capturada_por)
       VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE banco=VALUES(banco),numero_cuenta=VALUES(numero_cuenta),
       clabe=VALUES(clabe),titular=VALUES(titular),capturada_por=VALUES(capturada_por),actualizada_en=NOW()`,
      [saleId,bank.banco.trim().slice(0,120),bank.cuenta.trim().slice(0,80),bank.clabe.trim().slice(0,30),bank.titular.trim().slice(0,180),req.authUser.id]
    );
    res.json({ ok: true });
  } catch (error) { next(error); }
});

router.put('/:id/workshop-status', async (req, res, next) => {
  const saleId = Number(req.params.id);
  const state = typeof req.body?.estado === 'string' ? req.body.estado.trim() : '';
  if (!Number.isSafeInteger(saleId) || saleId <= 0 || state !== 'Entregado')
    return res.status(400).json({ error: 'La venta o el estado de taller no son válidos.' });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [sales] = await connection.execute(`SELECT id,folio,sucursal_id,estado,estado_taller,requiere_flujo_taller,total
      FROM ventas WHERE id=? FOR UPDATE`,[saleId]);
    const sale = sales[0];
    if (!sale || !(await branchForUser(connection,req.authUser,sale.sucursal_id))) {
      await connection.rollback(); return res.status(404).json({ error: 'No se encontró la venta en una sucursal autorizada.' });
    }
    if (sale.estado === 'CANCELADA') { await connection.rollback(); return res.status(409).json({ error: 'La orden pertenece a una venta cancelada.' }); }
    if (sale.estado_taller === 'Entregado') { await connection.rollback(); return res.status(409).json({ error: 'Esta venta ya fue marcada como entregada.' }); }
    const [paymentRows] = await connection.execute(`SELECT COALESCE(SUM(CASE WHEN tipo='PAGO' THEN monto ELSE -monto END),0) pagado
      FROM venta_pagos WHERE venta_id=?`,[saleId]);
    const saldoPendiente = Math.max(0,Number(sale.total)-Number(paymentRows[0]?.pagado||0));
    if (saldoPendiente > 0.009) { await connection.rollback(); return res.status(409).json({ error: `No se puede entregar: la venta tiene saldo pendiente de $${saldoPendiente.toFixed(2)}.` }); }
    if (sale.requiere_flujo_taller) {
      if (!['En Espera','Listo para Entrega','Pendiente de entrega','Terminado · En espera de envío a sucursal'].includes(sale.estado_taller)) {
        await connection.rollback(); return res.status(409).json({ error: 'El trabajo debe estar terminado en Taller antes de entregarse.' });
      }
      const [branches] = await connection.execute('SELECT es_matriz FROM sucursales WHERE id=?',[sale.sucursal_id]);
      const esMatriz = Boolean(branches[0]?.es_matriz);
      if (!esMatriz) {
        const [returns] = await connection.execute(`SELECT 1 FROM rutas r JOIN ruta_detalles rd ON rd.ruta_id=r.id
          WHERE r.tipo='Retorno Trabajo Terminado' AND r.estatus='RECIBIDA' AND rd.folio_referencia=?
            AND COALESCE(rd.sucursal_referencia_id,r.destino_id)=? LIMIT 1`,[sale.folio,sale.sucursal_id]);
        if (!returns.length) { await connection.rollback(); return res.status(409).json({ error: 'La ruta de regreso debe recibirse en la sucursal antes de entregar el trabajo.' }); }
      }
    }
    await connection.execute('UPDATE ventas SET estado_taller=? WHERE id=?',[state,saleId]);
    const [orders] = await connection.execute(
      `SELECT ot.id FROM ordenes_taller ot JOIN venta_detalles vd ON vd.id=ot.venta_detalle_id
       WHERE vd.venta_id=? FOR UPDATE`,[saleId]
    );
    for (const order of orders) {
      await connection.execute('UPDATE ordenes_taller SET estado=? WHERE id=?',[state,order.id]);
      await connection.execute('INSERT INTO taller_eventos (orden_taller_id,usuario_id,estado,titulo,detalle) VALUES (?,?,?,?,?)',
        [order.id,req.authUser.id,state,`Estado actualizado: ${state}`,`La venta ${sale.folio} cambió a ${state}.`]);
    }
    await connection.execute('INSERT INTO auditoria_eventos (sucursal_id,usuario_id,accion,detalle) VALUES (?,?,?,?)',
      [sale.sucursal_id,req.authUser.id,'Estado de taller actualizado',`Venta ${sale.folio}: ${state}.`]);
    await connection.commit();
    res.json({ ok: true, estado: state });
  } catch (error) { await connection.rollback(); next(error); } finally { connection.release(); }
});

module.exports = router;
