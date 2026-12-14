import * as XLSX from 'xlsx';

export interface ExcelKeywordExtractResult {
  keywords: string[];
  sheetName: string;
  headerName: string;
  totalRowsScanned: number;
}

function normalizeHeading(value: unknown): string {
  return String(value ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function findKeywordColumnInSheet(
  rows: unknown[][],
  targetHeading: 'keyword' | 'keywords'
): { headerRowIdx: number; colIdx: number; headerName: string } | null {
  const maxHeaderScan = Math.min(rows.length, 10);
  for (let r = 0; r < maxHeaderScan; r++) {
    const row = rows[r];
    if (!Array.isArray(row)) continue;
    for (let c = 0; c < row.length; c++) {
      const normalized = normalizeHeading(row[c]);
      if (normalized === targetHeading) {
        return {
          headerRowIdx: r,
          colIdx: c,
          headerName: String(row[c] ?? '').trim(),
        };
      }
    }
  }
  return null;
}

/**
 * Extracts unique non-empty keywords from an uploaded `.xlsx`/`.xls`/`.csv` workbook
 * by finding the column whose heading matches `keyword` (case-insensitive, with `keywords` fallback).
 */
export function extractKeywordsFromWorkbookBuffer(
  buffer: ArrayBuffer | Uint8Array
): ExcelKeywordExtractResult {
  const workbook = XLSX.read(buffer, { type: 'array' });
  if (!workbook.SheetNames.length) {
    throw new Error('The uploaded Excel file contains no sheets.');
  }

  const sheetRows = workbook.SheetNames.map((sheetName) => ({
    sheetName,
    rows: XLSX.utils.sheet_to_json<unknown[]>(workbook.Sheets[sheetName], {
      header: 1,
      defval: '',
    }),
  }));

  let located: {
    sheetName: string;
    rows: unknown[][];
    headerRowIdx: number;
    colIdx: number;
    headerName: string;
  } | null = null;

  for (const target of ['keyword', 'keywords'] as const) {
    for (const item of sheetRows) {
      const hit = findKeywordColumnInSheet(item.rows, target);
      if (hit) {
        located = { sheetName: item.sheetName, rows: item.rows, ...hit };
        break;
      }
    }
    if (located) break;
  }

  if (!located) {
    const firstNonEmptyRow = sheetRows[0]?.rows.find(
      (r) => Array.isArray(r) && r.some((cell) => String(cell ?? '').trim().length > 0)
    );
    const headings = (firstNonEmptyRow ?? [])
      .map((cell) => String(cell ?? '').trim())
      .filter(Boolean);
    throw new Error(
      headings.length > 0
        ? `Could not find a column with heading "keyword". Found headings: ${headings.join(', ')}`
        : 'Could not find a column with heading "keyword" in the uploaded file.'
    );
  }

  const seen = new Set<string>();
  const keywords: string[] = [];
  let totalRowsScanned = 0;

  for (let r = located.headerRowIdx + 1; r < located.rows.length; r++) {
    const row = located.rows[r];
    if (!Array.isArray(row)) continue;
    const raw = row[located.colIdx];
    if (raw === null || raw === undefined) continue;
    const text = String(raw).trim();
    if (!text) continue;
    totalRowsScanned += 1;

    for (const line of text.split(/\r?\n/)) {
      const token = line.trim();
      if (!token) continue;
      const key = token.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        keywords.push(token);
      }
    }
  }

  if (keywords.length === 0) {
    throw new Error(
      `Found column "${located.headerName}" in sheet "${located.sheetName}", but it has no keyword rows.`
    );
  }

  return {
    keywords,
    sheetName: located.sheetName,
    headerName: located.headerName,
    totalRowsScanned,
  };
}
