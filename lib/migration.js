"use strict";

const { normalize } = require("./config");

module.exports = function migrateSettings(fromVersion, toVersion, settings) {
    const result = normalize(settings);

    if (fromVersion < 4 && toVersion >= 4 && result.operationDelay === 120) {
        result.operationDelay = 0;
    }

    return result;
};
