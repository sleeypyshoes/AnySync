'use strict';
// Parts that are in the code but not ready for people. Off unless a developer asks for them.

/** Multicam timelines and auto cut: ANYSYNC_MULTICAM=1 turns them on. In Premiere the
 *  cuts had black gaps. They are made another way now, and stay off until that has been seen to work in Premiere. */
const multicamOn = () => process.env.ANYSYNC_MULTICAM === '1';

module.exports = { multicamOn };
