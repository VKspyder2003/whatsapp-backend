const mongoose = require('mongoose');

const ConversationSchema = new mongoose.Schema(
    {
        members: {
            type: Array
        },
        memberPairKey: {
            type: String
        },
        message: {
            type: String
        },
        historyGeneration: {
            type: Number,
            default: 0
        }
    },
    {
        timestamps: true
    }
);

ConversationSchema.index({ memberPairKey: 1 }, { unique: true, sparse: true });

const conversation = mongoose.model('Conversation', ConversationSchema);

module.exports = conversation;
