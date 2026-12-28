'use strict';

/**
 * Minimal, dependency-free XLSX reader.
 *
 * An .xlsx workbook is a ZIP archive of XML parts. This module reads the ZIP
 * central directory with Node's built-in zlib and parses only the parts the
 * project needs (sheet list, shared strings, worksheet cells). It intentionally
 * supports the subset of SpreadsheetML produced by Excel/LibreOffice for the
 * Zamorin seed templates: shared strings, inline strings, and numeric cells.
 *
 * No external package is required, which keeps the production image lean and
 * lets the demo seed run inside the existing Alpine container.
 */

const fs = require('fs');
const zlib = require('zlib');

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';

function findEndOfCentralDirectory(buffer) {
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      return offset;
    }
  }
  throw new Error('Invalid XLSX archive: end-of-central-directory record not found.');
}

function readZipEntries(buffer) {
  const eocd = findEndOfCentralDirectory(buffer);
  const entryCount = buffer.readUInt16LE(eocd + 10);
  let centralOffset = buffer.readUInt32LE(eocd + 16);
  const entries = new Map();

  for (let i = 0; i < entryCount; i += 1) {
    if (buffer.readUInt32LE(centralOffset) !== CENTRAL_SIGNATURE) {
      throw new Error('Invalid XLSX archive: corrupt central directory.');
    }

    const method = buffer.readUInt16LE(centralOffset + 10);
    const compressedSize = buffer.readUInt32LE(centralOffset + 20);
    const uncompressedSize = buffer.readUInt32LE(centralOffset + 24);
    const fileNameLength = buffer.readUInt16LE(centralOffset + 28);
    const extraLength = buffer.readUInt16LE(centralOffset + 30);
    const commentLength = buffer.readUInt16LE(centralOffset + 32);
    const localHeaderOffset = buffer.readUInt32LE(centralOffset + 42);

    const name = buffer
      .subarray(centralOffset + 46, centralOffset + 46 + fileNameLength)
      .toString('utf8');

    if (buffer.readUInt32LE(localHeaderOffset) !== LOCAL_SIGNATURE) {
      throw new Error(`Invalid XLSX archive: bad local header for ${name}.`);
    }

    const localNameLength = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataOffset = localHeaderOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataOffset, dataOffset + compressedSize);

    let data;
    if (method === 0) {
      data = compressed;
    } else if (method === 8) {
      const inflated = zlib.inflateRawSync(compressed);
      data = uncompressedSize && inflated.length !== uncompressedSize ? inflated : inflated;
    } else {
      throw new Error(`Unsupported XLSX compression method ${method} for ${name}.`);
    }

    entries.set(name.replace(/\\/g, '/'), data);
    centralOffset += 46 + fileNameLength + extraLength + commentLength;
  }

  return entries;
}

function decodeXmlEntities(value) {
  if (value == null) return '';
  return String(value)
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function stripTags(xml) {
  return decodeXmlEntities(String(xml || '').replace(/<[^>]*>/g, ''));
}

function extractAttribute(tag, attribute) {
  const match = tag.match(new RegExp(`${attribute}\\s*=\\s*"([^"]*)"`));
  return match ? decodeXmlEntities(match[1]) : null;
}

function columnToNumber(letters) {
  let total = 0;
  for (const ch of letters) {
    total = total * 26 + (ch.charCodeAt(0) - 64);
  }
  return total;
}

function parseSharedStrings(xml) {
  const values = [];
  if (!xml) return values;

  const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let match;
  while ((match = siRegex.exec(xml)) !== null) {
    const inner = match[1];
    const parts = [];
    const textRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let textMatch;
    while ((textMatch = textRegex.exec(inner)) !== null) {
      parts.push(stripTags(textMatch[1]));
    }
    values.push(parts.join(''));
  }
  return values;
}

function parseRelationships(xml) {
  const map = new Map();
  if (!xml) return map;
  const relRegex = /<Relationship\b([^>]*)\/?>/g;
  let match;
  while ((match = relRegex.exec(xml)) !== null) {
    const attrs = match[1];
    const id = extractAttribute(attrs, 'Id');
    const target = extractAttribute(attrs, 'Target');
    if (id && target) map.set(id, target);
  }
  return map;
}

function parseWorkbookSheets(xml) {
  const sheets = [];
  if (!xml) return sheets;
  const sheetRegex = /<sheet\b([^>]*)\/?>/g;
  let match;
  while ((match = sheetRegex.exec(xml)) !== null) {
    const attrs = match[1];
    sheets.push({
      name: extractAttribute(attrs, 'name') || `Sheet${sheets.length + 1}`,
      relationshipId: extractAttribute(attrs, 'r:id') || extractAttribute(attrs, `${NS_REL}:id`),
    });
  }
  return sheets;
}

function resolvePartPath(baseDir, target) {
  const cleaned = String(target || '').replace(/^\/+/, '');
  if (cleaned.startsWith('xl/')) return cleaned;
  return `${baseDir}${cleaned}`.replace(/\/{2,}/g, '/');
}

function parseWorksheetRows(xml, sharedStrings) {
  const rows = [];
  if (!xml) return rows;

  const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rowMatch;
  while ((rowMatch = rowRegex.exec(xml)) !== null) {
    const rowInner = rowMatch[1];
    const cells = [];
    let maxIndex = 0;

    const cellRegex = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cellMatch;
    while ((cellMatch = cellRegex.exec(rowInner)) !== null) {
      const attrs = cellMatch[1] || '';
      const inner = cellMatch[2] || '';
      const reference = extractAttribute(attrs, 'r') || '';
      const columnLetters = (reference.match(/^[A-Z]+/) || [''])[0];
      const columnIndex = columnLetters ? columnToNumber(columnLetters) : cells.length + 1;
      const type = extractAttribute(attrs, 't');

      let value = '';
      if (type === 's') {
        const vMatch = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
        const index = vMatch ? parseInt(vMatch[1], 10) : NaN;
        value = Number.isInteger(index) ? sharedStrings[index] || '' : '';
      } else if (type === 'inlineStr') {
        const textParts = [];
        const textRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
        let textMatch;
        while ((textMatch = textRegex.exec(inner)) !== null) {
          textParts.push(stripTags(textMatch[1]));
        }
        value = textParts.join('');
      } else if (type === 'str') {
        const vMatch = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
        value = vMatch ? stripTags(vMatch[1]) : '';
      } else {
        const vMatch = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
        if (vMatch) {
          value = stripTags(vMatch[1]);
        } else {
          const tMatch = inner.match(/<t\b[^>]*>([\s\S]*?)<\/t>/);
          value = tMatch ? stripTags(tMatch[1]) : '';
        }
      }

      cells[columnIndex - 1] = value;
      if (columnIndex > maxIndex) maxIndex = columnIndex;
    }

    const normalized = [];
    for (let i = 0; i < maxIndex; i += 1) {
      normalized.push(cells[i] == null ? '' : cells[i]);
    }
    rows.push(normalized);
  }

  return rows;
}

function readWorkbook(filePath) {
  const buffer = fs.readFileSync(filePath);
  const entries = readZipEntries(buffer);

  const readText = (name) => {
    const data = entries.get(name);
    return data ? data.toString('utf8') : null;
  };

  const workbookXml = readText('xl/workbook.xml');
  const relsXml = readText('xl/_rels/workbook.xml.rels');
  const sharedStrings = parseSharedStrings(readText('xl/sharedStrings.xml'));
  const relationships = parseRelationships(relsXml);

  const sheets = [];
  for (const sheet of parseWorkbookSheets(workbookXml)) {
    const target = relationships.get(sheet.relationshipId);
    const partPath = target ? resolvePartPath('xl/', target) : null;
    const sheetXml = partPath ? readText(partPath) : null;
    sheets.push({
      name: sheet.name,
      rows: parseWorksheetRows(sheetXml, sharedStrings),
    });
  }

  return {
    filePath,
    sheets,
  };
}

module.exports = {
  readWorkbook,
  // exported for focused unit checks
  _internal: {
    readZipEntries,
    parseSharedStrings,
    parseWorksheetRows,
    parseWorkbookSheets,
    parseRelationships,
    decodeXmlEntities,
  },
};
