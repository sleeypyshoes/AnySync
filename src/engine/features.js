'use strict';
// Parts that can be switched off by a developer, for finding a fault.

/** Multicam timelines and auto cut. On since 0.22.0, once the cuts were seen to work in Premiere; ANYSYNC_MULTICAM=0 turns them off. */
const multicamOn = () => process.env.ANYSYNC_MULTICAM !== '0';

module.exports = { multicamOn };
