"use strict";

const CONTINENT = 9034;
const ZONE = 434;

// Each opening line identifies one Phantom even when the challenge titles repeat.
const INTRO = [9034010, 9034015, 9034018, 9034021, 9034025, 9034030, 9034033, 9034036, 9034040, 9034044];

function fromMessage(message) {
    const match = /@dungeon:(\d+)/i.exec(message || "");
    const index = match ? INTRO.indexOf(Number(match[1])) : -1;

    return index < 0 ? null : 201 + index;
}

function bossTemplate(phantom) {
    return Number.isInteger(phantom) && phantom >= 201 && phantom <= 210 ? (phantom - 200) * 1000 : null;
}

module.exports = {
    CONTINENT,
    ZONE,
    fromMessage,
    bossTemplate
};
