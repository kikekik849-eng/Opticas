const express = require('express');
const pool = require('../db');
const { requireAuth, requireModule } = require('../middleware/auth');

const router=express.Router();
router.use(requireAuth,requireModule('etiquetado.html'));
router.use(async(_req,res,next)=>{
  try{
    const [cols]=await pool.execute(`SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
      AND TABLE_NAME='etiquetas_guardadas' AND COLUMN_NAME IN ('categoria_id','marca_id','modelo_id','marca_snapshot','modelo_snapshot','lote','fecha_lote','sku_snapshot','cantidad','es_ajuste','oculto')`);
    if(cols.length<11)return res.status(503).json({error:'Falta aplicar server/migrations/010_etiquetas_relacionales.sql para habilitar las etiquetas normalizadas.'});
    next();
  }catch(error){next(error);}
});

async function branchForUser(conn,user,id){
  const [rows]=user.acceso_global_sucursales
    ? await conn.execute("SELECT id,nombre FROM sucursales WHERE id=? AND estatus='Activa'",[id])
    : await conn.execute(`SELECT s.id,s.nombre FROM sucursales s JOIN usuarios_sucursales us ON us.sucursal_id=s.id
      WHERE us.usuario_id=? AND s.id=? AND s.estatus='Activa'`,[user.id,id]);
  return rows[0]||null;
}

function branchId(req){return typeof req.query.sucursalId==='string'?req.query.sucursalId.trim():'';}

router.get('/branches',async(_req,res,next)=>{
  try{const [rows]=await pool.execute("SELECT id,clave,nombre,estatus,es_matriz FROM sucursales WHERE estatus='Activa' ORDER BY es_matriz DESC,nombre");
    res.json({ok:true,sucursales:rows.map(s=>({id:s.id,clave:s.clave,nombre:s.nombre,estatus:s.estatus,esMatriz:Boolean(s.es_matriz)}))});
  }catch(error){next(error);}
});

router.get('/catalog',async(req,res,next)=>{
  const id=branchId(req);
  try{
    const branch=await branchForUser(pool,req.authUser,id);if(!branch)return res.status(403).json({error:'No tienes acceso a esa sucursal.'});
    const [[brands],[models]] = await Promise.all([
      pool.execute('SELECT id,categoria_id,nombre FROM marcas WHERE activa=1 ORDER BY categoria_id,nombre'),
      pool.execute('SELECT id,marca_id,codigo,nombre FROM modelos WHERE activo=1 ORDER BY marca_id,nombre')
    ]);
    const database={'1':[],'2':[],'3':[]};for(const b of brands)database[String(b.categoria_id)]?.push({id:String(b.id),nombre:b.nombre});
    const byBrand=new Map(brands.map(b=>[String(b.id),b]));const modelosMap={};
    for(const m of models){const brand=byBrand.get(String(m.marca_id));if(!brand)continue;const key=String(brand.categoria_id)+'_'+String(m.marca_id);modelosMap[key]||=[];modelosMap[key].push({subNum:m.codigo||'01',nombre:m.nombre});}
    res.json({ok:true,sucursal:branch,database,modelosMap});
  }catch(error){next(error);}
});

router.get('/sources',async(req,res,next)=>{
  const id=branchId(req);
  try{
    const branch=await branchForUser(pool,req.authUser,id);if(!branch)return res.status(403).json({error:'No tienes acceso a esa sucursal.'});
    const [rows]=await pool.execute(`SELECT c.id compra_id,c.folio_proveedor,c.fecha,c.sucursal_id,cd.lote,cd.cantidad,
      COALESCE(m.nombre,'GENÉRICA') marca,COALESCE(mo.nombre,a.nombre) modelo,COALESCE(a.categoria_id,'1') categoria_id
      FROM compras c JOIN compra_detalles cd ON cd.compra_id=c.id JOIN articulos a ON a.id=cd.articulo_id
      LEFT JOIN productos_detalle pd ON pd.articulo_id=a.id LEFT JOIN marcas m ON m.id=pd.marca_id LEFT JOIN modelos mo ON mo.id=pd.modelo_id
      WHERE c.sucursal_id=? AND c.estado='RECIBIDA' AND a.tipo='PRODUCTO'
      ORDER BY c.fecha DESC,c.id DESC,cd.id`,[id]);
    const [stock]=await pool.execute(`SELECT e.lote,e.fecha_caducidad,e.cantidad,a.categoria_id,
      COALESCE(m.nombre,'GENÉRICA') marca,COALESCE(mo.nombre,a.nombre) modelo
      FROM existencias e JOIN articulos a ON a.id=e.articulo_id
      LEFT JOIN productos_detalle pd ON pd.articulo_id=a.id LEFT JOIN marcas m ON m.id=pd.marca_id LEFT JOIN modelos mo ON mo.id=pd.modelo_id
      WHERE e.sucursal_id=? AND (e.lote='AJUSTE' OR e.lote LIKE 'AJU-%') ORDER BY e.id DESC`,[id]);
    const purchases=new Map();for(const row of rows){const key=String(row.compra_id);if(!purchases.has(key))purchases.set(key,{folio:row.folio_proveedor,fecha:String(row.fecha).slice(0,10),sucursalId:id,items:[]});purchases.get(key).items.push({lote:row.lote,marca:row.marca,modelo:row.modelo,cant:Number(row.cantidad),tipo:String(row.categoria_id)});}
    res.json({ok:true,compras:[...purchases.values()],ajustes:stock.map(row=>({lote:row.lote,fecha:row.fecha_caducidad?String(row.fecha_caducidad).slice(0,10):'',marca:row.marca,modelo:row.modelo,cant:Math.abs(Number(row.cantidad))||1,tipo:String(row.categoria_id||'1')}))});
  }catch(error){next(error);}
});

function mapLabel(row){return{id:String(row.id),fechaISO:String(row.fecha).slice(0,10),fechaLote:row.fecha_lote?String(row.fecha_lote).slice(0,10):'',fechaHora:row.fecha_local,tipo:String(row.categoria_id),esAjuste:Boolean(row.es_ajuste),oculto:Boolean(row.oculto),marca:row.marca_snapshot,modelo:row.modelo_snapshot,marcaId:row.marca_id?String(row.marca_id):'',modeloId:row.modelo_id?String(row.modelo_id):'',modeloCodigo:row.modelo_codigo||'',lote:row.lote,barcodeSKU:row.codigo||'',sku:row.sku_snapshot,cant:Number(row.cantidad),sucursalId:row.sucursal_id,sucursalNombre:row.sucursal_nombre};}

router.get('/',async(req,res,next)=>{
  const id=branchId(req);
  try{
    const branch=await branchForUser(pool,req.authUser,id);if(!branch)return res.status(403).json({error:'No tienes acceso a esa sucursal.'});
    const [rows]=await pool.execute(`SELECT e.*,s.nombre sucursal_nombre,mo.codigo modelo_codigo,DATE_FORMAT(e.fecha,'%d/%m/%Y %H:%i') fecha_local
      FROM etiquetas_guardadas e LEFT JOIN sucursales s ON s.id=e.sucursal_id LEFT JOIN modelos mo ON mo.id=e.modelo_id
      WHERE e.sucursal_id=? ORDER BY e.fecha DESC,e.id DESC LIMIT 2000`,[id]);
    res.json({ok:true,etiquetas:rows.map(mapLabel)});
  }catch(error){next(error);}
});

router.post('/',async(req,res,next)=>{
  const body=req.body||{};const category=String(body.tipo||'');const branch=String(body.sucursalId||'');
  const brandName=String(body.marca||'').trim().slice(0,120);const modelName=String(body.modelo||'').trim().slice(0,160);
  const lot=String(body.lote||'').trim().slice(0,100);const labelDate=String(body.fecha||'');const quantity=Number(body.cant);
  if(!['1','2','3'].includes(category)||!branch||!brandName||!modelName||!lot||!/^\d{4}-\d{2}-\d{2}$/.test(labelDate)||!Number.isSafeInteger(quantity)||quantity<1||quantity>5000)
    return res.status(400).json({error:'Tipo, sucursal, marca, modelo, lote, fecha o cantidad no válidos.'});
  const connection=await pool.getConnection();
  try{
    await connection.beginTransaction();
    const branchRow=await branchForUser(connection,req.authUser,branch);if(!branchRow){await connection.rollback();return res.status(403).json({error:'No tienes acceso a esa sucursal.'});}
    const [brands]=await connection.execute('SELECT id,nombre FROM marcas WHERE categoria_id=? AND LOWER(nombre)=LOWER(?) LIMIT 1 FOR UPDATE',[category,brandName]);
    let brand=brands[0];if(!brand){const [r]=await connection.execute('INSERT INTO marcas (categoria_id,nombre) VALUES (?,?)',[category,brandName]);brand={id:r.insertId,nombre:brandName};}
    const [models]=await connection.execute('SELECT id,codigo,nombre FROM modelos WHERE marca_id=? AND LOWER(nombre)=LOWER(?) LIMIT 1 FOR UPDATE',[brand.id,modelName]);
    let model=models[0];if(!model){const [codes]=await connection.execute('SELECT codigo FROM modelos WHERE marca_id=? FOR UPDATE',[brand.id]);let max=0;for(const r of codes){const n=Number(r.codigo);if(Number.isInteger(n)&&n>max)max=n;}const code=String(max+1).padStart(2,'0');const [r]=await connection.execute('INSERT INTO modelos (marca_id,codigo,nombre) VALUES (?,?,?)',[brand.id,code,modelName]);model={id:r.insertId,codigo:code,nombre:modelName};}
    const brandCode=String(brand.id),modelCode=String(model.codigo||'01');
    const base=category+brandCode+modelCode;const rawLot=lot.trim();const lotCode=rawLot.length<=4?rawLot.toUpperCase():(rawLot.charAt(0)+rawLot.slice(-3)).toUpperCase();
    const [yyyy,mm,dd]=labelDate.split('-');const full=base+lotCode+dd+mm+yyyy.slice(-2);const isAdjustment=Boolean(body.esAjuste)||/^AJU(?:-|$)/i.test(lot);
    const barcode=isAdjustment?base:full;const sku=full+' - '+String(quantity).padStart(2,'0');
    const [saved]=await connection.execute(`INSERT INTO etiquetas_guardadas (sucursal_id,usuario_id,codigo,categoria_id,marca_id,modelo_id,marca_snapshot,modelo_snapshot,lote,fecha_lote,sku_snapshot,cantidad,es_ajuste,oculto,fecha)
      VALUES (?,?,?,?,?,?,?,?,?,?,?, ?,?,0,NOW())`,[branch,req.authUser.id,barcode,category,brand.id,model.id,brandName.toUpperCase(),modelName,lot,labelDate,sku,quantity,isAdjustment?1:0]);
    await connection.execute('INSERT INTO auditoria_eventos (sucursal_id,usuario_id,accion,detalle) VALUES (?,?,?,?)',[branch,req.authUser.id,'Etiquetas generadas',`Generó ${quantity} etiqueta(s) de ${brandName} ${modelName} (${lot}).`]);
    await connection.commit();
    const [rows]=await pool.execute(`SELECT e.*,s.nombre sucursal_nombre,mo.codigo modelo_codigo,DATE_FORMAT(e.fecha,'%d/%m/%Y %H:%i') fecha_local
      FROM etiquetas_guardadas e LEFT JOIN sucursales s ON s.id=e.sucursal_id LEFT JOIN modelos mo ON mo.id=e.modelo_id WHERE e.id=?`,[saved.insertId]);
    res.status(201).json({ok:true,etiqueta:mapLabel(rows[0])});
  }catch(error){await connection.rollback();if(error.code==='ER_DUP_ENTRY')return res.status(409).json({error:'La etiqueta o el modelo ya existe.'});next(error);}finally{connection.release();}
});

router.patch('/:id/hidden',async(req,res,next)=>{
  const id=Number(req.params.id),hidden=Boolean(req.body?.oculto);
  if(!Number.isSafeInteger(id)||id<=0)return res.status(400).json({error:'El identificador de la etiqueta no es válido.'});
  try{
    const [rows]=await pool.execute('SELECT id,sucursal_id FROM etiquetas_guardadas WHERE id=?',[id]);if(!rows.length)return res.status(404).json({error:'No se encontró la etiqueta.'});
    if(!(await branchForUser(pool,req.authUser,rows[0].sucursal_id)))return res.status(403).json({error:'No tienes acceso a esta etiqueta.'});
    await pool.execute('UPDATE etiquetas_guardadas SET oculto=? WHERE id=?',[hidden?1:0,id]);res.json({ok:true});
  }catch(error){next(error);}
});

router.patch('/branch/:id/visibility',async(req,res,next)=>{
  const branch=String(req.params.id||'');const hidden=Boolean(req.body?.oculto);
  try{
    if(!(await branchForUser(pool,req.authUser,branch)))return res.status(403).json({error:'No tienes acceso a esa sucursal.'});
    const [result]=await pool.execute('UPDATE etiquetas_guardadas SET oculto=? WHERE sucursal_id=? AND oculto<>?',[hidden?1:0,branch,hidden?1:0]);
    res.json({ok:true,actualizadas:result.affectedRows});
  }catch(error){next(error);}
});

module.exports=router;
