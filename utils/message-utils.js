const toPlainMessage = (messageDoc) => {
    if (!messageDoc) return null;
    return typeof messageDoc.toObject === 'function'
        ? messageDoc.toObject()
        : { ...messageDoc };
};

const normalizeSub = (value) => (
    typeof value === 'string' ? value.trim() : ''
);

const isMessageParticipant = (messageDoc, userSub) => {
    const sub = normalizeSub(userSub);
    if (!messageDoc || !sub) return false;
    return messageDoc.senderId === sub || messageDoc.receiverId === sub;
};

const isMessageDeletedForUser = (messageDoc, userSub) => {
    const sub = normalizeSub(userSub);
    if (!messageDoc || !sub || !Array.isArray(messageDoc.deletedFor)) {
        return false;
    }
    return messageDoc.deletedFor.includes(sub);
};

const extractFileIdentifierFromUrl = (rawUrl) => {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
        return '';
    }
    const cleanUrl = rawUrl.split('?')[0].split('#')[0];
    const match = cleanUrl.match(/\/file\/([^/]+)$/i);
    if (!match?.[1]) {
        return '';
    }
    try {
        return decodeURIComponent(match[1]).trim();
    } catch (_error) {
        return match[1].trim();
    }
};

const extractFileIdentifierFromMessage = (messageDoc) => {
    const fileId = typeof messageDoc?.attachment?.fileId === 'string'
        ? messageDoc.attachment.fileId.trim()
        : '';
    if (fileId) {
        return fileId;
    }

    const attachmentUrlId = extractFileIdentifierFromUrl(messageDoc?.attachment?.url);
    if (attachmentUrlId) {
        return attachmentUrlId;
    }

    if (messageDoc?.type === 'file') {
        return extractFileIdentifierFromUrl(messageDoc?.text);
    }

    return '';
};

const messageReferencesFile = (messageDoc, fileIdentifiers) => {
    const targets = Array.isArray(fileIdentifiers)
        ? fileIdentifiers.map((id) => String(id || '').trim()).filter(Boolean)
        : [String(fileIdentifiers || '').trim()].filter(Boolean);

    if (targets.length === 0 || !messageDoc) {
        return false;
    }

    const directFileId = typeof messageDoc?.attachment?.fileId === 'string'
        ? messageDoc.attachment.fileId.trim()
        : '';
    const attachmentUrlId = extractFileIdentifierFromUrl(messageDoc?.attachment?.url);
    const legacyTextUrlId = messageDoc?.type === 'file'
        ? extractFileIdentifierFromUrl(messageDoc?.text)
        : '';

    return targets.some((target) => (
        directFileId === target ||
        attachmentUrlId === target ||
        legacyTextUrlId === target
    ));
};

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const buildFileReferenceMongoQuery = (identifiers) => {
    const uniqueIds = [...new Set(
        (Array.isArray(identifiers) ? identifiers : [identifiers])
            .map((id) => String(id || '').trim())
            .filter(Boolean)
    )];

    const orClauses = [];
    for (const id of uniqueIds) {
        const escaped = escapeRegExp(id);
        const urlRegex = new RegExp(`/file/${escaped}(?:[?#].*)?$`, 'i');
        const encodedRegex = new RegExp(`/file/${escapeRegExp(encodeURIComponent(id))}(?:[?#].*)?$`, 'i');

        orClauses.push(
            { 'attachment.fileId': id },
            { 'attachment.url': urlRegex },
            { 'attachment.url': encodedRegex },
            { type: 'file', text: urlRegex },
            { type: 'file', text: encodedRegex }
        );
    }

    return {
        isDeletedForEveryone: { $ne: true },
        $or: orClauses
    };
};

const sanitizeMessageForUser = (messageDoc, viewerSub) => {
    const raw = toPlainMessage(messageDoc);
    if (!raw) return null;

    const sub = normalizeSub(viewerSub);
    const deletedForMe = isMessageDeletedForUser(raw, sub);
    const deletedForEveryone = Boolean(raw.isDeletedForEveryone);
    const hiddenForViewer = deletedForMe || deletedForEveryone;

    const sanitized = {
        _id: raw._id !== undefined && raw._id !== null ? String(raw._id) : undefined,
        conversationId: raw.conversationId,
        senderId: raw.senderId,
        receiverId: raw.receiverId,
        type: hiddenForViewer ? 'text' : (raw.type || 'text'),
        text: hiddenForViewer ? '' : (typeof raw.text === 'string' ? raw.text : ''),
        read: Boolean(raw.read),
        deletedFor: deletedForMe && sub ? [sub] : [],
        isDeletedForEveryone: deletedForEveryone,
        deletedAt: deletedForEveryone ? (raw.deletedAt || null) : null,
        deletedBy: deletedForEveryone ? (raw.deletedBy || raw.senderId || null) : null,
        createdAt: raw.createdAt,
        ...(raw.updatedAt ? { updatedAt: raw.updatedAt } : {})
    };

    if (!hiddenForViewer && raw.attachment) {
        sanitized.attachment = { ...raw.attachment };
    }

    return sanitized;
};

const buildMessageDeletedEventPayload = (messageDoc, { mode, actorSub } = {}) => {
    const raw = toPlainMessage(messageDoc);
    if (!raw) return null;

    const deletedForEveryone = Boolean(raw.isDeletedForEveryone) || mode === 'deleteForEveryone';
    const normalizedActor = normalizeSub(actorSub);

    return {
        _id: String(raw._id),
        messageId: String(raw._id),
        conversationId: raw.conversationId,
        senderId: raw.senderId,
        receiverId: raw.receiverId,
        mode: deletedForEveryone ? 'deleteForEveryone' : 'deleteForMe',
        isDeletedForEveryone: deletedForEveryone,
        ...(mode === 'deleteForMe' && normalizedActor ? { deletedFor: [normalizedActor] } : {}),
        deletedBy: deletedForEveryone ? (raw.deletedBy || raw.senderId || normalizedActor || null) : null,
        deletedAt: deletedForEveryone ? (raw.deletedAt || null) : null,
        createdAt: raw.createdAt
    };
};

module.exports = {
    toPlainMessage,
    normalizeSub,
    isMessageParticipant,
    isMessageDeletedForUser,
    extractFileIdentifierFromUrl,
    extractFileIdentifierFromMessage,
    messageReferencesFile,
    buildFileReferenceMongoQuery,
    sanitizeMessageForUser,
    buildMessageDeletedEventPayload
};
