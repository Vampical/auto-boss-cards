"use strict";

// Abnormality methods are separate from passivity event types.
module.exports.METHOD = Object.freeze({
    ADD_ABSOLUTE: 2
});

const FIGHT_SECONDS = 210;

function procUptime(probability, criticalChance, duration, cooldown) {
    const chance = Math.min(1, Math.max(0, probability * criticalChance));
    const activeSeconds = duration / 1000;

    if (!(chance > 0 && activeSeconds > 0)) return 0;

    // Estimate one eligible hit per second with the proc ready at the start of combat.
    // For an unknown cooldown, allow one activation during the fight.
    const nextAttempt = Math.ceil(Math.max(activeSeconds, (cooldown ?? FIGHT_SECONDS * 1000) / 1000));
    const ready = new Float64Array(FIGHT_SECONDS);

    ready[0] = 1;
    let active = 0;

    for (let second = 0; second < FIGHT_SECONDS; second++) {
        const triggered = ready[second] * chance;

        active += triggered * Math.min(activeSeconds, FIGHT_SECONDS - second);

        if (second + 1 < FIGHT_SECONDS) ready[second + 1] += ready[second] - triggered;

        if (second + nextAttempt < FIGHT_SECONDS) ready[second + nextAttempt] += triggered;
    }

    return active / FIGHT_SECONDS;
}

module.exports.procUptime = procUptime;
