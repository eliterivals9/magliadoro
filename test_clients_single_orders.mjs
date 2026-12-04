import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import vm from 'node:vm';
import exceljs from 'exceljs';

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
  initialProducts = [],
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
    products: initialProducts.map((r) => JSON.parse(JSON.stringify(r))),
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
          paese: params.p_paese || '',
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
        paese: params.p_paese || '',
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
      paese: 'Svizzera',
      instagram: '@marconeri'
    })
  });
  assert.equal(cliCreateRes.status, 201);
  const cliData = await cliCreateRes.json();
  assert.equal(cliData.client.provincia, 'TO');
  assert.equal(cliData.client.paese, 'Svizzera');
  const clientId = cliData.client.id;

  // A2. Update Client Paese
  const cliUpdateRes = await fetch(`${baseUrl}/api/admin/clients/${clientId}`, {
    method: 'PUT',
    headers: authHeaders,
    body: JSON.stringify({
      paese: 'Italia'
    })
  });
  assert.equal(cliUpdateRes.status, 200);
  const cliUpdData = await cliUpdateRes.json();
  assert.equal(cliUpdData.client.paese, 'Italia');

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
  assert.equal(soData.order.paese, 'Italia');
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

test('9. GET /api/admin/single-orders/:id/excel exports customer-facing Riepilogo Ordine with 1 product, embedded gallery photo, sales prices, and ZERO supplier/cost/profit/internal data', async () => {
  const sampleImagePath = '/public/assets/aistudio/image_d35d8510.png';
  const mock = createMockSupabase({
    initialOrders: [
      { id: 901, nome: 'Ordine Lotto Escluso', telefono: '3330000901', totale: '999.00', lotto_id: 99 }
    ],
    initialProducts: [
      {
        id: 101,
        legacy_id: 101,
        squadra: 'Inter Milan',
        versione: 'Kit Casa Inter 2025/26',
        categoria: 'Kit',
        prezzo: 35,
        prezzo_fornitore: 11,
        immagine: sampleImagePath,
        immagini: [{ url: sampleImagePath, is_primary: true }]
      }
    ],
    initialSingleOrders: [
      {
        id: 1,
        order_number: 'SING-00001',
        origine: 'MANUALE',
        fornitore_id: 2,
        prezzo_fornitore: '2x $11.00',
        cliente_nome: 'Mario',
        cliente_cognome: 'Rossi',
        cliente_telefono: '3401112233',
        indirizzo: 'Via Roma 10',
        citta: 'Milano',
        cap: '20100',
        provincia: 'MI',
        nazione: 'Italia',
        carrello: [
          {
            id: 101,
            squadra: 'Inter Milan',
            versione: 'Kit Casa Inter 2025/26',
            categoria: 'Kit',
            taglia: 'L',
            quantita: 2,
            prezzo: 35,
            infoPerso: 'Nome: LAUTARO | Numero: 10 | Patch: Serie A'
          },
          {
            squadra: 'Spese di spedizione',
            taglia: '-',
            quantita: 1,
            prezzo: 2.9
          }
        ],
        spedizione_cliente_eur: 2.9,
        sconto_eur: 0,
        costo_prodotti_usd: 22.0,
        costo_spedizione_usd: 5.0,
        cambio_usd_eur: 0.9,
        costo_totale_eur: 24.3,
        totale_eur: 72.9,
        profitto_eur: 48.6,
        stato_pagamento: 'Pagato',
        stato_ordine: 'In preparazione',
        tracking_carrier: 'DHL',
        tracking_code: 'TRK-SECRET-999',
        note_interne: 'NOTA_RISERVATA_AMMINISTRATORE_NON_ESPORTARE',
        note_spedizione: 'NOTA_LOGISTICA_INTERNA',
        data_ordine: '2026-11-20T10:15:00.000Z'
      },
      {
        id: 2,
        order_number: 'SING-00002',
        origine: 'LOTTO_CONVERTITO',
        source_order_id: 901,
        fornitore_id: 1,
        cliente_nome: 'Luca',
        cliente_cognome: 'Bianchi',
        carrello: [
          {
            squadra: 'Juventus Away 2025/26',
            taglia: 'M',
            quantita: 1,
            prezzo: 30,
            infoPerso: 'Nessuna'
          }
        ],
        totale_eur: 30.0,
        profitto_eur: 15.0,
        data_ordine: '2026-11-21T14:00:00.000Z'
      }
    ]
  });

  // 1. Senza auth -> 401
  __setSupabaseTestClients({ client: mock, serviceRoleClient: mock, adminClient: mock });
  const unauthRes = await fetch(`${baseUrl}/api/admin/single-orders/1/excel`);
  assert.equal(unauthRes.status, 401);

  // 2. Senza service_role -> 503
  __setSupabaseTestClients({ client: mock, serviceRoleClient: null, adminClient: mock });
  const noSvcRes = await fetch(`${baseUrl}/api/admin/single-orders/1/excel`, {
    headers: { Authorization: 'Bearer valid-admin-token' }
  });
  assert.equal(noSvcRes.status, 503);

  // 3. Ordine inesistente -> 404
  __setSupabaseTestClients({ client: mock, serviceRoleClient: mock, adminClient: mock });
  const notFoundRes = await fetch(`${baseUrl}/api/admin/single-orders/999/excel`, {
    headers: { Authorization: 'Bearer valid-admin-token' }
  });
  assert.equal(notFoundRes.status, 404);

  // 4. Export ordine singolo #1 per il cliente Mario Rossi
  const expRes = await fetch(`${baseUrl}/api/admin/single-orders/1/excel`, {
    headers: { Authorization: 'Bearer valid-admin-token' }
  });
  assert.equal(expRes.status, 200);
  assert.match(expRes.headers.get('content-type') || '', /spreadsheetml\.sheet/);

  // Nome file deve essere esattamente "Ordine Mario Rossi.xlsx" (senza SING o Fornitore)
  const contentDisp = expRes.headers.get('content-disposition') || '';
  assert.match(contentDisp, /filename="Ordine Mario Rossi\.xlsx"/);
  assert.equal(contentDisp.includes('SING'), false);
  assert.equal(contentDisp.toLowerCase().includes('fornitore'), false);
  assert.equal(expRes.headers.get('x-missing-product-images'), null);

  const buf = Buffer.from(await expRes.arrayBuffer());
  const wb = new exceljs.Workbook();
  await wb.xlsx.load(buf);

  // Stesso foglio del modello Riepilogo Ordine Cliente in Ordini Prodotti
  assert.deepEqual(
    wb.worksheets.map((w) => w.name),
    ['Riepilogo Ordine']
  );

  // Verifica presenza fisica dell'immagine incorporata nel workbook
  assert.equal(Array.isArray(wb.model?.media) && wb.model.media.length >= 1, true);

  const ws = wb.getWorksheet('Riepilogo Ordine');
  // Riga 1: Banner MAGLIA D'ORO
  assert.equal(ws.getRow(1).getCell(1).value, "👑  MAGLIA D'ORO — RIEPILOGO ORDINE CLIENTE");

  // Riga 2: Intestazione ordine cliente
  const subtitleVal = String(ws.getRow(2).getCell(1).value || '');
  assert.match(subtitleVal, /ORDINE:\s*SING-00001/);
  assert.match(subtitleVal, /CLIENTE:\s*MARIO ROSSI/);
  assert.match(subtitleVal, /TEL:\s*3401112233/);

  // Riga 4: Intestazioni 9 colonne identiche al modello
  const headers = [];
  for (let c = 1; c <= 9; c++) {
    headers.push(ws.getRow(4).getCell(c).value);
  }
  assert.deepEqual(headers, [
    '#',
    'Foto',
    'Prodotto / Articolo',
    'Categoria',
    'Taglia',
    'Quantità',
    'Personalizzazione',
    'Prezzo Unitario',
    'Totale'
  ]);

  // Riga 5: Articolo 1
  const itemRow = ws.getRow(5);
  assert.equal(itemRow.getCell(1).value, 1);
  assert.equal(itemRow.getCell(2).value, ''); // Cella Foto senza URL testuale, contiene solo immagine incorporata
  assert.equal(itemRow.getCell(3).value, 'Kit Casa Inter 2025/26');
  assert.equal(itemRow.getCell(4).value, 'Kit');
  assert.equal(itemRow.getCell(5).value, 'L');
  assert.equal(itemRow.getCell(6).value, 2);
  assert.equal(itemRow.getCell(7).value, 'Nome: LAUTARO / Numero: 10 / Patch: Serie A');
  assert.equal(itemRow.getCell(8).value, '€ 35,00');
  assert.equal(itemRow.getCell(9).value, '€ 70,00');

  // Righe riepilogo finale cliente (Riga 7: Subtotale, Riga 8: Spedizione, Riga 9: Totale, Riga 11: Ringraziamento)
  assert.equal(ws.getRow(7).getCell(1).value, 'Subtotale Prodotti:');
  assert.equal(ws.getRow(7).getCell(9).value, 70);
  assert.equal(ws.getRow(8).getCell(1).value, 'Spedizione Cliente:');
  assert.equal(ws.getRow(8).getCell(9).value, '€ 2,90');
  assert.equal(ws.getRow(9).getCell(1).value, 'TOTALE COMPLESSIVO DA PAGARE:');
  assert.equal(ws.getRow(9).getCell(9).value, '€ 72,90');
  assert.equal(ws.getRow(11).getCell(1).value, "Grazie per aver scelto Maglia d'Oro! — Qualità & Passione");

  // Verifica ASSENZA TOTALE di dati riservati (fornitore, costi, margini, guadagni, tracking interno, note amministrative, altri ordini)
  const allCellsText = [];
  ws.eachRow((row) => {
    row.eachCell((cell) => {
      if (cell.value !== null && cell.value !== undefined) {
        allCellsText.push(String(cell.value));
      }
    });
  });
  const dump = allCellsText.join(' | ');
  assert.equal(dump.toLowerCase().includes('fornitore'), false);
  assert.equal(dump.includes('24.3'), false);
  assert.equal(dump.includes('24,30'), false);
  assert.equal(dump.includes('22.0'), false);
  assert.equal(dump.includes('48.6'), false);
  assert.equal(dump.includes('48,60'), false);
  assert.equal(dump.includes('$11'), false);
  assert.equal(dump.toLowerCase().includes('profitto'), false);
  assert.equal(dump.toLowerCase().includes('guadagno'), false);
  assert.equal(dump.toLowerCase().includes('margine'), false);
  assert.equal(dump.toLowerCase().includes('costo'), false);
  assert.equal(dump.includes('TRK-SECRET-999'), false);
  assert.equal(dump.includes('NOTA_RISERVATA_AMMINISTRATORE_NON_ESPORTARE'), false);
  assert.equal(dump.includes('NOTA_LOGISTICA_INTERNA'), false);
  assert.equal(dump.includes('SING-00002'), false);
  assert.equal(dump.includes('Luca Bianchi'), false);
});

test('10. GET /api/admin/single-orders/:id/excel exports multiple products with distinct embedded gallery photos, customizations, and signals missing photo if unavailable', async () => {
  const imgProd1 = '/public/assets/aistudio/image_d35d8510.png';
  const imgProd2 = '/public/assets/aistudio/image_20b45b81.png';

  const mock = createMockSupabase({
    initialProducts: [
      {
        id: 201,
        legacy_id: 201,
        squadra: 'Juventus',
        versione: 'Kit Casa Juventus 2025/26',
        categoria: 'Kit',
        prezzo: 25,
        immagine: imgProd1,
        immagini: [{ url: imgProd1, is_primary: true }]
      },
      {
        id: 202,
        legacy_id: 202,
        squadra: 'Real Madrid',
        versione: 'Kit Away Real Madrid 2025/26',
        categoria: 'Player',
        prezzo: 30,
        immagine: imgProd2,
        immagini: [{ url: imgProd2, is_primary: true }]
      }
    ],
    initialSingleOrders: [
      {
        id: 25,
        order_number: 'SING-00025',
        origine: 'LOTTO_CONVERTITO',
        source_order_id: 512,
        fornitore_id: 2,
        cliente_nome: 'Alessandro',
        cliente_cognome: 'Del Piero',
        cliente_telefono: '3339876543',
        carrello: [
          {
            id: 201,
            squadra: 'Juventus',
            versione: 'Kit Casa Juventus 2025/26',
            categoria: 'Kit',
            taglia: 'M',
            quantita: 1,
            prezzo: 28.5,
            infoPerso: 'Nome: YILDIZ | Numero: 10 | Patch: Serie A'
          },
          {
            id: 202,
            squadra: 'Real Madrid',
            versione: 'Kit Away Real Madrid 2025/26',
            categoria: 'Player',
            taglia: 'L',
            quantita: 2,
            prezzo: 34,
            customName: 'MBAPPE',
            customNumber: '9',
            patches: ['Champions League']
          },
          {
            squadra: 'Prodotto Senza Foto Catalogo',
            categoria: 'Kit',
            taglia: 'S',
            quantita: 1,
            prezzo: 20,
            infoPerso: 'Nessuna'
          }
        ],
        spedizione_cliente_eur: 0,
        sconto_eur: 5,
        totale_eur: 111.5,
        costo_totale_eur: 48,
        profitto_eur: 63.5,
        note_interne: 'Segreto interno',
        data_ordine: '2026-11-25T16:30:00.000Z'
      }
    ]
  });

  __setSupabaseTestClients({ client: mock, serviceRoleClient: mock, adminClient: mock });

  const expRes = await fetch(`${baseUrl}/api/admin/single-orders/25/excel`, {
    headers: { Authorization: 'Bearer valid-admin-token' }
  });
  assert.equal(expRes.status, 200);
  const contentDisp = expRes.headers.get('content-disposition') || '';
  assert.match(contentDisp, /filename="Ordine Alessandro Del Piero\.xlsx"/);

  // Il terzo articolo non ha foto: deve essere segnalato nell'header X-Missing-Product-Images e la cella lasciata vuota (nessuna immagine generica o di altri prodotti)
  const missingHdr = expRes.headers.get('x-missing-product-images');
  assert.ok(missingHdr);
  const missingList = JSON.parse(decodeURIComponent(missingHdr));
  assert.deepEqual(missingList, ['Prodotto Senza Foto Catalogo']);

  const buf = Buffer.from(await expRes.arrayBuffer());
  const wb = new exceljs.Workbook();
  await wb.xlsx.load(buf);

  // Esattamente 2 immagini incorporate (per articolo 1 e articolo 2, nessuna immagine inventata per articolo 3)
  assert.equal(Array.isArray(wb.model?.media) ? wb.model.media.length : 0, 2);

  const ws = wb.getWorksheet('Riepilogo Ordine');

  // Articolo 1 (Riga 5)
  const rArt1 = ws.getRow(5);
  assert.equal(rArt1.getCell(1).value, 1);
  assert.equal(rArt1.getCell(3).value, 'Kit Casa Juventus 2025/26');
  assert.equal(rArt1.getCell(4).value, 'Kit');
  assert.equal(rArt1.getCell(5).value, 'M');
  assert.equal(rArt1.getCell(6).value, 1);
  assert.equal(rArt1.getCell(7).value, 'Nome: YILDIZ / Numero: 10 / Patch: Serie A');
  assert.equal(rArt1.getCell(8).value, '€ 28,50');
  assert.equal(rArt1.getCell(9).value, '€ 28,50');

  // Articolo 2 (Riga 6)
  const rArt2 = ws.getRow(6);
  assert.equal(rArt2.getCell(1).value, 2);
  assert.equal(rArt2.getCell(3).value, 'Kit Away Real Madrid 2025/26');
  assert.equal(rArt2.getCell(4).value, 'Player');
  assert.equal(rArt2.getCell(5).value, 'L');
  assert.equal(rArt2.getCell(6).value, 2);
  assert.equal(rArt2.getCell(7).value, 'Nome: MBAPPE / Numero: 9 / Patch: Champions League');
  assert.equal(rArt2.getCell(8).value, '€ 34,00');
  assert.equal(rArt2.getCell(9).value, '€ 68,00');

  // Articolo 3 (Riga 7)
  const rArt3 = ws.getRow(7);
  assert.equal(rArt3.getCell(1).value, 3);
  assert.equal(rArt3.getCell(2).value, '');
  assert.equal(rArt3.getCell(3).value, 'Prodotto Senza Foto Catalogo');
  assert.equal(rArt3.getCell(7).value, 'Nessuna');
  assert.equal(rArt3.getCell(8).value, '€ 20,00');
  assert.equal(rArt3.getCell(9).value, '€ 20,00');

  // Riepilogo finale: Subtotale (28.5 + 68 + 20 = 116.5), Sconto (-€ 5,00), Spedizione (GRATUITA), Totale (€ 111,50)
  assert.equal(ws.getRow(9).getCell(9).value, 116.5);
  assert.equal(ws.getRow(10).getCell(9).value, '-€ 5,00');
  assert.equal(ws.getRow(11).getCell(9).value, 'GRATUITA');
  assert.equal(ws.getRow(12).getCell(9).value, '€ 111,50');
  assert.equal(ws.getRow(14).getCell(1).value, "Grazie per aver scelto Maglia d'Oro! — Qualità & Passione");
});

test('11. Frontend formattaDatiSpedizioneFornitore builds supplier text strictly from order snapshot without inventing missing fields', () => {
  const code = fs.readFileSync('./admin/single_orders.js', 'utf8');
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
    document: { getElementById: () => null, querySelector: () => null },
    window: {}
  };
  sandbox.window.showToast = () => {};
  vm.runInNewContext(code, sandbox);
  const formatFn = sandbox.window.formattaDatiSpedizioneFornitore;
  assert.equal(typeof formatFn, 'function');

  // Caso A: Ordine convertito da lotto con cliente mutato in rubrica -> NON deve leggere ord.client e non deve aggiungere numero ordine, prodotti o prezzi
  const convertedOrder = {
    id: 42,
    order_number: 'SING-00042',
    origine: 'LOTTO_CONVERTITO',
    client_id: 7,
    client: {
      nome: 'RUBRICA MUTATA',
      cognome: 'DO NOT USE',
      telefono: '9999999999'
    },
    cliente_nome: 'Davide',
    cliente_cognome: 'Esposito',
    cliente_telefono: '3331234567',
    indirizzo: 'Via Toledo 50',
    cap: '80134',
    citta: 'Napoli',
    provincia: 'na',
    carrello: [
      {
        squadra: 'Napoli Home 25/26',
        taglia: 'XL',
        quantita: 1,
        infoPerso: 'Nome: OSIMHEN | Numero: 9 | Patch: Scudetto'
      }
    ],
    totale_eur: 35,
    fornitore_id: 2,
    note_interne: 'Citofono 12'
  };

  const outConverted = formatFn(convertedOrder);
  assert.equal(outConverted.includes('RUBRICA MUTATA'), false);
  assert.equal(outConverted.includes('SING-00042'), false);
  assert.equal(outConverted.includes('Napoli Home'), false);
  assert.equal(outConverted.includes('35'), false);
  assert.equal(
    outConverted,
    [
      'Nome: Davide Esposito',
      'Indirizzo: Via Toledo 50',
      'Paese: ',
      'Città: Napoli',
      'Città/Stato: NA',
      'Codice Postale: 80134',
      'Numero di Telefono: 3331234567'
    ].join('\n')
  );

  // Caso B: Ordine con campi mancanti lasciati vuoti dopo i due punti, nel medesimo ordine esatto
  const partialOrder = {
    id: 55,
    order_number: 'SING-00055',
    cliente_nome: 'Elena',
    cliente_cognome: '',
    cliente_telefono: '',
    indirizzo: 'Via Po 3',
    cap: '',
      citta: 'Torino',
    provincia: '',
    paese: 'Italia',
    carrello: [
      { squadra: 'Italia Home', taglia: 'M', quantita: 2, infoPerso: 'Nessuna' }
    ]
  };
  const outPartial = formatFn(partialOrder);
  assert.equal(
    outPartial,
    [
      'Nome: Elena',
      'Indirizzo: Via Po 3',
      'Paese: Italia',
      'Città: Torino',
      'Città/Stato: ',
      'Codice Postale: ',
      'Numero di Telefono: '
    ].join('\n')
  );
});

test('12. Frontend copiaDatiSpedizioneOrdineSingolo and scaricaExcelOrdineSingolo operate per individual order with Ordine Nome Cognome.xlsx filename', async () => {
  const code = fs.readFileSync('./admin/single_orders.js', 'utf8');
  const toasts = [];
  let copiedText = '';
  let fetchedUrl = '';
  let clickedDownloadName = '';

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
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout,
    clearTimeout,
    URL: {
      createObjectURL: () => 'blob:mock-excel',
      revokeObjectURL: () => {}
    },
    navigator: {
      clipboard: {
        writeText: async (txt) => {
          copiedText = txt;
        }
      }
    },
    fetch: async (url) => {
      fetchedUrl = url;
      return {
        ok: true,
        headers: { get: () => null },
        blob: async () => ({ size: 128 })
      };
    },
    document: {
      getElementById: (id) => {
        if (id === 'single-orders-table-body') return mockTbody;
        return null;
      },
      querySelector: () => null,
      createElement: () => ({
        href: '',
        download: '',
        click() {
          clickedDownloadName = this.download;
        }
      }),
      body: {
        appendChild: () => {},
        removeChild: () => {}
      }
    },
    window: {}
  };
  const mockTbody = { innerHTML: '' };
  sandbox.window.showToast = (msg, type) => toasts.push({ msg, type });

  vm.runInNewContext(code, sandbox);
  sandbox.window.singleOrdersList = [
    {
      id: 77,
      order_number: 'SING-00077',
      origine: 'LOTTO_CONVERTITO',
      source_order_id: 901,
      fornitore_id: 2,
      client_id: 12,
      cliente_nome: 'Mario',
      cliente_cognome: 'Rossi',
      cliente_telefono: '3400001122',
      instagram: '@mariorossi',
      indirizzo: 'Via Dante 1',
      cap: '50100',
      citta: 'Firenze',
      provincia: 'FI',
      paese: 'Italia',
      squadra: 'Fiorentina Home',
      taglia: 'L',
      stato_pagamento: 'Pagato',
      stato_ordine: 'Spedito',
      tracking_code: 'TRK-HIDDEN-777',
      totale_eur: 45.5,
      costo_totale_eur: 18.2,
      profitto_eur: 27.3,
      data_ordine: '2026-11-28T10:00:00.000Z',
      carrello: [{ squadra: 'Fiorentina Home', taglia: 'L', quantita: 1, infoPerso: 'Patch: Conference' }]
    }
  ];

  // Verifica rendering tabella principale minimal a 5 colonne (Numero Ordine, Cliente, Vendita, Profitto, Azioni)
  sandbox.window.renderOrdiniSingoli();
  const html = mockTbody.innerHTML;
  const tdMatches = html.match(/<td\b/g) || [];
  assert.equal(tdMatches.length, 5, 'La riga deve avere esattamente 5 colonne');
  assert.equal(html.includes('SING-00077'), true);
  assert.equal(html.includes('Mario Rossi'), true);
  assert.equal(html.includes('€45,50'), true);
  assert.equal(html.includes('€27,30'), true);
  assert.equal(html.includes('text-emerald-400/90'), true);
  assert.equal(html.includes('<span>Excel cliente</span>'), true);
  assert.equal(html.includes('<span>Excel fornitore</span>'), true);
  assert.equal(html.includes('<span>Copia spedizione</span>'), true);
  assert.equal(html.includes('<span>Modifica</span>'), true);
  assert.equal(html.includes('<span>Elimina</span>'), true);

  // Verifica corrispondenza esatta con il profitto nel dettaglio dell'ordine
  assert.equal(sandbox.window.resolveSingleOrderProfitEur(sandbox.window.singleOrdersList[0]), 27.3);

  // Verifica gestione ordini con costi mancanti: non deve inventare un profitto pari all'intero ricavo
  const orderMissingCosts = {
    id: 78,
    order_number: 'SING-00078',
    cliente_nome: 'Laura',
    cliente_cognome: 'Bianchi',
    totale_eur: 60.0,
    costo_prodotti_usd: 0,
    costo_spedizione_usd: 0,
    costo_totale_usd: 0,
    costo_totale_eur: 0,
    profitto_eur: 60.0,
    carrello: [{ squadra: 'Inter Home', taglia: 'M', quantita: 2, prezzo: 30 }]
  };
  assert.equal(sandbox.window.resolveSingleOrderProfitEur(orderMissingCosts), null);
  sandbox.window.singleOrdersList.push(orderMissingCosts);
  sandbox.window.renderOrdiniSingoli();
  assert.equal(mockTbody.innerHTML.includes('title="Costi fornitore non inseriti">—</span>'), true);
  sandbox.window.singleOrdersList.pop();
  sandbox.window.renderOrdiniSingoli();

  // Verifica assenza delle informazioni secondarie dalla tabella principale
  assert.equal(html.includes('3400001122'), false);
  assert.equal(html.includes('@mariorossi'), false);
  assert.equal(html.includes('Via Dante 1'), false);
  assert.equal(html.includes('Firenze'), false);
  assert.equal(html.includes('Fiorentina Home'), false);
  assert.equal(html.includes('TRK-HIDDEN-777'), false);
  assert.equal(html.includes('€18,20'), false);
  assert.equal(html.includes('Convertito'), false);
  assert.equal(html.includes('Scheda'), false);

  await sandbox.window.copiaDatiSpedizioneOrdineSingolo(77);
  assert.equal(
    copiedText,
    [
      'Nome: Mario Rossi',
      'Indirizzo: Via Dante 1',
      'Paese: Italia',
      'Città: Firenze',
      'Città/Stato: FI',
      'Codice Postale: 50100',
      'Numero di Telefono: 3400001122'
    ].join('\n')
  );
  assert.equal(toasts.some((t) => t.msg === 'Dati di spedizione copiati!' && t.type === 'success'), true);

  await sandbox.window.scaricaExcelOrdineSingolo(77);
  assert.equal(fetchedUrl, '/api/admin/single-orders/77/excel');
  assert.equal(clickedDownloadName, 'Ordine Mario Rossi.xlsx');

  await sandbox.window.scaricaExcelFornitoreOrdineSingolo(77);
  assert.equal(fetchedUrl, '/api/admin/single-orders/77/excel-fornitore');
  assert.equal(clickedDownloadName, 'Ordine Fornitore Mario Rossi.xlsx');
});

test('13. GET /api/admin/single-orders/:id/excel-fornitore reuses original lot engine (generaExcelLotto), exports ONLY the selected single order with multiple items, embedded photos, customizations, patches, formulas, and Ordine Fornitore Nome Cognome.xlsx filename', async () => {
  const redPngDataUri =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const bluePngDataUri =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==';

  const mock = createMockSupabase({
    initialProducts: [
      {
        id: 'prod-uuid-juve-home',
        legacy_id: 701,
        squadra: 'Juventus',
        versione: 'Kit Casa Juventus 26/27',
        categoria: 'Kit',
        stagione: '26/27',
        prezzo: 25.0,
        prezzo_fornitore: 10.0,
        immagine: redPngDataUri,
        product_images: [
          { id: 1, product_id: 'prod-uuid-juve-home', image_url: redPngDataUri, is_primary: true, sort_order: 0 }
        ]
      },
      {
        id: 'prod-uuid-milan-player',
        legacy_id: 702,
        squadra: 'Milan',
        versione: 'Kit Casa Milan Player 26/27',
        categoria: 'Player',
        stagione: '26/27',
        prezzo: 32.0,
        prezzo_fornitore: 13.0,
        immagine: bluePngDataUri,
        product_images: [
          { id: 2, product_id: 'prod-uuid-milan-player', image_url: bluePngDataUri, is_primary: true, sort_order: 0 }
        ]
      }
    ],
    initialSingleOrders: [
      {
        id: 4,
        order_number: 'SING-00004',
        origine: 'MANUALE',
        fornitore_id: 1,
        cliente_nome: 'Giancanio',
        cliente_cognome: 'Cervellino',
        cliente_telefono: '3471122334',
        indirizzo: 'Via Napoli 10',
        cap: '85100',
        citta: 'Potenza',
        provincia: 'PZ',
        paese: 'Italia',
        carrello: [
          {
            id: 'prod-uuid-juve-home',
            squadra: 'Kit Casa Juventus 26/27',
            categoria: 'Kit',
            taglia: 'M',
            quantita: 1,
            prezzo: 25.0,
            infoPerso: 'Nome: YILDIZ - Num: 10 - Patch: Serie A'
          },
          {
            id: 'prod-uuid-milan-player',
            squadra: 'Kit Casa Milan Player 26/27',
            categoria: 'Player',
            taglia: 'L',
            quantita: 2,
            prezzo: 32.0,
            infoPerso: 'Nome: PULISIC - Num: 11'
          }
        ],
        totale_eur: 89.0,
        stato_ordine: 'In preparazione',
        stato_pagamento: 'Pagato',
        data_ordine: '2026-11-28T21:23:00.000Z'
      },
      {
        id: 5,
        order_number: 'SING-00005',
        origine: 'MANUALE',
        fornitore_id: 1,
        cliente_nome: 'Altro',
        cliente_cognome: 'Cliente',
        cliente_telefono: '3339998887',
        carrello: [
          {
            squadra: 'PRODOTTO ESTRANEO NON DEVE COMPARIRE',
            categoria: 'Kit',
            taglia: 'XL',
            quantita: 5,
            prezzo: 25.0,
            infoPerso: 'Nessuna'
          }
        ],
        totale_eur: 125.0,
        stato_ordine: 'In preparazione',
        stato_pagamento: 'Da pagare',
        data_ordine: '2026-11-28T22:00:00.000Z'
      }
    ]
  });

  __setSupabaseTestClients({ client: mock, serviceRoleClient: mock, adminClient: mock });

  const excelRes = await fetch(`${baseUrl}/api/admin/single-orders/4/excel-fornitore`, {
    headers: { Authorization: 'Bearer valid-admin-token' }
  });
  assert.equal(excelRes.status, 200);
  const cd = excelRes.headers.get('content-disposition') || '';
  assert.equal(cd.includes('filename="Ordine Fornitore Giancanio Cervellino.xlsx"'), true);

  const buf = Buffer.from(await excelRes.arrayBuffer());
  const wb = new exceljs.Workbook();
  await wb.xlsx.load(buf);

  const ws = wb.worksheets[0];
  assert.ok(ws, 'Il foglio Excel fornitore deve esistere');

  // 1. Verifica struttura identica al modello originale dei lotti (25 colonne, riga 3 intestazioni taglie/quantità/personalizzazioni/USD)
  assert.equal(ws.getColumn(1).width, 16);
  assert.equal(ws.getColumn(22).width, 38);

  // 2. Verifica che siano presenti ESCLUSIVAMENTE i 2 articoli di SING-00004 (righe 4 e 5) e NON quelli di SING-00005
  let fullDump = '';
  ws.eachRow((row) => {
    row.eachCell((cell) => {
      const v = cell.value && typeof cell.value === 'object' && 'result' in cell.value ? cell.value.result : cell.value;
      fullDump += ` ${String(v ?? '')}`;
    });
  });
  assert.equal(fullDump.includes('ESTRANE'), false, 'Non devono comparire articoli di altri ordini singoli');

  // Riga 4: Articolo 1 (Kit Casa Juventus 26/27, taglia M=1, YILDIZ 10, Patch Serie A)
  const row4 = ws.getRow(4);
  assert.equal(row4.getCell(2).value, 'Kit Casa Juventus 26/27');
  assert.equal(row4.getCell(3).value, '2627尤文主场球迷版');
  assert.equal(row4.getCell(4).value, 'Kit');
  assert.equal(row4.getCell(6).value, 1); // Colonna F (6) = Taglia M = 1
  assert.equal(row4.getCell(21).value, 1); // Colonna U (21) = Quantità totale riga = 1
  assert.equal(row4.getCell(22).value, 'M: (YILDIZ, 10)');
  assert.ok(String(row4.getCell(23).value || '').toLowerCase().includes('serie a'), 'Deve riportare la patch nella colonna W');
  assert.ok(Number(row4.getCell(24).value) > 0, 'Unit USD deve essere valorizzato');
  assert.ok(Number(row4.getCell(25).value) > 0, 'Sum USD deve essere valorizzato');

  // Riga 5: Articolo 2 (Kit Casa Milan Player 26/27, taglia L=2, PULISIC 11)
  const row5 = ws.getRow(5);
  assert.equal(row5.getCell(2).value, 'Kit Casa Milan Player 26/27');
  assert.equal(row5.getCell(4).value, 'Player');
  assert.equal(row5.getCell(7).value, 2); // Colonna G (7) = Taglia L = 2
  assert.equal(row5.getCell(21).value, 2); // Colonna U (21) = Quantità totale riga = 2
  assert.equal(row5.getCell(22).value, 'L: (PULISIC, 11 / PULISIC, 11)');

  // Righe riepilogo finali del modello lotti (Riga 6 = Total Quantity (pcs), Riga 7 = shipping Cost (USD), Riga 8 = Total Price (USD))
  const row6 = ws.getRow(6);
  assert.equal(row6.getCell(1).value, 'Total Quantity (pcs)');
  assert.equal(row6.getCell(21).value?.formula, 'SUM(U4:U5)');
  assert.equal(row6.getCell(21).value?.result, 3);
  assert.equal(row6.getCell(25).value?.formula, 'SUM(Y4:Y5)');

  const row7 = ws.getRow(7);
  assert.equal(row7.getCell(1).value, 'shipping Cost (USD)');

  const row8 = ws.getRow(8);
  assert.equal(row8.getCell(1).value, 'Total Price (USD)');
  assert.equal(row8.getCell(25).value?.formula, 'Y6+Y7');

  // 3. Verifica immagini incorporate nel workbook (2 foto completini + eventuale miniatura patch Serie A)
  const media = wb.model && Array.isArray(wb.model.media) ? wb.model.media : [];
  assert.ok(media.length >= 2, `Devono essere incorporate almeno le 2 fotografie dei completini (trovate: ${media.length})`);
  const wsImages = typeof ws.getImages === 'function' ? ws.getImages() : [];
  assert.ok(wsImages.length >= 2, 'Le immagini devono essere ancorate alle celle del foglio');

  // 4. Verifica che anche Excel Cliente sullo stesso ordine SING-00004 continui a funzionare invariato con nome Ordine Giancanio Cervellino.xlsx
  const custRes = await fetch(`${baseUrl}/api/admin/single-orders/4/excel`, {
    headers: { Authorization: 'Bearer valid-admin-token' }
  });
  assert.equal(custRes.status, 200);
  const custCd = custRes.headers.get('content-disposition') || '';
  assert.equal(custCd.includes('filename="Ordine Giancanio Cervellino.xlsx"'), true);
});

test('14. Riquadro STATISTICHE ORDINI SINGOLI displays only operational order counts and status distribution with zero economic KPIs', () => {
  const html = fs.readFileSync('./admin/index.html', 'utf8');
  const startIdx = html.indexOf('id="single-orders-stats-panel"');
  assert.ok(startIdx > 0, 'Il pannello #single-orders-stats-panel deve esistere in admin/index.html');
  const endIdx = html.indexOf('<!-- Filtri e Ricerca Ordini Singoli -->', startIdx);
  assert.ok(endIdx > startIdx);
  const panelHtml = html.slice(startIdx, endIdx);

  // 1. Verifica presenza delle card operative richieste
  assert.equal(panelHtml.includes('id="so-stat-total-valid"'), true);
  assert.equal(panelHtml.includes('id="so-stat-pay-paid-count"'), true);
  assert.equal(panelHtml.includes('id="so-stat-pay-pending-count"'), true);
  assert.equal(panelHtml.includes('id="so-stat-st-attesa"'), true);
  assert.equal(panelHtml.includes('id="so-stat-st-preparazione"'), true);
  assert.equal(panelHtml.includes('id="so-stat-st-fornitore"'), true);
  assert.equal(panelHtml.includes('id="so-stat-st-spedito"'), true);
  assert.equal(panelHtml.includes('id="so-stat-st-consegnato"'), true);

  // 2. Verifica assenza totale di statistiche economiche, fatturato, costi, profitti, margini o grafici nel riquadro statistiche
  const lowerPanel = panelHtml.toLowerCase();
  assert.equal(lowerPanel.includes('fatturato'), false);
  assert.equal(lowerPanel.includes('costi fornitor'), false);
  assert.equal(lowerPanel.includes('profitto'), false);
  assert.equal(lowerPanel.includes('margine'), false);
  assert.equal(lowerPanel.includes('€'), false);

  // 3. Verifica regole di conteggio in renderStatisticheOrdiniSingoli e calcolaConteggiOperativiDaLista
  const code = fs.readFileSync('./admin/single_orders.js', 'utf8');
  const domElements = {};
  const makeEl = () => ({
    textContent: '',
    className: 'hidden',
    classList: {
      add(cls) {
        const set = new Set(this._owner.className.split(/\s+/).filter(Boolean));
        set.add(cls);
        this._owner.className = Array.from(set).join(' ');
      },
      remove(cls) {
        const set = new Set(this._owner.className.split(/\s+/).filter(Boolean));
        set.delete(cls);
        this._owner.className = Array.from(set).join(' ');
      }
    }
  });
  for (const id of [
    'so-stat-total-valid',
    'so-stat-pay-paid-count',
    'so-stat-pay-pending-count',
    'so-stat-st-attesa',
    'so-stat-st-preparazione',
    'so-stat-st-fornitore',
    'so-stat-st-spedito',
    'so-stat-st-consegnato',
    'so-stats-excluded-badge'
  ]) {
    const el = makeEl();
    el.classList._owner = el;
    domElements[id] = el;
  }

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
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout,
    clearTimeout,
    document: {
      getElementById: (id) => domElements[id] || null,
      querySelector: () => null
    },
    window: { showToast: () => {} }
  };

  vm.runInNewContext(code, sandbox);

  // Simuliamo ordini da public.single_orders (incluso un duplicato con stesso ID da ignorare, un ordine annullato e uno rimborsato)
  sandbox.window.singleOrdersList = [
    { id: 1, order_number: 'SING-00001', origine: 'MANUALE', stato_pagamento: 'Pagato', stato_ordine: 'In attesa di conferma' },
    { id: 2, order_number: 'SING-00002', origine: 'LOTTO_CONVERTITO', source_order_id: 801, stato_pagamento: 'Pagato', stato_ordine: 'In preparazione' },
    { id: 2, order_number: 'SING-00002', origine: 'LOTTO_CONVERTITO', source_order_id: 801, stato_pagamento: 'Pagato', stato_ordine: 'In preparazione' }, // duplicato ID=2 non deve essere contato due volte
    { id: 3, order_number: 'SING-00003', origine: 'MANUALE', stato_pagamento: 'Da pagare', stato_ordine: 'In preparazione' },
    { id: 4, order_number: 'SING-00004', origine: 'MANUALE', stato_pagamento: 'Pagato', stato_ordine: 'Ordinato al fornitore' },
    { id: 5, order_number: 'SING-00005', origine: 'LOTTO_CONVERTITO', source_order_id: 802, stato_pagamento: 'Pagato', stato_ordine: 'Spedito' },
    { id: 6, order_number: 'SING-00006', origine: 'MANUALE', stato_pagamento: 'Da pagare', stato_ordine: 'Consegnato' },
    { id: 7, order_number: 'SING-00007', origine: 'MANUALE', stato_pagamento: 'Pagato', stato_ordine: 'Annullato' }, // escluso
    { id: 8, order_number: 'SING-00008', origine: 'MANUALE', stato_pagamento: 'Rimborso', stato_ordine: 'In preparazione' } // escluso
  ];

  sandbox.window.renderStatisticheOrdiniSingoli();

  assert.equal(domElements['so-stat-total-valid'].textContent, '6');
  assert.equal(domElements['so-stat-pay-paid-count'].textContent, '4');
  assert.equal(domElements['so-stat-pay-pending-count'].textContent, '2');
  assert.equal(domElements['so-stat-st-attesa'].textContent, '1');
  assert.equal(domElements['so-stat-st-preparazione'].textContent, '2');
  assert.equal(domElements['so-stat-st-fornitore'].textContent, '1');
  assert.equal(domElements['so-stat-st-spedito'].textContent, '1');
  assert.equal(domElements['so-stat-st-consegnato'].textContent, '1');
  assert.equal(domElements['so-stats-excluded-badge'].className.includes('hidden'), false);
  assert.equal(domElements['so-stats-excluded-badge'].textContent.includes('1 annullato'), true);
  assert.equal(domElements['so-stats-excluded-badge'].textContent.includes('1 rimborsato'), true);
});


