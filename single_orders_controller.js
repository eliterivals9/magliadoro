/**
 * MAGLIA D'ORO - CONTROLLER CLIENTI & ORDINI SINGOLI
 * Gestisce esclusivamente le nuove tabelle Supabase public.clients e public.single_orders
 * oltre alla conversione protetta Lotto -> Ordine Singolo e ai riepiloghi economici
 * anti-doppio-conteggio, senza modificare il checkout pubblico né i lotti esistenti.
 */

const ALLOWED_PAYMENT_STATUSES = ['Da pagare', 'Pagato', 'Rimborso'];
const ALLOWED_SINGLE_ORDER_STATUSES = [
  'In attesa di conferma',
  'In preparazione',
  'Ordinato al fornitore',
  'Spedito',
  'Consegnato',
  'Annullato'
];
const ALLOWED_ORIGINES = ['LOTTO_CONVERTITO', 'MANUALE', 'SITO'];
const ALLOWED_CLIENT_MODES = ['none', 'link_existing', 'create_new'];

const convertingOrderLocks = new Set();

function validateSingleOrderStatusInput(rawValue) {
  if (rawValue === undefined) {
    return { provided: false, value: undefined };
  }
  if (typeof rawValue !== 'string') {
    return {
      provided: true,
      error: `Stato ordine non valido. Valori ammessi: ${ALLOWED_SINGLE_ORDER_STATUSES.join(', ')}.`
    };
  }
  const trimmed = rawValue.trim();
  if (!trimmed || !ALLOWED_SINGLE_ORDER_STATUSES.includes(trimmed)) {
    return {
      provided: true,
      error: `Stato ordine non valido (${trimmed || 'vuoto'}). Valori ammessi: ${ALLOWED_SINGLE_ORDER_STATUSES.join(', ')}.`
    };
  }
  return { provided: true, value: trimmed };
}

async function fetchAllRowsPaginated(queryFactory, pageSize = 1000) {
  const all = [];
  let from = 0;
  const maxPages = 1000;
  for (let page = 0; page < maxPages; page += 1) {
    const to = from + pageSize - 1;
    const { data, error } = await queryFactory().range(from, to);
    if (error) {
      return { data: null, error };
    }
    const batch = Array.isArray(data) ? data : [];
    all.push(...batch);
    if (batch.length < pageSize) {
      break;
    }
    from += pageSize;
  }
  return { data: all, error: null };
}

function round2(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return 0;
  return Number(num.toFixed(2));
}

function round4(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return 0;
  return Number(num.toFixed(4));
}

function cleanText(val, maxLen = 2000) {
  if (val === undefined || val === null) return '';
  return String(val).trim().slice(0, maxLen);
}

function normalizePhoneDigits(phone) {
  const raw = cleanText(phone, 64);
  if (!raw) return '';
  const digits = raw.replace(/\D/g, '');
  if (digits.startsWith('0039') && digits.length > 6) return digits.slice(4);
  if (digits.startsWith('39') && digits.length >= 11) return digits.slice(2);
  return digits;
}

function extractCleanImageUrl(rawFoto, carrello = []) {
  const raw = cleanText(rawFoto, 2000);
  if (raw) {
    const formulaMatch = raw.match(/^=IMAGE\("([^"]+)"\)/i);
    if (formulaMatch && formulaMatch[1]) {
      return cleanText(formulaMatch[1], 1000);
    }
    if (/^https?:\/\//i.test(raw) || raw.startsWith('/')) {
      return raw;
    }
  }
  if (Array.isArray(carrello)) {
    for (const item of carrello) {
      if (item && typeof item.imgUrl === 'string' && item.imgUrl.trim()) {
        return cleanText(item.imgUrl, 1000);
      }
    }
  }
  return '';
}

function parseOrderIsoTimestamp(ord) {
  if (ord?.created_at) {
    const dt = new Date(ord.created_at);
    if (!Number.isNaN(dt.getTime())) return dt.toISOString();
  }
  if (ord?.data) {
    const m = String(ord.data).match(/(\d{1,2})\/(\d{1,2})\/(\d{4})(?:,\s*(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
    if (m) {
      const isoGuess = new Date(
        Number(m[3]),
        Number(m[2]) - 1,
        Number(m[1]),
        Number(m[4] || 0),
        Number(m[5] || 0),
        Number(m[6] || 0)
      );
      if (!Number.isNaN(isoGuess.getTime())) return isoGuess.toISOString();
    }
  }
  return new Date().toISOString();
}

function normalizeSingleOrderOrigin(row) {
  const raw = cleanText(row?.origine, 40).toUpperCase();
  if (ALLOWED_ORIGINES.includes(raw)) return raw;
  if (row?.source_order_id !== undefined && row?.source_order_id !== null && Number(row.source_order_id) > 0) {
    return 'LOTTO_CONVERTITO';
  }
  return 'MANUALE';
}

function isRpcMissingError(err) {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || '').toLowerCase();
  return (
    code === 'PGRST202' ||
    code === '42883' ||
    msg.includes('could not find the function') ||
    msg.includes('convert_lot_order_to_single_order') && msg.includes('does not exist')
  );
}

function isMissingConversionColumnsError(err) {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || '').toLowerCase();
  return (
    code === '42703' ||
    code === 'PGRST204' ||
    msg.includes('source_order_id') ||
    msg.includes('origine')
  );
}

export function setupSingleOrderEndpoints(app, helpers) {
  const {
    adminAuthMiddleware,
    getServiceRoleOnlySupabaseClient,
    getDbOrdersMerged,
    getDbLotti,
    resolveSupplierForLottoId,
    getSettings,
    getLocalAccessories,
    getLocalProducts,
    getAllProductsFromSupabase,
    resolveSupplierBasePrice,
    calculateSupplierProductCost,
    getSupplierShippingTotalAndUnit,
    getItemShippingMultiplier,
    getLiveOrSettingsExchangeRate,
    convertUsdToEur,
    isTechnicalShippingOrServiceLine,
    ricostruisciCarrelloDaStringhe,
    normalizzaStatoPagamento,
    parseFlexibleDecimal,
    getLocalOrders
  } = helpers;

  function requireServiceRoleClient(res) {
    const supabaseAdmin = typeof getServiceRoleOnlySupabaseClient === 'function'
      ? getServiceRoleOnlySupabaseClient()
      : null;
    if (!supabaseAdmin) {
      res.status(503).json({
        success: false,
        code: 'SERVICE_ROLE_KEY_MISSING',
        error: 'Chiave SUPABASE_SERVICE_ROLE_KEY non configurata: le operazioni su Clienti e Ordini Singoli richiedono il client service_role senza fallback anon.'
      });
      return null;
    }
    return supabaseAdmin;
  }

  function normalizeClientPayload(body, isUpdate = false) {
    const nome = cleanText(body?.nome, 150);
    if (!isUpdate && !nome) {
      return { error: 'Il campo Nome del cliente è obbligatorio.' };
    }
    const payload = {
      cognome: cleanText(body?.cognome, 150),
      telefono: cleanText(body?.telefono, 60),
      indirizzo: cleanText(body?.indirizzo, 250),
      cap: cleanText(body?.cap, 20),
      citta: cleanText(body?.citta, 120),
      provincia: cleanText(body?.provincia, 40).toUpperCase(),
      instagram: cleanText(body?.instagram, 120),
      note: cleanText(body?.note, 4000)
    };
    if (!isUpdate || body?.nome !== undefined) {
      if (!nome) return { error: 'Il campo Nome del cliente non può essere vuoto.' };
      payload.nome = nome;
    }
    return { payload };
  }

  function mapCartItemsSummary(carrello = []) {
    const squadre = [];
    const pers = [];
    const taglie = [];
    let firstImg = '';
    for (const item of carrello) {
      if (!item) continue;
      const name = cleanText(item.squadra || item.nome || 'Prodotto', 200);
      if (isTechnicalShippingOrServiceLine && isTechnicalShippingOrServiceLine(name)) continue;
      const q = Math.max(1, parseInt(item.quantita, 10) || 1);
      squadre.push(`${q}x ${name}`);
      const pText = cleanText(item.infoPerso || item.personalizzazione || 'Nessuna', 300) || 'Nessuna';
      pers.push(`${q}x [${pText}]`);
      const tText = cleanText(item.taglia || '-', 40) || '-';
      taglie.push(`${q}x [${tText}]`);
      if (!firstImg && item.imgUrl && (/^https?:\/\//i.test(item.imgUrl) || String(item.imgUrl).startsWith('/'))) {
        firstImg = cleanText(item.imgUrl, 1000);
      }
    }
    return {
      squadra: squadre.join(' / '),
      personalizzazione: pers.join(' | '),
      taglia: taglie.join(' / '),
      foto: firstImg
    };
  }

  async function computeManualSingleOrderFinancials(body, existingOrder = null) {
    const settings = getSettings();
    const rawSupplier = body?.fornitore_id !== undefined
      ? Number(body.fornitore_id)
      : Number(existingOrder?.fornitore_id || settings?.fornitore_attivo || 1);
    const fornitore_id = rawSupplier === 2 ? 2 : 1;

    let carrello = Array.isArray(body?.carrello)
      ? body.carrello
      : (Array.isArray(existingOrder?.carrello) ? existingOrder.carrello : []);

    carrello = carrello
      .filter(it => it && typeof it === 'object')
      .map(it => ({
        ...it,
        squadra: cleanText(it.squadra || it.nome || 'Prodotto', 200),
        categoria: cleanText(it.categoria || 'Kit', 100),
        taglia: cleanText(it.taglia || 'M', 40),
        infoPerso: cleanText(it.infoPerso || it.personalizzazione || '', 400),
        quantita: Math.max(1, parseInt(it.quantita, 10) || 1),
        prezzo: Math.max(0, round2(parseFlexibleDecimal(it.prezzo))),
        imgUrl: cleanText(it.imgUrl || '', 1000)
      }));

    const hasCartChanged = body?.carrello !== undefined;
    const isManualPricing = Boolean(body?.manual_pricing);

    let localAccessories = [];
    try { localAccessories = getLocalAccessories(); } catch (e) {}
    let localProducts = [];
    try { localProducts = getLocalProducts(); } catch (e) {}
    let supabaseProducts = [];
    try {
      const adminClient = typeof getServiceRoleOnlySupabaseClient === 'function' ? getServiceRoleOnlySupabaseClient() : null;
      if (adminClient && typeof getAllProductsFromSupabase === 'function') {
        supabaseProducts = await getAllProductsFromSupabase(adminClient);
      }
    } catch (e) {}
    const allDbProducts = [
      ...(Array.isArray(supabaseProducts) && supabaseProducts.length > 0 ? supabaseProducts : localProducts),
      ...(Array.isArray(localAccessories) ? localAccessories : [])
    ];

    let subtotalEur = 0;
    let shippingEurFromCart = 0;
    let calcProdCostUsd = 0;
    let shippingPcs = 0;
    let shippingUnits = 0;
    const supplierPriceLabels = [];

    for (const item of carrello) {
      const isTech = isTechnicalShippingOrServiceLine && isTechnicalShippingOrServiceLine(item.squadra);
      const lineRev = round2(item.prezzo * item.quantita);
      if (isTech) {
        shippingEurFromCart += lineRev;
        continue;
      }
      subtotalEur += lineRev;

      const matchedProd = allDbProducts.find(p =>
        (item.id !== undefined && String(p.id) === String(item.id)) ||
        (item.accessory_id !== undefined && String(p.id) === String(item.accessory_id)) ||
        (item.legacy_id !== undefined && p.legacy_id !== undefined && String(p.legacy_id) === String(item.legacy_id))
      ) || null;

      const mult = getItemShippingMultiplier ? getItemShippingMultiplier(item, matchedProd, localAccessories) : 1;
      if (mult > 0) {
        shippingPcs += item.quantita;
        shippingUnits += item.quantita * mult;
      }

      let unitCostUsd = 0;
      if (item.costo_fornitore_unitario_usd !== undefined && item.costo_fornitore_unitario_usd !== null && item.costo_fornitore_unitario_usd !== '') {
        unitCostUsd = Math.max(0, round2(parseFlexibleDecimal(item.costo_fornitore_unitario_usd)));
      } else if (resolveSupplierBasePrice && calculateSupplierProductCost) {
        const baseUsd = resolveSupplierBasePrice(item, allDbProducts, localAccessories, { supplier: fornitore_id, settings });
        unitCostUsd = round2(calculateSupplierProductCost(baseUsd, item.infoPerso || '', item, { supplier: fornitore_id, settings }));
        if (fornitore_id === 2) item.prezzo_fornitore2 = baseUsd;
        else item.prezzo_fornitore = baseUsd;
      }
      calcProdCostUsd = round2(calcProdCostUsd + unitCostUsd * item.quantita);
      supplierPriceLabels.push(`${item.quantita}x $${unitCostUsd.toFixed(2)}`);
    }

    let calcShipUsd = 0;
    if (shippingUnits > 0 && getSupplierShippingTotalAndUnit) {
      const { unitShipping } = getSupplierShippingTotalAndUnit(Math.max(1, shippingPcs), Math.max(1, shippingUnits), settings, fornitore_id);
      calcShipUsd = round2(shippingUnits * unitShipping);
    }

    const rawExchange = body?.cambio_usd_eur !== undefined
      ? parseFlexibleDecimal(body.cambio_usd_eur)
      : (existingOrder?.cambio_usd_eur ? parseFlexibleDecimal(existingOrder.cambio_usd_eur) : 0);
    const exchangeRate = rawExchange > 0
      ? round4(rawExchange)
      : round4((await getLiveOrSettingsExchangeRate(settings)) || 0.92);

    const spedizione_cliente_eur = body?.spedizione_cliente_eur !== undefined
      ? Math.max(0, round2(parseFlexibleDecimal(body.spedizione_cliente_eur)))
      : (hasCartChanged && shippingEurFromCart > 0
        ? round2(shippingEurFromCart)
        : (existingOrder?.spedizione_cliente_eur !== undefined ? Math.max(0, round2(parseFlexibleDecimal(existingOrder.spedizione_cliente_eur))) : 0));

    const sconto_eur = body?.sconto_eur !== undefined
      ? Math.max(0, round2(parseFlexibleDecimal(body.sconto_eur)))
      : (existingOrder?.sconto_eur !== undefined ? Math.max(0, round2(parseFlexibleDecimal(existingOrder.sconto_eur))) : 0);

    const costo_prodotti_usd = (isManualPricing || (body?.costo_prodotti_usd !== undefined && !hasCartChanged))
      ? Math.max(0, round2(parseFlexibleDecimal(body.costo_prodotti_usd ?? existingOrder?.costo_prodotti_usd)))
      : (hasCartChanged ? calcProdCostUsd : Math.max(0, round2(parseFlexibleDecimal(existingOrder?.costo_prodotti_usd))));

    const costo_spedizione_usd = (isManualPricing || (body?.costo_spedizione_usd !== undefined && !hasCartChanged))
      ? Math.max(0, round2(parseFlexibleDecimal(body.costo_spedizione_usd ?? existingOrder?.costo_spedizione_usd)))
      : (hasCartChanged ? calcShipUsd : Math.max(0, round2(parseFlexibleDecimal(existingOrder?.costo_spedizione_usd))));

    const costo_totale_usd = (isManualPricing && body?.costo_totale_usd !== undefined)
      ? Math.max(0, round2(parseFlexibleDecimal(body.costo_totale_usd)))
      : round2(costo_prodotti_usd + costo_spedizione_usd);

    const costo_totale_eur = (isManualPricing && body?.costo_totale_eur !== undefined)
      ? Math.max(0, round2(parseFlexibleDecimal(body.costo_totale_eur)))
      : round2(convertUsdToEur ? convertUsdToEur(costo_totale_usd, exchangeRate, 'single_orders') : costo_totale_usd * exchangeRate);

    const computedTotalEur = Math.max(0, round2(subtotalEur + spedizione_cliente_eur - sconto_eur));
    const totale_eur = (isManualPricing && body?.totale_eur !== undefined)
      ? Math.max(0, round2(parseFlexibleDecimal(body.totale_eur)))
      : (carrello.length > 0 ? computedTotalEur : Math.max(0, round2(parseFlexibleDecimal(body?.totale_eur ?? existingOrder?.totale_eur))));

    const profitto_eur = (isManualPricing && body?.profitto_eur !== undefined)
      ? round2(parseFlexibleDecimal(body.profitto_eur))
      : round2(totale_eur - costo_totale_eur);

    const summaryStrings = mapCartItemsSummary(carrello);
    const squadra = cleanText(body?.squadra, 1000) || summaryStrings.squadra || cleanText(existingOrder?.squadra, 1000);
    const personalizzazione = body?.personalizzazione !== undefined
      ? cleanText(body.personalizzazione, 1500)
      : (summaryStrings.personalizzazione || cleanText(existingOrder?.personalizzazione, 1500));
    const taglia = body?.taglia !== undefined
      ? cleanText(body.taglia, 500)
      : (summaryStrings.taglia || cleanText(existingOrder?.taglia, 500));
    const foto = body?.foto !== undefined
      ? extractCleanImageUrl(body.foto, carrello)
      : (summaryStrings.foto || cleanText(existingOrder?.foto, 1000));
    const prezzo_fornitore = body?.prezzo_fornitore !== undefined
      ? cleanText(body.prezzo_fornitore, 500)
      : (supplierPriceLabels.length > 0 ? supplierPriceLabels.join(' / ') : cleanText(existingOrder?.prezzo_fornitore, 500));

    return {
      carrello,
      squadra,
      personalizzazione,
      taglia,
      foto,
      fornitore_id,
      prezzo_fornitore,
      costo_prodotti_usd,
      costo_spedizione_usd,
      costo_totale_usd,
      cambio_usd_eur: exchangeRate,
      costo_totale_eur,
      spedizione_cliente_eur,
      sconto_eur,
      totale_eur,
      profitto_eur
    };
  }

  function buildConversionSnapshot(mergedOrd, allLotti, settings, profile = null, overrides = {}) {
    let carrello = [];
    if (Array.isArray(mergedOrd.carrello) && mergedOrd.carrello.length > 0) {
      carrello = JSON.parse(JSON.stringify(mergedOrd.carrello));
    } else if (typeof mergedOrd.carrello === 'string' && mergedOrd.carrello.trim()) {
      try {
        const parsed = JSON.parse(mergedOrd.carrello);
        if (Array.isArray(parsed)) carrello = parsed;
      } catch (e) {}
    }
    if (carrello.length === 0 && typeof ricostruisciCarrelloDaStringhe === 'function') {
      carrello = ricostruisciCarrelloDaStringhe(mergedOrd) || [];
    }

    const fornitore_id = resolveSupplierForLottoId
      ? (resolveSupplierForLottoId(mergedOrd.lotto_id, allLotti, settings) === 2 ? 2 : 1)
      : 1;

    let cartSubtotalEur = 0;
    let cartShippingEur = 0;
    for (const item of carrello) {
      if (!item) continue;
      const lineTotal = round2(parseFlexibleDecimal(item.prezzo) * Math.max(1, parseInt(item.quantita, 10) || 1));
      if (isTechnicalShippingOrServiceLine && isTechnicalShippingOrServiceLine(item.squadra)) {
        cartShippingEur = round2(cartShippingEur + lineTotal);
      } else {
        cartSubtotalEur = round2(cartSubtotalEur + lineTotal);
      }
    }

    const hasShippingOverride = Boolean(mergedOrd.free_shipping_override || Number(mergedOrd.free_shipping_discount || 0) > 0);
    let spedizione_cliente_eur = cartShippingEur;
    if (spedizione_cliente_eur === 0 && !hasShippingOverride && cartSubtotalEur > 0 && cartSubtotalEur < 50) {
      const parsedTotalCheck = Math.max(0, round2(parseFlexibleDecimal(mergedOrd.totale)));
      const discountCheck = Math.max(0, round2(parseFlexibleDecimal(mergedOrd.coupon_discount)));
      if (Math.abs((cartSubtotalEur + 2 - discountCheck) - parsedTotalCheck) < 0.05) {
        spedizione_cliente_eur = 2.00;
      }
    }

    const costo_prodotti_usd = Math.max(0, round2(parseFlexibleDecimal(
      mergedOrd.costo_prodotti_usd ?? mergedOrd['Costo prodotti (USD)']
    )));
    const costo_spedizione_usd = Math.max(0, round2(parseFlexibleDecimal(
      mergedOrd.costo_spedizione_usd ?? mergedOrd['Costo spedizione (USD)'] ?? mergedOrd['osto spedizione (USD)']
    )));
    let costo_totale_usd = Math.max(0, round2(parseFlexibleDecimal(
      mergedOrd.costo_totale_usd ?? mergedOrd['Costo totale (USD)']
    )));
    if (costo_totale_usd === 0 && (costo_prodotti_usd > 0 || costo_spedizione_usd > 0)) {
      costo_totale_usd = round2(costo_prodotti_usd + costo_spedizione_usd);
    }

    let cambio_usd_eur = round4(parseFlexibleDecimal(
      mergedOrd.cambio_usd_eur ?? mergedOrd['Cambio USD/EUR']
    ));
    if (cambio_usd_eur <= 0) {
      const fallbackRate = Number(settings?.cambioValuta?.manual_rate || settings?.cambio_usd_eur || 0.92);
      cambio_usd_eur = fallbackRate > 0 ? round4(fallbackRate) : 0.92;
    }

    let costo_totale_eur = Math.max(0, round2(parseFlexibleDecimal(
      mergedOrd.costo_totale_eur ?? mergedOrd['Costo totale (EUR)']
    )));
    if (costo_totale_eur === 0 && costo_totale_usd > 0) {
      costo_totale_eur = round2(costo_totale_usd * cambio_usd_eur);
    }

    const sconto_eur = Math.max(0, round2(parseFlexibleDecimal(mergedOrd.coupon_discount)));
    const totale_eur = Math.max(0, round2(parseFlexibleDecimal(mergedOrd.totale)));
    const rawProfit = mergedOrd.profitto_eur ?? mergedOrd['Profitto (EUR)'];
    const profitto_eur = (rawProfit !== undefined && rawProfit !== null && String(rawProfit).trim() !== '')
      ? round2(parseFlexibleDecimal(rawProfit))
      : round2(totale_eur - costo_totale_eur);

    const paymentNorm = normalizzaStatoPagamento(overrides?.stato_pagamento !== undefined ? overrides.stato_pagamento : mergedOrd.payment_status) || 'Da pagare';
    const stato_pagamento = ALLOWED_PAYMENT_STATUSES.includes(paymentNorm) ? paymentNorm : 'Da pagare';

    const rawStatus = cleanText(mergedOrd.status, 100).toLowerCase();
    const isCanceled = rawStatus.includes('annullat') || rawStatus === 'canceled' || rawStatus === 'cancelled';
    const defaultStatoOrdine = isCanceled ? 'Annullato' : 'In preparazione';
    const statusCheck = validateSingleOrderStatusInput(overrides?.stato_ordine);
    const stato_ordine = statusCheck.provided && !statusCheck.error ? statusCheck.value : defaultStatoOrdine;

    // Anagrafica: usa overrides se inviati, altrimenti profilo registrato (se presente) o nome unico da orders
    const baseNome = cleanText(profile?.nome, 150) || cleanText(mergedOrd.nome, 150) || 'Cliente';
    const baseCognome = cleanText(profile?.cognome, 150) || '';
    const baseTel = cleanText(mergedOrd.telefono || profile?.telefono, 60);

    const cliente_nome = cleanText(overrides?.cliente_nome !== undefined ? overrides.cliente_nome : baseNome, 150) || 'Cliente';
    const cliente_cognome = cleanText(overrides?.cliente_cognome !== undefined ? overrides.cliente_cognome : baseCognome, 150);
    const cliente_telefono = cleanText(overrides?.cliente_telefono !== undefined ? overrides.cliente_telefono : baseTel, 60);

    const noteParts = [];
    if (overrides?.note_interne) {
      noteParts.push(cleanText(overrides.note_interne, 2000));
    } else if (mergedOrd.note) {
      noteParts.push(cleanText(mergedOrd.note, 2000));
    }
    const originRef = `Convertito da ordine lotto #${mergedOrd.id}${mergedOrd.lotto_id ? ` (Lotto #${mergedOrd.lotto_id})` : ''}`;
    if (!noteParts.some(p => p.includes(`#${mergedOrd.id}`))) {
      noteParts.push(originRef);
    }
    if (mergedOrd.coupon_code) {
      noteParts.push(`Coupon originale: ${cleanText(mergedOrd.coupon_code, 80)}`);
    }
    if (mergedOrd.escludi_profitto) {
      noteParts.push('Nota lotto originale: ordine contrassegnato "Escludi dal calcolo del profitto" sul lotto.');
    }

    const summaryStrings = mapCartItemsSummary(carrello);
    const foto = extractCleanImageUrl(mergedOrd.foto, carrello) || summaryStrings.foto || '';

    return {
      source_order_id: Number(mergedOrd.id),
      lotto_id: mergedOrd.lotto_id || null,
      origine: 'LOTTO_CONVERTITO',
      cliente_nome,
      cliente_cognome,
      cliente_telefono,
      indirizzo: cleanText(overrides?.indirizzo, 250),
      cap: cleanText(overrides?.cap, 20),
      citta: cleanText(overrides?.citta, 120),
      provincia: cleanText(overrides?.provincia, 40).toUpperCase(),
      instagram: cleanText(overrides?.instagram, 120),
      carrello,
      squadra: cleanText(mergedOrd.squadra, 1000) || summaryStrings.squadra,
      personalizzazione: cleanText(mergedOrd.personalizzazione, 1500) || summaryStrings.personalizzazione,
      taglia: cleanText(mergedOrd.taglia, 500) || summaryStrings.taglia,
      foto,
      fornitore_id,
      prezzo_fornitore: cleanText(mergedOrd.prezzo_fornitore || mergedOrd['Prezzo fornitore'], 500),
      costo_prodotti_usd,
      costo_spedizione_usd,
      costo_totale_usd,
      cambio_usd_eur,
      costo_totale_eur,
      spedizione_cliente_eur,
      sconto_eur,
      totale_eur,
      profitto_eur,
      stato_ordine,
      stato_pagamento,
      // Regola inviolabile: non copiare il tracking collettivo del lotto nell'ordine singolo
      tracking_code: '',
      tracking_carrier: '',
      note_interne: noteParts.join(' | ').slice(0, 4000),
      data_ordine: parseOrderIsoTimestamp(mergedOrd),
      missing_fields: ['cliente_cognome', 'indirizzo', 'cap', 'citta', 'provincia', 'instagram'].filter(f => {
        if (f === 'cliente_cognome') return !cliente_cognome;
        if (f === 'indirizzo') return !cleanText(overrides?.indirizzo, 250);
        if (f === 'cap') return !cleanText(overrides?.cap, 20);
        if (f === 'citta') return !cleanText(overrides?.citta, 120);
        if (f === 'provincia') return !cleanText(overrides?.provincia, 40);
        if (f === 'instagram') return !cleanText(overrides?.instagram, 120);
        return false;
      }),
      source_flags: {
        lotto_id: mergedOrd.lotto_id || null,
        is_archived: Boolean(mergedOrd.is_archived),
        escludi_profitto: Boolean(mergedOrd.escludi_profitto),
        has_lot_tracking_ignored: Boolean(mergedOrd.tracking_code || mergedOrd.tracking_carrier)
      }
    };
  }

  /**
   * Arricchimento read-only per mostrare badge SING-xxxxx nelle liste ordini a lotti
   * senza mai bloccare o alterare le API lotti se la service key o la migrazione mancano.
   */
  async function attachSingleOrderLinks(ordersList = []) {
    if (!Array.isArray(ordersList) || ordersList.length === 0) return ordersList;
    try {
      const supabaseAdmin = typeof getServiceRoleOnlySupabaseClient === 'function'
        ? getServiceRoleOnlySupabaseClient()
        : null;
      if (!supabaseAdmin) return ordersList;

      const { data, error } = await fetchAllRowsPaginated(() =>
        supabaseAdmin
          .from('single_orders')
          .select('id, order_number, source_order_id, created_at')
          .not('source_order_id', 'is', null)
          .order('id', { ascending: true })
      );

      if (error || !Array.isArray(data) || data.length === 0) return ordersList;

      const bySourceId = new Map();
      for (const so of data) {
        if (so && so.source_order_id !== null && so.source_order_id !== undefined) {
          bySourceId.set(Number(so.source_order_id), so);
        }
      }

      return ordersList.map(ord => {
        if (!ord || ord.id === undefined || ord.id === null) return ord;
        const linked = bySourceId.get(Number(ord.id));
        if (!linked) return ord;
        return {
          ...ord,
          is_converted_to_single: true,
          single_order_id: linked.id,
          single_order_number: linked.order_number || null
        };
      });
    } catch (err) {
      return ordersList;
    }
  }

  // ===========================================================================
  // 1. ENDPOINT CLIENTI (public.clients)
  // ===========================================================================
  app.get('/api/admin/clients', adminAuthMiddleware, async (req, res) => {
    const supabaseAdmin = requireServiceRoleClient(res);
    if (!supabaseAdmin) return;

    try {
      const q = cleanText(req.query?.q, 120).toLowerCase();
      const { data: clients, error } = await supabaseAdmin
        .from('clients')
        .select('*')
        .order('created_at', { ascending: false });

      if (error) {
        return res.status(500).json({ success: false, error: `Errore caricamento clienti: ${error.message}` });
      }

      const { data: ordersData, error: ordersErr } = await fetchAllRowsPaginated(() =>
        supabaseAdmin
          .from('single_orders')
          .select('id, client_id, order_number, totale_eur, stato_ordine, stato_pagamento, data_ordine, created_at')
          .order('id', { ascending: true })
      );

      const statsByClientId = new Map();
      if (!ordersErr && Array.isArray(ordersData)) {
        for (const o of ordersData) {
          if (!o || !o.client_id) continue;
          const cid = Number(o.client_id);
          const curr = statsByClientId.get(cid) || { orders_count: 0, total_spent_eur: 0, last_order_at: null };
          curr.orders_count += 1;
          if (String(o.stato_ordine || '').toLowerCase() !== 'annullato') {
            curr.total_spent_eur = round2(curr.total_spent_eur + Number(o.totale_eur || 0));
          }
          const dt = o.data_ordine || o.created_at || null;
          if (dt && (!curr.last_order_at || new Date(dt) > new Date(curr.last_order_at))) {
            curr.last_order_at = dt;
          }
          statsByClientId.set(cid, curr);
        }
      }

      let enriched = (clients || []).map(c => {
        const st = statsByClientId.get(Number(c.id)) || { orders_count: 0, total_spent_eur: 0, last_order_at: null };
        return { ...c, ...st };
      });

      if (q) {
        enriched = enriched.filter(c => {
          const hay = `${c.nome || ''} ${c.cognome || ''} ${c.telefono || ''} ${c.instagram || ''} ${c.citta || ''}`.toLowerCase();
          return hay.includes(q);
        });
      }

      return res.json({ success: true, clients: enriched });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/admin/clients/:id', adminAuthMiddleware, async (req, res) => {
    const supabaseAdmin = requireServiceRoleClient(res);
    if (!supabaseAdmin) return;

    try {
      const clientId = Number(req.params.id);
      if (!Number.isInteger(clientId) || clientId <= 0) {
        return res.status(400).json({ success: false, error: 'ID cliente non valido.' });
      }

      const { data: client, error } = await supabaseAdmin
        .from('clients')
        .select('*')
        .eq('id', clientId)
        .maybeSingle();

      if (error) {
        return res.status(500).json({ success: false, error: error.message });
      }
      if (!client) {
        return res.status(404).json({ success: false, error: 'Cliente non trovato.' });
      }

      const { data: history, error: histErr } = await supabaseAdmin
        .from('single_orders')
        .select('*')
        .eq('client_id', clientId)
        .order('data_ordine', { ascending: false });

      if (histErr) {
        return res.status(500).json({ success: false, error: histErr.message });
      }

      const orders = Array.isArray(history) ? history : [];
      const total_spent_eur = orders.reduce((acc, o) => (
        String(o.stato_ordine || '').toLowerCase() === 'annullato' ? acc : round2(acc + Number(o.totale_eur || 0))
      ), 0);

      return res.json({
        success: true,
        client: {
          ...client,
          orders_count: orders.length,
          total_spent_eur
        },
        orders
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post('/api/admin/clients', adminAuthMiddleware, async (req, res) => {
    const supabaseAdmin = requireServiceRoleClient(res);
    if (!supabaseAdmin) return;

    try {
      const { payload, error: valErr } = normalizeClientPayload(req.body, false);
      if (valErr) {
        return res.status(400).json({ success: false, error: valErr });
      }

      const { data, error } = await supabaseAdmin
        .from('clients')
        .insert(payload)
        .select()
        .single();

      if (error) {
        return res.status(500).json({ success: false, error: `Errore creazione cliente: ${error.message}` });
      }

      return res.status(201).json({ success: true, client: { ...data, orders_count: 0, total_spent_eur: 0 } });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.put('/api/admin/clients/:id', adminAuthMiddleware, async (req, res) => {
    const supabaseAdmin = requireServiceRoleClient(res);
    if (!supabaseAdmin) return;

    try {
      const clientId = Number(req.params.id);
      if (!Number.isInteger(clientId) || clientId <= 0) {
        return res.status(400).json({ success: false, error: 'ID cliente non valido.' });
      }

      const { payload, error: valErr } = normalizeClientPayload(req.body, true);
      if (valErr) {
        return res.status(400).json({ success: false, error: valErr });
      }

      const { data, error } = await supabaseAdmin
        .from('clients')
        .update(payload)
        .eq('id', clientId)
        .select()
        .maybeSingle();

      if (error) {
        return res.status(500).json({ success: false, error: `Errore aggiornamento cliente: ${error.message}` });
      }
      if (!data) {
        return res.status(404).json({ success: false, error: 'Cliente non trovato.' });
      }

      return res.json({ success: true, client: data });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.delete('/api/admin/clients/:id', adminAuthMiddleware, async (req, res) => {
    const supabaseAdmin = requireServiceRoleClient(res);
    if (!supabaseAdmin) return;

    try {
      const clientId = Number(req.params.id);
      if (!Number.isInteger(clientId) || clientId <= 0) {
        return res.status(400).json({ success: false, error: 'ID cliente non valido.' });
      }

      const { data, error } = await supabaseAdmin
        .from('clients')
        .delete()
        .eq('id', clientId)
        .select('id, nome, cognome')
        .maybeSingle();

      if (error) {
        return res.status(500).json({ success: false, error: `Errore eliminazione cliente: ${error.message}` });
      }
      if (!data) {
        return res.status(404).json({ success: false, error: 'Cliente non trovato.' });
      }

      return res.json({ success: true, deleted: data });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // ===========================================================================
  // 2. ENDPOINT RIEPILOGO ECONOMICO CONSOLIDATO (ANTI-DOPPIO CONTEGGIO)
  // ===========================================================================
  app.get('/api/admin/single-orders/summary', adminAuthMiddleware, async (req, res) => {
    const supabaseAdmin = requireServiceRoleClient(res);
    if (!supabaseAdmin) return;

    try {
      const { data: singleOrdersRaw, error: soErr } = await supabaseAdmin
        .from('single_orders')
        .select('*');

      if (soErr) {
        return res.status(500).json({ success: false, error: `Errore lettura single_orders: ${soErr.message}` });
      }

      const singleOrders = Array.isArray(singleOrdersRaw) ? singleOrdersRaw : [];
      const activeSingleOrders = singleOrders.filter(so => String(so.stato_ordine || '').trim().toLowerCase() !== 'annullato');

      const convertedSingles = [];
      const manualSingles = [];
      for (const so of activeSingleOrders) {
        const origin = normalizeSingleOrderOrigin(so);
        if (origin === 'LOTTO_CONVERTITO' || (so.source_order_id !== null && so.source_order_id !== undefined)) {
          convertedSingles.push({ ...so, origine: 'LOTTO_CONVERTITO' });
        } else {
          manualSingles.push({ ...so, origine: origin });
        }
      }

      const sumMetrics = (rows) => rows.reduce((acc, r) => {
        acc.count += 1;
        acc.ricavi_eur = round2(acc.ricavi_eur + Number(r.totale_eur || 0));
        acc.costi_eur = round2(acc.costi_eur + Number(r.costo_totale_eur || 0));
        acc.costi_usd = round2(acc.costi_usd + Number(r.costo_totale_usd || 0));
        acc.spedizione_cliente_eur = round2(acc.spedizione_cliente_eur + Number(r.spedizione_cliente_eur || 0));
        acc.sconto_eur = round2(acc.sconto_eur + Number(r.sconto_eur || 0));
        acc.profitto_eur = round2(acc.profitto_eur + Number(r.profitto_eur || 0));
        if (String(r.stato_pagamento || '') === 'Pagato') {
          acc.incassato_pagato_eur = round2(acc.incassato_pagato_eur + Number(r.totale_eur || 0));
        } else if (String(r.stato_pagamento || '') === 'Da pagare') {
          acc.da_incassare_eur = round2(acc.da_incassare_eur + Number(r.totale_eur || 0));
        }
        return acc;
      }, {
        count: 0,
        ricavi_eur: 0,
        costi_eur: 0,
        costi_usd: 0,
        spedizione_cliente_eur: 0,
        sconto_eur: 0,
        profitto_eur: 0,
        incassato_pagato_eur: 0,
        da_incassare_eur: 0
      });

      const convertedMetrics = sumMetrics(convertedSingles);
      const manualMetrics = sumMetrics(manualSingles);
      const totalSinglesMetrics = sumMetrics(activeSingleOrders);

      // Lettura sola-lettura degli ordini a lotti per calcolare quota lotti e rilevare overlap convertiti
      const mergedLotOrders = typeof getDbOrdersMerged === 'function' ? await getDbOrdersMerged() : [];
      const convertedSourceIds = new Set(
        singleOrders
          .map(so => so.source_order_id)
          .filter(id => id !== null && id !== undefined)
          .map(id => Number(id))
      );

      const lotAllActive = [];
      const lotConvertedOriginals = [];
      const lotNotConvertedOriginals = [];

      for (const ord of mergedLotOrders) {
        if (!ord) continue;
        const st = String(ord.status || '').trim().toLowerCase();
        if (st.includes('annullat') || st === 'canceled' || st === 'cancelled') continue;
        lotAllActive.push(ord);
        if (convertedSourceIds.has(Number(ord.id))) {
          lotConvertedOriginals.push(ord);
        } else {
          lotNotConvertedOriginals.push(ord);
        }
      }

      const sumLotOrders = (rows) => rows.reduce((acc, o) => {
        acc.count += 1;
        const rev = round2(parseFlexibleDecimal(o.totale));
        const costEur = round2(parseFlexibleDecimal(o.costo_totale_eur ?? o['Costo totale (EUR)']));
        const prof = o.escludi_profitto ? 0 : round2(parseFlexibleDecimal(o.profitto_eur ?? o['Profitto (EUR)']));
        acc.ricavi_eur = round2(acc.ricavi_eur + rev);
        acc.costi_eur = round2(acc.costi_eur + costEur);
        acc.profitto_eur = round2(acc.profitto_eur + prof);
        return acc;
      }, { count: 0, ricavi_eur: 0, costi_eur: 0, profitto_eur: 0 });

      const lotOriginalsAllMetrics = sumLotOrders(lotAllActive);
      const lotOriginalsNotConvertedMetrics = sumLotOrders(lotNotConvertedOriginals);
      const lotOriginalsConvertedMetrics = sumLotOrders(lotConvertedOriginals);

      // Consolidamento reale anti-doppio conteggio:
      // Tutti gli ordini dei lotti (inclusi quelli convertiti che restano nei lotti) + SOLO gli ordini singoli manuali/extra-lotto.
      // Gli ordini singoli convertiti sono mostrati separatamente e NON vengono sommati una seconda volta ai lotti.
      const consolidatedNet = {
        count: lotOriginalsAllMetrics.count + manualMetrics.count,
        ricavi_eur: round2(lotOriginalsAllMetrics.ricavi_eur + manualMetrics.ricavi_eur),
        costi_eur: round2(lotOriginalsAllMetrics.costi_eur + manualMetrics.costi_eur),
        profitto_eur: round2(lotOriginalsAllMetrics.profitto_eur + manualMetrics.profitto_eur),
        double_counting_avoided_count: convertedMetrics.count,
        double_counting_avoided_ricavi_eur: convertedMetrics.ricavi_eur,
        double_counting_avoided_profitto_eur: convertedMetrics.profitto_eur
      };

      return res.json({
        success: true,
        summary: {
          lot_orders_all: lotOriginalsAllMetrics,
          lot_orders_non_converted: lotOriginalsNotConvertedMetrics,
          lot_orders_converted_originals: lotOriginalsConvertedMetrics,
          single_orders_converted: convertedMetrics,
          single_orders_manual: manualMetrics,
          single_orders_total: totalSinglesMetrics,
          consolidated_no_double_counting: consolidatedNet,
          canceled_single_orders_count: singleOrders.length - activeSingleOrders.length
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // ===========================================================================
  // 2B. ENDPOINT STATISTICHE ESCLUSIVE ORDINI SINGOLI (SOLO public.single_orders)
  // ===========================================================================
  function computeSingleOrdersStats(rows = []) {
    const list = Array.isArray(rows) ? rows : [];

    const emptyOriginBucket = () => ({
      total_count: 0,
      active_count: 0,
      canceled_count: 0,
      refunded_count: 0,
      fatturato_eur: 0,
      costi_eur: 0,
      profitto_eur: 0
    });

    const stats = {
      total_count: list.length,
      active_count: 0,
      canceled_count: 0,
      refunded_count: 0,
      fatturato_eur: 0,
      costi_eur: 0,
      profitto_eur: 0,
      margin_pct: 0,
      in_preparazione_count: 0,
      spediti_completati_count: 0,
      by_order_status: {
        'In attesa di conferma': 0,
        'In preparazione': 0,
        'Ordinato al fornitore': 0,
        'Spedito': 0,
        'Consegnato': 0,
        'Annullato': 0,
        other: {}
      },
      by_payment_status: {
        pagati: { count: 0, totale_eur: 0 },
        in_attesa_pagamento: { count: 0, totale_eur: 0 },
        rimborsi: { count: 0, totale_eur: 0 },
        canceled_paid_count: 0
      },
      by_origin: {
        LOTTO_CONVERTITO: emptyOriginBucket(),
        MANUALE: emptyOriginBucket(),
        SITO: emptyOriginBucket()
      },
      excluded_canceled: { count: 0, totale_eur: 0 },
      excluded_refunded: { count: 0, totale_eur: 0 }
    };

    for (const row of list) {
      if (!row || typeof row !== 'object') continue;

      const rawStatus = cleanText(row.stato_ordine, 80) || 'In preparazione';
      const statusLower = rawStatus.toLowerCase();
      const isCanceled =
        statusLower === 'annullato' ||
        statusLower.includes('annullat') ||
        statusLower === 'canceled' ||
        statusLower === 'cancelled';

      if (isCanceled) {
        stats.by_order_status['Annullato'] += 1;
      } else if (Object.prototype.hasOwnProperty.call(stats.by_order_status, rawStatus) && rawStatus !== 'other') {
        stats.by_order_status[rawStatus] += 1;
      } else {
        stats.by_order_status.other[rawStatus] = (stats.by_order_status.other[rawStatus] || 0) + 1;
      }

      if (statusLower === 'in preparazione') {
        stats.in_preparazione_count += 1;
      } else if (statusLower === 'spedito' || statusLower === 'consegnato') {
        stats.spediti_completati_count += 1;
      }

      const rawPayNorm = normalizzaStatoPagamento
        ? (normalizzaStatoPagamento(row.stato_pagamento) || cleanText(row.stato_pagamento, 80) || 'Da pagare')
        : (cleanText(row.stato_pagamento, 80) || 'Da pagare');
      const isRefunded = rawPayNorm === 'Rimborso';

      const totaleEur = round2(parseFlexibleDecimal(row.totale_eur));
      // Somma esclusivamente costo_totale_eur già comprensivo dei componenti USD/spedizione
      const costoEur = (row.costo_totale_eur !== null && row.costo_totale_eur !== undefined && String(row.costo_totale_eur).trim() !== '')
        ? round2(parseFlexibleDecimal(row.costo_totale_eur))
        : 0;
      const profittoEur = round2(parseFlexibleDecimal(row.profitto_eur));

      const originKey = normalizeSingleOrderOrigin(row);
      const originBucket = stats.by_origin[originKey] || stats.by_origin.MANUALE;
      originBucket.total_count += 1;

      if (isCanceled) {
        stats.canceled_count += 1;
        stats.excluded_canceled.count += 1;
        stats.excluded_canceled.totale_eur = round2(stats.excluded_canceled.totale_eur + totaleEur);
        originBucket.canceled_count += 1;
        if (isRefunded) {
          stats.refunded_count += 1;
          originBucket.refunded_count += 1;
          stats.by_payment_status.rimborsi.count += 1;
          stats.by_payment_status.rimborsi.totale_eur = round2(stats.by_payment_status.rimborsi.totale_eur + totaleEur);
        } else if (rawPayNorm === 'Pagato') {
          stats.by_payment_status.canceled_paid_count += 1;
        }
        continue;
      }

      if (isRefunded) {
        stats.refunded_count += 1;
        stats.excluded_refunded.count += 1;
        stats.excluded_refunded.totale_eur = round2(stats.excluded_refunded.totale_eur + totaleEur);
        originBucket.refunded_count += 1;
        stats.by_payment_status.rimborsi.count += 1;
        stats.by_payment_status.rimborsi.totale_eur = round2(stats.by_payment_status.rimborsi.totale_eur + totaleEur);
        continue;
      }

      // Ordini attivi validi (inclusi sia MANUALE sia LOTTO_CONVERTITO sia SITO)
      stats.active_count += 1;
      stats.fatturato_eur = round2(stats.fatturato_eur + totaleEur);
      stats.costi_eur = round2(stats.costi_eur + costoEur);
      stats.profitto_eur = round2(stats.profitto_eur + profittoEur);

      originBucket.active_count += 1;
      originBucket.fatturato_eur = round2(originBucket.fatturato_eur + totaleEur);
      originBucket.costi_eur = round2(originBucket.costi_eur + costoEur);
      originBucket.profitto_eur = round2(originBucket.profitto_eur + profittoEur);

      if (rawPayNorm === 'Pagato') {
        stats.by_payment_status.pagati.count += 1;
        stats.by_payment_status.pagati.totale_eur = round2(stats.by_payment_status.pagati.totale_eur + totaleEur);
      } else {
        stats.by_payment_status.in_attesa_pagamento.count += 1;
        stats.by_payment_status.in_attesa_pagamento.totale_eur = round2(stats.by_payment_status.in_attesa_pagamento.totale_eur + totaleEur);
      }
    }

    stats.margin_pct = stats.fatturato_eur > 0
      ? round2((stats.profitto_eur / stats.fatturato_eur) * 100)
      : 0;

    return stats;
  }

  app.get('/api/admin/single-orders/stats', adminAuthMiddleware, async (req, res) => {
    const supabaseAdmin = requireServiceRoleClient(res);
    if (!supabaseAdmin) return;

    try {
      const { data: rowsRaw, error } = await fetchAllRowsPaginated(() =>
        supabaseAdmin
          .from('single_orders')
          .select('*')
          .order('id', { ascending: true })
      );

      if (error) {
        return res.status(500).json({ success: false, error: `Errore lettura statistiche ordini singoli: ${error.message}` });
      }

      const stats = computeSingleOrdersStats(rowsRaw || []);
      return res.json({ success: true, stats });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // ===========================================================================
  // 3. ENDPOINT ORDINI SINGOLI (public.single_orders)
  // ===========================================================================
  app.get('/api/admin/single-orders', adminAuthMiddleware, async (req, res) => {
    const supabaseAdmin = requireServiceRoleClient(res);
    if (!supabaseAdmin) return;

    try {
      const q = cleanText(req.query?.q, 150).toLowerCase();
      const filterStatus = cleanText(req.query?.stato_ordine, 80);
      const filterPayment = cleanText(req.query?.stato_pagamento, 80);
      const filterSupplier = cleanText(req.query?.fornitore_id, 10);
      const filterOrigin = cleanText(req.query?.origine, 40).toUpperCase();

      const { data: rows, error } = await supabaseAdmin
        .from('single_orders')
        .select('*')
        .order('data_ordine', { ascending: false });

      if (error) {
        return res.status(500).json({ success: false, error: `Errore caricamento ordini singoli: ${error.message}` });
      }

      const clientIds = [...new Set((rows || []).map(r => r.client_id).filter(Boolean).map(Number))];
      const clientsMap = new Map();
      if (clientIds.length > 0) {
        const { data: clientsData } = await supabaseAdmin
          .from('clients')
          .select('id, nome, cognome, telefono, instagram')
          .in('id', clientIds);
        if (Array.isArray(clientsData)) {
          for (const c of clientsData) clientsMap.set(Number(c.id), c);
        }
      }

      let result = (rows || []).map(r => ({
        ...r,
        origine: normalizeSingleOrderOrigin(r),
        client: r.client_id ? (clientsMap.get(Number(r.client_id)) || null) : null
      }));

      if (filterStatus && filterStatus !== 'all') {
        result = result.filter(r => String(r.stato_ordine || '') === filterStatus);
      }
      if (filterPayment && filterPayment !== 'all') {
        result = result.filter(r => String(r.stato_pagamento || '') === filterPayment);
      }
      if (filterSupplier && filterSupplier !== 'all') {
        result = result.filter(r => Number(r.fornitore_id) === Number(filterSupplier));
      }
      if (filterOrigin && filterOrigin !== 'ALL') {
        result = result.filter(r => r.origine === filterOrigin);
      }
      if (q) {
        result = result.filter(r => {
          const hay = [
            r.order_number,
            r.cliente_nome,
            r.cliente_cognome,
            r.cliente_telefono,
            r.instagram,
            r.squadra,
            r.tracking_code,
            r.source_order_id ? `ORD-${r.source_order_id} #${r.source_order_id}` : ''
          ].filter(Boolean).join(' ').toLowerCase();
          return hay.includes(q);
        });
      }

      return res.json({ success: true, orders: result });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/admin/single-orders/:id', adminAuthMiddleware, async (req, res) => {
    const supabaseAdmin = requireServiceRoleClient(res);
    if (!supabaseAdmin) return;

    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ success: false, error: 'ID ordine singolo non valido.' });
      }

      const { data: order, error } = await supabaseAdmin
        .from('single_orders')
        .select('*')
        .eq('id', id)
        .maybeSingle();

      if (error) {
        return res.status(500).json({ success: false, error: error.message });
      }
      if (!order) {
        return res.status(404).json({ success: false, error: 'Ordine singolo non trovato.' });
      }

      let client = null;
      if (order.client_id) {
        const { data: cli } = await supabaseAdmin
          .from('clients')
          .select('*')
          .eq('id', order.client_id)
          .maybeSingle();
        client = cli || null;
      }

      let sourceOrder = null;
      if (order.source_order_id) {
        const { data: src } = await supabaseAdmin
          .from('orders')
          .select('id, data, nome, telefono, totale, lotto_id, is_archived, created_at')
          .eq('id', order.source_order_id)
          .maybeSingle();
        sourceOrder = src || null;
      }

      return res.json({
        success: true,
        order: {
          ...order,
          origine: normalizeSingleOrderOrigin(order)
        },
        client,
        source_order: sourceOrder
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post('/api/admin/single-orders', adminAuthMiddleware, async (req, res) => {
    const supabaseAdmin = requireServiceRoleClient(res);
    if (!supabaseAdmin) return;

    try {
      const body = req.body || {};
      let client_id = body.client_id ? Number(body.client_id) : null;
      let cliente_nome = cleanText(body.cliente_nome, 150);
      let cliente_cognome = cleanText(body.cliente_cognome, 150);
      let cliente_telefono = cleanText(body.cliente_telefono, 60);
      let indirizzo = cleanText(body.indirizzo, 250);
      let cap = cleanText(body.cap, 20);
      let citta = cleanText(body.citta, 120);
      let provincia = cleanText(body.provincia, 40).toUpperCase();
      let instagram = cleanText(body.instagram, 120);

      if (body.create_client === true) {
        if (!cliente_nome) {
          return res.status(400).json({ success: false, error: 'Per creare il cliente è necessario inserire il Nome.' });
        }
        const { data: newClient, error: cliErr } = await supabaseAdmin
          .from('clients')
          .insert({
            nome: cliente_nome,
            cognome: cliente_cognome,
            telefono: cliente_telefono,
            indirizzo,
            cap,
            citta,
            provincia,
            instagram,
            note: cleanText(body.client_note, 2000)
          })
          .select()
          .single();
        if (cliErr) {
          return res.status(500).json({ success: false, error: `Errore creazione cliente: ${cliErr.message}` });
        }
        client_id = newClient.id;
      } else if (client_id) {
        const { data: existingClient, error: cliErr } = await supabaseAdmin
          .from('clients')
          .select('*')
          .eq('id', client_id)
          .maybeSingle();
        if (cliErr || !existingClient) {
          return res.status(400).json({ success: false, error: 'Cliente selezionato non trovato.' });
        }
        if (!cliente_nome) cliente_nome = cleanText(existingClient.nome, 150);
        if (!cliente_cognome) cliente_cognome = cleanText(existingClient.cognome, 150);
        if (!cliente_telefono) cliente_telefono = cleanText(existingClient.telefono, 60);
        if (!indirizzo) indirizzo = cleanText(existingClient.indirizzo, 250);
        if (!cap) cap = cleanText(existingClient.cap, 20);
        if (!citta) citta = cleanText(existingClient.citta, 120);
        if (!provincia) provincia = cleanText(existingClient.provincia, 40).toUpperCase();
        if (!instagram) instagram = cleanText(existingClient.instagram, 120);
      }

      if (!cliente_nome) {
        return res.status(400).json({ success: false, error: 'Inserisci almeno il Nome del cliente o seleziona un cliente dalla rubrica.' });
      }

      const financials = await computeManualSingleOrderFinancials(body, null);
      if (financials.carrello.length === 0 && !financials.squadra && financials.totale_eur <= 0) {
        return res.status(400).json({ success: false, error: 'Aggiungi almeno un articolo o specifica i dettagli dell’ordine.' });
      }

      const payNorm = normalizzaStatoPagamento(body.stato_pagamento) || 'Da pagare';
      const stato_pagamento = ALLOWED_PAYMENT_STATUSES.includes(payNorm) ? payNorm : 'Da pagare';
      const statusCheck = validateSingleOrderStatusInput(body.stato_ordine);
      if (statusCheck.error) {
        return res.status(400).json({ success: false, code: 'INVALID_ORDER_STATUS', error: statusCheck.error });
      }
      const stato_ordine = statusCheck.provided ? statusCheck.value : 'In preparazione';
      const data_ordine = body.data_ordine ? new Date(body.data_ordine).toISOString() : new Date().toISOString();

      // IMPORTANTISSIMO: non inviamo order_number nell'INSERT per lasciare che il trigger DB generi SING-xxxxx
      const insertPayload = {
        client_id,
        source_order_id: null,
        origine: 'MANUALE',
        cliente_nome,
        cliente_cognome,
        cliente_telefono,
        indirizzo,
        cap,
        citta,
        provincia,
        instagram,
        carrello: financials.carrello,
        squadra: financials.squadra,
        personalizzazione: financials.personalizzazione,
        taglia: financials.taglia,
        foto: financials.foto,
        fornitore_id: financials.fornitore_id,
        prezzo_fornitore: financials.prezzo_fornitore,
        costo_prodotti_usd: financials.costo_prodotti_usd,
        costo_spedizione_usd: financials.costo_spedizione_usd,
        costo_totale_usd: financials.costo_totale_usd,
        cambio_usd_eur: financials.cambio_usd_eur,
        costo_totale_eur: financials.costo_totale_eur,
        spedizione_cliente_eur: financials.spedizione_cliente_eur,
        sconto_eur: financials.sconto_eur,
        totale_eur: financials.totale_eur,
        profitto_eur: financials.profitto_eur,
        stato_ordine,
        stato_pagamento,
        tracking_code: cleanText(body.tracking_code, 150),
        tracking_carrier: cleanText(body.tracking_carrier, 120),
        note_interne: cleanText(body.note_interne, 4000),
        data_ordine
      };

      let { data: inserted, error: insErr } = await supabaseAdmin
        .from('single_orders')
        .insert(insertPayload)
        .select()
        .single();

      // Se le colonne opzionali source_order_id/origine non sono ancora state aggiunte al DB live, ritenta solo i campi base per ordini manuali
      if (insErr && isMissingConversionColumnsError(insErr)) {
        const { source_order_id: _s, origine: _o, ...basePayload } = insertPayload;
        const retry = await supabaseAdmin
          .from('single_orders')
          .insert(basePayload)
          .select()
          .single();
        inserted = retry.data;
        insErr = retry.error;
      }

      if (insErr) {
        return res.status(500).json({ success: false, error: `Errore salvataggio ordine singolo: ${insErr.message}` });
      }

      // Se il trigger DB SING fosse AFTER INSERT e RETURNING * non avesse ancora order_number, rileggi dal DB tramite ID senza inventare valori
      if (inserted && !inserted.order_number && inserted.id) {
        const { data: refreshed } = await supabaseAdmin
          .from('single_orders')
          .select('*')
          .eq('id', inserted.id)
          .maybeSingle();
        if (refreshed) {
          inserted = refreshed;
        }
      }

      return res.status(201).json({
        success: true,
        order: {
          ...inserted,
          origine: normalizeSingleOrderOrigin(inserted)
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post('/api/admin/single-orders/calculate-pricing', adminAuthMiddleware, async (req, res) => {
    const supabaseAdmin = requireServiceRoleClient(res);
    if (!supabaseAdmin) return;

    try {
      const financials = await computeManualSingleOrderFinancials(req.body || {}, null);
      return res.json({ success: true, financials });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.put('/api/admin/single-orders/:id', adminAuthMiddleware, async (req, res) => {
    const supabaseAdmin = requireServiceRoleClient(res);
    if (!supabaseAdmin) return;

    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ success: false, error: 'ID ordine singolo non valido.' });
      }

      const { data: existing, error: fetchErr } = await supabaseAdmin
        .from('single_orders')
        .select('*')
        .eq('id', id)
        .maybeSingle();

      if (fetchErr) {
        return res.status(500).json({ success: false, error: fetchErr.message });
      }
      if (!existing) {
        return res.status(404).json({ success: false, error: 'Ordine singolo non trovato.' });
      }

      const body = req.body || {};
      const statusCheck = validateSingleOrderStatusInput(body.stato_ordine);
      if (statusCheck.error) {
        return res.status(400).json({ success: false, code: 'INVALID_ORDER_STATUS', error: statusCheck.error });
      }

      const financials = await computeManualSingleOrderFinancials(body, existing);

      const updatePayload = {
        client_id: body.client_id !== undefined ? (body.client_id ? Number(body.client_id) : null) : existing.client_id,
        cliente_nome: body.cliente_nome !== undefined ? cleanText(body.cliente_nome, 150) : existing.cliente_nome,
        cliente_cognome: body.cliente_cognome !== undefined ? cleanText(body.cliente_cognome, 150) : existing.cliente_cognome,
        cliente_telefono: body.cliente_telefono !== undefined ? cleanText(body.cliente_telefono, 60) : existing.cliente_telefono,
        indirizzo: body.indirizzo !== undefined ? cleanText(body.indirizzo, 250) : existing.indirizzo,
        cap: body.cap !== undefined ? cleanText(body.cap, 20) : existing.cap,
        citta: body.citta !== undefined ? cleanText(body.citta, 120) : existing.citta,
        provincia: body.provincia !== undefined ? cleanText(body.provincia, 40).toUpperCase() : existing.provincia,
        instagram: body.instagram !== undefined ? cleanText(body.instagram, 120) : existing.instagram,
        carrello: financials.carrello,
        squadra: financials.squadra,
        personalizzazione: financials.personalizzazione,
        taglia: financials.taglia,
        foto: financials.foto,
        fornitore_id: financials.fornitore_id,
        prezzo_fornitore: financials.prezzo_fornitore,
        costo_prodotti_usd: financials.costo_prodotti_usd,
        costo_spedizione_usd: financials.costo_spedizione_usd,
        costo_totale_usd: financials.costo_totale_usd,
        cambio_usd_eur: financials.cambio_usd_eur,
        costo_totale_eur: financials.costo_totale_eur,
        spedizione_cliente_eur: financials.spedizione_cliente_eur,
        sconto_eur: financials.sconto_eur,
        totale_eur: financials.totale_eur,
        profitto_eur: financials.profitto_eur,
        stato_ordine: statusCheck.provided ? statusCheck.value : existing.stato_ordine,
        tracking_code: body.tracking_code !== undefined ? cleanText(body.tracking_code, 150) : existing.tracking_code,
        tracking_carrier: body.tracking_carrier !== undefined ? cleanText(body.tracking_carrier, 120) : existing.tracking_carrier,
        note_interne: body.note_interne !== undefined ? cleanText(body.note_interne, 4000) : existing.note_interne
      };

      if (body.stato_pagamento !== undefined) {
        const payNorm = normalizzaStatoPagamento(body.stato_pagamento) || 'Da pagare';
        updatePayload.stato_pagamento = ALLOWED_PAYMENT_STATUSES.includes(payNorm) ? payNorm : existing.stato_pagamento;
      }
      if (body.data_ordine) {
        const parsedDt = new Date(body.data_ordine);
        if (!Number.isNaN(parsedDt.getTime())) {
          updatePayload.data_ordine = parsedDt.toISOString();
        }
      }

      const { data: updated, error: updErr } = await supabaseAdmin
        .from('single_orders')
        .update(updatePayload)
        .eq('id', id)
        .select()
        .single();

      if (updErr) {
        return res.status(500).json({ success: false, error: `Errore aggiornamento ordine singolo: ${updErr.message}` });
      }

      return res.json({
        success: true,
        order: {
          ...updated,
          origine: normalizeSingleOrderOrigin(updated)
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.patch('/api/admin/single-orders/:id/status', adminAuthMiddleware, async (req, res) => {
    const supabaseAdmin = requireServiceRoleClient(res);
    if (!supabaseAdmin) return;

    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ success: false, error: 'ID ordine singolo non valido.' });
      }

      const body = req.body || {};
      const patch = {};
      if (body.stato_ordine !== undefined) {
        const statusCheck = validateSingleOrderStatusInput(body.stato_ordine);
        if (statusCheck.error) {
          return res.status(400).json({ success: false, code: 'INVALID_ORDER_STATUS', error: statusCheck.error });
        }
        patch.stato_ordine = statusCheck.value;
      }
      if (body.stato_pagamento !== undefined) {
        const payNorm = normalizzaStatoPagamento(body.stato_pagamento);
        if (!payNorm || !ALLOWED_PAYMENT_STATUSES.includes(payNorm)) {
          return res.status(400).json({ success: false, error: 'Stato pagamento non valido (ammessi: Da pagare, Pagato, Rimborso).' });
        }
        patch.stato_pagamento = payNorm;
      }
      if (body.tracking_code !== undefined) patch.tracking_code = cleanText(body.tracking_code, 150);
      if (body.tracking_carrier !== undefined) patch.tracking_carrier = cleanText(body.tracking_carrier, 120);

      if (Object.keys(patch).length === 0) {
        return res.status(400).json({ success: false, error: 'Nessun campo da aggiornare.' });
      }

      const { data: updated, error } = await supabaseAdmin
        .from('single_orders')
        .update(patch)
        .eq('id', id)
        .select()
        .maybeSingle();

      if (error) {
        return res.status(500).json({ success: false, error: error.message });
      }
      if (!updated) {
        return res.status(404).json({ success: false, error: 'Ordine singolo non trovato.' });
      }

      return res.json({
        success: true,
        order: {
          ...updated,
          origine: normalizeSingleOrderOrigin(updated)
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.delete('/api/admin/single-orders/:id', adminAuthMiddleware, async (req, res) => {
    const supabaseAdmin = requireServiceRoleClient(res);
    if (!supabaseAdmin) return;

    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ success: false, error: 'ID ordine singolo non valido.' });
      }

      const { data, error } = await supabaseAdmin
        .from('single_orders')
        .delete()
        .eq('id', id)
        .select('id, order_number, source_order_id')
        .maybeSingle();

      if (error) {
        return res.status(500).json({ success: false, error: error.message });
      }
      if (!data) {
        return res.status(404).json({ success: false, error: 'Ordine singolo non trovato.' });
      }

      return res.json({ success: true, deleted: data });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // ===========================================================================
  // 4. CONVERSIONE ORDINE A LOTTO -> ORDINE SINGOLO
  // ===========================================================================
  async function loadVerifiedSourceOrder(supabaseAdmin, orderId) {
    // 1. Verifica che l'ordine esista realmente nella tabella Supabase public.orders (non solo in orders_local.json)
    const { data: dbOrderRow, error: dbOrderErr } = await supabaseAdmin
      .from('orders')
      .select('*')
      .eq('id', orderId)
      .maybeSingle();

    if (dbOrderErr) {
      return { errorStatus: 500, errorCode: 'ORDERS_QUERY_FAILED', errorMessage: `Errore lettura ordine sorgente su Supabase: ${dbOrderErr.message}` };
    }

    if (!dbOrderRow) {
      const localOrders = typeof getLocalOrders === 'function' ? getLocalOrders() : [];
      const foundOnlyLocally = Array.isArray(localOrders) && localOrders.some(o => Number(o.id) === orderId);
      if (foundOnlyLocally) {
        return {
          errorStatus: 422,
          errorCode: 'LOCAL_CACHE_ONLY_ORDER',
          errorMessage: `L'ordine #${orderId} è presente solo nella cache locale (orders_local.json) e non su Supabase public.orders: impossibile convertirlo in modo tracciabile e sicuro.`
        };
      }
      return {
        errorStatus: 404,
        errorCode: 'SOURCE_ORDER_NOT_FOUND',
        errorMessage: `Ordine #${orderId} non trovato nel database.`
      };
    }

    // 2. Arricchisci con i dati unificati in sola lettura (customer_orders, lotti, ecc.)
    const mergedList = typeof getDbOrdersMerged === 'function' ? await getDbOrdersMerged() : [];
    const mergedOrd = mergedList.find(o => Number(o.id) === orderId) || dbOrderRow;

    // 3. Arricchisci anagrafica da public.profiles se user_id disponibile
    let profile = null;
    if (mergedOrd.user_id) {
      try {
        const { data: profData } = await supabaseAdmin
          .from('profiles')
          .select('id, nome, cognome, telefono, email')
          .eq('id', mergedOrd.user_id)
          .maybeSingle();
        if (profData) profile = profData;
      } catch (e) {}
    }

    return { dbOrderRow, mergedOrd, profile };
  }

  app.get('/api/admin/orders/:id/conversion-preview', adminAuthMiddleware, async (req, res) => {
    const supabaseAdmin = requireServiceRoleClient(res);
    if (!supabaseAdmin) return;

    try {
      const orderId = Number(req.params.id);
      if (!Number.isInteger(orderId) || orderId <= 0) {
        return res.status(400).json({ success: false, error: 'ID ordine non valido.' });
      }

      const sourceInfo = await loadVerifiedSourceOrder(supabaseAdmin, orderId);
      if (sourceInfo.errorStatus) {
        return res.status(sourceInfo.errorStatus).json({
          success: false,
          code: sourceInfo.errorCode,
          error: sourceInfo.errorMessage
        });
      }

      // Verifica se già convertito
      let existingSingle = null;
      let conversionSchemaReady = true;
      const { data: foundSingle, error: singleCheckErr } = await supabaseAdmin
        .from('single_orders')
        .select('id, order_number, client_id, source_order_id, created_at')
        .eq('source_order_id', orderId)
        .maybeSingle();

      if (singleCheckErr) {
        if (isMissingConversionColumnsError(singleCheckErr)) {
          conversionSchemaReady = false;
        } else {
          return res.status(500).json({ success: false, error: singleCheckErr.message });
        }
      } else if (foundSingle) {
        existingSingle = foundSingle;
      }

      const settings = getSettings();
      let allLotti = [];
      try { allLotti = await getDbLotti(); } catch (e) {}

      const snapshot = buildConversionSnapshot(sourceInfo.mergedOrd, allLotti, settings, sourceInfo.profile);

      // Ricerca eventuali clienti corrispondenti in public.clients per telefono normalizzato
      const targetDigits = normalizePhoneDigits(snapshot.cliente_telefono);
      let suggestedClients = [];
      const { data: allClients } = await supabaseAdmin
        .from('clients')
        .select('id, nome, cognome, telefono, indirizzo, cap, citta, provincia, instagram')
        .order('created_at', { ascending: false });

      if (Array.isArray(allClients)) {
        if (targetDigits) {
          suggestedClients = allClients.filter(c => normalizePhoneDigits(c.telefono) === targetDigits);
        }
        if (suggestedClients.length === 0 && snapshot.cliente_nome) {
          const normName = snapshot.cliente_nome.toLowerCase();
          suggestedClients = allClients.filter(c => `${c.nome || ''} ${c.cognome || ''}`.trim().toLowerCase() === normName);
        }
      }

      return res.json({
        success: true,
        conversion_schema_ready: conversionSchemaReady,
        already_converted: Boolean(existingSingle),
        existing_single_order: existingSingle,
        preview: snapshot,
        suggested_clients: suggestedClients,
        all_clients: Array.isArray(allClients) ? allClients : []
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post('/api/admin/orders/:id/convert-to-single', adminAuthMiddleware, async (req, res) => {
    const supabaseAdmin = requireServiceRoleClient(res);
    if (!supabaseAdmin) return;

    const orderId = Number(req.params.id);
    if (!Number.isInteger(orderId) || orderId <= 0) {
      return res.status(400).json({ success: false, error: 'ID ordine non valido.' });
    }

    const body = req.body || {};
    const rawClientMode = body.client_mode === undefined ? 'none' : body.client_mode;
    if (typeof rawClientMode !== 'string' || !ALLOWED_CLIENT_MODES.includes(rawClientMode.trim())) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_CLIENT_MODE',
        error: `Modalità cliente non valida (${String(rawClientMode)}). Valori ammessi: none, link_existing, create_new.`
      });
    }
    const clientMode = rawClientMode.trim();
    const requestedClientId = body.client_id !== undefined && body.client_id !== null && body.client_id !== ''
      ? Number(body.client_id)
      : null;

    if (clientMode === 'link_existing' && (!requestedClientId || !Number.isInteger(requestedClientId) || requestedClientId <= 0)) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_CLIENT_ID',
        error: 'La modalità link_existing richiede un client_id valido (> 0).'
      });
    }

    const overridesInput = body.overrides || body;
    const statusCheck = validateSingleOrderStatusInput(overridesInput?.stato_ordine);
    if (statusCheck.error) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_ORDER_STATUS',
        error: statusCheck.error
      });
    }

    if (convertingOrderLocks.has(orderId)) {
      return res.status(409).json({
        success: false,
        already_converted: false,
        in_progress: true,
        error: `Conversione per l'ordine #${orderId} già in corso. Attendi il completamento.`
      });
    }

    async function fetchSingleOrderBySourceId(sourceOrderId) {
      const { data: existingRow } = await supabaseAdmin
        .from('single_orders')
        .select('*')
        .eq('source_order_id', sourceOrderId)
        .maybeSingle();
      return existingRow || null;
    }

    convertingOrderLocks.add(orderId);
    try {
      const sourceInfo = await loadVerifiedSourceOrder(supabaseAdmin, orderId);
      if (sourceInfo.errorStatus) {
        return res.status(sourceInfo.errorStatus).json({
          success: false,
          code: sourceInfo.errorCode,
          error: sourceInfo.errorMessage
        });
      }

      const settings = getSettings();
      let allLotti = [];
      try { allLotti = await getDbLotti(); } catch (e) {}

      const snapshot = buildConversionSnapshot(
        sourceInfo.mergedOrd,
        allLotti,
        settings,
        sourceInfo.profile,
        overridesInput
      );

      // 1. Pre-check anti-duplicazione prima della RPC
      const { data: preCheckRow, error: preCheckErr } = await supabaseAdmin
        .from('single_orders')
        .select('*')
        .eq('source_order_id', orderId)
        .maybeSingle();

      if (preCheckErr) {
        if (isMissingConversionColumnsError(preCheckErr)) {
          return res.status(503).json({
            success: false,
            code: 'CONVERSION_MIGRATION_REQUIRED',
            error: 'Mancano le colonne source_order_id / origine su public.single_orders. Esegui prima la migrazione additiva supabase_single_orders_conversion_extension.sql su Supabase.'
          });
        }
        return res.status(500).json({ success: false, error: preCheckErr.message });
      }

      if (preCheckRow) {
        return res.status(409).json({
          success: false,
          already_converted: true,
          code: 'ALREADY_CONVERTED',
          single_order_id: preCheckRow.id,
          order_number: preCheckRow.order_number || null,
          single_order: preCheckRow,
          error: preCheckRow.order_number
            ? `L'ordine #${orderId} è già stato convertito in ${preCheckRow.order_number}.`
            : `L'ordine #${orderId} è già stato convertito.`
        });
      }

      // 2. Esecuzione transazionale tramite RPC PostgreSQL
      const rpcParams = {
        p_source_order_id: orderId,
        p_client_mode: clientMode,
        p_client_id: clientMode === 'link_existing' ? requestedClientId : null,
        p_cliente_nome: snapshot.cliente_nome,
        p_cliente_cognome: snapshot.cliente_cognome,
        p_cliente_telefono: snapshot.cliente_telefono,
        p_indirizzo: snapshot.indirizzo,
        p_cap: snapshot.cap,
        p_citta: snapshot.citta,
        p_provincia: snapshot.provincia,
        p_instagram: snapshot.instagram,
        p_client_note: cleanText(body.client_note, 2000),
        p_carrello: snapshot.carrello,
        p_squadra: snapshot.squadra,
        p_personalizzazione: snapshot.personalizzazione,
        p_taglia: snapshot.taglia,
        p_foto: snapshot.foto,
        p_fornitore_id: snapshot.fornitore_id,
        p_prezzo_fornitore: snapshot.prezzo_fornitore,
        p_costo_prodotti_usd: snapshot.costo_prodotti_usd,
        p_costo_spedizione_usd: snapshot.costo_spedizione_usd,
        p_costo_totale_usd: snapshot.costo_totale_usd,
        p_cambio_usd_eur: snapshot.cambio_usd_eur,
        p_costo_totale_eur: snapshot.costo_totale_eur,
        p_spedizione_cliente_eur: snapshot.spedizione_cliente_eur,
        p_sconto_eur: snapshot.sconto_eur,
        p_totale_eur: snapshot.totale_eur,
        p_profitto_eur: snapshot.profitto_eur,
        p_stato_ordine: snapshot.stato_ordine,
        p_stato_pagamento: snapshot.stato_pagamento,
        p_note_interne: snapshot.note_interne,
        p_data_ordine: snapshot.data_ordine
      };

      const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc('convert_lot_order_to_single_order', rpcParams);

      if (!rpcErr && rpcData) {
        if (rpcData.already_converted) {
          let existingSingle = rpcData.single_order || null;
          if (!existingSingle || !existingSingle.order_number) {
            const refreshedExisting = await fetchSingleOrderBySourceId(orderId);
            if (refreshedExisting) existingSingle = refreshedExisting;
          }
          const existingId = existingSingle?.id || rpcData.single_order_id || null;
          const existingNumber = existingSingle?.order_number || rpcData.order_number || null;
          return res.status(409).json({
            success: false,
            already_converted: true,
            code: 'ALREADY_CONVERTED',
            single_order_id: existingId,
            order_number: existingNumber,
            single_order: existingSingle,
            error: existingNumber
              ? `L'ordine #${orderId} è già stato convertito in ${existingNumber}.`
              : `L'ordine #${orderId} è già stato convertito.`
          });
        }
        if (rpcData.success === false) {
          return res.status(rpcData.code === 'SOURCE_ORDER_NOT_FOUND' ? 404 : 400).json(rpcData);
        }

        let createdSingleOrder = rpcData.single_order || null;
        if (createdSingleOrder && !createdSingleOrder.order_number && createdSingleOrder.id) {
          const { data: refreshedSingle } = await supabaseAdmin
            .from('single_orders')
            .select('*')
            .eq('id', createdSingleOrder.id)
            .maybeSingle();
          if (refreshedSingle) {
            createdSingleOrder = refreshedSingle;
          }
        }

        return res.status(201).json({
          success: true,
          single_order: createdSingleOrder,
          client: rpcData.client || null
        });
      }

      // Gestione errore RPC esplicita (22023/23503 -> 400, 23505 -> 409 con lookup, oppure RPC assente)
      if (rpcErr) {
        const pgCode = String(rpcErr.code || '').toUpperCase();
        if (pgCode === '23505') {
          const existingSingle = await fetchSingleOrderBySourceId(orderId);
          return res.status(409).json({
            success: false,
            already_converted: true,
            code: 'ALREADY_CONVERTED',
            single_order_id: existingSingle?.id || null,
            order_number: existingSingle?.order_number || null,
            single_order: existingSingle || null,
            error: existingSingle?.order_number
              ? `L'ordine #${orderId} è già stato convertito in ${existingSingle.order_number}.`
              : `L'ordine #${orderId} è già stato convertito (vincolo univoco database).`
          });
        }

        if (pgCode === '22023' || pgCode === '23503') {
          return res.status(400).json({
            success: false,
            code: pgCode,
            error: rpcErr.message || 'Parametri non validi per la conversione dell’ordine singolo.'
          });
        }

        if (!isRpcMissingError(rpcErr)) {
          return res.status(500).json({
            success: false,
            error: `Errore transazionale conversione ordine #${orderId}: ${rpcErr.message}`
          });
        }

        // Se manca la RPC:
        // - Per 'create_new' rifiutiamo senza eseguire 2 INSERT separati (garanzia di atomicità)
        if (clientMode === 'create_new') {
          return res.status(503).json({
            success: false,
            code: 'CONVERSION_RPC_REQUIRED',
            error: 'La funzione transazionale convert_lot_order_to_single_order non è ancora presente su Supabase. Esegui supabase_single_orders_conversion_extension.sql prima di convertire creando un nuovo cliente in modo atomico.'
          });
        }

        // - Per 'none' o 'link_existing' è una singola INSERT atomica con vincolo UNIQUE su source_order_id
        if (clientMode === 'link_existing') {
          const { data: cliCheck } = await supabaseAdmin
            .from('clients')
            .select('id')
            .eq('id', requestedClientId)
            .maybeSingle();
          if (!cliCheck) {
            return res.status(400).json({ success: false, error: 'Cliente selezionato non trovato.' });
          }
        }

        const directInsertPayload = {
          client_id: clientMode === 'link_existing' ? requestedClientId : null,
          source_order_id: orderId,
          origine: 'LOTTO_CONVERTITO',
          cliente_nome: snapshot.cliente_nome,
          cliente_cognome: snapshot.cliente_cognome,
          cliente_telefono: snapshot.cliente_telefono,
          indirizzo: snapshot.indirizzo,
          cap: snapshot.cap,
          citta: snapshot.citta,
          provincia: snapshot.provincia,
          instagram: snapshot.instagram,
          carrello: snapshot.carrello,
          squadra: snapshot.squadra,
          personalizzazione: snapshot.personalizzazione,
          taglia: snapshot.taglia,
          foto: snapshot.foto,
          fornitore_id: snapshot.fornitore_id,
          prezzo_fornitore: snapshot.prezzo_fornitore,
          costo_prodotti_usd: snapshot.costo_prodotti_usd,
          costo_spedizione_usd: snapshot.costo_spedizione_usd,
          costo_totale_usd: snapshot.costo_totale_usd,
          cambio_usd_eur: snapshot.cambio_usd_eur,
          costo_totale_eur: snapshot.costo_totale_eur,
          spedizione_cliente_eur: snapshot.spedizione_cliente_eur,
          sconto_eur: snapshot.sconto_eur,
          totale_eur: snapshot.totale_eur,
          profitto_eur: snapshot.profitto_eur,
          stato_ordine: snapshot.stato_ordine,
          stato_pagamento: snapshot.stato_pagamento,
          tracking_code: '',
          tracking_carrier: '',
          note_interne: snapshot.note_interne,
          data_ordine: snapshot.data_ordine
        };

        const { data: directInsertedRaw, error: directErr } = await supabaseAdmin
          .from('single_orders')
          .insert(directInsertPayload)
          .select()
          .single();

        if (directErr) {
          if (String(directErr.code || '') === '23505') {
            const existingSingle = await fetchSingleOrderBySourceId(orderId);
            return res.status(409).json({
              success: false,
              already_converted: true,
              code: 'ALREADY_CONVERTED',
              single_order_id: existingSingle?.id || null,
              order_number: existingSingle?.order_number || null,
              single_order: existingSingle || null,
              error: existingSingle?.order_number
                ? `L'ordine #${orderId} è già stato convertito in ${existingSingle.order_number}.`
                : `L'ordine #${orderId} è già stato convertito.`
            });
          }
          return res.status(500).json({ success: false, error: `Errore inserimento ordine singolo: ${directErr.message}` });
        }

        let directInserted = directInsertedRaw;
        if (directInserted && !directInserted.order_number && directInserted.id) {
          const { data: refreshedDirect } = await supabaseAdmin
            .from('single_orders')
            .select('*')
            .eq('id', directInserted.id)
            .maybeSingle();
          if (refreshedDirect) {
            directInserted = refreshedDirect;
          }
        }

        return res.status(201).json({
          success: true,
          single_order: directInserted,
          client: null
        });
      }

      return res.status(500).json({ success: false, error: 'Risposta inattesa dalla conversione.' });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    } finally {
      convertingOrderLocks.delete(orderId);
    }
  });

  return {
    attachSingleOrderLinks
  };
}
