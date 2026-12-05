const mongoose = require('mongoose');

const isUnsupportedTransactionError = (error) => {
    const code = error?.code ?? error?.errorResponse?.code;
    const msg = typeof error?.message === 'string' ? error.message : '';
    return (
        code === 20 ||
        /Transaction numbers are only allowed on a replica set member|does not support transactions/i.test(msg)
    );
};

// Serialize non-replica/unit-test multi-step critical sections per conversation id.
const localConversationLocks = new Map();

const runWithLocalMutex = async (lockKey, fn) => {
    const key = String(lockKey || 'global');
    const previous = localConversationLocks.get(key) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
        release = resolve;
    });
    const chained = previous.then(() => current, () => current);
    localConversationLocks.set(key, chained);

    await previous.catch(() => {});
    try {
        return await fn();
    } finally {
        release();
        if (localConversationLocks.get(key) === chained) {
            localConversationLocks.delete(key);
        }
    }
};

const runAtomicConversationWork = async ({
    lockKey,
    useRealMongo = false,
    runInTransaction = null,
    allowNonReplicaFallback = false
} = {}, workFn) => {
    if (typeof runInTransaction === 'function') {
        const result = await runInTransaction(workFn);
        return { committed: true, result };
    }

    if (!useRealMongo) {
        const result = await runWithLocalMutex(lockKey, () => workFn(null));
        return { committed: true, result };
    }

    let session = null;
    try {
        session = await mongoose.startSession();
        let txResult;
        await session.withTransaction(async () => {
            txResult = await workFn(session);
        });
        return { committed: true, result: txResult };
    } catch (error) {
        if (isUnsupportedTransactionError(error)) {
            if (allowNonReplicaFallback) {
                const fallbackResult = await runWithLocalMutex(lockKey, () => workFn(null));
                return { committed: true, result: fallbackResult, fallback: true };
            }
            return { committed: false, unsupported: true, error };
        }
        throw error;
    } finally {
        if (session) {
            await session.endSession();
        }
    }
};

module.exports = {
    isUnsupportedTransactionError,
    runWithLocalMutex,
    runAtomicConversationWork
};
