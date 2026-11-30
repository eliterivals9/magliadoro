import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import sharp from 'sharp';
import exceljs from 'exceljs';
import unzipper from 'unzipper';

process.env.NODE_ENV = 'test';

const {
  app,
  __setSupabaseTestClients,
  getSettings,
  invalidateSettingsCache
} = await import('./server.js');

function createMockSupabase(orders) {
  function makeBuilder(tableName) {
    const rows = tableName === 'orders' ? orders : [];
    const state = {
      orderBy: null,
      singleMode: null
    };
    async function execute() {
      const copy = JSON.parse(JSON.stringify(rows));
      if (state.orderBy) {
        const { col, ascending } = state.orderBy;
        copy.sort((a, b) => {
          const av = a[col] ?? '';
          const bv = b[col] ?? '';
          if (av < bv) return ascending ? -1 : 1;
          if (av > bv) return ascending ? 1 : -1;
          return 0;
        });
      }
      if (state.singleMode === 'maybeSingle') return { data: copy[0] || null, error: null };
      if (state.singleMode === 'single') return { data: copy[0] || null, error: null };
      return { data: copy, error: null };
    }
    const builder = {
      select() { return builder; },
      eq() { return builder; },
      order(col, opts = {}) {
        state.orderBy = { col, ascending: opts.ascending !== false };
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
    }
  };
}

async function makeTinyWebpDataUri(width, height, rgba) {
  const buf = await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: rgba
    }
  })
    .webp()
    .toBuffer();
  return `data:image/webp;base64,${buf.toString('base64')}`;
}

async function makeTinyPngDataUri(width, height, rgba) {
  const buf = await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: rgba
    }
  })
    .png()
    .toBuffer();
  return `data:image/png;base64,${buf.toString('base64')}`;
}

async function parseXlsxContents(xlsxBuffer) {
  const wb = new exceljs.Workbook();
  await wb.xlsx.load(xlsxBuffer);
  const ws = wb.getWorksheet('Riepilogo Ordine');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xlsx_test_verify_'));
  const tmpFile = path.join(tmpDir, 'out.xlsx');
  fs.writeFileSync(tmpFile, xlsxBuffer);

  const zip = await unzipper.Open.file(tmpFile);
  const entryNames = zip.files.map(f => f.path);

  const drawingFile = zip.files.find(f => f.path === 'xl/drawings/drawing1.xml');
  const drawingXml = drawingFile ? (await drawingFile.buffer()).toString('utf8') : '';

  const relsFile = zip.files.find(f => f.path === 'xl/drawings/_rels/drawing1.xml.rels');
  const relsXml = relsFile ? (await relsFile.buffer()).toString('utf8') : '';

  const sheetFile = zip.files.find(f => f.path === 'xl/worksheets/sheet1.xml');
  const sheetXml = sheetFile ? (await sheetFile.buffer()).toString('utf8') : '';

  const mediaBuffers = new Map();
  for (const f of zip.files) {
    if (f.type === 'File' && f.path.startsWith('xl/media/')) {
      mediaBuffers.set(f.path, await f.buffer());
    }
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });

  // Parse twoCellAnchor entries from drawing1.xml
  const anchors = [];
  const anchorRegex = /<xdr:twoCellAnchor[^>]*>([\s\S]*?)<\/xdr:twoCellAnchor>/g;
  let m;
  while ((m = anchorRegex.exec(drawingXml)) !== null) {
    const inner = m[1];
    const fromBlock = (inner.match(/<xdr:from>([\s\S]*?)<\/xdr:from>/) || [])[1] || '';
    const toBlock = (inner.match(/<xdr:to>([\s\S]*?)<\/xdr:to>/) || [])[1] || '';
    const col = Number((fromBlock.match(/<xdr:col>(\d+)<\/xdr:col>/) || [])[1]);
    const colOff = Number((fromBlock.match(/<xdr:colOff>(\d+)<\/xdr:colOff>/) || [])[1]);
    const row = Number((fromBlock.match(/<xdr:row>(\d+)<\/xdr:row>/) || [])[1]);
    const rowOff = Number((fromBlock.match(/<xdr:rowOff>(\d+)<\/xdr:rowOff>/) || [])[1]);
    const toCol = Number((toBlock.match(/<xdr:col>(\d+)<\/xdr:col>/) || [])[1]);
    const toColOff = Number((toBlock.match(/<xdr:colOff>(\d+)<\/xdr:colOff>/) || [])[1]);
    const toRow = Number((toBlock.match(/<xdr:row>(\d+)<\/xdr:row>/) || [])[1]);
    const toRowOff = Number((toBlock.match(/<xdr:rowOff>(\d+)<\/xdr:rowOff>/) || [])[1]);
    const extMatch = inner.match(/<a:xfrm><a:off x="(\d+)" y="(\d+)"\/><a:ext cx="(\d+)" cy="(\d+)"\/><\/a:xfrm>/);
    const rIdMatch = inner.match(/r:embed="(rId\d+)"/);
    anchors.push({
      fromCol: col,
      fromColOff: colOff,
      fromRow: row,
      fromRowOff: rowOff,
      toCol,
      toColOff,
      toRow,
      toRowOff,
      absX: extMatch ? Number(extMatch[1]) : null,
      absY: extMatch ? Number(extMatch[2]) : null,
      cx: extMatch ? Number(extMatch[3]) : null,
      cy: extMatch ? Number(extMatch[4]) : null,
      rId: rIdMatch ? rIdMatch[1] : null
    });
  }

  return {
    wb,
    ws,
    entryNames,
    drawingXml,
    relsXml,
    sheetXml,
    mediaBuffers,
    anchors
  };
}

let server = null;
let baseUrl = '';
const originalSettingsRaw = fs.readFileSync(path.join(process.cwd(), 'settings.json'), 'utf8');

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
  __setSupabaseTestClients({ admin: null, client: null });
  fs.writeFileSync(path.join(process.cwd(), 'settings.json'), originalSettingsRaw, 'utf8');
  invalidateSettingsCache();
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('GET /api/admin/orders/:id/excel embeds patch images with aspect ratio, cleans Personalizzazione text, and handles missing patch fallback', async () => {
  // Rectangular patch (160x80 -> 2:1 ratio) and tall patch (90x120 -> 3:4 ratio) + jersey photo
  const serieADataUri = await makeTinyWebpDataUri(160, 80, { r: 0, g: 120, b: 255, alpha: 1 });
  const uclDataUri = await makeTinyWebpDataUri(90, 120, { r: 20, g: 20, b: 80, alpha: 1 });
  const jerseyPhotoUri = await makeTinyPngDataUri(120, 120, { r: 220, g: 220, b: 220, alpha: 1 });

  // Inject test catalog patches in settings.json for deterministic resolution
  const parsedSettings = JSON.parse(originalSettingsRaw);
  const patchedSettings = {
    ...parsedSettings,
    patches: parsedSettings.patches.map((p) => {
      if (p.nome === 'Serie A') return { ...p, image: serieADataUri, immagine: serieADataUri };
      if (p.nome === 'Champions League') return { ...p, image: uclDataUri, immagine: uclDataUri };
      return p;
    })
  };
  fs.writeFileSync(path.join(process.cwd(), 'settings.json'), JSON.stringify(patchedSettings, null, 2), 'utf8');
  invalidateSettingsCache();
  assert.ok(getSettings().patches.length > 0);

  const sampleOrder = {
    id: 901,
    created_at: '2026-11-28T10:00:00.000Z',
    data: '28/11/2026, 10:00',
    nome: 'Marco Silvestri',
    telefono: '3331234567',
    squadra: 'Juventus Home 25/26',
    totale: 165,
    foto: jerseyPhotoUri,
    carrello: [
      {
        squadra: 'Juventus Home 25/26',
        categoria: 'Player',
        taglia: 'L',
        quantita: 1,
        prezzo: 35,
        infoPerso: 'Nome: SILVESTRI / Numero: 1 / Patch: Serie A',
        immagine: jerseyPhotoUri
      },
      {
        squadra: 'Inter Home 25/26',
        categoria: 'Fan',
        taglia: 'M',
        quantita: 1,
        prezzo: 30,
        infoPerso: 'Patch: Champions League',
        immagine: jerseyPhotoUri
      },
      {
        squadra: 'Milan Away 25/26',
        categoria: 'Player',
        taglia: 'XL',
        quantita: 1,
        prezzo: 40,
        infoPerso: 'Nome: BARELLA / Numero: 23 / Patch: Serie A, Champions League',
        immagine: jerseyPhotoUri
      },
      {
        squadra: 'Roma Home 25/26',
        categoria: 'Fan',
        taglia: 'S',
        quantita: 1,
        prezzo: 30,
        infoPerso: 'Nome: ROSSI / Numero: 9 / Patch: Patch Sconosciuta XYZ',
        immagine: jerseyPhotoUri
      },
      {
        squadra: 'Napoli Home 25/26',
        categoria: 'Fan',
        taglia: 'L',
        quantita: 1,
        prezzo: 30,
        infoPerso: 'Nome: CONTE / Numero: 10',
        immagine: jerseyPhotoUri
      }
    ]
  };

  const mockSb = createMockSupabase([sampleOrder]);
  __setSupabaseTestClients({ admin: mockSb, client: mockSb });

  const res = await fetch(`${baseUrl}/api/admin/orders/901/excel`, {
    headers: { Authorization: 'Bearer valid-admin-token' }
  });
  assert.equal(res.status, 200);
  const arrayBuf = await res.arrayBuffer();
  const xlsxBuf = Buffer.from(arrayBuf);

  // Also save temporary sample XLSX to verify file opens cleanly and inspect its structure
  const sampleOutPath = path.join(os.tmpdir(), 'sample_ordine_prodotti_verificato.xlsx');
  fs.writeFileSync(sampleOutPath, xlsxBuf);

  const parsed = await parseXlsxContents(xlsxBuf);
  const { ws, drawingXml, mediaBuffers, anchors } = parsed;

  // 1. Verify Personalizzazione column texts (Rows 5..9)
  assert.equal(ws.getRow(5).getCell(7).value, 'Nome: SILVESTRI / Numero: 1');
  assert.equal(ws.getRow(6).getCell(7).value, '');
  assert.equal(ws.getRow(7).getCell(7).value, 'Nome: BARELLA / Numero: 23');
  assert.equal(ws.getRow(8).getCell(7).value, 'Nome: ROSSI / Numero: 9\nImmagine non disponibile');
  assert.equal(ws.getRow(9).getCell(7).value, 'Nome: CONTE / Numero: 10');

  // Verify no "Patch:" textual mention remains in any data row
  for (let r = 5; r <= 9; r++) {
    const val = String(ws.getRow(r).getCell(7).value || '');
    assert.equal(/\bPatch:/i.test(val), false, `Row ${r} should not contain textual Patch label`);
  }

  // 2. Verify all anchors are twoCellAnchor (from normalizeWorkbookDrawingML) and embedded PNGs exist
  assert.equal(drawingXml.includes('<xdr:oneCellAnchor'), false, 'Should convert all anchors to twoCellAnchor');
  assert.ok(mediaBuffers.size >= 3, 'Should embed jersey + patch PNG files into xl/media/');

  // Verify every embedded media file is valid PNG
  for (const [mediaPath, buf] of mediaBuffers.entries()) {
    const meta = await sharp(buf).metadata();
    assert.equal(meta.format, 'png', `${mediaPath} should be PNG format`);
  }

  // 3. Separate Col B (col=1) product photos and Col G (col=6) patch anchors
  const colBAnchors = anchors.filter(a => a.fromCol === 1);
  const colGAnchors = anchors.filter(a => a.fromCol === 6);

  assert.equal(colBAnchors.length, 5, 'All 5 items should keep their Col B product thumbnail');
  assert.equal(colGAnchors.length, 4, 'Row 5 (1 patch) + Row 6 (1 patch) + Row 7 (2 patches) = 4 patch images');

  // Verify Row 5 (0-indexed row 4): single patch below text
  const row5Patch = colGAnchors.find(a => a.fromRow === 4);
  assert.ok(row5Patch, 'Row 5 should have a patch anchor in Col G');
  assert.ok(row5Patch.fromRowOff > 0, 'Row 5 patch must start BELOW the Nome/Numero text');
  assert.equal(row5Patch.toCol, 6, 'Row 5 patch must stay completely inside Col G');
  assert.equal(row5Patch.toRow, 4, 'Row 5 patch must stay completely inside Row 5');
  // Preserve 2:1 aspect ratio of Serie A test patch (160x80)
  const ratioRow5 = row5Patch.cx / row5Patch.cy;
  assert.ok(Math.abs(ratioRow5 - 2.0) < 0.08, `Expected ~2.0 aspect ratio, got ${ratioRow5}`);

  // Verify Row 6 (0-indexed row 5): patch-only item has centered Champions League patch (3:4 ratio = 0.75)
  const row6Patch = colGAnchors.find(a => a.fromRow === 5);
  assert.ok(row6Patch, 'Row 6 should have a patch anchor in Col G');
  const ratioRow6 = row6Patch.cx / row6Patch.cy;
  assert.ok(Math.abs(ratioRow6 - 0.75) < 0.08, `Expected ~0.75 aspect ratio, got ${ratioRow6}`);

  // Verify Row 7 (0-indexed row 6): two patches side-by-side without horizontal overlap
  const row7Patches = colGAnchors.filter(a => a.fromRow === 6).sort((a, b) => a.fromColOff - b.fromColOff);
  assert.equal(row7Patches.length, 2, 'Row 7 should have 2 patch anchors');
  assert.ok(row7Patches[0].fromColOff + row7Patches[0].cx < row7Patches[1].fromColOff, 'Multiple patches must not overlap horizontally');
  assert.ok(row7Patches[0].fromRowOff > 0 && row7Patches[1].fromRowOff > 0, 'Row 7 patches must sit below text');

  // Verify Row 8 (missing patch) and Row 9 (no patch) have NO Col G anchors
  assert.equal(colGAnchors.filter(a => a.fromRow === 7).length, 0);
  assert.equal(colGAnchors.filter(a => a.fromRow === 8).length, 0);

  // 4. Verify other columns and totals remain intact
  assert.equal(ws.getRow(4).getCell(7).value, 'Personalizzazione');
  assert.equal(ws.getRow(5).getCell(3).value, 'Juventus Home 25/26');
  assert.equal(ws.getRow(5).getCell(8).value, '€ 35,00');
  assert.equal(ws.getRow(5).getCell(9).value, '€ 35,00');

  fs.rmSync(sampleOutPath, { force: true });
});

test('GET /api/admin/orders/:id/excel supports legacy non-cart order string customization with patch image', async () => {
  const serieADataUri = await makeTinyWebpDataUri(100, 100, { r: 10, g: 160, b: 90, alpha: 1 });
  const parsedSettings = JSON.parse(originalSettingsRaw);
  const patchedSettings = {
    ...parsedSettings,
    patches: parsedSettings.patches.map((p) =>
      p.nome === 'Serie A' ? { ...p, image: serieADataUri, immagine: serieADataUri } : p
    )
  };
  fs.writeFileSync(path.join(process.cwd(), 'settings.json'), JSON.stringify(patchedSettings, null, 2), 'utf8');
  invalidateSettingsCache();

  const legacyOrder = {
    id: 902,
    data: '28/11/2026, 11:00',
    nome: 'Luca Bianchi',
    telefono: '3339876543',
    squadra: 'Inter Home 25/26',
    taglia: 'L',
    personalizzazione: 'Nome: BIANCHI - Num: 7 - Patch: Serie A',
    totale: 35,
    carrello: []
  };

  const mockSb = createMockSupabase([legacyOrder]);
  __setSupabaseTestClients({ admin: mockSb, client: mockSb });

  const res = await fetch(`${baseUrl}/api/admin/orders/902/excel`, {
    headers: { Authorization: 'Bearer valid-admin-token' }
  });
  assert.equal(res.status, 200);
  const xlsxBuf = Buffer.from(await res.arrayBuffer());
  const parsed = await parseXlsxContents(xlsxBuf);

  assert.equal(parsed.ws.getRow(5).getCell(7).value, 'Nome: BIANCHI / Numero: 7');
  const colGAnchors = parsed.anchors.filter(a => a.fromCol === 6 && a.fromRow === 4);
  assert.equal(colGAnchors.length, 1, 'Legacy order should embed patch image in Col G');
});
