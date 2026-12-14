const crypto = require('crypto');
const path = require('path');
const mongoose = require('mongoose');
const Message = require('../modal/Message');
const ConversationUserState = require('../modal/ConversationUserState');
const {
    buildFileReferenceMongoQuery,
    extractFileIdentifierFromMessage,
    isMessageDeletedForUser,
    isMessageParticipant,
    messageReferencesFile
} = require('../utils/message-utils');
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
const { logUserActivity } = require('../utils/logger');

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

const findBucketFileByIdentifier = async (bucket, identifier) => {
    if (!bucket || !identifier) return null;

    if (mongoose.Types.ObjectId.isValid(identifier)) {
        const byId = await bucket.find({ _id: new mongoose.Types.ObjectId(identifier) }).toArray();
        if (byId.length > 0) {
            return byId[0];
        }
    }

    const byFilename = await bucket.find({ filename: identifier }).toArray();
    return byFilename.length > 0 ? byFilename[0] : null;
};

const cleanupUnreferencedGridFsFile = async ({
    attachment,
    legacyTextUrl = '',
    getBuckets = getDefaultBuckets,
    messageModel = Message,
    isDatabaseReady = () => mongoose.connection.readyState === 1
} = {}) => {
    const identifier = extractFileIdentifierFromMessage({
        attachment,
        type: legacyTextUrl ? 'file' : undefined,
        text: legacyTextUrl
    });
    if (!identifier) {
        return { deleted: false, reason: 'no_file_identifier' };
    }

    if (messageModel === Message && !isDatabaseReady()) {
        throw new Error('Database service is unavailable for attachment cleanup verification.');
    }

    const { primaryBucket, legacyBucket } = getBuckets();
    if (!primaryBucket && !legacyBucket) {
        return { deleted: false, reason: 'storage_unavailable' };
    }

    let targetBucket = primaryBucket;
    let file = await findBucketFileByIdentifier(primaryBucket, identifier);

    if (!file && legacyBucket) {
        const legacyFile = await findBucketFileByIdentifier(legacyBucket, identifier);
        if (legacyFile) {
            targetBucket = legacyBucket;
            file = legacyFile;
        }
    }

    if (!file) {
        return { deleted: false, reason: 'not_found' };
    }

    const allIdentifiers = [identifier, String(file._id), file.filename].filter(Boolean);
    const activeReferences = await messageModel.find(buildFileReferenceMongoQuery(allIdentifiers));
    const hasRemainingReference = Array.isArray(activeReferences) && activeReferences.some((msg) => (
        !msg?.isDeletedForEveryone && messageReferencesFile(msg, allIdentifiers)
    ));

    if (hasRemainingReference) {
        return {
            deleted: false,
            reason: 'shared_reference',
            fileId: String(file._id)
        };
    }

    await targetBucket.delete(file._id);
    return {
        deleted: true,
        fileId: String(file._id)
    };
};

const createFileController = ({
    getBuckets = getDefaultBuckets,
    getServerUrl = getBaseServerUrl,
    messageModel = Message,
    conversationUserStateModel,
    isDatabaseReady = () => mongoose.connection.readyState === 1
} = {}) => {
    const effectiveStateModel =
        conversationUserStateModel !== undefined
            ? conversationUserStateModel
            : (messageModel === Message ? ConversationUserState : null);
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
                logUserActivity('file.upload_rejected', {
                    userSub: request.user?.sub || null,
                    reason: 'invalid_type_or_extension'
                }, 'warn');
                return response.status(400).json({ message: typeCheck.message });
            }

            const magicCheck = validateFileMagicBytes(request.file.buffer, typeCheck.mimeType);
            if (!magicCheck.valid) {
                logUserActivity('file.upload_rejected', {
                    userSub: request.user?.sub || null,
                    reason: 'invalid_magic_bytes',
                    mimeType: typeCheck.mimeType
                }, 'warn');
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

            logUserActivity('file.uploaded', {
                userSub: request.user?.sub || null,
                fileId: fileIdString,
                mimeType: typeCheck.mimeType,
                size: request.file.size
            });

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
            const callerSub = typeof request.user?.sub === 'string' ? request.user.sub.trim() : '';
            if (!callerSub) {
                return response.status(401).json({ message: 'Authentication required.' });
            }

            const rawIdentifier = typeof request.params?.filename === 'string'
                ? request.params.filename.trim()
                : '';

            if (!rawIdentifier || rawIdentifier.includes('/') || rawIdentifier.includes('\\') || rawIdentifier.includes('..')) {
                return response.status(400).json({ message: 'Invalid file identifier.' });
            }

            if (messageModel === Message && !isDatabaseReady()) {
                return response.status(503).json({
                    message: 'Database service is temporarily unavailable.'
                });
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

            const lookupIdentifiers = [
                rawIdentifier,
                ...(file ? [String(file._id), file.filename] : [])
            ].filter(Boolean);

            const refQuery = buildFileReferenceMongoQuery(lookupIdentifiers);
            // Include globally deleted records too when evaluating whether the requester had access that was revoked.
            const candidateMessages = await messageModel.find({ $or: refQuery.$or });
            const referencingMessages = Array.isArray(candidateMessages)
                ? candidateMessages.filter((msg) => messageReferencesFile(msg, lookupIdentifiers))
                : [];

            if (!file && referencingMessages.length === 0) {
                return response.status(404).json({ message: 'File not found.' });
            }

            const participantMessages = referencingMessages.filter((msg) => isMessageParticipant(msg, callerSub));
            if (participantMessages.length === 0) {
                logUserActivity('file.access_denied', {
                    userSub: callerSub,
                    fileIdentifier: rawIdentifier,
                    reason: 'not_participant'
                }, 'warn');
                return response.status(403).json({
                    message: 'Access denied. You are not authorized to access this attachment.'
                });
            }

            let clearedAtByConvId = new Map();
            if (effectiveStateModel) {
                const userStates = await effectiveStateModel.find({ userSub: callerSub });
                for (const state of Array.isArray(userStates) ? userStates : []) {
                    if (state?.conversationId && state?.clearedAt) {
                        const clearedAtMs = new Date(state.clearedAt).getTime();
                        if (!Number.isNaN(clearedAtMs)) {
                            clearedAtByConvId.set(String(state.conversationId), clearedAtMs);
                        }
                    }
                }
            }

            const activeCallerMessages = participantMessages.filter((msg) => {
                if (msg.isDeletedForEveryone || isMessageDeletedForUser(msg, callerSub)) {
                    return false;
                }
                const clearedAtMs = msg.conversationId
                    ? clearedAtByConvId.get(String(msg.conversationId))
                    : undefined;
                if (clearedAtMs !== undefined) {
                    const msgCreatedMs = msg.createdAt ? new Date(msg.createdAt).getTime() : 0;
                    if (!Number.isFinite(msgCreatedMs) || msgCreatedMs <= clearedAtMs) {
                        return false;
                    }
                }
                return true;
            });
            if (activeCallerMessages.length === 0) {
                logUserActivity('file.access_denied', {
                    userSub: callerSub,
                    fileIdentifier: rawIdentifier,
                    reason: 'deleted_or_cleared'
                }, 'warn');
                return response.status(403).json({
                    message: 'Access denied. This attachment is no longer available to you.'
                });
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

            logUserActivity('file.downloaded', {
                userSub: callerSub,
                fileId: String(file._id),
                mimeType: resolvedMime,
                size: file.length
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
    cleanupUnreferencedGridFsFile,
    GRIDFS_BUCKET_NAME
};
