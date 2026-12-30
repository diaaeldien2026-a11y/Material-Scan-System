/**
 * Material Verify — backend proxy (Vercel serverless function)
 *
 * Purpose:
 *  - Receives a label photo + the material number the technician entered.
 *  - Calls OCR.space to read the label text (API key stays server-side).
 *  - Looks up the material number in the Google Sheet material list (read as CSV).
 *  - Returns the label text and whether the number is on the list to the phone app.
 *
 * Environment variables to set in Vercel (Project Settings → Environment Variables):
 *   OCR_SPACE_KEY    - free key from https://ocr.space/ocrapi
 *   SHEET_CSV_URL    - CSV export link of the material list tab, in this form:
 *                      https://docs.google.com/spreadsheets/d/SHEET_ID/export?format=csv&gid=TAB_NUMBER
 *                      (sheet shared as "Anyone with the link: Viewer"; first column = material numbers,
 *                       first row = header)
 */

export default async function handler(req, res) {
  // CORS so the phone app can call this from a different origin
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST' });

  try {
    const { action, pin, image, expected } = req.body; // image = base64 data URL, expected = material number

    // scan log: the script checks the PIN and writes the row
    if (action === 'log') {
      const { material, result, closest, matchPct, inList, note } = req.body;
      return reply(res, await callScript('log', { pin, material, result, closest, matchPct, inList, note }));
    }
    // bag reference photos: the script checks the PIN (and Admin for saving)
    if (action === 'refs_list' || action === 'refs_save') {
      const { thumbs, number, name, photos } = req.body;
      return reply(res, await callScript(action, { pin, thumbs, number, name, photos }));
    }
    // sign-out record
    if (action === 'logout') return reply(res, await callScript('logout', { pin, reason: req.body.reason }));
    // sign in, and the gate in front of OCR: no valid PIN, no scan
    const auth = await callScript('login', { pin, record: action === 'login' });
    if (action === 'login' || !auth.ok) return reply(res, auth);

    if (!image || !expected) {
      return res.status(400).json({ error: 'Missing image or expected material number.' });
    }

    const readText = await runOcrSpace(image);
    const knownMaterials = await loadMaterialNumbers();
    // ignore spaces/punctuation and treat letter O as zero, I as one (common label confusions)
    const fold = (s) => String(s).toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/O/g, '0').replace(/I/g, '1');
    const isKnown = knownMaterials.some((m) => fold(m) === fold(expected));
    const { similarity, exact } = scoreMatch(expected, readText);

    return res.status(200).json({
      readText,
      similarity,
      exact,
      isKnownMaterial: isKnown,
      pass: exact, // the app makes the final decision per line; this is the whole-text check
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'OCR or Sheets lookup failed.', detail: err.message });
  }
}

async function callScript(action, payload) {
  const { APPS_SCRIPT_URL, APPS_SCRIPT_SECRET } = process.env;
  if (!APPS_SCRIPT_URL || !APPS_SCRIPT_SECRET) throw new Error('APPS_SCRIPT_URL or APPS_SCRIPT_SECRET is missing in Vercel.');
  const resp = await fetch(APPS_SCRIPT_URL, { method: 'POST', body: JSON.stringify({ ...payload, action, secret: APPS_SCRIPT_SECRET }) });
  let data;
  try { data = await resp.json(); } catch (e) { throw new Error('Scan log service gave no valid answer. Check APPS_SCRIPT_URL.'); }
  if (data.error === 'unauthorized') throw new Error('APPS_SCRIPT_SECRET does not match SHARED_SECRET.');
  if (data.error === 'server_error') throw new Error('Scan log script error. Check the sheet tabs.');
  return data;
}

function reply(res, data) {
  return res.status(data.ok ? 200 : 401).json(data);
}

async function runOcrSpace(imageDataUrl) {
  const body = new URLSearchParams();
  body.append('apikey', process.env.OCR_SPACE_KEY);
  body.append('base64Image', imageDataUrl); // OCR.space accepts the full data: URL directly
  body.append('OCREngine', '2'); // more accurate than engine 1 — timeout is no longer the constraint
  body.append('scale', 'true');
  body.append('detectOrientation', 'true'); // handles a slightly tilted label photo
  body.append('language', 'eng');

  const resp = await fetch('https://api.ocr.space/parse/image', {
    method: 'POST',
    body,
  });
  const data = await resp.json();

  // surface real OCR.space errors (invalid key, processing error) instead of an empty read
  if (!resp.ok || data.error || data.IsErroredOnProcessing) {
    const msg = data.error
      || (Array.isArray(data.ErrorMessage) ? data.ErrorMessage[0] : data.ErrorMessage)
      || ('OCR.space error ' + resp.status);
    throw new Error(msg);
  }
  return (data.ParsedResults?.[0]?.ParsedText || '').trim();
}

async function loadMaterialNumbers() {
  const resp = await fetch(process.env.SHEET_CSV_URL);
  if (!resp.ok) {
    throw new Error('Could not fetch published Sheet CSV — check SHEET_CSV_URL.');
  }
  const csvText = await resp.text();
  const rows = csvText
    .split('\n')
    .map((line) => line.split(',')[0]?.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
  return rows.slice(1); // skip header row
}

function normalize(s) {
  return s.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function levenshtein(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
  }
  return dp[m][n];
}

function scoreMatch(expected, readText) {
  const a = normalize(expected);
  const b = normalize(readText);
  const dist = levenshtein(a, b);
  const maxLen = Math.max(a.length, b.length, 1);
  const similarity = 1 - dist / maxLen;
  const exact = a === b;
  return { similarity, exact };
}
