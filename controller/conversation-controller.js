const mongoose = require('mongoose');
const Conversation = require("../modal/Conversation");
const ConversationUserState = require("../modal/ConversationUserState");
const Message = require("../modal/Message");
const User = require("../modal/User");
const { emitToAuthenticatedUsers } = require("../utils/socket-emitter");
const { sanitizeMessageForUser } = require("../utils/message-utils");

const isDuplicateKeyError = (error) =>
    error?.code === 11000 ||
    error?.code === 11001 ||
    (typeof error?.message === 'string' && /E11000|duplicate key/i.test(error.message));

const toObjectIdOrString = (id) =>
    mongoose.Types.ObjectId.isValid(id) ? new mongoose.Types.ObjectId(id) : id;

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

const createConversationController = ({
    conversationModel = Conversation,
    messageModel = Message,
    userModel = User,
    conversationUserStateModel,
    emitToUsers = emitToAuthenticatedUsers,
    isDatabaseReady = () => mongoose.connection.readyState === 1
} = {}) => {
    const effectiveStateModel =
        conversationUserStateModel !== undefined
            ? conversationUserStateModel
            : (conversationModel === Conversation ? ConversationUserState : null);

    const newConversation = async (req, res) => {
        const senderId = req.body.senderId;
        const receiverId = req.body.receiverId;

        const exist = await conversationModel.findOne({ members: { $all: [receiverId, senderId] } });

        if (exist) {
            res.status(200).json('Conversation already exists');
            return;
        }
        const created = new conversationModel({
            members: [senderId, receiverId]
        });

        try {
            const savedConversation = await created.save();
            res.status(200).json(savedConversation);
        } catch (error) {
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

                const [latestGlobalMessage, latestAnyPostClear, latestVisiblePostClear, unreadCount] = await Promise.all([
                    messageModel.findOne({ conversationId: convId }).sort({ createdAt: -1 }),
                    clearedAtValid
                        ? messageModel.findOne({ conversationId: convId, ...postClearFilter }).sort({ createdAt: -1 })
                        : Promise.resolve(null),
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

                const effectiveLatestAny = clearedAtValid ? latestAnyPostClear : latestGlobalMessage;
                const effectiveLatestVisible = clearedAtValid ? latestVisiblePostClear : latestVisiblePostClear;
                const effectiveLastMessage = effectiveLatestVisible || effectiveLatestAny;
                const sanitizedLastMessage = effectiveLastMessage
                    ? sanitizeMessageForUser(effectiveLastMessage, callerSub)
                    : null;

                const hasHistoryForConversation = Boolean(latestGlobalMessage || clearedAtValid);

                return {
                    conversation: sanitizeConversationForSummary(conversation, sanitizedLastMessage),
                    user: usersBySub.get(otherUserId),
                    lastMessage: sanitizedLastMessage,
                    unreadCount: sanitizedLastMessage ? unreadCount : 0,
                    ...(clearedAtValid ? { clearedAt: clearedAt.toISOString() } : {}),
                    hasHistory: hasHistoryForConversation,
                    updatedAt: effectiveLatestAny?.createdAt || conversation.updatedAt || (clearedAtValid ? clearedAt : undefined)
                };
            }));

            return res.status(200).json(
                conversationSummaries
                    .filter((item) => item.user && (item.lastMessage || item.hasHistory))
                    .map(({ hasHistory: _hasHistory, ...summary }) => summary)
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

            const conversation = await conversationModel.findById(conversationId);
            if (!conversation) {
                return res.status(404).json({ message: 'Conversation not found.' });
            }

            if (!Array.isArray(conversation.members) || !conversation.members.includes(callerSub)) {
                return res.status(403).json({ message: 'You are not authorized to clear this conversation.' });
            }

            const clearedAt = new Date();
            const normalizedConvId = toObjectIdOrString(conversation._id || conversationId);

            if (!effectiveStateModel) {
                return res.status(500).json({ message: 'Conversation state storage is not configured.' });
            }

            let stateDoc;
            try {
                stateDoc = await effectiveStateModel.findOneAndUpdate(
                    { conversationId: normalizedConvId, userSub: callerSub },
                    {
                        $max: { clearedAt },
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
                    { $max: { clearedAt } },
                    { new: true }
                );
            }

            const effectiveClearedAt = (stateDoc?.clearedAt ? new Date(stateDoc.clearedAt) : clearedAt).toISOString();
            const partnerSub = conversation.members.find((member) => member !== callerSub) || null;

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

            return res.status(200).json({
                message: 'Conversation cleared successfully',
                conversationId: String(conversation._id),
                userSub: callerSub,
                clearedAt: effectiveClearedAt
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
