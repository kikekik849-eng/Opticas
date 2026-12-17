const express = require('express');
const pool = require('../db');
const { requireAuth, requireModule } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

function requireAnyModule(files) {
  return async (req, res, next) => {
    try {
      const marks = files.map(() => '?').join(',');
      const [rows] = await pool.execute(
        `SELECT 1 FROM usuarios_modulos um JOIN modulos m ON m.id = um.modulo_id
         WHERE um.usuario_id = ? AND m.archivo IN (${marks}) LIMIT 1`,
        [req.authUser.id, ...files]
      );
      if (!rows.length) return res.status(403).json({ error: 'No tienes permiso para este módulo.' });
      next();
    } catch (error) { next(error); }
  };
}

const stockAccess = requireAnyModule(['inventario.html', 'existencias.html', 'entrada_directa.html', 'ventas.html', 'etiquetado.html', 'rutas.html']);
const purchaseAccess = requireModule('inventario.html');
const adjustmentAccess = requireAnyModule(['existencias.html', 'entrada_directa.html', 'inventario.html']);

async function branchForUser(connection, user, branchId) {
  const [rows] = user.acceso_global_sucursales
    ? await connection.execute("SELECT id, nombre FROM sucursales WHERE id = ? AND estatus = 'Activa'", [branchId])
    : await connection.execute(
      `SELECT s.id, s.nombre FROM sucursales s JOIN usuarios_sucursales us ON us.sucursal_id = s.id
       WHERE us.usuario_id = ? AND s.id = ? AND s.estatus = 'Activa'`, [user.id, branchId]
    );
  return rows[0] || null;
}

const STOCK_SELECT = `SELECT e.id AS existencia_id, e.sucursal_id, e.articulo_id, e.lote,
  e.fecha_caducidad, e.cantidad, e.costo_promedio, a.sku, a.tipo, a.categoria_id, a.nombre,
  COALESCE(asuc.precio_venta, a.precio_venta) AS precio_venta,
  m.nombre AS marca, mo.nombre AS modelo, pd.tipo_lente, pd.linea_armazon,
  md.presentacion, s.nombre AS sucursal_nombre
  FROM existencias e JOIN articulos a ON a.id = e.articulo_id
  JOIN sucursales s ON s.id = e.sucursal_id
  LEFT JOIN articulos_sucursales asuc ON asuc.articulo_id = a.id AND asuc.sucursal_id = e.sucursal_id
  LEFT JOIN productos_detalle pd ON pd.articulo_id = a.id
  LEFT JOIN marcas m ON m.id = pd.marca_id
  LEFT JOIN modelos mo ON mo.id = pd.modelo_id
  LEFT JOIN medicamentos_detalle md ON md.articulo_id = a.id`;

router.get('/catalog', stockAccess, async (req, res, next) => {
  try {
    const branchId = typeof req.query.sucursalId === 'string' ? req.query.sucursalId.trim() : '';
    const branch = await branchForUser(pool, req.authUser, branchId);
    if (!branch) return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' });
    const [rows] = await pool.execute(
      `SELECT a.id, a.sku, a.categoria_id, pd.tipo_lente, pd.linea_armazon,
              m.id AS marca_id, m.nombre AS marca_nombre, mo.codigo AS modelo_codigo,
              mo.nombre AS modelo_nombre, COALESCE(asuc.precio_compra,a.precio_compra) precio_compra,
              COALESCE(asuc.precio_venta,a.precio_venta) precio_venta
       FROM articulos a JOIN productos_detalle pd ON pd.articulo_id = a.id
       JOIN marcas m ON m.id = pd.marca_id JOIN modelos mo ON mo.id = pd.modelo_id
       LEFT JOIN articulos_sucursales asuc ON asuc.articulo_id = a.id AND asuc.sucursal_id = ?
       WHERE a.tipo = 'PRODUCTO' AND a.activo = 1
         AND (asuc.activo = 1 OR EXISTS (SELECT 1 FROM existencias ex
           WHERE ex.articulo_id=a.id AND ex.sucursal_id=? AND ex.cantidad>0))
       ORDER BY m.nombre, mo.nombre`, [branchId, branchId]
    );
    res.json({ ok: true, sucursal: branch, productos: rows.map((row) => ({
      id: String(row.id), articuloId: String(row.id), sku: row.sku || '',
      tipo: String(row.categoria_id), tipoLente: row.tipo_lente || '',
      lineaArmazon: row.linea_armazon || '', marcaId: String(row.marca_id),
      marcaNombre: row.marca_nombre, modeloId: row.modelo_codigo || '', modeloNombre: row.modelo_nombre,
      precioCompra: Number(row.precio_compra), precioVenta: Number(row.precio_venta),
      sucursalId: branchId, sucursalNombre: branch.nombre, pausado: false
    })) });
  } catch (error) { next(error); }
});

router.get('/stock', stockAccess, async (req, res, next) => {
  try {
    const branchId = typeof req.query.sucursalId === 'string' ? req.query.sucursalId.trim() : '';
    const branch = await branchForUser(pool, req.authUser, branchId);
    if (!branch) return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' });
    const [labelColumns] = await pool.execute(`SELECT COUNT(*) total FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='etiquetas_guardadas'
        AND COLUMN_NAME IN ('codigo','sucursal_id','marca_id','modelo_id','lote','es_ajuste')`);
    const labelsAvailable = Number(labelColumns[0]?.total || 0) === 6;
    const barcodeSelect = labelsAvailable
      ? `(SELECT GROUP_CONCAT(DISTINCT eg.codigo SEPARATOR '|') FROM etiquetas_guardadas eg
           WHERE eg.sucursal_id=e.sucursal_id AND eg.marca_id=pd.marca_id AND eg.modelo_id=pd.modelo_id
             AND (eg.lote=e.lote OR eg.es_ajuste=1) AND eg.codigo IS NOT NULL) AS codigos_etiqueta`
      : 'NULL AS codigos_etiqueta';
    const stockSelect = STOCK_SELECT.replace('SELECT e.id AS existencia_id,', `SELECT ${barcodeSelect}, e.id AS existencia_id,`);
    const [rows] = await pool.execute(`${stockSelect} WHERE e.sucursal_id = ? ORDER BY a.nombre, e.lote`, [branchId]);
    res.json({ ok: true, sucursal: branch, existencias: rows.map((row) => ({
      id: String(row.existencia_id), articuloId: String(row.articulo_id), sku: row.sku || '',
      codigosEtiqueta: row.codigos_etiqueta ? String(row.codigos_etiqueta).split('|').filter(Boolean) : [],
      tipoArticulo: row.tipo, tipo: String(row.categoria_id || row.tipo), nombre: row.nombre,
      marca: row.marca || '', modelo: row.modelo || row.nombre, tipoLente: row.tipo_lente || '',
      lineaArmazon: row.linea_armazon || '', presentacion: row.presentacion || '',
      lote: row.lote, fechaCaducidad: row.fecha_caducidad, cantidad: Number(row.cantidad),
      costo: Number(row.costo_promedio), precioVenta: Number(row.precio_venta),
      sucursalId: row.sucursal_id, sucursalNombre: row.sucursal_nombre
    })) });
  } catch (error) { next(error); }
});

router.get('/movements', stockAccess, async (req, res, next) => {
  try {
    const branchId = typeof req.query.sucursalId === 'string' ? req.query.sucursalId.trim() : '';
    const branch = await branchForUser(pool, req.authUser, branchId);
    if (!branch) return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' });
    const [rows] = await pool.execute(
      `SELECT mi.id, mi.tipo, mi.fecha, mi.motivo, mi.referencia, u.usuario,
              s.nombre AS sucursal_nombre, mid.articulo_id,
              mid.lote, mid.cantidad_cambio, mid.costo_unitario, a.sku, a.nombre,
              m.nombre AS marca, mo.nombre AS modelo
       FROM movimientos_inventario mi JOIN movimientos_inventario_detalles mid ON mid.movimiento_id = mi.id
       JOIN articulos a ON a.id = mid.articulo_id
       LEFT JOIN productos_detalle pd ON pd.articulo_id = a.id
       LEFT JOIN marcas m ON m.id = pd.marca_id LEFT JOIN modelos mo ON mo.id = pd.modelo_id
       LEFT JOIN usuarios u ON u.id = mi.usuario_id
       JOIN sucursales s ON s.id = mid.sucursal_id
       WHERE mid.sucursal_id = ? ORDER BY mi.fecha DESC, mi.id DESC LIMIT 500`, [branchId]
    );
    res.json({ ok: true, movimientos: rows.map((row) => ({
      id: String(row.id), tipo: row.tipo, fecha: row.fecha, motivo: row.motivo || '',
      usuario: row.usuario || 'Sistema', sucursalNombre: row.sucursal_nombre,
      referencia: row.referencia || '', articuloId: String(row.articulo_id), sku: row.sku || '',
      nombre: row.nombre, marca: row.marca || '', modelo: row.modelo || row.nombre,
      lote: row.lote, cantidad: Number(row.cantidad_cambio), costo: Number(row.costo_unitario)
    })) });
  } catch (error) { next(error); }
});

router.get('/purchases', purchaseAccess, async (req, res, next) => {
  try {
    const branchId = typeof req.query.sucursalId === 'string' ? req.query.sucursalId.trim() : '';
    const branch = await branchForUser(pool, req.authUser, branchId);
    if (!branch) return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' });
    const [rows] = await pool.execute(
      `SELECT c.id, c.tipo_entrada, c.folio_proveedor, c.fecha,
              DATE_FORMAT(c.fecha,'%Y-%m-%d') fecha_iso,
              DATE_FORMAT(c.creado_en,'%Y-%m-%d %H:%i:%s') fecha_registro,
              c.estado, c.subtotal,
              c.impuestos, c.total, c.observaciones, c.creado_en, p.nombre AS proveedor,
              s.nombre AS sucursal_nombre
       FROM compras c JOIN proveedores p ON p.id = c.proveedor_id
       JOIN sucursales s ON s.id = c.sucursal_id
       WHERE c.sucursal_id = ? ORDER BY c.fecha DESC, c.id DESC LIMIT 300`, [branchId]
    );
    const ids = rows.map((row) => row.id);
    let itemsByPurchase = {};
    if (ids.length) {
      const placeholders = ids.map(() => '?').join(',');
      const [items] = await pool.execute(
        `SELECT cd.compra_id, cd.articulo_id, cd.descripcion_snapshot, cd.cantidad,
                cd.costo_unitario, cd.total_linea, cd.lote, cd.fecha_caducidad,
                cd.iva_porcentaje, a.sku, m.nombre AS marca, mo.nombre AS modelo,
                COALESCE(asuc.precio_venta, a.precio_venta) AS precio_venta
         FROM compra_detalles cd JOIN articulos a ON a.id = cd.articulo_id
         LEFT JOIN productos_detalle pd ON pd.articulo_id = a.id
         LEFT JOIN marcas m ON m.id = pd.marca_id LEFT JOIN modelos mo ON mo.id = pd.modelo_id
         JOIN compras c ON c.id = cd.compra_id
         LEFT JOIN articulos_sucursales asuc ON asuc.articulo_id = a.id AND asuc.sucursal_id = c.sucursal_id
         WHERE cd.compra_id IN (${placeholders}) ORDER BY cd.id`, ids
      );
      for (const item of items) {
        itemsByPurchase[item.compra_id] ||= [];
        itemsByPurchase[item.compra_id].push({
          articuloId: String(item.articulo_id), sku: item.sku || '',
          descripcion: item.descripcion_snapshot, marca: item.marca || '', modelo: item.modelo || item.descripcion_snapshot,
          cantidad: Number(item.cantidad), costo: Number(item.costo_unitario), total: Number(item.total_linea),
          precioVenta: Number(item.precio_venta || 0),
          lote: item.lote, fechaCaducidad: item.fecha_caducidad, iva: Number(item.iva_porcentaje)
        });
      }
    }
    res.json({ ok: true, compras: rows.map((row) => ({
      id: String(row.id), tipoEntrada: row.tipo_entrada, folio: row.folio_proveedor,
      fecha: row.fecha_iso, fechaRegistro: row.fecha_registro || '', estado: row.estado, proveedor: row.proveedor,
      subtotal: Number(row.subtotal), impuestos: Number(row.impuestos), total: Number(row.total),
      comentarios: row.observaciones || '', sucursalId: branchId,
      sucursalNombre: row.sucursal_nombre, items: itemsByPurchase[row.id] || []
    })) });
  } catch (error) { next(error); }
});

function parsePurchase(body = {}) {
  const proveedor = typeof body.proveedor === 'string' ? body.proveedor.trim() : '';
  const folio = typeof body.folio === 'string' ? body.folio.trim().toUpperCase() : '';
  const fecha = typeof body.fecha === 'string' ? body.fecha : '';
  const tipoEntrada = typeof body.tipoEntrada === 'string' ? body.tipoEntrada.trim() : '';
  const comentarios = typeof body.comentarios === 'string' ? body.comentarios.trim() : '';
  const sucursalId = typeof body.sucursalId === 'string' ? body.sucursalId.trim() : '';
  const items = Array.isArray(body.items) ? body.items : [];
  if (!proveedor || proveedor.length > 180) return { error: 'El proveedor es obligatorio y no debe superar 180 caracteres.' };
  if (!folio || folio.length > 100) return { error: 'El folio del proveedor es obligatorio y no debe superar 100 caracteres.' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || Number.isNaN(Date.parse(`${fecha}T00:00:00`))) return { error: 'La fecha de compra no es válida.' };
  if (!sucursalId || sucursalId.length > 32) return { error: 'Selecciona una sucursal válida.' };
  if (!items.length || items.length > 500) return { error: 'La compra debe incluir entre 1 y 500 partidas.' };
  const normalized = [];
  for (const item of items) {
    const articuloId = Number(item.articuloId);
    const cantidad = Number(item.cantidad);
    const costo = Number(item.costo);
    const iva = Number(item.iva || 0);
    const precioVenta = Number(item.precioVenta || 0);
    const lote = typeof item.lote === 'string' ? item.lote.trim().toUpperCase() : '';
    if (!Number.isSafeInteger(articuloId) || articuloId <= 0 || !Number.isFinite(cantidad) || cantidad <= 0 || cantidad > 999999999 || !Number.isFinite(costo) || costo < 0 || !Number.isFinite(iva) || iva < 0 || iva > 100 || !Number.isFinite(precioVenta) || precioVenta < 0 || !lote || lote.length > 100) {
      return { error: 'Una partida tiene artículo, cantidad, costo, impuesto, precio o lote inválido.' };
    }
    normalized.push({ articuloId, cantidad, costo: Number(costo.toFixed(2)), iva: Number(iva.toFixed(3)), precioVenta: Number(precioVenta.toFixed(2)), lote,
      fechaCaducidad: item.fechaCaducidad || null,
      descripcion: typeof item.descripcion === 'string' ? item.descripcion.trim().slice(0, 255) : '' });
  }
  const subtotal = normalized.reduce((sum, item) => sum + item.cantidad * item.costo, 0);
  const impuestos = normalized.reduce((sum, item) => sum + item.cantidad * item.costo * item.iva / 100, 0);
  return { data: { proveedor, folio, fecha, tipoEntrada: tipoEntrada.slice(0, 80) || 'FACTURA', comentarios: comentarios.slice(0, 60000), sucursalId, items: normalized,
    subtotal: Number(subtotal.toFixed(2)), impuestos: Number(impuestos.toFixed(2)), total: Number((subtotal + impuestos).toFixed(2)) } };
}

async function addStock(connection, branchId, item, sign = 1) {
  const [rows] = await connection.execute(
    'SELECT id, cantidad, costo_promedio, fecha_caducidad FROM existencias WHERE sucursal_id = ? AND articulo_id = ? AND lote = ? FOR UPDATE',
    [branchId, item.articuloId, item.lote]
  );
  const change = item.cantidad * sign;
  if (rows.length) {
    const row = rows[0];
    const newQuantity = Number(row.cantidad) + change;
    if (newQuantity < 0) return { error: `La existencia del lote ${item.lote} no puede quedar negativa.` };
    const newCost = newQuantity > 0 && sign > 0
      ? ((Number(row.cantidad) * Number(row.costo_promedio)) + (item.cantidad * item.costo)) / newQuantity
      : Number(row.costo_promedio);
    await connection.execute(
      'UPDATE existencias SET cantidad = ?, costo_promedio = ?, fecha_caducidad = COALESCE(?, fecha_caducidad) WHERE id = ?',
      [newQuantity, Number(newCost.toFixed(2)), item.fechaCaducidad, row.id]
    );
  } else {
    if (change < 0) return { error: `No existe el lote ${item.lote} para realizar una salida.` };
    await connection.execute(
      'INSERT INTO existencias (sucursal_id, articulo_id, lote, fecha_caducidad, cantidad, costo_promedio) VALUES (?, ?, ?, ?, ?, ?)',
      [branchId, item.articuloId, item.lote, item.fechaCaducidad, change, item.costo]
    );
  }
  return {};
}

router.post('/purchases', purchaseAccess, async (req, res, next) => {
  const { data, error } = parsePurchase(req.body);
  if (error) return res.status(400).json({ error });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const branch = await branchForUser(connection, req.authUser, data.sucursalId);
    if (!branch) { await connection.rollback(); return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' }); }
    const subtotalSent = Number(req.body.subtotal);
    const taxesSent = Number(req.body.impuestos);
    if ((Number.isFinite(subtotalSent) && Math.abs(subtotalSent - data.subtotal) > 0.01
       || Number.isFinite(taxesSent) && Math.abs(taxesSent - data.impuestos) > 0.01)
       && !data.comentarios) {
      await connection.rollback();
      return res.status(400).json({ error: 'Las cantidades del encabezado no coinciden. Agrega observaciones para confirmar la diferencia.' });
    }
    const [suppliers] = await connection.execute('SELECT id FROM proveedores WHERE nombre = ? AND activo = 1 LIMIT 1 FOR UPDATE', [data.proveedor]);
    let supplierId = suppliers[0]?.id;
    if (!supplierId) {
      const [supplier] = await connection.execute('INSERT INTO proveedores (nombre) VALUES (?)', [data.proveedor]);
      supplierId = supplier.insertId;
    }
    const [purchase] = await connection.execute(
      `INSERT INTO compras (sucursal_id, proveedor_id, folio_proveedor, fecha, estado,
       subtotal, impuestos, total, tipo_entrada, observaciones, usuario_id)
       VALUES (?, ?, ?, ?, 'RECIBIDA', ?, ?, ?, ?, ?, ?)`,
      [data.sucursalId, supplierId, data.folio, data.fecha, data.subtotal, data.impuestos, data.total, data.tipoEntrada, data.comentarios || null, req.authUser.id]
    );
    const [movement] = await connection.execute(
      `INSERT INTO movimientos_inventario (tipo, estado, sucursal_destino_id, compra_id, usuario_id,
       motivo, referencia) VALUES ('COMPRA', 'CONFIRMADO', ?, ?, ?, ?, ?)`,
      [data.sucursalId, purchase.insertId, req.authUser.id, `Entrada de ${data.tipoEntrada}`, data.folio]
    );
    for (const item of data.items) {
      const [articles] = await connection.execute(
        "SELECT a.id, a.nombre, a.tipo FROM articulos a WHERE a.id = ? AND a.tipo <> 'SERVICIO' AND a.activo = 1 FOR UPDATE",
        [item.articuloId]
      );
      if (!articles.length) throw Object.assign(new Error('Una partida apunta a un artículo inactivo o no disponible.'), { statusCode: 400 });
      const description = item.descripcion || articles[0].nombre;
      const base = Number((item.cantidad * item.costo).toFixed(2));
      await connection.execute(
        `INSERT INTO compra_detalles (compra_id, articulo_id, descripcion_snapshot, cantidad,
         costo_unitario, total_linea, lote, fecha_caducidad, iva_porcentaje)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [purchase.insertId, item.articuloId, description, item.cantidad, item.costo, base, item.lote, item.fechaCaducidad, item.iva]
      );
      const stockResult = await addStock(connection, data.sucursalId, item, 1);
      if (stockResult.error) throw Object.assign(new Error(stockResult.error), { statusCode: 400 });
      await connection.execute(
        `INSERT INTO movimientos_inventario_detalles (movimiento_id, sucursal_id, articulo_id, lote, cantidad_cambio, costo_unitario)
         VALUES (?, ?, ?, ?, ?, ?)`, [movement.insertId, data.sucursalId, item.articuloId, item.lote, item.cantidad, item.costo]
      );
      await connection.execute(
        `INSERT INTO articulos_sucursales (articulo_id, sucursal_id, precio_compra, precio_venta, activo)
         VALUES (?, ?, ?, ?, 1) ON DUPLICATE KEY UPDATE precio_compra = VALUES(precio_compra), precio_venta = IF(VALUES(precio_venta) > 0, VALUES(precio_venta), precio_venta)`,
        [item.articuloId, data.sucursalId, item.costo, item.precioVenta]
      );
    }
    await connection.execute(
      'INSERT INTO auditoria_eventos (sucursal_id, usuario_id, accion, detalle) VALUES (?, ?, ?, ?)',
      [data.sucursalId, req.authUser.id, 'Compra recibida', `Registró la compra ${data.folio} de ${data.proveedor} por $${data.total.toFixed(2)} en ${branch.nombre}.`]
    );
    await connection.commit();
    res.status(201).json({ ok: true, id: String(purchase.insertId), subtotal: data.subtotal, impuestos: data.impuestos, total: data.total });
  } catch (err) {
    await connection.rollback();
    if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Ya existe una compra con ese proveedor y folio.' });
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  } finally { connection.release(); }
});

router.post('/adjustments', adjustmentAccess, async (req, res, next) => {
  const branchId = typeof req.body?.sucursalId === 'string' ? req.body.sucursalId.trim() : '';
  const articleId = Number(req.body?.articuloId);
  const qty = Number(req.body?.cantidadCambio);
  const cost = Number(req.body?.costo || 0);
  const salePrice = req.body?.precioVenta === undefined ? null : Number(req.body.precioVenta);
  const lote = typeof req.body?.lote === 'string' ? req.body.lote.trim().toUpperCase() : '';
  const reason = typeof req.body?.motivo === 'string' ? req.body.motivo.trim() : '';
  if (!Number.isSafeInteger(articleId) || articleId <= 0 || !Number.isFinite(qty) || qty === 0 || Math.abs(qty) > 999999999 || !Number.isFinite(cost) || cost < 0 || !lote || lote.length > 100 || !reason || reason.length > 255) {
    return res.status(400).json({ error: 'Artículo, cantidad distinta de cero, costo, lote y motivo son obligatorios y válidos.' });
  }
  if (salePrice !== null && (!Number.isFinite(salePrice) || salePrice < 0 || salePrice > 999999999)) {
    return res.status(400).json({ error: 'El precio de venta no es válido.' });
  }
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const branch = await branchForUser(connection, req.authUser, branchId);
    if (!branch) { await connection.rollback(); return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' }); }
    const [articles] = await connection.execute("SELECT id FROM articulos WHERE id = ? AND tipo <> 'SERVICIO' AND activo = 1 FOR UPDATE", [articleId]);
    if (!articles.length) { await connection.rollback(); return res.status(404).json({ error: 'No se encontró el artículo activo.' }); }
    const item = { articuloId: articleId, cantidad: Math.abs(qty), costo: Number(cost.toFixed(2)), lote,
      fechaCaducidad: req.body.fechaCaducidad || null };
    const result = await addStock(connection, branchId, item, qty > 0 ? 1 : -1);
    if (result.error) { await connection.rollback(); return res.status(400).json({ error: result.error }); }
    if (qty > 0 && salePrice !== null) {
      await connection.execute(
        `INSERT INTO articulos_sucursales (articulo_id, sucursal_id, precio_compra, precio_venta, activo)
         VALUES (?, ?, ?, ?, 1) ON DUPLICATE KEY UPDATE precio_compra = VALUES(precio_compra),
         precio_venta = IF(VALUES(precio_venta) > 0, VALUES(precio_venta), precio_venta)`,
        [articleId, branchId, cost, Number(salePrice.toFixed(2))]
      );
    }
    const [movement] = await connection.execute(
      `INSERT INTO movimientos_inventario (tipo, estado, sucursal_origen_id, sucursal_destino_id, usuario_id, motivo, referencia)
       VALUES ('AJUSTE', 'CONFIRMADO', ?, ?, ?, ?, ?)`,
      [qty < 0 ? branchId : null, qty > 0 ? branchId : null, req.authUser.id, reason, typeof req.body.referencia === 'string' ? req.body.referencia.slice(0, 120) : null]
    );
    await connection.execute(
      `INSERT INTO movimientos_inventario_detalles (movimiento_id, sucursal_id, articulo_id, lote, cantidad_cambio, costo_unitario)
       VALUES (?, ?, ?, ?, ?, ?)`, [movement.insertId, branchId, articleId, lote, qty, cost]
    );
    await connection.execute(
      'INSERT INTO auditoria_eventos (sucursal_id, usuario_id, accion, detalle) VALUES (?, ?, ?, ?)',
      [branchId, req.authUser.id, 'Ajuste de inventario', `${reason}; artículo ${articleId}, lote ${lote}, cambio ${qty}.`]
    );
    await connection.commit();
    res.status(201).json({ ok: true, movimientoId: String(movement.insertId) });
  } catch (error) {
    await connection.rollback();
    next(error);
  } finally { connection.release(); }
});

router.post('/adjustments/batch', adjustmentAccess, async (req, res, next) => {
  const branchId = typeof req.body?.sucursalId === 'string' ? req.body.sucursalId.trim() : '';
  const reason = typeof req.body?.motivo === 'string' ? req.body.motivo.trim() : '';
  const reference = typeof req.body?.referencia === 'string' ? req.body.referencia.trim().slice(0, 120) : '';
  const adjustments = Array.isArray(req.body?.ajustes) ? req.body.ajustes : [];
  if (!branchId || !reason || reason.length > 255 || !adjustments.length || adjustments.length > 500) {
    return res.status(400).json({ error: 'Sucursal, motivo y al menos un ajuste válido son obligatorios.' });
  }
  const normalized = [];
  for (const adjustment of adjustments) {
    const articuloId = Number(adjustment.articuloId);
    const cantidadCambio = Number(adjustment.cantidadCambio);
    const costo = Number(adjustment.costo || 0);
    const lote = typeof adjustment.lote === 'string' ? adjustment.lote.trim().toUpperCase() : '';
    const precioVenta = adjustment.precioVenta === undefined ? null : Number(adjustment.precioVenta);
    if (!Number.isSafeInteger(articuloId) || articuloId <= 0 || !Number.isFinite(cantidadCambio) || cantidadCambio === 0
      || Math.abs(cantidadCambio) > 999999999 || !Number.isFinite(costo) || costo < 0 || !lote || lote.length > 100
      || (precioVenta !== null && (!Number.isFinite(precioVenta) || precioVenta < 0 || precioVenta > 999999999))) {
      return res.status(400).json({ error: 'Una partida del ajuste tiene artículo, lote, cantidad o costo inválido.' });
    }
    normalized.push({ articuloId, cantidadCambio, costo: Number(costo.toFixed(2)), lote, precioVenta,
      fechaCaducidad: adjustment.fechaCaducidad || null });
  }
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const branch = await branchForUser(connection, req.authUser, branchId);
    if (!branch) { await connection.rollback(); return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' }); }
    const [movement] = await connection.execute(
      `INSERT INTO movimientos_inventario (tipo, estado, sucursal_origen_id, sucursal_destino_id, usuario_id, motivo, referencia)
       VALUES ('AJUSTE', 'CONFIRMADO', ?, ?, ?, ?, ?)`,
      [null, null, req.authUser.id, reason, reference || null]
    );
    for (const adjustment of normalized) {
      const [articles] = await connection.execute(
        "SELECT id FROM articulos WHERE id = ? AND tipo <> 'SERVICIO' AND activo = 1 FOR UPDATE", [adjustment.articuloId]
      );
      if (!articles.length) throw Object.assign(new Error('Un artículo del ajuste está inactivo o no existe.'), { statusCode: 400 });
      const stockItem = { ...adjustment, cantidad: Math.abs(adjustment.cantidadCambio) };
      const result = await addStock(connection, branchId, stockItem, adjustment.cantidadCambio > 0 ? 1 : -1);
      if (result.error) throw Object.assign(new Error(result.error), { statusCode: 400 });
      if (adjustment.cantidadCambio > 0 && adjustment.precioVenta !== null) {
        await connection.execute(
          `INSERT INTO articulos_sucursales (articulo_id, sucursal_id, precio_compra, precio_venta, activo)
           VALUES (?, ?, ?, ?, 1) ON DUPLICATE KEY UPDATE precio_compra = VALUES(precio_compra),
           precio_venta = IF(VALUES(precio_venta) > 0, VALUES(precio_venta), precio_venta)`,
          [adjustment.articuloId, branchId, adjustment.costo, Number(adjustment.precioVenta.toFixed(2))]
        );
      }
      await connection.execute(
        `INSERT INTO movimientos_inventario_detalles (movimiento_id, sucursal_id, articulo_id, lote, cantidad_cambio, costo_unitario)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [movement.insertId, branchId, adjustment.articuloId, adjustment.lote, adjustment.cantidadCambio, adjustment.costo]
      );
    }
    await connection.execute(
      'INSERT INTO auditoria_eventos (sucursal_id, usuario_id, accion, detalle) VALUES (?, ?, ?, ?)',
      [branchId, req.authUser.id, 'Ajuste de inventario', `${reason}; ${normalized.length} partidas; referencia ${reference || movement.insertId}.`]
    );
    await connection.commit();
    res.status(201).json({ ok: true, movimientoId: String(movement.insertId), partidas: normalized.length });
  } catch (error) {
    await connection.rollback();
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    next(error);
  } finally { connection.release(); }
});

module.exports = router;
