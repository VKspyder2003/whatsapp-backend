const mongoose = require('mongoose');

const RefreshSessionSchema = new mongoose.Schema(
    {
        userSub: {
            type: String,
            required: true,
            index: true
        },
        tokenHash: {
            type: String,
            required: true,
            unique: true
        },
        sessionFamilyId: {
            type: String,
            required: true,
            index: true
        },
        lastUsedAt: {
            type: Date,
            required: true,
            default: Date.now
        },
        expiresAt: {
            type: Date,
            required: true
        },
        revokedAt: {
            type: Date,
            default: null
        },
        revocationReason: {
            type: String,
            default: null
        },
        replacedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'RefreshSession',
            default: null
        },
        userAgent: {
            type: String,
            default: ''
        }
    },
    {
        timestamps: true
    }
);

// Background cleanup after absolute expiration; application logic always checks expiresAt, lastUsedAt, and revokedAt.
RefreshSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const RefreshSession = mongoose.model('RefreshSession', RefreshSessionSchema);

module.exports = RefreshSession;
