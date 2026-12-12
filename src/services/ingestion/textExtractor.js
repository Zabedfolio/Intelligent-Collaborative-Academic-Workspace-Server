const fs = require('fs');
const path = require('path');
const axios = require('axios');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const JSZip = require('jszip');
const officeParser = require('officeparser');
const { createWorker } = require('tesseract.js');

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tiff', '.tif']);

function normalizeWhitespace(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function resolveFileType({ fileType, mimeType, fileName }) {
  if (fileType) {
    const lower = fileType.toLowerCase();
    if (['pdf', 'docx', 'ppt', 'pptx', 'image'].includes(lower)) return lower;
  }

  const mime = (mimeType || '').toLowerCase();
  if (mime.includes('pdf')) return 'pdf';
  if (mime.includes('wordprocessingml') || mime.includes('msword')) return 'docx';
  if (mime.includes('presentationml')) return 'pptx';
  if (mime.includes('powerpoint')) return 'ppt';
  if (mime.startsWith('image/')) return 'image';

  const ext = path.extname(fileName || '').toLowerCase();
  if (ext === '.pdf') return 'pdf';
  if (ext === '.docx') return 'docx';
  if (ext === '.pptx') return 'pptx';
  if (ext === '.ppt') return 'ppt';
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';

  throw new Error(`Unsupported file type: fileType=${fileType}, mimeType=${mimeType}, fileName=${fileName}`);
}

async function loadFileBuffer({ filePath, fileUrl }) {
  if (filePath && fs.existsSync(filePath)) {
    return fs.promises.readFile(filePath);
  }
  if (fileUrl) {
    const response = await axios.get(fileUrl, {
      responseType: 'arraybuffer',
      timeout: 60000
    });
    return Buffer.from(response.data);
  }
  throw new Error('Either a valid local filePath or a reachable fileUrl must be provided');
}

async function extractPdfPages(buffer) {
  const pages = [];
  await pdfParse(buffer, {
    pagerender: async (pageData) => {
      const textContent = await pageData.getTextContent({
        normalizeWhitespace: false,
        disableCombineTextItems: false
      });
      let lastY;
      let pageText = '';
      for (const item of textContent.items) {
        if (lastY === item.transform[5] || lastY === undefined) {
          pageText += item.str;
        } else {
          pageText += `\n${item.str}`;
        }
        lastY = item.transform[5];
      }
      const pageNo = pages.length + 1;
      pages.push({ pageNo, text: normalizeWhitespace(pageText) });
      return pageText;
    }
  });

  return pages.filter((p) => p.text.length > 0);
}

async function extractDocxPages(buffer) {
  const result = await mammoth.extractRawText({ buffer });
  const raw = result.value || '';
  const segments = raw.includes('\f') ? raw.split('\f') : [raw];
  return segments
    .map((segment, index) => ({
      pageNo: index + 1,
      text: normalizeWhitespace(segment)
    }))
    .filter((p) => p.text.length > 0);
}

async function parseWithOfficeParser(buffer) {
  if (typeof officeParser.parseOfficeAsync === 'function') {
    const data = await officeParser.parseOfficeAsync(buffer);
    return typeof data === 'string' ? data : data?.toText?.() || String(data || '');
  }
  return new Promise((resolve, reject) => {
    officeParser.parseOffice(buffer, (data, err) => {
      if (err) return reject(err);
      resolve(typeof data === 'string' ? data : data?.toText?.() || String(data || ''));
    });
  });
}

async function extractPptxSlides(buffer) {
  try {
    const zip = await JSZip.loadAsync(buffer);
    const slideEntries = [];

    zip.forEach((relativePath, file) => {
      const match = relativePath.match(/^ppt\/slides\/slide(\d+)\.xml$/i);
      if (match) {
        slideEntries.push({ slideNo: Number(match[1]), file });
      }
    });

    if (slideEntries.length > 0) {
      slideEntries.sort((a, b) => a.slideNo - b.slideNo);
      const slides = [];

      for (const entry of slideEntries) {
        const xml = await entry.file.async('string');
        const paragraphs = xml.match(/<a:p\b[^>]*>[\s\S]*?<\/a:p>/g) || [xml];
        const lines = paragraphs
          .map((p) => {
            const runs = [...p.matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g)].map((m) =>
              decodeXmlEntities(m[1])
            );
            return runs.join('');
          })
          .filter((line) => line.trim().length > 0);

        const text = normalizeWhitespace(lines.join('\n'));
        if (text.length > 0) {
          slides.push({ pageNo: entry.slideNo, text });
        }
      }

      if (slides.length > 0) {
        return slides;
      }
    }
  } catch (_) {
    // Fallback to officeparser below
  }

  const fallbackText = normalizeWhitespace(await parseWithOfficeParser(buffer));
  return fallbackText ? [{ pageNo: 1, text: fallbackText }] : [];
}

async function extractPptPages(buffer) {
  const text = normalizeWhitespace(await parseWithOfficeParser(buffer));
  return text ? [{ pageNo: 1, text }] : [];
}

async function extractImageText(buffer, lang = process.env.OCR_LANG || 'eng') {
  const worker = await createWorker(lang);
  try {
    const {
      data: { text }
    } = await worker.recognize(buffer);
    const normalized = normalizeWhitespace(text);
    return normalized ? [{ pageNo: 1, text: normalized }] : [];
  } finally {
    await worker.terminate();
  }
}

/**
 * Extracts text per page/slide with explicit 1-based pageNo tracking.
 * @returns {Promise<Array<{ pageNo: number, text: string }>>}
 */
async function extractPages({ buffer, filePath, fileUrl, fileType, mimeType, fileName }) {
  const resolvedType = resolveFileType({ fileType, mimeType, fileName });
  const dataBuffer = buffer || (await loadFileBuffer({ filePath, fileUrl }));

  let pages = [];
  switch (resolvedType) {
    case 'pdf':
      pages = await extractPdfPages(dataBuffer);
      break;
    case 'docx':
      pages = await extractDocxPages(dataBuffer);
      break;
    case 'pptx':
      pages = await extractPptxSlides(dataBuffer);
      break;
    case 'ppt':
      pages = await extractPptPages(dataBuffer);
      break;
    case 'image':
      pages = await extractImageText(dataBuffer);
      break;
    default:
      throw new Error(`Unsupported resolved file type: ${resolvedType}`);
  }

  if (!pages.length) {
    throw new Error(`No extractable text found in ${resolvedType} document (${fileName || 'unknown'})`);
  }

  return pages;
}

module.exports = {
  extractPages,
  resolveFileType,
  loadFileBuffer,
  normalizeWhitespace
};
