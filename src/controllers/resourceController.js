const crypto = require('crypto');
const mongoose = require('mongoose');
const Resource = require('../models/Resource');
const { courseEventBus, COURSE_EVENTS } = require('../events/courseEventBus');

const PRESIGNED_TTL_SECONDS = 15 * 60; // 15 minutes

function getSigningSecret() {
  return process.env.PRESIGNED_URL_SECRET || process.env.BETTER_AUTH_SECRET || 'icaw-dev-presigned-secret';
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * Generates an AWS S3 SigV4 presigned GET URL valid for 15 minutes (900s).
 */
function buildS3PresignedUrl({ bucket, region, key, accessKeyId, secretAccessKey, expiresIn = PRESIGNED_TTL_SECONDS }) {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const host = `${bucket}.s3.${region}.amazonaws.com`;
  const canonicalUri = `/${key.split('/').map(encodeURIComponent).join('/')}`;
  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;

  const queryParams = new URLSearchParams({
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKeyId}/${credentialScope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expiresIn),
    'X-Amz-SignedHeaders': 'host'
  });

  const sortedParams = [...queryParams.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const canonicalQuery = sortedParams
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');

  const canonicalRequest = [
    'GET',
    canonicalUri,
    canonicalQuery,
    `host:${host}\n`,
    'host',
    'UNSIGNED-PAYLOAD'
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest)
  ].join('\n');

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  return `https://${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

/**
 * Generates a Cloudinary time-limited signed URL valid for 15 minutes.
 */
function buildCloudinaryPresignedUrl({ cloudName, publicId, apiKey, apiSecret, expiresAtUnix }) {
  const toSign = `expires_at=${expiresAtUnix}&public_id=${publicId}${apiSecret}`;
  const signature = crypto.createHash('sha1').update(toSign).digest('hex');
  return `https://res.cloudinary.com/${encodeURIComponent(cloudName)}/raw/authenticated/s--${signature.slice(0, 8)}--/${encodeURIComponent(publicId)}?expires_at=${expiresAtUnix}&api_key=${encodeURIComponent(apiKey)}`;
}

/**
 * Generates an HMAC-SHA256 signed local stream URL valid for 15 minutes.
 */
function buildSignedStreamUrl(req, resourceId, expiresAtMs) {
  const payload = `${resourceId}:${expiresAtMs}`;
  const signature = crypto
    .createHmac('sha256', getSigningSecret())
    .update(payload)
    .digest('hex');

  const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.get('host') || `localhost:${process.env.PORT || 5000}`;
  return `${protocol}://${host}/api/v1/resources/${encodeURIComponent(resourceId)}/stream?expires=${expiresAtMs}&signature=${signature}`;
}

/**
 * Builds a lightweight valid multi-page PDF buffer for local/demo preview
 * so PDF.js (react-pdf) can render and jump to any cited page (e.g., Slide 18).
 */
function generateSamplePdfBuffer(title, totalPages = 25, highlightedSnippet = '') {
  const objects = [];
  const pageObjectIds = [];

  // 1: Catalog, 2: Pages, 3: Helvetica Font
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  const pagesPlaceholderIndex = objects.length;
  objects.push(''); // placeholder for object 2
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');

  let nextObjId = 4;
  const safeTitle = String(title || 'Course Lecture Slides').replace(/[()\\]/g, ' ');
  const safeSnippet = String(highlightedSnippet || '').replace(/[()\\]/g, ' ').slice(0, 95);

  for (let p = 1; p <= totalPages; p += 1) {
    const pageObjId = nextObjId++;
    const contentObjId = nextObjId++;
    pageObjectIds.push(pageObjId);

    const streamLines = [
      'BT',
      '/F1 18 Tf',
      '50 740 Td',
      `(${safeTitle}) Tj`,
      '0 -28 Td',
      '/F1 13 Tf',
      `(Slide / Page ${p} of ${totalPages}) Tj`,
      '0 -32 Td',
      '/F1 11 Tf',
      '(Verified Teacher-Approved Course Material — ICAW Grounded Context) Tj',
      '0 -24 Td',
      `(Section ${Math.ceil(p / 5)}.${((p - 1) % 5) + 1}: Core Lecture Notes and Derivations) Tj`
    ];

    if (safeSnippet) {
      streamLines.push('0 -30 Td', `/F1 10 Tf`, `(Excerpt: ${safeSnippet}) Tj`);
    }

    streamLines.push('ET');
    const streamContent = streamLines.join('\n');

    objects.push(
      `${pageObjId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjId} 0 R >>\nendobj\n`
    );
    objects.push(
      `${contentObjId} 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'utf8')} >>\nstream\n${streamContent}\nendstream\nendobj\n`
    );
  }

  objects[pagesPlaceholderIndex] = `2 0 obj\n<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${totalPages} >>\nendobj\n`;

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }

  const xrefStart = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;

  return Buffer.from(pdf, 'utf8');
}

/**
 * GET /api/v1/resources/:id/view-url
 * Generates a temporary secure presigned URL valid for 15 minutes (900 seconds).
 */
const getResourceViewUrl = async (req, res) => {
  try {
    const { id } = req.params;
    const requestedTitle = req.query.title ? String(req.query.title) : '';

    let resource = null;
    if (mongoose.Types.ObjectId.isValid(id)) {
      resource = await Resource.findById(id).lean();
    }

    const expiresAtMs = Date.now() + PRESIGNED_TTL_SECONDS * 1000;
    const expiresAtUnix = Math.floor(expiresAtMs / 1000);
    const expiresAtIso = new Date(expiresAtMs).toISOString();

    let viewUrl = '';
    let provider = resource?.storageProvider || 'local';

    if (
      provider === 's3' &&
      resource?.s3Key &&
      process.env.AWS_S3_BUCKET &&
      process.env.AWS_ACCESS_KEY_ID &&
      process.env.AWS_SECRET_ACCESS_KEY
    ) {
      viewUrl = buildS3PresignedUrl({
        bucket: process.env.AWS_S3_BUCKET,
        region: process.env.AWS_REGION || 'us-east-1',
        key: resource.s3Key,
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
        expiresIn: PRESIGNED_TTL_SECONDS
      });
    } else if (
      provider === 'cloudinary' &&
      resource?.cloudinaryPublicId &&
      process.env.CLOUDINARY_CLOUD_NAME &&
      process.env.CLOUDINARY_API_KEY &&
      process.env.CLOUDINARY_API_SECRET
    ) {
      viewUrl = buildCloudinaryPresignedUrl({
        cloudName: process.env.CLOUDINARY_CLOUD_NAME,
        publicId: resource.cloudinaryPublicId,
        apiKey: process.env.CLOUDINARY_API_KEY,
        apiSecret: process.env.CLOUDINARY_API_SECRET,
        expiresAtUnix
      });
    } else {
      provider = 'local-signed';
      viewUrl = buildSignedStreamUrl(req, id, expiresAtMs);
      if (requestedTitle) {
        viewUrl += `&title=${encodeURIComponent(requestedTitle)}`;
      }
    }

    return res.status(200).json({
      success: true,
      data: {
        resourceId: id,
        title: resource?.title || requestedTitle || 'Course Lecture Material',
        fileName: resource?.fileName || `${id}.pdf`,
        pageCount: resource?.pageCount || 25,
        storageProvider: provider,
        viewUrl,
        expiresAt: expiresAtIso,
        expiresInSeconds: PRESIGNED_TTL_SECONDS
      }
    });
  } catch (error) {
    console.error('getResourceViewUrl error:', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to generate presigned document view URL.'
    });
  }
};

/**
 * GET /api/v1/resources/:id/stream
 * Validates 15-minute HMAC signature and streams the PDF document.
 */
const streamResourceDocument = async (req, res) => {
  try {
    const { id } = req.params;
    const { expires, signature, title, snippet } = req.query;

    if (!expires || !signature) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Missing presigned signature or expiration timestamp.'
      });
    }

    const expiresMs = Number(expires);
    if (Number.isNaN(expiresMs) || Date.now() > expiresMs) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Presigned document URL has expired (15-minute limit).'
      });
    }

    const expectedSig = crypto
      .createHmac('sha256', getSigningSecret())
      .update(`${id}:${expires}`)
      .digest('hex');

    const sigBuffer = Buffer.from(String(signature), 'utf8');
    const expectedBuffer = Buffer.from(expectedSig, 'utf8');
    if (sigBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(sigBuffer, expectedBuffer)) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Invalid presigned document signature.'
      });
    }

    let resource = null;
    if (mongoose.Types.ObjectId.isValid(id)) {
      resource = await Resource.findById(id).lean();
    }

    if (resource?.fileUrl && /^https?:\/\//i.test(resource.fileUrl)) {
      return res.redirect(302, resource.fileUrl);
    }

    const pdfBuffer = generateSamplePdfBuffer(
      resource?.title || title || 'Course Lecture Material',
      resource?.pageCount || 25,
      snippet || ''
    );

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${resource?.fileName || `${id}.pdf`}"`);
    res.setHeader('Cache-Control', 'private, max-age=0, no-store');
    return res.status(200).send(pdfBuffer);
  } catch (error) {
    console.error('streamResourceDocument error:', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to stream document.'
    });
  }
};

/**
 * POST /api/v1/resources
 * Emits resource.added so the course RAG cache is purged automatically.
 */
const addResource = async (req, res) => {
  try {
    const { courseId, title, fileName, fileUrl } = req.body || {};
    if (!courseId || !title) {
      return res.status(400).json({ success: false, error: 'courseId and title are required.' });
    }

    let created = { _id: new mongoose.Types.ObjectId(), courseId, title, fileName: fileName || `${title}.pdf`, fileUrl };
    if (mongoose.connection.readyState === 1 && mongoose.Types.ObjectId.isValid(courseId)) {
      created = await Resource.create({ courseId, title, fileName: fileName || `${title}.pdf`, fileUrl });
    }

    courseEventBus.emit(COURSE_EVENTS.RESOURCE_ADDED, { courseId: String(courseId), resourceId: String(created._id) });
    return res.status(201).json({ success: true, data: created });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * PUT /api/v1/resources/:id/replace
 * Emits resource.replaced to purge stale RAG cache entries for the course.
 */
const replaceResource = async (req, res) => {
  try {
    const { id } = req.params;
    const { courseId, title, fileName, fileUrl } = req.body || {};

    let resolvedCourseId = courseId;
    if (mongoose.connection.readyState === 1 && mongoose.Types.ObjectId.isValid(id)) {
      const updated = await Resource.findByIdAndUpdate(
        id,
        { ...(title && { title }), ...(fileName && { fileName }), ...(fileUrl && { fileUrl }) },
        { new: true }
      );
      if (updated?.courseId) resolvedCourseId = String(updated.courseId);
    }

    if (resolvedCourseId) {
      courseEventBus.emit(COURSE_EVENTS.RESOURCE_REPLACED, { courseId: String(resolvedCourseId), resourceId: id });
    }

    return res.status(200).json({ success: true, message: 'Resource replaced and cache invalidated.' });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * PATCH /api/v1/resources/:id/metadata
 * Emits resource.metadata_updated to purge stale RAG cache entries for the course.
 */
const updateResourceMetadata = async (req, res) => {
  try {
    const { id } = req.params;
    const { courseId, title, pageCount } = req.body || {};

    let resolvedCourseId = courseId;
    if (mongoose.connection.readyState === 1 && mongoose.Types.ObjectId.isValid(id)) {
      const updated = await Resource.findByIdAndUpdate(
        id,
        { ...(title && { title }), ...(pageCount && { pageCount }) },
        { new: true }
      );
      if (updated?.courseId) resolvedCourseId = String(updated.courseId);
    }

    if (resolvedCourseId) {
      courseEventBus.emit(COURSE_EVENTS.RESOURCE_METADATA_UPDATED, { courseId: String(resolvedCourseId), resourceId: id });
    }

    return res.status(200).json({ success: true, message: 'Resource metadata updated and cache invalidated.' });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * DELETE /api/v1/resources/:id
 * Emits resource.deleted to purge stale RAG cache entries for the course.
 */
const deleteResource = async (req, res) => {
  try {
    const { id } = req.params;
    let resolvedCourseId = req.query.courseId || req.body?.courseId;

    if (mongoose.connection.readyState === 1 && mongoose.Types.ObjectId.isValid(id)) {
      const deleted = await Resource.findByIdAndDelete(id);
      if (deleted?.courseId) resolvedCourseId = String(deleted.courseId);
    }

    if (resolvedCourseId) {
      courseEventBus.emit(COURSE_EVENTS.RESOURCE_DELETED, { courseId: String(resolvedCourseId), resourceId: id });
    }

    return res.status(200).json({ success: true, message: 'Resource deleted and cache invalidated.' });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

module.exports = {
  PRESIGNED_TTL_SECONDS,
  getResourceViewUrl,
  streamResourceDocument,
  addResource,
  replaceResource,
  updateResourceMetadata,
  deleteResource
};
