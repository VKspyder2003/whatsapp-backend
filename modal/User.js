const mongoose = require('mongoose')

const PUBLIC_USER_PROJECTION = '_id sub name picture about joinedAt';
const LEGACY_CLAIM_FIELDS = ['aud', 'azp', 'exp', 'iat', 'iss', 'jti', 'nbf'];

const stripLegacyClaims = (_doc, ret) => {
    for (const field of LEGACY_CLAIM_FIELDS) {
        delete ret[field];
    }
    return ret;
};

const userSchema = new mongoose.Schema({
    email: {
        type: String,
        required: true
    },
    email_verified: {
        type: Boolean,
        default: false
    },
    family_name: {
        type: String,
        default: ''
    },
    given_name: {
        type: String,
        default: ''
    },
    name: {
        type: String,
        required: true
    },
    picture: {
        type: String,
        default: ''
    },
    sub: {
        type: String,
        required: true,
        unique: true
    },
    about: {
        type: String,
        default: ''
    },
    joinedAt: {
        type: Date,
        default: Date.now,
        immutable: true
    }
}, {
    toJSON: { transform: stripLegacyClaims },
    toObject: { transform: stripLegacyClaims }
})

const user = mongoose.model('user', userSchema)
user.PUBLIC_USER_PROJECTION = PUBLIC_USER_PROJECTION;

module.exports = user
