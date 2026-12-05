const Conversation = require("../modal/Conversation");
const Message = require("../modal/Message");
const User = require("../modal/User");
const { sanitizeMessageForUser } = require("../utils/message-utils");

const createConversationController = ({
    conversationModel = Conversation,
    messageModel = Message,
    userModel = User
} = {}) => {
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
            const users = await userModel.find({ sub: { $in: otherUserIds } });
            const usersBySub = new Map(users.map((user) => [user.sub, user]));

            const conversationSummaries = await Promise.all(conversations.map(async (conversation) => {
                const otherUserId = conversation.members.find((member) => member !== callerSub);
                const convId = String(conversation._id);

                const [latestAnyMessage, latestVisibleMessage, unreadCount] = await Promise.all([
                    messageModel.findOne({ conversationId: convId }).sort({ createdAt: -1 }),
                    messageModel.findOne({ conversationId: convId, deletedFor: { $ne: callerSub } }).sort({ createdAt: -1 }),
                    messageModel.countDocuments({
                        conversationId: convId,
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
                    conversation,
                    user: usersBySub.get(otherUserId),
                    lastMessage: sanitizedLastMessage,
                    unreadCount,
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
            const conversationId = req.params.id;
            await conversationModel.findByIdAndDelete(conversationId);
            res.status(200).json({ message: 'Conversation cleared successfully' });
        } catch (error) {
            res.status(500).json(error);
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
