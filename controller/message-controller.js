const mongoose = require('mongoose');
const Message = require('../modal/Message');
const Conversation = require('../modal/Conversation');
const ConversationUserState = require('../modal/ConversationUserState');
const { cleanupUnreferencedGridFsFile } = require('./image-controller');
const { emitToAuthenticatedUsers } = require('../utils/socket-emitter');
const { runAtomicConversationWork } = require('../utils/transaction-helper');
const { logUserActivity } = require('../utils/logger');
const {
    buildMessageDeletedEventPayload,
    isMessageParticipant,
    sanitizeMessageForUser
} = require('../utils/message-utils');

const createMessageController = ({
    messageModel = Message,
    conversationModel = Conversation,
    conversationUserStateModel,
    emitToUsers = emitToAuthenticatedUsers,
    cleanupAttachmentFile = cleanupUnreferencedGridFsFile,
    runInTransaction = null,
    isDatabaseReady = () => mongoose.connection.readyState === 1
} = {}) => {
    const effectiveStateModel =
        conversationUserStateModel !== undefined
            ? conversationUserStateModel
            : (messageModel === Message ? ConversationUserState : null);
    const newMessage = async (request, response) => {
        if (request.body.isIncognito) {
            logUserActivity('message.incognito', {
                conversationId: request.body.conversationId || null,
                senderId: request.body.senderId || null,
                receiverId: request.body.receiverId || null,
                type: request.body.type || 'text'
            });
            response.status(200).json({
                ...request.body,
                createdAt: new Date(),
                updatedAt: new Date()
            });
            return;
        }

        const now = new Date();
        const sanitizedBody = { ...request.body };
        delete sanitizedBody.createdAt;
        delete sanitizedBody.updatedAt;

        const conversationPreview = sanitizedBody.type === 'file'
            ? (sanitizedBody.text?.trim() || (sanitizedBody.attachment?.filename ? `📎 ${sanitizedBody.attachment.filename}` : 'Attachment'))
            : sanitizedBody.text;

        const created = new messageModel({
            ...sanitizedBody,
            createdAt: now,
            updatedAt: now
        });

        try {
            const useRealMongo = messageModel === Message && conversationModel === Conversation;
            const { result: savedMessage } = await runAtomicConversationWork(
                {
                    lockKey: sanitizedBody.conversationId,
                    useRealMongo,
                    runInTransaction,
                    allowNonReplicaFallback: true
                },
                async (session) => {
                    // Advance historyGeneration before/inside transaction so prior mutual-clear acks invalidate safely.
                    const updatePayload = {
                        $inc: { historyGeneration: 1 },
                        $set: {
                            message: conversationPreview,
                            updatedAt: now
                        }
                    };
                    if (session) {
                        await conversationModel.findByIdAndUpdate(
                            sanitizedBody.conversationId,
                            updatePayload,
                            { new: true, session }
                        );
                        return created.save({ session });
                    }
                    await conversationModel.findByIdAndUpdate(sanitizedBody.conversationId, updatePayload);
                    return created.save();
                }
            );
            response.status(200).json(savedMessage);
            logUserActivity('message.sent', {
                messageId: savedMessage?._id ? String(savedMessage._id) : null,
                conversationId: savedMessage?.conversationId || sanitizedBody.conversationId || null,
                senderId: savedMessage?.senderId || sanitizedBody.senderId || null,
                receiverId: savedMessage?.receiverId || sanitizedBody.receiverId || null,
                type: savedMessage?.type || 'text'
            });
        } catch (error) {
            response.status(500).json(error);
        }
    };

    const getMessage = async (request, response) => {
        try {
            const callerSub = typeof request.user?.sub === 'string' ? request.user.sub.trim() : '';
            if (!callerSub) {
                return response.status(401).json({ message: 'Authentication required.' });
            }

            const conversationId = typeof request.params?.id === 'string' ? request.params.id.trim() : '';
            if (!conversationId) {
                return response.status(400).json({ message: 'Conversation id is required.' });
            }

            if (conversationModel === Conversation && !mongoose.Types.ObjectId.isValid(conversationId)) {
                return response.status(400).json({ message: 'Invalid conversation id.' });
            }

            if (messageModel === Message && !isDatabaseReady()) {
                return response.status(503).json({ message: 'Database service is temporarily unavailable.' });
            }

            const conversation = await conversationModel.findById(conversationId);
            if (!conversation) {
                return response.status(404).json({ message: 'Conversation not found.' });
            }

            if (!Array.isArray(conversation.members) || !conversation.members.includes(callerSub)) {
                return response.status(403).json({ message: 'You are not authorized to view these messages.' });
            }

            const normalizedConvId = mongoose.Types.ObjectId.isValid(conversationId)
                ? new mongoose.Types.ObjectId(conversationId)
                : conversationId;
            const userState = effectiveStateModel
                ? await effectiveStateModel.findOne({ conversationId: normalizedConvId, userSub: callerSub })
                : null;
            const clearedAt = userState?.clearedAt ? new Date(userState.clearedAt) : null;
            const clearedAtMs = clearedAt && !Number.isNaN(clearedAt.getTime()) ? clearedAt.getTime() : null;

            const messageFilter = {
                conversationId,
                ...(clearedAtMs !== null ? { createdAt: { $gt: clearedAt } } : {})
            };

            const rawMessages = await messageModel.find(messageFilter).sort({ createdAt: 1 });
            const sanitized = (Array.isArray(rawMessages) ? rawMessages : [])
                .filter((msg) => {
                    if (!isMessageParticipant(msg, callerSub)) {
                        return false;
                    }
                    if (clearedAtMs !== null) {
                        const createdAtMs = msg?.createdAt ? new Date(msg.createdAt).getTime() : 0;
                        if (!Number.isFinite(createdAtMs) || createdAtMs <= clearedAtMs) {
                            return false;
                        }
                    }
                    return true;
                })
                .map((msg) => sanitizeMessageForUser(msg, callerSub));

            return response.status(200).json(sanitized);
        } catch (error) {
            return response.status(500).json({ message: error?.message || 'Failed to load messages.' });
        }
    };

    const markMessagesRead = async (request, response) => {
        try {
            const { conversationId, receiverId } = request.body;

            if (!conversationId || !receiverId) {
                response.status(400).json({ message: 'conversationId and receiverId are required.' });
                return;
            }

            const result = await messageModel.updateMany(
                { conversationId, receiverId, read: { $ne: true } },
                { read: true }
            );

            response.status(200).json({ modifiedCount: result.modifiedCount || 0 });
        } catch (error) {
            response.status(500).json(error);
        }
    };

    const deleteMessageForMe = async (request, response) => {
        try {
            const callerSub = typeof request.user?.sub === 'string' ? request.user.sub.trim() : '';
            if (!callerSub) {
                return response.status(401).json({ message: 'Authentication required.' });
            }

            const messageId = typeof request.params?.messageId === 'string'
                ? request.params.messageId.trim()
                : '';
            if (!messageId) {
                return response.status(400).json({ message: 'Message id is required.' });
            }

            if (String(messageId).startsWith('local-')) {
                return response.status(400).json({ message: 'Incognito messages cannot be deleted from message history.' });
            }

            if (messageModel === Message && !mongoose.Types.ObjectId.isValid(messageId)) {
                return response.status(400).json({ message: 'Invalid message id.' });
            }

            if (messageModel === Message && !isDatabaseReady()) {
                return response.status(503).json({ message: 'Database service is temporarily unavailable.' });
            }

            const existing = await messageModel.findById(messageId);
            if (!existing) {
                return response.status(404).json({ message: 'Message not found.' });
            }

            if (!isMessageParticipant(existing, callerSub)) {
                logUserActivity('message.delete_denied', {
                    actorSub: callerSub,
                    messageId: String(existing._id),
                    mode: 'deleteForMe',
                    reason: 'not_participant'
                }, 'warn');
                return response.status(403).json({ message: 'You are not authorized to delete this message.' });
            }

            const alreadyDeletedForCaller = Array.isArray(existing.deletedFor) && existing.deletedFor.includes(callerSub);
            const updated = alreadyDeletedForCaller
                ? existing
                : await messageModel.findOneAndUpdate(
                    {
                        _id: existing._id,
                        $or: [{ senderId: callerSub }, { receiverId: callerSub }]
                    },
                    { $addToSet: { deletedFor: callerSub } },
                    { new: true }
                );

            if (!updated) {
                return response.status(404).json({ message: 'Message not found.' });
            }

            if (!alreadyDeletedForCaller) {
                emitToUsers(
                    [callerSub],
                    'messageDeleted',
                    buildMessageDeletedEventPayload(updated, { mode: 'deleteForMe', actorSub: callerSub })
                );
                logUserActivity('message.deleted_for_me', {
                    actorSub: callerSub,
                    messageId: String(updated._id),
                    conversationId: updated.conversationId
                });
            }

            return response.status(200).json(sanitizeMessageForUser(updated, callerSub));
        } catch (error) {
            return response.status(500).json({ message: error?.message || 'Failed to delete message for me.' });
        }
    };

    const deleteMessageForEveryone = async (request, response) => {
        try {
            const callerSub = typeof request.user?.sub === 'string' ? request.user.sub.trim() : '';
            if (!callerSub) {
                return response.status(401).json({ message: 'Authentication required.' });
            }

            const messageId = typeof request.params?.messageId === 'string'
                ? request.params.messageId.trim()
                : '';
            if (!messageId) {
                return response.status(400).json({ message: 'Message id is required.' });
            }

            if (String(messageId).startsWith('local-')) {
                return response.status(400).json({ message: 'Incognito messages cannot be deleted from message history.' });
            }

            if (messageModel === Message && !mongoose.Types.ObjectId.isValid(messageId)) {
                return response.status(400).json({ message: 'Invalid message id.' });
            }

            if (messageModel === Message && !isDatabaseReady()) {
                return response.status(503).json({ message: 'Database service is temporarily unavailable.' });
            }

            const existing = await messageModel.findById(messageId);
            if (!existing) {
                return response.status(404).json({ message: 'Message not found.' });
            }

            if (!isMessageParticipant(existing, callerSub)) {
                logUserActivity('message.delete_denied', {
                    actorSub: callerSub,
                    messageId: String(existing._id),
                    mode: 'deleteForEveryone',
                    reason: 'not_participant'
                }, 'warn');
                return response.status(403).json({ message: 'You are not authorized to delete this message.' });
            }

            // No time restriction whatsoever: only sender identity is enforced.
            if (existing.senderId !== callerSub) {
                logUserActivity('message.delete_denied', {
                    actorSub: callerSub,
                    messageId: String(existing._id),
                    mode: 'deleteForEveryone',
                    reason: 'not_sender'
                }, 'warn');
                return response.status(403).json({ message: 'Only the message sender can delete this message for everyone.' });
            }

            if (existing.isDeletedForEveryone) {
                return response.status(200).json(sanitizeMessageForUser(existing, callerSub));
            }

            const previousAttachment = existing.attachment ? { ...existing.attachment } : null;
            const previousLegacyTextUrl = existing.type === 'file' ? (existing.text || '') : '';
            const deletedAt = new Date();

            const updated = await messageModel.findOneAndUpdate(
                {
                    _id: existing._id,
                    senderId: callerSub,
                    isDeletedForEveryone: { $ne: true }
                },
                {
                    $set: {
                        isDeletedForEveryone: true,
                        deletedAt,
                        deletedBy: callerSub,
                        type: 'text',
                        text: ''
                    },
                    $unset: {
                        attachment: 1
                    }
                },
                { new: true }
            );

            if (!updated) {
                const concurrentDoc = await messageModel.findById(existing._id);
                if (!concurrentDoc) {
                    return response.status(404).json({ message: 'Message not found.' });
                }
                return response.status(200).json(sanitizeMessageForUser(concurrentDoc, callerSub));
            }

            if (previousAttachment || previousLegacyTextUrl) {
                try {
                    await cleanupAttachmentFile({
                        attachment: previousAttachment,
                        legacyTextUrl: previousLegacyTextUrl,
                        messageModel
                    });
                } catch (cleanupError) {
                    console.error('GridFS cleanup check failed after message deletion:', cleanupError?.message || cleanupError);
                }
            }

            emitToUsers(
                [updated.senderId, updated.receiverId],
                'messageDeleted',
                buildMessageDeletedEventPayload(updated, { mode: 'deleteForEveryone', actorSub: callerSub })
            );

            logUserActivity('message.deleted_for_everyone', {
                actorSub: callerSub,
                messageId: String(updated._id),
                conversationId: updated.conversationId,
                hadAttachment: Boolean(previousAttachment || previousLegacyTextUrl)
            });

            return response.status(200).json(sanitizeMessageForUser(updated, callerSub));
        } catch (error) {
            return response.status(500).json({ message: error?.message || 'Failed to delete message for everyone.' });
        }
    };

    return {
        newMessage,
        getMessage,
        markMessagesRead,
        deleteMessageForMe,
        deleteMessageForEveryone
    };
};

const defaultController = createMessageController();

module.exports = {
    createMessageController,
    newMessage: defaultController.newMessage,
    getMessage: defaultController.getMessage,
    markMessagesRead: defaultController.markMessagesRead,
    deleteMessageForMe: defaultController.deleteMessageForMe,
    deleteMessageForEveryone: defaultController.deleteMessageForEveryone
};
