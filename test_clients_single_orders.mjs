import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import vm from 'node:vm';

process.env.NODE_ENV = 'test';

const { app, __setSupabaseTestClients } = await import('./server.js');

let server = null;
let baseUrl = '';

function createMockSupabase({
  initialOrders = [],
  initialClients = [],
  initialSingleOrders = [],
  initialProfiles = [],
  initialLotti = [],
  simulateRpcMissing = false,
  onRpc = null,
  simulateAfterInsertReturningNull = false,
  customOrderNumberPrefix = 'SING-'
} = {}) {
  const tables = {
    orders: initialOrders.map((r) => JSON.parse(JSON.stringify(r))),
    clients: initialClients.map((r) => JSON.parse(JSON.stringify(r))),
    single_orders: initialSingleOrders.map((r) => JSON.parse(JSON.stringify(r))),
    profiles: initialProfiles.map((r) => JSON.parse(JSON.stringify(r))),
    lotti: initialLotti.map((r) => JSON.parse(JSON.stringify(r))),
    customer_orders: [],
    products: [],
    catalog_settings: [],
    price_rules: []
  };

  let nextClientId = Math.max(0, ...tables.clients.map((c) => Number(c.id) || 0)) + 1;
  let nextSingleOrderId = Math.max(0, ...tables.single_orders.map((s) => Number(s.id) || 0)) + 1;

  function makeBuilder(tableName) {
    const state = {
      op: 'select',
      payload: null,
      filters: [],
      orderBy: null,
      rangeSlice: null,
      singleMode: null // 'single' | 'maybeSingle'
    };

    function applyFilters(rows) {
      return rows.filter((row) =>
        state.filters.every((f) => {
          if (f.type === 'eq') return String(row[f.col]) === String(f.val);
          if (f.type === 'in') return f.vals.some((v) => String(row[f.col]) === String(v));
          if (f.type === 'not_null') return row[f.col] !== null && row[f.col] !== undefined;
          if (f.type === 'is_null') return row[f.col] === null || row[f.col] === undefined;
          return true;
        })
      );
    }

    async function execute() {
      const store = tables[tableName] || [];
      if (state.op === 'insert') {
        const items = Array.isArray(state.payload) ? state.payload : [state.payload];
        const inserted = [];
        for (const raw of items) {
          const copy = JSON.parse(JSON.stringify(raw));
          if (tableName === 'clients') {
            if (!copy.id) copy.id = nextClientId++;
            copy.created_at = copy.created_at || new Date().toISOString();
            copy.updated_at = new Date().toISOString();
            store.push(copy);
            inserted.push(JSON.parse(JSON.stringify(copy)));
          } else if (tableName === 'single_orders') {
            if (
              copy.source_order_id !== null &&
              copy.source_order_id !== undefined &&
              store.some((x) => Number(x.source_order_id) === Number(copy.source_order_id))
            ) {
              return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
            }
            if (!copy.id) copy.id = nextSingleOrderId++;
            const assignedOrderNum = copy.order_number || `${customOrderNumberPrefix}${String(copy.id).padStart(5, '0')}`;
            copy.order_number = assignedOrderNum;
            copy.created_at = copy.created_at || new Date().toISOString();
            copy.updated_at = new Date().toISOString();
            store.push(copy);
            const returningCopy = JSON.parse(JSON.stringify(copy));
            if (simulateAfterInsertReturningNull) {
              returningCopy.order_number = null;
            }
            inserted.push(returningCopy);
          }
        }
        if (state.singleMode === 'single') return { data: inserted[0] || null, error: null };
        if (state.singleMode === 'maybeSingle') return { data: inserted[0] || null, error: null };
        return { data: inserted, error: null };
      }

      if (state.op === 'update') {
        const matches = applyFilters(store);
        const updated = [];
        for (const row of matches) {
          Object.assign(row, JSON.parse(JSON.stringify(state.payload)), { updated_at: new Date().toISOString() });
          updated.push(JSON.parse(JSON.stringify(row)));
        }
        if (state.singleMode === 'single') {
          if (updated.length === 0) return { data: null, error: { code: 'PGRST116', message: 'Not found' } };
          return { data: updated[0], error: null };
        }
        if (state.singleMode === 'maybeSingle') return { data: updated[0] || null, error: null };
        return { data: updated, error: null };
      }

      if (state.op === 'delete') {
        const matches = applyFilters(store);
        const deleted = matches.map((r) => JSON.parse(JSON.stringify(r)));
        tables[tableName] = store.filter((r) => !matches.includes(r));
        if (tableName === 'clients' && deleted.length > 0) {
          const delIds = new Set(deleted.map((d) => Number(d.id)));
          for (const so of tables.single_orders) {
            if (so.client_id && delIds.has(Number(so.client_id))) so.client_id = null;
          }
        }
        if (state.singleMode === 'maybeSingle') return { data: deleted[0] || null, error: null };
        return { data: deleted, error: null };
      }

      let resRows = applyFilters(store).map((r) => JSON.parse(JSON.stringify(r)));
      if (state.orderBy) {
        const { col, ascending } = state.orderBy;
        resRows.sort((a, b) => {
          const av = a[col] ?? '';
          const bv = b[col] ?? '';
          if (av < bv) return ascending ? -1 : 1;
          if (av > bv) return ascending ? 1 : -1;
          return 0;
        });
      }
      if (state.rangeSlice) {
        const { from, to } = state.rangeSlice;
        resRows = resRows.slice(from, to + 1);
      }
      if (state.singleMode === 'single') {
        if (resRows.length === 0) return { data: null, error: { code: 'PGRST116', message: 'Not found' } };
        return { data: resRows[0], error: null };
      }
      if (state.singleMode === 'maybeSingle') return { data: resRows[0] || null, error: null };
      return { data: resRows, error: null };
    }

    const builder = {
      select() {
        return builder;
      },
      insert(payload) {
        state.op = 'insert';
        state.payload = payload;
        return builder;
      },
      update(payload) {
        state.op = 'update';
        state.payload = payload;
        return builder;
      },
      delete() {
        state.op = 'delete';
        return builder;
      },
      eq(col, val) {
        state.filters.push({ type: 'eq', col, val });
        return builder;
      },
      in(col, vals) {
        state.filters.push({ type: 'in', col, vals: vals || [] });
        return builder;
      },
      is(col, val) {
        if (val === null) state.filters.push({ type: 'is_null', col });
        return builder;
      },
      not(col, op, val) {
        if (op === 'is' && val === null) state.filters.push({ type: 'not_null', col });
        return builder;
      },
      order(col, opts = {}) {
        state.orderBy = { col, ascending: opts.ascending !== false };
        return builder;
      },
      range(from, to) {
        state.rangeSlice = { from: Number(from) || 0, to: Number(to) || 0 };
        return builder;
      },
      single() {
        state.singleMode = 'single';
        return execute();
      },
      maybeSingle() {
        state.singleMode = 'maybeSingle';
        return execute();
      },
      then(resolve, reject) {
        return execute().then(resolve, reject);
      }
    };
    return builder;
  }

  return {
    tables,
    auth: {
      async getUser(token) {
        if (token === 'valid-admin-token') {
          return { data: { user: { email: 'sergiottocatania@gmail.com' } }, error: null };
        }
        return { data: { user: null }, error: { message: 'Invalid token' } };
      }
    },
    from(tableName) {
      return makeBuilder(tableName);
    },
    async rpc(fnName, params) {
      if (typeof onRpc === 'function') {
        const customResult = await onRpc(fnName, params, { tables, getNextSingleId: () => nextSingleOrderId++ });
        if (customResult !== undefined) return customResult;
      }
      if (simulateRpcMissing) {
        return { data: null, error: { code: 'PGRST202', message: `Could not find the function public.${fnName}` } };
      }
      if (fnName !== 'convert_lot_order_to_single_order') {
        return { data: null, error: { message: `Unknown RPC ${fnName}` } };
      }

      const sourceExists = tables.orders.some((o) => Number(o.id) === Number(params.p_source_order_id));
      if (!sourceExists) {
        return { data: { success: false, code: 'SOURCE_ORDER_NOT_FOUND', error: 'Not found' }, error: null };
      }

      const existing = tables.single_orders.find((s) => Number(s.source_order_id) === Number(params.p_source_order_id));
      if (existing) {
        return {
          data: {
            success: false,
            already_converted: true,
            code: 'ALREADY_CONVERTED',
            single_order_id: existing.id,
            order_number: existing.order_number,
            single_order: existing
          },
          error: null
        };
      }

      let finalClientId = null;
      let createdClient = null;
      if (params.p_client_mode === 'link_existing' && params.p_client_id) {
        const cli = tables.clients.find((c) => Number(c.id) === Number(params.p_client_id));
        if (!cli) return { data: null, error: { code: '23503', message: 'Client missing' } };
        finalClientId = cli.id;
      } else if (params.p_client_mode === 'create_new') {
        createdClient = {
          id: nextClientId++,
          nome: params.p_cliente_nome || 'Cliente',
          cognome: params.p_cliente_cognome || '',
          telefono: params.p_cliente_telefono || '',
          indirizzo: params.p_indirizzo || '',
          cap: params.p_cap || '',
          citta: params.p_citta || '',
          provincia: params.p_provincia || '',
          instagram: params.p_instagram || '',
          note: params.p_client_note || '',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        };
        tables.clients.push(createdClient);
        finalClientId = createdClient.id;
      }

      const newId = nextSingleOrderId++;
      const insertedSingle = {
        id: newId,
        order_number: `SING-${String(newId).padStart(5, '0')}`,
        client_id: finalClientId,
        source_order_id: Number(params.p_source_order_id),
        origine: 'LOTTO_CONVERTITO',
        cliente_nome: params.p_cliente_nome || '',
        cliente_cognome: params.p_cliente_cognome || '',
        cliente_telefono: params.p_cliente_telefono || '',
        indirizzo: params.p_indirizzo || '',
        cap: params.p_cap || '',
        citta: params.p_citta || '',
        provincia: params.p_provincia || '',
        instagram: params.p_instagram || '',
        carrello: params.p_carrello || [],
        squadra: params.p_squadra || '',
        personalizzazione: params.p_personalizzazione || '',
        taglia: params.p_taglia || '',
        foto: params.p_foto || '',
        fornitore_id: params.p_fornitore_id || 1,
        prezzo_fornitore: params.p_prezzo_fornitore || '',
        costo_prodotti_usd: Number(params.p_costo_prodotti_usd || 0),
        costo_spedizione_usd: Number(params.p_costo_spedizione_usd || 0),
        costo_totale_usd: Number(params.p_costo_totale_usd || 0),
        cambio_usd_eur: Number(params.p_cambio_usd_eur || 0.92),
        costo_totale_eur: Number(params.p_costo_totale_eur || 0),
        spedizione_cliente_eur: Number(params.p_spedizione_cliente_eur || 0),
        sconto_eur: Number(params.p_sconto_eur || 0),
        totale_eur: Number(params.p_totale_eur || 0),
        profitto_eur: Number(params.p_profitto_eur || 0),
        stato_ordine: params.p_stato_ordine || 'In preparazione',
        stato_pagamento: params.p_stato_pagamento || 'Da pagare',
        tracking_code: '',
        tracking_carrier: '',
        note_interne: params.p_note_interne || '',
        data_ordine: params.p_data_ordine || new Date().toISOString(),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      tables.single_orders.push(insertedSingle);
      return {
        data: {
          success: true,
          single_order: insertedSingle,
          client: createdClient
        },
        error: null
      };
    }
  };
}

test.before(async () => {
  await new Promise((resolve) => {
    server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  __setSupabaseTestClients(null);
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('1. Enforces adminAuthMiddleware and strict service_role requirement (no anon fallback)', async () => {
  const clientMock = createMockSupabase();
  __setSupabaseTestClients({ client: clientMock, serviceRoleClient: null, adminClient: null });

  const unauthRes = await fetch(`${baseUrl}/api/admin/single-orders`);
  assert.equal(unauthRes.status, 401);

  const missingKeyRes = await fetch(`${baseUrl}/api/admin/single-orders`, {
    headers: { Authorization: 'Bearer valid-admin-token' }
  });
  assert.equal(missingKeyRes.status, 503);
  const missingKeyBody = await missingKeyRes.json();
  assert.equal(missingKeyBody.code, 'SERVICE_ROLE_KEY_MISSING');
});

test('2. Clients CRUD + Single Orders CRUD + SING-xxxxx numbering + Anti-Double-Counting Summary', async () => {
  const mock = createMockSupabase({
    initialOrders: [
      {
        id: 101,
        data: '28/11/2026, 10:00:00',
        nome: 'Luca Bianchi',
        telefono: '3401112233',
        squadra: '1x Milan Home 26/27',
        taglia: '1x [L]',
        personalizzazione: '1x [LEAO 10]',
        totale: '30.00',
        'Costo prodotti (USD)': '12.00',
        'Costo spedizione (USD)': '4.00',
        'Costo totale (USD)': '16.00',
        'Cambio USD/EUR': '0.92',
        'Costo totale (EUR)': '14.72',
        'Profitto (EUR)': '15.28',
        lotto_id: 6,
        payment_status: 'Pagato',
        created_at: '2026-11-28T10:00:00.000Z',
        carrello: [
          { squadra: 'Milan Home 26/27', taglia: 'L', quantita: 1, prezzo: 30, infoPerso: 'Nome: LEAO - Num: 10' }
        ]
      },
      {
        id: 102,
        data: '28/11/2026, 11:00:00',
        nome: 'Giulia Verdi',
        telefono: '3499988776',
        squadra: '1x Inter Away 26/27',
        taglia: '1x [M]',
        personalizzazione: '1x [Nessuna]',
        totale: '24.00',
        'Costo prodotti (USD)': '10.00',
        'Costo spedizione (USD)': '4.00',
        'Costo totale (USD)': '14.00',
        'Cambio USD/EUR': '0.92',
        'Costo totale (EUR)': '12.88',
        'Profitto (EUR)': '11.12',
        lotto_id: 6,
        payment_status: 'Da pagare',
        created_at: '2026-11-28T11:00:00.000Z',
        carrello: [
          { squadra: 'Inter Away 26/27', taglia: 'M', quantita: 1, prezzo: 24, infoPerso: 'Nessuna' }
        ]
      }
    ],
    initialLotti: [
      {
        id: 6,
        fornitore: 1,
        orders: [
          {
            is_tracking_meta: true,
            shipping_status: 'Spedito',
            tracking_code: 'LOT-TRACK-999',
            tracking_carrier: 'DHL'
          }
        ]
      }
    ]
  });

  __setSupabaseTestClients({ client: mock, serviceRoleClient: mock, adminClient: mock });
  const authHeaders = {
    Authorization: 'Bearer valid-admin-token',
    'Content-Type': 'application/json'
  };

  // A. Create Client
  const cliCreateRes = await fetch(`${baseUrl}/api/admin/clients`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      nome: 'Marco',
      cognome: 'Neri',
      telefono: '3334455667',
      indirizzo: 'Via Torino 5',
      cap: '10100',
      citta: 'Torino',
      provincia: 'to',
      instagram: '@marconeri'
    })
  });
  assert.equal(cliCreateRes.status, 201);
  const cliData = await cliCreateRes.json();
  assert.equal(cliData.client.provincia, 'TO');
  const clientId = cliData.client.id;

  // B. Create Manual Single Order linked to Client
  const soCreateRes = await fetch(`${baseUrl}/api/admin/single-orders`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      client_id: clientId,
      fornitore_id: 1,
      stato_pagamento: 'Pagato',
      spedizione_cliente_eur: 5,
      manual_pricing: true,
      costo_prodotti_usd: 11,
      costo_spedizione_usd: 4,
      costo_totale_usd: 15,
      cambio_usd_eur: 0.92,
      costo_totale_eur: 13.8,
      totale_eur: 35,
      profitto_eur: 21.2,
      carrello: [
        { squadra: 'Juventus Home 26/27', taglia: 'M', quantita: 1, prezzo: 30, infoPerso: 'YILDIZ 10' }
      ],
      note_interne: 'Ordine manuale da WhatsApp'
    })
  });
  assert.equal(soCreateRes.status, 201);
  const soData = await soCreateRes.json();
  assert.equal(soData.order.order_number, 'SING-00001');
  assert.equal(soData.order.origine, 'MANUALE');
  assert.equal(soData.order.cliente_nome, 'Marco');
  assert.equal(soData.order.totale_eur, 35);

  // C. Convert Lot Order #101 -> Single Order (non-destructive, ignores LOT-TRACK-999, creates client)
  const previewRes = await fetch(`${baseUrl}/api/admin/orders/101/conversion-preview`, {
    headers: { Authorization: 'Bearer valid-admin-token' }
  });
  assert.equal(previewRes.status, 200);
  const previewData = await previewRes.json();
  assert.equal(previewData.already_converted, false);
  assert.equal(previewData.preview.tracking_code, '');
  assert.equal(previewData.preview.source_flags.has_lot_tracking_ignored, true);

  const convRes = await fetch(`${baseUrl}/api/admin/orders/101/convert-to-single`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      client_mode: 'create_new',
      overrides: {
        cliente_nome: 'Luca',
        cliente_cognome: 'Bianchi',
        indirizzo: 'Via Roma 12',
        cap: '20100',
        citta: 'Milano',
        provincia: 'MI'
      }
    })
  });
  assert.equal(convRes.status, 201);
  const convData = await convRes.json();
  assert.equal(convData.single_order.order_number, 'SING-00002');
  assert.equal(convData.single_order.origine, 'LOTTO_CONVERTITO');
  assert.equal(convData.single_order.source_order_id, 101);
  assert.equal(convData.single_order.tracking_code, '');
  assert.ok(convData.client && convData.client.id);

  // D. Duplicate Conversion Rejected with 409 Conflict
  const dupConvRes = await fetch(`${baseUrl}/api/admin/orders/101/convert-to-single`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ client_mode: 'none' })
  });
  assert.equal(dupConvRes.status, 409);
  const dupData = await dupConvRes.json();
  assert.equal(dupData.already_converted, true);

  // E. Original lot orders remain completely untouched in public.orders and enriched read-only in gestione-ordini
  assert.equal(mock.tables.orders.length, 2);
  const gestRes = await fetch(`${baseUrl}/api/admin/gestione-ordini`, {
    headers: { Authorization: 'Bearer valid-admin-token' }
  });
  const gestData = await gestRes.json();
  const ord101 = gestData.orders.find((o) => Number(o.id) === 101);
  const ord102 = gestData.orders.find((o) => Number(o.id) === 102);
  assert.equal(ord101.is_converted_to_single, true);
  assert.equal(ord101.single_order_number, 'SING-00002');
  assert.equal(ord102.is_converted_to_single, undefined);

  // F. Economic Summary Anti-Double-Counting Check
  // Lot orders total = 30 (ord 101) + 24 (ord 102) = 54 EUR
  // Converted single order = 30 EUR (excluded from consolidated delta!)
  // Manual single order = 35 EUR (added to consolidated!)
  // Consolidated total = 54 + 35 = 89 EUR (NOT 54 + 30 + 35 = 119 EUR)
  const sumRes = await fetch(`${baseUrl}/api/admin/single-orders/summary`, {
    headers: { Authorization: 'Bearer valid-admin-token' }
  });
  assert.equal(sumRes.status, 200);
  const sumData = await sumRes.json();
  assert.equal(sumData.summary.lot_orders_all.ricavi_eur, 54);
  assert.equal(sumData.summary.single_orders_converted.ricavi_eur, 30);
  assert.equal(sumData.summary.single_orders_manual.ricavi_eur, 35);
  assert.equal(sumData.summary.consolidated_no_double_counting.ricavi_eur, 89);
  assert.equal(sumData.summary.consolidated_no_double_counting.double_counting_avoided_count, 1);
  assert.equal(sumData.summary.consolidated_no_double_counting.double_counting_avoided_ricavi_eur, 30);

  // G. Client detail & delete client leaves single_order intact with null client_id
  const cliDetailRes = await fetch(`${baseUrl}/api/admin/clients/${clientId}`, {
    headers: { Authorization: 'Bearer valid-admin-token' }
  });
  const cliDetailData = await cliDetailRes.json();
  assert.equal(cliDetailData.orders.length, 1);
  assert.equal(cliDetailData.client.total_spent_eur, 35);

  const cliDelRes = await fetch(`${baseUrl}/api/admin/clients/${clientId}`, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer valid-admin-token' }
  });
  assert.equal(cliDelRes.status, 200);
  const orphanSo = mock.tables.single_orders.find((s) => s.order_number === 'SING-00001');
  assert.ok(orphanSo);
  assert.equal(orphanSo.client_id, null);
});

test('3. Rejects atomic create_new conversion if RPC is missing on Supabase (no partial 2-step insert)', async () => {
  const mock = createMockSupabase({
    initialOrders: [
      { id: 201, nome: 'Test User', telefono: '3330001111', totale: '25.00', lotto_id: 6 }
    ],
    simulateRpcMissing: true
  });
  __setSupabaseTestClients({ client: mock, serviceRoleClient: mock, adminClient: mock });

  const res = await fetch(`${baseUrl}/api/admin/orders/201/convert-to-single`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer valid-admin-token',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ client_mode: 'create_new' })
  });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.code, 'CONVERSION_RPC_REQUIRED');
  assert.equal(mock.tables.clients.length, 0);
  assert.equal(mock.tables.single_orders.length, 0);
});

test('4. GET /api/admin/single-orders/stats counts ONLY public.single_orders (manual + converted), never lot-only orders, and handles canceled/refunded', async () => {
  const mock = createMockSupabase({
    // Ordini presenti SOLO nei lotti: NON devono mai entrare nelle statistiche Ordini Singoli
    initialOrders: [
      { id: 301, nome: 'Solo Lotto 1', telefono: '3331110001', totale: '120.00', lotto_id: 7 },
      { id: 302, nome: 'Solo Lotto 2', telefono: '3331110002', totale: '999.00', lotto_id: 7 }
    ],
    initialSingleOrders: [
      {
        id: 1,
        order_number: 'SING-00001',
        origine: 'MANUALE',
        source_order_id: null,
        stato_ordine: 'In preparazione',
        stato_pagamento: 'Pagato',
        costo_prodotti_usd: 11.00,
        costo_spedizione_usd: 4.00,
        costo_totale_usd: 15.00,
        cambio_usd_eur: 0.92,
        costo_totale_eur: 13.80,
        totale_eur: 35.00,
        profitto_eur: 21.20
      },
      {
        id: 2,
        order_number: 'SING-00002',
        origine: 'LOTTO_CONVERTITO',
        source_order_id: 301,
        stato_ordine: 'Spedito',
        stato_pagamento: 'Da pagare',
        costo_prodotti_usd: 12.00,
        costo_spedizione_usd: 4.00,
        costo_totale_usd: 16.00,
        cambio_usd_eur: 0.92,
        costo_totale_eur: 14.72,
        totale_eur: 30.00,
        profitto_eur: 15.28
      },
      {
        id: 3,
        order_number: 'SING-00003',
        origine: 'MANUALE',
        source_order_id: null,
        stato_ordine: 'Consegnato',
        stato_pagamento: 'Pagato',
        costo_prodotti_usd: 13.00,
        costo_spedizione_usd: 4.39,
        costo_totale_usd: 17.39,
        cambio_usd_eur: 0.92,
        costo_totale_eur: 16.00,
        totale_eur: 40.00,
        profitto_eur: 24.00
      },
      {
        id: 4,
        order_number: 'SING-00004',
        origine: 'MANUALE',
        source_order_id: null,
        stato_ordine: 'Annullato',
        stato_pagamento: 'Da pagare',
        costo_totale_eur: 10.00,
        totale_eur: 25.00,
        profitto_eur: 15.00
      },
      {
        id: 5,
        order_number: 'SING-00005',
        origine: 'LOTTO_CONVERTITO',
        source_order_id: 399,
        stato_ordine: 'Consegnato',
        stato_pagamento: 'Rimborso',
        costo_totale_eur: 12.00,
        totale_eur: 28.00,
        profitto_eur: 16.00
      }
    ]
  });

  __setSupabaseTestClients({ client: mock, serviceRoleClient: mock, adminClient: mock });

  // Auth enforcement
  const unauth = await fetch(`${baseUrl}/api/admin/single-orders/stats`);
  assert.equal(unauth.status, 401);

  const res = await fetch(`${baseUrl}/api/admin/single-orders/stats`, {
    headers: { Authorization: 'Bearer valid-admin-token' }
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.success, true);

  const s = data.stats;
  assert.equal(s.total_count, 5);
  assert.equal(s.active_count, 3);
  assert.equal(s.canceled_count, 1);
  assert.equal(s.refunded_count, 1);

  // Totali esclusivi da public.single_orders (1+2+3): 35 + 30 + 40 = 105 EUR; Costi = 13.80 + 14.72 + 16.00 = 44.52 EUR; Profitto = 60.48 EUR
  // L'ordine #302 da 999 EUR (solo lotto) NON viene mai conteggiato
  assert.equal(s.fatturato_eur, 105);
  assert.equal(s.costi_eur, 44.52);
  assert.equal(s.profitto_eur, 60.48);

  // Stati ordine
  assert.equal(s.in_preparazione_count, 1);
  assert.equal(s.spediti_completati_count, 3); // 1 Spedito + 2 Consegnato
  assert.equal(s.by_order_status['In preparazione'], 1);
  assert.equal(s.by_order_status['Spedito'], 1);
  assert.equal(s.by_order_status['Consegnato'], 2);
  assert.equal(s.by_order_status['Annullato'], 1);

  // Stati pagamento (su ordini non annullati per Pagati / Da pagare)
  assert.equal(s.by_payment_status.pagati.count, 2);
  assert.equal(s.by_payment_status.pagati.totale_eur, 75);
  assert.equal(s.by_payment_status.in_attesa_pagamento.count, 1);
  assert.equal(s.by_payment_status.in_attesa_pagamento.totale_eur, 30);
  assert.equal(s.by_payment_status.rimborsi.count, 1);
  assert.equal(s.by_payment_status.rimborsi.totale_eur, 28);

  // Provenienza (entrambi inclusi nei totali)
  assert.equal(s.by_origin.MANUALE.total_count, 3);
  assert.equal(s.by_origin.MANUALE.active_count, 2);
  assert.equal(s.by_origin.MANUALE.fatturato_eur, 75);
  assert.equal(s.by_origin.MANUALE.costi_eur, 29.8);
  assert.equal(s.by_origin.MANUALE.profitto_eur, 45.2);

  assert.equal(s.by_origin.LOTTO_CONVERTITO.total_count, 2);
  assert.equal(s.by_origin.LOTTO_CONVERTITO.active_count, 1);
  assert.equal(s.by_origin.LOTTO_CONVERTITO.fatturato_eur, 30);
  assert.equal(s.by_origin.LOTTO_CONVERTITO.costi_eur, 14.72);
  assert.equal(s.by_origin.LOTTO_CONVERTITO.profitto_eur, 15.28);
});

test('5. Enforces strict client_mode, ALLOWED_SINGLE_ORDER_STATUSES (conversion, POST, PUT, PATCH), and RPC 22023/23503/23505 handling', async () => {
  let simulatedRpcError = null;
  const mock = createMockSupabase({
    initialOrders: [
      { id: 401, nome: 'Mario Rossi', telefono: '3331234567', totale: '30.00', lotto_id: 8 },
      { id: 402, nome: 'Anna Bianchi', telefono: '3339876543', totale: '40.00', lotto_id: 8 }
    ],
    initialSingleOrders: [
      {
        id: 77,
        order_number: 'SING-00077',
        origine: 'MANUALE',
        source_order_id: null,
        cliente_nome: 'Manuale Base',
        stato_ordine: 'In preparazione',
        stato_pagamento: 'Da pagare',
        totale_eur: 30,
        costo_totale_eur: 15,
        profitto_eur: 15
      },
      {
        // Ordine già esistente per simulare collisione 23505 da concorrenza post pre-check
        id: 88,
        order_number: 'SING-00088',
        origine: 'LOTTO_CONVERTITO',
        source_order_id: 402,
        cliente_nome: 'Anna Bianchi',
        stato_ordine: 'In preparazione',
        stato_pagamento: 'Da pagare',
        totale_eur: 40,
        costo_totale_eur: 16,
        profitto_eur: 24
      }
    ],
    onRpc: async (fnName, params) => {
      if (simulatedRpcError) {
        const err = simulatedRpcError;
        simulatedRpcError = null;
        return { data: null, error: err };
      }
      return undefined;
    }
  });

  // Rende invisibile il pre-check per ord #402 così colpiamo la RPC direttamente e verifichiamo il ramo 23505
  const origFrom = mock.from.bind(mock);
  let skipFirstPrecheckFor402 = true;
  mock.from = (tableName) => {
    const b = origFrom(tableName);
    if (tableName === 'single_orders') {
      const origEq = b.eq.bind(b);
      b.eq = (col, val) => {
        if (col === 'source_order_id' && Number(val) === 402 && skipFirstPrecheckFor402) {
          skipFirstPrecheckFor402 = false;
          return origEq(col, -999999);
        }
        return origEq(col, val);
      };
    }
    return b;
  };

  __setSupabaseTestClients({ client: mock, serviceRoleClient: mock, adminClient: mock });
  const authHeaders = {
    Authorization: 'Bearer valid-admin-token',
    'Content-Type': 'application/json'
  };

  // A. client_mode non valido -> HTTP 400 senza trasformazioni silenziose
  for (const badMode of ['invalid', '', null, 123, 'NONE']) {
    const res = await fetch(`${baseUrl}/api/admin/orders/401/convert-to-single`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ client_mode: badMode, client_id: 1 })
    });
    assert.equal(res.status, 400, `Expected 400 for client_mode=${JSON.stringify(badMode)}`);
    const body = await res.json();
    assert.equal(body.code, 'INVALID_CLIENT_MODE');
  }

  // B. link_existing senza client_id valido -> HTTP 400
  const linkBadRes = await fetch(`${baseUrl}/api/admin/orders/401/convert-to-single`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ client_mode: 'link_existing', client_id: 0 })
  });
  assert.equal(linkBadRes.status, 400);
  assert.equal((await linkBadRes.json()).code, 'INVALID_CLIENT_ID');

  // C. Validazione ALLOWED_SINGLE_ORDER_STATUSES su tutti e 4 gli endpoint
  const convBadStatus = await fetch(`${baseUrl}/api/admin/orders/401/convert-to-single`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ client_mode: 'none', overrides: { stato_ordine: 'Stato Inventato' } })
  });
  assert.equal(convBadStatus.status, 400);
  assert.equal((await convBadStatus.json()).code, 'INVALID_ORDER_STATUS');

  const postBadStatus = await fetch(`${baseUrl}/api/admin/single-orders`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      cliente_nome: 'Test',
      stato_ordine: 'Non Esiste',
      carrello: [{ squadra: 'Milan', taglia: 'L', quantita: 1, prezzo: 30 }]
    })
  });
  assert.equal(postBadStatus.status, 400);
  assert.equal((await postBadStatus.json()).code, 'INVALID_ORDER_STATUS');

  const putBadStatus = await fetch(`${baseUrl}/api/admin/single-orders/77`, {
    method: 'PUT',
    headers: authHeaders,
    body: JSON.stringify({ stato_ordine: 'Completato Fake' })
  });
  assert.equal(putBadStatus.status, 400);
  assert.equal((await putBadStatus.json()).code, 'INVALID_ORDER_STATUS');

  const patchBadStatus = await fetch(`${baseUrl}/api/admin/single-orders/77/status`, {
    method: 'PATCH',
    headers: authHeaders,
    body: JSON.stringify({ stato_ordine: 'Altro Stato' })
  });
  assert.equal(patchBadStatus.status, 400);
  assert.equal((await patchBadStatus.json()).code, 'INVALID_ORDER_STATUS');

  // D. Errori RPC PostgreSQL 22023 -> 400 e 23503 -> 400
  simulatedRpcError = { code: '22023', message: 'Invalid parameter from PostgreSQL' };
  const pg22023Res = await fetch(`${baseUrl}/api/admin/orders/401/convert-to-single`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ client_mode: 'none' })
  });
  assert.equal(pg22023Res.status, 400);
  assert.equal((await pg22023Res.json()).code, '22023');

  simulatedRpcError = { code: '23503', message: 'Cliente selezionato non trovato in public.clients' };
  const pg23503Res = await fetch(`${baseUrl}/api/admin/orders/401/convert-to-single`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ client_mode: 'link_existing', client_id: 9999 })
  });
  assert.equal(pg23503Res.status, 400);
  assert.equal((await pg23503Res.json()).code, '23503');

  // E. Errore RPC PostgreSQL 23505 -> HTTP 409 con single_order_id, order_number e single_order recuperati via source_order_id
  simulatedRpcError = { code: '23505', message: 'duplicate key value violates unique constraint uq_single_orders_source_order_id' };
  const pg23505Res = await fetch(`${baseUrl}/api/admin/orders/402/convert-to-single`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ client_mode: 'none' })
  });
  assert.equal(pg23505Res.status, 409);
  const pg23505Body = await pg23505Res.json();
  assert.equal(pg23505Body.already_converted, true);
  assert.equal(pg23505Body.single_order_id, 88);
  assert.equal(pg23505Body.order_number, 'SING-00088');
  assert.equal(pg23505Body.single_order?.id, 88);
  assert.equal(pg23505Body.single_order?.order_number, 'SING-00088');
});

test('6. Re-reads DB-generated order_number by ID after RPC and manual POST without inventing or overwriting SING numbers', async () => {
  const mock = createMockSupabase({
    initialOrders: [
      { id: 501, nome: 'Chiara Verdi', telefono: '3335556677', totale: '32.00', lotto_id: 9 }
    ],
    simulateAfterInsertReturningNull: true,
    customOrderNumberPrefix: 'SING-DB-',
    onRpc: async (fnName, params, { tables, getNextSingleId }) => {
      if (fnName !== 'convert_lot_order_to_single_order') return undefined;
      const newId = getNextSingleId();
      const dbRow = {
        id: newId,
        order_number: 'SING-TRIGGER-9001',
        client_id: null,
        source_order_id: Number(params.p_source_order_id),
        origine: 'LOTTO_CONVERTITO',
        cliente_nome: params.p_cliente_nome,
        stato_ordine: params.p_stato_ordine,
        stato_pagamento: params.p_stato_pagamento,
        totale_eur: Number(params.p_totale_eur || 0),
        costo_totale_eur: Number(params.p_costo_totale_eur || 0),
        profitto_eur: Number(params.p_profitto_eur || 0),
        created_at: new Date().toISOString()
      };
      tables.single_orders.push(dbRow);
      // Simula RETURNING * prima di un trigger AFTER INSERT (order_number null nella risposta RPC)
      return {
        data: {
          success: true,
          single_order: { ...dbRow, order_number: null },
          client: null
        },
        error: null
      };
    }
  });

  __setSupabaseTestClients({ client: mock, serviceRoleClient: mock, adminClient: mock });
  const authHeaders = {
    Authorization: 'Bearer valid-admin-token',
    'Content-Type': 'application/json'
  };

  // Conversione: deve rileggere SING-TRIGGER-9001 dal DB tramite ID e NON inventare SING-00001
  const convRes = await fetch(`${baseUrl}/api/admin/orders/501/convert-to-single`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ client_mode: 'none', overrides: { stato_ordine: 'In attesa di conferma' } })
  });
  assert.equal(convRes.status, 201);
  const convBody = await convRes.json();
  assert.equal(convBody.single_order.order_number, 'SING-TRIGGER-9001');

  // Creazione manuale con RETURNING * nullo -> deve rileggere SING-DB-00002 dal DB senza sovrascriverlo con SING-00002
  const postRes = await fetch(`${baseUrl}/api/admin/single-orders`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      cliente_nome: 'Paolo Manuale',
      stato_ordine: 'In attesa di conferma',
      totale_eur: 29,
      carrello: [{ squadra: 'Napoli Home', taglia: 'M', quantita: 1, prezzo: 29 }]
    })
  });
  assert.equal(postRes.status, 201);
  const postBody = await postRes.json();
  assert.equal(postBody.order.order_number, 'SING-DB-00002');
});

test('7. Paginates stats and attachSingleOrderLinks beyond PostgREST 1000-row limit', async () => {
  const manySingleOrders = [];
  for (let i = 1; i <= 1250; i += 1) {
    manySingleOrders.push({
      id: i,
      order_number: `SING-${String(i).padStart(5, '0')}`,
      origine: i === 1250 ? 'LOTTO_CONVERTITO' : 'MANUALE',
      source_order_id: i === 1250 ? 9001 : null,
      stato_ordine: 'Consegnato',
      stato_pagamento: 'Pagato',
      totale_eur: 10,
      costo_totale_eur: 4,
      profitto_eur: 6
    });
  }

  const mock = createMockSupabase({
    initialOrders: [
      { id: 9001, nome: 'Ultimo Paginato', telefono: '3330009001', totale: '10.00', lotto_id: 10 }
    ],
    initialSingleOrders: manySingleOrders
  });

  __setSupabaseTestClients({ client: mock, serviceRoleClient: mock, adminClient: mock });

  const statsRes = await fetch(`${baseUrl}/api/admin/single-orders/stats`, {
    headers: { Authorization: 'Bearer valid-admin-token' }
  });
  assert.equal(statsRes.status, 200);
  const statsBody = await statsRes.json();
  assert.equal(statsBody.stats.total_count, 1250);
  assert.equal(statsBody.stats.fatturato_eur, 12500);

  const gestRes = await fetch(`${baseUrl}/api/admin/gestione-ordini`, {
    headers: { Authorization: 'Bearer valid-admin-token' }
  });
  assert.equal(gestRes.status, 200);
  const gestBody = await gestRes.json();
  const linked9001 = gestBody.orders.find((o) => Number(o.id) === 9001);
  assert.equal(linked9001.is_converted_to_single, true);
  assert.equal(linked9001.single_order_id, 1250);
  assert.equal(linked9001.single_order_number, 'SING-01250');
});

test('8. Frontend eliminaOrdineSingolo clears SING badge and refreshes both Gestione Ordini and Ordini Prodotti in memory', async () => {
  const code = fs.readFileSync('./admin/single_orders.js', 'utf8');
  let renderOrdiniCalls = 0;
  let renderGestioneCalls = 0;
  let caricaOrdiniCalls = 0;
  let caricaGestioneCalls = 0;
  let deletedUrl = null;

  const storageMap = new Map([
    [
      'sb_admin_cached_orders',
      JSON.stringify([
        { id: 101, is_converted_to_single: true, single_order_id: 55, single_order_number: 'SING-00055' },
        { id: 102, is_converted_to_single: true, single_order_id: 56, single_order_number: 'SING-00056' }
      ])
    ]
  ]);

  const sandbox = {
    console,
    Date,
    Number,
    String,
    Array,
    JSON,
    Math,
    Promise,
    Set,
    Map,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    // Simula variabile lessicale top-level `let ordini = [...]` presente in admin/admin.js
    ordini: [
      { id: 101, is_converted_to_single: true, single_order_id: 55, single_order_number: 'SING-00055' },
      { id: 102, is_converted_to_single: true, single_order_id: 56, single_order_number: 'SING-00056' }
    ],
    localStorage: {
      getItem: (k) => storageMap.get(k) || null,
      setItem: (k, v) => storageMap.set(k, v)
    },
    document: {
      getElementById: () => null,
      querySelector: () => null
    },
    fetch: async (url, opts = {}) => {
      if (opts.method === 'DELETE') {
        deletedUrl = url;
        return {
          ok: true,
          json: async () => ({
            success: true,
            deleted: { id: 55, order_number: 'SING-00055', source_order_id: 101 }
          })
        };
      }
      if (url === '/api/admin/single-orders/stats') {
        return { ok: true, json: async () => ({ success: true, stats: {} }) };
      }
      if (url === '/api/admin/single-orders') {
        return { ok: true, json: async () => ({ success: true, orders: [] }) };
      }
      if (url === '/api/admin/clients') {
        return { ok: true, json: async () => ({ success: true, clients: [] }) };
      }
      return { ok: true, json: async () => ({ success: true }) };
    },
    window: null
  };

  sandbox.window = {
    confirm: () => true,
    showToast: () => {},
    getAdminAuthHeaders: () => ({ Authorization: 'Bearer test' }),
    gestioneOrdiniList: [
      { id: 101, is_converted_to_single: true, single_order_id: 55, single_order_number: 'SING-00055' },
      { id: 102, is_converted_to_single: true, single_order_id: 56, single_order_number: 'SING-00056' }
    ],
    renderOrdini: () => { renderOrdiniCalls += 1; },
    renderGestioneOrdini: () => { renderGestioneCalls += 1; },
    caricaOrdini: async () => { caricaOrdiniCalls += 1; },
    caricaGestioneOrdini: async () => { caricaGestioneCalls += 1; }
  };

  vm.runInNewContext(code, sandbox);
  await sandbox.window.eliminaOrdineSingolo(55, 'SING-00055');

  assert.equal(deletedUrl, '/api/admin/single-orders/55');
  assert.equal(renderOrdiniCalls >= 1, true);
  assert.equal(renderGestioneCalls >= 1, true);
  assert.equal(caricaOrdiniCalls, 1);
  assert.equal(caricaGestioneCalls, 1);

  // L'ordine #101 in Ordini Prodotti e Gestione Ordini non deve più avere il badge SING-00055
  const ordProd101 = sandbox.ordini.find((o) => o.id === 101);
  const ordProd102 = sandbox.ordini.find((o) => o.id === 102);
  assert.equal(ordProd101.is_converted_to_single, undefined);
  assert.equal(ordProd101.single_order_id, undefined);
  assert.equal(ordProd101.single_order_number, undefined);
  assert.equal(ordProd102.is_converted_to_single, true);

  const gest101 = sandbox.window.gestioneOrdiniList.find((o) => o.id === 101);
  assert.equal(gest101.is_converted_to_single, undefined);

  const cachedAfter = JSON.parse(storageMap.get('sb_admin_cached_orders'));
  assert.equal(cachedAfter.find((o) => o.id === 101).is_converted_to_single, undefined);
  assert.equal(cachedAfter.find((o) => o.id === 102).single_order_number, 'SING-00056');
});


