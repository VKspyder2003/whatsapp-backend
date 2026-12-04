const crypto = require('crypto');
const path = require('path');
const mongoose = require('mongoose');
const {
    MIME_DEFAULT_EXTENSION,
    getMimeTypeForExtension,
    normalizeMimeType,
    sanitizeFilename,
    validateFileExtensionAndMime,
    validateFileMagicBytes,
    buildContentDispositionHeader,
    resolveLegacyFilename
} = require('../utils/file-validation');

const GRIDFS_BUCKET_NAME = 'photos';
const LEGACY_GRIDFS_BUCKET_NAME = 'fs';

let primaryBucket = null;
let legacyBucket = null;

const getDefaultBuckets = () => {
    const conn = mongoose.connection;
    if (conn.readyState !== 1 || !conn.db) {
        return { primaryBucket: null, legacyBucket: null };
    }

    if (!primaryBucket) {
        primaryBucket = new mongoose.mongo.GridFSBucket(conn.db, {
            bucketName: GRIDFS_BUCKET_NAME
        });
    }
    if (!legacyBucket) {
        legacyBucket = new mongoose.mongo.GridFSBucket(conn.db, {
            bucketName: LEGACY_GRIDFS_BUCKET_NAME
        });
    }

    return { primaryBucket, legacyBucket };
};

mongoose.connection.once('open', () => {
    getDefaultBuckets();
});

const getBaseServerUrl = () => {
    return process.env.SERVER_URL || `http://localhost:${process.env.PORT || 8000}`;
};

const createFileController = ({
    getBuckets = getDefaultBuckets,
    getServerUrl = getBaseServerUrl
} = {}) => {
    const uploadImage = async (request, response) => {
        try {
            if (!request.file) {
                return response.status(400).json({ message: 'No file provided for upload.' });
            }

            const typeCheck = validateFileExtensionAndMime(
                request.file.originalname,
                request.file.mimetype
            );
            if (!typeCheck.valid) {
                return response.status(400).json({ message: typeCheck.message });
            }

            const magicCheck = validateFileMagicBytes(request.file.buffer, typeCheck.mimeType);
            if (!magicCheck.valid) {
                return response.status(400).json({ message: magicCheck.message });
            }

            const { primaryBucket: bucket } = getBuckets();
            if (!bucket) {
                return response.status(503).json({
                    message: 'File storage service is temporarily unavailable.'
                });
            }

            const safeOriginalName = typeCheck.sanitizedFilename;
            const storageKey = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${typeCheck.extension}`;

            const fileId = await new Promise((resolve, reject) => {
                const uploadStream = bucket.openUploadStream(storageKey, {
                    contentType: typeCheck.mimeType,
                    metadata: {
                        originalName: safeOriginalName,
                        mimeType: typeCheck.mimeType,
                        size: request.file.size,
                        extension: typeCheck.extension
                    }
                });

                uploadStream.once('finish', () => resolve(uploadStream.id));
                uploadStream.once('error', reject);
                uploadStream.end(request.file.buffer);
            });

            const fileIdString = String(fileId);
            const fileUrl = `${getServerUrl()}/file/${fileIdString}`;

            return response.status(200).json({
                fileId: fileIdString,
                url: fileUrl,
                filename: safeOriginalName,
                mimeType: typeCheck.mimeType,
                size: request.file.size
            });
        } catch (error) {
            return response.status(500).json({
                message: error.message || 'Failed to upload file.'
            });
        }
    };

    const findFileInBucket = async (bucket, identifier) => {
        if (!bucket) return null;

        if (mongoose.Types.ObjectId.isValid(identifier)) {
            const byId = await bucket.find({ _id: new mongoose.Types.ObjectId(identifier) }).toArray();
            if (byId.length > 0) {
                return byId[0];
            }
        }

        const byFilename = await bucket.find({ filename: identifier }).toArray();
        return byFilename.length > 0 ? byFilename[0] : null;
    };

    const getImage = async (request, response) => {
        try {
            const rawIdentifier = typeof request.params?.filename === 'string'
                ? request.params.filename.trim()
                : '';

            if (!rawIdentifier || rawIdentifier.includes('/') || rawIdentifier.includes('\\') || rawIdentifier.includes('..')) {
                return response.status(400).json({ message: 'Invalid file identifier.' });
            }

            const { primaryBucket: bucket, legacyBucket: fallbackBucket } = getBuckets();
            if (!bucket) {
                return response.status(503).json({
                    message: 'File storage service is temporarily unavailable.'
                });
            }

            let targetBucket = bucket;
            let file = await findFileInBucket(bucket, rawIdentifier);

            if (!file && fallbackBucket) {
                const legacyFile = await findFileInBucket(fallbackBucket, rawIdentifier);
                if (legacyFile) {
                    targetBucket = fallbackBucket;
                    file = legacyFile;
                }
            }

            if (!file) {
                return response.status(404).json({ message: 'File not found.' });
            }

            const rawName = file.metadata?.originalName || resolveLegacyFilename(file.filename);
            const resolvedMime =
                normalizeMimeType(file.metadata?.mimeType || file.contentType) ||
                getMimeTypeForExtension(path.extname(rawName)) ||
                'application/octet-stream';

            const ext = path.extname(rawName).toLowerCase();
            const fallbackExt = MIME_DEFAULT_EXTENSION[resolvedMime] || '';
            const safeDownloadName = sanitizeFilename(
                rawName,
                ext || fallbackExt
            );

            response.setHeader('Content-Type', resolvedMime);
            if (typeof file.length === 'number') {
                response.setHeader('Content-Length', String(file.length));
            }
            response.setHeader('Content-Disposition', buildContentDispositionHeader(safeDownloadName));
            response.setHeader('X-Content-Type-Options', 'nosniff');
            response.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, Content-Type, Content-Length');

            const readStream = targetBucket.openDownloadStream(file._id);
            readStream.on('error', (streamError) => {
                if (!response.headersSent) {
                    response.status(500).json({ message: streamError.message || 'Failed to read file.' });
                } else {
                    response.destroy(streamError);
                }
            });

            return readStream.pipe(response);
        } catch (error) {
            return response.status(500).json({ message: error.message || 'Failed to download file.' });
        }
    };

    return { uploadImage, getImage };
};

const defaultController = createFileController();

module.exports = {
    uploadImage: defaultController.uploadImage,
    getImage: defaultController.getImage,
    createFileController,
    GRIDFS_BUCKET_NAME
};
