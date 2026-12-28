const express = require('express');
const pool = require('../db');
const { requireAuth, requireModule } = require('../middleware/auth');
const { operationDateTime } = require('../helpers/operation-time');

const router = express.Router();
router.use(requireAuth, requireModule('ventas.html'));
let gastoAnulacionDisponible;

async function hasExpenseCancellationSchema() {
  if (gastoAnulacionDisponible !== undefined) return gastoAnulacionDisponible;
  const [rows] = await pool.execute(
    `SELECT COUNT(*) AS total FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='gastos' AND COLUMN_NAME='estado'`
  );
  gastoAnulacionDisponible = Number(rows[0].total) > 0;
  return gastoAnulacionDisponible;
}

async function authorizedBranch(connection, user, branchId) {
  const [rows] = user.acceso_global_sucursales
    ? await connection.execute("SELECT id,nombre FROM sucursales WHERE id=? AND estatus='Activa'", [branchId])
    : await connection.execute(
      `SELECT s.id,s.nombre FROM sucursales s JOIN usuarios_sucursales us ON us.sucursal_id=s.id
       WHERE us.usuario_id=? AND s.id=? AND s.estatus='Activa'`, [user.id, branchId]
    );
  return rows[0] || null;
}

async function ensureCashBox(connection, branchId) {
  const [rows] = await connection.execute(
    'SELECT id FROM cajas WHERE sucursal_id=? AND activa=1 ORDER BY id LIMIT 1 FOR UPDATE', [branchId]
  );
  if (rows[0]) return rows[0].id;
  const [created] = await connection.execute(
    "INSERT INTO cajas (sucursal_id,codigo,nombre,activa) VALUES (?,'CAJA-01','Caja general',1)", [branchId]
  );
  return created.insertId;
}

async function ensureOpenClose(connection, cashId) {
  const [rows] = await connection.execute(
    "SELECT id FROM caja_cierres WHERE caja_id=? AND estado='ABIERTO' ORDER BY id DESC LIMIT 1 FOR UPDATE", [cashId]
  );
  if (rows[0]) return rows[0].id;
  const [created] = await connection.execute(
    "INSERT INTO caja_cierres (caja_id,inicio,efectivo_esperado,estado) VALUES (?,NOW(),0,'ABIERTO')", [cashId]
  );
  return created.insertId;
}

// El saldo de la sucursal incluye cortes abiertos y cerrados.
// Al retirar, leer el saldo vigente después de bloquear la caja.
async function accumulatedCash(connection, branchId, lock = false) {
  const [rows] = await connection.execute(
    `SELECT COALESCE(SUM(CASE WHEN cm.tipo='ENTRADA' THEN cm.monto
              WHEN cm.tipo='SALIDA' AND COALESCE(cm.referencia_tipo,'')<>'RETIRO' THEN -cm.monto
              ELSE 0 END),0) AS neto,
            COALESCE(SUM(CASE WHEN cm.tipo='SALIDA' AND cm.referencia_tipo='RETIRO' THEN cm.monto ELSE 0 END),0) AS retiros
     FROM cajas c JOIN caja_movimientos cm ON cm.caja_id=c.id
     WHERE c.sucursal_id=? AND LOWER(cm.metodo_pago) LIKE '%efectivo%'
     ${lock ? 'FOR UPDATE' : ''}`, [branchId]
  );
  const net = Math.round(Number(rows[0].neto) * 100);
  const withdrawn = Math.round(Number(rows[0].retiros) * 100);
  return { totalAcumuladoEfectivo: net / 100, totalRetiradoActual: withdrawn / 100,
    disponible: Math.max(0, net - withdrawn) / 100 };
}

async function cashAvailable(connection, closeId) {
  const [rows] = await connection.execute(
    `SELECT COALESCE(SUM(CASE WHEN tipo='ENTRADA' AND LOWER(COALESCE(metodo_pago,'')) LIKE '%efectivo%' THEN monto
                              WHEN tipo='SALIDA' AND COALESCE(referencia_tipo,'')<>'RETIRO' THEN -monto ELSE 0 END),0) AS disponible
     FROM caja_movimientos WHERE cierre_id=?`, [closeId]
  );
  return Number(rows[0].disponible || 0);
}

function emptyCategoryBreakdown() {
  return [
    { categoria: 'Armazones', unidades: 0, importe: 0 },
    { categoria: 'Micas', unidades: 0, importe: 0 },
    { categoria: 'Lentes de contacto', unidades: 0, importe: 0 },
    { categoria: 'Accesorios', unidades: 0, importe: 0 },
    { categoria: 'Medicamentos', unidades: 0, importe: 0 },
    { categoria: 'Consultas', unidades: 0, importe: 0 },
    { categoria: 'Servicios', unidades: 0, importe: 0 },
    { categoria: 'Otros', unidades: 0, importe: 0 }
  ];
}

function categoryForSaleLine(row) {
  const type = String(row.tipo_producto || row.tipo_articulo || '').trim().toUpperCase();
  const category = String(row.categoria_nombre || '').trim().toLowerCase();
  const description = String(row.descripcion_snapshot || '').trim().toLowerCase();
  if (type === 'MICA') return 'Micas';
  if (type === 'MEDICAMENTO') return 'Medicamentos';
  if (type === 'SERVICIO') return description.includes('consulta') ? 'Consultas' : 'Servicios';
  if (category.includes('armazon') || category.includes('armazón')) return 'Armazones';
  if (category.includes('accesorio')) return 'Accesorios';
  if (category.includes('contacto') || category.includes('lente')) return 'Lentes de contacto';
  return 'Otros';
}

async function loadClosureSalesDetails(connection, closureIds) {
  const retirosByClosure = new Map();
  const abonosByClosure = new Map();
  const foliosByClosure = new Map();
  const categoriesByClosure = new Map();
  if (!closureIds.length) return { foliosByClosure, categoriesByClosure, abonosByClosure, retirosByClosure };
  const marks = closureIds.map(() => '?').join(',');
  const [retiros] = await connection.execute(
    `SELECT cm.cierre_id, r.folio, TIME_FORMAT(COALESCE(r.fecha,cm.fecha),'%H:%i') AS hora,
            cm.monto, r.realizado_por
     FROM caja_movimientos cm LEFT JOIN retiros_caja r ON r.caja_movimiento_id=cm.id
     WHERE cm.cierre_id IN (${marks}) AND cm.tipo='SALIDA' AND cm.referencia_tipo='RETIRO'
     ORDER BY cm.cierre_id,cm.fecha,cm.id`, closureIds
  );
  for (const row of retiros) {
    const key = String(row.cierre_id);
    if (!retirosByClosure.has(key)) retirosByClosure.set(key, []);
    retirosByClosure.get(key).push({
      folio: row.folio, hora: row.hora, monto: Number(row.monto), realizadoPor: row.realizado_por
    });
  }
  const [abonos] = await connection.execute(
    `SELECT cm.cierre_id, v.folio, TIME_FORMAT(cm.fecha,'%H:%i') AS hora,
            cm.metodo_pago AS metodo, cm.monto
     FROM caja_movimientos cm JOIN ventas v ON v.id=cm.referencia_id
     WHERE cm.cierre_id IN (${marks}) AND cm.tipo='ENTRADA' AND cm.referencia_tipo='VENTA'
       AND DATE(v.fecha)<DATE(cm.fecha) AND cm.monto>0
     ORDER BY cm.fecha,cm.id`, closureIds
  );
  for (const row of abonos) {
    const key = String(row.cierre_id);
    if (!abonosByClosure.has(key)) abonosByClosure.set(key, []);
    abonosByClosure.get(key).push({ folio: row.folio, hora: row.hora, metodo: row.metodo, monto: Number(row.monto) });
  }
  const [refunds] = await connection.execute(
    `SELECT cm.cierre_id,v.folio,SUM(cm.monto) AS monto,
            GROUP_CONCAT(DISTINCT cm.metodo_pago ORDER BY cm.metodo_pago SEPARATOR ', ') AS metodos
     FROM caja_movimientos cm JOIN ventas v ON v.id=cm.referencia_id
     WHERE cm.cierre_id IN (${marks}) AND cm.tipo='SALIDA' AND cm.referencia_tipo='DEVOLUCION'
     GROUP BY cm.cierre_id,v.id,v.folio ORDER BY cm.cierre_id,v.folio`, closureIds
  );
  for (const row of refunds) {
    const list = foliosByClosure.get(String(row.cierre_id)) || [];
    list.push({ folio: row.folio, monto: Number(row.monto), metodos: row.metodos || '' });
    foliosByClosure.set(String(row.cierre_id), list);
  }
  const [lines] = await connection.execute(
    `SELECT scope.cierre_id,scope.venta_id,scope.cobrado_neto,scope.factor_unidades,
            vd.tipo_articulo,vd.descripcion_snapshot,vd.cantidad,vd.total_linea,
            a.tipo AS tipo_producto,ca.nombre AS categoria_nombre
     FROM (
       SELECT cm.cierre_id,cm.referencia_id AS venta_id,
              SUM(CASE WHEN cm.tipo='ENTRADA' AND cm.referencia_tipo='VENTA'
                            AND (LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%efectivo%' OR LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%tarjeta%' OR LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%transfer%') THEN cm.monto
                       WHEN cm.tipo='SALIDA' AND cm.referencia_tipo='DEVOLUCION'
                            AND (LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%efectivo%' OR LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%tarjeta%' OR LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%transfer%') THEN -cm.monto ELSE 0 END) AS cobrado_neto,
              MAX(CASE WHEN cm.tipo='ENTRADA' AND cm.referencia_tipo='VENTA' AND vp.tipo='PAGO' AND vp.nota='Pago inicial / anticipo' THEN 1 ELSE 0 END)
                - MAX(CASE WHEN cm.tipo='SALIDA' AND cm.referencia_tipo='DEVOLUCION' THEN 1 ELSE 0 END) AS factor_unidades
       FROM caja_movimientos cm LEFT JOIN venta_pagos vp ON vp.movimiento_caja_id=cm.id
       WHERE cm.cierre_id IN (${marks}) AND cm.referencia_tipo IN ('VENTA','DEVOLUCION')
       GROUP BY cm.cierre_id,cm.referencia_id
     ) scope
     JOIN ventas v ON v.id=scope.venta_id
     JOIN venta_detalles vd ON vd.venta_id=v.id
     LEFT JOIN articulos a ON a.id=vd.articulo_id
     LEFT JOIN categorias_articulo ca ON ca.id=a.categoria_id
     ORDER BY scope.cierre_id,vd.id`, closureIds
  );
  const saleLinesByClosure = new Map();
  for (const row of lines) {
    const key = `${row.cierre_id}:${row.venta_id}`;
    const sale = saleLinesByClosure.get(key) || { cierreId: String(row.cierre_id), importeNeto: Number(row.cobrado_neto) || 0, factorUnidades: Number(row.factor_unidades) || 0, lines: [] };
    sale.lines.push(row);
    saleLinesByClosure.set(key, sale);
  }
  for (const sale of saleLinesByClosure.values()) {
    const categories = categoriesByClosure.get(sale.cierreId) || emptyCategoryBreakdown();
    const byCategory = new Map();
    let totalBase = 0;
    for (const row of sale.lines) {
      const name = categoryForSaleLine(row);
      const category = byCategory.get(name) || { base: 0, unidades: 0 };
      const base = Number(row.total_linea) || 0;
      category.base += base;
      category.unidades += (Number(row.cantidad) || 0) * sale.factorUnidades;
      totalBase += base;
      byCategory.set(name, category);
    }
    const categoriesWithSales = [...byCategory.entries()].filter(([, item]) => item.base !== 0);
    if (!categoriesWithSales.length || !totalBase) {
      const other = categories.find(item => item.categoria === 'Otros');
      other.importe = Number((other.importe + sale.importeNeto).toFixed(2));
    } else {
      let allocated = 0;
      categoriesWithSales.forEach(([name, item], index) => {
        const amount = index === categoriesWithSales.length - 1
          ? Number((sale.importeNeto - allocated).toFixed(2))
          : Number((sale.importeNeto * item.base / totalBase).toFixed(2));
        allocated = Number((allocated + amount).toFixed(2));
        const target = categories.find(category => category.categoria === name) || categories[categories.length - 1];
        target.importe = Number((target.importe + amount).toFixed(2));
      });
    }
    for (const [name, item] of byCategory) {
      const target = categories.find(category => category.categoria === name) || categories[categories.length - 1];
      target.unidades += item.unidades;
    }
    categoriesByClosure.set(sale.cierreId, categories);
  }
  return { foliosByClosure, categoriesByClosure, abonosByClosure, retirosByClosure };
}

async function insertMovement(connection, { cashId, closeId, type, concept, method, amount, refType, refId, userId, notes }) {
  const [result] = await connection.execute(
    `INSERT INTO caja_movimientos
     (caja_id,cierre_id,tipo,concepto,metodo_pago,monto,referencia_tipo,referencia_id,usuario_id,observaciones,fecha)
     VALUES (?,?,?,?,?,?,?,?,?,?,NOW())`,
    [cashId, closeId, type, concept, method || 'Efectivo', amount, refType, refId || null, userId, notes || null]
  );
  return result.insertId;
}

router.get('/', async (req, res, next) => {
  const branchId = typeof req.query.sucursalId === 'string' ? req.query.sucursalId.trim() : '';
  try {
    const branch = await authorizedBranch(pool, req.authUser, branchId);
    if (!branch) return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' });
    const hasState = await hasExpenseCancellationSchema();
    const [saldoRetiros, [expenses], [withdrawals], [closures]] = await Promise.all([
      accumulatedCash(pool, branchId),
      pool.execute(
        `SELECT g.id,g.sucursal_id,DATE_FORMAT(g.fecha,'%Y-%m-%d') fecha, TIME_FORMAT(g.fecha,'%H:%i') hora,
                u.usuario,g.concepto,g.monto,g.observaciones
         FROM gastos g LEFT JOIN usuarios u ON u.id=g.usuario_id WHERE g.sucursal_id=? ${hasState ? "AND g.estado='ACTIVO'" : ''} ORDER BY g.fecha DESC LIMIT 1000`, [branchId]
      ),
      pool.execute(
        `SELECT r.id,r.sucursal_id,r.folio,DATE_FORMAT(r.fecha,'%Y-%m-%d') fecha,TIME_FORMAT(r.fecha,'%H:%i') hora,
                r.monto,r.realizado_por,r.autorizado_por,r.observaciones, saldo.restante
         FROM retiros_caja r
         LEFT JOIN (
           SELECT cm.id, ROUND(SUM(CASE WHEN cm.tipo='ENTRADA' THEN cm.monto
                                  WHEN cm.tipo='SALIDA' THEN -cm.monto ELSE 0 END)
             OVER (ORDER BY cm.id ROWS UNBOUNDED PRECEDING), 2) AS restante
           FROM caja_movimientos cm JOIN cajas c ON c.id=cm.caja_id
           WHERE c.sucursal_id=? AND LOWER(cm.metodo_pago) LIKE '%efectivo%'
         ) saldo ON saldo.id=r.caja_movimiento_id
         WHERE r.sucursal_id=? ORDER BY r.fecha DESC,r.id DESC LIMIT 1000`, [branchId, branchId]
      ),
      pool.execute(
        `SELECT cc.id,DATE_FORMAT(COALESCE(cc.fin,cc.inicio),'%Y-%m-%d') fecha,TIME_FORMAT(COALESCE(cc.fin,cc.inicio),'%H:%i') hora,
                u.usuario,cc.efectivo_esperado,cc.efectivo_contado,cc.diferencia,cc.estado,cc.observaciones,
                COALESCE(SUM(CASE WHEN cm.tipo='ENTRADA' AND cm.referencia_tipo='VENTA' AND LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%efectivo%' THEN cm.monto
                                  WHEN cm.tipo='SALIDA' AND cm.referencia_tipo='DEVOLUCION' AND LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%efectivo%' THEN -cm.monto ELSE 0 END),0) efectivo_movimientos,
                COALESCE(SUM(CASE WHEN cm.tipo='ENTRADA' AND cm.referencia_tipo='VENTA' AND LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%tarjeta%' THEN cm.monto
                                  WHEN cm.tipo='SALIDA' AND cm.referencia_tipo='DEVOLUCION' AND LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%tarjeta%' THEN -cm.monto ELSE 0 END),0) tarjeta,
                COALESCE(SUM(CASE WHEN cm.tipo='ENTRADA' AND cm.referencia_tipo='VENTA' AND LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%transfer%' THEN cm.monto
                                  WHEN cm.tipo='SALIDA' AND cm.referencia_tipo='DEVOLUCION' AND LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%transfer%' THEN -cm.monto ELSE 0 END),0) transferencia,
                COALESCE(SUM(CASE WHEN cm.tipo='SALIDA' AND cm.referencia_tipo='DEVOLUCION' THEN cm.monto ELSE 0 END),0) monto_cancelado,
                COUNT(DISTINCT CASE WHEN cm.referencia_tipo='DEVOLUCION' THEN cm.referencia_id END) canceladas_total,
                COALESCE(SUM(CASE WHEN cm.tipo='ENTRADA' AND LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%efectivo%' THEN cm.monto
                                  WHEN cm.tipo='SALIDA' AND COALESCE(cm.referencia_tipo,'')<>'RETIRO' AND LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%efectivo%' THEN -cm.monto ELSE 0 END),0) efectivo_caja_movimientos,
                COALESCE(SUM(CASE WHEN cm.tipo='SALIDA' AND cm.referencia_tipo='RETIRO' THEN cm.monto ELSE 0 END),0) retiros_total,
                COALESCE(SUM(CASE WHEN cm.tipo='SALIDA' AND cm.referencia_tipo='GASTO' ${hasState ? "AND g.estado='ACTIVO'" : ''} THEN cm.monto ELSE 0 END),0) gastos_total,
                COUNT(DISTINCT CASE WHEN cm.tipo='ENTRADA' AND cm.referencia_tipo='VENTA' AND v.estado<>'CANCELADA' AND LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%efectivo%' THEN cm.referencia_id END) efectivo_ventas,
                COUNT(DISTINCT CASE WHEN cm.tipo='ENTRADA' AND cm.referencia_tipo='VENTA' AND v.estado<>'CANCELADA' AND LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%tarjeta%' THEN cm.referencia_id END) tarjeta_ventas,
                COUNT(DISTINCT CASE WHEN cm.tipo='ENTRADA' AND cm.referencia_tipo='VENTA' AND v.estado<>'CANCELADA' AND LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%transfer%' THEN cm.referencia_id END) transferencia_ventas,
                COUNT(DISTINCT CASE WHEN cm.referencia_tipo='VENTA' THEN cm.referencia_id END) ventas_total
         FROM caja_cierres cc JOIN cajas c ON c.id=cc.caja_id LEFT JOIN usuarios u ON u.id=cc.usuario_id
         LEFT JOIN caja_movimientos cm ON cm.cierre_id=cc.id
         LEFT JOIN ventas v ON cm.referencia_tipo IN ('VENTA','DEVOLUCION') AND cm.referencia_id=v.id
         LEFT JOIN gastos g ON g.caja_movimiento_id=cm.id
         WHERE c.sucursal_id=? GROUP BY cc.id,u.usuario ORDER BY COALESCE(cc.fin,cc.inicio) DESC LIMIT 500`, [branchId]
      )
    ]);
    const closureIds = closures.map(row => row.id);
    const { foliosByClosure, categoriesByClosure, abonosByClosure, retirosByClosure } = await loadClosureSalesDetails(pool, closureIds);
    const expensesByClosure = new Map();
    if (closureIds.length) {
      const [rows] = await pool.execute(
        `SELECT cm.cierre_id,g.id,g.concepto,g.monto,g.observaciones
         FROM gastos g JOIN caja_movimientos cm ON cm.id=g.caja_movimiento_id
         WHERE cm.cierre_id IN (${closureIds.map(() => '?').join(',')}) ${hasState ? "AND g.estado='ACTIVO'" : ''}
         ORDER BY g.id`, closureIds
      );
      for (const row of rows) {
        const list = expensesByClosure.get(String(row.cierre_id)) || [];
        list.push({ id: String(row.id), concepto: row.concepto, monto: Number(row.monto), observaciones: row.observaciones || '' });
        expensesByClosure.set(String(row.cierre_id), list);
      }
    }
    res.json({ ok: true, sucursal: branch, saldoRetiros,
      gastos: expenses.map(row => ({ id: String(row.id), sucursalId: row.sucursal_id, sucursalNombre: branch.nombre,
        fecha: row.fecha, hora: row.hora, usuario: row.usuario || '', concepto: row.concepto,
        monto: Number(row.monto), observaciones: row.observaciones || '' })),
      retiros: withdrawals.map(row => ({ id: String(row.id), sucursalId: row.sucursal_id, sucursalNombre: branch.nombre,
        folio: row.folio || `RET-${row.id}`, fecha: row.fecha, hora: row.hora, metodo: 'Efectivo',
        acumuladoAnterior: row.restante == null ? null : (Math.round(Number(row.restante)*100) + Math.round(Number(row.monto)*100))/100,
        acumuladoRestante: row.restante == null ? null : Number(row.restante),
        monto: Number(row.monto), realizadoPor: row.realizado_por || '', autorizadoPor: row.autorizado_por || '',
        motivo: row.observaciones || '' })),
      cierres: closures.map(row => ({ id: String(row.id), sucursalId: branchId, sucursalNombre: branch.nombre,
        fecha: String(row.observaciones || '').startsWith('CIERRE_SISTEMA:') ? row.observaciones.split(':')[1] : row.fecha,
        hora: String(row.observaciones || '').startsWith('CIERRE_SISTEMA:') ? '23:59' : row.hora,
        usuario: row.usuario || '', tipoRegistro: String(row.observaciones || '').startsWith('CIERRE_SISTEMA:') ? 'SISTEMA' : (row.estado === 'CERRADO' ? 'MANUAL' : 'ABIERTO'),
        efectivo: Number(row.efectivo_movimientos), efectivoEnCaja: Number(row.efectivo_caja_movimientos),
        diferencia: row.diferencia == null ? null : Number(row.diferencia), estado: row.estado,
        totalNeto: Number(row.efectivo_movimientos) + Number(row.tarjeta) + Number(row.transferencia),
        totalGastosHoy: Number(row.gastos_total), gastosDetalle: expensesByClosure.get(String(row.id)) || [],
        tarjeta: Number(row.tarjeta), transferencia: Number(row.transferencia),
        retirosEfectivo: Number(row.retiros_total), countVigentes: Number(row.ventas_total),
        efectivoVentas: Number(row.efectivo_ventas), tarjetaVentas: Number(row.tarjeta_ventas),
        transferenciaVentas: Number(row.transferencia_ventas),
        countCanceladas: Number(row.canceladas_total), montoCancelado: Number(row.monto_cancelado),
        foliosCancelados: foliosByClosure.get(String(row.id)) || [],
        abonosAnteriores: abonosByClosure.get(String(row.id)) || [],
        retirosDetalle: retirosByClosure.get(String(row.id)) || [],
        categoriasVenta: categoriesByClosure.get(String(row.id)) || emptyCategoryBreakdown(),
        totalCategoriasVenta: (categoriesByClosure.get(String(row.id)) || []).reduce((sum,item)=>sum+Number(item.importe||0),0) }))
    });
  } catch (error) { next(error); }
});

router.delete('/expenses/:id', async (req, res, next) => {
  const expenseId = Number(req.params.id);
  if (!Number.isSafeInteger(expenseId) || expenseId <= 0) return res.status(400).json({ error: 'El identificador del gasto no es válido.' });
  const connection = await pool.getConnection();
  try {
    if (!(await hasExpenseCancellationSchema())) {
      return res.status(503).json({ error: 'Aplica server/migrations/006_gastos_anulacion.sql para poder anular gastos manteniendo su historial contable.' });
    }
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      `SELECT g.id,g.sucursal_id,g.caja_movimiento_id,g.concepto,g.monto,g.estado
       FROM gastos g WHERE g.id=? FOR UPDATE`, [expenseId]
    );
    const expense = rows[0];
    if (!expense || expense.estado !== 'ACTIVO' || !(await authorizedBranch(connection, req.authUser, expense.sucursal_id))) {
      await connection.rollback(); return res.status(404).json({ error: 'No se encontró un gasto activo en una sucursal autorizada.' });
    }
    const cashId = await ensureCashBox(connection, expense.sucursal_id);
    const closeId = await ensureOpenClose(connection, cashId);
    await insertMovement(connection, { cashId, closeId, type: 'ENTRADA', concept: `Anulación de gasto: ${expense.concepto}`,
      method: 'Efectivo', amount: Number(expense.monto), refType: 'ANULACION_GASTO', refId: expense.id,
      userId: req.authUser.id, notes: `Reversión del movimiento de caja ${expense.caja_movimiento_id || 'sin referencia'}.` });
    await connection.execute("UPDATE gastos SET estado='ANULADO',anulado_en=NOW(),anulado_por=? WHERE id=?", [req.authUser.id, expense.id]);
    await connection.execute('INSERT INTO auditoria_eventos (sucursal_id,usuario_id,accion,detalle) VALUES (?,?,?,?)',
      [expense.sucursal_id,req.authUser.id,'Gasto anulado',`Anuló gasto ${expense.concepto} por $${Number(expense.monto).toFixed(2)}; se registró la reversión en caja.`]);
    await connection.commit();
    res.json({ ok: true });
  } catch (error) { await connection.rollback(); next(error); } finally { connection.release(); }
});

router.post('/expenses', async (req, res, next) => {
  const branchId = typeof req.body?.sucursalId === 'string' ? req.body.sucursalId.trim() : '';
  const concept = typeof req.body?.concepto === 'string' ? req.body.concepto.trim() : '';
  const amount = Number(req.body?.monto);
  const notes = typeof req.body?.observaciones === 'string' ? req.body.observaciones.trim() : '';
  if (!concept || concept.length > 180 || !Number.isFinite(amount) || amount <= 0 || amount > 10000000)
    return res.status(400).json({ error: 'Concepto o monto de gasto no válido.' });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const branch = await authorizedBranch(connection, req.authUser, branchId);
    if (!branch) { await connection.rollback(); return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' }); }
    const cashId = await ensureCashBox(connection, branchId);
    const closeId = await ensureOpenClose(connection, cashId);
    // El retiro solo reduce el acumulado. Un gasto requiere fondos en ambos saldos.
    const { disponible } = await accumulatedCash(connection, branchId, true);
    const available = Math.min(disponible, await cashAvailable(connection, closeId));
    const rounded = Number(amount.toFixed(2));
    if (rounded > available + 0.009) {
      await connection.rollback(); return res.status(409).json({ error: 'El gasto supera el efectivo disponible en caja.' });
    }
    const movementId = await insertMovement(connection, { cashId, closeId, type: 'SALIDA', concept: `Gasto: ${concept}`,
      method: 'Efectivo', amount: rounded, refType: 'GASTO', userId: req.authUser.id, notes });
    const expenseTime = operationDateTime();
    const [inserted] = await connection.execute(
      'INSERT INTO gastos (sucursal_id,caja_movimiento_id,usuario_id,fecha,concepto,monto,observaciones) VALUES (?,?,?,?,?,?,?)',
      [branchId, movementId, req.authUser.id, expenseTime.dateTime, concept, rounded, notes || null]
    );
    await connection.execute('INSERT INTO auditoria_eventos (sucursal_id,usuario_id,accion,detalle) VALUES (?,?,?,?)',
      [branchId, req.authUser.id, 'Gasto registrado', `Registró gasto ${concept} por $${rounded.toFixed(2)}.`]);
    await connection.commit();
    res.status(201).json({ ok: true, gasto: { id: String(inserted.insertId), sucursalId: branchId, sucursalNombre: branch.nombre,
      fecha: expenseTime.date, hora: expenseTime.time,
      usuario: req.authUser.usuario, concepto: concept, monto: rounded, observaciones: notes } });
  } catch (error) { await connection.rollback(); next(error); } finally { connection.release(); }
});

router.post('/withdrawals', async (req, res, next) => {
  const branchId = typeof req.body?.sucursalId === 'string' ? req.body.sucursalId.trim() : '';
  const amount = Number(req.body?.monto);
  const doneBy = typeof req.body?.realizadoPor === 'string' ? req.body.realizadoPor.trim() : '';
  const approvedBy = typeof req.body?.autorizadoPor === 'string' ? req.body.autorizadoPor.trim() : '';
  const reason = typeof req.body?.motivo === 'string' ? req.body.motivo.trim() : '';
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000 || !doneBy || !approvedBy || !reason)
    return res.status(400).json({ error: 'Monto, responsable, autorización y motivo del retiro son obligatorios.' });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const branch = await authorizedBranch(connection, req.authUser, branchId);
    if (!branch) { await connection.rollback(); return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' }); }
    const cashId = await ensureCashBox(connection, branchId);
    const closeId = await ensureOpenClose(connection, cashId);
    const { disponible } = await accumulatedCash(connection, branchId, true);
    const rounded = Number(amount.toFixed(2));
    if (rounded < 0.01) {
      await connection.rollback(); return res.status(400).json({ error: 'El retiro debe ser de al menos un centavo.' });
    }
    if (rounded > disponible) {
      await connection.rollback(); return res.status(409).json({ error: `El retiro supera el efectivo acumulado disponible: $${disponible.toFixed(2)}.` });
    }
    const movementId = await insertMovement(connection, { cashId, closeId, type: 'SALIDA', concept: 'Retiro de efectivo',
      method: 'Efectivo', amount: rounded, refType: 'RETIRO', userId: req.authUser.id, notes: reason });
    const withdrawalTime = operationDateTime();
    const [inserted] = await connection.execute(
      'INSERT INTO retiros_caja (sucursal_id,caja_movimiento_id,fecha,monto,realizado_por,autorizado_por,observaciones) VALUES (?,?,?,?,?,?,?)',
      [branchId, movementId, withdrawalTime.dateTime, rounded, doneBy, approvedBy, reason]
    );
    const folio = `RET-${String(inserted.insertId).padStart(5, '0')}`;
    await connection.execute('UPDATE retiros_caja SET folio=? WHERE id=?', [folio, inserted.insertId]);
    await connection.execute('INSERT INTO auditoria_eventos (sucursal_id,usuario_id,accion,detalle) VALUES (?,?,?,?)',
      [branchId, req.authUser.id, 'Retiro de caja registrado', `Registró retiro ${folio} por $${rounded.toFixed(2)}.`]);
    await connection.commit();
    res.status(201).json({ ok: true, retiro: { id: String(inserted.insertId), folio, sucursalId: branchId,
      sucursalNombre: branch.nombre, fecha: withdrawalTime.date,
      hora: withdrawalTime.time, metodo: 'Efectivo',
      acumuladoAnterior: disponible, acumuladoRestante: (Math.round(disponible*100) - Math.round(rounded*100))/100,
      monto: rounded, realizadoPor: doneBy, autorizadoPor: approvedBy, motivo: reason, registradoPorUsuario: req.authUser.usuario } });
  } catch (error) { await connection.rollback(); next(error); } finally { connection.release(); }
});

router.post('/closures', async (req, res, next) => {
  const branchId = typeof req.body?.sucursalId === 'string' ? req.body.sucursalId.trim() : '';
  const notes = typeof req.body?.observaciones === 'string' ? req.body.observaciones.trim() : '';
  const automatic = req.body?.tipoRegistro === 'SISTEMA';
  const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(req.body?.fechaOperacion || '')
    ? req.body.fechaOperacion : operationDateTime().date;
  const closureMarker = automatic ? `CIERRE_SISTEMA:${targetDate}` : null;
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const branch = await authorizedBranch(connection, req.authUser, branchId);
    if (!branch) { await connection.rollback(); return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' }); }
    const cashId = await ensureCashBox(connection, branchId);
    if (automatic) {
      const [prior] = await connection.execute(
        'SELECT id FROM caja_cierres WHERE caja_id=? AND observaciones=? LIMIT 1 FOR UPDATE', [cashId, closureMarker]
      );
      if (prior[0]) { await connection.commit(); return res.json({ ok: true, alreadyClosed: true }); }
    }
    const closeId = await ensureOpenClose(connection, cashId);
    const [summaryRows] = await connection.execute(
      `SELECT COALESCE(SUM(CASE WHEN tipo='ENTRADA' AND referencia_tipo='VENTA' AND LOWER(COALESCE(metodo_pago,'')) LIKE '%efectivo%' THEN monto
                                WHEN tipo='SALIDA' AND referencia_tipo='DEVOLUCION' AND LOWER(COALESCE(metodo_pago,'')) LIKE '%efectivo%' THEN -monto ELSE 0 END),0) efectivo,
              COALESCE(SUM(CASE WHEN tipo='ENTRADA' AND referencia_tipo='VENTA' AND LOWER(COALESCE(metodo_pago,'')) LIKE '%tarjeta%' THEN monto
                                WHEN tipo='SALIDA' AND referencia_tipo='DEVOLUCION' AND LOWER(COALESCE(metodo_pago,'')) LIKE '%tarjeta%' THEN -monto ELSE 0 END),0) tarjeta,
              COALESCE(SUM(CASE WHEN tipo='ENTRADA' AND referencia_tipo='VENTA' AND LOWER(COALESCE(metodo_pago,'')) LIKE '%transfer%' THEN monto
                                WHEN tipo='SALIDA' AND referencia_tipo='DEVOLUCION' AND LOWER(COALESCE(metodo_pago,'')) LIKE '%transfer%' THEN -monto ELSE 0 END),0) transferencia,
              COALESCE(SUM(CASE WHEN tipo='SALIDA' AND referencia_tipo='DEVOLUCION' THEN monto ELSE 0 END),0) monto_cancelado,
              COALESCE(SUM(CASE WHEN tipo='ENTRADA' AND LOWER(COALESCE(metodo_pago,'')) LIKE '%efectivo%' THEN monto
                                WHEN tipo='SALIDA' AND COALESCE(referencia_tipo,'')<>'RETIRO' AND LOWER(COALESCE(metodo_pago,'')) LIKE '%efectivo%' THEN -monto ELSE 0 END),0) efectivo_caja,
              COALESCE(SUM(CASE WHEN tipo='SALIDA' AND referencia_tipo='RETIRO' THEN monto ELSE 0 END),0) retiros
       FROM caja_movimientos WHERE cierre_id=?`, [closeId]
    );
    const summary = summaryRows[0];
    const expected = Number(Number(summary.efectivo_caja).toFixed(2));
    const [details] = await connection.execute(
      `SELECT g.id,g.concepto,g.monto,g.observaciones FROM gastos g
       WHERE g.caja_movimiento_id IN (SELECT id FROM caja_movimientos WHERE cierre_id=?) ${await hasExpenseCancellationSchema() ? "AND g.estado='ACTIVO'" : ''} ORDER BY g.id`, [closeId]
    );
    const closedAt = operationDateTime();
    const [updated] = await connection.execute(
      `UPDATE caja_cierres SET fin=?,efectivo_esperado=?,efectivo_contado=?,diferencia=0,estado='CERRADO',
       usuario_id=?,observaciones=? WHERE id=? AND estado='ABIERTO'`,
      [closedAt.dateTime, expected, expected, req.authUser.id, closureMarker || notes || null, closeId]
    );
    if (!updated.affectedRows) { await connection.rollback(); return res.status(409).json({ error: 'La caja ya se cerró. Actualiza la pantalla.' }); }
    const [saleCounts] = await connection.execute(
      `SELECT COUNT(DISTINCT CASE WHEN cm.referencia_tipo='VENTA' THEN v.id END) total,
              COUNT(DISTINCT CASE WHEN cm.referencia_tipo='DEVOLUCION' THEN v.id END) canceladas,
              COUNT(DISTINCT CASE WHEN cm.tipo='ENTRADA' AND cm.referencia_tipo='VENTA' AND v.estado<>'CANCELADA' AND LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%efectivo%' THEN v.id END) efectivo_ventas,
              COUNT(DISTINCT CASE WHEN cm.tipo='ENTRADA' AND cm.referencia_tipo='VENTA' AND v.estado<>'CANCELADA' AND LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%tarjeta%' THEN v.id END) tarjeta_ventas,
              COUNT(DISTINCT CASE WHEN cm.tipo='ENTRADA' AND cm.referencia_tipo='VENTA' AND v.estado<>'CANCELADA' AND LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%transfer%' THEN v.id END) transferencia_ventas
       FROM caja_movimientos cm LEFT JOIN ventas v ON cm.referencia_tipo IN ('VENTA','DEVOLUCION') AND cm.referencia_id=v.id
       WHERE cm.cierre_id=?`, [closeId]
    );
    const { foliosByClosure, categoriesByClosure, abonosByClosure, retirosByClosure } = await loadClosureSalesDetails(connection, [closeId]);
    const categoriasVenta = categoriesByClosure.get(String(closeId)) || emptyCategoryBreakdown();
    await connection.execute('INSERT INTO auditoria_eventos (sucursal_id,usuario_id,accion,detalle) VALUES (?,?,?,?)',
      [branchId, req.authUser.id, 'Cierre de caja', `Cerró la caja ${branch.nombre}; efectivo esperado $${expected.toFixed(2)}.`]);
    await connection.commit();
    res.status(201).json({ ok: true, cierre: { id: String(closeId), sucursalId: branchId, sucursalNombre: branch.nombre,
      fecha: automatic ? targetDate : closedAt.date, hora: automatic ? '23:59' : closedAt.time,
      fechaHoraRegistro: new Date().toISOString(), usuario: automatic ? 'Registro por Sistema' : req.authUser.usuario, tipoRegistro: automatic ? 'SISTEMA' : 'MANUAL',
      efectivo: Number(summary.efectivo), tarjeta: Number(summary.tarjeta), transferencia: Number(summary.transferencia),
      totalNeto: Number(summary.efectivo) + Number(summary.tarjeta) + Number(summary.transferencia),
      totalGastosHoy: details.reduce((sum, row) => sum + Number(row.monto), 0), efectivoEnCaja: expected,
      retirosEfectivo: Number(summary.retiros),
      gastosDetalle: details.map(row => ({ id: String(row.id), concepto: row.concepto, monto: Number(row.monto), observaciones: row.observaciones || '' })),
      countVigentes: Number(saleCounts[0].total || 0), countCanceladas: Number(saleCounts[0].canceladas || 0),
      efectivoVentas: Number(saleCounts[0].efectivo_ventas || 0), tarjetaVentas: Number(saleCounts[0].tarjeta_ventas || 0),
      transferenciaVentas: Number(saleCounts[0].transferencia_ventas || 0),
      montoCancelado: Number(summary.monto_cancelado || 0), foliosCancelados: foliosByClosure.get(String(closeId)) || [],
        abonosAnteriores: abonosByClosure.get(String(closeId)) || [],
        retirosDetalle: retirosByClosure.get(String(closeId)) || [],
      categoriasVenta, totalCategoriasVenta: categoriasVenta.reduce((sum,item)=>sum+Number(item.importe||0),0), estado: 'CERRADO' } });
  } catch (error) { await connection.rollback(); next(error); } finally { connection.release(); }
});

module.exports = router;
