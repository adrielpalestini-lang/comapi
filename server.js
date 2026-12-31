require('dns').setDefaultResultOrder('ipv4first');
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');


const app = express();
app.use(cors());
app.use(express.json());

const JWT_SECRET = process.env.JWT_SECRET || 'P9x4uF2q7sL8vYz1bR3cM0nT5wK6aD9eH1jV7pQ2uS4yZ8';

const pool = new Pool({
  user: process.env.DB_USER,
  host: process.env.DB_HOST,
  database: process.env.DB_NAME,
  password: process.env.DB_PASSWORD,
  port: process.env.DB_PORT,
  ssl: { rejectUnauthorized: false },
  connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 30000,
  max: 10,
});

pool.on('error', (err) => {
  console.error('Error inesperado en el pool de Postgres:', err.message);
});

require('./admin-module')(app, { pool, jwt, JWT_SECRET });   // 👈 aquí

// ================= HEALTH CHECK =================
app.get('/api/health', async (req, res) => {
  try {
    const db = await pool.query(`
      SELECT current_database() AS database, COUNT(*) AS total_products FROM products
    `);
    res.json({
      status: 'ok',
      database: db.rows[0].database,
      total_products: db.rows[0].total_products,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// ================= AUTH =================
app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  try {
    const result = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
    if (result.rows.length === 0) return res.status(401).json({ error: 'Usuario no encontrado' });

    const user = result.rows[0];
    if (password !== user.password_hash)
      return res.status(401).json({ error: 'Contraseña incorrecta' });

    const token = jwt.sign(
      { id: user.id, org_id: user.org_id, role: user.role },
      JWT_SECRET,
      { expiresIn: '24h' }
    );

    res.json({ token, user: { id: user.id, name: user.name, org_id: user.org_id } });
  } catch (error) {
    res.status(500).json({ error: 'Error en login' });
  }
});

// ================= ORGANIZACIONES =================
app.get('/api/organizations', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, name, rfc, plan_type FROM organizations WHERE is_active = TRUE ORDER BY name`
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ================= PRODUCTOS =================
app.get('/api/products/search', async (req, res) => {
  const { q, org_id } = req.query;
  if (!q || q.trim().length < 2) return res.json([]);
  try {
    const result = await pool.query(
      `SELECT id, sku, name, price_with_tax AS price, unit_type, pieces_per_box
       FROM v_products_full
       WHERE org_id = $1 AND is_active = TRUE
         AND (sku ILIKE $2 OR name ILIKE $2)
       ORDER BY name
       LIMIT 10`,
      [org_id || 1, `%${q.trim()}%`]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/products/reorder', async (req, res) => {
  const { org_id, warehouse_id } = req.query;
  try {
    const result = await pool.query(
      `SELECT 
         p.id, p.sku, p.name, p.stock_alert_limit, p.unit_type,
         COALESCE(i.quantity, 0) AS current_stock,
         COALESCE(i.quantity, 0) - p.stock_alert_limit AS difference,
         pp.name AS primary_provider_name,
         pp.id AS primary_provider_id
       FROM v_products_full p
       LEFT JOIN inventory i 
         ON i.product_id = p.id AND i.org_id = p.org_id AND i.warehouse_id = $2
       LEFT JOIN provider_products prvp 
         ON prvp.product_id = p.id AND prvp.org_id = p.org_id AND prvp.is_primary = TRUE
       LEFT JOIN providers pp ON pp.id = prvp.provider_id
       WHERE p.org_id = $1 AND p.is_active = TRUE
         AND COALESCE(i.quantity, 0) <= p.stock_alert_limit
       ORDER BY difference ASC`,
      [org_id || 1, warehouse_id || 1]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/products/list', async (req, res) => {
  const { org_id, page = 1, limit = 20, q, status = 'all', price = 'with' } = req.query;
  const pageN  = Math.max(Number(page) || 1, 1);
  const limitN = Math.min(Math.max(Number(limit) || 20, 1), 200);
  const offset = (pageN - 1) * limitN;
  try {
    const params = [org_id || 1];
    const where = ['p.org_id = $1'];

    if (q && q.trim()) {
      params.push(`%${q.trim()}%`);
      where.push(`(p.sku ILIKE $${params.length} OR p.name ILIKE $${params.length})`);
    }
    if (status === 'active')   where.push('p.is_active = TRUE');
    if (status === 'inactive') where.push('p.is_active = FALSE');
    if (price === 'with')      where.push('COALESCE(p.price_with_tax, 0) > 0');
    if (price === 'without')   where.push('COALESCE(p.price_with_tax, 0) = 0');

    const whereSql = where.join(' AND ');

    const totalRes = await pool.query(
      `SELECT COUNT(*) FROM v_products_full p WHERE ${whereSql}`,
      params
    );
    const total = Number(totalRes.rows[0].count);

    params.push(limitN, offset);
    const result = await pool.query(
      `SELECT p.id, p.sku, p.name, p.description, p.category, p.unit_type, p.pieces_per_box,
              p.stock_alert_limit, p.price_with_tax, p.price_no_tax, p.cost_no_tax,
              p.profit_pct, p.price_updated_at, p.is_active
       FROM v_products_full p
       WHERE ${whereSql}
       ORDER BY p.name
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    res.json({
      products: result.rows,
      total,
      page: pageN,
      totalPages: Math.max(Math.ceil(total / limitN), 1),
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/products/:id/price-history', async (req, res) => {
  const { id } = req.params;
  const { org_id } = req.query;
  try {
    const result = await pool.query(
      `SELECT pp.id, pp.sku, pp.cost_no_tax, pp.price_no_tax, pp.price_with_tax,
              pp.tax_rate, pp.profit, pp.profit_pct, pp.created_at, pp.notes,
              u.name AS user_name
       FROM product_prices pp
       LEFT JOIN users u ON u.id = pp.created_by
       WHERE pp.org_id = $2
         AND pp.sku = (SELECT sku FROM products WHERE id = $1)
       ORDER BY pp.created_at DESC, pp.id DESC`,
      [id, org_id || 1]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/products/:sku', async (req, res) => {
  const { sku } = req.params;
  const { org_id } = req.query;
  try {
    const result = await pool.query(
      `SELECT id, sku, name, price_with_tax AS price, price_no_tax, cost_no_tax,
              profit, profit_pct, unit_type, pieces_per_box
       FROM v_products_full
       WHERE sku = $1 AND org_id = $2 AND is_active = TRUE`,
      [sku, org_id || 1]
    );

    if (result.rows.length === 0)
      return res.status(404).json({ error: 'Producto no encontrado' });

    if (!result.rows[0].price || Number(result.rows[0].price) === 0)
      return res.status(422).json({
        error: 'Producto sin precio configurado',
        product: result.rows[0]
      });

    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/products', async (req, res) => {
  const {
    sku, name, description, category, unit_type, pieces_per_box,
    stock_alert_limit, org_id, cost_no_tax, price_no_tax,
    price_with_tax, tax_rate, user_id
  } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const prodRes = await client.query(
      `INSERT INTO products (sku, name, description, category, unit_type, pieces_per_box, stock_alert_limit)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [sku, name, description || null, category || null,
       unit_type || 'pieza', pieces_per_box || 1, stock_alert_limit || 5]
    );
    const productId = prodRes.rows[0].id;

    await client.query(
      `INSERT INTO organization_products (org_id, product_id) VALUES ($1,$2)`,
      [org_id, productId]
    );

    if (price_with_tax || price_no_tax) {
      const priceSinIva  = price_no_tax  || (price_with_tax / 1.16);
      const precioConIva = price_with_tax || (price_no_tax  * 1.16);
      const profit       = priceSinIva - (cost_no_tax || 0);
      const profitPct    = cost_no_tax > 0 ? (profit / cost_no_tax) * 100 : 0;

      await client.query(
        `INSERT INTO product_prices
         (sku, product_id, org_id, cost_no_tax, price_no_tax, price_with_tax, tax_rate, profit, profit_pct, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [sku, productId, org_id, cost_no_tax || 0, priceSinIva,
         precioConIva, tax_rate || 16, profit, profitPct, user_id || null]
      );
    }

    await client.query('COMMIT');
    res.json({ success: true, productId });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

// ================= MÉTODOS DE PAGO =================
app.get('/api/payment-methods', async (req, res) => {
  const { org_id } = req.query;
  try {
    const result = await pool.query(
      `SELECT id, name FROM payment_methods
       WHERE (org_id = $1 OR org_id IS NULL) AND is_active = TRUE
       ORDER BY id`,
      [org_id || 1]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ================= PROVEEDORES =================
app.get('/api/providers', async (req, res) => {
  const { org_id } = req.query;
  try {
    const result = await pool.query(
      `SELECT * FROM providers WHERE org_id = $1 ORDER BY name`,
      [org_id || 1]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/providers', async (req, res) => {
  const { org_id, name, contact_phone, email, address, rfc, business_name, zip_code, tax_regime } = req.body;
  try {
    const result = await pool.query(
      `INSERT INTO providers (org_id, name, contact_phone, email, address, rfc, business_name, zip_code, tax_regime)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [org_id, name, contact_phone || null, email || null, address || null,
       rfc || null, business_name || null, zip_code || null, tax_regime || null]
    );
    res.json({ success: true, providerId: result.rows[0].id });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/providers/:id', async (req, res) => {
  const { id } = req.params;
  const { name, contact_phone, email, address, rfc, business_name, zip_code, tax_regime } = req.body;
  try {
    await pool.query(
      `UPDATE providers SET name=$1, contact_phone=$2, email=$3, address=$4,
       rfc=$5, business_name=$6, zip_code=$7, tax_regime=$8 WHERE id=$9`,
      [name, contact_phone || null, email || null, address || null,
       rfc || null, business_name || null, zip_code || null, tax_regime || null, id]
    );
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ================= CLIENTES =================
app.get('/api/customers', async (req, res) => {
  const { org_id } = req.query;
  try {
    const result = await pool.query(
      `SELECT * FROM customers WHERE org_id = $1 AND is_active = TRUE ORDER BY name`,
      [org_id || 1]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/customers', async (req, res) => {
  const { org_id, name, rfc, business_name, email, phone, address, zip_code, tax_regime } = req.body;
  try {
    const result = await pool.query(
      `INSERT INTO customers (org_id, name, rfc, business_name, email, phone, address, zip_code, tax_regime)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [org_id, name, rfc || null, business_name || null, email || null,
       phone || null, address || null, zip_code || null, tax_regime || null]
    );
    res.json({ success: true, customerId: result.rows[0].id });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/customers/:id', async (req, res) => {
  const { id } = req.params;
  const { name, rfc, business_name, email, phone, address, zip_code, tax_regime, is_active } = req.body;
  try {
    await pool.query(
      `UPDATE customers SET name=$1, rfc=$2, business_name=$3, email=$4,
       phone=$5, address=$6, zip_code=$7, tax_regime=$8, is_active=$9 WHERE id=$10`,
      [name, rfc || null, business_name || null, email || null, phone || null,
       address || null, zip_code || null, tax_regime || null, is_active ?? true, id]
    );
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ================= VENTAS =================
app.post('/api/sales', async (req, res) => {
  const { org_id, warehouse_id, register_id, items, payments, user_id, customer_id, discount_amount, discount_notes, random_code} = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    for (const item of items) {
      item.quantity = qty3(item.quantity);
      if (!(item.quantity > 0)) throw new Error('Cantidad inválida en la venta');
    }
    const subtotalVenta = items.reduce(
      (acc, item) => acc + round2(parseFloat(item.price) * item.quantity), 0
    );
  const totalConIva = Math.max(subtotalVenta - (Number(discount_amount) || 0), 0);

  const saleRes = await client.query(
      `INSERT INTO sales (org_id, warehouse_id, register_id, total, discount_amount, discount_notes, random_code, user_id, customer_id, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW()) RETURNING id`,
      [org_id || 1, warehouse_id || 1, regId(register_id), totalConIva, discount_amount || 0, discount_notes || null,
       random_code || null, user_id || null, customer_id || null]
    );

    const saleId = saleRes.rows[0].id;

    for (const item of items) {
      const detailRes = await client.query(
        `INSERT INTO sale_details (sale_id, product_id, quantity, unit_price, subtotal, weight_source)
        VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [saleId, item.id, item.quantity, item.price, round2(item.price * item.quantity), weightSrc(item.weight_source)]
      );
      const saleDetailId = detailRes.rows[0].id;

      const invRes = await client.query(
        `SELECT quantity FROM inventory WHERE org_id=$1 AND warehouse_id=$2 AND product_id=$3`,
        [org_id || 1, warehouse_id || 1, item.id]
      );
      const before = parseFloat(invRes.rows[0]?.quantity || 0);
      const after  = before - item.quantity;

      await client.query(
        `INSERT INTO inventory (org_id, warehouse_id, product_id, quantity)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (org_id, warehouse_id, product_id)
         DO UPDATE SET quantity = $4, last_update = NOW()`,
        [org_id || 1, warehouse_id || 1, item.id, after]
      );

          await client.query(
        `INSERT INTO inventory_movements
        (org_id, warehouse_id, product_id, movement_type, quantity,
          quantity_before, quantity_after, unit_cost, reference_type, reference_id, user_id, sale_detail_id)
        VALUES ($1,$2,$3,'venta',$4,$5,$6,$7,'sale',$8,$9,$10)`,
        [org_id || 1, warehouse_id || 1, item.id, item.quantity,
        before, after, item.price, saleId, user_id || null, saleDetailId]
      );
    }

    for (const pay of payments) {
      await client.query(
        `INSERT INTO sale_payments (sale_id, payment_method_id, amount) VALUES ($1,$2,$3)`,
        [saleId, pay.payment_method_id, pay.amount]
      );
    }


    if (customer_id) {
      const orgRes = await client.query(`SELECT loyalty_earn_pct FROM organizations WHERE id = $1`, [org_id || 1]);
      const pct = Number(orgRes.rows[0]?.loyalty_earn_pct || 0);
      if (pct > 0) {
        const earned = Number((totalConIva * (pct / 100)).toFixed(2));
        const custRes = await client.query(`SELECT wallet_balance FROM customers WHERE id = $1 FOR UPDATE`, [customer_id]);
        if (custRes.rows.length > 0) {
          const newBalance = Number(custRes.rows[0].wallet_balance) + earned;
          await client.query(`UPDATE customers SET wallet_balance = $1 WHERE id = $2`, [newBalance, customer_id]);
          await client.query(
            `INSERT INTO customer_wallet_movements (customer_id, sale_id, movement_type, amount, balance_after, notes)
             VALUES ($1,$2,'earn',$3,$4,'Compra en tienda')`,
            [customer_id, saleId, earned, newBalance]
          );
        }
      }
    }

    await client.query('COMMIT');
    res.json({ success: true, saleId });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});


// ================= COMPRAS =================
app.get('/api/purchases', async (req, res) => {
  const { org_id, from, to } = req.query;
  try {
    const result = await pool.query(
      `SELECT pu.*, pr.name AS provider_name, u.name AS user_name
       FROM purchases pu
       LEFT JOIN providers pr ON pr.id = pu.provider_id
       LEFT JOIN users u ON u.id = pu.user_id
       WHERE pu.org_id = $1
         AND ($2::date IS NULL OR pu.purchase_date >= $2::date)
         AND ($3::date IS NULL OR pu.purchase_date <= $3::date + interval '1 day')
       ORDER BY pu.purchase_date DESC`,
      [org_id || 1, from || null, to || null]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/purchases/:id/details', async (req, res) => {
  const { id } = req.params;
  try {
    const result = await pool.query(
      `SELECT pd.*, p.name AS product_name, p.sku
       FROM purchase_details pd
       JOIN products p ON p.id = pd.product_id
       WHERE pd.purchase_id = $1`,
      [id]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/purchases', async (req, res) => {
  const { org_id, warehouse_id, provider_id, purchase_type, folio, notes, items, user_id } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const total = items.reduce((acc, item) => {
      const totalPieces = (item.pieces || 0) + ((item.boxes || 0) * (item.pieces_per_box || 1));
      const subtotal    = totalPieces * item.unit_cost;
      return acc + (item.has_tax ? subtotal * (1 + (item.tax_rate || 16) / 100) : subtotal);
    }, 0);

    const purchaseRes = await client.query(
      `INSERT INTO purchases (org_id, warehouse_id, provider_id, total, purchase_type, folio, notes, user_id, purchase_date)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW()) RETURNING id`,
      [org_id, warehouse_id || 1, provider_id || null, total,
       purchase_type || 'factura', folio || null, notes || null, user_id || null]
    );
    const purchaseId = purchaseRes.rows[0].id;

    for (const item of items) {
      const totalPieces    = (item.pieces || 0) + ((item.boxes || 0) * (item.pieces_per_box || 1));
      const subtotal       = totalPieces * item.unit_cost;
      const subtotalWithTax = item.has_tax ? subtotal * (1 + (item.tax_rate || 16) / 100) : subtotal;

      await client.query(
        `INSERT INTO purchase_details
         (purchase_id, product_id, pieces, boxes, pieces_per_box, total_pieces,
          unit_cost, box_cost, subtotal, tax_rate, has_tax, subtotal_with_tax)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [purchaseId, item.product_id, item.pieces || 0, item.boxes || 0,
         item.pieces_per_box || 1, totalPieces, item.unit_cost,
         item.unit_cost * (item.pieces_per_box || 1),
         subtotal, item.tax_rate || 16, item.has_tax ?? true, subtotalWithTax]
      );

      const invRes = await client.query(
        `SELECT quantity FROM inventory WHERE org_id=$1 AND warehouse_id=$2 AND product_id=$3`,
        [org_id, warehouse_id || 1, item.product_id]
      );
      const before = parseFloat(invRes.rows[0]?.quantity || 0);
      const after  = before + totalPieces;

      await client.query(
        `INSERT INTO inventory (org_id, warehouse_id, product_id, quantity)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (org_id, warehouse_id, product_id)
         DO UPDATE SET quantity = $4, last_update = NOW()`,
        [org_id, warehouse_id || 1, item.product_id, after]
      );

      await client.query(
        `INSERT INTO inventory_movements
         (org_id, warehouse_id, product_id, movement_type, quantity,
          quantity_before, quantity_after, unit_cost, reference_type, reference_id, user_id)
         VALUES ($1,$2,$3,'compra',$4,$5,$6,$7,'purchase',$8,$9)`,
        [org_id, warehouse_id || 1, item.product_id, totalPieces,
         before, after, item.unit_cost, purchaseId, user_id || null]
      );

      await client.query(
        `INSERT INTO product_prices
         (sku, product_id, org_id, cost_no_tax, price_no_tax, price_with_tax,
          tax_rate, profit, profit_pct, created_by, notes)
         SELECT p.sku, p.id, $2, $3,
                cp.price_no_tax,
                cp.price_with_tax,
                cp.tax_rate,
                cp.price_no_tax - $3,
                CASE WHEN $3 > 0 THEN ((cp.price_no_tax - $3) / $3) * 100 ELSE 0 END,
                $4,
                'Actualización automática por compra #' || $5
         FROM products p
         LEFT JOIN v_current_prices cp ON cp.sku = p.sku AND cp.org_id = $2
         WHERE p.id = $1`,
        [item.product_id, org_id, item.unit_cost, user_id || null, purchaseId]
      );
    }

    await client.query('COMMIT');
    res.json({ success: true, purchaseId });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

// ================= INVENTARIO =================
app.get('/api/inventory', async (req, res) => {
  const { org_id, warehouse_id } = req.query;
  try {
    const result = await pool.query(
      `SELECT i.*, p.name AS product_name, p.sku, p.stock_alert_limit, p.unit_type,
              CASE WHEN i.quantity <= p.stock_alert_limit THEN true ELSE false END AS needs_reorder
       FROM inventory i
       JOIN products p ON p.id = i.product_id
       WHERE i.org_id = $1 AND i.warehouse_id = $2
       ORDER BY p.name`,
      [org_id || 1, warehouse_id || 1]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/inventory/movements', async (req, res) => {
  const { org_id, product_id, warehouse_id, from, to, movement_type } = req.query;

  let conditions = ['im.org_id = $1'];
  let params     = [org_id || 1];
  let i = 2;

  if (product_id)    { conditions.push(`im.product_id = $${i++}`);    params.push(product_id); }
  if (warehouse_id)  { conditions.push(`im.warehouse_id = $${i++}`);  params.push(warehouse_id); }
  if (movement_type) { conditions.push(`im.movement_type = $${i++}`); params.push(movement_type); }
  if (from)          { conditions.push(`im.created_at >= $${i++}`);   params.push(from); }
  if (to)            { conditions.push(`im.created_at <= $${i++}::date + interval '1 day'`); params.push(to); }

  try {
    const result = await pool.query(
      `SELECT
         im.id, im.movement_type, im.quantity, im.quantity_before, im.quantity_after,
         im.unit_cost, im.reference_type, im.reference_id, im.notes, im.created_at,
         p.name AS product_name, p.sku,
         w.name AS warehouse_name,
         u.name AS user_name
       FROM inventory_movements im
       JOIN products p ON p.id = im.product_id
       JOIN warehouses w ON w.id = im.warehouse_id
       LEFT JOIN users u ON u.id = im.user_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY im.created_at DESC
       LIMIT 500`,
      params
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


// ================= CAFETERÍA =================

// Buscar productos de cafetería por nombre
app.get('/api/cafe/products', async (req, res) => {
  const { org_id, q } = req.query;
  try {
    const result = await pool.query(
      `SELECT id, name, description, base_price
       FROM cafe_products
       WHERE org_id = $1 AND is_active = TRUE
         AND ($2::text IS NULL OR name ILIKE $3)
       ORDER BY name`,
      [org_id || 2, q || null, q ? `%${q}%` : null]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Obtener modificadores de un producto de cafetería
app.get('/api/cafe/products/:id/modifiers', async (req, res) => {
  const { id } = req.params;
  try {
    const groups = await pool.query(
      `SELECT mg.id, mg.name, mg.sort_order, mg.required, mg.multiple
       FROM cafe_modifier_groups mg
       JOIN cafe_product_modifiers pm ON pm.group_id = mg.id
       WHERE pm.cafe_product_id = $1 AND mg.is_active = TRUE
       ORDER BY pm.sort_order`,
      [id]
    );

    const result = await Promise.all(
      groups.rows.map(async (group) => {
        const options = await pool.query(
          `SELECT id, name, price_delta, ingredient_product_id,
                  ingredient_qty, ingredient_unit, sort_order
           FROM cafe_modifier_options
           WHERE group_id = $1 AND is_active = TRUE
           ORDER BY sort_order`,
          [group.id]
        );
        return { ...group, options: options.rows };
      })
    );

    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Buscar en TODAS las organizaciones (para cobro mixto)
app.get('/api/search/all', async (req, res) => {
  const { q } = req.query;
  if (!q || q.trim().length < 2) return res.json({ products: [], cafe: [] });

  try {
    const products = await pool.query(
      `SELECT id, sku, name, price_with_tax AS price, unit_type,
              pieces_per_box, org_id
       FROM v_products_full
       WHERE is_active = TRUE
         AND price_with_tax > 0
         AND (sku ILIKE $1 OR name ILIKE $1)
       ORDER BY name
       LIMIT 10`,
      [`%${q.trim()}%`]
    );

    const cafe = await pool.query(
      `SELECT id, name, base_price AS price, org_id,
              'cafe' AS type
       FROM cafe_products
       WHERE is_active = TRUE
         AND name ILIKE $1
       ORDER BY name
       LIMIT 10`,
      [`%${q.trim()}%`]
    );

    res.json({
      products: products.rows,
      cafe:     cafe.rows,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Registrar venta de cafetería (descuenta ingredientes del inventario)
app.post('/api/cafe/sales', async (req, res) => {
const { org_id, warehouse_id, register_id, items, payments, user_id, customer_id, discount_amount, discount_notes, random_code } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const subtotal = items.reduce((acc, item) => acc + (item.final_price * item.quantity), 0);
    const total = Math.max(subtotal - (Number(discount_amount) || 0), 0);

const saleRes = await client.query(
  `INSERT INTO sales (org_id, warehouse_id, register_id, total, discount_amount, discount_notes, random_code, user_id, customer_id, created_at)
   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW()) RETURNING id`,
  [org_id || 2, warehouse_id || 1, regId(register_id), total, discount_amount || 0, discount_notes || null,
   random_code || null, user_id || null, customer_id || null]
);
    const saleId = saleRes.rows[0].id;

    for (const item of items) {
      // Guardar el detalle de qué se vendió, capturando su id para poder
      // ligar los movimientos de inventario y así soportar devoluciones
      // de un solo producto específico dentro de la venta.
      const cafeDetailRes = await client.query(
        `INSERT INTO cafe_sale_details
         (sale_id, cafe_product_id, name, quantity, unit_price, subtotal, selected_options, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [saleId, item.cafe_product_id, item.name, item.quantity, item.final_price,
         item.final_price * item.quantity, JSON.stringify(item.selected_options || []), item.notes || null]
      );
      const cafeSaleDetailId = cafeDetailRes.rows[0].id;

      const recipe = await client.query(
        `SELECT ingredient_product_id, quantity, unit FROM cafe_recipes WHERE cafe_product_id = $1`,
        [item.cafe_product_id]
      );

      const modIngredients = (item.selected_options || [])
        .filter(o => o.ingredient_product_id && o.ingredient_qty > 0);

      const ingredientMap = {};
      for (const r of recipe.rows) {
        const key = r.ingredient_product_id;
        const isReplaced = modIngredients.some(m => m.replaces_ingredient_id === key);
        if (!isReplaced) ingredientMap[key] = (ingredientMap[key] || 0) + Number(r.quantity);
      }
      for (const m of modIngredients) {
        const key = m.ingredient_product_id;
        ingredientMap[key] = (ingredientMap[key] || 0) + Number(m.ingredient_qty);
      }

      for (const [productId, qty] of Object.entries(ingredientMap)) {
        const invRes = await client.query(
          `SELECT quantity FROM inventory WHERE org_id=$1 AND warehouse_id=$2 AND product_id=$3`,
          [org_id || 2, warehouse_id || 1, productId]
        );
        const before = parseFloat(invRes.rows[0]?.quantity || 0);
        const after = before - (qty * item.quantity);

        await client.query(
          `INSERT INTO inventory (org_id, warehouse_id, product_id, quantity)
           VALUES ($1,$2,$3,$4)
           ON CONFLICT (org_id, warehouse_id, product_id)
           DO UPDATE SET quantity = $4, last_update = NOW()`,
          [org_id || 2, warehouse_id || 1, productId, after]
        );

        await client.query(
          `INSERT INTO inventory_movements
           (org_id, warehouse_id, product_id, movement_type, quantity,
            quantity_before, quantity_after, unit_cost, reference_type, reference_id, user_id, cafe_sale_detail_id)
           VALUES ($1,$2,$3,'venta',$4,$5,$6,0,'sale',$7,$8,$9)`,
          [org_id || 2, warehouse_id || 1, productId, qty * item.quantity, before, after, saleId, user_id || null, cafeSaleDetailId]
        );
      }
    }

    for (const pay of payments) {
      await client.query(
        `INSERT INTO sale_payments (sale_id, payment_method_id, amount) VALUES ($1,$2,$3)`,
        [saleId, pay.payment_method_id, pay.amount]
      );
    }

    // Monedero — usa "total" (ya con descuento aplicado si lo hubo)
    if (customer_id) {
      const orgRes = await client.query(`SELECT loyalty_earn_pct FROM organizations WHERE id = $1`, [org_id || 2]);
      const pct = Number(orgRes.rows[0]?.loyalty_earn_pct || 0);
      if (pct > 0) {
        const earned = Number((total * (pct / 100)).toFixed(2));
        const custRes = await client.query(`SELECT wallet_balance FROM customers WHERE id = $1 FOR UPDATE`, [customer_id]);
        if (custRes.rows.length > 0) {
          const newBalance = Number(custRes.rows[0].wallet_balance) + earned;
          await client.query(`UPDATE customers SET wallet_balance = $1 WHERE id = $2`, [newBalance, customer_id]);
          await client.query(
            `INSERT INTO customer_wallet_movements (customer_id, sale_id, movement_type, amount, balance_after, notes)
             VALUES ($1,$2,'earn',$3,$4,'Compra en cafetería')`,
            [customer_id, saleId, earned, newBalance]
          );
        }
      }
    }

    await client.query('COMMIT');
    res.json({ success: true, saleId });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

// ================= CATÁLOGO CFDI =================
app.get('/api/cfdi-catalog', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT code, description FROM cfdi_usage_catalog WHERE is_active = TRUE ORDER BY code`
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ================= CLIENTES (extendido) =================

// Búsqueda rápida por teléfono o nombre (para el POS)
app.get('/api/customers/search', async (req, res) => {
  const { q, org_id } = req.query;
  if (!q || q.trim().length < 3) return res.json([]);
  try {
    const result = await pool.query(
      `SELECT DISTINCT c.id, c.name, c.email, c.wallet_balance,
              cp.phone AS matched_phone
       FROM customers c
       LEFT JOIN customer_phones cp ON cp.customer_id = c.id
       WHERE c.org_id = $1 AND c.is_active = TRUE
         AND (c.name ILIKE $2 OR cp.phone ILIKE $2)
       ORDER BY c.name
       LIMIT 10`,
      [org_id || 1, `%${q.trim()}%`]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Listado paginado
app.get('/api/customers/paginated', async (req, res) => {
  const { org_id, page = 1, limit = 20 } = req.query;
  const offset = (Number(page) - 1) * Number(limit);
  try {
    const totalRes = await pool.query(
      `SELECT COUNT(*) FROM customers WHERE org_id = $1 AND is_active = TRUE`,
      [org_id || 1]
    );
    const result = await pool.query(
      `SELECT id, name, email, wallet_balance, cfdi_usage
       FROM customers
       WHERE org_id = $1 AND is_active = TRUE
       ORDER BY name
       LIMIT $2 OFFSET $3`,
      [org_id || 1, limit, offset]
    );
    res.json({
      customers: result.rows,
      total: Number(totalRes.rows[0].count),
      page: Number(page),
      totalPages: Math.ceil(Number(totalRes.rows[0].count) / Number(limit)),
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Detalle completo (teléfonos, direcciones, historial de monedero)
app.get('/api/customers/:id/full', async (req, res) => {
  const { id } = req.params;
  try {
    const customer = await pool.query(`SELECT * FROM customers WHERE id = $1`, [id]);
    if (customer.rows.length === 0) return res.status(404).json({ error: 'Cliente no encontrado' });

    const phones = await pool.query(
      `SELECT id, phone, label, is_primary FROM customer_phones WHERE customer_id = $1 ORDER BY is_primary DESC`,
      [id]
    );
    const addresses = await pool.query(
      `SELECT * FROM customer_addresses WHERE customer_id = $1 ORDER BY is_primary DESC`,
      [id]
    );
    const walletHistory = await pool.query(
      `SELECT id, movement_type, amount, balance_after, notes, created_at
       FROM customer_wallet_movements
       WHERE customer_id = $1
       ORDER BY created_at DESC
       LIMIT 50`,
      [id]
    );

    res.json({
      ...customer.rows[0],
      phones: phones.rows,
      addresses: addresses.rows,
      wallet_history: walletHistory.rows,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Crear cliente con teléfonos y direcciones en un solo request
app.post('/api/customers/full', async (req, res) => {
  const { org_id, name, email, cfdi_usage, rfc, business_name, tax_regime, phones, addresses } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const custRes = await client.query(
      `INSERT INTO customers (org_id, name, email, cfdi_usage, rfc, business_name, tax_regime, wallet_balance)
       VALUES ($1,$2,$3,$4,$5,$6,$7,0) RETURNING id`,
      [org_id || 1, name, email || null, cfdi_usage || null,
       rfc || null, business_name || null, tax_regime || null]
    );
    const customerId = custRes.rows[0].id;

    for (const p of (phones || [])) {
      await client.query(
        `INSERT INTO customer_phones (customer_id, phone, label, is_primary) VALUES ($1,$2,$3,$4)`,
        [customerId, p.phone, p.label || 'Principal', p.is_primary || false]
      );
    }

    for (const a of (addresses || [])) {
      await client.query(
        `INSERT INTO customer_addresses
         (customer_id, label, street, ext_number, int_number, neighborhood, city, state, zip_code, references_text, is_primary)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [customerId, a.label || 'Casa', a.street || null, a.ext_number || null, a.int_number || null,
         a.neighborhood || null, a.city || null, a.state || null, a.zip_code || null,
         a.references_text || null, a.is_primary || false]
      );
    }

    await client.query('COMMIT');
    res.json({ success: true, customerId });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

// Ajuste manual de monedero (opcional, para casos especiales)
app.post('/api/customers/:id/wallet-adjustment', async (req, res) => {
  const { id } = req.params;
  const { amount, notes } = req.body; // amount puede ser negativo
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cust = await client.query(`SELECT wallet_balance FROM customers WHERE id = $1 FOR UPDATE`, [id]);
    if (cust.rows.length === 0) throw new Error('Cliente no encontrado');

    const newBalance = Number(cust.rows[0].wallet_balance) + Number(amount);
    await client.query(`UPDATE customers SET wallet_balance = $1 WHERE id = $2`, [newBalance, id]);
    await client.query(
      `INSERT INTO customer_wallet_movements (customer_id, movement_type, amount, balance_after, notes)
       VALUES ($1,'adjustment',$2,$3,$4)`,
      [id, amount, newBalance, notes || null]
    );

    await client.query('COMMIT');
    res.json({ success: true, newBalance });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

// Configuración de % de monedero por organización
app.get('/api/organizations/:id/loyalty-settings', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, loyalty_earn_pct FROM organizations WHERE id = $1`,
      [req.params.id]
    );
    res.json(result.rows[0] || { loyalty_earn_pct: 0 });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/organizations/:id/loyalty-settings', async (req, res) => {
  const { loyalty_earn_pct } = req.body;
  try {
    await pool.query(`UPDATE organizations SET loyalty_earn_pct = $1 WHERE id = $2`, [loyalty_earn_pct, req.params.id]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
const regId = (v) => Number(v) || 1;
// Granel: cantidades en kg con 3 decimales; importes redondeados a centavos por renglón.
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const qty3 = (n) => Math.round((Number(n) + Number.EPSILON) * 1000) / 1000;
const weightSrc = (v) => (v === 'scale' || v === 'manual' ? v : null);
app.get('/api/cash-registers', async (req, res) => {
  const { warehouse_id } = req.query;
  try {
    const result = await pool.query(
      `SELECT r.id, r.name, r.warehouse_id,
              EXISTS (SELECT 1 FROM cash_shifts s WHERE s.register_id = r.id AND s.status = 'open') AS has_open_shift
       FROM cash_registers r
       WHERE r.is_active = TRUE AND ($1::int IS NULL OR r.warehouse_id = $1)
       ORDER BY r.id`,
      [warehouse_id || null]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ================= CORTE DE CAJA =================
/*app.post('/api/cash-cuts', async (req, res) => {
  const {
    warehouse_id, user_id, counted_cash, denomination_breakdown, counted_methods,
    shift_id, fund_action, next_opening_fund, manual_adjustments,
  } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const lastCut = await client.query(
      `SELECT period_end FROM cash_cuts WHERE warehouse_id = $1 ORDER BY period_end DESC LIMIT 1`,
      [warehouse_id || 1]
    );
    const since = lastCut.rows[0]?.period_end || '1970-01-01';

    const salesRes = await client.query(
      `SELECT COALESCE(SUM(s.total), 0) AS sales_total
       FROM sales s WHERE s.warehouse_id = $1 AND s.created_at > $2`,
      [warehouse_id || 1, since]
    );

    const byMethod = await client.query(
      `SELECT pm.name AS method_name, COALESCE(SUM(sp.amount), 0) AS total
       FROM sale_payments sp
       JOIN sales s ON s.id = sp.sale_id
       JOIN payment_methods pm ON pm.id = sp.payment_method_id
       WHERE s.warehouse_id = $1 AND s.created_at > $2
       GROUP BY pm.name`,
      [warehouse_id || 1, since]
    );

    const returnsRes = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM sale_returns WHERE warehouse_id = $1 AND created_at > $2`,
      [warehouse_id || 1, since]
    );
    const returnsTotal = Number(returnsRes.rows[0].total);

    // Ventas netas de devoluciones, por método (esto faltaba declarar)
    const netByMethod = byMethod.rows.map(r => {
      const isCash = r.method_name.toLowerCase().includes('efectivo');
      const total = Number(r.total);
      return { method_name: r.method_name, total: isCash ? Math.max(total - returnsTotal, 0) : total };
    });

    let openingFund = 0;
    if (shift_id) {
      const shiftRes = await client.query(`SELECT opening_fund FROM cash_shifts WHERE id = $1`, [shift_id]);
      openingFund = Number(shiftRes.rows[0]?.opening_fund || 0);
    }

    const expensesRes = await client.query(
      `SELECT id, remaining_amount FROM expenses
       WHERE warehouse_id = $1 AND status = 'applied' AND remaining_amount > 0
       ORDER BY applied_at ASC`,
      [warehouse_id || 1]
    );
    const egressTotal = expensesRes.rows.reduce((a, e) => a + Number(e.remaining_amount), 0);

    const cashIdx = netByMethod.findIndex(m => m.method_name.toLowerCase().includes('efectivo'));
    let egressPool = egressTotal;
    let baseByMethod = netByMethod.map(m => ({ ...m }));

    if (cashIdx >= 0 && egressPool > 0) {
      const deduct = Math.min(baseByMethod[cashIdx].total, egressPool);
      baseByMethod[cashIdx].total = Number((baseByMethod[cashIdx].total - deduct).toFixed(2));
      egressPool -= deduct;
    }
    for (let idx = 0; idx < baseByMethod.length; idx++) {
      if (idx === cashIdx || egressPool <= 0) continue;
      const deduct = Math.min(baseByMethod[idx].total, egressPool);
      baseByMethod[idx].total = Number((baseByMethod[idx].total - deduct).toFixed(2));
      egressPool -= deduct;
    }
    const egressActuallyCovered = Number((egressTotal - egressPool).toFixed(2));

    // Única declaración de estas 2 variables (antes había una segunda copia rota con "cashFinal")
       // Reasignación: si lo confirmado en un método no-efectivo es distinto a lo
    // esperado, la diferencia se traslada al efectivo (si confirman menos
    // tarjeta de la esperada, ese faltante se asume cobrado en efectivo, y viceversa).
  let cardReassignment = 0;
    const byMethodFull = baseByMethod.map((m, idx) => {
      if (idx === cashIdx) return { ...m };
      const match = (counted_methods || []).find((cm) => cm.method_name === m.method_name);
      const counted = match ? Number(match.counted) : m.total;
      cardReassignment += m.total - counted;
      return { ...m, counted, difference: Number((counted - m.total).toFixed(2)) };
    });

    // Ajustes manuales por ventas olvidadas de registrar
    const manualCash = (manual_adjustments || [])
      .filter(a => a.method === 'efectivo')
      .reduce((a, x) => a + Number(x.amount), 0);
    const manualCardTotal = (manual_adjustments || [])
      .filter(a => a.method === 'tarjeta')
      .reduce((a, x) => a + Number(x.amount), 0);

    const cashSalesFinal = cashIdx >= 0 ? baseByMethod[cashIdx].total : 0;
    const expectedCashWithFund = Number(
      (cashSalesFinal + openingFund + cardReassignment + manualCash).toFixed(2)
    );
    const difference = Number((Number(counted_cash) - expectedCashWithFund).toFixed(2));

    // Consume el remaining_amount de cada egreso, más antiguo primero
    let poolToConsume = egressActuallyCovered;
    for (const exp of expensesRes.rows) {
      if (poolToConsume <= 0) break;
      const remaining = Number(exp.remaining_amount);
      const consume = Math.min(remaining, poolToConsume);
      await client.query(`UPDATE expenses SET remaining_amount = remaining_amount - $1 WHERE id = $2`, [consume, exp.id]);
      poolToConsume -= consume;
    }

    const cutResult = await client.query(
      `INSERT INTO cash_cuts
       (org_id, warehouse_id, user_id, period_start, period_end, sales_total,
        payments_breakdown, counted_cash, expected_cash, difference, denomination_breakdown, shift_id, manual_adjustments)
       VALUES (NULL,$1,$2,$3,NOW(),$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [warehouse_id || 1, user_id || null, since,
       Number(salesRes.rows[0].sales_total) + manualCash + manualCardTotal,
       JSON.stringify(byMethodFull), counted_cash, expectedCashWithFund, difference,
       JSON.stringify(denomination_breakdown || []), shift_id || null,
       JSON.stringify(manual_adjustments || [])]
    );
    const cutId = cutResult.rows[0].id;

    if (shift_id) {
      const carried = fund_action === 'carry';
      const finalNextFund = carried ? openingFund : Number(next_opening_fund || 0);

      await client.query(
        `UPDATE cash_shifts
         SET status='closed', closed_at=NOW(), closed_by_user_id=$1,
             fund_carried=$2, next_opening_fund=$3, cash_cut_id=$4
         WHERE id=$5`,
        [user_id || null, carried, finalNextFund, cutId, shift_id]
      );
    }

    await client.query('COMMIT');
    res.json({
      success: true, cutId, expectedCash: expectedCashWithFund, difference,
      openingFund, returnsTotal, egressCovered: egressActuallyCovered, byMethodFull,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});*/

// Resumen desde el último corte (o desde siempre si no hay ninguno)
app.get('/api/cash-cuts/summary', async (req, res) => {
  const { register_id, shift_id } = req.query;
  const reg = regId(register_id);
  try {
    const lastCut = await pool.query(
      `SELECT period_end FROM cash_cuts WHERE register_id = $1 ORDER BY period_end DESC LIMIT 1`,
      [reg]
    );
    const since = lastCut.rows[0]?.period_end || '1970-01-01';

    const salesRes = await pool.query(
      `SELECT COALESCE(SUM(s.total), 0) AS sales_total, COUNT(*) AS sale_count
       FROM sales s WHERE s.register_id = $1 AND s.created_at > $2 AND NOT s.is_cancelled`,
      [reg, since]
    );

    const byMethod = await pool.query(
      `SELECT pm.name AS method_name, COALESCE(SUM(sp.amount), 0) AS total
       FROM sale_payments sp
       JOIN sales s ON s.id = sp.sale_id
       JOIN payment_methods pm ON pm.id = sp.payment_method_id
       WHERE s.register_id = $1 AND s.created_at > $2 AND NOT s.is_cancelled
       GROUP BY pm.name ORDER BY pm.name`,
      [reg, since]
    );

    // Dinero devuelto desde ESTA caja. La cancelación total de una venta de esta misma caja
    // y del periodo abierto no cuenta: esa venta simplemente ya no suma.
    const returnsRes = await pool.query(
      `SELECT COALESCE(SUM(r.amount), 0) AS total
       FROM sale_returns r
       JOIN sales s ON s.id = r.original_sale_id
       WHERE r.register_id = $1 AND r.created_at > $2
         AND ( s.created_at <= $2 OR s.register_id <> $1
               OR (r.return_type = 'partial' AND NOT s.is_cancelled) )`,
      [reg, since]
    );
    const returnsTotal = Number(returnsRes.rows[0].total);

    // Ventas por método (bruto). Las devoluciones se muestran aparte
    // y se restan del efectivo esperado.
    const netByMethod = byMethod.rows.map(r => ({
      method_name: r.method_name,
      total: Number(r.total),
    }));

    // Detalle de devoluciones del período (tickets afectados)
    const returnsList = await pool.query(
     `SELECT sr.id, sr.original_sale_id, sr.amount, sr.reason, sr.created_at, u.name AS user_name,
        COALESCE(json_agg(json_build_object(
          'product_name', i.product_name, 'quantity', i.quantity,
          'amount', i.amount, 'restocked', i.restocked
        )) FILTER (WHERE i.id IS NOT NULL), '[]') AS items
 FROM sale_returns sr
 JOIN sales s ON s.id = sr.original_sale_id
 LEFT JOIN sale_return_items i ON i.return_id = sr.id
 LEFT JOIN users u ON u.id = sr.user_id
 WHERE sr.register_id = $1 AND sr.created_at > $2
   AND ( s.created_at <= $2 OR s.register_id <> $1 OR (sr.return_type = 'partial' AND NOT s.is_cancelled) )
 GROUP BY sr.id, u.name
 ORDER BY sr.created_at`,
      [reg, since]
    );

    let openingFund = 0;
    if (shift_id) {
      const shiftRes = await pool.query(`SELECT opening_fund FROM cash_shifts WHERE id = $1`, [shift_id]);
      openingFund = Number(shiftRes.rows[0]?.opening_fund || 0);
    }

    // Egresos aplicados en ESTA caja y aún no cubiertos (más antiguos primero)
    const expensesRes = await pool.query(
      `SELECT id, concept, amount, remaining_amount, applied_at
       FROM expenses
       WHERE register_id = $1 AND status = 'applied' AND remaining_amount > 0
       ORDER BY applied_at ASC`,
      [reg]
    );
    const egressTotal = expensesRes.rows.reduce((a, e) => a + Number(e.remaining_amount), 0);

    // Deducir egresos: primero de efectivo, luego del resto — el fondo NO se toca aquí
    const cashIdx = netByMethod.findIndex(m => m.method_name.toLowerCase().includes('efectivo'));
    let egressPool = egressTotal;
    let finalByMethod = netByMethod.map(m => ({ ...m }));

    if (cashIdx >= 0 && egressPool > 0) {
      const deduct = Math.min(finalByMethod[cashIdx].total, egressPool);
      finalByMethod[cashIdx].total = Number((finalByMethod[cashIdx].total - deduct).toFixed(2));
      egressPool -= deduct;
    }
    for (let idx = 0; idx < finalByMethod.length; idx++) {
      if (idx === cashIdx || egressPool <= 0) continue;
      const deduct = Math.min(finalByMethod[idx].total, egressPool);
      finalByMethod[idx].total = Number((finalByMethod[idx].total - deduct).toFixed(2));
      egressPool -= deduct;
    }
    const egressCovered = Number((egressTotal - egressPool).toFixed(2));
    const egressUncovered = Number(egressPool.toFixed(2));

    // El fondo se suma UNA sola vez; las devoluciones (dinero que salió) se restan
    const cashSalesFinal = cashIdx >= 0 ? finalByMethod[cashIdx].total : 0;
    const cashExpectedTotal = Number((cashSalesFinal + openingFund - returnsTotal).toFixed(2));

    res.json({
      period_start: since,
      sales_total: Number(salesRes.rows[0].sales_total),
      sale_count: Number(salesRes.rows[0].sale_count),
      by_method: finalByMethod,
      opening_fund: openingFund,
      returns_total: returnsTotal,
      returns: returnsList.rows.map(r => ({
        id: r.id,
        original_sale_id: r.original_sale_id,
        amount: Number(r.amount),
        reason: r.reason,
        created_at: r.created_at,
        user_name: r.user_name,
        items: r.items,
      })),
      expenses: expensesRes.rows.map(e => ({
        id: e.id, concept: e.concept, amount: Number(e.amount), remaining_amount: Number(e.remaining_amount),
      })),
      egress_total: egressTotal,
      egress_covered: egressCovered,
      egress_uncovered: egressUncovered,
      cash_expected_total: cashExpectedTotal,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
// Cerrar el corte con el efectivo contado físicamente
// Cerrar el corte con el efectivo contado físicamente
app.post('/api/cash-cuts', async (req, res) => {
  const {
    warehouse_id, register_id, user_id, counted_cash, denomination_breakdown, counted_methods,
    shift_id, fund_action, next_opening_fund, manual_adjustments,
  } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // El turno manda: el corte es de la caja del turno (si viene); si no, de la caja indicada
    let reg = regId(register_id);
    if (shift_id) {
      const sh = await client.query(
        `SELECT register_id, status FROM cash_shifts WHERE id = $1 FOR UPDATE`, [shift_id]);
      if (sh.rows.length === 0) throw new Error('El turno no existe');
      if (sh.rows[0].status !== 'open') throw new Error('Este turno ya se cerró. Vuelve a abrir la caja.');
      reg = sh.rows[0].register_id;
    }
    // Dos cortes al mismo tiempo en la misma caja: el segundo espera al primero
    await client.query('SELECT pg_advisory_xact_lock(918273, $1)', [reg]);

    const lastCut = await client.query(
      `SELECT period_end FROM cash_cuts WHERE register_id = $1 ORDER BY period_end DESC LIMIT 1`,
      [reg]
    );
    const since = lastCut.rows[0]?.period_end || '1970-01-01';

    const salesRes = await client.query(
      `SELECT COALESCE(SUM(s.total), 0) AS sales_total
       FROM sales s WHERE s.register_id = $1 AND s.created_at > $2 AND NOT s.is_cancelled`,
      [reg, since]
    );

    const byMethod = await client.query(
      `SELECT pm.name AS method_name, COALESCE(SUM(sp.amount), 0) AS total
       FROM sale_payments sp
       JOIN sales s ON s.id = sp.sale_id
       JOIN payment_methods pm ON pm.id = sp.payment_method_id
       WHERE s.register_id = $1 AND s.created_at > $2 AND NOT s.is_cancelled
       GROUP BY pm.name`,
      [reg, since]
    );

    const returnsRes = await client.query(
      `SELECT COALESCE(SUM(r.amount), 0) AS total
       FROM sale_returns r
       JOIN sales s ON s.id = r.original_sale_id
       WHERE r.register_id = $1 AND r.created_at > $2
         AND ( s.created_at <= $2 OR s.register_id <> $1
               OR (r.return_type = 'partial' AND NOT s.is_cancelled) )`,
      [reg, since]
    );
    const returnsTotal = Number(returnsRes.rows[0].total);

    // Ventas por método (bruto). Las devoluciones se restan aparte del efectivo esperado.
    const netByMethod = byMethod.rows.map(r => ({
      method_name: r.method_name,
      total: Number(r.total),
    }));

    let openingFund = 0;
    if (shift_id) {
      const shiftRes = await client.query(`SELECT opening_fund FROM cash_shifts WHERE id = $1`, [shift_id]);
      openingFund = Number(shiftRes.rows[0]?.opening_fund || 0);
    }

    const expensesRes = await client.query(
      `SELECT id, remaining_amount FROM expenses
       WHERE register_id = $1 AND status = 'applied' AND remaining_amount > 0
       ORDER BY applied_at ASC`,
      [reg]
    );
    const egressTotal = expensesRes.rows.reduce((a, e) => a + Number(e.remaining_amount), 0);

    const cashIdx = netByMethod.findIndex(m => m.method_name.toLowerCase().includes('efectivo'));
    let egressPool = egressTotal;
    let baseByMethod = netByMethod.map(m => ({ ...m }));

    if (cashIdx >= 0 && egressPool > 0) {
      const deduct = Math.min(baseByMethod[cashIdx].total, egressPool);
      baseByMethod[cashIdx].total = Number((baseByMethod[cashIdx].total - deduct).toFixed(2));
      egressPool -= deduct;
    }
    for (let idx = 0; idx < baseByMethod.length; idx++) {
      if (idx === cashIdx || egressPool <= 0) continue;
      const deduct = Math.min(baseByMethod[idx].total, egressPool);
      baseByMethod[idx].total = Number((baseByMethod[idx].total - deduct).toFixed(2));
      egressPool -= deduct;
    }
    const egressActuallyCovered = Number((egressTotal - egressPool).toFixed(2));

    // Reasignación: si lo confirmado en un método no-efectivo es distinto a lo esperado,
    // la diferencia se traslada al efectivo (confirman menos tarjeta => se cobró en efectivo).
    let cardReassignment = 0;
    const byMethodFull = baseByMethod.map((m, idx) => {
      if (idx === cashIdx) return { ...m };
      const match = (counted_methods || []).find((cm) => cm.method_name === m.method_name);
      const counted = match ? Number(match.counted) : m.total;
      cardReassignment += m.total - counted;
      return { ...m, counted, difference: Number((counted - m.total).toFixed(2)) };
    });

    // Ajustes manuales por ventas olvidadas de registrar
    const manualCash = (manual_adjustments || [])
      .filter(a => a.method === 'efectivo')
      .reduce((a, x) => a + Number(x.amount), 0);
    const manualCardTotal = (manual_adjustments || [])
      .filter(a => a.method === 'tarjeta')
      .reduce((a, x) => a + Number(x.amount), 0);

    const cashSalesFinal = cashIdx >= 0 ? baseByMethod[cashIdx].total : 0;
    const expectedCashWithFund = Number(
      (cashSalesFinal + openingFund - returnsTotal + cardReassignment + manualCash).toFixed(2)
    );
    const difference = Number((Number(counted_cash) - expectedCashWithFund).toFixed(2));

    // Consume el remaining_amount de cada egreso, más antiguo primero
    let poolToConsume = egressActuallyCovered;
    for (const exp of expensesRes.rows) {
      if (poolToConsume <= 0) break;
      const remaining = Number(exp.remaining_amount);
      const consume = Math.min(remaining, poolToConsume);
      await client.query(`UPDATE expenses SET remaining_amount = remaining_amount - $1 WHERE id = $2`, [consume, exp.id]);
      poolToConsume -= consume;
    }

    const cutResult = await client.query(
      `INSERT INTO cash_cuts
       (org_id, warehouse_id, register_id, user_id, period_start, period_end, sales_total,
        payments_breakdown, counted_cash, expected_cash, difference, denomination_breakdown, shift_id, manual_adjustments)
       VALUES (NULL,$1,$12,$2,$3,NOW(),$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [warehouse_id || 1, user_id || null, since,
       Number(salesRes.rows[0].sales_total) + manualCash + manualCardTotal,
       JSON.stringify(byMethodFull), counted_cash, expectedCashWithFund, difference,
       JSON.stringify(denomination_breakdown || []), shift_id || null,
       JSON.stringify(manual_adjustments || []), reg]
    );
    const cutId = cutResult.rows[0].id;

    if (shift_id) {
      const carried = fund_action === 'carry';
      const finalNextFund = carried ? openingFund : Number(next_opening_fund || 0);

      await client.query(
        `UPDATE cash_shifts
         SET status='closed', closed_at=NOW(), closed_by_user_id=$1,
             fund_carried=$2, next_opening_fund=$3, cash_cut_id=$4
         WHERE id=$5`,
        [user_id || null, carried, finalNextFund, cutId, shift_id]
      );
    }

    await client.query('COMMIT');
    res.json({
      success: true, cutId, expectedCash: expectedCashWithFund, difference,
      openingFund, returnsTotal, egressCovered: egressActuallyCovered, byMethodFull,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});


// Historial de cortes ya realizados
// Historial de cortes ya realizados
app.get('/api/cash-cuts', async (req, res) => {
  const { warehouse_id, register_id, page = 1, limit = 15 } = req.query;
  const offset = (Number(page) - 1) * Number(limit);
  // Con register_id: solo los cortes de esa caja. Sin él: todos los del almacén (como antes).
  const regFilter = register_id ? Number(register_id) : null;
  try {
    const totalRes = await pool.query(
      `SELECT COUNT(*) FROM cash_cuts WHERE warehouse_id = $1 AND ($2::int IS NULL OR register_id = $2)`,
      [warehouse_id || 1, regFilter]
    );
    const result = await pool.query(
      `SELECT cc.id, cc.period_start, cc.period_end, cc.sales_total,
              cc.counted_cash, cc.expected_cash, cc.difference,
              cc.payments_breakdown, cc.manual_adjustments,
              u.name AS user_name,
              cs.opening_fund,
              cc.register_id, cr.name AS register_name,
              (SELECT COALESCE(SUM(r.amount), 0)
                 FROM sale_returns r
                 JOIN sales s2 ON s2.id = r.original_sale_id
                WHERE r.register_id = cc.register_id
                  AND r.created_at > cc.period_start
                  AND r.created_at <= cc.period_end
                  AND ( s2.created_at <= cc.period_start OR s2.register_id <> cc.register_id
                        OR (r.return_type = 'partial' AND NOT s2.is_cancelled) )) AS returns_total
       FROM cash_cuts cc
       LEFT JOIN users u ON u.id = cc.user_id
       LEFT JOIN cash_shifts cs ON cs.id = cc.shift_id
       LEFT JOIN cash_registers cr ON cr.id = cc.register_id
       WHERE cc.warehouse_id = $1 AND ($4::int IS NULL OR cc.register_id = $4)
       ORDER BY cc.period_end DESC
       LIMIT $2 OFFSET $3`,
      [warehouse_id || 1, limit, offset, regFilter]
    );
    res.json({
      cuts: result.rows,
      total: Number(totalRes.rows[0].count),
      page: Number(page),
      totalPages: Math.ceil(Number(totalRes.rows[0].count) / Number(limit)),
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


app.get('/api/cash-cuts/summary/by-org', async (req, res) => {
  const { register_id } = req.query;
  const reg = regId(register_id);
  try {
    const lastCut = await pool.query(
      `SELECT period_end FROM cash_cuts WHERE register_id = $1 ORDER BY period_end DESC LIMIT 1`,
      [reg]
    );
    const since = lastCut.rows[0]?.period_end || '1970-01-01';

    // Se basa en JOIN contra "organizations" activas — cualquier org nueva
    // que tenga ventas en el período aparece automáticamente, sin tocar código.
    const salesByOrg = await pool.query(
      `SELECT o.id AS org_id, o.name AS org_name,
              COALESCE(SUM(s.total), 0) AS sales_total, COUNT(s.id) AS sale_count
       FROM organizations o
       LEFT JOIN sales s ON s.org_id = o.id AND s.register_id = $1 AND s.created_at > $2 AND NOT s.is_cancelled
       WHERE o.is_active = TRUE
       GROUP BY o.id, o.name
       ORDER BY o.name`,
      [reg, since]
    );

    const methodsByOrg = await pool.query(
      `SELECT s.org_id, pm.name AS method_name, COALESCE(SUM(sp.amount), 0) AS total
       FROM sale_payments sp
       JOIN sales s ON s.id = sp.sale_id
       JOIN payment_methods pm ON pm.id = sp.payment_method_id
       WHERE s.register_id = $1 AND s.created_at > $2 AND NOT s.is_cancelled
       GROUP BY s.org_id, pm.name`,
      [reg, since]
    );

    const result = salesByOrg.rows.map(org => ({
      org_id: org.org_id,
      org_name: org.org_name,
      sales_total: Number(org.sales_total),
      sale_count: Number(org.sale_count),
      by_method: methodsByOrg.rows
        .filter(m => m.org_id === org.org_id)
        .map(m => ({ method_name: m.method_name, total: Number(m.total) })),
    }));

    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/customers/full/:id', async (req, res) => {
  const { id } = req.params;
  const { name, email, cfdi_usage, rfc, business_name, tax_regime, phones, addresses } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    await client.query(
      `UPDATE customers SET name=$1, email=$2, cfdi_usage=$3, rfc=$4, business_name=$5, tax_regime=$6 WHERE id=$7`,
      [name, email || null, cfdi_usage || null, rfc || null, business_name || null, tax_regime || null, id]
    );

    // Reemplaza teléfonos y direcciones completos (más simple y confiable que sincronizar uno a uno)
    await client.query(`DELETE FROM customer_phones WHERE customer_id = $1`, [id]);
    for (const p of (phones || [])) {
      await client.query(
        `INSERT INTO customer_phones (customer_id, phone, label, is_primary) VALUES ($1,$2,$3,$4)`,
        [id, p.phone, p.label || 'Principal', p.is_primary || false]
      );
    }

    await client.query(`DELETE FROM customer_addresses WHERE customer_id = $1`, [id]);
    for (const a of (addresses || [])) {
      await client.query(
        `INSERT INTO customer_addresses
         (customer_id, label, street, ext_number, int_number, neighborhood, city, state, zip_code, references_text, is_primary)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [id, a.label || 'Casa', a.street || null, a.ext_number || null, a.int_number || null,
         a.neighborhood || null, a.city || null, a.state || null, a.zip_code || null, a.references_text || null, a.is_primary || false]
      );
    }

    await client.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

// Ventas detalladas de un corte YA CERRADO (para reimprimir desde el historial)
app.get('/api/cash-cuts/:id/sales', async (req, res) => {
  const { id } = req.params;
  try {
    const cut = await pool.query(
      `SELECT cc.*, u.name AS user_name, cs.opening_fund, cr.name AS register_name,
              (SELECT COALESCE(SUM(r.amount), 0) FROM sale_returns r
                 JOIN sales s2 ON s2.id = r.original_sale_id
                WHERE r.register_id = cc.register_id
                  AND r.created_at > cc.period_start
                  AND r.created_at <= cc.period_end
                  AND ( s2.created_at <= cc.period_start OR s2.register_id <> cc.register_id
                        OR (r.return_type = 'partial' AND NOT s2.is_cancelled) )) AS returns_total
       FROM cash_cuts cc
       LEFT JOIN users u ON u.id = cc.user_id
       LEFT JOIN cash_shifts cs ON cs.id = cc.shift_id
       LEFT JOIN cash_registers cr ON cr.id = cc.register_id
       WHERE cc.id = $1`,
      [id]
    );
    if (cut.rows.length === 0) return res.status(404).json({ error: 'Corte no encontrado' });

    const { register_id, period_start, period_end } = cut.rows[0];

    const sales = await pool.query(
      `SELECT s.id, s.org_id, o.name AS org_name, s.total, s.created_at, s.is_cancelled, 
              COALESCE(
                json_agg(json_build_object('method_name', pm.name, 'amount', sp.amount))
                FILTER (WHERE sp.id IS NOT NULL), '[]'
              ) AS payments
       FROM sales s
       JOIN organizations o ON o.id = s.org_id
       LEFT JOIN sale_payments sp ON sp.sale_id = s.id
       LEFT JOIN payment_methods pm ON pm.id = sp.payment_method_id
       WHERE s.register_id = $1 AND s.created_at > $2 AND s.created_at <= $3
       GROUP BY s.id, o.name
       ORDER BY s.created_at ASC`,
      [register_id, period_start, period_end]
    );

    res.json({ cut: cut.rows[0], sales: sales.rows });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
// Ventas del período ACTUAL (aún no se ha cerrado el corte) — para imprimir un preview
app.get('/api/cash-cuts/current-sales', async (req, res) => {
  const { register_id } = req.query;
  const reg = regId(register_id);
  try {
    const lastCut = await pool.query(
      `SELECT period_end FROM cash_cuts WHERE register_id = $1 ORDER BY period_end DESC LIMIT 1`,
      [reg]
    );
    const since = lastCut.rows[0]?.period_end || '1970-01-01';

    const sales = await pool.query(
      `SELECT s.id, s.org_id, o.name AS org_name, s.total, s.created_at, s.is_cancelled, 
              COALESCE(
                json_agg(json_build_object('method_name', pm.name, 'amount', sp.amount))
                FILTER (WHERE sp.id IS NOT NULL), '[]'
              ) AS payments
       FROM sales s
       JOIN organizations o ON o.id = s.org_id
       LEFT JOIN sale_payments sp ON sp.sale_id = s.id
       LEFT JOIN payment_methods pm ON pm.id = sp.payment_method_id
       WHERE s.register_id = $1 AND s.created_at > $2
       GROUP BY s.id, o.name
       ORDER BY s.created_at ASC`,
      [reg, since]
    );

    res.json({ period_start: since, sales: sales.rows });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});



// ================= PRODUCTOS: LISTADO Y EDICIÓN (para el dashboard) =================
 

 
app.put('/api/products/:id', async (req, res) => {
  const { id } = req.params;
  const {
    name, description, category, unit_type, pieces_per_box, stock_alert_limit,
    org_id, cost_no_tax, price_no_tax, price_with_tax, tax_rate, user_id,
  } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
 
    await client.query(
      `UPDATE products SET name=$1, description=$2, category=$3, unit_type=$4,
       pieces_per_box=$5, stock_alert_limit=$6 WHERE id=$7`,
      [name, description || null, category || null, unit_type || 'pieza',
       pieces_per_box || 1, stock_alert_limit || 5, id]
    );
 
    // Si mandan precio nuevo, se agrega una fila nueva en product_prices (historial de precios)
    if ((price_with_tax || price_no_tax) && org_id) {
      const skuRes = await client.query(`SELECT sku FROM products WHERE id = $1`, [id]);
      const sku = skuRes.rows[0]?.sku;
      const priceSinIva = price_no_tax || (price_with_tax / 1.16);
      const precioConIva = price_with_tax || (price_no_tax * 1.16);
      const profit = priceSinIva - (cost_no_tax || 0);
      const profitPct = cost_no_tax > 0 ? (profit / cost_no_tax) * 100 : 0;
 
      await client.query(
        `INSERT INTO product_prices
         (sku, product_id, org_id, cost_no_tax, price_no_tax, price_with_tax, tax_rate, profit, profit_pct, created_by, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'Editado desde dashboard')`,
        [sku, id, org_id, cost_no_tax || 0, priceSinIva, precioConIva, tax_rate || 16, profit, profitPct, user_id || null]
      );
    }
 
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});
 
app.put('/api/products/:id/toggle-active', async (req, res) => {
  const { id } = req.params;
  const { org_id, is_active } = req.body;
  try {
    await pool.query(
      `UPDATE organization_products SET is_active = $1 WHERE product_id = $2 AND org_id = $3`,
      [is_active, id, org_id || 1]
    );
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
 
// ================= CAFETERÍA: CRUD DE PRODUCTOS (para el dashboard) =================
 
app.get('/api/cafe/products/list', async (req, res) => {
  const { org_id } = req.query;
  try {
    const result = await pool.query(
      `SELECT id, name, description, base_price, is_active
       FROM cafe_products WHERE org_id = $1 ORDER BY name`,
      [org_id || 2]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
 
app.post('/api/cafe/products', async (req, res) => {
  const { org_id, name, description, base_price } = req.body;
  try {
    const result = await pool.query(
      `INSERT INTO cafe_products (org_id, name, description, base_price) VALUES ($1,$2,$3,$4) RETURNING id`,
      [org_id || 2, name, description || null, base_price || 0]
    );
    res.json({ success: true, id: result.rows[0].id });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
 
app.put('/api/cafe/products/:id', async (req, res) => {
  const { id } = req.params;
  const { name, description, base_price, is_active } = req.body;
  try {
    await pool.query(
      `UPDATE cafe_products SET name=$1, description=$2, base_price=$3, is_active=$4 WHERE id=$5`,
      [name, description || null, base_price || 0, is_active ?? true, id]
    );
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
 
// ================= CAFETERÍA: CRUD DE GRUPOS DE MODIFICADORES =================
 
app.get('/api/cafe/modifier-groups', async (req, res) => {
  const { org_id } = req.query;
  try {
    const result = await pool.query(
      `SELECT id, name, sort_order, required, multiple, is_active
       FROM cafe_modifier_groups WHERE org_id = $1 ORDER BY sort_order, name`,
      [org_id || 2]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
 
app.post('/api/cafe/modifier-groups', async (req, res) => {
  const { org_id, name, sort_order, required, multiple } = req.body;
  try {
    const result = await pool.query(
      `INSERT INTO cafe_modifier_groups (org_id, name, sort_order, required, multiple)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [org_id || 2, name, sort_order || 0, required || false, multiple || false]
    );
    res.json({ success: true, id: result.rows[0].id });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
 
app.put('/api/cafe/modifier-groups/:id', async (req, res) => {
  const { id } = req.params;
  const { name, sort_order, required, multiple, is_active } = req.body;
  try {
    await pool.query(
      `UPDATE cafe_modifier_groups SET name=$1, sort_order=$2, required=$3, multiple=$4, is_active=$5 WHERE id=$6`,
      [name, sort_order || 0, required || false, multiple || false, is_active ?? true, id]
    );
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
 
// ================= CAFETERÍA: CRUD DE OPCIONES DE MODIFICADORES =================
 
app.get('/api/cafe/modifier-groups/:groupId/options', async (req, res) => {
  const { groupId } = req.params;
  try {
    const result = await pool.query(
      `SELECT id, name, price_delta, ingredient_product_id, ingredient_qty, ingredient_unit, sort_order, is_active
       FROM cafe_modifier_options WHERE group_id = $1 ORDER BY sort_order`,
      [groupId]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
 
app.post('/api/cafe/modifier-options', async (req, res) => {
  const { group_id, name, price_delta, ingredient_product_id, ingredient_qty, ingredient_unit, sort_order } = req.body;
  try {
    const result = await pool.query(
      `INSERT INTO cafe_modifier_options
       (group_id, name, price_delta, ingredient_product_id, ingredient_qty, ingredient_unit, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [group_id, name, price_delta || 0, ingredient_product_id || null, ingredient_qty || 0, ingredient_unit || null, sort_order || 0]
    );
    res.json({ success: true, id: result.rows[0].id });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
 
app.put('/api/cafe/modifier-options/:id', async (req, res) => {
  const { id } = req.params;
  const { name, price_delta, ingredient_product_id, ingredient_qty, ingredient_unit, sort_order, is_active } = req.body;
  try {
    await pool.query(
      `UPDATE cafe_modifier_options
       SET name=$1, price_delta=$2, ingredient_product_id=$3, ingredient_qty=$4, ingredient_unit=$5, sort_order=$6, is_active=$7
       WHERE id=$8`,
      [name, price_delta || 0, ingredient_product_id || null, ingredient_qty || 0, ingredient_unit || null, sort_order || 0, is_active ?? true, id]
    );
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
 
// ================= CAFETERÍA: LIGAR/DESLIGAR GRUPOS A PRODUCTOS =================
 
app.post('/api/cafe/products/:id/modifier-groups', async (req, res) => {
  const { id } = req.params;
  const { group_id, sort_order } = req.body;
  try {
    await pool.query(
      `INSERT INTO cafe_product_modifiers (cafe_product_id, group_id, sort_order) VALUES ($1,$2,$3)`,
      [id, group_id, sort_order || 0]
    );
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
 
app.delete('/api/cafe/products/:id/modifier-groups/:groupId', async (req, res) => {
  const { id, groupId } = req.params;
  try {
    await pool.query(
      `DELETE FROM cafe_product_modifiers WHERE cafe_product_id = $1 AND group_id = $2`,
      [id, groupId]
    );
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
 
// ================= REPORTES =================
 
// Ventas del día agrupadas (para gráfica de barras / tabla)
app.get('/api/reports/sales-daily', async (req, res) => {
  const { warehouse_id } = req.query;
  let { from, to } = req.query;
   if (!from && !to) {
    const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' });
    from = hoy; to = hoy;
  }
  try {
    const result = await pool.query(
      `WITH base AS (
         SELECT s.*, s.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Mexico_City' AS local_time
         FROM sales s
         WHERE s.warehouse_id = $1
           AND s.org_id = 2
       ),
       ventas AS (
         SELECT
           DATE(local_time) AS day,
           COUNT(*) FILTER (WHERE NOT is_cancelled) AS sale_count,
           COUNT(*) FILTER (WHERE is_cancelled) AS cancelled_count,
           COALESCE(SUM(total) FILTER (WHERE NOT is_cancelled), 0) AS total,
           COALESCE(SUM(total) FILTER (WHERE NOT is_cancelled AND org_id = 1), 0) AS total_tienda,
           COALESCE(SUM(total) FILTER (WHERE NOT is_cancelled AND org_id = 2), 0) AS total_cafe,
           COALESCE(SUM(discount_amount) FILTER (WHERE NOT is_cancelled), 0) AS total_descuentos,
           COALESCE(SUM(total) FILTER (WHERE is_cancelled), 0) AS total_cancelaciones
         FROM base
         WHERE ($2::date IS NULL OR local_time >= $2::date)
           AND ($3::date IS NULL OR local_time < $3::date + interval '1 day')
         GROUP BY DATE(local_time)
       ),
       devoluciones AS (
         SELECT DATE(sr.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Mexico_City') AS day,
                COALESCE(SUM(sr.amount) FILTER (WHERE sr.return_type = 'partial'), 0) AS total_devoluciones
         FROM sale_returns sr
         JOIN sales s ON s.id = sr.original_sale_id
         WHERE s.warehouse_id = $1 AND s.org_id = 2
           AND ($2::date IS NULL OR (sr.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Mexico_City') >= $2::date)
           AND ($3::date IS NULL OR (sr.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Mexico_City') < $3::date + interval '1 day')
         GROUP BY day
       )
       SELECT
         COALESCE(v.day, d.day) AS day,
         COALESCE(v.sale_count, 0) AS sale_count,
         COALESCE(v.cancelled_count, 0) AS cancelled_count,
         COALESCE(v.total, 0) AS total,
         COALESCE(v.total_tienda, 0) AS total_tienda,
         COALESCE(v.total_cafe, 0) AS total_cafe,
         COALESCE(v.total_descuentos, 0) AS total_descuentos,
         COALESCE(v.total_cancelaciones, 0) AS total_cancelaciones,
         COALESCE(d.total_devoluciones, 0) AS total_devoluciones
       FROM ventas v
       FULL OUTER JOIN devoluciones d ON d.day = v.day
       ORDER BY day DESC`,
      [warehouse_id || 1, from || null, to || null]
    );
    res.json(result.rows.map(r => ({
      day: r.day,
      sale_count: Number(r.sale_count),
      cancelled_count: Number(r.cancelled_count),
      total: Number(r.total) - Number(r.total_devoluciones),
      total_tienda: Number(r.total_tienda),
      total_cafe: Number(r.total_cafe),
      total_descuentos: Number(r.total_descuentos),
      total_cancelaciones: Number(r.total_cancelaciones),
      total_devoluciones: Number(r.total_devoluciones),
    })));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
 
// Ventas "en vivo": últimas N, o de las últimas X horas
app.get('/api/reports/sales-live', async (req, res) => {
  const { warehouse_id, register_id, minutes = 240 } = req.query;
  const wantsToday = String(minutes) === 'today';
  try {
    const result = await pool.query(
      `SELECT s.id, s.org_id, o.name AS org_name, s.total, s.created_at, s.is_cancelled,
              u.name AS cashier_name, s.register_id,
              (SELECT name FROM cash_registers WHERE id = s.register_id) AS register_name,
              COALESCE(
                json_agg(json_build_object('method_name', pm.name, 'amount', sp.amount))
                FILTER (WHERE sp.id IS NOT NULL), '[]'
              ) AS payments
       FROM sales s
       JOIN organizations o ON o.id = s.org_id
       LEFT JOIN sale_payments sp ON sp.sale_id = s.id
       LEFT JOIN payment_methods pm ON pm.id = sp.payment_method_id
       LEFT JOIN users u ON u.id = COALESCE(
         s.user_id,
         (SELECT im.user_id FROM inventory_movements im
          WHERE im.reference_type = 'sale' AND im.reference_id = s.id AND im.user_id IS NOT NULL
          LIMIT 1)
       )
       WHERE s.warehouse_id = $1
         AND ($4::int IS NULL OR s.register_id = $4)
         AND s.created_at >= CASE
               WHEN $2 THEN (date_trunc('day', NOW() AT TIME ZONE 'America/Mexico_City')
                             AT TIME ZONE 'America/Mexico_City') AT TIME ZONE 'UTC'
               ELSE NOW() - ($3 || ' minutes')::interval
             END
       GROUP BY s.id, o.name, u.name
       ORDER BY s.created_at DESC
       LIMIT 500`,
      [warehouse_id || 1, wantsToday, wantsToday ? '0' : String(minutes), register_id ? Number(register_id) : null]
    );
    res.json(result.rows.map(r => ({ ...r, total: Number(r.total) })));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Productos de cafetería más vendidos en un período
app.get('/api/reports/cafe-top-products', async (req, res) => {
  const { warehouse_id, from, to } = req.query;
  try {
    const result = await pool.query(
            `SELECT csd.cafe_product_id, csd.name,
                SUM(csd.quantity) AS total_qty,
                SUM(csd.subtotal) AS total_revenue,
                COUNT(DISTINCT csd.sale_id) AS times_sold
        FROM cafe_sale_details csd
        JOIN sales s ON s.id = csd.sale_id
          WHERE s.warehouse_id = $1
          AND NOT s.is_cancelled
          AND ($2::date IS NULL OR (s.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City' >= $2::date)
          AND ($3::date IS NULL OR (s.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City' < $3::date + interval '1 day')
        GROUP BY csd.cafe_product_id, csd.name
        ORDER BY total_qty DESC`,
      [warehouse_id || 1, from || null, to || null]
    );
    res.json(result.rows.map(r => ({
      cafe_product_id: r.cafe_product_id,
      name: r.name,
      total_qty: Number(r.total_qty),
      total_revenue: Number(r.total_revenue),
      times_sold: Number(r.times_sold),
    })));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


// Cambiar el fondo de un turno abierto, con motivo obligatorio y bitácora
app.put('/api/cash-shifts/:id/fund', async (req, res) => {
  const { id } = req.params;
  const { new_fund, reason, user_id } = req.body;

  const newFund = Number(new_fund);
  if (!Number.isFinite(newFund) || newFund <= 0) {
    return res.status(400).json({ error: 'El fondo debe ser un monto mayor a 0' });
  }
  if (!reason || !String(reason).trim()) {
    return res.status(400).json({ error: 'El motivo es obligatorio' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const shiftRes = await client.query(
      `SELECT id, warehouse_id, opening_fund, status FROM cash_shifts WHERE id = $1 FOR UPDATE`,
      [id]
    );
    if (shiftRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Turno no encontrado' });
    }
    const shift = shiftRes.rows[0];
    if (shift.status !== 'open') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Solo se puede cambiar el fondo de un turno abierto' });
    }

    const previousFund = Number(shift.opening_fund);
    if (previousFund === newFund) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'El nuevo fondo es igual al actual' });
    }

    await client.query(`UPDATE cash_shifts SET opening_fund = $1 WHERE id = $2`, [newFund, id]);

    await client.query(
      `INSERT INTO cash_fund_adjustments
       (shift_id, warehouse_id, previous_fund, new_fund, reason, user_id)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [id, shift.warehouse_id, previousFund, newFund, String(reason).trim(), user_id || null]
    );

    await client.query('COMMIT');
    res.json({ success: true, previous_fund: previousFund, new_fund: newFund });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

// Historial de cambios de fondo de un turno
app.get('/api/cash-shifts/:id/fund-adjustments', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT fa.id, fa.previous_fund, fa.new_fund, fa.reason, fa.created_at, u.name AS user_name
       FROM cash_fund_adjustments fa
       LEFT JOIN users u ON u.id = fa.user_id
       WHERE fa.shift_id = $1
       ORDER BY fa.created_at DESC`,
      [req.params.id]
    );
    res.json(result.rows.map(r => ({
      ...r,
      previous_fund: Number(r.previous_fund),
      new_fund: Number(r.new_fund),
    })));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
// ================= PROMOCIONES =================

app.get('/api/promotions', async (req, res) => {
  const { org_id } = req.query;
  try {
    const result = await pool.query(
      `SELECT * FROM promotions
       WHERE (org_id = $1 OR org_id IS NULL)
       ORDER BY is_active DESC, created_at DESC`,
      [org_id || 1]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/promotions/:id', async (req, res) => {
  try {
    const promo = await pool.query(`SELECT * FROM promotions WHERE id = $1`, [req.params.id]);
    if (promo.rows.length === 0) return res.status(404).json({ error: 'Promoción no encontrada' });

    const items = await pool.query(
      `SELECT pi.id, pi.product_id, pi.cafe_product_id,
              p.name AS product_name, cp.name AS cafe_product_name
       FROM promotion_items pi
       LEFT JOIN products p ON p.id = pi.product_id
       LEFT JOIN cafe_products cp ON cp.id = pi.cafe_product_id
       WHERE pi.promotion_id = $1`,
      [req.params.id]
    );

    res.json({ ...promo.rows[0], items: items.rows });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/promotions', async (req, res) => {
  const {
    org_id, name, description, type, discount_pct, discount_amount,
    buy_qty, pay_qty, scope, category, start_date, end_date, days_of_week, items,
  } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const result = await client.query(
      `INSERT INTO promotions
       (org_id, name, description, type, discount_pct, discount_amount, buy_qty, pay_qty,
        scope, category, start_date, end_date, days_of_week)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
      [org_id || null, name, description || null, type, discount_pct || null, discount_amount || null,
       buy_qty || null, pay_qty || null, scope || 'all', category || null,
       start_date || null, end_date || null, days_of_week || null]
    );
    const promoId = result.rows[0].id;

    for (const item of (items || [])) {
      await client.query(
        `INSERT INTO promotion_items (promotion_id, product_id, cafe_product_id) VALUES ($1,$2,$3)`,
        [promoId, item.product_id || null, item.cafe_product_id || null]
      );
    }

    await client.query('COMMIT');
    res.json({ success: true, id: promoId });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

app.put('/api/promotions/:id', async (req, res) => {
  const { id } = req.params;
  const {
    name, description, type, discount_pct, discount_amount, buy_qty, pay_qty,
    scope, category, start_date, end_date, days_of_week, is_active, items,
  } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    await client.query(
      `UPDATE promotions SET
       name=$1, description=$2, type=$3, discount_pct=$4, discount_amount=$5,
       buy_qty=$6, pay_qty=$7, scope=$8, category=$9, start_date=$10, end_date=$11,
       days_of_week=$12, is_active=$13
       WHERE id=$14`,
      [name, description || null, type, discount_pct || null, discount_amount || null,
       buy_qty || null, pay_qty || null, scope || 'all', category || null,
       start_date || null, end_date || null, days_of_week || null, is_active ?? true, id]
    );

    if (items) {
      await client.query(`DELETE FROM promotion_items WHERE promotion_id = $1`, [id]);
      for (const item of items) {
        await client.query(
          `INSERT INTO promotion_items (promotion_id, product_id, cafe_product_id) VALUES ($1,$2,$3)`,
          [id, item.product_id || null, item.cafe_product_id || null]
        );
      }
    }

    await client.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

app.delete('/api/promotions/:id', async (req, res) => {
  try {
    await pool.query(`UPDATE promotions SET is_active = FALSE WHERE id = $1`, [req.params.id]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


app.post('/api/promotions/evaluate', async (req, res) => {
  const { items } = req.body; // [{ type: 'store'|'cafe', id, quantity, unit_price }]
  try {
    const today = new Date();
    const dayOfWeek = today.getDay(); // 0=domingo..6=sábado
    const todayStr = today.toISOString().split('T')[0];

    const promosRes = await pool.query(
      `SELECT * FROM promotions
       WHERE is_active = TRUE
         AND (start_date IS NULL OR start_date <= $1)
         AND (end_date IS NULL OR end_date >= $1)
         AND (days_of_week IS NULL OR $2 = ANY(days_of_week))`,
      [todayStr, dayOfWeek]
    );

    const storeIds = items.filter(i => i.type === 'store').map(i => i.id);
    let categoryByProductId = {};
    if (storeIds.length > 0) {
      const catRes = await pool.query(
        `SELECT id, category FROM products WHERE id = ANY($1::int[])`,
        [storeIds]
      );
      categoryByProductId = Object.fromEntries(catRes.rows.map(r => [r.id, r.category]));
    }

    const results = [];

    for (const promo of promosRes.rows) {
      // Determinar qué items del carrito son elegibles para esta promo
      let eligible = [];

      if (promo.scope === 'all') {
        eligible = items.filter(i => {
          if (promo.org_id === null) return true;
          if (promo.org_id === 1) return i.type === 'store';
          if (promo.org_id === 2) return i.type === 'cafe';
          return false;
        });
      } else if (promo.scope === 'category') {
        eligible = items.filter(i => i.type === 'store' && categoryByProductId[i.id] === promo.category);
      } else if (promo.scope === 'products' || promo.scope === 'cafe_products') {
        const itemsRes = await pool.query(
          `SELECT product_id, cafe_product_id FROM promotion_items WHERE promotion_id = $1`,
          [promo.id]
        );
        const productIds = new Set(itemsRes.rows.map(r => r.product_id).filter(Boolean));
        const cafeIds = new Set(itemsRes.rows.map(r => r.cafe_product_id).filter(Boolean));
        eligible = items.filter(i =>
          (i.type === 'store' && productIds.has(i.id)) || (i.type === 'cafe' && cafeIds.has(i.id))
        );
      }

      if (eligible.length === 0) continue;

      const eligibleSubtotal = eligible.reduce((acc, i) => acc + i.unit_price * i.quantity, 0);
      let discount = 0;

      if (promo.type === 'percentage') {
        discount = eligibleSubtotal * (Number(promo.discount_pct) / 100);
      } else if (promo.type === 'fixed_amount') {
        discount = Math.min(Number(promo.discount_amount), eligibleSubtotal);
      } else if (promo.type === 'nxm') {
        // Expandir a precios individuales, ordenar de mayor a menor, agrupar en bloques de buy_qty
        const unitPrices = eligible.flatMap(i => Array(Number.isInteger(Number(i.quantity)) ? Number(i.quantity) : 0).fill(i.unit_price));
        unitPrices.sort((a, b) => b - a);

        const buyQty = promo.buy_qty;
        const payQty = promo.pay_qty;
        const freeCount = buyQty - payQty;

        for (let idx = 0; idx + buyQty <= unitPrices.length; idx += buyQty) {
          const chunk = unitPrices.slice(idx, idx + buyQty);
          const freeItems = chunk.slice(-freeCount); // los más baratos del bloque son gratis
          discount += freeItems.reduce((a, p) => a + p, 0);
        }
      }

      if (discount > 0) {
        results.push({
          promotion_id: promo.id,
          name: promo.name,
          type: promo.type,
          discount: Number(discount.toFixed(2)),
        });
      }
    }

    const totalDiscount = results.reduce((a, r) => a + r.discount, 0);
    res.json({ promotions: results, total_discount: Number(totalDiscount.toFixed(2)) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ================= INSUMOS DE CAFETERÍA (ingredientes con inventario real) =================

// Listado completo de insumos con su stock actual (incluye los que aún no tienen movimientos)
app.get('/api/cafe/ingredients', async (req, res) => {
  const { warehouse_id, include_hidden } = req.query;
  try {
    const result = await pool.query(
      `SELECT p.id, p.sku, p.name, p.unit_type, p.stock_alert_limit, p.is_ingredient_active,
              COALESCE(i.quantity, 0) AS current_stock,
              CASE WHEN COALESCE(i.quantity, 0) <= p.stock_alert_limit THEN true ELSE false END AS needs_reorder
       FROM products p
       JOIN organization_products op ON op.product_id = p.id AND op.org_id = 2
       LEFT JOIN inventory i ON i.product_id = p.id AND i.warehouse_id = $1 AND i.org_id = 2
       WHERE op.is_active = TRUE
         AND ($2::boolean IS TRUE OR p.is_ingredient_active = TRUE)
       ORDER BY p.is_ingredient_active DESC, p.name`,
      [warehouse_id || 1, include_hidden === 'true']
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


app.put('/api/cafe/ingredients/:id/toggle-active', async (req, res) => {
  const { id } = req.params;
  const { is_ingredient_active } = req.body;
  try {
    await pool.query(`UPDATE products SET is_ingredient_active = $1 WHERE id = $2`, [is_ingredient_active, id]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Solo los que están en o por debajo de su límite de alerta
app.get('/api/cafe/ingredients/alerts', async (req, res) => {
  const { warehouse_id } = req.query;
  try {
    const result = await pool.query(
      `SELECT p.id, p.sku, p.name, p.unit_type, p.stock_alert_limit,
              COALESCE(i.quantity, 0) AS current_stock,
              COALESCE(i.quantity, 0) - p.stock_alert_limit AS difference
       FROM products p
       JOIN organization_products op ON op.product_id = p.id AND op.org_id = 2
       LEFT JOIN inventory i ON i.product_id = p.id AND i.warehouse_id = $1 AND i.org_id = 2
       WHERE op.is_active = TRUE AND COALESCE(i.quantity, 0) <= p.stock_alert_limit
       ORDER BY difference ASC`,
      [warehouse_id || 1]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Crear un insumo nuevo (leche, café molido, vasos, tapas, popotes, jarabes...)
app.post('/api/cafe/ingredients', async (req, res) => {
  const { sku, name, unit_type, stock_alert_limit, initial_stock, warehouse_id, user_id } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const finalSku = sku && sku.trim() ? sku.trim() : `ING-${Date.now()}`;

    const prodRes = await client.query(
      `INSERT INTO products (sku, name, unit_type, stock_alert_limit, category)
       VALUES ($1,$2,$3,$4,'insumo_cafeteria') RETURNING id`,
      [finalSku, name, unit_type || 'pieza', stock_alert_limit || 5]
    );
    const productId = prodRes.rows[0].id;

    await client.query(
      `INSERT INTO organization_products (org_id, product_id) VALUES (2,$1)`,
      [productId]
    );

    const startStock = Number(initial_stock) || 0;
    if (startStock > 0) {
      await client.query(
        `INSERT INTO inventory (org_id, warehouse_id, product_id, quantity)
         VALUES (2,$1,$2,$3)
         ON CONFLICT (org_id, warehouse_id, product_id) DO UPDATE SET quantity = $3`,
        [warehouse_id || 1, productId, startStock]
      );
      await client.query(
        `INSERT INTO inventory_movements
         (org_id, warehouse_id, product_id, movement_type, quantity, quantity_before, quantity_after, reference_type, user_id)
         VALUES (2,$1,$2,'ajuste',$3,0,$3,'initial_stock',$4)`,
        [warehouse_id || 1, productId, startStock, user_id || null]
      );
    }

    await client.query('COMMIT');
    res.json({ success: true, id: productId });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

app.put('/api/cafe/ingredients/:id', async (req, res) => {
  const { id } = req.params;
  const { name, unit_type, stock_alert_limit } = req.body;
  try {
    await pool.query(
      `UPDATE products SET name=$1, unit_type=$2, stock_alert_limit=$3 WHERE id=$4`,
      [name, unit_type || 'pieza', stock_alert_limit || 5, id]
    );
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Ajuste manual de stock (recepción de mercancía, corrección de conteo, etc.)
app.post('/api/cafe/ingredients/:id/adjust-stock', async (req, res) => {
  const { id } = req.params;
  const { warehouse_id, quantity_change, notes, user_id } = req.body; // puede ser negativo
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const invRes = await client.query(
      `SELECT quantity FROM inventory WHERE org_id=2 AND warehouse_id=$1 AND product_id=$2`,
      [warehouse_id || 1, id]
    );
    const before = Number(invRes.rows[0]?.quantity || 0);
    const after = before + Number(quantity_change);

    await client.query(
      `INSERT INTO inventory (org_id, warehouse_id, product_id, quantity)
       VALUES (2,$1,$2,$3)
       ON CONFLICT (org_id, warehouse_id, product_id) DO UPDATE SET quantity = $3, last_update = NOW()`,
      [warehouse_id || 1, id, after]
    );

    await client.query(
      `INSERT INTO inventory_movements
       (org_id, warehouse_id, product_id, movement_type, quantity, quantity_before, quantity_after, reference_type, notes, user_id)
       VALUES (2,$1,$2,'ajuste',$3,$4,$5,'manual_adjustment',$6,$7)`,
      [warehouse_id || 1, id, Math.abs(Number(quantity_change)), before, after, notes || null, user_id || null]
    );

    await client.query('COMMIT');
    res.json({ success: true, newStock: after });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

// ================= RECETAS (ligar bebidas con sus insumos) =================

app.get('/api/cafe/products/:id/recipe', async (req, res) => {
  const { id } = req.params;
  try {
    const result = await pool.query(
      `SELECT cr.id, cr.ingredient_product_id, cr.quantity, cr.unit,
              p.name AS ingredient_name, p.unit_type
       FROM cafe_recipes cr
       JOIN products p ON p.id = cr.ingredient_product_id
       WHERE cr.cafe_product_id = $1
       ORDER BY p.name`,
      [id]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/cafe/products/:id/recipe', async (req, res) => {
  const { id } = req.params;
  const { ingredient_product_id, quantity, unit } = req.body;
  try {
    const result = await pool.query(
      `INSERT INTO cafe_recipes (cafe_product_id, ingredient_product_id, quantity, unit)
       VALUES ($1,$2,$3,$4) RETURNING id`,
      [id, ingredient_product_id, quantity, unit]
    );
    res.json({ success: true, id: result.rows[0].id });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/cafe/recipe/:recipeId', async (req, res) => {
  const { recipeId } = req.params;
  const { quantity, unit } = req.body;
  try {
    await pool.query(`UPDATE cafe_recipes SET quantity=$1, unit=$2 WHERE id=$3`, [quantity, unit, recipeId]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/cafe/recipe/:recipeId', async (req, res) => {
  try {
    await pool.query(`DELETE FROM cafe_recipes WHERE id=$1`, [req.params.recipeId]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


// ================= VENTAS PENDIENTES (F12) =================

app.get('/api/held-sales', async (req, res) => {
  const { register_id } = req.query;
  try {
    const result = await pool.query(
      `SELECT hs.id, hs.label, hs.customer_name, hs.total, hs.created_at, u.name AS user_name
       FROM held_sales hs
       LEFT JOIN users u ON u.id = hs.user_id
       WHERE hs.register_id = $1
       ORDER BY hs.created_at ASC`,
      [regId(register_id)]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


app.get('/api/held-sales/:id', async (req, res) => {
  try {
    const result = await pool.query(`SELECT * FROM held_sales WHERE id = $1`, [req.params.id]);
    if (result.rows.length === 0) return res.status(404).json({ error: 'Venta pendiente no encontrada' });
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/held-sales', async (req, res) => {
  const {
    warehouse_id, register_id, user_id, label, cart, cafe_cart,
    customer_id, customer_name, discount_amount, discount_notes, total,
  } = req.body;
  try {
    const result = await pool.query(
      `INSERT INTO held_sales
       (warehouse_id, register_id, user_id, label, cart_json, cafe_cart_json, customer_id, customer_name,
        discount_amount, discount_notes, total)
       VALUES ($1,$11,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [warehouse_id || 1, user_id || null, label || null,
       JSON.stringify(cart || []), JSON.stringify(cafe_cart || []),
       customer_id || null, customer_name || null,
       discount_amount || 0, discount_notes || null, total, regId(register_id)]
    );
    res.json({ success: true, id: result.rows[0].id });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


app.delete('/api/held-sales/:id', async (req, res) => {
  try {
    await pool.query(`DELETE FROM held_sales WHERE id = $1`, [req.params.id]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


// ================= TURNOS / FONDO DE CAJA =================

// Consulta si hay turno abierto, y si no, sugiere el fondo del último turno cerrado
app.get('/api/cash-shifts/current', async (req, res) => {
  const { register_id } = req.query;
  const reg = regId(register_id);
  try {
    const openShift = await pool.query(
      `SELECT cs.*, u.name AS opened_by_name, cr.name AS register_name
       FROM cash_shifts cs
       LEFT JOIN users u ON u.id = cs.opened_by_user_id
       LEFT JOIN cash_registers cr ON cr.id = cs.register_id
       WHERE cs.register_id = $1 AND cs.status = 'open'
       ORDER BY cs.opened_at DESC LIMIT 1`,
      [reg]
    );

    if (openShift.rows.length > 0) {
      return res.json({ is_open: true, shift: openShift.rows[0], suggested_fund: null });
    }

    const lastClosed = await pool.query(
      `SELECT next_opening_fund FROM cash_shifts
       WHERE register_id = $1 AND status = 'closed'
       ORDER BY closed_at DESC LIMIT 1`,
      [reg]
    );

    res.json({
      is_open: false,
      shift: null,
      suggested_fund: lastClosed.rows[0]?.next_opening_fund ?? null,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/cash-shifts/open', async (req, res) => {
  const { warehouse_id, register_id, user_id, opening_fund } = req.body;
  const reg = regId(register_id);
  try {
    if (!opening_fund || Number(opening_fund) <= 0) {
      return res.status(400).json({ error: 'El fondo debe ser mayor a $0 para operar la caja.' });
    }

    const existing = await pool.query(
      `SELECT id FROM cash_shifts WHERE register_id = $1 AND status = 'open'`,
      [reg]
    );
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'Ya hay un turno abierto en esta caja.' });
    }

    const result = await pool.query(
      `INSERT INTO cash_shifts (warehouse_id, register_id, opened_by_user_id, opening_fund, status)
       VALUES ($1,$2,$3,$4,'open') RETURNING id`,
      [warehouse_id || 1, reg, user_id || null, opening_fund]
    );
    res.json({ success: true, shift_id: result.rows[0].id });
  } catch (error) {
    // Índice único: otra computadora abrió el turno de esta caja al mismo tiempo
    if (error.code === '23505') return res.status(409).json({ error: 'Ya hay un turno abierto en esta caja.' });
    res.status(500).json({ error: error.message });
  }
});

// ================= CONSULTA DE TICKETS =================

app.get('/api/sales/search', async (req, res) => {
  const { warehouse_id, folio, date, customer_search, mode, limit } = req.query;
  const lim = Number(limit) || 20;
  try {
    let query;
    let params;

    if (folio) {
      query = `
        SELECT s.id, s.org_id, o.name AS org_name, s.total, s.discount_amount, s.created_at, c.name AS customer_name
        FROM sales s
        JOIN organizations o ON o.id = s.org_id
        LEFT JOIN customers c ON c.id = (
          SELECT customer_id FROM customer_wallet_movements WHERE sale_id = s.id LIMIT 1
        )
        WHERE s.warehouse_id = $1 AND s.id = $2`;
      params = [warehouse_id || 1, folio];
    } else if (date) {
      query = `
        SELECT s.id, s.org_id, o.name AS org_name, s.total, s.discount_amount, s.created_at, c.name AS customer_name
        FROM sales s
        JOIN organizations o ON o.id = s.org_id
        LEFT JOIN customers c ON c.id = COALESCE(
          s.customer_id,
          (SELECT customer_id FROM customer_wallet_movements WHERE sale_id = s.id LIMIT 1)
        )
        WHERE s.warehouse_id = $1
          AND ((s.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date = $2::date
        ORDER BY s.created_at DESC`;
      params = [warehouse_id || 1, date];
    } else if (customer_search) {
      query = `
        SELECT s.id, s.org_id, o.name AS org_name, s.total, s.discount_amount, s.created_at, c.name AS customer_name
        FROM sales s
        JOIN organizations o ON o.id = s.org_id
        JOIN customer_wallet_movements cwm ON cwm.sale_id = s.id
        JOIN customers c ON c.id = cwm.customer_id
        LEFT JOIN customer_phones cp ON cp.customer_id = c.id
        WHERE s.warehouse_id = $1 AND (c.name ILIKE $2 OR cp.phone ILIKE $2)
        ORDER BY s.created_at DESC LIMIT $3`;
      params = [warehouse_id || 1, `%${customer_search}%`, lim];
    } else if (mode === 'top') {
      query = `
        SELECT s.id, s.org_id, o.name AS org_name, s.total, s.discount_amount, s.created_at, c.name AS customer_name
        FROM sales s
        JOIN organizations o ON o.id = s.org_id
        LEFT JOIN customers c ON c.id = (
          SELECT customer_id FROM customer_wallet_movements WHERE sale_id = s.id LIMIT 1
        )
        WHERE s.warehouse_id = $1
        ORDER BY s.total DESC LIMIT $2`;
      params = [warehouse_id || 1, lim];
    } else {
      query = `
        SELECT s.id, s.org_id, o.name AS org_name, s.total, s.discount_amount, s.created_at, c.name AS customer_name
        FROM sales s
        JOIN organizations o ON o.id = s.org_id
        LEFT JOIN customers c ON c.id = (
          SELECT customer_id FROM customer_wallet_movements WHERE sale_id = s.id LIMIT 1
        )
        WHERE s.warehouse_id = $1
        ORDER BY s.created_at DESC LIMIT $2`;
      params = [warehouse_id || 1, lim];
    }

    const result = await pool.query(query, params);
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
 
app.get('/api/sales/:id/detail', async (req, res) => {
  const { id } = req.params;
  try {
    const saleRes = await pool.query(
      `SELECT s.*, o.name AS org_name
       FROM sales s JOIN organizations o ON o.id = s.org_id
       WHERE s.id = $1`,
      [id]
    );
    if (saleRes.rows.length === 0) return res.status(404).json({ error: 'Venta no encontrada' });
    const sale = saleRes.rows[0];

    const normalItems = await pool.query(
      `SELECT sd.id AS sale_detail_id, sd.quantity, sd.returned_quantity, sd.unit_price, sd.subtotal, sd.weight_source, p.unit_type, p.name
       FROM sale_details sd JOIN products p ON p.id = sd.product_id
       WHERE sd.sale_id = $1 ORDER BY sd.id`,
      [id]
    );

    const cafeItems = await pool.query(
      `SELECT id AS cafe_sale_detail_id, quantity, returned_quantity, unit_price, subtotal, name, selected_options, notes
       FROM cafe_sale_details WHERE sale_id = $1 ORDER BY id`,
      [id]
    );

    const payments = await pool.query(
      `SELECT sp.amount, pm.name AS method_name
       FROM sale_payments sp JOIN payment_methods pm ON pm.id = sp.payment_method_id
       WHERE sp.sale_id = $1`,
      [id]
    );

    const customerRes = await pool.query(
      `SELECT c.id, c.name FROM customer_wallet_movements cwm
       JOIN customers c ON c.id = cwm.customer_id
       WHERE cwm.sale_id = $1 LIMIT 1`,
      [id]
    );

    res.json({
      sale,
      items: [...normalItems.rows, ...cafeItems.rows],
      payments: payments.rows,
      customer: customerRes.rows[0] || null,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


// ================= CANCELACIONES Y DEVOLUCIONES =================

// Cancelar TODA la venta — revierte todo el inventario asociado
app.post('/api/sales/:id/cancel', async (req, res) => {
  const { id } = req.params;
  const { reason, user_id, warehouse_id, register_id } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const saleRes = await client.query(`SELECT * FROM sales WHERE id = $1`, [id]);
    if (saleRes.rows.length === 0) throw new Error('Venta no encontrada');
    const sale = saleRes.rows[0];
    if (sale.is_cancelled) throw new Error('Esta venta ya fue cancelada anteriormente');

    // Revertir todos los movimientos de inventario ligados a esta venta
    const movements = await client.query(
      `SELECT * FROM inventory_movements WHERE reference_type = 'sale' AND reference_id = $1`,
      [id]
    );

    for (const m of movements.rows) {
      const invRes = await client.query(
        `SELECT quantity FROM inventory WHERE org_id=$1 AND warehouse_id=$2 AND product_id=$3`,
        [m.org_id, m.warehouse_id, m.product_id]
      );
      const before = parseFloat(invRes.rows[0]?.quantity || 0);
      const after = before + Number(m.quantity);

      await client.query(
        `INSERT INTO inventory (org_id, warehouse_id, product_id, quantity)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (org_id, warehouse_id, product_id) DO UPDATE SET quantity = $4, last_update = NOW()`,
        [m.org_id, m.warehouse_id, m.product_id, after]
      );

      await client.query(
        `INSERT INTO inventory_movements
         (org_id, warehouse_id, product_id, movement_type, quantity, quantity_before, quantity_after,
          reference_type, reference_id, user_id, notes)
         VALUES ($1,$2,$3,'devolucion',$4,$5,$6,'return',$7,$8,$9)`,
        [m.org_id, m.warehouse_id, m.product_id, m.quantity, before, after, id, user_id || null, `Cancelación total: ${reason}`]
      );
    }

    await client.query(`UPDATE sales SET is_cancelled = TRUE WHERE id = $1`, [id]);

    await client.query(
      `INSERT INTO sale_returns (original_sale_id, warehouse_id, register_id, return_type, amount, reason, user_id)
       VALUES ($1,$2,$6,'full',$3,$4,$5)`,
      [id, warehouse_id || sale.warehouse_id || 1, sale.total, reason, user_id || null,
       register_id ? Number(register_id) : (sale.register_id || 1)]
    );

    await client.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

// Devolver UN producto específico de la venta (parcial)
app.post('/api/sales/:id/items/return', async (req, res) => {
  const { id } = req.params;
  const {
    sale_detail_id, cafe_sale_detail_id, quantity, reason, user_id, warehouse_id, register_id,
  } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    let amount = 0;
    let orgIdForFund = null;

    if (sale_detail_id) {
      const lineRes = await client.query(`SELECT * FROM sale_details WHERE id = $1 AND sale_id = $2`, [sale_detail_id, id]);
      if (lineRes.rows.length === 0) throw new Error('Producto no encontrado en esta venta');
      const line = lineRes.rows[0];
      const remaining = Number(line.quantity) - Number(line.returned_quantity);
      if (quantity > remaining) throw new Error(`Solo quedan ${remaining} unidades disponibles para devolver`);

      amount = round2(Number(line.unit_price) * quantity);
      await client.query(`UPDATE sale_details SET returned_quantity = returned_quantity + $1 WHERE id = $2`, [quantity, sale_detail_id]);

      const movRes = await client.query(
        `SELECT * FROM inventory_movements WHERE sale_detail_id = $1 LIMIT 1`,
        [sale_detail_id]
      );
      if (movRes.rows.length > 0) {
        const m = movRes.rows[0];
        orgIdForFund = m.org_id;
        const invRes = await client.query(
          `SELECT quantity FROM inventory WHERE org_id=$1 AND warehouse_id=$2 AND product_id=$3`,
          [m.org_id, m.warehouse_id, m.product_id]
        );
        const before = parseFloat(invRes.rows[0]?.quantity || 0);
        const after = before + Number(quantity);
        await client.query(
          `INSERT INTO inventory (org_id, warehouse_id, product_id, quantity)
           VALUES ($1,$2,$3,$4)
           ON CONFLICT (org_id, warehouse_id, product_id) DO UPDATE SET quantity = $4, last_update = NOW()`,
          [m.org_id, m.warehouse_id, m.product_id, after]
        );
        await client.query(
          `INSERT INTO inventory_movements
           (org_id, warehouse_id, product_id, movement_type, quantity, quantity_before, quantity_after,
            reference_type, reference_id, user_id, sale_detail_id, notes)
           VALUES ($1,$2,$3,'devolucion',$4,$5,$6,'return',$7,$8,$9,$10)`,
          [m.org_id, m.warehouse_id, m.product_id, quantity, before, after, id, user_id || null, sale_detail_id, reason]
        );
      }
    } else if (cafe_sale_detail_id) {
      const lineRes = await client.query(`SELECT * FROM cafe_sale_details WHERE id = $1 AND sale_id = $2`, [cafe_sale_detail_id, id]);
      if (lineRes.rows.length === 0) throw new Error('Producto no encontrado en esta venta');
      const line = lineRes.rows[0];
      const remaining = Number(line.quantity) - Number(line.returned_quantity);
      if (quantity > remaining) throw new Error(`Solo quedan ${remaining} unidades disponibles para devolver`);

      amount = Number(line.unit_price) * quantity;
      await client.query(`UPDATE cafe_sale_details SET returned_quantity = returned_quantity + $1 WHERE id = $2`, [quantity, cafe_sale_detail_id]);

      const movs = await client.query(
        `SELECT * FROM inventory_movements WHERE cafe_sale_detail_id = $1`,
        [cafe_sale_detail_id]
      );
      const ratio = quantity / Number(line.quantity);
      for (const m of movs.rows) {
        orgIdForFund = m.org_id;
        const qtyBack = Number(m.quantity) * ratio;
        const invRes = await client.query(
          `SELECT quantity FROM inventory WHERE org_id=$1 AND warehouse_id=$2 AND product_id=$3`,
          [m.org_id, m.warehouse_id, m.product_id]
        );
        const before = parseFloat(invRes.rows[0]?.quantity || 0);
        const after = before + qtyBack;
        await client.query(
          `INSERT INTO inventory (org_id, warehouse_id, product_id, quantity)
           VALUES ($1,$2,$3,$4)
           ON CONFLICT (org_id, warehouse_id, product_id) DO UPDATE SET quantity = $4, last_update = NOW()`,
          [m.org_id, m.warehouse_id, m.product_id, after]
        );
        await client.query(
          `INSERT INTO inventory_movements
           (org_id, warehouse_id, product_id, movement_type, quantity, quantity_before, quantity_after,
            reference_type, reference_id, user_id, cafe_sale_detail_id, notes)
           VALUES ($1,$2,$3,'devolucion',$4,$5,$6,'return',$7,$8,$9,$10)`,
          [m.org_id, m.warehouse_id, m.product_id, qtyBack, before, after, id, user_id || null, cafe_sale_detail_id, reason]
        );
      }
    } else {
      throw new Error('Falta indicar el producto a devolver');
    }

    await client.query(
      `INSERT INTO sale_returns (original_sale_id, warehouse_id, register_id, return_type, amount, reason, user_id)
       VALUES ($1,$2,$6,'partial',$3,$4,$5)`,
      [id, warehouse_id || 1, amount, reason, user_id || null, regId(register_id)]
    );

    await client.query('COMMIT');
    res.json({ success: true, amount });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

// Devolución parcial de un ticket (tienda y/o café)
app.post('/api/sales/:id/return', async (req, res) => {
  const saleId = Number(req.params.id);
  const { warehouse_id, register_id, user_id, reason, items } = req.body;

  if (!reason || !String(reason).trim())
    return res.status(400).json({ error: 'El motivo es obligatorio' });
  if (!Array.isArray(items) || items.length === 0)
    return res.status(400).json({ error: 'No hay productos para devolver' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const saleRes = await client.query(
      `SELECT id, org_id, warehouse_id, is_cancelled FROM sales WHERE id = $1 FOR UPDATE`,
      [saleId]
    );
    if (saleRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Venta no encontrada' });
    }
    const sale = saleRes.rows[0];
    if (sale.is_cancelled) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'La venta está cancelada, no admite devoluciones' });
    }
    const whId = warehouse_id || sale.warehouse_id || 1;

    // 1) Validar y calcular cada línea
    const lines = [];
    for (const it of items) {
      const qty = Number(it.quantity);
      if (!(qty > 0)) throw new Error('Cantidad inválida');

      if (it.sale_detail_id) {
        const d = await client.query(
          `SELECT sd.id, sd.product_id, sd.quantity, sd.unit_price, p.name
           FROM sale_details sd JOIN products p ON p.id = sd.product_id
           WHERE sd.id = $1 AND sd.sale_id = $2`,
          [it.sale_detail_id, saleId]
        );
        if (d.rows.length === 0) throw new Error('Producto no pertenece a este ticket');
        const r = await client.query(
          `SELECT COALESCE(SUM(quantity),0) AS done FROM sale_return_items WHERE sale_detail_id = $1`,
          [it.sale_detail_id]
        );
        const available = Number(d.rows[0].quantity) - Number(r.rows[0].done);
        if (qty > available + 0.0001)
          throw new Error(`"${d.rows[0].name}": solo quedan ${available} por devolver`);
        lines.push({
          type: 'store', detailId: d.rows[0].id, productId: d.rows[0].product_id,
          name: d.rows[0].name, qty, unitPrice: Number(d.rows[0].unit_price),
          restock: it.restock !== false,
        });
      } else if (it.cafe_sale_detail_id) {
        // ⚠️ Ajusta los nombres de columna si cafe_sale_details usa otros
        const d = await client.query(
          `SELECT id, product_name AS name, quantity, unit_price
           FROM cafe_sale_details WHERE id = $1 AND sale_id = $2`,
          [it.cafe_sale_detail_id, saleId]
        );
        if (d.rows.length === 0) throw new Error('Producto de café no pertenece a este ticket');
        const r = await client.query(
          `SELECT COALESCE(SUM(quantity),0) AS done FROM sale_return_items WHERE cafe_sale_detail_id = $1`,
          [it.cafe_sale_detail_id]
        );
        const available = Number(d.rows[0].quantity) - Number(r.rows[0].done);
        if (qty > available + 0.0001)
          throw new Error(`"${d.rows[0].name}": solo quedan ${available} por devolver`);
        lines.push({
          type: 'cafe', detailId: d.rows[0].id, name: d.rows[0].name,
          qty, unitPrice: Number(d.rows[0].unit_price), restock: false,
        });
      } else {
        throw new Error('Línea sin identificador de detalle');
      }
    }

    const total = Number(lines.reduce((a, l) => a + round2(l.unitPrice * l.qty), 0).toFixed(2));

    // 2) Cabecera de la devolución
    const retRes = await client.query(
      `INSERT INTO sale_returns (original_sale_id, warehouse_id, register_id, amount, reason, user_id, return_type)
       VALUES ($1,$2,$6,$3,$4,$5,'partial') RETURNING id`,
      [saleId, whId, total, String(reason).trim(), user_id || null, regId(register_id)]
    );
    const returnId = retRes.rows[0].id;

    // 3) Detalle + inventario
    for (const l of lines) {
      const amount = Number((l.unitPrice * l.qty).toFixed(2));
      await client.query(
        `INSERT INTO sale_return_items
         (return_id, sale_detail_id, cafe_sale_detail_id, product_name, quantity, unit_price, amount, restocked)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [returnId, l.type === 'store' ? l.detailId : null, l.type === 'cafe' ? l.detailId : null,
         l.name, l.qty, l.unitPrice, amount, l.restock]
      );

      if (l.type === 'store' && l.restock) {
        const invRes = await client.query(
          `SELECT quantity FROM inventory WHERE org_id=$1 AND warehouse_id=$2 AND product_id=$3`,
          [sale.org_id, whId, l.productId]
        );
        const before = parseFloat(invRes.rows[0]?.quantity || 0);
        const after = before + l.qty;

        await client.query(
          `INSERT INTO inventory (org_id, warehouse_id, product_id, quantity)
           VALUES ($1,$2,$3,$4)
           ON CONFLICT (org_id, warehouse_id, product_id)
           DO UPDATE SET quantity = $4, last_update = NOW()`,
          [sale.org_id, whId, l.productId, after]
        );
        await client.query(
          `INSERT INTO inventory_movements
           (org_id, warehouse_id, product_id, movement_type, quantity,
            quantity_before, quantity_after, unit_cost, reference_type, reference_id, user_id, notes)
           VALUES ($1,$2,$3,'devolucion',$4,$5,$6,$7,'return',$8,$9,$10)`,
          [sale.org_id, whId, l.productId, l.qty, before, after, l.unitPrice,
           returnId, user_id || null, String(reason).trim()]
        );
      }
    }

    await client.query('COMMIT');
    res.json({ success: true, returnId, amount: total });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(400).json({ error: error.message });
  } finally {
    client.release();
  }
});


// Verificador de precio — para mostrar al cliente en pantalla grande (solo tienda, org 1)
app.get('/api/products/verify/:sku', async (req, res) => {
  const { sku } = req.params;
  const { org_id, warehouse_id } = req.query;
  try {
    const result = await pool.query(
      `SELECT p.id, p.sku, p.name, p.description, p.unit_type,
              vf.price_with_tax AS price,
              COALESCE(i.quantity, 0) AS stock,
              w.name AS warehouse_name
       FROM products p
       JOIN v_products_full vf ON vf.id = p.id AND vf.org_id = $2
       LEFT JOIN inventory i ON i.product_id = p.id AND i.org_id = $2 AND i.warehouse_id = $3
       LEFT JOIN warehouses w ON w.id = $3
       WHERE p.sku = $1 AND vf.is_active = TRUE`,
      [sku, org_id || 1, warehouse_id || 1]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Producto no encontrado' });
    }
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Búsqueda por nombre (para cuando no se escanea código)
app.get('/api/products/verify-search', async (req, res) => {
  const { q, org_id } = req.query;
  if (!q || q.trim().length < 2) return res.json([]);
  try {
    const result = await pool.query(
      `SELECT id, sku, name FROM v_products_full
       WHERE org_id = $1 AND is_active = TRUE AND name ILIKE $2
       ORDER BY name LIMIT 8`,
      [org_id || 1, `%${q.trim()}%`]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


// ================= EGRESOS =================

app.get('/api/expense-concepts', async (req, res) => {
  const { q } = req.query;
  try {
    const result = q
      ? await pool.query(`SELECT name FROM expense_concepts WHERE name ILIKE $1 ORDER BY name LIMIT 8`, [`%${q}%`])
      : await pool.query(`SELECT name FROM expense_concepts ORDER BY name LIMIT 20`);
    res.json(result.rows.map(r => r.name));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/expenses', async (req, res) => {
  const { warehouse_id, register_id, concept, amount, user_id, apply_now } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    await client.query(
      `INSERT INTO expense_concepts (name) VALUES ($1) ON CONFLICT (name) DO NOTHING`,
      [concept]
    );

    const result = await client.query(
      `INSERT INTO expenses (warehouse_id, register_id, concept, amount, remaining_amount, status, applied_at, user_id)
       VALUES ($1,$7,$2,$3,$3,$4,$5,$6) RETURNING id`,
      [warehouse_id || 1, concept, amount, apply_now ? 'applied' : 'pending', apply_now ? new Date() : null, user_id || null,
       regId(register_id)]
    );

    await client.query('COMMIT');
    res.json({ success: true, id: result.rows[0].id });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

app.get('/api/expenses', async (req, res) => {
  const { warehouse_id, register_id, status } = req.query;
  // Con register_id (POS): solo los egresos de esa caja. Sin él: todos los del almacén.
  const regFilter = register_id ? Number(register_id) : null;
  try {
    const result = await pool.query(
      `SELECT e.id, e.concept, e.amount, e.remaining_amount, e.status, e.applied_at, e.created_at,
              u.name AS user_name, e.register_id, cr.name AS register_name
       FROM expenses e
       LEFT JOIN users u ON u.id = e.user_id
       LEFT JOIN cash_registers cr ON cr.id = e.register_id
       WHERE e.warehouse_id = $1
         AND ($2::varchar IS NULL OR e.status = $2)
         AND ($3::int IS NULL OR e.register_id = $3)
       ORDER BY e.created_at DESC`,
      [warehouse_id || 1, status || null, regFilter]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


app.post('/api/expenses/:id/apply', async (req, res) => {
  const { id } = req.params;
  try {
    await pool.query(
      `UPDATE expenses SET status='applied', applied_at=NOW() WHERE id=$1 AND status='pending'`,
      [id]
    );
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


// GET /api/billing/verify?folio=123&fecha=2026-09-01
// Verifica folio+fecha y si ya existe solicitud de facturación
app.get('/api/billing/verify', async (req, res) => {
  const { folio, fecha, hora, codigo } = req.query;

  if (!folio || !fecha || !hora || !codigo) {
    return res.status(400).json({ error: 'Folio, fecha, hora y código son obligatorios' });
  }

  try {
    const saleRes = await pool.query(
      `SELECT s.id, s.total, s.is_cancelled, o.name AS org_name
       FROM sales s JOIN organizations o ON o.id = s.org_id
       WHERE s.id = $1
         AND DATE(s.created_at) = $2
         AND date_trunc('minute', s.created_at) = date_trunc('minute', ($2 || ' ' || $3)::timestamp)
         AND s.random_code = $4`,
      [folio, fecha, hora, codigo]
    );

    if (saleRes.rows.length === 0) {
      return res.status(404).json({ error: 'Los datos no corresponden a ninguna venta. Verifica tu ticket.' });
    }

    const sale = saleRes.rows[0];
    if (sale.is_cancelled) {
      return res.status(400).json({ error: 'Esta venta fue cancelada y no puede facturarse' });
    }

    const billingRes = await pool.query(
      `SELECT status FROM billing_data WHERE sale_id = $1`,
      [folio]
    );
    if (billingRes.rows.length > 0) {
      const status = billingRes.rows[0].status;
      const msg = status === 'facturado'
        ? 'Este folio ya fue facturado'
        : 'Este folio ya está en proceso de facturación';
      return res.status(409).json({ error: msg, status });
    }

    res.json({ sale_id: sale.id, total: sale.total, org_name: sale.org_name });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/users/list', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, name, role FROM users WHERE is_active = TRUE ORDER BY name`
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


app.get('/api/reports/cart-removals', async (req, res) => {
  const { warehouse_id, user_id, product_type, page = 1, limit = 20 } = req.query;
  let { from, to } = req.query;
  if (!from && !to) {
    const monthAgo = new Date();
    monthAgo.setDate(monthAgo.getDate() - 30);
    from = monthAgo.toISOString().split('T')[0];
    to = new Date().toISOString().split('T')[0];
  }
  const offset = (Number(page) - 1) * Number(limit);
  try {
    const params = [warehouse_id || 1, from || null, to || null, user_id || null, product_type || null];

    const totalRes = await pool.query(
      `SELECT COUNT(*) FROM cart_item_removals cr
       WHERE cr.warehouse_id = $1
         AND ($2::date IS NULL OR (cr.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Mexico_City') >= $2::date)
         AND ($3::date IS NULL OR (cr.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Mexico_City') < $3::date + interval '1 day')
         AND ($4::int IS NULL OR cr.user_id = $4)
         AND ($5::varchar IS NULL OR cr.product_type = $5)`,
      params
    );

    const result = await pool.query(
      `SELECT cr.id, cr.sale_id, cr.org_id, o.name AS org_name,
              cr.product_type, cr.product_name, cr.quantity_removed, cr.reason,
              cr.user_id, u.name AS user_name,
              (cr.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Mexico_City') AS created_at
       FROM cart_item_removals cr
       LEFT JOIN organizations o ON o.id = cr.org_id
       LEFT JOIN users u ON u.id = cr.user_id
       WHERE cr.warehouse_id = $1
         AND ($2::date IS NULL OR (cr.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Mexico_City') >= $2::date)
         AND ($3::date IS NULL OR (cr.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Mexico_City') < $3::date + interval '1 day')
         AND ($4::int IS NULL OR cr.user_id = $4)
         AND ($5::varchar IS NULL OR cr.product_type = $5)
       ORDER BY cr.created_at DESC
       LIMIT $6 OFFSET $7`,
      [...params, limit, offset]
    );

    res.json({
      removals: result.rows,
      total: Number(totalRes.rows[0].count),
      page: Number(page),
      totalPages: Math.ceil(Number(totalRes.rows[0].count) / Number(limit)),
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


app.get('/api/reports/cart-removals/by-cashier', async (req, res) => {
  const { warehouse_id } = req.query;
  let { from, to } = req.query;
  if (!from && !to) {
    const monthAgo = new Date();
    monthAgo.setDate(monthAgo.getDate() - 30);
    from = monthAgo.toISOString().split('T')[0];
    to = new Date().toISOString().split('T')[0];
  }
  try {
    const result = await pool.query(
      `SELECT cr.user_id, u.name AS user_name,
              COUNT(*) AS removals_count,
              COALESCE(SUM(cr.quantity_removed), 0) AS total_qty_removed,
              COUNT(DISTINCT cr.sale_id) AS sales_affected
       FROM cart_item_removals cr
       LEFT JOIN users u ON u.id = cr.user_id
       WHERE cr.warehouse_id = $1
         AND ($2::date IS NULL OR (cr.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Mexico_City') >= $2::date)
         AND ($3::date IS NULL OR (cr.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Mexico_City') < $3::date + interval '1 day')
       GROUP BY cr.user_id, u.name
       ORDER BY removals_count DESC`,
      [warehouse_id || 1, from || null, to || null]
    );
    res.json(result.rows.map(r => ({
      user_id: r.user_id,
      user_name: r.user_name || 'Sin usuario',
      removals_count: Number(r.removals_count),
      total_qty_removed: Number(r.total_qty_removed),
      sales_affected: Number(r.sales_affected),
    })));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// POST /api/billing — crea la solicitud de facturación
app.post('/api/billing', async (req, res) => {
  const {
    sale_id, nombre, apellido_paterno, apellido_materno, persona_tipo,
    rfc, business_name, calle, numero_ext, numero_int, colonia,
    ciudad, estado, zip_code, uso_cfdi, customer_email, telefono,
  } = req.body;
  try {
    const result = await pool.query(
      `INSERT INTO billing_data
       (sale_id, nombre, apellido_paterno, apellido_materno, persona_tipo,
        customer_rfc, customer_name, calle, numero_ext, numero_int, colonia,
        ciudad, estado, zip_code, uso_cfdi, customer_email, telefono, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'pendiente')
       RETURNING id`,
      [sale_id, nombre || null, apellido_paterno || null, apellido_materno || null, persona_tipo,
       rfc, business_name || `${nombre} ${apellido_paterno} ${apellido_materno || ''}`.trim(),
       calle, numero_ext, numero_int || null, colonia, ciudad, estado, zip_code, uso_cfdi,
       customer_email, telefono]
    );
    res.json({ success: true, id: result.rows[0].id });
  } catch (error) {
    if (error.code === '23505') { // unique_violation por sale_id
      return res.status(409).json({ error: 'Este folio ya tiene una solicitud de facturación registrada' });
    }
    res.status(500).json({ error: error.message });
  }
});

// GET /api/cfdi-usage — catálogo para el select
app.get('/api/cfdi-usage', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT code, description FROM cfdi_usage_catalog WHERE is_active = TRUE ORDER BY code`
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


app.get('/api/reports/cash-fund-summary', async (req, res) => {
  const { warehouse_id, register_id, from, to } = req.query;
  try {
    const result = await pool.query(
      `SELECT
         COUNT(cc.id) AS cuts_count,
         COALESCE(SUM(cs.opening_fund), 0) AS total_fondo,
         COALESCE(SUM(cc.counted_cash), 0) AS total_contado,
         COALESCE(SUM(cc.expected_cash), 0) AS total_esperado,
         COALESCE(SUM(cc.difference), 0) AS total_diferencia
       FROM cash_cuts cc
       LEFT JOIN cash_shifts cs ON cs.id = cc.shift_id
       WHERE cc.warehouse_id = $1
         AND ($4::int IS NULL OR cc.register_id = $4)
         AND ($2::date IS NULL OR (cc.period_end AT TIME ZONE 'UTC' AT TIME ZONE 'America/Mexico_City') >= $2::date)
         AND ($3::date IS NULL OR (cc.period_end AT TIME ZONE 'UTC' AT TIME ZONE 'America/Mexico_City') < $3::date + interval '1 day')`,
      [warehouse_id || 1, from || null, to || null, register_id ? Number(register_id) : null]
    );
    const r = result.rows[0];
    res.json({
      cuts_count: Number(r.cuts_count),
      total_fondo: Number(r.total_fondo),
      total_contado: Number(r.total_contado),
      total_esperado: Number(r.total_esperado),
      total_diferencia: Number(r.total_diferencia),
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
// Matriz de ventas: día de la semana x bloque de 30 min
app.get('/api/reports/sales-matrix', async (req, res) => {
  const { warehouse_id, org_id, from, to } = req.query;
  try {
    const result = await pool.query(
      `SELECT
         EXTRACT(ISODOW FROM local_time)::int AS dow,
         (EXTRACT(HOUR FROM local_time)::int * 60
           + (FLOOR(EXTRACT(MINUTE FROM local_time) / 30) * 30))::int AS slot_minutes,
         COALESCE(SUM(s.total), 0) AS total,
         COUNT(*) AS sale_count
       FROM sales s,
       LATERAL (SELECT s.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Mexico_City' AS local_time) t
       WHERE s.warehouse_id = $1
         AND NOT s.is_cancelled
         AND ($2::int IS NULL OR s.org_id = $2)
         AND ($3::date IS NULL OR local_time >= $3::date)
         AND ($4::date IS NULL OR local_time < $4::date + interval '1 day')
       GROUP BY dow, slot_minutes
       ORDER BY dow, slot_minutes`,
      [warehouse_id || 1, org_id || null, from || null, to || null]
    );
    res.json(result.rows.map(r => ({
      dow: Number(r.dow),
      slot_minutes: Number(r.slot_minutes),
      total: Number(r.total),
      sale_count: Number(r.sale_count),
    })));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
app.post('/api/cart-removals', async (req, res) => {
  const { warehouse_id, register_id, org_id, product_type, product_id, product_name, quantity_removed, reason, user_id } = req.body;
  try {
    const result = await pool.query(
      `INSERT INTO cart_item_removals
       (warehouse_id, register_id, org_id, product_type, product_id, product_name, quantity_removed, reason, user_id)
       VALUES ($1,$9,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [warehouse_id || 1, org_id || null, product_type, product_id || null, product_name, quantity_removed, reason, user_id || null,
       regId(register_id)]
    );
    res.json({ success: true, id: result.rows[0].id });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`💻 Server corriendo en puerto ${PORT}`));


