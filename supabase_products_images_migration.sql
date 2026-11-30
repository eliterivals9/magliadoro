-- ============================================================================
-- MAGLIA D'ORO — MIGRAZIONE SUPABASE SUPPORTO GALLERIA IMMAGINI & CRONOLOGIA
-- ============================================================================
-- Aggiunge alla tabella public.products il supporto nativo per:
--   1. immagini (JSONB): array ordinato di immagini ad alta risoluzione (<=1600px)
--      con thumbnail e flag immagine principale (isMain).
--   2. immagine_thumbnail (TEXT): URL permanente della thumbnail per il catalogo.
--   3. immagine_history (JSONB): cronologia delle versioni precedenti delle immagini
--      per consentire il ripristino sicuro senza modificare ID, prezzi, varianti o ordini.
--
-- Nota: L'applicazione funziona comunque anche prima dell'esecuzione di questo
-- script grazie al registro persistente su public.settings ('product_media_registry').
-- Eseguendo questa migrazione le colonne diventano native anche su public.products.
-- ============================================================================

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS immagini JSONB DEFAULT '[]'::jsonb;

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS immagine_thumbnail TEXT DEFAULT NULL;

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS immagine_history JSONB DEFAULT '[]'::jsonb;

-- Backfill sicuro: popola immagini[] solo per i record che hanno già immagine
-- valorizzata e immagini[] ancora vuota, senza alterare alcun altro campo.
UPDATE public.products
SET immagini = jsonb_build_array(
  jsonb_build_object(
    'url', split_part(immagine, '#', 1),
    'thumbnailUrl', split_part(immagine, '#', 1),
    'isMain', true,
    'source', CASE WHEN immagine ILIKE '%supabase.co/storage%' THEN 'storage' ELSE 'url' END
  )
)
WHERE immagine IS NOT NULL
  AND trim(immagine) <> ''
  AND (immagini IS NULL OR immagini = '[]'::jsonb);
