const mongoose = require('mongoose');
const Conversation = require('../modal/Conversation');
const ConversationUserState = require('../modal/ConversationUserState');
const Message = require('../modal/Message');
const User = require('../modal/User');
const { cleanupUnreferencedGridFsFile } = require('./image-controller');
const { emitToAuthenticatedUsers } = require('../utils/socket-emitter');
const { extractFileIdentifierFromMessage, sanitizeMessageForUser } = require('../utils/message-utils');
const { runAtomicConversationWork } = require('../utils/transaction-helper');
const { logUserActivity } = require('../utils/logger');

const isDuplicateKeyError = (error) =>
    error?.code === 11000 ||
    error?.code === 11001 ||
    (typeof error?.message === 'string' && /E11000|duplicate key/i.test(error.message));

const toObjectIdOrString = (id) =>
    mongoose.Types.ObjectId.isValid(id) ? new mongoose.Types.ObjectId(id) : id;

const getMemberPairKey = (userA, userB) =>
    [String(userA).trim(), String(userB).trim()].sort().join(':');

const sanitizeConversationForSummary = (conversationDoc, sanitizedLastMessage) => {
    const raw = typeof conversationDoc?.toObject === 'function'
        ? conversationDoc.toObject()
        : { ...conversationDoc };

    return {
        _id: raw._id,
        members: Array.isArray(raw.members) ? [...raw.members] : [],
        createdAt: raw.createdAt,
        updatedAt: raw.updatedAt,
        // Never leak raw Conversation.message when the caller cleared history or deleted the last message.
        message: sanitizedLastMessage?.text || ''
    };
};

const collectUniqueAttachmentsFromMessages = (messages = []) => {
    const seen = new Set();
    const collected = [];

    for (const msg of Array.isArray(messages) ? messages : []) {
        const legacyTextUrl = msg?.type === 'file' ? (msg.text || '') : '';
        const identifier = extractFileIdentifierFromMessage(msg);
        if (!identifier || seen.has(identifier)) {
            continue;
        }
        seen.add(identifier);
        collected.push({
            identifier,
            attachment: msg?.attachment ? { ...msg.attachment } : null,
            legacyTextUrl
        });
    }

    return collected;
};

const createConversationController = ({
    conversationModel = Conversation,
    messageModel = Message,
    userModel = User,
    conversationUserStateModel,
    emitToUsers = emitToAuthenticatedUsers,
    cleanupAttachmentFile = cleanupUnreferencedGridFsFile,
    runInTransaction = null,
    isDatabaseReady = () => mongoose.connection.readyState === 1
} = {}) => {
    const effectiveStateModel =
        conversationUserStateModel !== undefined
            ? conversationUserStateModel
            : (conversationModel === Conversation ? ConversationUserState : null);

    const newConversation = async (req, res) => {
        const senderId = typeof req.body?.senderId === 'string' ? req.body.senderId.trim() : '';
        const receiverId = typeof req.body?.receiverId === 'string' ? req.body.receiverId.trim() : '';

        if (!senderId || !receiverId) {
            res.status(400).json({ message: 'senderId and receiverId are required.' });
            return;
        }

        const memberPairKey = getMemberPairKey(senderId, receiverId);

        const exist = await conversationModel.findOne({
            $or: [
                { members: { $all: [receiverId, senderId] } },
                { memberPairKey }
            ]
        });

        if (exist) {
            res.status(200).json('Conversation already exists');
            return;
        }

        const created = new conversationModel({
            members: [senderId, receiverId],
            memberPairKey,
            historyGeneration: 0
        });

        try {
            const savedConversation = await created.save();
            logUserActivity('conversation.created', {
                conversationId: String(savedConversation._id),
                members: Array.isArray(savedConversation.members) ? savedConversation.members : [senderId, receiverId]
            });
            res.status(200).json(savedConversation);
        } catch (error) {
            if (isDuplicateKeyError(error)) {
                res.status(200).json('Conversation already exists');
                return;
            }
            res.status(500).json(error);
        }
    };

    const getConversation = async (req, res) => {
        try {
            const conversation = await conversationModel.findOne({
                members: { $all: [req.body.senderId, req.body.receiverId] }
            });
            res.status(200).json(conversation);
        } catch (error) {
            res.status(500).json(error);
        }
    };

    const getUserConversations = async (req, res) => {
        try {
            const callerSub = typeof req.user?.sub === 'string' ? req.user.sub.trim() : '';
            if (!callerSub) {
                return res.status(401).json({ message: 'Authentication required.' });
            }

            const requestedUserId = typeof req.params?.userId === 'string' ? req.params.userId.trim() : '';
            if (!requestedUserId) {
                return res.status(400).json({ message: 'User id is required.' });
            }

            if (requestedUserId !== callerSub) {
                return res.status(403).json({ message: 'Access denied.' });
            }

            const conversations = await conversationModel.find({ members: callerSub }).sort({ updatedAt: -1 });
            const otherUserIds = conversations
                .map((conversation) => conversation.members.find((member) => member !== callerSub))
                .filter(Boolean);
            const [users, userStates] = await Promise.all([
                userModel.find({ sub: { $in: otherUserIds } }),
                effectiveStateModel
                    ? effectiveStateModel.find({ userSub: callerSub })
                    : Promise.resolve([])
            ]);
            const usersBySub = new Map(users.map((user) => [user.sub, user]));
            const clearStateByConvId = new Map(
                (Array.isArray(userStates) ? userStates : [])
                    .filter((state) => state?.conversationId)
                    .map((state) => [String(state.conversationId), state])
            );

            const conversationSummaries = await Promise.all(conversations.map(async (conversation) => {
                const otherUserId = conversation.members.find((member) => member !== callerSub);
                const convId = String(conversation._id);
                const userState = clearStateByConvId.get(convId) || null;
                const clearedAt = userState?.clearedAt ? new Date(userState.clearedAt) : null;
                const clearedAtValid = Boolean(clearedAt && !Number.isNaN(clearedAt.getTime()));
                const postClearFilter = clearedAtValid ? { createdAt: { $gt: clearedAt } } : {};

                const [latestAnyMessage, latestVisibleMessage, unreadCount] = await Promise.all([
                    messageModel.findOne({ conversationId: convId, ...postClearFilter }).sort({ createdAt: -1 }),
                    messageModel.findOne({
                        conversationId: convId,
                        ...postClearFilter,
                        deletedFor: { $ne: callerSub }
                    }).sort({ createdAt: -1 }),
                    messageModel.countDocuments({
                        conversationId: convId,
                        ...postClearFilter,
                        receiverId: callerSub,
                        read: { $ne: true },
                        deletedFor: { $ne: callerSub },
                        isDeletedForEveryone: { $ne: true }
                    })
                ]);

                const effectiveLastMessage = latestVisibleMessage || latestAnyMessage;
                const sanitizedLastMessage = effectiveLastMessage
                    ? sanitizeMessageForUser(effectiveLastMessage, callerSub)
                    : null;

                return {
                    conversation: sanitizeConversationForSummary(conversation, sanitizedLastMessage),
                    user: usersBySub.get(otherUserId),
                    lastMessage: sanitizedLastMessage,
                    unreadCount: sanitizedLastMessage ? unreadCount : 0,
                    ...(clearedAtValid ? { clearedAt: clearedAt.toISOString() } : {}),
                    updatedAt: latestAnyMessage?.createdAt || conversation.updatedAt
                };
            }));

            return res.status(200).json(
                conversationSummaries
                    .filter((item) => item.user && item.lastMessage)
                    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
            );
        } catch (error) {
            return res.status(500).json({ message: error?.message || 'Failed to load conversations.' });
        }
    };

    const clearConversation = async (req, res) => {
        try {
            const callerSub = typeof req.user?.sub === 'string' ? req.user.sub.trim() : '';
            if (!callerSub) {
                return res.status(401).json({ message: 'Authentication required.' });
            }

            const conversationId = typeof req.params?.id === 'string' ? req.params.id.trim() : '';
            if (!conversationId) {
                return res.status(400).json({ message: 'Conversation id is required.' });
            }

            if (conversationModel === Conversation && !mongoose.Types.ObjectId.isValid(conversationId)) {
                return res.status(400).json({ message: 'Invalid conversation id.' });
            }

            if (conversationModel === Conversation && !isDatabaseReady()) {
                return res.status(503).json({ message: 'Database service is temporarily unavailable.' });
            }

            if (!effectiveStateModel) {
                return res.status(500).json({ message: 'Conversation state storage is not configured.' });
            }

            const conversation = await conversationModel.findById(conversationId);
            if (!conversation) {
                return res.status(404).json({ message: 'Conversation not found.' });
            }

            if (!Array.isArray(conversation.members) || !conversation.members.includes(callerSub)) {
                logUserActivity('conversation.clear_denied', { callerSub, conversationId }, 'warn');
                return res.status(403).json({ message: 'You are not authorized to clear this conversation.' });
            }

            const uniqueMembers = [...new Set(conversation.members.filter(Boolean))];
            const normalizedConvId = toObjectIdOrString(conversation._id || conversationId);
            const clearedAt = new Date();
            const observedGeneration = Number.isFinite(Number(conversation.historyGeneration))
                ? Number(conversation.historyGeneration)
                : 0;

            let stateDoc;
            try {
                stateDoc = await effectiveStateModel.findOneAndUpdate(
                    { conversationId: normalizedConvId, userSub: callerSub },
                    {
                        $max: { clearedAt },
                        $set: { purgeAckGeneration: observedGeneration },
                        $setOnInsert: {
                            conversationId: normalizedConvId,
                            userSub: callerSub
                        }
                    },
                    { upsert: true, new: true, setDefaultsOnInsert: true }
                );
            } catch (error) {
                if (!isDuplicateKeyError(error)) {
                    throw error;
                }
                stateDoc = await effectiveStateModel.findOneAndUpdate(
                    { conversationId: normalizedConvId, userSub: callerSub },
                    {
                        $max: { clearedAt },
                        $set: { purgeAckGeneration: observedGeneration }
                    },
                    { new: true }
                );
            }

            const effectiveClearedAt = (stateDoc?.clearedAt ? new Date(stateDoc.clearedAt) : clearedAt).toISOString();
            const partnerSub = uniqueMembers.find((member) => member !== callerSub) || null;

            const allStates = await effectiveStateModel.find({ conversationId: normalizedConvId });
            const stateBySub = new Map(
                (Array.isArray(allStates) ? allStates : []).map((st) => [st.userSub, st])
            );
            const allParticipantsAcknowledged =
                uniqueMembers.length > 0 &&
                uniqueMembers.every((memberSub) => {
                    const st = stateBySub.get(memberSub);
                    return Boolean(st?.clearedAt) && Number(st?.purgeAckGeneration) === observedGeneration;
                });

            if (!allParticipantsAcknowledged) {
                emitToUsers(
                    [callerSub],
                    'chatCleared',
                    {
                        conversationId: String(conversation._id),
                        userSub: callerSub,
                        partnerSub,
                        clearedAt: effectiveClearedAt
                    }
                );

                logUserActivity('conversation.cleared', {
                    userSub: callerSub,
                    conversationId: String(conversation._id),
                    clearedAt: effectiveClearedAt,
                    conversationDeleted: false
                });

                return res.status(200).json({
                    success: true,
                    message: 'Conversation cleared successfully',
                    conversationId: String(conversation._id),
                    userSub: callerSub,
                    clearedAt: effectiveClearedAt,
                    conversationDeleted: false
                });
            }

            // Mutual clear reached: execute atomic permanent cleanup inside a DB transaction.
            const useRealMongo = conversationModel === Conversation && effectiveStateModel === ConversationUserState;
            const txExec = await runAtomicConversationWork(
                {
                    lockKey: conversation._id,
                    useRealMongo,
                    runInTransaction,
                    allowNonReplicaFallback: false
                },
                async (session) => {
                    const txConv = session
                        ? await conversationModel.findById(conversation._id, null, { session })
                        : await conversationModel.findById(conversation._id);

                    if (!txConv) {
                        // Already deleted by a concurrent peer clear: remove any orphaned clear state for this ID.
                        if (session) {
                            await effectiveStateModel.deleteMany({ conversationId: normalizedConvId }, { session });
                        } else {
                            await effectiveStateModel.deleteMany({ conversationId: normalizedConvId });
                        }
                        return { deleted: false, alreadyDeleted: true, collectedAttachments: [], members: uniqueMembers };
                    }

                    const txGen = Number.isFinite(Number(txConv.historyGeneration))
                        ? Number(txConv.historyGeneration)
                        : 0;
                    if (txGen !== observedGeneration) {
                        return { deleted: false, abortReason: 'generation_changed', collectedAttachments: [], members: uniqueMembers };
                    }

                    const txStates = session
                        ? await effectiveStateModel.find({ conversationId: normalizedConvId }, null, { session })
                        : await effectiveStateModel.find({ conversationId: normalizedConvId });

                    const txStateBySub = new Map(
                        (Array.isArray(txStates) ? txStates : []).map((st) => [st.userSub, st])
                    );
                    const txMembers = [...new Set((txConv.members || []).filter(Boolean))];
                    const txAllAcked =
                        txMembers.length > 0 &&
                        txMembers.every((memberSub) => {
                            const st = txStateBySub.get(memberSub);
                            return Boolean(st?.clearedAt) && Number(st?.purgeAckGeneration) === txGen;
                        });

                    if (!txAllAcked) {
                        return { deleted: false, abortReason: 'ack_mismatch', collectedAttachments: [], members: txMembers };
                    }

                    const earliestClearedMs = Math.min(
                        ...txMembers.map((memberSub) => new Date(txStateBySub.get(memberSub).clearedAt).getTime())
                    );
                    const newerFilter = {
                        conversationId: String(txConv._id),
                        createdAt: { $gt: new Date(earliestClearedMs) }
                    };
                    const newerCount = session
                        ? await messageModel.countDocuments(newerFilter, { session })
                        : await messageModel.countDocuments(newerFilter);

                    if (newerCount > 0) {
                        return { deleted: false, abortReason: 'newer_message_exists', collectedAttachments: [], members: txMembers };
                    }

                    const genGuardQuery = txGen === 0
                        ? {
                            _id: txConv._id,
                            $or: [{ historyGeneration: 0 }, { historyGeneration: { $exists: false } }]
                          }
                        : { _id: txConv._id, historyGeneration: txGen };

                    const deletedConv = session
                        ? await conversationModel.findOneAndDelete(genGuardQuery, { session })
                        : await conversationModel.findOneAndDelete(genGuardQuery);

                    if (!deletedConv) {
                        return { deleted: false, abortReason: 'atomic_guard_failed', collectedAttachments: [], members: txMembers };
                    }

                    const convMessages = session
                        ? await messageModel.find({ conversationId: String(txConv._id) }, null, { session })
                        : await messageModel.find({ conversationId: String(txConv._id) });
                    const collectedAttachments = collectUniqueAttachmentsFromMessages(convMessages);

                    if (session) {
                        await messageModel.deleteMany({ conversationId: String(txConv._id) }, { session });
                        await effectiveStateModel.deleteMany({ conversationId: normalizedConvId }, { session });
                    } else {
                        await messageModel.deleteMany({ conversationId: String(txConv._id) });
                        await effectiveStateModel.deleteMany({ conversationId: normalizedConvId });
                    }

                    return { deleted: true, collectedAttachments, members: txMembers };
                }
            );

            if (txExec.unsupported) {
                console.warn('Permanent conversation cleanup aborted: MongoDB transactions are not supported in this environment.');
                emitToUsers(
                    [callerSub],
                    'chatCleared',
                    {
                        conversationId: String(conversation._id),
                        userSub: callerSub,
                        partnerSub,
                        clearedAt: effectiveClearedAt
                    }
                );
                logUserActivity('conversation.cleared', {
                    userSub: callerSub,
                    conversationId: String(conversation._id),
                    clearedAt: effectiveClearedAt,
                    conversationDeleted: false
                });
                return res.status(200).json({
                    success: true,
                    message: 'Conversation cleared successfully',
                    conversationId: String(conversation._id),
                    userSub: callerSub,
                    clearedAt: effectiveClearedAt,
                    conversationDeleted: false
                });
            }

            const outcome = txExec.result || {};
            if (outcome.alreadyDeleted) {
                return res.status(200).json({
                    success: true,
                    message: 'Conversation permanently deleted',
                    conversationId: String(conversation._id),
                    userSub: callerSub,
                    clearedAt: effectiveClearedAt,
                    conversationDeleted: true
                });
            }

            if (!outcome.deleted) {
                emitToUsers(
                    [callerSub],
                    'chatCleared',
                    {
                        conversationId: String(conversation._id),
                        userSub: callerSub,
                        partnerSub,
                        clearedAt: effectiveClearedAt
                    }
                );
                logUserActivity('conversation.cleared', {
                    userSub: callerSub,
                    conversationId: String(conversation._id),
                    clearedAt: effectiveClearedAt,
                    conversationDeleted: false
                });
                return res.status(200).json({
                    success: true,
                    message: 'Conversation cleared successfully',
                    conversationId: String(conversation._id),
                    userSub: callerSub,
                    clearedAt: effectiveClearedAt,
                    conversationDeleted: false
                });
            }

            // Post-commit attachment cleanup (isolated per file; failure logs safely without reviving deleted DB records).
            const failedGridFsDeletes = [];
            for (const fileRef of outcome.collectedAttachments || []) {
                try {
                    await cleanupAttachmentFile({
                        attachment: fileRef.attachment,
                        legacyTextUrl: fileRef.legacyTextUrl,
                        messageModel
                    });
                } catch (cleanupError) {
                    failedGridFsDeletes.push(fileRef.identifier);
                    console.error(
                        `GridFS cleanup failed for file "${fileRef.identifier}" after mutual conversation deletion:`,
                        cleanupError?.message || cleanupError
                    );
                }
            }

            emitToUsers(
                outcome.members || uniqueMembers,
                'conversationDeleted',
                {
                    conversationId: String(conversation._id),
                    reason: 'mutual-clear'
                }
            );

            logUserActivity('conversation.permanently_deleted', {
                actorSub: callerSub,
                conversationId: String(conversation._id),
                members: outcome.members || uniqueMembers,
                failedGridFsDeleteCount: failedGridFsDeletes.length
            });

            return res.status(200).json({
                success: true,
                message: 'Conversation permanently deleted',
                conversationId: String(conversation._id),
                userSub: callerSub,
                clearedAt: effectiveClearedAt,
                conversationDeleted: true,
                ...(failedGridFsDeletes.length > 0 ? { pendingAttachmentCleanupCount: failedGridFsDeletes.length } : {})
            });
        } catch (error) {
            return res.status(500).json({ message: error?.message || 'Failed to clear conversation.' });
        }
    };

    return {
        newConversation,
        getConversation,
        getUserConversations,
        clearConversation
    };
};

const defaultController = createConversationController();

module.exports = {
    createConversationController,
    newConversation: defaultController.newConversation,
    getConversation: defaultController.getConversation,
    getUserConversations: defaultController.getUserConversations,
    clearConversation: defaultController.clearConversation
};
