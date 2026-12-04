const path = require('path');

const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

const MIME_ALIASES = {
    'application/pdf': 'application/pdf',
    'image/png': 'image/png',
    'image/jpeg': 'image/jpeg',
    'image/jpg': 'image/jpeg',
};

const EXTENSION_TO_MIME = {
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
};

const MIME_DEFAULT_EXTENSION = {
    'application/pdf': '.pdf',
    'image/png': '.png',
    'image/jpeg': '.jpg',
};

const normalizeMimeType = (mimeType) => {
    if (typeof mimeType !== 'string') return null;
    const normalized = mimeType.split(';')[0].trim().toLowerCase();
    return MIME_ALIASES[normalized] || null;
};

const getMimeTypeForExtension = (ext) => {
    if (typeof ext !== 'string') return null;
    return EXTENSION_TO_MIME[ext.trim().toLowerCase()] || null;
};

const sanitizeFilename = (rawName, fallbackExtension = '') => {
    const rawString = typeof rawName === 'string' ? rawName : '';
    const base = path.posix.basename(rawString.replace(/\\/g, '/'));
    const normalized = base
        .normalize('NFC')
        // eslint-disable-next-line no-control-regex
        .replace(/[\x00-\x1f\x7f]/g, '')
        .replace(/[<>:"/\\|?*]/g, '_')
        .replace(/\.\.+/g, '.')
        .replace(/\s+/g, ' ')
        .trim();

    const parsed = path.parse(normalized);
    let cleanExt = parsed.ext.toLowerCase();
    let cleanBase = parsed.name.replace(/^[.\s]+|[.\s]+$/g, '');

    if (!cleanExt && fallbackExtension) {
        cleanExt = fallbackExtension;
    }

    if (!cleanBase) {
        cleanBase = 'attachment';
    }

    const maxBaseLength = Math.max(1, 180 - cleanExt.length);
    if (cleanBase.length > maxBaseLength) {
        cleanBase = cleanBase.slice(0, maxBaseLength).trim() || 'attachment';
    }

    return `${cleanBase}${cleanExt}`;
};

const validateFileExtensionAndMime = (originalname, mimetype) => {
    const canonicalMime = normalizeMimeType(mimetype);
    if (!canonicalMime) {
        return {
            valid: false,
            message: 'Unsupported file type. Only PDF, JPG, JPEG, and PNG files are allowed.'
        };
    }

    const ext = path.extname(typeof originalname === 'string' ? originalname : '').toLowerCase();
    if (!ext) {
        return {
            valid: false,
            message: 'File must include a valid extension (.pdf, .jpg, .jpeg, or .png).'
        };
    }

    const expectedMimeForExt = getMimeTypeForExtension(ext);
    if (!expectedMimeForExt || expectedMimeForExt !== canonicalMime) {
        return {
            valid: false,
            message: 'File extension does not match its content type.'
        };
    }

    return {
        valid: true,
        mimeType: canonicalMime,
        extension: ext,
        sanitizedFilename: sanitizeFilename(originalname, ext)
    };
};

const validateFileMagicBytes = (buffer, canonicalMimeType) => {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        return { valid: false, message: 'Uploaded file is empty or unreadable.' };
    }

    if (canonicalMimeType === 'application/pdf') {
        if (buffer.length < 5 || buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
            return { valid: false, message: 'Invalid PDF file content.' };
        }
        return { valid: true };
    }

    if (canonicalMimeType === 'image/png') {
        const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        if (buffer.length < 8 || !buffer.subarray(0, 8).equals(pngHeader)) {
            return { valid: false, message: 'Invalid PNG file content.' };
        }
        return { valid: true };
    }

    if (canonicalMimeType === 'image/jpeg') {
        if (
            buffer.length < 3 ||
            buffer[0] !== 0xff ||
            buffer[1] !== 0xd8 ||
            buffer[2] !== 0xff
        ) {
            return { valid: false, message: 'Invalid JPEG file content.' };
        }
        return { valid: true };
    }

    return { valid: false, message: 'Unsupported file content.' };
};

const encodeRFC5987ValueChars = (str) => {
    return encodeURIComponent(str)
        .replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
};

const sanitizeAsciiHeaderFallback = (filename) => {
    const asciiOnly = filename
        // eslint-disable-next-line no-control-regex
        .replace(/[^\x20-\x7E]/g, '_')
        .replace(/["\\]/g, '_')
        .trim();
    return asciiOnly || 'attachment';
};

const buildContentDispositionHeader = (filename) => {
    const safeName = sanitizeFilename(filename || 'attachment');
    const asciiFallback = sanitizeAsciiHeaderFallback(safeName);
    const encodedUtf8 = encodeRFC5987ValueChars(safeName);
    return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
};

const resolveLegacyFilename = (storedFilename = '') => {
    if (typeof storedFilename !== 'string' || !storedFilename.trim()) {
        return 'attachment';
    }
    return storedFilename.replace(/^\d+-blog-/, '');
};

module.exports = {
    MAX_FILE_SIZE_BYTES,
    MIME_DEFAULT_EXTENSION,
    normalizeMimeType,
    getMimeTypeForExtension,
    sanitizeFilename,
    validateFileExtensionAndMime,
    validateFileMagicBytes,
    buildContentDispositionHeader,
    resolveLegacyFilename
};
