-- ============================================================================
-- MAGLIA D'ORO - MIGRAZIONE ADDITIVA ESTENSIONE ORDINI SINGOLI & CONVERSIONE
-- File: supabase_single_orders_conversion_extension.sql
-- ============================================================================
-- NOTA: Script additivo e idempotente da eseguire manualmente su Supabase SQL
-- Editor quando autorizzato. Non altera i dati esistenti di orders, lotti o
-- customer_orders e non esegue DROP TABLE.
-- ============================================================================

BEGIN;

-- 1. Colonne aggiuntive su public.single_orders per collegamento ordine lotto e origine
ALTER TABLE public.single_orders
  ADD COLUMN IF NOT EXISTS source_order_id BIGINT NULL REFERENCES public.orders(id) ON DELETE SET NULL;

ALTER TABLE public.single_orders
  ADD COLUMN IF NOT EXISTS origine TEXT NOT NULL DEFAULT 'MANUALE';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'single_orders'
      AND c.conname = 'chk_single_orders_origine'
  ) THEN
    ALTER TABLE public.single_orders
      ADD CONSTRAINT chk_single_orders_origine
      CHECK (origine IN ('LOTTO_CONVERTITO', 'MANUALE', 'SITO'));
  END IF;
END $$;

-- 2. Indice univoco parziale anti-duplicazione su source_order_id + indice su origine
CREATE UNIQUE INDEX IF NOT EXISTS uq_single_orders_source_order_id
  ON public.single_orders (source_order_id)
  WHERE source_order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_single_orders_origine
  ON public.single_orders (origine);

-- 3. Funzione RPC transazionale per conversione atomica Ordine Lotto -> Ordine Singolo
--    Garantisce assenza di doppie conversioni anche in caso di richieste concorrenti
--    e atomicita' tra eventuale creazione cliente e inserimento in single_orders.
CREATE OR REPLACE FUNCTION public.convert_lot_order_to_single_order(
  p_source_order_id BIGINT,
  p_client_mode TEXT DEFAULT 'none',
  p_client_id BIGINT DEFAULT NULL,
  p_cliente_nome TEXT DEFAULT '',
  p_cliente_cognome TEXT DEFAULT '',
  p_cliente_telefono TEXT DEFAULT '',
  p_indirizzo TEXT DEFAULT '',
  p_cap TEXT DEFAULT '',
  p_citta TEXT DEFAULT '',
  p_provincia TEXT DEFAULT '',
  p_instagram TEXT DEFAULT '',
  p_client_note TEXT DEFAULT '',
  p_carrello JSONB DEFAULT '[]'::jsonb,
  p_squadra TEXT DEFAULT '',
  p_personalizzazione TEXT DEFAULT '',
  p_taglia TEXT DEFAULT '',
  p_foto TEXT DEFAULT '',
  p_fornitore_id INTEGER DEFAULT 1,
  p_prezzo_fornitore TEXT DEFAULT '',
  p_costo_prodotti_usd NUMERIC DEFAULT 0,
  p_costo_spedizione_usd NUMERIC DEFAULT 0,
  p_costo_totale_usd NUMERIC DEFAULT 0,
  p_cambio_usd_eur NUMERIC DEFAULT 0.9200,
  p_costo_totale_eur NUMERIC DEFAULT 0,
  p_spedizione_cliente_eur NUMERIC DEFAULT 0,
  p_sconto_eur NUMERIC DEFAULT 0,
  p_totale_eur NUMERIC DEFAULT 0,
  p_profitto_eur NUMERIC DEFAULT 0,
  p_stato_ordine TEXT DEFAULT 'In preparazione',
  p_stato_pagamento TEXT DEFAULT 'Da pagare',
  p_note_interne TEXT DEFAULT '',
  p_data_ordine TIMESTAMPTZ DEFAULT NOW()
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order_exists BOOLEAN;
  v_existing_single public.single_orders%ROWTYPE;
  v_final_client_id BIGINT := NULL;
  v_created_client public.clients%ROWTYPE;
  v_inserted_single public.single_orders%ROWTYPE;
  v_mode TEXT := LOWER(COALESCE(BTRIM(p_client_mode), 'none'));
  v_stato_ordine TEXT := COALESCE(NULLIF(BTRIM(p_stato_ordine), ''), 'In preparazione');
  v_stato_pagamento TEXT := COALESCE(NULLIF(BTRIM(p_stato_pagamento), ''), 'Da pagare');
  v_lock_key BIGINT;
BEGIN
  IF p_source_order_id IS NULL OR p_source_order_id <= 0 THEN
    RAISE EXCEPTION 'ID ordine sorgente non valido' USING ERRCODE = '22023';
  END IF;

  -- Validazione esplicita della modalita' cliente
  IF v_mode NOT IN ('none', 'link_existing', 'create_new') THEN
    RAISE EXCEPTION 'Modalita cliente non valida (%). Valori ammessi: none, link_existing, create_new', p_client_mode
      USING ERRCODE = '22023';
  END IF;

  IF v_mode = 'link_existing' AND (p_client_id IS NULL OR p_client_id <= 0) THEN
    RAISE EXCEPTION 'La modalita link_existing richiede un client_id valido (> 0)'
      USING ERRCODE = '22023';
  END IF;

  -- Validazione esplicita degli stati coerente con i vincoli/stati di public.single_orders
  IF v_stato_ordine NOT IN (
    'In attesa di conferma',
    'In preparazione',
    'Ordinato al fornitore',
    'Spedito',
    'Consegnato',
    'Annullato'
  ) THEN
    RAISE EXCEPTION 'Stato ordine non valido (%). Valori ammessi: In attesa di conferma, In preparazione, Ordinato al fornitore, Spedito, Consegnato, Annullato', v_stato_ordine
      USING ERRCODE = '22023';
  END IF;

  IF v_stato_pagamento NOT IN ('Da pagare', 'Pagato', 'Rimborso') THEN
    RAISE EXCEPTION 'Stato pagamento non valido (%). Valori ammessi: Da pagare, Pagato, Rimborso', v_stato_pagamento
      USING ERRCODE = '22023';
  END IF;

  -- Lock transazionale BIGINT senza cast ::integer, con namespace dedicato alla conversione ordini
  v_lock_key := hashtextextended(
    'maglia_oro:convert_lot_order_to_single_order:' || p_source_order_id::text,
    780001::bigint
  );
  PERFORM pg_advisory_xact_lock(v_lock_key);

  -- Verifica esistenza reale su public.orders (solo lettura, nessuna modifica a orders)
  SELECT EXISTS (
    SELECT 1 FROM public.orders o WHERE o.id = p_source_order_id
  ) INTO v_order_exists;

  IF NOT v_order_exists THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'SOURCE_ORDER_NOT_FOUND',
      'error', 'Ordine sorgente non trovato nel database Supabase'
    );
  END IF;

  -- Controllo anti-duplicazione
  SELECT *
  INTO v_existing_single
  FROM public.single_orders so
  WHERE so.source_order_id = p_source_order_id
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'success', false,
      'already_converted', true,
      'code', 'ALREADY_CONVERTED',
      'single_order_id', v_existing_single.id,
      'order_number', v_existing_single.order_number,
      'single_order', to_jsonb(v_existing_single)
    );
  END IF;

  -- Risoluzione / Creazione opzionale del cliente in public.clients nella stessa transazione
  IF v_mode = 'link_existing' THEN
    SELECT c.id INTO v_final_client_id
    FROM public.clients c
    WHERE c.id = p_client_id;

    IF v_final_client_id IS NULL THEN
      RAISE EXCEPTION 'Cliente selezionato (%) non trovato in public.clients', p_client_id USING ERRCODE = '23503';
    END IF;
  ELSIF v_mode = 'create_new' THEN
    INSERT INTO public.clients (
      nome,
      cognome,
      telefono,
      indirizzo,
      cap,
      citta,
      provincia,
      instagram,
      note
    ) VALUES (
      COALESCE(NULLIF(BTRIM(p_cliente_nome), ''), 'Cliente'),
      COALESCE(BTRIM(p_cliente_cognome), ''),
      COALESCE(BTRIM(p_cliente_telefono), ''),
      COALESCE(BTRIM(p_indirizzo), ''),
      COALESCE(BTRIM(p_cap), ''),
      COALESCE(BTRIM(p_citta), ''),
      COALESCE(BTRIM(p_provincia), ''),
      COALESCE(BTRIM(p_instagram), ''),
      COALESCE(BTRIM(p_client_note), '')
    )
    RETURNING * INTO v_created_client;

    v_final_client_id := v_created_client.id;
  END IF;

  -- Inserimento ordine singolo: order_number lasciato NULL per generazione automatica
  -- tramite trigger BEFORE INSERT su public.single_orders
  INSERT INTO public.single_orders (
    order_number,
    client_id,
    source_order_id,
    origine,
    cliente_nome,
    cliente_cognome,
    cliente_telefono,
    indirizzo,
    cap,
    citta,
    provincia,
    instagram,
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
    cambio_usd_eur,
    costo_totale_eur,
    spedizione_cliente_eur,
    sconto_eur,
    totale_eur,
    profitto_eur,
    stato_ordine,
    stato_pagamento,
    tracking_code,
    tracking_carrier,
    note_interne,
    data_ordine
  ) VALUES (
    NULL,
    v_final_client_id,
    p_source_order_id,
    'LOTTO_CONVERTITO',
    COALESCE(BTRIM(p_cliente_nome), ''),
    COALESCE(BTRIM(p_cliente_cognome), ''),
    COALESCE(BTRIM(p_cliente_telefono), ''),
    COALESCE(BTRIM(p_indirizzo), ''),
    COALESCE(BTRIM(p_cap), ''),
    COALESCE(BTRIM(p_citta), ''),
    COALESCE(BTRIM(p_provincia), ''),
    COALESCE(BTRIM(p_instagram), ''),
    COALESCE(p_carrello, '[]'::jsonb),
    COALESCE(p_squadra, ''),
    COALESCE(p_personalizzazione, ''),
    COALESCE(p_taglia, ''),
    COALESCE(p_foto, ''),
    CASE WHEN p_fornitore_id = 2 THEN 2 ELSE 1 END,
    COALESCE(p_prezzo_fornitore, ''),
    GREATEST(0, COALESCE(p_costo_prodotti_usd, 0)),
    GREATEST(0, COALESCE(p_costo_spedizione_usd, 0)),
    GREATEST(0, COALESCE(p_costo_totale_usd, 0)),
    CASE WHEN COALESCE(p_cambio_usd_eur, 0) > 0 THEN p_cambio_usd_eur ELSE 0.9200 END,
    GREATEST(0, COALESCE(p_costo_totale_eur, 0)),
    GREATEST(0, COALESCE(p_spedizione_cliente_eur, 0)),
    GREATEST(0, COALESCE(p_sconto_eur, 0)),
    GREATEST(0, COALESCE(p_totale_eur, 0)),
    COALESCE(p_profitto_eur, 0),
    v_stato_ordine,
    v_stato_pagamento,
    '',
    '',
    COALESCE(p_note_interne, ''),
    COALESCE(p_data_ordine, NOW())
  )
  RETURNING * INTO v_inserted_single;

  RETURN jsonb_build_object(
    'success', true,
    'single_order', to_jsonb(v_inserted_single),
    'client', CASE WHEN v_created_client.id IS NOT NULL THEN to_jsonb(v_created_client) ELSE NULL END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.convert_lot_order_to_single_order(
  BIGINT, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT,
  JSONB, TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT,
  NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC,
  TEXT, TEXT, TEXT, TIMESTAMPTZ
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.convert_lot_order_to_single_order(
  BIGINT, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT,
  JSONB, TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT,
  NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC,
  TEXT, TEXT, TEXT, TIMESTAMPTZ
) TO service_role;

COMMIT;
