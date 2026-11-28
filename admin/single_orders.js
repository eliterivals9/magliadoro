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

    function renderStatisticheOrdiniSingoli(st) {
        if (!st) return;
        const setTxt = (id, val) => {
            const el = document.getElementById(id);
            if (el) el.textContent = val;
        };

        const totalCount = Number(st.total_count || 0);
        const activeCount = Number(st.active_count || 0);
        const canceledCount = Number(st.canceled_count || 0);
        const refundedCount = Number(st.refunded_count || 0);
        const excludedCount = Math.max(0, totalCount - activeCount);

        setTxt('so-stats-scope-badge', `${activeCount} validi • ${excludedCount} annullati/rimborsati`);
        setTxt('so-stat-total-count', String(totalCount));
        setTxt('so-stat-active-pill', `${activeCount} validi`);
        setTxt('so-stat-total-sub', `${canceledCount} annullati • ${refundedCount} rimborsi`);

        const paidObj = st.by_payment_status?.pagati || { count: 0, totale_eur: 0 };
        const pendingObj = st.by_payment_status?.in_attesa_pagamento || { count: 0, totale_eur: 0 };
        const refundObj = st.by_payment_status?.rimborsi || { count: 0, totale_eur: 0 };

        setTxt('so-stat-revenue', fmtEur(st.fatturato_eur));
        setTxt(
            'so-stat-revenue-sub',
            `Incassato: ${fmtEur(paidObj.totale_eur)} • Da incassare: ${fmtEur(pendingObj.totale_eur)}`
        );

        setTxt('so-stat-costs', fmtEur(st.costi_eur));
        setTxt('so-stat-costs-sub', `Su ${activeCount} ordini validi (costo_totale_eur)`);

        const profitEl = document.getElementById('so-stat-profit');
        if (profitEl) {
            const profVal = Number(st.profitto_eur || 0);
            profitEl.textContent = fmtEur(profVal);
            profitEl.classList.toggle('text-emerald-400', profVal >= 0);
            profitEl.classList.toggle('text-rose-400', profVal < 0);
        }
        setTxt('so-stat-margin-badge', `${Number(st.margin_pct || 0).toFixed(1).replace('.', ',')}%`);

        const byStatus = st.by_order_status || {};
        setTxt('so-stat-status-prep', String(st.in_preparazione_count ?? byStatus['In preparazione'] ?? 0));
        setTxt('so-stat-status-shipped', String(st.spediti_completati_count ?? ((byStatus['Spedito'] || 0) + (byStatus['Consegnato'] || 0))));

        setTxt('so-stat-st-attesa', String(byStatus['In attesa di conferma'] || 0));
        setTxt('so-stat-st-preparazione', String(byStatus['In preparazione'] || 0));
        setTxt('so-stat-st-fornitore', String(byStatus['Ordinato al fornitore'] || 0));
        setTxt('so-stat-st-spedito', String(byStatus['Spedito'] || 0));
        setTxt('so-stat-st-consegnato', String(byStatus['Consegnato'] || 0));
        setTxt('so-stat-st-annullato', String(byStatus['Annullato'] || 0));

        const extraBox = document.getElementById('so-stat-order-status-extra');
        if (extraBox) {
            const extraEntries = Object.entries(byStatus.other || {}).filter(([, cnt]) => Number(cnt) > 0);
            if (extraEntries.length > 0) {
                extraBox.innerHTML = extraEntries
                    .map(([label, cnt]) => `<div class="flex items-center justify-between"><span>${esc(label)}</span><strong class="font-mono text-white">${Number(cnt)}</strong></div>`)
                    .join('');
                extraBox.classList.remove('hidden');
            } else {
                extraBox.innerHTML = '';
                extraBox.classList.add('hidden');
            }
        }

        setTxt('so-stat-pay-paid-count', String(paidObj.count || 0));
        setTxt('so-stat-pay-paid-eur', fmtEur(paidObj.totale_eur));
        setTxt('so-stat-pay-pending-count', String(pendingObj.count || 0));
        setTxt('so-stat-pay-pending-eur', fmtEur(pendingObj.totale_eur));
        setTxt('so-stat-pay-refund-count', String(refundObj.count || 0));
        setTxt('so-stat-pay-refund-eur', fmtEur(refundObj.totale_eur));

        const conv = st.by_origin?.LOTTO_CONVERTITO || {};
        const man = st.by_origin?.MANUALE || {};
        const site = st.by_origin?.SITO || {};

        setTxt('so-stat-orig-conv-count', `${Number(conv.active_count || 0)} validi`);
        setTxt('so-stat-orig-conv-rev', fmtEur(conv.fatturato_eur));
        setTxt('so-stat-orig-conv-sub', `${Number(conv.total_count || 0)} totali • Profitto: ${fmtEur(conv.profitto_eur)}`);

        setTxt('so-stat-orig-manual-count', `${Number(man.active_count || 0)} validi`);
        setTxt('so-stat-orig-manual-rev', fmtEur(man.fatturato_eur));
        setTxt('so-stat-orig-manual-sub', `${Number(man.total_count || 0)} totali • Profitto: ${fmtEur(man.profitto_eur)}`);

        const siteRow = document.getElementById('so-stat-orig-site-row');
        if (siteRow) {
            if (Number(site.total_count || 0) > 0) {
                setTxt('so-stat-orig-site-count', `${Number(site.active_count || 0)} validi`);
                setTxt('so-stat-orig-site-rev', fmtEur(site.fatturato_eur));
                setTxt('so-stat-orig-site-sub', `${Number(site.total_count || 0)} totali • Profitto: ${fmtEur(site.profitto_eur)}`);
                siteRow.classList.remove('hidden');
            } else {
                siteRow.classList.add('hidden');
            }
        }
    }

    async function caricaOrdiniSingoli() {
        const tbody = document.getElementById('single-orders-table-body');
        if (tbody) {
            tbody.innerHTML = `<tr><td colspan="6" class="px-5 py-10 text-center text-slate-400 text-xs">Caricamento ordini singoli in corso...</td></tr>`;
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
                    tbody.innerHTML = `<tr><td colspan="6" class="px-5 py-10 text-center text-rose-600 text-xs font-bold">${esc(data.error || 'Errore caricamento')}</td></tr>`;
                }
                return;
            }
            setSystemAlert('single-orders-system-alert', 'single-orders-system-alert-text', '');
            window.singleOrdersList = Array.isArray(data.orders) ? data.orders : [];
            renderOrdiniSingoli();
        } catch (err) {
            setSystemAlert(
                'single-orders-system-alert',
                'single-orders-system-alert-text',
                `<strong>Errore di rete:</strong> ${esc(err.message)}`
            );
        }
    }
    window.caricaOrdiniSingoli = caricaOrdiniSingoli;

    function getOriginBadgeHtml(ord) {
        const orig = String(ord.origine || 'MANUALE').toUpperCase();
        if (orig === 'LOTTO_CONVERTITO' || ord.source_order_id) {
            const srcLabel = ord.source_order_id ? ` da #${Number(ord.source_order_id)}` : '';
            return `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-sky-50 text-sky-800 border border-sky-200 text-[10px] font-extrabold">🔁 Convertito${esc(srcLabel)}</span>`;
        }
        if (orig === 'SITO') {
            return `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-50 text-emerald-800 border border-emerald-200 text-[10px] font-extrabold">🌐 Sito</span>`;
        }
        return `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-50 text-amber-800 border border-amber-200 text-[10px] font-extrabold">✍️ Manuale</span>`;
    }

    function getOrderStatusStyle(stato) {
        const s = String(stato || '').toLowerCase();
        if (s === 'consegnato') return 'bg-emerald-50 text-emerald-800 border-emerald-200';
        if (s === 'spedito') return 'bg-sky-50 text-sky-800 border-sky-200';
        if (s === 'ordinato al fornitore') return 'bg-indigo-50 text-indigo-800 border-indigo-200';
        if (s === 'in attesa di conferma') return 'bg-amber-50 text-amber-800 border-amber-200';
        if (s === 'annullato') return 'bg-rose-50 text-rose-800 border-rose-200';
        return 'bg-slate-100 text-slate-700 border-slate-200';
    }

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
            tbody.innerHTML = `<tr><td colspan="6" class="px-5 py-12 text-center text-slate-400 text-xs font-medium">Nessun ordine singolo trovato con i filtri correnti.</td></tr>`;
            return;
        }

        tbody.innerHTML = list
            .map((ord) => {
                const numLabel = formatOrderNumberDisplay(ord);
                const fullName = `${ord.cliente_nome || ''} ${ord.cliente_cognome || ''}`.trim() || 'Cliente';
                const addrParts = [ord.indirizzo, ord.cap, ord.citta, ord.provincia ? `(${ord.provincia})` : ''].filter(Boolean);
                const addrLine = addrParts.join(' ');
                const waUrl = buildWhatsAppUrl(
                    ord.cliente_telefono,
                    `Ciao ${ord.cliente_nome || ''}! Aggiornamento sul tuo ordine Maglia d'Oro ${numLabel}${ord.tracking_code ? ` - Tracking: ${ord.tracking_code}` : ''}.`
                );
                const itemsArr = Array.isArray(ord.carrello) ? ord.carrello : [];
                const qtyTot = itemsArr.reduce((acc, it) => acc + Math.max(1, parseInt(it?.quantita, 10) || 1), 0);
                const pagClass =
                    ord.stato_pagamento === 'Pagato'
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                        : ord.stato_pagamento === 'Rimborso'
                        ? 'bg-amber-50 text-amber-700 border-amber-200'
                        : 'bg-rose-50 text-rose-700 border-rose-200';
                const stClass = getOrderStatusStyle(ord.stato_ordine);

                return `
                <tr class="hover:bg-slate-50/70 transition-colors ${String(ord.stato_ordine || '').toLowerCase() === 'annullato' ? 'bg-rose-50/20' : ''}">
                    <td class="px-5 py-4 align-top">
                        <div class="flex flex-col gap-1.5">
                            <span class="text-xs font-black text-slate-900 font-mono">${esc(numLabel)}</span>
                            ${getOriginBadgeHtml(ord)}
                            <span class="text-[10px] text-slate-400 font-mono">${esc(fmtDateIt(ord.data_ordine || ord.created_at))}</span>
                        </div>
                    </td>
                    <td class="px-5 py-4 align-top">
                        <div class="flex flex-col gap-0.5 max-w-[240px]">
                            <div class="flex items-center gap-1.5 flex-wrap">
                                <span class="text-xs font-bold text-slate-900">${esc(fullName)}</span>
                                ${ord.client_id ? `<button type="button" onclick="apriDettaglioCliente(${Number(ord.client_id)})" class="px-1.5 py-0.5 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 text-[9px] font-bold cursor-pointer" title="Apri scheda cliente">👤 Scheda</button>` : ''}
                            </div>
                            ${ord.cliente_telefono ? `<span class="text-[11px] text-slate-500 font-mono">📞 ${esc(ord.cliente_telefono)}</span>` : ''}
                            ${ord.instagram ? `<span class="text-[11px] text-purple-700 font-semibold">📸 ${esc(ord.instagram)}</span>` : ''}
                            ${addrLine ? `<span class="text-[10px] text-slate-500 leading-snug mt-0.5">📍 ${esc(addrLine)}</span>` : `<span class="text-[10px] text-amber-600 font-semibold mt-0.5">Indirizzo mancante</span>`}
                        </div>
                    </td>
                    <td class="px-5 py-4 align-top">
                        <div class="flex flex-col gap-1 max-w-[260px]">
                            <span class="text-xs font-bold text-slate-800 line-clamp-2">${esc(ord.squadra || 'Articolo manuale')}</span>
                            ${ord.taglia ? `<span class="text-[10px] text-slate-500">Taglie: <strong class="text-slate-700">${esc(ord.taglia)}</strong></span>` : ''}
                            <div class="flex items-center gap-1.5 flex-wrap mt-0.5">
                                <span class="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200 text-[9px] font-black font-mono">F${Number(ord.fornitore_id) === 2 ? 2 : 1}</span>
                                ${qtyTot > 0 ? `<span class="text-[10px] text-slate-500 font-mono">${qtyTot} pz</span>` : ''}
                            </div>
                        </div>
                    </td>
                    <td class="px-5 py-4 align-top">
                        <div class="flex flex-col gap-1">
                            <span class="text-xs font-black text-slate-900 font-mono tabular-nums">${fmtEur(ord.totale_eur)}</span>
                            <span class="text-[10px] text-slate-500 font-mono tabular-nums">Costo: ${fmtEur(ord.costo_totale_eur)} (${fmtUsd(ord.costo_totale_usd)})</span>
                            <span class="text-[10px] font-bold font-mono tabular-nums ${Number(ord.profitto_eur) >= 0 ? 'text-emerald-700' : 'text-rose-600'}">Profitto: ${fmtEur(ord.profitto_eur)}</span>
                            <select onchange="aggiornaStatoRapidoOrdineSingolo(${Number(ord.id)}, 'stato_pagamento', this.value)" class="mt-0.5 px-2 py-0.5 text-[10px] font-extrabold rounded-md border cursor-pointer ${pagClass}">
                                <option value="Da pagare" ${ord.stato_pagamento === 'Da pagare' ? 'selected' : ''}>Da pagare</option>
                                <option value="Pagato" ${ord.stato_pagamento === 'Pagato' ? 'selected' : ''}>Pagato</option>
                                <option value="Rimborso" ${ord.stato_pagamento === 'Rimborso' ? 'selected' : ''}>Rimborso</option>
                            </select>
                        </div>
                    </td>
                    <td class="px-5 py-4 align-top">
                        <div class="flex flex-col gap-1.5 max-w-[190px]">
                            <select onchange="aggiornaStatoRapidoOrdineSingolo(${Number(ord.id)}, 'stato_ordine', this.value)" class="px-2 py-1 text-[10px] font-extrabold rounded-lg border cursor-pointer ${stClass}">
                                <option value="In attesa di conferma" ${ord.stato_ordine === 'In attesa di conferma' ? 'selected' : ''}>In attesa di conferma</option>
                                <option value="In preparazione" ${ord.stato_ordine === 'In preparazione' ? 'selected' : ''}>In preparazione</option>
                                <option value="Ordinato al fornitore" ${ord.stato_ordine === 'Ordinato al fornitore' ? 'selected' : ''}>Ordinato al fornitore</option>
                                <option value="Spedito" ${ord.stato_ordine === 'Spedito' ? 'selected' : ''}>Spedito</option>
                                <option value="Consegnato" ${ord.stato_ordine === 'Consegnato' ? 'selected' : ''}>Consegnato</option>
                                <option value="Annullato" ${ord.stato_ordine === 'Annullato' ? 'selected' : ''}>Annullato</option>
                            </select>
                            ${ord.tracking_code
                                ? `<span class="text-[10px] font-mono text-slate-700 bg-slate-100 px-2 py-0.5 rounded border border-slate-200 truncate" title="${esc(ord.tracking_code)}">🚚 ${ord.tracking_carrier ? esc(ord.tracking_carrier) + ': ' : ''}${esc(ord.tracking_code)}</span>`
                                : `<span class="text-[10px] text-slate-400">Nessun tracking singolo</span>`}
                        </div>
                    </td>
                    <td class="px-5 py-4 align-top text-right">
                        <div class="inline-flex items-center gap-1.5 justify-end flex-wrap">
                            ${waUrl ? `<a href="${esc(waUrl)}" target="_blank" rel="noopener noreferrer" class="px-2.5 py-1.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 rounded-lg text-[10px] font-bold" title="Scrivi su WhatsApp">💬</a>` : ''}
                            <button type="button" onclick="apriModalOrdineSingolo(${Number(ord.id)})" class="px-2.5 py-1.5 bg-brand-gold hover:bg-amber-400 text-slate-950 font-bold text-[10px] rounded-lg transition-all shadow-xs cursor-pointer">
                                ✏️ Gestisci
                            </button>
                            <button type="button" onclick="eliminaOrdineSingolo(${Number(ord.id)}, '${esc(numLabel)}')" class="px-2 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 font-bold text-[10px] rounded-lg cursor-pointer" title="Elimina ordine singolo">
                                🗑️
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
            setVal('so-profitto-eur', Number(orderData.profitto_eur || 0).toFixed(2));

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

        if (modal) modal.classList.remove('hidden');
    }
    window.apriModalOrdineSingolo = apriModalOrdineSingolo;

    function chiudiModalOrdineSingolo() {
        const modal = document.getElementById('modal-ordine-singolo');
        if (modal) modal.classList.add('hidden');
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
                const addr = [c.indirizzo, c.cap, c.citta, c.provincia ? `(${c.provincia})` : ''].filter(Boolean).join(' ');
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

            const addr = [c.indirizzo, c.cap, c.citta, c.provincia ? `(${c.provincia})` : ''].filter(Boolean).join(' ');
            bodyEl.innerHTML = `
                <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div class="bg-[#0B0B0B] border border-white/10 rounded-2xl p-4 space-y-2">
                        <h4 class="text-[11px] font-black uppercase tracking-wider text-brand-gold">Contatti &amp; Spedizione</h4>
                        <div><span class="text-white/50">Telefono:</span> <span class="font-mono font-bold">${esc(c.telefono || 'N/D')}</span></div>
                        <div><span class="text-white/50">Instagram:</span> <span class="font-semibold text-purple-300">${esc(c.instagram || 'N/D')}</span></div>
                        <div><span class="text-white/50">Indirizzo:</span> <span>${esc(addr || 'Non specificato')}</span></div>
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
                        <div>
                            <label class="text-[10px] text-white/50 font-bold block mb-1">Indirizzo di spedizione individuale</label>
                            <input type="text" id="conv-indirizzo" value="${esc(p.indirizzo || '')}" placeholder="Via / Piazza..." class="w-full px-3 py-2 bg-[#161616] border border-white/10 rounded-xl text-white">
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
