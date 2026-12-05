const mongoose = require('mongoose');

const ConversationUserStateSchema = new mongoose.Schema(
    {
        conversationId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Conversation',
            required: true
        },
        userSub: {
            type: String,
            required: true
        },
        clearedAt: {
            type: Date,
            default: null
        },
        purgeAckGeneration: {
            type: Number,
            default: null
        }
    },
    {
        timestamps: true
    }
);

ConversationUserStateSchema.index({ conversationId: 1, userSub: 1 }, { unique: true });
ConversationUserStateSchema.index({ userSub: 1 });

const ConversationUserState = mongoose.model('ConversationUserState', ConversationUserStateSchema);

module.exports = ConversationUserState;
