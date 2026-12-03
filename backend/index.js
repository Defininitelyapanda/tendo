const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { db, dbConfig, assertWriteAllowed } = require('./db');
const { issueToken, hashPassword, verifyPassword, requireAuth, requireCustomerAuth, requireWorkspaceAccess, requireWorkspaceAdmin } = require('./auth');
const {
  registerSchema,
  loginSchema,
  customerPortalRegisterSchema,
  workspaceSchema,
  customerSchema,
  invoiceSchema,
  paymentSchema,
  expenseSchema,
  entrySchema,
  inventorySchema,
} = require('./validation');

const app = express();
const clientRoot = process.env.TENDO_CLIENT_ROOT || path.join(__dirname, '..');

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  return next();
});

app.use((req, res, next) => {
  const pathname = decodeURIComponent(req.path || '/');
  const restrictedPatterns = ['/.env', '/.git', '/backend', '/scripts', '/desktop', '/android-app'];

  if (pathname === '/.env' || pathname.startsWith('/.env') || restrictedPatterns.some(pattern => pathname === pattern || pathname.startsWith(pattern + '/'))) {
    return res.status(403).json({ error: 'Forbidden.' });
  }

  return next();
});

app.use(express.static(clientRoot));
app.use(express.json({ limit: '1mb' }));

app.use((req, res, next) => {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase()) && dbConfig.isProduction && process.env.TENDO_ALLOW_PRODUCTION_WRITE !== 'true') {
    return res.status(403).json({
      error: 'Production writes are disabled.',
      reason: 'Use a separate staging or development environment for changes and set TENDO_ALLOW_PRODUCTION_WRITE=true only after a verified backup.',
      environment: dbConfig.environment,
      data_classification: dbConfig.dataClassification,
    });
  }
  return next();
});

app.get('/', (req, res) => {
  res.sendFile(path.join(clientRoot, 'index.html'));
});

function normalizePhone(phone = '') {
  return String(phone || '').replace(/\D/g, '').slice(-15);
}

function generateInvoiceNumber(workspaceId) {
  const timePart = Date.now().toString(36).toUpperCase();
  const randomPart = crypto.randomBytes(3).toString('hex').toUpperCase();
  const base = `INV-${timePart}-${randomPart}`;

  while (db.prepare('SELECT 1 FROM invoices WHERE workspace_id = ? AND number = ?').get(workspaceId, base)) {
    return generateInvoiceNumber(workspaceId);
  }

  return base;
}

function requireWorkspace(req, res, next) {
  const workspaceId = req.params.workspaceId || req.body.workspace_id || req.query.workspaceId;
  if (!workspaceId) {
    return res.status(400).json({ error: 'Workspace id is required.' });
  }
  return requireWorkspaceAccess(req, res, next);
}

function createAuditLog(workspaceId, userId, action, entity, entityId, details = {}) {
  db.prepare(`
    INSERT INTO audit_logs (id, workspace_id, user_id, action, entity, entity_id, details_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    `log-${crypto.randomUUID()}`,
    workspaceId,
    userId,
    action,
    entity,
    entityId,
    JSON.stringify(details)
  );
}

function defaultWorkspacePermissions() {
  return {
    invoices: 'view',
    expenses: 'view',
    customers: 'view',
    inventory: 'view',
    reports: 'view',
    settings: 'none',
  };
}

function parsePermissions(permissions) {
  let parsed = permissions;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch (error) {
      parsed = {};
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return defaultWorkspacePermissions();
  }

  return {
    ...defaultWorkspacePermissions(),
    ...parsed,
  };
}

function toMemberRecord(row) {
  return {
    id: row.user_id,
    user_id: row.user_id,
    name: row.name,
    email: row.email,
    role: row.role,
    permissions: parsePermissions(row.permissions),
    created_at: row.created_at,
  };
}

function upsertCustomer(workspaceId, payload) {
  const normalizedPhone = normalizePhone(payload.phone);
  const normalizedEmail = (payload.email || '').trim().toLowerCase();
  const existingCustomer = db.prepare(`
    SELECT * FROM customers
    WHERE workspace_id = ?
      AND (
        (? != '' AND email = ?) OR
        (? != '' AND phone = ?) OR
        (LOWER(name) = LOWER(?))
      )
    ORDER BY updated_at DESC
    LIMIT 1
  `).get(
    workspaceId,
    normalizedEmail,
    normalizedEmail,
    normalizedPhone,
    normalizedPhone,
    (payload.name || '').trim()
  );

  if (existingCustomer) {
    const updated = db.prepare(`
      UPDATE customers
      SET name = ?, phone = ?, email = ?, notes = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(payload.name.trim(), normalizedPhone || null, normalizedEmail || null, payload.notes || '', existingCustomer.id);
    return db.prepare('SELECT * FROM customers WHERE id = ?').get(existingCustomer.id);
  }

  const customerId = `customer-${crypto.randomUUID()}`;
  db.prepare(`
    INSERT INTO customers (id, workspace_id, name, phone, email, notes)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(customerId, workspaceId, payload.name.trim(), normalizedPhone || null, normalizedEmail || null, payload.notes || '');
  return db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId);
}

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    service: 'tendo-backend',
    timestamp: new Date().toISOString(),
    environment: dbConfig.environment,
    data_classification: dbConfig.dataClassification,
    database_path: dbConfig.databasePath,
    writes_allowed: dbConfig.isProduction ? process.env.TENDO_ALLOW_PRODUCTION_WRITE === 'true' : true,
  });
});

app.post('/api/auth/register', async (req, res) => {
  try {
    const result = registerSchema.safeParse(req.body);
    if (!result.success) {
      return res.status(400).json({ error: 'Invalid registration payload', details: result.error.flatten() });
    }

    const { name, email, password } = result.data;
    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email.toLowerCase());
    if (existing) {
      return res.status(409).json({ error: 'A user with this email already exists.' });
    }

    const userId = `user-${crypto.randomUUID()}`;
    const { hash } = hashPassword(password);
    db.prepare(`
      INSERT INTO users (id, email, password_hash, name, role)
      VALUES (?, ?, ?, ?, 'owner')
    `).run(userId, email.toLowerCase(), hash, name);

    const workspaceId = `workspace-${crypto.randomUUID()}`;
    db.prepare(`
      INSERT INTO workspaces (id, name, type, created_by)
      VALUES (?, ?, 'Primary workspace', ?)
    `).run(workspaceId, `${name}'s workspace`, userId);

    db.prepare(`
      INSERT INTO workspace_members (user_id, workspace_id, role, permissions)
      VALUES (?, ?, 'owner', '{"admin":true,"invoices":true,"expenses":true,"customers":true,"inventory":true,"reports":true}')
    `).run(userId, workspaceId);

    const user = db.prepare('SELECT id, email, name, role FROM users WHERE id = ?').get(userId);
    return res.status(201).json({ user, token: issueToken(user), workspaceId });
  } catch (error) {
    return res.status(500).json({ error: 'Registration failed.', details: error.message });
  }
});

app.post('/api/auth/login', (req, res) => {
  try {
    const result = loginSchema.safeParse(req.body);
    if (!result.success) {
      return res.status(400).json({ error: 'Invalid login payload', details: result.error.flatten() });
    }

    const { email, password } = result.data;
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email.toLowerCase());
    if (!user || !verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }
    if (user.role === 'customer' || user.role === 'customer_pending') {
      return res.status(403).json({ error: 'This account cannot access a business workspace.' });
    }

    const safeUser = { id: user.id, email: user.email, name: user.name, role: user.role };
    return res.json({ user: safeUser, token: issueToken(safeUser) });
  } catch (error) {
    return res.status(500).json({ error: 'Login failed.', details: error.message });
  }
});

app.post('/api/customer-portal/register', (req, res) => {
  try {
    const result = customerPortalRegisterSchema.safeParse(req.body);
    if (!result.success) {
      return res.status(400).json({ error: 'Invalid customer registration payload', details: result.error.flatten() });
    }

    const { name, email, password } = result.data;
    const normalizedEmail = email.toLowerCase();
    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(normalizedEmail);
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists. Sign in or contact the workspace owner.' });
    }

    const userId = `user-${crypto.randomUUID()}`;
    const { hash } = hashPassword(password);
    db.prepare(`
      INSERT INTO users (id, email, password_hash, name, role)
      VALUES (?, ?, ?, ?, 'customer_pending')
    `).run(userId, normalizedEmail, hash, name);

    return res.status(202).json({
      message: 'Your account is registered. A workspace owner must approve a matching customer record before you can sign in.',
    });
  } catch (error) {
    return res.status(500).json({ error: 'Customer registration failed.', details: error.message });
  }
});

app.post('/api/customer-portal/login', (req, res) => {
  try {
    const result = loginSchema.safeParse(req.body);
    if (!result.success) {
      return res.status(400).json({ error: 'Invalid login payload', details: result.error.flatten() });
    }

    const { email, password } = result.data;
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email.toLowerCase());
    if (!user || !verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }
    if (user.role !== 'customer') {
      return res.status(403).json({ error: 'Your customer account is waiting for workspace owner approval.' });
    }

    const safeUser = { id: user.id, email: user.email, name: user.name, role: user.role };
    return res.json({ user: safeUser, token: issueToken(safeUser) });
  } catch (error) {
    return res.status(500).json({ error: 'Customer sign-in failed.', details: error.message });
  }
});

app.get('/api/customer-portal/profile', requireCustomerAuth, (req, res) => {
  const businesses = db.prepare(`
    SELECT w.id AS workspace_id, w.name AS business_name, c.id AS customer_id, c.name AS customer_name
    FROM customer_portal_links l
    INNER JOIN customers c ON c.id = l.customer_id AND c.workspace_id = l.workspace_id
    INNER JOIN workspaces w ON w.id = l.workspace_id
    WHERE l.user_id = ?
    ORDER BY w.name, c.name
  `).all(req.user.id);
  const user = db.prepare('SELECT id, name, email FROM users WHERE id = ?').get(req.user.id);
  return res.json({ user, businesses });
});

app.get('/api/customer-portal/invoices', requireCustomerAuth, (req, res) => {
  const invoices = db.prepare(`
    SELECT i.id, i.workspace_id, w.name AS business_name, c.name AS customer_name,
      i.number, i.status, i.subtotal_cents, i.tax_cents, i.total_cents,
      i.paid_cents, i.due_date, i.created_at
    FROM invoices i
    INNER JOIN customer_portal_links l
      ON l.customer_id = i.customer_id AND l.workspace_id = i.workspace_id AND l.user_id = ?
    INNER JOIN customers c ON c.id = i.customer_id AND c.workspace_id = i.workspace_id
    INNER JOIN workspaces w ON w.id = i.workspace_id
    WHERE i.status != 'draft'
    ORDER BY i.created_at DESC
  `).all(req.user.id);

  const invoiceItems = db.prepare(`
    SELECT invoice_id, description, quantity, unit_price_cents, total_cents
    FROM invoice_items WHERE invoice_id = ? AND workspace_id = ?
    ORDER BY created_at ASC
  `);
  const invoicePayments = db.prepare(`
    SELECT id, amount_cents, method, status, created_at
    FROM payments WHERE invoice_id = ? AND workspace_id = ?
    ORDER BY created_at ASC
  `);
  return res.json({
    invoices: invoices.map(invoice => ({
      ...invoice,
      items: invoiceItems.all(invoice.id, invoice.workspace_id),
      payments: invoicePayments.all(invoice.id, invoice.workspace_id),
    })),
  });
});

app.get('/api/me', requireAuth, (req, res) => {
  const user = db.prepare('SELECT id, email, name, role, created_at FROM users WHERE id = ?').get(req.user.id);
  if (!user) {
    return res.status(404).json({ error: 'User not found.' });
  }
  return res.json({ user });
});

app.get('/api/workspaces', requireAuth, (req, res) => {
  const workspaces = db.prepare(`
    SELECT w.*
    FROM workspaces w
    INNER JOIN workspace_members wm ON wm.workspace_id = w.id
    WHERE wm.user_id = ?
    ORDER BY w.created_at DESC
  `).all(req.user.id);
  return res.json({ workspaces });
});

app.post('/api/workspaces', requireAuth, (req, res) => {
  if (req.user.role === 'customer' || req.user.role === 'customer_pending') {
    return res.status(403).json({ error: 'Customer accounts cannot create business workspaces.' });
  }
  try {
    const parsed = workspaceSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid workspace payload', details: parsed.error.flatten() });
    }
    const workspaceId = `workspace-${crypto.randomUUID()}`;
    const { name, type, timezone } = parsed.data;
    db.prepare(`
      INSERT INTO workspaces (id, name, type, timezone, created_by)
      VALUES (?, ?, ?, ?, ?)
    `).run(workspaceId, name, type || 'Business', timezone || 'Africa/Nairobi', req.user.id);
    db.prepare(`
      INSERT INTO workspace_members (user_id, workspace_id, role, permissions)
      VALUES (?, ?, 'owner', '{"admin":true,"invoices":true,"expenses":true,"customers":true,"inventory":true,"reports":true}')
    `).run(req.user.id, workspaceId);
    createAuditLog(workspaceId, req.user.id, 'workspace_created', 'workspace', workspaceId, { name });
    return res.status(201).json({ workspace: { id: workspaceId, name, type: type || 'Business', timezone: timezone || 'Africa/Nairobi' } });
  } catch (error) {
    return res.status(500).json({ error: 'Workspace creation failed.', details: error.message });
  }
});

app.get('/api/workspaces/:workspaceId', requireAuth, requireWorkspace, (req, res) => {
  const workspace = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(req.params.workspaceId);
  if (!workspace) {
    return res.status(404).json({ error: 'Workspace not found.' });
  }
  return res.json({ workspace });
});

app.get('/api/workspaces/:workspaceId/members', requireAuth, requireWorkspace, (req, res) => {
  const rows = db.prepare(`
    SELECT wm.user_id, wm.role, wm.permissions, wm.created_at, u.name, u.email
    FROM workspace_members wm
    INNER JOIN users u ON u.id = wm.user_id
    WHERE wm.workspace_id = ?
    ORDER BY wm.created_at DESC
  `).all(req.params.workspaceId);

  return res.json({ members: rows.map(toMemberRecord) });
});

app.get('/api/workspaces/:workspaceId/customer-portal-requests', requireAuth, requireWorkspace, requireWorkspaceAdmin, (req, res) => {
  const rows = db.prepare(`
    SELECT u.id AS account_id, u.name AS account_name, u.email AS account_email,
      c.id AS customer_id, c.name AS customer_name
    FROM users u
    INNER JOIN customers c
      ON c.workspace_id = ? AND LOWER(c.email) = LOWER(u.email)
    WHERE u.role IN ('customer_pending', 'customer')
      AND NOT EXISTS (
        SELECT 1 FROM customer_portal_links l
        WHERE l.user_id = u.id AND l.workspace_id = c.workspace_id AND l.customer_id = c.id
      )
    ORDER BY u.created_at ASC, c.name ASC
  `).all(req.params.workspaceId);

  const accounts = new Map();
  for (const row of rows) {
    if (!accounts.has(row.account_id)) {
      accounts.set(row.account_id, {
        id: row.account_id,
        name: row.account_name,
        email: row.account_email,
        customer_candidates: [],
      });
    }
    accounts.get(row.account_id).customer_candidates.push({
      id: row.customer_id,
      name: row.customer_name,
    });
  }
  return res.json({ accounts: [...accounts.values()] });
});

app.post('/api/workspaces/:workspaceId/customer-portal-requests/:accountId/approve', requireAuth, requireWorkspace, requireWorkspaceAdmin, (req, res) => {
  const customerId = typeof req.body?.customer_id === 'string' ? req.body.customer_id.trim() : '';
  if (!customerId) {
    return res.status(400).json({ error: 'Customer id is required.' });
  }

  const account = db.prepare(`
    SELECT id, email, role FROM users
    WHERE id = ? AND role IN ('customer_pending', 'customer')
  `).get(req.params.accountId);
  const customer = db.prepare(`
    SELECT id, name, email FROM customers
    WHERE id = ? AND workspace_id = ? AND email IS NOT NULL AND email != ''
  `).get(customerId, req.params.workspaceId);
  if (!account || !customer || account.email.toLowerCase() !== customer.email.toLowerCase()) {
    return res.status(404).json({ error: 'No matching customer account request was found.' });
  }

  const existingLink = db.prepare(`
    SELECT 1 FROM customer_portal_links
    WHERE user_id = ? AND workspace_id = ? AND customer_id = ?
  `).get(account.id, req.params.workspaceId, customer.id);
  if (existingLink) {
    return res.status(409).json({ error: 'This customer account is already linked to that record.' });
  }

  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare(`
      INSERT INTO customer_portal_links (user_id, workspace_id, customer_id)
      VALUES (?, ?, ?)
    `).run(account.id, req.params.workspaceId, customer.id);
    db.prepare("UPDATE users SET role = 'customer' WHERE id = ?").run(account.id);
    createAuditLog(req.params.workspaceId, req.user.id, 'customer_portal_access_approved', 'customer_account', account.id, { customer_id: customer.id });
    db.exec('COMMIT');
    return res.json({ ok: true, account_id: account.id, customer_id: customer.id });
  } catch (error) {
    db.exec('ROLLBACK');
    return res.status(500).json({ error: 'Customer portal access approval failed.', details: error.message });
  }
});

app.post('/api/workspaces/:workspaceId/members', requireAuth, requireWorkspace, requireWorkspaceAdmin, (req, res) => {
  try {
    const { email, name, role, permissions } = req.body || {};
    if (!email || typeof email !== 'string') {
      return res.status(400).json({ error: 'Member email is required.' });
    }

    const targetUser = db.prepare('SELECT * FROM users WHERE email = ?').get(email.toLowerCase());
    if (!targetUser) {
      return res.status(404).json({ error: 'User not found. Ask the person to register first or invite them via the app onboarding flow.' });
    }
    if (targetUser.role === 'customer' || targetUser.role === 'customer_pending') {
      return res.status(400).json({ error: 'Customer portal accounts cannot be added as workspace team members.' });
    }

    const existingMembership = db.prepare('SELECT 1 FROM workspace_members WHERE user_id = ? AND workspace_id = ?').get(targetUser.id, req.params.workspaceId);
    if (existingMembership) {
      return res.status(409).json({ error: 'User is already a member of this workspace.' });
    }

    const nextRole = role === 'admin' || role === 'owner' ? role : 'member';
    const nextPermissions = JSON.stringify(parsePermissions(permissions));
    db.prepare(`
      INSERT INTO workspace_members (user_id, workspace_id, role, permissions)
      VALUES (?, ?, ?, ?)
    `).run(targetUser.id, req.params.workspaceId, nextRole, nextPermissions);

    const member = db.prepare(`
      SELECT wm.user_id, wm.role, wm.permissions, wm.created_at, u.name, u.email
      FROM workspace_members wm
      INNER JOIN users u ON u.id = wm.user_id
      WHERE wm.user_id = ? AND wm.workspace_id = ?
    `).get(targetUser.id, req.params.workspaceId);

    createAuditLog(req.params.workspaceId, req.user.id, 'member_added', 'member', targetUser.id, { email: targetUser.email, role: nextRole });
    return res.status(201).json({ member: toMemberRecord(member) });
  } catch (error) {
    return res.status(500).json({ error: 'Member creation failed.', details: error.message });
  }
});

app.patch('/api/workspaces/:workspaceId/members/:memberId', requireAuth, requireWorkspace, requireWorkspaceAdmin, (req, res) => {
  try {
    const { role, permissions } = req.body || {};
    const membership = db.prepare(`
      SELECT wm.user_id, wm.role, wm.permissions, wm.created_at, u.name, u.email
      FROM workspace_members wm
      INNER JOIN users u ON u.id = wm.user_id
      WHERE wm.user_id = ? AND wm.workspace_id = ?
    `).get(req.params.memberId, req.params.workspaceId);

    if (!membership) {
      return res.status(404).json({ error: 'Workspace member not found.' });
    }

    const nextRole = role === 'owner' || role === 'admin' || role === 'member' ? role : membership.role;
    const nextPermissions = JSON.stringify(parsePermissions(permissions || membership.permissions));
    db.prepare(`
      UPDATE workspace_members
      SET role = ?, permissions = ?
      WHERE user_id = ? AND workspace_id = ?
    `).run(nextRole, nextPermissions, req.params.memberId, req.params.workspaceId);

    const updated = db.prepare(`
      SELECT wm.user_id, wm.role, wm.permissions, wm.created_at, u.name, u.email
      FROM workspace_members wm
      INNER JOIN users u ON u.id = wm.user_id
      WHERE wm.user_id = ? AND wm.workspace_id = ?
    `).get(req.params.memberId, req.params.workspaceId);

    createAuditLog(req.params.workspaceId, req.user.id, 'member_updated', 'member', req.params.memberId, { role: nextRole, permissions: parsePermissions(nextPermissions) });
    return res.json({ member: toMemberRecord(updated) });
  } catch (error) {
    return res.status(500).json({ error: 'Member update failed.', details: error.message });
  }
});

app.delete('/api/workspaces/:workspaceId/members/:memberId', requireAuth, requireWorkspace, requireWorkspaceAdmin, (req, res) => {
  const membership = db.prepare('SELECT * FROM workspace_members WHERE user_id = ? AND workspace_id = ?').get(req.params.memberId, req.params.workspaceId);
  if (!membership) {
    return res.status(404).json({ error: 'Workspace member not found.' });
  }

  if (req.params.memberId === req.user.id) {
    return res.status(409).json({ error: 'You cannot remove yourself from the workspace while you are active.' });
  }

  db.prepare('DELETE FROM workspace_members WHERE user_id = ? AND workspace_id = ?').run(req.params.memberId, req.params.workspaceId);
  createAuditLog(req.params.workspaceId, req.user.id, 'member_removed', 'member', req.params.memberId, { role: membership.role });
  return res.json({ ok: true, deleted_member_id: req.params.memberId });
});

app.patch('/api/workspaces/:workspaceId', requireAuth, requireWorkspace, (req, res) => {
  const { name, type, timezone } = req.body || {};
  const workspace = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(req.params.workspaceId);
  if (!workspace) {
    return res.status(404).json({ error: 'Workspace not found.' });
  }

  db.prepare(`
    UPDATE workspaces
    SET name = ?, type = ?, timezone = ?
    WHERE id = ?
  `).run(String(name || workspace.name), String(type || workspace.type || 'Business'), String(timezone || workspace.timezone || 'Africa/Nairobi'), req.params.workspaceId);

  const updated = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(req.params.workspaceId);
  createAuditLog(req.params.workspaceId, req.user.id, 'workspace_updated', 'workspace', req.params.workspaceId, { name: updated.name });
  return res.json({ workspace: updated });
});

app.get('/api/workspaces/:workspaceId/customers', requireAuth, requireWorkspace, (req, res) => {
  const customers = db.prepare('SELECT * FROM customers WHERE workspace_id = ? ORDER BY updated_at DESC').all(req.params.workspaceId);
  return res.json({ customers });
});

app.patch('/api/workspaces/:workspaceId/customers/:customerId', requireAuth, requireWorkspace, (req, res) => {
  try {
    const parsed = customerSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid customer payload', details: parsed.error.flatten() });
    }

    const customer = db.prepare('SELECT * FROM customers WHERE id = ? AND workspace_id = ?').get(req.params.customerId, req.params.workspaceId);
    if (!customer) {
      return res.status(404).json({ error: 'Customer not found.' });
    }

    const updated = db.prepare(`
      UPDATE customers
      SET name = ?, phone = ?, email = ?, notes = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND workspace_id = ?
    `).run(parsed.data.name.trim(), normalizePhone(parsed.data.phone || '') || null, (parsed.data.email || '').trim().toLowerCase() || null, parsed.data.notes || '', req.params.customerId, req.params.workspaceId);

    const record = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.customerId);
    createAuditLog(req.params.workspaceId, req.user.id, 'customer_updated', 'customer', req.params.customerId, { name: record.name });
    return res.json({ customer: record });
  } catch (error) {
    return res.status(500).json({ error: 'Customer update failed.', details: error.message });
  }
});

app.delete('/api/workspaces/:workspaceId/customers/:customerId', requireAuth, requireWorkspace, (req, res) => {
  const customer = db.prepare('SELECT * FROM customers WHERE id = ? AND workspace_id = ?').get(req.params.customerId, req.params.workspaceId);
  if (!customer) {
    return res.status(404).json({ error: 'Customer not found.' });
  }

  const hasLinkedInvoices = db.prepare('SELECT 1 FROM invoices WHERE customer_id = ? AND workspace_id = ? LIMIT 1').get(req.params.customerId, req.params.workspaceId);
  if (hasLinkedInvoices) {
    return res.status(409).json({ error: 'Customer cannot be deleted because it has linked invoices or payments.' });
  }

  db.prepare('DELETE FROM customers WHERE id = ? AND workspace_id = ?').run(req.params.customerId, req.params.workspaceId);
  createAuditLog(req.params.workspaceId, req.user.id, 'customer_deleted', 'customer', req.params.customerId, { name: customer.name });
  return res.json({ ok: true, deleted_customer_id: req.params.customerId });
});

app.post('/api/workspaces/:workspaceId/customers', requireAuth, requireWorkspace, (req, res) => {
  try {
    const parsed = customerSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid customer payload', details: parsed.error.flatten() });
    }
    const customer = upsertCustomer(req.params.workspaceId, parsed.data);
    createAuditLog(req.params.workspaceId, req.user.id, 'customer_upserted', 'customer', customer.id, { name: customer.name });
    return res.status(201).json({ customer });
  } catch (error) {
    return res.status(500).json({ error: 'Customer save failed.', details: error.message });
  }
});

app.get('/api/workspaces/:workspaceId/entries', requireAuth, requireWorkspace, (req, res) => {
  const entries = db.prepare('SELECT * FROM entries WHERE workspace_id = ? ORDER BY created_at DESC').all(req.params.workspaceId);
  return res.json({ entries });
});

app.patch('/api/workspaces/:workspaceId/entries/:entryId', requireAuth, requireWorkspace, (req, res) => {
  try {
    const parsed = entrySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid entry payload', details: parsed.error.flatten() });
    }
    const existing = db.prepare('SELECT * FROM entries WHERE id = ? AND workspace_id = ?').get(req.params.entryId, req.params.workspaceId);
    if (!existing) {
      return res.status(404).json({ error: 'Entry not found.' });
    }
    const { type, description, amount_cents, customer_id, status } = parsed.data;
    db.prepare(`
      UPDATE entries
      SET type = ?, description = ?, amount_cents = ?, customer_id = ?, status = ?
      WHERE id = ? AND workspace_id = ?
    `).run(type, description, amount_cents, customer_id || null, status, req.params.entryId, req.params.workspaceId);
    const updated = db.prepare('SELECT * FROM entries WHERE id = ?').get(req.params.entryId);
    createAuditLog(req.params.workspaceId, req.user.id, 'entry_updated', 'entry', req.params.entryId, { type, amount_cents });
    return res.json({ entry: updated });
  } catch (error) {
    return res.status(500).json({ error: 'Entry update failed.', details: error.message });
  }
});

app.delete('/api/workspaces/:workspaceId/entries/:entryId', requireAuth, requireWorkspace, (req, res) => {
  const existing = db.prepare('SELECT * FROM entries WHERE id = ? AND workspace_id = ?').get(req.params.entryId, req.params.workspaceId);
  if (!existing) {
    return res.status(404).json({ error: 'Entry not found.' });
  }
  db.prepare('DELETE FROM entries WHERE id = ? AND workspace_id = ?').run(req.params.entryId, req.params.workspaceId);
  createAuditLog(req.params.workspaceId, req.user.id, 'entry_deleted', 'entry', req.params.entryId, { type: existing.type });
  return res.json({ ok: true, deleted_entry_id: req.params.entryId });
});

app.post('/api/workspaces/:workspaceId/entries', requireAuth, requireWorkspace, (req, res) => {
  try {
    const parsed = entrySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid entry payload', details: parsed.error.flatten() });
    }
    const entryId = `entry-${crypto.randomUUID()}`;
    const { type, description, amount_cents, customer_id, status } = parsed.data;
    db.prepare(`
      INSERT INTO entries (id, workspace_id, type, description, amount_cents, customer_id, status)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(entryId, req.params.workspaceId, type, description, amount_cents, customer_id || null, status);
    createAuditLog(req.params.workspaceId, req.user.id, 'entry_created', 'entry', entryId, { type, amount_cents });
    return res.status(201).json({ entry: { id: entryId, workspace_id: req.params.workspaceId, type, description, amount_cents, customer_id: customer_id || null, status } });
  } catch (error) {
    return res.status(500).json({ error: 'Entry creation failed.', details: error.message });
  }
});

app.get('/api/workspaces/:workspaceId/invoices', requireAuth, requireWorkspace, (req, res) => {
  const invoices = db.prepare(`
    SELECT i.*, c.name AS customer_name
    FROM invoices i
    LEFT JOIN customers c ON c.id = i.customer_id
    WHERE i.workspace_id = ?
    ORDER BY i.created_at DESC
  `).all(req.params.workspaceId);
  return res.json({ invoices });
});

app.patch('/api/workspaces/:workspaceId/invoices/:invoiceId', requireAuth, requireWorkspace, (req, res) => {
  try {
    const parsed = invoiceSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid invoice payload', details: parsed.error.flatten() });
    }
    const invoice = db.prepare('SELECT * FROM invoices WHERE id = ? AND workspace_id = ?').get(req.params.invoiceId, req.params.workspaceId);
    if (!invoice) {
      return res.status(404).json({ error: 'Invoice not found.' });
    }

    const { customer_id, customer, due_date, status, items } = parsed.data;
    let resolvedCustomerId = customer_id || invoice.customer_id;
    if (!resolvedCustomerId && customer) {
      const nextCustomer = upsertCustomer(req.params.workspaceId, customer);
      resolvedCustomerId = nextCustomer.id;
    }

    const subtotalCents = items.reduce((sum, item) => sum + (item.quantity * item.unit_price_cents), 0);
    const taxCents = Math.round(subtotalCents * 0.16);
    const totalCents = subtotalCents + taxCents;

    db.prepare(`
      UPDATE invoices
      SET customer_id = ?, status = ?, subtotal_cents = ?, tax_cents = ?, total_cents = ?, paid_cents = ?, due_date = ?
      WHERE id = ? AND workspace_id = ?
    `).run(resolvedCustomerId, status || invoice.status, subtotalCents, taxCents, totalCents, Math.min(invoice.paid_cents, totalCents), due_date || invoice.due_date || null, req.params.invoiceId, req.params.workspaceId);

    db.prepare('DELETE FROM invoice_items WHERE invoice_id = ? AND workspace_id = ?').run(req.params.invoiceId, req.params.workspaceId);
    items.forEach((item) => {
      const itemId = `invoice-item-${crypto.randomUUID()}`;
      db.prepare(`
        INSERT INTO invoice_items (id, workspace_id, invoice_id, description, quantity, unit_price_cents, total_cents)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(itemId, req.params.workspaceId, req.params.invoiceId, item.description, item.quantity, item.unit_price_cents, item.quantity * item.unit_price_cents);
    });

    const updatedInvoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.invoiceId);
    const invoiceItems = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').all(req.params.invoiceId);
    createAuditLog(req.params.workspaceId, req.user.id, 'invoice_updated', 'invoice', req.params.invoiceId, { number: updatedInvoice.number, total_cents: totalCents });
    return res.json({ invoice: updatedInvoice, invoiceItems });
  } catch (error) {
    return res.status(500).json({ error: 'Invoice update failed.', details: error.message });
  }
});

app.delete('/api/workspaces/:workspaceId/invoices/:invoiceId', requireAuth, requireWorkspace, (req, res) => {
  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ? AND workspace_id = ?').get(req.params.invoiceId, req.params.workspaceId);
  if (!invoice) {
    return res.status(404).json({ error: 'Invoice not found.' });
  }

  const payments = db.prepare('SELECT 1 FROM payments WHERE invoice_id = ? AND workspace_id = ? LIMIT 1').get(req.params.invoiceId, req.params.workspaceId);
  if (payments) {
    return res.status(409).json({ error: 'Invoice cannot be deleted because payments are linked to it.' });
  }

  db.prepare('DELETE FROM invoice_items WHERE invoice_id = ? AND workspace_id = ?').run(req.params.invoiceId, req.params.workspaceId);
  db.prepare('DELETE FROM invoices WHERE id = ? AND workspace_id = ?').run(req.params.invoiceId, req.params.workspaceId);
  createAuditLog(req.params.workspaceId, req.user.id, 'invoice_deleted', 'invoice', req.params.invoiceId, { number: invoice.number });
  return res.json({ ok: true, deleted_invoice_id: req.params.invoiceId });
});

app.post('/api/workspaces/:workspaceId/invoices', requireAuth, requireWorkspace, (req, res) => {
  try {
    const parsed = invoiceSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid invoice payload', details: parsed.error.flatten() });
    }

    const workspaceId = req.params.workspaceId;
    const { customer_id, customer, due_date, status, items } = parsed.data;
    let resolvedCustomerId = customer_id || null;

    if (!resolvedCustomerId && customer) {
      const createdCustomer = upsertCustomer(workspaceId, customer);
      resolvedCustomerId = createdCustomer.id;
    }

    if (!resolvedCustomerId) {
      return res.status(400).json({ error: 'A customer id or customer payload is required.' });
    }

    const subtotalCents = items.reduce((sum, item) => sum + (item.quantity * item.unit_price_cents), 0);
    const taxCents = Math.round(subtotalCents * 0.16);
    const totalCents = subtotalCents + taxCents;
    const invoiceId = `invoice-${crypto.randomUUID()}`;
    const invoiceNumber = generateInvoiceNumber(workspaceId);

    db.prepare(`
      INSERT INTO invoices (id, workspace_id, customer_id, number, status, subtotal_cents, tax_cents, total_cents, paid_cents, due_date, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    `).run(invoiceId, workspaceId, resolvedCustomerId, invoiceNumber, status, subtotalCents, taxCents, totalCents, due_date || null, req.user.id);

    items.forEach((item) => {
      const itemId = `invoice-item-${crypto.randomUUID()}`;
      const total = item.quantity * item.unit_price_cents;
      db.prepare(`
        INSERT INTO invoice_items (id, workspace_id, invoice_id, description, quantity, unit_price_cents, total_cents)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(itemId, workspaceId, invoiceId, item.description, item.quantity, item.unit_price_cents, total);
    });

    db.prepare(`
      INSERT INTO entries (id, workspace_id, type, description, amount_cents, customer_id, status)
      VALUES (?, ?, 'invoice', ?, ?, ?, 'posted')
    `).run(`entry-${crypto.randomUUID()}`, workspaceId, `Invoice ${invoiceNumber}`, totalCents, resolvedCustomerId);

    const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
    const invoiceItems = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').all(invoiceId);
    createAuditLog(workspaceId, req.user.id, 'invoice_created', 'invoice', invoiceId, { number: invoiceNumber, total_cents: totalCents });
    return res.status(201).json({ invoice, invoiceItems });
  } catch (error) {
    return res.status(500).json({ error: 'Invoice creation failed.', details: error.message });
  }
});

app.post('/api/workspaces/:workspaceId/invoices/:invoiceId/payments', requireAuth, requireWorkspace, (req, res) => {
  try {
    const parsed = paymentSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid payment payload', details: parsed.error.flatten() });
    }

    const invoiceId = req.params.invoiceId;
    const invoice = db.prepare('SELECT * FROM invoices WHERE id = ? AND workspace_id = ?').get(invoiceId, req.params.workspaceId);
    if (!invoice) {
      return res.status(404).json({ error: 'Invoice not found in this workspace.' });
    }

    const { amount_cents, method, status } = parsed.data;
    if (amount_cents > invoice.total_cents - invoice.paid_cents) {
      return res.status(400).json({ error: 'Payment exceeds the outstanding invoice balance.' });
    }

    const paymentId = `payment-${crypto.randomUUID()}`;
    db.prepare(`
      INSERT INTO payments (id, workspace_id, invoice_id, customer_id, amount_cents, method, status, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(paymentId, req.params.workspaceId, invoiceId, invoice.customer_id, amount_cents, method, status, req.user.id);

    const updatedPaid = invoice.paid_cents + amount_cents;
    const nextStatus = updatedPaid >= invoice.total_cents ? 'paid' : 'pending';
    db.prepare(`
      UPDATE invoices
      SET paid_cents = ?, status = ?
      WHERE id = ?
    `).run(updatedPaid, nextStatus, invoiceId);

    db.prepare(`
      INSERT INTO entries (id, workspace_id, type, description, amount_cents, customer_id, status)
      VALUES (?, ?, 'payment', ?, ?, ?, 'posted')
    `).run(`entry-${crypto.randomUUID()}`, req.params.workspaceId, `Payment received for ${invoice.number}`, amount_cents, invoice.customer_id);

    createAuditLog(req.params.workspaceId, req.user.id, 'payment_recorded', 'payment', paymentId, { amount_cents, method });
    return res.status(201).json({ payment: { id: paymentId, invoice_id: invoiceId, amount_cents, method, status } });
  } catch (error) {
    return res.status(500).json({ error: 'Payment failed.', details: error.message });
  }
});

app.get('/api/workspaces/:workspaceId/expenses', requireAuth, requireWorkspace, (req, res) => {
  const expenses = db.prepare('SELECT * FROM expenses WHERE workspace_id = ? ORDER BY created_at DESC').all(req.params.workspaceId);
  return res.json({ expenses });
});

app.patch('/api/workspaces/:workspaceId/expenses/:expenseId', requireAuth, requireWorkspace, (req, res) => {
  try {
    const parsed = expenseSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid expense payload', details: parsed.error.flatten() });
    }
    const current = db.prepare('SELECT * FROM expenses WHERE id = ? AND workspace_id = ?').get(req.params.expenseId, req.params.workspaceId);
    if (!current) {
      return res.status(404).json({ error: 'Expense not found.' });
    }
    const { vendor, description, category, amount_cents, status } = parsed.data;
    db.prepare(`
      UPDATE expenses
      SET vendor = ?, description = ?, category = ?, amount_cents = ?, status = ?
      WHERE id = ? AND workspace_id = ?
    `).run(vendor, description, category, amount_cents, status, req.params.expenseId, req.params.workspaceId);
    const updated = db.prepare('SELECT * FROM expenses WHERE id = ?').get(req.params.expenseId);
    createAuditLog(req.params.workspaceId, req.user.id, 'expense_updated', 'expense', req.params.expenseId, { vendor, amount_cents });
    return res.json({ expense: updated });
  } catch (error) {
    return res.status(500).json({ error: 'Expense update failed.', details: error.message });
  }
});

app.delete('/api/workspaces/:workspaceId/expenses/:expenseId', requireAuth, requireWorkspace, (req, res) => {
  const expense = db.prepare('SELECT * FROM expenses WHERE id = ? AND workspace_id = ?').get(req.params.expenseId, req.params.workspaceId);
  if (!expense) {
    return res.status(404).json({ error: 'Expense not found.' });
  }
  db.prepare('DELETE FROM expenses WHERE id = ? AND workspace_id = ?').run(req.params.expenseId, req.params.workspaceId);
  createAuditLog(req.params.workspaceId, req.user.id, 'expense_deleted', 'expense', req.params.expenseId, { vendor: expense.vendor });
  return res.json({ ok: true, deleted_expense_id: req.params.expenseId });
});

app.post('/api/workspaces/:workspaceId/expenses', requireAuth, requireWorkspace, (req, res) => {
  try {
    const parsed = expenseSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid expense payload', details: parsed.error.flatten() });
    }
    const expenseId = `expense-${crypto.randomUUID()}`;
    const { vendor, description, category, amount_cents, status } = parsed.data;
    db.prepare(`
      INSERT INTO expenses (id, workspace_id, vendor, description, category, amount_cents, status, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(expenseId, req.params.workspaceId, vendor, description, category, amount_cents, status, req.user.id);
    db.prepare(`
      INSERT INTO entries (id, workspace_id, type, description, amount_cents, status)
      VALUES (?, ?, 'expense', ?, ?, 'posted')
    `).run(`entry-${crypto.randomUUID()}`, req.params.workspaceId, description, amount_cents);
    createAuditLog(req.params.workspaceId, req.user.id, 'expense_recorded', 'expense', expenseId, { vendor, amount_cents });
    return res.status(201).json({ expense: { id: expenseId, workspace_id: req.params.workspaceId, vendor, description, category, amount_cents, status } });
  } catch (error) {
    return res.status(500).json({ error: 'Expense save failed.', details: error.message });
  }
});

app.get('/api/workspaces/:workspaceId/reports/summary', requireAuth, requireWorkspace, (req, res) => {
  const revenue = db.prepare(`
    SELECT COALESCE(SUM(total_cents), 0) AS total
    FROM invoices
    WHERE workspace_id = ? AND status = 'paid'
  `).get(req.params.workspaceId);

  const outstanding = db.prepare(`
    SELECT COALESCE(SUM(total_cents - paid_cents), 0) AS total
    FROM invoices
    WHERE workspace_id = ? AND status != 'paid'
  `).get(req.params.workspaceId);

  const expenses = db.prepare(`
    SELECT COALESCE(SUM(amount_cents), 0) AS total
    FROM expenses
    WHERE workspace_id = ?
  `).get(req.params.workspaceId);

  const customerCount = db.prepare('SELECT COUNT(*) as total FROM customers WHERE workspace_id = ?').get(req.params.workspaceId);
  const invoiceCount = db.prepare('SELECT COUNT(*) as total FROM invoices WHERE workspace_id = ?').get(req.params.workspaceId);

  return res.json({
    summary: {
      revenue_cents: Number(revenue.total || 0),
      outstanding_cents: Number(outstanding.total || 0),
      expense_cents: Number(expenses.total || 0),
      customer_count: Number(customerCount.total || 0),
      invoice_count: Number(invoiceCount.total || 0),
    }
  });
});

app.get('/api/workspaces/:workspaceId/dashboard', requireAuth, requireWorkspace, (req, res) => {
  const workspaceId = req.params.workspaceId;
  const summaryRow = db.prepare(`
    SELECT
      COALESCE((SELECT SUM(total_cents) FROM invoices WHERE workspace_id = ? AND status = 'paid'), 0) AS paid_revenue_cents,
      COALESCE((SELECT SUM(total_cents - paid_cents) FROM invoices WHERE workspace_id = ? AND status != 'paid'), 0) AS outstanding_cents,
      COALESCE((SELECT SUM(amount_cents) FROM expenses WHERE workspace_id = ?), 0) AS expense_cents,
      COALESCE((SELECT COUNT(*) FROM customers WHERE workspace_id = ?), 0) AS customer_count,
      COALESCE((SELECT COUNT(*) FROM invoices WHERE workspace_id = ?), 0) AS invoice_count
  `).get(workspaceId, workspaceId, workspaceId, workspaceId, workspaceId);

  const recentInvoices = db.prepare(`
    SELECT i.*, c.name AS customer_name
    FROM invoices i
    LEFT JOIN customers c ON c.id = i.customer_id
    WHERE i.workspace_id = ?
    ORDER BY i.created_at DESC
    LIMIT 10
  `).all(workspaceId);

  const recentExpenses = db.prepare(`
    SELECT * FROM expenses WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 10
  `).all(workspaceId);

  const recentCustomers = db.prepare(`
    SELECT * FROM customers WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT 10
  `).all(workspaceId);

  return res.json({
    summary: {
      revenue_cents: Number(summaryRow.paid_revenue_cents || 0),
      outstanding_cents: Number(summaryRow.outstanding_cents || 0),
      expense_cents: Number(summaryRow.expense_cents || 0),
      customer_count: Number(summaryRow.customer_count || 0),
      invoice_count: Number(summaryRow.invoice_count || 0),
    },
    recent_invoices: recentInvoices,
    recent_expenses: recentExpenses,
    recent_customers: recentCustomers,
  });
});

app.get('/api/workspaces/:workspaceId/inventory', requireAuth, requireWorkspace, (req, res) => {
  const inventory = db.prepare('SELECT * FROM inventory_products WHERE workspace_id = ? ORDER BY name ASC').all(req.params.workspaceId);
  return res.json({ inventory });
});

app.patch('/api/workspaces/:workspaceId/inventory/:itemId', requireAuth, requireWorkspace, requireWorkspaceAdmin, (req, res) => {
  try {
    const parsed = inventorySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid inventory payload', details: parsed.error.flatten() });
    }
    const current = db.prepare('SELECT * FROM inventory_products WHERE id = ? AND workspace_id = ?').get(req.params.itemId, req.params.workspaceId);
    if (!current) {
      return res.status(404).json({ error: 'Inventory item not found.' });
    }
    const { name, sku, category, stock_quantity, unit_price_cents, cost_price_cents, notes } = parsed.data;
    db.prepare(`
      UPDATE inventory_products
      SET name = ?, sku = ?, category = ?, stock_quantity = ?, unit_price_cents = ?, cost_price_cents = ?, notes = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND workspace_id = ?
    `).run(name, sku, category, stock_quantity, unit_price_cents, cost_price_cents, notes || '', req.params.itemId, req.params.workspaceId);
    const updated = db.prepare('SELECT * FROM inventory_products WHERE id = ?').get(req.params.itemId);
    createAuditLog(req.params.workspaceId, req.user.id, 'inventory_updated', 'inventory', req.params.itemId, { name, sku });
    return res.json({ inventory: updated });
  } catch (error) {
    return res.status(500).json({ error: 'Inventory update failed.', details: error.message });
  }
});

app.delete('/api/workspaces/:workspaceId/inventory/:itemId', requireAuth, requireWorkspace, requireWorkspaceAdmin, (req, res) => {
  const item = db.prepare('SELECT * FROM inventory_products WHERE id = ? AND workspace_id = ?').get(req.params.itemId, req.params.workspaceId);
  if (!item) {
    return res.status(404).json({ error: 'Inventory item not found.' });
  }
  db.prepare('DELETE FROM inventory_products WHERE id = ? AND workspace_id = ?').run(req.params.itemId, req.params.workspaceId);
  createAuditLog(req.params.workspaceId, req.user.id, 'inventory_deleted', 'inventory', req.params.itemId, { name: item.name });
  return res.json({ ok: true, deleted_inventory_id: req.params.itemId });
});

app.post('/api/workspaces/:workspaceId/inventory', requireAuth, requireWorkspace, requireWorkspaceAdmin, (req, res) => {
  try {
    const parsed = inventorySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid inventory payload', details: parsed.error.flatten() });
    }

    const itemId = `inventory-${crypto.randomUUID()}`;
    const { name, sku, category, stock_quantity, unit_price_cents, cost_price_cents, notes } = parsed.data;
    db.prepare(`
      INSERT INTO inventory_products (id, workspace_id, name, sku, category, stock_quantity, unit_price_cents, cost_price_cents, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(itemId, req.params.workspaceId, name, sku, category, stock_quantity, unit_price_cents, cost_price_cents, notes || '');
    createAuditLog(req.params.workspaceId, req.user.id, 'inventory_created', 'inventory', itemId, { name, sku });
    return res.status(201).json({ inventory: { id: itemId, workspace_id: req.params.workspaceId, name, sku, category, stock_quantity, unit_price_cents, cost_price_cents, notes } });
  } catch (error) {
    return res.status(500).json({ error: 'Inventory save failed.', details: error.message });
  }
});

app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Malformed JSON body.' });
  }
  return res.status(500).json({ error: 'Unexpected server error.', details: err.message });
});

app.generateInvoiceNumber = generateInvoiceNumber;
module.exports = app;

if (require.main === module) {
  const preferredPort = Number(process.env.PORT || 3100);
  const portsToTry = Array.from({ length: 10 }, (_, index) => preferredPort + index);

  const listenOnNextPort = portIndex => {
    const port = portsToTry[portIndex];
    const server = app.listen(port, () => {
      console.log(`TENDO backend listening on http://localhost:${port}`);
    });

    server.on('error', error => {
      if (error.code === 'EADDRINUSE' && portIndex < portsToTry.length - 1) {
        console.warn(`Port ${port} is busy; retrying on ${portsToTry[portIndex + 1]}.`);
        listenOnNextPort(portIndex + 1);
        return;
      }
      console.error(`Failed to start TENDO backend on port ${port}:`, error.message);
      process.exit(1);
    });
  };

  listenOnNextPort(0);
}
