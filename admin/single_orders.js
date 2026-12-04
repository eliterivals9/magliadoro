/**
 * MAGLIA D'ORO - ADMIN MODULE: CLIENTI & ORDINI SINGOLI + CONVERSIONE LOTTO -> SINGOLO
 * Completamente isolato dal checkout pubblico e dalla gestione lotti esistente.
 */
(function () {
    'use strict';

    window.singleOrdersList = [];
    window.singleOrdersClientsList = [];
    window.singleOrdersStats = null;

    let currentEditingSingleOrderId = null;
    let currentEditingSingleOrderOrigine = 'MANUALE';
    let currentSingleOrderItems = [];
    let currentEditingClientId = null;
    let currentConversionOrderId = null;
    let currentConversionPreview = null;
    let currentConversionAllClients = [];
    let pricingCalcTimer = null;

    function esc(str) {
        if (typeof window.escapeHtml === 'function') return window.escapeHtml(str);
        return String(str ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function fmtEur(val) {
        const num = Number(val);
        const safe = Number.isFinite(num) ? num : 0;
        return `€${safe.toFixed(2).replace('.', ',')}`;
    }

    function fmtUsd(val) {
        const num = Number(val);
        const safe = Number.isFinite(num) ? num : 0;
        return `$${safe.toFixed(2)}`;
    }

    function fmtDateIt(iso) {
        if (!iso) return '--';
        const d = new Date(iso);
        if (Number.isNaN(d.getTime())) return String(iso);
        return d.toLocaleString('it-IT', {
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
        });
    }

    function toDatetimeLocalValue(iso) {
        const d = iso ? new Date(iso) : new Date();
        if (Number.isNaN(d.getTime())) return '';
        const pad = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    function toast(msg, type = 'info') {
        if (typeof window.showToast === 'function') {
            window.showToast(msg, type);
        } else {
            console.log(`[${type}] ${msg}`);
        }
    }

    function getHeaders(json = true) {
        if (typeof window.getAdminAuthHeaders === 'function') {
            const h = window.getAdminAuthHeaders();
            if (!json && h['Content-Type']) delete h['Content-Type'];
            return h;
        }
        return json ? { 'Content-Type': 'application/json' } : {};
    }

    function setSystemAlert(boxId, textId, messageHtml) {
        const box = document.getElementById(boxId);
        const text = document.getElementById(textId);
        if (!box || !text) return;
        if (!messageHtml) {
            box.classList.add('hidden');
            text.innerHTML = '';
        } else {
            text.innerHTML = messageHtml;
            box.classList.remove('hidden');
        }
    }

    function formatOrderNumberDisplay(order) {
        if (!order) return '--';
        if (order.order_number) return String(order.order_number);
        if (order.id) return `SING-${String(order.id).padStart(5, '0')}`;
        return '--';
    }

    function buildWhatsAppUrl(phone, text = '') {
        const digits = String(phone || '').replace(/\D/g, '');
        if (!digits) return '';
        const full = digits.startsWith('39') || digits.startsWith('0039') ? digits.replace(/^00/, '') : `39${digits}`;
        return `https://wa.me/${full}${text ? `?text=${encodeURIComponent(text)}` : ''}`;
    }

    function parseOptDec(val) {
        if (val === undefined || val === null) return null;
        if (typeof val === 'number') return Number.isFinite(val) ? val : null;
        const s = String(val).replace(/[€$\s]/g, '').replace(',', '.').trim();
        if (!s) return null;
        const n = Number(s);
        return Number.isFinite(n) ? n : null;
    }

    /**
     * Risolve il profitto effettivo (in EUR) del singolo ordine riutilizzando la stessa
     * logica economica esistente (totale_eur - costo_totale_eur, dove costo_totale_eur
     * include costo prodotti + costo spedizione fornitore convertiti al cambio dell'ordine).
     * Se i costi fornitore sono mancanti o incompleti, restituisce null senza inventare un profitto.
     */
    function resolveSingleOrderProfitEur(ord) {
        if (!ord || typeof ord !== 'object') return null;

        const totEur = parseOptDec(ord.totale_eur);
        const costEur = parseOptDec(ord.costo_totale_eur);
        const costUsd = parseOptDec(ord.costo_totale_usd);
        const prodUsd = parseOptDec(ord.costo_prodotti_usd);
        const shipUsd = parseOptDec(ord.costo_spedizione_usd);
        const storedProfit = parseOptDec(ord.profitto_eur);
        const rate = parseOptDec(ord.cambio_usd_eur);

        const cartLen = Array.isArray(ord.carrello) ? ord.carrello.length : 0;
        const isFreeOrZeroOrder = totEur !== null && totEur === 0 && cartLen === 0;

        const hasPositiveCostData =
            (costEur !== null && costEur > 0) ||
            (costUsd !== null && costUsd > 0) ||
            (prodUsd !== null && prodUsd > 0) ||
            (shipUsd !== null && shipUsd > 0);

        // 1. Se costo_totale_eur è valorizzato (> 0, oppure 0 su ordine a zero), il profitto è storedProfit (se coerente) o totale_eur - costo_totale_eur
        if (costEur !== null && (costEur > 0 || isFreeOrZeroOrder)) {
            if (storedProfit !== null && totEur !== null && Math.abs(storedProfit - (totEur - costEur)) <= 0.05) {
                return Number(storedProfit.toFixed(2));
            }
            if (totEur !== null) {
                return Number((totEur - costEur).toFixed(2));
            }
            if (storedProfit !== null) {
                return Number(storedProfit.toFixed(2));
            }
        }

        // 2. Se i costi sono presenti in USD ma costo_totale_eur non è ancora valorizzato, calcola tramite il cambio dell'ordine
        const effectiveCostUsd = (costUsd !== null && costUsd > 0)
            ? costUsd
            : (((prodUsd !== null && prodUsd > 0) || (shipUsd !== null && shipUsd > 0))
                ? Number(((prodUsd || 0) + (shipUsd || 0)).toFixed(2))
                : null);

        if (effectiveCostUsd !== null && effectiveCostUsd > 0 && totEur !== null) {
            const effRate = (rate !== null && rate > 0) ? rate : 0.92;
            const derivedCostEur = Number((effectiveCostUsd * effRate).toFixed(2));
            return Number((totEur - derivedCostEur).toFixed(2));
        }

        // 3. Se è presente un profitto esplicito salvato sull'ordine:
        //    lo mostriamo solo se non coincide banalmente con l'intero ricavo di vendita quando tutti i costi mancano
        if (storedProfit !== null) {
            if (hasPositiveCostData || isFreeOrZeroOrder) {
                return Number(storedProfit.toFixed(2));
            }
            if (totEur !== null && totEur > 0 && Math.abs(storedProfit - totEur) > 0.01 && storedProfit < totEur) {
                return Number(storedProfit.toFixed(2));
            }
        }

        return null;
    }
    window.resolveSingleOrderProfitEur = resolveSingleOrderProfitEur;

    // =========================================================================
    // 0B. FORMATTAZIONE DATI SPEDIZIONE FORNITORE & EXPORT EXCEL
    // =========================================================================
    let currentPreviewShippingOrder = null;
    let shippingBannerTimer = null;

    function isTechnicalShippingCartLine(name) {
        const s = String(name || '').trim().toLowerCase();
        if (!s) return false;
        return (
            s === 'spedizione' ||
            s === 'spese di spedizione' ||
            s === 'costo spedizione' ||
            s === 'spedizione standard' ||
            s === 'spedizione espressa' ||
            s.startsWith('spese di spedizione') ||
            s.startsWith('spedizione (')
        );
    }

    function parseSingleOrderItemCustomization(itemOrText, item = {}) {
        const NONE_WORDS = new Set(['nessuna', 'nessuno', 'no', 'false', 'none', '', 'accessorio ufficiale', 'accessorio', 'accessori']);
        let nome = '';
        let numero = '';
        const patches = [];

        const pushPatch = (raw) => {
            if (!raw) return;
            const list = Array.isArray(raw) ? raw : String(raw).split(',');
            for (const tok of list) {
                const clean = String(tok || '').trim();
                if (clean && !NONE_WORDS.has(clean.toLowerCase()) && !patches.includes(clean)) {
                    patches.push(clean);
                }
            }
        };

        if (item && typeof item === 'object') {
            const candNome = item.customName || item.nome_personalizzazione || (typeof item.nome === 'string' && item.nome !== item.squadra && item.nome !== item.versione ? item.nome : '');
            if (candNome && !NONE_WORDS.has(String(candNome).trim().toLowerCase())) {
                nome = String(candNome).trim();
            }
            const candNum = item.customNumber || item.numero_personalizzazione || item.numero;
            if (candNum !== undefined && candNum !== null && !NONE_WORDS.has(String(candNum).trim().toLowerCase())) {
                numero = String(candNum).trim();
            }
            if (Array.isArray(item.patches)) pushPatch(item.patches);
            else if (item.customPatch || item.patch) pushPatch(item.customPatch || item.patch);

            if (item.personalizzazione && typeof item.personalizzazione === 'object') {
                if (item.personalizzazione.nome && !nome && !NONE_WORDS.has(String(item.personalizzazione.nome).trim().toLowerCase())) {
                    nome = String(item.personalizzazione.nome).trim();
                }
                if (item.personalizzazione.numero !== undefined && !numero && !NONE_WORDS.has(String(item.personalizzazione.numero).trim().toLowerCase())) {
                    numero = String(item.personalizzazione.numero).trim();
                }
                if (Array.isArray(item.personalizzazione.patches)) pushPatch(item.personalizzazione.patches);
                else if (item.personalizzazione.patch) pushPatch(item.personalizzazione.patch);
            }
        }

        let rawText = '';
        if (typeof itemOrText === 'string') {
            rawText = itemOrText.trim();
        } else if (itemOrText && typeof itemOrText === 'object') {
            if (itemOrText.nome && !nome && !NONE_WORDS.has(String(itemOrText.nome).trim().toLowerCase())) {
                nome = String(itemOrText.nome).trim();
            }
            if (itemOrText.numero !== undefined && !numero && !NONE_WORDS.has(String(itemOrText.numero).trim().toLowerCase())) {
                numero = String(itemOrText.numero).trim();
            }
            if (Array.isArray(itemOrText.patches)) pushPatch(itemOrText.patches);
            else if (itemOrText.patch) pushPatch(itemOrText.patch);
        }

        const cleanedRaw = rawText.replace(/^(\d+)x\s*\[|\]$/gi, '').replace(/^\[|\]$/g, '').trim();
        if (cleanedRaw && !NONE_WORDS.has(cleanedRaw.toLowerCase())) {
            const patchRegex = /(?:Patch|Patches|Badge|Badges):\s*([^|\n\/-]+)/gi;
            let pm;
            while ((pm = patchRegex.exec(cleanedRaw)) !== null) {
                pushPatch(pm[1]);
            }

            const nomeMatch = cleanedRaw.match(/Nome:\s*([^|\n\/,-]+)/i);
            if (nomeMatch && !nome) {
                const val = nomeMatch[1].trim();
                if (val && !NONE_WORDS.has(val.toLowerCase())) nome = val;
            }

            const numMatch = cleanedRaw.match(/Num(?:ero)?:\s*([^|\n\/,\s-]+)/i);
            if (numMatch && !numero) {
                const val = numMatch[1].trim();
                if (val && !NONE_WORDS.has(val.toLowerCase())) numero = val;
            }

            if (!nome && !numero) {
                let rem = cleanedRaw.replace(/(?:Patch|Badge|Patches|Badges):\s*[^|\n\/-]+/gi, '').trim();
                rem = rem.replace(/^[-|/,\s]+|[-|/,\s]+$/g, '');
                if (rem && !NONE_WORDS.has(rem.toLowerCase())) {
                    const parts = rem.split(/[-|\/]/).map((s) => s.trim()).filter(Boolean);
                    if (parts.length >= 2) {
                        const p0 = parts[0].replace(/Nome:\s*/i, '').trim();
                        const p1 = parts[1].replace(/Num(?:ero)?:\s*/i, '').trim();
                        if (p0 && !NONE_WORDS.has(p0.toLowerCase())) nome = p0;
                        if (p1 && !NONE_WORDS.has(p1.toLowerCase())) numero = p1;
                    } else {
                        const hasDigits = /\d+/.test(rem);
                        const hasLetters = /[A-Za-zÀ-ÿ]+/.test(rem);
                        if (hasDigits && hasLetters) {
                            const numPart = rem.match(/\b\d+\b/);
                            if (numPart) {
                                numero = numPart[0];
                                nome = rem.replace(numPart[0], '').replace(/[-#\/]/g, '').trim();
                            } else {
                                nome = rem;
                            }
                        } else if (hasDigits) {
                            numero = rem;
                        } else if (hasLetters) {
                            nome = rem;
                        }
                    }
                }
            }
        }

        if (nome && NONE_WORDS.has(nome.toLowerCase())) nome = '';
        if (numero && NONE_WORDS.has(numero.toLowerCase())) numero = '';

        const lines = [];
        if (nome) lines.push(`Nome: ${nome}`);
        if (numero) lines.push(`Numero: ${numero}`);
        if (patches.length > 0) lines.push(`Patch: ${patches.join(', ')}`);

        const fallbackRaw = (!lines.length && cleanedRaw && !NONE_WORDS.has(cleanedRaw.toLowerCase())) ? cleanedRaw : '';

        return {
            nome,
            numero,
            patches,
            lines,
            fallbackRaw
        };
    }

    function formattaDatiSpedizioneFornitore(ord) {
        if (!ord || typeof ord !== 'object') return '';

        // Legge i campi di spedizione associati all'ordine selezionato (senza confondere dati di clienti diversi o altri ordini)
        const nome = [ord.cliente_nome, ord.cliente_cognome]
            .map((v) => String(v || '').trim())
            .filter(Boolean)
            .join(' ');

        const indirizzo = String(ord.indirizzo || '').trim();
        const paese = String(ord.paese || ord.nazione || '').trim();
        const citta = String(ord.citta || '').trim();
        const cittaStato = String(ord.provincia || '').trim().toUpperCase();
        const codicePostale = String(ord.cap || '').trim();
        const telefono = String(ord.cliente_telefono || '').trim();

        return [
            `Nome: ${nome}`,
            `Indirizzo: ${indirizzo}`,
            `Paese: ${paese}`,
            `Città: ${citta}`,
            `Città/Stato: ${cittaStato}`,
            `Codice Postale: ${codicePostale}`,
            `Numero di Telefono: ${telefono}`
        ].join('\n');
    }
    window.formattaDatiSpedizioneFornitore = formattaDatiSpedizioneFornitore;

    function getMissingShippingFields(ord) {
        if (!ord || typeof ord !== 'object') return [];
        const missing = [];
        const fullName = [ord.cliente_nome, ord.cliente_cognome].map((v) => String(v || '').trim()).filter(Boolean).join(' ');
        if (!fullName) missing.push('Nome');
        if (!String(ord.indirizzo || '').trim()) missing.push('Indirizzo');
        if (!String(ord.paese || ord.nazione || '').trim()) missing.push('Paese');
        if (!String(ord.citta || '').trim()) missing.push('Città');
        if (!String(ord.provincia || '').trim()) missing.push('Città/Stato');
        if (!String(ord.cap || '').trim()) missing.push('Codice Postale');
        if (!String(ord.cliente_telefono || '').trim()) missing.push('Numero di Telefono');
        return missing;
    }

    async function copyTextToClipboardReliable(text) {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            try {
                await navigator.clipboard.writeText(text);
                return true;
            } catch (e) {}
        }
        try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.left = '-9999px';
            ta.style.top = '0';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.focus();
            ta.select();
            ta.setSelectionRange(0, text.length);
            const ok = document.execCommand('copy');
            document.body.removeChild(ta);
            return Boolean(ok);
        } catch (err) {
            return false;
        }
    }

    async function resolveSingleOrderById(id) {
        const numId = Number(id);
        let ord = (window.singleOrdersList || []).find((o) => Number(o.id) === numId) || null;
        if (!ord && numId > 0) {
            try {
                const res = await fetch(`/api/admin/single-orders/${numId}`, { headers: getHeaders(false) });
                const data = await res.json();
                if (res.ok && data.success && data.order) {
                    ord = data.order;
                }
            } catch (e) {}
        }
        return ord;
    }

    async function copiaDatiSpedizioneOrdineSingolo(id, btnEl = null) {
        const ord = await resolveSingleOrderById(id);
        if (!ord) {
            toast('Ordine singolo non trovato.', 'error');
            return;
        }
        const formatted = formattaDatiSpedizioneFornitore(ord);
        const copied = await copyTextToClipboardReliable(formatted);
        if (!copied) {
            toast('Impossibile copiare automaticamente. Apri l’anteprima per copiare manualmente.', 'error');
            return;
        }
        toast('Dati di spedizione copiati!', 'success');
        if (btnEl && btnEl.dataset) {
            if (!btnEl.dataset.originalHtml) {
                btnEl.dataset.originalHtml = btnEl.innerHTML;
            }
            if (btnEl.classList.contains('so-action-icon-btn')) {
                btnEl.innerHTML = `<svg class="w-4 h-4 text-emerald-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.2"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg>`;
            } else {
                btnEl.innerHTML = '<span>✅</span> COPIATO!';
            }
            btnEl.classList.add('ring-1', 'ring-emerald-400', 'border-emerald-400/60');
            clearTimeout(Number(btnEl.dataset.copyTimer || 0));
            const tId = setTimeout(() => {
                if (btnEl.dataset.originalHtml) {
                    btnEl.innerHTML = btnEl.dataset.originalHtml;
                }
                btnEl.classList.remove('ring-1', 'ring-emerald-400', 'border-emerald-400/60');
            }, 1800);
            btnEl.dataset.copyTimer = String(tId);
        }
    }
    window.copiaDatiSpedizioneOrdineSingolo = copiaDatiSpedizioneOrdineSingolo;

    async function apriAnteprimaSpedizioneOrdineSingolo(id) {
        const ord = await resolveSingleOrderById(id);
        if (!ord) {
            toast('Ordine singolo non trovato.', 'error');
            return;
        }
        currentPreviewShippingOrder = ord;

        const modal = document.getElementById('modal-anteprima-spedizione-singolo');
        const numEl = document.getElementById('so-shipping-preview-order-num');
        const preEl = document.getElementById('so-shipping-preview-text');
        const missEl = document.getElementById('so-shipping-preview-missing');
        const bannerEl = document.getElementById('so-shipping-copied-banner');

        if (numEl) numEl.textContent = formatOrderNumberDisplay(ord);
        if (preEl) preEl.textContent = formattaDatiSpedizioneFornitore(ord);
        if (bannerEl) bannerEl.classList.add('hidden');

        if (missEl) {
            const missing = getMissingShippingFields(ord);
            if (missing.length > 0) {
                missEl.textContent = `Campi assenti lasciati vuoti: ${missing.join(', ')}.`;
                missEl.classList.remove('hidden');
            } else {
                missEl.textContent = '';
                missEl.classList.add('hidden');
            }
        }

        if (modal) modal.classList.remove('hidden');
    }
    window.apriAnteprimaSpedizioneOrdineSingolo = apriAnteprimaSpedizioneOrdineSingolo;

    async function apriAnteprimaSpedizioneOrdineCorrente() {
        if (!currentEditingSingleOrderId) {
            toast("Salva prima l'ordine singolo per visualizzare l'anteprima di spedizione.", 'info');
            return;
        }
        await apriAnteprimaSpedizioneOrdineSingolo(currentEditingSingleOrderId);
    }
    window.apriAnteprimaSpedizioneOrdineCorrente = apriAnteprimaSpedizioneOrdineCorrente;

    function chiudiAnteprimaSpedizioneOrdineSingolo() {
        const modal = document.getElementById('modal-anteprima-spedizione-singolo');
        if (modal) modal.classList.add('hidden');
        currentPreviewShippingOrder = null;
    }
    window.chiudiAnteprimaSpedizioneOrdineSingolo = chiudiAnteprimaSpedizioneOrdineSingolo;

    async function copiaDaAnteprimaSpedizioneOrdineSingolo() {
        const preEl = document.getElementById('so-shipping-preview-text');
        const text = preEl ? preEl.textContent : (currentPreviewShippingOrder ? formattaDatiSpedizioneFornitore(currentPreviewShippingOrder) : '');
        if (!text) return;

        const copied = await copyTextToClipboardReliable(text);
        if (!copied) {
            toast('Impossibile copiare negli appunti: seleziona il testo nell’anteprima.', 'error');
            return;
        }
        toast('Dati di spedizione copiati!', 'success');
        const bannerEl = document.getElementById('so-shipping-copied-banner');
        if (bannerEl) {
            bannerEl.classList.remove('hidden');
            clearTimeout(shippingBannerTimer);
            shippingBannerTimer = setTimeout(() => {
                bannerEl.classList.add('hidden');
            }, 2500);
        }
    }
    window.copiaDaAnteprimaSpedizioneOrdineSingolo = copiaDaAnteprimaSpedizioneOrdineSingolo;

    function buildCustomerExcelFilenameClient(ord) {
        const rawFullName = [ord?.cliente_nome, ord?.cliente_cognome]
            .map((v) => String(v || '').trim())
            .filter(Boolean)
            .join(' ')
            .replace(/[\\/:*?"<>|]/g, '')
            .replace(/\s+/g, ' ')
            .trim();
        const customerLabel = rawFullName || 'Cliente';
        return `Ordine ${customerLabel}.xlsx`;
    }

    async function scaricaExcelOrdineSingolo(id, btnEl = null) {
        const numId = Number(id);
        if (!Number.isInteger(numId) || numId <= 0) {
            toast('ID ordine singolo non valido.', 'error');
            return;
        }

        const ord = await resolveSingleOrderById(numId);
        const orderNum = ord ? formatOrderNumberDisplay(ord) : `SING-${String(numId).padStart(5, '0')}`;
        const filename = buildCustomerExcelFilenameClient(ord);
        const url = `/api/admin/single-orders/${numId}/excel`;

        const origHtml = btnEl ? btnEl.innerHTML : '';
        if (btnEl) {
            btnEl.disabled = true;
            if (btnEl.classList.contains('so-action-icon-btn')) {
                btnEl.innerHTML = `<svg class="w-4 h-4 animate-spin text-brand-gold" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="3"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v3a5 5 0 00-5 5H4z"></path></svg>`;
            } else {
                btnEl.innerHTML = '<span>⏳</span> EXCEL...';
            }
        }
        toast(`Generazione riepilogo Excel per ${orderNum}...`, 'info');

        try {
            let missingImages = [];
            const res = await fetch(url, { headers: getHeaders(false) });
            if (!res.ok) {
                const errJson = await res.json().catch(() => ({}));
                throw new Error(errJson.error || 'Errore generazione file Excel.');
            }
            const missingHeader = res.headers && typeof res.headers.get === 'function'
                ? res.headers.get('X-Missing-Product-Images')
                : null;
            if (missingHeader) {
                try {
                    const parsed = JSON.parse(decodeURIComponent(missingHeader));
                    if (Array.isArray(parsed)) missingImages = parsed;
                } catch (e) {}
            }

            const blob = await res.blob();
            const blobUrl = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = blobUrl;
            link.download = filename;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);

            if (missingImages.length > 0) {
                toast(`Excel "${filename}" scaricato. Attenzione: foto non disponibile per: ${missingImages.join(', ')}.`, 'warning');
            } else {
                toast(`Excel "${filename}" scaricato con successo!`, 'success');
            }
        } catch (err) {
            toast(`Errore export Excel: ${err.message}`, 'error');
        } finally {
            if (btnEl) {
                btnEl.disabled = false;
                btnEl.innerHTML = origHtml || '<span>📊</span> SCARICA EXCEL';
            }
        }
    }
    window.scaricaExcelOrdineSingolo = scaricaExcelOrdineSingolo;

    function buildSupplierExcelFilenameClient(ord) {
        const rawFullName = [ord?.cliente_nome, ord?.cliente_cognome]
            .map((v) => String(v || '').trim())
            .filter(Boolean)
            .join(' ')
            .replace(/[\\/:*?"<>|]/g, '')
            .replace(/\s+/g, ' ')
            .trim();
        const customerLabel = rawFullName || 'Cliente';
        return `Ordine Fornitore ${customerLabel}.xlsx`;
    }

    async function scaricaExcelFornitoreOrdineSingolo(id, btnEl = null) {
        const numId = Number(id);
        if (!Number.isInteger(numId) || numId <= 0) {
            toast('ID ordine singolo non valido.', 'error');
            return;
        }

        const ord = await resolveSingleOrderById(numId);
        const orderNum = ord ? formatOrderNumberDisplay(ord) : `SING-${String(numId).padStart(5, '0')}`;
        const filename = buildSupplierExcelFilenameClient(ord);
        const url = `/api/admin/single-orders/${numId}/excel-fornitore`;

        const origHtml = btnEl ? btnEl.innerHTML : '';
        if (btnEl) {
            btnEl.disabled = true;
            if (btnEl.classList.contains('so-action-icon-btn')) {
                btnEl.innerHTML = `<svg class="w-3.5 h-3.5 animate-spin text-brand-gold" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="3"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v3a5 5 0 00-5 5H4z"></path></svg>`;
            } else {
                btnEl.innerHTML = '<span>⏳</span> EXCEL FORNITORE...';
            }
        }
        toast(`Generazione Excel Fornitore per ${orderNum}...`, 'info');

        try {
            const res = await fetch(url, { headers: getHeaders(false) });
            if (!res.ok) {
                const errJson = await res.json().catch(() => ({}));
                throw new Error(errJson.error || 'Errore generazione file Excel fornitore.');
            }

            const blob = await res.blob();
            const blobUrl = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = blobUrl;
            link.download = filename;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);

            toast(`Excel Fornitore "${filename}" scaricato con successo!`, 'success');
        } catch (err) {
            toast(`Errore export Excel Fornitore: ${err.message}`, 'error');
        } finally {
            if (btnEl) {
                btnEl.disabled = false;
                btnEl.innerHTML = origHtml || '<span>📊</span> EXCEL FORNITORE';
            }
        }
    }
    window.scaricaExcelFornitoreOrdineSingolo = scaricaExcelFornitoreOrdineSingolo;

    // =========================================================================
    // 1. CARICAMENTO & RENDERING ORDINI SINGOLI + STATISTICHE ESCLUSIVE
    // =========================================================================
    async function caricaSezioneOrdiniSingoli() {
        await Promise.all([
            caricaClientiSingoli({ silent: true }),
            caricaOrdiniSingoli(),
            caricaStatisticheOrdiniSingoli()
        ]);
    }
    window.caricaSezioneOrdiniSingoli = caricaSezioneOrdiniSingoli;

    async function caricaStatisticheOrdiniSingoli() {
        try {
            const res = await fetch('/api/admin/single-orders/stats', { headers: getHeaders(false) });
            const data = await res.json();
            if (!res.ok || !data.success || !data.stats) return;
            window.singleOrdersStats = data.stats;
            renderStatisticheOrdiniSingoli(data.stats);
        } catch (err) {
            console.warn('Errore caricamento statistiche ordini singoli:', err);
        }
    }
    window.caricaStatisticheOrdiniSingoli = caricaStatisticheOrdiniSingoli;

    function calcolaConteggiOperativiDaLista(list = []) {
        const rows = Array.isArray(list) ? list : [];
        const counts = {
            total_valid: 0,
            paid: 0,
            pending_payment: 0,
            attesa_conferma: 0,
            in_preparazione: 0,
            ordinato_fornitore: 0,
            spedito: 0,
            consegnato: 0,
            canceled: 0,
            refunded: 0
        };

        const seenIds = new Set();
        for (const r of rows) {
            if (!r || typeof r !== 'object') continue;
            const idKey = r.id !== undefined && r.id !== null ? String(r.id) : null;
            if (idKey) {
                if (seenIds.has(idKey)) continue;
                seenIds.add(idKey);
            }

            const rawOrderStatus = String(r.stato_ordine || 'In preparazione').trim();
            const orderStatusLower = rawOrderStatus.toLowerCase();
            const isCanceled =
                orderStatusLower === 'annullato' ||
                orderStatusLower.includes('annullat') ||
                orderStatusLower === 'canceled' ||
                orderStatusLower === 'cancelled';

            const rawPayStatus = String(r.stato_pagamento || 'Da pagare').trim();
            const payLower = rawPayStatus.toLowerCase();
            const isRefunded = payLower === 'rimborso' || payLower.includes('rimbors');

            if (isCanceled) {
                counts.canceled += 1;
                if (isRefunded) counts.refunded += 1;
                continue;
            }
            if (isRefunded) {
                counts.refunded += 1;
                continue;
            }

            // Ordine valido (contato una sola volta)
            counts.total_valid += 1;

            // Conteggio Pagati / Da pagare basato sullo stato di pagamento
            if (payLower === 'pagato' || payLower === 'paid') {
                counts.paid += 1;
            } else {
                counts.pending_payment += 1;
            }

            // Conteggio distribuzione per stato dell'ordine
            if (orderStatusLower === 'in attesa di conferma') {
                counts.attesa_conferma += 1;
            } else if (orderStatusLower === 'in preparazione') {
                counts.in_preparazione += 1;
            } else if (orderStatusLower === 'ordinato al fornitore') {
                counts.ordinato_fornitore += 1;
            } else if (orderStatusLower === 'spedito') {
                counts.spedito += 1;
            } else if (orderStatusLower === 'consegnato') {
                counts.consegnato += 1;
            }
        }

        return counts;
    }
    window.calcolaConteggiOperativiDaLista = calcolaConteggiOperativiDaLista;

    function renderStatisticheOrdiniSingoli(st = null) {
        const setTxt = (id, val) => {
            const el = document.getElementById(id);
            if (el) el.textContent = String(val);
        };

        const hasLoadedOrdersList = Array.isArray(window.singleOrdersList) && window.singleOrdersList.length > 0;
        let counts;

        if (hasLoadedOrdersList) {
            counts = calcolaConteggiOperativiDaLista(window.singleOrdersList);
        } else if (st && typeof st === 'object') {
            const byStatus = st.by_order_status || {};
            const paidObj = st.by_payment_status?.pagati || { count: 0 };
            const pendingObj = st.by_payment_status?.in_attesa_pagamento || { count: 0 };
            counts = {
                total_valid: Number(st.active_count || 0),
                paid: Number(paidObj.count || 0),
                pending_payment: Number(pendingObj.count || 0),
                attesa_conferma: Number(byStatus['In attesa di conferma'] || 0),
                in_preparazione: Number(st.in_preparazione_count ?? byStatus['In preparazione'] ?? 0),
                ordinato_fornitore: Number(byStatus['Ordinato al fornitore'] || 0),
                spedito: Number(byStatus['Spedito'] || 0),
                consegnato: Number(byStatus['Consegnato'] || 0),
                canceled: Number(st.canceled_count || 0),
                refunded: Number(st.refunded_count || 0)
            };
        } else {
            counts = calcolaConteggiOperativiDaLista([]);
        }

        setTxt('so-stat-total-valid', counts.total_valid);
        setTxt('so-stat-pay-paid-count', counts.paid);
        setTxt('so-stat-pay-pending-count', counts.pending_payment);
        setTxt('so-stat-st-attesa', counts.attesa_conferma);
        setTxt('so-stat-st-preparazione', counts.in_preparazione);
        setTxt('so-stat-st-fornitore', counts.ordinato_fornitore);
        setTxt('so-stat-st-spedito', counts.spedito);
        setTxt('so-stat-st-consegnato', counts.consegnato);

        const excludedBadge = document.getElementById('so-stats-excluded-badge');
        if (excludedBadge) {
            if (counts.canceled > 0 || counts.refunded > 0) {
                const parts = [];
                if (counts.canceled > 0) parts.push(`${counts.canceled} annullat${counts.canceled === 1 ? 'o' : 'i'}`);
                if (counts.refunded > 0) parts.push(`${counts.refunded} rimborsat${counts.refunded === 1 ? 'o' : 'i'}`);
                excludedBadge.textContent = `Esclusi dal totale: ${parts.join(' • ')}`;
                excludedBadge.classList.remove('hidden');
            } else {
                excludedBadge.textContent = '';
                excludedBadge.classList.add('hidden');
            }
        }
    }
    window.renderStatisticheOrdiniSingoli = renderStatisticheOrdiniSingoli;

    async function caricaOrdiniSingoli() {
        const tbody = document.getElementById('single-orders-table-body');
        if (tbody) {
            tbody.innerHTML = `<tr><td colspan="5" class="px-6 py-12 text-center text-white/40 text-xs">Caricamento ordini singoli in corso...</td></tr>`;
        }
        try {
            const res = await fetch('/api/admin/single-orders', { headers: getHeaders(false) });
            const data = await res.json();
            if (!res.ok || !data.success) {
                setSystemAlert(
                    'single-orders-system-alert',
                    'single-orders-system-alert-text',
                    `<strong>Impossibile caricare gli ordini singoli:</strong> ${esc(data.error || 'Errore sconosciuto')}`
                );
                if (tbody) {
                    tbody.innerHTML = `<tr><td colspan="5" class="px-6 py-12 text-center text-rose-400 text-xs font-bold">${esc(data.error || 'Errore caricamento')}</td></tr>`;
                }
                return;
            }
            setSystemAlert('single-orders-system-alert', 'single-orders-system-alert-text', '');
            window.singleOrdersList = Array.isArray(data.orders) ? data.orders : [];
            renderOrdiniSingoli();
            renderStatisticheOrdiniSingoli(window.singleOrdersStats);
        } catch (err) {
            setSystemAlert(
                'single-orders-system-alert',
                'single-orders-system-alert-text',
                `<strong>Errore di rete:</strong> ${esc(err.message)}`
            );
        }
    }
    window.caricaOrdiniSingoli = caricaOrdiniSingoli;

    function renderOrdiniSingoli() {
        const tbody = document.getElementById('single-orders-table-body');
        if (!tbody) return;

        const q = (document.getElementById('single-orders-search')?.value || '').trim().toLowerCase();
        const fOrig = document.getElementById('single-orders-filter-origine')?.value || 'ALL';
        const fStato = document.getElementById('single-orders-filter-stato')?.value || 'all';
        const fPag = document.getElementById('single-orders-filter-pagamento')?.value || 'all';
        const fForn = document.getElementById('single-orders-filter-fornitore')?.value || 'all';

        let list = Array.isArray(window.singleOrdersList) ? [...window.singleOrdersList] : [];
        if (fOrig !== 'ALL') list = list.filter((o) => String(o.origine || '').toUpperCase() === fOrig);
        if (fStato !== 'all') list = list.filter((o) => String(o.stato_ordine || '') === fStato);
        if (fPag !== 'all') list = list.filter((o) => String(o.stato_pagamento || '') === fPag);
        if (fForn !== 'all') list = list.filter((o) => String(o.fornitore_id || 1) === fForn);
        if (q) {
            list = list.filter((o) => {
                const hay = [
                    formatOrderNumberDisplay(o),
                    o.cliente_nome,
                    o.cliente_cognome,
                    o.cliente_telefono,
                    o.instagram,
                    o.citta,
                    o.squadra,
                    o.tracking_code,
                    o.source_order_id ? `#${o.source_order_id}` : ''
                ]
                    .filter(Boolean)
                    .join(' ')
                    .toLowerCase();
                return hay.includes(q);
            });
        }

        if (list.length === 0) {
            tbody.innerHTML = `<tr><td colspan="5" class="px-6 py-12 text-center text-white/40 text-xs font-medium">Nessun ordine singolo trovato con i filtri correnti.</td></tr>`;
            return;
        }

        tbody.innerHTML = list
            .map((ord) => {
                const numLabel = formatOrderNumberDisplay(ord);
                const fullName = `${ord.cliente_nome || ''} ${ord.cliente_cognome || ''}`.trim() || 'Cliente';
                const profitVal = resolveSingleOrderProfitEur(ord);
                const profitHtml = profitVal === null
                    ? `<span class="text-xs font-medium text-white/35 font-mono tabular-nums" title="Costi fornitore non inseriti">—</span>`
                    : `<span class="text-sm font-bold ${profitVal >= 0 ? 'text-emerald-400/90' : 'text-rose-400/90'} font-mono tabular-nums">${fmtEur(profitVal)}</span>`;

                return `
                <tr class="hover:bg-white/[0.03] transition-colors">
                    <td class="px-6 py-4 align-middle whitespace-nowrap">
                        <span class="text-xs font-bold text-brand-gold font-mono tracking-wide">${esc(numLabel)}</span>
                    </td>
                    <td class="px-6 py-4 align-middle">
                        <span class="text-sm font-semibold text-white tracking-tight">${esc(fullName)}</span>
                    </td>
                    <td class="px-6 py-4 align-middle whitespace-nowrap">
                        <span class="text-sm font-extrabold text-white font-mono tabular-nums">${fmtEur(ord.totale_eur)}</span>
                    </td>
                    <td class="px-6 py-4 align-middle whitespace-nowrap">
                        ${profitHtml}
                    </td>
                    <td class="px-6 py-4 align-middle text-right">
                        <div class="inline-flex flex-wrap items-center justify-end gap-1.5 ml-auto">
                            <button type="button" onclick="scaricaExcelOrdineSingolo(${Number(ord.id)}, this)" class="so-action-icon-btn h-7 px-2.5 inline-flex items-center justify-center gap-1.5 rounded-md bg-[#161616] hover:bg-[#222222] text-white/85 hover:text-brand-gold border border-white/10 hover:border-brand-gold/40 text-[11px] font-medium leading-none whitespace-nowrap transition-colors cursor-pointer" title="Excel cliente" aria-label="Excel cliente">
                                <svg class="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8">
                                    <path stroke-linecap="round" stroke-linejoin="round" d="M12 10v6m0 0l-3-3m3 3l3-3M6 20h12a2 2 0 002-2V8l-6-6H6a2 2 0 00-2 2v14a2 2 0 002 2z" />
                                </svg>
                                <span>Excel cliente</span>
                            </button>
                            <button type="button" onclick="scaricaExcelFornitoreOrdineSingolo(${Number(ord.id)}, this)" class="so-action-icon-btn h-7 px-2.5 inline-flex items-center justify-center gap-1.5 rounded-md bg-[#161616] hover:bg-[#222222] text-white/85 hover:text-brand-gold border border-white/10 hover:border-brand-gold/40 text-[11px] font-medium leading-none whitespace-nowrap transition-colors cursor-pointer" title="Excel fornitore" aria-label="Excel fornitore">
                                <svg class="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8">
                                    <path stroke-linecap="round" stroke-linejoin="round" d="M12 10v6m0 0l-3-3m3 3l3-3M6 20h12a2 2 0 002-2V8l-6-6H6a2 2 0 00-2 2v14a2 2 0 002 2z" />
                                </svg>
                                <span>Excel fornitore</span>
                            </button>
                            <button type="button" onclick="copiaDatiSpedizioneOrdineSingolo(${Number(ord.id)}, this)" class="so-action-icon-btn h-7 px-2.5 inline-flex items-center justify-center gap-1.5 rounded-md bg-[#161616] hover:bg-[#222222] text-white/85 hover:text-brand-gold border border-white/10 hover:border-brand-gold/40 text-[11px] font-medium leading-none whitespace-nowrap transition-colors cursor-pointer" title="Copia dati spedizione" aria-label="Copia spedizione">
                                <svg class="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8">
                                    <path stroke-linecap="round" stroke-linejoin="round" d="M8 5H6a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2v-1M8 5a2 2 0 002 2h2a2 2 0 002-2M8 5a2 2 0 012-2h2a2 2 0 012 2m0 0h2a2 2 0 012 2v3m2 4H10m0 0l3-3m-3 3l3 3" />
                                </svg>
                                <span>Copia spedizione</span>
                            </button>
                            <button type="button" onclick="apriModalOrdineSingolo(${Number(ord.id)})" class="so-action-icon-btn h-7 px-2.5 inline-flex items-center justify-center gap-1.5 rounded-md bg-[#161616] hover:bg-[#222222] text-brand-gold/90 hover:text-brand-gold border border-brand-gold/25 hover:border-brand-gold/50 text-[11px] font-medium leading-none whitespace-nowrap transition-colors cursor-pointer" title="Modifica" aria-label="Modifica">
                                <svg class="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8">
                                    <path stroke-linecap="round" stroke-linejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                                </svg>
                                <span>Modifica</span>
                            </button>
                            <button type="button" onclick="eliminaOrdineSingolo(${Number(ord.id)}, '${esc(numLabel)}')" class="so-action-icon-btn h-7 px-2.5 inline-flex items-center justify-center gap-1.5 rounded-md bg-[#161616] hover:bg-rose-950/30 text-rose-400/75 hover:text-rose-300 border border-rose-500/20 hover:border-rose-500/35 text-[11px] font-medium leading-none whitespace-nowrap transition-colors cursor-pointer" title="Elimina" aria-label="Elimina">
                                <svg class="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8">
                                    <path stroke-linecap="round" stroke-linejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                                </svg>
                                <span>Elimina</span>
                            </button>
                        </div>
                    </td>
                </tr>`;
            })
            .join('');
    }
    window.renderOrdiniSingoli = renderOrdiniSingoli;

    async function aggiornaStatoRapidoOrdineSingolo(id, field, val) {
        try {
            const res = await fetch(`/api/admin/single-orders/${Number(id)}/status`, {
                method: 'PATCH',
                headers: getHeaders(true),
                body: JSON.stringify({ [field]: val })
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                toast(data.error || 'Errore aggiornamento stato', 'error');
                await caricaOrdiniSingoli();
                return;
            }
            const idx = window.singleOrdersList.findIndex((o) => Number(o.id) === Number(id));
            if (idx !== -1 && data.order) {
                window.singleOrdersList[idx] = { ...window.singleOrdersList[idx], ...data.order };
            }
            renderOrdiniSingoli();
            caricaStatisticheOrdiniSingoli();
            toast('Stato ordine singolo aggiornato!', 'success');
        } catch (err) {
            toast(`Errore: ${err.message}`, 'error');
        }
    }
    window.aggiornaStatoRapidoOrdineSingolo = aggiornaStatoRapidoOrdineSingolo;

    function clearSingleOrderLinkFlagsInList(list, deletedSingleId, deletedSourceOrderId = null) {
        if (!Array.isArray(list)) return false;
        let changed = false;
        for (const ord of list) {
            if (!ord || typeof ord !== 'object') continue;
            const matchBySingle = Number(ord.single_order_id) === Number(deletedSingleId);
            const matchBySource = deletedSourceOrderId && Number(ord.id) === Number(deletedSourceOrderId);
            if (matchBySingle || matchBySource) {
                delete ord.is_converted_to_single;
                delete ord.single_order_id;
                delete ord.single_order_number;
                changed = true;
            }
        }
        return changed;
    }

    function syncOrdiniProdottiAfterSingleDelete(deletedSingleId, deletedSourceOrderId = null) {
        clearSingleOrderLinkFlagsInList(window.gestioneOrdiniList, deletedSingleId, deletedSourceOrderId);
        clearSingleOrderLinkFlagsInList(window.ordini, deletedSingleId, deletedSourceOrderId);
        if (typeof ordini !== 'undefined' && Array.isArray(ordini)) {
            clearSingleOrderLinkFlagsInList(ordini, deletedSingleId, deletedSourceOrderId);
        }
        try {
            const rawCached = localStorage.getItem('sb_admin_cached_orders');
            if (rawCached) {
                const parsed = JSON.parse(rawCached);
                if (clearSingleOrderLinkFlagsInList(parsed, deletedSingleId, deletedSourceOrderId)) {
                    localStorage.setItem('sb_admin_cached_orders', JSON.stringify(parsed));
                }
            }
        } catch (e) {}

        if (typeof window.renderGestioneOrdini === 'function') window.renderGestioneOrdini();
        if (typeof window.renderOrdini === 'function') window.renderOrdini();

        const currentGestId = Number(window.currentGestioneOrderId || 0);
        if (currentGestId > 0) {
            const currentOrd = (window.gestioneOrdiniList || []).find((o) => Number(o.id) === currentGestId) || null;
            if (currentOrd) aggiornaSlotConversioneOrdineModal(currentOrd);
        }
    }

    async function eliminaOrdineSingolo(id, numLabel) {
        if (!window.confirm(`Eliminare definitivamente l'ordine singolo ${numLabel}? L'eventuale ordine originale nel lotto non sarà toccato.`)) {
            return;
        }
        const localItem = (window.singleOrdersList || []).find((o) => Number(o.id) === Number(id)) || null;
        try {
            const res = await fetch(`/api/admin/single-orders/${Number(id)}`, {
                method: 'DELETE',
                headers: getHeaders(false)
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                toast(data.error || 'Errore eliminazione ordine singolo', 'error');
                return;
            }
            const deletedSourceOrderId = data.deleted?.source_order_id ?? localItem?.source_order_id ?? null;
            toast(`Ordine singolo ${numLabel} eliminato.`, 'success');
            syncOrdiniProdottiAfterSingleDelete(id, deletedSourceOrderId);
            await caricaSezioneOrdiniSingoli();
            if (typeof window.caricaGestioneOrdini === 'function') window.caricaGestioneOrdini().catch(() => {});
            if (typeof window.caricaOrdini === 'function') window.caricaOrdini().catch(() => {});
        } catch (err) {
            toast(`Errore: ${err.message}`, 'error');
        }
    }
    window.eliminaOrdineSingolo = eliminaOrdineSingolo;

    async function apriOrdineSingoloCollegato(singleOrderId) {
        if (typeof window.switchTab === 'function') {
            window.switchTab('ordini-singoli');
        }
        if (typeof window.closeGestioneOrdineModal === 'function') {
            const m = document.getElementById('gestione-ordine-modal');
            if (m && !m.classList.contains('hidden')) window.closeGestioneOrdineModal();
        }
        await caricaSezioneOrdiniSingoli();
        if (singleOrderId) {
            await apriModalOrdineSingolo(Number(singleOrderId));
        }
    }
    window.apriOrdineSingoloCollegato = apriOrdineSingoloCollegato;

    // =========================================================================
    // 2. MODAL CREA / MODIFICA ORDINE SINGOLO
    // =========================================================================
    function popolaDropdownClientiOrdineSingolo(selectedId = null) {
        const sel = document.getElementById('so-client-select');
        if (!sel) return;
        const clients = Array.isArray(window.singleOrdersClientsList) ? window.singleOrdersClientsList : [];
        sel.innerHTML = `<option value="">-- Nessuno / Inserimento manuale --</option>` + clients
            .map((c) => {
                const label = `${c.nome || ''} ${c.cognome || ''}`.trim() + (c.telefono ? ` (${c.telefono})` : '') + (c.instagram ? ` • ${c.instagram}` : '');
                return `<option value="${Number(c.id)}" ${Number(selectedId) === Number(c.id) ? 'selected' : ''}>${esc(label)}</option>`;
            })
            .join('');
    }

    function onSelectClienteOrdineSingolo() {
        const sel = document.getElementById('so-client-select');
        const cid = sel && sel.value ? Number(sel.value) : null;
        const createWrap = document.getElementById('so-create-client-wrap');
        const createCb = document.getElementById('so-create-client');
        if (cid) {
            if (createCb) createCb.checked = false;
            if (createWrap) createWrap.classList.add('hidden');
            const cli = (window.singleOrdersClientsList || []).find((c) => Number(c.id) === cid);
            if (cli) {
                const setVal = (id, v) => {
                    const el = document.getElementById(id);
                    if (el && v !== undefined && v !== null) el.value = String(v);
                };
                setVal('so-cliente-nome', cli.nome || '');
                setVal('so-cliente-cognome', cli.cognome || '');
                setVal('so-cliente-telefono', cli.telefono || '');
                setVal('so-instagram', cli.instagram || '');
                setVal('so-indirizzo', cli.indirizzo || '');
                setVal('so-paese', cli.paese || cli.nazione || '');
                setVal('so-cap', cli.cap || '');
                setVal('so-citta', cli.citta || '');
                setVal('so-provincia', cli.provincia || '');
            }
        } else if (!currentEditingSingleOrderId) {
            if (createWrap) createWrap.classList.remove('hidden');
        }
    }
    window.onSelectClienteOrdineSingolo = onSelectClienteOrdineSingolo;

    async function apriModalOrdineSingolo(id = null, prefillClientId = null) {
        if (!Array.isArray(window.singleOrdersClientsList) || window.singleOrdersClientsList.length === 0) {
            await caricaClientiSingoli({ silent: true });
        }

        const modal = document.getElementById('modal-ordine-singolo');
        const titleEl = document.getElementById('modal-so-title');
        const subEl = document.getElementById('modal-so-subtitle');
        const origBadge = document.getElementById('so-origin-badge');
        const createWrap = document.getElementById('so-create-client-wrap');
        const createCb = document.getElementById('so-create-client');

        currentEditingSingleOrderId = id ? Number(id) : null;

        let orderData = null;
        if (currentEditingSingleOrderId) {
            orderData = (window.singleOrdersList || []).find((o) => Number(o.id) === currentEditingSingleOrderId) || null;
            if (!orderData) {
                try {
                    const res = await fetch(`/api/admin/single-orders/${currentEditingSingleOrderId}`, { headers: getHeaders(false) });
                    const data = await res.json();
                    if (res.ok && data.success) orderData = data.order;
                } catch (e) {}
            }
        }

        const setVal = (elId, val) => {
            const el = document.getElementById(elId);
            if (el) el.value = val ?? '';
        };

        if (orderData) {
            currentEditingSingleOrderOrigine = orderData.origine || 'MANUALE';
            const numDisp = formatOrderNumberDisplay(orderData);
            if (titleEl) titleEl.innerHTML = `<span>🧾</span> Modifica Ordine Singolo <span class="text-brand-gold font-mono">${esc(numDisp)}</span>`;
            if (subEl) {
                subEl.textContent = orderData.source_order_id
                    ? `Convertito dall'ordine a lotto #${orderData.source_order_id} (l'ordine originale resta invariato).`
                    : 'Modifica dati cliente, articoli, stato, costi e tracking individuale.';
            }
            if (origBadge) origBadge.textContent = currentEditingSingleOrderOrigine;
            if (createWrap) createWrap.classList.add('hidden');
            if (createCb) createCb.checked = false;

            popolaDropdownClientiOrdineSingolo(orderData.client_id);
            setVal('so-cliente-nome', orderData.cliente_nome || '');
            setVal('so-cliente-cognome', orderData.cliente_cognome || '');
            setVal('so-cliente-telefono', orderData.cliente_telefono || '');
            setVal('so-instagram', orderData.instagram || '');
            setVal('so-indirizzo', orderData.indirizzo || '');
            setVal('so-paese', orderData.paese || orderData.nazione || '');
            setVal('so-cap', orderData.cap || '');
            setVal('so-citta', orderData.citta || '');
            setVal('so-provincia', orderData.provincia || '');
            setVal('so-stato-ordine', orderData.stato_ordine || 'In preparazione');
            setVal('so-stato-pagamento', orderData.stato_pagamento || 'Da pagare');
            setVal('so-fornitore-id', String(Number(orderData.fornitore_id) === 2 ? 2 : 1));
            setVal('so-data-ordine', toDatetimeLocalValue(orderData.data_ordine || orderData.created_at));
            setVal('so-tracking-carrier', orderData.tracking_carrier || '');
            setVal('so-tracking-code', orderData.tracking_code || '');
            setVal('so-note-interne', orderData.note_interne || '');

            setVal('so-spedizione-cliente-eur', Number(orderData.spedizione_cliente_eur || 0).toFixed(2));
            setVal('so-sconto-eur', Number(orderData.sconto_eur || 0).toFixed(2));
            setVal('so-cambio-usd-eur', Number(orderData.cambio_usd_eur || 0.92).toFixed(4));
            setVal('so-totale-eur', Number(orderData.totale_eur || 0).toFixed(2));
            setVal('so-costo-prodotti-usd', Number(orderData.costo_prodotti_usd || 0).toFixed(2));
            setVal('so-costo-spedizione-usd', Number(orderData.costo_spedizione_usd || 0).toFixed(2));
            setVal('so-costo-totale-eur', Number(orderData.costo_totale_eur || 0).toFixed(2));
            const resolvedModalProfit = resolveSingleOrderProfitEur(orderData);
            setVal('so-profitto-eur', resolvedModalProfit !== null ? resolvedModalProfit.toFixed(2) : '');

            currentSingleOrderItems = Array.isArray(orderData.carrello)
                ? JSON.parse(JSON.stringify(orderData.carrello))
                : [];
        } else {
            currentEditingSingleOrderOrigine = 'MANUALE';
            if (titleEl) titleEl.innerHTML = `<span>🧾</span> Nuovo Ordine Singolo Manuale`;
            if (subEl) subEl.textContent = 'Numero progressivo SING-xxxxx generato automaticamente su Supabase.';
            if (origBadge) origBadge.textContent = 'MANUALE';
            if (createWrap) createWrap.classList.remove('hidden');
            if (createCb) createCb.checked = !prefillClientId;

            popolaDropdownClientiOrdineSingolo(prefillClientId);
            setVal('so-cliente-nome', '');
            setVal('so-cliente-cognome', '');
            setVal('so-cliente-telefono', '');
            setVal('so-instagram', '');
            setVal('so-indirizzo', '');
            setVal('so-paese', '');
            setVal('so-cap', '');
            setVal('so-citta', '');
            setVal('so-provincia', '');
            setVal('so-stato-ordine', 'In preparazione');
            setVal('so-stato-pagamento', 'Da pagare');
            const activeSup = Number(window.appSettings?.fornitore_attivo || 1) === 2 ? '2' : '1';
            setVal('so-fornitore-id', activeSup);
            setVal('so-data-ordine', toDatetimeLocalValue());
            setVal('so-tracking-carrier', '');
            setVal('so-tracking-code', '');
            setVal('so-note-interne', '');

            const defaultRate = Number(window.appSettings?.cambioValuta?.manual_rate || 0.92);
            setVal('so-spedizione-cliente-eur', '0.00');
            setVal('so-sconto-eur', '0.00');
            setVal('so-cambio-usd-eur', (defaultRate > 0 ? defaultRate : 0.92).toFixed(4));
            setVal('so-totale-eur', '0.00');
            setVal('so-costo-prodotti-usd', '0.00');
            setVal('so-costo-spedizione-usd', '0.00');
            setVal('so-costo-totale-eur', '0.00');
            setVal('so-profitto-eur', '0.00');

            currentSingleOrderItems = [];
            if (prefillClientId) onSelectClienteOrdineSingolo();
        }

        const manCb = document.getElementById('so-manual-pricing');
        if (manCb) manCb.checked = Boolean(orderData);
        onToggleManualPricingOrdineSingolo();
        renderArticoliOrdineSingoloModal();

        const previewBtn = document.getElementById('btn-so-modal-shipping-preview');
        if (previewBtn) {
            previewBtn.classList.toggle('hidden', !Boolean(currentEditingSingleOrderId));
        }

        if (modal) modal.classList.remove('hidden');
    }
    window.apriModalOrdineSingolo = apriModalOrdineSingolo;

    function chiudiModalOrdineSingolo() {
        const modal = document.getElementById('modal-ordine-singolo');
        if (modal) modal.classList.add('hidden');
        const previewBtn = document.getElementById('btn-so-modal-shipping-preview');
        if (previewBtn) previewBtn.classList.add('hidden');
        currentEditingSingleOrderId = null;
        currentSingleOrderItems = [];
    }
    window.chiudiModalOrdineSingolo = chiudiModalOrdineSingolo;

    function onToggleManualPricingOrdineSingolo() {
        const isManual = Boolean(document.getElementById('so-manual-pricing')?.checked);
        ['so-totale-eur', 'so-costo-prodotti-usd', 'so-costo-spedizione-usd', 'so-costo-totale-eur', 'so-profitto-eur'].forEach((id) => {
            const el = document.getElementById(id);
            if (!el) return;
            el.readOnly = !isManual;
            el.classList.toggle('opacity-80', !isManual);
        });
    }
    window.onToggleManualPricingOrdineSingolo = onToggleManualPricingOrdineSingolo;

    function aggiornaProfittoDaInputManuali() {
        const isManual = Boolean(document.getElementById('so-manual-pricing')?.checked);
        if (!isManual) return;
        const prodUsd = parseFloat(document.getElementById('so-costo-prodotti-usd')?.value || '0') || 0;
        const shipUsd = parseFloat(document.getElementById('so-costo-spedizione-usd')?.value || '0') || 0;
        const rate = parseFloat(document.getElementById('so-cambio-usd-eur')?.value || '0.92') || 0.92;
        const totEur = parseFloat(document.getElementById('so-totale-eur')?.value || '0') || 0;
        const costEurInput = document.getElementById('so-costo-totale-eur');
        const profitInput = document.getElementById('so-profitto-eur');
        const costEurVal = costEurInput ? (parseFloat(costEurInput.value) || ((prodUsd + shipUsd) * rate)) : ((prodUsd + shipUsd) * rate);
        if (profitInput) {
            profitInput.value = (totEur - costEurVal).toFixed(2);
        }
    }
    window.aggiornaProfittoDaInputManuali = aggiornaProfittoDaInputManuali;

    function renderArticoliOrdineSingoloModal() {
        const container = document.getElementById('so-items-list');
        if (!container) return;
        if (!Array.isArray(currentSingleOrderItems) || currentSingleOrderItems.length === 0) {
            container.innerHTML = `<div class="p-6 text-center rounded-2xl border border-dashed border-white/15 text-white/50 text-xs">Nessun articolo inserito. Aggiungi articoli dal Catalogo o crea una riga manuale.</div>`;
            return;
        }
        container.innerHTML = currentSingleOrderItems
            .map((it, idx) => {
                const img = it.imgUrl && (/^https?:\/\//i.test(it.imgUrl) || String(it.imgUrl).startsWith('/'))
                    ? it.imgUrl
                    : 'https://placehold.co/80x80/1a1a1a/eab308?text=Kit';
                return `
                <div class="p-3 rounded-2xl bg-[#161616] border border-white/10 space-y-2.5 text-xs">
                    <div class="flex items-start gap-3">
                        <img src="${esc(img)}" alt="" class="w-12 h-12 rounded-xl object-cover border border-white/10 shrink-0">
                        <div class="flex-1 grid grid-cols-1 sm:grid-cols-12 gap-2">
                            <div class="sm:col-span-5">
                                <label class="text-[9px] text-white/50 font-bold uppercase block">Articolo / Squadra</label>
                                <input type="text" value="${esc(it.squadra || '')}" onchange="aggiornaCampoArticoloOrdineSingolo(${idx}, 'squadra', this.value)" class="w-full px-2.5 py-1.5 bg-[#0B0B0B] border border-white/10 rounded-lg text-white font-bold">
                            </div>
                            <div class="sm:col-span-2">
                                <label class="text-[9px] text-white/50 font-bold uppercase block">Taglia</label>
                                <input type="text" value="${esc(it.taglia || 'M')}" onchange="aggiornaCampoArticoloOrdineSingolo(${idx}, 'taglia', this.value)" class="w-full px-2.5 py-1.5 bg-[#0B0B0B] border border-white/10 rounded-lg text-white font-mono">
                            </div>
                            <div class="sm:col-span-2">
                                <label class="text-[9px] text-white/50 font-bold uppercase block">Q.tà</label>
                                <input type="number" min="1" value="${Math.max(1, parseInt(it.quantita, 10) || 1)}" onchange="aggiornaCampoArticoloOrdineSingolo(${idx}, 'quantita', this.value)" class="w-full px-2.5 py-1.5 bg-[#0B0B0B] border border-white/10 rounded-lg text-white font-mono">
                            </div>
                            <div class="sm:col-span-3">
                                <label class="text-[9px] text-white/50 font-bold uppercase block">Prezzo (€)</label>
                                <input type="number" step="0.01" min="0" value="${Number(it.prezzo || 0).toFixed(2)}" onchange="aggiornaCampoArticoloOrdineSingolo(${idx}, 'prezzo', this.value)" class="w-full px-2.5 py-1.5 bg-[#0B0B0B] border border-white/10 rounded-lg text-brand-gold font-black font-mono">
                            </div>
                        </div>
                        <button type="button" onclick="rimuoviArticoloOrdineSingolo(${idx})" class="px-2 py-1 rounded-lg bg-rose-950/50 hover:bg-rose-900/60 text-rose-300 border border-rose-500/30 text-[11px] font-bold cursor-pointer shrink-0">✕</button>
                    </div>
                    <div class="grid grid-cols-1 sm:grid-cols-12 gap-2">
                        <div class="sm:col-span-8">
                            <input type="text" value="${esc(it.infoPerso || it.personalizzazione || '')}" placeholder="Personalizzazione (nome, numero, patch...)" onchange="aggiornaCampoArticoloOrdineSingolo(${idx}, 'infoPerso', this.value)" class="w-full px-2.5 py-1.5 bg-[#0B0B0B] border border-white/10 rounded-lg text-white/90 text-[11px]">
                        </div>
                        <div class="sm:col-span-4">
                            <input type="number" step="0.01" min="0" value="${it.costo_fornitore_unitario_usd !== undefined && it.costo_fornitore_unitario_usd !== '' ? Number(it.costo_fornitore_unitario_usd).toFixed(2) : ''}" placeholder="Costo unit. $ (auto)" onchange="aggiornaCampoArticoloOrdineSingolo(${idx}, 'costo_fornitore_unitario_usd', this.value)" class="w-full px-2.5 py-1.5 bg-[#0B0B0B] border border-white/10 rounded-lg text-white/90 text-[11px] font-mono">
                        </div>
                    </div>
                </div>`;
            })
            .join('');
    }

    function aggiornaCampoArticoloOrdineSingolo(idx, field, val) {
        if (!currentSingleOrderItems[idx]) return;
        if (field === 'quantita') {
            currentSingleOrderItems[idx].quantita = Math.max(1, parseInt(val, 10) || 1);
        } else if (field === 'prezzo') {
            currentSingleOrderItems[idx].prezzo = Math.max(0, parseFloat(String(val).replace(',', '.')) || 0);
        } else if (field === 'costo_fornitore_unitario_usd') {
            const clean = String(val).trim();
            if (!clean) delete currentSingleOrderItems[idx].costo_fornitore_unitario_usd;
            else currentSingleOrderItems[idx].costo_fornitore_unitario_usd = Math.max(0, parseFloat(clean.replace(',', '.')) || 0);
        } else if (field === 'infoPerso') {
            currentSingleOrderItems[idx].infoPerso = String(val || '');
            currentSingleOrderItems[idx].personalizzazione = String(val || '');
        } else {
            currentSingleOrderItems[idx][field] = String(val || '');
        }
        ricalcolaEconomicoOrdineSingolo();
    }
    window.aggiornaCampoArticoloOrdineSingolo = aggiornaCampoArticoloOrdineSingolo;

    function rimuoviArticoloOrdineSingolo(idx) {
        currentSingleOrderItems.splice(idx, 1);
        renderArticoliOrdineSingoloModal();
        ricalcolaEconomicoOrdineSingolo();
    }
    window.rimuoviArticoloOrdineSingolo = rimuoviArticoloOrdineSingolo;

    function aggiungiArticoloManualeOrdineSingolo() {
        currentSingleOrderItems.push({
            squadra: 'Articolo Personalizzato',
            categoria: 'Kit',
            taglia: 'M',
            quantita: 1,
            prezzo: 25.00,
            infoPerso: 'Nessuna',
            personalizzazione: 'Nessuna',
            imgUrl: ''
        });
        renderArticoliOrdineSingoloModal();
        ricalcolaEconomicoOrdineSingolo();
    }
    window.aggiungiArticoloManualeOrdineSingolo = aggiungiArticoloManualeOrdineSingolo;

    function apriCatalogoPerOrdineSingolo() {
        window.__pickerTargetLabel = currentEditingSingleOrderId ? 'Ordine Singolo' : 'Nuovo Ordine Singolo';
        window.__pickerTargetCallback = async (itemPayload) => {
            currentSingleOrderItems.push(itemPayload);
            renderArticoliOrdineSingoloModal();
            await ricalcolaEconomicoOrdineSingolo(true);
        };
        if (typeof window.apriCatalogoPubblicoPerOrdine === 'function') {
            window.apriCatalogoPubblicoPerOrdine();
        } else {
            toast('Catalogo picker non disponibile.', 'error');
        }
    }
    window.apriCatalogoPerOrdineSingolo = apriCatalogoPerOrdineSingolo;

    async function ricalcolaEconomicoOrdineSingolo(forceBackend = false) {
        const isManual = Boolean(document.getElementById('so-manual-pricing')?.checked);
        if (isManual && !forceBackend) {
            aggiornaProfittoDaInputManuali();
            return;
        }
        if (forceBackend && isManual) {
            const cb = document.getElementById('so-manual-pricing');
            if (cb) cb.checked = false;
            onToggleManualPricingOrdineSingolo();
        }

        clearTimeout(pricingCalcTimer);
        pricingCalcTimer = setTimeout(async () => {
            try {
                const payload = {
                    carrello: currentSingleOrderItems,
                    fornitore_id: Number(document.getElementById('so-fornitore-id')?.value || 1),
                    spedizione_cliente_eur: parseFloat(document.getElementById('so-spedizione-cliente-eur')?.value || '0') || 0,
                    sconto_eur: parseFloat(document.getElementById('so-sconto-eur')?.value || '0') || 0,
                    cambio_usd_eur: parseFloat(document.getElementById('so-cambio-usd-eur')?.value || '0') || 0
                };
                const res = await fetch('/api/admin/single-orders/calculate-pricing', {
                    method: 'POST',
                    headers: getHeaders(true),
                    body: JSON.stringify(payload)
                });
                const data = await res.json();
                if (!res.ok || !data.success || !data.financials) return;
                const f = data.financials;
                const setVal = (id, v) => {
                    const el = document.getElementById(id);
                    if (el) el.value = v;
                };
                setVal('so-cambio-usd-eur', Number(f.cambio_usd_eur || 0.92).toFixed(4));
                setVal('so-costo-prodotti-usd', Number(f.costo_prodotti_usd || 0).toFixed(2));
                setVal('so-costo-spedizione-usd', Number(f.costo_spedizione_usd || 0).toFixed(2));
                setVal('so-costo-totale-eur', Number(f.costo_totale_eur || 0).toFixed(2));
                setVal('so-totale-eur', Number(f.totale_eur || 0).toFixed(2));
                setVal('so-profitto-eur', Number(f.profitto_eur || 0).toFixed(2));
            } catch (e) {}
        }, forceBackend ? 0 : 120);
    }
    window.ricalcolaEconomicoOrdineSingolo = ricalcolaEconomicoOrdineSingolo;

    async function salvaOrdineSingolo() {
        const btn = document.getElementById('btn-salva-ordine-singolo');
        const nome = (document.getElementById('so-cliente-nome')?.value || '').trim();
        if (!nome) {
            toast('Inserisci almeno il Nome del cliente.', 'error');
            return;
        }
        const selectedClientId = document.getElementById('so-client-select')?.value || '';
        const createClient = !currentEditingSingleOrderId && !selectedClientId && Boolean(document.getElementById('so-create-client')?.checked);
        const isManualPricing = Boolean(document.getElementById('so-manual-pricing')?.checked);

        const prodUsd = parseFloat(document.getElementById('so-costo-prodotti-usd')?.value || '0') || 0;
        const shipUsd = parseFloat(document.getElementById('so-costo-spedizione-usd')?.value || '0') || 0;

        const payload = {
            client_id: selectedClientId ? Number(selectedClientId) : null,
            create_client: createClient,
            cliente_nome: nome,
            cliente_cognome: (document.getElementById('so-cliente-cognome')?.value || '').trim(),
            cliente_telefono: (document.getElementById('so-cliente-telefono')?.value || '').trim(),
            instagram: (document.getElementById('so-instagram')?.value || '').trim(),
            indirizzo: (document.getElementById('so-indirizzo')?.value || '').trim(),
            paese: (document.getElementById('so-paese')?.value || '').trim(),
            cap: (document.getElementById('so-cap')?.value || '').trim(),
            citta: (document.getElementById('so-citta')?.value || '').trim(),
            provincia: (document.getElementById('so-provincia')?.value || '').trim().toUpperCase(),
            stato_ordine: document.getElementById('so-stato-ordine')?.value || 'In preparazione',
            stato_pagamento: document.getElementById('so-stato-pagamento')?.value || 'Da pagare',
            fornitore_id: Number(document.getElementById('so-fornitore-id')?.value || 1),
            data_ordine: document.getElementById('so-data-ordine')?.value ? new Date(document.getElementById('so-data-ordine').value).toISOString() : undefined,
            tracking_carrier: (document.getElementById('so-tracking-carrier')?.value || '').trim(),
            tracking_code: (document.getElementById('so-tracking-code')?.value || '').trim(),
            note_interne: (document.getElementById('so-note-interne')?.value || '').trim(),
            carrello: currentSingleOrderItems,
            spedizione_cliente_eur: parseFloat(document.getElementById('so-spedizione-cliente-eur')?.value || '0') || 0,
            sconto_eur: parseFloat(document.getElementById('so-sconto-eur')?.value || '0') || 0,
            cambio_usd_eur: parseFloat(document.getElementById('so-cambio-usd-eur')?.value || '0.92') || 0.92,
            manual_pricing: isManualPricing,
            costo_prodotti_usd: prodUsd,
            costo_spedizione_usd: shipUsd,
            costo_totale_usd: Number((prodUsd + shipUsd).toFixed(2)),
            costo_totale_eur: parseFloat(document.getElementById('so-costo-totale-eur')?.value || '0') || 0,
            totale_eur: parseFloat(document.getElementById('so-totale-eur')?.value || '0') || 0,
            profitto_eur: parseFloat(document.getElementById('so-profitto-eur')?.value || '0') || 0
        };

        if (btn) {
            btn.disabled = true;
            btn.textContent = 'Salvataggio...';
        }
        try {
            const url = currentEditingSingleOrderId
                ? `/api/admin/single-orders/${currentEditingSingleOrderId}`
                : '/api/admin/single-orders';
            const method = currentEditingSingleOrderId ? 'PUT' : 'POST';
            const res = await fetch(url, {
                method,
                headers: getHeaders(true),
                body: JSON.stringify(payload)
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                toast(data.error || 'Errore salvataggio ordine singolo', 'error');
                return;
            }
            toast(
                `Ordine singolo ${formatOrderNumberDisplay(data.order)} ${currentEditingSingleOrderId ? 'aggiornato' : 'creato'} con successo!`,
                'success'
            );
            chiudiModalOrdineSingolo();
            await caricaSezioneOrdiniSingoli();
        } catch (err) {
            toast(`Errore: ${err.message}`, 'error');
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.textContent = '💾 Salva Ordine Singolo';
            }
        }
    }
    window.salvaOrdineSingolo = salvaOrdineSingolo;

    // =========================================================================
    // 3. SEZIONE CLIENTI (CRUD & DETTAGLIO STORICO)
    // =========================================================================
    async function caricaClientiSingoli(opts = {}) {
        const tbody = document.getElementById('clients-table-body');
        if (tbody && !opts.silent) {
            tbody.innerHTML = `<tr><td colspan="5" class="px-5 py-10 text-center text-slate-400 text-xs">Caricamento rubrica clienti in corso...</td></tr>`;
        }
        try {
            const res = await fetch('/api/admin/clients', { headers: getHeaders(false) });
            const data = await res.json();
            if (!res.ok || !data.success) {
                if (!opts.silent) {
                    setSystemAlert(
                        'clients-system-alert',
                        'clients-system-alert-text',
                        `<strong>Impossibile caricare la rubrica clienti:</strong> ${esc(data.error || 'Errore sconosciuto')}`
                    );
                }
                return;
            }
            setSystemAlert('clients-system-alert', 'clients-system-alert-text', '');
            window.singleOrdersClientsList = Array.isArray(data.clients) ? data.clients : [];
            renderClientiSingoli();
        } catch (err) {
            if (!opts.silent) {
                setSystemAlert(
                    'clients-system-alert',
                    'clients-system-alert-text',
                    `<strong>Errore di rete:</strong> ${esc(err.message)}`
                );
            }
        }
    }
    window.caricaClientiSingoli = caricaClientiSingoli;

    function renderClientiSingoli() {
        const tbody = document.getElementById('clients-table-body');
        const all = Array.isArray(window.singleOrdersClientsList) ? window.singleOrdersClientsList : [];

        const totalClients = all.length;
        const activeClients = all.filter((c) => Number(c.orders_count || 0) > 0).length;
        const totalSpent = all.reduce((acc, c) => acc + Number(c.total_spent_eur || 0), 0);

        const kTot = document.getElementById('clients-kpi-total');
        const kAct = document.getElementById('clients-kpi-active');
        const kSp = document.getElementById('clients-kpi-spent');
        if (kTot) kTot.textContent = String(totalClients);
        if (kAct) kAct.textContent = String(activeClients);
        if (kSp) kSp.textContent = fmtEur(totalSpent);

        if (!tbody) return;
        const q = (document.getElementById('clients-search')?.value || '').trim().toLowerCase();
        const filtered = q
            ? all.filter((c) => `${c.nome || ''} ${c.cognome || ''} ${c.telefono || ''} ${c.instagram || ''} ${c.citta || ''}`.toLowerCase().includes(q))
            : all;

        if (filtered.length === 0) {
            tbody.innerHTML = `<tr><td colspan="5" class="px-5 py-12 text-center text-slate-400 text-xs font-medium">Nessun cliente trovato.</td></tr>`;
            return;
        }

        tbody.innerHTML = filtered
            .map((c) => {
                const fullName = `${c.nome || ''} ${c.cognome || ''}`.trim() || 'Cliente';
                const addr = [c.indirizzo, c.cap, c.citta, c.provincia ? `(${c.provincia})` : '', c.paese || c.nazione || ''].filter(Boolean).join(' ');
                const waUrl = buildWhatsAppUrl(c.telefono);
                return `
                <tr class="hover:bg-slate-50/70 transition-colors">
                    <td class="px-5 py-4 align-top">
                        <div class="flex flex-col gap-0.5">
                            <span class="text-xs font-black text-slate-900">${esc(fullName)}</span>
                            ${c.note ? `<span class="text-[10px] text-slate-500 line-clamp-2 max-w-[220px]">${esc(c.note)}</span>` : ''}
                        </div>
                    </td>
                    <td class="px-5 py-4 align-top">
                        <div class="flex flex-col gap-0.5">
                            ${c.telefono ? `<span class="text-[11px] font-mono text-slate-700">📞 ${esc(c.telefono)}</span>` : `<span class="text-[11px] text-slate-400">Tel. non inserito</span>`}
                            ${c.instagram ? `<span class="text-[11px] font-semibold text-purple-700">📸 ${esc(c.instagram)}</span>` : ''}
                        </div>
                    </td>
                    <td class="px-5 py-4 align-top">
                        <span class="text-[11px] text-slate-600">${addr ? esc(addr) : '<span class="text-slate-400">Indirizzo non inserito</span>'}</span>
                    </td>
                    <td class="px-5 py-4 align-top">
                        <div class="flex flex-col gap-0.5">
                            <span class="text-xs font-black text-slate-900 font-mono">${Number(c.orders_count || 0)} ordini</span>
                            <span class="text-[11px] font-bold text-emerald-700 font-mono">${fmtEur(c.total_spent_eur || 0)}</span>
                        </div>
                    </td>
                    <td class="px-5 py-4 align-top text-right">
                        <div class="inline-flex items-center gap-1.5 justify-end flex-wrap">
                            ${waUrl ? `<a href="${esc(waUrl)}" target="_blank" rel="noopener noreferrer" class="px-2 py-1.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 rounded-lg text-[10px] font-bold" title="WhatsApp">💬</a>` : ''}
                            <button type="button" onclick="apriDettaglioCliente(${Number(c.id)})" class="px-2.5 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-800 border border-slate-200 rounded-lg text-[10px] font-bold cursor-pointer">
                                👁️ Storico
                            </button>
                            <button type="button" onclick="switchTab('ordini-singoli'); apriModalOrdineSingolo(null, ${Number(c.id)})" class="px-2.5 py-1.5 bg-sky-50 hover:bg-sky-100 text-sky-800 border border-sky-200 rounded-lg text-[10px] font-bold cursor-pointer">
                                ➕ Ordine
                            </button>
                            <button type="button" onclick="apriModalCliente(${Number(c.id)})" class="px-2.5 py-1.5 bg-brand-gold hover:bg-amber-400 text-slate-950 rounded-lg text-[10px] font-bold cursor-pointer">
                                ✏️
                            </button>
                            <button type="button" onclick="eliminaClienteSingolo(${Number(c.id)}, '${esc(fullName)}')" class="px-2 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 rounded-lg text-[10px] font-bold cursor-pointer">
                                🗑️
                            </button>
                        </div>
                    </td>
                </tr>`;
            })
            .join('');
    }
    window.renderClientiSingoli = renderClientiSingoli;

    function apriModalCliente(id = null) {
        currentEditingClientId = id ? Number(id) : null;
        const modal = document.getElementById('modal-cliente');
        const title = document.getElementById('modal-cliente-title');
        const cli = currentEditingClientId
            ? (window.singleOrdersClientsList || []).find((c) => Number(c.id) === currentEditingClientId)
            : null;

        if (title) title.textContent = cli ? `✏️ Modifica Cliente: ${cli.nome || ''} ${cli.cognome || ''}`.trim() : '👤 Nuovo Cliente';
        const setVal = (elId, v) => {
            const el = document.getElementById(elId);
            if (el) el.value = v ?? '';
        };
        setVal('cli-nome', cli?.nome || '');
        setVal('cli-cognome', cli?.cognome || '');
        setVal('cli-telefono', cli?.telefono || '');
        setVal('cli-instagram', cli?.instagram || '');
        setVal('cli-indirizzo', cli?.indirizzo || '');
        setVal('cli-paese', cli?.paese || cli?.nazione || '');
        setVal('cli-cap', cli?.cap || '');
        setVal('cli-citta', cli?.citta || '');
        setVal('cli-provincia', cli?.provincia || '');
        setVal('cli-note', cli?.note || '');

        if (modal) modal.classList.remove('hidden');
    }
    window.apriModalCliente = apriModalCliente;

    function chiudiModalCliente() {
        const modal = document.getElementById('modal-cliente');
        if (modal) modal.classList.add('hidden');
        currentEditingClientId = null;
    }
    window.chiudiModalCliente = chiudiModalCliente;

    async function salvaClienteSingolo() {
        const nome = (document.getElementById('cli-nome')?.value || '').trim();
        if (!nome) {
            toast('Il Nome del cliente è obbligatorio.', 'error');
            return;
        }
        const btn = document.getElementById('btn-salva-cliente');
        const payload = {
            nome,
            cognome: (document.getElementById('cli-cognome')?.value || '').trim(),
            telefono: (document.getElementById('cli-telefono')?.value || '').trim(),
            instagram: (document.getElementById('cli-instagram')?.value || '').trim(),
            indirizzo: (document.getElementById('cli-indirizzo')?.value || '').trim(),
            paese: (document.getElementById('cli-paese')?.value || '').trim(),
            cap: (document.getElementById('cli-cap')?.value || '').trim(),
            citta: (document.getElementById('cli-citta')?.value || '').trim(),
            provincia: (document.getElementById('cli-provincia')?.value || '').trim().toUpperCase(),
            note: (document.getElementById('cli-note')?.value || '').trim()
        };

        if (btn) {
            btn.disabled = true;
            btn.textContent = 'Salvataggio...';
        }
        try {
            const url = currentEditingClientId ? `/api/admin/clients/${currentEditingClientId}` : '/api/admin/clients';
            const method = currentEditingClientId ? 'PUT' : 'POST';
            const res = await fetch(url, {
                method,
                headers: getHeaders(true),
                body: JSON.stringify(payload)
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                toast(data.error || 'Errore salvataggio cliente', 'error');
                return;
            }
            toast(`Cliente ${currentEditingClientId ? 'aggiornato' : 'creato'} con successo!`, 'success');
            chiudiModalCliente();
            await caricaClientiSingoli();
        } catch (err) {
            toast(`Errore: ${err.message}`, 'error');
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.textContent = '💾 Salva Cliente';
            }
        }
    }
    window.salvaClienteSingolo = salvaClienteSingolo;

    async function eliminaClienteSingolo(id, nameLabel) {
        if (!window.confirm(`Eliminare il cliente "${nameLabel}" dalla rubrica? Gli ordini singoli associati verranno mantenuti in archivio.`)) {
            return;
        }
        try {
            const res = await fetch(`/api/admin/clients/${Number(id)}`, {
                method: 'DELETE',
                headers: getHeaders(false)
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                toast(data.error || 'Errore eliminazione cliente', 'error');
                return;
            }
            toast(`Cliente "${nameLabel}" eliminato.`, 'success');
            await caricaClientiSingoli();
        } catch (err) {
            toast(`Errore: ${err.message}`, 'error');
        }
    }
    window.eliminaClienteSingolo = eliminaClienteSingolo;

    async function apriDettaglioCliente(clientId) {
        const modal = document.getElementById('modal-cliente-dettaglio');
        const nameEl = document.getElementById('cli-det-name');
        const subEl = document.getElementById('cli-det-sub');
        const bodyEl = document.getElementById('cli-det-body');
        if (!modal || !bodyEl) return;

        bodyEl.innerHTML = `<div class="py-10 text-center text-white/60">Caricamento scheda cliente...</div>`;
        modal.classList.remove('hidden');

        try {
            const res = await fetch(`/api/admin/clients/${Number(clientId)}`, { headers: getHeaders(false) });
            const data = await res.json();
            if (!res.ok || !data.success || !data.client) {
                bodyEl.innerHTML = `<div class="p-4 rounded-xl bg-rose-950/50 border border-rose-500/30 text-rose-200">${esc(data.error || 'Cliente non trovato')}</div>`;
                return;
            }
            const c = data.client;
            const orders = Array.isArray(data.orders) ? data.orders : [];
            const fullName = `${c.nome || ''} ${c.cognome || ''}`.trim() || 'Cliente';
            if (nameEl) nameEl.textContent = `👤 ${fullName}`;
            if (subEl) subEl.textContent = `${c.orders_count || 0} ordini singoli • Totale speso: ${fmtEur(c.total_spent_eur || 0)}`;

            const addr = [c.indirizzo, c.cap, c.citta, c.provincia ? `(${c.provincia})` : '', c.paese || c.nazione || ''].filter(Boolean).join(' ');
            bodyEl.innerHTML = `
                <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div class="bg-[#0B0B0B] border border-white/10 rounded-2xl p-4 space-y-2">
                        <h4 class="text-[11px] font-black uppercase tracking-wider text-brand-gold">Contatti &amp; Spedizione</h4>
                        <div><span class="text-white/50">Telefono:</span> <span class="font-mono font-bold">${esc(c.telefono || 'N/D')}</span></div>
                        <div><span class="text-white/50">Instagram:</span> <span class="font-semibold text-purple-300">${esc(c.instagram || 'N/D')}</span></div>
                        <div><span class="text-white/50">Indirizzo:</span> <span>${esc(addr || 'Non specificato')}</span></div>
                        <div><span class="text-white/50">Paese:</span> <span>${esc(c.paese || c.nazione || 'Non specificato')}</span></div>
                        ${c.note ? `<div class="pt-2 border-t border-white/10 text-white/80">${esc(c.note)}</div>` : ''}
                    </div>
                    <div class="bg-[#0B0B0B] border border-white/10 rounded-2xl p-4 flex flex-col justify-between gap-3">
                        <div class="grid grid-cols-2 gap-3">
                            <div class="p-3 rounded-xl bg-white/5 border border-white/10">
                                <span class="text-[10px] text-white/50 uppercase block">Ordini Singoli</span>
                                <strong class="text-lg font-black font-mono">${Number(c.orders_count || 0)}</strong>
                            </div>
                            <div class="p-3 rounded-xl bg-emerald-950/40 border border-emerald-500/30">
                                <span class="text-[10px] text-emerald-300 uppercase block">Totale Speso</span>
                                <strong class="text-lg font-black font-mono text-emerald-400">${fmtEur(c.total_spent_eur || 0)}</strong>
                            </div>
                        </div>
                        <div class="flex flex-wrap gap-2">
                            <button type="button" onclick="chiudiModalDettaglioCliente(); apriModalCliente(${Number(c.id)})" class="px-3 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-white font-bold cursor-pointer">✏️ Modifica Anagrafica</button>
                            <button type="button" onclick="chiudiModalDettaglioCliente(); switchTab('ordini-singoli'); apriModalOrdineSingolo(null, ${Number(c.id)})" class="px-3 py-2 rounded-xl bg-brand-gold hover:bg-amber-400 text-slate-950 font-black cursor-pointer">➕ Nuovo Ordine per Cliente</button>
                        </div>
                    </div>
                </div>
                <div class="bg-[#0B0B0B] border border-white/10 rounded-2xl p-4 space-y-3">
                    <h4 class="text-[11px] font-black uppercase tracking-wider text-white">Storico Ordini Singoli (${orders.length})</h4>
                    ${orders.length === 0
                        ? `<p class="text-white/50">Nessun ordine singolo associato a questo cliente.</p>`
                        : `<div class="space-y-2">
                            ${orders.map((o) => `
                                <div class="p-3 rounded-xl bg-[#161616] border border-white/10 flex flex-wrap items-center justify-between gap-2">
                                    <div>
                                        <span class="font-mono font-black text-brand-gold">${esc(formatOrderNumberDisplay(o))}</span>
                                        <span class="text-white/50 ml-2 font-mono">${esc(fmtDateIt(o.data_ordine || o.created_at))}</span>
                                        <div class="text-white/90 font-semibold mt-0.5">${esc(o.squadra || 'Articoli vari')}</div>
                                    </div>
                                    <div class="flex items-center gap-3">
                                        <span class="font-mono font-black text-white">${fmtEur(o.totale_eur)}</span>
                                        <span class="px-2 py-0.5 rounded bg-white/10 text-[10px] font-bold">${esc(o.stato_ordine || 'In preparazione')}</span>
                                        <button type="button" onclick="chiudiModalDettaglioCliente(); apriOrdineSingoloCollegato(${Number(o.id)})" class="px-2.5 py-1 rounded-lg bg-brand-gold text-slate-950 font-bold text-[10px] cursor-pointer">Apri</button>
                                    </div>
                                </div>
                            `).join('')}
                        </div>`
                    }
                </div>
            `;
        } catch (err) {
            bodyEl.innerHTML = `<div class="p-4 rounded-xl bg-rose-950/50 border border-rose-500/30 text-rose-200">${esc(err.message)}</div>`;
        }
    }
    window.apriDettaglioCliente = apriDettaglioCliente;

    function chiudiModalDettaglioCliente() {
        const modal = document.getElementById('modal-cliente-dettaglio');
        if (modal) modal.classList.add('hidden');
    }
    window.chiudiModalDettaglioCliente = chiudiModalDettaglioCliente;

    // =========================================================================
    // 4. CONVERSIONE ORDINE A LOTTO -> ORDINE SINGOLO (NON DISTRUTTIVA)
    // =========================================================================
    function aggiornaSlotConversioneOrdineModal(ord) {
        const slot = document.getElementById('gestione-ordine-single-conversion-slot');
        if (!slot || !ord) return;
        if (ord.is_converted_to_single && ord.single_order_id) {
            const singNum = ord.single_order_number || `SING-${String(ord.single_order_id).padStart(5, '0')}`;
            slot.innerHTML = `
                <span class="px-3 py-2 rounded-xl bg-emerald-950/60 border border-emerald-500/40 text-emerald-300 text-xs font-extrabold inline-flex items-center gap-1.5">
                    ✅ Convertito in <span class="font-mono">${esc(singNum)}</span>
                </span>
                <button type="button" onclick="apriOrdineSingoloCollegato(${Number(ord.single_order_id)})" class="px-3.5 py-2 bg-sky-600/25 hover:bg-sky-600/40 text-sky-200 border border-sky-500/40 font-bold text-xs rounded-xl transition-all cursor-pointer">
                    Apri Ordine Singolo ↗
                </button>
            `;
        } else {
            slot.innerHTML = `
                <button type="button" id="btn-gestione-ordine-converti-singolo" onclick="apriModalConvertiOrdineSingolo(${Number(ord.id)})" class="px-4 py-2.5 bg-sky-600/20 hover:bg-sky-600/30 text-sky-300 border border-sky-500/40 font-extrabold text-xs rounded-xl transition-all flex items-center gap-1.5 cursor-pointer">
                    <span>🔁</span> Converti in Ordine Singolo
                </button>
            `;
        }
    }
    window.aggiornaSlotConversioneOrdineModal = aggiornaSlotConversioneOrdineModal;

    async function apriModalConvertiOrdineSingolo(orderId) {
        if (!orderId) {
            toast('ID ordine sorgente non valido.', 'error');
            return;
        }
        currentConversionOrderId = Number(orderId);
        currentConversionPreview = null;

        const modal = document.getElementById('modal-converti-ordine-singolo');
        const badge = document.getElementById('conv-source-order-badge');
        const body = document.getElementById('conv-modal-body');
        const confirmBtn = document.getElementById('btn-conferma-conversione-singolo');

        if (badge) badge.textContent = `#${currentConversionOrderId}`;
        if (body) body.innerHTML = `<div class="py-12 text-center text-white/60">Verifica ordine sorgente su Supabase e preparazione anteprima conversione...</div>`;
        if (confirmBtn) confirmBtn.disabled = true;
        if (modal) modal.classList.remove('hidden');

        try {
            const res = await fetch(`/api/admin/orders/${currentConversionOrderId}/conversion-preview`, {
                headers: getHeaders(false)
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                if (body) {
                    body.innerHTML = `<div class="p-4 rounded-2xl bg-rose-950/60 border border-rose-500/40 text-rose-200 font-semibold">${esc(data.error || 'Impossibile preparare la conversione.')}</div>`;
                }
                return;
            }

            if (data.already_converted && data.existing_single_order) {
                const singNum = data.existing_single_order.order_number || `SING-${String(data.existing_single_order.id).padStart(5, '0')}`;
                if (body) {
                    body.innerHTML = `
                        <div class="p-5 rounded-2xl bg-emerald-950/40 border border-emerald-500/40 space-y-3">
                            <div class="text-sm font-black text-emerald-300">✅ Ordine #${currentConversionOrderId} già convertito</div>
                            <p class="text-white/80">Questo ordine del lotto è già stato convertito nell'ordine singolo <strong class="font-mono text-brand-gold">${esc(singNum)}</strong>. Non è possibile creare un duplicato.</p>
                            <button type="button" onclick="chiudiModalConvertiOrdineSingolo(); apriOrdineSingoloCollegato(${Number(data.existing_single_order.id)})" class="px-4 py-2 bg-brand-gold text-slate-950 font-black rounded-xl cursor-pointer">
                                Apri ${esc(singNum)} ↗
                            </button>
                        </div>
                    `;
                }
                return;
            }

            const p = data.preview || {};
            currentConversionPreview = p;
            const suggested = Array.isArray(data.suggested_clients) ? data.suggested_clients : [];
            currentConversionAllClients = Array.isArray(data.all_clients) ? data.all_clients : [];

            const defaultClientMode = suggested.length > 0 ? 'link_existing' : 'create_new';
            const firstSuggestedId = suggested[0]?.id || '';

            const schemaNotice = data.conversion_schema_ready === false
                ? `<div class="p-3.5 rounded-xl bg-rose-950/60 border border-rose-500/40 text-rose-200 font-semibold">
                    ⚠️ La tabella <code>public.single_orders</code> su Supabase richiede prima l'esecuzione della migrazione additiva <code>supabase_single_orders_conversion_extension.sql</code> (colonne <code>source_order_id</code>, <code>origine</code> e funzione RPC).
                   </div>`
                : '';

            const trackingNotice = p.source_flags?.has_lot_tracking_ignored
                ? `<div class="p-3 rounded-xl bg-amber-950/40 border border-amber-500/30 text-amber-200">
                    ℹ️ Il tracking collettivo del lotto originale <strong>NON</strong> verrà copiato: l'ordine singolo nascerà con tracking individuale vuoto.
                   </div>`
                : '';

            if (body) {
                body.innerHTML = `
                    ${schemaNotice}
                    <div class="p-3.5 rounded-xl bg-sky-950/40 border border-sky-500/30 text-sky-200 flex items-start gap-2.5">
                        <span class="text-base leading-none">🛡️</span>
                        <div><strong>Garanzia non distruttiva:</strong> l'ordine originale <strong>#${currentConversionOrderId}</strong>${p.lotto_id ? ` (Lotto #${Number(p.lotto_id)})` : ''} rimarrà invariato nel sistema Lotti e sarà escluso automaticamente dal doppio conteggio nel Riepilogo Economico Consolidato.</div>
                    </div>
                    ${trackingNotice}

                    <div class="grid grid-cols-1 md:grid-cols-3 gap-3 bg-[#0B0B0B] border border-white/10 rounded-2xl p-4">
                        <div>
                            <span class="text-[10px] text-white/50 uppercase block">Articoli &amp; Fornitore</span>
                            <div class="font-bold text-white mt-0.5">${esc(p.squadra || '--')}</div>
                            <span class="text-[10px] font-mono text-brand-gold">Fornitore F${Number(p.fornitore_id) === 2 ? 2 : 1}</span>
                        </div>
                        <div>
                            <span class="text-[10px] text-white/50 uppercase block">Totali Economici Snapshot</span>
                            <div class="font-mono font-black text-white mt-0.5">Totale: ${fmtEur(p.totale_eur)}</div>
                            <div class="text-[11px] font-mono text-white/70">Costo: ${fmtEur(p.costo_totale_eur)} (${fmtUsd(p.costo_totale_usd)})</div>
                            <div class="text-[11px] font-mono text-emerald-400 font-bold">Profitto: ${fmtEur(p.profitto_eur)}</div>
                        </div>
                        <div class="space-y-2">
                            <div>
                                <label class="text-[10px] text-white/50 uppercase block mb-1">Stato Ordine Singolo</label>
                                <select id="conv-stato-ordine" class="w-full px-2.5 py-1.5 bg-[#161616] border border-white/10 rounded-lg text-white font-bold">
                                    <option value="In attesa di conferma" ${p.stato_ordine === 'In attesa di conferma' ? 'selected' : ''}>In attesa di conferma</option>
                                    <option value="In preparazione" ${p.stato_ordine === 'In preparazione' ? 'selected' : ''}>In preparazione</option>
                                    <option value="Ordinato al fornitore">Ordinato al fornitore</option>
                                    <option value="Spedito">Spedito</option>
                                    <option value="Consegnato">Consegnato</option>
                                    <option value="Annullato" ${p.stato_ordine === 'Annullato' ? 'selected' : ''}>Annullato</option>
                                </select>
                            </div>
                            <div>
                                <label class="text-[10px] text-white/50 uppercase block mb-1">Stato Pagamento</label>
                                <select id="conv-stato-pagamento" class="w-full px-2.5 py-1.5 bg-[#161616] border border-white/10 rounded-lg text-white font-bold">
                                    <option value="Da pagare" ${p.stato_pagamento === 'Da pagare' ? 'selected' : ''}>Da pagare</option>
                                    <option value="Pagato" ${p.stato_pagamento === 'Pagato' ? 'selected' : ''}>Pagato</option>
                                    <option value="Rimborso" ${p.stato_pagamento === 'Rimborso' ? 'selected' : ''}>Rimborso</option>
                                </select>
                            </div>
                        </div>
                    </div>

                    <div class="bg-[#0B0B0B] border border-white/10 rounded-2xl p-4 space-y-3">
                        <h4 class="text-xs font-black uppercase tracking-wider text-brand-gold">Associazione Cliente (Rubrica public.clients)</h4>
                        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
                            <label class="p-2.5 rounded-xl border border-white/10 bg-[#161616] flex items-center gap-2 cursor-pointer">
                                <input type="radio" name="conv-client-mode" value="link_existing" onchange="onChangeConversionClientMode()" ${defaultClientMode === 'link_existing' ? 'checked' : ''}>
                                <span class="font-bold">Collega esistente ${suggested.length > 0 ? `(${suggested.length} match)` : ''}</span>
                            </label>
                            <label class="p-2.5 rounded-xl border border-white/10 bg-[#161616] flex items-center gap-2 cursor-pointer">
                                <input type="radio" name="conv-client-mode" value="create_new" onchange="onChangeConversionClientMode()" ${defaultClientMode === 'create_new' ? 'checked' : ''}>
                                <span class="font-bold">Crea nuovo cliente</span>
                            </label>
                            <label class="p-2.5 rounded-xl border border-white/10 bg-[#161616] flex items-center gap-2 cursor-pointer">
                                <input type="radio" name="conv-client-mode" value="none" onchange="onChangeConversionClientMode()">
                                <span class="font-bold">Nessuno (solo snapshot)</span>
                            </label>
                        </div>

                        <div id="conv-link-existing-wrap" class="${defaultClientMode === 'link_existing' ? '' : 'hidden'}">
                            <select id="conv-client-id" onchange="onSelectConversionExistingClient()" class="w-full px-3 py-2 bg-[#161616] border border-white/10 rounded-xl text-white">
                                <option value="">-- Seleziona cliente dalla rubrica --</option>
                                ${currentConversionAllClients.map((c) => {
                                    const isSug = suggested.some((s) => Number(s.id) === Number(c.id));
                                    const lbl = `${isSug ? '⭐ [Match] ' : ''}${c.nome || ''} ${c.cognome || ''}`.trim() + (c.telefono ? ` (${c.telefono})` : '');
                                    return `<option value="${Number(c.id)}" ${Number(firstSuggestedId) === Number(c.id) ? 'selected' : ''}>${esc(lbl)}</option>`;
                                }).join('')}
                            </select>
                        </div>

                        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
                            <div>
                                <label class="text-[10px] text-white/50 font-bold block mb-1">Nome Cliente *</label>
                                <input type="text" id="conv-cliente-nome" value="${esc(p.cliente_nome || '')}" class="w-full px-3 py-2 bg-[#161616] border border-white/10 rounded-xl text-white">
                            </div>
                            <div>
                                <label class="text-[10px] text-white/50 font-bold block mb-1">Cognome <span class="text-amber-400">(integra se mancante)</span></label>
                                <input type="text" id="conv-cliente-cognome" value="${esc(p.cliente_cognome || '')}" placeholder="Cognome..." class="w-full px-3 py-2 bg-[#161616] border border-white/10 rounded-xl text-white">
                            </div>
                            <div>
                                <label class="text-[10px] text-white/50 font-bold block mb-1">Telefono</label>
                                <input type="text" id="conv-cliente-telefono" value="${esc(p.cliente_telefono || '')}" class="w-full px-3 py-2 bg-[#161616] border border-white/10 rounded-xl text-white font-mono">
                            </div>
                            <div>
                                <label class="text-[10px] text-white/50 font-bold block mb-1">Instagram</label>
                                <input type="text" id="conv-instagram" value="${esc(p.instagram || '')}" placeholder="@username" class="w-full px-3 py-2 bg-[#161616] border border-white/10 rounded-xl text-white">
                            </div>
                        </div>
                        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
                            <div class="sm:col-span-2">
                                <label class="text-[10px] text-white/50 font-bold block mb-1">Indirizzo di spedizione individuale</label>
                                <input type="text" id="conv-indirizzo" value="${esc(p.indirizzo || '')}" placeholder="Via / Piazza..." class="w-full px-3 py-2 bg-[#161616] border border-white/10 rounded-xl text-white">
                            </div>
                            <div>
                                <label class="text-[10px] text-white/50 font-bold block mb-1">Paese</label>
                                <input type="text" id="conv-paese" value="${esc(p.paese || p.nazione || '')}" placeholder="Es. Italia" class="w-full px-3 py-2 bg-[#161616] border border-white/10 rounded-xl text-white">
                            </div>
                        </div>
                        <div class="grid grid-cols-3 gap-2">
                            <input type="text" id="conv-cap" value="${esc(p.cap || '')}" placeholder="CAP" class="w-full px-3 py-2 bg-[#161616] border border-white/10 rounded-xl text-white font-mono">
                            <input type="text" id="conv-citta" value="${esc(p.citta || '')}" placeholder="Città" class="w-full px-3 py-2 bg-[#161616] border border-white/10 rounded-xl text-white">
                            <input type="text" id="conv-provincia" value="${esc(p.provincia || '')}" placeholder="Prov." maxlength="10" class="w-full px-3 py-2 bg-[#161616] border border-white/10 rounded-xl text-white uppercase font-mono">
                        </div>
                        <div>
                            <label class="text-[10px] text-white/50 font-bold block mb-1">Note Interne</label>
                            <textarea id="conv-note-interne" rows="2" class="w-full p-2.5 bg-[#161616] border border-white/10 rounded-xl text-white">${esc(p.note_interne || '')}</textarea>
                        </div>
                    </div>
                `;
            }

            if (defaultClientMode === 'link_existing' && firstSuggestedId) {
                onSelectConversionExistingClient();
            }
            if (confirmBtn) {
                confirmBtn.disabled = data.conversion_schema_ready === false;
            }
        } catch (err) {
            if (body) {
                body.innerHTML = `<div class="p-4 rounded-2xl bg-rose-950/60 border border-rose-500/40 text-rose-200">${esc(err.message)}</div>`;
            }
        }
    }
    window.apriModalConvertiOrdineSingolo = apriModalConvertiOrdineSingolo;

    function onChangeConversionClientMode() {
        const mode = document.querySelector('input[name="conv-client-mode"]:checked')?.value || 'none';
        const wrap = document.getElementById('conv-link-existing-wrap');
        if (wrap) wrap.classList.toggle('hidden', mode !== 'link_existing');
    }
    window.onChangeConversionClientMode = onChangeConversionClientMode;

    function onSelectConversionExistingClient() {
        const cid = Number(document.getElementById('conv-client-id')?.value || 0);
        if (!cid) return;
        const c = currentConversionAllClients.find((x) => Number(x.id) === cid);
        if (!c) return;
        const fillIfEmpty = (id, val) => {
            const el = document.getElementById(id);
            if (el && val && !el.value.trim()) el.value = String(val);
        };
        const overwrite = (id, val) => {
            const el = document.getElementById(id);
            if (el && val) el.value = String(val);
        };
        overwrite('conv-cliente-nome', c.nome || '');
        overwrite('conv-cliente-cognome', c.cognome || '');
        fillIfEmpty('conv-cliente-telefono', c.telefono || '');
        overwrite('conv-instagram', c.instagram || '');
        overwrite('conv-indirizzo', c.indirizzo || '');
        overwrite('conv-paese', c.paese || c.nazione || '');
        overwrite('conv-cap', c.cap || '');
        overwrite('conv-citta', c.citta || '');
        overwrite('conv-provincia', c.provincia || '');
    }
    window.onSelectConversionExistingClient = onSelectConversionExistingClient;

    function chiudiModalConvertiOrdineSingolo() {
        const modal = document.getElementById('modal-converti-ordine-singolo');
        if (modal) modal.classList.add('hidden');
        currentConversionOrderId = null;
        currentConversionPreview = null;
    }
    window.chiudiModalConvertiOrdineSingolo = chiudiModalConvertiOrdineSingolo;

    async function confermaConversioneOrdineSingolo() {
        if (!currentConversionOrderId) return;
        const mode = document.querySelector('input[name="conv-client-mode"]:checked')?.value || 'none';
        const clientId = mode === 'link_existing' ? Number(document.getElementById('conv-client-id')?.value || 0) : null;
        if (mode === 'link_existing' && !clientId) {
            toast('Seleziona un cliente esistente oppure scegli "Crea nuovo cliente" / "Nessuno".', 'error');
            return;
        }

        const btn = document.getElementById('btn-conferma-conversione-singolo');
        if (btn) {
            btn.disabled = true;
            btn.textContent = 'Conversione in corso...';
        }

        try {
            const payload = {
                client_mode: mode,
                client_id: clientId,
                overrides: {
                    cliente_nome: (document.getElementById('conv-cliente-nome')?.value || '').trim(),
                    cliente_cognome: (document.getElementById('conv-cliente-cognome')?.value || '').trim(),
                    cliente_telefono: (document.getElementById('conv-cliente-telefono')?.value || '').trim(),
                    instagram: (document.getElementById('conv-instagram')?.value || '').trim(),
                    indirizzo: (document.getElementById('conv-indirizzo')?.value || '').trim(),
                    paese: (document.getElementById('conv-paese')?.value || '').trim(),
                    cap: (document.getElementById('conv-cap')?.value || '').trim(),
                    citta: (document.getElementById('conv-citta')?.value || '').trim(),
                    provincia: (document.getElementById('conv-provincia')?.value || '').trim().toUpperCase(),
                    stato_ordine: document.getElementById('conv-stato-ordine')?.value || 'In preparazione',
                    stato_pagamento: document.getElementById('conv-stato-pagamento')?.value || 'Da pagare',
                    note_interne: (document.getElementById('conv-note-interne')?.value || '').trim()
                }
            };

            const res = await fetch(`/api/admin/orders/${currentConversionOrderId}/convert-to-single`, {
                method: 'POST',
                headers: getHeaders(true),
                body: JSON.stringify(payload)
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                toast(data.error || 'Conversione non riuscita', 'error');
                if (data.already_converted && data.single_order_id) {
                    await apriModalConvertiOrdineSingolo(currentConversionOrderId);
                }
                return;
            }

            const newSingle = data.single_order;
            const newNum = formatOrderNumberDisplay(newSingle);
            toast(`Ordine #${currentConversionOrderId} convertito in ${newNum}! L'ordine nel lotto è rimasto intatto.`, 'success');

            // Aggiorna localmente l'ordine nella lista Gestione Ordini e Ordini Prodotti
            const updateFlag = (list) => {
                if (!Array.isArray(list)) return;
                const found = list.find((o) => Number(o.id) === Number(currentConversionOrderId));
                if (found && newSingle) {
                    found.is_converted_to_single = true;
                    found.single_order_id = newSingle.id;
                    found.single_order_number = newNum;
                }
            };
            updateFlag(window.gestioneOrdiniList);
            updateFlag(window.ordini);
            if (typeof ordini !== 'undefined' && Array.isArray(ordini)) {
                updateFlag(ordini);
            }

            if (typeof window.renderGestioneOrdini === 'function') window.renderGestioneOrdini();
            if (typeof window.renderOrdini === 'function') window.renderOrdini();

            if (Number(window.currentGestioneOrderId) === Number(currentConversionOrderId)) {
                const currentOrd = (window.gestioneOrdiniList || []).find((o) => Number(o.id) === Number(currentConversionOrderId));
                if (currentOrd) aggiornaSlotConversioneOrdineModal(currentOrd);
            }

            caricaStatisticheOrdiniSingoli();
            chiudiModalConvertiOrdineSingolo();
        } catch (err) {
            toast(`Errore: ${err.message}`, 'error');
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.textContent = '🔁 Conferma Conversione';
            }
        }
    }
    window.confermaConversioneOrdineSingolo = confermaConversioneOrdineSingolo;
})();
