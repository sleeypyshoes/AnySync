'use strict';
// Parts that are in the code but not ready for people. Off unless a developer asks for them.

/** Multicam timelines and auto cut: ANYSYNC_MULTICAM=1 turns them on. In Premiere the cuts had black gaps. */
const multicamOn = () => process.env.ANYSYNC_MULTICAM === '1';

module.exports = { multicamOn };
